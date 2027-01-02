import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { deferredVoid } from '../../../test/deferred';

// #6823: loading a project's agents for the first time must not save repairs while a delete is under way.
// Every case runs on a throwaway project under the temp folder.

const registered = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock('./project-store', () => ({ list: vi.fn(async () => registered.paths.map((p) => ({ id: p, name: 'p', path: p }))) }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-settings-service', () => ({ readProjectAgentDefaults: vi.fn(async () => ({})) }));
vi.mock('./agent-system', () => ({ resolveOrchestrator: vi.fn(), isAgentRunning: vi.fn(() => false), killAgent: vi.fn() }));
vi.mock('./chat-idle-settings', () => ({ setAgentIdleSleep: vi.fn() }));
vi.mock('./agent-icon-files', async (importOriginal) => ({
  ...await importOriginal<typeof import('./agent-icon-files')>(), getAgentIconsDir: vi.fn(),
}));
// The real writer, so a case can make one save fail.
vi.mock('../util/state-file-backup', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../util/state-file-backup')>();
  return { ...actual, writeStateFileWithBackup: vi.fn(actual.writeStateFileWithBackup) };
});

import {
  clearAgentConfigCache, deleteCommitAndPush, deleteDurable, deleteForce, deleteSaveAsPatch, deleteUnregister, deleteWithCleanupBranch,
  flushAgentConfig, flushAllAgentConfigs, initializeDurableProject,
} from './agent-config';
import { configCache, dropCacheEntry } from './agent-config-cache';
import { readAgents, writeAgents } from './agent-config-store';
import { configWatchers } from './agent-config-watch';
import { getAgentIconsDir } from './agent-icon-files';
import { appLog } from './log-service';
import { writeStateFileWithBackup } from '../util/state-file-backup';
import { deleteAgent } from './agent-delete';
import { withDeleteReview } from './delete-review-guard';

let root: string;
let project: string;
let other: string;

const record = (id: string, name: string, extra: Record<string, unknown> = {}) =>
  ({ id, name, color: 'blue', createdAt: '2026-10-18T00:00:00.000Z', ...extra });
const agentsFile = (p: string) => path.join(p, '.clubhouse', 'agents.json');
const backupFile = (p: string) => `${agentsFile(p)}.bak`;
const read = (file: string) => fs.readFileSync(file, 'utf-8');
const saved = (p: string) => JSON.parse(read(agentsFile(p))) as Array<{ id: string; name?: string; icon?: string; parentAgentId?: string }>;

function save(p: string, rows: unknown[]): string {
  fs.mkdirSync(path.dirname(agentsFile(p)), { recursive: true });
  const text = JSON.stringify(rows, null, 2);
  fs.writeFileSync(agentsFile(p), text);
  return text;
}

const doomed = record('durable_doomed', 'doomed');
const keeper = record('durable_keeper', 'keeper');
const duplicated = [doomed, keeper, { ...keeper, name: 'keeper-copy' }];

beforeEach(() => {
  clearAgentConfigCache();
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'delete-repair-')));
  project = path.join(root, 'project');
  other = path.join(root, 'other');
  fs.mkdirSync(project);
  fs.mkdirSync(other);
  registered.paths = [project, other];
});

afterEach(async () => {
  await flushAllAgentConfigs();
  clearAgentConfigCache();
  removeTestTempDirSync(root);
});

/** Starts a delete that stays under way until the returned call, then is refused, so it writes nothing. */
async function startRefusedDelete(agentId: string): Promise<() => Promise<void>> {
  const gate = deferredVoid();
  const checking = deferredVoid();
  const deleting = withDeleteReview(
    async () => { checking.resolve(); await gate.promise; throw new Error('refused'); },
    () => deleteUnregister(project, agentId),
  );
  const refused = expect(deleting).rejects.toThrow('refused');
  await checking.promise;
  return async () => { gate.resolve(); await refused; };
}

async function duringRefusedDelete(during: () => Promise<void>): Promise<void> {
  const finish = await startRefusedDelete(doomed.id);
  try {
    await during();
  } finally {
    // A delete left running would hold repairs in every later case.
    await finish();
  }
}

/** Makes `copy`, a copied project sharing the keeper's ID with `other`, which owns it. */
async function copiedProject(extra: Record<string, unknown> = {}): Promise<{ copy: string; original: string }> {
  save(project, [doomed]);
  const copy = path.join(root, 'copy');
  fs.mkdirSync(copy);
  registered.paths = [project, other, copy];
  save(other, [{ ...keeper, ...extra }]);
  const original = save(copy, [{ ...keeper, ...extra }]);
  await initializeDurableProject(other);
  return { copy, original };
}

describe('settings repair while a delete is under way (#6823)', () => {
  it('Given duplicate records not loaded yet, When a delete checks them and refuses, Then nothing was saved before the check', async () => {
    const original = save(project, duplicated);
    let atRecordCheck: string | undefined;

    await expect(withDeleteReview(async () => {}, () => deleteUnregister(project, doomed.id), undefined, undefined, {
      force: false,
      checkRecord: () => {
        atRecordCheck = read(agentsFile(project));
        throw new Error('This batch approval expired.');
      },
    })).rejects.toThrow('This batch approval expired.');

    expect(atRecordCheck).toBe(original);
  });

  it('Given duplicate records and a helper, When deleteAgent runs, Then nothing is saved before the record check', async () => {
    const original = save(project, [...duplicated, record('durable_helper', 'helper', { parentAgentId: doomed.id })]);
    const seen: string[] = [];

    const result = await withDeleteReview(async () => {}, () => deleteAgent(project, doomed.id, { mode: 'unregister', helpers: 'keep' }),
      undefined, undefined, { force: false, checkRecord: () => { seen.push(read(agentsFile(project))); } });

    expect(result.ok).toBe(true);
    expect(seen[0]).toBe(original);
  });

  it('Given another project with duplicates, When it is first loaded during a delete, Then it is repaired only afterwards', async () => {
    save(project, [doomed]);
    const original = save(other, [keeper, { ...keeper, name: 'keeper-copy' }]);
    const gate = deferredVoid();
    const checking = deferredVoid();

    const deleting = withDeleteReview(async () => { checking.resolve(); await gate.promise; },
      () => deleteUnregister(project, doomed.id));
    await checking.promise;
    await initializeDurableProject(other);

    expect(read(agentsFile(other))).toBe(original);
    gate.resolve();
    await deleting;

    await vi.waitFor(() => expect(saved(other)).toHaveLength(1), { timeout: 5_000 });
    expect(saved(other)[0].name).toBe('keeper');
  });

  it('Given a refused delete, When it is over, Then the held repair is saved', async () => {
    const original = save(project, duplicated);
    await expect(withDeleteReview(async () => {}, () => deleteUnregister(project, doomed.id), undefined, undefined, {
      force: false, checkRecord: () => { throw new Error('refused'); },
    })).rejects.toThrow('refused');

    await vi.waitFor(() => expect(read(agentsFile(project))).not.toBe(original), { timeout: 5_000 });
    expect(saved(project).map((row) => row.name)).toEqual(['doomed', 'keeper']);
  });

  it('Given invalid records and a good backup, When the delete writes the list, Then the good backup is kept', async () => {
    const good = JSON.stringify([doomed, keeper]);
    save(project, [doomed, keeper, null]);
    fs.writeFileSync(backupFile(project), good);

    expect((await deleteUnregister(project, doomed.id)).ok).toBe(true);
    await flushAgentConfig(project);

    expect(saved(project).map((row) => row.id)).toEqual([keeper.id]);
    // The damaged list never replaces the last good copy.
    expect(JSON.parse(read(backupFile(project)))).toEqual([doomed, keeper]);
  });

  it('Given duplicates and a bad helper link, When the delete writes the list, Then neither comes back', async () => {
    save(project, [...duplicated, record('durable_loose', 'loose', { parentAgentId: 'durable_missing' })]);

    expect((await deleteUnregister(project, doomed.id)).ok).toBe(true);
    await flushAgentConfig(project);

    expect(saved(project).map((row) => row.name)).toEqual(['keeper', 'loose']);
    expect(saved(project)[1]).not.toHaveProperty('parentAgentId');
  });

  it('Given invalid records and a good backup, When a held repair is saved after the delete, Then the good backup is kept', async () => {
    save(project, [doomed]);
    const good = JSON.stringify([keeper, record('durable_other', 'other')]);
    save(other, [keeper, null]);
    fs.writeFileSync(backupFile(other), good);

    await duringRefusedDelete(async () => { await readAgents(other); });

    await vi.waitFor(() => expect(saved(other)).toHaveLength(1), { timeout: 5_000 });
    expect(read(backupFile(other))).toBe(good);
  });

  it('Given a held repair of invalid records, When the cached list is dropped and then written, Then the good backup is kept', async () => {
    save(project, [doomed]);
    const good = JSON.stringify([keeper, record('durable_other', 'other')]);
    const damaged = save(other, [keeper, null]);
    fs.writeFileSync(backupFile(other), good);

    await duringRefusedDelete(async () => {
      const rows = await readAgents(other);
      // What a failed or late file watcher does to a clean entry.
      dropCacheEntry(other, configCache.get(other)!);
      expect(read(agentsFile(other))).toBe(damaged);
      await writeAgents(other, rows);
      await flushAgentConfig(other);
    });

    expect(saved(other).map((row) => row.id)).toEqual([keeper.id]);
    expect(read(backupFile(other))).toBe(good);
  });

  it('Given a copied project sharing an agent ID, When it is first loaded during a delete, Then the new ID is saved only afterwards', async () => {
    const { copy, original } = await copiedProject();
    let newId = '';

    await duringRefusedDelete(async () => {
      await initializeDurableProject(copy);
      newId = (await readAgents(copy))[0].id;
      expect(read(agentsFile(copy))).toBe(original);
    });

    expect(newId).not.toBe(keeper.id);
    await vi.waitFor(() => expect(saved(copy)[0].id).toBe(newId), { timeout: 5_000 });
    expect((await readAgents(copy))[0].id).toBe(newId);
  });

  it('Given two deletes under way, When the first ends by being refused, Then nothing is saved until the second ends too', async () => {
    save(project, [doomed, keeper]);
    const original = save(other, [keeper, { ...keeper, name: 'keeper-copy' }]);
    const finishFirst = await startRefusedDelete(doomed.id);
    const finishSecond = await startRefusedDelete(keeper.id);
    try {
      await readAgents(other);
      await finishFirst();
      await flushAgentConfig(other);
      expect(read(agentsFile(other))).toBe(original);
    } finally {
      await finishSecond();
    }

    await vi.waitFor(() => expect(saved(other)).toHaveLength(1), { timeout: 5_000 });
  });

  it('Given a held repair, When saving it after the delete fails, Then the next save writes it and keeps the good backup', async () => {
    save(project, [doomed]);
    const good = JSON.stringify([keeper, record('durable_other', 'other')]);
    const damaged = save(other, [keeper, null]);
    fs.writeFileSync(backupFile(other), good);

    await duringRefusedDelete(async () => {
      await readAgents(other);
      vi.mocked(writeStateFileWithBackup).mockRejectedValueOnce(Object.assign(new Error('no save'), { code: 'EXDEV' }));
    });

    await vi.waitFor(() => expect(appLog).toHaveBeenCalledWith(
      'core:agent-config', 'error', 'Failed to write agents.json', expect.anything(),
    ), { timeout: 5_000 });
    expect(read(agentsFile(other))).toBe(damaged);
    expect(read(backupFile(other))).toBe(good);
    await flushAgentConfig(other);
    expect(saved(other).map((row) => row.id)).toEqual([keeper.id]);
    expect(read(backupFile(other))).toBe(good);
  });

  it('Given a held repair, When an outside edit is noticed, Then the edit stays and the next load repairs it', async () => {
    save(project, [doomed]);
    save(other, [keeper, { ...keeper, name: 'keeper-copy' }]);
    let edited = '';

    await duringRefusedDelete(async () => {
      await readAgents(other);
      edited = save(other, [keeper, { ...keeper, name: 'keeper-copy' }, record('durable_added', 'added')]);
      await vi.waitFor(() => expect(configCache.has(other)).toBe(false), { timeout: 10_000 });
    });

    expect(read(agentsFile(other))).toBe(edited);
    await readAgents(other);
    expect(saved(other).map((row) => row.name)).toEqual(['keeper', 'added']);
  }, 20_000); // waits on the real file watcher, whose backstop check runs only every 5s

  it('Given a held repair, When an outside edit is not noticed before the save, Then the edit and the repair both stay', async () => {
    save(project, [doomed]);
    save(other, [keeper, { ...keeper, name: 'keeper-copy' }]);

    await duringRefusedDelete(async () => {
      await readAgents(other);
      configWatchers.get(other)!.watch.stop();
      save(other, [{ ...keeper, name: 'renamed' }, { ...keeper, name: 'keeper-copy' }, record('durable_added', 'added')]);
    });

    await vi.waitFor(() => expect(saved(other).map((row) => row.name)).toEqual(['renamed', 'added']), { timeout: 5_000 });
  });

  it('Given a held new ID, When an outside edit is not noticed before the save, Then the edit is saved under the new ID', async () => {
    const { copy } = await copiedProject();
    let newId = '';

    await duringRefusedDelete(async () => {
      newId = (await readAgents(copy))[0].id;
      configWatchers.get(copy)!.watch.stop();
      save(copy, [{ ...keeper, name: 'renamed' }]);
    });

    await vi.waitFor(() => expect(saved(copy)).toMatchObject([{ id: newId, name: 'renamed' }]), { timeout: 5_000 });
    expect(saved(copy)).toHaveLength(1);
  });

  it('Given a copied project with an icon, When another save lands while the icon is copied, Then the new icon is still saved', async () => {
    const icons = path.join(root, 'icons');
    fs.mkdirSync(icons);
    fs.writeFileSync(path.join(icons, 'keeper.png'), 'icon');
    const { copy } = await copiedProject({ icon: 'keeper.png' });
    const copying = deferredVoid();
    const asked = deferredVoid();
    vi.mocked(getAgentIconsDir).mockImplementationOnce(async () => { asked.resolve(); await copying.promise; return icons; });
    let newId = '';

    await duringRefusedDelete(async () => {
      const loading = readAgents(copy);
      try {
        await asked.promise;
        await writeAgents(copy, configCache.get(copy)!.agents);
        await flushAgentConfig(copy);
      } finally {
        copying.resolve();
      }
      newId = (await loading)[0].id;
    });

    await vi.waitFor(() => expect(saved(copy)).toMatchObject([{ id: newId, icon: `${newId}.png` }]), { timeout: 5_000 });
  });

  it('Given a held helper-link repair, When an outside edit sets a valid helper link before flush, Then the outside link is kept (#6823)', async () => {
    save(project, [doomed]);
    const helper = record('durable_helper', 'helper', { parentAgentId: 'durable_missing' });
    save(other, [keeper, helper]);

    await duringRefusedDelete(async () => {
      await readAgents(other);
      configWatchers.get(other)!.watch.stop();
      save(other, [keeper, { ...helper, parentAgentId: keeper.id }]);
    });

    await vi.waitFor(() => {
      const rows = saved(other);
      expect(rows.find((row) => row.id === helper.id)?.parentAgentId).toBe(keeper.id);
    }, { timeout: 5_000 });
  });

  it('Given a held new ID, When an outside edit adds a helper under the copied parent old ID, Then the helper follows the new parent ID (#6823)', async () => {
    const { copy } = await copiedProject();
    let newParentId = '';

    await duringRefusedDelete(async () => {
      newParentId = (await readAgents(copy))[0].id;
      configWatchers.get(copy)!.watch.stop();
      save(copy, [keeper, record('durable_outside_helper', 'outside-helper', { parentAgentId: keeper.id })]);
    });

    await vi.waitFor(() => {
      const rows = saved(copy);
      expect(rows.find((row) => row.id === 'durable_outside_helper')?.parentAgentId).toBe(newParentId);
    }, { timeout: 5_000 });
  });

  it('Given a copied parent and helper that both get new IDs with icons, Then the helper also keeps its copied icon (#6823)', async () => {
    const icons = path.join(root, 'icons-pair');
    fs.mkdirSync(icons);
    fs.writeFileSync(path.join(icons, 'keeper.png'), 'parent-icon');
    fs.writeFileSync(path.join(icons, 'helper.png'), 'helper-icon');
    vi.mocked(getAgentIconsDir).mockResolvedValueOnce(icons).mockResolvedValueOnce(icons);

    save(project, [doomed]);
    const copy = path.join(root, 'copy-pair');
    fs.mkdirSync(copy);
    registered.paths = [project, other, copy];
    const parentRow = { ...keeper, icon: 'keeper.png' };
    const helperRow = record('durable_helper_pair', 'helper', { parentAgentId: keeper.id, icon: 'helper.png' });
    save(other, [parentRow, helperRow]);
    save(copy, [parentRow, helperRow]);
    await initializeDurableProject(other);

    let newParentId = '';
    let newHelperId = '';
    await duringRefusedDelete(async () => {
      const loaded = await readAgents(copy);
      newParentId = loaded[0].id;
      newHelperId = loaded[1].id;
    });

    await vi.waitFor(() => {
      expect(saved(copy)).toMatchObject([
        { id: newParentId, icon: `${newParentId}.png` },
        { id: newHelperId, parentAgentId: newParentId, icon: `${newHelperId}.png` },
      ]);
    }, { timeout: 5_000 });
  });

  it('Given a copied project whose cache entry is replaced while icons are copying, Then the stale icon follow-up never creates an empty agents.json (#6823)', async () => {
    const icons = path.join(root, 'icons-stale');
    fs.mkdirSync(icons);
    fs.writeFileSync(path.join(icons, 'keeper.png'), 'icon');
    const { copy } = await copiedProject({ icon: 'keeper.png' });
    const copying = deferredVoid();
    const asked = deferredVoid();
    vi.mocked(getAgentIconsDir).mockImplementationOnce(async () => { asked.resolve(); await copying.promise; return icons; });

    await duringRefusedDelete(async () => {
      const loading = readAgents(copy);
      try {
        await asked.promise;
        configWatchers.get(copy)!.watch.stop();
        fs.rmSync(agentsFile(copy));
        dropCacheEntry(copy, configCache.get(copy)!);
        expect(await readAgents(copy)).toEqual([]);
      } finally {
        copying.resolve();
      }
      await loading;
    });

    await flushAllAgentConfigs();
    expect(fs.existsSync(agentsFile(copy))).toBe(false);
  });

  it.each([
    ['deleteDurable', () => deleteDurable(project, doomed.id), true],
    ['deleteCommitAndPush', () => deleteCommitAndPush(project, doomed.id), true],
    ['deleteWithCleanupBranch', () => deleteWithCleanupBranch(project, doomed.id), true],
    ['deleteForce', () => deleteForce(project, doomed.id), false],
    ['deleteUnregister', () => deleteUnregister(project, doomed.id), true],
  ] as const)('Given %s is under way, When another project loads malformed settings, Then repairs wait until it ends (#6823)', async (_name, runDelete, rejects) => {
    save(project, [doomed]);
    const original = save(other, [keeper, { ...keeper, name: 'keeper-copy' }]);
    const gate = deferredVoid();
    const checking = deferredVoid();
    const deleting = withDeleteReview(
      async () => { checking.resolve(); await gate.promise; throw new Error('refused'); },
      () => runDelete(),
    );
    const settled = rejects
      ? expect(deleting).rejects.toThrow('refused')
      : expect(deleting).resolves.toMatchObject({ ok: false });
    await checking.promise;
    try {
      await readAgents(other);
      await flushAgentConfig(other);
      expect(read(agentsFile(other))).toBe(original);
    } finally {
      gate.resolve();
      await settled;
    }

    await vi.waitFor(() => expect(saved(other)).toHaveLength(1), { timeout: 5_000 });
  });

  it('Given deleteSaveAsPatch loads duplicate records, When it refuses before deleting, Then repairs are held until it ends (#6823)', async () => {
    const original = save(project, duplicated);
    vi.mocked(writeStateFileWithBackup).mockClear();
    const result = await deleteSaveAsPatch(project, doomed.id, path.join(root, 'out.patch'));
    expect(result.ok).toBe(false);
    // Neither readAgentsFromDisk nor deleteSaveAsPatch wrote synchronously during the delete.
    expect(read(agentsFile(project))).toBe(original);
    // The repair is scheduled via afterDeletes once deleteSaveAsPatch exits.
    await vi.waitFor(() => expect(saved(project)).toHaveLength(2), { timeout: 5_000 });
  });
});
