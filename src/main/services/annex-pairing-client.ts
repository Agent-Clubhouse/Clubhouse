/**
 * Pairing with another computer from here: reading the certificate it shows, and
 * sending the one-time code only to the certificate the person expects.
 */
import type * as tls from 'tls';
import { notePairingRenewed } from './annex-pairing-renewal';
import { freshSavedPairing } from './annex-pairing-incarnation';
import { ANNEX_CLIENT_HEADER, serializeAnnexClientHeader } from '../../shared/annex-client-info';
import { localAnnexClientInfo } from './annex-client-info';
import { pinnedPost } from './annex-request';
import * as membership from './annex-network-membership';
import { parseTypedHost, rememberHost } from './annex-reach';
import * as annexIdentity from './annex-identity';
import * as annexTls from './annex-tls';
import * as annexPeers from './annex-peers';
import * as annexSettings from './annex-settings';
import { appLog } from './log-service';
import { normalizeCertFingerprint, parsePairingUrl } from './annex-pairing-url';
import { annexProblemText, classifyConnectionError, describeAnnexProblem, isAnnexLoopback } from '../../shared/annex-problems';
import { pairFlow, pairResultFor } from '../telemetry/annex-telemetry';

export interface PairResultForUi { success: boolean; error?: string; alias?: string; fingerprint?: string }

interface SeenComputer { host: string; mainPort: number; pairingPort: number; alias: string }

/** What pairing needs from the paired-computer client. */
export interface PairingClient {
  /** Announced on the network, and not paired. */
  discovered(fingerprint: string): SeenComputer | undefined;
  /** Already paired, perhaps with a pairing that no longer works. */
  known(fingerprint: string): SeenComputer | undefined;
  /** It was just saved: drop what is left of an old pairing and connect. */
  connectPaired(satellite: SeenComputer & { fingerprint: string; icon: string; color: string }): void;
}

export function pairingCalls(client: PairingClient) {
  /** Certificates read from discovered services, waiting for the person to compare and enter a PIN. */
  const probedCertificates = new Map<string, annexTls.PinnedCertificate & { host: string; port: number }>();

  /**
   * Reads the certificate a discovered service shows, so the person can compare
   * its code with the one in that computer's Annex settings before sending a PIN.
   */
  async function probeService(fingerprint: string): Promise<{ success: boolean; certFingerprint?: string; error?: string }> {
    // A discovered service, or a satellite that needs pairing again at its last announced address.
    const discovered = client.discovered(fingerprint);
    const known = client.known(fingerprint);
    const host = discovered?.host || known?.host;
    const port = discovered?.mainPort || known?.mainPort;
    if (!discovered && !known) return { success: false, error: 'Service not found. It may have gone offline.' };
    if (!host || !port) return { success: false, error: "That computer hasn't been found on the network yet. Paste its pairing link instead." };
    try {
      const cert = await annexTls.probePeerCertificate(host, port);
      probedCertificates.set(fingerprint, { ...cert, host, port });
      return { success: true, certFingerprint: cert.fingerprint };
    } catch (err) { // telemetry-exempt: shown to the person pairing
      return { success: false, error: pairingReachError(err, discovered?.alias || known?.alias || '', host) };
    }
  }

  /**
   * Pair with a discovered service, after `probeService` and the person confirming
   * the certificate code matches. The PIN only ever goes to that certificate.
   */
  function pairWithService(fingerprint: string, pin: string): Promise<PairResultForUi> {
    return pairFlow(() => pairWithServiceImpl(fingerprint, pin), (r) => (r.success ? 'ok' : pairResultFor(r.error)));
  }

  async function pairWithServiceImpl(fingerprint: string, pin: string): Promise<PairResultForUi> {
    const probed = probedCertificates.get(fingerprint);
    if (!probed) return { success: false, error: "Check the computer's certificate code first." };
    const pairingPort = client.discovered(fingerprint)?.pairingPort ?? client.known(fingerprint)?.pairingPort ?? 0;
    return pairOverTls({
      host: probed.host,
      port: probed.port,
      pinned: { certPem: probed.certPem, fingerprint: probed.fingerprint },
      expectedFingerprint: fingerprint,
      pairingPort,
      pin,
      alias: client.discovered(fingerprint)?.alias ?? client.known(fingerprint)?.alias,
    });
  }

  /**
   * Pair using another computer's pairing link (the one its Annex settings show
   * as a QR code). The link names the certificate, so nothing needs comparing by
   * eye: an address showing any other certificate is never sent the PIN.
   */
  function pairWithLink(link: string, addressOverride?: string): Promise<PairResultForUi> {
    return pairFlow(() => pairWithLinkImpl(link, addressOverride), (r) => (r.success ? 'ok' : pairResultFor(r.error)));
  }

  async function pairWithLinkImpl(link: string, addressOverride?: string): Promise<PairResultForUi> {
    const parts = parsePairingUrl(link);
    if (!parts) return { success: false, error: "That isn't a Clubhouse pairing link. Copy it from the other computer's Annex settings." };
    const override = addressOverride?.trim() ? parseTypedHost(addressOverride) : undefined;
    if (override === null) return { success: false, error: 'Enter a host name or IP address, optionally followed by a TLS port, such as 127.0.0.1:7443.' };
    const hosts = override ? [override.host] : parts.hosts;
    const port = override?.port ?? parts.port;
    return pairWithExpectedCertificate({
      hosts, port, certFingerprint: parts.certFingerprint, pin: parts.pin, alias: parts.name,
      expectedFingerprint: parts.fingerprint, linkHosts: parts.hosts, linkPort: parts.port,
      mismatchError: 'The computer at that address is not the one in the link.',
    });
  }

  /** Pair without a link, trusting only the certificate fingerprint supplied out of band. */
  function pairWithEndpoint(address: string, pin: string, certificateFingerprint: string): Promise<PairResultForUi> {
    return pairFlow(async () => {
      const endpoint = parseTypedHost(address);
      if (!endpoint?.port) return { success: false, error: 'Enter a host name or IP address and its main TLS port, such as 127.0.0.1:7443.' };
      const certFingerprint = normalizeCertFingerprint(certificateFingerprint);
      if (!certFingerprint) return { success: false, error: "Enter the full certificate fingerprint from the other computer's Pairing link section, not its short certificate code." };
      if (!/^\d{6}$/.test(pin)) return { success: false, error: 'Enter the six-digit one-time code shown on the other computer.' };
      return pairWithExpectedCertificate({
        hosts: [endpoint.host], port: endpoint.port, certFingerprint, pin,
        mismatchError: "The certificate at that address doesn't match the fingerprint you entered. The one-time code was not sent. Check the fingerprint and address.",
      });
    }, (r) => (r.success ? 'ok' : pairResultFor(r.error)));
  }

  async function pairWithExpectedCertificate(target: {
    hosts: string[];
    port: number;
    certFingerprint: string;
    pin: string;
    alias?: string;
    expectedFingerprint?: string;
    linkHosts?: string[];
    linkPort?: number;
    mismatchError: string;
  }): Promise<PairResultForUi> {
    let lastError = 'Could not reach that computer at any of its addresses.';
    for (const host of target.hosts) {
      let cert: annexTls.PinnedCertificate;
      try {
        cert = await annexTls.probePeerCertificate(host, target.port);
      } catch (err) { // telemetry-exempt: the next address is tried, and the last error is shown
        lastError = pairingReachError(err, target.alias ?? '', host);
        continue;
      }
      if (!annexTls.sameCertificateFingerprint(cert.fingerprint, target.certFingerprint)) {
        appLog('core:annex-client', 'warn', 'Pairing address showed a different certificate; not sending the PIN', { meta: { host, port: target.port } });
        lastError = target.mismatchError;
        continue;
      }
      return pairOverTls({ ...target, host, pinned: cert, pairingPort: 0 });
    }
    return { success: false, error: lastError };
  }

  async function pairOverTls(target: {
    host: string;
    port: number;
    pinned: annexTls.PinnedCertificate;
    expectedFingerprint?: string;
    pairingPort: number;
    pin: string;
    /** The name it's known by so far, for messages. */
    alias?: string;
    /** Every host its pairing link lists, remembered as other ways to reach it (#3058). */
    linkHosts?: string[];
    linkPort?: number;
  }): Promise<PairResultForUi> {
    const localIdentity = annexIdentity.getOrCreateIdentity();
    if (target.expectedFingerprint?.toLowerCase() === localIdentity.fingerprint.toLowerCase()) {
      return { success: false, error: "That's this computer." };
    }
    const localSettings = annexSettings.getSettings();
    // Checked before the other computer hears of this one. Without a fingerprint, a saved device is known by its
    // certificate; one that isn't counts as new.
    const knownAs = target.expectedFingerprint
      ?? annexPeers.listPeers().find((p) => annexTls.sameCertificateFingerprint(p.tlsCertificateFingerprint, target.pinned.fingerprint))?.fingerprint ?? '';
    if (annexSettings.networkEnabled(localSettings) && membership.refusesNewMember(knownAs)) {
      return { success: false, error: 'This computer was removed from its network. Choose Leave network in Settings > Annex Network, then pair again.' };
    }
    let res: { status: number; body: string };
    try {
      const tlsOptions = annexTls.createPinnedTlsClientOptions(localIdentity, target.pinned);
      res = await pinnedJsonPost(target.host, target.port, '/pair', tlsOptions, {
        pin: target.pin,
        publicKey: localIdentity.publicKey,
        alias: localSettings.alias,
        icon: localSettings.icon,
        color: localSettings.color,
        certBinding: annexTls.signCertBinding(localIdentity),
        // Ask to join as an Annex Network member (#3061); a satellite with it on agrees.
        ...(annexSettings.networkEnabled(localSettings) && { network: 1 }),
        // This machine's pairing into its network, if it has one, so it keeps it (#3107).
        ...(annexSettings.networkEnabled(localSettings) && membership.ownPairing() && { selfPairing: membership.ownPairing() }),
      });
    } catch (err) { // telemetry-exempt: shown to the person pairing; the pair flow records the result
      return { success: false, error: pairingReachError(err, target.alias ?? '', target.host) };
    }

    let body: Record<string, unknown> = {};
    try { body = JSON.parse(res.body) as Record<string, unknown>; } catch { /* telemetry-exempt: the status still says what happened */ }
    if (res.status !== 200) {
      return { success: false, error: pairErrorMessage(res.status, body as { error?: string; message?: string }) };
    }

    // Believe nothing in the answer that doesn't check out against what we pinned.
    const fingerprint = typeof body.fingerprint === 'string' ? body.fingerprint.toLowerCase() : '';
    const publicKey = typeof body.publicKey === 'string' ? body.publicKey : '';
    if (!fingerprint || !publicKey || annexIdentity.computeFingerprint(publicKey) !== fingerprint
      || (target.expectedFingerprint && fingerprint !== target.expectedFingerprint.toLowerCase())) {
      return { success: false, error: "That computer's answer didn't match its identity. Nothing was saved." };
    }
    if (fingerprint === localIdentity.fingerprint.toLowerCase()) return { success: false, error: "That's this computer." };
    if (typeof body.tlsCertificateFingerprint === 'string'
      && !annexTls.sameCertificateFingerprint(body.tlsCertificateFingerprint, target.pinned.fingerprint)) {
      return { success: false, error: "That computer's answer didn't match its certificate. Nothing was saved." };
    }

    const alias = typeof body.alias === 'string' && body.alias ? body.alias : 'Clubhouse';
    const icon = typeof body.icon === 'string' && body.icon ? body.icon : 'computer';
    const color = typeof body.color === 'string' && body.color ? body.color : 'indigo';
    // As a member: the server's pairing into the network, never a stamp of this machine's own (#3107).
    const joined = body.network === 1 && annexSettings.networkEnabled(localSettings);
    // Again now: the removal may have arrived meanwhile. The other computer has saved this one by then.
    if (joined && membership.refusesNewMember(fingerprint)) {
      return { success: false, error: `This computer was removed from its network, so nothing was saved here. Remove this computer on ${alias}, choose Leave network here in Settings > Annex Network, then pair again.` };
    }
    const theirPairing = joined ? membership.readPairing(body.serverPairing) : undefined;
    // A removal of it here ended that one: this machine makes its new one, which it learns from this machine's view.
    const serverPairing = theirPairing && membership.pairingForJoiner(fingerprint, theirPairing);
    const myPairing = joined ? membership.readPairing(body.pairing) : undefined;
    // The address used, when it isn't one the link lists (an override, or pairing without a link),
    // is this machine's own route there: never shared with other members (#3608).
    const ownRoute = !(target.linkHosts ?? []).some((host) => host.toLowerCase() === target.host.toLowerCase());
    const stored = annexPeers.getPeer(fingerprint);
    // Saved routes carry over only to the same identity with the same pinned certificate: nothing in a
    // pairing answer proves a new certificate belongs to it, so a changed one holds them back instead.
    const certContinuity = !!stored?.tlsCertificateFingerprint
      && annexTls.sameCertificateFingerprint(stored.tlsCertificateFingerprint, target.pinned.fingerprint);
    annexPeers.addPeer(freshSavedPairing(annexPeers.withSavedRoutes(stored, {
      fingerprint,
      publicKey,
      alias,
      icon,
      color,
      pairedAt: serverPairing?.joinedAt ?? new Date().toISOString(),
      ...(serverPairing && { pairingId: serverPairing.id }),
      lastSeen: new Date().toISOString(),
      // We paired with them, so they're our satellite; as network members each controls the other.
      role: body.network === 1 && annexSettings.networkEnabled(localSettings) ? 'member' : 'satellite',
      ...(body.network === 1 && annexSettings.networkEnabled(localSettings) && { kind: 'desktop' as const, addedBy: localIdentity.fingerprint }),
      tlsCertificateFingerprint: target.pinned.fingerprint,
      tlsCertificatePem: target.pinned.certPem,
      knownHosts: rememberHost(target.linkHosts, target.host),
      hostPorts: {
        ...Object.fromEntries((target.linkHosts ?? []).map((host) => [host.toLowerCase(), target.linkPort ?? target.port])),
        [target.host.toLowerCase()]: target.port,
      },
      // An address of this machine's own never becomes the default port when the old one can stand.
      mainPort: target.linkPort ?? (ownRoute && certContinuity && stored?.mainPort ? stored.mainPort : target.port),
      ...(ownRoute && { privateHosts: [target.host.toLowerCase()] }),
      // The link's own endpoints came from the device itself: shared at the link's port, even if a host was also typed here.
      ...((target.linkHosts ?? []).some((host) => !isAnnexLoopback(host)) && {
        sharedEndpoints: Object.fromEntries((target.linkHosts ?? []).filter((host) => !isAnnexLoopback(host))
          .map((host) => [host.toLowerCase(), target.linkPort ?? target.port])),
      }),
    }, certContinuity)));

    probedCertificates.delete(fingerprint);
    // A new pairing starts new read lifetimes on this side too (#4129); earlier pending reads end.
    notePairingRenewed(fingerprint);
    if (myPairing) membership.adoptOwnPairing(myPairing);
    if (body.network === 1 && annexSettings.networkEnabled(localSettings)) membership.noteLocalJoin(fingerprint);
    client.connectPaired({ fingerprint, alias, icon, color, host: target.host, mainPort: target.port, pairingPort: target.pairingPort });

    appLog('core:annex-client', 'info', 'Paired with satellite', { meta: { fingerprint, alias } });
    return { success: true, alias, fingerprint };
  }

  return { probeService, pairWithService, pairWithLink, pairWithEndpoint, forgetProbed: () => probedCertificates.clear() };
}

/** A failure to reach a computer while pairing, as what happened and what to do. */
function pairingReachError(err: unknown, alias: string, host: string): string {
  return annexProblemText(describeAnnexProblem(classifyConnectionError(err), alias, { pairing: true, host }));
}

/** Plain messages for a satellite's pairing refusals that don't carry their own. */
function pairErrorMessage(status: number, body: { error?: string; message?: string }): string {
  if (typeof body.message === 'string' && body.message) return body.message;
  if (status === 404) return 'That computer needs a newer version of Clubhouse to pair. Update it, then pair again.';
  if (body.error === 'invalid_pin') return "That code doesn't match. Check the code on the other computer and try again.";
  if (body.error === 'rate_limited') return 'Too many attempts. Wait a moment and try again.';
  return body.error || `Pairing failed (HTTP ${status})`;
}

function pinnedJsonPost(host: string, port: number, urlPath: string, tlsOptions: tls.ConnectionOptions, data: unknown): Promise<{ status: number; body: string }> {
  return pinnedPost(host, port, urlPath, tlsOptions, JSON.stringify(data),
    { [ANNEX_CLIENT_HEADER]: serializeAnnexClientHeader(localAnnexClientInfo())! }, 10_000, 'Timed out pairing with that computer');
}
