import { describe, expect, it } from 'vitest';
import { FEDERATED_REQUEST_LIMITS } from '../../shared/dispatcher-federation-requests';
import { CHAT_CONTRACT_VERSION, type ChatEventDraft } from '../../shared/chat';
import { publishChatEvent } from './agent-runtime/chat-event-bus';
import type { FederatedRequest } from '../../shared/dispatcher-federation-requests';
import { UnknownFederationInputAncestryError, captureFederationInput, createFederationTurnContext, withFederationInput, federationAncestryKnown, requireKnownFederationTurnInputs, captureKnownFederationTurnInputs, markFederationInputOwnershipUnknown, onFederationTurnInput, prepareFederationInput, startFederationTurnTracking, federationTurnInputs, federationTurnOpen } from './dispatcher-federation-context';
import { setDispatcherAgent } from './clubhouse-mcp/dispatcher-gate';
import { publishAppEvent } from './app-event-bus';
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

  it.each(['older-separate', 'coalesced-debt'])('recovers only the proven contribution after %s, never an unresolved sibling', () => {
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
});
