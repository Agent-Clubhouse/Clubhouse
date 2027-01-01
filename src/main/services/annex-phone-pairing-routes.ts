/** A paired device's own pairing and network, over its own connection. */
import { NETWORK_MESSAGE_MAX_BYTES, NETWORK_PROTOCOL_VERSION, parseNetworkMessage, phoneMemberRecord } from '../../shared/annex-network-protocol';
import { parsePairingRecoveryRequest } from '../../shared/annex-pairing-recovery';
import { IPC } from '../../shared/ipc-channels';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { serverPort } from './annex-advertise';
import { type AnnexPrincipal, stillAuthorized } from './annex-authorizer';
import * as annexControl from './annex-control';
import { closePeerSockets } from './annex-cut-off';
import { devicesChanged } from './annex-device-signal';
import { forgetReviewedBy } from './annex-full-events';
import { sendConditionalJson, sendJson, sendJsonAndDrain } from './annex-http';
import * as networkChannel from './annex-network-channel';
import * as membership from './annex-network-membership';
import { recoverPairing, removeOwnPairing, SelfPairingReviews, type SelfPairingWitness } from './annex-pairing-recovery';
import { allowPairingAgain, currentPinIssuedAt, getStatus, PAIR_MESSAGES, pairingPaused, PIN_TTL_MS, regeneratePin } from './annex-pairing-server';
import { endUnauthorizedBackgroundLeases } from './annex-parked-sockets';
import { awaitingFirstConnection, loggedRefusals, pairingRequestFence, readCallerOf } from './annex-peer-auth';
import * as annexPeers from './annex-peers';
import { isPhoneMember, networkForPhone } from './annex-phone-network';
import { PEER_REVOKED_CLOSE_CODE } from './annex-reverse-io';
import { type AnnexRouteContext, isBodyTooLarge, privateRequestRefused, refuseOversizedBody } from './annex-route';
import * as annexSettings from './annex-settings';
import { authorizerDeps, findPairedPeer, humanPairings, mobileCommands, mobileSessionPeers, serverGeneration, tlsServer } from './annex-sockets';
import { shells } from './annex-terminals';
import { voiceDeviceEnded } from './annex-voice-calls';
import { readCappedBody } from './mobile-attachments';

export async function handleMobileNetworkRoute(ctx: AnnexRouteContext): Promise<void> {
  if (!ctx.mobilePrincipal) { sendJson(ctx.res, 403, { error: 'client_certificate_required' }); return; }
  sendConditionalJson(ctx, readCallerOf(ctx).waiting, networkForPhone(ctx.mobilePrincipal));
}

/**
 * A member phone vouches for devices: the network's members, to a desktop it
 * just paired; or that desktop, to a member. Same checks as a member's word.
 */
export async function handleMobileNetworkMembersRoute(ctx: AnnexRouteContext): Promise<void> {
  if (!ctx.mobilePrincipal) { sendJson(ctx.res, 403, { error: 'client_certificate_required' }); return; }
  let raw: string;
  try { raw = (await readCappedBody(ctx.req, NETWORK_MESSAGE_MAX_BYTES)).toString(); } catch (err) {
    // telemetry-exempt: an unreadable body is refused to the phone as too large or invalid_json.
    if (isBodyTooLarge(err)) { refuseOversizedBody(ctx.req, ctx.res); return; }
    sendJson(ctx.res, 400, { error: 'invalid_json' }); return;
  }
  // Checked once the body is here: the phone may have been removed meanwhile.
  if (!annexSettings.networkEnabled() || !isPhoneMember(ctx.mobilePrincipal)) { sendJson(ctx.res, 403, { error: 'not_a_member', message: "This phone isn't in this computer's Annex Network. Pair it again with Annex Network on." }); return; }
  let members: unknown;
  try { members = (JSON.parse(raw) as { members?: unknown }).members; } catch { /* telemetry-exempt: a body that isn't JSON is refused to the phone with invalid_json. */ sendJson(ctx.res, 400, { error: 'invalid_json' }); return; }
  // Members as GET /api/v1/mobile/network lists them are taken as they are: what this desktop says
  // about its own connections (`online`, `self`, `client`) isn't part of the record.
  if (Array.isArray(members)) {
    members = members.map(phoneMemberRecord);
  }
  const parsed = parseNetworkMessage(JSON.stringify({ v: NETWORK_PROTOCOL_VERSION, type: 'members', members, removals: [] }));
  if ('reason' in parsed || parsed.message.type !== 'members') { sendJson(ctx.res, 400, { error: 'invalid_members' }); return; }
  const { refused, ...vouched } = membership.vouchFromPhone(ctx.mobilePrincipal, parsed.message.members);
  if (refused) { sendJson(ctx.res, 409, { error: 'removed_from_network', message: PAIR_MESSAGES.removed_from_network }); return; }
  sendJson(ctx.res, 200, vouched);
}

const selfPairingReviews = new SelfPairingReviews();

export async function handleMobilePairingReviewRoute(ctx: AnnexRouteContext): Promise<void> {
  if (privateRequestRefused(ctx)) return;
  const peer = findPairedPeer(ctx.principal.fingerprint);
  if (!peer) { sendJson(ctx.res, 409, { error: 'pairing_changed_reopen_required' }); return; }
  const current = pairingRequestFence(ctx), pairing = humanPairings.capture(ctx.principal.fingerprint);
  const mode = mobileSessionPeers.has(peer.fingerprint) ? 'session' : 'persistent';
  try {
    current();
    if (mode === 'persistent') annexPeers.assertSavedPairingCurrent({ ...annexPeers.trustOf(peer), kind: peer.kind });
    if (!pairing.key) throw new Error('pairing_changed');
    const review = selfPairingReviews.issue(pairing.key + ':' + serverGeneration, current);
    current();
    sendJson(ctx.res, 200, { version: 1, pairingMode: mode, review, expiresInMs: 60_000 });
  } catch { /* telemetry-exempt: an unavailable pairing review is answered with 409 pairing_review_unavailable. */ sendJson(ctx.res, 409, { error: 'pairing_review_unavailable' }); }
}

export async function handleMobilePairingDeleteRoute(ctx: AnnexRouteContext): Promise<void> {
  if (privateRequestRefused(ctx)) return;
  const fingerprint = ctx.principal.fingerprint, peer = findPairedPeer(fingerprint);
  if (!peer) { sendJson(ctx.res, 409, { error: 'pairing_changed_reopen_required' }); return; }
  const current = pairingRequestFence(ctx), session = mobileSessionPeers.get(fingerprint);
  const pairing = humanPairings.capture(fingerprint), reviewOwner = pairing.key + ':' + serverGeneration;
  // Copy original trust BEFORE reading even an empty/delayed body. Legacy has
  // no durable intent ID: every new request captures a new original witness.
  const expected = { ...annexPeers.trustOf(peer), kind: peer.kind };
  const original: SelfPairingWitness = session ? { mode: 'session', current: () => {
    current(); if (mobileSessionPeers.get(fingerprint) !== session) throw new Error('pairing_changed');
  } } : { mode: 'persistent', member: peer.role === 'member', current: () => {
    current(); annexPeers.assertSavedPairingCurrent(expected);
  } };
  let bytes: Buffer;
  try { original.current(); bytes = await readCappedBody(ctx.req, 1024); original.current(); }
  catch { /* telemetry-exempt: a changed pairing is answered with 409 pairing_changed_reopen_required. */ sendJsonAndDrain(ctx.req, ctx.res, 409, { error: 'pairing_changed_reopen_required' }); return; }
  if (bytes.length) {
    let value: unknown;
    try { value = JSON.parse(bytes.toString('utf8')); } catch { /* telemetry-exempt: a body that isn't JSON is refused to the phone with invalid_pairing_review. */ sendJson(ctx.res, 400, { error: 'invalid_pairing_review' }); return; }
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2
      || Object.keys(value).some(key => key !== 'version' && key !== 'review')
      || (value as { version?: unknown }).version !== 1 || !pairing.key
      || !selfPairingReviews.consume((value as { review?: unknown }).review, reviewOwner, original.current)) {
      sendJson(ctx.res, 409, { error: 'pairing_review_required' }); return;
    }
  }
  const outcome = removeOwnPairing({ current, capture: () => original,
    assertWritable: annexPeers.assertPairingStoreWritable,
    noteMemberRemoval: () => { original.current(); annexPeers.assertPairingStoreWritable(); membership.noteLocalRemoval(fingerprint); },
    removeSaved: () => annexPeers.removePeerIfCurrent(expected, original.current),
    removeSession: () => {
      original.current();
      mobileSessionPeers.delete(fingerprint);
      endUnauthorizedBackgroundLeases(fingerprint);
      devicesChanged();
    },
    finish: witness => {
      // A saved shadow is unrelated to a removed effective session. Let its
      // connections reauthorize normally; never revoke it by fingerprint.
      if (witness.mode === 'session' && annexPeers.getPeer(fingerprint)) return;
      if (findPairedPeer(fingerprint)) throw new Error('pairing_changed');
      awaitingFirstConnection.delete(fingerprint); loggedRefusals.delete(fingerprint);
      forgetReviewedBy(fingerprint); shells.endForDevice(fingerprint);
      if (findPairedPeer(fingerprint)) throw new Error('pairing_changed');
      // Its voice calls end now, with the pairing, not at the next admission recheck.
      voiceDeviceEnded(fingerprint);
      closePeerSockets(fingerprint, PEER_REVOKED_CLOSE_CODE, 'peer_not_paired', true);
      networkChannel.closeFor(fingerprint);
    },
  });
  if (outcome.outcome === 'revoked') sendJson(ctx.res, 200, { version: 1, epoch: mobileCommands.epoch, revoked: true, pairingMode: outcome.pairingMode });
  else sendJson(ctx.res, 409, { version: 1, error: outcome.outcome === 'unconfirmed' ? 'pairing_removal_unconfirmed' : 'pairing_removal_refused', outcome: outcome.outcome });
}

export async function handlePairingRecoveryRoute(ctx: AnnexRouteContext): Promise<void> {
  if (privateRequestRefused(ctx)) return;
  const current = pairingRequestFence(ctx);
  let raw: unknown;
  try { current(); raw = JSON.parse((await readCappedBody(ctx.req, 1024)).toString('utf8')); }
  catch { /* telemetry-exempt: a body that isn't JSON is refused to the phone with invalid_pairing_recovery_request. */ sendJsonAndDrain(ctx.req, ctx.res, 400, { error: 'invalid_pairing_recovery_request' }); return; }
  const request = parsePairingRecoveryRequest(raw);
  if (!request) { sendJson(ctx.res, 400, { error: 'invalid_pairing_recovery_request' }); return; }
  const boundedStatus = () => {
    const status = getStatus();
    return status.pairingUrl && status.pairingUrl.length <= 8192 && status.pairingHosts?.length
      && status.pairingHosts.length <= 16 && status.pairingHosts.every(host => host.length > 0 && host.length <= 253) ? status : null;
  };
  const outcome = await recoverPairing(request.action, {
    current, assertWritable: annexPeers.assertPairingStoreWritable,
    prepare: async () => ({ available: !!tlsServer?.listening && !!serverPort && !!boundedStatus(), paused: pairingPaused }),
    issueCode: action => {
      current(); annexPeers.assertPairingStoreWritable();
      if (pairingPaused && action !== 'allow-pairing') throw new Error('pairing_paused');
      if (action === 'allow-pairing') allowPairingAgain(); else regeneratePin();
      current();
      const status = boundedStatus();
      if (!status?.pairingUrl || !status.pairingHosts || pairingPaused) throw new Error('pairing_unavailable');
      current(); broadcastToAllWindows(IPC.ANNEX.STATUS_CHANGED, status);
      return { version: 1, pairingUrl: status.pairingUrl, pairingHosts: status.pairingHosts, port: serverPort, expiresAt: currentPinIssuedAt + PIN_TTL_MS };
    },
  });
  // The await above is another retirement boundary. Never serialize stale secret bytes.
  try { current(); } catch { /* telemetry-exempt: a retired request is answered with an unconfirmed outcome. */ sendJson(ctx.res, 409, { outcome: 'unconfirmed' }); return; }
  sendJson(ctx.res, outcome.outcome === 'ready' ? 200 : 409, outcome);
}

/** Separate factory retains no response bytes; applies through the actual ws.send. */
export function captureRecoveryPublication(principal: AnnexPrincipal, ctx: annexControl.DispatchContext): () => void {
  const server = tlsServer, generation = serverGeneration, original = { ...principal };
  const pairing = humanPairings.capture(principal.fingerprint);
  return () => {
    if (!server || server !== tlsServer || generation !== serverGeneration || !pairing.current()
      || !stillAuthorized(original, authorizerDeps) || ctx.signal.aborted || ctx.deadline.aborted || !ctx.linkOpen()) throw new Error('pairing_request_retired');
  };
}
