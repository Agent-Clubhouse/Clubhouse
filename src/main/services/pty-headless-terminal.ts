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
import type { Terminal as HeadlessTerminal } from '@xterm/headless';
import type { SerializeAddon as HeadlessSerializeAddon } from '@xterm/addon-serialize';
import type { WindowsPtyInfo } from '../../shared/windows-pty';
import { snapshotSegments, type PtyBufferSnapshot } from '../../shared/pty-snapshot';
import { appLog } from './log-service';

interface XtermModules {
  Terminal: typeof HeadlessTerminal;
  SerializeAddon: typeof HeadlessSerializeAddon;
}

let loadedXterm: XtermModules | null = null;
let loadingXterm: Promise<XtermModules> | null = null;

function resolveExport<T>(mod: Record<string, unknown>, key: string): T {
  const direct = mod[key];
  if (direct) return direct as T;
  const fallback = (mod.default as Record<string, unknown> | undefined)?.[key];
  if (fallback) return fallback as T;
  throw new Error(`Missing export ${key} from xterm module`);
}

function loadXterm(): Promise<XtermModules> {
  if (loadedXterm) return Promise.resolve(loadedXterm);
  if (!loadingXterm) {
    const pending = Promise.all([
      import(/* webpackChunkName: "xterm-headless" */ '@xterm/headless'),
      import(/* webpackChunkName: "xterm-headless" */ '@xterm/addon-serialize'),
    ]).then(([headless, serialize]) => {
      const mods: XtermModules = {
        Terminal: resolveExport<typeof HeadlessTerminal>(headless as unknown as Record<string, unknown>, 'Terminal'),
        SerializeAddon: resolveExport<typeof HeadlessSerializeAddon>(serialize as unknown as Record<string, unknown>, 'SerializeAddon'),
      };
      loadedXterm = mods;
      return mods;
    }).finally(() => {
      if (loadingXterm === pending) loadingXterm = null;
    });
    loadingXterm = pending;
  }
  return loadingXterm;
}

/** Preload the headless xterm chunk so subsequent sessions start synchronously. */
export async function preloadHeadlessXterm(): Promise<void> {
  await loadXterm();
}

type PendingOp =
  | { kind: 'write'; data: string; onScreen?: (screen: string) => void }
  | { kind: 'resize'; cols: number; rows: number }
  | {
      kind: 'snapshot';
      seq: number | undefined;
      limit: SnapshotLimit | undefined;
      resolve: (snap: TerminalSnapshot | null) => void;
      abandon: () => void;
    };

interface HeadlessSession {
  terminal: HeadlessTerminal | null;
  serializer: HeadlessSerializeAddon | null;
  /** Initial dimensions and Windows PTY hint used once the xterm chunk loads. */
  initialCols: number;
  initialRows: number;
  windowsPty: WindowsPtyInfo | undefined;
  /** Operations queued while the xterm chunk is loading on first use. */
  pendingOps: PendingOp[];
  /** Output seq at the end of the last chunk fed, if the caller tracks one. */
  seq: number | undefined;
  /** Pending `snapshot` calls, settled if the terminal is disposed first. */
  waiters: Set<() => void>;
  /** The size once everything queued is parsed: the last resize asked for. */
  cols: number;
  rows: number;
  disposed: boolean;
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

function createTerminal(mods: XtermModules, options: HeadlessOptions): { terminal: HeadlessTerminal; serializer: HeadlessSerializeAddon } {
  const terminal = new mods.Terminal({
    cols: options.cols ?? DEFAULT_COLS,
    rows: options.rows ?? DEFAULT_ROWS,
    scrollback: SCROLLBACK_LINES,
    allowProposedApi: true,
    ...(options.windowsPty && { windowsPty: { ...options.windowsPty } }),
  });

  const serializer = new mods.SerializeAddon();
  try {
    terminal.loadAddon(serializer);
  } catch (err) {
    serializer.dispose();
    terminal.dispose();
    throw err;
  }
  return { terminal, serializer };
}

function writeLive(agentId: string, session: HeadlessSession, terminal: HeadlessTerminal, data: string, onScreen?: (screen: string) => void): void {
  if (!onScreen) terminal.write(data);
  else terminal.write(data, () => {
    if (session.disposed || sessions.get(agentId) !== session) return;
    const buffer = terminal.buffer.active;
    const lines: string[] = [];
    for (let y = Math.max(0, terminal.rows - 80); y < terminal.rows; y++) {
      lines.push(buffer.getLine(buffer.baseY + y)?.translateToString(true).slice(0, 512) ?? '');
    }
    onScreen(lines.join('\n').slice(-16_384));
  });
}

function attachTerminal(agentId: string, session: HeadlessSession, mods: XtermModules): void {
  if (session.disposed || sessions.get(agentId) !== session || session.terminal) return;
  const { terminal, serializer } = createTerminal(mods, {
    cols: session.initialCols,
    rows: session.initialRows,
    windowsPty: session.windowsPty,
  });
  session.terminal = terminal;
  session.serializer = serializer;
  const ops = session.pendingOps.splice(0);
  if (!ops.some((op) => op.kind === 'resize')) {
    session.cols = terminal.cols;
    session.rows = terminal.rows;
  }
  for (const op of ops) {
    if (session.disposed || sessions.get(agentId) !== session) break;
    if (op.kind === 'write') {
      writeLive(agentId, session, terminal, op.data, op.onScreen);
    } else if (op.kind === 'resize') {
      terminal.write('', () => {
        if (!session.disposed && sessions.get(agentId) === session) terminal.resize(op.cols, op.rows);
      });
    } else {
      terminal.write('', () => {
        if (session.disposed || sessions.get(agentId) !== session) return;
        session.waiters.delete(op.abandon);
        op.resolve({ ...serializeWithin(serializer, op.limit?.maxEncodedBytes), seq: op.seq });
      });
    }
  }
}

function failSessionLoad(agentId: string, session: HeadlessSession, err: unknown): void {
  if (session.disposed || sessions.get(agentId) !== session) return;
  appLog('core:pty', 'error', 'Failed to load headless xterm chunk', {
    meta: { agentId, error: err instanceof Error ? err.message : String(err) },
  });
  session.disposed = true;
  session.pendingOps.length = 0;
  session.serializer?.dispose();
  session.terminal?.dispose();
  sessions.delete(agentId);
  for (const abandon of session.waiters) abandon();
  session.waiters.clear();
}

function create(agentId: string, options: HeadlessOptions): HeadlessSession {
  const initialCols = options.cols ?? DEFAULT_COLS;
  const initialRows = options.rows ?? DEFAULT_ROWS;
  const windowsPty = options.windowsPty ? { ...options.windowsPty } : undefined;
  const live = loadedXterm ? createTerminal(loadedXterm, { cols: initialCols, rows: initialRows, windowsPty }) : null;
  const session: HeadlessSession = {
    terminal: live?.terminal ?? null,
    serializer: live?.serializer ?? null,
    initialCols,
    initialRows,
    windowsPty,
    pendingOps: [],
    seq: undefined,
    waiters: new Set(),
    cols: live?.terminal.cols ?? initialCols,
    rows: live?.terminal.rows ?? initialRows,
    disposed: false,
  };
  sessions.set(agentId, session);
  if (!live) {
    void loadXterm()
      .then((mods) => attachTerminal(agentId, session, mods))
      .catch((err) => failSessionLoad(agentId, session, err));
  }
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
    windowsPty: options.windowsPty ?? old?.windowsPty,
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
  if (!session.terminal) {
    session.pendingOps.push({ kind: 'write', data, onScreen });
    return;
  }
  writeLive(agentId, session, session.terminal, data, onScreen);
}

/** Queue a resize behind everything written so far (see the top of this file). */
function queueResize(session: HeadlessSession, cols: number, rows: number): void {
  if (session.cols === cols && session.rows === rows) return;
  session.cols = cols;
  session.rows = rows;
  if (!session.terminal) {
    session.pendingOps.push({ kind: 'resize', cols, rows });
    return;
  }
  const terminal = session.terminal;
  // A disposed terminal never runs it, and nothing written later is parsed before it.
  terminal.write('', () => { terminal.resize(cols, rows); });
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
function serializeWithin(serializer: HeadlessSerializeAddon, maxEncodedBytes?: number): { data: string; scrollbackLines?: number } {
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
    if (!session.terminal || !session.serializer) {
      session.pendingOps.push({ kind: 'snapshot', seq, limit, resolve, abandon });
      return;
    }
    const serializer = session.serializer;
    // The callback runs right after everything written before it is parsed
    // and before anything written after it, so the buffer matches `seq`.
    session.terminal.write('', () => {
      if (session.disposed || sessions.get(agentId) !== session) return;
      session.waiters.delete(abandon);
      resolve({ ...serializeWithin(serializer, limit?.maxEncodedBytes), seq });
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
  let mods: XtermModules;
  try {
    mods = await loadXterm();
  } catch (err) {
    // telemetry-exempt: logged as an error; no snapshot is returned and the caller falls back
    appLog('core:pty', 'error', 'Failed to load headless xterm chunk for raw snapshot', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
    return null;
  }
  const { terminal, serializer } = createTerminal(mods, { cols: options.cols, rows: options.rows });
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
 * Dispose the headless terminal for a session (on PTY exit).
 */
export function dispose(agentId: string): void {
  const session = sessions.get(agentId);
  if (session) {
    session.disposed = true;
    session.pendingOps.length = 0;
    session.serializer?.dispose();
    session.terminal?.dispose();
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

/** Reset cached xterm modules (tests only). */
export function _resetXtermLoaderForTesting(): void {
  disposeAll();
  loadedXterm = null;
  loadingXterm = null;
}
