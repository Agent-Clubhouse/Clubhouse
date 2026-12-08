import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  chatId: 'dispatcher-chat' as string | null,
  runtimes: new Map<string, unknown>(),
}));

vi.mock('../agent-runtime', () => ({
  getAgentRuntime: (id: string) => state.runtimes.get(id),
}));
vi.mock('../agent-runtime/chat-event-bus', () => ({
  onChatEvent: vi.fn(() => () => {}),
}));
vi.mock('../agent-runtime/checkpoint-tracker', () => ({
  isRevertRunning: vi.fn(async () => false),
}));
vi.mock('../dispatcher/dispatcher-service', () => ({
  dispatcherDisplayName: () => 'Dispatcher',
  getDispatcherPersonality: () => ({ preset: 'default', text: '' }),
  getDispatcherAgentId: () => 'dispatcher',
  getDispatcherChatAgentId: () => state.chatId,
  isDispatcherEnabled: () => true,
}));
vi.mock('../person-waiting', () => ({
  personWaitingCount: () => ({ mine: 0, others: 0 }),
}));

import { createDispatcherPort } from './dispatcher-port';

type TurnInput = { messageId: string; source: string };

describe('VoiceDispatcherPort turn membership boundary', () => {
  beforeEach(() => {
    state.chatId = 'dispatcher-chat';
    state.runtimes.clear();
  });

  it('treats empty turn membership as neither an attributed answer nor news', () => {
    state.runtimes.set('dispatcher-chat', {
      kind: 'chat',
      getTurnInputs: () => [] as TurnInput[],
    });
    const port = createDispatcherPort();

    expect(port.turnCarries('turn-empty', 'msg-1')).toBe(false);
    expect(port.turnIsNews('turn-empty')).toBe(false);
  });

  it('treats unknown turn membership (undefined, missing getTurnInputs, or missing runtime) as neither an attributed answer nor news', () => {
    const port = createDispatcherPort();

    state.runtimes.set('dispatcher-chat', {
      kind: 'chat',
      getTurnInputs: () => undefined,
    });
    expect(port.turnCarries('turn-unknown', 'msg-1')).toBe(false);
    expect(port.turnIsNews('turn-unknown')).toBe(false);

    state.runtimes.set('dispatcher-chat', { kind: 'chat' });
    expect(port.turnCarries('turn-no-getter', 'msg-1')).toBe(false);
    expect(port.turnIsNews('turn-no-getter')).toBe(false);

    state.runtimes.clear();
    expect(port.turnCarries('turn-no-runtime', 'msg-1')).toBe(false);
    expect(port.turnIsNews('turn-no-runtime')).toBe(false);
  });

  it('returns true when membership is known and matches (positive control)', () => {
    const inputsByTurn = new Map<string, TurnInput[]>([
      ['turn-voice', [{ messageId: 'msg-voice', source: 'voice' }]],
      ['turn-news', [{ messageId: 'msg-mcp', source: 'mcp' }]],
    ]);
    state.runtimes.set('dispatcher-chat', {
      kind: 'chat',
      getTurnInputs: (turnId: string) => inputsByTurn.get(turnId) ?? [],
    });
    const port = createDispatcherPort();

    expect(port.turnCarries('turn-voice', 'msg-voice')).toBe(true);
    expect(port.turnCarries('turn-voice', 'msg-other')).toBe(false);
    expect(port.turnIsNews('turn-voice')).toBe(false);

    expect(port.turnCarries('turn-news', 'msg-mcp')).toBe(true);
    expect(port.turnIsNews('turn-news')).toBe(true);
  });
});
