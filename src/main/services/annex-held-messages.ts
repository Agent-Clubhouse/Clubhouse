/** Messages held for a sleeping agent, on both ends: this computer asks the sender's again before each delivery. */
import { formatAgentAddress } from '../../shared/agent-address';
import type { AnnexDeliveryReceipt } from '../../shared/annex-delivery';
import { getAgentGrantRevision } from './agent-grants-store';
import { agentRegistry } from './agent-registry';
import { getAgentRuntime } from './agent-runtime/registry';
import {
  type AgentCallBody, type AgentCallOutcome, type AgentCallRefusal, type DirectCallDisposition, type DirectCallReceiptQuery, parseHeldMessageQuery,
  payloadHash,
} from './annex-agent-call-body';
import { executeIdempotentReceive, type GroupCallRequestAuthority, replayReceipt } from './annex-agent-call-once';
import { flushOutbox, READINESS_RETRY_MS, retryLater, revokeHeldSender } from './annex-agent-call-outbox';
import { CLOCK_SKEW_MS, directEpoch, directMember, outgoingEpoch, peerOf } from './annex-agent-call-peers';
import {
  deliveries, type DeliveryAuthorization, describe, lifecycle, logFlushError, runtimeQueueSession, runTool, service, transport, wakePairings,
} from './annex-agent-call-state';
import { deliveryHash, type DeliveryOutboxItem, DeliveryStoreError, type ReceiverDelivery, type SenderDelivery } from './annex-delivery-store';
import { HELD_MESSAGE_TTL_MS, HeldAgentDeliveryQueue, HeldMessageCapacityError } from './annex-held-delivery';
import type { HeldMessageRecipient, HeldMessageTarget } from './annex-held-recipient';
import { directPermission, remoteCallers } from './annex-remote-caller';
import { textResult } from './clubhouse-mcp/tool-result';
import type { McpToolResult } from './clubhouse-mcp/types';
import { connectionAuthority } from './connection-grants-store';
import { readHeldAgentIdentity } from './held-agent-identity';
import { consumeHeldMessageApproval, heldMessageSavedPolicyHash } from './held-message-approval';
import * as heldPtyManager from './pty-manager';
import { outsideRemoteManagementCall } from './remote-management-authority';

export let heldRecipient: HeldMessageRecipient | undefined;
let heldQueue: HeldAgentDeliveryQueue | undefined;
let heldTimer: ReturnType<typeof setTimeout> | undefined;
export function kickHeldMessages(): void {
  if (!heldQueue) return;
  const owner = heldQueue;
  if (heldTimer) clearTimeout(heldTimer);
  heldTimer = undefined;
  void outsideRemoteManagementCall(() => remoteCallers.exit(() => owner.drain())).catch(logFlushError).finally(() => {
    if (owner !== heldQueue || heldTimer) return;
    try {
      const inbox = deliveries.get().inbox;
      const expiry = Math.min(...inbox.filter(record => record.heldCall).map(record => Date.parse(record.heldCall!.expiresAt)));
      const delay = Math.min(inbox.some(record => !!record.heldMessage) ? READINESS_RETRY_MS : Infinity, expiry - Date.now());
      if (Number.isFinite(delay)) { heldTimer = setTimeout(kickHeldMessages, Math.max(1, delay)); heldTimer.unref?.(); }
    } catch { /* telemetry-exempt: fixed diagnostic, with pending payloads left untouched. */ logFlushError(new Error('The held delivery store is unavailable.')); }
  });
}

/** Source reauthorization for the original peer; an Ask receipt is atomically consumed once. */
export async function checkHeldMessageForPeer(machine: string, raw: unknown, current: () => void, bindPublication?: (check: () => void) => void): Promise<boolean> {
  current();
  const query = parseHeldMessageQuery(raw), store = deliveries, owner = service.authorizeQueuedCall, generation = lifecycle;
  if (!query || !directMember(machine) || !owner) return false;
  const item = store.get().outbox.find(item => item.id === query.callId && item.machine === machine && item.body.heldMessage
    && item.body.from.agentId === query.callerId && item.body.to === query.targetId && payloadHash(item.body) === query.payloadHash
    && deliveryHash(item.body.epoch) === deliveryHash(query.epoch));
  if (!item || item.heldCancellation || item.heldApprovalSpent) return false;
  if (deliveryHash(query.epoch) !== deliveryHash(outgoingEpoch(machine))) { await revokeHeldSender(item); return false; }
  if (Date.parse(item.body.heldMessage!.issuedAt) + HELD_MESSAGE_TTL_MS <= Date.now()) { await revokeHeldSender(item, 'held_message_expired'); return false; }
  const directionHash = deliveryHash(connectionAuthority({ agentId: query.callerId }, { agentId: query.targetId, machineId: machine }));
  const revision = getAgentGrantRevision(query.callerId);
  let allowed: DeliveryAuthorization;
  try { allowed = await owner(item); current(); }
  catch { /* telemetry-exempt: an unreadable or retired source cannot retain approval authority. */ await revokeHeldSender(item); return false; }
  const original = store.get().outbox.find(value => value.id === item.id);
  const senderCurrent = (saved: DeliveryOutboxItem | undefined) => {
    try { return !!saved?.heldSender && deliveryHash(readHeldAgentIdentity(saved.heldSender.projectPath, query.callerId)) === deliveryHash(saved.heldSender); }
    catch { /* telemetry-exempt: unreadable saved identity cannot authorize delivery. */ return false; }
  };
  const permitted = generation === lifecycle && store === deliveries && owner === service.authorizeQueuedCall && revision === getAgentGrantRevision(query.callerId)
    && directMember(machine) && deliveryHash(query.epoch) === deliveryHash(outgoingEpoch(machine)) && allowed.allowed
    && !!original && !original.heldCancellation && payloadHash(original.body) === query.payloadHash && senderCurrent(original);
  const assertCurrent = () => {
    current(); const saved = store.get().outbox.find(value => value.id === item.id);
    if (generation !== lifecycle || store !== deliveries || owner !== service.authorizeQueuedCall || revision !== getAgentGrantRevision(query.callerId)
      || !directMember(machine) || deliveryHash(query.epoch) !== deliveryHash(outgoingEpoch(machine)) || !saved || saved.heldCancellation || payloadHash(saved.body) !== query.payloadHash
      || !senderCurrent(saved) || directionHash !== deliveryHash(connectionAuthority({ agentId: query.callerId }, { agentId: query.targetId, machineId: machine }))
      || item.heldApprovalReceipt && (Date.parse(item.heldApprovalReceipt.expiresAt) <= Date.now() || !saved.heldSender || item.heldApprovalReceipt.senderPolicyHash !== heldMessageSavedPolicyHash(saved.heldSender.projectPath, query.callerId))) throw new Error('held_message_authority_retired');
  };
  if (!permitted) { await revokeHeldSender(item); return false; }
  try {
    assertCurrent();
    if (item.heldApprovalReceipt && !await consumeHeldMessageApproval(store, item, assertCurrent)) return false;
    assertCurrent(); bindPublication?.(assertCurrent);
    return true;
  } catch { /* telemetry-exempt: an invalidated receipt can never authorize input again. */
    await revokeHeldSender(item); return false;
  }
}

export async function cancelHeldMessageFromPeer(machine: string, raw: unknown, current: () => void): Promise<string> {
  current(); const query = parseHeldMessageQuery(raw), queue = heldQueue;
  if (!query || !queue || !directMember(machine)) throw new Error('held_message_unavailable');
  const epoch = outgoingEpoch(machine);
  if (query.epoch.sender !== epoch.receiver || query.epoch.receiver !== epoch.sender) throw new Error('held_message_unavailable');
  const key = `${machine}/${deliveryHash(epoch)}/${query.callId}`;
  const record = deliveries.get().inbox.find(record => record.key === key);
  if (record?.heldMessage && (record.heldMessage.body.from.agentId !== query.callerId || record.heldMessage.body.to !== query.targetId)) return 'unknown';
  return queue.cancel(machine, key, query.payloadHash, current);
}

export function heldMessageReceiptForPeer(machine: string, raw: unknown): AnnexDeliveryReceipt | undefined {
  const query = parseHeldMessageQuery(raw), epoch = outgoingEpoch(machine);
  if (!query || !directMember(machine) || query.epoch.sender !== epoch.receiver || query.epoch.receiver !== epoch.sender) return undefined;
  const record = deliveries.get().inbox.find(value => value.key === `${machine}/${deliveryHash(epoch)}/${query.callId}` && value.payloadHash === query.payloadHash);
  return record ? replayReceipt({ v: 1, callId: query.callId, from: { agentId: query.callerId, name: '' }, to: query.targetId, tool: 'send_message', args: {} }, record).delivery : undefined;
}

/** Exact authenticated state only; this cannot admit, cancel, authorize or execute input. */
export function heldMessageStatusForPeer(machine: string, raw: unknown): DirectCallDisposition | undefined {
  const query = parseHeldMessageQuery(raw), epoch = outgoingEpoch(machine);
  if (!query || !directMember(machine) || query.epoch.sender !== epoch.receiver || query.epoch.receiver !== epoch.sender
    || !directPermission(machine, query.callerId, query.targetId, 'send_message', true)) return undefined;
  const record = deliveries.get().inbox.find(value => value.key === `${machine}/${deliveryHash(epoch)}/${query.callId}` && value.payloadHash === query.payloadHash);
  const identity = record?.heldCall;
  if (!record || !identity || identity.callerId !== query.callerId || identity.targetId !== query.targetId || Date.parse(identity.expiresAt) <= Date.now()) return undefined;
  const queueLost = record.state === 'delivered' && record.reason === 'runtime_queued' && record.runtimeQueueSession !== runtimeQueueSession;
  return { callId: query.callId, state: queueLost || record.state === 'claimed' && !heldQueue?.isInFlight(record.key) ? 'indeterminate' : record.state === 'retry_later' || record.state === 'claimed' ? 'pending' : record.state, receiptAt: record.updatedAt };
}

/** Main-only sender cancellation. Ownership comes from the authenticated MCP caller. */
export async function cancelHeldDelivery(callerId: string, callId: string, assertCaller: () => void): Promise<McpToolResult> {
  assertCaller();
  const store = deliveries, generation = lifecycle;
  const owned = store.get().outbox.find(item => item.id === callId && item.body.from.agentId === callerId && item.body.heldMessage);
  if (!owned) {
    const completed = store.get().deliveries.find(record => record.callId === callId && record.callerId === callerId && record.heldMessage);
    if (completed) return heldCancellationStatus(completed);
    return textResult('No waiting held message with that id belongs to you. It may already have reached the runtime.', true);
  }
  const current = () => { assertCaller(); if (store !== deliveries || generation !== lifecycle) throw new Error('held_cancellation_retired'); };
  await store.update(file => {
    const item = file.outbox.find(value => value.id === callId && value.body.from.agentId === callerId);
    if (item && item.body.heldMessage) { item.heldCancellation = true; item.heldCancellationReason = 'sender_cancelled'; delete item.heldApprovalReceipt; }
  }, Date.now(), { prepare: async () => { current(); }, check: current });
  current();
  if (transport?.connected(owned.machine)) await flushOutbox(owned.machine);
  else retryLater(owned.machine);
  const status = store.get().deliveries.find(value => value.callId === callId && value.callerId === callerId);
  return status ? heldCancellationStatus(status) : textResult('Cancellation is not confirmed. Read get_delivery before issuing new work.', true);
}

function heldCancellationStatus(status: SenderDelivery): McpToolResult {
  const state = status.reason === 'sender_cancelled' ? 'cancelled' : status.state === 'delivered' ? 'too_late' : status.state === 'expired' ? 'expired'
    : status.state === 'refused' ? 'not_delivered' : status.state === 'indeterminate' ? 'unknown' : 'cancelling';
  const messages = { cancelled: 'Cancelled before delivery.', too_late: 'The receiving runtime accepted the message before cancellation.', expired: 'Not delivered: expired.',
    not_delivered: 'The receiving host refused this message before input.', unknown: 'Prior input acceptance is unknown. Do not automatically resubmit this message.',
    cancelling: 'Cancellation is saved. No new delivery attempt will be authorized; a prior in-flight acceptance may already be too late to cancel.' };
  return textResult(JSON.stringify({ delivery_id: status.callId, status: state, message: messages[state] }));
}

function createHeldQueue(recipient: HeldMessageRecipient): HeldAgentDeliveryQueue {
  const store = deliveries, generation = lifecycle, owner = transport, run = runTool;
  const scopes = new WeakMap<ReceiverDelivery, { check(): void; bound: boolean; connection?: number; target?: Awaited<ReturnType<typeof describe>> }>();
  return new HeldAgentDeliveryQueue(store, {
    runtimeQueueSession,
    ready: recipient.ready,
    available: record => !!owner?.connected(record.heldMessage.machine) && !!owner.checkHeldMessage,
    capture(record) {
      const held = record.heldMessage, pairing = wakePairings.capture(held.machine), runtime = getAgentRuntime(held.body.to), registration = agentRegistry.get(held.body.to), nonce = registration?.nonce;
      const process = runtime?.kind === 'pty' ? heldPtyManager.processIdentity(held.body.to) : undefined;
      const inputReady = recipient.ready(held.body.to);
      const scope = { bound: inputReady && !!owner?.connected(held.machine), connection: owner?.connectionGeneration?.(held.machine), check: () => {
        const epoch = outgoingEpoch(held.machine), direction = connectionAuthority({ agentId: held.body.from.agentId, machineId: held.machine }, { agentId: held.body.to });
        if (generation !== lifecycle || owner !== transport || store !== deliveries || recipient !== heldRecipient || !pairing.current() || !directMember(held.machine)
          || !recipient.current(held.body.to, held.target, inputReady)
          || held.body.epoch?.sender !== epoch.receiver || held.body.epoch?.receiver !== epoch.sender || deliveryHash(direction) !== held.authorityHash
          || !directPermission(held.machine, held.body.from.agentId, held.body.to, 'send_message', true)
          || scope.bound && (!owner?.connected(held.machine) || owner.connectionGeneration?.(held.machine) !== scope.connection)
          || inputReady && (!recipient.ready(held.body.to) || getAgentRuntime(held.body.to) !== runtime && runtime?.kind === 'chat'
            || runtime?.kind === 'pty' && (!process || heldPtyManager.processIdentity(held.body.to) !== process)
            || agentRegistry.get(held.body.to) !== registration || registration?.nonce !== nonce)) throw new Error('held_message_authority_retired');
      } };
      scopes.set(record, scope); return scope.check;
    },
    async authorize(record) {
      const held = record.heldMessage, scope = scopes.get(record)!;
      const target = await recipient.inspect(held.body.to); scope.check();
      if (!target || deliveryHash(target) !== deliveryHash(held.target)) return 'refused';
      scope.target = await describe(held.body.to); scope.check();
      if (!owner?.connected(held.machine) || !owner.checkHeldMessage) return 'unavailable';
      scope.connection = owner.connectionGeneration?.(held.machine); scope.bound = true;
      const query: DirectCallReceiptQuery = { callId: held.body.callId, callerId: held.body.from.agentId, targetId: held.body.to, epoch: held.body.epoch!, payloadHash: record.payloadHash };
      const response = await owner.checkHeldMessage(held.machine, query); scope.check();
      if (response.status === 403) return 'refused';
      const value = response.body as Record<string, unknown> | null;
      return response.status === 200 && value?.version === 1 && value.callId === query.callId && value.payloadHash === query.payloadHash && value.allowed === true ? 'allow' : 'unavailable';
    },
    async run(record, check) {
      if (!run) throw new Error('held_message_unavailable');
      const held = record.heldMessage, body = held.body;
      const target = scopes.get(record)?.target; check();
      let active = true;
      try {
        return await remoteCallers.run({ name: body.from.name, machineName: peerOf(held.machine)?.alias ?? 'another computer',
          machineId: held.machine, agentId: body.from.agentId, deliveryId: body.callId, context: body.context ?? { rootId: body.callId, depth: 0 },
          ...(body.from.projectName && { projectName: body.from.projectName }), ...(target?.name && { targetName: target.name }),
          admission: { heldMessage: true, targetId: body.to, tool: body.tool, argsHash: deliveryHash(body.args), current: () => { try { if (!active) return false; check(); return true; } catch { /* telemetry-exempt: retired authority refuses native input. */ return false; } } },
        }, () => run('send_message', body.to, formatAgentAddress({ agentId: body.from.agentId, machine: held.machine }), body.args));
      } finally { active = false; }
    },
  });
}

export function receiveHeldMessage(machine: string, body: AgentCallBody, authority?: GroupCallRequestAuthority): Promise<AgentCallOutcome> {
  try {
    const queue = heldQueue, recipient = heldRecipient, store = deliveries, generation = lifecycle;
    const refuse = (error: string): AgentCallRefusal => ({ status: 403, error, message: 'This held message is unavailable or no longer authorized. Nothing was delivered.' });
    if (!queue || !recipient || !authority?.key || !body.heldMessage || !directEpoch(body.epoch)) return Promise.resolve(refuse('held_message_unavailable'));
    const epoch = outgoingEpoch(machine), direction = connectionAuthority({ agentId: body.from.agentId, machineId: machine }, { agentId: body.to });
    const originalDirection = deliveryHash(direction), key = `${machine}/${deliveryHash(epoch)}/${body.callId}`;
    let admittedTarget: HeldMessageTarget | undefined;
    const current = () => {
      authority.assertRequest();
      if (generation !== lifecycle || queue !== heldQueue || recipient !== heldRecipient || store !== deliveries || !directMember(machine)
        || deliveryHash(epoch) !== deliveryHash(outgoingEpoch(machine))
        || admittedTarget && !recipient.current(body.to, admittedTarget)
        || originalDirection !== deliveryHash(connectionAuthority({ agentId: body.from.agentId, machineId: machine }, { agentId: body.to }))) throw new Error('held_message_authority_retired');
    };
    const hash = payloadHash(body);
    return executeIdempotentReceive<number>({
      key, hash, store, shareInFlight: false,
      validate: () => { current(); return undefined; },
      saved: (saved) => {
        if (saved.payloadHash !== hash) return { status: 400, error: 'idempotency_conflict', message: 'This delivery id names different content.' };
        if (saved.state === 'claimed' && queue.isInFlight(key)) return { result: textResult(JSON.stringify({ status: 'held', delivery_id: body.callId, message: 'A single delivery attempt is in progress. It will not be submitted twice.' })),
          delivery: { callId: body.callId, state: 'retry_later', reason: 'held_delivery_in_flight', receiptAt: saved.updatedAt } };
        return replayReceipt(body, saved);
      },
      seen: (seen) => seen.hash === hash ? seen.outcome
        : { status: 400, error: 'idempotency_conflict', message: 'This call id is already running with different content.' },
      admit: () => {
        const expiresAt = Date.parse(body.heldMessage!.issuedAt) + HELD_MESSAGE_TTL_MS;
        if (!Number.isFinite(expiresAt) || expiresAt <= Date.now() || Date.parse(body.heldMessage!.issuedAt) > Date.now() + CLOCK_SKEW_MS) return { outcome: refuse('held_message_expired') };
        return { admission: expiresAt };
      },
      execute: async (expiresAt) => {
        const target = await recipient.inspect(body.to); current();
        if (!target) return refuse('held_target_unavailable');
        admittedTarget = target; current();
        const record = await queue.enqueue(key, body, { version: 1, machine, body, target, authorityHash: originalDirection,
          expiresAt: new Date(Math.min(expiresAt, Date.now() + HELD_MESSAGE_TTL_MS)).toISOString() }, current);
        kickHeldMessages(); current(); return replayReceipt(body, record);
      },
      failure: (error) => {
        if (error instanceof HeldMessageCapacityError || error instanceof DeliveryStoreError && error.code === 'delivery_store_full') return { status: 429, error: 'held_message_capacity', message: 'The held-message queue or its bounded storage is full (20 per recipient, 200 per host). No older message was dropped.' };
        return refuse('held_message_unavailable');
      },
    });
  } catch (error) {
    // telemetry-exempt: preserve the async entry point's rejected-promise contract.
    return Promise.reject(error);
  }
}

/** Starts the receiving queue for `recipient`, if this computer has one. Returns what stops listening to it. */
export function startHeldMessages(recipient: HeldMessageRecipient | undefined): () => void {
  heldQueue?.dispose();
  heldRecipient = recipient;
  heldQueue = heldRecipient ? createHeldQueue(heldRecipient) : undefined;
  return heldRecipient?.onReady(() => kickHeldMessages()) ?? (() => {});
}

export function stopHeldMessages(): void {
  heldRecipient = undefined; heldQueue?.dispose(); heldQueue = undefined;
  if (heldTimer) clearTimeout(heldTimer); heldTimer = undefined;
}
