import * as fs from 'fs';
import * as path from 'path';
import { BrowserWindow } from 'electron';
import picomatch from 'picomatch';
import { IPC } from '../../shared/ipc-channels';
import { tel } from '../telemetry/facade';
import { ATTR } from '../../shared/telemetry/attributes';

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

/**
 * Folders whose contents churn during installs, git operations and builds. The
 * file tree and search already skip them.
 */
const NOISE_DIRS = ['node_modules', '.git', '.webpack', 'dist', '.next', '__pycache__'];

/**
 * Returns whether a native event is churn from one of those folders. `filename`
 * is relative to the watched directory, so a watch rooted inside such a folder
 * still reports it, as does a glob that names the folder (a dist folder anywhere,
 * say). The folder itself being added or removed ('rename') is reported too.
 */
export function compileWatchNoiseFilter(glob: string): (eventType: string, filename: string) => boolean {
  const parts = glob.split(/[\\/]/);
  const wildcard = parts.findIndex((part) => /[*?{[]/.test(part));
  const named = wildcard < 0 ? [] : parts.slice(wildcard);
  const excluded = new Set(NOISE_DIRS.filter((dir) => !named.includes(dir)));
  return (eventType, filename) => {
    const segments = filename.split(/[\\/]/);
    // Not a plain relative name; leave it to the caller's own checks.
    if (segments.includes('') || segments.includes('..')) return false;
    return segments.some((segment, i) => excluded.has(segment)
      && (i < segments.length - 1 || eventType !== 'rename'));
  };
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
  const isNoise = compileWatchNoiseFilter(glob);
  // A later event for the same path supersedes an unfinished rename check,
  // even if the later event has already been flushed when the check settles.
  const renameChecks = new Map<string, symbol>();

  try {
    const watcher = fs.watch(baseDir, { recursive: true }, async (eventType, filename) => {
      // Before the noise filter: a change under .git (a commit or checkout made
      // outside Clubhouse) must still drop cached git reads.
      notifyFileChange();
      if (!filename || isNoise(eventType, filename)) return;

      const fullPath = path.join(baseDir, filename);

      // Filter: only forward events for paths matching the original glob
      if (!isMatch(fullPath)) return;

      // Map fs.watch event types to our FileEvent types
      let type: 'created' | 'modified' | 'deleted';
      if (eventType === 'rename') {
        const check = Symbol();
        renameChecks.set(fullPath, check);
        try {
          await fs.promises.access(fullPath);
          type = 'created';
        } catch {
          type = 'deleted';
        }
        if (activeWatches.get(key) !== entry || renameChecks.get(fullPath) !== check) return;
      } else {
        type = 'modified';
      }

      renameChecks.delete(fullPath);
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
  const webContentsId = win.webContents.id;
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
