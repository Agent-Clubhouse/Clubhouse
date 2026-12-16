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
import { onChatEvent } from './agent-runtime/chat-event-bus';
import { HOOK_TURN_STALE_MS, hookTurnActivity, onAppEvent } from './app-event-bus';

interface DirectRemoteTurnContext {
  sessionId(): string | undefined;
  ownSession(sessionId: string): void;
  hasActiveOrPending(): boolean;
  touch(at: number): void;
  start(prompt?: boolean, via?: 'chat' | 'hook'): void;
  startSystem(): void;
  endSystem(): void;
  end(): void;
  clear(): void;
  prepare(delivery?: MessageDelivery): {
    accepted(delivered?: MessageDelivery | 'woke'): void;
    notSubmitted(): void;
  };
}

function createDirectRemoteTurnContext(now = () => Date.now()): DirectRemoteTurnContext {
  let open = false;
  let terminal = false;
  let system = false;
  let epoch = 0;
  let started = 0;
  let observedStarts = 0;
  let chatSession: string | undefined;
  let activity = now();
  const pending = new Map<symbol, { at: number; expiresAt: number }>();
  const active = new Map<symbol, { expiresAt: number }>();
  const systemActive = new Map<symbol, { expiresAt: number }>();

  const prune = () => {
    const t = now();
    for (const [key, entry] of pending) if (entry.expiresAt <= t) pending.delete(key);
    for (const [key, entry] of active) if (entry.expiresAt <= t) active.delete(key);
    for (const [key, entry] of systemActive) if (entry.expiresAt <= t) systemActive.delete(key);
    if (terminal && t - activity >= HOOK_TURN_STALE_MS) {
      open = false;
      active.clear();
    }
  };

  const capPending = () => {
    while (pending.size > FEDERATED_REQUEST_LIMITS.queued) {
      const oldest = pending.keys().next().value;
      if (oldest === undefined) break;
      pending.delete(oldest);
    }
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
      activity = now();
      started++;
      observedStarts++;
      if (prompt || pending.size > 0) {
        active.clear();
        for (const [key, entry] of pending) active.set(key, { expiresAt: entry.expiresAt });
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
      const at = now();
      const expiresAt = at + FEDERATED_REQUEST_LIMITS.ttl;
      const atStart = started;
      const atGeneration = observedStarts;
      const atEpoch = epoch;
      const preparedDuringTurn = open || system;
      const key = Symbol();
      const entry = { at, expiresAt };
      pending.set(key, entry);
      if (system && (delivery === 'steer' || delivery === 'prompt')) { systemActive.set(key, { expiresAt }); pending.delete(key); }
      else if (!system && open && (delivery === 'steer' || delivery === 'prompt')) { active.set(key, { expiresAt }); pending.delete(key); }
      capPending();
      return {
        accepted(delivered?: MessageDelivery | 'woke') {
          if (epoch !== atEpoch) return;
          if (delivered === 'queued' && started === atStart) {
            active.delete(key);
            systemActive.delete(key);
            pending.set(key, { at: now(), expiresAt });
          } else if (delivered === 'steer' || ((delivered === 'prompt' || delivered === undefined) && started === atStart && (open || system))) {
            const matches = observedStarts === atGeneration || (!preparedDuringTurn && observedStarts === atGeneration + 1);
            pending.delete(key);
            if (matches && system) systemActive.set(key, { expiresAt });
            else if (matches && open) active.set(key, { expiresAt });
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

const agents = new Map<string, { context: DirectRemoteTurnContext; stop: () => void }>();

function ensureTracking(agentId: string): DirectRemoteTurnContext {
  const existing = agents.get(agentId);
  if (existing) return existing.context;
  const context = createDirectRemoteTurnContext();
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
      else context.start();
    }
    if (event.type === 'turn_ended' && context.sessionId() === event.sessionId && chatTurn?.sessionId === event.sessionId && chatTurn.turnId === event.turnId) {
      if (chatTurn.system) context.endSystem();
      else context.end();
      chatTurn = undefined;
    }
    if ((event.type === 'notice' && event.data.code === 'context_cleared')
      || ((context.sessionId() === undefined || context.sessionId() === event.sessionId)
        && (event.type === 'session_ended' || (event.type === 'session_state' && event.data.state === 'error')))) {
      chatTurn = undefined;
      context.clear();
    }
  });
  const stopApp = onAppEvent((event) => {
    if (!('agentId' in event) || event.agentId !== agentId) return;
    if (chatTurn?.system && chatTurn.sessionId === context.sessionId() && (event.type === 'turn.started' || event.type === 'turn.ended')) return;
    if (event.type === 'turn.started' && event.via !== 'chat') context.start(!!event.prompt, 'hook');
    if (event.type === 'turn.ended' && event.via !== 'chat') context.end();
    if (event.type === 'agent.asleep') { chatTurn = undefined; context.clear(); }
    if (event.type === 'agent.deleted') stop();
  });
  const stop = () => {
    stopChat();
    stopApp();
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
