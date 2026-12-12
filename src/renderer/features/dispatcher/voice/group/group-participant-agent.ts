/**
 * Which agent a group call participant's picture comes from (#5639): this
 * computer's Dispatcher for its own leg; for a paired computer's, that
 * computer's Dispatcher chat from this computer's snapshot of it, the same
 * agent (and cached icon) the sidebar shows for it. Null when this computer
 * has no snapshot of it: the initials show.
 */
import type { Agent, SatelliteConnection } from '../../../../../shared/types';
import { GROUP_LOCAL_HOST_ID, groupPeerMachine, type GroupParticipantView } from '../../../../../shared/voice-group';
import { remoteDispatcherChat } from '../../remoteDispatcherTarget';

type Peer = Pick<SatelliteConnection, 'id' | 'fingerprint' | 'snapshot'>;

export function groupParticipantAgent(
  p: Pick<GroupParticipantView, 'hostId' | 'primary'>,
  primaryAgent: Agent | null,
  satellites: readonly Peer[],
): Agent | null {
  if (p.primary || p.hostId === GROUP_LOCAL_HOST_ID) return primaryAgent;
  const machine = groupPeerMachine(p.hostId);
  return machine ? remoteDispatcherChat(machine, satellites) : null;
}
