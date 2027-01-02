/**
 * Agents across machines (#3064, Annex Network stage 7).
 *
 * An agent's connection to an agent on another computer in the network is a
 * binding whose target is that agent's address (`<agentId>@<machine>`,
 * agent-address.ts). Calling one of its tools runs nowhere here: after this
 * machine's own checks (the caller's grants, the wire's disabled tools), the
 * call goes to the target's machine over the pinned connection, which checks
 * it against its own connection store and runs it with the same tool code a
 * local call uses.
 *
 * - Only between computers in the network (members, which connect to each
 *   other both ways): not one-to-one pairings, and never a phone (D238).
 * - The receiving machine checks each call against its copy of the direction
 *   (D129, D231). Every member already controls every other, so the copy a
 *   member sends is taken as the person's own edit, newest first (D234).
 * - Loop and rate limits apply per link (D233).
 * - The receiver sees the sender's name and machine, never "You".
 * - A machine that's offline: messages wait here and go, in order, when it's
 *   back; reads say it's offline; other calls are refused (D235).
 */

import { federationDirection, federationRequestRouter } from './dispatcher-federation-policy';
import { tel } from '../telemetry/facade';
import { formatAgentAddress, parseAgentAddress, routeOf } from '../../shared/agent-address';
import { WAKE_TOOL, type AgentAddress as ConnectionEnd, type ConnectionDirection } from '../../shared/connection-grants';
import type { McpToolResult } from './clubhouse-mcp/types';
import * as annexPeers from './annex-peers';
import { AGENT_CALL_VERSION, directEpoch, isNetworkComputer, outgoingEpoch, peerOf, selfFingerprint } from './annex-agent-call-peers';
import { createRemoteReads } from './annex-remote-reads';
import { onDevicePresenceChanged } from './annex-device-signal';
import { createDirectionExchange } from './annex-direction-exchange';
import { peersFor } from './annex-direction-rows';
import { onPairingRenewed } from './annex-pairing-renewal';
import { appLog } from './log-service';
import { logFailure } from './log-failure';
import { createPeerReconnectScheduler } from './peer-reconnect-scheduler';
import { boundedDeliveryResult, deliveryHash } from './annex-delivery-store';
import type { AnnexCallContext } from '../../shared/annex-delivery';
import { connectionAuthority, getConnectionDirection, listAllConnectionDirections, onConnectionGrantsChanged } from './connection-grants-store';
import {
  checkIncomingConfigurationRead, checkIncomingRemoteTool, checkRemoteToolRoute, isConfigurationReadTool, remoteDirectionPermits,
} from './clubhouse-mcp/grant-check';
import { onOrchestrationGateChange } from './clubhouse-mcp/orchestration-gate';
import { agentRegistry } from './agent-registry';
import type { HeldMessageApprovalFactory } from './held-message-approval';
import { textResult } from './clubhouse-mcp/tool-result';
import { hit, isReadTool, limits, LOOP_LIMIT, LOOP_MESSAGE, LOOP_TOOLS, pairKey, QUEUED_TOOLS, RATE_LIMIT } from './annex-agent-call-limits';
import { type AgentCallOutcome, parseBody, payloadHash } from './annex-agent-call-body';
import {
  type AgentToolRunner, type AgentToolRunResult, captureControllerPublication, deliveries, describe, lifecycle, logFlushError, nextLifecycle,
  renewRuntimeQueueSession, runtimeQueueSession, runTool, runWith, savedMemberPairings, service, type StartAgentCallsOptions, transport,
  useDeliveryStore, wakePairings,
} from './annex-agent-call-state';
import { receiveWakeAdmission, type RemoteCallAdmission, type RemoteCaller, remoteCallers } from './annex-remote-caller';
import { executeIdempotentReceive, type GroupCallRequestAuthority, receiverStoreFailure, replayReceipt, seenCalls } from './annex-agent-call-once';
import { expireHeldSourceMessages, flushOutbox, notifyFailures, resetOutbox, retryLater, useReconnect, waitingFor } from './annex-agent-call-outbox';
import { heldRecipient, kickHeldMessages, receiveHeldMessage, startHeldMessages, stopHeldMessages } from './annex-held-messages';
import type { DirectReceiverDelivery } from './annex-direct-call-receipts';
import { forwardPreparedAgentCall } from './annex-agent-call-forward';
import { receiveWakeAgentCall, sweepWakeCalls } from './annex-wake-calls';
import { clearGroupCalls, receiveGroupAgentCall } from './annex-group-calls';
import { errorText } from '../../shared/error-text';

export { DirectCallReceiptStoreError, getDelivery, receiveDirectCallReceipt, reconcileDirectCall } from './annex-direct-call-receipts';
export { forwardPreparedAgentCall } from './annex-agent-call-forward';
export { forwardWakeAgentCall, wakeCallFollowUpRefusal } from './annex-wake-calls';
export { forwardGroupAgentCall, groupCallFollowUpRefusal } from './annex-group-calls';
export { CONNECTION_CHANGED_RETRY_MS, READINESS_RETRY_MS, flushOutbox, waitingFor } from './annex-agent-call-outbox';
export { cancelHeldDelivery, cancelHeldMessageFromPeer, checkHeldMessageForPeer, heldMessageReceiptForPeer, heldMessageStatusForPeer } from './annex-held-messages';
export { LOOP_LIMIT, RATE_LIMIT } from './annex-agent-call-limits';
export { guardedGroupAgentCallEnvelope, parseHeldMessageQuery } from './annex-agent-call-body';
export type { AgentCallBody, AgentCallOutcome, AgentCallRefusal, DirectCallDisposition, DirectCallReceiptQuery } from './annex-agent-call-body';
export { captureControllerPublication } from './annex-agent-call-state';
export type { AgentCallTransport, AgentToolRunResult, AgentToolRunner, DispatcherAgentCallReceiver, StartAgentCallsOptions } from './annex-agent-call-state';
export { captureHeldMessageInput, captureRemoteCallAdmission, currentRemoteCaller } from './annex-remote-caller';
export type { RemoteCaller } from './annex-remote-caller';
export type { GroupCallRequestAuthority } from './annex-agent-call-once';
export type { WireDirection } from './connection-directions-network';
export { AGENT_CALL_MAX_BYTES, isNetworkComputer, remoteMachineOf } from './annex-agent-call-peers';
export { DISPATCHER_READ_ARGS_MAX_BYTES, validDispatcherReadArgs } from './annex-remote-reads';
export type { AuthorizedProjectCatalog, DispatcherReadQuery, DispatcherReadRequest, ProjectCatalogQuery, ProjectCatalogReadContext } from './annex-remote-reads';

export { AGENT_CALL_VERSION };
export { directionSyncPaused, DIRECTIONS_PER_REQUEST, type DirectionSyncOutcome } from './annex-direction-exchange';
export { rememberRemoteAgentName, remoteAgentName } from './annex-agent-names';

/** Wake, across machines: a switch of its own on the connection, as each connection tool has (D232). */
export { WAKE_TOOL };
export { AGENT_CALL_TOOLS } from './clubhouse-mcp/grant-check';

export function federationControllerForShare(): unknown { return service.federation?.local(); }

/** Version 1 is the atomic claim/receipt protocol, not an assertion by the calling agent. */
export function agentDeliveryCapabilities(): { deliveryVersion: 1; receiptBoundary: 'runtime-accepted'; groupCallVersion?: 1; wakeGrantVersion?: 1; heldMessageVersion?: 1 } {
  deliveries.get();
  return { deliveryVersion: 1, receiptBoundary: 'runtime-accepted', ...(service.groupReceiver && { groupCallVersion: 1 as const }), ...(service.wakeReceiver && { wakeGrantVersion: 1 as const }), ...(heldRecipient && { heldMessageVersion: 1 as const }) };
}

/** Read-only requests to and from other computers. They use this service's transport and limits, never its ledger. */
const remoteReads = createRemoteReads({
  transport: () => transport,
  readers: () => service,
  capturePublication: captureControllerPublication,
  admit: key => hit(key, RATE_LIMIT.windowMs, RATE_LIMIT.calls, Date.now()),
  runAs: (caller, run) => remoteCallers.run(caller, run),
});
export const {
  forwardProjectRead, canContinueProjectRead, receiveProjectCatalog, forwardActionsRead, canContinueActionsRead, receiveActionsCatalog,
  forwardDispatcherRead, receiveDispatcherRead,
} = remoteReads;

/** A newly accepted pairing with `machine` starts new read lifetimes on this sending side too (#4129). */
export function renewAgentReadPairings(machine: string): void {
  const fingerprint = machine.toLowerCase();
  remoteReads.renewPairing(fingerprint);
  wakePairings.renew(fingerprint);
  sweepWakeCalls();
}

/**
 * A wire call to an agent on another machine. Called once this machine's checks
 * passed; the other machine checks it again against its own store.
 */
export async function forwardAgentCall(callerId: string, targetId: string, targetName: string, tool: string, args: Record<string, unknown>, now = Date.now(), context?: AnnexCallContext, authorize?: () => boolean, heldApproval?: HeldMessageApprovalFactory): Promise<McpToolResult> {
  const router = federationRequestRouter();
  if (tool === 'hand_off_request' && router) return router.offer(callerId, targetId, args);
  return forwardPreparedAgentCall(callerId, targetId, targetName, tool, args, now, context, undefined, undefined, (currentArgs = args) => router?.cause(callerId, currentArgs), authorize, undefined, heldApproval);
}

let stopReconnect: (() => void) | undefined;

/** Connections first, so the other machine has the links its messages need; then what waited. */
async function syncThenFlush(machine: string): Promise<void> {
  const generation = lifecycle;
  try {
    await expireHeldSourceMessages(machine);
    if (generation !== lifecycle) return;
    // Paused directions (Annex Network membership off at either end) don't hold back what waited.
    const outcome = await syncDirectionsOutcome(machine);
    if (generation !== lifecycle) return;
    if (outcome !== 'failed') await flushOutbox(machine);
    else if (waitingFor(machine).length > 0) retryLater(machine);
  } catch (err) {
    // telemetry-exempt: logged; the next connect or retry tries again.
    logFailure('core:annex', 'Could not catch up with another machine', err);
    if (generation === lifecycle && waitingFor(machine).length > 0) retryLater(machine);
  }
}

// ── Receiving ──────────────────────────────────────────────────────────────

/**
 * A call from an agent on `senderMachine` (the pinned peer that sent it, a
 * computer in the network) to one of this machine's agents. Runs it when this
 * machine's store has the user's link for that direction and the tool isn't
 * turned off on it.
 */
export function receiveAgentCall(senderMachine: string, raw: unknown, now = Date.now(), groupAuthority?: GroupCallRequestAuthority): Promise<AgentCallOutcome> {
  try {
    const generation = lifecycle;
    const store = deliveries;
    const body = parseBody(raw);
    if (!body) return Promise.resolve({ status: 400, error: 'invalid_call', message: 'The call was not in a form this computer reads.' });
    const machine = senderMachine.toLowerCase();
    const self = selfFingerprint();
    if (!isNetworkComputer(machine)) return Promise.resolve({ status: 403, error: 'peer_revoked', message: 'That computer is not authorized in this Annex Network.' });
    const currentEpoch = outgoingEpoch(machine);
    if (body.epoch && (body.epoch.sender !== currentEpoch.receiver || body.epoch.receiver !== currentEpoch.sender)) {
      return Promise.resolve({ status: 403, error: 'pairing_changed', message: 'That delivery belongs to an earlier network pairing.' });
    }
    const to = parseAgentAddress(body.to);
    if (!self || !routeOf(to, self).local) return Promise.resolve({ status: 404, error: 'wrong_machine', message: 'That agent is not on this computer.' });
    const routeRefusal = checkRemoteToolRoute(body.tool, !!body.group);
    if (routeRefusal) return Promise.resolve(routeRefusal);
    if (body.group) return receiveGroupAgentCall(machine, body, groupAuthority);
    // Config reads use the same pinned member transport, but never the input/delivery ledger.
    // Only an authenticated federated controller may read without a stored connection.
    if (isConfigurationReadTool(body.tool)) return (async (): Promise<AgentCallOutcome> => {
      const memberReady = () => isNetworkComputer(machine) && !peerOf(machine)?.networkPending;
      if (!memberReady()) {
        return { status: 403, error: 'peer_revoked', message: 'That computer has not completed its Annex Network membership.' };
      }
      const reader = service.configReader;
      if (!reader) return { status: 404, error: 'unavailable', message: 'Configuration reads are not available on this computer.' };
      const from: ConnectionEnd = { agentId: body.from.agentId, machineId: machine };
      const refusal = checkIncomingConfigurationRead(body.tool, connectionAuthority(from, { agentId: to.agentId }), () => reader.isDispatcher(machine, body.from.agentId));
      if (refusal) return refusal;
      if (!hit(`rate:${machine}/${body.from.agentId}>${to.agentId}`, RATE_LIMIT.windowMs, RATE_LIMIT.calls, now)) return { status: 429, error: 'rate_limited', message: 'Too many calls. Try again in a minute.' };
      const result = await reader.read(machine, body.from.agentId, to.agentId, body.tool as 'read_agent_config' | 'list_settings' | 'read_settings', body.args);
      if (generation !== lifecycle || !memberReady() || deliveryHash(currentEpoch) !== deliveryHash(outgoingEpoch(machine))) return { status: 403, error: 'authorization_revoked', message: 'The member connection changed while reading configuration.' };
      return { result };
    })();
    const dispatcher = service.remoteDispatcher?.isTarget(to.agentId) ? service.remoteDispatcher : undefined;
    const from: ConnectionEnd = { agentId: body.from.agentId, machineId: machine };
    const refusal = checkIncomingRemoteTool({
      tool: body.tool, args: body.args,
      ...(dispatcher && { dispatcher: { isAvailable: () => dispatcher.isAvailable(to.agentId) } }),
      direction: () => connectionAuthority(from, { agentId: to.agentId }),
      controllerLink: () => !!federationDirection(from, { agentId: to.agentId }),
    });
    if (refusal) return Promise.resolve(refusal);
    // Keep the admitted authority, rather than recapturing it in the handler after I/O.
    const admission = !dispatcher && body.tool === WAKE_TOOL ? receiveWakeAdmission(machine, body.from.agentId, to.agentId, body.args) : undefined;
    const key = `${machine}/${deliveryHash(currentEpoch)}/${body.callId}`;
    const hash = payloadHash(body);
    return executeIdempotentReceive<{ run: AgentToolRunner | null; callerId: string }>({
      key, hash, store,
      lookupFailure: (err) => {
        tel.exception(Object.assign(new Error('annex_delivery_receipt_store_failed'), { stack: undefined }), { origin: 'main', handled: true });
        return receiverStoreFailure(err);
      },
      saved: (saved) => saved.payloadHash !== hash
        ? { status: 400, error: 'idempotency_conflict', message: 'This call id already names different content.' } : undefined,
      seen: (seen) => seen.hash === hash ? seen.outcome
        : { status: 400, error: 'idempotency_conflict', message: 'This call id is already running with different content.' },
      admit: (saved) => {
        if (saved?.heldMessage && body.heldMessage) return { outcome: receiveHeldMessage(machine, body, groupAuthority) };
        if (saved && saved.state !== 'retry_later') {
          if (dispatcher?.duplicate) return {
            replay: () => dispatcher.duplicate!({ machineId: machine, agentId: body.from.agentId }, body.args, body.tool),
            outcome: () => replayReceipt(body, saved),
          };
          return { outcome: replayReceipt(body, saved) };
        }
        if (!hit(`rate:${machine}/${body.from.agentId}>${to.agentId}`, RATE_LIMIT.windowMs, RATE_LIMIT.calls, now)) {
          return { outcome: { status: 429, error: 'rate_limited', message: 'Too many calls on this connection. Wait a minute and try again.' } };
        }
        if (LOOP_TOOLS.has(body.tool) && !hit(pairKey({ machine, agentId: body.from.agentId }, { machine: self, agentId: to.agentId }), LOOP_LIMIT.windowMs, LOOP_LIMIT.messages, now)) {
          return { outcome: { status: 429, error: 'loop_limited', message: LOOP_MESSAGE } };
        }
        if (!dispatcher && body.tool === WAKE_TOOL) return { outcome: receiveWakeAgentCall(machine, body, groupAuthority) };
        if (body.heldMessage) return { outcome: dispatcher ? { status: 403, error: 'held_target_unavailable', message: 'Held messages never wake a Dispatcher.' } : receiveHeldMessage(machine, body, groupAuthority) };
        const run = runTool;
        if (!run && !dispatcher) return { outcome: { status: 404, error: 'unavailable', message: 'Agents on this computer can’t be reached yet.' } };
        const callerId = formatAgentAddress({ agentId: body.from.agentId, machine });
        appLog('core:annex', 'info', 'Agent call from another machine', { meta: { tool: body.tool, targetAgent: to.agentId } });
        return { admission: { run, callerId } };
      },
      execute: async ({ run, callerId }) => {
        const target = await describe(to.agentId);
        const caller: RemoteCaller & { admission?: RemoteCallAdmission } = {
          ...(admission && { admission }),
          name: body.from.name,
          machineName: peerOf(machine)?.alias || 'another computer',
          ...(body.from.projectName && { projectName: body.from.projectName }),
          ...(target?.name && { targetName: target.name }),
          machineId: machine, agentId: body.from.agentId, deliveryId: body.callId, context: body.context ?? { rootId: body.callId, depth: 0 },
        };
        try {
          await store.update((file) => {
            const existing = file.inbox.find((r) => r.key === key);
            const at = new Date().toISOString();
            if (existing) { existing.state = 'claimed'; existing.updatedAt = at; delete existing.result; delete existing.reason; }
            else {
              const record: DirectReceiverDelivery = { key, payloadHash: hash, state: 'claimed', createdAt: at, updatedAt: at };
              if (!QUEUED_TOOLS.has(body.tool) && !isReadTool(body.tool) && directEpoch(body.epoch)) {
                record.directCall = { version: 1, localMachine: self, machine, callerId: body.from.agentId, targetId: to.agentId, tool: body.tool,
                  epoch: { ...body.epoch }, createdAt: at };
              }
              file.inbox.push(record);
            }
          });
        } catch (err) {
          tel.exception(Object.assign(new Error('annex_delivery_receipt_store_failed'), { stack: undefined }), { origin: 'main', handled: true });
          return receiverStoreFailure(err);
        }
        // Both the description lookup and the durable claim yielded: revocation
        // during either must stop the side effect, even for an in-flight call.
        const current = connectionAuthority(from, { agentId: to.agentId });
        let result: AgentToolRunResult;
        if (generation !== lifecycle || !isNetworkComputer(machine) || deliveryHash(currentEpoch) !== deliveryHash(outgoingEpoch(machine))
          || admission && !admission.current()
          || (dispatcher ? !dispatcher.isTarget(to.agentId) || !dispatcher.isAvailable(to.agentId) : !remoteDirectionPermits(current, body.tool))) {
          result = { ...textResult('The connection was revoked before this call ran.', true), annexDelivery: { state: 'refused', reason: 'authorization_revoked' } };
        } else {
          try {
            result = await remoteCallers.run(caller, () => dispatcher
              ? dispatcher.receive({ origin: { machineId: machine, machineName: caller.machineName, agentId: body.from.agentId, agentName: body.from.name }, targetId: to.agentId, deliveryId: body.callId, cause: caller.context, tool: body.tool, args: body.args })
              : run!(body.tool, to.agentId, callerId, body.args));
            // A read changes nothing, so what it found can still be kept back when the connection ended meanwhile (#4598).
            if (!dispatcher && isReadTool(body.tool) && !remoteDirectionPermits(connectionAuthority(from, { agentId: to.agentId }), body.tool)) {
              result = { ...textResult('The connection was revoked while this call ran.', true), annexDelivery: { state: 'refused', reason: 'authorization_revoked' } };
            }
          }
          catch (err) {
            tel.exception(Object.assign(new Error('annex_delivery_receiver_tool_failed'), { stack: undefined }), { origin: 'main', handled: true });
            appLog('core:annex', 'error', 'A receiving agent tool failed after its durable claim', { meta: { callId: body.callId, error: errorText(err) } });
            result = { ...textResult('The receiving tool failed after starting. Its side effect is unknown; this call will not be run again.', true), annexDelivery: { state: 'indeterminate', reason: 'tool_interrupted' } };
          }
        }
        // Unclassified errors may follow a partial side effect. Only an explicit
        // safe-to-retry marker can release the claim for another execution.
        const classified = result.annexDelivery?.state ?? (result.isError ? 'indeterminate' : 'delivered');
        const state = classified === 'delivered' && result.isError ? 'indeterminate' : classified;
        const reason = result.annexDelivery?.reason ?? (result.isError ? 'unclassified_tool_error' : undefined);
        const retained = boundedDeliveryResult({ content: result.content, ...(result.isError && { isError: true }) });
        try {
          await store.update((file) => {
            const record = file.inbox.find((r) => r.key === key)!;
            Object.assign(record, { state, result: retained, ...(state === 'delivered' && reason === 'runtime_queued' && { runtimeQueueSession }), updatedAt: new Date().toISOString(), ...(reason && { reason }) });
          });
        } catch (err) {
          tel.exception(Object.assign(new Error('annex_delivery_receipt_store_failed'), { stack: undefined }), { origin: 'main', handled: true });
          return receiverStoreFailure(err);
        }
        const outcome = replayReceipt(body, store.get().inbox.find((r) => r.key === key)!);
        return !QUEUED_TOOLS.has(body.tool) && 'result' in outcome ? { ...outcome, result: { content: result.content, ...(result.isError && { isError: true }) } } : outcome;
      },
    });
  } catch (error) {
    // telemetry-exempt: preserve the async entry point's rejected-promise contract.
    return Promise.reject(error);
  }
}

// ── Keeping both machines' copies of a direction ───────────────────────────

let listDirections: () => ConnectionDirection[] = () => listAllConnectionDirections();
const directions = createDirectionExchange({
  transport: () => transport, federation: () => service.federation, lifecycle: () => lifecycle, listDirections: () => listDirections(), describe,
  pairings: savedMemberPairings, capturePublication: captureControllerPublication, catchUp: machine => { void syncThenFlush(machine); },
});
export const {
  captureConnectionDirectionsPublication, captureConnectionDirectionsReplicaCurrent, receiveConnectionDirectionsReplica, receiveDirections, shareForAnswer,
  syncDirectionsWith, syncDirectionsOutcome, syncLegacyFederationController,
} = directions;

// ── Startup ────────────────────────────────────────────────────────────────

export function startAgentCalls(options: StartAgentCallsOptions): () => void {
  const offGroupPairings = onDevicePresenceChanged(() => { savedMemberPairings.observe(); wakePairings.observe(); sweepWakeCalls(); kickHeldMessages(); });
  const offWakeGrants = onOrchestrationGateChange(() => sweepWakeCalls());
  remoteReads.clear();
  const generation = nextLifecycle();
  runWith(options);
  const offWakeAuth = options.wakeReceiver ? agentRegistry.onAuthChange(() => sweepWakeCalls()) : () => {};
  const offWakeChanges = options.wakeReceiver?.onChange?.(() => sweepWakeCalls()) ?? (() => {});
  sweepWakeCalls(true);
  clearGroupCalls();
  if (options.deliveryStore) useDeliveryStore(options.deliveryStore);
  const offHeldReady = startHeldMessages(options.heldRecipient);
  if (options.listDirections) listDirections = options.listDirections;
  const offReadPairings = onDevicePresenceChanged(() => remoteReads.observePairings());
  const offPairingRenewed = onPairingRenewed(renewAgentReadPairings);
  const offDirectionPause = directions.watchDirectionPause();
  stopReconnect?.();
  const reconnectScheduler = options.reconnect ?? createPeerReconnectScheduler((listener) => options.transport.onConnected(listener));
  const subscription = reconnectScheduler.subscribe({
    onReachable: (machine) => { void syncThenFlush(machine); },
  });
  useReconnect(subscription);
  stopReconnect = () => {
    subscription.unsubscribe();
    if (!options.reconnect) reconnectScheduler.stop();
    useReconnect(undefined);
    stopReconnect = undefined;
  };
  // A change here to a direction with another machine is sent to it at once, when connected.
  const offChanged = onConnectionGrantsChanged((from, to) => {
    sweepWakeCalls();
    kickHeldMessages();
    const self = selfFingerprint();
    const direction = getConnectionDirection(from, to);
    if (self && direction) for (const machine of peersFor(direction, self)) void syncDirectionsWith(machine);
  });
  void (async () => {
    for (const machine of new Set(deliveries.get().outbox.map(item => item.machine))) {
      if (generation !== lifecycle) return;
      await expireHeldSourceMessages(machine);
    }
    if (generation !== lifecycle) return;
    kickHeldMessages();
    await notifyFailures();
    const members = service.federation ? annexPeers.listPeers().filter((p) => p.role === 'member' && p.kind !== 'phone').map((p) => p.fingerprint.toLowerCase()) : [];
    for (const machine of new Set([...members, ...deliveries.get().outbox.map((i) => i.machine)])) {
      if (generation !== lifecycle) return;
      await syncThenFlush(machine);
    }
  })().catch(logFlushError);
  return () => {
    offGroupPairings();
    offWakeGrants();
    offWakeAuth();
    offWakeChanges();
    offHeldReady();
    offDirectionPause();
    if (generation !== lifecycle) return;
    nextLifecycle();
    remoteReads.clear();
    stopReconnect?.();
    offReadPairings();
    offPairingRenewed();
    offChanged();
    runWith({});
    stopHeldMessages();
    sweepWakeCalls(true);
    clearGroupCalls();
    listDirections = () => listAllConnectionDirections();
    _resetAgentCallsForTesting();
  };
}

/** For tests: no messages waiting. */
export async function _clearOutboxForTesting(): Promise<void> {
  await deliveries.clearForTesting();
}

/** For tests. */
export function _resetAgentCallsForTesting(): void {
  sweepWakeCalls(true);
  renewRuntimeQueueSession();
  limits.clear();
  seenCalls.clear();
  resetOutbox();
  directions.clear();
}
