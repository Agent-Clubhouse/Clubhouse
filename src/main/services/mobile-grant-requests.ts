import { deleteReviewError, hasSavePatchReview } from '../../shared/delete-agents';
import { DELETE_REVIEW_MODE, FILE_OFFER_REVIEW_MODE, GRANT_CHANGE_REVIEW_MODE } from '../../shared/approval-features';
/**
 * Clubhouse permission requests for a device that controls this computer
 * (#3205): a paired phone, or a desktop or phone in its Annex Network. The
 * Ask-first calls (#2970, Manage devices included, #3068) and `request_grant`
 * asks (#3021) waiting in Needs you, listed in the Annex snapshot as
 * `grantRequests`, announced with `grant_request:opened` and
 * `grant_request:resolved`, and answered with `grant.answer`.
 *
 * The device has the desktop's say and nothing more. Its answer goes through
 * answerGrantRequest, the one Needs you uses, so it is applied, told to the
 * agent and audited the same way, with the device's own surface (`mobile` or
 * `annex_desktop`). The request is used up before anything is saved, so two
 * answers at once resolve it exactly once, and an expired or answered request
 * can't be answered.
 *
 * A device sees and answers the same grant classes as desktop Needs you,
 * including management of that device itself. Only its authenticated human
 * UI command reaches this path.
 *
 * These are apart from CLI `permission_request`s (`chat.permission`) and
 * from helper starts and disposes (`helperRequests`).
 */

import * as path from 'path';
import { createHash } from 'node:crypto';
import { CONNECTION_APPROVAL_ARGUMENTS_MAX, connectionApprovalView, reviewApprovalView } from '../../shared/approval-routing';
import { currentSettingsOrigin } from './settings-audit';
import {
  describeGrantRequest, grantRequestActionLabels, grantRequestAllowEffect, type GrantRequest,
} from '../../shared/grant-requests';
import type { MobileCommand, MobileGrantAnswer, MobileGrantRequest } from '../../shared/mobile-control';
import type { DesktopPendingGrantRequest } from '../../shared/grant-requests';
import type { AnnexPeer } from '../../shared/types';
import { answerGrantRequest } from './grant-request-answers';
import { listGrantRequests, peekGrantRequest } from './grant-requests';
import { listFileOfferOutcomes } from './file-offer-requests';
import { FILE_OFFER_TOOL, type FileOfferOutcome } from '../../shared/grant-requests';
import { MobileControlError } from './mobile-control';

export const GRANT_REQUEST_OPENED_EVENT = 'grant_request:opened';
export const GRANT_REQUEST_RESOLVED_EVENT = 'grant_request:resolved';

/** What the desktop says when a request can't be answered any more. */
const GONE = 'This request has expired or was already answered.';

export interface GrantRequestProject { id: string; path: string }

/**
 * Where requests can come from: the registered projects, and the Dispatcher's
 * folders while Needs you shows it (on, or still running). Its requests show
 * on the agent a device talks to (#3036), as they do on the desktop.
 */
export interface GrantRequestPlaces {
  projects: readonly GrantRequestProject[];
  app?: { projectId: string; agentId: string };
  dispatcher: { projectId: string; paths: readonly string[]; agentId: string; askingIds: readonly string[] } | null;
}

function samePath(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

/** The project a request is shown under, and the agent it's shown on; null when Needs you wouldn't show it. */
function placeOf(places: GrantRequestPlaces, request: GrantRequest): { projectId: string; agentId: string } | null {
  if (request.agentId === '__app__' && request.projectPath === '__app__') return places.app ?? null;
  const { dispatcher } = places;
  if (dispatcher?.paths.some((p) => samePath(p, request.projectPath))) {
    return { projectId: dispatcher.projectId, agentId: dispatcher.askingIds.includes(request.agentId) ? dispatcher.agentId : request.agentId };
  }
  const project = places.projects.find((p) => samePath(p.path, request.projectPath));
  return project ? { projectId: project.id, agentId: request.agentId } : null;
}

/** Whether Needs you shows this request at all. */
export function grantRequestShown(places: GrantRequestPlaces, request: GrantRequest): boolean {
  return placeOf(places, request) !== null;
}

/** The one Allow a request takes: once for a call, lasting for a grant. */
function allowFor(request: Pick<GrantRequest, 'kind'>): MobileGrantAnswer {
  return request.kind === 'call' ? 'allow_once' : 'allow_lasting';
}

/** Device-management approvals, including this device itself, have local parity. */
export function grantRowVisibleTo(_row: Pick<MobileGrantRequest, 'kind' | 'actions' | 'arguments'> & { toolName?: string | null }, _viewer: string | null | undefined): boolean {
  return true;
}

/** A request as a device sees it; null when Needs you wouldn't show it. */
export function toMobileGrantRequest(request: GrantRequest, places: GrantRequestPlaces): MobileGrantRequest | null {
  const place = placeOf(places, request);
  if (!place) return null;
  const review = reviewApprovalView(request);
  const unavailable = review !== null && !review.canonical || (request.argumentsText?.length ?? 0) > 20_000 || (request.details?.length ?? 0) > 20_000;
  // Ordinary producers already expose these exact bytes as detail + arguments. Preserve any additional review text.
  const details = !request.importReview && !request.agentReview && (request.details === request.detail || request.details === [request.detail, request.argumentsText].filter(Boolean).join('\n\n')) ? undefined : request.details;
  return {
    requestId: request.requestId,
    ...(unavailable && { reviewUnavailable: true }),
    ...(!unavailable && request.importReview && { importReview: request.importReview }),
    ...(!unavailable && request.agentReview && { agentReview: request.agentReview }),
    ...(!unavailable && details && { details }),
    ...(!unavailable && request.deleteReview && { deleteReview: request.deleteReview }),
    ...(!unavailable && request.remoteCreateReview && { remoteCreateReview: request.remoteCreateReview }),
    ...(!unavailable && request.browserEvaluateReview && { browserEvaluateReview: request.browserEvaluateReview }),
    ...(!unavailable && request.fileOfferReview && { fileOfferReview: request.fileOfferReview }),
    ...(!unavailable && request.grantChangeReview && { grantChangeReview: request.grantChangeReview }),
    ...(request.update && { update: request.update }),
    kind: request.kind,
    projectId: place.projectId,
    agent: { agentId: place.agentId, name: request.agentName },
    actions: [...request.actions],
    actionLabels: grantRequestActionLabels(request),
    where: request.where,
    toolName: request.toolName ?? null,
    target: request.target ?? null,
    summary: unavailable ? 'Review this request on its host computer.' : describeGrantRequest(request),
    detail: unavailable ? null : request.detail ?? null,
    arguments: unavailable ? null : request.argumentsText ?? null,
    reason: unavailable ? null : request.reason ?? null,
    allowEffect: grantRequestAllowEffect(request),
    requestedAt: request.createdAt,
    expiresAt: request.expiresAt,
    answers: unavailable ? [] : [allowFor(request), 'decline'],
  };
}

/** Every waiting request Needs you shows, oldest first, with the same per-device answer eligibility, then recent file-offer outcomes. */
export function buildMobileGrantRequests(places: GrantRequestPlaces): MobileGrantRequest[] {
  const rows: MobileGrantRequest[] = [];
  for (const request of listGrantRequests()) {
    const row = toMobileGrantRequest(request, places);
    if (row) rows.push(row);
  }
  if (places.app) for (const outcome of listFileOfferOutcomes()) rows.push(fileOfferOutcomeRow(outcome, places.app.projectId));
  return rows;
}

/** The line a file offer's outcome shows (#5167). */
export function describeFileOfferOutcome(outcome: FileOfferOutcome): string {
  const file = `"${outcome.fileName}" from ${outcome.machineName}`;
  if (outcome.state === 'declined') return `Declined ${file}.`;
  if (outcome.state === 'failed') return outcome.reason === 'cancelled' ? `Receiving ${file} was cancelled.` : `Couldn't receive ${file}.`;
  const renamed = outcome.savedAs && outcome.savedAs !== outcome.fileName ? ` as "${outcome.savedAs}"` : '';
  return outcome.folder === 'downloads' ? `Received ${file}${renamed} in Downloads.` : `Received ${file}${renamed}.`;
}

/** Not a request: an answered offer's outcome, with no answers, for `file-offer-review` viewers only. */
export function fileOfferOutcomeRow(outcome: FileOfferOutcome, projectId: string): MobileGrantRequest {
  return {
    requestId: `file_offer_outcome_${outcome.offerId}`,
    fileOfferOutcome: outcome,
    kind: 'call', projectId, agent: { agentId: '__app__', name: 'Clubhouse' }, actions: [], actionLabels: [],
    where: 'this computer', toolName: FILE_OFFER_TOOL, target: null,
    summary: describeFileOfferOutcome(outcome), detail: null, arguments: null, reason: null, allowEffect: '',
    requestedAt: outcome.at, expiresAt: new Date(Date.parse(outcome.at) + 60 * 60 * 1000).toISOString(), answers: [],
  };
}

export interface GrantRequestRelay {
  list(): MobileGrantRequest[];
  answer(row: MobileGrantRequest, command: Extract<MobileCommand, { type: 'grant.answer' }>): Promise<void>;
}
let relay: GrantRequestRelay | null = null;
/** Wired by the app to its paired outbound desktops; unit hosts without relays stay local. */
export function setGrantRequestRelay(value: GrantRequestRelay | null): void { relay = value; }

/** Snapshots never relay a relay to another desktop. The phone sees its connected host's remote queue too. */
export function grantSnapshotForPeer(rows: MobileGrantRequest[], viewer: {
  fingerprint: string; peer?: AnnexPeer; networkEnabled: boolean; sessionOnly: boolean; hostLabel: string;
  surface?: 'mobile' | 'annex_desktop'; features?: readonly string[];
}): { grantRequests: MobileGrantRequest[]; pendingGrantRequests?: DesktopPendingGrantRequest[] } {
  const phone = viewer.surface === 'mobile' || viewer.peer?.kind === 'phone' || viewer.sessionOnly;
  const fileOffers = viewer.features?.includes(FILE_OFFER_REVIEW_MODE) ?? false;
  const grantChangeReviews = viewer.features?.includes(GRANT_CHANGE_REVIEW_MODE) ?? false;
  return { grantRequests: [...rows, ...(phone ? relay?.list() ?? [] : [])].filter((row) => fileOffers || !row.fileOfferOutcome).map((row): MobileGrantRequest => {
    if (row.fileOfferReview && !fileOffers) {
      // An older viewer can't show what Accept does or where the file goes: it only sees that one waits.
      const { fileOfferReview: _fileOfferReview, ...fallback } = row;
      return { ...fallback, reviewUnavailable: true, summary: `A file offer waits in Needs you on ${row.origin?.name ?? viewer.hostLabel}.`,
        arguments: null, detail: null, reason: null, answers: [] };
    }
    if (row.grantChangeReview && !grantChangeReviews) {
      // An older viewer cannot show exact before → after transitions or remote-turn flags (#5889): fail closed.
      const { grantChangeReview: _grantChangeReview, ...fallback } = row;
      return {
        ...fallback,
        reviewUnavailable: true,
        reviewUnavailableReason: 'newer_client' as const,
        summary: `Review this permission change in Needs you on ${row.origin?.name ?? viewer.hostLabel} or on a newer Clubhouse.`,
        arguments: null,
        detail: null,
        reason: null,
        answers: [],
      };
    }
    if (!requiresFullReview(row) || viewer.features?.includes(DELETE_REVIEW_MODE)) return row;
    const { deleteReview: _deleteReview, importReview: _importReview, agentReview: _agentReview, details: _details, reviewUnavailableReason: _reviewUnavailableReason, ...fallback } = row;
    return { ...fallback, reviewUnavailable: true,
      ...(hasSavePatchReview(row.deleteReview)
        ? { reviewUnavailableReason: 'newer_client' as const, summary: 'Review on a newer Clubhouse.' }
        : { summary: `Review the full request in Needs you on ${row.origin?.name ?? viewer.hostLabel}. It stays pending there until you answer.` }),
      arguments: null, detail: null, reason: null, answers: [] };
  }) };
}

/**
 * `grant_request:opened`: who asked and the id, for the row in the snapshot
 * that follows. Never the arguments, so the replay buffer holds none, and
 * `agentId` is at the top so dropping an agent's events drops it.
 */
export function grantOpenedPayload(row: MobileGrantRequest): { agentId: string; requestId: string; kind: MobileGrantRequest['kind']; projectId: string } {
  return { agentId: row.agent.agentId, requestId: row.requestId, kind: row.kind, projectId: row.projectId };
}

type GrantCommand = Extract<MobileCommand, { type: 'grant.answer' }>;

export interface GrantCommandDeps {
  /** Throws once the device's authorization changed; called just before the answer. */
  assertAuthorized: () => void;
  /** The answering device's fingerprint. */
  viewer: string;
  features?: readonly string[];
}

export interface GrantCommandResult {
  requestId: string;
  kind: 'call' | 'grant';
  answer: MobileGrantAnswer;
}

/** Run `grant.answer`. Errors are MobileControlErrors for the receipt. */
export async function runGrantCommand(command: GrantCommand, places: GrantRequestPlaces, deps: GrantCommandDeps): Promise<GrantCommandResult> {
  const origin = currentSettingsOrigin();
  if (!['mobile', 'annex_desktop'].includes(origin.surface) || origin.actorId !== deps.viewer) {
    throw new MobileControlError('grant_answer_not_offered', 403, 'rejected', 'Only the authenticated device’s human approval UI can answer this request.');
  }
  deps.assertAuthorized();
  const { requestId, answer, updateMode } = command;
  const relayed = relay?.list().find((row) => row.requestId === requestId);
  if (relayed) {
    validateGrantCommand(command, relayed, deps.features);
    deps.assertAuthorized();
    await relay!.answer(relayed, command);
    return { requestId, kind: relayed.kind, answer };
  }
  // The answer rechecks the row and authorization if loading the update service yields.
  const request = peekGrantRequest(requestId);
  if (request && deleteReviewError(request.deleteReview, request.toolName)) throw new MobileControlError('invalid_review', 409);
  const row = request ? toMobileGrantRequest(request, places) : null;
  // A device answers only what it could have been shown.
  if (!request || !row || !grantRowVisibleTo(row, deps.viewer)) throw new MobileControlError('grant_request_not_found', 404, 'rejected', GONE);
  validateGrantCommand(command, row, deps.features);
  deps.assertAuthorized();
  const result = await answerGrantRequest(requestId, answer !== 'decline', updateMode, deps.assertAuthorized, command.reviewedDigest);
  if (result.ok === false) {
    if (result.reason === 'request_not_found') throw new MobileControlError('grant_request_not_found', 404, 'rejected', GONE);
    // Put back when saving the permission failed, unless its agent went or asked again meanwhile.
    if (request.update || peekGrantRequest(requestId)) throw new MobileControlError('grant_answer_failed', 409, 'rejected', result.error);
    throw new MobileControlError('grant_request_not_found', 404, 'rejected', GONE);
  }
  return { requestId, kind: request.kind, answer };
}

// delete-review-mode viewers render complete call arguments through the review limit; legacy viewers cut at 4k.
function requiresFullReview(row: MobileGrantRequest): boolean {
  return hasSavePatchReview(row.deleteReview)
    || row.kind === 'call' && (row.arguments?.length ?? 0) > CONNECTION_APPROVAL_ARGUMENTS_MAX;
}

/** The relay and local route validate exactly the row shown, before any answer is forwarded or taken. */
function validateGrantCommand(command: GrantCommand, row: MobileGrantRequest, features?: readonly string[]): void {
  if (deleteReviewError(row.deleteReview, row.toolName)) throw new MobileControlError('invalid_review', 409);
  if (row.fileOfferReview && !features?.includes(FILE_OFFER_REVIEW_MODE)) throw new MobileControlError('review_unavailable', 409, 'rejected', 'Review on a newer Clubhouse.');
  if (row.grantChangeReview && !features?.includes(GRANT_CHANGE_REVIEW_MODE)) throw new MobileControlError('review_unavailable', 409, 'rejected', 'Review on a newer Clubhouse.');
  if (row.fileOfferOutcome) throw new MobileControlError('grant_answer_not_offered', 409);
  if (requiresFullReview(row) && !features?.includes(DELETE_REVIEW_MODE)) throw new MobileControlError('review_unavailable', 409, 'rejected', 'Review on a newer Clubhouse.');
  const { answer, updateMode } = command;
  if (answer !== 'decline' && answer !== (row.kind === 'call' ? 'allow_once' : 'allow_lasting')) {
    throw new MobileControlError('grant_answer_not_offered', 409, 'rejected', row.kind === 'call'
      ? 'This request is for one call. Allow it once, or decline it.'
      : 'This request adds a lasting permission. Allow or decline it.');
  }
  if (updateMode !== undefined && (!row.update || answer !== 'allow_once')) {
    throw new MobileControlError('grant_answer_not_offered', 409, 'rejected', 'A restart choice is only for allowing an update request once.');
  }
  const connection = reviewApprovalView(row) ?? connectionApprovalView(row);
  if (command.reviewedDigest !== undefined || reviewApprovalView(row) || connection && (currentSettingsOrigin().surface === 'annex_desktop' || row.origin !== undefined)) {
    if (!connection?.canonical || createHash('sha256').update(connection.canonical).digest('hex') !== command.reviewedDigest) {
      throw new MobileControlError('grant_request_changed', 409, 'rejected', 'The request changed or was not fully reviewed. Answer on this computer.');
    }
  }
  if (!row.answers.includes(answer)) throw new MobileControlError('grant_answer_not_offered', 409);
}
