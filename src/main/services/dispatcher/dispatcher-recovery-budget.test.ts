import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTO_RESTART_LIMIT, AUTO_RESTART_WINDOW_MS, createRecoveryBudget, type RecoveryBudgetStore } from './dispatcher-recovery-budget';

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_800_000_000_000); });
afterEach(() => vi.useRealTimers());
function saved() {
  let disk: unknown;
  const store: RecoveryBudgetStore = { read: () => disk, write: vi.fn(async (next) => { disk = structuredClone(next); }) };
  return { store, reload: () => createRecoveryBudget(store) };
}
describe('saved automatic restart limit', () => {
  it('saves each reservation before returning and stops after two attempts across relaunches', async () => {
    const f = saved();
    for (let i = 0; i < AUTO_RESTART_LIMIT; i++) expect(await f.reload().reserve()).toBe(true);
    const relaunched = f.reload();
    expect(await relaunched.reserve()).toBe(false);
    expect(f.reload().blocked()).toBe(true);
    vi.setSystemTime(Date.now() + AUTO_RESTART_WINDOW_MS * 2);
    expect(await f.reload().reserve()).toBe(false);
    await relaunched.reset(); expect(await f.reload().reserve()).toBe(true);
  });
  it('counts only the last hour until the limit is exhausted', async () => {
    const f = saved(); expect(await f.reload().reserve()).toBe(true);
    vi.setSystemTime(Date.now() + AUTO_RESTART_WINDOW_MS + 1);
    expect(await f.reload().reserve()).toBe(true); expect(await f.reload().reserve()).toBe(true);
    expect(await f.reload().reserve()).toBe(false);
  });
  it('does not reset unreadable or corrupt history and never restarts if saving fails', async () => {
    const corrupt = createRecoveryBudget({ read: () => ({ attempts: 'bad' }), write: vi.fn(async () => {}) });
    expect(await corrupt.reserve()).toBe(false);
    const failed = createRecoveryBudget({ read: () => undefined, write: async () => { throw new Error('Disk unavailable'); } });
    expect(await failed.reserve()).toBe(false); expect(failed.blocked()).toBe(true);
  });
  it('serializes concurrent reservations so they cannot spend the same slot', async () => {
    const f = saved(), budget = f.reload();
    expect(await Promise.all([budget.reserve(), budget.reserve(), budget.reserve()])).toEqual([true, true, false]);
  });
  it('refunds a single declined reservation without unblocking an already exhausted budget', async () => {
    const f = saved(), budget = f.reload();
    const t1 = Date.now();
    expect(await budget.reserve(t1)).toBe(true);
    const t2 = t1 + 1_000;
    expect(await budget.reserve(t2)).toBe(true);
    await budget.release(t2);
    // Only t1 remains spent, so one more attempt succeeds across reload.
    expect(await f.reload().reserve(t2 + 1_000)).toBe(true);
    // Third attempt exhausts and latches blocked; release must not unlatch it.
    expect(await f.reload().reserve(t2 + 2_000)).toBe(false);
    const blocked = f.reload();
    await blocked.release(t1);
    expect(blocked.blocked()).toBe(true);
  });
});
