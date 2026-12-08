/**
 * Fail-before proof and regression suite for #5270:
 * voice must never repeat a generic "Something else needs you in Clubhouse."
 * line on unchanged turns, and must only mention attention when a current,
 * fresh, identifiable (host, id) request exists.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatEvent } from '../../../shared/chat';
import { FakeVoiceSession } from './__tests__/fake-voice-backend';
import { CHECKING_LINE, VoiceDispatcherBridge } from './dispatcher-bridge';
import type { DispatcherRole, PersonWaiting, VoiceDispatcherPort } from './dispatcher-port';

describe('voice attention truthfulness (#5270)', () => {
  let live: FakeVoiceSession;
  let waitingState: PersonWaiting;
  let listeners: Set<(event: ChatEvent, role: DispatcherRole) => void>;
  let turnSeq: number;
  let port: VoiceDispatcherPort;

  beforeEach(() => {
    live = new FakeVoiceSession();
    waitingState = null;
    listeners = new Set();
    turnSeq = 0;

    port = {
      available: () => true,
      displayName: () => 'Tael',
      personality: () => ({ preset: 'balanced', text: '' }),
      sendVoiceMessage: vi.fn(async () => ({ kind: 'sent' as const, messageId: `vm-${++turnSeq}`, delivery: 'auto' as const })),
      sendCallContextRequest: vi.fn(() => ({ sent: Promise.resolve({ kind: 'unavailable' as const }), cancel: () => undefined })),
      addVoiceNote: vi.fn(async () => undefined),
      waitingOnPerson: () => waitingState,
      turnCarries: (turnId: string, messageId: string) => turnId === `turn-${messageId}`,
      turnIsNews: () => false,
      onDispatcherEvent: (l) => {
        listeners.add(l);
        return () => { listeners.delete(l); };
      },
    };
  });

  function emitChat(event: ChatEvent): void {
    for (const l of listeners) l(event, 'chat');
  }

  async function runDelegatedTurn(delegationId: string, spoken: string, reply: string): Promise<void> {
    const expectedCalls = turnSeq + 1;
    const nextMsg = `vm-${expectedCalls}`;
    const turnId = `turn-${nextMsg}`;
    live.emit({ type: 'transcript', speaker: 'person', delta: spoken });
    live.delegate(delegationId);
    await vi.waitFor(() => expect(port.sendVoiceMessage).toHaveBeenCalledTimes(expectedCalls));
    // Flush the microtask after sendVoiceMessage resolves so d.messageId is set on the delegation.
    await Promise.resolve();
    emitChat({ v: 2, agentId: 'disp-chat', sessionId: 's', seq: 1, ts: 1, turnId, type: 'turn_started', data: { trigger: 'prompt' } } as ChatEvent);
    emitChat({ v: 2, agentId: 'disp-chat', sessionId: 's', seq: 2, ts: 2, turnId, type: 'agent_message', data: { messageId: `a-${expectedCalls}`, text: reply } } as ChatEvent);
    emitChat({ v: 2, agentId: 'disp-chat', sessionId: 's', seq: 3, ts: 3, turnId, type: 'turn_ended', data: { stopReason: 'end_turn' } } as ChatEvent);
  }

  it('never appends or repeats the generic "Something else needs you in Clubhouse." line when no identifiable item is provided', async () => {
    waitingState = 'elsewhere';
    new VoiceDispatcherBridge(live, port);

    await runDelegatedTurn('d1', 'Check build one.', 'Build one is green.');
    await runDelegatedTurn('d2', 'Check build two.', 'Build two is green.');

    expect(live.linesFor('d1')).toEqual([CHECKING_LINE, 'Build one is green.']);
    expect(live.linesFor('d2')).toEqual([CHECKING_LINE, 'Build two is green.']);
  });
});
