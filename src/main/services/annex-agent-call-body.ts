/** The form of an agent call between computers, and of the receipt that answers it. */
import type { AnnexDeliveryEpoch, AnnexDeliveryReceipt } from '../../shared/annex-delivery';
import { WAKE_TOOL } from '../../shared/connection-grants';
import { isRecord, onlyKeys } from '../../shared/records';
import { type Checked, closedRecord, copyFields, listOf, matching, oneOf, openRecord, optional, text, whole } from '../../shared/shapes';
import { AGENT_CALL_MAX_BYTES, AGENT_CALL_VERSION, directEpoch } from './annex-agent-call-peers';
import { agentCallPayloadHash, type DurableAgentCall, validGroupAgentCallIntent } from './annex-delivery-store';
import type { McpToolResult } from './clubhouse-mcp/types';

export type AgentCallBody = DurableAgentCall;

export const payloadHash = agentCallPayloadHash;

/** Status-only reconciliation. Delivered describes the tool boundary, never model execution. */
export interface DirectCallDisposition {
  callId: string;
  state: 'pending' | 'delivered' | 'refused' | 'indeterminate';
  receiptAt: string;
}

/** Main-owned GET parameters, selected from retained provenance, never new tool input. */
const isId = text(200, 1);
const isLocalId = (value: unknown): value is string => isId(value) && !value.includes('@');
export const isReceiptQuery = closedRecord({
  callId: isId, callerId: isLocalId, targetId: isLocalId, payloadHash: matching(/^[a-f0-9]{64}$/),
  epoch: (value: unknown): value is AnnexDeliveryEpoch => directEpoch(value) && onlyKeys(value, ['sender', 'receiver']),
});
export type DirectCallReceiptQuery = Checked<typeof isReceiptQuery>;

export function parseHeldMessageQuery(raw: unknown): DirectCallReceiptQuery | null {
  return isReceiptQuery(raw) && isLocalId(raw.callId) ? structuredClone(raw) : null;
}

export function receiptOf(raw: unknown, callId: string): AnnexDeliveryReceipt | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const receipt = (raw as { delivery?: AnnexDeliveryReceipt }).delivery;
  if (!receipt || receipt.callId !== callId || !['delivered', 'refused', 'retry_later', 'indeterminate'].includes(receipt.state)) return undefined;
  if (receipt.reason !== undefined && (typeof receipt.reason !== 'string' || receipt.reason.length > 200)) return undefined;
  if ((receipt.state === 'delivered' || receipt.state === 'refused') && !Number.isFinite(Date.parse(receipt.receiptAt ?? ''))) return undefined;
  return receipt;
}

export type AgentCallRefusal = { status: 400 | 403 | 404 | 429 | 503; error: string; message: string; delivery?: AnnexDeliveryReceipt };
export type AgentCallOutcome = { result: McpToolResult; delivery?: AnnexDeliveryReceipt } | AgentCallRefusal;

export const isApproval = listOf(isId, 2);
const isIssued = (value: unknown): value is string => text(100, 1)(value) && Number.isFinite(Date.parse(value));
const isIntent = closedRecord({ version: oneOf(1), issuedAt: isIssued });
export const isContext = closedRecord({ rootId: isId, depth: whole(0), parentId: optional(isId) });
const senderFields = { agentId: isLocalId, name: isId, projectName: optional(isId) };
const callFields = {
  v: oneOf(AGENT_CALL_VERSION), callId: isId, to: isId, tool: text(100, 1), args: isRecord, from: openRecord(senderFields),
  context: optional(isContext), epoch: optional(closedRecord({ sender: isId, receiver: isId })),
  group: optional(validGroupAgentCallIntent), groupApproval: optional(isApproval), groupIssuedAt: optional(isIssued),
  wake: optional(isIntent), wakeApproval: optional(isApproval), heldMessage: optional(isIntent),
};
const isCall = openRecord(callFields);

/** A copy of the call's own fields, or null when it isn't one. A group, wake or held call has no other fields. */
export function parseBody(raw: unknown): AgentCallBody | null {
  if (!isCall(raw)) return null;
  const { group, wake, heldMessage } = raw;
  const only = (...own: string[]) => onlyKeys(raw, ['v', 'callId', 'from', 'to', 'tool', 'args', 'context', 'epoch', ...own]);
  if (group ? !raw.groupIssuedAt || !only('group', 'groupApproval', 'groupIssuedAt') : raw.groupIssuedAt || raw.groupApproval) return null;
  if (wake ? raw.tool !== WAKE_TOOL || !directEpoch(raw.epoch) || !only('wake', 'wakeApproval') : raw.wakeApproval) return null;
  if (raw.wakeApproval && !raw.wakeApproval.length) return null;
  if (heldMessage) {
    if (raw.tool !== 'send_message' || !directEpoch(raw.epoch) || !only('heldMessage')) return null;
    const identifier = /^held_([0-9a-z]+)_[0-9a-f-]{36}$/.exec(raw.callId);
    if (!identifier || parseInt(identifier[1], 36) !== Date.parse(heldMessage.issuedAt)) return null;
  }
  if (!!heldMessage !== (raw.args.hold_if_sleeping === true)) return null;
  if ((group || heldMessage) && !onlyKeys(raw.from, Object.keys(senderFields))) return null;
  const call = group || wake || heldMessage ? structuredClone(raw) : raw;
  return copyFields<AgentCallBody>(callFields, { ...call, from: copyFields(senderFields, call.from) });
}

/** Cache protection only. Malformed/oversized/ambiguous envelopes never become replayable answers. */
export function guardedGroupAgentCallEnvelope(body: string | undefined): boolean {
  if (typeof body !== 'string' || Buffer.byteLength(body) > AGENT_CALL_MAX_BYTES) return true;
  try {
    const value = JSON.parse(body);
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.prototype.hasOwnProperty.call(value, 'group') || Object.prototype.hasOwnProperty.call(value, 'heldMessage') || value.tool === WAKE_TOOL) return true;
    return parseBody(value) === null;
  } catch { return true; /* telemetry-exempt: an unparseable envelope is answered as guarded, not as a failure. */ }
}
