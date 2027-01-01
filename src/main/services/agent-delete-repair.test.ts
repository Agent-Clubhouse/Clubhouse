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

import {
  clearAgentConfigCache, deleteUnregister, flushAgentConfig, flushAllAgentConfigs, initializeDurableProject,
} from './agent-config';
import { configCache, dropCacheEntry } from './agent-config-cache';
import { readAgents, writeAgents } from './agent-config-store';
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
const saved = (p: string) => JSON.parse(read(agentsFile(p))) as { id: string; name?: string }[];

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

/** Runs `during` while a delete of `doomed` is under way; the delete itself is refused, so it writes nothing. */
async function duringRefusedDelete(during: () => Promise<void>): Promise<void> {
  const gate = deferredVoid();
  const checking = deferredVoid();
  const deleting = withDeleteReview(
    async () => { checking.resolve(); await gate.promise; throw new Error('refused'); },
    () => deleteUnregister(project, doomed.id),
  );
  const refused = expect(deleting).rejects.toThrow('refused');
  await checking.promise;
  try {
    await during();
  } finally {
    // A delete left running would hold repairs in every later case.
    gate.resolve();
    await refused;
  }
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
    save(project, [doomed]);
    const copy = path.join(root, 'copy');
    fs.mkdirSync(copy);
    registered.paths = [project, other, copy];
    save(other, [keeper]);
    const original = save(copy, [keeper]);
    await initializeDurableProject(other);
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
});
