import type { ActionNotice } from './actions/view';

/** Serializable presentation shared by every host-to-toast notice. */
export interface AppNotice {
  id: string;
  text: string;
  kind: 'info' | 'error';
  once: boolean;
  /** A grouped migration notice records each affected plugin independently. */
  onceIds?: string[];
  mainOnly?: boolean;
  /** Stays until dismissed, for something the person has to act on. */
  sticky?: true;
  action?: { type: 'smart-routing' } | { type: 'action'; payload: ActionNotice };
}
