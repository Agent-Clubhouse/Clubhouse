/**
 * What counts as real activity for a call's quiet end (VOICE_STANDBY_END_MINUTES
 * with none ends the call, on every backend). Provider standby is a separate,
 * extra quiet signal, kept by the usage meter.
 *
 * - Counts: the person's words (a transcript with non-empty text), a
 *   delegation, and the Dispatcher's words answering them.
 * - Doesn't count: a speech start alone (background noise fires it), blank
 *   transcripts, usage reports, mode changes, and the Dispatcher's unprompted
 *   words. So steady noise can't keep a call up.
 * - An answer opens on the person's words or a delegation, and closes at the
 *   next speech start unless a request is still out.
 */
import type { VoiceEvent } from './backend';

export class VoiceQuietActivity {
  /** The person said words or handed over a request since their last speech start: the Dispatcher's words answer it. */
  private replyOpen = false;

  constructor(
    /** Called on each piece of real activity: puts off the quiet end. */
    private readonly onActivity: () => void,
    /** Whether a delegated request still waits on its answer. */
    private readonly requestsOut: () => boolean = () => false,
  ) {}

  heard(event: VoiceEvent): void {
    if (event.type === 'transcript') {
      if (!event.delta.trim()) return;
      if (event.speaker === 'person') this.replyOpen = true;
      else if (!this.replyOpen) return;
      this.onActivity();
    } else if (event.type === 'delegation') {
      this.replyOpen = true;
      this.onActivity();
    } else if (event.type === 'speech_started' && !this.requestsOut()) {
      this.replyOpen = false;
    }
  }
}
