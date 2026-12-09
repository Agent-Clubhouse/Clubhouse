/**
 * What a paired-device voice call says about requests waiting on the person
 * (#5207): the same app-written descriptions a desktop call gives its tap-only
 * requests, each once. It takes the consent arbiter's place in the bridge so
 * the lines are spoken the same way, but it is not an arbiter: it hears
 * nothing, asks for no yes and has no way to answer anything.
 */
import type { PersonAsk, VoiceDispatcherPort } from './dispatcher-port';

export class TapNotices {
  private readonly told = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private off: (() => void) | null;
  private pendingLine: string | null = null;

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

  /** The lines not yet said, once. Null when there are none. */
  takeLine(): string | null {
    if (!this.off) return null;
    if (this.pendingLine) {
      const line = this.pendingLine;
      this.pendingLine = null;
      return line;
    }
    const fresh = this.fresh();
    for (const ask of fresh) this.told.add(ask.key);
    return fresh.length ? fresh.map((ask) => ask.line).join(' ') : null;
  }

  /** What to say where the bridge would say "This needs you in Clubhouse". */
  needsYouLine(fallback: string): string {
    return this.takeLine() ?? this.waiting()[0]?.line ?? fallback;
  }

  /** The backend refused the line: keep it for the next turn. */
  deferLine(line: string): void { this.pendingLine = line; }

  pendingCount(): number {
    return (this.pendingLine ? 1 : 0) + this.fresh().length;
  }

  /** No words from the person are ever taken as an answer: they all go on to the Dispatcher. */
  takeAnsweredDelegation(): boolean { return false; }

  stop(): void {
    this.off?.();
    this.off = null;
    this.listeners.clear();
    this.pendingLine = null;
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
