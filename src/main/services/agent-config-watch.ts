/** Noticing that something else changed a project's `agents.json`, and telling that apart from the app's own writes. */
import * as fs from 'fs';
import { type CacheEntry, configCache, dropCacheEntry, invalidateColdWrites, notifyAgentConfigChanged } from './agent-config-cache';
import { clubhouseDir } from './agent-worktree-plan';
import { agentsConfigPath, agentsFileSignature, hashAgentsFile } from './agents-file';
import { appLog } from './log-service';
import { type BackstopWatch, watchWithBackstop } from './watch-with-backstop';
import { errorText } from '../../shared/error-text';

/**
 * A project's agents.json watcher. It stays open across its own events and
 * cache clears (#2729): macOS can deliver events late or drop them when a
 * watcher in the process opens or closes, so reopening on every event made
 * later hand edits easy to miss. Its periodic check is the backstop for a lost event.
 */
interface ConfigWatch {
  /** A failed watcher is reopened by the next read, write or check. */
  watch: BackstopWatch;
  /** agents.json as last seen: inode, size and mtime, 'missing', or null before the first look. */
  signature: string | null;
  /** Content fingerprint of the app's most recent write to agents.json (#4781). */
  lastSelfWrite: { hash: string; bytes: number; diskSnapshot: string } | null;
}

export const configWatchers = new Map<string, ConfigWatch>();

/** Why each project's folder couldn't be watched, as last logged. Every read tries again, so only a new reason is logged. */
export const loggedWatchFailures = new Map<string, string>();

/**
 * How often a watched agents.json is checked for a change the watcher missed.
 * The watcher stays the fast path; this bounds how late a missed edit is seen.
 */
export const AGENTS_FILE_CHECK_INTERVAL_MS = 5_000;

export function ensureConfigWatcher(projectPath: string): void {
  const previous = configWatchers.get(projectPath);
  if (previous) {
    // The check kept what it last saw, so a change in between is still found.
    const wasArmed = previous.watch.isArmed();
    if (!wasArmed && !previous.watch.arm()) return;
    loggedWatchFailures.delete(projectPath);
    if (!wasArmed && previous.signature === null) void refreshAgentsFileSignature(previous, projectPath);
    return;
  }
  const warnWatchFailed = (err: unknown): void => {
    const error = errorText(err);
    if (loggedWatchFailures.get(projectPath) === error) return;
    loggedWatchFailures.set(projectPath, error);
    appLog('core:agent-config', 'warn', 'Failed to watch agents.json for external changes', { meta: { projectPath, error } });
  };
  // This project's entry, while it is still the one for this watch.
  const current = (): ConfigWatch | undefined => {
    const watched = configWatchers.get(projectPath);
    return watched?.watch === handle ? watched : undefined;
  };
  const handle: BackstopWatch = watchWithBackstop(clubhouseDir(projectPath), () => {
    onAgentsFileChanged(projectPath);
    const watched = current();
    if (watched) void refreshAgentsFileSignature(watched, projectPath);
  }, {
    intervalMs: AGENTS_FILE_CHECK_INTERVAL_MS,
    filter: (filename) => filename === 'agents.json',
    onBackstop: () => {
      const watched = current();
      return watched && checkAgentsFile(projectPath, watched);
    },
    onArmError: warnWatchFailed,
    onWatchError: (err) => {
      warnWatchFailed(err);
      if (current()) onConfigWatcherFailed(projectPath);
    },
  });
  // No folder to watch yet: the next read or write tries again.
  if (!handle.isArmed()) {
    handle.stop();
    return;
  }
  loggedWatchFailures.delete(projectPath);
  const watched: ConfigWatch = { watch: handle, signature: null, lastSelfWrite: null };
  configWatchers.set(projectPath, watched);
  void refreshAgentsFileSignature(watched, projectPath);
}

/**
 * A watcher that errored reports nothing more. Its check keeps running, so an
 * idle project still sees hand edits, and reopens the watcher; drop a clean
 * cache entry, so the next read loads the file again.
 */
function onConfigWatcherFailed(projectPath: string): void {
  const entry = configCache.get(projectPath);
  if (entry && !entry.dirty && !entry.pendingFlush) dropCacheEntry(projectPath, entry);
}

/** Whether text just read from agents.json is byte for byte what the app wrote last, so it needs no parsing. */
export function isOwnAgentsText(projectPath: string, entry: CacheEntry, text: string): boolean {
  const selfWrite = configWatchers.get(projectPath)?.lastSelfWrite;
  return !!selfWrite && selfWrite.diskSnapshot === entry.diskSnapshot && hashAgentsFile(text) === selfWrite.hash;
}

/** Whether agents.json on disk still matches the app's own most recent flush (#4781). */
function isOwnAgentsWrite(projectPath: string, entry: CacheEntry): boolean {
  const selfWrite = configWatchers.get(projectPath)?.lastSelfWrite;
  if (!selfWrite || selfWrite.diskSnapshot !== entry.diskSnapshot) return false;
  try {
    const configPath = agentsConfigPath(projectPath);
    const stats = fs.lstatSync(configPath);
    if (!stats.isFile() || stats.size !== selfWrite.bytes) return false;
    const raw = fs.readFileSync(configPath);
    return hashAgentsFile(raw) === selfWrite.hash;
  } catch {
    // telemetry-exempt: unreadable or missing agents.json just means not our own write; caller treats it as an external change
    return false;
  }
}

/** An external change to agents.json: drop a clean cache entry and tell listeners. The watcher stays open. */
function onAgentsFileChanged(projectPath: string): void {
  const entry = configCache.get(projectPath);
  if (entry && !entry.dirty && !entry.pendingFlush) {
    if (isOwnAgentsWrite(projectPath, entry)) return;
    const watched = configWatchers.get(projectPath);
    if (watched) watched.lastSelfWrite = null;
    dropCacheEntry(projectPath, entry);
  }
  invalidateColdWrites(projectPath);
  notifyAgentConfigChanged(projectPath);
}

/** Looks at agents.json still in flight, so a test can wait for them rather than guess how long a stat takes. */
const agentsFileLookups = new Set<Promise<void>>();

function trackLookup(lookup: Promise<void>): Promise<void> {
  agentsFileLookups.add(lookup);
  void lookup.finally(() => agentsFileLookups.delete(lookup));
  return lookup;
}

/** Test hook: resolves once no look at a watched agents.json is in flight. */
export async function settleAgentsFileChecksForTests(): Promise<void> {
  while (agentsFileLookups.size > 0) await Promise.allSettled([...agentsFileLookups]);
}

export function refreshAgentsFileSignature(watched: ConfigWatch, projectPath: string): Promise<void> {
  return trackLookup((async () => {
    const signature = await agentsFileSignature(projectPath);
    if (signature !== null && configWatchers.get(projectPath) === watched) watched.signature = signature;
  })());
}

/** The backstop: a change the watcher didn't report, found by looking at the file. */
function checkAgentsFile(projectPath: string, watched: ConfigWatch): Promise<void> {
  return trackLookup((async () => {
    const signature = await agentsFileSignature(projectPath);
    if (signature === null || configWatchers.get(projectPath) !== watched) return;
    const previous = watched.signature;
    watched.signature = signature;
    if (previous === null || previous === signature) return;
    appLog('core:agent-config', 'debug', 'agents.json changed without a watcher event', { meta: { projectPath } });
    onAgentsFileChanged(projectPath);
  })());
}

export function closeConfigWatch(projectPath: string, watched: ConfigWatch): void {
  watched.watch.stop();
  if (configWatchers.get(projectPath) === watched) configWatchers.delete(projectPath);
}
