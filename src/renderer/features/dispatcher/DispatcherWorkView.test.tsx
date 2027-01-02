import { Profiler } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import type { ChatEvent } from '../../../shared/chat';
import { foldChatEvents, useChatStore } from '../../stores/chatStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { DispatcherWorkRow } from '../../chrome/sidebar/DispatcherRow';
import { DispatcherHelperDebugView, DispatcherHelperView, DispatcherWorkView } from './DispatcherWorkView';
import { useDispatcherHelpersStore } from './dispatcherHelpers';
import { fireEvent } from '@testing-library/react';
import { useDispatcherDebugStore } from './dispatcherDebug';
import { activeRunFailing, activeRunSince } from './work-conversation';

const capabilities = { usage: 'none' };
let seq = 0;
function ev(sessionId: string, ts: number, type: string, data: unknown, turnId?: string): ChatEvent {
  return { agentId: 'work', sessionId, seq: ++seq, ts, type, data, ...(turnId && { turnId }) } as unknown as ChatEvent;
}
const started = (sessionId: string, ts: number, resumed: boolean, nativeSessionId: string) =>
  ev(sessionId, ts, 'session_started', { driver: 'claude_agent_sdk', provider: 'claude-code', cwd: 'work', resumed, nativeSessionId, capabilities });

/** An earlier run that failed and ended, then a resumed run that is active and healthy. */
function resumedAfterFailure(): ChatEvent[] {
  return [
    started('s1', 1_000, false, 'old-native'),
    ev('s1', 1_050, 'turn_started', { trigger: 'immediate' }, 't1'),
    ev('s1', 1_100, 'error', { code: 'protocol_error', message: 'Request failed', fatal: false }, 't1'),
    ev('s1', 1_200, 'turn_ended', { stopReason: 'error' }, 't1'),
    ev('s1', 1_300, 'session_ended', { reason: 'idle_timeout' }),
    started('s1', 2_000, true, 'old-native'),
    ev('s1', 2_050, 'turn_started', { trigger: 'immediate' }, 't2'),
    ev('s1', 2_100, 'agent_message', { messageId: 'a1', text: 'Checked the agents.' }, 't2'),
    ev('s1', 2_200, 'turn_ended', { stopReason: 'end_turn' }, 't2'),
  ];
}

function seed(events: ChatEvent[]): void {
  useChatStore.setState({ agents: { work: foldChatEvents(undefined, 'work', events) }, loading: {}, partial: {}, loaded: { work: true } });
}

beforeEach(() => {
  seq = 0;
  useChatStore.setState({ agents: {}, loading: {}, partial: {}, loaded: {} });
});

describe('Dispatcher controller view boundaries (#3242)', () => {
  it('marks each run active or ended, and an ended run\'s error as history with its time', () => {
    seed([...resumedAfterFailure(), ev('s1', 2_250, 'session_info', { title: 'Early hand-off auto-title' })]);
    render(<DispatcherWorkView agentId="work" />);
    const boundaries = screen.getAllByTestId('chat-run-boundary');
    expect(boundaries.map((b) => b.getAttribute('data-active'))).toEqual(['false', 'true']);
    expect(boundaries[0].textContent).toMatch(/^Started .*, ended /);
    expect(boundaries[1].textContent).toMatch(/^Resumed .*, active$/);
    const error = screen.getByTestId('chat-error');
    expect(error.getAttribute('data-earlier')).toBe('true');
    expect(error.getAttribute('role')).toBeNull();
    expect(screen.getByTestId('chat-error-time').textContent).toContain('From a run that has ended.');
    const conversation = screen.getByTestId('dispatcher-work-conversation');
    expect(conversation.getAttribute('data-active')).toBe('true');
    expect(screen.getByTestId('dispatcher-work-native-id').textContent).toBe('old-native');
    expect(screen.getByRole('heading', { name: 'Dispatcher controller' })).toBeInTheDocument();
    expect(screen.queryByText('Early hand-off auto-title')).not.toBeInTheDocument();
    expect(conversation.textContent).toMatch(/started .*, active\.$/);
  });

  it('shows a current error as current', () => {
    seed([
      started('s1', 1_000, false, 'n1'),
      ev('s1', 1_050, 'turn_started', { trigger: 'immediate' }, 't1'),
      ev('s1', 1_100, 'error', { code: 'protocol_error', message: 'Request failed', fatal: false }, 't1'),
      ev('s1', 1_200, 'turn_ended', { stopReason: 'error' }, 't1'),
    ]);
    render(<DispatcherWorkView agentId="work" />);
    const error = screen.getByTestId('chat-error');
    expect(error.getAttribute('data-earlier')).toBe('false');
    expect(error.getAttribute('role')).toBe('alert');
  });

  it('calls the conversation ended once it sleeps', () => {
    seed([...resumedAfterFailure(), ev('s1', 3_000, 'session_ended', { reason: 'idle_timeout' })]);
    render(<DispatcherWorkView agentId="work" />);
    expect(screen.getByTestId('dispatcher-work-conversation').getAttribute('data-active')).toBe('false');
    expect(screen.getAllByTestId('chat-run-boundary').every((b) => b.getAttribute('data-active') === 'false')).toBe(true);
  });

  it('after a fresh start, shows the new conversation, its id and a started fresh event, without the old errors', () => {
    seed([
      ...resumedAfterFailure(),
      started('s2', 5_000, false, 'new-native'),
      ev('s2', 5_001, 'notice', { level: 'warn', code: 'started_fresh', message: 'Started fresh. The previous controller session failed every turn, so Clubhouse stopped resuming it.' }),
    ]);
    render(<DispatcherWorkView agentId="work" />);
    expect(screen.getByTestId('dispatcher-work-native-id').textContent).toBe('new-native');
    expect(screen.getByTestId('dispatcher-work-started-fresh').textContent).toMatch(/^Started fresh /);
    expect(screen.getByText(/failed every turn, so Clubhouse stopped resuming it/)).toBeTruthy();
    expect(screen.queryByTestId('chat-error')).toBeNull();
  });
});

describe('Dispatcher controller health (#3242)', () => {
  it('comes from the active run only', () => {
    const recovered = foldChatEvents(undefined, 'work', resumedAfterFailure());
    expect(activeRunSince(recovered)).toBe(2_000);
    expect(activeRunFailing(recovered)).toBe(false);

    seq = 0;
    const failingNow = foldChatEvents(undefined, 'work', [
      ...resumedAfterFailure(),
      ev('s1', 2_300, 'turn_started', { trigger: 'immediate' }, 't3'),
      ev('s1', 2_400, 'turn_ended', { stopReason: 'error' }, 't3'),
    ]);
    expect(activeRunFailing(failingNow)).toBe(true);

    seq = 0;
    const endedAfterFailing = foldChatEvents(undefined, 'work', [
      started('s1', 1_000, false, 'n1'),
      ev('s1', 1_200, 'turn_ended', { stopReason: 'error' }, 't1'),
      ev('s1', 1_300, 'session_ended', { reason: 'idle_timeout' }),
    ]);
    expect(activeRunSince(endedAfterFailing)).toBeNull();
    expect(activeRunFailing(endedAfterFailing)).toBe(false);
  });

  it('the controller row shows an error only while the active run is failing', () => {
    seed(resumedAfterFailure());
    const { rerender } = render(<DispatcherWorkRow agentId="work" running active={false} onSelect={() => {}} />);
    expect(screen.getByRole('img').getAttribute('data-dot')).toBe('idle');
    seq = 100;
    seed([
      ...resumedAfterFailure(),
      ev('s1', 2_300, 'turn_started', { trigger: 'immediate' }, 't3'),
      ev('s1', 2_400, 'turn_ended', { stopReason: 'error' }, 't3'),
    ]);
    rerender(<DispatcherWorkRow agentId="work" running active={false} onSelect={() => {}} />);
    expect(screen.getByRole('img').getAttribute('data-dot')).toBe('error');
  });
});

describe('Dispatcher debug helper stream view (#4757)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useDispatcherDebugStore.setState({ on: false, workOpen: false, debugTarget: null, helpers: [] });
  });

  it('renders a controller helper stream read-only with tool calls, thoughts, run boundaries and native session ID, and no composer or controls', () => {
    useOrchestratorStore.setState({ allOrchestrators: [{ id: 'claude-code', displayName: 'Claude Code' }] as never });
    useDispatcherDebugStore.setState({
      on: true,
      helpers: [{
        agentId: 'ctrl_h1',
        name: 'ci-triage',
        status: 'running',
        provider: 'claude-code',
        model: 'sonnet',
        effort: 'high',
        targetProjectPath: '/repos/app',
        createdAt: '2026-12-05T10:00:00.000Z',
        startedAt: 1_000,
      }],
    });
    const events: ChatEvent[] = [
      { agentId: 'ctrl_h1', sessionId: 'hs1', seq: 1, ts: 1_000, type: 'session_started', data: { driver: 'claude_agent_sdk', provider: 'claude-code', cwd: '/tmp', resumed: false, nativeSessionId: 'helper-native-42', capabilities } } as unknown as ChatEvent,
      { agentId: 'ctrl_h1', sessionId: 'hs1', seq: 2, ts: 1_050, type: 'turn_started', turnId: 't1', data: { trigger: 'immediate' } } as unknown as ChatEvent,
      { agentId: 'ctrl_h1', sessionId: 'hs1', seq: 3, ts: 1_100, type: 'thought', turnId: 't1', data: { thoughtId: 'th1', text: 'Checking failing CI logs.' } } as unknown as ChatEvent,
      { agentId: 'ctrl_h1', sessionId: 'hs1', seq: 4, ts: 1_150, type: 'tool_call', turnId: 't1', data: { toolCallId: 'tc1', name: 'Read', status: 'completed', input: { path: 'ci.log' } } } as unknown as ChatEvent,
      { agentId: 'ctrl_h1', sessionId: 'hs1', seq: 5, ts: 1_200, type: 'agent_message', turnId: 't1', data: { messageId: 'm1', text: 'Found flaky timeout.' } } as unknown as ChatEvent,
      { agentId: 'ctrl_h1', sessionId: 'hs1', seq: 6, ts: 1_250, type: 'turn_ended', turnId: 't1', data: { stopReason: 'end_turn' } } as unknown as ChatEvent,
    ];
    useChatStore.setState({ agents: { ctrl_h1: foldChatEvents(undefined, 'ctrl_h1', events) }, loading: {}, partial: {}, loaded: { ctrl_h1: true } });

    render(<DispatcherHelperDebugView agentId="ctrl_h1" />);
    const view = screen.getByTestId('dispatcher-helper-debug-view');
    expect(view.getAttribute('data-agent-id')).toBe('ctrl_h1');
    expect(screen.getByRole('heading', { name: 'ci-triage' })).toBeInTheDocument();
    expect(screen.getByTestId('dispatcher-helper-debug-note').textContent).toBe('Debug view of a Dispatcher controller helper. Read only.');
    expect(screen.getByTestId('dispatcher-helper-debug-meta').textContent).toContain('Claude Code · sonnet · high');
    expect(screen.getByTestId('dispatcher-work-native-id').textContent).toBe('helper-native-42');
    expect(screen.getByTestId('chat-run-boundary')).toBeInTheDocument();
    expect(screen.getByText('Found flaky timeout.')).toBeInTheDocument();
    // Strictly read-only: no composer, inputs, or approval controls.
    expect(view.querySelector('textarea')).toBeNull();
    expect(view.querySelector('input')).toBeNull();
    expect(screen.queryByLabelText('Message')).toBeNull();
  });
});

describe('a controller helper opened from the Helpers row (helper ownership)', () => {
  function helperEvents(): ChatEvent[] {
    const hev = (ts: number, type: string, data: unknown, turnId?: string) => ({ ...ev('h', ts, type, data, turnId), agentId: 'h1' }) as ChatEvent;
    return [
      { ...started('h', 1_000, false, 'n1'), agentId: 'h1' } as ChatEvent,
      hev(1_050, 'turn_started', { trigger: 'immediate' }, 't1'),
      hev(1_100, 'permission_request', {
        requestId: 'p1', title: 'Run npm test', toolName: 'Bash',
        options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }, { optionId: 'deny', kind: 'reject_once', label: 'Deny' }],
      }, 't1'),
    ];
  }

  it('shows its state and task, and its permission prompt waits for a person\'s click', async () => {
    const respond = vi.fn(async () => {});
    useChatStore.setState({
      agents: { h1: foldChatEvents(undefined, 'h1', helperEvents()) }, loading: {}, partial: {}, loaded: { h1: true },
      respondPermission: respond,
    } as never);
    useDispatcherHelpersStore.setState({ helpers: [{ agentId: 'h1', name: 'Fixer', task: 'Fix the flaky test', status: { state: 'waiting_permission', since: null, taps: 0, pendingTaps: 0 } }] });
    render(<DispatcherHelperView agentId="h1" />);
    expect(screen.getByRole('heading', { name: 'Fixer' })).toBeInTheDocument();
    expect(screen.getByTestId('dispatcher-helper-view-status')).toHaveTextContent('Waiting on a permission');
    expect(screen.getByTestId('dispatcher-helper-view-task')).toHaveTextContent('Fix the flaky test');
    const card = screen.getByTestId('dispatcher-helper-permission');
    // Nothing answers it on its own.
    await act(async () => {});
    expect(respond).not.toHaveBeenCalled();
    fireEvent.click(within(card).getByRole('button', { name: /Allow/ }));
    await waitFor(() => expect(respond).toHaveBeenCalledWith('h1', 'p1', 'allow', undefined));
  });

  it('skips re-renders when unrelated dispatcher helpers update', () => {
    const h1 = { agentId: 'h1', name: 'Fixer', task: 'Fix test', status: { state: 'working' as const, since: null, taps: 0, pendingTaps: 0 } };
    useChatStore.setState({ agents: { h1: foldChatEvents(undefined, 'h1', helperEvents()) }, loading: {}, partial: {}, loaded: { h1: true } });
    useDispatcherHelpersStore.setState({ helpers: [h1] });

    let renders = 0;
    render(
      <Profiler id="helper-view" onRender={() => { renders += 1; }}>
        <DispatcherHelperView agentId="h1" />
      </Profiler>,
    );
    renders = 0;

    act(() => {
      useDispatcherHelpersStore.setState({
        helpers: [h1, { agentId: 'h2', name: 'Other', task: 'Other task', status: { state: 'working', since: null, taps: 0, pendingTaps: 0 } }],
      });
    });
    expect(renders).toBe(0);
  });
});
