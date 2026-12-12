import { describe, expect, it, vi } from 'vitest';
import { STRAY_POLL_MS, createStrayAudioCounter, type StrayAudioDeps } from './group-stray-audio';

/** A fake AudioContext: each stream's level is whatever the test sets; nothing is played. */
function fakeAudio() {
  const levels = new Map<MediaStream, number>();
  const sources: Array<{ stream: MediaStream; connected: boolean }> = [];
  let tick: (() => void) | null = null;
  const closed = vi.fn();
  const ctx = {
    createMediaStreamSource(stream: MediaStream) {
      const s = { stream, connected: false };
      sources.push(s);
      let analyserOf: { stream: MediaStream } | null = null;
      return {
        connect(node: unknown) { s.connected = true; analyserOf = node as { stream: MediaStream }; analyserOf.stream = stream; },
        disconnect() { s.connected = false; },
      };
    },
    createAnalyser() {
      const node = {
        fftSize: 0,
        stream: null as MediaStream | null,
        getFloatTimeDomainData(array: Float32Array) { array.fill(node.stream ? (levels.get(node.stream) ?? 0) : 0); },
      };
      return node;
    },
    close: closed,
  };
  const deps: StrayAudioDeps = {
    createContext: () => ctx,
    setInterval: (cb, ms) => { expect(ms).toBe(STRAY_POLL_MS); tick = cb; return 1; },
    clearInterval: () => { tick = null; },
  };
  return {
    deps, sources, closed,
    /** Set a stream's sample value (0.1 reads as level 0.4: speech; 0.005 as 0.02: quiet). */
    level: (stream: MediaStream, sample: number) => { levels.set(stream, sample); },
    poll: () => tick?.(),
    polling: () => tick !== null,
  };
}

const stream = (): MediaStream => ({}) as MediaStream;

describe('stray audio in a group call (#5640): counted, never played', () => {
  it('counts each burst from a leg that is not played, once per burst', () => {
    const a = fakeAudio();
    const counter = createStrayAudioCounter(a.deps);
    const nova = stream();
    counter.update('nova', nova, false);
    a.poll();
    expect(counter.drops()).toBe(0);
    a.level(nova, 0.1);
    a.poll();
    a.poll();
    expect(counter.drops()).toBe(1);
    a.level(nova, 0.005);
    a.poll();
    a.level(nova, 0.1);
    a.poll();
    expect(counter.drops()).toBe(2);
  });

  it('the played leg is never a drop', () => {
    const a = fakeAudio();
    const counter = createStrayAudioCounter(a.deps);
    const atlas = stream();
    counter.update('atlas', atlas, true);
    a.level(atlas, 0.1);
    a.poll();
    expect(counter.drops()).toBe(0);
    // The floor moves on while it is still talking: what arrives from then on is a drop.
    counter.update('atlas', atlas, false);
    a.poll();
    expect(counter.drops()).toBe(1);
  });

  it('a new stream for a leg replaces the old one; a removed leg is let go, and with none left nothing polls', () => {
    const a = fakeAudio();
    const counter = createStrayAudioCounter(a.deps);
    const first = stream();
    const second = stream();
    counter.update('nova', first, false);
    counter.update('nova', second, false);
    expect(a.sources.map((s) => s.connected)).toEqual([false, true]);
    counter.remove('nova');
    expect(a.sources.every((s) => !s.connected)).toBe(true);
    expect(a.polling()).toBe(false);
  });

  it('stop lets every leg go and closes the context; the count stays readable', () => {
    const a = fakeAudio();
    const counter = createStrayAudioCounter(a.deps);
    const nova = stream();
    counter.update('nova', nova, false);
    a.level(nova, 0.1);
    a.poll();
    counter.stop();
    expect(a.sources.every((s) => !s.connected)).toBe(true);
    expect(a.closed).toHaveBeenCalledTimes(1);
    expect(a.polling()).toBe(false);
    counter.update('nova', stream(), false);
    expect(a.sources).toHaveLength(1);
    expect(counter.drops()).toBe(1);
  });

  it('without WebAudio nothing is counted and nothing throws', () => {
    const counter = createStrayAudioCounter({ createContext: () => null, setInterval: () => 1, clearInterval: () => undefined });
    counter.update('nova', stream(), false);
    expect(counter.drops()).toBe(0);
    counter.stop();
  });
});
