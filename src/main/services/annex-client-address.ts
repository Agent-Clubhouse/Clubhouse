/** The address a person types for a paired computer: checked against its pinned certificate before it is saved. */
import { annexProblemText, classifyConnectionError, describeAnnexProblem } from '../../shared/annex-problems';
import { candidatesFor, connect, connectToSatellite, MISMATCH_CODES, ownListenerPorts, resetReconnect, useCandidate } from './annex-client-connect';
import { satellites } from './annex-client-satellites';
import { abortControllerReads, broadcastSatellitesChanged } from './annex-client-streams';
import * as annexIdentity from './annex-identity';
import * as annexPeers from './annex-peers';
import { formatAddress, parseTypedHost, type RouteCollision, routeCollision, savedLoopbackRoutes } from './annex-reach';
import * as annexSettings from './annex-settings';
import * as annexTls from './annex-tls';
import { appLog } from './log-service';

export type SetHostResult = { ok: true } | { ok: false; error: string };

/** How long checking a new address may take before it's given up on (#3608). */
export const ROUTE_CHECK_TIMEOUT_MS = 5_000;

/** Why a loopback route can't be saved, in words (#3608). */
function collisionError(collision: RouteCollision, alias: string): string {
  if (collision.kind === 'own-listener') {
    return `Port ${collision.port} is this computer's own Annex port, so that address reaches this computer, not ${alias || 'that computer'}. Forward a different local port to its Annex port, then save that address.`;
  }
  return `Port ${collision.port} on this computer is already saved for ${collision.alias || 'another computer'}. Each computer needs its own forward. Forward a different local port, then save that address.`;
}

/** Why checking a new address failed, in words. The old address is kept either way. */
function routeCheckError(err: unknown, alias: string, host: string): string {
  const code = (err as { code?: string } | null)?.code;
  const name = alias || 'that computer';
  if (code === annexTls.PIN_MISMATCH_CODE || (code && MISMATCH_CODES.includes(code))) {
    return `The computer at that address isn't ${name}: it showed a different certificate. Nothing was changed.`;
  }
  return `${annexProblemText(describeAnnexProblem(classifyConnectionError(err), alias, { host }))} Nothing was changed.`;
}

/**
 * Sets the host name or address a person typed for a satellite (#3058), such as
 * its tailnet name or a local forward, with an optional port. It's this
 * machine's own route there (#3608): kept on this machine and never sent to
 * other members, and adding one needs no pairing and changes no membership.
 *
 * A new address is checked first, with a TLS handshake that must show the
 * satellite's pinned certificate and sends nothing else. Only then, if the
 * satellite's identity, pin and pairing are still what was checked, is it saved.
 * Anything else keeps the old address and any stop on reconnecting. A loopback
 * address on this machine's own Annex port, or one already saved for another
 * device, is refused without touching either listener. An empty value clears it.
 */
export async function setSatelliteHost(fingerprint: string, input: string): Promise<SetHostResult> {
  const peer = annexPeers.getPeer(fingerprint);
  if (!peer || !annexPeers.controlledFromHere(peer)) return { ok: false, error: "That computer isn't one this computer connects to." };
  const value = input.trim();
  const parsed = value ? parseTypedHost(value) : null;
  if (value && !parsed) {
    return { ok: false, error: 'Type a name or address, such as studio.local, a tailnet name or 192.168.1.20, with an optional :port.' };
  }
  const sat = satellites.get(fingerprint);
  if (!parsed) {
    annexPeers.setTypedHost(fingerprint, undefined);
    abortControllerReads(fingerprint);
    appLog('core:annex-client', 'info', 'Typed host cleared for satellite', { meta: { fingerprint } });
    broadcastSatellitesChanged();
    return { ok: true };
  }
  const port = parsed.port ?? (peer.hostPorts && Object.prototype.hasOwnProperty.call(peer.hostPorts, parsed.host) ? peer.hostPorts[parsed.host] : undefined)
    ?? peer.mainPort ?? sat?.mainPort;
  if (!port) {
    return { ok: false, error: "This computer hasn't reached it yet, so add its port too, such as studio.local:9443. Its Annex settings show the port." };
  }
  if (annexPeers.peerNeedsPairing(peer) || peer.networkPending || sat?.link.halt === 'pairing' || !peer.tlsCertificatePem || !peer.tlsCertificateFingerprint) {
    return { ok: false, error: `Pair with ${peer.alias || 'that computer'} again first. Its address can be changed once it's paired.` };
  }
  const others = annexPeers.listPeers()
    .filter((p) => p.fingerprint !== peer.fingerprint)
    .map((p) => ({ alias: p.alias, routes: savedLoopbackRoutes(p) }));
  const collision = routeCollision({ host: parsed.host, port }, ownListenerPorts(), others);
  if (collision) {
    appLog('core:annex-client', 'warn', 'Typed host refused: the local port is already in use for Annex', { meta: { fingerprint, kind: collision.kind, port } });
    return { ok: false, error: collisionError(collision, peer.alias) };
  }

  // Checked against the satellite as it is now; saved only if it's still that afterwards.
  const trust = annexPeers.trustOf(peer);
  try {
    const options = annexTls.createPinnedTlsClientOptions(annexIdentity.getOrCreateIdentity(), { certPem: peer.tlsCertificatePem, fingerprint: peer.tlsCertificateFingerprint });
    await annexTls.verifyPinnedEndpoint(parsed.host, port, options, ROUTE_CHECK_TIMEOUT_MS);
  } catch (err) { // telemetry-exempt: shown to the person, and nothing is saved
    appLog('core:annex-client', 'warn', 'Typed host not saved: checking it failed', { meta: { fingerprint, code: (err as { code?: string } | null)?.code } });
    return { ok: false, error: routeCheckError(err, peer.alias, parsed.host) };
  }
  // Persist the endpoint checked above, including an inferred port: later announcements can change
  // the default/per-host port while this probe awaits, or after the save, without changing trust.
  const verifiedAddress = formatAddress({ host: parsed.host, port });
  if (!annexPeers.commitVerifiedRoute(fingerprint, trust, verifiedAddress, parsed.host)) {
    appLog('core:annex-client', 'warn', 'Typed host not saved: the pairing changed while it was checked', { meta: { fingerprint } });
    return { ok: false, error: `${peer.alias || 'That computer'} changed while its address was checked. Nothing was changed. Try again.` };
  }
  abortControllerReads(fingerprint);
  appLog('core:annex-client', 'info', 'Typed host set for satellite', { meta: { fingerprint } });

  // Saved either way; connecting waits for Connect to satellites.
  if (!annexSettings.getSettings().enableClient) { broadcastSatellitesChanged(); return { ok: true }; }
  const current = satellites.get(fingerprint);
  if (!current) { connect(fingerprint); broadcastSatellitesChanged(); return { ok: true }; }
  // Checked to show the pinned certificate, so a stop for "showed a different certificate" can lift.
  if (current.link.halt === 'mismatch') { current.link.allowTries(); current.mismatches = 0; current.ownListenerHits = 0; }
  if ((current.state === 'disconnected' || current.state === 'discovering') && !current.link.needsPairing) {
    // Try what was typed now: it's the first candidate unless discovery has an address.
    const candidates = candidatesFor(current);
    const index = candidates.findIndex((a) => a.source === 'typed');
    current.candidateIndex = index === -1 ? 0 : index;
    resetReconnect(current);
    useCandidate(current, candidates);
    if (current.host && current.mainPort) connectToSatellite(current);
  }
  broadcastSatellitesChanged();
  return { ok: true };
}
