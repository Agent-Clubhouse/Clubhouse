import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RESUME_DELAY_MS, createPollScheduler, type PollOutcome } from './poll-scheduler';

const PLAN = { idleMs: 600_000, burstMs: 30_000 };
let at: number[];
let outcomes: PollOutcome[];
let check: ReturnType<typeof vi.fn<(key: string, signal: AbortSignal) => Promise<PollOutcome>>>;

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
  at = []; outcomes = [];
  check = vi.fn(async () => { at.push(Date.now()); return outcomes.shift() ?? { activity: false }; });
});
afterEach(() => { vi.useRealTimers(); });

const gaps = (): number[] => at.slice(1).map((time, index) => time - at[index]);

describe('createPollScheduler', () => {
  it('drops to the busy interval on activity and eases back to the usual one', async () => {
    outcomes = [{ activity: false }, { activity: true }, { activity: true }];
    createPollScheduler(check).start('a', PLAN);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(gaps().slice(0, 10)).toEqual([600_000, 30_000, 30_000, 45_000, 67_500, 101_250, 151_875, 227_813, 341_720, 512_580]);
    expect(gaps()[10]).toBe(600_000);
  });

  it('waits at least as long as the service asks', async () => {
    outcomes = [{ activity: true, waitMs: 120_000 }];
    createPollScheduler(check).start('a', PLAN);
    await vi.advanceTimersByTimeAsync(119_999);
    expect(check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('never runs two checks of one entry at once', async () => {
    let finish!: (outcome: PollOutcome) => void;
    check.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const scheduler = createPollScheduler(check);
    scheduler.start('a', PLAN);
    await vi.advanceTimersByTimeAsync(PLAN.idleMs * 5);
    expect(check).toHaveBeenCalledTimes(1);
    finish({ activity: false });
    await vi.advanceTimersByTimeAsync(PLAN.idleMs);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('pauses while the computer sleeps and catches up with one check', async () => {
    const scheduler = createPollScheduler(check);
    outcomes = [{ activity: true }];
    scheduler.start('a', PLAN);
    await vi.advanceTimersByTimeAsync(0);
    scheduler.suspend();
    await vi.advanceTimersByTimeAsync(8 * 3_600_000);
    expect(check).toHaveBeenCalledTimes(1);
    scheduler.resume();
    scheduler.resume();
    await vi.advanceTimersByTimeAsync(RESUME_DELAY_MS);
    expect(check).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(PLAN.idleMs - 1);
    expect(check).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(3);
  });

  it('cuts a running check short on sleep and tries again after', async () => {
    check.mockImplementationOnce((_key, signal) => new Promise((resolve) => { signal.addEventListener('abort', () => resolve({ activity: true })); }));
    const scheduler = createPollScheduler(check);
    scheduler.start('a', PLAN);
    await vi.advanceTimersByTimeAsync(0);
    scheduler.suspend();
    await vi.advanceTimersByTimeAsync(PLAN.idleMs);
    expect(check).toHaveBeenCalledTimes(1);
    scheduler.resume();
    await vi.advanceTimersByTimeAsync(RESUME_DELAY_MS);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('holds an entry turned on during sleep until the computer wakes', async () => {
    const scheduler = createPollScheduler(check);
    scheduler.suspend();
    scheduler.start('a', PLAN);
    await vi.advanceTimersByTimeAsync(PLAN.idleMs);
    expect(check).not.toHaveBeenCalled();
    scheduler.resume();
    await vi.advanceTimersByTimeAsync(RESUME_DELAY_MS);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('stops one entry at once and leaves the others', async () => {
    let signal: AbortSignal | undefined;
    check.mockImplementation((key, given) => { if (key === 'a') signal = given; return new Promise(() => {}); });
    const scheduler = createPollScheduler(check);
    scheduler.start('a', PLAN); scheduler.start('b', PLAN);
    await vi.advanceTimersByTimeAsync(0);
    scheduler.stop('a');
    expect(signal?.aborted).toBe(true);
    expect([scheduler.isWatching('a'), scheduler.isWatching('b')]).toEqual([false, true]);
  });

  it('backs off after a failed check', async () => {
    check.mockImplementation(async () => { at.push(Date.now()); throw new Error('down'); });
    createPollScheduler(check).start('a', PLAN);
    await vi.advanceTimersByTimeAsync(PLAN.idleMs * 2);
    expect(gaps()).toEqual([PLAN.idleMs, PLAN.idleMs]);
  });
});
