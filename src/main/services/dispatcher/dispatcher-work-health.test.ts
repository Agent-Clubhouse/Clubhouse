import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRuntime, ChatEvent, RestartNoticeSnapshot, RuntimePendingSnapshot } from '../../../shared/chat';
import { startDispatcherFresh } from './dispatcher-clear-chat';
import { REPEATED_TURN_FAILURES } from '../agent-runtime/stale-session';
import { _resetDispatcherWorkHealthForTesting, _whenRecoveredForTesting, canRollQuietWorkConversation, checkDispatcherWorkHealth,
  noteWorkChatEvent, WORK_BUSY_HINT_MS, WORK_EXIT_SETTLE_MS, WORK_SILENT_HINT_MS, WORK_STALL_MS, type WorkHealthDeps } from './dispatcher-work-health';
import { RestartDeclined } from './dispatcher-restart-agent';
import { dispatcherNeedsRestart, holdDispatcherUntilRestart } from '../clubhouse-mcp/tools/dispatcher-delivery-hold';
import { holdQueuedRequestsForRecovery } from './dispatcher-requests';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../agent-runtime', () => ({ getAgentRuntime: vi.fn(() => undefined) }));
vi.mock('../helper-activity', () => ({ hasActiveHelpers: () => false }));
vi.mock('./dispatcher-requests', () => ({ getRequests: () => [], holdQueuedRequestsForRecovery: vi.fn() }));
vi.mock('./dispatcher-recovery-budget', () => ({ dispatcherRecoveryBudget: { reserve: vi.fn(async () => true), release: vi.fn(async () => {}), blocked: () => false } }));
vi.mock('./dispatcher-clear-chat', () => ({ startDispatcherFresh: vi.fn(async () => ({ work: 'now' })) }));
vi.mock('./dispatcher-service', () => ({ getDispatcherAgentId: () => 'work', getDispatcherChatAgentId: () => 'chat', dispatcherDisplayName: () => 'Navi', isDispatcherEnabled: () => true }));

const event = (type: ChatEvent['type'], data: unknown, agentId = 'work') => ({ v: 2, agentId, sessionId: 's', seq: 1, ts: Date.now(), type, data } as ChatEvent);

function harness(opts: { withNoticeSnapshot?: boolean; resumed?: boolean } = {}) {
  const noticeSnapshot: RestartNoticeSnapshot = { turnLive: true, lastRealProgressAt: Date.now(), toolOrHelperRunning: false, personVisibleRequestWaiting: false, messagesWaiting: 0 };
  const diagnostic = { hasTurnId: false, pendingTurnsCount: 0, pendingDispatch: false, draining: false };
  const requests: RuntimePendingSnapshot = { pendingPermissionIds: [], pendingQuestionIds: [], queuedMessages: [], hasActiveTurn: false, inFlightToolCount: 0 };
  const order: string[] = [];
  const setRecoveryHold = vi.fn();
  let live = true;
  let pendingWork = true;
  let native = 'native';
  const rt = {
    kind: 'chat',
    getState: () => 'idle',
    getSessionId: () => 's',
    isRunning: () => live,
    hasPendingWork: () => pendingWork,
    getNativeSessionId: () => native,
    getPendingWorkDiagnostic: () => diagnostic,
    getPendingSnapshot: () => requests,
    setRecoveryHold,
    freezeQueueForStop: vi.fn(() => { order.push('freeze'); return { release: () => order.push('release') }; }),
    ...(opts.withNoticeSnapshot !== false ? { getRestartNoticeSnapshot: () => noticeSnapshot } : {}),
  } as unknown as AgentRuntime;
  const startFresh = vi.fn(async () => { order.push('restart'); });
  const tell = vi.fn();
  const reserveRestart = vi.fn(async () => true);
  const releaseRestart = vi.fn(async () => {});
  const deps: WorkHealthDeps = {
    workAgentId: () => 'work', runtimeOf: () => rt, nativeSessionId: () => native,
    startFresh, tell, reserveRestart, releaseRestart, budgetBlocked: () => false,
    name: () => 'Navi', hasHelpers: () => false, hasWaitingWork: () => false, workAllowed: () => true,
  };
  const emit = (type: ChatEvent['type'], data: unknown) => noteWorkChatEvent(event(type, data), deps);
  const poll = async (elapsed: number) => { vi.setSystemTime(Date.now() + elapsed); checkDispatcherWorkHealth(deps); await _whenRecoveredForTesting(); };
  const fail = (code = 'protocol_error', stopReason = 'error') => { emit('turn_started', {}); emit('error', { code }); emit('turn_ended', { stopReason }); };
  emit('session_started', { resumed: opts.resumed ?? false });
  emit('user_message', { messageId: 'input', delivery: 'queued' });
  return {
    snapshot: noticeSnapshot, pending: diagnostic, requests, rt, deps, startFresh, tell, reserveRestart, releaseRestart, setRecoveryHold,
    order, emit, poll, fail,
    live: (value: boolean) => { live = value; },
    pendingWork: (value: boolean) => { pendingWork = value; },
    native: (value: string) => { native = value; },
  };
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_800_000_000_000); _resetDispatcherWorkHealthForTesting(); vi.clearAllMocks(); });
afterEach(() => { _resetDispatcherWorkHealthForTesting(); vi.useRealTimers(); });

describe('passive progress notices', () => {
  it('suggests Restart after 15 silent minutes for a live turn, without restarting', async () => {
    const h = harness(); h.snapshot.turnLive = true; h.snapshot.messagesWaiting = 0;
    await h.poll(WORK_SILENT_HINT_MS - 1); expect(h.tell).not.toHaveBeenCalled();
    await h.poll(1); await h.poll(WORK_SILENT_HINT_MS);
    expect(h.tell).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'dispatcher_work_silent', message: "Navi hasn't shown any progress for 15 minutes. If it seems stuck, press Restart. Your chat is kept." }));
    expect(h.startFresh).not.toHaveBeenCalled();
  });

  it('suggests Restart after 15 silent minutes when waiting input has possible background work, without restarting', async () => {
    const h = harness({ resumed: true }); h.snapshot.turnLive = false; h.snapshot.messagesWaiting = 2;
    await h.poll(WORK_SILENT_HINT_MS - 1); expect(h.tell).not.toHaveBeenCalled();
    await h.poll(1); await h.poll(WORK_SILENT_HINT_MS);
    expect(h.tell).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'dispatcher_work_silent', message: "Navi hasn't shown any progress for 15 minutes. If it seems stuck, press Restart. Your chat is kept." }));
    expect(h.startFresh).not.toHaveBeenCalled();
  });

  it.each(['tool', 'helper'])('waits 60 minutes for a running %s', async kind => {
    const h = harness({ resumed: true }); h.snapshot.turnLive = false; h.snapshot.messagesWaiting = 0; h.snapshot.toolOrHelperRunning = kind === 'tool'; h.deps.hasHelpers = () => kind === 'helper';
    await h.poll(WORK_SILENT_HINT_MS); expect(h.tell).not.toHaveBeenCalled();
    await h.poll(WORK_BUSY_HINT_MS - WORK_SILENT_HINT_MS);
    expect(h.tell).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('60 minutes') }));
    expect(h.startFresh).not.toHaveBeenCalled();
  });

  it('hides only while a live person-visible request waits and ignores unrelated ledger/provider state', async () => {
    const h = harness(); h.snapshot.personVisibleRequestWaiting = true;
    await h.poll(WORK_BUSY_HINT_MS); expect(h.tell).not.toHaveBeenCalled();
    h.snapshot.personVisibleRequestWaiting = false;
    h.requests.pendingQuestionIds.push('routed-to-another-agent');
    h.emit('notice', { code: 'quota_wait' }); h.emit('error', { code: 'rate_limited', willRetry: true });
    await h.poll(0); expect(h.tell).toHaveBeenCalledWith(expect.objectContaining({ code: 'dispatcher_work_silent' }));
    expect(h.startFresh).not.toHaveBeenCalled();
  });

  it('settles on real progress and permits another silence within the same turn', async () => {
    const h = harness(); await h.poll(WORK_SILENT_HINT_MS);
    h.snapshot.lastRealProgressAt = Date.now() + 1; vi.setSystemTime(Date.now() + 1);
    h.emit('agent_thought_chunk', { text: 'Working' });
    expect(h.tell).toHaveBeenLastCalledWith(expect.objectContaining({ code: 'dispatcher_work_progress_resumed' }));
    await h.poll(WORK_SILENT_HINT_MS);
    expect(h.tell.mock.calls.filter(([notice]) => notice.code === 'dispatcher_work_silent')).toHaveLength(2);
  });

  it('does not call process exit, telemetry, input or provider limits progress', async () => {
    const h = harness(); await h.poll(WORK_SILENT_HINT_MS);
    for (const [type, data] of [['usage', {}], ['user_message', {}], ['notice', { code: 'api_retry' }], ['session_state', { state: 'error' }]] as const) h.emit(type, data);
    expect(h.tell).toHaveBeenCalledTimes(1);
    h.emit('session_ended', { reason: 'error' });
    expect(h.tell).toHaveBeenLastCalledWith(expect.objectContaining({ code: 'dispatcher_work_silence_ended' }));
    expect(h.tell.mock.calls.some(([notice]) => notice.code === 'dispatcher_work_progress_resumed')).toBe(false);
  });

  it('ignores old requests when no live work remains even after process exit', async () => {
    const h = harness(); h.emit('turn_ended', { stopReason: 'end_turn' }); h.pendingWork(false);
    h.snapshot.turnLive = false; h.snapshot.messagesWaiting = 0;
    await h.poll(WORK_BUSY_HINT_MS * 48); h.live(false);
    h.emit('session_ended', { reason: 'error', processExitConfirmed: true });
    await h.poll(WORK_BUSY_HINT_MS);
    expect(h.startFresh).not.toHaveBeenCalled(); expect(h.tell).not.toHaveBeenCalled();
  });
});

describe('work progress recovery (Stage 2)', () => {
  it('recovers accepted work with no acknowledgment or turn after five minutes, once', async () => {
    const h = harness({ withNoticeSnapshot: false });
    await h.poll(WORK_STALL_MS - 1); expect(h.startFresh).not.toHaveBeenCalled();
    await h.poll(1); expect(h.startFresh).toHaveBeenCalledTimes(1);
    await h.poll(1); expect(h.startFresh).toHaveBeenCalledTimes(1);
    expect(h.reserveRestart).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['permission_request', { requestId: 'approval' }],
    ['question', { requestId: 'question' }],
    ['tool_call', { toolCallId: 'long-tool', kind: 'execute', status: 'in_progress' }],
    ['subagent', { subagentId: 'child', status: 'running' }],
    ['notice', { code: 'compaction_in_progress' }],
    ['notice', { code: 'quota_wait' }],
    ['notice', { code: 'api_retry' }],
    ['error', { code: 'rate_limited', willRetry: true }],
    ['error', { code: 'service_unavailable' }],
    ['session_ended', { reason: 'idle_timeout' }],
    ['session_ended', { reason: 'stopped' }],
  ] as const)('does not restart automatically for %s %j', async (type, data) => {
    const h = harness({ withNoticeSnapshot: false }); h.emit(type, data);
    await h.poll(WORK_SILENT_HINT_MS * 3);
    expect(h.startFresh).not.toHaveBeenCalled(); expect(h.tell).not.toHaveBeenCalled();
    expect(h.reserveRestart).not.toHaveBeenCalled();
  });

  it('blocks automatic recovery for background helpers and for approvals present only in the runtime snapshot', async () => {
    const h = harness({ withNoticeSnapshot: false }); h.deps.hasHelpers = () => true;
    await h.poll(WORK_SILENT_HINT_MS); expect(h.startFresh).not.toHaveBeenCalled(); expect(h.tell).not.toHaveBeenCalled();
    h.deps.hasHelpers = () => false; h.requests.pendingPermissionIds.push('snapshot-only');
    await h.poll(WORK_SILENT_HINT_MS); expect(h.startFresh).not.toHaveBeenCalled(); expect(h.tell).not.toHaveBeenCalled();
  });

  it('does not infer background work is over merely because its launching tool completed', async () => {
    const h = harness({ withNoticeSnapshot: false }); h.emit('tool_call', { toolCallId: 'background-launch', kind: 'execute', status: 'completed' });
    await h.poll(WORK_STALL_MS); expect(h.startFresh).not.toHaveBeenCalled();
    expect(canRollQuietWorkConversation()).toBe(false);
  });

  it('keeps long streaming and thinking responses alive on every observed chunk', async () => {
    const h = harness({ withNoticeSnapshot: false }); h.emit('turn_started', { trigger: 'prompt' }); h.requests.hasActiveTurn = true;
    for (let i = 0; i < 20; i++) { await h.poll(WORK_STALL_MS - 1); h.emit(i % 2 ? 'agent_thought_chunk' : 'agent_message_chunk', { messageId: 'm', text: 'progress' }); }
    expect(h.startFresh).not.toHaveBeenCalled(); expect(h.tell).not.toHaveBeenCalled();
  });

  it('withdraws a silent hint when a permission arrives', async () => {
    const h = harness({ withNoticeSnapshot: false }); h.emit('turn_started', {}); h.requests.hasActiveTurn = true;
    await h.poll(WORK_SILENT_HINT_MS); h.emit('permission_request', { requestId: 'approval' });
    await h.poll(WORK_SILENT_HINT_MS);
    expect(h.tell.mock.calls.map(([n]) => n.code)).toEqual(['dispatcher_work_silent', 'dispatcher_work_progress_resumed']);
    expect(h.startFresh).not.toHaveBeenCalled();
  });

  it.each(['process_exit', 'error'] as const)('recovers work still owed after observed %s without replaying it', async (reason) => {
    const h = harness({ withNoticeSnapshot: false }); h.emit('turn_started', {}); h.emit('session_ended', { reason, processExitConfirmed: true });
    await h.poll(WORK_EXIT_SETTLE_MS - 1); expect(h.startFresh).not.toHaveBeenCalled();
    await h.poll(1); expect(h.startFresh).toHaveBeenCalledTimes(1);
    expect(h.reserveRestart).toHaveBeenCalledTimes(1);
  });

  it('asks for Restart after an unconfirmed connection loss and never infers exit from an exit code alone', async () => {
    const h = harness({ withNoticeSnapshot: false }); h.emit('turn_started', {}); h.emit('session_ended', { reason: 'error', exitCode: 1 });
    h.deps.runtimeOf = () => undefined;
    await h.poll(WORK_EXIT_SETTLE_MS);
    expect(h.startFresh).not.toHaveBeenCalled(); expect(h.reserveRestart).not.toHaveBeenCalled();
    expect(h.tell).toHaveBeenCalledWith(expect.objectContaining({ code: 'dispatcher_restart_needed', message: expect.stringContaining('could not confirm exit') }));
  });

  it('recovers confirmed process loss even after the runtime has unregistered', async () => {
    const h = harness({ withNoticeSnapshot: false }); h.emit('turn_started', {}); h.emit('session_ended', { reason: 'process_exit', processExitConfirmed: true });
    h.deps.runtimeOf = () => undefined;
    await h.poll(WORK_EXIT_SETTLE_MS);
    expect(h.startFresh).toHaveBeenCalledTimes(1);
  });

  it('holds queued work and asks for Restart when the saved budget is spent', async () => {
    const h = harness({ withNoticeSnapshot: false }); h.deps.budgetBlocked = () => true;
    await h.poll(WORK_STALL_MS); await h.poll(WORK_STALL_MS);
    expect(h.startFresh).not.toHaveBeenCalled(); expect(h.setRecoveryHold).toHaveBeenCalledWith(true);
    expect(h.tell).toHaveBeenCalledTimes(1);
    expect(h.tell).toHaveBeenCalledWith(expect.objectContaining({ code: 'dispatcher_restart_needed', message: expect.stringContaining('may be lost if you quit') }));
  });

  it('rechecks a new approval after saving the automatic restart reservation', async () => {
    const h = harness({ withNoticeSnapshot: false }); h.reserveRestart.mockImplementationOnce(async () => { h.requests.pendingQuestionIds.push('arrived-during-save'); return true; });
    await h.poll(WORK_STALL_MS); expect(h.startFresh).not.toHaveBeenCalled();
    expect(h.releaseRestart).toHaveBeenCalledTimes(1);
  });

  it('refunds recovery budget and does not loop every 30s when RestartDeclined aborts stalled recovery', async () => {
    const h = harness({ withNoticeSnapshot: false });
    h.startFresh.mockRejectedValueOnce(new RestartDeclined('New work arrived'));
    await h.poll(WORK_STALL_MS);
    expect(h.startFresh).toHaveBeenCalledTimes(1);
    expect(h.reserveRestart).toHaveBeenCalledTimes(1);
    expect(h.releaseRestart).toHaveBeenCalledTimes(1);
    expect(dispatcherNeedsRestart('work')).toBe(false);
    // Repeated 30s polls within the new 5-minute window must not re-fire.
    await h.poll(30_000);
    await h.poll(30_000);
    await h.poll(WORK_STALL_MS - 60_001);
    expect(h.startFresh).toHaveBeenCalledTimes(1);
    expect(h.reserveRestart).toHaveBeenCalledTimes(1);
  });

  it('always holds admissions and blocks automatic retries on failure even when the chat notice was already recorded', async () => {
    const h = harness({ withNoticeSnapshot: false });
    h.startFresh.mockRejectedValueOnce(Object.assign(new Error('Restart failed'), { dispatcherRestartNoticeRecorded: true }));
    await h.poll(WORK_STALL_MS);
    expect(h.setRecoveryHold).toHaveBeenCalledWith(true);
    expect(dispatcherNeedsRestart('work')).toBe(true);
    expect(holdQueuedRequestsForRecovery).toHaveBeenCalled();
    expect(h.tell).not.toHaveBeenCalled();
    // Subsequent polls and repeated turn failures never auto-retry while Restart is needed.
    await h.poll(WORK_STALL_MS * 2);
    for (let i = 0; i < REPEATED_TURN_FAILURES; i++) h.fail();
    await _whenRecoveredForTesting();
    expect(h.startFresh).toHaveBeenCalledTimes(1);
    expect(h.reserveRestart).toHaveBeenCalledTimes(1);
  });

  it('blocks automatic recovery whenever manual Restart hold is already latched', async () => {
    const h = harness({ withNoticeSnapshot: false });
    holdDispatcherUntilRestart('work');
    await h.poll(WORK_STALL_MS * 2);
    expect(h.startFresh).not.toHaveBeenCalled();
    expect(h.reserveRestart).not.toHaveBeenCalled();
  });

  it('folds session_started and restored queue events from the replacement session while recovery is finishing', async () => {
    const h = harness({ withNoticeSnapshot: false });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    h.startFresh.mockImplementationOnce(async () => {
      // Newly spawned replacement session starts fresh and receives restored queued input before recover() settles.
      noteWorkChatEvent({ v: 2, agentId: 'work', sessionId: 'replacement', seq: 1, ts: Date.now(), type: 'session_started', data: { resumed: false } } as ChatEvent, { ...h.deps, runtimeOf: () => undefined });
      noteWorkChatEvent({ v: 2, agentId: 'work', sessionId: 'replacement', seq: 2, ts: Date.now(), type: 'user_message', data: { messageId: 'restored', delivery: 'queued' } } as ChatEvent, { ...h.deps, runtimeOf: () => undefined });
      await gate;
    });
    vi.setSystemTime(Date.now() + WORK_STALL_MS);
    checkDispatcherWorkHealth(h.deps);
    await Promise.resolve(); await Promise.resolve();
    release();
    await _whenRecoveredForTesting();
    // Replacement session kept resumed=false (possibleBackground=false) and did not clobber its accepted queued input.
    expect(canRollQuietWorkConversation()).toBe(true);
    h.pendingWork(false);
    await h.poll(WORK_STALL_MS);
    expect(h.startFresh).toHaveBeenCalledTimes(2);
  });

  it('does not prematurely latch exitUnconfirmed on fatal error or session_state error before session_ended arrives', async () => {
    const h = harness({ withNoticeSnapshot: false });
    h.emit('error', { code: 'protocol_error', message: 'boom', fatal: true });
    h.emit('session_state', { state: 'error' });
    await h.poll(WORK_EXIT_SETTLE_MS * 2);
    expect(h.startFresh).not.toHaveBeenCalled();
    expect(h.tell).not.toHaveBeenCalled();
    expect(dispatcherNeedsRestart('work')).toBe(false);
    // Once session_ended confirms process exit, automatic recovery proceeds normally.
    h.emit('session_ended', { reason: 'process_exit', processExitConfirmed: true });
    h.deps.runtimeOf = () => undefined;
    await h.poll(WORK_EXIT_SETTLE_MS);
    expect(h.startFresh).toHaveBeenCalledTimes(1);
  });

  it('does not mistake an app-generated waiting notice for provider progress', async () => {
    const h = harness({ withNoticeSnapshot: false });
    vi.setSystemTime(Date.now() + WORK_STALL_MS - 1);
    h.emit('notice', { code: 'messages_waiting', message: 'Still waiting' });
    await h.poll(1);
    expect(h.startFresh).toHaveBeenCalledTimes(1);
  });

  it('does nothing when nothing is queued or under way', async () => {
    const h = harness({ withNoticeSnapshot: false }); h.emit('turn_ended', { stopReason: 'end_turn' }); h.pendingWork(false);
    await h.poll(WORK_SILENT_HINT_MS); expect(h.startFresh).not.toHaveBeenCalled(); expect(h.tell).not.toHaveBeenCalled();
  });
});

describe('three failed turns', () => {
  it('freezes a queued message synchronously before reserving budget and restarting, and releases after it', async () => {
    const h = harness(); h.snapshot.turnLive = false; h.snapshot.messagesWaiting = 1;
    for (let i = 0; i < REPEATED_TURN_FAILURES; i++) h.fail();
    expect(h.order).toEqual(['freeze']);
    await _whenRecoveredForTesting();
    expect(h.order).toEqual(['freeze', 'restart', 'release']);
    expect(h.reserveRestart).toHaveBeenCalledTimes(1);
  });

  it.each(['turn', 'accepted'])('releases the freeze when the runtime declines for a new %s', async kind => {
    const h = harness(); h.snapshot.turnLive = kind === 'turn';
    h.pending.pendingTurnsCount = kind === 'accepted' ? 1 : 0;
    h.startFresh.mockRejectedValueOnce(new RestartDeclined('New work or an answer is pending'));
    for (let i = 0; i < REPEATED_TURN_FAILURES; i++) h.fail();
    await _whenRecoveredForTesting();
    expect(h.startFresh).toHaveBeenCalledOnce(); expect(h.order).toEqual(['freeze', 'release']); expect(h.tell).not.toHaveBeenCalled();
  });

  it.each(['permission', 'question'])('does not spend recovery budget or restart when a %s is already pending', async kind => {
    const h = harness(); h.snapshot.turnLive = false;
    if (kind === 'permission') h.requests.pendingPermissionIds.push('p');
    if (kind === 'question') h.requests.pendingQuestionIds.push('q');
    for (let i = 0; i < REPEATED_TURN_FAILURES; i++) h.fail();
    await _whenRecoveredForTesting();
    expect(h.startFresh).not.toHaveBeenCalled(); expect(h.reserveRestart).not.toHaveBeenCalled(); expect(h.tell).not.toHaveBeenCalled();
  });

  it('releases its own freeze if the runtime declines after asynchronous preparation', async () => {
    const h = harness(); h.snapshot.turnLive = false;
    h.startFresh.mockRejectedValueOnce(new RestartDeclined('New work arrived'));
    for (let i = 0; i < REPEATED_TURN_FAILURES; i++) h.fail();
    await _whenRecoveredForTesting(); expect(h.order[h.order.length - 1]).toBe('release'); expect(h.tell).not.toHaveBeenCalled();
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

describe('Dispatcher controller health (#3240)', () => {
  beforeEach(() => { native = 'bad-native'; });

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
    await _whenRecoveredForTesting();
    expect(startFresh).toHaveBeenCalledTimes(1);
  });

  it('uses the real Start fresh, for the controller only, saying it was repeated failures', async () => {
    for (let i = 0; i < REPEATED_TURN_FAILURES; i++) {
      noteWorkChatEvent(ev('turn_ended', { stopReason: 'error' }), { nativeSessionId: () => native });
    }
    await _whenRecoveredForTesting();
    expect(startDispatcherFresh).toHaveBeenCalledWith('work', { recoverStoppedWork: false }, 'repeated_failures');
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

  it('reserves and starts only one automatic recovery while a prior attempt is still running', async () => {
    let finish!: () => void;
    const reserveRestart = vi.fn(async () => true);
    const localStartFresh = vi.fn(() => new Promise<undefined>((resolve) => { finish = () => resolve(undefined); }));
    const localDeps: WorkHealthDeps = { nativeSessionId: () => native, startFresh: localStartFresh, reserveRestart };
    for (let i = 0; i < REPEATED_TURN_FAILURES * 2; i++) {
      noteWorkChatEvent(ev('turn_started', { trigger: 'immediate' }), localDeps);
      noteWorkChatEvent(ev('error', { code: 'protocol_error', message: 'failed', fatal: false }), localDeps);
      noteWorkChatEvent(ev('turn_ended', { stopReason: 'error' }), localDeps);
    }
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(localStartFresh).toHaveBeenCalledTimes(1);
    expect(reserveRestart).toHaveBeenCalledTimes(1);
    finish();
    await _whenRecoveredForTesting();
  });
});
