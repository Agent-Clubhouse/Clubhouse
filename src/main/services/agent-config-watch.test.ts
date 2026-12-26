import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { DurableAgentConfig } from '../../shared/types';

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, default: actual, watch: vi.fn() };
});

vi.mock('./log-service', () => ({
  appLog: vi.fn(),
}));

const signatureHook = vi.hoisted(() => ({
  override: null as ((projectPath: string) => Promise<string | null>) | null,
}));

vi.mock('./agents-file', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./agents-file')>();
  return {
    ...actual,
    agentsFileSignature: vi.fn((projectPath: string) =>
      signatureHook.override ? signatureHook.override(projectPath) : actual.agentsFileSignature(projectPath),
    ),
  };
});

import {
  configCache,
  droppedBaselines,
  inFlightColdWrites,
  newCacheEntry,
  onAgentConfigChanged,
} from './agent-config-cache';
import { agentsConfigPath, agentsFileSignature, hashAgentsFile } from './agents-file';
import { appLog } from './log-service';
import {
  AGENTS_FILE_CHECK_INTERVAL_MS,
  closeConfigWatch,
  configWatchers,
  ensureConfigWatcher,
  isOwnAgentsText,
  loggedWatchFailures,
  refreshAgentsFileSignature,
  settleAgentsFileChecksForTests,
} from './agent-config-watch';

type WatchListener = (eventType: string, filename: string | null) => void;
interface FakeWatcher {
  dir: string;
  fire: WatchListener;
  emitter: EventEmitter;
  close: ReturnType<typeof vi.fn>;
}

let tempDir = '';
let projectPath = '';
let agentsFile = '';
let watchers: FakeWatcher[] = [];
const unsubscribers: Array<() => void> = [];

const sampleAgent = (name: string): DurableAgentConfig => ({
  id: 'durable_1',
  name,
  color: 'indigo',
  createdAt: '2026-01-01T00:00:00.000Z',
});

function writeAgents(agents: DurableAgentConfig[]): string {
  const text = JSON.stringify(agents, null, 2);
  fs.writeFileSync(agentsFile, text, 'utf8');
  return text;
}

function installFakeWatch(factory?: (dir: string, listener: WatchListener) => fs.FSWatcher): void {
  vi.mocked(fs.watch).mockImplementation(((dir: string, listener: WatchListener) => {
    if (factory) return factory(dir, listener);
    const emitter = new EventEmitter();
    const close = vi.fn();
    watchers.push({ dir, fire: listener, emitter, close });
    return Object.assign(emitter, { close });
  }) as unknown as typeof fs.watch);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  signatureHook.override = null;
  tempDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-config-watch-test-')));
  projectPath = path.join(tempDir, 'project');
  fs.mkdirSync(path.join(projectPath, '.clubhouse'), { recursive: true });
  agentsFile = agentsConfigPath(projectPath);
  watchers = [];
  installFakeWatch();
});

afterEach(async () => {
  signatureHook.override = null;
  for (const unsub of unsubscribers.splice(0)) unsub();
  for (const [proj, watched] of [...configWatchers]) {
    closeConfigWatch(proj, watched);
  }
  await settleAgentsFileChecksForTests();
  configCache.clear();
  droppedBaselines.clear();
  inFlightColdWrites.clear();
  loggedWatchFailures.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  removeTestTempDirSync(tempDir);
});

describe('ensureConfigWatcher lifecycle and failure logging', () => {
  it('exports the expected 5s backstop interval and populates initial signature on open', async () => {
    expect(AGENTS_FILE_CHECK_INTERVAL_MS).toBe(5_000);
    writeAgents([sampleAgent('alpha')]);
    loggedWatchFailures.set(projectPath, 'ENOENT: missing');

    ensureConfigWatcher(projectPath);
    await settleAgentsFileChecksForTests();

    expect(watchers).toHaveLength(1);
    expect(watchers[0].dir).toBe(path.join(projectPath, '.clubhouse'));
    expect(loggedWatchFailures.has(projectPath)).toBe(false);
    const watched = configWatchers.get(projectPath);
    expect(watched).toBeDefined();
    expect(watched?.signature).toMatch(/^\d+:\d+:\d+(\.\d+)?$/);
    expect(watched?.lastSelfWrite).toBeNull();
  });

  it('reuses an already armed watcher and clears logged failure without reopening', async () => {
    writeAgents([sampleAgent('alpha')]);
    ensureConfigWatcher(projectPath);
    await settleAgentsFileChecksForTests();
    loggedWatchFailures.set(projectPath, 'stale error');

    ensureConfigWatcher(projectPath);
    expect(watchers).toHaveLength(1);
    expect(loggedWatchFailures.has(projectPath)).toBe(false);
  });

  it('logs watch open failures once per distinct message, stops the unarmed handle timer, and does not retain it', () => {
    installFakeWatch(() => {
      throw new Error('EMFILE: too many open files');
    });

    ensureConfigWatcher(projectPath);
    expect(configWatchers.has(projectPath)).toBe(false);
    expect(loggedWatchFailures.get(projectPath)).toBe('EMFILE: too many open files');
    expect(appLog).toHaveBeenCalledTimes(1);
    expect(appLog).toHaveBeenCalledWith(
      'core:agent-config',
      'warn',
      'Failed to watch agents.json for external changes',
      { meta: { projectPath, error: 'EMFILE: too many open files' } },
    );

    // Unarmed handle was stopped, so advancing backstop interval does not retry fs.watch.
    vi.mocked(fs.watch).mockClear();
    vi.advanceTimersByTime(5_000);
    expect(fs.watch).not.toHaveBeenCalled();

    // Same error message is deduplicated.
    ensureConfigWatcher(projectPath);
    expect(appLog).toHaveBeenCalledTimes(1);

    // Non-Error throw with a new message logs again.
    installFakeWatch(() => {
      throw 'EACCES string failure';
    });
    ensureConfigWatcher(projectPath);
    expect(appLog).toHaveBeenCalledTimes(2);
    expect(loggedWatchFailures.get(projectPath)).toBe('EACCES string failure');
  });

  it('re-arms a disarmed existing watcher and refreshes signature only when still null', async () => {
    ensureConfigWatcher(projectPath);
    const watched = configWatchers.get(projectPath)!;
    await settleAgentsFileChecksForTests();
    watchers[0].emitter.emit('error', new Error('watcher died'));
    expect(watched.watch.isArmed()).toBe(false);
    expect(loggedWatchFailures.get(projectPath)).toBe('watcher died');

    // First re-arm attempt fails -> keeps failure log.
    installFakeWatch(() => {
      throw new Error('still broken');
    });
    ensureConfigWatcher(projectPath);
    expect(watched.watch.isArmed()).toBe(false);
    expect(loggedWatchFailures.get(projectPath)).toBe('still broken');

    // Re-arm succeeds when signature is already set -> preserves signature, clears failure log.
    watched.signature = 'preserved-sig';
    installFakeWatch();
    ensureConfigWatcher(projectPath);
    await settleAgentsFileChecksForTests();
    expect(watched.watch.isArmed()).toBe(true);
    expect(loggedWatchFailures.has(projectPath)).toBe(false);
    expect(watched.signature).toBe('preserved-sig');

    // Disarm again with signature === null -> re-arm refreshes signature.
    watchers[1].emitter.emit('error', new Error('died again'));
    watched.signature = null;
    writeAgents([sampleAgent('beta')]);
    ensureConfigWatcher(projectPath);
    await settleAgentsFileChecksForTests();
    expect(watched.signature).not.toBeNull();
  });
});

describe('watcher events, filtering, and cache invalidation', () => {
  it('ignores non-agents.json filenames, drops clean cache, invalidates cold writes, and refreshes signature', async () => {
    const initial = writeAgents([sampleAgent('alpha')]);
    const entry = newCacheEntry([sampleAgent('alpha')], initial, false);
    configCache.set(projectPath, entry);

    const notified: string[] = [];
    unsubscribers.push(onAgentConfigChanged((p) => notified.push(p)));

    const coldOp = { projectPath, invalidated: false };
    inFlightColdWrites.add(coldOp);

    ensureConfigWatcher(projectPath);
    await settleAgentsFileChecksForTests();
    const watched = configWatchers.get(projectPath)!;
    const initialSig = watched.signature;

    watchers[0].fire('change', 'agents.json.bak');
    watchers[0].fire('change', null);
    expect(notified).toEqual([]);
    expect(configCache.has(projectPath)).toBe(true);
    expect(coldOp.invalidated).toBe(false);

    writeAgents([sampleAgent('beta-longer-name')]);
    watchers[0].fire('change', 'agents.json');
    await settleAgentsFileChecksForTests();

    expect(notified).toEqual([projectPath]);
    expect(configCache.has(projectPath)).toBe(false);
    expect(coldOp.invalidated).toBe(true);
    // Signature was refreshed on the watcher event, so the next backstop tick does not re-notify.
    expect(watched.signature).not.toBe(initialSig);
    vi.advanceTimersByTime(5_000);
    await settleAgentsFileChecksForTests();
    expect(notified).toEqual([projectPath]);
  });

  it('invalidates cold writes even when no cache entry is present', async () => {
    writeAgents([sampleAgent('alpha')]);
    ensureConfigWatcher(projectPath);
    await settleAgentsFileChecksForTests();

    const coldOp = { projectPath, invalidated: false };
    inFlightColdWrites.add(coldOp);
    const notified: string[] = [];
    unsubscribers.push(onAgentConfigChanged((p) => notified.push(p)));

    watchers[0].fire('change', 'agents.json');
    await settleAgentsFileChecksForTests();

    expect(coldOp.invalidated).toBe(true);
    expect(notified).toEqual([projectPath]);
  });

  it('handles watcher closing during change callback and detached map entry without throwing', async () => {
    const initial = writeAgents([sampleAgent('alpha')]);
    const entry = newCacheEntry([sampleAgent('alpha')], initial, false);
    configCache.set(projectPath, entry);

    ensureConfigWatcher(projectPath);
    await settleAgentsFileChecksForTests();
    const watched = configWatchers.get(projectPath)!;

    // Listener closes the watcher mid-event: current() becomes undefined so refreshAgentsFileSignature is skipped.
    unsubscribers.push(onAgentConfigChanged(() => closeConfigWatch(projectPath, watched)));
    writeAgents([sampleAgent('gamma-longer')]);
    watchers[0].fire('change', 'agents.json');
    await settleAgentsFileChecksForTests();
    expect(configWatchers.has(projectPath)).toBe(false);

    // Even if a watcher entry is removed from the map while the underlying handle still fires,
    // clearing lastSelfWrite handles missing map entry cleanly without throwing.
    ensureConfigWatcher(projectPath);
    await settleAgentsFileChecksForTests();
    const staleEntry = newCacheEntry([sampleAgent('gamma-longer')], initial, false);
    configCache.set(projectPath, staleEntry);
    configWatchers.delete(projectPath);
    expect(() => watchers[1].fire('change', 'agents.json')).not.toThrow();
    expect(configCache.has(projectPath)).toBe(false);
  });

  it('keeps dirty or pendingFlush cache entries while still invalidating cold writes and notifying', async () => {
    const initial = writeAgents([sampleAgent('alpha')]);
    const dirtyEntry = newCacheEntry([sampleAgent('alpha')], initial, true);
    configCache.set(projectPath, dirtyEntry);

    const notified: string[] = [];
    unsubscribers.push(onAgentConfigChanged((p) => notified.push(p)));

    ensureConfigWatcher(projectPath);
    await settleAgentsFileChecksForTests();
    const watched = configWatchers.get(projectPath)!;
    watched.lastSelfWrite = { hash: hashAgentsFile(initial), bytes: Buffer.byteLength(initial), diskSnapshot: initial };

    watchers[0].fire('change', 'agents.json');
    await settleAgentsFileChecksForTests();
    expect(configCache.get(projectPath)).toBe(dirtyEntry);
    expect(watched.lastSelfWrite).not.toBeNull();
    expect(notified).toEqual([projectPath]);

    // Also preserves clean entry with pendingFlush.
    dirtyEntry.dirty = false;
    dirtyEntry.pendingFlush = { promise: Promise.resolve(), creation: false };
    watchers[0].fire('change', 'agents.json');
    await settleAgentsFileChecksForTests();
    expect(configCache.get(projectPath)).toBe(dirtyEntry);
    expect(notified).toEqual([projectPath, projectPath]);
  });

  it('drops clean cache on watcher error, preserves dirty/pendingFlush, and ignores superseded watcher events/errors', async () => {
    const initial = writeAgents([sampleAgent('alpha')]);
    const clean = newCacheEntry([sampleAgent('alpha')], initial, false);
    configCache.set(projectPath, clean);

    ensureConfigWatcher(projectPath);
    await settleAgentsFileChecksForTests();

    watchers[0].emitter.emit('error', new Error('EIO'));
    expect(configCache.has(projectPath)).toBe(false);

    // Re-arm and test dirty preservation.
    const dirty = newCacheEntry([sampleAgent('alpha')], initial, true);
    configCache.set(projectPath, dirty);
    ensureConfigWatcher(projectPath);
    watchers[1].emitter.emit('error', new Error('EIO-2'));
    expect(configCache.get(projectPath)).toBe(dirty);

    // Re-arm and test pendingFlush preservation.
    dirty.dirty = false;
    dirty.pendingFlush = { promise: Promise.resolve(), creation: false };
    ensureConfigWatcher(projectPath);
    watchers[2].emitter.emit('error', new Error('EIO-3'));
    expect(configCache.get(projectPath)).toBe(dirty);

    // Supersede watcher in configWatchers while the old handle is STILL ARMED:
    // a change from the superseded watcher must not overwrite the replacement watcher's signature.
    const active = configWatchers.get(projectPath)!;
    closeConfigWatch(projectPath, active);
    ensureConfigWatcher(projectPath);
    await settleAgentsFileChecksForTests();
    const oldWatcherHandle = watchers[3];
    const replacement = {
      watch: { arm: vi.fn(() => true), isArmed: vi.fn(() => true), stop: vi.fn() },
      signature: 'replacement-sig',
      lastSelfWrite: null,
    };
    configWatchers.set(projectPath, replacement);

    writeAgents([sampleAgent('superseded-change-while-armed')]);
    oldWatcherHandle.fire('change', 'agents.json');
    await settleAgentsFileChecksForTests();
    expect(replacement.signature).toBe('replacement-sig');

    // Separately, emitting an error on a still-armed superseded watcher must not drop the clean cache entry.
    const freshClean = newCacheEntry([sampleAgent('alpha')], initial, false);
    configCache.set(projectPath, freshClean);
    oldWatcherHandle.emitter.emit('error', new Error('late-old-error'));
    expect(configCache.get(projectPath)).toBe(freshClean);
  });
});

describe('self-write suppression (isOwnAgentsText & isOwnAgentsWrite)', () => {
  it('identifies matching own text via isOwnAgentsText and rejects mismatches', () => {
    const text = writeAgents([sampleAgent('alpha')]);
    const entry = newCacheEntry([sampleAgent('alpha')], text, false);

    expect(isOwnAgentsText(projectPath, entry, text)).toBe(false);

    ensureConfigWatcher(projectPath);
    const watched = configWatchers.get(projectPath)!;
    expect(isOwnAgentsText(projectPath, entry, text)).toBe(false);

    watched.lastSelfWrite = { hash: hashAgentsFile(text), bytes: Buffer.byteLength(text), diskSnapshot: text };
    expect(isOwnAgentsText(projectPath, entry, text)).toBe(true);
    expect(isOwnAgentsText(projectPath, entry, `${text} `)).toBe(false);

    const differentSnapshotEntry = newCacheEntry([sampleAgent('alpha')], '[]', false);
    expect(isOwnAgentsText(projectPath, differentSnapshotEntry, text)).toBe(false);
  });

  it('suppresses watcher notification when agents.json matches lastSelfWrite byte-for-byte', async () => {
    const text = writeAgents([sampleAgent('alpha')]);
    const entry = newCacheEntry([sampleAgent('alpha')], text, false);
    configCache.set(projectPath, entry);

    const notified: string[] = [];
    unsubscribers.push(onAgentConfigChanged((p) => notified.push(p)));
    const coldOp = { projectPath, invalidated: false };
    inFlightColdWrites.add(coldOp);

    ensureConfigWatcher(projectPath);
    await settleAgentsFileChecksForTests();
    const watched = configWatchers.get(projectPath)!;
    watched.lastSelfWrite = { hash: hashAgentsFile(text), bytes: Buffer.byteLength(text), diskSnapshot: text };

    watchers[0].fire('change', 'agents.json');
    await settleAgentsFileChecksForTests();

    expect(notified).toEqual([]);
    expect(configCache.get(projectPath)).toBe(entry);
    expect(coldOp.invalidated).toBe(false);
    expect(watched.lastSelfWrite).not.toBeNull();
  });

  it('does not suppress when snapshot, recorded byte length, content hash, missing file, or symlink differs', async () => {
    const text = writeAgents([sampleAgent('alpha')]);
    const notified: string[] = [];
    unsubscribers.push(onAgentConfigChanged((p) => notified.push(p)));

    ensureConfigWatcher(projectPath);
    await settleAgentsFileChecksForTests();
    const watched = configWatchers.get(projectPath)!;

    // 1. diskSnapshot mismatch even when file bytes and hash match.
    const mismatchSnapEntry = newCacheEntry([sampleAgent('alpha')], 'different-snapshot', false);
    configCache.set(projectPath, mismatchSnapEntry);
    watched.lastSelfWrite = { hash: hashAgentsFile(text), bytes: Buffer.byteLength(text), diskSnapshot: text };
    watchers[0].fire('change', 'agents.json');
    expect(notified).toHaveLength(1);
    expect(configCache.has(projectPath)).toBe(false);
    expect(watched.lastSelfWrite).toBeNull();

    // 2. Recorded bytes mismatch on regular file even when hash matches (proves size check is independent of isFile).
    const badBytesEntry = newCacheEntry([sampleAgent('alpha')], text, false);
    configCache.set(projectPath, badBytesEntry);
    watched.lastSelfWrite = { hash: hashAgentsFile(text), bytes: Buffer.byteLength(text) + 1, diskSnapshot: text };
    watchers[0].fire('change', 'agents.json');
    expect(notified).toHaveLength(2);
    expect(configCache.has(projectPath)).toBe(false);

    // 3. Same length, different content (hash mismatch).
    const sameLenText = writeAgents([sampleAgent('bravo')]);
    expect(Buffer.byteLength(sameLenText)).toBe(Buffer.byteLength(text));
    const entry1 = newCacheEntry([sampleAgent('alpha')], text, false);
    configCache.set(projectPath, entry1);
    watched.lastSelfWrite = { hash: hashAgentsFile(text), bytes: Buffer.byteLength(text), diskSnapshot: text };
    watchers[0].fire('change', 'agents.json');
    expect(notified).toHaveLength(3);
    expect(configCache.has(projectPath)).toBe(false);
    expect(watched.lastSelfWrite).toBeNull();

    // 4. Missing file (lstatSync throws ENOENT).
    fs.unlinkSync(agentsFile);
    const entry3 = newCacheEntry([sampleAgent('bravo')], sameLenText, false);
    configCache.set(projectPath, entry3);
    watched.lastSelfWrite = { hash: hashAgentsFile(sameLenText), bytes: Buffer.byteLength(sameLenText), diskSnapshot: sameLenText };
    watchers[0].fire('change', 'agents.json');
    expect(notified).toHaveLength(4);
    expect(configCache.has(projectPath)).toBe(false);

    // 5. Symlink pointing to matching content is NOT a regular file (POSIX).
    if (process.platform !== 'win32') {
      const targetFile = path.join(tempDir, 'real-agents.json');
      fs.writeFileSync(targetFile, sameLenText, 'utf8');
      fs.symlinkSync(targetFile, agentsFile);
      // 5a. Recorded bytes match symlink stat size -> catches `!stats.isFile()` removal.
      const linkSize = fs.lstatSync(agentsFile).size;
      const entry4 = newCacheEntry([sampleAgent('bravo')], sameLenText, false);
      configCache.set(projectPath, entry4);
      watched.lastSelfWrite = { hash: hashAgentsFile(sameLenText), bytes: linkSize, diskSnapshot: sameLenText };
      watchers[0].fire('change', 'agents.json');
      expect(notified).toHaveLength(5);
      expect(configCache.has(projectPath)).toBe(false);

      // 5b. Recorded bytes match symlink TARGET file size -> catches `lstatSync` -> `statSync`.
      const entry5 = newCacheEntry([sampleAgent('bravo')], sameLenText, false);
      configCache.set(projectPath, entry5);
      watched.lastSelfWrite = {
        hash: hashAgentsFile(sameLenText),
        bytes: Buffer.byteLength(sameLenText),
        diskSnapshot: sameLenText,
      };
      watchers[0].fire('change', 'agents.json');
      expect(notified).toHaveLength(6);
      expect(configCache.has(projectPath)).toBe(false);
    }
  });
});

describe('backstop polling and closeConfigWatch', () => {
  it('detects missed external edits on the periodic backstop interval', async () => {
    const initial = writeAgents([sampleAgent('alpha')]);
    const entry = newCacheEntry([sampleAgent('alpha')], initial, false);
    configCache.set(projectPath, entry);

    const notified: string[] = [];
    unsubscribers.push(onAgentConfigChanged((p) => notified.push(p)));

    ensureConfigWatcher(projectPath);
    await settleAgentsFileChecksForTests();

    // Unchanged tick does not notify.
    vi.advanceTimersByTime(5_000);
    await settleAgentsFileChecksForTests();
    expect(notified).toEqual([]);

    // External edit without fs.watch event is NOT checked at 4999ms, and IS detected at exactly 5000ms.
    vi.mocked(agentsFileSignature).mockClear();
    writeAgents([sampleAgent('missed-edit-longer')]);
    vi.advanceTimersByTime(4_999);
    await settleAgentsFileChecksForTests();
    expect(agentsFileSignature).not.toHaveBeenCalled();
    expect(notified).toEqual([]);

    vi.advanceTimersByTime(1);
    await settleAgentsFileChecksForTests();
    expect(agentsFileSignature).toHaveBeenCalledTimes(1);
    expect(notified).toEqual([projectPath]);
    expect(configCache.has(projectPath)).toBe(false);
    expect(appLog).toHaveBeenCalledWith(
      'core:agent-config',
      'debug',
      'agents.json changed without a watcher event',
      { meta: { projectPath } },
    );
  });

  it('ignores null signature and superseded watcher during backstop check', async () => {
    writeAgents([sampleAgent('alpha')]);
    const notified: string[] = [];
    unsubscribers.push(onAgentConfigChanged((p) => notified.push(p)));

    ensureConfigWatcher(projectPath);
    await settleAgentsFileChecksForTests();
    const watched = configWatchers.get(projectPath)!;
    const savedSig = watched.signature;

    // 1. Unreadable stat (signature === null) keeps previous signature and does not notify.
    signatureHook.override = async () => null;
    vi.advanceTimersByTime(5_000);
    await settleAgentsFileChecksForTests();
    expect(watched.signature).toBe(savedSig);
    expect(notified).toEqual([]);

    // 2. Watcher replaced while backstop lookup is in flight: stale result is ignored.
    let resolveSig!: (sig: string | null) => void;
    signatureHook.override = () => new Promise<string | null>((r) => { resolveSig = r; });
    vi.advanceTimersByTime(5_000);
    const replacement = {
      watch: { arm: vi.fn(() => true), isArmed: vi.fn(() => true), stop: vi.fn() },
      signature: 'new-watcher-sig',
      lastSelfWrite: null,
    };
    configWatchers.set(projectPath, replacement);
    resolveSig('different-sig-after-replace');
    await settleAgentsFileChecksForTests();
    expect(watched.signature).toBe(savedSig);
    expect(notified).toEqual([]);
  });

  it('does not notify when backstop sees the initial signature from null', async () => {
    writeAgents([sampleAgent('alpha')]);
    const notified: string[] = [];
    unsubscribers.push(onAgentConfigChanged((p) => notified.push(p)));

    ensureConfigWatcher(projectPath);
    await settleAgentsFileChecksForTests();
    const watched = configWatchers.get(projectPath)!;
    watched.signature = null;

    vi.advanceTimersByTime(5_000);
    await settleAgentsFileChecksForTests();

    expect(watched.signature).not.toBeNull();
    expect(notified).toEqual([]);
  });

  it('ignores stale refresh/backstop completion after watcher is closed or replaced', async () => {
    writeAgents([sampleAgent('alpha')]);
    ensureConfigWatcher(projectPath);
    const firstWatched = configWatchers.get(projectPath)!;
    await settleAgentsFileChecksForTests();

    const sigBefore = firstWatched.signature;
    closeConfigWatch(projectPath, firstWatched);
    expect(watchers[0].close).toHaveBeenCalledTimes(1);
    expect(configWatchers.has(projectPath)).toBe(false);

    firstWatched.signature = 'old';
    await refreshAgentsFileSignature(firstWatched, projectPath);
    expect(firstWatched.signature).toBe('old');
    expect(sigBefore).not.toBe('old');

    ensureConfigWatcher(projectPath);
    const secondWatched = configWatchers.get(projectPath)!;
    closeConfigWatch(projectPath, firstWatched);
    expect(configWatchers.get(projectPath)).toBe(secondWatched);
  });
});
