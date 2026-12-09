/** Viewer support for save-patch modes and complete call arguments through the review limit.
 * Older viewers cut arguments at 4k. delete-save-patch executor support is separate. */
export const DELETE_REVIEW_MODE = 'delete-review-mode';
/** Viewer renders `fileOfferReview` rows and non-actionable `fileOfferOutcome` rows in grantRequests (#5167). */
export const FILE_OFFER_REVIEW_MODE = 'file-offer-review';
export const APPROVAL_FEATURES_HEADER = 'x-clubhouse-approval-features';
export const APPROVAL_FEATURES = [DELETE_REVIEW_MODE, FILE_OFFER_REVIEW_MODE] as const;
export function approvalFeatures(value: unknown): string[] {
  return typeof value === 'string' ? APPROVAL_FEATURES.filter((feature) => value.split(',').map((part) => part.trim()).includes(feature)) : [];
}
