/** Viewer support for save-patch modes and complete call arguments through the review limit.
 * Older viewers cut arguments at 4k. delete-save-patch executor support is separate. */
export const DELETE_REVIEW_MODE = 'delete-review-mode';
/** Viewer renders `fileOfferReview` rows and non-actionable `fileOfferOutcome` rows in grantRequests (#5167). */
export const FILE_OFFER_REVIEW_MODE = 'file-offer-review';
/** Viewer renders `grantChangeReview` rows with exact before → after mode transitions (#5889). */
export const GRANT_CHANGE_REVIEW_MODE = 'grant-change-review';
export const APPROVAL_FEATURES_HEADER = 'x-clubhouse-approval-features';
export const APPROVAL_FEATURES = [DELETE_REVIEW_MODE, FILE_OFFER_REVIEW_MODE, GRANT_CHANGE_REVIEW_MODE] as const;
/** What this desktop declares when it views another computer's approvals. Its remote list has no file-offer UI yet,
 * so it gets those rows as reviewUnavailable and answers them on their host. */
export const DESKTOP_CLIENT_APPROVAL_FEATURES: readonly string[] = [DELETE_REVIEW_MODE, GRANT_CHANGE_REVIEW_MODE];
export function approvalFeatures(value: unknown): string[] {
  return typeof value === 'string' ? APPROVAL_FEATURES.filter((feature) => value.split(',').map((part) => part.trim()).includes(feature)) : [];
}
