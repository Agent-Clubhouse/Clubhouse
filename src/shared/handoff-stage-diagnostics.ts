/** Closed diagnostic stage enums for handoff refusal logging.
 * Never carry error text, paths, ids, task text, or identity. */
export const HANDOFF_BY_HAND_REFUSED_MESSAGE = 'Handoff by hand refused' as const;
export const HANDOFF_OFFER_REFUSED_MESSAGE = 'Handoff offer refused' as const;

export const HANDOFF_BY_HAND_STAGES = [
  'authority',
  'resolve_target',
  'approval',
  'offer',
  'respond_target',
  'respond',
] as const;
export type HandoffByHandStage = (typeof HANDOFF_BY_HAND_STAGES)[number];

export const HANDOFF_OFFER_STAGES = [
  'start',
  'source',
  'target',
  'verify',
  'prepare',
  'persist',
] as const;
export type HandoffOfferStage = (typeof HANDOFF_OFFER_STAGES)[number];
