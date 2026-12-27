/**
 * Messages to agents on other computers, from being queued to their receipt:
 * kept on disk, sent in order per sender and receiver, retried until they
 * expire, and never sent again once their outcome is unknown.
 */
import { tel } from '../telemetry/facade';
import { type AgentCallBody, type DirectCallDisposition, type DirectCallReceiptQuery, payloadHash, receiptOf } from './annex-agent-call-body';
import { OUTBOX_MAX_PER_MACHINE, OUTBOX_MAX_TOTAL } from './annex-agent-call-limits';
import { isNetworkComputer, outgoingEpoch, selfFingerprint } from './annex-agent-call-peers';
import { deliveries, lifecycle, logFlushError, type OutboxItem, service, transport } from './annex-agent-call-state';
import { boundedDeliveryResult, DELIVERY_MAX_AGE_MS, deliveryFailure, deliveryHash, readDeliveries } from './annex-delivery-store';
import { HELD_MESSAGE_TTL_MS } from './annex-held-delivery';
import { DELIVERY_RETRY_BASE_MS as RETRY_MS, DELIVERY_RETRY_MAX_ATTEMPT, DELIVERY_RETRY_MAX_MS as RETRY_MAX_MS } from './backoff-constants';
import { textResult } from './clubhouse-mcp/tool-result';
import type { McpToolResult } from './clubhouse-mcp/types';
import type { HeldAgentIdentity } from './held-agent-identity';
import { type HeldMessageApprovalFactory, heldMessageApprovalQuery } from './held-message-approval';
import { logFailure } from './log-failure';
import { appLog } from './log-service';
import { bindCreatedRecords, capturePairing, recordActive } from './pairing-bindings';
import type { PeerReconnectSubscription } from './peer-reconnect-scheduler';
import { backoff, pendingCall } from './timing';

/** The receiver explicitly confirmed that a busy target accepted no input. */
export const READINESS_RETRY_MS = 15_000;
/** The connection changed under a capability check: nothing was sent, so ask again once the new one settles (#5816). */
export const CONNECTION_CHANGED_RETRY_MS = 5_000;
const deliveryBackoff = backoff(RETRY_MS, RETRY_MAX_MS);
/** How long a queued message refused as "not connected" is tried again, in case the link hasn't arrived there yet. */
const NOT_CONNECTED_GRACE_MS = 10 * 60_000;

export const queuedResult = (callId: string, message: string): McpToolResult => {
  const delivery = deliveries.get().deliveries.find((record) => record.callId === callId);
  if (delivery && ['delivered', 'refused', 'expired', 'indeterminate'].includes(delivery.state)) {
    return textResult(JSON.stringify({ status: delivery.state, delivery_id: callId, message: `${message} The retained tool result is unavailable. Check the recipient before sending new work.` }), delivery.state !== 'delivered');
  }
  const expiresAt = delivery ? new Date(Date.parse(delivery.heldMessage?.issuedAt ?? delivery.queuedAt) + (delivery.heldMessage ? HELD_MESSAGE_TTL_MS : DELIVERY_MAX_AGE_MS)).toISOString() : undefined;
  return textResult(JSON.stringify({
    status: 'queued', delivery_id: callId, expires_at: expiresAt,
    message: delivery?.heldMessage
      ? `${message} Held for up to 24 hours from the original send, with authorization checked again before delivery. It waits for an ordinary wake and never wakes the recipient. Use cancel_delivery with this delivery_id to cancel before input acceptance. This confirms stored work, not delivery or model execution.`
      : `${message} Retained for up to 7 days from the original queue time. Delivery is retried when the computer is reachable and the recipient can accept input, with authorization checked again. A sleeping recipient must be running before delivery; this queue does not wake it. If the receiver confirms the recipient is sleeping, this attempt is refused: wake it first, then send new work. This confirms stored work, not delivery or model execution.`,
  }));
};
export const deliveryLane = (body: AgentCallBody) => JSON.stringify([body.from.agentId, body.to]);

export async function queue(machine: string, body: AgentCallBody, targetId: string, direct?: { authorization: { policyHash: string }; current(): boolean }, heldCurrent?: () => boolean, heldSender?: HeldAgentIdentity, heldApproval?: HeldMessageApprovalFactory): Promise<string> {
  const current = () => { if (direct && !direct.current() || body.heldMessage && !heldCurrent?.()) throw new Error('The original sender authority changed before admission.'); };
  const idempotencyKeyHash = body.args.idempotency_key !== undefined || body.args.task_id !== undefined
    ? deliveryHash([selfFingerprint(), body.from.agentId, machine, body.to, body.tool, body.args.idempotency_key ?? body.args.task_id, undefined, body.epoch]) : undefined;
  let admitted = body.callId;
  await deliveries.update((file) => {
    const existing = file.deliveries.find((r) => r.callId === body.callId || idempotencyKeyHash && (r.idempotencyKeyHash === idempotencyKeyHash || r.callId === idempotencyKeyHash));
    if (existing) {
      // A concurrent caller has its own provisional call ID/root and clock.
      // Compare under the already admitted intent, just as the fast path does.
      const comparison = { ...body, context: existing.context ?? body.context,
        ...(body.heldMessage && existing.heldMessage && { heldMessage: existing.heldMessage }) };
      if (existing.payloadHash !== payloadHash(comparison)) throw new Error('idempotency_conflict: this delivery key already names different content.');
      admitted = existing.callId;
      return;
    }
    if (file.outbox.length >= OUTBOX_MAX_TOTAL || file.outbox.filter((i) => i.machine === machine).length >= OUTBOX_MAX_PER_MACHINE) throw new Error('Too many messages are already waiting. Retry after earlier deliveries finish.');
    const queuedAt = new Date().toISOString();
    const receipt = heldApproval ? heldApproval({ id: body.callId, machine, body, queuedAt, heldSender }) : undefined;
    current();
    // Fails closed: a delivery that cannot be bound to this pairing is not queued.
    bindCreatedRecords('delivery', [{ key: body.callId, peers: [machine] }]);
    file.outbox.push({ id: body.callId, machine, body, queuedAt, ...(direct && { remoteDispatcherAuthorization: direct.authorization }), ...(heldSender && { heldSender }), ...(receipt && { heldApprovalReceipt: receipt }) });
    file.deliveries.push({
      callId: body.callId, callerId: body.from.agentId, targetId, tool: body.tool,
      state: 'queued', queuedAt, updatedAt: queuedAt, attempts: 0, payloadHash: payloadHash(body), context: body.context, ...(body.heldMessage && { heldMessage: body.heldMessage }),
      ...(idempotencyKeyHash && { idempotencyKeyHash }),
    });
  }, Date.now(), direct || body.heldMessage ? { prepare: async () => { current(); }, check: current } : undefined);
  return admitted;
}

/** Messages waiting for `machine`, in the order they were sent. */
export function waitingFor(machine: string): OutboxItem[] {
  return readDeliveries(deliveries).waitingFor(machine);
}

/**
 * Whether the other machine's answer means "try again later": it was busy, it
 * refused for its limits, or it wasn't ready for agent calls yet.
 */
function transient(status: number, body: unknown, queuedAt: string): boolean {
  const error = (body as { error?: unknown } | null)?.error;
  // A link made while the other machine was off may not have reached it yet: worth a few more tries.
  const young = Date.now() - Date.parse(queuedAt) < NOT_CONNECTED_GRACE_MS;
  return status >= 500 || status === 429 || (status === 404 && error === 'unavailable') || (status === 403 && error === 'not_connected' && young);
}

const flushing = new Map<string, { generation: number; promise: Promise<void> }>();
let reconnectSubscription: PeerReconnectSubscription | undefined;

export function retryLater(machine: string, delay = RETRY_MS): void {
  for (const item of waitingFor(machine)) {
    if (item.body.heldMessage) delay = Math.min(delay, Math.max(1, Date.parse(item.body.heldMessage.issuedAt) + HELD_MESSAGE_TTL_MS - Date.now()));
  }
  reconnectSubscription?.scheduleRetry(machine, delay, { keepEarlier: true });
}

let notifyingFailures: Promise<void> | undefined;
const noticeRetry = pendingCall(() => void notifyFailures().catch(logFlushError));

export function notifyFailures(): Promise<void> {
  if (notifyingFailures) return notifyingFailures;
  const pending = deliverFailureNotices().finally(() => {
    if (notifyingFailures !== pending) return;
    notifyingFailures = undefined;
    if (service.onDeliveryFailure && deliveries.get().deliveries.some((r) => r.failureNotified === false)) noticeRetry.start(RETRY_MS);
  });
  notifyingFailures = pending;
  return pending;
}

async function deliverFailureNotices(): Promise<void> {
  const callback = service.onDeliveryFailure;
  const store = deliveries;
  if (!callback) return;
  for (const status of store.get().deliveries.filter((r) => r.failureNotified === false)) {
    const notice = deliveryFailure(status);
    if (!notice) continue;
    if (await callback(notice) === false) continue;
    await store.update((file) => {
      const saved = file.deliveries.find((r) => r.callId === status.callId);
      if (saved) saved.failureNotified = true;
    });
  }
}

/**
 * How long a not-ready wait lasts: the readiness retry at first, growing with
 * the item's age up to the ordinary maximum, so a receiver that never becomes
 * ready sees a bounded number of tries before the seven-day expiry (#3829).
 */
function readinessBackoff(queuedAt: string, at = Date.now()): number {
  return Math.min(RETRY_MAX_MS, Math.max(READINESS_RETRY_MS, Math.floor((at - Date.parse(queuedAt)) / 4)));
}

/**
 * Waits for a receiver that hasn't published what this delivery needs (#3829).
 * No input was sent. The wait grows with the item's age, between the readiness
 * retry and the ordinary maximum, and the seven-day expiry still ends it.
 */
async function deferNotReady(item: OutboxItem, machine: string, detail: string): Promise<void> {
  const retry = readinessBackoff(item.queuedAt);
  await deliveries.update((file) => {
    const saved = file.deliveries.find((r) => r.callId === item.id)!;
    // Marked sending just before the last check, but nothing went: this attempt doesn't count.
    if (saved.state === 'sending' && saved.attempts > 0) saved.attempts--;
    Object.assign(saved, { state: 'retry_later', reason: 'receiver_not_ready', readinessRetry: false, nextAttemptAt: new Date(Date.now() + retry).toISOString(), updatedAt: new Date().toISOString() });
  });
  appLog('core:annex', 'info', 'An agent delivery waits for the receiver', { meta: { callId: item.id, targetAgent: item.body.to, detail, retryMs: retry } });
  retryLater(machine, retry);
}

async function finishDelivery(item: OutboxItem, state: 'delivered' | 'refused' | 'expired' | 'indeterminate', result: McpToolResult, reason?: string): Promise<void> {
  await deliveries.update((file) => {
    const status = file.deliveries.find((r) => r.callId === item.id)!;
    Object.assign(status, { state, result: boundedDeliveryResult(result), updatedAt: new Date().toISOString(), ...(reason && { reason }) });
    delete status.nextAttemptAt;
    if (state !== 'delivered') status.failureNotified = false;
    file.outbox = file.outbox.filter((i) => i.id !== item.id);
  });
  if (state !== 'delivered') {
    // The refusal text names which check refused (#3829); it is fixed product text, never message content.
    const detail = reason === 'authorization_revoked' ? result.content.find((part) => part.type === 'text')?.text : undefined;
    appLog('core:annex', 'warn', 'An agent delivery ended without confirmed delivery', { meta: { callId: item.id, targetAgent: item.body.to, state, reason, ...(detail && { detail }) } });
    await notifyFailures();
  }
}

export async function revokeHeldSender(item: OutboxItem, reason: 'authorization_revoked' | 'held_message_expired' = 'authorization_revoked'): Promise<void> {
  await deliveries.update(file => {
    const waiting = file.outbox.find(value => value.id === item.id);
    if (!waiting) return;
    waiting.heldCancellation = true; waiting.heldCancellationReason = reason; delete waiting.heldApprovalReceipt;
    const status = file.deliveries.find(value => value.callId === item.id)!;
    Object.assign(status, { state: 'indeterminate', reason: 'held_revocation_pending', failureNotified: false, updatedAt: new Date().toISOString(),
      result: textResult('Authorization was withdrawn. Cancellation is pending; prior input acceptance is not yet confirmed. No new input will be sent.', true) });
  });
  await notifyFailures();
}

/** Local expiry never depends on a successful exchange with an offline peer. */
export async function expireHeldSourceMessages(machine: string): Promise<void> {
  const generation = lifecycle;
  for (const item of waitingFor(machine)) {
    if (generation !== lifecycle) return;
    if (!item.body.heldMessage || Date.parse(item.body.heldMessage.issuedAt) + HELD_MESSAGE_TTL_MS > Date.now()) continue;
    const status = deliveries.get().deliveries.find(record => record.callId === item.id);
    const unknown = !!item.heldApprovalSpent || !item.heldApprovalReceipt && !!status?.attempts;
    await finishDelivery(item, unknown ? 'indeterminate' : 'expired',
      textResult(unknown ? 'The held delivery outcome is unknown. No input will be resubmitted.' : 'Not delivered: expired after 24 hours.', true),
      item.heldApprovalSpent ? 'held_delivery_unconfirmed' : unknown ? 'cancellation_unconfirmed' : 'held_message_expired');
  }
}

/**
 * Sends each sender-to-receiver lane in order. A transient answer defers only
 * that lane to its retry deadline; unrelated lanes continue. A refusal is final.
 * Only a durable receiving-tool receipt completes delivery. A transport ACK
 * alone says nothing about either runtime acceptance or model execution.
 */
export async function flushOutbox(machine: string): Promise<void> {
  if (!transport) return;
  const generation = lifecycle;
  const active = flushing.get(machine);
  if (active?.generation === generation) {
    await active.promise;
    if (generation !== lifecycle) return;
    // The caller may have queued work after the active pass inspected its tail.
    return flushOutbox(machine);
  }
  const run = Promise.resolve().then(() => flushOutboxPass(machine, generation));
  const entry = { generation, promise: run };
  flushing.set(machine, entry);
  let failed = false;
  try { await run; }
  catch (err) { failed = true; throw err; }
  finally {
    if (flushing.get(machine) === entry) flushing.delete(machine);
    // A disconnected check or an unexpected exception must not strand queued
    // work. Keep lane deadlines on normal completion; faults get bounded backoff
    // even if an unrelated lane already has a much later timer.
    if (generation === lifecycle) {
      if (waitingFor(machine).length > 0) {
        if (failed || !reconnectSubscription?.hasRetry(machine)) retryLater(machine);
      } else {
        // Nothing is left, even if a later notice step failed: a fallback set
        // by an earlier interrupted pass must not run a spurious sync and empty
        // flush. Failure notices keep their own retry timer.
        reconnectSubscription?.cancelRetry(machine);
      }
    }
  }
}

async function flushOutboxPass(machine: string, generation: number): Promise<void> {
  if (!transport || generation !== lifecycle) return;
  const session = transport;
  const authorize = service.authorizeQueuedCall;
  await expireHeldSourceMessages(machine);
  if (generation !== lifecycle) return;
  // One deferred head per lane per pass. An all-busy machine waits for its
  // earliest retry timer instead of immediately selecting the same item again.
  const deferred = new Set<string>();
  const heldDeferred = new Set<string>();
  {
    for (;;) {
      if (generation !== lifecycle) return;
      const waiting = waitingFor(machine);
      const item = waiting.find((pending, index) => !heldDeferred.has(pending.id) && !deferred.has(deliveryLane(pending.body))
        && (pending.body.heldMessage || !waiting.slice(0, index).some(earlier => heldDeferred.has(earlier.id) && deliveryLane(earlier.body) === deliveryLane(pending.body))));
      if (!item) return;
      if (item.heldCancellation) {
        const expired = Date.now() >= Date.parse(item.body.heldMessage!.issuedAt) + HELD_MESSAGE_TTL_MS;
        if (!session.connected(machine)) {
          if (expired) { await finishDelivery(item, 'indeterminate', textResult('Cancellation cleanup expired while offline; prior acceptance is unknown. No new input will be sent.', true), 'cancellation_unconfirmed'); continue; }
          return;
        }
        const query: DirectCallReceiptQuery = { callId: item.id, callerId: item.body.from.agentId, targetId: item.body.to, epoch: item.body.epoch!, payloadHash: payloadHash(item.body) };
        try {
          const response = await session.post(machine, '/api/v1/network/held-message-cancel', query as unknown as Record<string, unknown>);
          if (generation !== lifecycle) return;
          const state = (response.body as { state?: string } | null)?.state;
          const receipt = receiptOf(response.body, item.id);
          if (response.status === 200 && receipt?.state === 'delivered') {
            await finishDelivery(item, 'delivered', textResult('The receiving runtime accepted the message before cancellation.')); continue;
          }
          if (response.status === 200 && state === 'cancelled') {
            const reason = item.heldCancellationReason ?? 'sender_cancelled';
            await finishDelivery(item, reason === 'held_message_expired' ? 'expired' : 'refused', textResult(reason === 'authorization_revoked' ? 'Not delivered: the sender permission was revoked.' : reason === 'held_message_expired' ? 'Not delivered: expired after 24 hours.' : 'Cancelled before delivery.'), reason); continue;
          }
          if (response.status === 200 && receipt?.state === 'refused') {
            await finishDelivery(item, receipt.reason === 'held_message_expired' ? 'expired' : 'refused', textResult(receipt.reason === 'held_message_expired' ? 'Not delivered: expired after 24 hours.' : 'The receiving host refused this message before input.', true), receipt.reason); continue;
          }
          if (response.status === 200 && ['too_late', 'unknown'].includes(state ?? '')) {
            await finishDelivery(item, 'indeterminate', textResult('Cancellation could not confirm that input was prevented. This message will not be resubmitted.', true), 'cancellation_unconfirmed'); continue;
          }
        } catch { /* telemetry-exempt: persist cancellation and retry cleanup, never input. */ }
        if (expired) {
          await finishDelivery(item, 'indeterminate', textResult('Cancellation cleanup expired; prior input acceptance is unknown. No new input will be sent.', true), 'cancellation_unconfirmed'); continue;
        }
        deferred.add(deliveryLane(item.body)); retryLater(machine); continue;
      }
      if (item.heldApprovalSpent) {
        const expired = Date.now() >= Date.parse(item.body.heldMessage!.issuedAt) + HELD_MESSAGE_TTL_MS;
        if (!isNetworkComputer(machine) || deliveryHash(item.body.epoch) !== deliveryHash(outgoingEpoch(machine)) || expired) {
          await finishDelivery(item, 'indeterminate', textResult('The held delivery outcome is unknown. No input will be resubmitted.', true), 'held_delivery_unconfirmed'); continue;
        }
        if (!session.connected(machine)) return;
        try {
          const receipt = await session.readDeliveryReceipt?.(machine, heldMessageApprovalQuery(item)) as Partial<DirectCallDisposition> | undefined;
          if (generation !== lifecycle) return;
          if (receipt?.callId !== item.id || !Number.isFinite(Date.parse(receipt.receiptAt ?? ''))) throw new Error('held_delivery_state_unavailable');
          if (receipt.state === 'delivered') {
            await finishDelivery(item, 'delivered', textResult('The receiving runtime accepted the held message.')); continue;
          }
          if (receipt.state === 'refused') {
            await finishDelivery(item, 'refused', textResult('Not delivered: the receiving host refused the held message.', true), 'authorization_revoked'); continue;
          }
          if (receipt.state === 'indeterminate') {
            await finishDelivery(item, 'indeterminate', textResult('The held delivery outcome is unknown. No input will be resubmitted.', true), 'held_delivery_unconfirmed'); continue;
          }
        } catch { /* telemetry-exempt: status-only transport retry, never an input submission. */ }
        heldDeferred.add(item.id); retryLater(machine); continue;
      }
      if (item.body.group) {
        await finishDelivery(item, 'indeterminate', textResult('Group lifecycle calls are never automatically dispatched or resumed.', true), 'group_call_not_replayed');
        continue;
      }
      if (item.body.heldMessage && Date.now() >= Date.parse(item.body.heldMessage.issuedAt) + HELD_MESSAGE_TTL_MS) {
        if (deliveries.get().deliveries.find(record => record.callId === item.id)!.attempts > 0) { await revokeHeldSender(item, 'held_message_expired'); continue; }
        await finishDelivery(item, 'expired', textResult('Not delivered: expired after 24 hours.', true), 'held_message_expired'); continue;
      }
      if (Date.now() - Date.parse(item.queuedAt) >= DELIVERY_MAX_AGE_MS) {
        await finishDelivery(item, 'expired', textResult('Delivery expired after seven days without a receiving receipt.', true), 'expired');
        continue;
      }
      if (!isNetworkComputer(machine)) {
        await finishDelivery(item, 'refused', textResult('The target computer is no longer authorized in this Annex Network.', true), 'peer_revoked');
        continue;
      }
      if (!item.body.epoch) {
        await finishDelivery(item, 'indeterminate', textResult('This pending delivery predates durable claims and pairing-bound identities. Earlier input acceptance cannot be proven; automatic redelivery is disabled.', true), 'legacy_delivery_unverified');
        continue;
      }
      if (item.body.epoch && deliveryHash(item.body.epoch) !== deliveryHash(outgoingEpoch(machine))) {
        const attempted = deliveries.get().deliveries.find((r) => r.callId === item.id)!.attempts > 0;
        await finishDelivery(item, attempted ? 'indeterminate' : 'refused', textResult('This delivery belongs to an earlier network pairing. No input was sent under the new authorization; any earlier acceptance is unconfirmed.', true), 'pairing_changed');
        continue;
      }
      if (!recordActive('delivery', item.id, [machine])) {
        const attempted = deliveries.get().deliveries.find((r) => r.callId === item.id)!.attempts > 0;
        await finishDelivery(item, attempted ? 'indeterminate' : 'refused', textResult('This delivery was queued before that computer was removed or paired again. No input was sent under the new pairing; any earlier acceptance is unconfirmed.', true), 'pairing_changed');
        continue;
      }
      const pairingNow = capturePairing(machine);
      const authorization = authorize ? await authorize(item) : { allowed: false as const, reason: 'Sender authorization is unavailable; this delivery cannot be sent.' };
      if (generation !== lifecycle) return;
      if (authorization.allowed === false) {
        if (authorization.notReady) { await deferNotReady(item, machine, authorization.reason); deferred.add(deliveryLane(item.body)); continue; }
        if (item.body.heldMessage && deliveries.get().deliveries.find(record => record.callId === item.id)!.attempts > 0) {
          await revokeHeldSender(item); continue;
        }
        await finishDelivery(item, 'refused', textResult(authorization.reason, true), 'authorization_revoked');
        continue;
      }
      if (!session.connected(machine)) return;
      const status = deliveries.get().deliveries.find((r) => r.callId === item.id)!;
      const savedDeadline = Date.parse(status.nextAttemptAt ?? '');
      // A reason string is diagnostic, not proof of safe readiness retry. Old
      // unmarked records keep their stored deadline because provenance is unknown.
      const deadline = status.readinessRetry === true ? Math.min(savedDeadline, Date.parse(status.updatedAt) + readinessBackoff(item.queuedAt, Date.parse(status.updatedAt))) : savedDeadline;
      const delay = deadline - Date.now();
      if (delay > 0) {
        if (item.body.heldMessage && status.heldAdmitted) heldDeferred.add(item.id); else deferred.add(deliveryLane(item.body));
        retryLater(machine, delay); continue;
      }
      let supported: boolean;
      const negotiatedOn = session.connectionGeneration?.(machine);
      try { supported = await session.supportsDurableDelivery(machine); if (supported && item.body.heldMessage) supported = await session.supportsHeldMessages?.(machine) === true; }
      catch (err) {
        tel.exception(Object.assign(new Error('annex_delivery_capability_failed'), { stack: undefined }), { origin: 'main', handled: true });
        if (generation !== lifecycle) return;
        logFailure('core:annex', 'Could not negotiate durable agent delivery', err);
        // A check the old connection dropped says nothing about the new one.
        const retry = session.connectionGeneration?.(machine) !== negotiatedOn ? CONNECTION_CHANGED_RETRY_MS : RETRY_MS;
        await deliveries.update((file) => {
          Object.assign(file.deliveries.find((r) => r.callId === item.id)!, { state: 'retry_later', reason: 'capability_check_unavailable', readinessRetry: false, nextAttemptAt: new Date(Date.now() + retry).toISOString(), updatedAt: new Date().toISOString() });
        });
        retryLater(machine, retry);
        return;
      }
      if (generation !== lifecycle) return;
      if (!supported) {
        await finishDelivery(item, status.attempts ? 'indeterminate' : 'refused', textResult('The other computer does not support durable delivery. Update it before sending new work. No input was sent by this attempt; any earlier acceptance is unconfirmed.', true), 'durable_delivery_unsupported');
        continue;
      }
      await deliveries.update((file) => {
        const saved = file.deliveries.find((r) => r.callId === item.id)!;
        saved.state = 'sending';
        delete saved.nextAttemptAt;
        saved.attempts++;
        saved.updatedAt = new Date().toISOString();
      });
      if (generation !== lifecycle) return;
      const currentAuthorization = await authorize!(item);
      if (generation !== lifecycle) return;
      if (currentAuthorization.allowed === false) {
        if (currentAuthorization.notReady) { await deferNotReady(item, machine, currentAuthorization.reason); deferred.add(deliveryLane(item.body)); continue; }
        if (item.body.heldMessage && status.attempts > 0) { await revokeHeldSender(item); continue; }
        await finishDelivery(item, 'refused', textResult(currentAuthorization.reason, true), 'authorization_revoked');
        continue;
      }
      if (!isNetworkComputer(machine) || !pairingNow() || deliveryHash(item.body.epoch) !== deliveryHash(outgoingEpoch(machine))) {
        await finishDelivery(item, 'refused', textResult('The network pairing changed before input was sent.', true), 'pairing_changed');
        continue;
      }
      if (!session.connected(machine)) return;
      // A reconnect since the capability check makes that answer stale: nothing was sent, so check again shortly.
      if (session.connectionGeneration?.(machine) !== negotiatedOn) {
        await deliveries.update((file) => {
          const saved = file.deliveries.find((r) => r.callId === item.id)!;
          // This attempt sent nothing: it does not count toward an unconfirmed earlier acceptance.
          Object.assign(saved, { state: 'retry_later', reason: 'connection_changed', readinessRetry: false, attempts: Math.max(0, saved.attempts - 1), nextAttemptAt: new Date(Date.now() + CONNECTION_CHANGED_RETRY_MS).toISOString(), updatedAt: new Date().toISOString() });
        });
        retryLater(machine, CONNECTION_CHANGED_RETRY_MS);
        return;
      }
      // A callback may have consumed Ask while capability/authorization I/O yielded.
      // A spent item can only retrieve state, even when this pass captured its former receipt.
      if (deliveries.get().outbox.find(value => value.id === item.id)?.heldApprovalSpent) continue;
      let reason = 'transport_unavailable';
      let targetNotReady = false;
      let heldAdmitted = false;
      let response: { status: number; body: unknown } | undefined;
      try {
        response = await session.post(machine, '/api/v1/network/agent-call', item.body as unknown as Record<string, unknown>);
      } catch (err) {
        tel.exception(Object.assign(new Error('annex_delivery_transport_failed'), { stack: undefined }), { origin: 'main', handled: true });
        logFailure('core:annex', 'A durable agent delivery attempt failed', err, { callId: item.id });
      }
      if (generation !== lifecycle) return;
      const stillWaiting = deliveries.get().outbox.find(value => value.id === item.id);
      if (!stillWaiting || stillWaiting.heldCancellation) continue;
      if (response) {
        const receipt = receiptOf(response.body, item.id);
        const answer = (response.body as { result?: McpToolResult } | null)?.result;
        if (item.body.heldMessage && response.status === 429 && (response.body as { error?: string } | null)?.error === 'held_message_capacity') {
          await finishDelivery(item, 'refused', textResult('The recipient held-message queue is full, or its bounded storage has no room (20 per recipient, 200 per host). No older message was dropped.', true), 'held_message_capacity'); continue;
        }
        if (receipt?.state === 'delivered' && response.status === 200 && answer && !answer.isError && Array.isArray(answer.content)) {
          await finishDelivery(item, 'delivered', answer);
          continue;
        }
        if (receipt?.state === 'indeterminate') {
          await finishDelivery(item, 'indeterminate', textResult(receipt.reason ?? 'The receiver restarted during delivery. It will not run this call again; inspect the target before sending new work.', true), receipt.reason ?? 'receiver_interrupted');
          continue;
        }
        if (response.status >= 200 && response.status < 300 && (!receipt || receipt.state === 'delivered')) {
          await finishDelivery(item, 'indeterminate', textResult('The other computer answered without a valid durable receiving-tool receipt. Input may already have been accepted; automatic redelivery is disabled.', true), receipt ? 'invalid_durable_receipt' : 'missing_durable_receipt');
          continue;
        }
        if (receipt?.state === 'refused' || (response.status !== 200 && receipt?.state !== 'retry_later' && !transient(response.status, response.body, item.queuedAt))) {
          const message = (response.body as { message?: string } | null)?.message;
          await finishDelivery(item, 'refused', answer ?? textResult(message ?? receipt?.reason ?? 'The other computer refused this delivery.', true), receipt?.reason ?? `http_${response.status}`);
          continue;
        }
        reason = receipt?.reason ?? (answer?.isError ? 'tool_retry_later' : `http_${response.status}`);
        targetNotReady = receipt?.state === 'retry_later' && ['target_not_ready', 'sleeping_held'].includes(receipt.reason ?? '');
        heldAdmitted = !!item.body.heldMessage && receipt?.state === 'retry_later' && receipt.reason === 'sleeping_held';
      }
      const retry = targetNotReady ? readinessBackoff(item.queuedAt) : deliveryBackoff(Math.min(status.attempts, DELIVERY_RETRY_MAX_ATTEMPT));
      await deliveries.update((file) => {
        const saved = file.deliveries.find((r) => r.callId === item.id)!;
        Object.assign(saved, { state: 'retry_later', reason, readinessRetry: targetNotReady, nextAttemptAt: new Date(Date.now() + retry).toISOString(), updatedAt: new Date().toISOString() });
        if (heldAdmitted) saved.heldAdmitted = true;
      });
      if (generation !== lifecycle) return;
      if (heldAdmitted || item.body.heldMessage && status.heldAdmitted) heldDeferred.add(item.id); else deferred.add(deliveryLane(item.body));
      retryLater(machine, retry);
      continue;
    }

  }
}

/** Retries wait on this subscription; none once the service has stopped. */
export function useReconnect(subscription: PeerReconnectSubscription | undefined): void {
  reconnectSubscription = subscription;
}

/** Nothing is being sent, retried or noticed any more; what waits stays on disk. */
export function resetOutbox(): void {
  flushing.clear();
  reconnectSubscription?.cancelAllRetries();
  noticeRetry.clear();
  notifyingFailures = undefined;
}
