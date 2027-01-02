/**
 * Pairing a device with this computer by its PIN, and the status Settings shows.
 * A PIN pairs one device, for ten minutes.
 */
import { createPublicKey, randomInt, randomUUID, timingSafeEqual } from 'crypto';
import * as http from 'http';
import * as tls from 'tls';
import { IPC } from '../../shared/ipc-channels';
import type { AnnexPeer, AnnexStatus } from '../../shared/types';
import { pairResultFor, recordPairServed } from '../telemetry/annex-telemetry';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { advertisedHosts, bonjourService, pairingPort, serverPort } from './annex-advertise';
import { isRefusal } from './annex-authorizer';
import { closePeerSockets } from './annex-cut-off';
import { devicesChanged } from './annex-device-signal';
import { sendJson } from './annex-http';
import * as annexIdentity from './annex-identity';
import * as networkChannel from './annex-network-channel';
import * as membership from './annex-network-membership';
import { freshSavedPairing } from './annex-pairing-incarnation';
import { notePairingRenewed } from './annex-pairing-renewal';
import { buildPairingUrl } from './annex-pairing-url';
import { endUnauthorizedBackgroundLeases } from './annex-parked-sockets';
import { authenticatePeer, awaitingFirstConnection, loggedRefusals, rememberClientHeader, serverClientHeader } from './annex-peer-auth';
import { peekPeerStoreProblem } from './annex-peer-store';
import * as annexPeers from './annex-peers';
import { PEER_REVOKED_CLOSE_CODE } from './annex-reverse-io';
import { isBodyTooLarge, parseJsonBody, readBody, refuseOversizedBody } from './annex-route';
import * as annexSettings from './annex-settings';
import { findPairedPeer, humanPairings, mobileSessionPeers, PHONE_ICON, tlsServer, wss } from './annex-sockets';
import * as annexTls from './annex-tls';
import { voiceDeviceEnded } from './annex-voice-calls';
import { logFailure } from './log-failure';
import { appLog } from './log-service';
import { readCappedBody } from './mobile-attachments';
import { pendingCall } from './timing';
import { errorText } from '../../shared/error-text';

/** Check if a CORS origin is allowed (file:// or localhost). */
function isAllowedCorsOrigin(origin: string): boolean {
  if (!origin) return false;
  if (origin === 'file://') return true;
  try {
    const parsed = new URL(origin);
    return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  } catch {
    // telemetry-exempt: an origin that doesn't parse is not an allowed CORS origin.
    return false;
  }
}
export let pairingServer: http.Server | null = null;
export function setPairingServer(server: http.Server | null): void { pairingServer = server; }
/** Listener ports taken by something else at the last start (#3608), and where Annex listens instead. */
export let listenerPortsMoved: NonNullable<AnnexStatus['listenerPortsMoved']> = {};
export function setListenerPortsMoved(moved: typeof listenerPortsMoved): void { listenerPortsMoved = moved; }
let currentPin = '';
export let currentPinIssuedAt = 0;
const pinRotation = pendingCall(() => {
  if (pairingServer || tlsServer) rotatePin('expired');
});
/** How long a PIN can be used, and how long after it was used or replaced it is still recognised. */
export const PIN_TTL_MS = 10 * 60 * 1000;
/** How long a peer paired by PIN has to connect for the first time, counted from when it paired (#4410). */
const FIRST_CONNECTION_GRACE_MS = 10 * 60 * 1000;
/**
 * Wrong PINs from any address, across PINs, before pairing is paused for the whole
 * install, on top of the per-address limit. Only a successful pairing or the person
 * reopening pairing in Settings resets it.
 */
const PIN_FAILURE_LIMIT = 10;
let pinFailures = 0;
export let pairingPaused = false;
/** PINs that paired a device, kept for their lifetime so a retry after a lost answer can be told apart from a second device. */
interface SpentPin { pin: string; expiresAt: number; fingerprint: string; certFingerprint: string; response: Record<string, unknown> }
const spentPins: SpentPin[] = [];
/** PINs that ran out or were replaced unused, kept for a while so the answer can say so. */
const expiredPins: Array<{ pin: string; until: number }> = [];
/** Test harness only: the PIN stays usable for any number of pairings. */
let pinReusable = false;
export function setPinReusable(reusable: boolean): void { pinReusable = reusable; }

const PIN_LENGTH = 6;
const PIN_PATTERN = /^\d{6}$/;

function generatePin(): string {
  return String(randomInt(0, 1_000_000)).padStart(PIN_LENGTH, '0');
}

function comparePins(providedPin: string, expectedPin: string): boolean {
  if (!PIN_PATTERN.test(providedPin) || !PIN_PATTERN.test(expectedPin)) {
    return false;
  }

  return timingSafeEqual(
    Buffer.from(providedPin, 'utf8'),
    Buffer.from(expectedPin, 'utf8'),
  );
}

export function prunePins(now = Date.now()): void {
  for (let i = spentPins.length - 1; i >= 0; i--) if (spentPins[i].expiresAt <= now) spentPins.splice(i, 1);
  for (let i = expiredPins.length - 1; i >= 0; i--) if (expiredPins[i].until <= now) expiredPins.splice(i, 1);
}

/** A new PIN. The old one, unless it was used, is remembered as expired for a while. */
export function rotatePin(reason: 'start' | 'used' | 'expired' | 'regenerated' | 'exposed', broadcast = true): void {
  const now = Date.now();
  prunePins(now);
  // A PIN sent in the clear is simply gone: a later try with it reads as wrong, like any other.
  if (currentPin && (reason === 'expired' || reason === 'regenerated')) expiredPins.push({ pin: currentPin, until: now + PIN_TTL_MS });
  currentPin = generatePin();
  currentPinIssuedAt = now;
  pinRotation.clear();
  // The harness switch keeps one printed PIN usable for its whole run.
  if (!pinReusable) pinRotation.start(PIN_TTL_MS);
  if (reason === 'exposed') appLog('core:annex', 'warn', 'Pairing PIN replaced after it was sent without TLS');
  if (broadcast) broadcastToAllWindows(IPC.ANNEX.STATUS_CHANGED, getStatus());
}

type PinCheck =
  | { kind: 'current' }
  | { kind: 'spent'; spent: SpentPin }
  | { kind: 'expired' }
  | { kind: 'wrong' };

function checkPin(pin: string, now = Date.now()): PinCheck {
  prunePins(now);
  if (comparePins(pin, currentPin)) {
    if (pinReusable || now - currentPinIssuedAt < PIN_TTL_MS) return { kind: 'current' };
    return { kind: 'expired' };
  }
  const spent = spentPins.find((entry) => comparePins(pin, entry.pin));
  if (spent) return { kind: 'spent', spent };
  if (expiredPins.some((entry) => comparePins(pin, entry.pin))) return { kind: 'expired' };
  return { kind: 'wrong' };
}

/** Drop peers paired by PIN that never connected within FIRST_CONNECTION_GRACE_MS of pairing: the answer to their pairing was lost. */
export function dropUnconnectedPeers(now = Date.now()): void {
  for (const [fingerprint, deadline] of awaitingFirstConnection) {
    if (deadline > now) continue;
    awaitingFirstConnection.delete(fingerprint);
    mobileSessionPeers.delete(fingerprint);
    devicesChanged();
    // A member's join already went to the network when it paired: its removal goes too, so no member brings it back (#3106).
    try {
      membership.noteLocalRemoval(fingerprint);
    } catch (err) { // telemetry-exempt: logged; the pairing is kept for the person to remove
      // Its certificate couldn't be recorded: the pairing stays, for the person to remove.
      logFailure('core:annex', 'Kept a pairing that never connected', err, { fingerprint });
      continue;
    }
    if (annexPeers.removePeer(fingerprint)) {
      appLog('core:annex', 'info', 'Removed a pairing that never connected', { meta: { fingerprint } });
      broadcastToAllWindows(IPC.ANNEX.PEERS_CHANGED, annexPeers.listPeersForDisplay());
    }
  }
}

/** Set the CORS headers, for local origins only. True once an OPTIONS request has been answered. */
export function answeredPreflight(req: http.IncomingMessage, res: http.ServerResponse, allowHeaders: string): boolean {
  const origin = req.headers.origin || '';
  if (isAllowedCorsOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Headers', allowHeaders);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

  if (req.method !== 'OPTIONS') return false;
  const auth = authenticatePeer(req.socket);
  if (!isRefusal(auth)) { rememberClientHeader(req, auth.fingerprint, auth.principal.pin); serverClientHeader(res); }
  res.writeHead(204);
  res.end();
  return true;
}

/** This machine's public identity, the same on both ports. */
export function sendIdentity(res: http.ServerResponse): void {
  const identity = annexIdentity.getPublicIdentity();
  if (!identity) {
    sendJson(res, 503, { error: 'identity_not_ready' });
    return;
  }
  const settings = annexSettings.getSettings();
  sendJson(res, 200, {
    alias: settings.alias,
    icon: settings.icon,
    color: settings.color,
    fingerprint: identity.fingerprint,
    publicKey: identity.publicKey,
  });
}

export async function handlePairingRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = req.url || '/';
  const method = req.method || 'GET';
  if (answeredPreflight(req, res, 'Content-Type')) return;

  // GET /api/v1/identity — public identity info
  if (method === 'GET' && url === '/api/v1/identity') {
    sendIdentity(res);
    return;
  }

  // Pairing over plain HTTP is gone: it changes nothing, and says how to pair instead.
  if (method === 'POST' && url === '/pair') {
    recordPairServed(Date.now(), 'invalid_request');
    // An older client sends the PIN here in the clear. That PIN is replaced, so it can't be used on TLS.
    try {
      const sent = parseJsonBody((await readCappedBody(req, PLAIN_PAIR_BODY_MAX_BYTES)).toString());
      if (sent && typeof sent.pin === 'string' && comparePins(sent.pin, currentPin)) rotatePin('exposed');
    } catch { /* telemetry-exempt: too large or unreadable; the answer is the same */
      req.resume();
    }
    sendJson(res, 410, {
      error: 'update_required',
      message: 'This computer only pairs over a secure connection. Update Clubhouse on the other device, then pair using this computer\'s pairing link.',
    });
    return;
  }

  sendJson(res, 404, { error: 'not_found' });
}

/** An older client's pairing body is a few hundred bytes. */
const PLAIN_PAIR_BODY_MAX_BYTES = 16 * 1024;

export const PAIR_MESSAGES = {
  invalid_pin: "That code doesn't match. Check the code in this computer's Annex settings and try again.",
  pin_expired: "That code has expired. Use the current code from this computer's Annex settings.",
  pin_used: "That code was already used. Show a new code in this computer's Annex settings and try again.",
  peer_already_paired: 'This device is already paired here with a different certificate. Remove it in Annex settings on this computer, then pair again.',
  pairing_paused: "Pairing is paused after too many wrong codes. Allow pairing again in this computer's Annex settings.",
  client_certificate_required: 'Pairing needs the device certificate that matches its identity.',
  removed_from_network: 'That computer was removed from its network. On it, choose Leave network in Settings > Annex Network, then pair again.',
} as const;

/** Phones send `pairingMode`, and older ones a phone or tablet icon; Clubhouse desktops send neither. */
function sentByPhone(body: Record<string, unknown>): boolean {
  return body.pairingMode !== undefined || (typeof body.icon === 'string' && PHONE_ICON.test(body.icon));
}

/**
 * The name to store for a device pairing with this machine (#2442). A device
 * that sends this machine's own name (an older Clubhouse Go sent the desktop's
 * name as its own) would show as "Controlled by <this Mac>", so it gets a
 * neutral name instead, as does one that sends none. Phones send `pairingMode`.
 */
export function pairedDeviceAlias(
  sent: unknown,
  own: { alias?: string; deviceName?: string },
  isPhone: boolean,
  fingerprint = '',
  /** False when re-checking a stored name for display, so each connection doesn't log. */
  log = true,
): string {
  const fallback = isPhone ? 'Phone' : 'Computer';
  const alias = typeof sent === 'string' ? sent.trim() : '';
  if (!alias) return fallback;
  const same = (name: string | undefined): boolean => !!name && name.trim().toLocaleLowerCase() === alias.toLocaleLowerCase();
  if (same(own.alias) || same(own.deviceName)) {
    if (log) appLog('core:annex', 'warn', "A pairing device sent this machine's own name; storing a neutral name", {
      meta: { fingerprint, fallback },
    });
    return fallback;
  }
  return alias;
}

/**
 * POST /pair on the main TLS port. The client shows its certificate, whose CN is
 * its identity fingerprint; that certificate is pinned. A PIN pairs one identity
 * and is then spent. A retry from the same identity and certificate while the PIN
 * would still have been live gets the same answer again, with no change.
 */
export async function handleTlsPair(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const pairStartMs = Date.now();
  const pairReply = (status: number, body: Record<string, unknown>): void => {
    recordPairServed(pairStartMs, status === 200 ? 'ok' : pairResultFor(body.error as string | undefined));
    sendJson(res, status, body);
  };
  const source = req.socket.remoteAddress || 'unknown';
  if (pairingPaused) {
    req.resume();
    pairReply(429, { error: 'pairing_locked', message: PAIR_MESSAGES.pairing_paused });
    return;
  }
  const bruteCheck = annexPeers.checkBruteForce(source);

  if (!bruteCheck.allowed) {
    req.resume();
    if (bruteCheck.locked) {
      pairReply(429, { error: 'pairing_locked', message: 'Too many failed attempts. Pairing is locked.' });
    } else {
      pairReply(429, { error: 'rate_limited', retryAfterMs: bruteCheck.delayMs });
    }
    return;
  }
  // Counted now, before the body is read, so requests held open together can't all pass the check.
  // A successful pairing clears it; an answer that wasn't a guess (an expired or used PIN,
  // a device already paired) takes it back, so a real device retrying isn't locked out.
  annexPeers.recordFailedAttempt(source);
  const notAGuess = (): void => annexPeers.forgiveFailedAttempt(source);

  let raw: string;
  try {
    raw = await readBody(req);
  } catch (err) {
    // telemetry-exempt: logged with appLog and answered with 400.
    recordPairServed(pairStartMs, 'invalid_request');
    if (isBodyTooLarge(err) && !res.headersSent) { refuseOversizedBody(req, res); return; }
    appLog('core:annex', 'error', 'readBody failed', { meta: { error: errorText(err) } });
    res.writeHead(400);
    res.end();
    return;
  }
  // Checked again now the body is here: requests held open together all passed the first
  // check. Nothing below awaits before a wrong PIN is counted, so at most PIN_FAILURE_LIMIT
  // wrong PINs are ever checked.
  if (pairingPaused) {
    notAGuess();
    pairReply(429, { error: 'pairing_locked', message: PAIR_MESSAGES.pairing_paused });
    return;
  }
  const body = parseJsonBody(raw);
  if (!body) { pairReply(400, { error: 'invalid_json' }); return; }
  const pin = body.pin;
  if (typeof pin !== 'string') { pairReply(400, { error: 'invalid_json' }); return; }
  if (body.pairingMode !== undefined && body.pairingMode !== 'session' && body.pairingMode !== 'persistent') {
    pairReply(400, { error: 'invalid_pairing_mode' }); return;
  }
  const sessionOnly = body.pairingMode === 'session';

  // Identity: an Ed25519 key, and a client certificate named for it.
  const socket = req.socket as tls.TLSSocket;
  const clientPublicKey = body.publicKey;
  if (typeof clientPublicKey !== 'string') {
    pairReply(400, { error: 'client_certificate_required', message: PAIR_MESSAGES.client_certificate_required }); return;
  }
  try {
    const keyObj = createPublicKey({ key: Buffer.from(clientPublicKey, 'base64'), format: 'der', type: 'spki' });
    if (keyObj.asymmetricKeyType !== 'ed25519') { pairReply(400, { error: 'invalid_public_key' }); return; }
  } catch {
    // telemetry-exempt: a public key that doesn't parse is refused with invalid_public_key.
    pairReply(400, { error: 'invalid_public_key' }); return;
  }
  const fingerprint = annexIdentity.computeFingerprint(clientPublicKey);
  const certFingerprint = annexTls.extractPeerCertificateFingerprint(socket);
  const certDer = annexTls.extractPeerCertificateDer(socket);
  if (!certFingerprint || !certDer || annexTls.extractPeerFingerprint(socket) !== fingerprint) {
    pairReply(400, { error: 'client_certificate_required', message: PAIR_MESSAGES.client_certificate_required }); return;
  }

  dropUnconnectedPeers();
  const pinCheck = checkPin(pin);
  if (pinCheck.kind === 'wrong') {
    pinFailures++;
    if (pinFailures >= PIN_FAILURE_LIMIT && !pairingPaused) {
      pairingPaused = true;
      appLog('core:annex', 'warn', 'Pairing paused after too many wrong PINs; it stays paused until allowed again in Settings');
      broadcastToAllWindows(IPC.ANNEX.STATUS_CHANGED, getStatus());
    }
    pairReply(409, { error: 'invalid_pin', message: PAIR_MESSAGES.invalid_pin }); return;
  }
  if (pinCheck.kind === 'expired') { notAGuess(); pairReply(410, { error: 'pin_expired', message: PAIR_MESSAGES.pin_expired }); return; }
  if (pinCheck.kind === 'spent') {
    const { spent } = pinCheck;
    if (spent.fingerprint === fingerprint && spent.certFingerprint === certFingerprint && findPairedPeer(fingerprint)?.tlsCertificateFingerprint === certFingerprint) {
      annexPeers.recordSuccessfulAttempt(source);
      rememberClientHeader(req, fingerprint, certFingerprint);
      serverClientHeader(res);
      pairReply(200, spent.response); return;
    }
    notAGuess();
    pairReply(410, { error: 'pin_used', message: PAIR_MESSAGES.pin_used }); return;
  }

  // An established pin is only replaced with proof the identity key holds the new certificate.
  const previous = findPairedPeer(fingerprint);
  const replacesPin = !!previous?.tlsCertificateFingerprint && previous.tlsCertificateFingerprint !== certFingerprint;
  if (replacesPin && !annexTls.verifyCertBinding(clientPublicKey, certDer, body.certBinding)) {
    notAGuess();
    pairReply(409, { error: 'peer_already_paired', message: PAIR_MESSAGES.peer_already_paired }); return;
  }

  annexPeers.recordSuccessfulAttempt(source);
  pinFailures = 0;
  const identity = annexIdentity.getOrCreateIdentity();
  const settings = annexSettings.getSettings();
  const now = new Date().toISOString();
  // Pairing again (same identity) stores the name it sends now, like everything else it sends.
  // A desktop (#3061) or a phone (#3062) with Annex Network on asks to join; with it on here too,
  // it's a member. A session-only pairing never joins.
  const joins = body.network === 1 && annexSettings.networkEnabled(settings) && !sessionOnly;
  if (joins && membership.refusesNewMember(fingerprint)) { pairReply(409, { error: 'removed_from_network', message: PAIR_MESSAGES.removed_from_network }); return; }
  // Phones send pairingMode (the contract asks them to when joining); Clubhouse desktops never do.
  const joinsAs: 'desktop' | 'phone' = body.pairingMode !== undefined || sentByPhone(body) ? 'phone' : 'desktop';
  // Its pairing into the network (#3107): the one it already has, if it says so and no removal here ends it, else
  // a new one made here; and this machine's own, which the first machine of a network starts now.
  const joinerPairing = joins ? membership.pairingForJoiner(fingerprint, membership.readPairing(body.selfPairing)) : undefined;
  const ownPairing = joins ? membership.ensureOwnPairing() : undefined;
  const pairedPeer: AnnexPeer = {
    fingerprint,
    publicKey: clientPublicKey,
    alias: pairedDeviceAlias(body.alias, settings, sentByPhone(body), fingerprint),
    icon: typeof body.icon === 'string' && body.icon ? body.icon : 'computer',
    color: typeof body.color === 'string' && body.color ? body.color : 'indigo',
    pairedAt: joinerPairing?.joinedAt ?? now,
    lastSeen: now,
    tlsCertificateFingerprint: certFingerprint,
    // It paired with us, so it controls us; as a network member each controls the other.
    role: joins ? 'member' : 'controller',
    // A member's pairing gets its id here, once: every member carries it with this join time (#3107).
    ...(joins && { kind: joinsAs, addedBy: identity.fingerprint, tlsCertificatePem: annexTls.certificatePemFromDer(certDer), pairingId: joinerPairing!.id }),
  };
  // The old certificate's sockets stop counting now (the pin no longer matches), and are cut.
  if (replacesPin) {
    closePeerSockets(fingerprint, PEER_REVOKED_CLOSE_CODE, 'peer_not_paired', true);
    networkChannel.closeFor(fingerprint);
  }
  // Pairing again ends the device's voice calls now (voice broker contract §11): a new pin, a session-only
  // re-pair and a saved one alike, not only at the next admission recheck.
  if (previous) voiceDeviceEnded(fingerprint);
  humanPairings.renew(fingerprint);
  notePairingRenewed(fingerprint);
  if (sessionOnly) { mobileSessionPeers.set(fingerprint, pairedPeer); devicesChanged(); }
  else {
    mobileSessionPeers.delete(fingerprint);
    // This machine's saved routes to it carry over for the same verified peer (#3608): its pinned certificate,
    // or a new one its identity key signed for (checked above). An entry with no pin holds them back instead.
    const stored = annexPeers.getPeer(fingerprint);
    const continuity = !!stored?.tlsCertificateFingerprint
      && (stored.tlsCertificateFingerprint === certFingerprint || (stored === previous && replacesPin));
    annexPeers.addPeer(freshSavedPairing(annexPeers.withSavedRoutes(stored, pairedPeer, continuity)));
  }
  endUnauthorizedBackgroundLeases(fingerprint);
  rememberClientHeader(req, fingerprint, certFingerprint);
  serverClientHeader(res);
  if (joins && !sessionOnly) membership.noteLocalJoin(fingerprint);
  loggedRefusals.delete(fingerprint);
  broadcastToAllWindows(IPC.ANNEX.PEERS_CHANGED, annexPeers.listPeersForDisplay());

  // `token` stays for clients that read it; connections authenticate by the pinned certificate alone.
  const response = {
    token: randomUUID(),
    tlsCertificateFingerprint: annexTls.getCertificateFingerprint(),
    mobileProtocolVersion: 1,
    pairingMode: sessionOnly ? 'session' : 'persistent',
    publicKey: identity.publicKey,
    alias: settings.alias,
    icon: settings.icon,
    color: settings.color,
    fingerprint: identity.fingerprint,
    // Only for a device that asked: answers to everyone else are unchanged.
    ...(joins && { network: 1 }),
    // Its pairing, to keep as its own, and this machine's, to record it by (#3107).
    ...(joinerPairing && ownPairing && { pairing: joinerPairing, serverPairing: ownPairing }),
  };
  if (!pinReusable) {
    const pinDeadline = currentPinIssuedAt + PIN_TTL_MS;
    spentPins.push({ pin: currentPin, expiresAt: pinDeadline, fingerprint, certFingerprint, response });
    // Only a PIN pairing's new entry is dropped if it never connects, never an older one. Pairing again while it waits restarts the wait.
    if (!previous || awaitingFirstConnection.has(fingerprint)) awaitingFirstConnection.set(fingerprint, Date.now() + FIRST_CONNECTION_GRACE_MS);
    rotatePin('used');
  }
  pairReply(200, response);
}

export function getStatus(): AnnexStatus & { pairingPort: number; tlsEnabled: boolean; pairingPaused: boolean } {
  const settings = annexSettings.getSettings();
  const identity = annexIdentity.getPublicIdentity();
  const certFingerprint = tlsServer ? annexTls.getCertificateFingerprint() : undefined;
  return {
    ...(peekPeerStoreProblem() && { peerStoreProblem: peekPeerStoreProblem() }),
    advertising: !!bonjourService,
    port: serverPort,
    pin: currentPin,
    connectedCount: wss ? wss.clients.size : 0,
    fingerprint: identity?.fingerprint || '',
    alias: settings.alias,
    icon: settings.icon,
    color: settings.color,
    pairingPort,
    tlsEnabled: !!tlsServer,
    pairingPaused,
    ...(certFingerprint ? { tlsCertificateFingerprint: certFingerprint } : {}),
    ...((listenerPortsMoved.main || listenerPortsMoved.pairing) && { listenerPortsMoved }),
    ...pairingLink(identity?.fingerprint || '', certFingerprint, settings.alias || settings.deviceName),
  };
}

/**
 * The QR pairing link for Annex settings. Phones only pair over TLS, so it is
 * left out until the TLS server is listening; the PIN and ports are read
 * fresh, so each status broadcast carries the current link.
 */
function pairingLink(fingerprint: string, certFingerprint: string | undefined, name: string): Pick<AnnexStatus, 'pairingUrl' | 'pairingHosts'> {
  if (!tlsServer || !certFingerprint || !serverPort) return {};
  const hosts = advertisedHosts();
  const url = buildPairingUrl({ hosts, port: serverPort, fingerprint, certFingerprint, pin: currentPin, name });
  return url ? { pairingUrl: url, pairingHosts: hosts } : {};
}

/** Reopens pairing after it was paused for wrong PINs (Settings), with a fresh PIN. */
export function allowPairingAgain(): void {
  pairingPaused = false;
  pinFailures = 0;
  annexPeers.unlockPairing();
  if (currentPin) rotatePin('regenerated', false);
}

/** A new PIN from Settings. Paired devices stay connected: they authenticate by certificate, not PIN. */
export function regeneratePin(): void {
  rotatePin('regenerated', false);
}

/** Annex stopped: its PIN and the ones it remembers are gone. Turning Annex off and on in Settings also reopens pairing. */
export function stopPairing(): void {
  currentPin = '';
  currentPinIssuedAt = 0;
  pinFailures = 0;
  pairingPaused = false;
  pinRotation.clear();
  spentPins.length = 0;
  expiredPins.length = 0;
}
