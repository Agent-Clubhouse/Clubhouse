import { agentRegistry } from './agent-registry';
import { terminalPromptState } from './terminal-prompt-state';
import { LogRedactor, redactLogValue } from '../../shared/log-redaction';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as pty from 'node-pty';
import { IPC } from '../../shared/ipc-channels';
import { getShellEnvironment, getDefaultShell, cleanSpawnEnv, waitForShellEnvironment } from '../util/shell';
import { buildWindowsCmdLine } from '../util/windows-launcher';
import { broadcastToAllWindows, flushPendingFor } from '../util/ipc-broadcast';
import * as annexEventBus from './annex-event-bus';
import * as headlessTerminal from './pty-headless-terminal';
import { detectWindowsPty } from '../util/windows-pty';
import { broadcastAgentExit } from './agent-exit-broadcast';
import { StaleSweeper } from './stale-sweeper';
import { validateCommandPrefix } from './command-prefix-validation';
import { agentKillRequested, agentKillStage, agentOutput, agentRunKilled, agentRunReplaced, agentRunStarted, agentShellReady, agentSwept, ptyWriteRejected } from '../telemetry/agent-telemetry';
import { diag, redactDiagText } from '../telemetry/diag';
import { tagError, type ErrorType } from '../telemetry/types';
import { stripTerminalEscapes } from '../../shared/terminal-text';
import * as renderDiag from './pty-render-diagnostics';
import { altScreenAfter, replayStart, type PtyBufferSnapshot, type PtySnapshotSize } from '../../shared/pty-snapshot';
import { PtyInputModeTracker } from '../../shared/pty-input-modes';
import type { AgentDetailedStatus, AgentHookEvent } from '../../shared/types';
import { assertAgentWorkOpen } from './launch-gate';
import { registerShellSessionLookup } from './pty-shell-sessions';
import { publishAgentInputReady } from './agent-input-ready';

/** Pattern matching common API key environment variable names. */
const API_KEY_ENV_PATTERN = /^(ANTHROPIC_API_KEY|OPENAI_API_KEY|GOOGLE_API_KEY|AWS_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID|AZURE_OPENAI_API_KEY|MISTRAL_API_KEY|COHERE_API_KEY|HUGGING_FACE_TOKEN|HF_TOKEN)$/;

/** Strip API key environment variables from an env object. */
function stripApiKeyEnvVars(env: Record<string, string>): Record<string, string> {
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!API_KEY_ENV_PATTERN.test(key)) {
      filtered[key] = value;
    }
  }
  return filtered;
}

/** Monotonically increasing counter to detect stale session handlers. */
let sessionGeneration = 0;

/**
 * Runs once when an agent's run ends. `killed`: the exit followed a kill
 * request rather than the CLI quitting on its own. `replaced` (only when
 * true): a second spawn for the id is ending this run, so whatever is keyed by
 * the id alone now belongs to that start.
 */
type AgentExitCallback = (agentId: string, exitCode: number, buffer?: string, killed?: boolean, replaced?: boolean) => void;

export interface TerminalScreenActivity {
  state: 'working' | 'idle' | 'waiting_input';
  timestamp: number;
}

const screenActivityListeners = new Set<(agentId: string) => void>();

/** Local read-only status notification; independent of Annex and carries no terminal text. */
export function onTerminalScreenActivity(listener: (agentId: string) => void): () => void {
  screenActivityListeners.add(listener);
  return () => { screenActivityListeners.delete(listener); };
}

export function getTerminalScreenActivity(agentId: string): Readonly<TerminalScreenActivity> | undefined {
  const status = sessions.get(agentId)?.screenActivity;
  return status ? { ...status } : undefined;
}

interface ManagedSession {
  process: pty.IPty;
  agentId: string;
  generation: number;
  lastActivity: number;
  screenActivity?: TerminalScreenActivity;
  receivedInput?: boolean;
  logRedactor: LogRedactor;
  logInput: string;
  logInputOverflow: boolean;
  killing: boolean;
  outputChunks: string[];
  outputHead: number;
  outputSize: number;
  bufferCache: string;
  bufferCacheDirty: boolean;
  /**
   * Running count of UTF-16 code units ever appended to this session's
   * output (never decremented by eviction).  Each PTY.DATA broadcast carries
   * the value at the end of its chunk and buffer snapshots report the value
   * they include, so a renderer can drop live data already in its snapshot.
   */
  outputSeq: number;
  /**
   * PTY size changes keyed by the output seq they took effect at, oldest
   * first.  Entries before the buffer head are pruned except the last one,
   * which gives the size the kept history starts at.
   */
  sizeLog: Array<{ seq: number; cols: number; rows: number }>;
  /** Whether the alt screen was active at the buffer head (evicted history). */
  headAltScreen: boolean;
  /** Two input modes and parser state after all evicted output, before the raw tail. */
  headInputModes: PtyInputModeTracker;
  /** Last few evicted chars, so a toggle split across chunks is still seen. */
  evictedTail: string;
  /** Current PTY size, to skip resizes that change nothing. */
  cols: number;
  rows: number;
  /** UTF-16 code units evicted from the head of the buffer so far. */
  evictedChars: number;
  pendingCommand?: string;
  /** Present only for a plain shell terminal owned by this PTY manager. */
  shellCwd?: string;
  eofTimer?: ReturnType<typeof setTimeout>;
  termTimer?: ReturnType<typeof setTimeout>;
  killTimer?: ReturnType<typeof setTimeout>;
  requireObservedExit?: boolean;
  /** Invoked by endSession, on whichever path ends the run. */
  onExitCallback?: AgentExitCallback;
}

const MAX_BUFFER_SIZE = 2 * 1024 * 1024; // 2MB per agent

/** Longer than any alt-screen toggle sequence ("ESC[?1049h" is 8). */
const EVICT_TAIL_CHARS = 16;

/** Size every PTY is spawned at, before a terminal reports its own. */
const SPAWN_COLS = 120;
const SPAWN_ROWS = 30;

/**
 * Sensitive directory prefixes that should never be used as a PTY cwd.
 * Checked against the resolved real path (symlinks and ".." already resolved).
 */
const SENSITIVE_PREFIXES_UNIX = [
  '/etc',
  '/sbin',
  '/usr/sbin',
  '/var/root',
  '/private/etc',
  '/private/var',
  '/System',
  '/Library',
];
const SENSITIVE_PREFIXES_WIN = [
  'C:\\Windows',
  'C:\\WINDOWS',
];

/**
 * Validate that a directory path is safe to use as a PTY working directory.
 * Throws if the path is relative, does not exist, is not a directory,
 * or resolves to a sensitive system location.
 */
export async function validateSpawnCwd(cwd: string): Promise<string> {
  if (!path.isAbsolute(cwd)) {
    throw tagError(new Error(`PTY cwd must be an absolute path, received: ${cwd}`), 'cwd_invalid');
  }

  let realCwd: string;
  try {
    realCwd = await fsp.realpath(cwd);
  } catch {
    throw tagError(new Error(`PTY cwd does not exist or is not accessible: ${cwd}`), 'cwd_invalid');
  }

  let stat: fs.Stats;
  try {
    stat = await fsp.stat(realCwd);
  } catch {
    throw tagError(new Error(`PTY cwd does not exist or is not accessible: ${cwd}`), 'cwd_invalid');
  }

  if (!stat.isDirectory()) {
    throw tagError(new Error(`PTY cwd is not a directory: ${cwd}`), 'cwd_invalid');
  }

  const prefixes = process.platform === 'win32' ? SENSITIVE_PREFIXES_WIN : SENSITIVE_PREFIXES_UNIX;
  const normalizedCwd = realCwd.toLowerCase();
  for (const prefix of prefixes) {
    const normalizedPrefix = prefix.toLowerCase();
    if (normalizedCwd === normalizedPrefix || normalizedCwd.startsWith(normalizedPrefix + path.sep)) {
      throw tagError(new Error(`PTY cwd points to a restricted system directory: ${cwd}`), 'cwd_invalid');
    }
  }

  return realCwd;
}

const sessions = new Map<string, ManagedSession>();
// A shell's id is never an agent's terminal, whatever it is named.
registerShellSessionLookup((id) => sessions.get(id)?.shellCwd !== undefined);

/** Raw output scanned for an exit's last output; wider than the kept tail since escapes are stripped from it. */
const EXIT_SCAN_CHARS = 4000;
/** Plain-text characters of output kept with a failed exit (diag line and the renderer's launch error). */
export const EXIT_TAIL_CHARS = 500;

/** The binary's file name: diag lines name the CLI, not where it is installed. */
function binaryName(binary: string): string {
  return binary.split(/[\\/]/).pop() || binary;
}

/** Plain text redacted for an exit's diag line: under the redactor's own cut, which keeps the head. */
const EXIT_REDACT_CHARS = EXIT_TAIL_CHARS * 2;

/**
 * The last output of a failed exit for its diag line: escapes stripped,
 * redacted, then cut, so a cut never leaves part of a secret the redaction
 * would have caught. When the redacted window starts mid-output, its first
 * line may hold a value cut off from its key (`password: x`) and is dropped.
 */
function exitTailForDiag(buffer: string, redactor: LogRedactor): string {
  buffer = redactor.text(stripTerminalEscapes(buffer), Infinity);
  let text = stripTerminalEscapes(buffer.slice(-EXIT_SCAN_CHARS));
  const truncated = buffer.length > EXIT_SCAN_CHARS || text.length > EXIT_REDACT_CHARS;
  text = text.slice(-EXIT_REDACT_CHARS);
  if (truncated) text = text.replace(/^[^\n]*\n?/, '');
  return redactDiagText(text).slice(-EXIT_TAIL_CHARS);
}

/** Errno codes a PTY spawn can fail with that the registry's error types name. */
const SPAWN_ERRNO_TYPES: ReadonlySet<string> = new Set<ErrorType>(['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'EISDIR', 'EMFILE', 'ENOSPC']);

/** The errno a spawn error carries, from its `code` or its message. */
function spawnErrno(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string') return code;
  return err instanceof Error ? /\b(E[A-Z]{3,})\b/.exec(err.message)?.[1] : undefined;
}

/**
 * Record a failed `pty.spawn` call: the scrubbed message in a diag line, and the
 * errno, when the registry names it, as the error type of the step it
 * escapes (else the caller's `pty_spawn_failed`).
 */
function reportSpawnFailure(err: unknown, msg: string, meta: Record<string, unknown>, redactor = new LogRedactor()): void {
  const errno = spawnErrno(err);
  if (errno && SPAWN_ERRNO_TYPES.has(errno)) tagError(err, errno as ErrorType);
  diag('core:pty', 'error', msg, { ...meta, code: errno, error: redactor.text(err instanceof Error ? err.message : String(err)) });
}

/**
 * Flush a pending command to the PTY. Used in both onData (shell startup) and
 * resize (terminal got its real size) paths.
 */
function flushPendingCommand(session: ManagedSession): boolean {
  if (!session.pendingCommand || session.killing) return false;
  const cmd = session.pendingCommand;
  session.pendingCommand = undefined;
  if (process.platform === 'win32') {
    session.process.write(`${cmd} & exit\r\n`);
  } else {
    // printf clears the screen so the terminal driver echo and shell
    // prompt echo of the exec command are wiped before the agent starts.
    session.process.write(`printf '\\033[2J\\033[H'; ${cmd}\n`);
  }
  publishAgentInputReady(session.agentId);
  return true;
}

const staleSweeper = new StaleSweeper<ManagedSession>(sessions, {
  isStale: (_agentId, session) => {
    try {
      // Signal 0 checks process liveness without sending a real signal
      process.kill(session.process.pid, 0);
      return false;
    } catch {
      return true;
    }
  },
  onStale: (agentId, session) => {
    if (session.requireObservedExit) return;
    const capturedGeneration = session.generation;
    const current = sessions.get(agentId);
    if (!current || current.generation !== capturedGeneration) return;
    diag('core:pty', 'warn', 'Stale PTY session detected, cleaning up', { agentId, pid: session.process.pid });
    agentSwept(agentId);
    endSession(agentId, session, { code: 1, buffer: '', killed: false, tail: '' });
  },
});

export function startStaleSweep(): void {
  staleSweeper.start();
}

export function stopStaleSweep(): void {
  staleSweeper.stop();
}

/**
 * High-water mark of every session's `outputSeq`.  New sessions start here so
 * sequence numbers for a given id never go backwards across respawns — a
 * renderer holding a snapshot seq from the previous session must not drop
 * the new session's output as "already seen".
 */
let outputSeqHighWater = 0;

/** Compact threshold: reclaim array memory once the dead-head region grows large. */
const COMPACT_THRESHOLD = 1000;

function createSession(process: pty.IPty, agentId: string, pendingCommand?: string): ManagedSession {
  return {
    process,
    agentId,
    logRedactor: new LogRedactor(),
    logInput: '',
    logInputOverflow: false,
    generation: ++sessionGeneration,
    lastActivity: Date.now(),
    killing: false,
    outputChunks: [],
    outputHead: 0,
    outputSize: 0,
    bufferCache: '',
    bufferCacheDirty: false,
    outputSeq: outputSeqHighWater,
    sizeLog: [{ seq: outputSeqHighWater, cols: SPAWN_COLS, rows: SPAWN_ROWS }],
    headAltScreen: false,
    headInputModes: new PtyInputModeTracker(),
    evictedTail: '',
    cols: SPAWN_COLS,
    rows: SPAWN_ROWS,
    evictedChars: 0,
    pendingCommand,
  };
}

function appendToBuffer(session: ManagedSession, data: string): void {
  session.outputChunks.push(data);
  session.outputSize += data.length;
  session.outputSeq += data.length;
  if (session.outputSeq > outputSeqHighWater) outputSeqHighWater = session.outputSeq;
  session.bufferCacheDirty = true;
  // Evict oldest chunks using a head pointer — O(1) per eviction step.
  let evicted = false;
  while (session.outputSize > MAX_BUFFER_SIZE && session.outputHead < session.outputChunks.length - 1) {
    const chunk = session.outputChunks[session.outputHead]!;
    session.headInputModes.feed(chunk);
    const scanned = session.evictedTail + chunk;
    session.headAltScreen = altScreenAfter(scanned, session.headAltScreen);
    session.evictedTail = scanned.slice(-EVICT_TAIL_CHARS);
    session.outputSize -= chunk.length;
    session.evictedChars += chunk.length;
    session.outputHead++;
    evicted = true;
  }
  if (evicted) {
    const headSeq = session.outputSeq - session.outputSize;
    while (session.sizeLog.length > 1 && session.sizeLog[1]!.seq <= headSeq) session.sizeLog.shift();
  }
  // Periodically compact the array to reclaim memory from the evicted prefix.
  if (session.outputHead >= COMPACT_THRESHOLD) {
    session.outputChunks = session.outputChunks.slice(session.outputHead);
    session.outputHead = 0;
  }
}

function getSessionBuffer(session: ManagedSession): string {
  if (session.bufferCacheDirty) {
    session.bufferCache = session.outputChunks.slice(session.outputHead).join('');
    session.bufferCacheDirty = false;
  }

  return session.bufferCache;
}

export function getBuffer(agentId: string): string {
  const session = sessions.get(agentId);
  return session ? getSessionBuffer(session) : '';
}


/**
 * Get the raw buffer together with the output sequence number it includes and
 * the PTY size each part of it was written at.  Live PTY.DATA events whose seq
 * is <= `seq` are already in `data`.
 *
 * After eviction, `replayStart` skips a cut prefix. The replay restores the
 * alt screen and two input modes at that start (#2743).
 */
export function getBufferSnapshot(agentId: string): PtyBufferSnapshot {
  const session = sessions.get(agentId);
  if (!session) return { data: '', seq: outputSeqHighWater };
  const raw = getSessionBuffer(session);
  const startSeq = session.outputSeq - raw.length;
  const truncated = session.evictedChars > 0;
  const skip = truncated ? replayStart(session.headInputModes, raw) : 0;
  // The skipped fragment may complete an alt-screen switch begun in evicted output.
  const altScreen = truncated && altScreenAfter(session.evictedTail + raw.slice(0, skip), session.headAltScreen);
  const prefix = truncated
    ? (altScreen ? '\x1b[?1049h' : '') + session.headInputModes.replayPrefix(raw.slice(0, skip))
    : '';
  const sizes: PtySnapshotSize[] = [];
  for (const entry of session.sizeLog) {
    // Sizes set before the replay start all apply at offset 0; the last wins.
    const offset = entry.seq <= startSeq + skip ? 0 : entry.seq - startSeq - skip + prefix.length;
    if (sizes.length > 0 && sizes[sizes.length - 1]!.offset === offset) sizes.pop();
    sizes.push({ offset, cols: entry.cols, rows: entry.rows });
  }
  const data = skip > 0 || prefix ? prefix + raw.slice(skip) : raw;
  renderDiag.recordSnapshot(agentId, data.length, session.outputSeq, session.evictedChars, sizes.length);
  return { data, seq: session.outputSeq, sizes };
}

annexEventBus.onActiveChange((active) => {
  if (!active) {
    // Only this machine's mirrors: the Annex client keeps its remote caches
    // in the same module.
    for (const id of sessions.keys()) {
      if (agentRegistry.get(id)?.runtime !== 'pty') headlessTerminal.dispose(id);
    }
    return;
  }

  for (const session of sessions.values()) {
    // Agent mirrors already parse output while Annex is off for prompt detection.
    if (agentRegistry.get(session.agentId)?.runtime === 'pty' && headlessTerminal.getSize(session.agentId)) continue;
    const snapshot = getBufferSnapshot(session.agentId);
    if (snapshot.data) mirrorOutput(session, snapshot.data, snapshot.seq, snapshot);
  }
});

/** The backend node-pty uses here; fixed for the process. */
const localWindowsPty = detectWindowsPty();

/**
 * Feed output to the session's Annex headless mirror, creating it at the
 * PTY's current size so the replay served to controllers wraps like the PTY
 * (#2325).
 */
function currentSize(session: ManagedSession): { cols: number; rows: number } {
  const { cols, rows } = session.sizeLog[session.sizeLog.length - 1]!;
  return { cols, rows };
}

/**
 * `backfill` is the whole history at once (Annex turning on): the mirror is
 * rebuilt from it, each part at the PTY size it was drawn at (#2381).
 */
function mirrorOutput(session: ManagedSession, data: string, seq = session.outputSeq, backfill?: PtyBufferSnapshot): void {
  const size = { ...currentSize(session), windowsPty: localWindowsPty };
  if (!backfill) headlessTerminal.ensure(session.agentId, size);
  const reg = agentRegistry.get(session.agentId);
  if (reg?.runtime !== 'pty') {
    if (backfill) headlessTerminal.feedSnapshot(session.agentId, backfill, size);
    else headlessTerminal.feedData(session.agentId, data, seq);
    return;
  }
  const report = (status: AgentDetailedStatus) => {
    if (sessions.get(session.agentId) !== session) return;
    // A prompt waiting for the person, or else Idle or Working read from the screen.
    const event: AgentHookEvent = status.terminalPrompt
      ? { kind: 'notification', message: status.message, terminalPrompt: status.terminalPrompt, timestamp: status.timestamp }
      : { kind: 'notification', terminalState: status.state === 'working' ? 'working' : 'idle', timestamp: status.timestamp };
    session.screenActivity = { state: status.terminalPrompt ? 'waiting_input' : status.state === 'working' ? 'working' : 'idle', timestamp: status.timestamp };
    for (const listener of screenActivityListeners) {
      try { listener(session.agentId); }
      catch { /* telemetry-exempt: a read-only status subscriber must not interrupt terminal output or other subscribers. */ }
    }
    broadcastToAllWindows(IPC.AGENT.HOOK_EVENT, session.agentId, event);
    annexEventBus.emitHookEvent(session.agentId, event);
  };
  const onScreen = (screen: string) => {
    if (sessions.get(session.agentId) !== session) return;
    const status = terminalPromptState.observe(session.agentId, reg.orchestrator, screen, report);
    if (status) report(status);
  };
  if (backfill) headlessTerminal.feedSnapshot(session.agentId, backfill, { ...size, onScreen });
  else headlessTerminal.feedData(session.agentId, data, seq, onScreen);
}

/** Get the last activity timestamp for an agent's PTY session, or null if no session exists. */
export function getLastActivity(agentId: string): number | null {
  const session = sessions.get(agentId);
  return session ? session.lastActivity : null;
}

/**
 * Get the serialized terminal state for a PTY session.
 * Returns processed output (escape sequences applied) suitable for
 * writing directly into a fresh xterm to reproduce the visual state.
 * Falls back to the raw buffer if no headless terminal is available.
 */
export function getSerializedBuffer(agentId: string): string {
  const serialized = headlessTerminal.serialize(agentId);
  if (serialized) return serialized;
  return getBuffer(agentId);
}

/**
 * `getSerializedBuffer` for Annex controllers, with the output seq it
 * includes (live `pty:data` up to `seq` is already in `data`) and the PTY's
 * size. Waits for the headless mirror to parse everything fed so far.
 */
export async function getSerializedBufferSnapshot(
  agentId: string,
  limit?: headlessTerminal.SnapshotLimit,
): Promise<{ data: string; seq: number; cols?: number; rows?: number; scrollbackLines?: number }> {
  const mirrored = await headlessTerminal.snapshot(agentId, limit);
  const session = sessions.get(agentId);
  const size = session ? currentSize(session) : {};
  if (mirrored?.data && mirrored.seq !== undefined) {
    return { data: mirrored.data, seq: mirrored.seq, ...size, ...(mirrored.scrollbackLines !== undefined && { scrollbackLines: mirrored.scrollbackLines }) };
  }
  const { data, seq } = getBufferSnapshot(agentId);
  // No mirror, so it's raw output, which can't be cut safely. A terminal can read it and say less.
  if (limit && data.length * 6 + 2 > limit.maxEncodedBytes && Buffer.byteLength(JSON.stringify(data)) > limit.maxEncodedBytes) {
    const fitted = await headlessTerminal.serializeRawWithin(data, { ...size, maxEncodedBytes: limit.maxEncodedBytes });
    if (fitted) return { ...fitted, seq, ...size };
  }
  return { data, seq, ...size };
}

/**
 * What `getSerializedBufferSnapshot` answers for an id with no terminal: nothing,
 * at the current output high water. A route refusing a private terminal answers
 * this, so the refusal looks like an unknown id.
 */
export function unknownBufferSnapshot(): { data: string; seq: number } {
  return { data: '', seq: outputSeqHighWater };
}

/** Check whether an agent has an active PTY session. */
export function isRunning(agentId: string): boolean {
  return sessions.has(agentId);
}

/** Opaque identity of this exact PTY process, for failed-launch cleanup only. */
export function processIdentity(agentId: string): string | undefined {
  const session = sessions.get(agentId);
  return session ? `pty:${session.generation}:${session.process.pid}` : undefined;
}

/** Failed-start cleanup targets only the exact newly created PTY, cancels its delayed command,
 * and retains manager/registry state until the real onExit event. Signal dispatch is not exit proof. */
export function stopCreatedProcessIfCurrent(agentId: string, identity: string): boolean {
  const session = sessions.get(agentId);
  if (!session || processIdentity(agentId) !== identity) return false;
  session.pendingCommand = undefined;
  session.killing = true;
  session.process.kill('SIGTERM');
  return true;
}

/** Whether an agent's PTY is still alive after a graceful kill began. */
export function isStopping(agentId: string): boolean {
  return sessions.get(agentId)?.killing === true;
}

/** Whether an agent's PTY shell is still waiting to launch its CLI command. */
export function hasPendingCommand(agentId: string): boolean {
  const session = sessions.get(agentId);
  return !!session && !session.killing && !!session.pendingCommand;
}

function cleanupSession(agentId: string): void {
  terminalPromptState.clear(agentId);
  headlessTerminal.dispose(agentId);
  const session = sessions.get(agentId);
  if (session) {
    session.logRedactor.endRun();
    if (session.eofTimer) clearTimeout(session.eofTimer);
    if (session.termTimer) clearTimeout(session.termTimer);
    if (session.killTimer) clearTimeout(session.killTimer);
  }
  sessions.delete(agentId);
  renderDiag.forget(agentId);
}

/**
 * End a run: drop its session, run its exit callback and broadcast the exit.
 * Every removal of an agent's session goes through here (#4354), since the
 * callback is what saves the resume id and releases the agent. Does nothing
 * for a session already ended or replaced, so each run ends once.
 */
function endSession(agentId: string, session: ManagedSession, exit: { code: number; buffer: string; killed: boolean; tail?: string; replaced?: boolean }): void {
  if (sessions.get(agentId)?.generation !== session.generation) return;
  const { onExitCallback } = session;
  session.onExitCallback = undefined;
  cleanupSession(agentId);
  onExitCallback?.(agentId, exit.code, exit.buffer, exit.killed, ...(exit.replaced ? [true] as const : []));
  broadcastAgentExit(agentId, exit.code, exit.tail);
}

/** End a run Clubhouse killed without waiting for its process to report an exit. */
function endKilledSession(agentId: string, session: ManagedSession, { replaced = false } = {}): void {
  const buffer = getSessionBuffer(session);
  endSession(agentId, session, { code: 1, buffer, killed: true, tail: plainExitTail(buffer), replaced });
}

/**
 * Plain text for the renderer's launch error (#2088); the raw slice can start
 * mid escape sequence, so strip a wider window first.
 */
function plainExitTail(buffer: string): string {
  return stripTerminalEscapes(buffer.slice(-EXIT_SCAN_CHARS)).slice(-EXIT_TAIL_CHARS);
}

export async function spawn(agentId: string, cwd: string, binary: string, args: string[] = [], extraEnv?: Record<string, string>, onExit?: AgentExitCallback, commandPrefix?: string, managed?: { beforeCreate(): void; onCreated(identity: string): void }, observeCreated?: (identity: string) => void): Promise<void> {
  const logRedactor = new LogRedactor(args);
  const envLoading = waitForShellEnvironment();
  const unresolvedEnv = envLoading ? await envLoading : null;
  await validateSpawnCwd(cwd);

  if (sessions.has(agentId)) {
    if (managed || sessions.get(agentId)?.requireObservedExit) throw tagError(new Error('The previous managed PTY has not exited.'), 'pty_spawn_failed');
    const existing = sessions.get(agentId)!;
    try { existing.process.kill(); } catch {}
    agentRunReplaced(agentId);
    endKilledSession(agentId, existing, { replaced: true });
  }

  const isWin = process.platform === 'win32';

  const baseEnv = unresolvedEnv ?? getShellEnvironment();
  const spawnEnv = cleanSpawnEnv(
    extraEnv
      ? { ...baseEnv, ...extraEnv }
      : { ...baseEnv },
  );

  let proc: pty.IPty;
  let pendingCommand: string | undefined;

  try {
    if (isWin) {
      // On Windows, spawn cmd.exe interactively and use the pendingCommand
      // mechanism (like macOS/Linux) to write the command on first resize.
      // This avoids cmd.exe /c argument-quoting issues that cause the mission
      // text to be mangled or lost when passed directly in the args array.
      const shellCmd = buildWindowsCmdLine(binary, args);
      pendingCommand = commandPrefix ? `${validateCommandPrefix(commandPrefix)} & ${shellCmd}` : shellCmd;

      managed?.beforeCreate();
      proc = pty.spawn('cmd.exe', ['/v:off'], {
        name: 'xterm-256color',
        cwd,
        env: spawnEnv,
        cols: SPAWN_COLS,
        rows: SPAWN_ROWS,
      });
    } else {
      const shellCmd = [binary, ...args].map(a => `'${a.replace(/'/g, "'\\''")}'`).join(' ');
      const shell = process.env.SHELL || '/bin/zsh';
      pendingCommand = commandPrefix
        ? `${validateCommandPrefix(commandPrefix)} && exec ${shellCmd}`
        : `exec ${shellCmd}`;

      managed?.beforeCreate();
      proc = pty.spawn(shell, ['-il'], {
        name: 'xterm-256color',
        cwd,
        env: spawnEnv,
        cols: SPAWN_COLS,
        rows: SPAWN_ROWS,
      });
    }
  } catch (err) {
    reportSpawnFailure(err, 'Failed to spawn PTY process', { agentId, binary: binaryName(binary), cwd }, logRedactor);
    throw err;
  }

  const session = createSession(proc, agentId, pendingCommand);
  session.logRedactor = logRedactor.startRun();
  session.onExitCallback = onExit;
  sessions.set(agentId, session);
  session.requireObservedExit = !!managed;
  managed?.onCreated(processIdentity(agentId)!);
  try { observeCreated?.(processIdentity(agentId)!); }
  catch { /* telemetry-exempt: read-only display observations never affect process lifecycle. */ }
  // A respawn under the same id starts at the spawn size; views still
  // following the previous PTY's size must hear about it.
  broadcastToAllWindows(IPC.PTY.RESIZED, agentId, SPAWN_COLS, SPAWN_ROWS);
  renderDiag.recordSpawn(agentId, 'agent', SPAWN_COLS, SPAWN_ROWS);
  agentRunStarted(agentId, 'pty');
  const expectedGeneration = session.generation;

  proc.onData((data: string) => {
    const current = sessions.get(agentId);
    if (!current || current.generation !== expectedGeneration) return;
    // Shell emitted data while a command is pending — it's ready for input.
    // Fire the command immediately so agents start without waiting for a
    // terminal UI resize (which only happens when the terminal is visible).
    if (flushPendingCommand(current)) {
      agentShellReady(agentId);
      return; // suppress shell startup output
    }

    current.lastActivity = Date.now();
    appendToBuffer(current, data);
    renderDiag.recordOutput(agentId, data.length);
    agentOutput(agentId, data.length);
    if (annexEventBus.isActive() || agentRegistry.get(agentId)?.runtime === 'pty') {
      mirrorOutput(current, data);
    }
    broadcastToAllWindows(IPC.PTY.DATA, agentId, data, current.outputSeq);
    annexEventBus.emitPtyData(agentId, data, current.outputSeq);
  });

  proc.onExit(({ exitCode }) => {
    const current = sessions.get(agentId);
    if (!current || current.generation !== expectedGeneration) return;

    const fullBuffer = getSessionBuffer(current);
    const ptyBuffer = plainExitTail(fullBuffer);
    // Register a partial, unsubmitted input too. Binary or oversized input
    // cannot be proven scrubbed, so those runs retain only the output size.
    current.logRedactor.rememberText(stripTerminalEscapes(current.logInput));
    // Scrub known prompt values before cutting any diagnostic output.
    const failed = exitCode !== 0 && !current.killing;
    diag('core:pty', failed ? 'error' : 'info', 'PTY exited', {
      agentId, exitCode, binary: binaryName(binary), ...(failed ? { lastOutput: current.logInputOverflow ? redactLogValue(fullBuffer) : exitTailForDiag(fullBuffer, current.logRedactor) } : {}),
    });

    // Include last PTY output so the renderer can show diagnostics on early exit
    endSession(agentId, current, { code: exitCode, buffer: fullBuffer, killed: current.killing, tail: ptyBuffer });
  });
}

/**
 * `beforeSpawn`: checked after the cwd check, the last await, just before
 * anything is replaced or spawned; throwing stops it there (#3613).
 */
export async function spawnShell(id: string, projectPath: string, opts: { beforeSpawn?: () => void; onReplace?: () => void } = {}): Promise<void> {
  const envLoading = waitForShellEnvironment();
  const unresolvedEnv = envLoading ? await envLoading : null;
  await validateSpawnCwd(projectPath);
  opts.beforeSpawn?.();

  if (sessions.has(id)) {
    const existing = sessions.get(id)!;
    try { existing.process.kill(); } catch {}
    cleanupSession(id);
    // Before the new shell's first output: whoever held the old one is told now, not after.
    opts.onReplace?.();
  }

  const isWin = process.platform === 'win32';
  const shellPath = getDefaultShell();
  const shellArgs = isWin ? [] : ['-il'];

  let proc: pty.IPty;
  try {
    proc = pty.spawn(shellPath, shellArgs, {
      name: 'xterm-256color',
      cwd: projectPath,
      env: stripApiKeyEnvVars(unresolvedEnv ?? getShellEnvironment()),
      cols: SPAWN_COLS,
      rows: SPAWN_ROWS,
    });
  } catch (err) {
    reportSpawnFailure(err, 'Failed to spawn shell PTY', { sessionId: id, cwd: projectPath });
    throw err;
  }

  const session = createSession(proc, id);
  session.shellCwd = projectPath;
  sessions.set(id, session);
  broadcastToAllWindows(IPC.PTY.RESIZED, id, SPAWN_COLS, SPAWN_ROWS);
  renderDiag.recordSpawn(id, 'shell', SPAWN_COLS, SPAWN_ROWS);
  const expectedGeneration = session.generation;

  proc.onData((data: string) => {
    const current = sessions.get(id);
    if (!current || current.generation !== expectedGeneration) return;

    current.lastActivity = Date.now();
    appendToBuffer(current, data);
    renderDiag.recordOutput(id, data.length);
    if (annexEventBus.isActive()) {
      mirrorOutput(current, data);
    }
    broadcastToAllWindows(IPC.PTY.DATA, id, data, current.outputSeq);
    annexEventBus.emitPtyData(id, data, current.outputSeq);
  });

  proc.onExit(({ exitCode }) => {
    const current = sessions.get(id);
    if (!current || current.generation !== expectedGeneration) return;

    if (annexEventBus.isActive()) {
      headlessTerminal.dispose(id);
    }
    cleanupSession(id);
    broadcastAgentExit(id, exitCode);
  });
}

/** Plain terminals have no agent registration, but remain valid Annex targets. */
export function getShellCwd(id: string): string | undefined {
  return sessions.get(id)?.shellCwd;
}

/**
 * End a plain shell now, without the agent stop path or its telemetry. No exit
 * is broadcast: the caller already knows. False when `id` is not a shell.
 */
export function killShell(id: string): boolean {
  const session = sessions.get(id);
  if (!session || session.shellCwd === undefined) return false;
  try { session.process.kill(); } catch { /* dead */ }
  if (annexEventBus.isActive()) {
    headlessTerminal.dispose(id);
  }
  cleanupSession(id);
  return true;
}

/**
 * Whether a shell session is running something other than the shell itself
 * (a dev server, an editor, a build), so closing it would interrupt work.
 * Unknown answers are true: Windows does not report the foreground process,
 * and a caller deciding whether to close a shell should keep it then.
 */
export function isShellBusy(id: string): boolean {
  const session = sessions.get(id);
  if (!session) return false;
  if (process.platform === 'win32') return true;
  let foreground: string | undefined;
  try {
    foreground = session.process.process;
  } catch {
    return true;
  }
  if (!foreground) return true;
  const name = (p: string) => p.replace(/^-/, '').split(/[\\/]/).pop() ?? p;
  return name(foreground) !== name(getDefaultShell());
}

/** Defense-in-depth ceiling for a single write() call (64 KB). */
const MAX_WRITE_LENGTH = 64 * 1024;

/** Unknown sessions cannot prove that a live controller has never received input. */
export function hasReceivedInput(agentId: string): boolean {
  const session = sessions.get(agentId);
  return !session || session.receivedInput === true;
}

/** Assemble bracketed/chunked pastes before registering their diagnostic redaction. */
function rememberPtyInput(session: ManagedSession, data: string): void {
  if (session.logInputOverflow) return;
  session.logInput += data;
  if (session.logInput.length > 1024 * 1024) {
    session.logInputOverflow = true;
    session.logInput = '';
    return;
  }
  const pasting = session.logInput.includes('\x1b[200~') && !session.logInput.includes('\x1b[201~');
  if (pasting || !/[\r\n]/.test(data) && !session.logInput.includes('\x1b[201~')) return;
  session.logRedactor.rememberText(stripTerminalEscapes(session.logInput).replace(/\r\n?/g, '\n').trimEnd());
  session.logInput = '';
}

export function write(agentId: string, data: string): void {
  assertAgentWorkOpen();
  const session = sessions.get(agentId);
  if (!session) return;

  if (data.length > MAX_WRITE_LENGTH) {
    diag('core:pty', 'warn', 'Oversized PTY write rejected', { agentId, length: data.length, limit: MAX_WRITE_LENGTH });
    ptyWriteRejected('text');
    return;
  }

  if (data.length) session.receivedInput = true;
  rememberPtyInput(session, data);
  session.process.write(data);
}

/**
 * Write raw bytes to the PTY.  `data` is a binary string (one char per byte,
 * code points 0-255) as produced by xterm's `onBinary` — e.g. legacy X10
 * mouse reports.  Converting via latin1 keeps each char as a single byte;
 * the plain `write()` path would UTF-8 encode chars >= 0x80 into two bytes.
 */
export function writeBinary(agentId: string, data: string): void {
  assertAgentWorkOpen();
  const session = sessions.get(agentId);
  if (!session) return;

  if (data.length > MAX_WRITE_LENGTH) {
    diag('core:pty', 'warn', 'Oversized PTY binary write rejected', { agentId, length: data.length, limit: MAX_WRITE_LENGTH });
    ptyWriteRejected('binary');
    return;
  }

  if (data.length) session.receivedInput = true;
  if (data.length) session.logInputOverflow = true;
  session.process.write(Buffer.from(data, 'latin1'));
}

/** Record a PTY size change at the current output position. */
function logSize(session: ManagedSession, cols: number, rows: number): void {
  const log = session.sizeLog;
  const last = log[log.length - 1]!;
  if (last.cols === cols && last.rows === rows) return;
  if (last.seq === session.outputSeq) {
    // No output since the last change, so nothing was drawn at that size.
    if (log.length === 1) {
      log[0] = { seq: last.seq, cols, rows };
      return;
    }
    log.pop();
    const prev = log[log.length - 1]!;
    if (prev.cols === cols && prev.rows === rows) return;
  }
  log.push({ seq: session.outputSeq, cols, rows });
}

export function resize(agentId: string, cols: number, rows: number): void {
  const session = sessions.get(agentId);
  // Before the same-size check, so repeated requests are counted.
  if (session) renderDiag.recordResize(agentId, cols, rows);
  if (session && (session.cols !== cols || session.rows !== rows)) {
    // Every real change makes the child repaint (SIGWINCH, or a ConPTY
    // reflow), so same-size requests from extra fits stop here (#2322).
    session.cols = cols;
    session.rows = rows;
    logSize(session, cols, rows);
    session.process.resize(cols, rows);
    if (annexEventBus.isActive() || agentRegistry.get(agentId)?.runtime === 'pty') {
      headlessTerminal.resize(agentId, cols, rows);
    }
    // Send output produced at the old size first: terminals that follow the
    // PTY size apply the change between the two (#2322).
    flushPendingFor(IPC.PTY.DATA, agentId);
    broadcastToAllWindows(IPC.PTY.RESIZED, agentId, cols, rows);
  }
  // If there's a pending command, the terminal just sent its real size — fire it now.
  if (session) {
    flushPendingCommand(session);
  }
}

export function gracefulKill(agentId: string, exitCommand: string = '/exit\r'): void {
  const session = sessions.get(agentId);
  if (!session) return;

  // If a graceful kill is already in progress, no-op to prevent timer
  // overwrite races where concurrent calls orphan timer references.
  if (session.killing) return;

  session.killing = true;
  if (session.requireObservedExit) session.pendingCommand = undefined;
  agentKillRequested(agentId, 'other'); // no-op when the caller already named a trigger
  agentKillStage(agentId, 'exit_command');

  try {
    session.process.write(exitCommand);
  } catch {
    // already dead
  }

  // Capture the process reference so timer callbacks target the correct
  // instance even if the session is replaced by a new spawn.
  const proc = session.process;

  // Clear any existing kill timers from a prior rapid kill call
  if (session.eofTimer) { clearTimeout(session.eofTimer); session.eofTimer = undefined; }
  if (session.termTimer) { clearTimeout(session.termTimer); session.termTimer = undefined; }
  if (session.killTimer) { clearTimeout(session.killTimer); session.killTimer = undefined; }

  session.eofTimer = setTimeout(() => {
    const current = sessions.get(agentId);
    if (!current || current.process !== proc) return;
    agentKillStage(agentId, 'eof');
    try { proc.write('\x04'); } catch { /* dead */ }
  }, 3000);

  session.termTimer = setTimeout(() => {
    const current = sessions.get(agentId);
    if (!current || current.process !== proc) return;
    agentKillStage(agentId, 'sigterm');
    try { proc.kill('SIGTERM'); } catch { /* dead */ }
  }, 6000);

  session.killTimer = setTimeout(() => {
    const current = sessions.get(agentId);
    if (current && current.process === proc) {
      agentKillStage(agentId, 'sigkill');
      try { proc.kill(); } catch (error) {
        // A failed signal is not an exit. Keep the process tracked so strict
        // callers time out instead of acknowledging/deleting a live runtime.
        current.killing = false;
        diag('core:pty', 'warn', 'Failed to kill PTY', {
          agentId, error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      if (current.requireObservedExit) return;
      endSession(agentId, current, { code: 1, buffer: '', killed: true, tail: '' });
    }
  }, 9000);
}

export function kill(agentId: string): void {
  const session = sessions.get(agentId);
  if (session) {
    if (session.requireObservedExit) { stopCreatedProcessIfCurrent(agentId, processIdentity(agentId)!); return; }
    try { session.process.kill(); } catch { /* dead */ }
    agentKillRequested(agentId, 'other');
    agentRunKilled(agentId, 'sigkill');
    // The process's own exit event finds no session, so the run ends here.
    endKilledSession(agentId, session);
  }
}

export function killAll(exitCommand: string = '/exit\r'): Promise<void> {
  const ids = [...sessions.keys()];
  if (ids.length === 0) return Promise.resolve();

  for (const id of ids) {
    const session = sessions.get(id);
    if (!session) continue;
    if (session.requireObservedExit) { session.pendingCommand = undefined; session.killing = true; }
    agentKillRequested(id, 'shutdown');
    agentKillStage(id, 'exit_command');
    try {
      session.process.write(exitCommand);
    } catch {
      // ignore
    }
  }

  return new Promise<void>((resolve) => {
    setTimeout(() => {
      for (const id of ids) {
        const session = sessions.get(id);
        if (!session) continue;
        console.warn(`[pty-manager] killAll: process ${id} did not exit within grace period, sending SIGKILL`);
        try { session.process.kill(); } catch { /* dead */ }
        agentRunKilled(id, 'sigkill');
        if (!session.requireObservedExit) endKilledSession(id, session);
      }
      resolve();
    }, 2000);
  });
}
