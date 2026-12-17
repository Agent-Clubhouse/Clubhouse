import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRuntime, ChatEvent, RestartNoticeSnapshot } from '../../../shared/chat';
import { startDispatcherFresh } from './dispatcher-clear-chat';
import { REPEATED_TURN_FAILURES } from '../agent-runtime/stale-session';
import { _resetDispatcherWorkHealthForTesting, _whenRecoveredForTesting, checkDispatcherWorkHealth,
  noteWorkChatEvent, WORK_BUSY_HINT_MS, WORK_SILENT_HINT_MS, type WorkHealthDeps } from './dispatcher-work-health';
import { RestartDeclined } from './dispatcher-restart-agent';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../agent-runtime', () => ({ getAgentRuntime: vi.fn() }));
vi.mock('../helper-activity', () => ({ hasActiveHelpers: () => false }));
vi.mock('./dispatcher-clear-chat', () => ({ startDispatcherFresh: vi.fn() }));
vi.mock('./dispatcher-service', () => ({ getDispatcherAgentId: () => 'work', getDispatcherChatAgentId: () => 'chat', dispatcherDisplayName: () => 'Navi' }));

function harness() {
  const snapshot: RestartNoticeSnapshot = { turnLive: true, lastRealProgressAt: Date.now(), toolOrHelperRunning: false, personVisibleRequestWaiting: false, messagesWaiting: 0 };
  const pending = { hasTurnId: false, pendingTurnsCount: 0, pendingDispatch: false, draining: false };
  const requests = { pendingPermissionIds: [] as string[], pendingQuestionIds: [] as string[] };
  const order: string[] = [];
  let live = true;
  let native = 'native';
  const rt = { getSessionId: () => 's', isRunning: () => live, getNativeSessionId: () => native,
    getRestartNoticeSnapshot: () => snapshot, getPendingWorkDiagnostic: () => pending, getPendingSnapshot: () => requests,
    freezeQueueForStop: vi.fn(() => { order.push('freeze'); return { release: () => order.push('release') }; }) } as unknown as AgentRuntime;
  const startFresh = vi.fn(async () => { order.push('restart'); }), tell = vi.fn();
  const deps: WorkHealthDeps = { workAgentId: () => 'work', runtimeOf: () => rt, startFresh, tell, name: () => 'Navi', hasHelpers: () => false };
  const emit = (type: ChatEvent['type'], data: unknown) => noteWorkChatEvent({ v: 2, agentId: 'work', sessionId: 's', ts: Date.now(), seq: 1, type, data } as ChatEvent, deps);
  const poll = (elapsed: number) => { vi.setSystemTime(Date.now() + elapsed); checkDispatcherWorkHealth(deps); };
  const fail = (code = 'protocol_error', stopReason = 'error') => { emit('turn_started', {}); emit('error', { code }); emit('turn_ended', { stopReason }); };
  emit('session_started', { resumed: false }); emit('user_message', { messageId: 'input' });
  return { snapshot, pending, requests, rt, deps, startFresh, tell, order, emit, poll, fail, live: (value: boolean) => { live = value; }, native: (value: string) => { native = value; } };
}
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_800_000_000_000); _resetDispatcherWorkHealthForTesting(); });
afterEach(() => { _resetDispatcherWorkHealthForTesting(); vi.useRealTimers(); });

describe('passive progress notices', () => {
  it.each([true, false])('suggests Restart after 15 silent minutes for turnLive=%s, without restarting', liveTurn => {
    const h = harness(); h.snapshot.turnLive = liveTurn; h.snapshot.messagesWaiting = liveTurn ? 0 : 2;
    h.poll(WORK_SILENT_HINT_MS - 1); expect(h.tell).not.toHaveBeenCalled();
    h.poll(1); h.poll(WORK_SILENT_HINT_MS);
    expect(h.tell).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'dispatcher_work_silent', message: "Navi hasn't shown any progress for 15 minutes. If it seems stuck, press Restart. Your chat is kept." }));
    expect(h.startFresh).not.toHaveBeenCalled();
  });
  it.each(['tool', 'helper'])('waits 60 minutes for a running %s', kind => {
    const h = harness(); h.snapshot.turnLive = false; h.snapshot.messagesWaiting = 0; h.snapshot.toolOrHelperRunning = kind === 'tool'; h.deps.hasHelpers = () => kind === 'helper';
    h.poll(WORK_SILENT_HINT_MS); expect(h.tell).not.toHaveBeenCalled();
    h.poll(WORK_BUSY_HINT_MS - WORK_SILENT_HINT_MS);
    expect(h.tell).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('60 minutes') }));
  });
  it('hides only while a live person-visible request waits and ignores unrelated ledger/provider state', () => {
    const h = harness(); h.snapshot.personVisibleRequestWaiting = true;
    h.poll(WORK_BUSY_HINT_MS); expect(h.tell).not.toHaveBeenCalled();
    h.snapshot.personVisibleRequestWaiting = false;
    h.requests.pendingQuestionIds.push('routed-to-another-agent');
    h.emit('notice', { code: 'quota_wait' }); h.emit('error', { code: 'rate_limited', willRetry: true });
    h.poll(0); expect(h.tell).toHaveBeenCalledWith(expect.objectContaining({ code: 'dispatcher_work_silent' }));
  });
  it('settles on real progress and permits another silence within the same turn', () => {
    const h = harness(); h.poll(WORK_SILENT_HINT_MS);
    h.snapshot.lastRealProgressAt = Date.now() + 1; vi.setSystemTime(Date.now() + 1);
    h.emit('agent_thought_chunk', { text: 'Working' });
    expect(h.tell).toHaveBeenLastCalledWith(expect.objectContaining({ code: 'dispatcher_work_progress_resumed' }));
    h.poll(WORK_SILENT_HINT_MS);
    expect(h.tell.mock.calls.filter(([notice]) => notice.code === 'dispatcher_work_silent')).toHaveLength(2);
  });
  it('does not call process exit, telemetry, input or provider limits progress', () => {
    const h = harness(); h.poll(WORK_SILENT_HINT_MS);
    for (const [type, data] of [['usage', {}], ['user_message', {}], ['notice', { code: 'api_retry' }], ['session_state', { state: 'error' }]] as const) h.emit(type, data);
    expect(h.tell).toHaveBeenCalledTimes(1);
    h.emit('session_ended', { reason: 'error' });
    expect(h.tell).toHaveBeenLastCalledWith(expect.objectContaining({ code: 'dispatcher_work_silence_ended' }));
    expect(h.tell.mock.calls.some(([notice]) => notice.code === 'dispatcher_work_progress_resumed')).toBe(false);
  });
  it('never restarts on a stall or process loss and ignores old requests when no live work remains', () => {
    const h = harness(); h.snapshot.turnLive = false; h.snapshot.messagesWaiting = 0;
    h.poll(WORK_BUSY_HINT_MS * 48); h.live(false); h.emit('session_ended', { reason: 'error', processExitConfirmed: true }); h.poll(WORK_BUSY_HINT_MS);
    expect(h.startFresh).not.toHaveBeenCalled(); expect(h.tell).not.toHaveBeenCalled();
  });
});

describe('three failed turns', () => {
  it('freezes a queued message before starting recovery and releases after it', async () => {
    const h = harness(); h.snapshot.turnLive = false; h.snapshot.messagesWaiting = 1;
    for (let i = 0; i < REPEATED_TURN_FAILURES; i++) h.fail();
    expect(h.order.slice(0, 2)).toEqual(['freeze', 'restart']);
    await _whenRecoveredForTesting(); expect(h.order).toEqual(['freeze', 'restart', 'release']);
  });
  it.each(['turn', 'accepted', 'permission', 'question'])('releases the freeze when the runtime declines for a new %s', async kind => {
    const h = harness(); h.snapshot.turnLive = kind === 'turn';
    h.pending.pendingTurnsCount = kind === 'accepted' ? 1 : 0;
    if (kind === 'permission') h.requests.pendingPermissionIds.push('p');
    if (kind === 'question') h.requests.pendingQuestionIds.push('q');
    h.startFresh.mockRejectedValueOnce(new RestartDeclined('New work or an answer is pending'));
    for (let i = 0; i < REPEATED_TURN_FAILURES; i++) h.fail();
    await _whenRecoveredForTesting();
    expect(h.startFresh).toHaveBeenCalledOnce(); expect(h.order).toEqual(['freeze', 'release']); expect(h.tell).not.toHaveBeenCalled();
  });
  it('releases its own freeze if the runtime declines after asynchronous preparation', async () => {
    const h = harness(); h.snapshot.turnLive = false;
    h.startFresh.mockRejectedValueOnce(new RestartDeclined('New work arrived'));
    for (let i = 0; i < REPEATED_TURN_FAILURES; i++) h.fail();
    await _whenRecoveredForTesting(); expect(h.order.at(-1)).toBe('release'); expect(h.tell).not.toHaveBeenCalled();
  });
  it.each(['rate_limited', 'service_unavailable', 'rpc_timeout'])('keeps main exclusions for %s', async code => {
    const h = harness(); h.snapshot.turnLive = false;
    for (let i = 0; i < REPEATED_TURN_FAILURES + 1; i++) h.fail(code);
    await _whenRecoveredForTesting(); expect(h.startFresh).not.toHaveBeenCalled();
  });
  it('resets failures after success or a new native conversation', async () => {
    const h = harness(); h.snapshot.turnLive = false;
    h.fail(); h.fail(); h.emit('turn_ended', { stopReason: 'end_turn' }); h.fail(); h.fail();
    h.native('another'); h.fail(); h.fail();
    await _whenRecoveredForTesting(); expect(h.startFresh).not.toHaveBeenCalled();
  });
});

let seq = 0;
function ev(type: ChatEvent['type'], data: unknown, agentId = 'work'): ChatEvent {
  return { agentId, sessionId: 's', seq: ++seq, ts: seq, type, data } as ChatEvent;
}

let native = 'bad-native';
const startFresh = vi.fn(async () => undefined);
const deps: WorkHealthDeps = { nativeSessionId: () => native, startFresh };

/** One turn: started, an optional error, then ended. */
function turn(stopReason: string, error?: { code: string; willRetry?: boolean }, agentId = 'work'): void {
  noteWorkChatEvent(ev('turn_started', { trigger: 'immediate' }, agentId), deps);
  if (error) noteWorkChatEvent(ev('error', { code: error.code, message: 'failed', fatal: false, willRetry: error.willRetry }, agentId), deps);
  noteWorkChatEvent(ev('turn_ended', { stopReason }, agentId), deps);
}

beforeEach(() => {
  _resetDispatcherWorkHealthForTesting();
  vi.clearAllMocks();
  native = 'bad-native';
});

describe('Dispatcher controller health (#3240)', () => {
  it('does not quarantine empty responses and resets preceding failures on their normal turn end (#3284)', () => {
    for (let i = 0; i < REPEATED_TURN_FAILURES + 1; i++) {
      turn('error', { code: 'protocol_error' });
      noteWorkChatEvent(ev('turn_started', { trigger: 'prompt' }), deps);
      noteWorkChatEvent(ev('notice', { level: 'info', code: 'empty_response', message: 'No response' }), deps);
      noteWorkChatEvent(ev('turn_ended', { stopReason: 'end_turn' }), deps);
    }
    for (let i = 0; i < REPEATED_TURN_FAILURES + 1; i++) turn('error', { code: 'empty_response' });
    expect(startFresh).not.toHaveBeenCalled();
  });

  it('starts the controller fresh once its conversation fails every turn', async () => {
    for (let i = 0; i < REPEATED_TURN_FAILURES - 1; i++) turn('error', { code: 'protocol_error' });
    expect(startFresh).not.toHaveBeenCalled();
    turn('error', { code: 'protocol_error' });
    expect(startFresh).toHaveBeenCalledTimes(1);
    await _whenRecoveredForTesting();
  });

  it('uses the real Start fresh, for the controller only, saying it was repeated failures', async () => {
    for (let i = 0; i < REPEATED_TURN_FAILURES; i++) {
      noteWorkChatEvent(ev('turn_ended', { stopReason: 'error' }), { nativeSessionId: () => native });
    }
    await _whenRecoveredForTesting();
    expect(startDispatcherFresh).toHaveBeenCalledWith('work', {}, 'repeated_failures');
  });

  it('a turn that ends well resets the count', () => {
    turn('error', { code: 'protocol_error' });
    turn('error', { code: 'protocol_error' });
    turn('end_turn');
    turn('error', { code: 'protocol_error' });
    turn('error', { code: 'protocol_error' });
    expect(startFresh).not.toHaveBeenCalled();
  });

  it('never counts errors a fresh session would hit too, a provider outage or a missing model included', () => {
    for (let i = 0; i < REPEATED_TURN_FAILURES + 1; i++) turn('error', { code: 'service_unavailable' });
    for (let i = 0; i < REPEATED_TURN_FAILURES + 1; i++) turn('error', { code: 'model_not_found' });
    for (let i = 0; i < REPEATED_TURN_FAILURES + 2; i++) {
      turn('error', { code: ['auth_required', 'account_issue', 'rate_limited', 'rpc_timeout', 'service_unavailable', 'model_not_found'][i % 6] });
      turn('error', { code: 'protocol_error', willRetry: true });
    }
    expect(startFresh).not.toHaveBeenCalled();
  });

  it('counts per native session: a new one starts from zero', () => {
    turn('error', { code: 'protocol_error' });
    turn('error', { code: 'protocol_error' });
    native = 'fresh-native';
    turn('error', { code: 'protocol_error' });
    expect(startFresh).not.toHaveBeenCalled();
  });

  it('ignores every other agent, the visible chat included', () => {
    for (let i = 0; i < REPEATED_TURN_FAILURES + 1; i++) turn('error', { code: 'protocol_error' }, 'chat');
    expect(startFresh).not.toHaveBeenCalled();
  });

  it('starts fresh once while a fresh start is under way', async () => {
    let finish!: () => void;
    startFresh.mockImplementationOnce(() => new Promise<undefined>((resolve) => { finish = () => resolve(undefined); }));
    for (let i = 0; i < REPEATED_TURN_FAILURES * 2; i++) turn('error', { code: 'protocol_error' });
    expect(startFresh).toHaveBeenCalledTimes(1);
    finish();
    await _whenRecoveredForTesting();
  });
});
