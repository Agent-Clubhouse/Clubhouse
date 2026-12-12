/**
 * Headless terminal manager — maintains a virtual xterm for each PTY session
 * so the Annex server can serve processed terminal state (visible lines +
 * scrollback) instead of raw escape-sequence buffers.
 *
 * Raw buffer replay into a fresh xterm causes visual artifacts (alt-screen
 * enter/exit, screen clears, cursor jumps) that make the remote terminal
 * look nothing like what the satellite user sees. By processing output
 * through a headless xterm in real time, we can serialize the terminal
 * state exactly as it would appear if the user were local.
 *
 * Writes, resizes and snapshots go through one ordered queue: xterm's own
 * write buffer, which parses writes in order and runs each write's callback
 * before parsing the next one. A resize is applied from such a callback, so
 * it lands after everything written before it is parsed and before anything
 * written after it (#2381). Resizing at once would reflow output that xterm
 * hasn't parsed yet at the new size.
 */
import { Terminal } from '@xterm/headless';
import { SerializeAddon } from '@xterm/addon-serialize';
import type { WindowsPtyInfo } from '../../shared/windows-pty';
import { snapshotSegments, type PtyBufferSnapshot } from '../../shared/pty-snapshot';

interface HeadlessSession {
  terminal: Terminal;
  serializer: SerializeAddon;
  /** Output seq at the end of the last chunk fed, if the caller tracks one. */
  seq: number | undefined;
  /** Pending `snapshot` calls, settled if the terminal is disposed first. */
  waiters: Set<() => void>;
  /** The size once everything queued is parsed: the last resize asked for. */
  cols: number;
  rows: number;
}

export interface HeadlessOptions {
  cols?: number;
  rows?: number;
  /** xterm's `windowsPty` hint for the PTY this mirrors (#2320, #2352). */
  windowsPty?: WindowsPtyInfo;
}

const sessions = new Map<string, HeadlessSession>();

/** Default dimensions, used when the caller does not know the PTY's size. */
const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 30;
/** Max scrollback lines kept by headless terminals. */
const SCROLLBACK_LINES = 10_000;

function create(agentId: string, options: HeadlessOptions): HeadlessSession {
  const terminal = new Terminal({
    cols: options.cols ?? DEFAULT_COLS,
    rows: options.rows ?? DEFAULT_ROWS,
    scrollback: SCROLLBACK_LINES,
    allowProposedApi: true,
    ...(options.windowsPty && { windowsPty: { ...options.windowsPty } }),
  });

  const serializer = new SerializeAddon();
  terminal.loadAddon(serializer);

  const session: HeadlessSession = { terminal, serializer, seq: undefined, waiters: new Set(), cols: terminal.cols, rows: terminal.rows };
  sessions.set(agentId, session);
  return session;
}

/**
 * Create the headless terminal for a PTY session if it does not exist yet.
 * Pass the PTY's current size so the mirror wraps output like the PTY does
 * (#2325). An existing terminal is left as it is. Returns whether it created
 * one.
 */
export function ensure(agentId: string, options: HeadlessOptions = {}): boolean {
  if (sessions.has(agentId)) return false;
  create(agentId, options);
  return true;
}

/**
 * Replace a session's headless terminal with an empty one. Size and
 * `windowsPty` default to the replaced terminal's.
 */
export function reset(agentId: string, options: HeadlessOptions = {}): void {
  const old = sessions.get(agentId);
  const merged: HeadlessOptions = {
    cols: options.cols ?? old?.cols,
    rows: options.rows ?? old?.rows,
    windowsPty: options.windowsPty ?? (old?.terminal.options.windowsPty?.backend
      ? old.terminal.options.windowsPty as WindowsPtyInfo
      : undefined),
  };
  dispose(agentId);
  create(agentId, merged);
}

/**
 * Feed PTY output into the headless terminal. Call this every time
 * the PTY emits data (alongside the normal buffer/broadcast path).
 * `seq` is the output seq at the end of `data`; `snapshot` reports it.
 */
export function feedData(agentId: string, data: string, seq?: number, onScreen?: (screen: string) => void): void {
  const session = sessions.get(agentId) ?? create(agentId, {});
  write(agentId, session, data, onScreen);
  if (seq !== undefined) session.seq = seq;
}

function write(agentId: string, session: HeadlessSession, data: string, onScreen?: (screen: string) => void): void {
  if (!onScreen) session.terminal.write(data);
  else session.terminal.write(data, () => {
    if (sessions.get(agentId) !== session) return;
    const buffer = session.terminal.buffer.active;
    const lines: string[] = [];
    for (let y = Math.max(0, session.terminal.rows - 80); y < session.terminal.rows; y++) {
      lines.push(buffer.getLine(buffer.baseY + y)?.translateToString(true).slice(0, 512) ?? '');
    }
    onScreen(lines.join('\n').slice(-16_384));
  });
}

/** Queue a resize behind everything written so far (see the top of this file). */
function queueResize(session: HeadlessSession, cols: number, rows: number): void {
  if (session.cols === cols && session.rows === rows) return;
  session.cols = cols;
  session.rows = rows;
  // A disposed terminal never runs it, and nothing written later is parsed before it.
  session.terminal.write('', () => { session.terminal.resize(cols, rows); });
}

/**
 * Resize the headless terminal to match the live PTY dimensions, once
 * everything fed before is parsed. Call this whenever pty:resize is processed.
 */
export function resize(agentId: string, cols: number, rows: number): void {
  const session = sessions.get(agentId);
  if (session) queueResize(session, cols, rows);
}

/**
 * Replace the session's terminal with one built from a PTY buffer snapshot,
 * each recorded segment written at the size it was drawn at (#2354, #2381),
 * ending at the snapshot's last size. Everything is queued at once, so live
 * output and resizes that follow land after the replay, in order. A snapshot
 * without sizes is written at `options.cols`/`rows`.
 */
export function feedSnapshot(
  agentId: string,
  snapshot: PtyBufferSnapshot,
  options: HeadlessOptions & { onScreen?: (screen: string) => void } = {},
): void {
  const segments = snapshotSegments(snapshot);
  const first = segments.find((segment) => segment.cols && segment.rows);
  const { onScreen, ...size } = options;
  reset(agentId, { ...size, ...(first && { cols: first.cols, rows: first.rows }) });
  const session = sessions.get(agentId)!;
  segments.forEach((segment, i) => {
    if (segment.cols && segment.rows) queueResize(session, segment.cols, segment.rows);
    const last = i === segments.length - 1;
    if (segment.data || (onScreen && last)) write(agentId, session, segment.data, last ? onScreen : undefined);
  });
  session.seq = snapshot.seq;
}

/** The headless terminal's size once what is queued is parsed, or undefined when there is none. */
export function getSize(agentId: string): { cols: number; rows: number } | undefined {
  const session = sessions.get(agentId);
  return session ? { cols: session.cols, rows: session.rows } : undefined;
}

export interface SnapshotLimit {
  /** The most the data can be once it's a JSON string, in UTF-8 bytes. */
  maxEncodedBytes: number;
}

export interface TerminalSnapshot {
  data: string;
  seq: number | undefined;
  /** How many lines of scrollback are in `data`, when a limit left some out. */
  scrollbackLines?: number;
}

/**
 * Serialize with as much recent scrollback as fits. Taking lines off the serializer,
 * rather than cutting its output, keeps the state valid: the screen, cursor and
 * modes are always whole, and no escape sequence or character is split. Each try
 * aims a little under what the last one's size suggests, so this takes few of them,
 * and it only runs at all for a terminal over the limit.
 */
function serializeWithin(serializer: SerializeAddon, maxEncodedBytes?: number): { data: string; scrollbackLines?: number } {
  let lines = SCROLLBACK_LINES;
  let data = serializer.serialize({ scrollback: lines });
  if (maxEncodedBytes === undefined) return { data };
  let bytes = Buffer.byteLength(JSON.stringify(data));
  if (bytes <= maxEncodedBytes) return { data };
  while (bytes > maxEncodedBytes && lines > 0) {
    const aimed = Math.floor(lines * (maxEncodedBytes / bytes) * 0.9);
    lines = aimed < lines && aimed > 0 ? aimed : Math.floor(lines / 2);
    data = serializer.serialize({ scrollback: lines });
    bytes = Buffer.byteLength(JSON.stringify(data));
  }
  return { data, scrollbackLines: lines };
}

/**
 * Serialize the terminal once everything fed so far has been parsed, with
 * the seq of the last chunk fed. xterm parses writes asynchronously, so a
 * synchronous `serialize` can miss recent output that `seq` already counts.
 * Resolves to null when there is no headless terminal for the session.
 */
export function snapshot(agentId: string, limit?: SnapshotLimit): Promise<TerminalSnapshot | null> {
  const session = sessions.get(agentId);
  if (!session) return Promise.resolve(null);
  const seq = session.seq;
  return new Promise((resolve) => {
    // A disposed terminal never runs its write callbacks. Retry once the
    // reset (if that is what disposed it) has created the replacement.
    const abandon = () => resolve(Promise.resolve().then(() => snapshot(agentId, limit)));
    session.waiters.add(abandon);
    // The callback runs right after everything written before it is parsed
    // and before anything written after it, so the buffer matches `seq`.
    session.terminal.write('', () => {
      session.waiters.delete(abandon);
      resolve({ ...serializeWithin(session.serializer, limit?.maxEncodedBytes), seq });
    });
  });
}

/**
 * Raw PTY output as a serialized terminal within a byte limit, for when there's no
 * mirror to ask. It can only rebuild what the output still holds, so modes set before
 * it are gone, but it's a real screen and cursor. Null if even the screen is over.
 */
export async function serializeRawWithin(
  raw: string,
  options: { cols?: number; rows?: number; maxEncodedBytes: number },
): Promise<{ data: string; scrollbackLines?: number } | null> {
  const terminal = new Terminal({
    cols: options.cols ?? DEFAULT_COLS,
    rows: options.rows ?? DEFAULT_ROWS,
    scrollback: SCROLLBACK_LINES,
    allowProposedApi: true,
  });
  const serializer = new SerializeAddon();
  terminal.loadAddon(serializer);
  try {
    await new Promise<void>((resolve) => terminal.write(raw, resolve));
    const fitted = serializeWithin(serializer, options.maxEncodedBytes);
    return Buffer.byteLength(JSON.stringify(fitted.data)) <= options.maxEncodedBytes ? fitted : null;
  } finally {
    serializer.dispose();
    terminal.dispose();
  }
}

/**
 * Serialize the full terminal state: scrollback + visible buffer.
 * Returns a string that can be written directly to a fresh xterm on the
 * controller to reproduce the exact visual state.
 */
export function serialize(agentId: string): string {
  const session = sessions.get(agentId);
  if (!session) return '';
  return session.serializer.serialize({ scrollback: SCROLLBACK_LINES });
}

/**
 * Dispose the headless terminal for a session (on PTY exit).
 */
export function dispose(agentId: string): void {
  const session = sessions.get(agentId);
  if (session) {
    session.serializer.dispose();
    session.terminal.dispose();
    sessions.delete(agentId);
    for (const abandon of session.waiters) abandon();
    session.waiters.clear();
  }
}

/**
 * Dispose all headless terminals (shutdown).
 */
export function disposeAll(): void {
  for (const [id] of sessions) {
    dispose(id);
  }
}
