/**
 * Paces terminal input that paired computers send over Annex (#3681).
 *
 * One pacer per socket (a direct /ws socket or a reverse subscription's virtual
 * client). Input within a byte budget is written at once, so typing and small
 * pastes behave as before. Beyond it, frames wait in arrival order and are
 * written whole as the budget refills; nothing is split, merged or reordered.
 * While too much is waiting the socket stops being read, so the sender slows
 * down instead of being refused, and reading resumes once the queue drains.
 * Only a sender that keeps going past the hard cap has frames refused.
 *
 * Each queued frame is handed to `write` when its turn comes, which makes every
 * check again just before writing, with no await in between. A closed pacer
 * drops what is waiting, clears its timer and never writes again.
 */

export interface PtyInputFrame {
  agentId: string;
  /** Text, or one character per byte when `binary`. */
  data: string;
  binary: boolean;
  /**
   * The terminal's process when the frame arrived (ptyManager.processIdentity).
   * Opaque here; the writer drops the frame if the terminal is a different
   * process by its turn.
   */
  identity?: string;
}

export interface PtyInputLimits {
  /** Bytes per second the budget refills. */
  rateBytesPerSec: number;
  /** Most the budget holds: what can be written at once after a quiet spell. */
  burstBytes: number;
  /** Reading stops once more than this is waiting. */
  highWaterBytes: number;
  /** Reading resumes once this much or less is waiting. */
  lowWaterBytes: number;
  /** A frame that would take the queue past this is refused. */
  capBytes: number;
}

export const PTY_INPUT_LIMITS: PtyInputLimits = {
  rateBytesPerSec: 1024 * 1024,
  burstBytes: 1024 * 1024,
  highWaterBytes: 1024 * 1024,
  lowWaterBytes: 256 * 1024,
  capBytes: 4 * 1024 * 1024,
};

/**
 * The longest reading can stay stopped: the queue never holds more than the
 * cap, and reading resumes at the low-water mark. Kept well under the
 * heartbeats that would end a quiet connection (the desktop's 10 s pong
 * timeout, and the 30 s server and control-link pings).
 */
export function longestPauseMs(limits: PtyInputLimits = PTY_INPUT_LIMITS): number {
  // Plus a little for timer rounding: each wait is rounded up to whole milliseconds.
  return Math.ceil(((limits.capBytes - limits.lowWaterBytes) / limits.rateBytesPerSec) * 1000) + 100;
}

export interface PtyInputPacerDeps {
  /** Check and write one frame now. Called synchronously at its turn; never after close. */
  write(frame: PtyInputFrame): void;
  /** Refuse a frame that doesn't fit under the cap. */
  refuse(frame: PtyInputFrame): void;
  /** Stop and resume reading the socket. */
  pause(): void;
  resume(): void;
  /** One episode of queued input is over. Sizes only, never content. */
  paced?(summary: { bytes: number; peakQueuedBytes: number; paused: boolean; refused: number }): void;
  now?(): number;
}

export interface PtyInputPacer {
  submit(frame: PtyInputFrame): void;
  /** Drop what is waiting, clear the timer and resume reading if it was stopped. */
  close(): void;
  readonly queuedBytes: number;
  readonly paused: boolean;
  readonly closed: boolean;
}

export const ptyInputBytes = (frame: PtyInputFrame): number =>
  Buffer.byteLength(frame.data, frame.binary ? 'latin1' : 'utf8');

export function createPtyInputPacer(deps: PtyInputPacerDeps, limits: PtyInputLimits = PTY_INPUT_LIMITS): PtyInputPacer {
  const now = deps.now ?? Date.now;
  const queue: Array<{ frame: PtyInputFrame; bytes: number }> = [];
  let tokens = limits.burstBytes;
  let refilledAt = now();
  let queuedBytes = 0;
  let paused = false;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let episode: { bytes: number; peakQueuedBytes: number; paused: boolean; refused: number } | null = null;

  const refill = () => {
    const at = now();
    tokens = Math.min(limits.burstBytes, tokens + ((at - refilledAt) * limits.rateBytesPerSec) / 1000);
    refilledAt = at;
  };

  const endEpisode = () => {
    if (episode && queue.length === 0) {
      const done = episode;
      episode = null;
      deps.paced?.(done);
    }
  };

  const schedule = () => {
    if (timer || closed || queue.length === 0) return;
    const wait = Math.max(1, Math.ceil(((queue[0].bytes - tokens) / limits.rateBytesPerSec) * 1000));
    timer = setTimeout(drain, wait);
  };

  function drain(): void {
    timer = null;
    if (closed) return;
    refill();
    while (queue.length > 0 && queue[0].bytes <= tokens) {
      const next = queue.shift()!;
      queuedBytes -= next.bytes;
      tokens -= next.bytes;
      deps.write(next.frame);
      // `write` may end the socket, which closes this pacer: nothing more is written.
      if (closed) return;
    }
    if (paused && queuedBytes <= limits.lowWaterBytes) {
      paused = false;
      deps.resume();
    }
    endEpisode();
    schedule();
  }

  return {
    submit(frame) {
      if (closed) return;
      const bytes = ptyInputBytes(frame);
      refill();
      if (queue.length === 0 && bytes <= tokens) {
        tokens -= bytes;
        deps.write(frame);
        return;
      }
      episode ??= { bytes: 0, peakQueuedBytes: 0, paused: false, refused: 0 };
      if (queuedBytes + bytes > limits.capBytes) {
        episode.refused += 1;
        deps.refuse(frame);
        endEpisode();
        return;
      }
      queue.push({ frame, bytes });
      queuedBytes += bytes;
      episode.bytes += bytes;
      episode.peakQueuedBytes = Math.max(episode.peakQueuedBytes, queuedBytes);
      if (!paused && queuedBytes > limits.highWaterBytes) {
        paused = true;
        episode.paused = true;
        deps.pause();
      }
      schedule();
    },
    close() {
      if (closed) return;
      closed = true;
      if (timer) clearTimeout(timer);
      timer = null;
      queue.length = 0;
      queuedBytes = 0;
      episode = null;
      if (paused) {
        paused = false;
        deps.resume();
      }
    },
    get queuedBytes() { return queuedBytes; },
    get paused() { return paused; },
    get closed() { return closed; },
  };
}
