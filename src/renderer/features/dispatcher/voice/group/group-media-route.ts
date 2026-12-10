/**
 * How the renderer routes a group call's audio (#5189), from main's snapshot.
 *
 * - The microphone goes to every participant main says hears it (hearsMic):
 *   every live one, whoever is addressed. Nothing is sent where main doesn't
 *   say so. Keeping one Dispatcher's voice from the speakers out of the other's
 *   input relies on the microphone's echo cancellation.
 * - Only the audible participant is played. A voice the floor did not grant
 *   is never heard, even if its backend talks anyway.
 * - A muted participant is listen-only: it still hears the person, and is
 *   never played.
 * - A connecting, paused, departed or ended participant gets neither.
 *
 * addressedId says who answers next; it routes no audio.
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
    const onCall = active && (p.status === 'listening' || p.status === 'waiting' || p.status === 'speaking' || p.status === 'muted');
    routes[p.id] = {
      sendMic: active && p.hearsMic === true && !personMuted,
      play: onCall && p.status !== 'muted' && snapshot.audibleId === p.id,
    };
  }
  return routes;
}
