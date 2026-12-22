import * as fs from 'fs';
import * as path from 'path';
import { BrowserWindow } from 'electron';
import picomatch from 'picomatch';
import { IPC } from '../../shared/ipc-channels';
import { tel } from '../telemetry/facade';
import { ATTR } from '../../shared/telemetry/attributes';
import { WATCH_NOISE_DIRS } from '../../shared/file-watch-noise';

const fileChangeListeners = new Set<() => void>();

/** Observe existing watches; subscribers never create additional filesystem watches. */
export function onWatchedFileChange(listener: () => void): () => void {
  fileChangeListeners.add(listener);
  return () => { fileChangeListeners.delete(listener); };
}

function notifyFileChange(): void {
  for (const listener of fileChangeListeners) {
    try { listener(); } catch {
      // telemetry-exempt: a subscriber must not interrupt watcher delivery.
    }
  }
}

type FileEventType = 'created' | 'modified' | 'deleted';

interface WatchEntry {
  watchId: string;
  glob: string;
  watcher: fs.FSWatcher;
  webContentsId: number;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  pendingEvents: Map<string, FileEventType>;
  sender: Electron.WebContents;
  destroyedListener: (() => void) | null;
}

/**
 * Active watches keyed by `${webContentsId}:${watchId}`. Watch IDs are minted
 * by per-renderer counters (e.g. `plugin:<id>:1`), so the same ID can arrive
 * from two windows — scoping by sender keeps one window from replacing or
 * stopping another window's watch.
 */
const activeWatches = new Map<string, WatchEntry>();

function watchKey(webContentsId: number, watchId: string): string {
  return `${webContentsId}:${watchId}`;
}

/** Debounce interval for batching file events (ms). */
const DEBOUNCE_MS = 200;

/** Maximum pending events before an immediate flush (prevents unbounded growth). */
const MAX_PENDING_EVENTS = 1000;

/** Most alternatives a glob's braces are expanded into when looking for folder names. */
const MAX_BRACE_ALTERNATIVES = 256;

/**
 * Expand `{a,b}` alternatives (nested ones too) into brace-free globs. Braces
 * without a comma are left alone, as is an unbalanced one. Returns null when
 * the glob would expand into more than MAX_BRACE_ALTERNATIVES.
 */
function expandBraces(glob: string): string[] | null {
  for (let open = glob.indexOf('{'); open >= 0; open = glob.indexOf('{', open + 1)) {
    let depth = 0;
    let close = -1;
    const cuts = [open];
    for (let i = open; i < glob.length && close < 0; i++) {
      if (glob[i] === '{') depth++;
      else if (glob[i] === '}') { if (--depth === 0) close = i; }
      else if (glob[i] === ',' && depth === 1) cuts.push(i);
    }
    if (close < 0) return [glob];
    if (cuts.length === 1) continue;
    cuts.push(close);
    const expanded: string[] = [];
    for (let i = 0; i + 1 < cuts.length; i++) {
      const rest = expandBraces(`${glob.slice(0, open)}${glob.slice(cuts[i] + 1, cuts[i + 1])}${glob.slice(close + 1)}`);
      if (!rest) return null;
      expanded.push(...rest);
      if (expanded.length > MAX_BRACE_ALTERNATIVES) return null;
    }
    return expanded;
  }
  return [glob];
}

/**
 * Whether one glob segment (no braces or slashes) is aimed at the folder `dir`:
 * it matches the name and starts or ends with literal text that is not only
 * punctuation. So `dist`, `dist*` and `*dist` name `dist`, but `*`, `**`, `?*`
 * and `.*` (any hidden folder) do not.
 */
function segmentNamesDir(segment: string, dir: string): boolean {
  if (!segment) return false;
  const lead = segment.split(/[*?[]/, 1)[0];
  const tail = segment.slice(Math.max(segment.lastIndexOf('*'), segment.lastIndexOf('?'), segment.lastIndexOf(']')) + 1);
  return (/\w/.test(lead) || /\w/.test(tail)) && picomatch(segment, { dot: true })(dir);
}

/**
 * What to do with a native event from the churn folders:
 * - `keep`: not churn.
 * - `drop`: inside one of the folders.
 * - `drop-unless-file`: the event is about an entry named like one of the
 *   folders, as a 'change'. A folder reports its own changes that way, but a
 *   plain file called `dist` does too, so the caller must look at what the
 *   entry is before dropping it.
 */
export type WatchNoiseVerdict = 'keep' | 'drop' | 'drop-unless-file';

/**
 * Classify native events against the folders in WATCH_NOISE_DIRS. `filename`
 * is relative to the watched directory, so a watch rooted inside such a folder
 * still reports it. So does a glob with a segment aimed at the folder: a
 * literal name (`**\/dist/**`), brace alternatives (`**\/{dist,build}/**`,
 * `{src,dist}/**`) or a name with a wildcard at one end (`**\/dist*\/**`). The
 * folder itself being added or removed ('rename') is reported too.
 */
export function compileWatchNoiseClassifier(glob: string): (eventType: string, filename: string) => WatchNoiseVerdict {
  const normalized = glob.replace(/\\/g, '/');
  const wildcard = normalized.split('/').findIndex((part) => /[*?{[]/.test(part));
  const named = new Set<string>();
  if (wildcard >= 0) {
    // Segments before the first wildcard are the watched directory itself.
    for (const alternative of expandBraces(normalized) ?? [normalized]) {
      for (const segment of alternative.split('/').slice(wildcard)) {
        for (const dir of WATCH_NOISE_DIRS) {
          if (segmentNamesDir(segment, dir)) named.add(dir);
        }
      }
    }
  }
  const excluded = new Set(WATCH_NOISE_DIRS.filter((dir) => !named.has(dir)));
  return (eventType, filename) => {
    const segments = filename.split(/[\\/]/);
    // Not a plain relative name; leave it to the caller's own checks.
    if (segments.includes('') || segments.includes('..')) return 'keep';
    const last = segments.length - 1;
    for (let i = 0; i < last; i++) {
      if (excluded.has(segments[i])) return 'drop';
    }
    if (!excluded.has(segments[last])) return 'keep';
    return eventType === 'rename' ? 'keep' : 'drop-unless-file';
  };
}

/**
 * Boolean form of compileWatchNoiseClassifier for callers that do not look at
 * entries: true unless the event is plainly not churn. A plain file named like
 * a churn folder is dropped here; the classifier lets callers tell.
 */
export function compileWatchNoiseFilter(glob: string): (eventType: string, filename: string) => boolean {
  const classify = compileWatchNoiseClassifier(glob);
  return (eventType, filename) => classify(eventType, filename) !== 'keep';
}

/** Whether `fullPath` is something other than a directory (a file, or a link to one). */
export async function isPlainFileEntry(fullPath: string): Promise<boolean> {
  try {
    return !(await fs.promises.stat(fullPath)).isDirectory();
  } catch {
    // telemetry-exempt: gone or unreadable means nothing to report; a removal arrives as a 'rename'.
    return false;
  }
}

/**
 * Flush pending events for a watch entry, sending them to the renderer.
 * Clears the debounce timer and the pending events map.
 */
function flushPendingEvents(entry: WatchEntry): void {
  if (entry.debounceTimer) {
    clearTimeout(entry.debounceTimer);
    entry.debounceTimer = null;
  }
  if (entry.sender.isDestroyed()) {
    stopWatch(entry.watchId, entry.webContentsId);
    return;
  }
  if (entry.pendingEvents.size > 0) {
    const events = Array.from(entry.pendingEvents, ([filePath, type]) => ({ type, path: filePath }));
    entry.pendingEvents.clear();
    try {
      notifyFileChange();
      entry.sender.send(IPC.FILE.WATCH_EVENT, { watchId: entry.watchId, events });
    } catch {
      stopWatch(entry.watchId, entry.webContentsId);
    }
  }
}

/**
 * Start watching a directory for changes matching a glob pattern.
 * Events are batched and sent to the renderer via IPC.
 */
export function startWatch(watchId: string, glob: string, sender: Electron.WebContents): void {
  // Capture the id up front — a destroyed webContents throws on property access.
  const webContentsId = sender.id;
  const key = watchKey(webContentsId, watchId);
  // Clean up this sender's existing watch with the same ID
  if (activeWatches.has(key)) {
    stopWatch(watchId, webContentsId);
  }

  // Extract the base directory from the glob (everything before the first wildcard)
  const baseDir = extractBaseDir(glob);
  if (!fs.existsSync(baseDir)) {
    tel.count('clubhouse.file_watch.errors', 1, [ATTR.errorType('base_missing')]);
    throw new Error(`Watch directory does not exist: ${baseDir}`);
  }

  const entry: WatchEntry = {
    watchId,
    glob,
    watcher: null as unknown as fs.FSWatcher,
    webContentsId,
    debounceTimer: null,
    pendingEvents: new Map(),
    sender,
    destroyedListener: null,
  };

  const isMatch = compileWatchGlob(glob);
  const classifyNoise = compileWatchNoiseClassifier(glob);
  // A later event for the same path supersedes an unfinished rename or entry
  // check, even if the later event has already been flushed when the check settles.
  const pathChecks = new Map<string, symbol>();

  // A glob naming one file watches the folder it is in, without recursing:
  // watching a file itself reports its own name, which the glob would not match.
  let watchDir = baseDir;
  let recursive = true;
  try {
    if (fs.statSync(baseDir).isFile()) {
      watchDir = path.dirname(baseDir);
      recursive = false;
    }
  } catch {
    // telemetry-exempt: vanished since the existence check; fs.watch below reports it.
  }

  try {
    const watcher = fs.watch(watchDir, { recursive }, async (eventType, filename) => {
      // Before the noise filter: a change under .git (a commit or checkout made
      // outside Clubhouse) must still drop cached git reads.
      notifyFileChange();
      if (!filename) return;
      const noise = classifyNoise(eventType, filename);
      if (noise === 'drop') return;

      const fullPath = path.join(watchDir, filename);

      // Filter: only forward events for paths matching the original glob
      if (!isMatch(fullPath)) return;

      // Map fs.watch event types to our FileEvent types
      let type: 'created' | 'modified' | 'deleted';
      if (eventType === 'rename') {
        const check = Symbol();
        pathChecks.set(fullPath, check);
        try {
          await fs.promises.access(fullPath);
          type = 'created';
        } catch {
          type = 'deleted';
        }
        if (activeWatches.get(key) !== entry || pathChecks.get(fullPath) !== check) return;
      } else if (noise === 'drop-unless-file') {
        // Named like a churn folder: its own 'change' is churn, a plain file's is not.
        const check = Symbol();
        pathChecks.set(fullPath, check);
        const isFile = await isPlainFileEntry(fullPath);
        if (activeWatches.get(key) !== entry || pathChecks.get(fullPath) !== check) return;
        if (!isFile) {
          pathChecks.delete(fullPath);
          return;
        }
        type = 'modified';
      } else {
        type = 'modified';
      }

      pathChecks.delete(fullPath);
      entry.pendingEvents.set(fullPath, type);

      // Flush immediately if cap reached (prevents unbounded growth)
      if (entry.pendingEvents.size >= MAX_PENDING_EVENTS) {
        flushPendingEvents(entry);
        return;
      }

      // Debounce — batch events
      if (entry.debounceTimer) {
        clearTimeout(entry.debounceTimer);
      }
      entry.debounceTimer = setTimeout(() => flushPendingEvents(entry), DEBOUNCE_MS);
    });

    entry.watcher = watcher;
    activeWatches.set(key, entry);

    // The OS can fail a live watch (a watched folder deleted, EPERM on Windows).
    // Unhandled, an 'error' event is an uncaught exception in the main process.
    watcher.on('error', () => {
      tel.count('clubhouse.file_watch.errors', 1, [ATTR.errorType('watcher_error')]);
      if (activeWatches.get(key) === entry) stopWatch(watchId, webContentsId);
    });

    // Automatically clean up when the sender webContents is destroyed
    const destroyedListener = () => {
      stopWatch(watchId, webContentsId);
    };
    entry.destroyedListener = destroyedListener;
    sender.once('destroyed', destroyedListener);
  } catch (err) {
    tel.count('clubhouse.file_watch.errors', 1, [ATTR.errorType('create_failed')]);
    throw new Error(`Failed to start file watcher: ${(err as Error).message}`);
  }
}

/** Stop a file watch by ID, scoped to the webContents that started it. */
export function stopWatch(watchId: string, webContentsId: number): void {
  const key = watchKey(webContentsId, watchId);
  const entry = activeWatches.get(key);
  if (!entry) return;

  if (entry.debounceTimer) {
    clearTimeout(entry.debounceTimer);
  }
  if (entry.destroyedListener) {
    entry.sender.removeListener('destroyed', entry.destroyedListener);
    entry.destroyedListener = null;
  }
  try {
    entry.watcher.close();
  } catch {
    // Already closed
  }
  activeWatches.delete(key);
}

/** Stop all watches (cleanup on window close). */
export function stopAllWatches(): void {
  const entries = [...activeWatches.values()];
  for (const entry of entries) {
    stopWatch(entry.watchId, entry.webContentsId);
  }
}

/** Clean up watches when a window is closed. */
export function cleanupWatchesForWindow(win: BrowserWindow): void {
  cleanupWatchesForWebContents(win.webContents.id);
}

/** The same, for a window that is already gone. */
export function cleanupWatchesForWebContents(webContentsId: number): void {
  const toStop = [...activeWatches.values()]
    .filter((entry) => entry.webContentsId === webContentsId)
    .map((entry) => entry.watchId);
  for (const watchId of toStop) {
    stopWatch(watchId, webContentsId);
  }
}

/** @internal Exported for tests only. */
export { activeWatches as _activeWatches, watchKey as _watchKey, MAX_PENDING_EVENTS };

/** Return the number of currently active watches (for testing). */
export function getActiveWatchCount(): number {
  return activeWatches.size;
}

/**
 * Compile a watch glob for matching full paths from fs.watch. On Windows a
 * backslash is a path separator, but picomatch reads it as an escape in a glob
 * and won't match it in a path, so both sides use forward slashes there.
 */
export function compileWatchGlob(glob: string): (filePath: string) => boolean {
  if (process.platform !== 'win32') return picomatch(glob);
  const isMatch = picomatch(glob.replace(/\\/g, '/'));
  return (filePath) => isMatch(filePath.replace(/\\/g, '/'));
}

/**
 * Extract the base directory from a glob pattern.
 * Handles both POSIX and Windows path separators.
 * e.g., "/home/user/project/src/**\/*.ts" → "/home/user/project/src"
 *      "C:\Users\project\src\**\*.ts"    → "C:/Users/project/src"
 */
export function extractBaseDir(glob: string): string {
  // Normalize backslashes to forward slashes for consistent splitting.
  // Windows fs APIs accept forward slashes, so we can safely keep them.
  const normalized = glob.replace(/\\/g, '/');
  const parts = normalized.split('/');
  const baseParts: string[] = [];
  for (const part of parts) {
    if (part.includes('*') || part.includes('?') || part.includes('{') || part.includes('[')) {
      break;
    }
    baseParts.push(part);
  }
  const base = baseParts.join('/');
  if (!base && !glob.startsWith('*') && !glob.startsWith('?') && !glob.startsWith('{') && !glob.startsWith('[')) {
    console.warn(`extractBaseDir: Could not extract base from glob "${glob}", falling back to '.'`);
  }
  return base || '.';
}
