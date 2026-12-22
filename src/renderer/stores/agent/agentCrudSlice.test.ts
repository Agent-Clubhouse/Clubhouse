import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import { createCrudSlice } from './agentCrudSlice';
import { useProjectStore } from '../projectStore';
import type { AgentState } from './types';

function createMinimalState(overrides: Partial<AgentState> = {}): AgentState {
  return {
    agents: {},
    agentSpawnedAt: {},
    agentTerminalAt: {},
    agentDetailedStatus: {},
    agentLaunchFailure: {},
    activeAgentId: null,
    agentSettingsOpenFor: null,
    deleteDialogAgent: null,
    projectActiveAgent: {},
    cancelledAgentIds: {},
    resumingAgents: {},
    agentIcons: {},
    loadAgentIcon: vi.fn(),
    ...overrides,
  } as unknown as AgentState;
}

function createTestStore(initial: Partial<AgentState> = {}) {
  let state = createMinimalState(initial);
  let agentUpdates = 0;
  const set = (
    updater: Partial<AgentState> | ((s: AgentState) => Partial<AgentState> | AgentState),
  ) => {
    const result = typeof updater === 'function' ? updater(state) : updater;
    if (result.agents && result.agents !== state.agents) agentUpdates++;
    state = { ...state, ...result };
  };
  const get = () => state;
  const slice = createCrudSlice(set as any, get as any);
  return { state: get, slice, agentUpdates: () => agentUpdates };
}

const PROJECT_ID = 'proj-1';
const PROJECT_PATH = '/test/project';

const CONFIG = {
  id: 'durable-1',
  name: 'Durable Agent',
  color: 'blue',
  model: 'sonnet',
  worktreePath: '/test/worktree',
  branch: 'main',
  orchestrator: 'claude-code',
} as any;

describe('agentCrudSlice – first loads of several projects', () => {
  let answers: Record<string, { resolve: (configs: unknown[]) => void; reject: (error: Error) => void }>;
  const agent = (id: string) => ({ ...CONFIG, id });
  const settle = () => vi.advanceTimersByTimeAsync(0);

  beforeEach(() => {
    vi.useFakeTimers();
    answers = {};
    (window as any).clubhouse.agent.listDurable = vi.fn((path: string) => new Promise((resolve, reject) => { answers[path] = { resolve, reject }; }));
    (window as any).clubhouse.agent.getRunningStatuses = vi.fn(async (ids: string[]) => ids.filter((id) => id.startsWith('live')));
  });
  afterEach(() => { vi.useRealTimers(); });

  it('asks for their status once and shows them in one update, without waiting on a timer', async () => {
    const { state, slice, agentUpdates } = createTestStore({ loadingAgentLists: {} });
    const loads = ['a', 'b', 'c'].map((p) => slice.loadDurableAgents(p, `/${p}`));
    answers['/b'].resolve([agent('live-b')]);
    answers['/a'].resolve([agent('a1')]);
    await settle();
    expect(state().agents).toEqual({});

    answers['/c'].resolve([agent('c1')]);
    await Promise.all(loads);

    expect(window.clubhouse.agent.getRunningStatuses).toHaveBeenCalledTimes(1);
    expect(agentUpdates()).toBe(1);
    expect(Object.values(state().agents).map((a) => [a.id, a.projectId, a.status])).toEqual([
      ['live-b', 'b', 'running'], ['a1', 'a', 'sleeping'], ['c1', 'c', 'sleeping'],
    ]);
    expect(state().loadingAgentLists).toEqual({});
  });

  it('shows the ones that are ready when another project is slow', async () => {
    const { state, slice } = createTestStore({ loadingAgentLists: {} });
    const slow = slice.loadDurableAgents('slow', '/slow');
    const quick = slice.loadDurableAgents('quick', '/quick');
    answers['/quick'].resolve([agent('q1')]);
    await vi.advanceTimersByTimeAsync(50);
    await quick;
    expect(Object.keys(state().agents)).toEqual(['q1']);
    expect(state().loadingAgentLists).toEqual({ slow: true });

    answers['/slow'].resolve([agent('s1')]);
    await slow;
    expect(Object.keys(state().agents)).toEqual(['q1', 's1']);
    expect(state().loadingAgentLists).toEqual({});
  });

  it('shows the others at once when the last one still being read fails', async () => {
    const { state, slice } = createTestStore({ loadingAgentLists: {} });
    const good = slice.loadDurableAgents('good', '/good');
    const bad = slice.loadDurableAgents('bad', '/bad');
    answers['/good'].resolve([agent('g1')]);
    answers['/bad'].reject(new Error('gone'));
    await expect(bad).rejects.toThrow('gone');
    await good;
    expect(Object.keys(state().agents)).toEqual(['g1']);
    expect(state().loadingAgentLists).toEqual({});
  });

  it('does not wait on a project whose list came back unusable', async () => {
    const { state, slice } = createTestStore({ loadingAgentLists: {} });
    const bad = slice.loadDurableAgents('bad', '/bad');
    const good = slice.loadDurableAgents('good', '/good');
    answers['/bad'].resolve([null]);
    answers['/good'].resolve([agent('g1')]);
    await expect(bad).rejects.toThrow();
    await good;
    expect(Object.keys(state().agents)).toEqual(['g1']);
  });

  it('still shows every project when their status cannot be read', async () => {
    (window as any).clubhouse.agent.getRunningStatuses = vi.fn().mockRejectedValue(new Error('busy'));
    const { state, slice } = createTestStore({ loadingAgentLists: {} });
    const loads = ['a', 'b'].map((p) => slice.loadDurableAgents(p, `/${p}`));
    answers['/a'].resolve([agent('live-a')]);
    answers['/b'].resolve([agent('b1')]);
    await Promise.all(loads);
    expect(Object.values(state().agents).map((a) => [a.id, a.status])).toEqual([['live-a', 'sleeping'], ['b1', 'sleeping']]);
    expect(state().loadingAgentLists).toEqual({});
  });

  it('leaves a record without an id out of the status question', async () => {
    const { state, slice } = createTestStore({ loadingAgentLists: {} });
    const loads = ['a', 'b'].map((p) => slice.loadDurableAgents(p, `/${p}`));
    answers['/a'].resolve([{ ...CONFIG, id: undefined }]);
    answers['/b'].resolve([agent('live-b')]);
    await Promise.all(loads);
    expect(window.clubhouse.agent.getRunningStatuses).toHaveBeenCalledWith(['live-b']);
    expect(state().agents['live-b'].status).toBe('running');
  });

  it('reloads a project it has already read without waiting for a first load', async () => {
    const { state, slice } = createTestStore({ loadingAgentLists: {} });
    const first = slice.loadDurableAgents('a', '/a');
    answers['/a'].resolve([agent('a1')]);
    await first;

    const slow = slice.loadDurableAgents('slow', '/slow');
    const reload = slice.loadDurableAgents('a', '/a');
    answers['/a'].resolve([agent('a1'), agent('a2')]);
    await reload;
    expect(Object.keys(state().agents)).toEqual(['a1', 'a2']);
    answers['/slow'].resolve([]);
    await slow;
  });
});

describe('agentCrudSlice – loadDurableAgents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (window as any).clubhouse.agent.listDurable = vi.fn().mockResolvedValue([CONFIG]);
    (window as any).clubhouse.agent.getRunningStatuses = vi.fn().mockResolvedValue([]);
    (window as any).clubhouse.agent.getBackupInfo = vi.fn();
  });

  it('seeds model from the durable config for a newly loaded agent', async () => {
    const { state, slice } = createTestStore();

    await slice.loadDurableAgents(PROJECT_ID, PROJECT_PATH);

    expect(state().agents['durable-1']?.model).toBe('sonnet');
  });

  it('reads the records once, and never the backup', async () => {
    const { slice } = createTestStore();

    await slice.loadDurableAgents(PROJECT_ID, PROJECT_PATH);

    expect(window.clubhouse.agent.listDurable).toHaveBeenCalledTimes(1);
    expect(window.clubhouse.agent.getBackupInfo).not.toHaveBeenCalled();
  });

  it('re-hydrates model on an agent already present in the store', async () => {
    // Regression: agents.json is the source of truth for `model`. A store entry
    // that lost the value (e.g. rebuilt on spawn) previously stayed stale for the
    // lifetime of the window, showing "Default" in settings and on the list badge.
    const { state, slice } = createTestStore({
      agents: {
        'durable-1': {
          id: 'durable-1',
          projectId: 'stale-proj',
          name: 'Durable Agent',
          kind: 'durable',
          status: 'running',
          color: 'blue',
          model: undefined,
        } as any,
      },
    });

    await slice.loadDurableAgents(PROJECT_ID, PROJECT_PATH);

    expect(state().agents['durable-1']?.model).toBe('sonnet');
    // projectId reconciliation and existing status must survive the merge
    expect(state().agents['durable-1']?.projectId).toBe(PROJECT_ID);
    expect(state().agents['durable-1']?.status).toBe('running');
  });

  it('clears a stale model when the config no longer sets one', async () => {
    (window as any).clubhouse.agent.listDurable = vi
      .fn()
      .mockResolvedValue([{ ...CONFIG, model: undefined }]);
    const { state, slice } = createTestStore({
      agents: {
        'durable-1': {
          id: 'durable-1',
          projectId: PROJECT_ID,
          name: 'Durable Agent',
          kind: 'durable',
          status: 'sleeping',
          color: 'blue',
          model: 'sonnet',
        } as any,
      },
    });

    await slice.loadDurableAgents(PROJECT_ID, PROJECT_PATH);

    expect(state().agents['durable-1']?.model).toBeUndefined();
  });

  it('carries the parent link and a failed creation onto the agent (#2231)', async () => {
    (window as any).clubhouse.agent.listDurable = vi.fn().mockResolvedValue([
      { ...CONFIG, parentAgentId: 'lead' },
      { ...CONFIG, id: 'durable-2', parentAgentId: 'lead', creation: { state: 'failed', startedAt: '2026-10-18T00:00:00Z', reason: 'The branch already exists' } },
      { ...CONFIG, id: 'durable-3', creation: { state: 'creating', startedAt: '2026-10-18T00:00:00Z' } },
    ]);
    const { state, slice } = createTestStore({
      agents: { 'durable-1': { id: 'durable-1', projectId: PROJECT_ID, name: 'Durable Agent', kind: 'durable', status: 'sleeping', color: 'blue' } as any },
    });

    await slice.loadDurableAgents(PROJECT_ID, PROJECT_PATH);

    expect(state().agents['durable-1']?.parentAgentId).toBe('lead');
    expect(state().agents['durable-2']).toMatchObject({ parentAgentId: 'lead', status: 'error', creationFailed: true, errorMessage: 'The branch already exists' });
    expect(state().agents['durable-3']).toMatchObject({ status: 'creating' });
    expect(state().agents['durable-3']?.creationFailed).toBeFalsy();
  });

  it('carries a parent in another project, with that project\'s id when it is open (#2514)', async () => {
    const other = path.join(os.tmpdir(), 'annex');
    useProjectStore.setState({ projects: [{ id: PROJECT_ID, name: 'p', path: PROJECT_PATH }, { id: 'proj-2', name: 'annex', path: other }] } as never);
    (window as any).clubhouse.agent.listDurable = vi.fn().mockResolvedValue([
      { ...CONFIG, parentAgentId: 'lead', parentProjectPath: other },
      { ...CONFIG, id: 'durable-2', parentAgentId: 'lead', parentProjectPath: path.join(os.tmpdir(), 'not-open') },
      { ...CONFIG, id: 'durable-3', parentAgentId: 'lead' },
    ]);
    const { state, slice } = createTestStore({
      // A stale cross-project link on the rail is cleared when agents.json no longer has it.
      agents: { 'durable-3': { id: 'durable-3', projectId: PROJECT_ID, name: 'x', kind: 'durable', status: 'sleeping', color: 'blue', parentProjectPath: other, parentProjectId: 'proj-2' } as any },
    });

    await slice.loadDurableAgents(PROJECT_ID, PROJECT_PATH);

    expect(state().agents['durable-1']).toMatchObject({ parentAgentId: 'lead', parentProjectPath: other, parentProjectId: 'proj-2' });
    expect(state().agents['durable-2']).toMatchObject({ parentAgentId: 'lead', parentProjectId: undefined });
    expect(state().agents['durable-2']?.parentProjectPath).toBe(path.join(os.tmpdir(), 'not-open'));
    expect(state().agents['durable-3']).toMatchObject({ parentAgentId: 'lead', parentProjectPath: undefined, parentProjectId: undefined });
    useProjectStore.setState({ projects: [] });
  });

  it('drops the failed mark once the config no longer has a creation (#2231)', async () => {
    const { state, slice } = createTestStore({
      agents: { 'durable-1': { id: 'durable-1', projectId: PROJECT_ID, name: 'Durable Agent', kind: 'durable', status: 'error', color: 'blue', creationFailed: true, errorMessage: 'old' } as any },
    });

    await slice.loadDurableAgents(PROJECT_ID, PROJECT_PATH);

    expect(state().agents['durable-1']).toMatchObject({ status: 'sleeping' });
    expect(state().agents['durable-1']?.creationFailed).toBeFalsy();
    expect(state().agents['durable-1']?.errorMessage).toBeUndefined();
  });
});
