/**
 * What a paired-device voice call says about requests waiting on the person
 * (#5207): the same app-written descriptions a desktop call gives its tap-only
 * requests, each once. It takes the consent arbiter's place in the bridge so
 * the lines are spoken the same way, but it is not an arbiter: it hears
 * nothing, asks for no yes and has no way to answer anything.
 *
 * A line longer than the backend carries is cut, so lines are handed out in
 * batches that fit, and a request counts as told only once the bridge reports
 * that text with its whole line was sent. The rest wait for the next turn.
 */
import { VOICE_ANSWER_MAX_CHARS } from './backend';
import type { PersonAsk, VoiceDispatcherPort } from './dispatcher-port';

/**
 * The requests whose whole line is in `text`. Two can be worded alike, so each
 * time a line appears counts for one of them.
 */
function carriedBy(text: string, asks: readonly PersonAsk[]): Set<string> {
  const found = new Set<string>();
  let rest = text;
  for (const ask of asks) {
    const at = rest.indexOf(ask.line);
    if (at < 0) continue;
    found.add(ask.key);
    rest = `${rest.slice(0, at)}\n${rest.slice(at + ask.line.length)}`;
  }
  return found;
}

export class TapNotices {
  private readonly told = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private off: (() => void) | null;

  constructor(private readonly port: Pick<VoiceDispatcherPort, 'listAsks' | 'onAsksChanged'>) {
    this.off = port.onAsksChanged(() => this.later());
    // What already waits when the call starts.
    this.later();
  }

  /** Told when there is something new to say. */
  onLine(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /**
   * As many lines not yet sent as fit in `room` characters, oldest first; null
   * when none do. `carried` is text already going out with them, whose lines
   * aren't repeated. Nothing counts as told until sent() hears of it.
   */
  takeLine(room: number = VOICE_ANSWER_MAX_CHARS, carried = ''): string | null {
    let batch = '';
    const going = carriedBy(carried, this.fresh());
    for (const ask of this.fresh()) {
      if (going.has(ask.key)) continue;
      const next = batch ? `${batch} ${ask.line}` : ask.line;
      if (next.length > room) break;
      batch = next;
    }
    return batch || null;
  }

  /** The backend took this text: the lines that arrived whole are told. */
  sent(text: string): void {
    for (const key of carriedBy(text.slice(0, VOICE_ANSWER_MAX_CHARS), this.fresh())) this.told.add(key);
  }

  /** What to say where the bridge would say "This needs you in Clubhouse". */
  needsYouLine(fallback: string, room: number = VOICE_ANSWER_MAX_CHARS, carried = ''): string {
    const batch = this.takeLine(room, carried);
    if (batch) return batch;
    const first = this.waiting()[0];
    // One already told is said again; one still waiting for room is not cut off here.
    return first && this.told.has(first.key) && first.line.length <= room ? first.line : fallback;
  }

  /** A refused line needs no keeping: what wasn't sent is still not told. */
  deferLine(_line: string): void {}

  pendingCount(): number {
    return this.fresh().length;
  }

  /** No words from the person are ever taken as an answer: they all go on to the Dispatcher. */
  takeAnsweredDelegation(): boolean { return false; }

  stop(): void {
    this.off?.();
    this.off = null;
    this.listeners.clear();
  }

  private waiting(): readonly PersonAsk[] {
    return this.off ? this.port.listAsks() ?? [] : [];
  }

  private fresh(): PersonAsk[] {
    return this.waiting().filter((ask) => !this.told.has(ask.key));
  }

  /** After the change's other listeners (the bridge's own), so a line it is about to speak can carry the notice. */
  private later(): void {
    queueMicrotask(() => {
      if (!this.off || this.fresh().length === 0) return;
      for (const listener of this.listeners) listener();
    });
  }
}
