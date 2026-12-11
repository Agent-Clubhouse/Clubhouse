import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { DispatcherDebugChildRows, DispatcherHelpersRows, DispatcherRow, DispatcherWorkRow, RemoteDispatcherRow } from './DispatcherRow';
import type { InspectorControllerHelper } from '../../../shared/dispatcher-inspector';
import { useDispatcherDebugStore } from '../../features/dispatcher/dispatcherDebug';
import { useDispatcherStore } from '../../features/dispatcher/dispatcherStore';
import type { DispatcherHelperSummary } from '../../../shared/helper-ownership';
import type { RemoteDispatcherPresence } from '../../../shared/dispatcher-presence';
import { useAgentStore } from '../../stores/agentStore';
import { useChatStore } from '../../stores/chatStore';
import { DISPATCHER_OFF, DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';
import type { Agent, AgentDetailedStatus } from '../../../shared/types';

/** The Dispatcher's chat agent, as the sidebar gets it. */
const chat = (over: Partial<Agent> = {}): Agent => ({
  id: 'chat', projectId: DISPATCHER_PROJECT_ID, name: 'Dispatcher', kind: 'durable', status: 'running', color: 'indigo', ...over,
} as Agent);

const between: AgentDetailedStatus = { state: 'idle', message: 'Idle', timestamp: 1 };

function dot(): string | null {
  return screen.getByTestId('dispatcher-row').querySelector('[data-dot]')?.getAttribute('data-dot') ?? null;
}

beforeEach(() => {
  useAgentStore.setState({ deleteDialogAgent: null, agentSettingsOpenFor: null, agentSpawnedAt: {} });
});

describe('the Dispatcher\'s row status (#3220)', () => {
  it('shows Working while a request is under way, though its chat is between turns', () => {
    render(<DispatcherRow agent={chat()} detailed={between} requestsUnderWay={1} active={false} onSelect={() => {}} />);
    expect(dot()).toBe('working');
    expect(screen.getAllByLabelText('Working').length).toBeGreaterThan(0);
  });

  it('shows Working while its chat sleeps and a request is under way', () => {
    render(<DispatcherRow agent={chat({ status: 'sleeping' })} requestsUnderWay={2} active={false} onSelect={() => {}} />);
    expect(dot()).toBe('working');
  });

  it('shows Idle with nothing under way, and Sleeping when its chat sleeps', () => {
    const { unmount } = render(<DispatcherRow agent={chat()} detailed={between} active={false} onSelect={() => {}} />);
    expect(dot()).toBe('idle');
    unmount();
    render(<DispatcherRow agent={chat({ status: 'sleeping' })} requestsUnderWay={0} active={false} onSelect={() => {}} />);
    expect(dot()).toBe('sleeping');
  });

  it('keeps Needs you over a request under way', () => {
    render(<DispatcherRow agent={chat()} detailed={{ state: 'needs_permission', message: 'Bash', timestamp: 1 }} requestsUnderWay={1} active={false} onSelect={() => {}} />);
    expect(dot()).toBe('needs');
  });
});

describe('the debug controller row (#3220)', () => {
  it('hides disposed helpers in sidebar and preview snapshots while keeping live helpers', () => {
    const live: InspectorControllerHelper = { agentId: 'live', name: 'Live helper', status: 'sleeping', provider: 'codex-cli', model: null, effort: null, createdAt: '2026-12-08T00:00:00Z', startedAt: null };
    const disposed = { ...live, agentId: 'disposed', name: 'Disposed helper', disposedAt: '2026-12-08T01:00:00Z' };
    const helpers = [live, disposed];
    render(<DispatcherDebugChildRows helpers={helpers} scribes={[]} activeTarget={null} onSelect={() => {}} />);
    expect(screen.getByTestId('dispatcher-debug-helper-live')).toBeTruthy();
    expect(screen.queryByTestId('dispatcher-debug-helper-disposed')).toBeNull();
    useDispatcherDebugStore.getState().setOn(true);
    useDispatcherDebugStore.getState().setHelpersAndScribes({ helpers, scribes: [] });
    expect(useDispatcherDebugStore.getState().helpers).toEqual([live]);
    expect(helpers).toHaveLength(2);
    useDispatcherDebugStore.getState().setOn(false);
  });
  beforeEach(() => {
    useChatStore.setState({ agents: {} } as never);
    useDispatcherStore.setState({ state: null });
  });

  it('shows Sleeping when the controller is asleep, whatever the chat is doing', () => {
    render(<DispatcherWorkRow agentId="coordinator" running={false} active={false} onSelect={() => {}} />);
    expect(screen.getByRole('tree', { name: 'Dispatcher controller (debug)' })).toBeTruthy();
    expect(screen.getByRole('treeitem', { name: 'Dispatcher controller' })).toBeTruthy();
    expect(screen.getByTestId('dispatcher-work-row').querySelector('[data-dot]')?.getAttribute('data-dot')).toBe('sleeping');
  });

  it('reflects pending, recovering, and failed controller recovery phases from dispatcherStore while preserving fallback when idle or mismatched (#5187)', () => {
    const workDot = () => screen.getByTestId('dispatcher-work-row').querySelector('[data-dot]')?.getAttribute('data-dot') ?? null;
    const { rerender } = render(<DispatcherWorkRow agentId="ctrl_1" running active={false} onSelect={() => {}} />);
    expect(workDot()).toBe('idle');
    expect(screen.getByTestId('dispatcher-work-row')).toHaveTextContent('debug');

    useDispatcherStore.setState({
      state: {
        ...DISPATCHER_OFF,
        enabled: true,
        agentId: 'ctrl_1',
        controllerRecovery: { version: 1, phase: 'pending', reason: 'unsafe_pending_approvals', updatedAt: 1_000 },
      },
    });
    rerender(<DispatcherWorkRow agentId="ctrl_1" running active={false} onSelect={() => {}} />);
    expect(workDot()).toBe('needs');
    expect(screen.getByTestId('dispatcher-work-row')).toHaveTextContent('recovery pending');

    useDispatcherStore.setState({
      state: {
        ...DISPATCHER_OFF,
        enabled: true,
        agentId: 'ctrl_1',
        controllerRecovery: { version: 1, phase: 'recovering', reason: 'self_requested', updatedAt: 2_000 },
      },
    });
    rerender(<DispatcherWorkRow agentId="ctrl_1" running active={false} onSelect={() => {}} />);
    expect(workDot()).toBe('working');
    expect(screen.getByTestId('dispatcher-work-row')).toHaveTextContent('recovering');

    useDispatcherStore.setState({
      state: {
        ...DISPATCHER_OFF,
        enabled: true,
        agentId: 'ctrl_1',
        controllerRecovery: { version: 1, phase: 'failed', reason: 'unsafe_no_durable_fence', updatedAt: 3_000 },
      },
    });
    rerender(<DispatcherWorkRow agentId="ctrl_1" running={false} active={false} onSelect={() => {}} />);
    expect(workDot()).toBe('error');
    expect(screen.getByTestId('dispatcher-work-row')).toHaveTextContent('recovery failed');

    // Mismatched agentId or idle phase keeps existing fallback intact.
    useDispatcherStore.setState({
      state: {
        ...DISPATCHER_OFF,
        enabled: true,
        agentId: 'other_ctrl',
        controllerRecovery: { version: 1, phase: 'failed', reason: 'recovery_failed', updatedAt: 4_000 },
      },
    });
    rerender(<DispatcherWorkRow agentId="ctrl_1" running active={false} onSelect={() => {}} />);
    expect(workDot()).toBe('idle');
    expect(screen.getByTestId('dispatcher-work-row')).toHaveTextContent('debug');

    useDispatcherStore.setState({ state: null });
  });
});

describe('the controller and remote rows\' avatars', () => {
  beforeEach(() => useChatStore.setState({ agents: {} } as never));
  const remote = (over: Partial<RemoteDispatcherPresence> = {}): RemoteDispatcherPresence => ({
    machineId: 'fp1', machineName: 'Mini', address: 'work@fp1', dispatcherName: 'Tael', label: 'Tael on Mini', state: 'online', link: { state: 'active' }, ...over,
  });

  it('shows the local controller with a letter avatar, not an empty circle', () => {
    render(<DispatcherWorkRow agentId="coordinator" running active={false} onSelect={() => {}} />);
    expect(screen.getByTestId('dispatcher-avatar-fallback')).toHaveTextContent('D');
  });

  it('draws a remote Dispatcher from its chat agent and icon', () => {
    render(<RemoteDispatcherRow remote={remote()} chat={chat({ id: 'remote||s1||chat', name: 'Tael', icon: 'x.png' })} iconUrl="data:image/png;base64,AAAA" active={false} showController={false} onSelect={() => {}} />);
    expect(screen.getByTestId('remote-dispatcher-avatar').querySelector('img')).toHaveAttribute('src', 'data:image/png;base64,AAAA');
  });

  it('falls back to the Dispatcher’s letter without a chat, and is still a target', () => {
    const onSelect = vi.fn();
    render(<RemoteDispatcherRow remote={remote({ dispatcherName: null, label: 'Dispatcher on Mini' })} active={false} showController={false} onSelect={onSelect} />);
    expect(screen.getByTestId('dispatcher-avatar-fallback')).toHaveTextContent('D');
    fireEvent.click(screen.getByRole('treeitem', { name: 'Dispatcher on Mini' }));
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('dims an offline Dispatcher and says so, with the controller one level under it only in Debug', () => {
    const { rerender } = render(<RemoteDispatcherRow remote={remote({ state: 'offline' })} active={false} showController={false} onSelect={() => {}} />);
    expect(screen.getByTestId('remote-dispatcher-row')).toHaveClass('opacity-60');
    expect(screen.getByTestId('remote-dispatcher-row')).toHaveTextContent('offline');
    expect(screen.queryByTestId('remote-dispatcher-controller')).toBeNull();
    rerender(<RemoteDispatcherRow remote={remote({ state: 'offline' })} active={false} showController onSelect={() => {}} />);
    const owner = screen.getByRole('treeitem', { name: 'Tael on Mini' });
    const controller = within(screen.getByTestId('remote-dispatcher-controller')).getByRole('treeitem');
    expect(owner).toHaveAttribute('aria-level', '1');
    expect(controller).toHaveAttribute('aria-level', '2');
    expect(controller.style.paddingLeft).toBe('28px');
  });
});

describe('the Dispatcher row on another computer (#3607)', () => {
  it('is named with the full alias and offline state, though the label is short', () => {
    render(<DispatcherRow agent={chat()} detailed={between} active={false} onSelect={() => {}} machine="Studio-Mac-Pr…" machineName="Studio-Mac-Pro-Upstairs-2" offline />);
    expect(screen.getByRole('treeitem', { name: 'Dispatcher on Studio-Mac-Pro-Upstairs-2, offline' })).toBeTruthy();
    expect(screen.getByTestId('agent-row-machine').textContent).toBe('Studio-Mac-Pr…');
  });

  it('keeps the plain name on this computer', () => {
    render(<DispatcherRow agent={chat()} detailed={between} active={false} onSelect={() => {}} />);
    expect(screen.getByRole('treeitem', { name: 'Dispatcher' })).toBeTruthy();
  });
});

describe('the Helpers row (helper ownership)', () => {
  const NOW = Date.parse('2026-12-07T10:00:00Z');
  const helper = (over: Partial<DispatcherHelperSummary> & { agentId: string }): DispatcherHelperSummary => ({
    name: over.agentId, task: null, status: { state: 'working', since: NOW, taps: 0, pendingTaps: 0 }, ...over,
  });

  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => { vi.useRealTimers(); });

  it('shows nothing without helpers', () => {
    const { container } = render(<DispatcherHelpersRows helpers={[]} activeId={null} onSelect={() => {}} />);
    expect(container.firstChild).toBeNull();
  });

  it('lists each helper with its task, state and time in it, and waiting taps; a click opens it', () => {
    const onSelect = vi.fn();
    render(<DispatcherHelpersRows
      helpers={[
        helper({ agentId: 'a', name: 'Fixer', task: 'Fix the flaky test', status: { state: 'waiting_permission', since: NOW - 12 * 60_000, taps: 2, pendingTaps: 1 } }),
        helper({ agentId: 'b', name: 'Writer', status: { state: 'stuck', since: NOW - 3 * 3_600_000, taps: 0, pendingTaps: 0 } }),
        helper({ agentId: 'c', name: 'Idle one', status: { state: 'idle', since: null, taps: 0, pendingTaps: 0 } }),
      ]}
      activeId="b"
      onSelect={onSelect}
    />);
    expect(within(screen.getByTestId('dispatcher-helpers-row')).getByRole('treeitem')).toHaveAttribute('aria-label', 'Helpers, 3, 2 waiting');
    const a = screen.getByTestId('dispatcher-helper-a');
    expect(within(a).getByTestId('dispatcher-helper-status')).toHaveTextContent('Waiting on a permission for 12 min, 1 tap waiting');
    expect(within(a).getByTestId('dispatcher-helper-task')).toHaveTextContent('Fix the flaky test');
    expect(within(screen.getByTestId('dispatcher-helper-b')).getByTestId('dispatcher-helper-status')).toHaveTextContent('Stuck for 3 h');
    expect(within(screen.getByTestId('dispatcher-helper-c')).getByTestId('dispatcher-helper-status')).toHaveTextContent('Idle');
    expect(screen.getByTestId('dispatcher-helper-b')).toHaveAttribute('data-active', 'true');
    fireEvent.click(a);
    expect(onSelect).toHaveBeenCalledWith('a');
  });
});
