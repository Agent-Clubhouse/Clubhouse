/**
 * Finds other computers running Clubhouse on the local network (Bonjour). Each
 * announcement is only a hint of where a computer is: who it is comes from asking
 * it, and a pinned certificate decides whether a paired one is let in.
 */
import type Bonjour from 'bonjour-service';
import type { Browser, Service as RemoteService } from 'bonjour-service';
import type { AnnexPeer } from '../../shared/types';
import * as annexIdentity from './annex-identity';
import { createBonjour, stopMdnsPart } from './annex-mdns';
import { annexNetworkProfile } from './annex-network-profile';
import * as annexPeers from './annex-peers';
import { rankAddresses } from './annex-reach';
import { plainGet } from './annex-request';
import * as annexSettings from './annex-settings';
import { recordDiscover } from '../telemetry/annex-telemetry';
import { appLog } from './log-service';
import { logFailure } from './log-failure';
import { pendingCall } from './timing';

const MDNS_RESTART_DELAY_MS = 30_000;

/** Where an announcement says a computer is. */
export interface ServiceAddress {
  host: string;
  mainPort: number;
  pairingPort: number;
}

interface RemoteIdentity {
  fingerprint: string;
  alias: string;
  icon: string;
  color: string;
  publicKey: string;
}

/** Discovered but unpaired services visible on the LAN. */
export interface DiscoveredService extends RemoteIdentity, ServiceAddress {}

export interface DiscoveryHost {
  /** A computer this one is paired with, and connects to, was announced. */
  paired(peer: AnnexPeer, address: ServiceAddress): void;
  /** The unpaired ones changed. */
  changed(): void;
}

function discoveryAllowed(): boolean {
  return annexNetworkProfile(process.env, annexSettings.getSettings().loopbackOnly).advertise;
}

export class AnnexDiscovery {
  private readonly unpaired = new Map<string, DiscoveredService>();
  private bonjour: InstanceType<typeof Bonjour> | null = null;
  private browser: Browser | null = null;
  private running: AbortController | null = null;
  /** Replaces a discovery socket that couldn't start, after a pause. */
  private readonly restart = pendingCall(() => {
    if (!this.browser) return; // stopped meanwhile
    this.stop();
    this.start();
  });

  constructor(private readonly host: DiscoveryHost) {}

  list(): DiscoveredService[] {
    return [...this.unpaired.values()];
  }

  readonly get = (fingerprint: string): DiscoveredService | undefined => this.unpaired.get(fingerprint);

  /** It's paired now, so it's no longer one to pair with. */
  drop(fingerprint: string): void {
    if (this.unpaired.delete(fingerprint)) this.host.changed();
  }

  /** Forgets them all, without saying so. */
  clear(): void {
    this.unpaired.clear();
  }

  start(): void {
    if (this.browser || !discoveryAllowed()) return;

    const { signal } = this.running = new AbortController();
    try {
      // Socket errors are logged, never thrown (#1921).
      this.bonjour = createBonjour('discover', ({ fatal }) => {
        if (fatal) this.restart.start(MDNS_RESTART_DELAY_MS);
      });
      this.browser = this.bonjour.find({ type: 'clubhouse-annex' }, (service) => this.announced(service, signal));
      appLog('core:annex-client', 'info', 'Bonjour discovery started');
    } catch (err) {
      // telemetry-exempt: logged as an error by logFailure.
      logFailure('core:annex-client', 'Failed to start Bonjour discovery', err, {}, 'error');
    }
  }

  stop(): void {
    const { browser, bonjour } = this;
    this.running?.abort();
    this.running = null;
    this.restart.clear();
    this.browser = null;
    this.bonjour = null;
    if (browser) stopMdnsPart('core:annex-client', 'Failed to stop Bonjour browser', () => browser.stop());
    if (bonjour) stopMdnsPart('core:annex-client', 'Failed to destroy Bonjour instance', () => bonjour.destroy());
  }

  private async announced(service: RemoteService, signal: AbortSignal): Promise<void> {
    if (signal.aborted || !discoveryAllowed()) return;
    const identity = await identifyService(service, signal);
    if (!identity || signal.aborted || !discoveryAllowed()) return;

    const { fingerprint } = identity;
    if (annexIdentity.getIdentity()?.fingerprint === fingerprint) return; // this computer itself
    const mainPort = service.port || 0;
    const { pairingPort } = service.txt || {};
    const address: ServiceAddress = { host: serviceHost(service), mainPort, pairingPort: pairingPort ? parseInt(pairingPort, 10) : mainPort };

    // Only computers paired as satellites are connected to, not controllers.
    const peer = annexPeers.getPeer(fingerprint);
    if (peer && (annexPeers.controlledFromHere(peer) || !peer.role)) {
      this.drop(fingerprint);
      this.host.paired(peer, address);
      return;
    }

    const known = this.unpaired.get(fingerprint);
    if (!known) {
      this.unpaired.set(fingerprint, { ...identity, ...address });
      this.host.changed();
      appLog('core:annex-client', 'info', 'Discovered unpaired service', {
        meta: { fingerprint, alias: identity.alias, host: address.host, port: mainPort },
      });
    } else if (address.host !== known.host || mainPort !== known.mainPort) {
      Object.assign(known, address);
      this.host.changed();
    }
  }
}

/**
 * The best address a Bonjour announcement gave (#3058): a routable IPv4 address
 * first, then IPv6 (unique-local, then global), never loopback or link-local.
 * Falls back to the sender's address, then the announced name.
 */
function serviceHost(service: RemoteService): string {
  return rankAddresses(service.addresses ?? [])[0] || service.referer?.address || service.host || '';
}

async function identifyService(service: RemoteService, signal: AbortSignal): Promise<RemoteIdentity | null> {
  const discoverStartMs = Date.now();
  const txt = service.txt || {};
  // Prefer resolved IP addresses over hostname — on Linux os.hostname() returns a
  // bare name (e.g. "desk") that macOS cannot resolve, while .local hostnames from
  // macOS work fine.  The addresses array and referer.address are always IPs.
  const host = serviceHost(service);
  if (!host) return null;

  // V2 services have a pairingPort in TXT
  const pPort = txt.pairingPort ? parseInt(txt.pairingPort, 10) : service.port;
  // A port from the network: anything outside 1-65535 can't be dialed.
  if (!Number.isInteger(pPort) || pPort < 1 || pPort > 65_535) return null;

  try {
    const res = await plainGet(host, pPort, '/api/v1/identity', signal, 10_000, 'timeout');
    if (res.status !== 200) {
      appLog('core:annex-client', 'warn', 'Identity request failed', { meta: { host, port: pPort, status: res.status } });
      recordDiscover(discoverStartMs, host, 'identity_unreachable');
      return null;
    }
    const identity = JSON.parse(res.body);
    if (!identity.fingerprint) {
      appLog('core:annex-client', 'warn', 'Identity response missing fingerprint', { meta: { host, port: pPort } });
      recordDiscover(discoverStartMs, host, 'identity_invalid');
      return null;
    }
    recordDiscover(discoverStartMs, host);
    return {
      fingerprint: identity.fingerprint,
      alias: identity.alias || 'Unknown',
      icon: identity.icon || 'computer',
      color: identity.color || 'indigo',
      publicKey: identity.publicKey || '',
    };
  } catch (err) {
    // telemetry-exempt: logged by logFailure and recorded by recordDiscover; a stopped discovery is not a failure.
    if (signal.aborted) return null; // discovery was stopped, not an unreachable device
    logFailure('core:annex-client', 'Identity request error', err, { host, port: pPort });
    recordDiscover(discoverStartMs, host, err instanceof SyntaxError ? 'identity_invalid' : 'identity_unreachable');
    return null;
  }
}
