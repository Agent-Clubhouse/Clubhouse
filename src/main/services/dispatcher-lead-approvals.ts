/**
 * Human approvals from other computers (#3354, #3654).
 *
 * Every paired desktop sees each connected host's offered requests, regardless
 * of lead selection or local Dispatcher state. A
 * person's click here sends `grant.answer` to that computer over the pinned
 * connection, as Needs you there would, and that computer checks it again: it
 * applies only while the request is still pending and the answer still
 * offered. The first answer wins; the other surface drops it with its next
 * snapshot.
 *
 * Only the IPC behind that click calls this. No tool, controller
 * link or message can answer one: news and messages never carry approvals.
 */

import { MOBILE_GRANT_ANSWERS } from '../../shared/mobile-control';
import { connectionApprovalView, reviewApprovalView } from '../../shared/approval-routing';
import { createHash } from 'node:crypto';
import * as annexClient from './annex-client';
import { listPeers, peerNeedsPairing, controlledFromHere } from './annex-peers';
import { appLog } from './log-service';

/** Refusals in words, from the computer the request is on. */
const REFUSALS: Record<string, string> = {
  grant_request_not_found: 'It was already answered, or it ended, on that computer.',
  grant_request_changed: 'This request changed or cannot be reviewed safely here. Answer it on its own computer.',
  grant_answer_not_offered: 'That answer isn’t offered for this request. Answer it on that computer.',
  grant_answer_failed: 'That computer couldn’t apply the answer. Answer it there.',
  authorization_revoked: 'This computer is no longer paired with that one.',
  epoch_mismatch: 'That computer restarted. Try again.',
  command_capacity: 'That computer is busy. Try again in a moment.',
};

export async function answerFollowerApproval(machine: string, requestId: string, answer: string, reviewedDigest?: string, updateMode?: import('../../shared/app-update').AppUpdateMode): Promise<void> {
  if (!(MOBILE_GRANT_ANSWERS as readonly string[]).includes(answer)) throw new Error('That isn’t an answer a request takes.');
  const fp = machine.toLowerCase();
  if (!listPeers().some((p) => p.fingerprint.toLowerCase() === fp && controlledFromHere(p) && !peerNeedsPairing(p))) {
    throw new Error('This pairing cannot control that computer.');
  }
  const key = annexClient.satelliteKeyFor(fp);
  if (!key || !annexClient.canReachMachine(fp)) throw new Error('That computer is offline. Answer it when it’s back, or on that computer.');
  const row = annexClient.getSatellites().find((sat) => sat.fingerprint.toLowerCase() === fp)?.snapshot?.grantRequests
    ?.find((request) => request.requestId === requestId);
  if (!row) throw new Error(REFUSALS.grant_request_not_found);
  if (!row.answers.includes(answer as typeof row.answers[number])) throw new Error(REFUSALS.grant_answer_not_offered);
  const connection = reviewApprovalView(row) ?? connectionApprovalView(row);
  // Only Allow is bound to the review: Decline approves nothing, so a missing or stale digest never blocks it.
  if (answer !== 'decline' && (connection || reviewedDigest !== undefined) && (!connection?.canonical || !reviewedDigest
    || createHash('sha256').update(connection.canonical).digest('hex') !== reviewedDigest)) throw new Error(REFUSALS.grant_request_changed);
  const receipt = await (updateMode !== undefined ? annexClient.answerRemoteGrantRequest(key, requestId, answer, reviewedDigest, updateMode) : reviewedDigest !== undefined ? annexClient.answerRemoteGrantRequest(key, requestId, answer, reviewedDigest)
    : annexClient.answerRemoteGrantRequest(key, requestId, answer)) as { status?: string; error?: { code?: string; message?: string } } | null;
  if (receipt?.status === 'completed') {
    appLog('core:dispatcher', 'info', 'Answered another computer’s request from this computer', { meta: { answer } });
    return;
  }
  const code = receipt?.error?.code ?? '';
  throw new Error(REFUSALS[code] ?? (receipt?.error?.message && receipt.error.message !== code ? receipt.error.message : 'That computer refused the answer.'));
}
