/** Saying on the local network that this computer can be reached, and where. */
import type Bonjour from 'bonjour-service';
import type { Service } from 'bonjour-service';
import * as os from 'os';
import { createBonjour, markMdnsStopped, markMdnsUp, stopMdnsPart } from './annex-mdns';
import { pairingHosts } from './annex-pairing-url';
import { withReachableAs } from './annex-reach';
import * as annexSettings from './annex-settings';
import { annexStatusChanged } from './annex-status-signal';
import { appLog } from './log-service';
import { pendingCall } from './timing';
import { errorText } from '../../shared/error-text';

export let pairingPort = 0;
export function setPairingPort(port: number): void { pairingPort = port; }
let bonjour: InstanceType<typeof Bonjour> | null = null;
export let bonjourService: Service | null = null;
/** Publishes the advertisement again (after a dead mDNS socket, or on wake); set while the server runs. */
let republishBonjour: (() => void) | null = null;
export function setRepublishBonjour(publish: (() => void) | null): void { republishBonjour = publish; }
export const republishLater = pendingCall(() => republishBonjour?.());
/** How long to wait before replacing an mDNS socket that couldn't start. */
const MDNS_RESTART_DELAY_MS = 30_000;
export let serverPort = 0; // Main TLS port
export function setServerPort(port: number): void { serverPort = port; }
export let boundHost = ''; // networkProfile.host while running
export function setBoundHost(host: string): void { boundHost = host; }

/**
 * The hosts this machine gives out (pairing link and phone routes): its own
 * addresses, then the name the person says it's also reachable as, such as its
 * tailnet name (#3058). A server bound to one address is only reachable there.
 */
export function advertisedHosts(): string[] {
  return withReachableAs(pairingHosts(os.networkInterfaces(), boundHost), boundHost, annexSettings.getSettings().reachableAs);
}

/** Advertises this machine over mDNS, in place of whatever was advertised before; `published` runs once it is up. */
export function advertise(fingerprint: string, published: () => void): void {
  try {
    appLog('core:annex', 'info', 'Creating Bonjour instance for mDNS advertisement...');
    unpublishBonjour();
    // Socket errors are logged, never thrown (#1921). One that can't start is replaced after a pause.
    bonjour = createBonjour('advertise', ({ fatal }) => {
      if (fatal && republishBonjour) republishLater.start(MDNS_RESTART_DELAY_MS);
    });
    const settings = annexSettings.getSettings();
    const serviceConfig = {
      name: settings.deviceName,
      type: 'clubhouse-annex',
      port: serverPort,
      txt: {
        v: '2',
        pairingPort: String(pairingPort),
        fingerprint,
      },
    };
    appLog('core:annex', 'info', 'Publishing mDNS service', {
      meta: { name: serviceConfig.name, type: serviceConfig.type, port: serviceConfig.port, pairingPort },
    });
    bonjourService = bonjour.publish(serviceConfig);

    if (bonjourService) {
      bonjourService.on('error', (err: Error) => {
        appLog('core:annex', 'error', 'Bonjour service error after publish', {
          meta: { error: err.message, stack: err.stack },
        });
      });
      bonjourService.on('up', () => {
        markMdnsUp('advertise');
        appLog('core:annex', 'info', 'Bonjour service confirmed UP by mDNS stack');
      });
    }

    appLog('core:annex', 'info', 'mDNS service published (v2)', {
      meta: { name: settings.deviceName, mainPort: serverPort, pairingPort, fingerprint },
    });

    published();
  } catch (err) {
    // telemetry-exempt: the failure is logged as an error and the status change is announced.
    appLog('core:annex', 'error', 'Failed to publish mDNS', {
      meta: { error: errorText(err), stack: err instanceof Error ? err.stack : undefined },
    });
    annexStatusChanged();
  }
}

export function unpublishBonjour(): void {
  markMdnsStopped('advertise');
  if (bonjourService) {
    stopMdnsPart('core:annex', 'Failed to stop Bonjour service', () => bonjourService.stop?.());
    bonjourService = null;
  }
  if (bonjour) {
    stopMdnsPart('core:annex', 'Failed to destroy Bonjour instance', () => bonjour.destroy());
    bonjour = null;
  }
}

/**
 * Publishes the mDNS advertisement again, for example after the machine wakes or
 * changes network. Does nothing while the server isn't running or advertising.
 */
export function republishAdvertisement(): void {
  republishLater.clear();
  republishBonjour?.();
}
