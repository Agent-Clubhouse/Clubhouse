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

  it('keeps the wait the service asked for through a sleep', async () => {
    outcomes = [{ activity: false, waitMs: 120_000 }];
    const scheduler = createPollScheduler(check);
    scheduler.start('a', PLAN);
    await vi.advanceTimersByTimeAsync(10_000);
    scheduler.suspend();
    scheduler.resume();
    await vi.advanceTimersByTimeAsync(109_999);
    expect(check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(at).toEqual([0, 120_000]);
  });

  it('does not keep a wait that was over before the sleep', async () => {
    outcomes = [{ activity: false, waitMs: 20_000 }];
    const scheduler = createPollScheduler(check);
    scheduler.start('a', PLAN);
    await vi.advanceTimersByTimeAsync(PLAN.idleMs);
    expect(check).toHaveBeenCalledTimes(2);
    // Only the moment the network needs is left.
    scheduler.suspend();
    scheduler.resume();
    await vi.advanceTimersByTimeAsync(RESUME_DELAY_MS);
    expect(check).toHaveBeenCalledTimes(3);
  });

  it('leaves nothing behind after stopAll, and starts awake again', async () => {
    let finish!: (outcome: PollOutcome) => void;
    check.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const scheduler = createPollScheduler(check);
    scheduler.start('a', PLAN); scheduler.start('b', PLAN);
    await vi.advanceTimersByTimeAsync(0);
    scheduler.suspend();
    scheduler.stopAll();
    finish({ activity: true });
    scheduler.resume();
    scheduler.bump('a');
    await vi.advanceTimersByTimeAsync(PLAN.idleMs * 2);
    expect(vi.getTimerCount()).toBe(0);
    expect(check).toHaveBeenCalledTimes(2);
    scheduler.suspend();
    scheduler.stopAll();
    scheduler.start('a', PLAN);
    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledTimes(3);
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

describe('bump', () => {
  /** A scheduler whose first check is done, waiting out the usual interval. */
  async function quiet() {
    const scheduler = createPollScheduler(check);
    scheduler.start('a', PLAN);
    await vi.advanceTimersByTimeAsync(0);
    return scheduler;
  }

  it('brings a quiet entry to the busy interval and eases back to the usual one', async () => {
    const scheduler = await quiet();
    await vi.advanceTimersByTimeAsync(100_000);
    scheduler.bump('a');
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(gaps().slice(0, 10)).toEqual([130_000, 45_000, 67_500, 101_250, 151_875, 227_813, 341_720, 512_580, 600_000, 600_000]);
  });

  it('is not put off by one bump after another', async () => {
    const scheduler = await quiet();
    for (let turn = 0; turn < 12; turn++) {
      scheduler.bump('a');
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(at.slice(0, 4)).toEqual([0, 30_000, 60_000, 90_000]);
  });

  it('keeps the busy interval after a quiet check that was already running', async () => {
    let finish!: (outcome: PollOutcome) => void;
    check.mockImplementationOnce(() => { at.push(Date.now()); return new Promise((resolve) => { finish = resolve; }); });
    const scheduler = await quiet();
    scheduler.bump('a');
    finish({ activity: false });
    await vi.advanceTimersByTimeAsync(PLAN.burstMs + PLAN.burstMs * 1.5);
    // Only that one check is excused from backing off.
    expect(gaps()).toEqual([30_000, 45_000]);
  });

  it.each([['back', -3_600_000], ['forward', 3_600_000]])('is not moved by the computer’s clock being set %s', async (_way, shift) => {
    const scheduler = await quiet();
    vi.setSystemTime(Date.now() + shift);
    scheduler.bump('a');
    await vi.advanceTimersByTimeAsync(PLAN.burstMs - 1);
    expect(check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('brings a check forward when the clock it was given steps back and no wait was asked for', async () => {
    let clock = 10_000_000;
    const scheduler = createPollScheduler(check, () => clock);
    scheduler.start('a', PLAN);
    await vi.advanceTimersByTimeAsync(0);
    clock -= 3_600_000;
    scheduler.bump('a');
    await vi.advanceTimersByTimeAsync(PLAN.burstMs);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('keeps the wait the service asked for when the clock is set back', async () => {
    outcomes = [{ activity: false, waitMs: 120_000 }];
    const scheduler = await quiet();
    vi.setSystemTime(Date.now() - 3_600_000);
    scheduler.bump('a');
    await vi.advanceTimersByTimeAsync(119_999);
    expect(check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('waits as long as the service asked, from when it asked', async () => {
    outcomes = [{ activity: false, waitMs: 120_000 }];
    const scheduler = await quiet();
    await vi.advanceTimersByTimeAsync(20_000);
    scheduler.bump('a');
    await vi.advanceTimersByTimeAsync(99_999);
    expect(check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(at).toEqual([0, 120_000]);
  });

  it('keeps the wait a running check is answered with', async () => {
    let finish!: (outcome: PollOutcome) => void;
    check.mockImplementationOnce(() => { at.push(Date.now()); return new Promise((resolve) => { finish = resolve; }); });
    const scheduler = await quiet();
    scheduler.bump('a');
    finish({ activity: false, waitMs: 120_000 });
    await vi.advanceTimersByTimeAsync(119_999);
    expect(check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('starts nothing while the computer sleeps', async () => {
    const scheduler = await quiet();
    scheduler.suspend();
    scheduler.bump('a');
    await vi.advanceTimersByTimeAsync(PLAN.idleMs);
    expect(check).toHaveBeenCalledTimes(1);
    scheduler.resume();
    await vi.advanceTimersByTimeAsync(RESUME_DELAY_MS);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('does nothing for an entry that is not watched', async () => {
    const scheduler = await quiet();
    scheduler.stop('a');
    scheduler.bump('a');
    scheduler.bump('b');
    await vi.advanceTimersByTimeAsync(PLAN.idleMs);
    expect(check).toHaveBeenCalledTimes(1);
    expect(scheduler.isWatching('b')).toBe(false);
  });
});
