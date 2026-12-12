import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, within, act } from '@testing-library/react';
import { DispatcherDebugChildRows, DispatcherHelpersRows, DispatcherRow, DispatcherWorkRow, RemoteDispatcherRow } from './DispatcherRow';
import type { InspectorControllerHelper } from '../../../shared/dispatcher-inspector';
import type { DispatcherHelperSummary } from '../../../shared/helper-ownership';
import type { RemoteDispatcherPresence } from '../../../shared/dispatcher-presence';
import { useAgentStore } from '../../stores/agentStore';
import { useChatStore } from '../../stores/chatStore';
import { DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';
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
  const inspectorHelper: InspectorControllerHelper = {
    agentId: 'live', name: 'scribe-audit-p1', status: 'running', provider: 'codex-cli', model: 'gpt-5', effort: null,
    createdAt: '2026-12-08T00:00:00Z', startedAt: null,
  };

  it('keeps a live inspector-only generic helper visible once in debug and uses its existing selection callback', () => {
    const onSelect = vi.fn();
    const onSelectDebugHelper = vi.fn();
    const { rerender } = render(<DispatcherHelpersRows helpers={[]} debugHelpers={[inspectorHelper, inspectorHelper]}
      activeId="live" onSelect={onSelect} onSelectDebugHelper={onSelectDebugHelper} />);
    const row = screen.getByTestId('dispatcher-debug-helper-live');
    expect(screen.getAllByRole('treeitem')).toHaveLength(1);
    expect(row).toHaveTextContent('scribe-audit-p1');
    expect(row).toHaveAttribute('data-active', 'true');
    fireEvent.click(row);
    fireEvent.keyDown(within(row).getByRole('treeitem'), { key: 'Enter' });
    expect(onSelectDebugHelper).toHaveBeenCalledTimes(2);
    expect(onSelectDebugHelper).toHaveBeenLastCalledWith('live');
    expect(onSelect).not.toHaveBeenCalled();
    // Outside debug only normal summaries are supplied.
    rerender(<DispatcherHelpersRows helpers={[]} activeId="live" onSelect={onSelect} />);
    expect(screen.queryByTestId('dispatcher-helpers')).toBeNull();
  });

  it('hides disposed and historical inspector-only entries, even with a stale live status', () => {
    render(<DispatcherHelpersRows helpers={[]} debugHelpers={[
      { ...inspectorHelper, agentId: 'disposed', status: 'disposed' },
      { ...inspectorHelper, agentId: 'historical', status: 'sleeping', disposedAt: '2026-12-08T01:00:00Z' },
      { ...inspectorHelper, agentId: 'stale-live', disposedAt: '2026-12-08T01:00:00Z' },
    ]} activeId={null} onSelect={() => {}} />);
    expect(screen.queryByTestId('dispatcher-helpers')).toBeNull();
  });

  it('shows overlap once using the normal summary name, task, status and selection callback', () => {
    const onSelect = vi.fn();
    const onSelectDebugHelper = vi.fn();
    render(<DispatcherHelpersRows
      helpers={[{ agentId: 'live', name: 'Summary name', task: 'Review the changes', status: { state: 'asleep', since: null, taps: 0, pendingTaps: 0 } }]}
      debugHelpers={[inspectorHelper]}
      activeId="live" onSelect={onSelect} onSelectDebugHelper={onSelectDebugHelper}
    />);
    const row = screen.getByTestId('dispatcher-helper-live');
    expect(screen.getAllByRole('treeitem')).toHaveLength(1);
    expect(screen.queryByTestId('dispatcher-debug-helper-live')).toBeNull();
    expect(row).toHaveTextContent('Summary name');
    expect(row).toHaveTextContent('Review the changes');
    expect(row).toHaveTextContent('Asleep');
    expect(row).toHaveTextContent('gpt-5');
    fireEvent.click(row);
    expect(onSelect).toHaveBeenCalledWith('live');
    expect(onSelectDebugHelper).not.toHaveBeenCalled();
  });
  beforeEach(() => useChatStore.setState({ agents: {} } as never));

  it('labels the helper group without opening the controller conversation outside debug', () => {
    render(<DispatcherWorkRow agentId="coordinator" running={false} active={false} />);
    const heading = screen.getByRole('treeitem', { name: 'Dispatcher controller' });
    expect(heading).toHaveAttribute('aria-level', '2');
    expect(heading).toHaveAttribute('tabindex', '-1');
    expect(screen.getByRole('tree', { name: 'Dispatcher controller' })).not.toHaveTextContent('debug');
  });

  it('shows Sleeping when the controller is asleep, whatever the chat is doing', () => {
    render(<DispatcherWorkRow agentId="coordinator" running={false} active={false} onSelect={() => {}} />);
    expect(screen.getByRole('tree', { name: 'Dispatcher controller (debug)' })).toBeTruthy();
    expect(screen.getByRole('treeitem', { name: 'Dispatcher controller' })).toBeTruthy();
    expect(screen.getByTestId('dispatcher-work-row').querySelector('[data-dot]')?.getAttribute('data-dot')).toBe('sleeping');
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

describe('the Dispatcher row on this computer', () => {
  it('keeps the plain name on this computer', () => {
    render(<DispatcherRow agent={chat()} detailed={between} active={false} onSelect={() => {}} />);
    expect(screen.getByRole('treeitem', { name: 'Dispatcher' })).toBeTruthy();
  });
});

describe('the controller helper rows (helper ownership)', () => {
  const NOW = Date.parse('2026-12-07T10:00:00Z');
  const helper = (over: Partial<DispatcherHelperSummary> & { agentId: string }): DispatcherHelperSummary => ({
    name: over.agentId, task: null, status: { state: 'working', since: NOW, taps: 0, pendingTaps: 0 }, ...over,
  });

  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => { vi.useRealTimers(); });

  it('shows nothing without helpers', () => {
    const { container } = render(<DispatcherHelpersRows helpers={[]} activeId={null} onSelect={() => {}} />);
    expect(container.firstChild).toBeNull();
    render(<DispatcherDebugChildRows scribes={[]} activeTarget={null} onSelect={() => {}} />);
    expect(screen.queryByTestId('dispatcher-debug-children')).toBeNull();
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
    expect(screen.queryByTestId('dispatcher-helpers-row')).toBeNull();
    expect(within(screen.getByRole('tree', { name: 'Dispatcher controller helpers' })).getAllByRole('treeitem')).toHaveLength(3);
    const a = screen.getByTestId('dispatcher-helper-a');
    expect(within(a).getByTestId('dispatcher-helper-status')).toHaveTextContent('Waiting on a permission for 12 min, 1 tap waiting');
    expect(within(a).getByTestId('dispatcher-helper-task')).toHaveTextContent('Fix the flaky test');
    expect(within(screen.getByTestId('dispatcher-helper-b')).getByTestId('dispatcher-helper-status')).toHaveTextContent('Stuck for 3 h');
    expect(within(screen.getByTestId('dispatcher-helper-c')).getByTestId('dispatcher-helper-status')).toHaveTextContent('Idle');
    const b = screen.getByTestId('dispatcher-helper-b');
    expect(b).toHaveAttribute('data-active', 'true');
    expect(within(b).getByRole('treeitem')).toHaveAttribute('aria-selected', 'true');
    expect(within(a).getByRole('treeitem')).toHaveAttribute('aria-level', '3');
    fireEvent.click(a);
    expect(onSelect).toHaveBeenLastCalledWith('a');
    fireEvent.keyDown(within(b).getByRole('treeitem'), { key: 'Enter' });
    expect(onSelect).toHaveBeenLastCalledWith('b');
    fireEvent.keyDown(within(a).getByRole('treeitem'), { key: ' ' });
    expect(onSelect).toHaveBeenLastCalledWith('a');
    expect(onSelect).toHaveBeenCalledTimes(3);
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(within(a).getByTestId('dispatcher-helper-status')).toHaveTextContent('for 13 min');
  });
});
