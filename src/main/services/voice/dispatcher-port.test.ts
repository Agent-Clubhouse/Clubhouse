import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRuntime, ChatEvent, RuntimePendingSnapshot, TurnInput } from '../../../shared/chat';
import { CHAT_CONTRACT_VERSION } from '../../../shared/chat/events';
import { AgentStoppingError } from '../agent-runtime/agent-stopping';
import { publishChatEvent } from '../agent-runtime/chat-event-bus';
import type { VoiceHandOffResult } from '../dispatcher/dispatcher-channel';
import type { PersonWaitingCount } from '../person-waiting';
import { createDispatcherPort } from './dispatcher-port';

const deps = vi.hoisted(() => ({
  controller: vi.fn<() => string | null>(),
  chat: vi.fn<() => string | null>(),
  enabled: vi.fn<() => boolean>(),
  displayName: vi.fn(),
  personality: vi.fn(),
  runtime: vi.fn<(id: string) => Partial<AgentRuntime> | undefined>(),
  reverting: vi.fn<(id: string) => Promise<boolean>>(),
  handOff: vi.fn<(text: string, options: { busy: boolean; stillAllowed: () => void }) => Promise<VoiceHandOffResult>>(),
  count: vi.fn<(ids: string[]) => PersonWaitingCount>(),
  asks: vi.fn(),
  onAsks: vi.fn(),
  sink: vi.fn(),
}));

vi.mock('../agent-runtime', () => ({ getAgentRuntime: deps.runtime }));
vi.mock('../agent-runtime/checkpoint-tracker', () => ({ isRevertRunning: deps.reverting }));
vi.mock('../dispatcher/dispatcher-service', () => ({
  getDispatcherAgentId: deps.controller, getDispatcherChatAgentId: deps.chat, isDispatcherEnabled: deps.enabled,
  dispatcherDisplayName: deps.displayName, getDispatcherPersonality: deps.personality,
}));
vi.mock('../dispatcher/dispatcher-channel', () => ({
  handOffVoiceToDispatcher: deps.handOff, registerActiveVoiceCallSink: deps.sink,
}));
vi.mock('../person-waiting', () => ({ personWaitingCount: deps.count }));
vi.mock('../person-asks', () => ({ listPersonAsks: deps.asks, onPersonAsksChanged: deps.onAsks }));

function runtime(agentId: string, pending: Partial<RuntimePendingSnapshot> = {}) {
  return {
    kind: 'chat' as const, agentId, isRunning: () => true, getState: () => 'idle' as const,
    getPendingSnapshot: () => ({
      pendingPermissionIds: [], pendingQuestionIds: [], queuedMessages: [], hasActiveTurn: false, ...pending,
    }),
    sendMessage: vi.fn<AgentRuntime['sendMessage']>().mockResolvedValue({ messageId: 'setup', delivery: 'prompt' }),
    removeQueued: vi.fn<NonNullable<AgentRuntime['removeQueued']>>().mockResolvedValue([]),
    getTurnInputs: vi.fn<(id?: string) => readonly TurnInput[]>().mockReturnValue([]),
  };
}

beforeEach(() => {
  deps.controller.mockReturnValue('work');
  deps.chat.mockReturnValue('conversation');
  deps.enabled.mockReturnValue(true);
  deps.reverting.mockResolvedValue(false);
  deps.count.mockReturnValue({ mine: 0, others: 0, items: [] });
  deps.handOff.mockResolvedValue({ outcome: 'delivered' });
});

afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

describe('spoken requests', () => {
  it('passes the original authorization check to the voice channel and accepts a wake receipt', async () => {
    const stillAllowed = vi.fn();
    const port = createDispatcherPort({ stillAllowed });
    expect(port.available()).toBe(true);
    deps.handOff.mockResolvedValue({ outcome: 'started', messageId: 'm', requestId: 'r', delivery: 'prompt' });
    expect(await port.sendVoiceMessage('read /notes')).toStrictEqual({
      kind: 'sent', messageId: 'm', requestId: 'r', delivery: 'prompt',
    });
    expect(deps.handOff).toHaveBeenCalledWith('read /notes', { busy: false, stillAllowed });
  });

  it('blocks leading commands even behind invisible marks or a full-width slash', async () => {
    const port = createDispatcherPort();
    for (const command of [' /clear', '\t\u200B\u200F/stop', '\u202E\u2060\u2066\uFEFF／clear', '／reset']) {
      expect(await port.sendVoiceMessage(command)).toEqual({ kind: 'slash' });
    }
    expect(deps.reverting).not.toHaveBeenCalled();
    expect(deps.handOff).not.toHaveBeenCalled();
  });

  it('checks controller identity, enablement and reverts again on each send', async () => {
    const port = createDispatcherPort();
    deps.reverting.mockResolvedValue(true);
    expect(await port.sendVoiceMessage('hello')).toEqual({ kind: 'reverting' });
    expect(deps.reverting).toHaveBeenCalledWith('work');
    deps.enabled.mockReturnValue(false);
    expect(port.available()).toBe(false);
    expect(await port.sendVoiceMessage('hello')).toEqual({ kind: 'unavailable' });
    deps.enabled.mockReturnValue(true);
    deps.controller.mockReturnValue(null);
    expect(port.available()).toBe(false);
    expect(await port.sendVoiceMessage('hello')).toEqual({ kind: 'unavailable' });
    expect(deps.handOff).not.toHaveBeenCalled();
  });

  it('withholds failed handoff metadata and propagates ambiguous delivery errors without retry', async () => {
    const port = createDispatcherPort();
    deps.handOff.mockResolvedValueOnce({ outcome: 'undelivered', requestId: 'held', error: 'needs restart' });
    expect(await port.sendVoiceMessage('start')).toStrictEqual({ kind: 'unavailable' });
    const ambiguous = new Error('delivery unknown');
    deps.handOff.mockRejectedValueOnce(ambiguous);
    await expect(port.sendVoiceMessage('next')).rejects.toBe(ambiguous);
    expect(deps.handOff).toHaveBeenCalledTimes(2);
  });

  it('queues speech behind a controller turn', async () => {
    const work = runtime('work', { hasActiveTurn: true });
    deps.runtime.mockImplementation(id => id === 'work' ? work : undefined);
    deps.handOff.mockResolvedValue({ outcome: 'delivered', delivery: 'queued' });
    expect(await createDispatcherPort().sendVoiceMessage('next')).toStrictEqual({ kind: 'sent', delivery: 'queued' });
    expect(deps.handOff).toHaveBeenCalledWith('next', expect.objectContaining({ busy: true }));
  });

  it.each<[string, Partial<RuntimePendingSnapshot>]>([
    ['work', { pendingPermissionIds: ['p'] }],
    ['conversation', { pendingQuestionIds: ['q'] }],
  ])('queues speech and suppresses call setup during a pending ask from %s', async (id, pending) => {
    const work = runtime('work', id === 'work' ? pending : {});
    const chat = runtime('conversation', id === 'conversation' ? pending : {});
    deps.runtime.mockImplementation(agentId => agentId === 'work' ? work : chat);
    const port = createDispatcherPort();
    expect(await port.sendVoiceMessage('yes')).toStrictEqual({ kind: 'sent' });
    expect(deps.handOff).toHaveBeenCalledWith('yes', expect.objectContaining({ busy: true }));
    expect(await port.sendCallContextRequest('briefing').sent).toEqual({ kind: 'unavailable' });
    expect(work.sendMessage).not.toHaveBeenCalled();
    expect(chat.sendMessage).not.toHaveBeenCalled();
  });

  it('prioritizes Dispatcher approvals and lets unrelated ones leave speech unqueued', async () => {
    const port = createDispatcherPort();
    deps.chat.mockReturnValue(null);
    expect(port.waitingOnPerson()).toBeNull();
    expect(deps.count).toHaveBeenCalledWith(['work']);
    deps.count.mockReturnValue({ mine: 1, others: 1 });
    expect(port.waitingOnPerson()).toBe('dispatcher');
    deps.count.mockReturnValue({ mine: 0, others: 1 });
    expect(port.waitingOnPerson()).toBe('elsewhere');
    await port.sendVoiceMessage('next');
    expect(deps.handOff).toHaveBeenCalledWith('next', expect.objectContaining({ busy: false }));
  });
});

describe('call setup', () => {
  it('requires an enabled chat controller with removable input and no revert', async () => {
    const work = runtime('work');
    const port = createDispatcherPort();
    const setup = () => port.sendCallContextRequest('briefing').sent;
    expect(await setup()).toEqual({ kind: 'unavailable' });
    deps.runtime.mockReturnValue({ ...work, kind: 'pty' });
    expect(await setup()).toEqual({ kind: 'unavailable' });
    deps.runtime.mockReturnValue({ ...work, removeQueued: undefined });
    expect(await setup()).toEqual({ kind: 'unavailable' });
    deps.runtime.mockReturnValue(work);
    deps.enabled.mockReturnValue(false);
    expect(await setup()).toEqual({ kind: 'unavailable' });
    deps.enabled.mockReturnValue(true);
    deps.reverting.mockResolvedValue(true);
    expect(await setup()).toEqual({ kind: 'reverting' });
    expect(work.sendMessage).not.toHaveBeenCalled();
  });

  it('sends removable system input only to the controller', async () => {
    const work = runtime('work');
    const chat = runtime('conversation');
    deps.runtime.mockImplementation(id => id === 'work' ? work : chat);
    const request = createDispatcherPort().sendCallContextRequest('briefing');
    expect(await request.sent).toEqual({ kind: 'sent', messageId: 'setup', delivery: 'prompt' });
    expect(work.sendMessage).toHaveBeenCalledWith([{ type: 'text', text: 'briefing' }], {
      source: 'system', delivery: 'queued', clientQueue: true,
    });
    expect(chat.sendMessage).not.toHaveBeenCalled();
    expect(work.removeQueued).not.toHaveBeenCalled();
    request.cancel();
    expect(work.removeQueued).toHaveBeenCalledWith(['setup']);
  });

  it('withdraws a queued request by ID instead of leaving it for the next turn', async () => {
    const work = runtime('work');
    deps.runtime.mockReturnValue(work);
    work.sendMessage.mockResolvedValue({ delivery: 'queued', messageId: 'q' });
    work.removeQueued.mockRejectedValue(new Error('queue closed'));
    expect(await createDispatcherPort().sendCallContextRequest('briefing').sent).toEqual({ kind: 'unavailable' });
    expect(work.removeQueued).toHaveBeenCalledWith(['q']);
  });

  it('cancels before the revert check completes without ever touching the queue', async () => {
    const work = runtime('work');
    deps.runtime.mockReturnValue(work);
    const request = createDispatcherPort().sendCallContextRequest('briefing');
    request.cancel();
    expect(await request.sent).toEqual({ kind: 'unavailable' });
    expect(work.sendMessage).not.toHaveBeenCalled();
    expect(work.removeQueued).not.toHaveBeenCalled();
  });

  it('handles cancellation during send by withdrawing only the late ID from the original runtime', async () => {
    const work = runtime('work');
    const replacement = runtime('work');
    deps.runtime.mockReturnValue(work);
    work.sendMessage.mockImplementation(async () => {
      deps.runtime.mockReturnValue(replacement);
      request.cancel();
      return { delivery: 'prompt', messageId: 'late' };
    });
    const request = createDispatcherPort().sendCallContextRequest('briefing');
    expect(await request.sent).toEqual({ kind: 'unavailable' });
    expect(work.removeQueued).toHaveBeenCalledExactlyOnceWith(['late']);
    expect(replacement.removeQueued).not.toHaveBeenCalled();
  });

  it('distinguishes a stopped session, a stopping refusal and an unexpected failure', async () => {
    const work = runtime('work');
    const port = createDispatcherPort();
    const send = () => port.sendCallContextRequest('briefing').sent;
    deps.runtime.mockReturnValue({ ...work, isRunning: () => false });
    await expect(send()).rejects.toThrow('Chat session for work is not running');
    expect(work.sendMessage).not.toHaveBeenCalled();
    deps.runtime.mockReturnValue(work);
    work.sendMessage.mockRejectedValueOnce({ code: 'agent_stopping' });
    await expect(send()).rejects.toBeInstanceOf(AgentStoppingError);
    const failure = new Error('transport lost');
    work.sendMessage.mockRejectedValueOnce(failure);
    await expect(send()).rejects.toBe(failure);
    expect(work.removeQueued).not.toHaveBeenCalled();
  });
});

describe('read-only call state', () => {
  it('uses the chat display name and exposes only the selected personality', () => {
    deps.displayName.mockReturnValue('Scout');
    deps.personality.mockReturnValue({ preset: 'custom', text: 'Brief', extra: 'private' });
    const port = createDispatcherPort();
    expect(port.displayName()).toBe('Scout');
    expect(deps.displayName).toHaveBeenCalledWith('chat');
    expect(port.personality()).toStrictEqual({ preset: 'custom', text: 'Brief' });
  });

  it('keeps unreadable waiting items and asks distinct from an empty list', () => {
    const port = createDispatcherPort();
    deps.count.mockImplementation(() => { throw new Error('offline'); });
    deps.asks.mockImplementation(() => { throw new Error('offline'); });
    expect(port.waitingItems()).toEqual({ status: 'unknown' });
    expect(port.listAsks()).toBeNull();
  });

  it('timestamps even an empty projection with a monotonic clock and treats missing items as unknown', () => {
    vi.spyOn(performance, 'now').mockReturnValue(42);
    deps.chat.mockReturnValue(null);
    const port = createDispatcherPort();
    expect(port.waitingItems()).toStrictEqual({ status: 'fresh', capturedAt: 42, items: [] });
    expect(deps.count).toHaveBeenCalledWith(['work']);
    const items = [{
      id: 'perm:p', host: 'local', scope: 'dispatcher', requester: 'Dispatcher', action: 'Review permission',
      createdAt: 100, expiresAt: null, snapshotAt: 200,
    }] as const;
    deps.count.mockReturnValue({ mine: 1, others: 0, items });
    expect(port.waitingItems()).toStrictEqual({ status: 'fresh', capturedAt: 42, items });
    deps.count.mockReturnValue({ mine: 0, others: 0 });
    expect(port.waitingItems()).toEqual({ status: 'unknown' });
  });

  it('returns the ask subscription and forwards unspoken delivery IDs through the sink detach handle', () => {
    const stop = vi.fn();
    const detach = vi.fn();
    const listener = vi.fn();
    const sink = vi.fn();
    const asks = [{ key: 'grant:g', agentId: 'work', requestId: 'g', cardKind: 'grant', line: 'Review' }];
    deps.asks.mockReturnValue(asks);
    deps.onAsks.mockReturnValue(stop);
    deps.sink.mockReturnValue(detach);
    const port = createDispatcherPort();
    expect(port.listAsks()).toEqual(asks);
    port.onAsksChanged(listener)();
    expect(deps.onAsks).toHaveBeenCalledWith(listener);
    expect(stop).toHaveBeenCalledOnce();
    port.registerVoiceCallSink!(sink)(['unsaid']);
    expect(deps.sink).toHaveBeenCalledWith(sink);
    expect(detach).toHaveBeenCalledWith(['unsaid']);
  });

  it('uses only the requested controller turn for membership and requires positive evidence of news', () => {
    const work = runtime('work');
    deps.runtime.mockImplementation(id => id === 'work' ? work : undefined);
    work.getTurnInputs.mockImplementation(id => id === 'turn' ? [
      { source: 'mcp', messageId: 'a' }, { source: 'action', messageId: 'b' }, { source: 'group_project', messageId: 'c' },
    ] : []);
    const port = createDispatcherPort();
    expect(port.turnCarries('turn', 'b')).toBe(true);
    expect(port.turnCarries('turn', 'missing')).toBe(false);
    expect(port.turnCarries('other', 'b')).toBe(false);
    expect(port.turnIsNews('turn')).toBe(true);
    expect(port.turnIsNews('other')).toBe(false);
  });

  it('excludes every personal and setup source even when mixed with news', () => {
    const work = runtime('work');
    deps.runtime.mockReturnValue(work);
    const port = createDispatcherPort();
    for (const source of ['voice', 'user', 'annex', 'system', 'mission', 'shoulder_tap'] as const) {
      work.getTurnInputs.mockReturnValue([{ source: 'mcp', messageId: 'a' }, { source, messageId: 'b' }]);
      expect(port.turnIsNews('turn'), source).toBe(false);
    }
  });

  it('filters live events by current identity and unsubscribes from the bus', () => {
    const event = (agentId: string): ChatEvent => ({
      v: CHAT_CONTRACT_VERSION, agentId, sessionId: 'session', ts: 100, seq: 1, type: 'session_state', data: { state: 'idle' },
    });
    const listener = vi.fn();
    const off = createDispatcherPort().onDispatcherEvent(listener);
    try {
      publishChatEvent(event('other'));
      publishChatEvent(event('work'));
      publishChatEvent(event('conversation'));
      deps.controller.mockReturnValue('new');
      publishChatEvent(event('work'));
      publishChatEvent(event('new'));
    } finally {
      off();
    }
    publishChatEvent(event('new'));
    expect(listener.mock.calls).toEqual([
      [event('work'), 'controller'], [event('conversation'), 'chat'], [event('new'), 'controller'],
    ]);
  });
});
