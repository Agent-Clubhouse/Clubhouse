/**
 * The answer is bound to one request on one call: anything about either that
 * changes between the read-back and the answer refuses it, and the answer is
 * only ever that prompt's own allow_once. The receipt records the attempt,
 * the outcome and whether the operation ran, with no request contents.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatEvent, PermissionOption } from '../../shared/chat';
import type { PendingPermissionRequest } from './agent-runtime/chat-runtime';

const state = vi.hoisted(() => ({
  requests: [] as PendingPermissionRequest[],
  respond: vi.fn(),
  listeners: new Set<(event: ChatEvent) => void>(),
  flags: { voiceDispatcher: true, voiceSpokenApprovals: true } as Record<string, boolean>,
  appLog: vi.fn(),
}));
vi.mock('./log-service', () => ({ appLog: state.appLog }));
vi.mock('./experimental-settings', () => ({ getSettings: () => ({ ...state.flags }), isGraduatedFeatureOn: (key: string) => key === 'voiceDispatcher' }));
vi.mock('./voice/voice-credentials', () => ({ isVoiceEnabled: () => true, resolveVoiceKey: () => null }));
vi.mock('./agent-runtime/chat-event-bus', () => ({
  onChatEvent: (fn: (event: ChatEvent) => void) => { state.listeners.add(fn); return () => { state.listeners.delete(fn); }; },
}));
vi.mock('./agent-runtime/chat-runtime', () => ({ ChatAgentRuntime: class {
  agentId = 'requester';
  listPendingPermissions() { return state.requests; }
  respondPermission = state.respond;
} }));
vi.mock('./agent-runtime', async () => {
  const { ChatAgentRuntime } = await import('./agent-runtime/chat-runtime');
  const runtime = new ChatAgentRuntime({} as never);
  return { listChatRuntimes: () => [runtime], getAgentRuntime: (id: string) => (id === 'requester' ? runtime : undefined) };
});
vi.mock('./app-event-sources', () => ({ knownAgent: (id: string) => (id === 'requester' ? { name: 'Piper', projectPath: '/repo' } : undefined) }));
vi.mock('./dispatcher/dispatcher-service', () => ({
  dispatcherDisplayName: () => 'Juniper', getDispatcherAgentId: () => 'controller', getDispatcherChatAgentId: () => 'chat',
}));

import { _resetVoiceApprovalCallsForTesting, approveByVoice, listVoiceApprovals, openVoiceApprovalCall } from './voice-approval-gate';

const ALLOW_ONCE: PermissionOption = { optionId: 'allow', kind: 'allow_once', label: 'Allow' };
const ALLOW_ALWAYS: PermissionOption = { optionId: 'always', kind: 'allow_always', label: "Allow and don't ask again" };
const DENY: PermissionOption = { optionId: 'deny', kind: 'reject_once', label: 'Deny' };
const evidence = { askedAt: 1, questionSpokenEndAt: 2 };

function request(extra: Partial<PendingPermissionRequest> = {}): PendingPermissionRequest {
  return {
    provider: 'claude-code', cwd: '/repo', requestId: 'r1', title: 'Bash', toolName: 'Bash', rawInput: { command: 'git push origin main' },
    options: [ALLOW_ONCE, ALLOW_ALWAYS, DENY], toolCallId: 't1', createdAt: 1, ...extra,
  };
}

function emit(event: Omit<ChatEvent, 'v' | 'sessionId' | 'seq' | 'ts'>): void {
  for (const fn of [...state.listeners]) fn({ v: 2, sessionId: 's1', seq: 1, ts: 1, ...event } as ChatEvent);
}

const logged = (msg: string) => state.appLog.mock.calls.filter(([, , m]) => m === msg).map(([, , , opts]) => (opts as { meta: Record<string, unknown> }).meta);

beforeEach(() => {
  state.requests = [request()];
  state.respond.mockReset();
  state.respond.mockResolvedValue(undefined);
  state.appLog.mockClear();
  state.flags.voiceSpokenApprovals = true;
  state.flags.voiceDispatcher = true;
});
afterEach(() => { _resetVoiceApprovalCallsForTesting(); state.listeners.clear(); vi.useRealTimers(); });

describe('one request, bound end to end', () => {
  it('answers the bound prompt with its own allow_once, once, and nothing broader', async () => {
    const call = openVoiceApprovalCall('call-1');
    const [item] = listVoiceApprovals();
    expect(await approveByVoice(call, item, evidence)).toBe('approved');
    // Only allow_once: never the allow-always option the prompt also offers, never a deny.
    expect(state.respond).toHaveBeenCalledTimes(1);
    expect(state.respond).toHaveBeenCalledWith('r1', 'allow', undefined, 'voice');
  });

  it('answers only the bound prompt, never the next one waiting', async () => {
    state.requests = [request(), request({ requestId: 'r2', createdAt: 2 })];
    const call = openVoiceApprovalCall('call-1');
    expect(await approveByVoice(call, listVoiceApprovals()[0], evidence)).toBe('approved');
    expect(state.respond.mock.calls.map(([id]) => id)).toEqual(['r1']);
  });

  it('only the oldest waiting request can be answered: a binding to a later one is refused', async () => {
    state.requests = [request(), request({ requestId: 'r2', createdAt: 2 })];
    const call = openVoiceApprovalCall('call-1');
    expect(await approveByVoice(call, listVoiceApprovals()[1], evidence)).toBe('stale');
    expect(state.respond).not.toHaveBeenCalled();
  });

  it.each([
    ['the input', { rawInput: { command: 'git push origin main --force' } }],
    ['an option label', { options: [{ ...ALLOW_ONCE, label: 'Allow for the session' }, DENY] }],
    ['an option id', { options: [{ ...ALLOW_ONCE, optionId: 'allow2' }, DENY] }],
    ['the subagent', { subagentId: 'sub-1' }],
    ['the title', { title: 'Bash (sandbox off)' }],
    ['the tool call', { toolCallId: 't2' }],
    ['the reason', { reason: { summary: 'outside the sandbox', type: 'sandboxOverride' as const } }],
  ])('a change to %s between the read-back and the answer refuses it', async (_name, change) => {
    const call = openVoiceApprovalCall('call-1');
    const [item] = listVoiceApprovals();
    state.requests = [request(change)];
    expect(await approveByVoice(call, item, evidence)).toBe('stale');
    expect(state.respond).not.toHaveBeenCalled();
  });

  it('a replaced request (new id, same content) refuses the old binding', async () => {
    const call = openVoiceApprovalCall('call-1');
    const [item] = listVoiceApprovals();
    state.requests = [request({ requestId: 'r9' })];
    expect(await approveByVoice(call, item, evidence)).toBe('stale');
    expect(state.respond).not.toHaveBeenCalled();
  });

  it('an answer from another agent\'s binding is refused', async () => {
    const call = openVoiceApprovalCall('call-1');
    const [item] = listVoiceApprovals();
    expect(await approveByVoice(call, { ...item, agentId: 'someone-else' }, evidence)).toBe('stale');
    expect(state.respond).not.toHaveBeenCalled();
  });

  it('the prompt dropping its allow-once option refuses it: voice never makes one up', async () => {
    const call = openVoiceApprovalCall('call-1');
    const [item] = listVoiceApprovals();
    state.requests = [request({ options: [ALLOW_ALWAYS, DENY] })];
    expect(await approveByVoice(call, item, evidence)).toBe('stale');
    expect(listVoiceApprovals()).toEqual([]);
    expect(state.respond).not.toHaveBeenCalled();
  });

  it('a cancelled request (no longer pending) is refused', async () => {
    const call = openVoiceApprovalCall('call-1');
    const [item] = listVoiceApprovals();
    state.requests = [];
    expect(await approveByVoice(call, item, evidence)).toBe('stale');
    expect(state.respond).not.toHaveBeenCalled();
  });
});

describe('the call', () => {
  it('a closed call can\'t answer, even when a new call opens with the same session id', async () => {
    const old = openVoiceApprovalCall('call-1');
    const [item] = listVoiceApprovals();
    old.close();
    const fresh = openVoiceApprovalCall('call-1');
    expect(await approveByVoice(old, item, evidence)).toBe('off');
    expect(state.respond).not.toHaveBeenCalled();
    expect(await approveByVoice(fresh, item, evidence)).toBe('approved');
  });

  it('a made-up call handle that was never opened can\'t answer', async () => {
    openVoiceApprovalCall('call-1');
    const [item] = listVoiceApprovals();
    expect(await approveByVoice({ sessionId: 'call-1', close() {} }, item, evidence)).toBe('off');
    expect(state.respond).not.toHaveBeenCalled();
  });

  it('turning Spoken approvals off mid-call refuses the pending answer', async () => {
    const call = openVoiceApprovalCall('call-1');
    const [item] = listVoiceApprovals();
    state.flags.voiceSpokenApprovals = false;
    expect(await approveByVoice(call, item, evidence)).toBe('off');
    expect(state.respond).not.toHaveBeenCalled();
  });
});

describe('settlement races', () => {
  it('the final recheck and the runtime claim run in one synchronous step: no await sits between them', () => {
    const call = openVoiceApprovalCall('call-1');
    const [item] = listVoiceApprovals();
    let pendingAtClaim: string[] | null = null;
    state.respond.mockImplementation(async () => { pendingAtClaim = state.requests.map((r) => r.requestId); });
    // Not awaited: if anything in approveByVoice awaited before the claim, respond would not have run yet.
    const answer = approveByVoice(call, item, evidence);
    expect(state.respond).toHaveBeenCalledTimes(1);
    expect(pendingAtClaim).toEqual(['r1']);
    // A change made right after (in the next microtask) is too late to matter, and too late to be checked against.
    state.requests = [request({ rawInput: { command: 'rm -rf build' } })];
    return expect(answer).resolves.toBe('approved');
  });

  it('a tap that answered first makes the voice answer fail, and the receipt says failed', async () => {
    state.respond.mockRejectedValueOnce(Object.assign(new Error('already answered'), { name: 'PendingChatRequestError' }));
    const call = openVoiceApprovalCall('call-1');
    expect(await approveByVoice(call, listVoiceApprovals()[0], evidence)).toBe('stale');
    expect(logged('Voice approval settled')).toEqual([expect.objectContaining({ outcome: 'failed', kind: 'PendingChatRequestError' })]);
    // Nothing was allowed, so no execution is reported.
    expect(logged('Voice approval executed')).toEqual([]);
  });

  it('a duplicate answer for the same binding is refused once the first is settled', async () => {
    const call = openVoiceApprovalCall('call-1');
    const [item] = listVoiceApprovals();
    expect(await approveByVoice(call, item, evidence)).toBe('approved');
    state.requests = []; // the runtime settled it
    expect(await approveByVoice(call, item, evidence)).toBe('stale');
    expect(state.respond).toHaveBeenCalledTimes(1);
  });

  it('two answers started in the same tick reach the runtime\'s answer-once guard; only one is allowed', async () => {
    let answered = false;
    state.respond.mockImplementation(async () => {
      if (answered) throw Object.assign(new Error('already answered'), { name: 'PendingChatRequestError' });
      answered = true;
    });
    const call = openVoiceApprovalCall('call-1');
    const [item] = listVoiceApprovals();
    const results = await Promise.all([approveByVoice(call, item, evidence), approveByVoice(call, item, evidence)]);
    expect(results.sort()).toEqual(['approved', 'stale']);
  });
});

describe('the receipt: attempt, outcome, and whether it ran', () => {
  const contentFree = (meta: Record<string, unknown>) => {
    const text = JSON.stringify(meta);
    expect(text).not.toContain('git push');
    expect(text).not.toContain('origin');
    expect(text).not.toContain('/repo');
  };

  it('logs the attempt, the answer, then the tool call\'s own completion', async () => {
    const call = openVoiceApprovalCall('call-1');
    expect(await approveByVoice(call, listVoiceApprovals()[0], evidence)).toBe('approved');
    emit({ agentId: 'other', type: 'tool_call_update', data: { toolCallId: 't1', status: 'completed' } } as never);
    emit({ agentId: 'requester', type: 'tool_call_update', data: { toolCallId: 't1', status: 'in_progress' } } as never);
    expect(logged('Voice approval executed')).toEqual([]);
    emit({ agentId: 'requester', type: 'tool_call_update', data: { toolCallId: 't1', status: 'completed' } } as never);
    emit({ agentId: 'requester', type: 'tool_call_update', data: { toolCallId: 't1', status: 'failed' } } as never);
    const attempt = logged('Voice approval attempted');
    const settled = logged('Voice approval settled');
    const executed = logged('Voice approval executed');
    expect(attempt).toEqual([expect.objectContaining({ requestId: 'r1', agentId: 'requester', decision: 'allow_once', source: 'voice' })]);
    expect(settled).toEqual([expect.objectContaining({ outcome: 'answered' })]);
    expect(executed).toEqual([expect.objectContaining({ requestId: 'r1', executed: 'completed' })]);
    for (const meta of [...attempt, ...settled, ...executed]) contentFree(meta);
  });

  it('a failed tool call is logged as failed', async () => {
    const call = openVoiceApprovalCall('call-1');
    await approveByVoice(call, listVoiceApprovals()[0], evidence);
    emit({ agentId: 'requester', type: 'tool_call_update', data: { toolCallId: 't1', status: 'failed' } } as never);
    expect(logged('Voice approval executed')).toEqual([expect.objectContaining({ executed: 'failed' })]);
  });

  it('with no tool call id, or a session that ends first, it is logged as not observed', async () => {
    vi.useFakeTimers();
    state.requests = [request({ toolCallId: undefined })];
    const call = openVoiceApprovalCall('call-1');
    await approveByVoice(call, listVoiceApprovals()[0], evidence);
    await vi.runAllTimersAsync();
    expect(logged('Voice approval executed')).toEqual([expect.objectContaining({ executed: 'not observed' })]);

    state.appLog.mockClear();
    state.requests = [request({ requestId: 'r2' })];
    await approveByVoice(call, listVoiceApprovals()[0], evidence);
    emit({ agentId: 'requester', type: 'session_ended', data: {} } as never);
    expect(logged('Voice approval executed')).toEqual([expect.objectContaining({ requestId: 'r2', executed: 'not observed' })]);
  });

  it('a refused answer logs the attempt and the outcome, and no execution', async () => {
    const call = openVoiceApprovalCall('call-1');
    const [item] = listVoiceApprovals();
    state.requests = [];
    await approveByVoice(call, item, evidence);
    expect(logged('Voice approval attempted')).toHaveLength(1);
    expect(logged('Voice approval settled')).toEqual([expect.objectContaining({ outcome: 'stale' })]);
    expect(logged('Voice approval executed')).toEqual([]);
  });
});
