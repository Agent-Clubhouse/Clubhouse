import { describe, it, expect, vi } from 'vitest';
import { playReadyChime, readyChimeEnabled, setReadyChimeEnabled } from './ready-chime';

function memory(initial: Record<string, string> = {}) {
  const data = { ...initial };
  return { getItem: (k: string) => data[k] ?? null, setItem: (k: string, v: string) => { data[k] = v; } };
}

describe('the ready chime preference', () => {
  it('is on until the person turns it off, and remembers the choice', () => {
    const storage = memory();
    expect(readyChimeEnabled({ storage })).toBe(true);
    setReadyChimeEnabled(false, { storage });
    expect(readyChimeEnabled({ storage })).toBe(false);
    setReadyChimeEnabled(true, { storage });
    expect(readyChimeEnabled({ storage })).toBe(true);
  });

  it('reads as on, and never throws, when storage is missing or broken', () => {
    expect(readyChimeEnabled({ storage: null })).toBe(true);
    const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
    expect(readyChimeEnabled({ storage: broken })).toBe(true);
    expect(() => setReadyChimeEnabled(false, { storage: broken })).not.toThrow();
  });
});

describe('playing the chime', () => {
  it('plays two quiet notes and closes its context', () => {
    vi.useFakeTimers();
    const oscillators: Array<{ start: ReturnType<typeof vi.fn>; frequency: { value: number } }> = [];
    const close = vi.fn(async () => undefined);
    const node = () => ({ connect: (n: unknown) => n });
    const context = {
      currentTime: 0,
      destination: {},
      close,
      createOscillator: () => { const o = { ...node(), type: '', frequency: { value: 0 }, start: vi.fn(), stop: vi.fn() }; oscillators.push(o); return o; },
      createGain: () => ({ ...node(), gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() } }),
    };
    playReadyChime({ createContext: () => context as unknown as AudioContext });
    expect(oscillators.map((o) => o.frequency.value)).toEqual([660, 880]);
    vi.advanceTimersByTime(1000);
    expect(close).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('never throws when audio is unavailable', () => {
    expect(() => playReadyChime({ createContext: () => { throw new Error('no audio'); } })).not.toThrow();
  });
});
