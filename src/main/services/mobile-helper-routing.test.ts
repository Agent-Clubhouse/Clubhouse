import { beforeEach, describe, expect, it, vi } from 'vitest';

const W = vi.hoisted(() => ({ quota: {} as Record<string, unknown>, pools: undefined as unknown[] | undefined, samples: {} as Record<string, unknown>, windows: [] as unknown[] }));
vi.mock('../orchestrators', async (importOriginal) => ({
  ...await importOriginal<typeof import('../orchestrators')>(),
  getProvider: (id: string) => ({ id, readPlanQuota: async () => ({ kind: 'windows', windows: W.windows }) }),
}));
vi.mock('./helper-routing', () => ({
  readHelperRouting: async () => ({ providers: { 'codex-cli': { autoEligible: true, quota: W.quota, ...(W.pools && { pools: W.pools }) } } }),
  updateHelperPresets: vi.fn(),
  HelperRoutingError: class extends Error {},
}));
vi.mock('./quota-history', () => ({ quotaHistory: () => W.samples, recordQuotaHistory: vi.fn() }));

import { publishChatEvent } from './agent-runtime/chat-event-bus';
import { agentRegistry } from './agent-registry';
import { AUTO_COOLDOWN_QUOTA_MS } from './helper-auto-policy';
import { mobileHelperRouting } from './mobile-helper-routing';
import { _resetProviderQuotaForTesting, peekProviderQuota, readProviderQuota, watchSessionQuota } from './provider-quota';
import { providerQuotaProjections } from './usage-summary';

const HOUR = 3_600_000;

describe('mobileHelperRouting projections (#5044)', () => {
  const now = Date.now();
  const resetsAt = now + 3 * HOUR;
  const rising = [[now - HOUR, 10, resetsAt], [now - HOUR / 2, 20, resetsAt], [now, 30, resetsAt]];
  const window = { usedPercent: 30, resetsAt: new Date(resetsAt).toISOString() };

  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    _resetProviderQuotaForTesting();
    W.pools = undefined;
    W.samples = { weekly: rising, fiveHour: rising };
    W.quota = { state: 'known', source: 'cli_query', asOf: new Date(now).toISOString(), weekly: window, fiveHour: window };
  });

  it('sends none for a window whose reset is only a local cooldown, whose reset it also hides', async () => {
    // Legacy cache fixture: runtime failures no longer create synthetic windows locally.
    const estimate = now + AUTO_COOLDOWN_QUOTA_MS;
    W.windows = [{ name: 'week', usedPercent: 30, resetsAt: estimate, syntheticReset: true, asOf: now }, { name: '5h', usedPercent: 12, resetsAt, asOf: now }];
    await readProviderQuota('codex-cli');
    // A session then says the window is open without naming a reset: the estimate stays, with no reached limit to stop a projection.
    vi.spyOn(agentRegistry, 'get').mockReturnValue({ orchestrator: 'codex-cli' } as ReturnType<typeof agentRegistry.get>);
    const unwatch = watchSessionQuota();
    publishChatEvent({ type: 'usage', agentId: 'a1', data: { scope: 'session', limits: [{ window: 'week', utilization: 0.3, status: 'ok' }] } } as Parameters<typeof publishChatEvent>[0]);
    unwatch();
    // History kept since the cooldown carries the estimate too.
    W.samples = { weekly: rising.map(([at, used]) => [at, used, estimate]), fiveHour: rising };
    const view = peekProviderQuota('codex-cli');
    W.quota = { ...view };
    expect(view.weekly).toEqual({ usedPercent: 30, resetsAt: new Date(estimate).toISOString() });
    expect(Object.keys(providerQuotaProjections('codex-cli', view))).toEqual(['weekly', 'fiveHour']);

    const entry = (await mobileHelperRouting({})).providers['codex-cli'];
    expect(entry.quota.weekly?.resetsAt).toBeNull();
    expect(entry.quota.fiveHour?.resetsAt).toBe(new Date(resetsAt).toISOString());
    expect(Object.keys(entry.projections ?? {})).toEqual(['fiveHour']);
  });

  it('hides a local cooldown reset inside a pool as well (#5689)', async () => {
    // Compatibility fixture for a synthetic window produced by older versions.
    const estimate = new Date(now + AUTO_COOLDOWN_QUOTA_MS).toISOString();
    W.windows = [{ name: 'week', usedPercent: 30, resetsAt: Date.parse(estimate), syntheticReset: true, asOf: now }];
    await readProviderQuota('codex-cli');
    const view = peekProviderQuota('codex-cli');
    expect(view.weekly?.resetsAt).toBe(estimate);
    const real = { ...view, weekly: { usedPercent: 30, resetsAt: new Date(resetsAt).toISOString() } };
    W.pools = [{ id: 'Pool A', quota: view }, { id: 'Pool B', quota: real }];

    const entry = (await mobileHelperRouting({})).providers['codex-cli'];
    const pools = 'pools' in entry ? entry.pools : undefined;
    expect(pools?.map((pool) => pool.id)).toEqual(['Pool A', 'Pool B']);
    expect(pools?.[0].quota.weekly?.resetsAt).toBeNull();
    expect(pools?.[1].quota.weekly?.resetsAt).toBe(new Date(resetsAt).toISOString());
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
