/**
 * Lead is retired (#5646): every computer runs its own Dispatcher. What's left
 * is the reply shape of `GET /api/v1/dispatcher/lead`, which older controllers
 * and phones may still read. This build always answers it with
 * {@link peerLeadState}: no lead, nothing to choose, nothing waiting.
 */

/** This machine's relation to the lead. Always 'peer' from this build. */
export type LeadRole = 'peer' | 'lead' | 'follower';

export interface LeadChoice {
  machine: string;
  name: string;
  self: boolean;
  online: boolean;
  dispatcherOn: boolean | null;
}

/** Which outbox notice is showing. Kept for the reply shape only. */
export interface LeadOutboxNotice {
  category: 'failed' | 'uncertain' | 'expired';
  ids: string[];
  expired: number;
}

export interface LeadOutboxHeld { id: string; machine: string; text: string; queuedAt: string }

export interface LeadOutboxState {
  waiting: number;
  oldestAt: string | null;
  expired: number;
  failed: string | null;
  held?: LeadOutboxHeld[];
  notice?: LeadOutboxNotice;
}

/** The reply shape older builds read. Every field is still sent. */
export interface DispatcherLeadState {
  available: boolean;
  canChoose: boolean;
  role: LeadRole;
  lead: LeadChoice | null;
  choices: LeadChoice[];
  confirmedBy: string[];
  waitingOn: string[];
  clearedFor: string | null;
  changedByName: string | null;
  changedAt: string | null;
  following: boolean;
  tookBack: boolean;
  leadLastSeen: string | null;
  outbox: LeadOutboxState;
  localNews: { count: number; needsUser: boolean; latest?: number };
}

/** What this build reports to any reader: a peer with no lead, which can't choose one. */
export function peerLeadState(): DispatcherLeadState {
  return {
    available: false,
    canChoose: false,
    role: 'peer',
    lead: null,
    choices: [],
    confirmedBy: [],
    waitingOn: [],
    clearedFor: null,
    changedByName: null,
    changedAt: null,
    following: false,
    tookBack: false,
    leadLastSeen: null,
    outbox: { waiting: 0, oldestAt: null, expired: 0, failed: null },
    localNews: { count: 0, needsUser: false },
  };
}
