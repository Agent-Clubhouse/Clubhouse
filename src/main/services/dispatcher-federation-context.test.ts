import { describe, expect, it, vi } from 'vitest';
import { FEDERATED_REQUEST_LIMITS } from '../../shared/dispatcher-federation-requests';
import { CHAT_CONTRACT_VERSION, type ChatEventDraft } from '../../shared/chat';
import { publishChatEvent } from './agent-runtime/chat-event-bus';
import type { FederatedRequest } from '../../shared/dispatcher-federation-requests';
import {
  UnknownFederationInputAncestryError,
  captureFederationInput,
  captureFederationInputs,
  captureKnownFederationTurnInputs,
  confirmFederationTurnInputReceipt,
  createFederationTurnContext,
  federationAncestryKnown,
  federationTurnInputs,
  federationTurnOpen,
  hasFederationInputScope,
  markFederationInputOwnershipUnknown,
  markFederationTurnOwnershipUnknown,
  onFederationTurnInput,
  prepareFederationInput,
  prepareFederationInputs,
  rejectFederationTurnInputReceipt,
  requireKnownFederationTurnInputs,
  settleFederationInputOwnership,
  startFederationTurnTracking,
  withFederationInput,
  withFederationInputs,
} from './dispatcher-federation-context';
import { setDispatcherAgent } from './clubhouse-mcp/dispatcher-gate';
import { HOOK_TURN_STALE_MS, forgetHookTurn, publishAppEvent, publishFromHookEvent } from './app-event-bus';
const input = (id: string) => ({ id } as FederatedRequest);

describe('runtime-delivered federation ancestry', () => {
  it('removes auto-tracking listeners when an agent is deleted before its identity is reused', () => {
    let starts = 0; const stop = onFederationTurnInput((id) => { if (id === 'deleted-agent') starts++; });
    try {
      prepareFederationInput('deleted-agent', input('old'))?.accepted('prompt');
      publishAppEvent({ type: 'agent.deleted', agentId: 'deleted-agent', projectPath: '/fake' });
      prepareFederationInput('deleted-agent', input('new'))?.accepted('prompt');
      publishAppEvent({ type: 'turn.started', agentId: 'deleted-agent', via: 'hook', prompt: true });
      expect(starts).toBe(1);
    } finally { publishAppEvent({ type: 'agent.deleted', agentId: 'deleted-agent', projectPath: '/fake' }); stop(); }
  });
  it.each(['prompt', 'queued', 'steer'] as const)('isolates retained ancestry and honors confirmed %s delivery across system work', (delivery) => {
    const agentId = `synthetic-system-${delivery}`;
    const stopTracking = startFederationTurnTracking(agentId);
    const observed: string[][] = [];
    const stopListening = onFederationTurnInput((id, requests) => {
      if (id === agentId) observed.push(requests.map((request) => request.id));
    });
    let seq = 0;
    const publish = (draft: ChatEventDraft) => publishChatEvent({
      v: CHAT_CONTRACT_VERSION, agentId, sessionId: 'synthetic-session', seq: ++seq, ts: seq, ...draft,
    });
    try {
      prepareFederationInput(agentId, input('synthetic-prior'))?.accepted('prompt');
      publish({ type: 'turn_started', turnId: 'synthetic-prior-turn', data: { trigger: 'prompt' } });
      publish({ type: 'turn_ended', turnId: 'synthetic-prior-turn', data: { stopReason: 'end_turn' } });
      expect(federationTurnInputs(agentId)).toEqual([input('synthetic-prior')]);
      // Acceptance may settle after the provider has already started system work.
      const pending = prepareFederationInput(agentId, input('synthetic-next'), delivery);
      publish({ type: 'turn_started', turnId: 'synthetic-system-turn', data: { trigger: 'system' } });
      expect(federationTurnOpen(agentId)).toBe(true);
      expect(federationTurnInputs(agentId)).toEqual([]);
      pending?.accepted(delivery);
      const systemInputs = delivery === 'steer' ? [input('synthetic-next')] : [];
      publishAppEvent({ type: 'turn.started', agentId, via: 'hook', prompt: true });
      expect(federationTurnInputs(agentId)).toEqual(systemInputs);
      publishAppEvent({ type: 'turn.ended', agentId, via: 'hook', outcome: 'completed' });
      expect(federationTurnInputs(agentId)).toEqual(systemInputs);
      expect(observed).toEqual([['synthetic-prior'], []]);
      publish({ type: 'turn_ended', turnId: 'synthetic-system-turn', data: { stopReason: 'end_turn' } });
      // A confirmed steer belongs to completed system work, never the next prompt.
      expect(federationTurnInputs(agentId)).toEqual(delivery === 'steer' ? [input('synthetic-prior')] : [input('synthetic-prior'), input('synthetic-next')]);
      publish({ type: 'turn_started', turnId: 'synthetic-next-turn', data: { trigger: 'prompt' } });
      expect(federationTurnInputs(agentId)).toEqual(delivery === 'steer' ? [] : [input('synthetic-next')]);
      prepareFederationInput(agentId, input('synthetic-following'), 'queued')?.accepted('queued');
      // A stale system end cannot close the real input turn and expose its queue.
      publish({ type: 'turn_ended', turnId: 'synthetic-system-turn', data: { stopReason: 'end_turn' } });
      expect(federationTurnInputs(agentId)).toEqual(delivery === 'steer' ? [] : [input('synthetic-next')]);
      publish({ type: 'turn_ended', turnId: 'synthetic-next-turn', data: { stopReason: 'end_turn' } });
      publish({ type: 'turn_started', turnId: 'synthetic-following-turn', data: { trigger: 'queued' } });
      expect(federationTurnInputs(agentId)).toEqual([input('synthetic-following')]);
      publish({ type: 'turn_ended', turnId: 'synthetic-following-turn', data: { stopReason: 'end_turn' } });
      publish({ type: 'turn_started', turnId: 'synthetic-local-turn', data: { trigger: 'prompt' } });
      expect(federationTurnInputs(agentId)).toEqual([]);
      publish({ type: 'turn_ended', turnId: 'synthetic-local-turn', data: { stopReason: 'end_turn' } });
      expect(observed).toEqual([['synthetic-prior'], [], delivery === 'steer' ? [] : ['synthetic-next'], ['synthetic-following'], []]);
    } finally { stopListening(); stopTracking(); }
  });

  it('keeps accepted system steers separate from prior and awaiting input, with submission-scoped rollback', () => {
    const agentId = 'synthetic-system-steer';
    const stopTracking = startFederationTurnTracking(agentId);
    let seq = 0;
    const publish = (draft: ChatEventDraft, sessionId = 'synthetic-session') => publishChatEvent({
      v: CHAT_CONTRACT_VERSION, agentId, sessionId, seq: ++seq, ts: seq, ...draft,
    });
    try {
      prepareFederationInput(agentId, input('synthetic-prior'))?.accepted('prompt');
      publish({ type: 'turn_started', turnId: 'synthetic-prior-turn', data: { trigger: 'prompt' } });
      publish({ type: 'turn_ended', turnId: 'synthetic-prior-turn', data: { stopReason: 'end_turn' } });
      prepareFederationInput(agentId, input('synthetic-awaiting'))?.accepted('prompt');
      const delayed = prepareFederationInput(agentId, input('synthetic-delayed-steer'), 'queued');
      publish({ type: 'turn_started', turnId: 'synthetic-system-turn', data: { trigger: 'system' } });
      delayed?.accepted('steer');
      expect(federationTurnInputs(agentId)).toEqual([input('synthetic-delayed-steer')]);
      prepareFederationInput(agentId, input('synthetic-system-steer'), 'steer')?.accepted('steer');
      const refused = prepareFederationInput(agentId, input('synthetic-system-steer'), 'steer');
      refused?.refused();
      const noTurn = prepareFederationInput(agentId, input('synthetic-system-steer'), 'steer');
      noTurn?.notSubmitted();
      expect(federationTurnInputs(agentId)).toEqual([input('synthetic-delayed-steer'), input('synthetic-system-steer')]);
      publish({ type: 'turn_ended', turnId: 'synthetic-system-turn', data: { stopReason: 'end_turn' } }, 'synthetic-other-session');
      expect(federationTurnInputs(agentId)).toEqual([input('synthetic-delayed-steer'), input('synthetic-system-steer')]);
      publish({ type: 'turn_ended', turnId: 'synthetic-system-turn', data: { stopReason: 'end_turn' } });
      expect(federationTurnInputs(agentId)).toEqual([input('synthetic-prior'), input('synthetic-awaiting')]);
      publish({ type: 'turn_started', turnId: 'synthetic-awaiting-turn', data: { trigger: 'prompt' } });
      expect(federationTurnInputs(agentId)).toEqual([input('synthetic-awaiting')]);
      publish({ type: 'turn_ended', turnId: 'synthetic-awaiting-turn', data: { stopReason: 'end_turn' } });
      publish({ type: 'turn_started', turnId: 'synthetic-local-turn', data: { trigger: 'prompt' } });
      expect(federationTurnInputs(agentId)).toEqual([]);
    } finally { stopTracking(); }
  });

  it.each(['system', 'input', 'session'] as const)('does not assign a stale confirmed steer to a replacement %s generation', (replacement) => {
    const agentId = `synthetic-stale-steer-${replacement}`;
    const stopTracking = startFederationTurnTracking(agentId);
    let seq = 0;
    const publish = (draft: ChatEventDraft, sessionId = 'synthetic-session') => publishChatEvent({
      v: CHAT_CONTRACT_VERSION, agentId, sessionId, seq: ++seq, ts: seq, ...draft,
    });
    try {
      prepareFederationInput(agentId, input('synthetic-awaiting'))?.accepted('prompt');
      const delayed = prepareFederationInput(agentId, input('synthetic-stale-steer'), 'queued');
      publish({ type: 'turn_started', turnId: 'synthetic-reused-turn', data: { trigger: replacement === 'input' ? 'prompt' : 'system' } });
      publish({ type: 'turn_ended', turnId: 'synthetic-reused-turn', data: { stopReason: 'end_turn' } });
      const sessionId = replacement === 'session' ? 'synthetic-replacement-session' : 'synthetic-session';
      publish({ type: 'turn_started', turnId: 'synthetic-reused-turn', data: { trigger: 'system' } }, sessionId);
      if (replacement === 'session') prepareFederationInput(agentId, input('synthetic-new-session-awaiting'), 'queued')?.accepted('queued');
      delayed?.accepted('steer');
      expect(federationTurnInputs(agentId)).toEqual([]);
      publish({ type: 'turn_ended', turnId: 'synthetic-reused-turn', data: { stopReason: 'end_turn' } }, sessionId);
      publish({ type: 'turn_started', turnId: 'synthetic-next-turn', data: { trigger: 'prompt' } }, sessionId);
      expect(federationTurnInputs(agentId)).toEqual(replacement === 'system' ? [input('synthetic-awaiting')]
        : replacement === 'session' ? [input('synthetic-new-session-awaiting')] : []);
    } finally { stopTracking(); }
  });

  it.each(['ended', 'cleared', 'replaced'] as const)('keeps newly prepared session input through its first start after the old session is %s', (boundary) => {
    const agentId = `synthetic-session-ownership-${boundary}`;
    const stopTracking = startFederationTurnTracking(agentId);
    let seq = 0;
    const publish = (draft: ChatEventDraft, sessionId = 'synthetic-A') => publishChatEvent({
      v: CHAT_CONTRACT_VERSION, agentId, sessionId, seq: ++seq, ts: seq, ...draft,
    });
    try {
      prepareFederationInput(agentId, input('synthetic-old'), 'prompt', false, 'synthetic-A')?.accepted('prompt');
      publish({ type: 'turn_started', turnId: 'synthetic-reused-turn', data: { trigger: 'prompt' } });
      publish({ type: 'turn_ended', turnId: 'synthetic-reused-turn', data: { stopReason: 'end_turn' } });
      const stale = prepareFederationInput(agentId, input('synthetic-stale'), 'queued', false, 'synthetic-A');
      if (boundary === 'ended') publish({ type: 'session_ended', data: { reason: 'stopped' } });
      if (boundary === 'cleared') publish({ type: 'notice', data: { code: 'context_cleared', level: 'info', message: 'Synthetic clear' } }, 'synthetic-B');
      // Explicit dispatch ownership also handles replacement with no terminal event.
      prepareFederationInput(agentId, input('synthetic-new'), 'prompt', false, 'synthetic-B')?.accepted('prompt');
      expect(federationTurnInputs(agentId)).toEqual([input('synthetic-new')]);
      stale?.accepted('queued');
      publish({ type: 'turn_started', turnId: 'synthetic-reused-turn', data: { trigger: 'prompt' } }, 'synthetic-B');
      expect(federationTurnInputs(agentId)).toEqual([input('synthetic-new')]);
      stale?.accepted('steer');
      publish({ type: 'session_ended', data: { reason: 'stopped' } });
      publish({ type: 'turn_ended', turnId: 'synthetic-reused-turn', data: { stopReason: 'end_turn' } });
      expect(federationTurnInputs(agentId)).toEqual([input('synthetic-new')]);
      publish({ type: 'turn_ended', turnId: 'synthetic-reused-turn', data: { stopReason: 'end_turn' } }, 'synthetic-B');
      publish({ type: 'turn_started', turnId: 'synthetic-local-turn', data: { trigger: 'prompt' } }, 'synthetic-B');
      expect(federationTurnInputs(agentId)).toEqual([]);
    } finally { stopTracking(); }
  });

  it('clears a system lifecycle on sleep and preserves later non-chat hook tracking', () => {
    const agentId = 'synthetic-system-sleep';
    const stopTracking = startFederationTurnTracking(agentId);
    try {
      prepareFederationInput(agentId, input('synthetic-old'))?.accepted('prompt');
      publishChatEvent({ v: CHAT_CONTRACT_VERSION, agentId, sessionId: 'synthetic-session', seq: 1, ts: 1,
        type: 'turn_started', turnId: 'synthetic-system-turn', data: { trigger: 'system' } });
      publishAppEvent({ type: 'agent.asleep', agentId });
      expect(federationTurnInputs(agentId)).toEqual([]);
      expect(federationTurnOpen(agentId)).toBe(false);
      prepareFederationInput(agentId, input('synthetic-new'))?.accepted('prompt');
      publishAppEvent({ type: 'turn.started', agentId, via: 'hook', prompt: true });
      expect(federationTurnInputs(agentId)).toEqual([input('synthetic-new')]);
      publishAppEvent({ type: 'turn.ended', agentId, via: 'hook', outcome: 'completed' });
      publishAppEvent({ type: 'turn.started', agentId, via: 'hook', prompt: true });
      expect(federationTurnInputs(agentId)).toEqual([]);
    } finally { stopTracking(); }
  });

  it('does not expose retained ancestry on a system turn without pending input', () => {
    const context = createFederationTurnContext();
    context.prepare(input('synthetic-prior')).accepted('prompt'); context.start(); context.end();
    context.startSystem();
    expect(context.inputs()).toEqual([]);
    context.endSystem();
    expect(context.inputs()).toEqual([input('synthetic-prior')]);
    context.start();
    expect(context.inputs()).toEqual([]);
  });

  it('expires system steers without exposing retained ancestry', () => {
    let now = 1_000;
    const context = createFederationTurnContext(() => now);
    context.prepare(input('synthetic-prior')).accepted('prompt'); context.start();
    context.startSystem();
    context.prepare({ ...input('synthetic-expiring'), expiresAt: now + 1 }, 'steer').accepted('steer');
    expect(context.inputs()).toEqual([{ ...input('synthetic-expiring'), expiresAt: now + 1 }]);
    now += 2;
    expect(context.inputs()).toEqual([]);
    context.endSystem();
    expect(context.inputs()).toEqual([input('synthetic-prior')]);
    context.start();
    expect(context.inputs()).toEqual([]);
  });

  it('separates local identity ambiguity from unresolved foreign ancestry through subsequent turns', () => {
    const context = createFederationTurnContext();
    context.unknownInputOwnership();
    context.start();
    expect(context.ancestryKnown()).toBe(true);
    expect(context.inputs()).toEqual([]);
    context.end();
    const foreign = context.prepare(input('synthetic-uncertain-parent'));
    context.unknownInputOwnership();
    foreign.accepted('prompt');
    expect(context.ancestryKnown()).toBe(false);
    context.start(); context.end(); context.start();
    expect(context.ancestryKnown()).toBe(false);
    expect(context.inputs()).toEqual([]);
    context.startSystem();
    expect(context.ancestryKnown()).toBe(true);
    expect(context.inputs()).toEqual([]);
    context.endSystem();
    expect(context.ancestryKnown()).toBe(false);
    foreign.notSubmitted(); // Positive non-submission evidence revokes only this contribution.
    expect(context.ancestryKnown()).toBe(true);
  });

  it('restores unknown ownership after each repeated system turn inside an unknown open turn, never granting the interrupted work authority', () => {
    const context = createFederationTurnContext();
    context.unknownInputOwnership();
    const interrupted = context.prepare(input('synthetic-interrupted'));
    context.unknownInputOwnership();
    interrupted.accepted('prompt');
    context.start();
    expect(context.ancestryKnown()).toBe(false);
    for (const round of [1, 2]) {
      context.startSystem();
      expect(context.ancestryKnown()).toBe(true);
      expect(context.inputs()).toEqual([]);
      if (round === 1) {
        context.prepare(input('synthetic-system-steer'), 'steer').accepted('steer');
        expect(context.inputs().map((request) => request.id)).toEqual(['synthetic-system-steer']);
      }
      context.endSystem();
      expect(context.ancestryKnown()).toBe(false);
      expect(context.inputs()).toEqual([]);
    }
    context.endSystem(); // A stray end must not launder the interrupted turn's ownership.
    expect(context.ancestryKnown()).toBe(false);
    context.end(); context.start();
    expect(context.ancestryKnown()).toBe(false);
    expect(context.inputs()).toEqual([]);
  });

  it('does not let a late known acceptance taint unrelated local work or stale callbacks restore authority after reset', () => {
    const context = createFederationTurnContext();
    const known = context.prepare(input('synthetic-known-parent'));
    context.start();
    context.unknownInputOwnership();
    known.accepted('prompt');
    context.end(); context.start();
    expect(context.ancestryKnown()).toBe(true);
    expect(context.inputs()).toEqual([]);
    const stale = context.prepare(input('synthetic-stale-parent'), 'queued');
    context.unknownInputOwnership();
    context.clear(); context.ownSession('synthetic-new-session');
    stale.accepted('queued'); stale.accepted('steer'); stale.refused();
    expect(context.ancestryKnown()).toBe(true);
    expect(context.inputs()).toEqual([]);
    const fresh = context.prepare(input('synthetic-new-parent'));
    fresh.accepted('prompt'); context.start();
    stale.notSubmitted();
    expect(context.ancestryKnown()).toBe(true);
    expect(context.inputs()).toEqual([input('synthetic-new-parent')]);
  });

  it.each([false, true])('gives the affected agent a recovery action and a stable internal refusal code (Dispatcher: %s)', (dispatcher) => {
    const agentId = 'synthetic-readable-refusal';
    const stop = startFederationTurnTracking(agentId);
    setDispatcherAgent(agentId, dispatcher);
    try {
      markFederationInputOwnershipUnknown(agentId);
      prepareFederationInput(agentId, input('synthetic-parent'))?.accepted('prompt');
      let failure: unknown;
      try { requireKnownFederationTurnInputs(agentId); } catch (error) { failure = error; }
      expect(failure).toBeInstanceOf(UnknownFederationInputAncestryError);
      expect(failure).toMatchObject({
        code: 'causal_input_ancestry_unknown',
        message: expect.stringContaining(dispatcher ? 'Restart the Dispatcher and try again.' : 'Put this agent to sleep and wake it, then try again.'),
      });
    } finally { setDispatcherAgent(agentId, false); stop(); }
  });

  it('keeps ordinary admission nonthrowing but fences authority readers across session replacement', () => {
    const agentId = 'synthetic-authority-reader';
    const stop = startFederationTurnTracking(agentId);
    try {
      markFederationInputOwnershipUnknown(agentId);
      expect(requireKnownFederationTurnInputs(agentId)).toEqual([]);
      const stale = captureKnownFederationTurnInputs(agentId);
      prepareFederationInput(agentId, input('synthetic-foreign'), 'prompt', false, 'synthetic-old-session')?.accepted('prompt');
      expect(federationTurnInputs(agentId)).toEqual([]);
      expect(federationAncestryKnown(agentId)).toBe(false);
      expect(() => requireKnownFederationTurnInputs(agentId)).toThrow('Causal input ancestry is unknown');
      publishChatEvent({ v: CHAT_CONTRACT_VERSION, agentId, sessionId: 'synthetic-new-session', seq: 1, ts: 1,
        type: 'notice', data: { level: 'info', code: 'context_cleared', message: 'Synthetic reset' } });
      expect(federationAncestryKnown(agentId)).toBe(true);
      expect(requireKnownFederationTurnInputs(agentId)).toEqual([]);
      expect(stale).toThrow('The causal input session changed');
    } finally { stop(); }
  });

  it('revokes an authority snapshot on same-turn ancestry changes and later observed generations', () => {
    const agentId = 'synthetic-ancestry-snapshot';
    const stop = startFederationTurnTracking(agentId);
    let seq = 0;
    const publish = (draft: ChatEventDraft) => publishChatEvent({ v: CHAT_CONTRACT_VERSION, agentId, sessionId: 'synthetic-session', seq: ++seq, ts: seq, ...draft });
    try {
      prepareFederationInput(agentId, input('synthetic-A'))?.accepted('prompt');
      publish({ type: 'turn_started', turnId: 'synthetic-known-turn', data: { trigger: 'prompt' } });
      const old = captureKnownFederationTurnInputs(agentId);
      prepareFederationInput(agentId, input('synthetic-B'), 'steer')?.accepted('steer');
      expect(federationAncestryKnown(agentId)).toBe(true);
      expect(old).toThrow('The causal input ancestry changed');
      const current = captureKnownFederationTurnInputs(agentId);
      publish({ type: 'turn_ended', turnId: 'synthetic-known-turn', data: { stopReason: 'end_turn' } });
      publish({ type: 'turn_started', turnId: 'synthetic-unrelated-turn', data: { trigger: 'prompt' } });
      expect(requireKnownFederationTurnInputs(agentId)).toEqual([]);
      expect(current).toThrow('The causal input session changed');
    } finally { stop(); }
  });

  it('recovers only the proven contribution after unknown ownership, never an unresolved sibling', () => {
    const context = createFederationTurnContext();
    // Both provider histories expose the same starts; neither names the
    // pending local inputs. Their unknown message ownership remains sticky.
    context.unknownInputOwnership(); context.start(); context.end();
    const refused = context.prepare(input('synthetic-refusal'));
    context.unknownInputOwnership();
    refused.refused(); // A generic transport rejection has no non-submission proof.
    expect(context.ancestryKnown()).toBe(false);
    context.start(); context.end();
    expect(context.ancestryKnown()).toBe(false);
    refused.notSubmitted();
    expect(context.ancestryKnown()).toBe(true);
    const first = context.prepare(input('synthetic-correlated-steer'));
    // Repeated causal IDs still represent distinct accepted contributions.
    const sibling = context.prepare(input('synthetic-correlated-steer'), 'queued', true);
    context.unknownInputOwnership();
    context.start();
    first.accepted('steer'); // Exact handle + matching observed generation.
    expect(context.ancestryKnown()).toBe(false);
    sibling.notSubmitted();
    expect(context.ancestryKnown()).toBe(true);
    expect(context.inputs().map(request => request.id)).toEqual(['synthetic-correlated-steer']);
    context.end(); context.start();
    expect(context.inputs()).toEqual([]);
    expect(context.ancestryKnown()).toBe(true);
    const stale = context.prepare(input('synthetic-stale-steer'), 'queued');
    context.unknownInputOwnership();
    context.end(); context.start(); context.end(); context.start();
    stale.accepted('steer'); // A later generation cannot claim this input.
    expect(context.ancestryKnown()).toBe(false);
    expect(context.inputs()).toEqual([]);
  });

  it('preserves tool-derived input through a provider-only receipt and turn end', () => {
    const context = createFederationTurnContext(); context.ownSession('synthetic-tool-session');
    const prompt = context.prepare(input('synthetic-prompt')); const receipt = prompt.receipt;
    prompt.accepted('prompt'); context.start(true, 'chat', 'synthetic-tool-turn');
    context.prepare(input('synthetic-read-output'), 'steer');
    expect(context.confirmTurnReceipt('synthetic-tool-session', 'synthetic-tool-turn', [receipt])).toBe(true);
    expect(context.inputs().map(value => value.id)).toEqual(expect.arrayContaining(['synthetic-prompt', 'synthetic-read-output']));
    context.end();
    expect(context.inputs().map(value => value.id)).toContain('synthetic-read-output');
  });

  it('keeps a captured input that expired before dispatch unknown despite a consumption receipt', () => {
    let clock = 1000; const context = createFederationTurnContext(() => clock);
    context.ownSession('synthetic-expired-session');
    const captured = { ...input('synthetic-expired-dispatch'), expiresAt: 1001 };
    clock = 1002;
    const handle = context.prepare(captured); const receipt = handle.receipt;
    handle.accepted('prompt'); context.start(true, 'chat', 'synthetic-expired-turn');
    expect(context.ancestryKnown()).toBe(false);
    expect(context.confirmTurnReceipt('synthetic-expired-session', 'synthetic-expired-turn', [receipt])).toBe(true);
    expect(context.ancestryKnown()).toBe(false);
    expect(context.settleInputOwnership('synthetic-expired-session', 'synthetic-expired-turn')).toBe(false);
  });

  it('checks captured expiry again at the provider write boundary', () => {
    let clock = 1000; const context = createFederationTurnContext(() => clock);
    const input = context.prepare({ id: 'synthetic-prepared-expiry', expiresAt: 1001 } as FederatedRequest);
    clock = 1002; input.beforeDispatch();
    context.start(); expect(context.ancestryKnown()).toBe(false);
    input.notSubmitted(); expect(context.ancestryKnown()).toBe(true);
  });

  it('identifies only receipt-named contributions and never applies an old receipt to another turn or epoch', () => {
    const context = createFederationTurnContext();
    context.ownSession('synthetic-receipt-session');
    context.unknownInputOwnership();
    const first = context.prepare(input('synthetic-first'));
    const sibling = context.prepare(input('synthetic-sibling'), 'queued', true);
    // Both are registered provider inputs before the CLI can report consumption.
    const firstReceipt = first.receipt; const siblingReceipt = sibling.receipt;
    context.unknownInputOwnership();
    first.accepted('prompt'); sibling.accepted('queued');
    context.start(true, 'chat', 'synthetic-T');
    expect(context.ancestryKnown()).toBe(false);
    expect(context.confirmTurnReceipt('synthetic-receipt-session', 'synthetic-T', [firstReceipt])).toBe(true);
    first.accepted('prompt'); // Late completion cannot re-taint an identified contribution.
    expect(context.inputs().map(value => value.id)).toEqual(['synthetic-first']);
    expect(context.settleInputOwnership('synthetic-receipt-session', 'synthetic-T')).toBe(false);
    context.end();
    expect(context.ancestryKnown()).toBe(false); // Its unresolved sibling still matters.
    context.start(true, 'chat', 'synthetic-U');
    expect(context.confirmTurnReceipt('synthetic-receipt-session', 'synthetic-T', [siblingReceipt])).toBe(false);
    expect(context.ancestryKnown()).toBe(false);
    expect(context.confirmTurnReceipt('synthetic-receipt-session', 'synthetic-U', [siblingReceipt])).toBe(true);
    expect(context.settleInputOwnership('synthetic-receipt-session', 'synthetic-U')).toBe(true);
    context.end();
    context.prepare(input('synthetic-ordinary-after-proof')).accepted('prompt');
    context.start(true, 'chat', 'synthetic-V');
    expect(context.inputs().map(value => value.id)).toEqual(['synthetic-ordinary-after-proof']);
    context.clear(); context.ownSession('synthetic-replacement'); context.start(true, 'chat', 'synthetic-U');
    expect(context.confirmTurnReceipt('synthetic-replacement', 'synthetic-U', [first.receipt])).toBe(false);
    expect(context.inputs()).toEqual([]);
  });

  it('expires captured causal authority exactly, with siblings and late settlements unable to extend it', () => {
    let clock = 1000;
    const context = createFederationTurnContext(() => clock);
    context.unknownInputOwnership();
    const request = { ...input('synthetic-expiring'), expiresAt: 1100 };
    const first = context.prepare(request);
    const second = context.prepare({ ...input('synthetic-later-expiring'), expiresAt: 1200 }, 'queued', true);
    context.unknownInputOwnership(); context.start(); context.end();
    request.expiresAt = 9000; // Caller mutation cannot change the captured contract.
    clock = 1099; expect(context.ancestryKnown()).toBe(false);
    clock = 1100; expect(context.ancestryKnown()).toBe(false); // Second parent is still live.
    first.accepted('queued');
    clock = 1199; expect(context.ancestryKnown()).toBe(false);
    clock = 1200; expect(context.ancestryKnown()).toBe(true);
    second.accepted('prompt'); first.accepted('queued'); first.accepted('steer');
    expect(context.ancestryKnown()).toBe(true);
    expect(context.inputs()).toEqual([]);
    context.start();
    expect(context.inputs()).toEqual([]);
    const unresolved = context.prepare(input('synthetic-without-contractual-expiry'));
    context.unknownInputOwnership(); unresolved.refused();
    clock += FEDERATED_REQUEST_LIMITS.ttl * 2;
    context.start(); context.end();
    expect(context.ancestryKnown()).toBe(false);
    unresolved.notSubmitted();
    expect(context.ancestryKnown()).toBe(true);
  });

  it('retains a bounded overflow lifetime without treating map eviction as recovery', () => {
    let clock = 1000;
    const context = createFederationTurnContext(() => clock);
    context.unknownInputOwnership();
    for (let i = 0; i <= FEDERATED_REQUEST_LIMITS.queued; i++) {
      context.prepare({ ...input(`synthetic-overflow-${i}`), expiresAt: i === 0 ? 1300 : 1100 }, 'queued', true).accepted('queued');
    }
    context.start(); context.end();
    clock = 1100; expect(context.ancestryKnown()).toBe(false);
    clock = 1299; expect(context.ancestryKnown()).toBe(false);
    clock = 1300; expect(context.ancestryKnown()).toBe(true);
    expect(context.inputs()).toEqual([]);
  });

  it('does not leave input metadata on long-lived async tasks created during a wake', async () => {
    let later!: () => void;
    let seen: FederatedRequest | undefined;
    let task!: Promise<void>;
    await withFederationInput(input('wake'), async () => {
      expect(captureFederationInput()).toEqual(input('wake'));
      task = new Promise<void>((resolve) => { later = resolve; }).then(() => { seen = captureFederationInput(); });
    });
    later(); await task;
    expect(seen).toBeUndefined();
  });
  it('tracks a prompt before synchronous tool calls and removes it after its turn', () => {
    const context = createFederationTurnContext();
    const delivery = context.prepare(input('remote'));
    expect(context.inputs()).toEqual([input('remote')]);
    context.start();
    expect(context.inputs()).toEqual([input('remote')]);
    context.end(); delivery.accepted('prompt');
    context.start();
    expect(context.inputs()).toEqual([]);
  });
  it('keeps steered inputs in the current turn and queued inputs in the next', () => {
    const context = createFederationTurnContext(); context.start();
    context.prepare(input('steer')).accepted('steer');
    context.prepare(input('queue')).accepted('queued');
    expect(context.inputs()).toEqual([input('steer')]);
    context.end(); context.start();
    expect(context.inputs()).toEqual([input('queue')]);
    context.end(); context.start(); expect(context.inputs()).toEqual([]);
  });
  it('preserves causation through Stop and a following tool continuation', () => {
    const context = createFederationTurnContext();
    context.prepare(input('remote')).accepted('prompt'); context.start(false, 'hook');
    context.end(); context.start(false, 'hook');
    expect(context.inputs()).toEqual([input('remote')]);
    context.start(true, 'hook'); expect(context.inputs()).toEqual([]);
  });
  it('expires stuck terminal readiness after inactivity while preserving continuation ancestry', () => {
    let now = 1_000; const context = createFederationTurnContext(() => now);
    context.prepare(input('remote')).accepted('prompt'); context.start(false, 'hook');
    expect(context.isOpen()).toBe(true); now += 5 * 60_000 + 1;
    expect(context.isOpen()).toBe(false); expect(context.inputs()).toEqual([input('remote')]);
    context.start(false, 'hook'); expect(context.inputs()).toEqual([input('remote')]);
  });
  it('caps and expires pending input, and replaces hookless prompt history instead of ratcheting', () => {
    let now = 1_000; const context = createFederationTurnContext(() => now);
    for (let i = 0; i < 200; i++) context.prepare(input(`queued-${i}`), 'queued', true).accepted('queued');
    expect(context.inputs()).toHaveLength(30);
    now += 5 * 60_000 + 1; expect(context.isOpen()).toBe(false); expect(context.inputs()).toHaveLength(30);
    context.start(false, 'hook'); expect(context.inputs()).toHaveLength(30);
    context.clear();
    for (let i = 0; i < 200; i++) context.prepare(input(`prompt-${i}`)).accepted('prompt');
    expect(context.inputs()).toEqual([input('prompt-199')]);
    now += 7 * 24 * 60 * 60_000 + 1; expect(context.inputs()).toEqual([]);
  });
  it('combines delivered items and drops refused input and closed sessions', () => {
    const context = createFederationTurnContext();
    context.prepare(input('one')).accepted('prompt');
    context.prepare(input('refused'), 'prompt', true).refused();
    context.prepare(input('two'), 'prompt', true).accepted('woke'); context.start();
    expect(context.inputs()).toEqual([input('one'), input('two')]);
    context.prepare(input('pending')).accepted('queued');
    context.clear(); context.start(); expect(context.inputs()).toEqual([]);
  });

  it('tracks AsyncLocalStorage scope across sync returns, sync throws, and leaked microtasks', async () => {
    expect(hasFederationInputScope()).toBe(false);
    expect(captureFederationInputs()).toEqual([]);

    let leakedFromSync!: Promise<{ active: boolean; inputs: readonly FederatedRequest[] }>;
    const syncValue = withFederationInputs([input('s1'), input('s2')], () => {
      expect(hasFederationInputScope()).toBe(true);
      expect(captureFederationInputs()).toEqual([input('s1'), input('s2')]);
      leakedFromSync = Promise.resolve().then(() => ({
        active: hasFederationInputScope(),
        inputs: captureFederationInputs(),
      }));
      return 'sync-ok';
    });
    expect(syncValue).toBe('sync-ok');
    expect(hasFederationInputScope()).toBe(false);
    expect(await leakedFromSync).toEqual({ active: false, inputs: [] });

    // Async deliver keeps scope active across awaits until the returned promise settles.
    const asyncSeen = await withFederationInput(input('async-keep'), async () => {
      await Promise.resolve();
      return { active: hasFederationInputScope(), captured: captureFederationInput() };
    });
    expect(asyncSeen).toEqual({ active: true, captured: input('async-keep') });
    expect(hasFederationInputScope()).toBe(false);

    let leakedFromThrow!: Promise<{ active: boolean; inputs: readonly FederatedRequest[] }>;
    expect(() => withFederationInput(input('boom'), () => {
      expect(hasFederationInputScope()).toBe(true);
      leakedFromThrow = Promise.resolve().then(() => ({
        active: hasFederationInputScope(),
        inputs: captureFederationInputs(),
      }));
      throw new Error('sync-failure');
    })).toThrow('sync-failure');
    expect(hasFederationInputScope()).toBe(false);
    expect(await leakedFromThrow).toEqual({ active: false, inputs: [] });
  });

  it('compacts shallowest pending parents first so deep causal ancestry survives queue cap', () => {
    const context = createFederationTurnContext();
    const deep = { id: 'deep-parent', cause: { rootId: 'r', depth: 9 } } as FederatedRequest;
    const mid = { id: 'mid-parent', cause: { rootId: 'r', depth: 4 } } as FederatedRequest;
    context.prepare(deep, 'queued', true);
    context.prepare(mid, 'queued', true);
    for (let i = 0; i < FEDERATED_REQUEST_LIMITS.queued; i++) {
      // Missing cause must sort as depth 0 (shallowest), never NaN that would leave deep at index 0.
      context.prepare({ id: `shallow-${i}` } as FederatedRequest, 'queued', true);
    }
    const ids = context.inputs().map((r) => r.id);
    expect(ids).toHaveLength(FEDERATED_REQUEST_LIMITS.queued);
    expect(ids).toContain('deep-parent');
    expect(ids).toContain('mid-parent');
  });

  it('enforces exact expiry boundaries for pending, active, system, provisional steer, and stale hook turns', () => {
    let clock = 200_000;
    const context = createFederationTurnContext(() => clock);

    // Pending explicit expiresAt expires before ttl at exact now === expiresAt.
    context.prepare({ ...input('short-pending'), expiresAt: clock + 50 }, 'queued', true);
    expect(context.isOpen()).toBe(true);
    clock += 49;
    expect(context.inputs().map((r) => r.id)).toEqual(['short-pending']);
    clock += 1;
    expect(context.inputs()).toEqual([]);

    // Exact HOOK_TURN_STALE_MS boundary for pending isOpen().
    context.prepare(input('stale-pending'), 'queued', true);
    clock += HOOK_TURN_STALE_MS - 1;
    expect(context.isOpen()).toBe(true);
    clock += 1;
    expect(context.isOpen()).toBe(false);
    context.clear();

    // Terminal hook turn staleness and monotonic touch().
    context.prepare(input('hook-work')).accepted('prompt');
    context.start(false, 'hook');
    context.touch(clock + 1_000);
    context.touch(clock - 50_000); // Out-of-order older timestamp must not rewind activity.
    clock += 1_000 + HOOK_TURN_STALE_MS - 1;
    expect(context.isOpen()).toBe(true);
    clock += 1;
    expect(context.isOpen()).toBe(false);
    context.clear();

    // System steer expires at exact expiresAt === now().
    context.startSystem();
    context.prepare({ ...input('sys-exact'), expiresAt: clock + 10 }, 'steer').accepted('steer');
    clock += 9;
    expect(context.inputs().map((r) => r.id)).toEqual(['sys-exact']);
    clock += 1;
    expect(context.inputs()).toEqual([]);
    context.endSystem();

    // Provisional steer expires at exact expiresAt === now(), while unbounded provisional steer stays live.
    context.ownSession('sess-prov');
    context.start(true, 'chat', 'turn-prov');
    const expSteer = context.prepare({ ...input('prov-exp'), expiresAt: clock + 20 }, 'steer');
    void expSteer.receipt;
    expSteer.accepted('steer');
    const keepSteer = context.prepare(input('prov-keep'), 'steer');
    void keepSteer.receipt;
    keepSteer.accepted('steer');
    clock += 19;
    expect(context.inputs().map((r) => r.id)).toEqual(['prov-exp', 'prov-keep']);
    clock += 1;
    expect(context.inputs().map((r) => r.id)).toEqual(['prov-keep']);
    // Clearing removes provisionalSteers and expiredDispatches completely.
    const expiredAtDispatch = context.prepare({ ...input('exp-disp'), expiresAt: clock }, 'queued', true);
    expiredAtDispatch.beforeDispatch();
    expect(context.ancestryKnown()).toBe(false);
    context.clear();
    expect(context.ancestryKnown()).toBe(true);
    expect(context.inputs()).toEqual([]);
  });

  it('handles non-finite deadlines, exact deadline cutoff, and exact uncertainAncestry overflow eviction', () => {
    let clock = 1_000;
    const context = createFederationTurnContext(() => clock);
    context.unknownInputOwnership();

    // Already-expired deadline (deadline === now) in uncertain() must not evict live entries into overflow.
    context.clear();
    clock = 1_000;
    context.unknownInputOwnership();
    const liveHandles: Array<ReturnType<typeof context.prepare>> = [];
    for (let i = 0; i < FEDERATED_REQUEST_LIMITS.queued; i++) {
      const h = context.prepare({ ...input(`live-${i}`), expiresAt: 2_000 }, 'queued', true);
      h.accepted('queued');
      liveHandles.push(h);
    }
    const boundary = context.prepare({ ...input('boundary-uncertain'), expiresAt: 1_050 }, 'queued', true);
    clock = 1_050;
    boundary.accepted('prompt'); // deadline === now(): must return without evicting live-0 to overflow.
    for (const h of liveHandles) h.notSubmitted();
    expect(context.ancestryKnown()).toBe(true);

    // Non-finite negative infinity expiresAt is treated as Infinity (fail closed), not silently dropped as expired.
    context.clear();
    const nonFinite = context.prepare({ ...input('neg-inf'), expiresAt: -Infinity }, 'queued', true);
    context.unknownInputOwnership();
    expect(context.ancestryKnown()).toBe(false);
    nonFinite.notSubmitted();
    expect(context.ancestryKnown()).toBe(true);

    // Exactly FEDERATED_REQUEST_LIMITS.queued entries do NOT overflow into ancestryOverflowUntil.
    context.clear();
    clock = 2_000;
    const handles: Array<ReturnType<typeof context.prepare>> = [];
    for (let i = 0; i < FEDERATED_REQUEST_LIMITS.queued; i++) {
      const h = context.prepare({ ...input(`exact-${i}`), expiresAt: i === 0 ? 3_000 : 2_100 }, 'queued', true);
      handles.push(h);
    }
    context.unknownInputOwnership();
    for (const h of handles) h.notSubmitted();
    expect(context.ancestryKnown()).toBe(true);

    // Overflowing by 2 evicts both oldest entries (deleting the first so the second is evicted next).
    context.clear();
    clock = 2_000;
    context.unknownInputOwnership();
    const h0 = context.prepare({ ...input('ov-0'), expiresAt: 2_300 }, 'queued', true);
    h0.accepted('queued');
    const h1 = context.prepare({ ...input('ov-1'), expiresAt: 2_500 }, 'queued', true);
    h1.accepted('queued');
    const rest: Array<ReturnType<typeof context.prepare>> = [];
    for (let i = 0; i < FEDERATED_REQUEST_LIMITS.queued; i++) {
      const h = context.prepare({ ...input(`ov-rest-${i}`), expiresAt: 2_100 }, 'queued', true);
      h.accepted('queued');
      rest.push(h);
    }
    // Both h0 and h1 were evicted into ancestryOverflowUntil (2_500); revoking h1 cannot clear overflow.
    h0.notSubmitted();
    h1.notSubmitted();
    for (const h of rest) h.notSubmitted();
    clock = 2_400;
    expect(context.ancestryKnown()).toBe(false);
    clock = 2_500;
    expect(context.ancestryKnown()).toBe(true);
  });

  it('rejects turn receipts only on matching open turns and validates every confirmTurnReceipt/settleInputOwnership guard', () => {
    const context = createFederationTurnContext();
    context.ownSession('sess-1');
    const identified = context.prepare(input('id-1'));
    const identifiedReceipt = identified.receipt;
    identified.accepted('prompt');
    context.start(true, 'chat', 'turn-1');

    // Wrong session, wrong turn, or closed turn must NOT taint ownership.
    context.rejectTurnReceipt('wrong-sess', 'turn-1');
    context.rejectTurnReceipt('sess-1', 'wrong-turn');
    expect(context.ancestryKnown()).toBe(true);

    // Matching open turn taints turnOwnershipUnknown and marks unidentified pending items uncertain.
    const pendingUnidentified = context.prepare(input('pend-unid'), 'queued', true);
    pendingUnidentified.accepted('queued');
    context.rejectTurnReceipt('sess-1', 'turn-1');
    expect(context.ancestryKnown()).toBe(false);
    // settleInputOwnership fails while turnOwnershipUnknown is true.
    expect(context.settleInputOwnership('sess-1', 'turn-1')).toBe(false);
    context.end();
    // Closed turn rejectTurnReceipt is a no-op; pendingUnidentified stays uncertain until revoked.
    context.rejectTurnReceipt('sess-1', 'turn-1');
    expect(context.ancestryKnown()).toBe(false);
    pendingUnidentified.notSubmitted();
    expect(context.ancestryKnown()).toBe(true);

    // confirmTurnReceipt guards: wrong session/turn, closed, system, mixed valid+invalid receipts.
    context.clear();
    context.ownSession('sess-2');
    const a = context.prepare(input('a'));
    const b = context.prepare(input('b'), 'queued', true);
    const rA = a.receipt;
    const otherCtx = createFederationTurnContext();
    const foreignReceipt = otherCtx.prepare(input('foreign')).receipt;
    const unsubmitted = context.prepare(input('unsub'), 'queued', true);
    const unsubReceipt = unsubmitted.receipt;
    unsubmitted.notSubmitted();

    expect(context.confirmTurnReceipt('sess-2', 't2', [rA])).toBe(false); // !open
    context.start(true, 'chat', 't2');
    expect(context.confirmTurnReceipt('wrong', 't2', [rA])).toBe(false);
    expect(context.confirmTurnReceipt('sess-2', 'wrong', [rA])).toBe(false);
    expect(context.confirmTurnReceipt('sess-2', 't2', [rA, foreignReceipt])).toBe(false); // mixed valid + foreign
    expect(context.confirmTurnReceipt('sess-2', 't2', [rA, unsubReceipt])).toBe(false); // mixed valid + notSubmitted

    context.startSystem();
    expect(context.confirmTurnReceipt('sess-2', 't2', [rA])).toBe(false); // system === true
    expect(context.settleInputOwnership('sess-2', 't2')).toBe(false); // system === true
    context.endSystem();

    // Provisional steer + pending receipt cleanup via confirmTurnReceipt.
    const steer = context.prepare(input('steer-prov'), 'steer');
    const rSteer = steer.receipt;
    steer.accepted('steer');
    expect(context.settleInputOwnership('sess-2', 't2')).toBe(false); // provisionalSteers.size > 0
    const queued = context.prepare(input('queued-rcpt'), 'queued', true);
    const rQueued = queued.receipt;
    queued.accepted('queued');
    expect(context.confirmTurnReceipt('sess-2', 't2', [rA, rSteer, rQueued], false)).toBe(true);
    expect(context.ancestryKnown()).toBe(false); // authorityKnown = false
    expect(context.settleInputOwnership('sess-2', 't2')).toBe(false);
    expect(context.confirmTurnReceipt('sess-2', 't2', [rA, rSteer, rQueued], true)).toBe(true);
    expect(context.settleInputOwnership('sess-2', 't2')).toBe(true);
    // Settling wrong session/turn or while nextTurnOwnershipUnknown is set fails.
    expect(context.settleInputOwnership('wrong', 't2')).toBe(false);
    expect(context.settleInputOwnership('sess-2', 'wrong')).toBe(false);
    context.unknownTurnOwnership();
    expect(context.settleInputOwnership('sess-2', 't2')).toBe(false);
    expect(context.ancestryKnown()).toBe(false);
    context.end();
    expect(context.settleInputOwnership('sess-2', 't2')).toBe(false); // !open
    // Pending queued-rcpt was removed by confirmTurnReceipt, so it does not reappear on next turn.
    context.start(true, 'chat', 't3');
    expect(context.ancestryKnown()).toBe(false); // nextTurnOwnershipUnknown moved to turnOwnershipUnknown
    context.end();
    expect(context.ancestryKnown()).toBe(true);
    expect(context.inputs()).toEqual([]);

    // An already-identified contribution re-queued into pending must not re-taint reject/unknown/settle/start.
    context.clear();
    context.ownSession('sess-id-pend');
    context.start(true, 'chat', 't-id');
    const idSteer = context.prepare(input('already-id'), 'steer');
    const rIdSteer = idSteer.receipt;
    expect(context.confirmTurnReceipt('sess-id-pend', 't-id', [rIdSteer])).toBe(true);
    idSteer.accepted('queued'); // Re-enters pending with identified === true.
    expect(context.settleInputOwnership('sess-id-pend', 't-id')).toBe(true);
    context.unknownInputOwnership();
    expect(context.ancestryKnown()).toBe(true);
    context.rejectTurnReceipt('sess-id-pend', 't-id');
    context.end();
    context.start(true, 'chat', 't-id2');
    context.end();
    // Once pending drains on t-id2, ancestry stays known because already-id was never added to uncertainAncestry.
    expect(context.ancestryKnown()).toBe(true);

    // Unidentified pending item prepared AFTER unknownInputOwnership is marked uncertain on start().
    context.clear();
    context.unknownInputOwnership();
    const latePend = context.prepare(input('late-pend'));
    context.start();
    context.end();
    expect(context.ancestryKnown()).toBe(false);
    latePend.notSubmitted();
    expect(context.ancestryKnown()).toBe(true);
    void b; void identifiedReceipt;
  });

  it('handles delivery downgrades, repeated startSystem, expired active turn end, and promptDelivery', () => {
    let clock = 5_000;
    const context = createFederationTurnContext(() => clock);

    // Repeated startSystem while already in system must preserve ownershipKnownBeforeSystem=false.
    context.unknownInputOwnership();
    context.prepare(input('sys-interrupted')).accepted('prompt');
    context.start();
    expect(context.ancestryKnown()).toBe(false);
    context.startSystem();
    context.startSystem(); // Must not overwrite ownershipKnownBeforeSystem with true!
    context.endSystem();
    expect(context.ancestryKnown()).toBe(false);
    context.clear();

    // Stray endSystem() outside a system turn must not restore an earlier true ownershipKnownBeforeSystem.
    context.start();
    context.startSystem(); // captures ownershipKnownBeforeSystem = true
    context.endSystem();
    context.end();
    context.unknownInputOwnership();
    context.prepare(input('stray-end-sys')).accepted('prompt');
    context.start();
    expect(context.ancestryKnown()).toBe(false);
    context.endSystem(); // !system -> must not launder currentInputOwnershipKnown back to true!
    expect(context.ancestryKnown()).toBe(false);
    context.clear();

    // System turn prepare('steer') exposes immediately without leaving in pending, while 'queued' stays hidden until next prompt.
    context.startSystem();
    const sysImmediateSteer = context.prepare(input('sys-imm'), 'steer');
    const sysQueued = context.prepare(input('sys-q'), 'queued');
    expect(context.inputs().map((r) => r.id)).toEqual(['sys-imm']);
    // Downgrading system steer to queued or prompt removes it from systemActive.
    sysImmediateSteer.accepted('queued');
    expect(context.inputs()).toEqual([]);
    const sysSteerToPrompt = context.prepare(input('sys-p'), 'steer');
    expect(context.inputs().map((r) => r.id)).toEqual(['sys-p']);
    sysSteerToPrompt.accepted('prompt');
    expect(context.inputs()).toEqual([]);
    const sysOnlySteer = context.prepare(input('sys-only'), 'steer');
    expect(context.inputs().map((r) => r.id)).toEqual(['sys-only']);
    context.endSystem();
    context.start();
    expect(context.inputs().map((r) => r.id)).toEqual(['sys-q', 'sys-imm', 'sys-p']);
    void sysQueued; void sysOnlySteer;
    context.clear();

    // beforeDispatch() checks exact expiresAt === now() boundary, ignores future expiresAt, and ignores stale epochs.
    const futureDisp = context.prepare({ ...input('bd-future'), expiresAt: clock + 10 }, 'prompt');
    futureDisp.beforeDispatch();
    expect(context.ancestryKnown()).toBe(true);
    clock += 10;
    futureDisp.beforeDispatch();
    expect(context.ancestryKnown()).toBe(false);
    context.clear();
    expect(context.ancestryKnown()).toBe(true);
    futureDisp.beforeDispatch(); // Stale epoch -> must not taint!
    expect(context.ancestryKnown()).toBe(true);

    // Accepted steer on idle -> system generation clears uncertainAncestry and marks identified;
    // stale-generation steer taints only when inputOwnershipUnknown && !identified.
    context.clear();
    context.unknownInputOwnership();
    const idleToSys = context.prepare(input('idle-to-sys'), 'queued');
    context.unknownInputOwnership();
    context.startSystem();
    idleToSys.accepted('steer');
    context.endSystem();
    expect(context.ancestryKnown()).toBe(true);

    // Stale-generation steer when inputOwnershipUnknown is false does NOT taint.
    context.clear();
    const staleSafe = context.prepare(input('stale-safe'), 'queued');
    context.start(); context.end(); context.start();
    staleSafe.accepted('steer');
    expect(context.ancestryKnown()).toBe(true);

    // Stale-generation steer when inputOwnershipUnknown is true and UNIDENTIFIED DOES taint,
    // whereas an ALREADY-identified steer on a later generation does NOT taint.
    context.clear();
    context.ownSession('sess-stale-id');
    context.start(true, 'chat', 't-s1');
    const idBeforeStale = context.prepare(input('id-before-stale'), 'steer');
    const rIdBeforeStale = idBeforeStale.receipt;
    expect(context.confirmTurnReceipt('sess-stale-id', 't-s1', [rIdBeforeStale])).toBe(true);
    const unidStale = context.prepare(input('unid-stale'), 'steer');
    context.unknownInputOwnership();
    context.end(); context.start(true, 'chat', 't-s2'); context.end();
    expect(context.ancestryKnown()).toBe(true);
    idBeforeStale.accepted('steer');
    expect(context.ancestryKnown()).toBe(true);
    unidStale.accepted('steer');
    expect(context.ancestryKnown()).toBe(false);
    unidStale.notSubmitted();
    expect(context.ancestryKnown()).toBe(true);

    // notSubmitted() removes provisionalSteers so settleInputOwnership succeeds.
    context.clear();
    context.ownSession('sess-ns');
    context.start(true, 'chat', 't-ns');
    const provNs = context.prepare(input('prov-ns'), 'steer');
    void provNs.receipt;
    provNs.accepted('steer');
    expect(context.settleInputOwnership('sess-ns', 't-ns')).toBe(false);
    provNs.notSubmitted();
    expect(context.inputs()).toEqual([]);
    expect(context.settleInputOwnership('sess-ns', 't-ns')).toBe(true);
    context.clear();

    // Active expired dispatch that IS identified clears on end(), whereas unidentified stays tainted.
    context.ownSession('sess-exp');
    const expIdentified = context.prepare({ ...input('exp-id'), expiresAt: clock }, 'prompt');
    const rExp = expIdentified.receipt;
    expIdentified.accepted('prompt');
    context.start(true, 'chat', 't-exp');
    expect(context.confirmTurnReceipt('sess-exp', 't-exp', [rExp])).toBe(true);
    expect(context.ancestryKnown()).toBe(false); // still in expiredDispatches until end()
    context.end();
    expect(context.ancestryKnown()).toBe(true);

    // Unidentified expired dispatch does NOT clear on end().
    const expUnid = context.prepare({ ...input('exp-unid'), expiresAt: clock }, 'prompt');
    context.unknownInputOwnership();
    expUnid.accepted('prompt');
    context.start(true, 'chat', 't-exp2');
    context.end();
    expect(context.ancestryKnown()).toBe(false);
    context.clear();

    // Steer prepared during open turn downgraded to 'queued' or 'prompt' on same turn moves back to pending.
    context.start();
    const downgradedQueued = context.prepare(input('dg-q'), 'steer');
    expect(context.inputs().map((r) => r.id)).toEqual(['dg-q']);
    downgradedQueued.accepted('queued');
    expect(context.inputs()).toEqual([]);
    context.end();
    context.start();
    expect(context.inputs().map((r) => r.id)).toEqual(['dg-q']);

    const downgradedPrompt = context.prepare(input('dg-p'), 'steer');
    expect(context.inputs().map((r) => r.id)).toContain('dg-p');
    downgradedPrompt.accepted('prompt');
    expect(context.inputs().map((r) => r.id)).toEqual(['dg-q']);
    context.end();
    context.start();
    expect(context.inputs().map((r) => r.id)).toEqual(['dg-p']);

    // Steer prepared during open turn downgraded to 'prompt' AFTER a new turn started marks uncertain + turnOwnershipUnknown.
    const lateDowngrade = context.prepare(input('late-dg'), 'steer');
    context.end();
    context.start();
    lateDowngrade.accepted('prompt');
    expect(context.ancestryKnown()).toBe(false);
    context.end();
    expect(context.ancestryKnown()).toBe(false);
    lateDowngrade.notSubmitted();
    expect(context.ancestryKnown()).toBe(true);

    // refused() removes active only on same start, not after a subsequent start.
    const stayActive = context.prepare(input('stay-active'), 'prompt');
    context.start();
    stayActive.refused(); // started !== atStart -> keeps active
    expect(context.inputs().map((r) => r.id)).toEqual(['stay-active']);
    const dropActive = context.prepare(input('drop-active'), 'steer');
    dropActive.refused(); // started === atStart -> drops active
    expect(context.inputs().map((r) => r.id)).toEqual(['stay-active']);

    // promptDelivery() clears pending only when !open.
    context.prepare(input('kept-while-open'), 'queued', true);
    context.promptDelivery();
    context.end();
    expect(context.inputs().map((r) => r.id)).toContain('kept-while-open');
    context.prepare(input('cleared-when-closed'), 'queued', true);
    context.promptDelivery();
    context.start();
    expect(context.inputs()).toEqual([]);
  });

  it('covers module-level tracking wrappers, untracked defaults, hook activity touch, and prepareFederationInputs', () => {
    const unknownAgent = 'synthetic-untracked-agent';
    expect(federationTurnOpen(unknownAgent)).toBe(false);
    expect(federationTurnInputs(unknownAgent)).toEqual([]);
    expect(federationAncestryKnown(unknownAgent)).toBe(true);
    expect(confirmFederationTurnInputReceipt(unknownAgent, 's', 't', [])).toBe(false);
    expect(settleFederationInputOwnership(unknownAgent, 's', 't')).toBe(false);
    expect(prepareFederationInput(unknownAgent, undefined)).toBeUndefined();

    // markFederationTurnOwnershipUnknown auto-starts tracking and preserves an existing context.
    const agentId = 'synthetic-wrappers-agent';
    const sessionOnlyAgent = 'synthetic-session-only-agent';
    try {
      // prepareFederationInput default append=false replaces prior pending input.
      prepareFederationInput(agentId, input('replaced-by-default'));
      prepareFederationInput(agentId, input('kept-by-default'));
      expect(federationTurnInputs(agentId)).toEqual([input('kept-by-default')]);
      // markFederationTurnOwnershipUnknown on an already-tracked agent preserves existing context.
      markFederationTurnOwnershipUnknown(agentId);
      expect(federationAncestryKnown(agentId)).toBe(false);
      // prepareFederationInputs with multiple requests replaces prior pending and appends subsequent ones (i > 0).
      const handles = prepareFederationInputs(agentId, [input('batch-1'), input('batch-2')], 'prompt', 'sess-w');
      expect(handles).toHaveLength(2);
      // Confirming via wrapper fires listeners only when authorityKnown is true (and defaults authorityKnown to true).
      const observed: string[][] = [];
      const unsub = onFederationTurnInput((id, reqs) => {
        if (id === agentId) observed.push(reqs.map((r) => r.id));
      });
      const r1 = handles[0]!.receipt;
      const r2 = handles[1]!.receipt;
      publishChatEvent({
        v: CHAT_CONTRACT_VERSION, agentId, sessionId: 'sess-w', seq: 1, ts: 1,
        type: 'turn_started', turnId: 'turn-w', data: { trigger: 'prompt' },
      });
      expect(confirmFederationTurnInputReceipt(agentId, 'sess-w', 'turn-w', [r1, r2], false)).toBe(true);
      expect(observed).toHaveLength(1); // Only the turn_started event, NOT the authorityKnown=false receipt.
      expect(confirmFederationTurnInputReceipt(agentId, 'sess-w', 'turn-w', [r1, r2])).toBe(true); // Default authorityKnown=true
      expect(federationAncestryKnown(agentId)).toBe(true);
      expect(observed).toHaveLength(2);
      expect(observed[1]).toEqual(['batch-1', 'batch-2']);
      expect(settleFederationInputOwnership(agentId, 'sess-w', 'turn-w')).toBe(true);

      // Valid snapshot re-check succeeds when ancestry is unchanged.
      const checkSnapshot = captureKnownFederationTurnInputs(agentId);
      expect(checkSnapshot().map((r) => r.id)).toEqual(['batch-1', 'batch-2']);

      // Unsubscribing removes the listener so subsequent turn_started events are not delivered to it.
      unsub();
      rejectFederationTurnInputReceipt(agentId, 'sess-w', 'turn-w');
      expect(federationAncestryKnown(agentId)).toBe(false);

      publishChatEvent({
        v: CHAT_CONTRACT_VERSION, agentId, sessionId: 'sess-w', seq: 2, ts: 2,
        type: 'turn_ended', turnId: 'turn-w', data: { stopReason: 'end_turn' },
      });
      publishChatEvent({
        v: CHAT_CONTRACT_VERSION, agentId, sessionId: 'sess-w', seq: 3, ts: 3,
        type: 'turn_started', turnId: 'turn-w2', data: { trigger: 'prompt' },
      });
      expect(observed).toHaveLength(2);
      publishChatEvent({
        v: CHAT_CONTRACT_VERSION, agentId, sessionId: 'sess-w', seq: 4, ts: 4,
        type: 'turn_ended', turnId: 'turn-w2', data: { stopReason: 'end_turn' },
      });

      // Empty prompt clears pending, empty queued does not; sessionId auto-starts tracking and undefined preserves session.
      prepareFederationInputs(sessionOnlyAgent, [], 'prompt', 'sess-only');
      const sessHandles = prepareFederationInputs(sessionOnlyAgent, [input('s-item')], 'prompt');
      publishChatEvent({
        v: CHAT_CONTRACT_VERSION, agentId: sessionOnlyAgent, sessionId: 'sess-only', seq: 1, ts: 1,
        type: 'turn_started', turnId: 't-only', data: { trigger: 'prompt' },
      });
      expect(confirmFederationTurnInputReceipt(sessionOnlyAgent, 'sess-only', 't-only', [sessHandles[0]!.receipt])).toBe(true);

      prepareFederationInputs(agentId, [input('pending-clear')], 'queued', 'sess-w');
      prepareFederationInputs(agentId, [], 'queued', 'sess-w');
      expect(federationTurnInputs(agentId).map((r) => r.id)).toContain('pending-clear');
      prepareFederationInputs(agentId, [], 'prompt', 'sess-w');
      expect(federationTurnInputs(agentId).map((r) => r.id)).not.toContain('pending-clear');

      // Hook activity touches turn timestamp via federationTurnOpen to extend staleness past original start.
      const baseNow = Date.now();
      let fakeNow = baseNow;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
      try {
        const hookAgent = 'synthetic-hook-touch';
        const stopHook = startFederationTurnTracking(hookAgent);
        try {
          publishAppEvent({ type: 'turn.started', agentId: hookAgent, via: 'hook', prompt: true });
          fakeNow = baseNow + HOOK_TURN_STALE_MS - 100;
          publishFromHookEvent(hookAgent, { kind: 'pre_tool', rawName: 'PreToolUse' }, fakeNow);
          fakeNow = baseNow + HOOK_TURN_STALE_MS + 50;
          expect(federationTurnOpen(hookAgent)).toBe(true);
          forgetHookTurn(hookAgent);
          fakeNow = baseNow + HOOK_TURN_STALE_MS * 2 + 100;
          expect(federationTurnOpen(hookAgent)).toBe(false);
        } finally {
          forgetHookTurn(hookAgent);
          stopHook();
        }
      } finally {
        nowSpy.mockRestore();
      }

      // Replacing tracker protects the newer tracker from an older stop function.
      const stopFirst = startFederationTurnTracking(agentId);
      const stopSecond = startFederationTurnTracking(agentId);
      prepareFederationInput(agentId, input('kept-after-old-stop'))?.accepted('prompt');
      stopFirst();
      expect(federationTurnInputs(agentId)).toEqual([input('kept-after-old-stop')]);
      stopSecond();
      expect(federationTurnInputs(agentId)).toEqual([]);
    } finally {
      forgetHookTurn(agentId);
      publishAppEvent({ type: 'agent.deleted', agentId, projectPath: '/fake' });
      publishAppEvent({ type: 'agent.deleted', agentId: sessionOnlyAgent, projectPath: '/fake' });
    }
  });

  it('isolates throwing onFederationTurnInput listeners so remaining listeners still receive turn inputs', () => {
    const agentId = 'synthetic-throwing-turn-listener';
    const stopTracking = startFederationTurnTracking(agentId);
    const seen: string[][] = [];
    const stopBroken = onFederationTurnInput(() => { throw new Error('broken turn input listener'); });
    const stopSurviving = onFederationTurnInput((id, inputs) => {
      if (id === agentId) seen.push(inputs.map((item) => item.id));
    });
    try {
      prepareFederationInput(agentId, input('req-1'))?.accepted('prompt');
      expect(() => publishAppEvent({ type: 'turn.started', agentId, via: 'hook', prompt: true })).not.toThrow();
      expect(seen).toEqual([['req-1']]);
    } finally {
      stopBroken();
      stopSurviving();
      stopTracking();
      forgetHookTurn(agentId);
    }
  });
});
