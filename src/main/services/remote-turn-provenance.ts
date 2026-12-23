/**
 * Main-only turn provenance for direct cross-machine agent wire deliveries
 * (send_message, send_file, wake_agent with mission under currentRemoteCaller).
 *
 * Separate from Dispatcher federation causal lineage so direct wire tracking
 * never mutates federation loop-breakers or disk ledgers, while ensuring
 * `request_grant` fails closed to human Ask first whenever a local agent's
 * turn was prompted or steered by another computer's agent (#5889).
 */

import type { MessageDelivery } from '../../shared/chat';
import { FEDERATED_REQUEST_LIMITS } from '../../shared/dispatcher-federation-requests';
import { HOOK_TURN_STALE_MS, hookTurnActivity } from './app-event-bus';
import { trackAgentTurns } from './turn-tracking';

function createDirectRemoteTurnContext() {
  let open = false;
  let terminal = false;
  let system = false;
  let epoch = 0;
  let started = 0;
  let observedStarts = 0;
  let chatSession: string | undefined;
  let activity = Date.now();
  // Each input with the time it expires.
  const pending = new Map<symbol, number>();
  const active = new Map<symbol, number>();
  const systemActive = new Map<symbol, number>();

  const prune = () => {
    const now = Date.now();
    for (const inputs of [pending, active, systemActive]) {
      for (const [key, expiresAt] of inputs) if (expiresAt <= now) inputs.delete(key);
    }
    if (terminal && now - activity >= HOOK_TURN_STALE_MS) {
      open = false;
      active.clear();
    }
  };

  const capPending = () => {
    while (pending.size > FEDERATED_REQUEST_LIMITS.queued) pending.delete(pending.keys().next().value!);
  };

  /** The input belongs to the turn that is running now, if any. */
  const carry = (key: symbol, expiresAt: number) => {
    pending.delete(key);
    if (system) systemActive.set(key, expiresAt);
    else if (open) active.set(key, expiresAt);
  };

  const clear = () => {
    epoch++;
    chatSession = undefined;
    system = false;
    open = false;
    terminal = false;
    pending.clear();
    active.clear();
    systemActive.clear();
  };

  return {
    sessionId() { return chatSession; },
    ownSession(sessionId: string) {
      if (chatSession !== undefined && chatSession !== sessionId) clear();
      chatSession = sessionId;
    },
    touch(at: number) { activity = Math.max(activity, at); },
    hasActiveOrPending() {
      prune();
      if (system) return systemActive.size > 0;
      return active.size > 0 || (!open && pending.size > 0);
    },
    start(prompt = true, via: 'chat' | 'hook' = 'chat') {
      prune();
      system = false;
      systemActive.clear();
      open = true;
      terminal = via === 'hook';
      activity = Date.now();
      started++;
      observedStarts++;
      if (prompt || pending.size > 0) {
        active.clear();
        for (const [key, expiresAt] of pending) active.set(key, expiresAt);
        pending.clear();
      }
    },
    startSystem() {
      system = true;
      observedStarts++;
      systemActive.clear();
    },
    endSystem() {
      system = false;
      systemActive.clear();
    },
    end() {
      open = false;
      active.clear();
    },
    clear,
    prepare(delivery: MessageDelivery = 'prompt') {
      prune();
      const expiresAt = Date.now() + FEDERATED_REQUEST_LIMITS.ttl;
      const atStart = started;
      const atGeneration = observedStarts;
      const atEpoch = epoch;
      const preparedDuringTurn = open || system;
      const key = Symbol();
      if (preparedDuringTurn && (delivery === 'steer' || delivery === 'prompt')) carry(key, expiresAt);
      else pending.set(key, expiresAt);
      capPending();
      return {
        accepted(delivered?: MessageDelivery | 'woke') {
          if (epoch !== atEpoch) return;
          if (delivered === 'queued' && started === atStart) {
            active.delete(key);
            systemActive.delete(key);
            pending.set(key, expiresAt);
          } else if (delivered === 'steer' || ((delivered === 'prompt' || delivered === undefined) && started === atStart && (open || system))) {
            const matches = observedStarts === atGeneration || (!preparedDuringTurn && observedStarts === atGeneration + 1);
            if (matches) carry(key, expiresAt);
            else pending.delete(key);
          }
          prune();
          capPending();
        },
        notSubmitted() {
          if (epoch !== atEpoch) return;
          pending.delete(key);
          active.delete(key);
          systemActive.delete(key);
        },
      };
    },
  };
}

type DirectRemoteTurnContext = ReturnType<typeof createDirectRemoteTurnContext>;

const agents = new Map<string, { context: DirectRemoteTurnContext; stop: () => void }>();

function ensureTracking(agentId: string): DirectRemoteTurnContext {
  const existing = agents.get(agentId);
  if (existing) return existing.context;
  const context = createDirectRemoteTurnContext();
  const stopEvents = trackAgentTurns(agentId, context, {
    chatTurn: () => context.start(),
    hookTurn: (prompt) => context.start(prompt, 'hook'),
    deleted: () => stop(),
  });
  const stop = () => {
    stopEvents();
    context.clear();
    if (agents.get(agentId)?.context === context) agents.delete(agentId);
  };
  agents.set(agentId, { context, stop });
  return context;
}

/** Register a direct cross-machine agent wire input before dispatching it into `agentId`. */
export function prepareDirectRemoteWireInput(agentId: string, delivery: MessageDelivery = 'prompt') {
  return ensureTracking(agentId).prepare(delivery);
}

/** Whether `agentId` is currently executing or about to execute input from a direct cross-machine agent wire. */
export function hasDirectRemoteWireInput(agentId: string): boolean {
  const entry = agents.get(agentId);
  if (!entry) return false;
  const activity = hookTurnActivity(agentId);
  if (activity !== undefined) entry.context.touch(activity);
  return entry.context.hasActiveOrPending();
}

export function _resetRemoteTurnProvenanceForTesting(): void {
  for (const entry of [...agents.values()]) entry.stop();
  agents.clear();
}
