/** What a caller may learn afterwards about a call it sent: the receipt only, never the call again. */
import { parseAgentAddress } from '../../shared/agent-address';
import type { AnnexDeliveryEpoch, AnnexDeliveryStatus } from '../../shared/annex-delivery';
import { type DirectCallDisposition, type DirectCallReceiptQuery, isReceiptQuery } from './annex-agent-call-body';
import { isReadTool, QUEUED_TOOLS } from './annex-agent-call-limits';
import { seenCalls } from './annex-agent-call-once';
import { CLOCK_SKEW_MS, directEpoch, directMember, outgoingEpoch, remoteMachineOf, selfFingerprint } from './annex-agent-call-peers';
import { deliveries, lifecycle, runtimeQueueSession, transport } from './annex-agent-call-state';
import { DELIVERY_RETENTION_MS, deliveryHash, type ReceiverDelivery, type SenderDelivery } from './annex-delivery-store';
import { directPermission } from './annex-remote-caller';
import { pendingWakeCalls, sourceWakeCalls } from './annex-wake-calls';

export interface DirectCallProvenance {
  version: 1;
  localMachine: string;
  machine: string;
  callerId: string;
  targetId: string;
  tool: string;
  epoch: AnnexDeliveryEpoch;
  createdAt: string;
}
export type DirectSenderDelivery = SenderDelivery & { directCall?: DirectCallProvenance };
export type DirectReceiverDelivery = ReceiverDelivery & { directCall?: DirectCallProvenance };

export class DirectCallReceiptStoreError extends Error {
  readonly code = 'delivery_store_unavailable';
  constructor(readonly cause: unknown) { super('The direct call receipt store is unavailable. No disposition can be confirmed.'); }
}

function directClaimCurrent(claim: DirectCallProvenance | undefined, now: number): claim is DirectCallProvenance {
  if (!claim || claim.version !== 1 || claim.localMachine !== selfFingerprint() || typeof claim.machine !== 'string'
    || [claim.callerId, claim.targetId, claim.tool, claim.createdAt].some((value) => typeof value !== 'string' || !value || value.length > 200)
    || claim.callerId.includes('@') || claim.targetId.includes('@') || QUEUED_TOOLS.has(claim.tool) || isReadTool(claim.tool)
    || !directEpoch(claim.epoch) || !directMember(claim.machine)) return false;
  const age = now - Date.parse(claim.createdAt);
  return Number.isFinite(age) && age >= -CLOCK_SKEW_MS && age < DELIVERY_RETENTION_MS;
}

/**
 * Only an owned NEW direct mutation can be queried. The callback must be a
 * main-owned authenticated GET/status read; this method never dispatches,
 * retries, updates a receipt, or extends its fixed retention window.
 */
export async function reconcileDirectCall(callerId: string, callId: string,
  readReceipt: (machine: string, query: DirectCallReceiptQuery) => Promise<unknown>, now = Date.now()): Promise<DirectCallDisposition | undefined> {
  const generation = lifecycle;
  const owner = transport;
  const store = deliveries;
  let record: DirectSenderDelivery | undefined;
  try { record = store.get().deliveries.find((r) => r.callId === callId && r.callerId === callerId); }
  catch (error) { throw new DirectCallReceiptStoreError(error); }
  const claim = record?.directCall;
  if (!record || typeof record.targetId !== 'string' || typeof record.payloadHash !== 'string' || !directClaimCurrent(claim, now)
    || claim.callerId !== callerId || claim.targetId !== parseAgentAddress(record.targetId).agentId
    || claim.machine !== remoteMachineOf(record.targetId) || claim.tool !== record.tool || !/^[a-f0-9]{64}$/.test(record.payloadHash)) return undefined;
  const current = () => generation === lifecycle && owner === transport && store === deliveries && directClaimCurrent(claim, Date.now())
    && deliveryHash(claim.epoch) === deliveryHash(outgoingEpoch(claim.machine))
    && directPermission(claim.machine, callerId, claim.targetId, claim.tool, false);
  if (!current()) return undefined;
  const unconfirmed: DirectCallDisposition = { callId, state: 'indeterminate', receiptAt: record.updatedAt };
  if (!owner?.connected(claim.machine)) return unconfirmed;
  let reply: unknown;
  try { reply = await readReceipt(claim.machine, { callId, callerId, targetId: claim.targetId, epoch: { ...claim.epoch }, payloadHash: record.payloadHash }); }
  catch (error) {
    if (!current()) return undefined;
    if (error instanceof DirectCallReceiptStoreError) throw error;
    return unconfirmed;
  }
  if (!current()) return undefined;
  if (!owner.connected(claim.machine)) return unconfirmed;
  const value = reply as Partial<DirectCallDisposition> | null;
  const age = now - Date.parse(value?.receiptAt ?? '');
  if (!value || value.callId !== callId || !['pending', 'delivered', 'refused', 'indeterminate'].includes(value.state ?? '')
    || !Number.isFinite(age) || age < -CLOCK_SKEW_MS || age >= DELIVERY_RETENTION_MS) return unconfirmed;
  return { callId, state: value.state!, receiptAt: value.receiptAt! };
}

/** Missing provenance (all legacy claims) is deliberately not a receipt authorization. */
export function receiveDirectCallReceipt(senderMachine: string, query: unknown, now = Date.now()): DirectCallDisposition | undefined {
  if (!isReceiptQuery(query)) return undefined;
  const machine = senderMachine.toLowerCase();
  if (!directMember(machine)) return undefined;
  const epoch = outgoingEpoch(machine);
  if (query.epoch.sender !== epoch.receiver || query.epoch.receiver !== epoch.sender) return undefined;
  const key = `${machine}/${deliveryHash(epoch)}/${query.callId}`;
  let record: DirectReceiverDelivery | undefined;
  try { record = deliveries.get().inbox.find((r) => r.key === key); }
  catch (error) { throw new DirectCallReceiptStoreError(error); }
  const claim = record?.directCall;
  if (!record || !directClaimCurrent(claim, now) || claim.machine !== machine || claim.callerId !== query.callerId || claim.targetId !== query.targetId
    || deliveryHash(claim.epoch) !== deliveryHash(query.epoch) || record.payloadHash !== query.payloadHash
    || !directPermission(machine, query.callerId, query.targetId, claim.tool, true)) return undefined;
  const queueLost = record.state === 'delivered' && record.reason === 'runtime_queued' && record.runtimeQueueSession !== runtimeQueueSession;
  let wakePending = false;
  const heldWake = record.state === 'retry_later' && record.reason === 'wake_approval_pending' ? pendingWakeCalls.get(key) : undefined;
  if (heldWake) {
    try { heldWake.current(); wakePending = heldWake.pending && heldWake.until > now; }
    catch { /* telemetry-exempt: a retired continuation never becomes a pending receipt. */ }
  }
  const state = record.state === 'claimed' ? seenCalls.has(key) ? 'pending' : 'indeterminate'
    : wakePending ? 'pending' : queueLost || record.state === 'retry_later' ? 'indeterminate' : record.state;
  return { callId: query.callId, state, receiptAt: record.updatedAt };
}

/** A sender may inspect only its own delivery, never another agent's payload. */
export function getDelivery(callerId: string, callId: string): AnnexDeliveryStatus | undefined {
  const found = deliveries.get().deliveries.find((r) => r.callId === callId && r.callerId === callerId);
  if (!found) return undefined;
  if ('directCall' in found) {
    const claim = (found as DirectSenderDelivery).directCall;
    if (!directClaimCurrent(claim, Date.now()) || claim.callerId !== callerId
      || deliveryHash(claim.epoch) !== deliveryHash(outgoingEpoch(claim.machine))
      || !directPermission(claim.machine, callerId, claim.targetId, claim.tool, false)) return undefined;
  }
  const { payloadHash: _hash, result: _result, failureNotified: _notified, context: _context, readinessRetry: _readiness, directCall: _direct, groupCall: _group, ...status } = found as DirectSenderDelivery;
  if (status.state === 'retry_later' && status.reason === 'wake_approval_pending') {
    const held = sourceWakeCalls.get(callId);
    let live = false;
    try { live = !!held?.pending && held.expiresAt > Date.now() && held.current(); }
    catch { /* telemetry-exempt: missing original authority is uncertainty, never renewed permission. */ }
    if (!live) return { ...status, state: 'indeterminate', reason: 'wake_operation_retired' };
  }
  // Keep historical diagnostics on disk; project them separately from current failure.
  if (status.state === 'delivered' && status.reason) {
    const { reason, ...delivered } = status;
    return { ...delivered, lastReason: reason };
  }
  return status;
}
