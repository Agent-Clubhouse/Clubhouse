/**
 * How the renderer routes a group call's audio (#5189), from main's snapshot.
 *
 * - The microphone goes to every participant on the call, whoever is
 *   addressed. Keeping one Dispatcher's voice from the speakers out of the
 *   other's input relies on the microphone's echo cancellation.
 * - Only the audible participant is played. A voice the floor did not grant
 *   is never heard, even if its backend talks anyway.
 * - A paused, departed, ended or muted participant gets neither.
 *
 * The call applies this to each leg's sender track (enabled) and audio
 * element (muted). Pure, so it is tested without WebRTC.
 */
import type { GroupSnapshot } from './group-contract';

export interface GroupLegRoute {
  sendMic: boolean;
  play: boolean;
}

export function groupMediaRoutes(snapshot: GroupSnapshot, personMuted: boolean): Record<string, GroupLegRoute> {
  const routes: Record<string, GroupLegRoute> = {};
  const active = snapshot.state === 'active';
  for (const p of snapshot.participants) {
    const reachable = active && (p.status === 'listening' || p.status === 'waiting' || p.status === 'speaking');
    routes[p.id] = {
      sendMic: reachable && !personMuted,
      play: reachable && snapshot.audibleId === p.id,
    };
  }
  return routes;
}
