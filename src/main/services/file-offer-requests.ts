/**
 * Incoming file offers in Needs you (#5167).
 *
 * A file another computer offers this one waits in File offers. Each one that
 * can still be answered is also an app-owned Needs you request
 * (`fileOfferReview`), so it reaches every device that controls this computer
 * through the same `grantRequests` path as other approvals, and is answered
 * with `grant.answer`.
 *
 * One answer, once: whoever answers first claims the offer. A device's answer
 * takes the Needs you request (takeGrantRequest uses it up, so a second answer
 * finds nothing); this computer's Save or Decline in File offers takes it too,
 * and a claim already held refuses the other side as busy. Answering clears
 * the request everywhere. If the answer doesn't settle the offer (a save
 * failed or was cancelled), the offer is asked about again.
 *
 * A device's Accept saves into this computer's Downloads folder under the
 * sender's basename, never replacing a file ("name (1).ext" when taken). The
 * outcome, received, declined or failed, is kept for an hour and listed to
 * devices that declare `file-offer-review`.
 */

import {
  FILE_OFFER_TOOL, type FileOfferOutcome, type FileOfferReview, type GrantRequest, type GrantRequestAnswer,
} from '../../shared/grant-requests';
import type { HandoffArtifactOffer } from '../../shared/handoff-artifacts';
import type { StoredHandoffArtifact } from './handoff-artifact-store';
import { HandoffArtifactError, artifactFailure } from './handoff-artifact-errors';
import type { ArtifactHumanDocument } from './handoff-artifact-selections';
import {
  finishGrantAnswer, listGrantRequests, peekGrantRequest, recordGrantRequest, takeGrantRequest, withdrawGrantRequest,
} from './grant-requests';
import { currentSettingsOrigin } from './settings-audit';
import { appLog } from './log-service';

export const FILE_OFFER_OUTCOME_TTL_MS = 60 * 60 * 1000;
export const FILE_OFFER_OUTCOMES_MAX = 32;
/** How often a waiting offer is checked against settings and pairing, which change without a journal commit. */
export const FILE_OFFER_RECHECK_MS = 60_000;
const APP = '__app__';
const PENDING = new Set<HandoffArtifactOffer['state']>(['offered', 'transferring', 'verified']);
const GONE = 'This request has expired or was already answered.';

type SaveResult = { offer: HandoffArtifactOffer; cleanupFailed: boolean; savedAs: string };
/** What this module needs from the artifact service; production passes artifactHost(). */
export interface FileOfferHost {
  saveUnattended(document: ArtifactHumanDocument, id: string, folder: string): Promise<SaveResult>;
  decline(document: ArtifactHumanDocument, id: string): Promise<{ offer: HandoffArtifactOffer; cleanupFailed: boolean }>;
  onRecordsChanged(listener: (records: StoredHandoffArtifact[]) => void): () => void;
  pendingReceived(current: () => void): Promise<StoredHandoffArtifact[]>;
}
export interface FileOfferDeps {
  host: FileOfferHost;
  /** This computer's Downloads folder. */
  downloads(): string;
  /** The sending computer's name here, if it has one. */
  computerName(machine: string): string | undefined;
  /** Throws once this computer's identity changed: work for the old one stops. */
  current(): void;
  /** Ask paired devices to fetch a new snapshot (outcome rows change without a request change). */
  refresh(): void;
}

let deps: FileOfferDeps | null = null;
let detach: (() => void) | null = null;
/** Offer id → its waiting Needs you request. */
const requests = new Map<string, string>();
/** Offers someone is answering right now. */
const claimed = new Set<string>();
const outcomes = new Map<string, FileOfferOutcome>();
/** Offers recorded once from the journal, to know whose request to withdraw. */
const known = new Map<string, StoredHandoffArtifact>();
/** Only the latest listing applies, so a slow one can't bring back an offer answered meanwhile. */
let generation = 0;
/** Fires when the soonest waiting offer expires: nothing is committed then, so look again. */
let expiryTimer: ReturnType<typeof setTimeout> | null = null;

function machineName(machine: string): string {
  return deps?.computerName(machine)?.trim() || 'Another computer';
}

function reviewOf(record: StoredHandoffArtifact): FileOfferReview {
  const { offer } = record;
  return {
    offerId: offer.id, machine: offer.from.machine, machineName: machineName(offer.from.machine),
    sender: { actor: offer.from.actor, name: offer.from.name },
    file: { name: offer.manifest.file.name, size: offer.manifest.file.size, reportedType: offer.manifest.inspection.detected },
    offerExpiresAt: new Date(offer.expiresAt).toISOString(),
  };
}

function liveRequest(offerId: string): GrantRequest | null {
  const requestId = requests.get(offerId);
  const request = requestId ? peekGrantRequest(requestId) : null;
  if (!request) requests.delete(offerId);
  return request;
}

/** Bring Needs you in line with the journal: one request per answerable offer, none for any other. */
export function reconcileFileOffers(records: readonly StoredHandoffArtifact[], now = Date.now()): void {
  const pending = new Map(records.filter((r) => r.direction === 'received' && PENDING.has(r.offer.state) && r.offer.expiresAt > now)
    .map((r) => [r.offer.id, r]));
  for (const record of records) if (record.direction === 'received') known.set(record.offer.id, record);
  for (const [offerId, requestId] of [...requests]) {
    if (!pending.has(offerId)) { requests.delete(offerId); withdrawGrantRequest(requestId); }
  }
  for (const [offerId, record] of pending) {
    if (claimed.has(offerId) || liveRequest(offerId)) continue;
    const review = reviewOf(record);
    const recorded = recordGrantRequest(`file_offer\0${offerId}`, {
      kind: 'call', agentId: APP, agentName: 'Clubhouse', projectPath: APP, actions: [],
      where: 'this computer', toolName: FILE_OFFER_TOOL, fileOfferReview: review,
    }, now, { context: `file_offer:${offerId}`, pendingOwner: `file_offer:${offerId}`, asks: [] });
    if (recorded.ok) requests.set(offerId, recorded.request.requestId);
  }
  for (const id of [...known.keys()]) if (!records.some((r) => r.offer.id === id)) known.delete(id);
  if (expiryTimer) clearTimeout(expiryTimer);
  expiryTimer = null;
  // Also look again each minute while one waits: turning receiving off or unpairing the sender commits nothing either.
  const soonest = Math.min(...[...pending.values()].map((r) => r.offer.expiresAt), ...(pending.size ? [now + FILE_OFFER_RECHECK_MS] : []));
  if (Number.isFinite(soonest)) {
    expiryTimer = setTimeout(() => { expiryTimer = null; void resync(); }, Math.max(0, soonest - Date.now()) + 1);
    expiryTimer.unref?.();
  }
}

function remember(outcome: FileOfferOutcome): void {
  outcomes.delete(outcome.offerId);
  outcomes.set(outcome.offerId, outcome);
  while (outcomes.size > FILE_OFFER_OUTCOMES_MAX) outcomes.delete(outcomes.keys().next().value!);
  try { deps?.refresh(); } catch { /* telemetry-exempt: devices still see the outcome in their next snapshot */ }
}

/** Outcomes of the last hour, oldest first. */
export function listFileOfferOutcomes(now = Date.now()): FileOfferOutcome[] {
  for (const [id, outcome] of outcomes) if (Date.parse(outcome.at) + FILE_OFFER_OUTCOME_TTL_MS <= now) outcomes.delete(id);
  return [...outcomes.values()];
}

function outcomeFor(record: Pick<StoredHandoffArtifact, 'offer'>, base: Pick<FileOfferOutcome, 'state' | 'answeredOn'> & Partial<FileOfferOutcome>): FileOfferOutcome {
  return {
    offerId: record.offer.id, machine: record.offer.from.machine, machineName: machineName(record.offer.from.machine),
    fileName: record.offer.manifest.file.name, at: new Date().toISOString(), ...base,
  };
}

async function resync(): Promise<void> {
  if (!deps) return;
  const mine = ++generation, active = deps;
  try {
    const records = await active.host.pendingReceived(active.current);
    if (mine === generation && deps === active) reconcileFileOffers(records);
  }
  catch (error) {
    // telemetry-exempt: logged with a bounded code; File offers still lists the offer on this computer.
    appLog('core:handoff', 'warn', 'File offers could not be listed for Needs you', { meta: { code: artifactFailure(error).code } });
  }
}

/** Connect to the artifact service of this computer's identity. A new identity replaces the old one. */
export function attachFileOfferRequests(next: FileOfferDeps): void {
  detach?.();
  for (const requestId of requests.values()) withdrawGrantRequest(requestId);
  requests.clear(); known.clear();
  deps = next;
  // Each commit: list again through the service, which applies File offers' own sender and setting checks.
  const off = next.host.onRecordsChanged(() => { void resync(); });
  detach = () => { off(); if (deps === next) deps = null; };
  void resync();
}

/** A device's answer, through answerGrantRequest. Accept starts the save and returns once the offer is claimed. */
export async function answerFileOfferRequest(requestId: string, allow: boolean, assertAuthorized?: () => void): Promise<GrantRequestAnswer> {
  const request = peekGrantRequest(requestId);
  const review = request?.fileOfferReview;
  if (!request || !review) return { ok: false, error: GONE, reason: 'request_not_found' };
  const { surface, actorId } = currentSettingsOrigin();
  const device = (surface === 'mobile' || surface === 'annex_desktop') && !!actorId && !!assertAuthorized;
  if (surface !== 'ui' && !device) return { ok: false, error: 'Only a human approval UI can answer this request.' };
  // On this computer, Save goes through File offers and its folder picker.
  if (!device && allow) return { ok: false, error: 'Choose a folder to save it in File offers on this computer.' };
  if (!deps) return { ok: false, error: 'File offers are unavailable right now.' };
  assertAuthorized?.();
  const active = deps;
  const offerId = review.offerId;
  const record = known.get(offerId);
  if (claimed.has(offerId) || !record) return { ok: false, error: GONE, reason: 'request_not_found' };
  // No await between the check above and the claim: a second answer finds the request used up.
  if (!takeGrantRequest(requestId, false)) return { ok: false, error: GONE, reason: 'request_not_found' };
  finishGrantAnswer(requestId);
  requests.delete(offerId);
  claimed.add(offerId);
  const document: ArtifactHumanDocument = { current: () => active.current() };
  const answeredOn = device ? 'device' as const : 'this_computer' as const;
  appLog('core:handoff', 'info', allow ? 'File offer accepted from Needs you' : 'File offer declined from Needs you', { meta: { requestId, surface } });
  void (async () => {
    try {
      if (allow) {
        const saved = await active.host.saveUnattended(document, offerId, active.downloads());
        remember(outcomeFor(record, { requestId, state: 'received', answeredOn, savedAs: saved.savedAs, folder: 'downloads' }));
      } else {
        await active.host.decline(document, offerId);
        remember(outcomeFor(record, { requestId, state: 'declined', answeredOn }));
      }
    } catch (error) {
      const failure = artifactFailure(error);
      remember(outcomeFor(record, { requestId, state: 'failed', answeredOn, reason: failure.code }));
      // telemetry-exempt: bounded code only; the outcome row reports it to devices.
      appLog('core:handoff', 'warn', 'File offer answer from Needs you failed', { meta: { requestId, code: failure.code } });
    } finally {
      claimed.delete(offerId);
      await resync();
    }
  })();
  return { ok: true };
}

/**
 * This computer's Save or Decline in File offers claims the offer first. Throws `busy` while another answer
 * is under way. Call the returned function with how it ended; `cancelled` asks again in Needs you.
 */
export function claimFileOfferOnThisComputer(offerId: string): (ended: { state: 'received'; savedAs: string } | { state: 'declined' } | { state: 'failed'; reason: FileOfferOutcome['reason'] } | { state: 'cancelled' }) => void {
  if (claimed.has(offerId)) throw new HandoffArtifactError('busy');
  const request = liveRequest(offerId);
  if (request && takeGrantRequest(request.requestId, false)) finishGrantAnswer(request.requestId);
  requests.delete(offerId);
  claimed.add(offerId);
  const record = known.get(offerId);
  let done = false;
  return (ended) => {
    if (done) return;
    done = true;
    claimed.delete(offerId);
    if (record && ended.state !== 'cancelled') {
      remember(outcomeFor(record, {
        ...(request && { requestId: request.requestId }), state: ended.state, answeredOn: 'this_computer',
        ...(ended.state === 'received' && { savedAs: ended.savedAs, folder: 'chosen' as const }),
        ...(ended.state === 'failed' && { reason: ended.reason }),
      }));
    }
    void resync();
  };
}

/** Waiting file-offer requests, for tests and diagnostics. */
export function pendingFileOfferRequests(): GrantRequest[] {
  return listGrantRequests().filter((r) => !!r.fileOfferReview);
}

export function _resetFileOfferRequestsForTesting(): void {
  detach?.();
  detach = null; deps = null; generation = 0;
  if (expiryTimer) clearTimeout(expiryTimer);
  expiryTimer = null;
  requests.clear(); claimed.clear(); outcomes.clear(); known.clear();
}
