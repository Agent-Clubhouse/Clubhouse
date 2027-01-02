import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { Agent, DurableAgentConfig, HelperStartRequest } from '../../../../shared/types';
import type { HelperRouting } from '../../../../shared/helper-routing';
import {
  DEFAULT_GLOBAL_HELPER_CAP,
  resolveOrchestrationPolicy,
  type HelperAccessResolution,
} from '../../../../shared/orchestration-policy';
import { DISPATCHER_OFF, DISPATCHER_PROJECT_ID } from '../../../../shared/dispatcher-types';
import { useAgentStore } from '../../../stores/agentStore';
import { useProjectStore } from '../../../stores/projectStore';
import { useUIStore } from '../../../stores/uiStore';
import { useHelperStartRequestStore } from '../../../stores/helperStartRequestStore';
import { useDispatcherStore } from '../../dispatcher/dispatcherStore';
import {
  CROSS_PROJECT_KEPT_NOTE,
  maxHelpersCeiling,
  openAgent,
  openHelpersSettings,
  parseHelperCount,
  reloadProjectAgents,
  useGlobalHelperCap,
  useHelperLink,
  useHelperStartApprovals,
  useOrchestration,
  useOrchestrationConfig,
} from './orchestration-hooks';

const PROJECT = path.join('/work', 'proj');
const OTHER_PROJECT = path.join('/work', 'other');

const leadAgent: Agent = {
  id: 'lead',
  projectId: 'p1',
  name: 'epic-lead',
  kind: 'durable',
  status: 'sleeping',
  color: 'teal',
};

function makeAccess(overrides: Partial<HelperAccessResolution> = {}): HelperAccessResolution {
  return {
    freeAgentMode: false,
    permissionMode: 'auto',
    level: 'standard',
    ceiling: 'standard',
    ceilingAccess: 'ask',
    clamped: false,
    ...overrides,
  };
}

function makeStartRequest(
  requestId: string,
  orchestratorId: string,
  createdAt: string,
): HelperStartRequest {
  return {
    requestId,
    projectPath: PROJECT,
    orchestratorId,
    orchestratorName: 'epic-lead',
    args: { name: `helper-${requestId}`, task: 'Do work' },
    createdAt,
    expiresAt: '2026-12-01T00:00:00.000Z',
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const initialLoadDurableAgents = useAgentStore.getState().loadDurableAgents;

beforeEach(() => {
  useProjectStore.setState({
    projects: [
      { id: 'p1', name: 'proj', path: PROJECT },
      { id: 'p2', name: 'other', path: OTHER_PROJECT },
    ],
    activeProjectId: 'p1',
  } as never);
  useAgentStore.setState({
    agents: { lead: leadAgent },
    activeAgentId: null,
    agentSettingsOpenFor: null,
    loadDurableAgents: vi.fn(async () => {}),
  } as never);
  useUIStore.setState({
    explorerTab: 'agents',
    previousExplorerTab: null,
    settingsContext: 'app',
    settingsSubPage: 'orchestrators',
    dispatcherOpen: false,
  } as never);
  useHelperStartRequestStore.setState({ requests: {} });
  useDispatcherStore.getState().setState(DISPATCHER_OFF);
});

afterEach(() => {
  cleanup();
  useHelperStartRequestStore.setState({ requests: {} });
  useAgentStore.setState({
    agents: {},
    activeAgentId: null,
    agentSettingsOpenFor: null,
    loadDurableAgents: initialLoadDurableAgents,
  } as never);
  useProjectStore.setState({ projects: [], activeProjectId: null } as never);
  useUIStore.setState({
    explorerTab: 'agents',
    previousExplorerTab: null,
    settingsContext: 'app',
    settingsSubPage: 'orchestrators',
    dispatcherOpen: false,
  } as never);
  useDispatcherStore.getState().setState(DISPATCHER_OFF);
  localStorage.clear();
});

describe('parseHelperCount & maxHelpersCeiling', () => {
  it('accepts whole numbers within 1..ceiling and rejects out-of-range or non-integer input', () => {
    expect(parseHelperCount('1', 1)).toEqual({ value: 1 });
    expect(parseHelperCount(' 5 ', 8)).toEqual({ value: 5 });
    expect(parseHelperCount('8', 8)).toEqual({ value: 8 });

    for (const bad of ['', '   ', '0', '-1', '9', '2.5', '1e2', '+3', 'abc']) {
      expect(parseHelperCount(bad, 8)).toEqual({ error: 'Enter a whole number from 1 to 8.' });
    }
  });

  it('clamps maxHelpersCeiling between 1 and 100', () => {
    expect(maxHelpersCeiling(0)).toBe(1);
    expect(maxHelpersCeiling(12)).toBe(12);
    expect(maxHelpersCeiling(500)).toBe(100);
  });
});

describe('useGlobalHelperCap', () => {
  it('loads the cap, reacts to live settings broadcasts, and prefers a newer broadcast over a slower initial read', async () => {
    let listener: ((settings: { globalHelperCap: number }) => void) | null = null;
    const unsubscribe = vi.fn();
    const initialRead = deferred<{ globalHelperCap: number }>();

    window.clubhouse.app.getOrchestrationSettings = vi.fn(() => initialRead.promise);
    window.clubhouse.app.onOrchestrationSettingsChanged = vi.fn((cb) => {
      listener = cb;
      return unsubscribe;
    });

    const { result, unmount } = renderHook(() => useGlobalHelperCap());
    expect(result.current).toEqual({ cap: DEFAULT_GLOBAL_HELPER_CAP, loaded: false });

    // Broadcast lands before initial read resolves -> broadcast wins
    act(() => {
      listener?.({ globalHelperCap: 14 });
    });
    expect(result.current).toEqual({ cap: 14, loaded: true });

    await act(async () => {
      initialRead.resolve({ globalHelperCap: 6 });
      await initialRead.promise;
    });
    expect(result.current).toEqual({ cap: 14, loaded: true });

    act(() => {
      listener?.({ globalHelperCap: 9 });
    });
    expect(result.current).toEqual({ cap: 9, loaded: true });

    unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('falls back to DEFAULT_GLOBAL_HELPER_CAP when reading settings fails', async () => {
    window.clubhouse.app.getOrchestrationSettings = vi.fn(async () => {
      throw new Error('disk unreadable');
    });

    const { result } = renderHook(() => useGlobalHelperCap());
    await waitFor(() => {
      expect(result.current).toEqual({ cap: DEFAULT_GLOBAL_HELPER_CAP, loaded: true });
    });
  });
});

describe('openHelpersSettings', () => {
  it('opens app Settings on the helpers sub-page', () => {
    openHelpersSettings();
    expect(useUIStore.getState()).toMatchObject({
      explorerTab: 'settings',
      settingsContext: 'app',
      settingsSubPage: 'helpers',
    });
  });
});

describe('useOrchestrationConfig', () => {
  it('returns null when projectPath is undefined', () => {
    const listDurable = vi.fn(async () => []);
    window.clubhouse.agent.listDurable = listDurable as never;
    const { result } = renderHook(() => useOrchestrationConfig(undefined, { projectId: 'p1', id: 'lead' }));
    expect(result.current.ownConfig).toBeNull();
    expect(listDurable).not.toHaveBeenCalled();
  });

  it('reads parentAgentId and reloads on explicit reload, matching project config change, and rail changes', async () => {
    let parentId: string | undefined = 'boss';
    let onConfigs: ((p: string) => void) | null = null;
    window.clubhouse.agent.onConfigsChanged = vi.fn((cb) => {
      onConfigs = cb;
      return () => { onConfigs = null; };
    }) as never;
    const listDurable = vi.fn(async () => [
      { id: 'lead', name: 'epic-lead', color: 'teal', createdAt: 't', parentAgentId: parentId },
    ]);
    window.clubhouse.agent.listDurable = listDurable as never;

    const { result } = renderHook(() => useOrchestrationConfig(PROJECT, { projectId: 'p1', id: 'lead' }));
    await waitFor(() => {
      expect(result.current.ownConfig).toEqual({ parentAgentId: 'boss' });
    });

    // Unrelated project config change is ignored
    const callsBefore = listDurable.mock.calls.length;
    await act(async () => {
      onConfigs?.(OTHER_PROJECT);
    });
    expect(listDurable.mock.calls.length).toBe(callsBefore);

    // Matching project path (even with trailing separator) triggers re-read
    parentId = undefined;
    await act(async () => {
      onConfigs?.(`${PROJECT}${path.sep}`);
    });
    await waitFor(() => {
      expect(result.current.ownConfig).toEqual({ parentAgentId: undefined });
    });

    // Explicit reload triggers re-read
    parentId = 'new-boss';
    await act(async () => {
      result.current.reload();
    });
    await waitFor(() => {
      expect(result.current.ownConfig).toEqual({ parentAgentId: 'new-boss' });
    });

    // Rail changes in the same project trigger re-read
    parentId = 'rail-boss';
    act(() => {
      useAgentStore.setState((s) => ({
        agents: {
          ...s.agents,
          h1: { ...leadAgent, id: 'h1', name: 'helper-1', status: 'running', parentAgentId: 'lead' },
        },
      }));
    });
    await waitFor(() => {
      expect(result.current.ownConfig).toEqual({ parentAgentId: 'rail-boss' });
    });
  });
});

describe('useHelperLink', () => {
  it('returns null for quick agents or missing projectPath without calling getDurableConfig', () => {
    const getDurableConfig = vi.fn(async () => null);
    window.clubhouse.agent.getDurableConfig = getDurableConfig as never;

    const quick: Agent = { ...leadAgent, kind: 'quick', parentAgentId: 'boss' };
    const r1 = renderHook(() => useHelperLink(quick, PROJECT));
    expect(r1.result.current).toBeNull();

    const r2 = renderHook(() => useHelperLink({ ...leadAgent, parentAgentId: 'boss' }, undefined));
    expect(r2.result.current).toBeNull();
    expect(getDurableConfig).not.toHaveBeenCalled();
  });

  it('uses rail fallback while loading, enriches from durable config, and never leaks across agent switches', async () => {
    const pendingH1 = deferred<DurableAgentConfig | null>();
    const pendingH2 = deferred<DurableAgentConfig | null>();
    window.clubhouse.agent.getDurableConfig = vi.fn((_p: string, id: string) =>
      id === 'h1' ? pendingH1.promise : pendingH2.promise,
    ) as never;

    const helper1: Agent = {
      ...leadAgent,
      id: 'h1',
      parentAgentId: 'lead',
      parentProjectPath: OTHER_PROJECT,
    };
    const topLevel: Agent = { ...leadAgent, id: 'h2' };

    const { result, rerender } = renderHook(
      ({ agent }) => useHelperLink(agent, PROJECT),
      { initialProps: { agent: helper1 } },
    );

    // Before config loads, falls back to rail parentAgentId & parentProjectPath
    expect(result.current).toEqual({
      parentAgentId: 'lead',
      parentProjectPath: OTHER_PROJECT,
      disposable: false,
    });

    const routing: HelperRouting = {
      mode: 'explicit',
      balanced: false,
      decidedAt: '2026-11-01T00:00:00.000Z',
      policyVersion: 5,
      requested: { provider: 'claude-code', model: null, effort: null, difficulty: null },
      resolved: { provider: 'claude-code', model: null, effort: null, difficulty: null },
      source: { provider: 'request', model: 'cli_default', effort: 'cli_default' },
      reason: 'explicit_request',
      fallback: 'none',
      context: { status: 'none' },
    };

    await act(async () => {
      pendingH1.resolve({
        id: 'h1',
        name: 'helper-1',
        color: 'teal',
        createdAt: 't',
        parentAgentId: 'lead',
        parentProjectPath: OTHER_PROJECT,
        disposable: true,
        routing,
      });
      await pendingH1.promise;
    });

    expect(result.current).toEqual({
      parentAgentId: 'lead',
      parentProjectPath: OTHER_PROJECT,
      disposable: true,
      routing,
    });

    // Switching to a top-level agent immediately returns null rather than h1's loaded link
    rerender({ agent: topLevel });
    expect(result.current).toBeNull();

    await act(async () => {
      pendingH2.resolve({ id: 'h2', name: 'top', color: 'teal', createdAt: 't' });
      await pendingH2.promise;
    });
    expect(result.current).toBeNull();
  });
});

describe('useOrchestration', () => {
  it('stays inert when projectPath is undefined', async () => {
    const { result } = renderHook(() => useOrchestration(undefined, leadAgent));
    expect(result.current.policy).toBeNull();
    expect(result.current.access).toBeNull();

    let ok = true;
    await act(async () => {
      ok = await result.current.setPolicy({ orchestrate: true });
    });
    expect(ok).toBe(false);
  });

  it('loads policy & access, handles setOrchestrate notes, setHelperSwitch, turn-off flow, errors, and agent switches', async () => {
    const initialPolicy = resolveOrchestrationPolicy({ orchestrate: false });
    const onPolicy = resolveOrchestrationPolicy({ orchestrate: true });
    const offPolicy = resolveOrchestrationPolicy({ orchestrate: false });

    const getPolicy = vi.fn(async () => initialPolicy);
    const resolveAccess = vi.fn(async () => makeAccess());
    window.clubhouse.agent.getOrchestrationPolicy = getPolicy;
    window.clubhouse.agent.resolveHelperAccess = resolveAccess;
    window.clubhouse.app.getOrchestrationSettings = vi.fn(async () => ({ globalHelperCap: 15 }));

    const { result, rerender } = renderHook(
      ({ agent }) => useOrchestration(PROJECT, agent),
      { initialProps: { agent: leadAgent } },
    );

    await waitFor(() => {
      expect(result.current.policy).toEqual(initialPolicy);
      expect(result.current.globalCap).toBe(15);
    });

    // Turn orchestration on for a sleeping agent -> sets next-start note
    window.clubhouse.agent.setOrchestrationPolicy = vi.fn(async () => ({
      ok: true,
      message: 'Saved',
      policy: onPolicy,
    }));
    await act(async () => {
      await result.current.setOrchestrate(true);
    });
    expect(result.current.policy).toEqual(onPolicy);
    expect(result.current.note).toBe('Saved. The helper tools appear the next time epic-lead starts.');

    // setHelperSwitch clears previous note and shows CROSS_PROJECT_KEPT_NOTE when reported
    window.clubhouse.agent.setOrchestrationPolicy = vi.fn(async () => ({
      ok: true,
      message: 'Saved',
      policy: onPolicy,
      crossProjectHelpersKept: 2,
    }));
    await act(async () => {
      await result.current.setHelperSwitch({ crossProjectHelpers: false });
    });
    expect(result.current.note).toBe(CROSS_PROJECT_KEPT_NOTE);

    // Turning off with live helpers populates turnOff (both explicit multi-project groups and fallback)
    window.clubhouse.agent.setOrchestrationPolicy = vi.fn(async () => ({
      ok: true,
      message: 'Choose',
      needsHelperChoice: {
        helperIds: ['h1', 'x1'],
        projects: [
          { projectPath: PROJECT, helperIds: ['h1'] },
          { projectPath: OTHER_PROJECT, helperIds: ['x1'] },
        ],
      },
    }));
    await act(async () => {
      await result.current.setOrchestrate(false);
    });
    expect(result.current.note).toBeNull();
    expect(result.current.turnOff).toEqual({
      helperIds: ['h1', 'x1'],
      projects: [
        { projectPath: PROJECT, helperIds: ['h1'] },
        { projectPath: OTHER_PROJECT, helperIds: ['x1'] },
      ],
    });

    // Fallback when needsHelperChoice omits projects
    window.clubhouse.agent.setOrchestrationPolicy = vi.fn(async () => ({
      ok: true,
      message: 'Choose',
      needsHelperChoice: { helperIds: ['h1'] } as never,
    }));
    await act(async () => {
      await result.current.setOrchestrate(false);
    });
    expect(result.current.turnOff).toEqual({
      helperIds: ['h1'],
      projects: [{ projectPath: PROJECT, helperIds: ['h1'] }],
    });

    // finishTurnOff with a policy clears turnOff and sets the new policy without reloading
    const policyCallsBefore = getPolicy.mock.calls.length;
    act(() => {
      result.current.finishTurnOff(offPolicy);
    });
    expect(result.current.turnOff).toBeNull();
    expect(result.current.policy).toEqual(offPolicy);
    expect(getPolicy.mock.calls.length).toBe(policyCallsBefore);

    // finishTurnOff with undefined (cancelled) clears turnOff and reloads policy
    act(() => {
      result.current.finishTurnOff();
    });
    await waitFor(() => {
      expect(getPolicy.mock.calls.length).toBeGreaterThan(policyCallsBefore);
    });

    // ok: false without message uses fallback error text
    window.clubhouse.agent.setOrchestrationPolicy = vi.fn(async () => ({ ok: false, message: '' }));
    let saved = true;
    await act(async () => {
      saved = await result.current.setPolicy({ maxHelpers: 3 });
    });
    expect(saved).toBe(false);
    expect(result.current.error).toBe('Couldn’t save. Try again.');

    // Rejected setOrchestrationPolicy reports errorText
    window.clubhouse.agent.setOrchestrationPolicy = vi.fn(async () => {
      throw new Error('Bridge crashed');
    });
    await act(async () => {
      saved = await result.current.setPolicy({ maxHelpers: 4 });
    });
    expect(saved).toBe(false);
    expect(result.current.error).toBe('Bridge crashed');

    // Switching to a running agent re-reads access, and switching agent.id clears error/note/turnOff
    const accessCallsBefore = resolveAccess.mock.calls.length;
    rerender({ agent: { ...leadAgent, id: 'other-lead', status: 'running' } });
    expect(result.current.error).toBeNull();
    expect(result.current.note).toBeNull();
    expect(result.current.turnOff).toBeNull();
    await waitFor(() => {
      expect(resolveAccess.mock.calls.length).toBeGreaterThan(accessCallsBefore);
    });

    // Turning orchestration on while running leaves note null
    window.clubhouse.agent.setOrchestrationPolicy = vi.fn(async () => ({
      ok: true,
      message: 'Saved',
      policy: onPolicy,
    }));
    await act(async () => {
      await result.current.setOrchestrate(true);
    });
    expect(result.current.note).toBeNull();
  });
});

describe('useHelperStartApprovals', () => {
  it('filters and sorts pending requests oldest first, approves, declines, and guards missing projectPath', async () => {
    const onStarted = vi.fn();
    useHelperStartRequestStore.getState().add(makeStartRequest('req-new', 'lead', '2026-11-01T12:00:00.000Z'));
    useHelperStartRequestStore.getState().add(makeStartRequest('req-old', 'lead', '2026-11-01T10:00:00.000Z'));
    useHelperStartRequestStore.getState().add(makeStartRequest('req-other', 'someone-else', '2026-11-01T09:00:00.000Z'));

    // Missing projectPath refuses without calling IPC or removing requests
    const noProject = renderHook(() => useHelperStartApprovals('lead', undefined, onStarted));
    expect(noProject.result.current.pending.map((r) => r.requestId)).toEqual(['req-old', 'req-new']);
    const denied = await noProject.result.current.onApprove('req-old');
    expect(denied).toEqual({ ok: false, message: 'This agent’s project isn’t open.' });
    expect(useHelperStartRequestStore.getState().requests['req-old']).toBeDefined();
    noProject.unmount();

    const approveMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, message: 'Starting', helperId: 'h9' })
      .mockResolvedValueOnce({ ok: false, message: 'Cap reached' });
    const declineMock = vi.fn(async () => ({ ok: true, message: 'Declined' }));
    window.clubhouse.agent.approveHelperStart = approveMock;
    window.clubhouse.agent.declineHelperStart = declineMock;

    const { result } = renderHook(() => useHelperStartApprovals('lead', PROJECT, onStarted));

    // Approve success -> removes request and invokes onStarted
    await act(async () => {
      const res = await result.current.onApprove('req-old');
      expect(res).toEqual({ ok: true, message: 'Starting', helperId: 'h9' });
    });
    expect(approveMock).toHaveBeenCalledWith(PROJECT, 'req-old');
    expect(onStarted).toHaveBeenCalledTimes(1);
    expect(result.current.pending.map((r) => r.requestId)).toEqual(['req-new']);

    // Approve ok: false -> removes request, does NOT call onStarted
    act(() => {
      useHelperStartRequestStore.getState().add(makeStartRequest('req-fail', 'lead', '2026-11-01T13:00:00.000Z'));
    });
    await act(async () => {
      const res = await result.current.onApprove('req-fail');
      expect(res).toEqual({ ok: false, message: 'Cap reached' });
    });
    expect(onStarted).toHaveBeenCalledTimes(1);
    expect(useHelperStartRequestStore.getState().requests['req-fail']).toBeUndefined();

    // Decline -> removes request, does NOT call onStarted
    await act(async () => {
      const res = await result.current.onDecline('req-new');
      expect(res).toEqual({ ok: true, message: 'Declined' });
    });
    expect(declineMock).toHaveBeenCalledWith(PROJECT, 'req-new');
    expect(onStarted).toHaveBeenCalledTimes(1);
    expect(result.current.pending).toEqual([]);
  });
});

describe('openAgent', () => {
  it('opens the Dispatcher view for DISPATCHER_PROJECT_ID without changing project or agent selection', () => {
    useDispatcherStore.getState().setState({
      ...DISPATCHER_OFF,
      enabled: true,
      chatAgentId: 'disp-chat',
      chatPath: path.join('/work', 'dispatcher'),
    });

    openAgent(DISPATCHER_PROJECT_ID, 'disp-chat');
    expect(useUIStore.getState().dispatcherOpen).toBe(true);
    expect(useProjectStore.getState().activeProjectId).toBe('p1');
    expect(useAgentStore.getState().activeAgentId).toBeNull();
  });

  it('closes Dispatcher and agent settings, switches project if needed, sets agents tab, and selects agent', () => {
    useUIStore.setState({ dispatcherOpen: true, explorerTab: 'settings' } as never);
    useAgentStore.setState({ agentSettingsOpenFor: 'lead' } as never);

    openAgent('p2', 'a2');

    expect(useUIStore.getState().dispatcherOpen).toBe(false);
    expect(useUIStore.getState().explorerTab).toBe('agents');
    expect(useProjectStore.getState().activeProjectId).toBe('p2');
    expect(useAgentStore.getState().agentSettingsOpenFor).toBeNull();
    expect(useAgentStore.getState().activeAgentId).toBe('a2');
  });
});

describe('reloadProjectAgents', () => {
  it('removes disposed agent ids, reloads durable agents, and swallows reload rejections', async () => {
    const loadDurableAgents = vi.fn(async () => {
      throw new Error('reload failed');
    });
    useAgentStore.setState({
      agents: {
        lead: leadAgent,
        h1: { ...leadAgent, id: 'h1', name: 'helper-1' },
      },
      loadDurableAgents,
    } as never);

    await expect(reloadProjectAgents('p1', PROJECT, ['h1'])).resolves.toBeUndefined();
    expect(useAgentStore.getState().agents.h1).toBeUndefined();
    expect(useAgentStore.getState().agents.lead).toBeDefined();
    expect(loadDurableAgents).toHaveBeenCalledWith('p1', PROJECT);
  });
});
