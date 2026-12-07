import { beforeEach, describe, expect, it, vi } from 'vitest';

const W = vi.hoisted(() => ({ quota: {} as Record<string, unknown>, samples: {} as Record<string, unknown> }));
vi.mock('./helper-routing', () => ({
  readHelperRouting: async () => ({ providers: { 'codex-cli': { autoEligible: true, quota: W.quota } } }),
  updateHelperPresets: vi.fn(),
  HelperRoutingError: class extends Error {},
}));
vi.mock('./quota-history', () => ({ quotaHistory: () => W.samples, recordQuotaHistory: vi.fn() }));

import { mobileHelperRouting } from './mobile-helper-routing';
import { providerQuotaProjections } from './usage-summary';

const HOUR = 3_600_000;

describe('mobileHelperRouting projections (#5044)', () => {
  const now = Date.now();
  const resetsAt = now + 3 * HOUR;
  const rising = [[now - HOUR, 10, resetsAt], [now - HOUR / 2, 20, resetsAt], [now, 30, resetsAt]];
  const window = { usedPercent: 30, resetsAt: new Date(resetsAt).toISOString() };

  beforeEach(() => {
    W.samples = { weekly: rising, fiveHour: rising };
    W.quota = { state: 'known', source: 'cli_query', asOf: new Date(now).toISOString(), weekly: window, fiveHour: window };
  });

  it('sends none for a window whose reset is only a local cooldown, whose reset it also hides', async () => {
    W.quota = { ...W.quota, weekly: { ...window, syntheticReset: true } };
    const entry = (await mobileHelperRouting({})).providers['codex-cli'];
    expect(entry.quota.weekly?.resetsAt).toBeNull();
    expect(Object.keys(entry.projections ?? {})).toEqual(['fiveHour']);
  });

  it('otherwise sends what the usage page computes for the same reading', async () => {
    const entry = (await mobileHelperRouting({})).providers['codex-cli'];
    const desktop = providerQuotaProjections('codex-cli', entry.quota);
    expect(Object.keys(desktop)).toEqual(['weekly', 'fiveHour']);
    expect(entry.projections).toEqual(desktop);
  });

  it('leaves the field out with no readings kept', async () => {
    W.samples = {};
    expect((await mobileHelperRouting({})).providers['codex-cli']).not.toHaveProperty('projections');
  });
});
