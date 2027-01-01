import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { HelperCascadeResult, WorktreeStatus } from '../../shared/types';
import { removeTestTempDirSync } from '../../../test/temp-dir';

const calls: string[] = [];

vi.mock('./agent-config', () => ({
  getDurableConfig: vi.fn(),
  getWorktreeStatus: vi.fn(),
  deleteCommitAndPush: vi.fn(async () => { calls.push('delete:commit-push'); return { ok: true, message: 'Committed and pushed' }; }),
  deleteWithCleanupBranch: vi.fn(async () => { calls.push('delete:cleanup-branch'); return { ok: true, message: 'Cleanup branch pushed' }; }),
  deleteSaveAsPatch: vi.fn(async () => { calls.push('delete:save-patch'); return { ok: true, message: 'Patch saved' }; }),
  prepareSaveAsPatch: vi.fn(async () => ({ current: () => {}, run: (operation: () => Promise<unknown>) => operation() })),
  deleteForce: vi.fn(async () => { calls.push('delete:force'); return { ok: true, message: 'Deleted the agent and its worktree' }; }),
  deleteUnregister: vi.fn(async () => { calls.push('delete:unregister'); return { ok: true, message: 'Removed from agents list (files left on disk)' }; }),
}));
vi.mock('./agent-system', () => ({
  isAgentRunning: vi.fn(() => false),
  killAgent: vi.fn(async (id: string) => { calls.push(`kill:${id}`); }),
}));
const registrations = vi.hoisted(() => new Map<string, { projectPath: string; cwd?: string; nonce?: string }>());
vi.mock('./agent-registry', () => ({
  agentRegistry: { getAllRegistrations: () => new Map(registrations), get: (id: string) => registrations.get(id) },
}));
vi.mock('./helper-index', () => ({ listHelpersEverywhere: vi.fn(async () => []) }));
vi.mock('./orchestration-policy', () => ({
  settleHelpers: vi.fn(),
  withAgentLock: vi.fn((_p: string, id: string, fn: () => Promise<unknown>) => { calls.push(`lock:${id}`); return fn(); }),
}));
vi.mock('./dispatcher/dispatcher-service', () => ({
  isDispatcherPath: (p: string) => p === '/dispatcher',
  isDispatcherIdentityAgentId: (id: string) => id === 'disp',
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./one-time-notices', () => ({ postNotice: vi.fn() }));
const gate = vi.hoisted(() => ({ open: new Map<string, { crossProject: boolean; control?: string }>() }));
vi.mock('./clubhouse-mcp/orchestration-gate', () => ({
  isOrchestrationEnabled: (id: string) => gate.open.has(id),
  isCrossProjectEnabled: (id: string) => gate.open.get(id)?.crossProject === true,
  orchestrationControl: (id: string) => gate.open.get(id)?.control,
  setOrchestrationEnabled: vi.fn((id: string, on: boolean, o: { crossProject?: boolean; control?: string } = {}) => {
    if (on) gate.open.set(id, { crossProject: !!o.crossProject, ...(o.control && { control: o.control }) });
    else gate.open.delete(id);
  }),
}));

import * as agentConfig from './agent-config';
import { FolderInspectionRefusal } from './agent-errors';
import { isAgentRunning, killAgent } from './agent-system';
import { assertDeleteReview, assertDeleteReviewCurrent, withDeleteReview, type DeleteReviewProgress } from './delete-review-guard';
import { listHelpersEverywhere } from './helper-index';
import { appLog } from './log-service';
import { postNotice } from './one-time-notices';
import { settleHelpers } from './orchestration-policy';
import { AGENT_DELETE_MODES, assertNoQuickAgentsIn, deleteAgent, isDeleteRefusal, QuickAgentInWorktreeError } from './agent-delete';
import { RemoteManagementAuthorityError } from './remote-management-authority';
import { setProducingRuntime } from '../telemetry/__test-utils__/producing-runtime';
import type { Classification, TelemetryRuntime } from '../telemetry/types';
import { ATTR } from '../../shared/telemetry/attributes';

const PROJECT = '/projects/app';
const OTHER = '/projects/site';
const STOP_DETAIL = 'Provider failed near /private/synthetic-stop-secret';
const QUICK_IN_WORKTREE = 'A quick agent is running in the worktree. Stop it before removing the worktree.';
const orchestrator = { id: 'orch', name: 'Lead', color: 'indigo', createdAt: 'x', worktreePath: '/projects/app/.clubhouse/agents/lead', branch: 'lead/standby' };
const helperRows = [
  { projectPath: PROJECT, config: { id: 'h1', name: 'scout', color: 'blue', createdAt: 'x', parentAgentId: 'orch' } },
  { projectPath: OTHER, config: { id: 'h2', name: 'fixer', color: 'red', createdAt: 'x', parentAgentId: 'orch', parentProjectPath: PROJECT } },
];
const clean: WorktreeStatus = { isValid: true, branch: 'lead/standby', uncommittedFiles: [], unpushedCommits: [], hasRemote: true };

const tempRoots: string[] = [];

function makeWorktreeFixture() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-delete-'));
  tempRoots.push(temp);
  const root = fs.realpathSync.native(temp);
  const project = path.join(root, 'project');
  const worktree = path.join(project, '.clubhouse', 'agents', 'lead');
  const nested = path.join(worktree, 'packages', 'web');
  fs.mkdirSync(nested, { recursive: true });
  vi.mocked(agentConfig.getDurableConfig).mockResolvedValue({ ...orchestrator, worktreePath: worktree } as never);
  return { root, project, worktree, nested };
}

function linkDirectory(target: string, alias: string, skip: () => void) {
  try {
    fs.symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP')) return skip();
    throw error;
  }
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) removeTestTempDirSync(root);
});

function mockRunningAgents(...ids: string[]): Set<string> {
  const running = new Set(ids);
  vi.mocked(isAgentRunning).mockImplementation((id) => running.has(id));
  vi.mocked(killAgent).mockImplementation(async (id, _project, _orchestrator, _trigger, opts) => {
    opts?.beforeStop?.();
    calls.push(`kill:${id}`);
    running.delete(id);
  });
  return running;
}

beforeEach(() => {
  vi.clearAllMocks();
  calls.length = 0;
  registrations.clear();
  gate.open.clear();
  vi.mocked(agentConfig.getDurableConfig).mockResolvedValue(orchestrator as never);
  vi.mocked(agentConfig.getWorktreeStatus).mockResolvedValue(clean);
  vi.mocked(listHelpersEverywhere).mockResolvedValue([]);
  vi.mocked(isAgentRunning).mockReturnValue(false);
  // The default stop succeeds for the main agent. Quick-agent cases track each exit separately.
  vi.mocked(killAgent).mockImplementation(async (id: string) => {
    calls.push(`kill:${id}`);
    if (id === 'orch') vi.mocked(isAgentRunning).mockReturnValue(false);
  });
  vi.mocked(settleHelpers).mockImplementation(async (_p, _id, choice) => {
    calls.push(`settle:${choice}`);
    return { ok: true, message: choice === 'dispose' ? 'Deleted 2 helper(s)' : 'Kept 2 helper(s)', helperIds: ['h1', 'h2'] };
  });
});

describe('deleteAgent (#3182)', () => {
  it.each([
    ['commit-push', 'deleteCommitAndPush'],
    ['cleanup-branch', 'deleteWithCleanupBranch'],
  ] as const)('%s: a failed save reaches the caller as a refusal, not a delete (#4348)', async (mode, fn) => {
    const message = "Couldn't commit the agent's changes: hook failed. Nothing was deleted; the agent and its worktree files are kept.";
    vi.mocked(agentConfig[fn]).mockResolvedValueOnce({ ok: false, message });
    const result = await deleteAgent(PROJECT, 'orch', { mode });
    expect(result).toEqual({ ok: false, message });
  });

  it('blocks a force delete of an interrupted controller target before stopping anything but allows Leave files', async () => {
    const held = { ...orchestrator, controllerHelper: true, targetProjectPath: OTHER, branchOwned: true,
      creation: { state: 'failed', startedAt: 'x', cleanupPending: true } } as const;
    vi.mocked(agentConfig.getDurableConfig).mockResolvedValue(held);
    mockRunningAgents('orch');
    const result = await deleteAgent(PROJECT, 'orch', { mode: 'force', forceWorktree: true, helpers: 'dispose', forceHelpers: true });
    expect(result).toEqual({ ok: false, message: 'Clubhouse could not verify the original repository for this interrupted helper. Review its folder and branch, or choose Leave files.' });
    expect(isDeleteRefusal(result)).toBe(true);
    expect(calls).toEqual(['lock:orch']);
    expect(listHelpersEverywhere).not.toHaveBeenCalled();
    expect(settleHelpers).not.toHaveBeenCalled();
    expect(killAgent).not.toHaveBeenCalled();
    expect(agentConfig.deleteForce).not.toHaveBeenCalled();

    await expect(deleteAgent(PROJECT, 'orch', { mode: 'unregister' })).resolves.toMatchObject({ ok: true, deleted: true });
    expect(agentConfig.deleteUnregister).toHaveBeenCalledOnce();
  });

  it('deletes an agent with no helpers in the chosen mode, under its lock', async () => {
    const result = await deleteAgent(PROJECT, 'orch', { mode: 'force' });
    expect(result).toEqual({ ok: true, message: 'Deleted the agent and its worktree', deleted: true });
    expect(calls).toEqual(['lock:orch', 'delete:force']);
    expect(settleHelpers).not.toHaveBeenCalled();
  });

  it('without a helper choice, lists the helpers and changes nothing', async () => {
    vi.mocked(listHelpersEverywhere).mockResolvedValueOnce(helperRows as never);
    const result = await deleteAgent(PROJECT, 'orch', { mode: 'force' });
    expect(result.ok).toBe(false);
    expect(result.message).toBe('Lead has 2 helpers. Choose whether to delete or keep them.');
    expect(result.needsHelperChoice).toEqual({ helpers: [{ id: 'h1', name: 'scout' }, { id: 'h2', name: 'fixer' }] });
    expect(calls).toEqual(['lock:orch']);
  });

  it('delete: deletes the helpers in every project, then stops and deletes the orchestrator', async () => {
    vi.mocked(listHelpersEverywhere).mockResolvedValueOnce(helperRows as never);
    vi.mocked(isAgentRunning).mockReturnValue(true);
    const result = await deleteAgent(PROJECT, 'orch', { mode: 'force', helpers: 'dispose' });
    expect(result).toEqual({
      ok: true, message: 'Deleted the agent and its worktree', deleted: true,
      helpers: { ok: true, message: 'Deleted 2 helper(s)', helperIds: ['h1', 'h2'] },
    });
    expect(listHelpersEverywhere).toHaveBeenCalledWith(PROJECT, 'orch', { recursive: true });
    expect(settleHelpers).toHaveBeenCalledWith(PROJECT, 'orch', 'dispose', undefined);
    expect(killAgent).toHaveBeenCalledWith('orch', PROJECT, undefined, 'user', { waitForExit: true, throwOnFailure: true });
    expect(calls).toEqual(['lock:orch', 'settle:dispose', 'kill:orch', 'delete:force']);
  });

  it('a stop that fails refuses the delete, still reports settled helpers, and the gate opens again (#3199)', async () => {
    gate.open.set('orch', { crossProject: false });
    vi.mocked(listHelpersEverywhere).mockResolvedValueOnce(helperRows as never);
    vi.mocked(isAgentRunning).mockReturnValue(true);
    vi.mocked(killAgent).mockRejectedValueOnce(new Error(STOP_DETAIL));
    const result = await deleteAgent(PROJECT, 'orch', { mode: 'force', helpers: 'dispose' });
    expect(result).toMatchObject({
      ok: false, stopFailed: 'stop_failed',
      message: 'Lead couldn\'t be stopped. Its helpers were settled, but it was not deleted.',
      helpers: { ok: true, helperIds: ['h1', 'h2'] },
    });
    expect(isDeleteRefusal(result)).toBe(false);
    expect(appLog).toHaveBeenCalledWith('core:agent-config', 'warn', 'Agent delete stopped: the agent did not stop', {
      meta: { agentId: 'orch', error: 'stop_failed' },
    });
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(STOP_DETAIL);
    expect(agentConfig.deleteForce).not.toHaveBeenCalled();
    expect(gate.open.has('orch')).toBe(true);
  });

  it('an agent still running after its stop is not deleted: agent_still_running (#3199)', async () => {
    vi.mocked(isAgentRunning).mockReturnValue(true);
    vi.mocked(killAgent).mockImplementationOnce(async (id: string) => { calls.push(`kill:${id}`); });
    const result = await deleteAgent(PROJECT, 'orch', { mode: 'force' });
    expect(result).toMatchObject({ ok: false, stopFailed: 'agent_still_running', message: 'Lead couldn\'t be stopped. It was not deleted.' });
    expect(calls).toEqual(['lock:orch', 'kill:orch']);
    expect(agentConfig.deleteForce).not.toHaveBeenCalled();
  });

  it('propagates the original remote refusal from an unreviewed main stop', async () => {
    vi.mocked(isAgentRunning).mockReturnValue(true);
    const refusal = new RemoteManagementAuthorityError();
    vi.mocked(killAgent).mockRejectedValueOnce(refusal);
    await expect(deleteAgent(PROJECT, 'orch', { mode: 'force' })).rejects.toBe(refusal);
    expect(agentConfig.deleteForce).not.toHaveBeenCalled();
  });

  it('delete: helpers with work at risk stop it before the orchestrator is touched', async () => {
    vi.mocked(listHelpersEverywhere).mockResolvedValueOnce(helperRows as never);
    vi.mocked(isAgentRunning).mockReturnValue(true);
    const blocked: HelperCascadeResult = {
      ok: false,
      message: 'scout has work that deleting would lose, or couldn\'t be checked',
      blocked: [{ agentId: 'h1', name: 'scout', checks: { dirty: 3, unpushed: 0, unmerged: 0 } }],
    };
    vi.mocked(settleHelpers).mockResolvedValueOnce(blocked);
    const result = await deleteAgent(PROJECT, 'orch', { mode: 'force', helpers: 'dispose' });
    expect(result).toEqual({ ok: false, message: blocked.message, helpers: blocked });
    expect(killAgent).not.toHaveBeenCalled();
    expect(agentConfig.deleteForce).not.toHaveBeenCalled();
  });

  it('delete: a helper that failed part way keeps the orchestrator', async () => {
    vi.mocked(listHelpersEverywhere).mockResolvedValueOnce(helperRows as never);
    const partial: HelperCascadeResult = {
      ok: false, message: 'Deleted 1 of 2 helpers', helperIds: ['h2'],
      failed: [{ agentId: 'h1', name: 'scout', reason: 'EBUSY' }],
    };
    vi.mocked(settleHelpers).mockResolvedValueOnce(partial);
    const result = await deleteAgent(PROJECT, 'orch', { mode: 'force', helpers: 'dispose' });
    expect(result).toEqual({ ok: false, message: 'Deleted 1 of 2 helpers', helpers: partial });
    expect(agentConfig.deleteForce).not.toHaveBeenCalled();
  });

  it('passes forceHelpers through to the delete', async () => {
    vi.mocked(listHelpersEverywhere).mockResolvedValueOnce(helperRows as never);
    await deleteAgent(PROJECT, 'orch', { mode: 'force', helpers: 'dispose', forceHelpers: true });
    expect(settleHelpers).toHaveBeenCalledWith(PROJECT, 'orch', 'dispose', true);
  });

  it('keep: releases the helpers, then deletes', async () => {
    vi.mocked(listHelpersEverywhere).mockResolvedValueOnce(helperRows as never);
    const result = await deleteAgent(PROJECT, 'orch', { mode: 'unregister', helpers: 'keep' });
    expect(result.ok).toBe(true);
    expect(calls).toEqual(['lock:orch', 'settle:keep', 'delete:unregister']);
  });

  it('save-patch writes to the given file', async () => {
    await deleteAgent(PROJECT, 'orch', { mode: 'save-patch', savePath: '/tmp/lead.patch' });
    expect(agentConfig.deleteSaveAsPatch).toHaveBeenCalledWith(PROJECT, 'orch', '/tmp/lead.patch');
  });

  it('refuses save-patch with no file, an unknown mode and the Dispatcher without changing anything', async () => {
    expect(await deleteAgent(PROJECT, 'orch', { mode: 'save-patch' })).toEqual({ ok: false, message: 'save-patch needs a file to save to' });
    expect((await deleteAgent(PROJECT, 'orch', { mode: 'shred' as never })).message).toMatch(/Unknown delete mode/);
    expect(await deleteAgent('/dispatcher', 'x', { mode: 'force' })).toEqual({ ok: false, message: 'The Dispatcher can\'t be deleted.' });
    expect(await deleteAgent(PROJECT, 'disp', { mode: 'force' })).toEqual({ ok: false, message: 'The Dispatcher can\'t be deleted.' });
    expect(calls.filter((c) => !c.startsWith('lock:'))).toEqual([]);
  });

  it.each(AGENT_DELETE_MODES)('succeeds in %s mode for an agent whose record is already gone, changing nothing (#3246)', async (mode) => {
    vi.mocked(agentConfig.getDurableConfig).mockResolvedValueOnce(null);
    const result = await deleteAgent(PROJECT, 'gone', { mode, savePath: '/tmp/gone.patch' });
    expect(result).toMatchObject({ ok: true, deleted: true });
    expect(calls.filter((c) => !c.startsWith('lock:'))).toEqual([]);
  });

  describe('quick agents in its worktree', () => {
    let fixture: ReturnType<typeof makeWorktreeFixture>;
    let running: Set<string>;
    beforeEach(() => {
      fixture = makeWorktreeFixture();
      const { project, worktree, nested } = fixture;
      const sibling = `${worktree}-other`;
      fs.mkdirSync(sibling);
      registrations.set('quick_1_child', { projectPath: project, cwd: worktree, nonce: 'old-session' });
      registrations.set('quick_2_nested', { projectPath: OTHER, cwd: nested });
      registrations.set('quick_3_root', { projectPath: project, cwd: project });
      registrations.set('quick_4_sibling', { projectPath: project, cwd: sibling });
      registrations.set('quick_5_exited', { projectPath: project, cwd: worktree });
      registrations.set('durable_6_inside', { projectPath: project, cwd: worktree });
      running = mockRunningAgents('orch', 'quick_1_child', 'quick_2_nested', 'quick_3_root', 'quick_4_sibling', 'durable_6_inside');
    });

    it('stops the running ones before the agent, waiting for each to exit, and says which', async () => {
      const result = await deleteAgent(fixture.project, 'orch', { mode: 'force' });
      expect(calls).toEqual(['lock:orch', 'kill:quick_1_child', 'kill:quick_2_nested', 'kill:orch', 'delete:force']);
      const confirmedStop = { waitForExit: true, throwOnFailure: true, beforeStop: expect.any(Function) };
      expect(killAgent).toHaveBeenNthCalledWith(1, 'quick_1_child', fixture.project, undefined, 'user', confirmedStop);
      expect(killAgent).toHaveBeenNthCalledWith(2, 'quick_2_nested', OTHER, undefined, 'user', confirmedStop);
      expect(result).toMatchObject({ ok: true, deleted: true, stoppedQuickAgents: ['quick_1_child', 'quick_2_nested'] });
    });

    it('leaves all quick agents running when unregistering outside review', async () => {
      const result = await deleteAgent(fixture.project, 'orch', { mode: 'unregister' });
      expect(result).toMatchObject({ ok: true, deleted: true });
      expect(result.stoppedQuickAgents).toBeUndefined();
      expect(running).toEqual(new Set(['quick_1_child', 'quick_2_nested', 'quick_3_root', 'quick_4_sibling', 'durable_6_inside']));
      expect(calls).toEqual(['lock:orch', 'kill:orch', 'delete:unregister']);
    });

    it.each([
      { outcome: 'throws', error: new Error(STOP_DETAIL), stopFailed: 'stop_failed' },
      { outcome: 'returns before exit', error: undefined, stopFailed: 'agent_still_running' },
    ])('refuses removal and reports earlier progress when a quick stop $outcome', async ({ error, stopFailed }) => {
      gate.open.set('orch', { crossProject: false });
      vi.mocked(listHelpersEverywhere).mockResolvedValueOnce(helperRows as never);
      vi.mocked(killAgent).mockImplementation(async (id) => {
        calls.push(`kill:${id}`);
        if (id === 'quick_2_nested') {
          if (error) throw error;
          return;
        }
        running.delete(id);
      });
      const result = await deleteAgent(fixture.project, 'orch', { mode: 'force', helpers: 'dispose', forceWorktree: true, forceHelpers: true });
      expect(result).toMatchObject({ ok: false, stopFailed, helpers: { helperIds: ['h1', 'h2'] }, stoppedQuickAgents: ['quick_1_child'] });
      expect(result.message).toBe(error
        ? "A quick agent couldn't be stopped. The worktree was not removed."
        : 'A quick agent is still running. The worktree was not removed.');
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(STOP_DETAIL);
      expect(calls).toEqual(['lock:orch', 'settle:dispose', 'kill:quick_1_child', 'kill:quick_2_nested']);
      expect(agentConfig.deleteForce).not.toHaveBeenCalled();
      expect(gate.open.has('orch')).toBe(true);
    });

    it('propagates remote authority refusal from an unreviewed quick stop', async () => {
      const refusal = new RemoteManagementAuthorityError();
      vi.mocked(killAgent).mockRejectedValueOnce(refusal);
      await expect(deleteAgent(fixture.project, 'orch', { mode: 'force' })).rejects.toBe(refusal);
      expect(killAgent).toHaveBeenCalledTimes(1);
      expect(agentConfig.deleteForce).not.toHaveBeenCalled();
    });

    it.each(['cwd', 'nonce'] as const)('refuses the stop if the registration %s changes during preparation', async field => {
      vi.mocked(killAgent).mockImplementationOnce(async (id, _project, _orchestrator, _trigger, opts) => {
        opts?.beforeStop?.();
        await Promise.resolve();
        const registration = registrations.get(id)!;
        registration[field] = field === 'cwd' ? fixture.project : 'new-session';
        opts?.beforeStop?.();
        calls.push(`kill:${id}`);
      });
      const result = await deleteAgent(fixture.project, 'orch', { mode: 'force' });
      expect(result).toEqual({
        ok: false, message: "A quick agent's session or working folder changed while preparing to stop it. Review again or choose Leave files.",
      });
      expect(isDeleteRefusal(result)).toBe(true);
      expect(calls).toEqual(['lock:orch']);
      expect(running.has('quick_1_child')).toBe(true);
    });

    it('leaves them running when the helpers stop the delete', async () => {
      vi.mocked(listHelpersEverywhere).mockResolvedValueOnce(helperRows as never);
      vi.mocked(settleHelpers).mockResolvedValueOnce({ ok: false, message: 'blocked', blocked: [] });
      await deleteAgent(fixture.project, 'orch', { mode: 'force', helpers: 'dispose' });
      expect(killAgent).not.toHaveBeenCalled();
    });

    it('stops none for an agent with no worktree', async () => {
      vi.mocked(agentConfig.getDurableConfig).mockResolvedValueOnce({ ...orchestrator, worktreePath: undefined } as never);
      const result = await deleteAgent(fixture.project, 'orch', { mode: 'force' });
      expect(calls).toEqual(['lock:orch', 'kill:orch', 'delete:force']);
      expect(result.stoppedQuickAgents).toBeUndefined();
    });
  });

  describe('checkWorktree: callers with no dialog', () => {
    const dirty: WorktreeStatus = {
      ...clean,
      uncommittedFiles: [{ path: 'src/a.ts', status: 'M', staged: false }],
      unpushedCommits: [{ hash: 'h', shortHash: 'h', subject: 'wip', author: 'a', date: 'd' }],
    };

    it('refuses to remove a worktree with unsaved work before the helpers are touched', async () => {
      vi.mocked(listHelpersEverywhere).mockResolvedValueOnce(helperRows as never);
      vi.mocked(agentConfig.getWorktreeStatus).mockResolvedValue(dirty);
      const result = await deleteAgent(PROJECT, 'orch', { mode: 'force', helpers: 'dispose', checkWorktree: true });
      expect(result.ok).toBe(false);
      expect(result.message).toBe('Lead\'s worktree has unsaved work that deleting it would lose. Nothing was changed.');
      expect(result.worktree).toBe(dirty);
      expect(settleHelpers).not.toHaveBeenCalled();
      expect(agentConfig.deleteForce).not.toHaveBeenCalled();
    });

    it('forceWorktree deletes it anyway', async () => {
      vi.mocked(agentConfig.getWorktreeStatus).mockResolvedValue(dirty);
      const result = await deleteAgent(PROJECT, 'orch', { mode: 'force', checkWorktree: true, forceWorktree: true });
      expect(result.ok).toBe(true);
      expect(agentConfig.deleteForce).toHaveBeenCalled();
    });

    it.each(['trash', 'erase'] as const)('a person\'s %s delete goes through with unsaved work', async (mode) => {
      vi.mocked(agentConfig.getWorktreeStatus).mockResolvedValue(dirty);
      const result = await deleteAgent(PROJECT, 'orch', { mode, checkWorktree: true, forceWorktree: true });
      expect(result.ok).toBe(true);
      expect(agentConfig.deleteForce).toHaveBeenCalled();
    });

    it('a check that couldn\'t run refuses even with forceWorktree', async () => {
      vi.mocked(agentConfig.getWorktreeStatus).mockResolvedValue({ ...clean, checkError: 'git couldn\'t read it: fatal: bad object' });
      const result = await deleteAgent(PROJECT, 'orch', { mode: 'force', checkWorktree: true, forceWorktree: true });
      expect(result.ok).toBe(false);
      expect(result.message).toMatch(/couldn't be checked .* even with force/);
      expect(agentConfig.deleteForce).not.toHaveBeenCalled();
    });

    it('leaving the files on disk needs no check', async () => {
      vi.mocked(agentConfig.getWorktreeStatus).mockResolvedValue(dirty);
      const result = await deleteAgent(PROJECT, 'orch', { mode: 'unregister', checkWorktree: true });
      expect(result.ok).toBe(true);
      expect(agentConfig.getWorktreeStatus).not.toHaveBeenCalled();
    });
  });

  describe('the orchestration gate while helpers settle', () => {
    beforeEach(() => {
      gate.open.set('orch', { crossProject: true, control: 'ask-before-start' });
      vi.mocked(listHelpersEverywhere).mockResolvedValueOnce(helperRows as never);
    });

    it('is closed while the helpers settle, so it can\'t start another, and stays closed once it is deleted', async () => {
      let openDuringSettle: boolean | undefined;
      vi.mocked(settleHelpers).mockImplementationOnce(async () => {
        openDuringSettle = gate.open.has('orch');
        return { ok: true, message: 'Deleted 2 helper(s)', helperIds: ['h1', 'h2'] };
      });
      const result = await deleteAgent(PROJECT, 'orch', { mode: 'force', helpers: 'dispose' });
      expect(result.ok).toBe(true);
      expect(openDuringSettle).toBe(false);
      expect(gate.open.has('orch')).toBe(false);
    });

    it('opens again, as it was, when the helpers stop the delete', async () => {
      vi.mocked(settleHelpers).mockResolvedValueOnce({ ok: false, message: 'blocked', blocked: [{ agentId: 'h1', name: 'scout', checks: { dirty: 1, unpushed: 0, unmerged: 0 } }] });
      await deleteAgent(PROJECT, 'orch', { mode: 'force', helpers: 'dispose' });
      expect(gate.open.get('orch')).toEqual({ crossProject: true, control: 'ask-before-start' });
    });

    it('opens again when the delete itself fails or throws', async () => {
      vi.mocked(agentConfig.deleteForce).mockResolvedValueOnce({ ok: false, message: 'locked' });
      await deleteAgent(PROJECT, 'orch', { mode: 'force', helpers: 'dispose' });
      expect(gate.open.has('orch')).toBe(true);
      vi.mocked(listHelpersEverywhere).mockResolvedValueOnce(helperRows as never);
      vi.mocked(settleHelpers).mockRejectedValueOnce(new Error('git died'));
      await expect(deleteAgent(PROJECT, 'orch', { mode: 'force', helpers: 'dispose' })).rejects.toThrow('git died');
      expect(gate.open.has('orch')).toBe(true);
    });

    it('settles a helper whose start was already under way when the gate closed', async () => {
      vi.mocked(listHelpersEverywhere).mockReset();
      vi.mocked(listHelpersEverywhere)
        .mockResolvedValueOnce(helperRows as never)
        .mockResolvedValueOnce([{ projectPath: PROJECT, config: { id: 'h3', name: 'late', color: 'teal', createdAt: 'x', parentAgentId: 'orch' } }] as never)
        .mockResolvedValue([]);
      vi.mocked(settleHelpers)
        .mockResolvedValueOnce({ ok: true, message: 'Deleted 2 helper(s)', helperIds: ['h1', 'h2'], disposedAgents: [{ projectPath: PROJECT, agentId: 'h1' }, { projectPath: '/other', agentId: 'h2' }], folderNotes: 'scout: kept.' })
        .mockResolvedValueOnce({ ok: true, message: 'Deleted 1 helper(s)', helperIds: ['h3'], disposedAgents: [{ projectPath: PROJECT, agentId: 'h3' }], folderNotes: 'late: kept.' });
      const result = await deleteAgent(PROJECT, 'orch', { mode: 'force', helpers: 'dispose' });
      expect(settleHelpers).toHaveBeenCalledTimes(2);
      expect(result.helpers?.helperIds).toEqual(['h1', 'h2', 'h3']);
      expect(result.helpers?.folderNotes).toBe('scout: kept. late: kept.');
      expect(result.helpers?.disposedAgents).toEqual([[PROJECT, 'h1'], ['/other', 'h2'], [PROJECT, 'h3']].map(([projectPath, agentId]) => ({ projectPath, agentId })));
      expect(result.ok).toBe(true);
    });
  });

  describe('a failure after helpers with something left were deleted', () => {
    const gone: HelperCascadeResult = { ok: true, message: 'Deleted 2 helper(s)', helperIds: ['h1', 'h2'], folderNotes: 'scout: Its folder was kept.' };
    beforeEach(() => {
      vi.mocked(postNotice).mockClear();
      vi.mocked(listHelpersEverywhere).mockResolvedValueOnce(helperRows as never);
    });

    it('answers with the reason and the notes, instead of an error that has no room for them', async () => {
      vi.mocked(settleHelpers).mockResolvedValueOnce(gone);
      vi.mocked(agentConfig.deleteForce).mockRejectedValueOnce(new Error('EIO: disk'));
      expect(await deleteAgent(PROJECT, 'orch', { mode: 'force', helpers: 'dispose' }))
        .toMatchObject({ ok: false, message: 'EIO: disk', helpers: { helperIds: ['h1', 'h2'], folderNotes: 'scout: Its folder was kept.' } });
      expect(postNotice).not.toHaveBeenCalled();
    });

    it('still throws when nothing is left of them', async () => {
      vi.mocked(settleHelpers).mockResolvedValueOnce({ ...gone, folderNotes: undefined });
      vi.mocked(agentConfig.deleteForce).mockRejectedValueOnce(new Error('EIO: disk'));
      await expect(deleteAgent(PROJECT, 'orch', { mode: 'force', helpers: 'dispose' })).rejects.toThrow('EIO: disk');
    });

    it('still throws when the caller lost its access, and tells this computer', async () => {
      vi.mocked(settleHelpers).mockResolvedValueOnce(gone);
      vi.mocked(agentConfig.deleteForce).mockRejectedValueOnce(new RemoteManagementAuthorityError());
      await expect(deleteAgent(PROJECT, 'orch', { mode: 'force', helpers: 'dispose' })).rejects.toBeInstanceOf(RemoteManagementAuthorityError);
      expect(postNotice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        text: 'Lead was not deleted, but some of its helpers were. scout: Its folder was kept.', kind: 'error', sticky: true, once: false,
      }));
    });
  });

  describe('work written after the first worktree check', () => {
    const dirty: WorktreeStatus = { ...clean, uncommittedFiles: [{ path: 'notes.md', status: '??', staged: false }] };
    let fixture: ReturnType<typeof makeWorktreeFixture>;

    beforeEach(() => {
      fixture = makeWorktreeFixture();
      vi.mocked(listHelpersEverywhere).mockResolvedValueOnce(helperRows as never);
      registrations.set('quick_1_child', { projectPath: fixture.project, cwd: fixture.worktree });
      mockRunningAgents('orch', 'quick_1_child');
      // Clean before anything stops; the agent wrote a file while it stopped.
      vi.mocked(agentConfig.getWorktreeStatus).mockResolvedValueOnce(clean).mockResolvedValueOnce(dirty);
    });

    it('refuses with the facts once everything has stopped, and loses nothing', async () => {
      const result = await deleteAgent(fixture.project, 'orch', { mode: 'force', helpers: 'dispose', checkWorktree: true });
      expect(result.ok).toBe(false);
      expect(result.message).toBe('Lead\'s worktree has unsaved work that deleting it would lose. It was stopped. Its helpers were deleted. The agent and its worktree were kept.');
      expect(result.worktree).toBe(dirty);
      expect(result.helpers).toMatchObject({ ok: true, helperIds: ['h1', 'h2'] });
      expect(result.stoppedQuickAgents).toEqual(['quick_1_child']);
      expect(calls).toEqual(['lock:orch', 'settle:dispose', 'kill:quick_1_child', 'kill:orch']);
      expect(agentConfig.getWorktreeStatus).toHaveBeenCalledTimes(2);
      expect(agentConfig.deleteForce).not.toHaveBeenCalled();
      expect(isDeleteRefusal(result)).toBe(true);
    });

    it('deletes anyway with forceWorktree', async () => {
      const result = await deleteAgent(fixture.project, 'orch', { mode: 'force', helpers: 'dispose', checkWorktree: true, forceWorktree: true });
      expect(result.ok).toBe(true);
      expect(agentConfig.deleteForce).toHaveBeenCalled();
    });

    it('isn\'t checked again for a caller with a dialog, who chose already', async () => {
      await deleteAgent(fixture.project, 'orch', { mode: 'force', helpers: 'dispose' });
      expect(agentConfig.getWorktreeStatus).not.toHaveBeenCalled();
      expect(agentConfig.deleteForce).toHaveBeenCalled();
    });
  });

  describe('telemetry: one clubhouse.agent.delete flow per call', () => {
    type Flow = { name: string; attrs: unknown[]; outcome?: Classification };
    let flows: Flow[];
    beforeEach(() => {
      flows = [];
      setProducingRuntime({
        level: 'standard',
        flow: (name: string, opts: { attrs?: unknown[] }, fn: () => unknown, extras?: { classify?: (r: unknown) => Classification }) => {
          const f: Flow = { name, attrs: [...(opts.attrs ?? [])] };
          flows.push(f);
          return Promise.resolve(fn()).then((r) => { f.outcome = extras?.classify ? extras.classify(r) : 'ok'; return r; });
        },
        step: (_n: string, fn: (s: unknown) => unknown) => fn({ set: () => {} }),
        count: vi.fn(),
      } as unknown as TelemetryRuntime);
    });
    afterEach(() => setProducingRuntime(null));

    it('records refusals as skipped, a part-way helper failure and a failed delete as delete_failed', async () => {
      // A deleted agent, and one that needs a helper choice.
      await deleteAgent(PROJECT, 'orch', { mode: 'unregister' });
      vi.mocked(listHelpersEverywhere).mockResolvedValueOnce(helperRows as never);
      await deleteAgent(PROJECT, 'orch', { mode: 'force' });
      // Helpers with work at risk.
      vi.mocked(listHelpersEverywhere).mockResolvedValueOnce(helperRows as never);
      vi.mocked(settleHelpers).mockResolvedValueOnce({ ok: false, message: 'blocked', blocked: [{ agentId: 'h1', name: 'scout', checks: { dirty: 1, unpushed: 0, unmerged: 0 } }] });
      await deleteAgent(PROJECT, 'orch', { mode: 'force', helpers: 'dispose' });
      // Unsaved work in its worktree.
      vi.mocked(agentConfig.getWorktreeStatus).mockResolvedValueOnce({ ...clean, unpushedCommits: [{ hash: 'h', shortHash: 'h', subject: 's', author: 'a', date: 'd' }] });
      await deleteAgent(PROJECT, 'orch', { mode: 'force', checkWorktree: true });
      // A helper that failed part way.
      vi.mocked(listHelpersEverywhere).mockResolvedValueOnce(helperRows as never);
      vi.mocked(settleHelpers).mockResolvedValueOnce({ ok: false, message: 'Deleted 1 of 2 helpers', helperIds: ['h2'], failed: [{ agentId: 'h1', name: 'scout', reason: 'EBUSY' }] });
      await deleteAgent(PROJECT, 'orch', { mode: 'force', helpers: 'dispose' });
      // The delete itself failed.
      vi.mocked(agentConfig.deleteForce).mockResolvedValueOnce({ ok: false, message: 'locked' });
      await deleteAgent(PROJECT, 'orch', { mode: 'force' });

      const force = ATTR.deleteMode('force');
      expect(flows).toEqual([
        { name: 'clubhouse.agent.delete', attrs: [ATTR.deleteMode('unregister')], outcome: 'ok' },
        { name: 'clubhouse.agent.delete', attrs: [force], outcome: { outcome: 'skipped' } },
        { name: 'clubhouse.agent.delete', attrs: [force], outcome: { outcome: 'skipped' } },
        { name: 'clubhouse.agent.delete', attrs: [force], outcome: { outcome: 'skipped' } },
        { name: 'clubhouse.agent.delete', attrs: [force], outcome: { error: 'delete_failed' } },
        { name: 'clubhouse.agent.delete', attrs: [force], outcome: { error: 'delete_failed' } },
      ]);
    });
  });
});

describe('physical quick-agent worktree paths', () => {
  let fixture: ReturnType<typeof makeWorktreeFixture>;
  let running: Set<string>;
  beforeEach(() => {
    fixture = makeWorktreeFixture();
    running = mockRunningAgents('orch', 'quick_alias');
  });

  for (const side of ['worktree', 'quick cwd'] as const) {
    it(`refuses reviewed removal with a project alias on the ${side} side`, async ({ skip }) => {
      const { root, project, worktree, nested } = fixture;
      const alias = path.join(root, 'project-alias');
      linkDirectory(project, alias, skip);
      const recorded = side === 'worktree' ? path.join(alias, path.relative(project, worktree)) : worktree;
      const cwd = side === 'quick cwd' ? path.join(alias, path.relative(project, nested)) : nested;
      vi.mocked(agentConfig.getDurableConfig).mockResolvedValue({ ...orchestrator, worktreePath: recorded } as never);
      registrations.set('quick_alias', { projectPath: OTHER, cwd });

      expect(() => assertNoQuickAgentsIn(recorded)).toThrow(QuickAgentInWorktreeError);
      // So deleting a leftover folder answers with this message instead of failing.
      expect(() => assertNoQuickAgentsIn(recorded)).toThrow(FolderInspectionRefusal);
      const result = await withDeleteReview(async () => {}, () => deleteAgent(project, 'orch', { mode: 'force', forceWorktree: true }));
      expect(result).toEqual({ ok: false, message: QUICK_IN_WORKTREE });
      expect(isDeleteRefusal(result)).toBe(true);
      expect(calls).toEqual(['lock:orch']);
      expect(running).toEqual(new Set(['orch', 'quick_alias']));
    });
  }

  it('refuses an automatic stop when a quick cwd is inside only through a nested alias', async ({ skip }) => {
    const alias = path.join(fixture.root, 'packages-alias');
    linkDirectory(path.dirname(fixture.nested), alias, skip);
    registrations.set('quick_alias', { projectPath: OTHER, cwd: path.join(alias, 'web') });

    expect(() => assertNoQuickAgentsIn(fixture.worktree)).toThrow(QuickAgentInWorktreeError);
    const result = await deleteAgent(fixture.project, 'orch', { mode: 'force' });
    expect(result).toEqual({ ok: false, message: expect.stringContaining('Stop the quick agent before removing the worktree') });
    expect(isDeleteRefusal(result)).toBe(true);
    expect(calls).toEqual(['lock:orch']);
  });

  it('refuses removal when an aliased ancestor suggests an unavailable cwd could be inside', async ({ skip }) => {
    const alias = path.join(fixture.root, 'packages-alias');
    linkDirectory(path.dirname(fixture.nested), alias, skip);
    registrations.set('quick_alias', { projectPath: OTHER, cwd: path.join(alias, 'missing') });

    expect(() => assertNoQuickAgentsIn(fixture.worktree)).toThrow(FolderInspectionRefusal);
    const result = await withDeleteReview(async () => {}, () => deleteAgent(fixture.project, 'orch', { mode: 'force' }));
    expect(result).toEqual({ ok: false, message: expect.stringContaining("couldn't confirm where a quick agent is working") });
    expect(isDeleteRefusal(result)).toBe(true);
    expect(calls).toEqual(['lock:orch']);
  });

  it('keeps files and quick agents when a registered cwd leads out of the worktree', async ({ skip }) => {
    const outside = path.join(fixture.root, 'outside');
    fs.mkdirSync(outside);
    const cwd = path.join(fixture.worktree, 'outside-link');
    linkDirectory(outside, cwd, skip);
    registrations.set('quick_alias', { projectPath: OTHER, cwd });

    const result = await deleteAgent(fixture.project, 'orch', { mode: 'force' });
    expect(result).toEqual({ ok: false, message: expect.stringContaining('Stop the quick agent before removing the worktree') });
    expect(calls).toEqual(['lock:orch']);
    expect(running.has('quick_alias')).toBe(true);
  });

  it.each(['worktree', 'quick cwd'] as const)('refuses automatic stops with a missing %s', async missing => {
    const gone = path.join(fixture.project, 'missing');
    const worktree = missing === 'worktree' ? gone : fixture.worktree;
    const cwd = path.join(worktree, 'gone');
    vi.mocked(agentConfig.getDurableConfig).mockResolvedValue({ ...orchestrator, worktreePath: worktree } as never);
    registrations.set('quick_alias', { projectPath: OTHER, cwd });

    expect(() => assertNoQuickAgentsIn(worktree)).toThrow(QuickAgentInWorktreeError);
    await expect(deleteAgent(fixture.project, 'orch', { mode: 'force' })).resolves.toEqual({
      ok: false, message: expect.stringContaining('Stop the quick agent before removing the worktree'),
    });
    expect(calls).toEqual(['lock:orch']);
  });

  it('does not treat an unrelated unreadable cwd as a match', async () => {
    const sibling = `${fixture.worktree}-other`;
    fs.mkdirSync(sibling);
    registrations.set('quick_alias', { projectPath: OTHER, cwd: sibling });
    const realpath = fs.realpathSync.native;
    const lookup = vi.spyOn(fs.realpathSync, 'native').mockImplementation(dir => {
      if (dir === sibling) throw Object.assign(new Error(STOP_DETAIL), { code: 'EACCES' });
      return realpath(dir);
    });
    try {
      expect(() => assertNoQuickAgentsIn(fixture.worktree)).not.toThrow();
      const result = await deleteAgent(fixture.project, 'orch', { mode: 'force' });
      expect(result).toMatchObject({ ok: true, deleted: true });
      expect(calls).toEqual(['lock:orch', 'kill:orch', 'delete:force']);
      expect(lookup).toHaveBeenCalledWith(sibling);
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(STOP_DETAIL);
    } finally {
      lookup.mockRestore();
    }
  });
});

it('records the verified main stop before a later batch review refusal and keeps settled helper receipts', async () => {
  vi.mocked(listHelpersEverywhere).mockResolvedValueOnce(helperRows as never);
  const running = mockRunningAgents('orch');
  const progress = new Set<DeleteReviewProgress>();
  const changed = new Error('New work since review');
  let checks = 0;
  const guard = async () => {
    if (++checks === 1) return;
    expect(running.has('orch')).toBe(false);
    expect(progress).toEqual(new Set(['stopped']));
    throw changed;
  };
  const remove = () => deleteAgent(PROJECT, 'orch', { mode: 'force', helpers: 'dispose', checkWorktree: true, forceWorktree: true });
  const result = await withDeleteReview(guard, remove, undefined, undefined, { force: true, progress });
  expect(result).toMatchObject({ ok: false, message: changed.message, helpers: { helperIds: ['h1', 'h2'] } });
  expect(agentConfig.deleteForce).not.toHaveBeenCalled();
});

it('keeps helper receipts and hides unexpected writer details after the final check', async () => {
  vi.mocked(listHelpersEverywhere).mockResolvedValueOnce(helperRows as never);
  vi.mocked(agentConfig.deleteUnregister).mockRejectedValueOnce(new Error(STOP_DETAIL));
  const result = await withDeleteReview(async () => {}, () => deleteAgent(PROJECT, 'orch', { mode: 'unregister', helpers: 'dispose' }));
  expect(result).toMatchObject({ ok: false, message: expect.any(String), helpers: { helperIds: ['h1', 'h2'] } });
  expect(result.message).not.toContain(STOP_DETAIL);
});

describe('deletion under review', () => {
  const EXPIRED = 'This batch approval expired.';
  const wt = orchestrator.worktreePath;
  let lapsed: string | undefined;
  let onEffect: ReturnType<typeof vi.fn<() => void>>;
  let running: Set<string>;
  let progress: Set<DeleteReviewProgress>;

  const reviewedDelete = (request: Parameters<typeof deleteAgent>[2], guard: typeof assertDeleteReview = async () => {}) => {
    return withDeleteReview(guard, () => deleteAgent(PROJECT, 'orch', request), onEffect,
      () => { if (lapsed) throw new Error(lapsed); }, { force: request.forceWorktree === true, progress });
  };
  const startQuick = (id: string, cwd = wt, projectPath = PROJECT) => {
    registrations.set(id, { projectPath, cwd });
    running.add(id);
  };
  /** As killAgent does: asks `beforeStop`, waits, then asks again right before the stop. */
  const stopAfter = (wait: (id: string) => void) => {
    vi.mocked(killAgent).mockImplementation(async (id, _project, _orchestrator, _trigger, opts) => {
      opts?.beforeStop?.();
      await Promise.resolve();
      wait(id);
      opts?.beforeStop?.();
      calls.push(`kill:${id}`);
      running.delete(id);
    });
  };

  beforeEach(() => {
    lapsed = undefined;
    onEffect = vi.fn<() => void>();
    progress = new Set();
    gate.open.set('orch', { crossProject: false });
    running = mockRunningAgents('orch');
    stopAfter(() => {});
  });

  it('unregisters and keeps the quick agents running', async () => {
    startQuick('quick_1');
    startQuick('quick_2', `${wt}/packages/web`, OTHER);
    startQuick('quick_unrelated', OTHER, OTHER);
    vi.mocked(listHelpersEverywhere).mockResolvedValueOnce(helperRows as never);
    const result = await reviewedDelete({ mode: 'unregister', helpers: 'keep' });
    expect(result).toMatchObject({ ok: true, deleted: true, helpers: { helperIds: ['h1', 'h2'] } });
    expect(result.stoppedQuickAgents).toBeUndefined();
    expect(calls).toEqual(['lock:orch', 'settle:keep', 'kill:orch', 'delete:unregister']);
    expect(running).toEqual(new Set(['quick_1', 'quick_2', 'quick_unrelated']));
    expect(onEffect).toHaveBeenCalledTimes(1);
  });

  it('propagates an initial review refusal by identity before any effect', async () => {
    const refusal = new FolderInspectionRefusal('The folder could not be checked. Choose Leave files to keep it.');
    await expect(reviewedDelete({ mode: 'force' }, async () => { throw refusal; })).rejects.toBe(refusal);
    expect(onEffect).not.toHaveBeenCalled();
    expect(killAgent).not.toHaveBeenCalled();
  });

  it.each([
    { location: 'at the worktree root', cwd: wt, projectPath: PROJECT, force: false },
    { location: 'in a nested directory from another project', cwd: `${wt}/packages/web`, projectPath: OTHER, force: true },
    { location: 'in a child named ..notes', cwd: `${wt}/..notes`, projectPath: OTHER, force: true },
  ])('refuses a running quick agent $location with force $force', async ({ cwd, projectPath, force }) => {
    startQuick('quick_inside', cwd, projectPath);
    vi.mocked(listHelpersEverywhere).mockResolvedValue(helperRows as never);

    expect(() => assertNoQuickAgentsIn(wt)).toThrow(QUICK_IN_WORKTREE);
    expect(() => assertNoQuickAgentsIn(undefined)).not.toThrow();
    const result = await reviewedDelete({ mode: 'force', helpers: 'dispose', checkWorktree: true, forceWorktree: force, forceHelpers: force });
    expect(result).toEqual({ ok: false, message: QUICK_IN_WORKTREE });
    expect(isDeleteRefusal(result)).toBe(true);
    expect(calls).toEqual(['lock:orch']);
    expect(running).toEqual(new Set(['orch', 'quick_inside']));
    expect(onEffect).not.toHaveBeenCalled();
    expect(gate.open.has('orch')).toBe(true);
  });

  it('allows removal with exited quick agents and running quick agents outside the worktree', async () => {
    registrations.set('quick_exited', { projectPath: PROJECT, cwd: wt });
    startQuick('quick_root', PROJECT);
    startQuick('quick_sibling', `${wt}/../sibling`, OTHER);
    startQuick('quick_prefixed_sibling', `${wt}-other`, OTHER);

    expect(() => assertNoQuickAgentsIn(wt)).not.toThrow();
    const result = await reviewedDelete({ mode: 'force' });
    expect(result).toMatchObject({ ok: true, deleted: true });
    expect(result.stoppedQuickAgents).toBeUndefined();
    expect(calls).toEqual(['lock:orch', 'kill:orch', 'delete:force']);
    expect(onEffect).toHaveBeenCalledTimes(1);
    expect(killAgent).toHaveBeenCalledWith('orch', PROJECT, undefined, 'user', {
      waitForExit: true, throwOnFailure: true, beforeStop: expect.any(Function), recheckBeforeEscalation: true,
    });
  });

  it('refuses before settling helpers if a quick agent starts during the worktree check', async () => {
    vi.mocked(listHelpersEverywhere).mockResolvedValueOnce(helperRows as never);
    vi.mocked(agentConfig.getWorktreeStatus).mockImplementationOnce(async () => {
      await Promise.resolve();
      startQuick('quick_late');
      return clean;
    });
    const result = await reviewedDelete({ mode: 'force', helpers: 'dispose', checkWorktree: true, forceWorktree: true });
    expect(result).toEqual({ ok: false, message: QUICK_IN_WORKTREE });
    expect(calls).toEqual(['lock:orch']);
    expect(onEffect).not.toHaveBeenCalled();
  });

  it.each([
    { next: 'the main agent stop', remainingHelpers: [] },
    { next: 'the second helper pass', remainingHelpers: [helperRows[0]] },
  ])('refuses before $next if a quick agent starts after helpers settled', async ({ remainingHelpers }) => {
    vi.mocked(listHelpersEverywhere).mockResolvedValueOnce(helperRows as never).mockImplementationOnce(async () => {
      await Promise.resolve();
      startQuick('quick_late', `${wt}/subdir`, OTHER);
      return remainingHelpers as never;
    });
    const result = await reviewedDelete({ mode: 'force', helpers: 'dispose', forceWorktree: true });
    expect(result).toEqual({ ok: false, message: QUICK_IN_WORKTREE, helpers: { ok: true, message: 'Deleted 2 helper(s)', helperIds: ['h1', 'h2'] } });
    expect(calls).toEqual(['lock:orch', 'settle:dispose']);
    expect(running.has('orch')).toBe(true);
    expect(gate.open.has('orch')).toBe(true);
  });

  it('keeps the main agent running if a quick agent starts through a nested alias while its stop waits', async ({ skip }) => {
    const fixture = makeWorktreeFixture();
    const alias = path.join(fixture.root, 'packages-alias');
    linkDirectory(path.dirname(fixture.nested), alias, skip);
    stopAfter(() => startQuick('quick_late', path.join(alias, 'web'), OTHER));
    const result = await reviewedDelete({ mode: 'force', forceWorktree: true });
    expect(result).toEqual({ ok: false, message: QUICK_IN_WORKTREE });
    expect(calls).toEqual(['lock:orch']);
    expect(running).toEqual(new Set(['orch', 'quick_late']));
    expect(agentConfig.deleteForce).not.toHaveBeenCalled();
    expect(gate.open.has('orch')).toBe(true);
    expect(progress.size).toBe(0);
  });

  it('refuses the writer if a quick agent starts while the final review check waits', async () => {
    let checks = 0;
    const result = await reviewedDelete({ mode: 'force', forceWorktree: true }, async () => {
      if (++checks === 2) {
        await Promise.resolve();
        startQuick('quick_late');
      }
    });
    expect(result).toEqual({ ok: false, message: QUICK_IN_WORKTREE });
    expect(calls).toEqual(['lock:orch', 'kill:orch']);
    expect(running).toEqual(new Set(['quick_late']));
    expect(agentConfig.deleteForce).not.toHaveBeenCalled();
    expect(progress).toEqual(new Set(['stopped']));
  });

  it('keeps the agent running when the approval lapses while its stop waits', async () => {
    vi.mocked(listHelpersEverywhere).mockResolvedValueOnce(helperRows as never);
    stopAfter((id) => { if (id === 'orch') lapsed = EXPIRED; });
    const result = await reviewedDelete({ mode: 'force', helpers: 'dispose' });
    expect(result).toMatchObject({
      ok: false, stopFailed: 'stop_failed', helpers: { helperIds: ['h1', 'h2'] },
    });
    expect(result.stoppedQuickAgents).toBeUndefined();
    expect(result.message).toContain(EXPIRED);
    expect(progress.size).toBe(0);
    expect(calls).not.toContain('kill:orch');
    expect(running.has('orch')).toBe(true);
    expect(agentConfig.deleteForce).not.toHaveBeenCalled();
    expect(gate.open.has('orch')).toBe(true);
  });

  it('retains a remote authority refusal from the main stop', async () => {
    const refusal = new RemoteManagementAuthorityError();
    vi.mocked(killAgent).mockRejectedValueOnce(refusal);
    const result = await reviewedDelete({ mode: 'force' });
    expect(result).toMatchObject({ ok: false, stopFailed: 'stop_failed' });
    expect(result.message).toContain(refusal.message);
    expect(calls).toEqual(['lock:orch']);
    expect(killAgent).toHaveBeenCalledTimes(1);
    expect(onEffect).toHaveBeenCalledTimes(1);
  });

  it('redacts a provider failure after a successful stop check even when the driver claims approval expired', async () => {
    vi.mocked(killAgent).mockImplementationOnce(async (_id, _project, _orchestrator, _trigger, opts) => {
      opts?.beforeStop?.();
      throw new Error(`${EXPIRED} ${STOP_DETAIL}`);
    });
    const result = await reviewedDelete({ mode: 'force' });
    expect(result).toEqual({ ok: false, stopFailed: 'stop_failed', message: "Lead couldn't be stopped. It was not deleted." });
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(STOP_DETAIL);
    expect(progress.size).toBe(0);
    expect(agentConfig.deleteForce).not.toHaveBeenCalled();
  });

  it.each(['keep', 'dispose'] as const)('only claims to keep the parent on a late refusal after helper %s', async helpers => {
    vi.mocked(listHelpersEverywhere).mockResolvedValueOnce(helperRows as never);
    const late = { ...clean, uncommittedFiles: [{ path: 'notes.md', status: '??', staged: false }] };
    vi.mocked(agentConfig.getWorktreeStatus).mockResolvedValueOnce(clean).mockResolvedValueOnce(late);
    const result = await reviewedDelete({ mode: 'force', helpers, checkWorktree: true });
    expect(result).toMatchObject({
      ok: false, worktree: late, helpers: { ok: true, helperIds: ['h1', 'h2'] },
      message: "Lead's worktree has unsaved work that deleting it would lose. The agent and its worktree were kept.",
    });
    expect(progress).toEqual(new Set(['stopped']));
    expect(agentConfig.deleteForce).not.toHaveBeenCalled();
  });

  it('does not claim a stop when a sleeping agent fails the final check', async () => {
    running.clear();
    vi.mocked(agentConfig.getWorktreeStatus).mockResolvedValueOnce(clean)
      .mockResolvedValueOnce({ ...clean, checkError: 'Folder changed.' });
    const result = await deleteAgent(PROJECT, 'orch', { mode: 'force', checkWorktree: true });
    expect(result.ok).toBe(false);
    expect(result.message).toContain('The agent and its worktree were kept.');
    expect(result.message).not.toMatch(/stopped|nothing was deleted/i);
    expect(killAgent).not.toHaveBeenCalled();
    expect(agentConfig.deleteForce).not.toHaveBeenCalled();
  });

  it('keeps recovery instructions added to an approval refusal after the main stop', async () => {
    const assistance = 'Earlier deliveries were already moved to Trash and can be restored from there.';
    vi.mocked(agentConfig.deleteUnregister).mockImplementationOnce(async () => {
      lapsed = EXPIRED;
      try {
        assertDeleteReviewCurrent();
      } catch (error) {
        if (error instanceof Error) error.message += ` ${assistance}`;
        throw error;
      }
      return { ok: true, message: 'Removed' };
    });
    const result = await reviewedDelete({ mode: 'unregister' });
    expect(result).toEqual({ ok: false, message: `${EXPIRED} ${assistance}` });
    expect(progress).toEqual(new Set(['stopped']));
  });

  describe('a late helper the second pass refuses', () => {
    const refusal = new Error('This target was not in the approved review.');
    beforeEach(() => {
      vi.mocked(listHelpersEverywhere).mockResolvedValueOnce(helperRows as never).mockResolvedValueOnce([helperRows[0]] as never);
      vi.mocked(settleHelpers)
        .mockResolvedValueOnce({ ok: true, message: 'Deleted 2 helper(s)', helperIds: ['h1', 'h2'] });
    });

    it('still reports the helpers the first pass settled', async () => {
      vi.mocked(settleHelpers).mockImplementationOnce(async () => {
        await assertDeleteReview(OTHER, 'late');
        throw new Error('Expected to refuse the late helper');
      });
      const result = await reviewedDelete({ mode: 'force', helpers: 'dispose' }, async (_project, id) => {
        if (id === 'late') throw refusal;
      });
      expect(result).toEqual({
        ok: false, message: refusal.message,
        helpers: { ok: true, message: 'Deleted 2 helper(s)', helperIds: ['h1', 'h2'] },
      });
      expect(killAgent).not.toHaveBeenCalled();
      expect(agentConfig.deleteForce).not.toHaveBeenCalled();
      expect(gate.open.has('orch')).toBe(true);
    });

    it('keeps the first pass receipt without leaking an unexpected second pass error', async () => {
      vi.mocked(settleHelpers).mockRejectedValueOnce(new Error(`${refusal.message} ${STOP_DETAIL}`));
      const result = await reviewedDelete({ mode: 'force', helpers: 'dispose' });
      expect(result).toMatchObject({ ok: false, helpers: { helperIds: ['h1', 'h2'] } });
      expect(result.message).not.toContain(STOP_DETAIL);
      expect(killAgent).not.toHaveBeenCalled();
      expect(agentConfig.deleteForce).not.toHaveBeenCalled();
    });

    it('throws as before without a review', async () => {
      vi.mocked(settleHelpers).mockRejectedValueOnce(refusal);
      await expect(deleteAgent(PROJECT, 'orch', { mode: 'force', helpers: 'dispose' })).rejects.toBe(refusal);
      expect(gate.open.has('orch')).toBe(true);
    });
  });
});
