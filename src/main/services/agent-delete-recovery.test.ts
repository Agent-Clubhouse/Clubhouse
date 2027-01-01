import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferredVoid } from '../../../test/deferred';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { DurableAgentConfig } from '../../shared/types';

vi.mock('./project-store', () => ({ list: vi.fn(async () => []) }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-settings-service', () => ({ readProjectAgentDefaults: vi.fn(async () => ({})) }));
vi.mock('./agent-system', () => ({ resolveOrchestrator: vi.fn(), isAgentRunning: vi.fn(() => false), killAgent: vi.fn() }));
vi.mock('./chat-idle-settings', () => ({ setAgentIdleSleep: vi.fn() }));

import {
  clearAgentConfigCache, deleteDurable, deleteForce, deleteUnregister, flushAllAgentConfigs, getDurableConfig,
  initializeDurableProject, INTERRUPTED_CREATION_REASON, onDurableCreationEvent, recoverInterruptedCreations,
} from './agent-config';
import * as folders from './agent-folder-review';
import { withDeleteReview } from './delete-review-guard';
import { RemoteManagementAuthorityError, withRemoteManagementAuthority } from './remote-management-authority';

let root: string;
let project: string;
let other: string;

const agent = (id: string): DurableAgentConfig => ({ id, name: id, color: 'blue', createdAt: '2026-10-18T00:00:00.000Z' });
const doomed = agent('durable_6825_doomed');
const second = agent('durable_6825_second');
const interruptedId = 'durable_6825_interrupted';
const agentsFile = (projectPath: string) => path.join(projectPath, '.clubhouse', 'agents.json');
const read = (projectPath: string) => fs.readFileSync(agentsFile(projectPath), 'utf8');
const saved = (projectPath: string) => JSON.parse(read(projectPath)) as DurableAgentConfig[];

function interrupted(projectPath: string, id = interruptedId, contents?: string) {
  const worktreePath = path.join(projectPath, '.clubhouse', 'agents', id);
  fs.mkdirSync(worktreePath, { recursive: true });
  if (contents !== undefined) fs.writeFileSync(path.join(worktreePath, 'work.txt'), contents);
  const folderIdentity = folders.agentFolderIdentity(worktreePath);
  expect(folderIdentity).toBeDefined();
  const record = agent(id);
  return {
    ...record,
    worktreePath,
    creation: {
      state: 'creating', stage: 'config_created', startedAt: record.createdAt,
      owner: { pid: process.pid, instanceId: 'previous-run' }, folderOwned: true, folderIdentity,
    },
  } satisfies DurableAgentConfig;
}

function save(projectPath: string, agents: DurableAgentConfig[]): string {
  fs.mkdirSync(path.dirname(agentsFile(projectPath)), { recursive: true });
  const text = JSON.stringify(agents, null, 2);
  fs.writeFileSync(agentsFile(projectPath), text);
  return text;
}

function pauseDelete<T>(run: () => Promise<T>, refusal?: string) {
  const entered = deferredVoid();
  const gate = deferredVoid();
  const result = withDeleteReview(async () => {
    entered.resolve();
    await gate.promise;
    if (refusal) throw new Error(refusal);
  }, run);
  return { entered: entered.promise, resume: gate.resolve, result };
}

async function expectRecovery(projectPath: string, record: ReturnType<typeof interrupted>) {
  await vi.waitFor(() => expect(saved(projectPath).find(({ id }) => id === record.id)?.creation).toMatchObject({
    state: 'failed', reason: INTERRUPTED_CREATION_REASON,
  }), { timeout: 5_000 });
  expect(fs.existsSync(record.worktreePath)).toBe(false);
}

beforeEach(() => {
  clearAgentConfigCache();
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'delete-recovery-')));
  project = path.join(root, 'project');
  other = path.join(root, 'other');
});

afterEach(async () => {
  await flushAllAgentConfigs();
  clearAgentConfigCache();
  removeTestTempDirSync(root);
});

describe('interrupted creation recovery during agent deletion (#6825)', () => {
  // Given an interrupted creation and no active delete
  // When the project first initializes
  // Then initialization still recovers the creation before returning
  it('recovers normally when no delete is running', async () => {
    const record = interrupted(project);
    save(project, [record]);

    await initializeDurableProject(project);

    expect(saved(project)[0].creation).toMatchObject({ state: 'failed', reason: INTERRUPTED_CREATION_REASON });
    expect(fs.existsSync(record.worktreePath)).toBe(false);
  });

  // Given a cold project with an interrupted creation and a file in its folder
  // When explicit recovery loads the project and the load schedules recovery too
  // Then one pass reports the saved result and preserves the file
  it('shares explicit recovery with the recovery scheduled by its cold read', async () => {
    const record = interrupted(project, interruptedId, 'unconfirmed work');
    save(project, [record]);
    const events = vi.fn();
    const unsubscribe = onDurableCreationEvent(events);
    const removing = vi.spyOn(folders, 'removeEmptyAgentFolder');

    try {
      const recovered = await recoverInterruptedCreations(project);
      expect(recovered).toEqual([record.id]);
      expect(saved(project)[0].creation).toMatchObject({ state: 'failed', cleanupPending: true });
      expect(fs.readFileSync(path.join(record.worktreePath, 'work.txt'), 'utf8')).toBe('unconfirmed work');
      expect(await recoverInterruptedCreations(project)).toEqual([]);
      expect(events).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: record.id, stage: 'failed' }));
      expect(removing).toHaveBeenCalledTimes(1);
    } finally {
      await initializeDurableProject(project);
      removing.mockRestore();
      unsubscribe();
    }
  });

  // Given an approved delete that loads its own cold project and an unrelated interrupted creation
  // When the project initializes during the delete's review
  // Then the interrupted agent's record and folder stay intact until the delete finishes
  it('holds recovery in the project being deleted from', async () => {
    const record = interrupted(project);
    const original = save(project, [doomed, record]);
    let checks = 0;
    const guard = async () => {
      if (++checks !== 2) return; // The delete has read the agents by its second review check.
      await initializeDurableProject(project);
      expect(read(project)).toBe(original);
      expect(fs.existsSync(record.worktreePath)).toBe(true);
    };

    await withDeleteReview(guard, () => deleteDurable(project, doomed.id));

    expect(checks).toBeGreaterThanOrEqual(2);
    await expectRecovery(project, record);
    expect(saved(project).map(({ id }) => id)).toEqual([record.id]);
  });

  // Given an interrupted creation that is itself named in the delete and a second interrupted creation
  // When the delete needs the named agent's recovery to settle
  // Then only that agent is recovered before removal and the other recovers afterwards
  it('settles only the named interrupted creation inside the delete', async () => {
    const named = interrupted(project, doomed.id);
    const unrelated = interrupted(project);
    save(project, [named, unrelated]);
    const statesAtRemoval: Array<string | undefined> = [];
    const foldersAtRemoval: boolean[] = [];

    await withDeleteReview(async () => {}, () => deleteDurable(project, named.id), undefined, undefined, {
      force: false,
      checkRecord: () => {
        statesAtRemoval.push(...saved(project).map(({ creation }) => creation?.state));
        foldersAtRemoval.push(fs.existsSync(named.worktreePath), fs.existsSync(unrelated.worktreePath));
      },
    });

    expect(statesAtRemoval).toEqual(['failed', 'creating']);
    expect(foldersAtRemoval).toEqual([false, true]);
    await expectRecovery(project, unrelated);
  });

  // Given initialization is recovering an interrupted creation and has removed its claimed empty folder
  // When a delete starts before recovery can save the failed record and waits for that initialization
  // Then initialization releases the delete and recovery saves the record once the delete ends
  it('defers the record write and releases initialization waiters', async () => {
    save(project, [doomed]);
    const record = interrupted(other);
    const original = save(other, [record]);
    const finish = deferredVoid();
    let deleting: ReturnType<typeof deleteUnregister> | undefined;
    const checked = vi.fn();
    const events = vi.fn();
    const unsubscribe = onDurableCreationEvent(events);
    const remove = folders.removeEmptyAgentFolder;
    const removing = vi.spyOn(folders, 'removeEmptyAgentFolder').mockImplementation((folder, authorize) => {
      remove(folder, authorize);
      if (folder !== record.worktreePath) return;
      deleting = withDeleteReview(async () => {
        await Promise.race([initializing, finish.promise]);
        checked();
        await finish.promise;
      }, () => deleteUnregister(project, doomed.id));
    });
    const initializing = initializeDurableProject(other);

    try {
      await vi.waitFor(() => expect(checked).toHaveBeenCalled(), { timeout: 5_000 });
      expect(fs.existsSync(record.worktreePath)).toBe(false);
      expect((await getDurableConfig(other, record.id))?.creation?.state).toBe('creating');
      expect(read(other)).toBe(original);
      expect(events).not.toHaveBeenCalled();

      finish.resolve();
      await expect(deleting).resolves.toMatchObject({ ok: true });
      await vi.waitFor(() => expect(events).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: record.id, stage: 'failed' })));
      await expectRecovery(other, record);
      expect(removing).toHaveBeenCalledTimes(1);
    } finally {
      finish.resolve();
      await Promise.allSettled([initializing, deleting]);
      await initializeDurableProject(other);
      removing.mockRestore();
      unsubscribe();
    }
  });

  // Given another project opens during a pending remote delete
  // When review expires and the delete returns a failure or throws
  // Then recovery runs after the failure without reopening that project
  it.each([
    ['returns a failure', () => expect(deleteForce(project, doomed.id)).resolves.toEqual({ ok: false, message: 'refused' })],
    ['throws', () => expect(deleteUnregister(project, doomed.id)).rejects.toThrow('refused')],
  ] as const)('recovers in another project after a delete %s', async (_outcome, remove) => {
    const originalDeleteProject = save(project, [doomed]);
    const record = interrupted(other);
    const original = save(other, [record]);
    let canManage = true;
    const deletion = pauseDelete(() => withRemoteManagementAuthority(() => {
      if (!canManage) throw new RemoteManagementAuthorityError();
    }, async () => { await remove(); }), 'refused');

    try {
      await deletion.entered;
      await initializeDurableProject(other);
      expect(read(other)).toBe(original);
      expect(fs.existsSync(record.worktreePath)).toBe(true);
    } finally {
      canManage = false;
      deletion.resume();
      await deletion.result;
    }

    await expectRecovery(other, record);
    expect(read(project)).toBe(originalDeleteProject);
  });

  // Given two overlapping deletes and a first load of a project with interrupted creations
  // When one delete finishes and the project is reloaded while the other still runs
  // Then recovery remains held until both finish and preserves the folder with unconfirmed work
  it('recovers after the last overlapping delete, preserving unconfirmed files', async () => {
    save(project, [doomed, second]);
    const empty = interrupted(other);
    const withWork = interrupted(other, 'durable_6825_interrupted_with_work', 'unconfirmed work');
    const original = save(other, [empty, withWork]);
    const first = pauseDelete(() => deleteUnregister(project, doomed.id));
    const last = pauseDelete(() => deleteUnregister(project, second.id));

    try {
      await Promise.all([first.entered, last.entered]);
      await initializeDurableProject(other);
      expect(read(other)).toBe(original);
      expect(fs.existsSync(empty.worktreePath)).toBe(true);
      first.resume();
      await expect(first.result).resolves.toMatchObject({ ok: true });
      clearAgentConfigCache(other);
      await initializeDurableProject(other);
      expect(read(other)).toBe(original);
      expect(fs.existsSync(empty.worktreePath)).toBe(true);
    } finally {
      first.resume();
      last.resume();
      await Promise.allSettled([first.result, last.result]);
    }

    await expect(last.result).resolves.toMatchObject({ ok: true });
    await expectRecovery(other, empty);
    await vi.waitFor(() => expect(saved(other).find(({ id }) => id === withWork.id)?.creation).toMatchObject({
      state: 'failed', cleanupPending: true,
    }), { timeout: 5_000 });
    expect(fs.readFileSync(path.join(withWork.worktreePath, 'work.txt'), 'utf8')).toBe('unconfirmed work');
  });
});
