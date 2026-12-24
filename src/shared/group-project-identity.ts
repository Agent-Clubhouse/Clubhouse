/**
 * Shared identity validators and delivery-hold types for group projects.
 *
 * Pure validation helpers (no Node/Electron imports) so main, shared protocol
 * readers, and renderer views share one definition.
 */

/** 128-bit lowercase hex identifying a hosted board instance. */
export const BOARD_INCARNATION_PATTERN = /^[a-f0-9]{32}$/;

/** Strict non-empty bounded format for bulletin message ids. */
export const POST_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

/** 128-bit lowercase hex identifying this machine independently of Annex. */
export const LOCAL_MACHINE_ID_PATTERN = /^[a-f0-9]{32}$/;

export function isValidBoardIncarnation(value: unknown): value is string {
  return typeof value === 'string' && BOARD_INCARNATION_PATTERN.test(value);
}

export function isValidPostId(value: unknown): value is string {
  return typeof value === 'string' && POST_ID_PATTERN.test(value);
}

export function isValidLocalMachineId(value: unknown): value is string {
  return typeof value === 'string' && LOCAL_MACHINE_ID_PATTERN.test(value);
}

export type GroupProjectDeliveryHoldCode =
  | 'missing_incarnation'
  | 'incarnation_mismatch'
  | 'board_rollback'
  | 'unreadable_host_state'
  | 'unreadable_machine_id'
  | 'ephemeral_machine_id'
  | 'invalid_post_id'
  | 'ambiguous_recipient'
  | 'unreadable_ledger';

/**
 * Visible local hold status when automatic group-project delivery cannot
 * establish verified board, message, machine, or recipient identity.
 */
export interface GroupProjectDeliveryHold {
  code: GroupProjectDeliveryHoldCode;
  reason: string;
  since: string;
}

/** A hold that starts now. */
export function deliveryHold(code: GroupProjectDeliveryHoldCode, reason: string): GroupProjectDeliveryHold {
  return { code, reason, since: new Date().toISOString() };
}
