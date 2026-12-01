import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CheckpointOperation } from './agent-runtime/checkpoint-tracker';
import type { RevertResult } from '../../shared/chat-checkpoints';
import { DISPATCHER_PROJECT_ID } from '../../shared/dispatcher-types';
import { CHECKPOINT_LIMITS } from '../../shared/remote-checkpoint-operation';
import { HostOperationError } from './annex-host-operations';

// Exercise the adapter and real admission/receipt engine with injected core effects.
// Resolver cases below use temporary folder identity witnesses, without invoking Git.
vi.mock('./agent-config-reader', () => ({ resolveAgentConfigTarget: vi.fn() }));
vi.mock('./read-only-agent-target-witness', () => ({ captureReadOnlyAgentTargetWitness: vi.fn(), captureReadOnlyProjectWitness: vi.fn(), captureReadOnlyRoleTargetWitness: vi.fn() }));
vi.mock('./project-store', () => ({ peekProjectsChecked: vi.fn(), projectRegistryMutationState: vi.fn() }));
vi.mock('./agent-config', () => ({ peekDurableConfigsChecked: vi.fn() }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: vi.fn() } }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: vi.fn() }));
vi.mock('./quick-agent-events', () => ({ knownQuickAgents: vi.fn(), quickRuntimeIsCurrent: vi.fn() }));
vi.mock('./dispatcher/dispatcher-service', () => ({ getDispatcherAgentId: vi.fn(), getDispatcherChatAgentId: vi.fn(), getDispatcherPath: vi.fn(), getDispatcherChatPath: vi.fn() }));
vi.mock('./agent-runtime/checkpoint-tracker', () => ({
  readCheckpointOperation: vi.fn(), applyCheckpointOperation: vi.fn(),
  CheckpointOperationError: class extends Error { constructor(readonly code: string, message: string) { super(message); } },
}));
import { CheckpointOperationError } from './agent-runtime/checkpoint-tracker';
import { createAnnexCheckpoints, type CheckpointHostDeps } from './annex-checkpoint-host';

import * as configReader from './agent-config-reader';
import * as targetWitness from './read-only-agent-target-witness';
import * as projectStore from './project-store';
import * as agentConfig from './agent-config';
import { agentRegistry } from './agent-registry';
import { getAgentRuntime } from './agent-runtime';
import * as quickAgents from './quick-agent-events';
import * as dispatcher from './dispatcher/dispatcher-service';

const target = { projectId: 'project', agentId: 'agent' };
const current = () => undefined;
const commit = (a: { operation: string; admission: string }) => ({ operation: a.operation, admission: a.admission });
const closeHosts: Array<() => void> = [];
afterEach(() => { for (const close of closeHosts.splice(0).reverse()) close(); });
function host() {
  const state = {
    targetLive: true, rootLive: true, targetSignature: 'host-target', rootSignature: 'host-root',
    operation: { revision: 'a'.repeat(64), root: '/private/host/worktree',
      turn: { sessionId: 'native-session', turnId: 'turn-1', start: 'private-start-ref', end: 'private-end-ref', startedAt: 1, shared: true },
      filesCount: 3, undoFilesCount: 2, resultBytesBound: 512, maxPathLength: 14, canUndo: true } as CheckpointOperation,
    result: { reverted: ['changed.txt'], conflicts: ['human-edit.txt'], skipped: ['large.bin'], undoable: true } as RevertResult,
  };
  const resolve = vi.fn<CheckpointHostDeps['resolve']>(async (_target, authorized) => {
    authorized(); return { signature: state.targetSignature, current: () => state.targetLive };
  });
  const read = vi.fn<CheckpointHostDeps['read']>(async () => structuredClone(state.operation));
  const folder = vi.fn<CheckpointHostDeps['folder']>(() => ({ signature: state.rootSignature, current: () => state.rootLive }));
  const apply = vi.fn<CheckpointHostDeps['apply']>(async (_id, _revision, _action, _force, fence, onEffect) => {
    fence?.(); onEffect?.(); return state.result;
  });
  const onSettled = vi.fn();
  const h = createAnnexCheckpoints(onSettled, { resolve, read, folder, apply });
  closeHosts.push(() => h.operations.close());
  return { ...h, state, resolve, coreRead: read, folder, coreApply: apply, onSettled };
}
type Host = ReturnType<typeof host>;
async function admission(h: Host, action: 'revert' | 'undo' = 'revert', force?: boolean) {
  const view = await h.read(target, current);
  return h.operations.admit('owner', { target, revision: view.revision, action, ...(force !== undefined && { force }) }, current);
}
async function settled(h: Host, operation: string) {
  await vi.waitFor(() => expect(h.operations.status('owner', operation, current).state).toBe('settled'));
  return h.operations.status('owner', operation, current);
}

describe('Annex checkpoint host adapter', () => {
  it('reads a bounded revisioned view without exposing host paths, refs or the core witness', async () => {
    const h = host(), view = await h.read(target, current);
    expect(view).toEqual({ version: 1, target, revision: expect.stringMatching(/^[a-f0-9]{64}$/),
      turn: { sessionId: 'native-session', turnId: 'turn-1', shared: true, undoable: true }, canRevert: true, canUndo: true });
    expect(view.revision).not.toBe(h.state.operation.revision);
    expect(JSON.stringify(view)).not.toContain('/private'); expect(JSON.stringify(view)).not.toContain('private-start-ref');
    expect(h.coreApply).not.toHaveBeenCalled();
  });

  it.each(['revert', 'undo'] as const)('uses the selected core %s and retains its actual result on status/replay without duplicate effect', async (action) => {
    const h = host(), a = await admission(h, action, action === 'revert');
    expect(a.summary).toEqual({ action, force: action === 'revert', shared: true, turnId: 'turn-1', files: action === 'revert' ? 3 : 2 });
    const pending = await h.operations.submit('owner', commit(a), current);
    expect(pending).toMatchObject({ state: 'pending', applied: null });
    const receipt = await settled(h, a.operation);
    expect(receipt).toMatchObject({ state: 'settled', subject: target, applied: true, result: h.state.result });
    expect(h.coreApply).toHaveBeenCalledExactlyOnceWith('agent', h.state.operation.revision, action, action === 'revert', expect.any(Function), expect.any(Function));
    const expected = structuredClone(h.state.result);
    h.state.result.reverted.push('later.txt'); receipt.result!.reverted.push('caller.txt');
    expect((await h.operations.submit('owner', commit(a), current)).result).toEqual(expected);
    expect(h.operations.status('owner', a.operation, current).result).toEqual(expected);
    expect(h.coreApply).toHaveBeenCalledTimes(1); expect(h.onSettled).toHaveBeenCalledTimes(1);
  });

  it.each([
    { action: 'revert', force: 'yes' }, { action: 'undo', force: true }, { action: 'restart' },
    { action: 'revert', cwd: '/arbitrary' }, { action: 'revert', revision: 'short' },
    { action: 'revert', target: { ...target, path: '/arbitrary' } },
    { action: 'revert', target: { ...target, agentId: '../other' } },
  ])('refuses malformed caller launch/configuration fields %j', async (patch) => {
    const h = host(), view = await h.read(target, current);
    await expect(h.operations.admit('owner', { target, revision: view.revision, ...patch }, current)).rejects.toThrow('checkpoint_invalid');
    expect(h.coreApply).not.toHaveBeenCalled();
  });

  it.each(['resultBytesBound', 'filesCount', 'undoFilesCount', 'maxPathLength'] as const)('refuses an unbounded %s before admission or effect', async (field) => {
    const h = host(); h.state.operation[field] = field === 'resultBytesBound' ? CHECKPOINT_LIMITS.resultBytes + 1
      : field === 'maxPathLength' ? CHECKPOINT_LIMITS.pathChars + 1 : 1001;
    await expect(h.read(target, current)).rejects.toThrow('checkpoint_too_large');
    await expect(h.operations.admit('owner', { target, revision: 'a'.repeat(64), action: 'revert' }, current)).rejects.toThrow('checkpoint_too_large');
    expect(h.coreApply).not.toHaveBeenCalled();
  });

  it('reports a known applied result at the admitted per-path limit as successful', async () => {
    const h = host(); h.state.operation.maxPathLength = CHECKPOINT_LIMITS.pathChars;
    h.state.result = { reverted: ['x'.repeat(CHECKPOINT_LIMITS.pathChars)], conflicts: [], skipped: [], undoable: true };
    const a = await admission(h);
    await h.operations.submit('owner', commit(a), current);
    expect(await settled(h, a.operation)).toMatchObject({ applied: true, result: h.state.result });
  });

  it.each(['core', 'target', 'root'] as const)('rejects a changed %s review before admission', async (changed) => {
    const h = host(), view = await h.read(target, current);
    if (changed === 'core') h.state.operation.revision = 'b'.repeat(64);
    if (changed === 'target') h.state.targetSignature = 'replacement';
    if (changed === 'root') h.state.rootSignature = 'replacement';
    await expect(h.operations.admit('owner', { target, revision: view.revision, action: 'revert' }, current)).rejects.toThrow('checkpoint_stale');
    expect(h.coreApply).not.toHaveBeenCalled();
  });

  it.each(['revert', 'undo'] as const)('refuses unavailable %s instead of pretending success', async (action) => {
    const h = host(); if (action === 'revert') delete h.state.operation.turn!.end; else h.state.operation.canUndo = false;
    await expect(admission(h, action)).rejects.toThrow('checkpoint_unavailable'); expect(h.coreApply).not.toHaveBeenCalled();
  });

  it('rechecks authority and target currentness after an awaited core read', async () => {
    const h = host(); let allowed = true;
    h.coreRead.mockImplementationOnce(async () => { await Promise.resolve(); allowed = false; return structuredClone(h.state.operation); });
    await expect(h.read(target, () => { if (!allowed) throw new HostOperationError('checkpoint_authorization_revoked'); })).rejects.toThrow('checkpoint_authorization_revoked');
    h.coreRead.mockImplementationOnce(async () => { await Promise.resolve(); h.state.targetLive = false; return structuredClone(h.state.operation); });
    await expect(h.read(target, current)).rejects.toThrow('checkpoint_stale'); expect(h.coreApply).not.toHaveBeenCalled();
  });

  it.each(['revision', 'target', 'root'] as const)('refuses changed %s between admission and submit with no core effect', async (changed) => {
    const h = host(), a = await admission(h);
    if (changed === 'revision') h.state.operation.revision = 'b'.repeat(64);
    if (changed === 'target') h.state.targetLive = false;
    if (changed === 'root') h.state.rootLive = false;
    await h.operations.submit('owner', commit(a), current);
    expect(await settled(h, a.operation)).toMatchObject({ applied: false, error: 'checkpoint_stale' });
    expect(h.coreApply).not.toHaveBeenCalled(); expect(h.onSettled).not.toHaveBeenCalled();
  });

  it.each(['stale', 'busy', 'unavailable'] as const)('preserves a typed core %s refusal before any effect', async (code) => {
    const h = host(), a = await admission(h);
    h.coreApply.mockRejectedValueOnce(new CheckpointOperationError(code, 'PRIVATE_DETAIL'));
    await h.operations.submit('owner', commit(a), current);
    const receipt = await settled(h, a.operation);
    expect(receipt).toMatchObject({ applied: false, error: `checkpoint_${code}` });
    expect(JSON.stringify(receipt)).not.toContain('PRIVATE_DETAIL'); expect(h.onSettled).not.toHaveBeenCalled();
  });

  it('passes a synchronous final authority fence through to the core before effects', async () => {
    const h = host(), a = await admission(h); let allowed = true, effects = 0;
    h.coreApply.mockImplementationOnce(async (_id, _revision, _action, _force, fence, onEffect) => {
      await Promise.resolve(); allowed = false;
      expect(() => fence!()).toThrow('checkpoint_authorization_revoked');
      fence!(); onEffect!(); effects++; return h.state.result;
    });
    const authority = () => { if (!allowed) throw new HostOperationError('checkpoint_authorization_revoked'); };
    await h.operations.submit('owner', commit(a), authority);
    expect(await settled(h, a.operation)).toMatchObject({ applied: false, error: 'checkpoint_authorization_revoked' });
    expect(effects).toBe(0); expect(h.onSettled).not.toHaveBeenCalled();
  });

  it.each(['target', 'root'] as const)('rechecks %s synchronously through the core write fence', async (changed) => {
    const h = host(), a = await admission(h); let effects = 0;
    h.coreApply.mockImplementationOnce(async (_id, _revision, _action, _force, fence, onEffect) => {
      await Promise.resolve(); if (changed === 'target') h.state.targetLive = false; else h.state.rootLive = false;
      expect(() => fence!()).toThrow('checkpoint_stale'); fence!(); onEffect!(); effects++; return h.state.result;
    });
    await h.operations.submit('owner', commit(a), current);
    expect(await settled(h, a.operation)).toMatchObject({ applied: false, error: 'checkpoint_stale' }); expect(effects).toBe(0);
  });

  it.each(['typed', 'untyped', 'revoked'] as const)('keeps %s failure after an effect uncertain and never retries on replay', async (failure) => {
    const h = host(), a = await admission(h); let allowed = true;
    h.coreApply.mockImplementationOnce(async (_id, _revision, _action, _force, fence, onEffect) => {
      fence!(); onEffect!();
      if (failure === 'typed') throw new CheckpointOperationError('stale', 'PRIVATE_DETAIL');
      if (failure === 'revoked') { allowed = false; fence!(); }
      throw new Error('PRIVATE_DETAIL');
    });
    await h.operations.submit('owner', commit(a), () => { if (!allowed) throw new HostOperationError('checkpoint_authorization_revoked'); });
    const receipt = await settled(h, a.operation);
    expect(receipt).toMatchObject({ applied: null, error: 'checkpoint_outcome_unknown' });
    expect(receipt).not.toHaveProperty('result'); expect(JSON.stringify(receipt)).not.toContain('PRIVATE_DETAIL');
    await h.operations.submit('owner', commit(a), current);
    expect(h.coreApply).toHaveBeenCalledTimes(1); expect(h.onSettled).toHaveBeenCalledTimes(1);
  });

  it.each(['malformed', 'oversized'] as const)('does not claim success for a %s actual core result', async (mode) => {
    const h = host(), a = await admission(h);
    h.coreApply.mockImplementationOnce(async (_id, _revision, _action, _force, fence, onEffect) => {
      fence!(); onEffect!();
      return mode === 'malformed' ? { reverted: ['a'], unexpected: true } as unknown as RevertResult
        : { reverted: Array.from({ length: 30 }, (_, i) => `${i}${'x'.repeat(2000)}`), conflicts: [], skipped: [] };
    });
    await h.operations.submit('owner', commit(a), current);
    expect(await settled(h, a.operation)).toMatchObject({ applied: null, error: 'checkpoint_outcome_unknown' });
    expect(h.operations.status('owner', a.operation, current)).not.toHaveProperty('result');
  });

  it('refuses another admission owner and token without applying', async () => {
    const h = host(), a = await admission(h);
    await expect(h.operations.submit('other', commit(a), current)).rejects.toThrow('checkpoint_admission_invalid');
    await expect(h.operations.submit('owner', { ...commit(a), admission: 'b'.repeat(64) }, current)).rejects.toThrow('checkpoint_admission_invalid');
    expect(h.coreApply).not.toHaveBeenCalled();
  });
});


function defaultResolverHost(kind: 'durable' | 'dispatcher' | 'quick') {
  vi.clearAllMocks();
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'checkpoint-host-'));
  fs.mkdirSync(path.join(folder, '.git'));
  // Cleanup is deferred until after the test's operation engine is closed.
  closeHosts.push(() => fs.rmSync(folder, { recursive: true, force: true }));
  const selectedTarget = { projectId: kind === 'dispatcher' ? DISPATCHER_PROJECT_ID : 'project', agentId: 'agent' };
  const project = { id: selectedTarget.projectId, name: 'Host project', path: folder };
  const agent = { id: 'agent', name: 'Named agent', color: 'blue', createdAt: 'created', orchestrator: 'claude-code' };
  const registration = { projectPath: folder, cwd: folder, orchestrator: 'claude-code', runtime: 'chat', nonce: 'original' };
  const runtime = {};
  const quick = { agentId: 'agent', projectId: project.id, projectPath: folder };
  const quickMap = new Map(kind === 'quick' ? [['agent', quick]] : []);
  vi.mocked(agentRegistry.get).mockReturnValue(registration as never);
  vi.mocked(getAgentRuntime).mockReturnValue(runtime as never);
  vi.mocked(projectStore.projectRegistryMutationState).mockReturnValue({ generation: 1, pending: false });
  vi.mocked(projectStore.peekProjectsChecked).mockResolvedValue({ projects: [project], readable: true } as never);
  vi.mocked(agentConfig.peekDurableConfigsChecked).mockResolvedValue({ agents: [], readable: true } as never);
  vi.mocked(configReader.resolveAgentConfigTarget).mockResolvedValue({ project, agent } as never);
  vi.mocked(quickAgents.knownQuickAgents).mockReturnValue(quickMap as never);
  vi.mocked(quickAgents.quickRuntimeIsCurrent).mockReturnValue(true);
  const witness = { current: () => true };
  vi.mocked(targetWitness.captureReadOnlyAgentTargetWitness).mockReturnValue(witness as never);
  vi.mocked(targetWitness.captureReadOnlyRoleTargetWitness).mockReturnValue(witness as never);
  vi.mocked(targetWitness.captureReadOnlyProjectWitness).mockReturnValue(witness as never);
  vi.mocked(dispatcher.getDispatcherAgentId).mockReturnValue('agent');
  vi.mocked(dispatcher.getDispatcherPath).mockReturnValue(folder);
  vi.mocked(dispatcher.getDispatcherChatAgentId).mockReturnValue('other');
  vi.mocked(dispatcher.getDispatcherChatPath).mockReturnValue('/unused');
  const operation: CheckpointOperation = { revision: 'c'.repeat(64), root: folder,
    turn: { sessionId: 'session', turnId: 'turn', start: 'start', end: 'end', startedAt: 1 },
    filesCount: 1, canUndo: false, resultBytesBound: 256, maxPathLength: 5 };
  const coreApply = vi.fn<CheckpointHostDeps['apply']>(async (_id, _revision, _action, _force, fence, onEffect) => {
    fence?.(); onEffect?.(); return { reverted: ['a.txt'], conflicts: [], skipped: [], undoable: true };
  });
  const h = createAnnexCheckpoints(vi.fn(), { read: async () => structuredClone(operation), apply: coreApply });
  closeHosts.push(() => h.operations.close());
  return { ...h, target: selectedTarget, registration, quickMap, coreApply, project, agent };
}

describe('default checkpoint target identity resolver', () => {
  it('resolves the Dispatcher only through its own role project and checks its role witness', async () => {
    const h = defaultResolverHost('dispatcher');
    const view = await h.read(h.target, current);
    expect(view).toMatchObject({ target: h.target, canRevert: true });
    expect(configReader.resolveAgentConfigTarget).toHaveBeenCalledWith('agent', undefined, { strict: true });
    expect(targetWitness.captureReadOnlyRoleTargetWitness).toHaveBeenCalledWith({ project: h.project, agent: h.agent }, expect.any(Function));
    const roleCurrent = vi.mocked(targetWitness.captureReadOnlyRoleTargetWitness).mock.calls[0][1];
    expect(roleCurrent()).toBe(true);
    vi.mocked(dispatcher.getDispatcherPath).mockReturnValue('/different-role-project');
    expect(roleCurrent()).toBe(false);
    vi.mocked(configReader.resolveAgentConfigTarget).mockResolvedValueOnce({ project: { ...h.project, id: 'another-project' }, agent: h.agent } as never);
    await expect(h.read(h.target, current)).rejects.toThrow('checkpoint_target_unavailable');
    expect(h.coreApply).not.toHaveBeenCalled();
  });

  it('refuses a same-valued replacement registration between admission and effect', async () => {
    const h = defaultResolverHost('durable');
    const view = await h.read(h.target, current);
    const a = await h.operations.admit('owner', { target: h.target, revision: view.revision, action: 'revert' }, current);
    vi.mocked(agentRegistry.get).mockReturnValue({ ...h.registration } as never);
    await h.operations.submit('owner', commit(a), current);
    await vi.waitFor(() => expect(h.operations.status('owner', a.operation, current).state).toBe('settled'));
    expect(h.operations.status('owner', a.operation, current)).toMatchObject({ applied: false, error: 'checkpoint_stale' });
    expect(h.coreApply).not.toHaveBeenCalled();
  });

  it('pins a quick-agent record and project witness rather than accepting a replaced record', async () => {
    const h = defaultResolverHost('quick');
    const view = await h.read(h.target, current);
    expect(projectStore.peekProjectsChecked).toHaveBeenCalledWith({ strict: true });
    expect(agentConfig.peekDurableConfigsChecked).toHaveBeenCalledWith(h.project.path, { strict: true });
    expect(targetWitness.captureReadOnlyProjectWitness).toHaveBeenCalledWith(h.project);
    expect(configReader.resolveAgentConfigTarget).not.toHaveBeenCalled();
    const a = await h.operations.admit('owner', { target: h.target, revision: view.revision, action: 'revert' }, current);
    h.quickMap.set('agent', { ...h.quickMap.get('agent')! });
    await h.operations.submit('owner', commit(a), current);
    await vi.waitFor(() => expect(h.operations.status('owner', a.operation, current).state).toBe('settled'));
    expect(h.operations.status('owner', a.operation, current)).toMatchObject({ applied: false, error: 'checkpoint_stale' });
    expect(h.coreApply).not.toHaveBeenCalled();
  });
});
