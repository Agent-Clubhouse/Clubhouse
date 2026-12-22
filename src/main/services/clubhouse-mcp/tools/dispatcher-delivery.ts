import { federationTurnOpen, hasFederationInputScope, withFederationInputs } from '../../dispatcher-federation-context';
import { hasLocalCausalCall, localCausalInputs } from '../../dispatcher-federation-local-work';
import { LogRedactor } from '../../../../shared/log-redaction';
/**
 * Messages from agents to the Dispatcher (#3037, part of #3034). An agent's
 * send_message to the Dispatcher goes through deliverToDispatcher, whether it
 * is running or asleep. A sleeping Dispatcher is woken with the message as its
 * first prompt instead of the call failing.
 *
 * The wake respects the sender's grants (#2921): it needs `agent.wake` on the
 * Dispatcher, which every agent has by default and a person can set to Ask
 * first or Off. Ask first goes to Needs you like any other ask-first call.
 *
 * Deliveries to the Dispatcher run one at a time, so a second message that
 * arrives while the first one is waking it is delivered to the woken session
 * instead of finding a wake in progress.
 *
 * Actions use the same path (#3042). An agent's action wakes the Dispatcher
 * only as far as that agent may. The Dispatcher's own subscriptions, and
 * Clubhouse's actions, send as the Dispatcher itself: waking yourself needs no
 * grant. An action can't wait for an Ask first answer, so it is not delivered.
 *
 * dispatcherInboxId is the one place that says which session takes agents'
 * messages. Today that is the Dispatcher agent itself.
 */

import * as agentConfig from '../../agent-config';
import { agentRegistry } from '../../agent-registry';
import { getAgentRuntime } from '../../agent-runtime';
import { AgentStoppingError } from '../../agent-runtime/agent-stopping';
import { deliverToAgent } from '../../deliver-to-agent';
import * as agentSystem from '../../agent-system';
import { resolveChatDriver } from '../../agent-runtime/chat-drivers';
import { getDispatcherAgentId, getDispatcherPath, isDispatcherAgentId, isDispatcherEnabled, isDispatcherIdentityAgentId } from '../../dispatcher/dispatcher-service';
import { resolveLaunchRuntimePreference } from '../../agent-runtime/launch-runtime-preference';
import { recordAgentMessage } from '../../dispatcher/dispatcher-news-inbox';
import { appLog } from '../../log-service';
import { askFirst } from '../ask-first';
import { connectionToolOff, decideGrant } from '../grant-check';
import type { GrantCallTarget, GrantDecision } from '../../../../shared/agent-grants';
import type { MessageDelivery, RoutedMessagePart, RuntimeSendOptions } from '../../../../shared/chat';
import type { McpToolResult } from '../types';
import { wakeWiredAgent, type WakeAgentRequest, type DurableAgentLocation } from './agent-lifecycle';
import { dispatcherAdmissionsHeld, dispatcherNeedsRestart, dispatcherStopGeneration, holdDispatcherUntilRestart, notifyDispatcherAdmissionChange, onDispatcherAdmissionChange, releaseDispatcherAfterRestart, waitForDispatcherRestart, _resetDispatcherDeliveryHoldForTesting } from './dispatcher-delivery-hold';
import { dispatcherRecoveryBudget } from '../../dispatcher/dispatcher-recovery-budget';
import { bindingManager } from '../binding-manager';

/** The Dispatcher as a connected agent sees it, for the wake grant. */
const DISPATCHER_TARGET: GrantCallTarget = { kind: 'agent', relations: ['connected'], isDispatcher: true };

/** Whether a wire's target is the Dispatcher, asleep or awake. */
export function isDispatcherTarget(targetId: string): boolean {
  return isDispatcherAgentId(targetId);
}

/**
 * The session that takes agents' messages to the Dispatcher. Today the
 * Dispatcher agent itself; the one place to change when that moves.
 */
export function dispatcherInboxId(targetId: string): string {
  return getDispatcherAgentId() ?? targetId;
}

/** The Dispatcher's config, in its own folder: it is in no project. */
async function locateDispatcher(agentId: string): Promise<DurableAgentLocation | null> {
  const projectPath = getDispatcherPath();
  const config = await agentConfig.getDurableConfig(projectPath, agentId, { forLaunch: true });
  return config ? { agentConfig: config, projectPath } : null;
}

/** Whether the sender may wake the Dispatcher: allow, ask first, or refuse. */
export function dispatcherWakeDecision(senderId: string): GrantDecision['outcome'] {
  return decideGrant(senderId, 'agent.wake', DISPATCHER_TARGET).outcome;
}

/** What get_status says about a sleeping Dispatcher to this sender. */
export function sleepingDispatcherHint(senderId: string): string {
  switch (dispatcherWakeDecision(senderId)) {
    case 'allow': return 'Agent is sleeping. send_message wakes it and delivers the message.';
    case 'ask': return 'Agent is sleeping. send_message asks the user to let you wake it first.';
    case 'refuse': return 'Agent is sleeping, and you don\'t have the Clubhouse permission to wake it (agent.wake). Ask the user if you need it.';
  }
}

export interface DispatcherDeliveryRequest {
  senderId: string;
  /** The Dispatcher's id, as the sender's wire names it. */
  targetId: string;
  targetName: string;
  /** The message as the Dispatcher receives it, already tagged with its sender. */
  text: string;
  routed: RoutedMessagePart[];
  taskId: string;
  /** Submit it (send_message's force_submit). A wake always submits: the message is its first prompt. */
  submit: boolean;
  /** The call itself, for an Ask first request the user approves. */
  toolName: string;
  args: Record<string, unknown>;
  /** Sent by an action's step (#3042): nobody can make the call again, so Ask first isn't asked. */
  fromAction?: boolean;
  /** Authenticated membership-owned controller input, admitted under this receiver's own rules. */
  wakeAsReceiver?: true;
  /** Ordinary remote news can join the structured runtime queue. Handoffs retain their own readiness rules. */
  queueRemoteNews?: boolean;
  /** Trusted receiver admission, checked after queue waits and before a wake side effect. */
  admission?: () => boolean;
  /** Wake an asleep controller idle first, then deliver through runtime.sendMessage so messageOptions (such as source: 'voice') and messageId are preserved. */
  wakeBeforeSend?: true;
  messageOptions?: Partial<Pick<RuntimeSendOptions, 'delivery' | 'actionQueue' | 'stillAllowed' | 'clientQueue' | 'restartQueue' | 'source'>>;
}

export type DispatcherDelivery =
  /** `delivery`: how a running Dispatcher took it, when its runtime says. */
  | { delivered: true; woke: boolean; delivery?: MessageDelivery; messageId?: string }
  | { delivered: false; text: string };

/** One delivery at a time per Dispatcher session. */
const queues = new Map<string, Promise<unknown>>();
const pendingAdmissions = new Map<string, number>();
/** Admission barrier, independent of a send that may be stuck inside the old provider. */
const recoveryHolds = new Map<string, { waiting: Promise<void>; beforeStop: number }>();
/** Only a session started without input can be safely moved out of the terminal, whose turn state is unknown. */
const idleStarts = new Map<string, { registration: NonNullable<ReturnType<typeof agentRegistry.get>>; requested: string }>();

function runtimeRequest(location: DurableAgentLocation) {
  const provider = location.agentConfig.orchestrator ?? 'claude-code';
  const desired = resolveLaunchRuntimePreference(provider, location.agentConfig.runtimeMode);
  const driver = resolveChatDriver(provider, desired.driver);
  return { provider, wantsChat: desired.mode === 'chat' && !!driver, key: JSON.stringify([desired.mode, driver?.id ?? desired.driver, !!driver]) };
}

/** Runtime proof covers input paths outside this module, including handoff offers and terminal typing. */
function untouched(agentId: string): boolean {
  const runtime = getAgentRuntime(agentId);
  return runtime?.hasReceivedInput?.() === false
    && (runtime.kind !== 'chat' || (runtime.getState() === 'idle' && runtime.hasPendingWork?.() === false));
}

class ControllerReceivedInputError extends Error {}
class DispatcherNeedsRestartError extends Error { constructor() { super('The Dispatcher needs Restart. This message was not delivered.'); } }
class DeliveryAdmissionRevokedError extends Error {}

function captureLocalOrigin(target: string, taskId: string | undefined, payload: unknown) {
  return hasLocalCausalCall() && !hasFederationInputScope()
    ? localCausalInputs(target, taskId, payload).then(inputs => ({ inputs }), error => ({ error })) : undefined;
}

async function withCapturedOrigin<T>(captured: ReturnType<typeof captureLocalOrigin>, deliver: () => Promise<T>): Promise<T> {
  if (!captured) return deliver();
  const result = await captured;
  if ('error' in result) throw result.error;
  return withFederationInputs(result.inputs, deliver);
}

function inOrder<T>(key: string, fn: (heldForRestart: boolean, admit: () => void, wasHeld: boolean) => Promise<T>): Promise<T> {
  if (dispatcherNeedsRestart(key) && !recoveryHolds.has(key)) return Promise.reject(new DispatcherNeedsRestartError());
  pendingAdmissions.set(key, (pendingAdmissions.get(key) ?? 0) + 1);
  let wasHeld = dispatcherAdmissionsHeld(key) || recoveryHolds.has(key);
  let beforeStop = recoveryHolds.get(key)?.beforeStop ?? dispatcherStopGeneration(key);
  let cancelled = false; let entered = false;
  let refuse!: (error: Error) => void;
  const refusal = new Promise<never>((_resolve, reject) => { refuse = reject; });
  const check = () => { if (cancelled || dispatcherNeedsRestart(key) && !recoveryHolds.has(key)) throw new DispatcherNeedsRestartError(); };
  const stop = onDispatcherAdmissionChange(id => { if (id === key && !entered && dispatcherNeedsRestart(key) && !recoveryHolds.has(key)) { cancelled = true; refuse(new DispatcherNeedsRestartError()); } });
  const admitted = async () => {
    for (;;) {
      check();
      if (dispatcherAdmissionsHeld(key) || recoveryHolds.has(key)) wasHeld = true;
      const active = recoveryHolds.get(key);
      if (active) { beforeStop = Math.min(beforeStop, active.beforeStop); await active.waiting; continue; }
      await waitForDispatcherRestart(key);
      check();
      // A synchronous recovery check may have frozen admission while the
      // preceding wait resolved. Choose the runtime only once it releases.
      if (!dispatcherAdmissionsHeld(key)) return fn(dispatcherStopGeneration(key) > beforeStop, () => { check(); entered = true; }, wasHeld);
    }
  };
  const run = (queues.get(key) ?? Promise.resolve()).then(admitted, admitted);
  const tail = run.catch((): void => undefined);
  queues.set(key, tail);
  void tail.then(() => {
    const pending = (pendingAdmissions.get(key) ?? 1) - 1;
    if (pending) pendingAdmissions.set(key, pending); else pendingAdmissions.delete(key);
    if (queues.get(key) === tail) queues.delete(key);
  });
  return Promise.race([run, refusal]).finally(stop);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Deliver a message to the Dispatcher, waking it first when it is asleep.
 * A runtime error while delivering to a running Dispatcher is thrown, as
 * send_message's own delivery does, so the caller reports it the same way.
 */
export function deliverToDispatcher(req: DispatcherDeliveryRequest): Promise<DispatcherDelivery> {
  const inboxId = dispatcherInboxId(req.targetId);
  if (dispatcherRecoveryBudget.blocked()) holdDispatcherUntilRestart(inboxId);
  const captured = captureLocalOrigin(inboxId, req.taskId, req.text);
  const { senderId, targetId, admission, wakeAsReceiver } = req;
  const action = req.fromAction === true;
  const stillAllowed = req.messageOptions?.stillAllowed;
  const decisionAtAdmission = !action && !wakeAsReceiver && !isDispatcherIdentityAgentId(senderId) ? decideGrant(senderId, 'agent.message', DISPATCHER_TARGET).outcome : undefined;
  const releaseAdmission = (requireCheck: boolean) => {
    if (admission && !admission()) throw new Error('The controller connection was revoked before delivery.');
    stillAllowed?.();
    if (requireCheck && action && !admission && !stillAllowed) throw new Error('The held Action message has no current release check, so it was not sent.');
    if (action || wakeAsReceiver || isDispatcherIdentityAgentId(senderId)) return;
    const current = bindingManager.getBindingsForAgent(senderId).find(item => item.targetId === targetId || item.targetId === inboxId);
    const decision = decideGrant(senderId, 'agent.message', DISPATCHER_TARGET).outcome;
    if (!current || connectionToolOff(current, 'send_message') || decision !== 'allow' && !(decision === 'ask' && decisionAtAdmission === 'ask')) throw new Error('The connection or message permission changed before delivery.');
  };
  return inOrder(inboxId, async (heldForRestart, admit, wasHeld) => {
    const delivery = await withCapturedOrigin(captured, () => { admit(); return deliver(inboxId, req, heldForRestart, () => releaseAdmission(heldForRestart), wasHeld); });
    if (delivery.delivered) recordForGroupChat(req);
    return delivery;
  }).catch(error => { if (error instanceof DispatcherNeedsRestartError) return { delivered: false as const, text: error.message }; throw error; });
}

/** The shared wake: the Dispatcher lives outside project agent configs. */
async function wakeController(req: WakeAgentRequest): Promise<McpToolResult> {
  const targetId = dispatcherInboxId(req.targetId);
  const wasRunning = agentSystem.isAgentRunning(targetId);
  if (req.mission) idleStarts.delete(targetId);
  const location = !wasRunning && !req.mission ? await locateDispatcher(targetId) : null;
  const requested = location ? runtimeRequest(location).key : undefined;
  const result = await wakeWiredAgent({ ...req, targetId, locate: locateDispatcher });
  if (!wasRunning && !req.mission && !result.isError) {
    const registration = agentRegistry.get(targetId);
    if (registration && requested && agentSystem.isAgentRunning(targetId)) idleStarts.set(targetId, { registration, requested });
  }
  return result;
}

/**
 * Explicit wake, serialized with deliveries. The wire tool declares agent.wake,
 * so callTool checks it (including Ask first) before reaching this function.
 * Clubhouse itself uses the same path to open an idle controller without a prompt.
 */
export function wakeDispatcher(req: WakeAgentRequest, options: { refreshRuntime?: boolean } = {}): Promise<McpToolResult> {
  const inboxId = dispatcherInboxId(req.targetId);
  if (dispatcherRecoveryBudget.blocked()) holdDispatcherUntilRestart(inboxId);
  const captured = req.mission ? captureLocalOrigin(inboxId, req.taskId, req.mission) : undefined;
  const own = req.callerId === inboxId || isDispatcherIdentityAgentId(req.callerId);
  const wakeAtAdmission = own ? undefined : decideGrant(req.callerId, 'agent.wake', DISPATCHER_TARGET).outcome;
  const messageAtAdmission = own || !req.mission ? undefined : decideGrant(req.callerId, 'agent.message', DISPATCHER_TARGET).outcome;
  const checkWake = () => {
    if (own) return true;
    const binding = bindingManager.getBindingsForAgent(req.callerId).find(item => item.targetId === req.targetId || item.targetId === inboxId);
    if (!binding || connectionToolOff(binding, 'wake_agent')) return false;
    const wake = decideGrant(req.callerId, 'agent.wake', DISPATCHER_TARGET).outcome;
    if (wake !== 'allow' && !(wake === 'ask' && wakeAtAdmission === 'ask')) return false;
    if (req.mission) {
      const message = decideGrant(req.callerId, 'agent.message', DISPATCHER_TARGET).outcome;
      if (message !== 'allow' && !(message === 'ask' && messageAtAdmission === 'ask')) return false;
    }
    return true;
  };
  const admission: NonNullable<WakeAgentRequest['admission']> = (location, context) => (!req.admission || req.admission(location, context)) && checkWake();
  return inOrder(inboxId, async (_held, admit, wasHeld): Promise<McpToolResult> => withCapturedOrigin(captured, async (): Promise<McpToolResult> => {
    admit();
    if (wasHeld && !checkWake()) return { content: [{ type: 'text', text: 'The connection or permission changed. Input was not delivered.' }], isError: true };
    if (!isDispatcherEnabled()) return { content: [{ type: 'text', text: `${req.targetName} is turned off.` }], isError: true };
    if (options.refreshRuntime) {
      // A settings change only moves a controller that is already running to its new runtime.
      // It never starts one that is asleep: that waits for real demand (#4368), so saving a
      // setting such as Voice doesn't open a controller session.
      if (!agentSystem.isAgentRunning(inboxId)) return { content: [{ type: 'text', text: `${req.targetName} is asleep; nothing to refresh.` }] };
      const registration = agentRegistry.get(inboxId);
      const idle = idleStarts.get(inboxId);
      if (registration && idle?.registration === registration && agentSystem.isAgentRunning(inboxId) && untouched(inboxId)) {
        const durable = await locateDispatcher(inboxId);
        if (durable) {
          const desired = runtimeRequest(durable);
          // A chat request may have fallen back to the terminal. Retry only when the requested runtime changes.
          if (desired.key !== idle.requested) {
            if ((registration.runtime === 'chat') !== desired.wantsChat) {
              const beforeStop = () => {
                if (agentRegistry.get(inboxId) !== registration || !untouched(inboxId)) throw new ControllerReceivedInputError();
              };
              try {
                await agentSystem.killAgent(inboxId, durable.projectPath, desired.provider, 'user', { waitForExit: true, throwOnFailure: true, beforeStop });
              } catch (err) {
                // Direct input can arrive during stop preparation. Keep that session and its work.
                if (!(err instanceof ControllerReceivedInputError)) throw err;
              }
            } else {
              idle.requested = desired.key;
            }
          }
        }
      }
    }
    return wakeController(wasHeld ? { ...req, admission } : req);
  })).catch(error => { if (error instanceof DispatcherNeedsRestartError) return { content: [{ type: 'text' as const, text: error.message }], isError: true }; throw error; });
}

/**
 * Note the agent for the group chat (#3043), so the Dispatcher's news can name
 * it. The Dispatcher's chat handing work over isn't news from an agent.
 */
function recordForGroupChat(req: DispatcherDeliveryRequest): void {
  if (isDispatcherIdentityAgentId(req.senderId)) return;
  const name = req.routed.find((p) => p.sender?.agentId === req.senderId)?.sender?.name
    ?? req.routed.find((p) => p.sender)?.sender?.name
    ?? req.senderId;
  recordAgentMessage(req.senderId, name);
}

async function deliver(inboxId: string, req: DispatcherDeliveryRequest, heldForRestart = false, releaseAdmission: () => void = () => {}, wasHeld = false): Promise<DispatcherDelivery> {
  if (heldForRestart || wasHeld) {
    try { releaseAdmission(); }
    catch (error) { return { delivered: false, text: errorText(error) }; }
  }
  if (req.admission && !req.admission()) return { delivered: false, text: 'The controller connection was revoked before delivery.' };
  const { senderId, targetName } = req;
  const meta = { sourceAgent: senderId, targetAgent: inboxId, taskId: req.taskId };

  const prepareInactive = async (): Promise<{ coldStarted: boolean; refused?: string }> => {
    if (!isDispatcherEnabled() || federationTurnOpen(inboxId)) return { coldStarted: false };
    try {
      const { prepareWorkAfterInactivity } = await import('../../dispatcher/dispatcher-idle-conversation');
      const coldStarted = await prepareWorkAfterInactivity(inboxId, req.taskId, (pendingAdmissions.get(inboxId) ?? 0) > 1, {
        assertAdmission: () => {
          try {
            if (heldForRestart || wasHeld) releaseAdmission();
            else if (req.admission && !req.admission()) throw new Error('The connection was revoked before delivery.');
          } catch (error) {
            throw new DeliveryAdmissionRevokedError(errorText(error));
          }
        },
      });
      if (dispatcherNeedsRestart(inboxId)) return { coldStarted: false, refused: 'The Dispatcher needs Restart. This message was not delivered.' };
      return { coldStarted };
    } catch (error) {
      // telemetry-exempt: revoked admission is returned to caller; other rollover failures are logged
      if (error instanceof DeliveryAdmissionRevokedError) return { coldStarted: false, refused: error.message };
      appLog('core:mcp', 'warn', 'send_message: quiet-day conversation rollover skipped', { meta: { ...meta, error: errorText(error) } });
      if (dispatcherNeedsRestart(inboxId)) return { coldStarted: false, refused: 'The Dispatcher needs Restart. This message was not delivered.' };
      return { coldStarted: false };
    }
  };

  // Running and not on its way out: deliver as send_message does to any agent.
  if (agentRegistry.get(inboxId) && !agentSystem.isAgentStopping(inboxId)) {
    const rollover = await prepareInactive();
    if (rollover.refused) return { delivered: false, text: rollover.refused };
    if (heldForRestart || wasHeld) {
      try { releaseAdmission(); }
      catch (error) {
        // telemetry-exempt: revoked held admission is reported to the caller as undelivered
        return { delivered: false, text: errorText(error) };
      }
    }
    if (req.admission && !req.admission()) return { delivered: false, text: 'The connection was revoked before delivery.' };
    const runtime = getAgentRuntime(inboxId);
    if (!runtime) return { delivered: false, text: `${targetName}'s runtime does not support input.` };
    // Only ordinary structured message news may queue. Handoffs/files retain
    // their own admission rules, and terminals have no next-turn queue.
    const notReady = runtime.kind !== 'chat' ? federationTurnOpen(inboxId)
      : !req.queueRemoteNews && (federationTurnOpen(inboxId) || runtime.getState() !== 'idle' || runtime.hasPendingWork?.());
    if (req.wakeAsReceiver && notReady) {
      return { delivered: false, text: 'The receiving controller is not ready for remote input.' };
    }
    idleStarts.delete(inboxId);
    let queued = false;
    const beforeInput = () => { if (heldForRestart || queued) releaseAdmission(); else if (req.admission && !req.admission()) throw new Error('The controller connection was revoked before delivery.'); };
    const outcome = await deliverToAgent(runtime, req.text, {
      asleep: 'refuse', busy: 'send',
      ...(!req.fromAction || req.admission ? { beforeInput } : {}),
      options: {
        taskId: req.taskId, submit: req.submit, routed: req.routed,
        ...(req.messageOptions && { delivery: 'queued', ...req.messageOptions }),
        source: req.messageOptions?.source ?? (req.messageOptions ? 'action' : 'mcp'),
        ...(req.queueRemoteNews && runtime.kind === 'chat' && { delivery: 'queued' }),
        ...(heldForRestart && runtime.kind === 'chat' && { delivery: 'queued', clientQueue: true, restartQueue: true }),
      },
    });
    // Keep stopping at the caller's existing error boundary; admission/restart
    // holds remain owned by this module, never by the shared delivery attempt.
    if (outcome.outcome === 'stopping') throw new AgentStoppingError(inboxId);
    if (outcome.outcome === 'refused') return { delivered: false, text: `${req.targetName}'s runtime does not support input.` };
    if (outcome.outcome !== 'sent') throw new Error(`Unexpected Dispatcher delivery outcome: ${outcome.outcome}`);
    queued = true;
    const sent = outcome.result;
    return {
      delivered: true,
      woke: false,
      ...(sent?.delivery && { delivery: sent.delivery }),
      ...(sent?.messageId && { messageId: sent.messageId }),
    };
  }

  if (!isDispatcherEnabled()) {
    return { delivered: false, text: `${targetName} is turned off, so the message was not delivered.` };
  }

  // The Dispatcher's own subscription (or Clubhouse acting for it) wakes itself: no grant to check.
  const decision = senderId === inboxId || req.wakeAsReceiver ? 'allow' : dispatcherWakeDecision(senderId);
  switch (decision) {
    case 'refuse':
      appLog('core:mcp', 'info', 'send_message: sender may not wake the Dispatcher', { meta });
      return {
        delivered: false,
        text: `${targetName} is asleep, and you don't have the Clubhouse permission to wake it (agent.wake on the Dispatcher), `
          + 'so the message was not delivered. Only the user can grant it; ask them if you need it.',
      };
    case 'ask': {
      if (req.fromAction) {
        appLog('core:mcp', 'info', 'send_message: an action may not wake the Dispatcher without asking', { meta });
        return {
          delivered: false,
          text: `${targetName} is asleep, and waking it asks the user first (agent.wake on the Dispatcher), so an action can't wake it.`,
        };
      }
      const outcome = await askFirst(senderId, req.toolName, req.args, [{ action: 'agent.wake', where: 'the Dispatcher' }]);
      if (outcome.kind === 'asked') return { delivered: false, text: `${targetName} is asleep, so the message was not delivered. ${outcome.text}` };
      break;
    }
    case 'allow':
      break;
  }

  const rollover = await prepareInactive();
  if (rollover.refused) return { delivered: false, text: rollover.refused };
  const coldStarted = rollover.coldStarted;
  appLog('core:mcp', 'info', 'send_message: waking the Dispatcher to deliver', { meta });
  // A mission passed directly to wakeController needs the same final fence as wake-before-send.
  const stillAllowed = req.messageOptions?.stillAllowed;
  const wakeAdmission = (heldForRestart || req.admission || stillAllowed)
    ? () => {
      try {
        if (heldForRestart) releaseAdmission();
        else if (req.admission && !req.admission()) return false;
        stillAllowed?.();
        return true;
      } catch {
        return false;
      }
    }
    : undefined;
  if (req.wakeBeforeSend) {
    const result = await wakeController({
      callerId: req.wakeAsReceiver ? inboxId : senderId, targetId: inboxId, targetName, taskId: req.taskId,
      ...(wakeAdmission && { admission: wakeAdmission }),
    });
    const text = result.content[0]?.type === 'text' ? result.content[0].text : '';
    if (result.isError) {
      appLog('core:mcp', 'warn', 'send_message: the Dispatcher could not be woken', { meta: { ...meta, error: new LogRedactor([], [req.text]).text(text) } });
      return { delivered: false, text: `${targetName} is asleep and could not be started, so the message was not delivered. ${text}` };
    }
    let status: unknown;
    try {
      ({ status } = JSON.parse(text) as { status?: unknown });
    } catch (err) {
      // telemetry-exempt: wakeWiredAgent always answers JSON when it succeeds; reported to the sender as undelivered
      appLog('core:mcp', 'warn', 'send_message: unreadable wake result', { meta: { ...meta, error: errorText(err) } });
    }
    if (status !== 'running' && status !== 'already_running') {
      return {
        delivered: false,
        text: `${targetName} is ${status === 'stopping' ? 'shutting down' : 'starting'} right now, so the message was not delivered. Try again in a moment.`,
      };
    }
    const runtime = getAgentRuntime(inboxId);
    if (!runtime || agentSystem.isAgentStopping(inboxId)) {
      return { delivered: false, text: `${targetName}'s runtime does not support input.` };
    }
    idleStarts.delete(inboxId);
    let queued = false;
    const beforeInput = () => { if (heldForRestart || queued) releaseAdmission(); else if (req.admission && !req.admission()) throw new Error('The controller connection was revoked before delivery.'); };
    const outcome = await deliverToAgent(runtime, req.text, {
      asleep: 'refuse', busy: 'send',
      ...(!req.fromAction || req.admission ? { beforeInput } : {}),
      options: {
        taskId: req.taskId, submit: req.submit, routed: req.routed,
        ...(req.messageOptions && { delivery: 'queued', ...req.messageOptions }),
        source: req.messageOptions?.source ?? (req.messageOptions ? 'action' : 'mcp'),
        ...(heldForRestart && runtime.kind === 'chat' && { delivery: 'queued', clientQueue: true, restartQueue: true }),
      },
    });
    // Keep stopping at the caller's existing error boundary; admission/restart
    // holds remain owned by this module, never by the shared delivery attempt.
    if (outcome.outcome === 'stopping') throw new AgentStoppingError(inboxId);
    if (outcome.outcome === 'refused') return { delivered: false, text: `${req.targetName}'s runtime does not support input.` };
    if (outcome.outcome !== 'sent') throw new Error(`Unexpected Dispatcher delivery outcome: ${outcome.outcome}`);
    queued = true;
    const sent = outcome.result;
    return {
      delivered: true,
      woke: coldStarted || status === 'running',
      ...(sent?.delivery && { delivery: sent.delivery }),
      ...(sent?.messageId && { messageId: sent.messageId }),
    };
  }
  const result = await wakeController({
    callerId: req.wakeAsReceiver ? inboxId : senderId, targetId: inboxId, targetName, mission: req.text, missionRouted: req.routed, taskId: req.taskId,
    ...(wakeAdmission && { admission: wakeAdmission }),
  });
  const text = result.content[0]?.type === 'text' ? result.content[0].text : '';
  if (result.isError) {
    appLog('core:mcp', 'warn', 'send_message: the Dispatcher could not be woken', { meta: { ...meta, error: new LogRedactor([], [req.text]).text(text) } });
    return { delivered: false, text: `${targetName} is asleep and could not be started, so the message was not delivered. ${text}` };
  }
  let status: unknown;
  let messageDelivered: unknown;
  try {
    ({ status, messageDelivered } = JSON.parse(text) as { status?: unknown; messageDelivered?: unknown });
  } catch (err) {
    // telemetry-exempt: wakeWiredAgent always answers JSON when it succeeds; reported to the sender as undelivered
    appLog('core:mcp', 'warn', 'send_message: unreadable wake result', { meta: { ...meta, error: errorText(err) } });
  }
  if (messageDelivered === true) return { delivered: true, woke: coldStarted || status === 'running' };
  return {
    delivered: false,
    text: `${targetName} is ${status === 'stopping' ? 'shutting down' : 'starting'} right now, so the message was not delivered. Try again in a moment.`,
  };
}

/**
 * Hold new delivery admissions while `fn` runs. The runtime settles input
 * already in flight as part of Restart. Calls through this admission queue
 * wait until the hold ends; a normal host spawn can run inside it.
 */
export async function holdDispatcherDeliveries<T>(targetId: string, fn: () => Promise<T>): Promise<T> {
  const key = dispatcherInboxId(targetId);
  // Install before yielding: new admissions stop at once, even when a previous send
  // never resolves. The runtime owns settling that send as unknown during recovery.
  const previous = recoveryHolds.get(key);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const entry = { waiting: held, beforeStop: previous?.beforeStop ?? dispatcherStopGeneration(key) };
  recoveryHolds.set(key, entry);
  try {
    await previous?.waiting;
    const result = await fn();
    releaseDispatcherAfterRestart(key);
    return result;
  } finally {
    if (recoveryHolds.get(key) === entry) recoveryHolds.delete(key);
    notifyDispatcherAdmissionChange(key);
    release();
  }
}

/** For tests. */
export function _resetDispatcherDeliveryForTesting(): void {
  _resetDispatcherDeliveryHoldForTesting();
  queues.clear();
  pendingAdmissions.clear();
  recoveryHolds.clear();
  idleStarts.clear();
}
