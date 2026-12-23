import type { ChatSendReceipt } from '../../shared/chat';
import type { AnnexDeliveryReceipt } from '../../shared/annex-delivery';
import type { Delivery } from './clubhouse-mcp/tools/helper-delivery';

/**
 * Delivery evidence at its actual acceptance boundary, never model completion.
 * Boundary-specific fields stay distinct: a native turn is not an Annex call,
 * and a local handoff has no remote acknowledgement.
 */
export type AgentDeliveryReceipt =
  | ({ boundary: 'chat' } & ChatSendReceipt)
  | ({ boundary: 'annex' } & AnnexDeliveryReceipt)
  | { boundary: 'local'; status: Delivery | 'queued' };
