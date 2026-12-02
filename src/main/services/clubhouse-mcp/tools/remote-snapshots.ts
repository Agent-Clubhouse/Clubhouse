/**
 * Other computers' rows for the Dispatcher's local lists (#4011, MCP-13), from the last snapshot each
 * computer sent (#3961). Every network computer is listed, reachable or not, with how old its data is.
 * Nothing here waits on the network, so a list answers at once.
 */
import { getSatellites } from '../../annex-client';
import * as annexPeers from '../../annex-peers';
import { isNetworkComputer } from '../../annex-agent-calls';

/**
 * How fresh another computer's rows are (MCP-10). Rows come from the last snapshot
 * that computer sent, which can be old once the link drops; say so, and say unknown
 * rather than guess when no receipt time was kept.
 */
export function remoteSnapshotFreshness(satellite: { state?: string; snapshotAt?: number; needsPairing?: boolean }, now = Date.now()) {
  const at = typeof satellite.snapshotAt === 'number' && Number.isFinite(satellite.snapshotAt) && satellite.snapshotAt <= now ? satellite.snapshotAt : null;
  const connection = ['connected', 'connecting', 'discovering', 'disconnected'].includes(satellite.state ?? '') ? satellite.state as string : 'unknown';
  return {
    connection,
    ...(satellite.needsPairing && { needs_pairing: true }),
    snapshot: {
      source: connection === 'connected' ? 'connected' : 'cached',
      as_of: at === null ? null : new Date(at).toISOString(),
      age_seconds: at === null ? null : Math.round((now - at) / 1000),
    },
  };
}

export interface CachedComputer {
  machine: { fingerprint: string; name: string };
  freshness: ReturnType<typeof remoteSnapshotFreshness>;
  /** Null when this computer has sent nothing yet: reported, never dropped. */
  data: ReturnType<typeof getSatellites>[number]['snapshot'];
}

/** Every other desktop in this Annex Network, with its last snapshot if any. */
export function cachedComputers(now = Date.now()): CachedComputer[] {
  const satellites = new Map(getSatellites().map((s) => [s.fingerprint.toLowerCase(), s]));
  return annexPeers.listPeers()
    .filter((peer) => isNetworkComputer(peer.fingerprint))
    .map((peer) => {
      const fingerprint = peer.fingerprint.toLowerCase();
      const satellite = satellites.get(fingerprint);
      return {
        machine: { fingerprint, name: satellite?.alias || peer.alias || fingerprint },
        freshness: remoteSnapshotFreshness(satellite ?? {}, now),
        data: satellite?.snapshot ?? null,
      };
    });
}
