/**
 * The name of another computer this one is paired with (#2766): its alias,
 * else the name its snapshot gives. Views show this name where they know it
 * and fall back to a generic "Other computer" when it's null.
 */
import { useAnnexClientStore, type SatelliteConnection } from '../stores/annexClientStore';

export function satelliteName(satellite: Pick<SatelliteConnection, 'alias' | 'snapshot'> | null | undefined): string | null {
  return satellite?.alias?.trim() || satellite?.snapshot?.machine?.name?.trim() || null;
}

/** The paired computer's name, or null when there's no id or no name for it. */
export function useSatelliteName(satelliteId: string | null | undefined): string | null {
  return useAnnexClientStore((s) => (satelliteId ? satelliteName(s.satellites.find((sat) => sat.id === satelliteId)) : null));
}
