import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import type { ChatEvent } from '../../../shared/chat';
import { foldChatEvents, useChatStore } from '../../stores/chatStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { DispatcherWorkRow } from '../../chrome/sidebar/DispatcherRow';
import { DispatcherHelperDebugView, DispatcherHelperView, DispatcherScribeDebugView, DispatcherWorkView } from './DispatcherWorkView';
import { useDispatcherHelpersStore } from './dispatcherHelpers';
import { fireEvent } from '@testing-library/react';
import { useDispatcherDebugStore } from './dispatcherDebug';
import { activeRunFailing, activeRunSince } from './work-conversation';
import { useDispatcherStore } from './dispatcherStore';
import { DISPATCHER_OFF } from '../../../shared/dispatcher-types';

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
  useDispatcherStore.setState({ state: null });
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

  it('shows truthful controller recovery status for pending, recovering, and failed phases (#5187)', () => {
    seed(resumedAfterFailure());
    const { rerender } = render(<DispatcherWorkView agentId="work" />);
    expect(screen.queryByTestId('dispatcher-work-recovery')).toBeNull();

    useDispatcherStore.setState({
      state: {
        ...DISPATCHER_OFF,
        enabled: true,
        agentId: 'work',
        controllerRecovery: {
          version: 1,
          phase: 'pending',
          trigger: 'no_progress',
          reason: 'unsafe_pending_approvals',
          updatedAt: 5_000,
          stalled: true,
          stalledSince: 4_000,
          blockedBy: {
            pendingApprovals: 2,
            pendingQuestions: 0,
            inFlightTools: 0,
            unknownOutcomes: 1,
            waitingRequests: 1,
            queuedMessages: 0,
            existingPreservedQueue: false,
          },
        },
      },
    });
    rerender(<DispatcherWorkView agentId="work" />);
    const pendingEl = screen.getByTestId('dispatcher-work-recovery');
    expect(pendingEl.getAttribute('data-phase')).toBe('pending');
    expect(pendingEl.getAttribute('data-stalled')).toBe('true');
    expect(pendingEl.getAttribute('role')).toBe('status');
    expect(pendingEl.textContent).toContain('Recovery pending');
    expect(pendingEl.textContent).toContain('2 pending approvals');
    expect(pendingEl.textContent).toContain('1 unknown outcome');
    expect(pendingEl.textContent).toContain('1 waiting request');

    useDispatcherStore.setState({
      state: {
        ...DISPATCHER_OFF,
        enabled: true,
        agentId: 'work',
        controllerRecovery: {
          version: 1,
          phase: 'recovering',
          trigger: 'self_request',
          reason: 'self_requested',
          attemptId: 'rec_1',
          updatedAt: 6_000,
        },
      },
    });
    rerender(<DispatcherWorkView agentId="work" />);
    const recoveringEl = screen.getByTestId('dispatcher-work-recovery');
    expect(recoveringEl.getAttribute('data-phase')).toBe('recovering');
    expect(recoveringEl.getAttribute('role')).toBe('status');
    expect(recoveringEl.textContent).toContain('Recovering controller');

    useDispatcherStore.setState({
      state: {
        ...DISPATCHER_OFF,
        enabled: true,
        agentId: 'work',
        controllerRecovery: {
          version: 1,
          phase: 'failed',
          trigger: 'no_progress',
          reason: 'unsafe_queued_messages',
          updatedAt: 7_000,
          nextRetryAt: 22_000,
          stalled: true,
          stalledSince: 4_000,
          blockedBy: {
            pendingApprovals: 0,
            pendingQuestions: 0,
            inFlightTools: 0,
            unknownOutcomes: 0,
            waitingRequests: 0,
            queuedMessages: 3,
            existingPreservedQueue: false,
          },
        },
      },
    });
    rerender(<DispatcherWorkView agentId="work" />);
    const failedEl = screen.getByTestId('dispatcher-work-recovery');
    expect(failedEl.getAttribute('data-phase')).toBe('failed');
    expect(failedEl.getAttribute('role')).toBe('alert');
    expect(failedEl.textContent).toContain('Recovery failed');
    expect(failedEl.textContent).toContain('3 queued messages');
    expect(failedEl.textContent).toContain('Next retry');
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

describe('Dispatcher debug helper and scribe stream views (#4757)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useDispatcherDebugStore.setState({ on: false, workOpen: false, debugTarget: null, helpers: [], scribes: [] });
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

  it('renders a scribe debug panel with brief, cursor, working notes, raw count, recent episodes, spend and read-only pass stream', async () => {
    useOrchestratorStore.setState({ allOrchestrators: [{ id: 'codex-cli', displayName: 'Codex' }] as never });
    vi.spyOn(window.clubhouse.dispatcher.inspector, 'scribeDetail').mockResolvedValue({
      scribe: {
        scribeId: 'watch-wave',
        title: 'Overnight watch',
        status: 'active',
        running: true,
        activeHelperAgentId: 'scribe_p2',
        latestHelperAgentId: 'scribe_p2',
        provider: 'codex-cli',
        model: 'gpt-5-mini',
        effort: 'low',
        expiresAt: '2099-12-06T12:00:00.000Z',
        createdAt: 1_000,
        updatedAt: 2_000,
        lastPass: 2,
        lastPassAt: 1_900,
        cursor: 42,
        brief: 'Watch active agents for stalls and repeated retries.',
        goals: ['Flag unanswered questions'],
        workingNotes: 'Agent a1 retried tests twice.',
        rawEventCount: 57,
        episodeCount: 2,
        openFindingsCount: 1,
        spend: { inputTokens: 1200, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: 350, reasoningTokens: null, turns: 2 },
      },
      recentEpisodes: [{
        id: 'ep_2',
        pass: 2,
        ts: 1_900,
        cursorFrom: 20,
        cursorTo: 42,
        summary: 'Observed two retries on agent a1.',
        observedCounts: { turns: 3 },
        openThreads: ['Watch next retry'],
        findingIds: ['f_1'],
        spend: { inputTokens: 600, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: 180, reasoningTokens: null, turns: 1 },
      }],
      passHelpers: [{
        agentId: 'scribe_p2',
        name: 'scribe-watch-wave-p2',
        pass: 2,
        status: 'running',
        createdAt: '2026-12-05T10:05:00.000Z',
        startedAt: 1_800,
      }],
    });
    const events: ChatEvent[] = [
      { agentId: 'scribe_p2', sessionId: 'ss2', seq: 1, ts: 1_800, type: 'session_started', data: { driver: 'codex_app_server', provider: 'codex-cli', cwd: '/tmp', resumed: false, nativeSessionId: 'scribe-native-9', capabilities } } as unknown as ChatEvent,
      { agentId: 'scribe_p2', sessionId: 'ss2', seq: 2, ts: 1_850, type: 'agent_message', turnId: 't1', data: { messageId: 'm1', text: 'Recorded episode 2.' } } as unknown as ChatEvent,
    ];
    useChatStore.setState({ agents: { scribe_p2: foldChatEvents(undefined, 'scribe_p2', events) }, loading: {}, partial: {}, loaded: { scribe_p2: true } });

    render(<DispatcherScribeDebugView scribeId="watch-wave" fallbackAgentId="scribe_p2" />);
    const view = screen.getByTestId('dispatcher-scribe-debug-view');
    await waitFor(() => expect(screen.getByTestId('scribe-debug-episode-ep_2')).toBeInTheDocument());

    expect(screen.getByRole('heading', { name: 'Overnight watch' })).toBeInTheDocument();
    expect(screen.getByTestId('dispatcher-scribe-debug-note').textContent).toBe('Debug view of a Dispatcher scribe. Read only.');
    expect(screen.getByTestId('scribe-debug-counts').textContent).toContain('Cursor 42');
    expect(screen.getByTestId('scribe-debug-counts').textContent).toContain('57 raw events');
    expect(screen.getByTestId('scribe-debug-counts').textContent).toContain('2 episodes');
    expect(screen.getByTestId('scribe-debug-spend').textContent).toContain('2 turns, 1,200 input, 350 output');
    expect(within(screen.getByTestId('scribe-debug-brief')).getByText('Watch active agents for stalls and repeated retries.')).toBeInTheDocument();
    expect(within(screen.getByTestId('scribe-debug-working-notes')).getByText('Agent a1 retried tests twice.')).toBeInTheDocument();
    expect(screen.getByTestId('scribe-debug-episode-ep_2').textContent).toContain('Observed two retries on agent a1.');
    expect(screen.getByTestId('dispatcher-work-native-id').textContent).toBe('scribe-native-9');
    expect(screen.getByText('Recorded episode 2.')).toBeInTheDocument();
    // Strictly read-only: no composer, inputs, or approval controls.
    expect(view.querySelector('textarea')).toBeNull();
    expect(view.querySelector('input')).toBeNull();
    expect(screen.queryByLabelText('Message')).toBeNull();
  });

  it('shows a read-only empty stream state when a scribe has not run any pass yet', async () => {
    vi.spyOn(window.clubhouse.dispatcher.inspector, 'scribeDetail').mockResolvedValue({
      scribe: {
        scribeId: 'fresh-scribe',
        title: 'Fresh scribe',
        status: 'active',
        running: false,
        activeHelperAgentId: null,
        latestHelperAgentId: null,
        provider: 'codex-cli',
        model: 'gpt-5-mini',
        effort: null,
        expiresAt: null,
        createdAt: 1_000,
        updatedAt: 1_000,
        lastPass: 0,
        lastPassAt: null,
        cursor: 0,
        brief: 'Wait for events.',
        goals: [],
        workingNotes: null,
        rawEventCount: 0,
        episodeCount: 0,
        openFindingsCount: 0,
        spend: { inputTokens: null, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: null, reasoningTokens: null, turns: 0 },
      },
      recentEpisodes: [],
      passHelpers: [],
    });

    render(<DispatcherScribeDebugView scribeId="fresh-scribe" fallbackAgentId={null} />);
    await waitFor(() => expect(screen.getByTestId('scribe-debug-spend').textContent).toContain('0 turns, tokens unknown'));
    expect(screen.getByTestId('scribe-debug-empty-stream').textContent).toBe('No scribe pass has run yet.');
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
});
