/** Private source receipts for an already answered, exact held send. Never answers an approval. */
import type { Grant } from '../../shared/agent-grants';
import type { ConsumedCallApproval } from './grant-requests';
import type { DirectCallReceiptQuery } from './annex-agent-calls';
import type { AnnexDeliveryStore, DeliveryOutboxItem } from './annex-delivery-store';
import { agentCallPayloadHash, deliveryHash } from './annex-delivery-store';
import { readReadOnlyLaunchAgentPrimary } from './read-only-agent-target-witness';

const TTL = 24 * 60 * 60_000;
export interface HeldMessageApprovalReceipt {
  version: 1;
  intentHash: string;
  policyHash: string;
  connectionHash: string;
  grantRevision: string;
  senderPolicyHash: string;
  expiresAt: string;
}
export interface HeldMessageApprovalFields {
  heldApprovalReceipt?: HeldMessageApprovalReceipt;
  /** Disposition only: permits status retrieval, never a second authorization or input submission. */
  heldApprovalSpent?: true;
}
export type HeldApprovalOutboxItem = DeliveryOutboxItem;
export type HeldMessageApprovalFactory = (item: DeliveryOutboxItem) => HeldMessageApprovalReceipt;

/** Only saved fields that determine default grants; no runtime or request-supplied facts. */
export function heldMessageSavedPolicyHash(projectPath: string, agentId: string): string {
  const read = readReadOnlyLaunchAgentPrimary(projectPath);
  const rows = Array.isArray(read.raw) ? read.raw.filter(row => row && typeof row === 'object' && row.id === agentId && !row.disposedAt) : [];
  if (!read.rootNamespace || rows.length !== 1) throw new Error('held_sender_policy_unavailable');
  return deliveryHash({ parent: rows[0].parentAgentId, orchestration: rows[0].orchestration });
}

const intentHash = (item: DeliveryOutboxItem) => deliveryHash({ callId: item.id, machine: item.machine,
  payloadHash: agentCallPayloadHash(item.body), sender: item.heldSender });

/** Prepare local saved policy outside the delivery-store lock; mint synchronously only on new admission. */
export async function heldMessageApprovalFactory(input: {
  approval: ConsumedCallApproval; context: string; callerId: string; projectPath: string; targetId: string; args: Record<string, unknown>;
  current(): boolean;
  /** Local saved configuration/grants only; never a network or delivery-store operation. */
  policy(): Promise<{ grants: Grant[]; revision: string; connection: unknown }>;
}): Promise<HeldMessageApprovalFactory> {
  let used = false;
  const args = structuredClone(input.args); delete args.caused_by;
  const valid = input.approval.scope.context === input.context
    && input.approval.scope.asks.length === 1 && input.approval.scope.asks[0].action === 'agent.message';
  if (!valid || !input.current()) throw new Error('held_approval_changed');
  const senderPolicyHash = heldMessageSavedPolicyHash(input.projectPath, input.callerId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const policy = await Promise.race([input.policy(), new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('held_approval_policy_unavailable')), 5_000);
  })]).finally(() => { if (timer) clearTimeout(timer); });
  if (!input.current() || senderPolicyHash !== heldMessageSavedPolicyHash(input.projectPath, input.callerId)) throw new Error('held_approval_changed');
  return item => {
    if (used || !input.current() || !item.heldSender || item.heldSender.projectPath !== input.projectPath
      || item.body.from.agentId !== input.callerId || `${item.body.to}@${item.machine}` !== input.targetId
      || item.body.tool !== 'send_message' || !item.body.heldMessage || deliveryHash(item.body.args) !== deliveryHash(args)
      || senderPolicyHash !== heldMessageSavedPolicyHash(input.projectPath, input.callerId)) throw new Error('held_approval_changed');
    used = true;
    const expires = Date.parse(item.body.heldMessage.issuedAt) + TTL;
    if (!Number.isFinite(expires) || expires <= Date.now() || expires > Date.now() + TTL) throw new Error('held_approval_expired');
    return { version: 1, intentHash: intentHash(item), policyHash: deliveryHash(policy.grants),
      connectionHash: deliveryHash(policy.connection), grantRevision: policy.revision, senderPolicyHash, expiresAt: new Date(expires).toISOString() };
  };
}

/** Runtime and restart rechecks use saved policy; a receipt cannot widen a fresh refusal. */
export function heldMessageApprovalMatches(item: HeldApprovalOutboxItem, policy: { grants: Grant[]; revision: string; connection: unknown }, now = Date.now()): boolean {
  try {
    const receipt = item.heldApprovalReceipt;
    return !!receipt && !item.heldApprovalSpent && !item.heldCancellation && receipt.version === 1
      && receipt.intentHash === intentHash(item) && receipt.policyHash === deliveryHash(policy.grants)
      && !!item.heldSender && receipt.senderPolicyHash === heldMessageSavedPolicyHash(item.heldSender.projectPath, item.body.from.agentId)
      && receipt.grantRevision === policy.revision && receipt.connectionHash === deliveryHash(policy.connection)
      && Date.parse(receipt.expiresAt) > now && !!item.body.heldMessage
      && Date.parse(receipt.expiresAt) === Date.parse(item.body.heldMessage.issuedAt) + TTL;
  } catch { /* telemetry-exempt: missing saved policy refuses without recovery or a new Ask. */ return false; }
}

/** Uses the delivery store's one shared transaction queue, including across concurrent callbacks. */
export async function consumeHeldMessageApproval(store: AnnexDeliveryStore, item: HeldApprovalOutboxItem, current: () => void): Promise<boolean> {
  const receipt = item.heldApprovalReceipt;
  if (!receipt || item.heldApprovalSpent || Date.parse(receipt.expiresAt) <= Date.now()) return false;
  let consumed = false;
  const check = () => { current(); if (Date.parse(receipt.expiresAt) <= Date.now()) throw new Error('held_approval_expired'); };
  await store.update(file => {
    const saved = file.outbox.find(value => value.id === item.id) as HeldApprovalOutboxItem | undefined;
    if (!saved || saved.heldCancellation || saved.heldApprovalSpent || !saved.heldApprovalReceipt
      || deliveryHash(saved.heldApprovalReceipt) !== deliveryHash(receipt) || intentHash(saved) !== receipt.intentHash
      || Date.parse(receipt.expiresAt) <= Date.now()) return;
    check();
    delete saved.heldApprovalReceipt;
    saved.heldApprovalSpent = true;
    consumed = true;
  }, Date.now(), { prepare: async () => { check(); }, check });
  check();
  return consumed;
}

export function validHeldMessageApprovalFields(item: HeldApprovalOutboxItem): boolean {
  const receipt = item.heldApprovalReceipt;
  if (item.heldApprovalSpent !== undefined && (item.heldApprovalSpent !== true || !!receipt || !item.body.heldMessage)) return false;
  if (receipt === undefined) return true;
  return !!receipt && receipt.version === 1 && !!item.body.heldMessage && !item.heldCancellation
    && [receipt.intentHash, receipt.policyHash, receipt.connectionHash, receipt.senderPolicyHash].every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))
    && typeof receipt.grantRevision === 'string' && receipt.grantRevision.length > 0 && receipt.grantRevision.length <= 200
    && receipt.intentHash === intentHash(item) && Number.isFinite(Date.parse(receipt.expiresAt))
    && Date.parse(receipt.expiresAt) === Date.parse(item.body.heldMessage.issuedAt) + TTL
    && Object.keys(receipt).every(key => ['version', 'intentHash', 'policyHash', 'connectionHash', 'grantRevision', 'senderPolicyHash', 'expiresAt'].includes(key));
}

/** Exact transport identity remains the existing held-message envelope, without any receipt bytes. */
export function heldMessageApprovalQuery(item: DeliveryOutboxItem): DirectCallReceiptQuery {
  return { callId: item.id, callerId: item.body.from.agentId, targetId: item.body.to,
    epoch: item.body.epoch, payloadHash: agentCallPayloadHash(item.body) };
}
