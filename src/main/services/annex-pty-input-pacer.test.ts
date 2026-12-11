import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPtyInputPacer, longestPauseMs, ptyInputBytes, PTY_INPUT_LIMITS, type PtyInputFrame, type PtyInputLimits } from './annex-pty-input-pacer';

const KIB = 1024;
const MIB = 1024 * KIB;

function setup(limits: PtyInputLimits = PTY_INPUT_LIMITS, write?: (frame: PtyInputFrame) => void) {
  const written: PtyInputFrame[] = [];
  const deps = {
    write: vi.fn((frame: PtyInputFrame) => { written.push(frame); write?.(frame); }),
    refuse: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    paced: vi.fn(),
  };
  const pacer = createPtyInputPacer(deps, limits);
  return { pacer, deps, written, text: () => written.map((f) => f.data).join('') };
}

/** A paste as a sender sends it: frames of at most 64 KiB, each one distinct. */
function paste(totalBytes: number, agentId = 'a'): PtyInputFrame[] {
  const frames: PtyInputFrame[] = [];
  for (let at = 0, n = 0; at < totalBytes; at += 64 * KIB, n++) {
    const size = Math.min(64 * KIB, totalBytes - at);
    const mark = `<${n}>`;
    frames.push({ agentId, data: mark + 'x'.repeat(size - mark.length), binary: false });
  }
  return frames;
}

describe('createPtyInputPacer (#3681)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('writes typing and small pastes in the same tick, as before', () => {
    const { pacer, deps } = setup();
    for (const data of ['l', 's', '\r', 'y'.repeat(60 * KIB)]) pacer.submit({ agentId: 'a', data, binary: false });
    expect(deps.write).toHaveBeenCalledTimes(4);
    expect(pacer.queuedBytes).toBe(0);
    expect(deps.pause).not.toHaveBeenCalled();
    expect(deps.paced).not.toHaveBeenCalled();
  });

  it('delivers a 4 MiB paste byte for byte and in order, pausing reading and resuming it', () => {
    const { pacer, deps, text } = setup();
    const frames = paste(4 * MIB);
    for (const frame of frames) pacer.submit(frame);
    // The first 1 MiB goes at once; the rest waits and reading stops.
    expect(deps.write).toHaveBeenCalledTimes(16);
    expect(deps.pause).toHaveBeenCalledTimes(1);
    expect(deps.refuse).not.toHaveBeenCalled();

    vi.advanceTimersByTime(2_000);
    expect(deps.resume).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(deps.resume).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1_000);
    expect(text()).toBe(frames.map((f) => f.data).join(''));
    expect(pacer.queuedBytes).toBe(0);
    expect(deps.paced).toHaveBeenCalledWith({ bytes: 3 * MIB, peakQueuedBytes: 3 * MIB, paused: true, refused: 0 });
  });

  it('holds the rate: about one second of budget per MiB once the burst is spent', () => {
    const { pacer, deps } = setup();
    for (const frame of paste(3 * MIB)) pacer.submit(frame);
    const atStart = deps.write.mock.calls.length;
    vi.advanceTimersByTime(500);
    const halfSecond = deps.write.mock.calls.length - atStart;
    expect(halfSecond).toBeGreaterThanOrEqual(7);
    expect(halfSecond).toBeLessThanOrEqual(8);
  });

  it('keeps text, binary and other agents\' input in arrival order behind a paste', () => {
    const { pacer, written } = setup();
    for (const frame of paste(2 * MIB)) pacer.submit(frame);
    pacer.submit({ agentId: 'a', data: '\x1b[M \xe8\xff', binary: true });
    pacer.submit({ agentId: 'b', data: 'typed elsewhere', binary: false });
    pacer.submit({ agentId: 'a', data: '\r', binary: false });
    vi.advanceTimersByTime(5_000);
    expect(written.slice(-3)).toEqual([
      { agentId: 'a', data: '\x1b[M \xe8\xff', binary: true },
      { agentId: 'b', data: 'typed elsewhere', binary: false },
      { agentId: 'a', data: '\r', binary: false },
    ]);
  });

  it('refuses only what would pass the cap, from a sender that keeps going while paused', () => {
    const { pacer, deps } = setup();
    for (const frame of paste(6 * MIB)) pacer.submit(frame);
    // 1 MiB written, 4 MiB queued, the last 1 MiB refused frame by frame.
    expect(deps.write).toHaveBeenCalledTimes(16);
    expect(pacer.queuedBytes).toBe(4 * MIB);
    expect(deps.refuse).toHaveBeenCalledTimes(16);
    vi.advanceTimersByTime(5_000);
    expect(deps.write).toHaveBeenCalledTimes(80);
    expect(deps.paced).toHaveBeenCalledWith(expect.objectContaining({ refused: 16, paused: true }));
  });

  it('close drops the queue, clears its timer, resumes reading and never writes again', () => {
    const { pacer, deps } = setup();
    for (const frame of paste(3 * MIB)) pacer.submit(frame);
    expect(vi.getTimerCount()).toBe(1);
    pacer.close();
    expect(vi.getTimerCount()).toBe(0);
    expect(deps.resume).toHaveBeenCalledTimes(1);
    const before = deps.write.mock.calls.length;
    vi.advanceTimersByTime(10_000);
    pacer.submit({ agentId: 'a', data: 'late', binary: false });
    expect(deps.write).toHaveBeenCalledTimes(before);
    expect(pacer.closed).toBe(true);
  });

  it('stops at once when a write ends the socket: nothing after it is written, now or later', () => {
    let written = 0;
    const ref: { pacer?: ReturnType<typeof createPtyInputPacer> } = {};
    const { pacer, deps } = setup(PTY_INPUT_LIMITS, () => { if (++written === 20) ref.pacer!.close(); });
    ref.pacer = pacer;
    for (const frame of paste(3 * MIB)) pacer.submit(frame);
    vi.advanceTimersByTime(10_000);
    expect(deps.write).toHaveBeenCalledTimes(20);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('counts text as UTF-8 and binary as one byte per character', () => {
    expect(ptyInputBytes({ agentId: 'a', data: '☃é', binary: false })).toBe(5);
    expect(ptyInputBytes({ agentId: 'a', data: '\xe8\xff', binary: true })).toBe(2);
  });

  it('never stops reading longer than the heartbeats allow', () => {
    // Desktop controllers drop a connection after 10 s without a pong; the server and control links ping every 30 s.
    expect(longestPauseMs()).toBeLessThan(10_000 / 2);
    const { pacer, deps } = setup();
    for (const frame of paste(8 * MIB)) pacer.submit(frame);
    const pausedAt = Date.now();
    vi.advanceTimersByTime(longestPauseMs());
    expect(deps.resume).toHaveBeenCalledTimes(1);
    expect(Date.now() - pausedAt).toBeLessThanOrEqual(longestPauseMs());
  });
});
