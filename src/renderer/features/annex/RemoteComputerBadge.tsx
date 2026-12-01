import React from 'react';
import { useSatelliteName } from '../../hooks/useSatelliteName';

/**
 * The header label on a canvas widget showing another computer's project
 * (#2766): that computer's name, or "Other computer" without one. A long
 * name truncates, with the full name on hover.
 */
export function RemoteComputerBadge({ satelliteId, testId }: { satelliteId: string | null; testId?: string }) {
  const name = useSatelliteName(satelliteId);
  return (
    <span className="text-xs text-ctp-overlay1 truncate min-w-0 max-w-[40%]" title={name ?? undefined} data-testid={testId}>
      {name ?? 'Other computer'}
    </span>
  );
}
