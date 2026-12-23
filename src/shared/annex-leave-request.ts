/** Another device says this computer was removed from its Annex Network. It stays until the person here answers. */
export interface AnnexLeaveRequest {
  /** Names this request, so an answer never applies to one that replaced it. */
  id: string;
  /** The device this computer heard it from, which may be passing on another device's removal. */
  from: string;
}
