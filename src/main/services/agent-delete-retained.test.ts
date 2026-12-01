/** Actual retained lifecycle entry; every runtime/native effect and retention admission is inert. */
import { beforeEach, expect, it, vi } from 'vitest';
import type { RetainedPatchLifecycleInput } from './delete-patch-host-commands';
import type { DeletePatchLifecycleOutcome } from '../../shared/delete-patch-command';
import type { AgentRegistration } from './agent-registry';
import type { PatchOutcomeTarget } from './delete-patch-outcomes';
const m = vi.hoisted(() => ({ events: [] as string[], running: new Set<string>(), registrations: new Map<string, AgentRegistration>(),
  listeners: new Set<(id: string) => void>(), gateListeners: new Set<(id: string) => void>(), gates: new Set<string>(),
  rows: new Map<string, { id: string; createdAt: string; worktreePath?: string; branch?: string }>(),
  afterStop: undefined as undefined | ((id: string) => void), source: true, authority: true,
}));
vi.mock('./agent-config', () => ({
  peekCachedDurableConfig: (_project: string, id: string) => m.rows.get(id),
  deleteDurable: vi.fn(async (_project: string, id: string) => { m.events.push(`remove:${id}`); m.rows.delete(id); }),
  disposeRetainedPatchHelper: vi.fn(async (target: { agentId: string }) => { m.events.push(`dispose:${target.agentId}`); }),
}));
vi.mock('./agent-system', () => ({ isAgentRunning: (id: string) => m.running.has(id),
  killAgent: vi.fn(async (id: string, _project, _orchestrator, _trigger, options) => {
    options.beforeStop(); m.events.push(`stop:${id}`); m.running.delete(id); m.afterStop?.(id);
  }),
}));
vi.mock('./agent-registry', () => ({ agentRegistry: {
  get: (id: string) => m.registrations.get(id), getAllRegistrations: () => m.registrations,
  onAuthChange: (listener: (id: string) => void) => { m.listeners.add(listener); return () => m.listeners.delete(listener); },
} }));
vi.mock('./orchestration-policy', () => ({ settleHelpers: vi.fn(() => { throw new Error('Ordinary helper settling forbidden'); }),
  withAgentLock: vi.fn(async (_project, id: string, run) => { m.events.push(`lock:${id}`); return run(); }),
}));
vi.mock('./helper-index', () => ({ listHelpersEverywhere: vi.fn(() => { throw new Error('Legacy helper reader forbidden'); }) }));
vi.mock('./dispatcher/dispatcher-service', () => ({ isDispatcherIdentityAgentId: () => false, isDispatcherPath: () => false }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./clubhouse-mcp/orchestration-gate', () => ({
  isOrchestrationEnabled: (id: string) => m.gates.has(id), isCrossProjectEnabled: () => false, orchestrationControl: () => undefined,
  setOrchestrationEnabled: (id: string, on: boolean) => { if (on) m.gates.add(id); else m.gates.delete(id); m.events.push(`gate:${id}:${on}`); for (const listener of m.gateListeners) listener(id); },
  onOrchestrationGateChange: (listener: (id: string) => void) => { m.gateListeners.add(listener); return () => m.gateListeners.delete(listener); },
}));
import { retainedPatchNativePort as native } from './agent-delete';
import { killAgent } from './agent-system';
import { settleHelpers } from './orchestration-policy';
import { deleteDurable, disposeRetainedPatchHelper } from './agent-config';
import { hasDeleteReview } from './delete-review-guard';
let input: RetainedPatchLifecycleInput, observations: DeletePatchLifecycleOutcome[];
const current = () => { if (!m.authority) throw new Error('original authority retired'); };
const target = (id: string): PatchOutcomeTarget => ({ target: { projectId: 'project', agentId: id },
  original: { projectPath: '/fixture', agentId: id, createdAt: `original-${id}`, path: `/fixture-worktrees/${id}`, branch: id, head: 'a'.repeat(40), registration: 'b'.repeat(64) },
  membership: [{ projectPath: '/fixture', agentIds: [id] }] });
function admission() {
  const checkBeforeRuntime = vi.fn(() => { current(); if (!m.source) throw new Error('source retired'); });
  const execute = vi.fn(async () => {
    m.events.push('execute');
    for (const id of ['helper', 'root']) await native.runTarget(target(id), input.selection, current);
    return { state: 'completed' as const, artifacts: [], targets: ['helper', 'root'].map(agentId => ({ target: { projectId: 'project', agentId }, removal: 'observed' as const,
      gone: true, effects: ['git' as const], membership: 'observed' as const })) };
  });
  const dispose = vi.fn();
  const admit = vi.fn(async (runtimeCurrent: () => void) => {
    runtimeCurrent(); m.events.push('retained:four'); checkBeforeRuntime();
    return { checkBeforeRuntime, execute, dispose };
  });
  return { admit, execute, dispose, checkBeforeRuntime };
}
beforeEach(() => {
  vi.clearAllMocks(); m.events.length = 0; m.running.clear(); m.registrations.clear(); m.rows.clear(); m.listeners.clear(); m.gateListeners.clear(); m.gates.clear();
  m.authority = true; m.source = true; m.afterStop = undefined; observations = [];
  const participants = ['root', 'helper'].map(id => ({ projectId: 'project', projectPath: '/fixture', agentId: id, createdAt: `original-${id}`, worktreePath: `/fixture-worktrees/${id}`, branch: id,
    ...(id === 'helper' && { parentAgentId: 'root' }) }));
  for (const participant of participants) {
    m.running.add(participant.agentId); m.rows.set(participant.agentId, { ...participant, id: participant.agentId });
    m.registrations.set(participant.agentId, { projectPath: '/fixture', cwd: participant.worktreePath, runtime: 'pty', orchestrator: 'claude-code', nonce: `nonce-${participant.agentId}` });
  }
  m.gates.add('root');
  const views = participants.map(participant => ({ project: participant.projectPath, agentId: participant.agentId, name: participant.agentId,
    worktreePath: participant.worktreePath, branch: participant.branch,
    work: { isValid: true, branch: participant.branch!, uncommittedFiles: [], unpushedCommits: [], hasRemote: false } }));
  input = { selection: { projectId: 'project', agentId: 'root', helpers: 'dispose', force: false }, participants,
    review: { items: [{ index: 0, requestedProject: 'Project', requestedAgent: 'Root', status: 'ready', mode: 'save-patch', target: views[0], helperTargets: [views[1]],
      worktree: 'delete', helpers: 'dispose', force: false }] }, current };
});
const observe = (value: DeletePatchLifecycleOutcome) => { observations.push(structuredClone(value)); };
it('requires all four artifacts/admission before any helper/quick/root stop and invokes the reviewed native primitives only inside execution', async () => {
  m.registrations.set('quick_original', { projectPath: '/fixture', cwd: '/fixture-worktrees/helper/inside', runtime: 'pty', orchestrator: 'claude-code' }); m.running.add('quick_original');
  const work = admission(); await native.around(input, work.admit, observe);
  expect(m.events).toEqual(['lock:root', 'retained:four', 'gate:root:false', 'stop:helper', 'stop:quick_original', 'stop:root', 'execute', 'dispose:helper', 'remove:root']);
  expect(observations.at(-1)).toEqual({ gate: 'kept_closed', stops: ['helper', 'quick_original', 'root'].map(agentId => ({ agentId,
    kind: agentId === 'helper' ? 'helper' : agentId === 'root' ? 'root' : 'quick', requested: true, state: 'stopped' })) });
  expect(work.execute).toHaveBeenCalledOnce(); expect(work.dispose).toHaveBeenCalledOnce(); expect(settleHelpers).not.toHaveBeenCalled(); expect(hasDeleteReview()).toBe(false);
  expect(m.listeners.size).toBe(0); expect(m.gateListeners.size).toBe(0);
  await expect(native.runTarget(target('root'), input.selection, current)).rejects.toThrow('original_lifecycle_changed');
});
it.each(['dirty', 'unpushed', 'failed-check'] as const)('applies protected %s rules with exact reviewed force and never overrides unknown work', async reason => {
  const work = input.review.items[0].helperTargets[0].work!;
  if (reason === 'dirty') work.uncommittedFiles.push({ path: 'draft', status: 'M' });
  if (reason === 'unpushed') work.unpushedCommits.push({ hash: 'a'.repeat(40), shortHash: 'aaaaaaa', author: 'Fixture', date: 'fixture', subject: 'retained commit' });
  if (reason === 'failed-check') work.checkError = 'private failed-check diagnostic';
  const run = admission(); await expect(native.around(input, run.admit, observe)).rejects.toThrow(); expect(m.events).toEqual([]); expect(run.admit).not.toHaveBeenCalled();
  input.selection.force = true; input.review.items[0].force = true;
  if (reason === 'failed-check') { await expect(native.around(input, run.admit, observe)).rejects.toThrow(); expect(m.events).toEqual([]); }
  else { await native.around(input, run.admit, observe); expect(run.execute).toHaveBeenCalledOnce(); }
});
it.each(['authority', 'source', 'parent-view', 'runtime-replacement', 'nonce-returned'] as const)('refuses %s drift during a stop, retaining the actual partial stop and preventing further destruction', async reason => {
  m.afterStop = id => {
    if (id !== 'helper') return;
    if (reason === 'authority') m.authority = false;
    if (reason === 'source' || reason === 'parent-view') m.source = false;
    if (reason === 'runtime-replacement') m.registrations.set(id, { ...m.registrations.get(id)! });
    if (reason === 'nonce-returned') for (const listener of m.listeners) listener(id);
  };
  const run = admission(); await expect(native.around(input, run.admit, observe)).rejects.toThrow();
  expect(m.events.filter(value => value.startsWith('stop:'))).toEqual(['stop:helper']); expect(run.execute).not.toHaveBeenCalled();
  expect(deleteDurable).not.toHaveBeenCalled(); expect(disposeRetainedPatchHelper).not.toHaveBeenCalled(); expect(workLastStop().requested).toBe(true);
  expect(workLastStop().state).toBe(['runtime-replacement', 'nonce-returned'].includes(reason) ? 'unknown' : 'stopped'); expect(run.dispose).toHaveBeenCalledOnce();
});
function workLastStop() { return observations.at(-1)!.stops[0]; }
it('checks original runtime/source immediately before the actual stop after asynchronous preparation', async () => {
  vi.mocked(killAgent).mockImplementationOnce(async (_id, _project, _orchestrator, _trigger, options) => { m.source = false; options!.beforeStop!(); });
  const run = admission(); await expect(native.around(input, run.admit, observe)).rejects.toThrow();
  expect(m.events.filter(value => value.startsWith('stop:'))).toEqual([]); expect(run.execute).not.toHaveBeenCalled(); expect(workLastStop()).toMatchObject({ requested: false, state: 'not_requested', stopError: 'stop_failed' });
});
it('preserves an observed stop despite a rejected stop reply and never retries it or executes native removal', async () => {
  vi.mocked(killAgent).mockImplementationOnce(async (id, _project, _orchestrator, _trigger, options) => { options!.beforeStop!(); m.events.push(`stop:${id}`); m.running.delete(id); throw new Error('inert lost stop reply'); });
  const run = admission(); await expect(native.around(input, run.admit, observe)).rejects.toThrow();
  expect(killAgent).toHaveBeenCalledOnce(); expect(workLastStop()).toMatchObject({ requested: true, state: 'stopped', stopError: 'stop_failed' }); expect(run.execute).not.toHaveBeenCalled(); expect(m.gates.has('root')).toBe(true);
});
it('releases admission without changing gates or stopping anything when the original source retires after admission', async () => {
  const work = admission();
  const admit = async (runtimeCurrent: () => void) => { const result = await work.admit(runtimeCurrent); m.source = false; return result; };
  await expect(native.around(input, admit, observe)).rejects.toThrow('source retired');
  expect(m.events).toEqual(['lock:root', 'retained:four']); expect(work.dispose).toHaveBeenCalledOnce(); expect(work.execute).not.toHaveBeenCalled(); expect(killAgent).not.toHaveBeenCalled();
});
