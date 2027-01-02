import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { ActionNames, ActionView } from '../../../shared/actions';
import type { RemoteActionsCatalog } from '../../../shared/remote-actions';
import { DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';
import {
  _resetRendererTelemetryForTests,
  _setStateForTests,
  initRendererTelemetry,
} from '../../telemetry/facade';
import { createTelemetryBridge, expectActionFailed, flushEmitted } from '../../telemetry/__test-utils__/action-telemetry-fixture.qa';
import { useAgentStore } from '../../stores/agentStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useAnnexStore } from '../../stores/annexStore';
import { useGroupProjectStore } from '../../stores/groupProjectStore';
import { useProjectStore } from '../../stores/projectStore';
import { useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { useUIStore } from '../../stores/uiStore';
import { useDispatcherStore } from '../dispatcher/dispatcherStore';
import { RemoteActionsSurface } from './ActionsSurface';
import {
  actionProjectId,
  actionTitle,
  openActionsSettings,
  ownerLabel,
  useActionChange,
  useActionNames,
  useActionsList,
  useActionsNav,
  useActionsRead,
} from './useActions';

function makeAction(over: Partial<ActionView> = {}): ActionView {
  return {
    id: 'a1',
    name: 'Daily check',
    trigger: { kind: 'schedule', preset: 'daily', cron: '0 9 * * *', missed: 'skip' },
    steps: [{ kind: 'notify', text: 'Check in' }],
    overlap: 'skip',
    owner: { kind: 'user' },
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    running: false,
    ...over,
  };
}

function resetStores(): void {
  useAgentStore.setState({ agents: {} });
  useProjectStore.setState({ projects: [] });
  useRemoteProjectStore.setState({ remoteAgents: {} });
  useAnnexStore.setState({ devices: [] });
  useAnnexClientStore.setState({ satellites: [] });
  useGroupProjectStore.setState({ projects: [], loaded: false, loadError: null });
  useDispatcherStore.setState({ state: null } as never);
  useUIStore.setState({
    explorerTab: 'agents',
    previousExplorerTab: null,
    dispatcherOpen: false,
    settingsContext: 'app',
    settingsSubPage: 'orchestrators',
  });
  useActionsNav.setState({ pending: null });
  localStorage.clear();
}

beforeEach(() => {
  resetStores();
});

afterEach(() => {
  cleanup();
  resetStores();
  _resetRendererTelemetryForTests();
});

describe('useActionsRead and useActionsList', () => {
  it('loads data on mount, refreshes on onChanged, and unsubscribes on unmount', async () => {
    let listener: (() => void) | undefined;
    const unsubscribe = vi.fn();
    let count = 0;
    window.clubhouse.actions.onChanged = vi.fn((cb: () => void) => {
      listener = cb;
      return unsubscribe;
    });
    window.clubhouse.actions.list = vi.fn(async () => [
      makeAction({ id: `a${++count}`, name: `Action ${count}` }),
    ]);

    const { result, unmount } = renderHook(() => useActionsList());
    expect(result.current.actions).toBeNull();
    expect(result.current.error).toBeNull();

    await waitFor(() => expect(result.current.actions).toHaveLength(1));
    expect(result.current.actions?.[0].id).toBe('a1');

    act(() => { listener?.(); });
    await waitFor(() => expect(result.current.actions?.[0].id).toBe('a2'));

    act(() => { result.current.reload(); });
    await waitFor(() => expect(result.current.actions?.[0].id).toBe('a3'));

    unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('captures read errors via ipcErrorMessage and clears them after a successful reload', async () => {
    let fail = true;
    const read = vi.fn(async () => {
      if (fail) throw new Error("Error invoking remote method 'actions:list': Store unavailable");
      return ['ok'];
    });
    window.clubhouse.actions.onChanged = vi.fn(() => () => {});

    const { result } = renderHook(() => useActionsRead(read));

    await waitFor(() => expect(result.current.error).toBe('Store unavailable'));
    expect(result.current.value).toBeNull();

    fail = false;
    act(() => { result.current.reload(); });
    await waitFor(() => expect(result.current.value).toEqual(['ok']));
    expect(result.current.error).toBeNull();
  });
});

describe('useActionChange', () => {
  it('tracks busy state, surfaces ipcErrorMessage, and reports telemetry only when an action name is given', async () => {
    _resetRendererTelemetryForTests();
    const bridge = createTelemetryBridge();
    initRendererTelemetry(bridge);
    await Promise.resolve();
    await Promise.resolve();
    _setStateForTests({ enabled: true, level: 'standard' });

    const { result } = renderHook(() => useActionChange());

    let resolveWork!: () => void;
    let firstPromise!: Promise<boolean>;
    act(() => {
      firstPromise = result.current.change('action_run', () => new Promise<void>((resolve) => {
        resolveWork = resolve;
      }));
    });
    expect(result.current.busy).toBe(true);

    await act(async () => {
      resolveWork();
      expect(await firstPromise).toBe(true);
    });
    expect(result.current.busy).toBe(false);
    expect(result.current.error).toBeNull();
    expect(flushEmitted(bridge)).toEqual([]);

    // Failure with a telemetry action reports action_failed and sets cleaned error text.
    await act(async () => {
      const ok = await result.current.change('action_delete', async () => {
        throw new Error("Error invoking remote method 'actions:delete': Delete blocked: secret-canary");
      });
      expect(ok).toBe(false);
    });
    expect(result.current.error).toBe('Delete blocked: secret-canary');
    expectActionFailed(flushEmitted(bridge), 'action_delete', 'secret-canary');
    bridge.emit.mockClear();

    // Starting a new successful change clears the prior error.
    await act(async () => {
      expect(await result.current.change('action_run', async () => {})).toBe(true);
    });
    expect(result.current.error).toBeNull();

    // Failure with null action sets error but does not emit telemetry.
    await act(async () => {
      const ok = await result.current.change(null, async () => {
        throw new Error('Local validation failure');
      });
      expect(ok).toBe(false);
    });
    expect(result.current.error).toBe('Local validation failure');
    expect(flushEmitted(bridge)).toEqual([]);

    // setError allows clearing error directly.
    act(() => { result.current.setError(null); });
    expect(result.current.error).toBeNull();
  });
});

describe('useActionNames', () => {
  it('builds local project, agent, remote-agent, device, group project, and dispatcher lookups', () => {
    const machineA = 'aa:'.repeat(15) + 'aa';
    const machinePhone = 'bb:'.repeat(15) + 'bb';
    const machineOffline = 'cc:'.repeat(15) + 'cc';
    const machineNonMember = 'dd:'.repeat(15) + 'dd';

    useProjectStore.setState({
      projects: [
        { id: 'p1', name: 'clubhouse-repo', displayName: 'Clubhouse', path: '/tmp/p1' } as never,
        { id: 'p2', name: 'docs', path: '/tmp/p2' } as never,
      ],
    });
    useAgentStore.setState({
      agents: {
        zeta: { id: 'zeta', name: 'Zeta', projectId: 'p1', kind: 'durable', status: 'sleeping', color: 'teal', worktreePath: '/tmp/wt-zeta' },
        alpha: { id: 'alpha', name: 'Alpha', projectId: 'p1', kind: 'durable', status: 'running', color: 'blue', parentAgentId: 'zeta' },
        quick1: { id: 'quick1', name: 'Burst', projectId: 'p2', kind: 'quick', status: 'running', color: 'gray' },
        other: { id: 'other', name: 'Ignored', projectId: 'p1', kind: 'other' as never, status: 'sleeping', color: 'gray' },
      },
    });
    useAnnexStore.setState({
      devices: [
        { fingerprint: machineA.toUpperCase(), alias: 'Studio Mac', role: 'member', kind: 'desktop', state: 'connected' },
        { fingerprint: machinePhone, alias: 'iPhone', role: 'member', kind: 'phone', state: 'connected' },
        { fingerprint: machineOffline, alias: 'Offline Box', role: 'member', kind: 'desktop', state: 'disconnected' },
        { fingerprint: machineNonMember, alias: 'Guest', role: 'guest', kind: 'desktop', state: 'connected' },
      ] as never,
    });
    useRemoteProjectStore.setState({
      remoteAgents: {
        [`remote||${machineA}||worker`]: { id: `remote||${machineA}||worker`, name: 'Worker', kind: 'durable', projectId: `remote||${machineA}||rp1` },
        [`remote||${machineA}||quickr`]: { id: `remote||${machineA}||quickr`, name: 'QuickRemote', kind: 'quick', projectId: `remote||${machineA}||rp1` },
        [`remote||${machineA}||disp`]: { id: `remote||${machineA}||disp`, name: 'RemoteDisp', kind: 'durable', projectId: `remote||${machineA}||${DISPATCHER_PROJECT_ID}` },
        [`remote||${machinePhone}||mobile`]: { id: `remote||${machinePhone}||mobile`, name: 'PhoneAgent', kind: 'durable', projectId: `remote||${machinePhone}||rp1` },
        [`remote||${machineOffline}||off`]: { id: `remote||${machineOffline}||off`, name: 'OfflineAgent', kind: 'durable', projectId: `remote||${machineOffline}||rp1` },
        [`remote||${machineNonMember}||guest`]: { id: `remote||${machineNonMember}||guest`, name: 'GuestAgent', kind: 'durable', projectId: `remote||${machineNonMember}||rp1` },
        'not-namespaced': { id: 'not-namespaced', name: 'Bad', kind: 'durable', projectId: 'p1' },
      } as never,
    });
    useGroupProjectStore.setState({
      projects: [{ id: 'gp1', name: 'Release Squad', description: '', instructions: '', createdAt: '', metadata: {} }],
      loaded: true,
    });
    useDispatcherStore.setState({ state: { config: { name: '  Navi  ' } } } as never);

    const { result } = renderHook(() => useActionNames());

    expect(result.current.projects).toEqual([
      { id: 'p1', name: 'Clubhouse' },
      { id: 'p2', name: 'docs' },
    ]);
    expect(result.current.agents).toEqual([
      { id: 'alpha', name: 'Alpha', projectId: 'p1', parentAgentId: 'zeta' },
      { id: 'quick1', name: 'Burst', projectId: 'p2', quick: true },
      { id: 'zeta', name: 'Zeta', projectId: 'p1', worktreePath: '/tmp/wt-zeta' },
      { id: `worker@${machineA}`, name: 'Worker on Studio Mac', projectId: `remote||${machineA}||rp1`, remote: true },
    ]);
    expect(result.current.names.agent('alpha')).toBe('Alpha');
    expect(result.current.names.agent(`worker@${machineA}`)).toBe('Worker on Studio Mac');
    expect(result.current.names.agent('missing')).toBeUndefined();
    expect(result.current.names.project('p1')).toBe('Clubhouse');
    expect(result.current.names.project('p2')).toBe('docs');
    expect(result.current.names.dispatcher?.()).toBe('Navi');
    expect(result.current.names.device?.(machineA)).toBe('Studio Mac');
    expect(result.current.names.device?.(machineA.toUpperCase())).toBe('Studio Mac');
    expect(result.current.names.device?.('unknown')).toBeUndefined();
    expect(result.current.names.groupProject?.('gp1')).toBe('Release Squad');
  });

  it('falls back to machine fingerprint when remote device has no alias and omits blank dispatcher name', () => {
    const machine = 'ee:'.repeat(15) + 'ee';
    useAnnexStore.setState({
      devices: [{ fingerprint: machine, alias: '', role: 'member', kind: 'desktop', state: 'connected' }] as never,
    });
    useRemoteProjectStore.setState({
      remoteAgents: {
        [`remote||${machine}||bot`]: { id: `remote||${machine}||bot`, name: 'Bot', kind: 'durable', projectId: `remote||${machine}||rp1` },
      } as never,
    });
    useDispatcherStore.setState({ state: { config: { name: '   ' } } } as never);

    const { result } = renderHook(() => useActionNames());
    expect(result.current.agents).toEqual([
      { id: `bot@${machine}`, name: `Bot on ${machine}`, projectId: `remote||${machine}||rp1`, remote: true },
    ]);
    expect(result.current.names.dispatcher?.()).toBeUndefined();
    expect(result.current.names.device?.(machine)).toBeUndefined();
  });

  it('uses remote host options inside RemoteActionsSurface instead of local stores', async () => {
    const host = `host-${crypto.randomUUID()}`;
    useAnnexClientStore.setState({
      satellites: [{ id: 'sat-1', fingerprint: host, alias: 'Remote Mac', state: 'connected', connectionGeneration: 1 }],
    } as never);
    useAgentStore.setState({
      agents: { local: { id: 'local', name: 'Local Agent', projectId: 'lp1', kind: 'durable', status: 'sleeping', color: 'teal' } },
    });
    const catalog: RemoteActionsCatalog = {
      actions: [],
      usage: [],
      context: {
        projects: [{ id: 'hp1', name: 'Host Project' }],
        agents: [{ id: 'ha1', name: 'Host Agent', projectId: 'hp1' }],
        devices: [{ fingerprint: 'fp-1', alias: 'Host Phone', role: 'member', kind: 'phone' }],
        groupProjects: [{ id: 'hgp1', name: 'Host Group' }],
        orchestrators: [],
        dispatcherName: 'Remote Navi',
      },
    };
    window.clubhouse.annexClient.actionsCatalog = vi.fn(async () => catalog);

    let captured!: ReturnType<typeof useActionNames>;
    function Probe(): null {
      useActionsList();
      captured = useActionNames();
      return null;
    }

    const wrapper = ({ children }: { children: ReactNode }) => (
      <RemoteActionsSurface host={host} label="Remote Mac">{children}</RemoteActionsSurface>
    );
    render(<Probe />, { wrapper });

    await waitFor(() => expect(captured.agents).toHaveLength(1));
    expect(captured.agents).toEqual([{ id: 'ha1', name: 'Host Agent', projectId: 'hp1' }]);
    expect(captured.projects).toEqual([{ id: 'hp1', name: 'Host Project' }]);
    expect(captured.names.agent('ha1')).toBe('Host Agent');
    expect(captured.names.agent('local')).toBeUndefined();
    expect(captured.names.project('hp1')).toBe('Host Project');
    expect(captured.names.groupProject?.('hgp1')).toBe('Host Group');
    expect(captured.names.device?.('fp-1')).toBe('Host Phone');
    expect(captured.names.dispatcher?.()).toBe('Remote Navi');
  });
});

describe('actionTitle', () => {
  const names: ActionNames = {
    agent: (id) => (id === 'lead' ? 'Release Lead' : undefined),
    project: (id) => (id === 'p1' ? 'Clubhouse' : undefined),
  };

  it('keeps names without a request ID unchanged', () => {
    expect(actionTitle({ name: 'Morning standup' }, names)).toBe('Morning standup');
  });

  it('strips one or more request IDs and surrounding separators', () => {
    expect(actionTitle({ name: 'Follow up · req_abc123' }, names)).toBe('Follow up');
    expect(actionTitle({ name: '[req_one] Check build (req_two_3)' }, names)).toBe('Check build');
  });

  it('falls back to the first step description when only a request ID or generic label remains', () => {
    expect(actionTitle({
      name: 'Request: req_12345',
      steps: [{ kind: 'wake', agentId: 'lead', prompt: 'Check status' }],
    }, names)).toBe('Wake Release Lead with a prompt');

    expect(actionTitle({
      name: 'Action req_999',
      steps: [{ kind: 'notify', text: 'Done' }],
    }, names)).toBe('Notify you');
  });

  it('falls back to Request follow-up when no meaningful name or steps exist', () => {
    expect(actionTitle({ name: 'req_only', steps: [] }, names)).toBe('Request follow-up');
    expect(actionTitle({ name: 'Action · req_only' }, names)).toBe('Request follow-up');
  });
});

describe('ownerLabel', () => {
  const names: ActionNames = {
    agent: (id) => (id === 'lead' ? 'Release Lead' : undefined),
    project: () => undefined,
    dispatcher: () => 'Navi',
    groupProject: (id) => (id === 'gp1' ? 'Core Team' : undefined),
  };

  it('formats every owner kind with resolved names and fallbacks', () => {
    expect(ownerLabel({ kind: 'user' }, names)).toBe('You');
    expect(ownerLabel({ kind: 'dispatcher' }, names)).toBe('Navi');
    expect(ownerLabel({ kind: 'dispatcher' }, { agent: () => undefined, project: () => undefined })).toBe('Dispatcher');
    expect(ownerLabel({ kind: 'agent', agentId: 'lead' }, names)).toBe('Release Lead');
    expect(ownerLabel({ kind: 'agent', agentId: 'gone' }, names)).toBe('An agent');
    expect(ownerLabel({ kind: 'group_project', groupProjectId: 'gp1' }, names)).toBe('Core Team');
    expect(ownerLabel({ kind: 'group_project', groupProjectId: 'missing' }, names)).toBe('A group project');
    expect(ownerLabel({ kind: 'app' }, names)).toBe('Clubhouse');
  });
});

describe('actionProjectId', () => {
  const agentProject = (id: string) => ({ lead: 'p1', worker: 'p2' }[id]);

  it('prefers the event trigger project or agent project', () => {
    expect(actionProjectId({
      trigger: { kind: 'event', event: 'git.commit', source: { kind: 'project', projectId: 'p-trig' } },
      steps: [{ kind: 'quick', projectId: 'p-step', prompt: 'run' }],
    }, agentProject)).toBe('p-trig');

    expect(actionProjectId({
      trigger: { kind: 'event', event: 'agent.slept', source: { kind: 'agent', agentId: 'lead' } },
      steps: [{ kind: 'quick', projectId: 'p-step', prompt: 'run' }],
    }, agentProject)).toBe('p1');

    // Unknown trigger agent returns undefined without falling back to steps.
    expect(actionProjectId({
      trigger: { kind: 'event', event: 'agent.slept', source: { kind: 'agent', agentId: 'unknown' } },
      steps: [{ kind: 'quick', projectId: 'p-step', prompt: 'run' }],
    }, agentProject)).toBeUndefined();
  });

  it('resolves from the first step that maps to a project', () => {
    const schedule = { kind: 'schedule' as const, preset: 'daily' as const, cron: '0 9 * * *', missed: 'skip' as const };

    expect(actionProjectId({
      trigger: schedule,
      steps: [{ kind: 'notify', text: 'hi' }, { kind: 'quick', projectId: 'p-quick', prompt: 'go' }],
    }, agentProject)).toBe('p-quick');

    expect(actionProjectId({
      trigger: schedule,
      steps: [{ kind: 'message', agentId: 'worker', text: 'hi' }],
    }, agentProject)).toBe('p2');

    expect(actionProjectId({
      trigger: schedule,
      steps: [
        { kind: 'failover_provider', target: { kind: 'dispatcher', role: 'both' }, fallbackProviders: ['codex-cli'], allowLossyHandoff: true },
        { kind: 'failover_provider', target: { kind: 'agent', agentId: 'lead' }, fallbackProviders: ['codex-cli'], allowLossyHandoff: true },
      ],
    }, agentProject)).toBe('p1');

    expect(actionProjectId({
      trigger: schedule,
      steps: [{ kind: 'notify', text: 'only notice' }],
    }, agentProject)).toBeUndefined();
  });
});

describe('openActionsSettings', () => {
  it('sets pending navigation payload, closes Dispatcher, and opens Settings > Actions', () => {
    useUIStore.setState({ explorerTab: 'agents', dispatcherOpen: true, settingsContext: 'p1', settingsSubPage: 'project' });

    openActionsSettings({ editId: 'a42' });

    expect(useActionsNav.getState().pending).toEqual({ editId: 'a42' });
    expect(useUIStore.getState()).toMatchObject({
      dispatcherOpen: false,
      explorerTab: 'settings',
      settingsContext: 'app',
      settingsSubPage: 'actions',
    });
  });

  it('leaves existing pending state intact when called with no argument', () => {
    useActionsNav.getState().setPending({ cardId: 'a9' });
    useUIStore.setState({ explorerTab: 'settings', dispatcherOpen: false, settingsSubPage: 'orchestrators' });

    openActionsSettings();

    expect(useActionsNav.getState().pending).toEqual({ cardId: 'a9' });
    expect(useUIStore.getState()).toMatchObject({
      explorerTab: 'settings',
      settingsContext: 'app',
      settingsSubPage: 'actions',
    });
  });
});
