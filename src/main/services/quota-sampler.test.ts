import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QuotaSampler, QUOTA_SAMPLE_INTERVAL_MS, type QuotaSamplerSession } from './quota-sampler';
import type { QuotaWindow } from '../../shared/helper-routing';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] }); vi.setSystemTime(1_800_000_000_000); });
afterEach(() => { vi.useRealTimers(); });

function fixture() {
  let sessions: QuotaSamplerSession[] = [];
  let readers = ['claude-code', 'codex-cli'];
  let notify: (() => void) | undefined;
  const off = vi.fn(() => { notify = undefined; });
  const readQuota = vi.fn(async (_provider: string): Promise<unknown> => undefined);
  const reportError = vi.fn();
  const sampler = new QuotaSampler({
    activeSessions: () => sessions,
    enabledReaders: () => readers,
    readQuota,
    onActivityChanged: (listener) => { notify = listener; return off; },
    reportError,
  });
  return { sampler, readQuota, reportError, off,
    activity: (next: QuotaSamplerSession[]) => { sessions = next; notify?.(); },
    readers: (next: string[]) => { readers = next; },
  };
}
const fixed: QuotaSamplerSession = { provider: 'claude-code', helper: false };

describe('activity-gated quota sampler', () => {
  it('has no probes or timers while idle, samples enabled readers while active, and removes its idle timer', async () => {
    const f = fixture();
    f.sampler.start();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10 * QUOTA_SAMPLE_INTERVAL_MS);
    expect(f.readQuota).not.toHaveBeenCalled();
    f.activity([fixed]);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.readQuota.mock.calls.map(([id]) => id)).toEqual(['claude-code', 'codex-cli']);
    await vi.advanceTimersByTimeAsync(QUOTA_SAMPLE_INTERVAL_MS - 1);
    expect(f.readQuota).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.readQuota).toHaveBeenCalledTimes(4);
    f.activity([]);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10 * QUOTA_SAMPLE_INTERVAL_MS);
    expect(f.readQuota).toHaveBeenCalledTimes(4);
    f.sampler.dispose();
    expect(f.off).toHaveBeenCalledOnce();
  });

  it('does not burst reads when activity toggles and honors enabled-reader changes', async () => {
    const f = fixture();
    f.sampler.start();
    f.readers(['codex-cli']); // The lifecycle adapter filters disabled and quotaKind=unknown providers.
    f.activity([fixed]);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.readQuota.mock.calls.map(([id]) => id)).toEqual(['codex-cli']);
    f.activity([]);
    f.activity([fixed]);
    f.activity([fixed]);
    await vi.advanceTimersByTimeAsync(QUOTA_SAMPLE_INTERVAL_MS - 1);
    expect(f.readQuota).toHaveBeenCalledOnce();
    f.readers([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.readQuota).toHaveBeenCalledOnce();
    f.sampler.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops admission during an in-flight read and never rearms after disposal', async () => {
    const f = fixture();
    let settle!: () => void;
    f.readQuota.mockImplementationOnce(() => new Promise<void>((resolve) => { settle = resolve; }));
    f.activity([fixed]);
    f.sampler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.readQuota).toHaveBeenCalledOnce();
    f.sampler.dispose();
    settle();
    await vi.advanceTimersByTimeAsync(3 * QUOTA_SAMPLE_INTERVAL_MS);
    expect(f.readQuota).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not admit the next provider after the last session goes idle during a slow read', async () => {
    const f = fixture();
    let settle!: () => void;
    f.readQuota.mockImplementationOnce(() => new Promise<void>((resolve) => { settle = resolve; }));
    f.activity([fixed]);
    f.sampler.start();
    await vi.advanceTimersByTimeAsync(0);
    f.activity([]);
    settle();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.readQuota).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    f.sampler.stop();
  });

  it('reports a failed reader and retries only on the next cadence through the normal cache/backoff reader', async () => {
    const f = fixture();
    const error = new Error('reader failed');
    f.readQuota.mockRejectedValueOnce(error);
    f.activity([fixed]);
    f.sampler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.reportError).toHaveBeenCalledWith(error);
    expect(f.readQuota).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(QUOTA_SAMPLE_INTERVAL_MS);
    expect(f.readQuota).toHaveBeenCalledTimes(4);
    f.sampler.stop();
  });

  it('captures completion-time fixed/helper counts and scopes Antigravity activity to the model pool', () => {
    const f = fixture();
    f.activity([fixed, { ...fixed, helper: true }]);
    const week: QuotaWindow = { name: 'week', usedPercent: 4, asOf: Date.now() };
    expect(f.sampler.activityFor('claude-code', week, [week])).toEqual({ fixedActive: 1, helperActive: 1 });
    f.activity([]);
    expect(f.sampler.activityFor('claude-code', week, [week])).toEqual({ fixedActive: 0, helperActive: 0 });
    const buckets: QuotaWindow[] = ['Gemini Models', 'Claude Models'].map((group) => ({ name: 'agy_bucket', group, window: 'weekly', bucket: 'Weekly limit', usedPercent: 4, asOf: Date.now() }));
    f.activity([{ provider: 'antigravity-cli', helper: false, model: 'gemini-3-pro' }, { provider: 'antigravity-cli', helper: true, model: 'claude-sonnet-4-5' }]);
    expect(f.sampler.activityFor('antigravity-cli', buckets[0], buckets)).toEqual({ fixedActive: 1, helperActive: 0 });
    expect(f.sampler.activityFor('antigravity-cli', buckets[1], buckets)).toEqual({ fixedActive: 0, helperActive: 1 });
    f.activity([{ provider: 'antigravity-cli', helper: false }]);
    expect(f.sampler.activityFor('antigravity-cli', buckets[0], buckets)).toBeUndefined();
  });
});
