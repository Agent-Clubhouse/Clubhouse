/** How a message reaches a chat agent: as a new turn, into the running one, or held for the next. */
import type { MessageDelivery } from '../../../shared/chat';

export interface DeliveryFacts {
  /** What the sender asked for. */
  requested: MessageDelivery | 'auto';
  /** The driver can add input to a running turn. */
  canSteer: boolean;
  /** The agent is mid-turn, or a held message is on its way to it. */
  running: boolean;
  /** A turn has started and not ended. */
  turnOpen: boolean;
  /** A message was accepted but its turn hasn't started, on a driver with nowhere to put a second one (#5940). */
  busyWithoutTurn: boolean;
  /** A held message waits here rather than with the driver. */
  queuedHere: boolean;
  queueEmpty: boolean;
  /** Kept across a Restart, while an earlier message still waits for its turn. */
  waitsForStart: boolean;
  /** Sending now could give the message to the wrong turn, or to a session nothing reads. */
  mustWait: boolean;
}

export function chooseDelivery(f: DeliveryFacts): MessageDelivery {
  if (f.mustWait) return 'queued';
  switch (f.requested) {
    case 'auto':
      if (f.busyWithoutTurn) return 'queued';
      if (!f.running) return 'prompt';
      return f.canSteer ? 'steer' : 'queued';
    case 'steer':
      if (f.busyWithoutTurn) return 'queued';
      if (!f.canSteer) return f.running ? 'queued' : 'prompt';
      if (f.running || f.turnOpen) return 'steer';
      return f.queueEmpty ? 'prompt' : 'queued';
    case 'prompt':
      if (!f.running) return 'prompt';
      return f.canSteer && !f.busyWithoutTurn ? 'steer' : 'queued';
    case 'queued':
      // Nothing is running to end and drain the queue (the turn ended first): send it now (#3102).
      // With messages still queued, a drain is coming (the turn just ended), so it waits its turn.
      return !f.running && f.queuedHere && f.queueEmpty && !f.busyWithoutTurn && !f.waitsForStart ? 'prompt' : 'queued';
  }
}
