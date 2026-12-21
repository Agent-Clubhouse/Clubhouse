import type { ChatSendReceipt } from '../../shared/chat';
import type { AnnexDeliveryReceipt } from '../../shared/annex-delivery';
import type { CardDelivery } from './dispatcher/dispatcher-agent-cards';
import type { Delivery } from './clubhouse-mcp/tools/helper-delivery';

/**
 * Delivery evidence at its actual acceptance boundary, never model completion.
 * Boundary-specific fields stay distinct: a native turn is not an Annex call,
 * and a local handoff has no remote acknowledgement. Optional own properties
 * are preserved by the converters, including explicitly undefined properties.
 */
export type AgentDeliveryReceipt =
  | ({ boundary: 'chat' } & ChatSendReceipt)
  | ({ boundary: 'annex' } & AnnexDeliveryReceipt)
  | { boundary: 'local'; status: Delivery | 'queued' };

export function fromChatSendReceipt(receipt: ChatSendReceipt): Extract<AgentDeliveryReceipt, { boundary: 'chat' }> {
  return { ...receipt, boundary: 'chat' };
}
export function toChatSendReceipt(receipt: Extract<AgentDeliveryReceipt, { boundary: 'chat' }>): ChatSendReceipt {
  const { boundary: _boundary, ...wire } = receipt;
  return wire;
}
export function fromAnnexDeliveryReceipt(receipt: AnnexDeliveryReceipt): Extract<AgentDeliveryReceipt, { boundary: 'annex' }> {
  return { ...receipt, boundary: 'annex' };
}
export function toAnnexDeliveryReceipt(receipt: Extract<AgentDeliveryReceipt, { boundary: 'annex' }>): AnnexDeliveryReceipt {
  const { boundary: _boundary, ...wire } = receipt;
  return wire;
}
export function toActionDelivery(receipt: Extract<AgentDeliveryReceipt, { boundary: 'local' }>): Delivery | 'queued' {
  return receipt.status;
}
export function toHelperDelivery(receipt: { boundary: 'local'; status: Delivery }): Delivery {
  return receipt.status;
}
export function toCardDelivery(receipt: { boundary: 'local'; status: CardDelivery }): CardDelivery {
  return receipt.status;
}
