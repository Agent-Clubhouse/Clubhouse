/** Another device says this computer was removed from its Annex Network. It stays until the person here leaves, or this computer is paired again. */
export interface AnnexLeaveRequest {
  /** Names this request, so an answer never applies to one that replaced it. */
  id: string;
  /** The device this computer heard it from, which may be passing on another device's removal. */
  from: string;
  /** The person chose Keep. While it stands, this computer takes no new members. */
  kept?: true;
  /** The person left and the pairings here have ended, but that isn't saved yet: only saving it again is left. */
  ended?: true;
}
