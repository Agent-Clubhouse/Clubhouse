import { useEffect, useState } from 'react';
import { readAndFollow } from '../../hooks/useRead';
import type { DispatcherPresenceSnapshot } from '../../../shared/dispatcher-presence';

/**
 * The Dispatchers on this person's other computers (#3349), read-only.
 * Follows `dispatcher:presence-changed`; null until the first read lands.
 */
export function useDispatcherPresence(): DispatcherPresenceSnapshot | null {
  const [snapshot, setSnapshot] = useState<DispatcherPresenceSnapshot | null>(null);
  useEffect(() => readAndFollow(
    (heard) => window.clubhouse.dispatcher.onPresenceChanged(heard),
    () => window.clubhouse.dispatcher.getPresence(),
    setSnapshot,
    // Presence is informational: the section shows nothing until a broadcast arrives.
    () => setSnapshot({ remotes: [] }),
  ), []);
  return snapshot;
}
