/**
 * The agents.json watcher stays open across its own events (#2729), and a
 * low-rate check of the file catches an edit whose watcher event never comes.
 * Real files in a temp folder; the watcher itself is a fake, because macOS
 * delivers real fs.watch events late or not at all.
 */
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as fsUtils from './fs-utils';
import { CLUBHOUSE_MCP_PART_ID, type ManagedAgentSetup } from '../../shared/managed-agents-types';
import { withDeleteReview } from './delete-review-guard';
import { appLog } from './log-service';

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, promises: await import('fs/promises'), default: actual, watch: vi.fn() };
});
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
// Unregister exercises native membership persistence, with unrelated cleanup isolated.
vi.mock('./helper-index', () => ({ listHelpersEverywhere: vi.fn(async () => []) }));
vi.mock('./grant-requests', () => ({ dropGrantRequestsFor: vi.fn() }));
vi.mock('./managed-agents/delivery-records', () => ({ forgetDelivery: vi.fn() }));
vi.mock('./agent-runtime/chat-media-retention', () => ({ removeAgentChatMedia: vi.fn(async () => {}) }));
vi.mock('./agent-runtime/chat-transcript', async (original) => ({
  ...await original<typeof import('./agent-runtime/chat-transcript')>(),
  removeAgentTranscripts: vi.fn(async () => {}),
}));
vi.mock('./settings-audit', async (original) => ({
  ...await original<typeof import('./settings-audit')>(),
  auditChanges: vi.fn(),
}));
/** A slow disk: every stat takes this long, as on a busy CI runner. */
const slow = vi.hoisted(() => ({ statMs: 0 }));
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  const stat = (async (...args: Parameters<typeof actual.stat>) => {
    if (slow.statMs > 0) await new Promise((resolve) => setTimeout(resolve, slow.statMs));
    return actual.stat(...args);
  }) as typeof actual.stat;
  return { ...actual, default: { ...actual, stat }, stat };
});

import {
  AGENTS_FILE_CHECK_INTERVAL_MS,
  beginDurableCreation,
  CACHED_DURABLE_CONFIGS_MAX_BYTES,
  clearAgentConfigCache,
  deleteUnregister,
  flushAgentConfig,
  initializeDurableProject,
  listDurable,
  onAgentConfigChanged,
  peekCachedDurableConfig,
  peekCachedDurableConfigs,
  renameDurable,
  reorderDurable,
  restoreFromBackup,
  settleAgentsFileChecksForTests,
  setOrchestrationConfig,
  setManagedSetup,
  updateDurableConfig,
  withDurableCreationGit,
} from './agent-config';

type Listener = (eventType: string, filename: string) => void;

let projectPath = '';
let agentsFile = '';
const watchers: Array<{ fire: Listener; close: ReturnType<typeof vi.fn>; emitter: EventEmitter }> = [];

const agent = (name: string) => ({ id: 'durable_watch_1', name, color: 'indigo', createdAt: '2026-01-01T00:00:00.000Z' });
const saveByHand = (name: string) => fs.writeFileSync(agentsFile, JSON.stringify([agent(name)], null, 2));
const shownName = async () => (await listDurable(projectPath))[0]?.name;

/** Wait for every look at agents.json in flight (the first look, a check, a refresh) to finish. */
const settle = () => settleAgentsFileChecksForTests();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-config-watcher-'));
  fs.mkdirSync(path.join(projectPath, '.clubhouse'));
  agentsFile = path.join(projectPath, '.clubhouse', 'agents.json');
  saveByHand('first');
  watchers.length = 0;
  vi.mocked(fs.watch).mockImplementation(((_dir: string, listener: Listener) => {
    const emitter = new EventEmitter();
    const close = vi.fn();
    watchers.push({ fire: listener, close, emitter });
    return Object.assign(emitter, { close });
  }) as unknown as typeof fs.watch);
});

afterEach(async () => {
  clearAgentConfigCache();
  await settle();
  vi.restoreAllMocks();
  vi.mocked(appLog).mockReset();
  vi.useRealTimers();
  removeTestTempDirSync(projectPath);
});

// Once with stat as fast as the disk, and once slow, so no test leans on how long a look takes.
describe.each([0, 25])('agents.json watcher (#2729), stat taking %i ms extra', (statMs) => {
  beforeEach(() => { slow.statMs = statMs; });
  afterEach(() => { slow.statMs = 0; });

  it.each(['policy', 'managed setup'] as const)('persists imported %s when authority preparation invalidates the clean cache', async (setting) => {
    await listDurable(projectPath);
    let invalidated = false;
    await withDurableCreationGit({
      assertCurrent: async () => {
        if (invalidated) return;
        invalidated = true;
        watchers[0].fire('change', 'agents.json');
      },
      assertConsent: () => {},
      assertFilesystem: () => {},
      operation: { importId: 'import', requestId: 'request', key: 'creation', state: 'completed' },
      run: vi.fn(),
      preserveOnFailure: true,
    }, () => setting === 'policy'
      ? setOrchestrationConfig(projectPath, agent('first').id, { connectToDispatcher: true })
      : setManagedSetup(projectPath, agent('first').id, { version: 1, blocks: ['owned-block'], skills: [], mcps: [] }));

    expect(invalidated).toBe(true);
    const expected = setting === 'policy'
      ? { orchestration: { connectToDispatcher: true } }
      : { managed: { version: 1, blocks: ['owned-block'] } };
    expect(JSON.parse(fs.readFileSync(agentsFile, 'utf8'))[0]).toMatchObject(expected);
    clearAgentConfigCache(projectPath);
    expect((await listDurable(projectPath))[0]).toMatchObject(expected);
    await settle();
  });

  describe('writes after a clean cache drop (#4403)', () => {
    const second = () => ({ ...agent('second'), id: 'durable_watch_2' });
    const diskRows = () => JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
    const persisted = async (expected: unknown) => {
      await flushAgentConfig(projectPath);
      expect(diskRows()).toEqual(expected);
      clearAgentConfigCache(projectPath);
      await initializeDurableProject(projectPath);
      expect(await listDurable(projectPath)).toEqual(expected);
      await settle();
    };
    const drop = (mode: 'event' | 'repeated events' | 'watcher error') => {
      if (mode === 'watcher error') watchers[0].emitter.emit('error', new Error('watch failed'));
      else {
        watchers[0].fire('change', 'agents.json');
        if (mode === 'repeated events') {
          watchers[0].fire('rename', 'agents.json');
          watchers[0].fire('change', 'agents.json');
        }
      }
      expect(peekCachedDurableConfig(projectPath, agent('first').id)).toBeNull();
    };

    it.each(['event', 'repeated events', 'watcher error'] as const)(
      'persists a field update after %s during async beforeCommit', async (mode) => {
        await listDurable(projectPath);
        await updateDurableConfig(projectPath, agent('first').id, { model: 'local-model' }, async () => {
          await Promise.resolve();
          drop(mode);
        });
        await persisted([{ ...agent('first'), model: 'local-model' }]);
      });

    it('merges a real external field edit and addition with the local field update', async () => {
      await listDurable(projectPath);
      await updateDurableConfig(projectPath, agent('first').id, { model: 'local-model' }, async () => {
        await Promise.resolve();
        fs.writeFileSync(agentsFile, JSON.stringify([{ ...agent('external-name'), color: 'blue' }, second()]));
        drop('repeated events');
      });
      await persisted([{ ...agent('external-name'), color: 'blue', model: 'local-model' }, second()]);
    });

    it.each([false, true])('persists an added agent after async creation preparation (external edit: %s)', async (external) => {
      await listDurable(projectPath);
      let preparations = 0;
      const created = await withDurableCreationGit({
        assertCurrent: async () => {
          // beginDurableCreation prepares once before storage setup, then
          // again after reading its mutable list and before pushing the row.
          if (++preparations !== 2) return;
          await Promise.resolve();
          if (external) saveByHand('external-name');
          drop('repeated events');
        },
        assertConsent: () => {},
        assertFilesystem: () => {},
        operation: { importId: 'import', requestId: 'request', key: 'creation', state: 'completed' },
        run: vi.fn(),
        preserveOnFailure: true,
      }, async () => {
        const handle = await beginDurableCreation(projectPath, { name: 'added', color: 'indigo', useWorktree: false });
        return handle.done;
      });
      expect(preparations).toBeGreaterThanOrEqual(2);
      await persisted([agent(external ? 'external-name' : 'first'), created]);
    });

    it.each([false, true])('persists unregister after async review (external edit: %s)', async (external) => {
      fs.writeFileSync(agentsFile, JSON.stringify([agent('first'), second()]));
      await listDurable(projectPath);
      const result = await withDeleteReview(async () => {
        await Promise.resolve();
        if (external) {
          fs.writeFileSync(agentsFile, JSON.stringify([agent('edited-but-deleted'), { ...second(), color: 'blue' }]));
        }
        drop('event');
      }, () => deleteUnregister(projectPath, agent('first').id));
      expect(result.ok).toBe(true);
      await persisted([{ ...second(), ...(external && { color: 'blue' }) }]);
    });

    it.each([false, true])('persists backup additions across the restore reassignment await (external edit: %s)', async (external) => {
      // The other project owns the backup row's ID, so restoration awaits
      // icon reassignment before accepting its merged list, even with no icon.
      await initializeDurableProject(projectPath);
      const otherProject = path.join(projectPath, 'other');
      fs.mkdirSync(path.join(otherProject, '.clubhouse'), { recursive: true });
      fs.writeFileSync(path.join(otherProject, '.clubhouse', 'agents.json'), JSON.stringify([second()]));
      await initializeDurableProject(otherProject);
      fs.writeFileSync(`${agentsFile}.bak`, JSON.stringify([agent('first'), second()]));
      let invalidated = false;
      vi.mocked(appLog).mockImplementation((_namespace, _level, message) => {
        if (!message.startsWith('Reassigned ')) return;
        // The reassignment is synchronous; its awaited icon-copy completion
        // yields to this queued watcher before restore calls writeAgents.
        queueMicrotask(() => {
          if (external) saveByHand('external-name');
          drop('event');
          invalidated = true;
        });
      });
      const restored = await restoreFromBackup(projectPath);
      expect(invalidated).toBe(true);
      expect(restored.restoredCount).toBe(1);
      const added = restored.agents[1];
      expect(added.id).not.toBe(second().id);
      expect(added).toMatchObject({ name: 'second', color: 'indigo' });
      await persisted([agent(external ? 'external-name' : 'first'), added]);
    });

    it('persists a direct dropped-cache write through reorderDurable', async () => {
      fs.writeFileSync(agentsFile, JSON.stringify([agent('first'), second()]));
      await listDurable(projectPath);
      // This callback leads directly to writeAgents with a detached list.
      await reorderDurable(projectPath, [second().id, agent('first').id], () => drop('event'));
      await persisted([second(), agent('first')]);
    });

    it.each(['project', 'all'] as const)('reads the disk baseline after explicit %s cache cleanup', async (scope) => {
      await listDurable(projectPath);
      await updateDurableConfig(projectPath, agent('first').id, { model: 'cold-write' }, async () => {
        drop('event');
        clearAgentConfigCache(scope === 'project' ? projectPath : undefined);
        saveByHand('external-after-clear');
      });
      // Explicit cleanup forgets the dropped baseline: disk is now the cold
      // baseline, so the caller's existing name is a deliberate local change.
      await persisted([{ ...agent('first'), model: 'cold-write' }]);
    });

    it('uses an empty disk baseline when a cold write finds no primary or backup', async () => {
      await listDurable(projectPath);
      await updateDurableConfig(projectPath, agent('first').id, { model: 'cold-write' }, async () => {
        clearAgentConfigCache(projectPath);
        fs.unlinkSync(agentsFile);
      });
      await persisted([{ ...agent('first'), model: 'cold-write' }]);
    });

    it.each(['corrupt', 'unreadable'] as const)('preserves a %s primary during a cold write', async (kind) => {
      await listDurable(projectPath);
      await expect(updateDurableConfig(projectPath, agent('first').id, { model: 'refused' }, async () => {
        clearAgentConfigCache(projectPath);
        if (kind === 'corrupt') fs.writeFileSync(agentsFile, '{broken');
        else {
          vi.spyOn(fsp, 'readFile').mockRejectedValueOnce(Object.assign(new Error('disk unavailable'), { code: 'EACCES' }));
        }
      })).rejects.toThrow();
      expect(fs.readFileSync(agentsFile, 'utf8')).toBe(kind === 'corrupt' ? '{broken' : JSON.stringify([agent('first')], null, 2));
      expect(peekCachedDurableConfig(projectPath, agent('first').id)).toBeNull();
    });

    it('reuses a cache entry installed by a reader during the cold disk await', async () => {
      await initializeDurableProject(projectPath);
      let reached!: () => void;
      let resume!: () => void;
      const reading = new Promise<void>(resolve => { reached = resolve; });
      const held = new Promise<void>(resolve => { resume = resolve; });
      const exists = fsUtils.pathExists;
      let paused = false;
      vi.spyOn(fsUtils, 'pathExists').mockImplementation(async (file) => {
        if (file === agentsFile && !paused) {
          paused = true;
          reached();
          await held;
        }
        return exists(file);
      });
      const writing = updateDurableConfig(projectPath, agent('first').id, { model: 'cold-write' }, async () => {
        clearAgentConfigCache(projectPath);
      });
      try {
        await reading;
        await initializeDurableProject(projectPath);
        const loaded = peekCachedDurableConfigs(projectPath);
        expect(loaded.state).toBe('loaded');
        resume();
        await writing;
        if (loaded.state === 'loaded') expect(loaded.sameEntry()).toBe(true);
        await persisted([{ ...agent('first'), model: 'cold-write' }]);
      } finally {
        resume();
        await writing;
      }
    });

    it.each(['dirty', 'flushed'] as const)('refuses a stale cold write when an intervening %s edit lands during the disk await', async (mode) => {
      await initializeDurableProject(projectPath);
      let reached!: () => void;
      let resume!: () => void;
      const reading = new Promise<void>(resolve => { reached = resolve; });
      const held = new Promise<void>(resolve => { resume = resolve; });
      const exists = fsUtils.pathExists;
      let paused = false;
      vi.spyOn(fsUtils, 'pathExists').mockImplementation(async (file) => {
        if (file === agentsFile && !paused) {
          paused = true;
          reached();
          await held;
        }
        return exists(file);
      });
      const writing = updateDurableConfig(projectPath, agent('first').id, { model: 'cold-write' }, async () => {
        clearAgentConfigCache(projectPath);
      });
      try {
        await reading;
        await initializeDurableProject(projectPath);
        await renameDurable(projectPath, agent('first').id, 'renamed');
        if (mode === 'flushed') await flushAgentConfig(projectPath);
        resume();
        await expect(writing).rejects.toThrow(/changed while reloading/i);
        await persisted([{ ...agent('first'), name: 'renamed' }]);
      } finally {
        resume();
        await Promise.allSettled([writing]);
      }
    });

    it('refuses the losing concurrent cold write instead of overwriting the winner', async () => {
      fs.writeFileSync(agentsFile, JSON.stringify([agent('first'), second()]));
      await initializeDurableProject(projectPath);
      let entered1!: () => void;
      let release1!: () => void;
      let release2!: () => void;
      const before1 = new Promise<void>(resolve => { entered1 = resolve; });
      const gate1 = new Promise<void>(resolve => { release1 = resolve; });
      const gate2 = new Promise<void>(resolve => { release2 = resolve; });
      let read1!: () => void;
      let read2!: () => void;
      let resume1!: () => void;
      let resume2!: () => void;
      const atRead1 = new Promise<void>(resolve => { read1 = resolve; });
      const atRead2 = new Promise<void>(resolve => { read2 = resolve; });
      const hold1 = new Promise<void>(resolve => { resume1 = resolve; });
      const hold2 = new Promise<void>(resolve => { resume2 = resolve; });
      const exists = fsUtils.pathExists;
      let coldReads = 0;
      let pauseColdReads = false;
      vi.spyOn(fsUtils, 'pathExists').mockImplementation(async (file) => {
        if (file === agentsFile && pauseColdReads) {
          coldReads++;
          if (coldReads === 1) {
            read1();
            await hold1;
          } else if (coldReads === 2) {
            read2();
            await hold2;
          }
        }
        return exists(file);
      });
      const writing1 = updateDurableConfig(projectPath, agent('first').id, { model: 'winner' }, async () => {
        entered1();
        await gate1;
      });
      let writing2: Promise<void> | undefined;
      try {
        await before1;
        // Reinstall a distinct cached array so the second cold writer holds an independent list.
        clearAgentConfigCache(projectPath);
        await initializeDurableProject(projectPath);
        let entered2!: () => void;
        const before2 = new Promise<void>(resolve => { entered2 = resolve; });
        writing2 = updateDurableConfig(projectPath, second().id, { model: 'loser' }, async () => {
          entered2();
          await gate2;
        });
        await before2;
        clearAgentConfigCache(projectPath);
        pauseColdReads = true;
        release1();
        await atRead1;
        release2();
        await atRead2;
        resume1();
        await writing1;
        resume2();
        await expect(writing2).rejects.toThrow(/changed while reloading/i);
        await persisted([{ ...agent('first'), model: 'winner' }, second()]);
      } finally {
        release1();
        release2();
        resume1();
        resume2();
        await Promise.allSettled(writing2 ? [writing1, writing2] : [writing1]);
      }
    });

    it('refuses a cold write when an external watcher change lands during the disk await', async () => {
      await initializeDurableProject(projectPath);
      let reached!: () => void;
      let resume!: () => void;
      const reading = new Promise<void>(resolve => { reached = resolve; });
      const held = new Promise<void>(resolve => { resume = resolve; });
      const exists = fsUtils.pathExists;
      let paused = false;
      vi.spyOn(fsUtils, 'pathExists').mockImplementation(async (file) => {
        if (file === agentsFile && !paused) {
          paused = true;
          reached();
          await held;
        }
        return exists(file);
      });
      const writing = updateDurableConfig(projectPath, agent('first').id, { model: 'cold-write' }, async () => {
        clearAgentConfigCache(projectPath);
      });
      try {
        await reading;
        await initializeDurableProject(projectPath);
        saveByHand('external-during-cold-await');
        watchers.at(-1)!.fire('change', 'agents.json');
        resume();
        await expect(writing).rejects.toThrow(/changed while reloading/i);
        await persisted([agent('external-during-cold-await')]);
      } finally {
        resume();
        await Promise.allSettled([writing]);
      }
    });
  });

  it('stays open across its own events, so a second hand edit is still seen', async () => {
    expect(await shownName()).toBe('first');
    expect(fs.watch).toHaveBeenCalledWith(path.join(projectPath, '.clubhouse'), expect.any(Function));
    expect(watchers).toHaveLength(1);

    saveByHand('second');
    watchers[0].fire('change', 'agents.json');
    expect(await shownName()).toBe('second');

    saveByHand('third');
    watchers[0].fire('change', 'agents.json');
    expect(await shownName()).toBe('third');

    // One watcher the whole time: none was closed and reopened.
    expect(watchers).toHaveLength(1);
    expect(watchers[0].close).not.toHaveBeenCalled();
  });

  it('ignores atomic staging and backup events without reloading agents.json (#4401)', async () => {
    await initializeDurableProject(projectPath);
    await settle();
    expect(peekCachedDurableConfig(projectPath, 'durable_watch_1')?.name).toBe('first');
    const read = vi.spyOn(fsp, 'readFile');
    const changed = vi.fn();
    const off = onAgentConfigChanged(changed);
    try {
      for (const filename of ['.agents.json.tmp-123-1', '.agents.json.bak.tmp-123-2', 'agents.json.bak']) {
        watchers[0].fire('rename', filename);
        watchers[0].fire('change', filename);
      }
      await settle();
      expect(read).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
      expect(peekCachedDurableConfig(projectPath, 'durable_watch_1')?.name).toBe('first');
    } finally {
      off();
    }
  });

  it('keeps a clean cache entry when the watcher reports the app\'s own flush (#4781)', async () => {
    expect(await shownName()).toBe('first');
    await settle();
    await renameDurable(projectPath, 'durable_watch_1', 'renamed-in-app');
    await flushAgentConfig(projectPath);
    await settle();

    const changed = vi.fn();
    const off = onAgentConfigChanged(changed);
    try {
      watchers[0].fire('rename', 'agents.json');
      watchers[0].fire('change', 'agents.json');
      expect(peekCachedDurableConfig(projectPath, 'durable_watch_1')?.name).toBe('renamed-in-app');
      expect(changed).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });

  it('recognises its own flush however large agents.json is', async () => {
    fs.writeFileSync(agentsFile, JSON.stringify([{ ...agent('first'), icon: 'x'.repeat(CACHED_DURABLE_CONFIGS_MAX_BYTES) }], null, 2));
    await listDurable(projectPath);
    await settle();
    await renameDurable(projectPath, 'durable_watch_1', 'renamed-in-app');
    await flushAgentConfig(projectPath);
    await settle();
    expect(fs.statSync(agentsFile).size).toBeGreaterThan(CACHED_DURABLE_CONFIGS_MAX_BYTES);

    const changed = vi.fn();
    const off = onAgentConfigChanged(changed);
    try {
      watchers[0].fire('change', 'agents.json');
      expect(peekCachedDurableConfig(projectPath, 'durable_watch_1')?.name).toBe('renamed-in-app');
      expect(changed).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });

  it('does not parse agents.json again to save over its own last write', async () => {
    await listDurable(projectPath);
    await settle();
    await renameDurable(projectPath, 'durable_watch_1', 'second');
    await flushAgentConfig(projectPath);
    await settle();
    const onDisk = fs.readFileSync(agentsFile, 'utf-8');
    const parse = vi.spyOn(JSON, 'parse');
    await renameDurable(projectPath, 'durable_watch_1', 'third');
    await flushAgentConfig(projectPath);
    const parsed = parse.mock.calls.filter(([text]) => text === onDisk || (text.startsWith('[') && text.includes('durable_watch_1')));
    parse.mockRestore();
    expect(parsed).toEqual([]);
    expect(JSON.parse(fs.readFileSync(agentsFile, 'utf-8'))).toMatchObject([{ id: 'durable_watch_1', name: 'third' }]);
  });

  it('still merges a hand edit no watcher reported into the next save', async () => {
    await listDurable(projectPath);
    await settle();
    await renameDurable(projectPath, 'durable_watch_1', 'second');
    await flushAgentConfig(projectPath);
    await settle();
    const [saved] = JSON.parse(fs.readFileSync(agentsFile, 'utf-8'));
    fs.writeFileSync(agentsFile, JSON.stringify([{ ...saved, color: 'emerald' }, { ...agent('by hand'), id: 'durable_watch_2' }], null, 2));
    await renameDurable(projectPath, 'durable_watch_1', 'third');
    await flushAgentConfig(projectPath);
    const merged = [{ id: 'durable_watch_1', name: 'third', color: 'emerald' }, { id: 'durable_watch_2', name: 'by hand' }];
    expect(JSON.parse(fs.readFileSync(agentsFile, 'utf-8'))).toMatchObject(merged);
    expect(await listDurable(projectPath)).toMatchObject(merged);
  });

  it('invalidates the cache on an external edit after a self-write, even with the same byte length (#4781)', async () => {
    expect(await shownName()).toBe('first');
    await settle();
    await renameDurable(projectPath, 'durable_watch_1', 'same-len-a');
    await flushAgentConfig(projectPath);
    await settle();

    watchers[0].fire('change', 'agents.json');
    expect(peekCachedDurableConfig(projectPath, 'durable_watch_1')?.name).toBe('same-len-a');

    const changed = vi.fn();
    const off = onAgentConfigChanged(changed);
    try {
      saveByHand('same-len-b');
      watchers[0].fire('change', 'agents.json');
      expect(peekCachedDurableConfig(projectPath, 'durable_watch_1')).toBeNull();
      expect(changed).toHaveBeenCalledWith(projectPath);
      expect(await shownName()).toBe('same-len-b');
    } finally {
      off();
    }
  });

  it('invalidates the cache when agents.json is replaced by a symlink, even with identical content (#4781)', async () => {
    expect(await shownName()).toBe('first');
    await settle();
    await renameDurable(projectPath, 'durable_watch_1', 'symlink-check');
    await flushAgentConfig(projectPath);
    await settle();

    const target = path.join(projectPath, '.clubhouse', 'agents-copy.json');
    fs.copyFileSync(agentsFile, target);
    fs.unlinkSync(agentsFile);
    fs.symlinkSync(target, agentsFile);

    watchers[0].fire('change', 'agents.json');
    expect(peekCachedDurableConfig(projectPath, 'durable_watch_1')).toBeNull();
  });

  it('sees an edit whose watcher event never arrives', async () => {
    expect(await shownName()).toBe('first');
    await settle(); // the first look at the file
    const changed = vi.fn();
    const off = onAgentConfigChanged(changed);
    try {
      // Nothing changed yet, so a check reports nothing.
      vi.advanceTimersByTime(AGENTS_FILE_CHECK_INTERVAL_MS);
      await settle();
      expect(changed).not.toHaveBeenCalled();

      // A different size, so the change shows even where mtime is coarse.
      saveByHand('edited-with-no-event');
      vi.advanceTimersByTime(AGENTS_FILE_CHECK_INTERVAL_MS);
      await settle();
      expect(changed).toHaveBeenCalledWith(projectPath);
      expect(await shownName()).toBe('edited-with-no-event');

      // Seen once, not again on every check.
      changed.mockClear();
      vi.advanceTimersByTime(AGENTS_FILE_CHECK_INTERVAL_MS);
      await settle();
      expect(changed).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });

  it('does not report the app\'s own event-reported edit a second time', async () => {
    expect(await shownName()).toBe('first');
    await settle();
    const changed = vi.fn();
    const off = onAgentConfigChanged(changed);
    try {
      saveByHand('reported');
      watchers[0].fire('change', 'agents.json');
      expect(changed).toHaveBeenCalledTimes(1);
      await settle(); // the watcher's event refreshes what the check compares against

      vi.advanceTimersByTime(AGENTS_FILE_CHECK_INTERVAL_MS);
      await settle();
      expect(changed).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
  });

  it('keeps checking an idle project after the watcher fails, and the next read opens a new one', async () => {
    expect(await shownName()).toBe('first');
    await settle(); // the first look at the file
    watchers[0].emitter.emit('error', new Error('watch failed'));
    expect(watchers[0].close).toHaveBeenCalledOnce();

    const changed = vi.fn();
    const off = onAgentConfigChanged(changed);
    try {
      // Nothing reads or writes, and the hand edit is still seen.
      saveByHand('edited-while-idle');
      vi.advanceTimersByTime(AGENTS_FILE_CHECK_INTERVAL_MS);
      await settle();
      expect(changed).toHaveBeenCalledWith(projectPath);
    } finally {
      off();
    }

    // The next read opens a new watcher, and that one reports edits.
    expect(await shownName()).toBe('edited-while-idle');
    expect(watchers).toHaveLength(2);
    saveByHand('after-error');
    watchers[1].fire('change', 'agents.json');
    expect(await shownName()).toBe('after-error');
  });

  it('reopens a failed watcher on the next check, with no read or write', async () => {
    expect(await shownName()).toBe('first');
    await settle();
    watchers[0].emitter.emit('error', new Error('watch failed'));

    vi.advanceTimersByTime(AGENTS_FILE_CHECK_INTERVAL_MS);
    expect(watchers).toHaveLength(2);
    expect(watchers[1].close).not.toHaveBeenCalled();
    await settle();
  });

  it('opens a new watcher on the next read after a failure, even with no edit', async () => {
    expect(await shownName()).toBe('first');
    watchers[0].emitter.emit('error', new Error('watch failed'));
    // The clean cache entry was dropped, so this read reloads and re-arms.
    expect(await shownName()).toBe('first');
    expect(watchers).toHaveLength(2);
    expect(watchers[1].close).not.toHaveBeenCalled();
  });

  it('opens a new watcher on the next write after a failure', async () => {
    expect(await shownName()).toBe('first');
    watchers[0].emitter.emit('error', new Error('watch failed'));
    await renameDurable(projectPath, 'durable_watch_1', 'renamed-in-app');
    await flushAgentConfig(projectPath);
    expect(watchers).toHaveLength(2);
    saveByHand('after-write');
    watchers[1].fire('change', 'agents.json');
    expect(await shownName()).toBe('after-write');
  });

  it('closes the watcher and its check when the cache is cleared', async () => {
    expect(await shownName()).toBe('first');
    clearAgentConfigCache(projectPath);
    expect(watchers[0].close).toHaveBeenCalledOnce();
    // Its check stopped too: a change now reports nothing.
    const changed = vi.fn();
    const off = onAgentConfigChanged(changed);
    try {
      saveByHand('after-clear');
      vi.advanceTimersByTime(AGENTS_FILE_CHECK_INTERVAL_MS * 2);
      await settle();
      expect(changed).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });
});

it('logs why a project cannot be watched once, until the reason changes or a watch succeeds', async () => {
  const warnings = () => vi.mocked(appLog).mock.calls.filter(([, , message]) => message.startsWith('Failed to watch agents.json')).map(([, , , o]) => (o as { meta: { error: string } }).meta.error);
  const opens = vi.mocked(fs.watch).getMockImplementation()!;
  const failWith = (message: string) => vi.mocked(fs.watch).mockImplementation(() => { throw new Error(message); });

  failWith('ENOENT');
  for (let i = 0; i < 5; i++) await listDurable(projectPath);
  expect(vi.mocked(fs.watch).mock.calls.length).toBeGreaterThanOrEqual(5);
  expect(warnings()).toEqual(['ENOENT']);

  failWith('EMFILE');
  await listDurable(projectPath);
  await listDurable(projectPath);
  expect(warnings()).toEqual(['ENOENT', 'EMFILE']);

  vi.mocked(fs.watch).mockImplementation(opens);
  await listDurable(projectPath);
  watchers.at(-1)!.emitter.emit('error', new Error('EMFILE'));
  expect(warnings()).toEqual(['ENOENT', 'EMFILE', 'EMFILE']);
  await settle();
});

it('bounds retained dropped baselines to 128 projects and falls back to a cold disk read for evicted projects (#4403)', async () => {
  const extraRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-agent-watcher-evict-'));
  let pathExistsSpy: ReturnType<typeof vi.spyOn> | undefined;
  try {
    await initializeDurableProject(projectPath);
    await updateDurableConfig(projectPath, agent('first').id, { model: 'after-eviction' }, async () => {
      watchers[0].fire('change', 'agents.json');
      expect(peekCachedDurableConfig(projectPath, agent('first').id)).toBeNull();
      for (let i = 0; i < 128; i++) {
        const extraProject = path.join(extraRoot, `project-${i}`);
        const extraId = `durable_evict_${i}`;
        fs.mkdirSync(path.join(extraProject, '.clubhouse'), { recursive: true });
        fs.writeFileSync(
          path.join(extraProject, '.clubhouse', 'agents.json'),
          JSON.stringify([{ ...agent('first'), id: extraId }]),
        );
        await initializeDurableProject(extraProject);
        expect(peekCachedDurableConfig(extraProject, extraId)).not.toBeNull();
        watchers.at(-1)!.fire('change', 'agents.json');
        expect(peekCachedDurableConfig(extraProject, extraId)).toBeNull();
      }
      pathExistsSpy = vi.spyOn(fsUtils, 'pathExists');
    });
    expect(pathExistsSpy).toHaveBeenCalledWith(agentsFile);
    await flushAgentConfig(projectPath);
    expect(JSON.parse(fs.readFileSync(agentsFile, 'utf8'))).toEqual([{ ...agent('first'), model: 'after-eviction' }]);
  } finally {
    clearAgentConfigCache();
    await settle();
    removeTestTempDirSync(extraRoot);
  }
});


describe('native managed plugin setup persistence (#6004)', () => {
  it('persists ordered disabled selections through the real writer, detached cache and durable reload', async () => {
    const setup: ManagedAgentSetup = { version: 2, blocks: ['block'], skills: ['skill'], mcps: [CLUBHOUSE_MCP_PART_ID],
      plugins: [{ id: 'project-plugin', enabled: false, excludedConstituents: ['hook:1', 'mcp:0'] }, { id: 'app-plugin', enabled: false, excludedConstituents: [] }],
      templateId: 'template', helperChanges: { added: ['block'], removed: [] }, updatedAt: '2026-12-20', updatedBy: 'Dispatcher' };
    const expected = structuredClone(setup);
    const persistence = { prepare: vi.fn(async () => undefined), check: vi.fn() };
    const guard = { prepare: vi.fn(async () => undefined), check: vi.fn(), accepted: vi.fn(), persistence };
    await setManagedSetup(projectPath, agent('first').id, setup, guard);
    expect(guard.prepare).toHaveBeenCalledOnce();
    expect(guard.check).toHaveBeenCalledOnce();
    expect(guard.accepted).toHaveBeenCalledOnce();
    expect(peekCachedDurableConfig(projectPath, agent('first').id)?.managed).toEqual(expected);
    setup.plugins![0].excludedConstituents.push('caller-mutation');
    await flushAgentConfig(projectPath);
    expect(persistence.prepare).toHaveBeenCalled();
    expect(persistence.check).toHaveBeenCalled();
    const bytes = fs.readFileSync(agentsFile, 'utf8');
    expect(JSON.parse(bytes)[0].managed).toEqual(expected);
    const detached = peekCachedDurableConfig(projectPath, agent('first').id)!;
    detached.managed!.plugins![0].excludedConstituents.push('snapshot-mutation');
    expect(peekCachedDurableConfig(projectPath, agent('first').id)?.managed).toEqual(expected);
    clearAgentConfigCache(projectPath);
    await initializeDurableProject(projectPath);
    expect((await listDurable(projectPath))[0].managed).toEqual(expected);
    expect(fs.readFileSync(agentsFile, 'utf8')).toBe(bytes);
    await expect(setManagedSetup(projectPath, agent('first').id, { version: 1, blocks: [], skills: [], mcps: [] })).rejects.toThrow('Explicitly preserve or clear');
    await flushAgentConfig(projectPath);
    expect(fs.readFileSync(agentsFile, 'utf8')).toBe(bytes);
    await settle();
  });

  it.each([1, 2] as const)('keeps empty plugin selections byte-compatible with a legacy v1 record for input version %s', async version => {
    const legacy: ManagedAgentSetup = { version: 1, blocks: ['block'], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID], templateId: 'legacy' };
    const bytes = JSON.stringify([{ ...agent('first'), managed: legacy }], null, 2);
    fs.writeFileSync(agentsFile, bytes);
    await setManagedSetup(projectPath, agent('first').id, { ...legacy, version, plugins: [] });
    await flushAgentConfig(projectPath);
    expect(fs.readFileSync(agentsFile, 'utf8')).toBe(bytes);
    clearAgentConfigCache(projectPath);
    await initializeDurableProject(projectPath);
    expect((await listDurable(projectPath))[0].managed).toEqual(legacy);
    expect((await listDurable(projectPath))[0].managed).not.toHaveProperty('plugins');
    await settle();
  });

  it.each([
    { version: 99, blocks: [], skills: [], mcps: [] },
    { version: 2, blocks: [], skills: [], mcps: [], plugins: [{ id: 'plugin', enabled: 'yes', excludedConstituents: [] }] },
    { version: 2, blocks: [], skills: [], mcps: [], plugins: [{ id: 'plugin', enabled: false, excludedConstituents: [] }, { id: 'plugin', enabled: false, excludedConstituents: [] }] },
  ])('refuses invalid version/selections before cache or durable mutation: %j', async setup => {
    const bytes = fs.readFileSync(agentsFile, 'utf8');
    await expect(setManagedSetup(projectPath, agent('first').id, setup as unknown as ManagedAgentSetup)).rejects.toThrow();
    expect(peekCachedDurableConfig(projectPath, agent('first').id)?.managed).toBeUndefined();
    await flushAgentConfig(projectPath);
    expect(fs.readFileSync(agentsFile, 'utf8')).toBe(bytes);
  });
});
