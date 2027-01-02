/** Who is asking on the main port: the one check of a caller's certificate and pairing, made again after a wait. */
import * as http from 'http';
import * as tls from 'tls';
import {
  ANNEX_CLIENT_HEADER, ANNEX_SERVER_HEADER, type AnnexClientInfo, parseAnnexClientHeader, parseAnnexClientInfo, serializeAnnexClientHeader,
} from '../../shared/annex-client-info';
import {
  type AnnexAuthRefusal, type AnnexAuthResult, type AnnexCaller, type AnnexPrincipal, authorize, isRefusal, reauthorize, refuse, stillAuthorized,
} from './annex-authorizer';
import { createAnnexCallers } from './annex-caller';
import { localAnnexClientInfo } from './annex-client-info';
import { sendJson } from './annex-http';
import * as membership from './annex-network-membership';
import * as annexPeers from './annex-peers';
import { reverseRequestLive } from './annex-reverse-io';
import { type AnnexRouteContext, failRouteRequest, isBodyTooLarge, MAX_BODY_SIZE, parseJsonBody, readBody, refuseOversizedBody } from './annex-route';
import { authorizerDeps, findPairedPeer, humanPairings, mobileCommands, mobileSessionPeers, serverGeneration, tlsServer } from './annex-sockets';
import * as annexTls from './annex-tls';
import { appLog } from './log-service';
import { errorText } from '../../shared/error-text';

export const callerOf = createAnnexCallers({
  serverRun: () => tlsServer ? serverGeneration : null,
  pairing: (fingerprint) => humanPairings.capture(fingerprint),
  controls: (principal) => stillAuthorized(principal, authorizerDeps),
  requestLive: reverseRequestLive,
});
/** The caller of a read whose answer carries this run's `epoch`: it stops waiting when that epoch ends too. */
export function readCallerOf(ctx: AnnexRouteContext): ReturnType<typeof callerOf> {
  const epoch = mobileCommands.epoch;
  return callerOf(ctx, () => epoch === mobileCommands.epoch);
}
/** Peers paired by PIN that haven't made a pinned connection yet, with when they're dropped if they never do. */
export const awaitingFirstConnection = new Map<string, number>();
/** Fingerprints already logged as needing pairing again, so a retrying peer doesn't fill the log. */
export const loggedRefusals = new Set<string>();

type PeerAuthRefusal = AnnexAuthRefusal;
export type PeerAuthResult = AnnexAuthResult;

/** Metadata is accepted only after the caller's identity AND current pin were authorized. */
export function rememberAuthenticatedClient(fingerprint: string, pin: string, info: AnnexClientInfo | null | undefined): void {
  if (info === undefined) return;
  const session = mobileSessionPeers.get(fingerprint);
  if (session?.tlsCertificateFingerprint === pin) {
    const client = parseAnnexClientInfo(info);
    if (client) session.client = client;
    else delete session.client;
    return;
  }
  annexPeers.recordClientInfo(fingerprint, pin, info);
}
export function rememberClientHeader(req: http.IncomingMessage, fingerprint: string, pin: string): void {
  if (req.headers[ANNEX_CLIENT_HEADER] !== undefined) rememberAuthenticatedClient(fingerprint, pin, parseAnnexClientHeader(req.headers[ANNEX_CLIENT_HEADER]));
}
export function serverClientHeader(res: Pick<http.ServerResponse, 'setHeader'>): void {
  res.setHeader(ANNEX_SERVER_HEADER, serializeAnnexClientHeader(localAnnexClientInfo())!);
}

/**
 * The one check for a connection on the main port: the client certificate names
 * a paired controller, and is exactly the certificate pinned when it paired.
 * Entries from before pinning are refused (and kept, so Settings can show them).
 * The TLS socket supplies only what it verified; the authorizer decides (#3613).
 */
export function authenticatePeer(socket: unknown): PeerAuthResult {
  const caller = directCaller(socket);
  if (!caller) return refuse(401, 'unauthorized');
  const result = authorize(caller, authorizerDeps);
  if (result.ok) awaitingFirstConnection.delete(caller.fingerprint);
  return result;
}

/** What a TLS socket on the main port verified: its identity and certificate. Null without TLS or an identity. */
export function directCaller(socket: unknown): AnnexCaller | null {
  if (!tlsServer || !(socket instanceof tls.TLSSocket) || !socket.encrypted) return null;
  const fingerprint = annexTls.extractPeerFingerprint(socket);
  if (!fingerprint) return null;
  return { fingerprint, pin: annexTls.extractPeerCertificateFingerprint(socket), via: 'direct' };
}

/**
 * Whether a direct request authorized as `principal` still is: the server is up,
 * the socket still presents that identity and certificate, and the authorizer
 * still allows the principal now. Removal, a new pin or a role change while the
 * request was in flight are refused.
 */
export function reauthorizeDirect(socket: unknown, principal: AnnexPrincipal): PeerAuthResult {
  const caller = directCaller(socket);
  if (!caller) return refuse(401, 'unauthorized');
  // Identity is fixed for the request: a renegotiated certificate never switches who is asking.
  if (caller.fingerprint !== principal.fingerprint || caller.pin !== principal.pin) return refuse(401, 'peer_not_paired', principal.fingerprint);
  return reauthorize(principal, authorizerDeps);
}

export function logRefusedPeer(surface: 'rest' | 'ws', refusal: PeerAuthRefusal, remoteAddress: string | undefined): void {
  const peer = refusal.fingerprint ? findPairedPeer(refusal.fingerprint) : undefined;
  if (refusal.error === 'needs_pairing' && refusal.fingerprint) {
    if (loggedRefusals.has(refusal.fingerprint)) return;
    loggedRefusals.add(refusal.fingerprint);
    appLog('core:annex', 'warn', `Refused ${peer?.alias ?? 'a paired device'}: its pairing is from an older version of Clubhouse and needs to be done again`, {
      meta: { surface, fingerprint: refusal.fingerprint, remoteAddress },
    });
    return;
  }
  appLog('core:annex', 'warn', 'Refused a connection that is not a paired controller', {
    meta: {
      surface, error: refusal.error, fingerprint: refusal.fingerprint ?? 'none', remoteAddress,
      reason: !refusal.fingerprint ? 'no-identity' : !peer ? membership.unknownPeerReason(refusal.fingerprint)
        : peer.networkPending ? 'membership-unconfirmed' : refusal.error === 'peer_not_paired' ? 'certificate-mismatch' : refusal.error,
    },
  });
}

export function readJsonBody(
  ctx: AnnexRouteContext,
  handler: (body: Record<string, unknown>) => void | Promise<void>,
  maxBytes = MAX_BODY_SIZE,
): void {
  const { req, res } = ctx;
  const operation = (async () => {
    let raw: string;
    try {
      raw = await readBody(req, maxBytes);
    } catch (err) {
      // telemetry-exempt: logged with appLog and answered with 400 invalid_body.
      if (isBodyTooLarge(err) && !res.headersSent && !res.destroyed && !res.writableEnded) { refuseOversizedBody(req, res, maxBytes); return; }
      appLog('core:annex', 'error', 'readBody failed', { meta: { error: errorText(err) } });
      if (res.writableEnded || res.destroyed) return;
      if (res.headersSent) { res.destroy(); return; }
      sendJson(res, 400, { error: 'invalid_body' });
      return;
    }
    // The body can arrive long after the headers were checked: act only if the peer is still paired now.
    if (refuseIfAccessEnded(ctx)) return;
    const body = parseJsonBody(raw);
    if (!body) {
      sendJson(res, 400, { error: 'invalid_json' });
      return;
    }
    await handler(body);
  })().catch((err) => failRouteRequest(ctx, err));
  // The handler's work can outlast its response (a response cut off at a deadline): a reverse request's slot waits for it.
  ctx.trackOperation?.(operation);
}

export function refuseIfAccessEnded(ctx: AnnexRouteContext): boolean {
  const recheck = ctx.reauthorize();
  if (!isRefusal(recheck)) return false;
  logRefusedPeer('rest', recheck, ctx.req.socket.remoteAddress);
  sendJson(ctx.res, recheck.status, { error: recheck.error, message: recheck.message });
  return true;
}

/** Original principal/process/request lifetime; never substitute a new pairing. */
export function pairingRequestFence(ctx: AnnexRouteContext): () => void {
  const current = callerOf(ctx).whileWaiting(() => new Error('pairing_request_retired'));
  return () => { ctx.assertRecoveryCurrent?.(); current(); };
}
