/** Main-only provenance of input actually delivered into an agent turn. */
import { AsyncLocalStorage } from 'async_hooks';
import { FEDERATED_REQUEST_LIMITS, type FederatedRequest } from '../../shared/dispatcher-federation-requests';
import type { MessageDelivery } from '../../shared/chat';
import { isTrackedDispatcher } from './clubhouse-mcp/dispatcher-gate';
import { onChatEvent } from './agent-runtime/chat-event-bus';
import { HOOK_TURN_STALE_MS, hookTurnActivity, onAppEvent } from './app-event-bus';

const input = new AsyncLocalStorage<{ requests: readonly FederatedRequest[]; active: boolean }>();
export function hasFederationInputScope(): boolean { return input.getStore()?.active === true; }
export function captureFederationInputs(): readonly FederatedRequest[] {
  const scope = input.getStore();
  return scope?.active ? scope.requests : [];
}
export function captureFederationInput(): FederatedRequest | undefined { return captureFederationInputs()[0]; }
export function withFederationInputs<T>(requests: readonly FederatedRequest[], deliver: () => T): T {
  const scope = { requests, active: true };
  return input.run(scope, () => {
    try {
      const result = deliver();
      if (result instanceof Promise) return result.finally(() => { scope.active = false; }) as T;
      scope.active = false; return result;
    } catch (err) { scope.active = false; throw err; }
  });
}
export function withFederationInput<T>(request: FederatedRequest, deliver: () => T): T { return withFederationInputs([request], deliver); }

interface FederationInputReceiptToken { owner: symbol; key: symbol; request: FederatedRequest; identify(): void }

/** Input is registered at dispatch, before a provider can synchronously call tools. */
export function createFederationTurnContext(now = () => Date.now()) {
  let open = false;
  let terminal = false;
  let system = false;
  let observedStarts = 0;
  let epoch = 0;
  let receiptOwner = Symbol();
  let currentChatTurnId: string | undefined;
  let chatSession: string | undefined;
  let inputOwnershipUnknown = false;
  let nextTurnOwnershipUnknown = false;
  let turnOwnershipUnknown = false;
  let currentInputOwnershipKnown = true;
  // A system turn consumes no input, so it must not launder the ownership state of the turn it interrupts.
  let ownershipKnownBeforeSystem = true;
  // A contribution's causal authority has its own captured lifetime. Expiry
  // does not settle its execution or identify which provider turn carried it.
  const uncertainAncestry = new Map<symbol, number>();
  let ancestryOverflowUntil = -Infinity;
  const systemActive = new Map<symbol, FederatedRequest>();
  let activity = now();
  let started = 0;
  const pending = new Map<symbol, { request: FederatedRequest; at: number; identified: boolean }>();
  const active = new Map<symbol, FederatedRequest>();
  const providerInputs = new Set<symbol>();
  const provisionalSteers = new Map<symbol, FederatedRequest>();
  const expiredDispatches = new Map<symbol, { identified: boolean }>();
  const capPending = () => {
    while (pending.size > FEDERATED_REQUEST_LIMITS.queued) {
      // Coalesced messages can contain more parents than queue slots. Compact
      // shallow entries first; forgetting a deep parent would weaken the breaker.
      const shallowest = [...pending].sort(([, a], [, b]) => (a.request.cause?.depth ?? 0) - (b.request.cause?.depth ?? 0))[0][0];
      pending.delete(shallowest);
    }
  };
  const prune = () => {
    for (const [key, expiresAt] of uncertainAncestry) if (expiresAt <= now()) uncertainAncestry.delete(key);
    if (ancestryOverflowUntil <= now()) ancestryOverflowUntil = -Infinity;
    for (const [key, entry] of pending) if (!expiredDispatches.has(key) && (entry.request.expiresAt ?? entry.at + FEDERATED_REQUEST_LIMITS.ttl) <= now()) pending.delete(key);
    for (const [key, request] of active) if (!expiredDispatches.has(key) && (request.expiresAt ?? Infinity) <= now()) active.delete(key);
    for (const [key, request] of systemActive) if ((request.expiresAt ?? Infinity) <= now()) systemActive.delete(key);
    for (const [key, request] of provisionalSteers) if (!expiredDispatches.has(key) && (request.expiresAt ?? Infinity) <= now()) provisionalSteers.delete(key);
    if (terminal && now() - activity >= HOOK_TURN_STALE_MS) open = false;
  };
  const uncertain = (key: symbol, request: FederatedRequest) => {
    // Missing/nonfinite authority metadata cannot be repaired by a timer.
    // The request is a private dispatch-time clone, never late caller data.
    const deadline = Number.isFinite(request.expiresAt) ? request.expiresAt : Infinity;
    if (deadline <= now()) return;
    uncertainAncestry.set(key, deadline);
    if (uncertainAncestry.size > FEDERATED_REQUEST_LIMITS.queued) {
      const oldest = uncertainAncestry.entries().next().value!;
      ancestryOverflowUntil = Math.max(ancestryOverflowUntil, oldest[1]);
      uncertainAncestry.delete(oldest[0]);
    }
  };
  const ancestryKnown = () => {
    prune();
    if (expiredDispatches.size || nextTurnOwnershipUnknown || turnOwnershipUnknown) return false;
    return (open || system) && currentInputOwnershipKnown
      || (ancestryOverflowUntil === -Infinity && uncertainAncestry.size === 0 && !(inputOwnershipUnknown && pending.size > 0));
  };
  const clear = () => { nextTurnOwnershipUnknown = false; turnOwnershipUnknown = false; inputOwnershipUnknown = false; currentInputOwnershipKnown = true; ownershipKnownBeforeSystem = true; receiptOwner = Symbol(); currentChatTurnId = undefined; uncertainAncestry.clear(); ancestryOverflowUntil = -Infinity; epoch++; chatSession = undefined; system = false; systemActive.clear(); open = false; active.clear(); pending.clear(); providerInputs.clear(); provisionalSteers.clear(); expiredDispatches.clear(); };
  return {
    sessionId() { return chatSession; },
    ownershipEpoch() { return epoch; },
    ownershipGeneration() { return observedStarts; },
    ancestryKnown,
    unknownTurnOwnership() { nextTurnOwnershipUnknown = true; },
    rejectTurnReceipt(sessionId: string, turnId: string) {
      if (chatSession !== sessionId || currentChatTurnId !== turnId || !open) return;
      turnOwnershipUnknown = true;
      for (const [key, value] of pending) if (!value.identified) uncertain(key, value.request);
    },
    confirmTurnReceipt(sessionId: string, turnId: string, receipts: readonly FederationInputReceiptToken[], authorityKnown = true) {
      if (chatSession !== sessionId || currentChatTurnId !== turnId || !open || system || receipts.some(receipt => receipt.owner !== receiptOwner || !providerInputs.has(receipt.key))) return false;
      // A receipt describes provider messages only. Tool-derived inputs and
      // accepted steers not yet consumed must survive that reconciliation.
      for (const key of active.keys()) if (providerInputs.has(key) && !provisionalSteers.has(key)) active.delete(key);
      for (const receipt of receipts) {
        receipt.identify();
        provisionalSteers.delete(receipt.key);
        active.set(receipt.key, receipt.request);
        uncertainAncestry.delete(receipt.key);
        pending.delete(receipt.key);
      }
      turnOwnershipUnknown = !authorityKnown;
      nextTurnOwnershipUnknown = false;
      currentInputOwnershipKnown = true;
      return true;
    },
    settleInputOwnership(sessionId: string, turnId: string) {
      if (chatSession !== sessionId || currentChatTurnId !== turnId || !open || system
        || turnOwnershipUnknown || nextTurnOwnershipUnknown || !currentInputOwnershipKnown
        || expiredDispatches.size > 0 || provisionalSteers.size > 0 || uncertainAncestry.size > 0 || ancestryOverflowUntil !== -Infinity
        || [...pending.values()].some(contribution => !contribution.identified)) return false;
      inputOwnershipUnknown = false;
      return true;
    },
    unknownInputOwnership() {
      inputOwnershipUnknown = true;
      for (const [key, value] of pending) if (!value.identified) uncertain(key, value.request);
    },
    ownSession(sessionId: string) {
      if (chatSession !== undefined && chatSession !== sessionId) clear();
      chatSession = sessionId;
    },
    promptDelivery() { prune(); if (!open) pending.clear(); },
    touch(at: number) { activity = Math.max(activity, at); },
    isOpen() { prune(); return system || open || [...pending.values()].some((entry) => now() - entry.at < HOOK_TURN_STALE_MS); },
    inputs() { prune(); if (!ancestryKnown()) return []; if (system) return [...systemActive.values()]; return [...new Map([...active, ...provisionalSteers, ...(!open ? [...pending].map(([key, value]) => [key, value.request] as const) : [])]).values()]; },
    start(prompt = true, via: 'chat' | 'hook' = 'chat', turnId?: string) {
      prune(); currentChatTurnId = turnId; turnOwnershipUnknown = nextTurnOwnershipUnknown; nextTurnOwnershipUnknown = false; currentInputOwnershipKnown = !inputOwnershipUnknown;
      if (inputOwnershipUnknown) for (const [key, value] of pending) if (!value.identified) uncertain(key, value.request);
      system = false; systemActive.clear(); open = true; terminal = via === 'hook'; activity = now(); started++; observedStarts++;
      // A post-Stop tool hook is a continuation, not evidence of independent work.
      if (prompt || pending.size) {
        active.clear();
        for (const [key, value] of pending) { active.set(key, value.request); if (currentInputOwnershipKnown) value.identified = true; }
        pending.clear();
      }
    },
    // Provider-owned work consumes no input. Keep earlier/pending ancestry,
    // but expose only steers prepared for this system turn while it is running.
    startSystem() { if (!system) ownershipKnownBeforeSystem = currentInputOwnershipKnown; currentInputOwnershipKnown = true; system = true; observedStarts++; systemActive.clear(); },
    endSystem() { if (system) currentInputOwnershipKnown = ownershipKnownBeforeSystem; system = false; systemActive.clear(); },
    end() {
      for (const [key, contribution] of expiredDispatches) if (active.has(key) && contribution.identified) expiredDispatches.delete(key);
      open = false; currentChatTurnId = undefined; turnOwnershipUnknown = false;
    },
    clear,
    prepare(request: FederatedRequest, delivery: MessageDelivery = 'prompt', append = false) {
      prune();
      if (!open && delivery === 'prompt' && !append) pending.clear();
      const atStart = started;
      const atGeneration = observedStarts;
      const atEpoch = epoch;
      const preparedDuringTurn = open || system;
      const key = Symbol();
      const contribution = { request: structuredClone(request), at: now(), identified: false, receipted: false };
      if (Number.isFinite(request.expiresAt) && request.expiresAt <= now()) expiredDispatches.set(key, contribution);
      const receipt: FederationInputReceiptToken = { owner: receiptOwner, key, request: contribution.request,
        identify: () => { contribution.identified = true; contribution.receipted = true; } };
      pending.set(key, contribution);
      if (system && delivery === 'steer') { systemActive.set(key, structuredClone(request)); pending.delete(key); }
      if (!system && open && delivery === 'steer') { active.set(key, structuredClone(request)); pending.delete(key); }
      capPending();
      return {
        get receipt() { if (epoch === atEpoch) providerInputs.add(key); return receipt; },
        beforeDispatch() {
          if (epoch === atEpoch && Number.isFinite(contribution.request.expiresAt) && contribution.request.expiresAt <= now()) expiredDispatches.set(key, contribution);
        },
        accepted(delivered: MessageDelivery | 'woke' | undefined) {
          if (epoch !== atEpoch) return;
          if (inputOwnershipUnknown && !contribution.identified && delivered !== 'steer') uncertain(key, contribution.request);
          if (delivered === 'queued' && started === atStart) { active.delete(key); systemActive.delete(key); contribution.at = now(); pending.set(key, contribution); }
          else if (delivered === 'prompt' && delivery === 'steer') {
            if (started === atStart) { active.delete(key); systemActive.delete(key); contribution.at = now(); pending.set(key, contribution); }
            else if (!contribution.identified) { uncertain(key, contribution.request); if (open) turnOwnershipUnknown = true; }
          }
          else if (delivered === 'steer') {
            if (providerInputs.has(key) && !system && !contribution.receipted) provisionalSteers.set(key, contribution.request);
            // Delivery is confirmed as steer, so it can never be a future
            // prompt. Attribute only to the unchanged observed turn, or the
            // first start after idle preparation, never to a replacement.
            const matches = observedStarts === atGeneration || (!preparedDuringTurn && observedStarts === atGeneration + 1);
            pending.delete(key);
            if (matches && system) { contribution.identified = true; uncertainAncestry.delete(key); systemActive.set(key, structuredClone(contribution.request)); }
            else if (matches && open) { contribution.identified = true; uncertainAncestry.delete(key); active.set(key, structuredClone(contribution.request)); }
            else if (inputOwnershipUnknown && !contribution.identified) uncertain(key, contribution.request);
          }
          prune();
          capPending();
        },
        refused() { if (epoch !== atEpoch) return; systemActive.delete(key); pending.delete(key); if (started === atStart) active.delete(key); },
        /** Positive non-submission evidence revokes only this contribution, even after a reentrant start. */
        notSubmitted() { if (epoch !== atEpoch) return; expiredDispatches.delete(key); provisionalSteers.delete(key); providerInputs.delete(key); uncertainAncestry.delete(key); pending.delete(key); active.delete(key); systemActive.delete(key); },
      };
    },
  };
}
const agents = new Map<string, ReturnType<typeof createFederationTurnContext>>();
const turnInputListeners = new Set<(agentId: string, inputs: FederatedRequest[]) => void>();
export function onFederationTurnInput(listener: (agentId: string, inputs: FederatedRequest[]) => void): () => void {
  turnInputListeners.add(listener); return () => { turnInputListeners.delete(listener); };
}
function startedInput(agentId: string, context: ReturnType<typeof createFederationTurnContext>) {
  for (const listener of turnInputListeners) listener(agentId, context.inputs());
}
export function federationTurnOpen(agentId: string): boolean {
  const context = agents.get(agentId); const activity = hookTurnActivity(agentId);
  if (activity !== undefined) context?.touch(activity);
  return context?.isOpen() ?? false;
}
export function federationTurnInputs(agentId: string): FederatedRequest[] { return agents.get(agentId)?.inputs() ?? []; }
/** Admission can inspect inputs without asserting causal authority. */
export function federationAncestryKnown(agentId: string): boolean { return agents.get(agentId)?.ancestryKnown() ?? true; }
export function markFederationInputOwnershipUnknown(agentId: string): void { agents.get(agentId)?.unknownInputOwnership(); }
/** A resumed process started work with no input submitted by this runtime. */
export function markFederationTurnOwnershipUnknown(agentId: string): void {
  if (!agents.has(agentId)) startFederationTurnTracking(agentId);
  agents.get(agentId)!.unknownTurnOwnership();
}
/** Exact consumed-input evidence may identify only its own contributions and observed turn. */
export function confirmFederationTurnInputReceipt(agentId: string, sessionId: string, turnId: string, receipts: readonly FederationInputReceiptToken[], authorityKnown = true): boolean {
  const context = agents.get(agentId);
  const applied = context?.confirmTurnReceipt(sessionId, turnId, receipts, authorityKnown) ?? false;
  if (applied && authorityKnown) startedInput(agentId, context!);
  return applied;
}
/** Called only once the runtime has accounted for every possibly coalesced send. */
export function settleFederationInputOwnership(agentId: string, sessionId: string, turnId: string): boolean {
  return agents.get(agentId)?.settleInputOwnership(sessionId, turnId) ?? false;
}
export function rejectFederationTurnInputReceipt(agentId: string, sessionId: string, turnId: string): void {
  agents.get(agentId)?.rejectTurnReceipt(sessionId, turnId);
}
/** Stable internal identity; UI copy may change without changing caller handling. */
export class UnknownFederationInputAncestryError extends Error {
  readonly code = 'causal_input_ancestry_unknown' as const;
  constructor(agentId: string) {
    super(`Clubhouse cannot safely match a message to this turn. ${isTrackedDispatcher(agentId) ? 'Restart the Dispatcher and try again.' : 'Put this agent to sleep and wake it, then try again.'} (Causal input ancestry is unknown.)`);
    this.name = 'UnknownFederationInputAncestryError';
  }
}

/** Authority-dependent readers fail before inventing a new root from missing ancestry. */
export function requireKnownFederationTurnInputs(agentId: string): FederatedRequest[] {
  if (!federationAncestryKnown(agentId)) throw new UnknownFederationInputAncestryError(agentId);
  return federationTurnInputs(agentId);
}
/** Recheck after awaits; an old caller cannot inherit a replacement session's authority. */
export function captureKnownFederationTurnInputs(agentId: string): () => FederatedRequest[] {
  const context = agents.get(agentId);
  const epoch = context?.ownershipEpoch();
  const generation = context?.ownershipGeneration();
  const fingerprint = (values: readonly FederatedRequest[]) => JSON.stringify(values.map((value) => [
    value.id, value.cause, value.epoch, value.origin?.machineId, value.origin?.agentId, value.targetId,
    value.machineId, value.expiresAt, value.localRequestId, value.localWorkIds,
  ]));
  const snapshot = fingerprint(requireKnownFederationTurnInputs(agentId));
  return () => {
    if (agents.get(agentId) !== context || context?.ownershipEpoch() !== epoch || context?.ownershipGeneration() !== generation) throw new Error('The causal input session changed before this operation completed.');
    const current = requireKnownFederationTurnInputs(agentId);
    if (fingerprint(current) !== snapshot) throw new Error('The causal input ancestry changed before this operation completed.');
    return current;
  };
}

export function startFederationTurnTracking(agentId: string): () => void {
  const context = createFederationTurnContext(); agents.set(agentId, context);
  let chatTurn: { sessionId: string; turnId?: string; system: boolean } | undefined;
  const stopChat = onChatEvent((event) => {
    if (event.agentId !== agentId) return;
    if (event.type === 'session_started') {
      if (context.sessionId() !== event.sessionId) chatTurn = undefined;
      context.ownSession(event.sessionId);
    }
    if (event.type === 'turn_started') {
      context.ownSession(event.sessionId);
      chatTurn = { sessionId: event.sessionId, turnId: event.turnId, system: event.data.trigger === 'system' };
      if (chatTurn.system) context.startSystem();
      else context.start(true, 'chat', event.turnId);
      startedInput(agentId, context);
    }
    if (event.type === 'turn_ended' && context.sessionId() === event.sessionId && chatTurn?.sessionId === event.sessionId && chatTurn.turnId === event.turnId) {
      // A late end from a distinct provider turn must not close its successor.
      if (chatTurn.system) context.endSystem();
      else context.end();
      chatTurn = undefined;
    }
    if ((event.type === 'notice' && event.data.code === 'context_cleared') || ((context.sessionId() === undefined || context.sessionId() === event.sessionId) && (event.type === 'session_ended' || (event.type === 'session_state' && event.data.state === 'error')))) {
      chatTurn = undefined;
      context.clear();
    }
  });
  const stopApp = onAppEvent((event) => {
    if (!('agentId' in event) || event.agentId !== agentId) return;
    // Hooks lack a chat turn id. While explicit provider-owned work is open,
    // they cannot prove that a pending remote input has started instead.
    if (chatTurn?.system && chatTurn.sessionId === context.sessionId() && (event.type === 'turn.started' || event.type === 'turn.ended')) return;
    if (event.type === 'turn.started' && event.via !== 'chat') { context.start(!!event.prompt, 'hook'); startedInput(agentId, context); }
    if (event.type === 'turn.ended' && event.via !== 'chat') context.end();
    if (event.type === 'agent.asleep') { chatTurn = undefined; context.clear(); }
    if (event.type === 'agent.deleted') stopTracking();
  });
  const stopTracking = () => { stopChat(); stopApp(); context.clear(); if (agents.get(agentId) === context) agents.delete(agentId); };
  return stopTracking;
}
export function prepareFederationInput(agentId: string, request = captureFederationInput(), delivery: MessageDelivery = 'prompt', append = false, sessionId?: string) {
  if (!request) return;
  if (!agents.has(agentId)) startFederationTurnTracking(agentId);
  const context = agents.get(agentId)!;
  if (sessionId !== undefined) context.ownSession(sessionId);
  return context.prepare(request, delivery, append);
}
/** Chat dispatch names its session before the first turn; terminal callers leave it unset. */
export function prepareFederationInputs(agentId: string, requests = captureFederationInputs(), delivery: MessageDelivery = 'prompt', sessionId?: string) {
  if (sessionId !== undefined) {
    if (!agents.has(agentId)) startFederationTurnTracking(agentId);
    agents.get(agentId)!.ownSession(sessionId);
  }
  if (!requests.length && delivery === 'prompt') agents.get(agentId)?.promptDelivery();
  return requests.map((request, i) => prepareFederationInput(agentId, request, delivery, i > 0, sessionId));
}
