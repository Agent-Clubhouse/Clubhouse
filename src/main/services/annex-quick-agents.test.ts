import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRegistration } from './agent-registry';
import { noteAgentActivity } from './annex-agent-status';
import {
  localQuickRuns, localQuickTargetCheck, QUICK_AGENT_COLOR, quickAgentCleanupTimers, quickAgentWireFields,
  readLocalQuickProjects, reconcileLocalQuickAgents, setTrackedQuickAgent, trackedQuickAgents, untrackQuickAgent,
} from './annex-quick-agents';
import { peekProjectsChecked } from './project-store';
import { beginQuickAgentRun, clearQuickAgentRuns, finishQuickAgentRun, noteQuickAgentRuntime } from './quick-agent-events';
import { captureReadOnlyProjectWitness } from './read-only-agent-target-witness';

const registrations = vi.hoisted(() => new Map<string, AgentRegistration>());
vi.mock('./agent-registry', () => ({ agentRegistry: registrations }));
vi.mock('./annex-agent-status', () => ({ noteAgentActivity: vi.fn() }));
vi.mock('./project-store', () => ({ peekProjectsChecked: vi.fn() }));
vi.mock('./read-only-agent-target-witness', () => ({ captureReadOnlyProjectWitness: vi.fn() }));
vi.mock('./app-event-bus', () => ({
  clearAgentChain: vi.fn(), forgetHookTurn: vi.fn(), publishAppEvent: vi.fn(), setAgentChain: vi.fn(),
}));
vi.mock('./deliver-to-agent', () => ({ deliverToAgent: vi.fn() }));
vi.mock('./settings-audit', () => ({ withSettingsSurface: vi.fn() }));

const project = { id: 'repo', path: '/repo', name: 'Repo' };
const entry = {
  id: 'q', name: 'Review', kind: 'quick', status: 'running', prompt: '', model: 'fast',
  orchestrator: 'codex', freeAgentMode: true, parentAgentId: 'parent', projectId: 'repo', spawnedAt: 100,
} as const;

function start(options: Partial<Parameters<typeof beginQuickAgentRun>[0]> = {}) {
  const run = beginQuickAgentRun({ agentId: 'q', projectPath: project.path, name: 'Review', ...options });
  const registration: AgentRegistration = {
    projectPath: run.projectPath, orchestrator: 'codex', runtime: 'pty', launchAccess: { freeAgentMode: true },
  };
  registrations.set(run.agentId, registration);
  noteQuickAgentRuntime(run, registration, () => true);
  return run;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(100);
  vi.mocked(captureReadOnlyProjectWitness).mockReturnValue({ current: () => true });
});
afterEach(() => {
  clearQuickAgentRuns();
  registrations.clear();
  trackedQuickAgents.clear();
  localQuickRuns.clear();
  quickAgentCleanupTimers.clear();
  vi.useRealTimers();
});

describe('Annex quick agents', () => {
  it('skips non-user and completed runs, and ignores data from unreadable inventories', async () => {
    vi.mocked(peekProjectsChecked).mockResolvedValue({ readable: false, projects: [project] });
    start({ agentId: 'auto', quickOwner: { kind: 'action', actionId: 'schedule' } });
    finishQuickAgentRun(start({ agentId: 'done' }), 'completed');
    expect(readLocalQuickProjects()).toBeUndefined();
    expect(peekProjectsChecked).not.toHaveBeenCalled();
    start();
    expect(await readLocalQuickProjects()).toEqual([]);
    expect(peekProjectsChecked).toHaveBeenCalledWith({ strict: true });
  });

  it('admits current user runs with their original launch metadata', () => {
    const run = start({ model: 'fast', parentAgentId: 'parent' });
    vi.setSystemTime(200);
    const inventory = [{ id: 'other', path: '/other', name: 'Other' }, project];
    reconcileLocalQuickAgents(inventory);
    const check = localQuickTargetCheck('q');
    reconcileLocalQuickAgents(inventory);
    expect(trackedQuickAgents.get('q')).toStrictEqual(entry);
    expect(localQuickRuns.get('q')?.run).toBe(run);
    expect(captureReadOnlyProjectWitness).toHaveBeenCalledWith(project);
    expect(noteAgentActivity).toHaveBeenCalledWith('q', 100);
    expect(check).not.toThrow();
  });

  it('uses neutral defaults without launch access, model or parent', () => {
    start();
    delete registrations.get('q')!.launchAccess;
    reconcileLocalQuickAgents([project]);
    expect(trackedQuickAgents.get('q')).toMatchObject({ freeAgentMode: false, model: null, parentAgentId: null });
    expect(QUICK_AGENT_COLOR).toBe('gray');
  });

  it('excludes agent-owned, finished, unregistered and out-of-project runs', () => {
    start({ agentId: 'child', quickOwner: { kind: 'agent', agentId: 'parent' } });
    finishQuickAgentRun(start({ agentId: 'finished' }), 'completed');
    start({ agentId: 'gone' });
    registrations.delete('gone');
    start({ agentId: 'other', projectPath: '/other' });
    reconcileLocalQuickAgents([project]);
    expect([...trackedQuickAgents.keys()]).toEqual([]);
    expect(localQuickRuns.size).toBe(0);
  });

  it('fails closed if a project witness cannot be captured', () => {
    start();
    vi.mocked(captureReadOnlyProjectWitness).mockImplementation(() => { throw new Error('unreadable'); });
    reconcileLocalQuickAgents([project]);
    expect(trackedQuickAgents.size).toBe(0);
    expect(localQuickRuns.size).toBe(0);
  });

  it('revokes an outstanding check and still reads inventory to prune the last exited run', async () => {
    const run = start();
    reconcileLocalQuickAgents([project]);
    const check = localQuickTargetCheck('q');
    finishQuickAgentRun(run, 'completed');
    expect(check).toThrow(expect.objectContaining({ code: 'agent_not_found', statusCode: 404 }));
    vi.mocked(peekProjectsChecked).mockResolvedValue({ readable: true, projects: [project] });
    const projects = await readLocalQuickProjects();
    expect(projects).toEqual([project]);
    reconcileLocalQuickAgents(projects!);
    expect(localQuickRuns.has('q')).toBe(false);
    expect(trackedQuickAgents.has('q')).toBe(false);
  });

  it('pins the run to its original project even if the same path is re-registered', () => {
    start();
    reconcileLocalQuickAgents([project]);
    const check = localQuickTargetCheck('q');
    reconcileLocalQuickAgents([{ ...project, id: 'new' }]);
    expect(trackedQuickAgents.has('q')).toBe(false);
    expect(localQuickRuns.has('q')).toBe(false);
    expect(check).toThrow('agent_not_found');
    start();
    reconcileLocalQuickAgents([{ ...project, id: 'new' }]);
    expect(trackedQuickAgents.get('q')?.projectId).toBe('new');
  });

  it('refuses a changed registration even when the replacement has identical fields', () => {
    start();
    reconcileLocalQuickAgents([project]);
    const check = localQuickTargetCheck('q');
    registrations.set('q', { ...registrations.get('q')! });
    expect(check).toThrow('agent_not_found');
    reconcileLocalQuickAgents([project]);
    expect(trackedQuickAgents.has('q')).toBe(false);
  });

  it('renews a stale project witness without reviving a previously captured check', () => {
    let current = true;
    vi.mocked(captureReadOnlyProjectWitness).mockReturnValueOnce({ current: () => current });
    start();
    reconcileLocalQuickAgents([project]);
    const check = localQuickTargetCheck('q');
    current = false;
    expect(check).toThrow('agent_not_found');
    reconcileLocalQuickAgents([project]);
    expect(localQuickTargetCheck('q')).not.toThrow();
    expect(check).toThrow('agent_not_found');
  });

  it('does not replace service-owned entries with catalog data', () => {
    start();
    setTrackedQuickAgent('q', entry);
    reconcileLocalQuickAgents([project]);
    expect(trackedQuickAgents.get('q')).toBe(entry);
    expect(localQuickRuns.size).toBe(0);
    expect(localQuickTargetCheck('q')).not.toThrow();
  });

  it.each(['replacement', 'removal'])('cancels pending cleanup on %s', action => {
    setTrackedQuickAgent('q', entry);
    const cleanup = vi.fn();
    quickAgentCleanupTimers.set('q', setTimeout(() => cleanup(), 10));
    if (action === 'replacement') setTrackedQuickAgent('q', { ...entry, name: 'Next' });
    else untrackQuickAgent('q');
    expect(quickAgentCleanupTimers.has('q')).toBe(false);
    vi.advanceTimersByTime(10);
    expect(cleanup).not.toHaveBeenCalled();
    expect(trackedQuickAgents.get('q')?.name).toBe(action === 'replacement' ? 'Next' : undefined);
  });

  it('keeps additional runtime fields off the wire', () => {
    const internal = { ...entry, output: 'private', nonce: 'local' };
    expect(quickAgentWireFields(internal)).toStrictEqual(entry);
  });
});
