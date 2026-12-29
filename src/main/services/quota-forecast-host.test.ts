import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PEER_FORECAST_FAILURE_BACKOFF_MS, PEER_FORECAST_MAX_AGE_MS, PEER_FORECAST_MAX_RESPONSE_BYTES, PEER_FORECAST_RATE_LIMIT, PEER_FORECAST_REFRESH_MS } from '../../shared/helper-quota-pacing';
import type { QuotaView } from '../../shared/helper-routing';
import type { QuotaHistorySampleV2 } from '../../shared/quota-pace';

const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;
const LOCAL_MACHINE = Array(32).fill('aa').join(':');
const PEER_MACHINE = Array(32).fill('bb').join(':');

const state = vi.hoisted(() => ({
  sharedPools: {} as Record<string, string[]>,
  devices: [] as Array<{ fingerprint: string; role: string; kind: string }>,
  reachable: new Set<string>(),
  agreed: new Set<string>(),
  post: vi.fn(),
  quota: new Map<string, QuotaView>(),
  history: new Map<string, Record<string, QuotaHistorySampleV2[]>>(),
  plan: new Map<string, { plan: string }>(),
  registrations: new Map<string, { orchestrator: string; runtime: string; projectPath: string; model?: string | null }>(),
  runtimes: new Map<string, { isRunning(): boolean; getSessionControlEvents?: () => unknown[] }>(),
  known: new Map<string, { parentAgentId?: string; controllerHelper?: boolean }>(),
  configs: new Map<string, { parentAgentId?: string; orchestrator?: string; model?: string }>(),
}));

vi.mock('./annex-identity', () => ({ getOrCreateIdentity: () => ({ fingerprint: LOCAL_MACHINE }) }));
vi.mock('./annex-settings', () => ({
  getSharedQuotaPools: () => state.sharedPools,
  sharedQuotaPeersForProvider: (provider: string) =>
    Object.keys(state.sharedPools).filter((m) => state.sharedPools[m].includes(provider)).sort(),
}));
vi.mock('./annex-devices', () => ({ listDevices: () => state.devices }));
vi.mock('./annex-client', () => ({
  canReachMachine: (m: string) => state.reachable.has(m),
  postToMachine: (...args: unknown[]) => state.post(...args),
}));
vi.mock('./annex-control', () => ({
  peerAgreedFeature: (m: string, feature: string) => feature === 'quota-forecasts' && state.agreed.has(m),
}));
vi.mock('./agent-registry', () => ({
  agentRegistry: { getAllRegistrations: () => state.registrations },
}));
vi.mock('./headless-manager', () => ({ isHeadless: () => false }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: (id: string) => state.runtimes.get(id) }));
vi.mock('./agent-config', () => ({ peekCachedDurableConfig: (_p: string, id: string) => state.configs.get(id) ?? null }));
vi.mock('./app-event-sources', () => ({ knownAgent: (id: string) => state.known.get(id) }));
vi.mock('./provider-quota', () => ({
  peekProviderQuota: (provider: string) => state.quota.get(provider) ?? { state: 'unknown', source: 'none', asOf: null },
  peekQuotaCalibrationPlan: (provider: string) => state.plan.get(provider),
}));
vi.mock('./quota-history', () => ({
  quotaHistoryV2: (provider: string) => state.history.get(provider) ?? {},
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import {
  _resetQuotaForecastHostForTesting,
  localActivePoolCounts,
  readCachedPeerForecastsForProvider,
  receiveQuotaForecastProbe,
  refreshSharedPeerForecasts,
  sampleLocalQuotaForecast,
} from './quota-forecast-host';

describe('quota-forecast-host (#5935 Phase 2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetQuotaForecastHostForTesting();
    state.sharedPools = {};
    state.devices = [{ fingerprint: PEER_MACHINE, role: 'member', kind: 'desktop' }];
    state.reachable = new Set([PEER_MACHINE]);
    state.agreed = new Set([PEER_MACHINE]);
    state.quota.clear();
    state.history.clear();
    state.plan.clear();
    state.registrations.clear();
    state.runtimes.clear();
    state.known.clear();
    state.configs.clear();

    const resetsAt = new Date(NOW + 48 * HOUR).toISOString();
    const fiveResetsAt = new Date(NOW + 4 * HOUR).toISOString();
    state.quota.set('claude-code', {
      state: 'known',
      source: 'cli_query',
      asOf: new Date(NOW - 30_000).toISOString(),
      weekly: { usedPercent: 30, resetsAt },
      fiveHour: { usedPercent: 25, resetsAt: fiveResetsAt },
    });
    state.plan.set('claude-code', { plan: 'pro' });
    const resetMs = Date.parse(resetsAt);
    state.history.set('claude-code', {
      weekly: [
        { at: NOW - 3 * HOUR, usedPercent: 27, resetsAt: resetMs, activity: { fixedActive: 1, helperActive: 0 } },
        { at: NOW - 2 * HOUR, usedPercent: 28, resetsAt: resetMs, activity: { fixedActive: 1, helperActive: 0 } },
        { at: NOW - 1 * HOUR, usedPercent: 29, resetsAt: resetMs, activity: { fixedActive: 1, helperActive: 0 } },
        { at: NOW, usedPercent: 30, resetsAt: resetMs, activity: { fixedActive: 1, helperActive: 0 } },
      ],
    });
    state.registrations.set('orch-1', { orchestrator: 'claude-code', runtime: 'chat', projectPath: '/proj' });
    state.runtimes.set('orch-1', { isRunning: () => true });
    state.registrations.set('help-1', { orchestrator: 'claude-code', runtime: 'chat', projectPath: '/proj' });
    state.runtimes.set('help-1', { isRunning: () => true });
    state.known.set('help-1', { parentAgentId: 'orch-1' });
  });

  it('samples local burn forecast strictly from memory with zero Copilot/unknown entries', () => {
    const snap = sampleLocalQuotaForecast(NOW);
    expect(snap.version).toBe(1);
    expect(snap.machine).toBe(LOCAL_MACHINE);
    expect(snap.pools).toHaveLength(1);
    expect(snap.pools[0]).toMatchObject({
      provider: 'claude-code',
      pool: 'default',
      calibrationPlan: 'pro',
      windowKey: 'weekly',
      usedBp: 3000,
      activeFixedCount: 1,
      activeHelperCount: 1,
      fixedRateBpPerHr: 100,
      confidence: 'qualified',
      fiveHour: { usedBp: 2500 },
    });
    expect(Buffer.byteLength(JSON.stringify(snap), 'utf8')).toBeLessThanOrEqual(PEER_FORECAST_MAX_RESPONSE_BYTES);
  });

  it('enforces empty request body, feature negotiation, and 30 req/min per-peer rate limit on inbound probes', async () => {
    await expect(receiveQuotaForecastProbe(PEER_MACHINE, { extra: true }, NOW)).rejects.toThrow('Invalid quota forecast request');
    await expect(receiveQuotaForecastProbe(PEER_MACHINE, [], NOW)).rejects.toThrow('Invalid quota forecast request');

    state.agreed.clear();
    await expect(receiveQuotaForecastProbe(PEER_MACHINE, {}, NOW)).rejects.toThrow('not negotiated');

    state.agreed.add(PEER_MACHINE);
    const first = await receiveQuotaForecastProbe(PEER_MACHINE, {}, NOW);
    expect(first.machine).toBe(LOCAL_MACHINE);

    // Exhaust the remaining 29 calls in the 60s window (1 already consumed by feature-check + 1 succeeded = 2)
    _resetQuotaForecastHostForTesting();
    for (let i = 0; i < PEER_FORECAST_RATE_LIMIT.calls; i++) {
      await receiveQuotaForecastProbe(PEER_MACHINE, {}, NOW + i);
    }
    await expect(receiveQuotaForecastProbe(PEER_MACHINE, {}, NOW + 1000)).rejects.toThrow('rate limit');
  });

  it('performs zero network requests when sharedQuotaPools is empty (default off)', async () => {
    await refreshSharedPeerForecasts(NOW);
    expect(state.post).not.toHaveBeenCalled();
    expect(readCachedPeerForecastsForProvider('claude-code', NOW)).toEqual([]);
  });

  it('refreshes opted-in peers over POST /api/v1/network/quota-forecast with 32 KiB bound and degrades on offline/stale/unnegotiated', async () => {
    state.sharedPools = { [PEER_MACHINE]: ['claude-code'] };
    const peerSnap = {
      version: 1,
      machine: PEER_MACHINE,
      generatedAtMs: NOW - 10_000,
      pools: [{
        provider: 'claude-code',
        pool: 'default',
        calibrationPlan: 'pro',
        windowKey: 'weekly',
        asOfMs: NOW - 10_000,
        usedBp: 3200,
        resetsAtMs: NOW + 48 * HOUR,
        activeFixedCount: 1,
        activeHelperCount: 2,
        fixedRateBpPerHr: 90,
        helperRateBpPerHr: 150,
      }],
    };
    state.post.mockResolvedValue({ status: 200, body: peerSnap });

    await refreshSharedPeerForecasts(NOW);
    expect(state.post).toHaveBeenCalledWith(PEER_MACHINE, '/api/v1/network/quota-forecast', {}, {
      maxResponseBytes: PEER_FORECAST_MAX_RESPONSE_BYTES,
    });
    expect(readCachedPeerForecastsForProvider('claude-code', NOW)).toEqual([
      { machine: PEER_MACHINE, status: 'fresh', snapshot: peerSnap },
    ]);

    // Within 5m cadence -> cached without extra network call
    await refreshSharedPeerForecasts(NOW + 60_000);
    expect(state.post).toHaveBeenCalledTimes(1);

    // Older than 15m -> discarded as stale
    expect(readCachedPeerForecastsForProvider('claude-code', NOW + PEER_FORECAST_MAX_AGE_MS + 1_000)).toEqual([
      { machine: PEER_MACHINE, status: 'stale' },
    ]);

    // Unnegotiated peer -> unsupported
    state.agreed.clear();
    expect(readCachedPeerForecastsForProvider('claude-code', NOW)).toEqual([
      { machine: PEER_MACHINE, status: 'unsupported' },
    ]);

    // Offline peer -> offline
    state.agreed.add(PEER_MACHINE);
    state.reachable.clear();
    expect(readCachedPeerForecastsForProvider('claude-code', NOW)).toEqual([
      { machine: PEER_MACHINE, status: 'offline' },
    ]);
  });

  it('rejects a peer response whose machine fingerprint does not match the probed peer and applies failure backoff', async () => {
    state.sharedPools = { [PEER_MACHINE]: ['claude-code'] };
    state.post.mockResolvedValue({
      status: 200,
      body: { version: 1, machine: LOCAL_MACHINE, generatedAtMs: NOW, pools: [] },
    });
    await refreshSharedPeerForecasts(NOW);
    expect(state.post).toHaveBeenCalledTimes(1);
    expect(readCachedPeerForecastsForProvider('claude-code', NOW)).toEqual([
      { machine: PEER_MACHINE, status: 'stale' },
    ]);

    // Within failure backoff window (60s), repeated refreshes do not re-probe the failing peer.
    await refreshSharedPeerForecasts(NOW + PEER_FORECAST_FAILURE_BACKOFF_MS - 1_000);
    expect(state.post).toHaveBeenCalledTimes(1);

    // Once backoff expires, peer is retried cleanly.
    state.post.mockResolvedValueOnce({
      status: 200,
      body: { version: 1, machine: PEER_MACHINE, generatedAtMs: NOW + PEER_FORECAST_FAILURE_BACKOFF_MS, pools: [] },
    });
    await refreshSharedPeerForecasts(NOW + PEER_FORECAST_FAILURE_BACKOFF_MS);
    expect(state.post).toHaveBeenCalledTimes(2);
    expect(readCachedPeerForecastsForProvider('claude-code', NOW + PEER_FORECAST_FAILURE_BACKOFF_MS)[0].status).toBe('fresh');
  });

  it('coalesces hanging peer refreshes via single-flight while synchronous cache reads return partial/stale immediately', async () => {
    state.sharedPools = { [PEER_MACHINE]: ['claude-code'] };
    let resolveProbe!: (value: unknown) => void;
    state.post.mockImplementation(() => new Promise((resolve) => { resolveProbe = resolve; }));

    const p1 = refreshSharedPeerForecasts(NOW);
    const p2 = refreshSharedPeerForecasts(NOW + 500);
    // Synchronous cache lookup returns immediately without awaiting the hanging peer.
    expect(readCachedPeerForecastsForProvider('claude-code', NOW)).toEqual([
      { machine: PEER_MACHINE, status: 'stale' },
    ]);
    expect(state.post).toHaveBeenCalledTimes(1);

    resolveProbe({ status: 503, body: { error: 'quota_forecast_unavailable' } });
    await Promise.all([p1, p2]);

    // 503 failure also activates bounded failure backoff.
    await refreshSharedPeerForecasts(NOW + 10_000);
    expect(state.post).toHaveBeenCalledTimes(1);
  });

  it('records failure backoff and success cache timestamps at completion time rather than invocation start time', async () => {
    state.sharedPools = { [PEER_MACHINE]: ['claude-code'] };
    let clock = NOW;
    let rejectProbe!: (err: unknown) => void;
    state.post.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectProbe = reject; }));

    // Probe starts at t=0 and fails after a 30s timeout (t=30_000).
    const pending = refreshSharedPeerForecasts(() => clock);
    clock = NOW + 30_000;
    rejectProbe(new Error('timeout'));
    await pending;
    expect(state.post).toHaveBeenCalledTimes(1);

    // At t=89_999 (59,999ms after failure completion), backoff must still suppress retry.
    clock = NOW + 30_000 + PEER_FORECAST_FAILURE_BACKOFF_MS - 1;
    await refreshSharedPeerForecasts(() => clock);
    expect(state.post).toHaveBeenCalledTimes(1);

    // At t=90_000 (full 60,000ms after failure completion), retry is allowed; delayed success records completion time.
    let resolveProbe!: (value: unknown) => void;
    state.post.mockImplementationOnce(() => new Promise((resolve) => { resolveProbe = resolve; }));
    clock = NOW + 30_000 + PEER_FORECAST_FAILURE_BACKOFF_MS;
    const retry = refreshSharedPeerForecasts(() => clock);
    clock = NOW + 35_000 + PEER_FORECAST_FAILURE_BACKOFF_MS;
    resolveProbe({
      status: 200,
      body: { version: 1, machine: PEER_MACHINE, generatedAtMs: clock, pools: [] },
    });
    await retry;
    expect(state.post).toHaveBeenCalledTimes(2);

    // Still within 5m refresh cadence measured from completion time (t=95_000).
    clock = NOW + 35_000 + PEER_FORECAST_FAILURE_BACKOFF_MS + PEER_FORECAST_REFRESH_MS - 1;
    await refreshSharedPeerForecasts(() => clock);
    expect(state.post).toHaveBeenCalledTimes(2);
  });

  it('isolates known-model Antigravity agents per pool while conservatively counting unknown-model running agents', () => {
    state.registrations.clear();
    state.runtimes.clear();
    state.known.clear();
    state.configs.clear();

    const resetsAt = new Date(NOW + 48 * HOUR).toISOString();
    const agyQuota: QuotaView = {
      state: 'known',
      source: 'cli_query',
      asOf: new Date(NOW).toISOString(),
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly', window: 'weekly', usedPercent: 10, resetsAt, models: ['gemini-3-pro'] },
        { group: 'Claude and GPT models', bucket: 'Weekly', window: 'weekly', usedPercent: 20, resetsAt, models: ['claude-sonnet-4-6'] },
      ],
    };

    // 1. Known Gemini helper (via reg.model) -> counts ONLY in Gemini Models
    state.registrations.set('h-gemini', { orchestrator: 'antigravity-cli', runtime: 'chat', projectPath: '/proj', model: 'gemini-3-pro' });
    state.runtimes.set('h-gemini', { isRunning: () => true });
    state.known.set('h-gemini', { parentAgentId: 'orch-1' });

    // 2. Known Claude helper (via reg.model) -> counts ONLY in Claude and GPT models
    state.registrations.set('h-claude', { orchestrator: 'antigravity-cli', runtime: 'chat', projectPath: '/proj', model: 'claude-sonnet-4-6' });
    state.runtimes.set('h-claude', { isRunning: () => true });
    state.known.set('h-claude', { parentAgentId: 'orch-1' });

    expect(localActivePoolCounts('antigravity-cli', 'Gemini Models', agyQuota)).toEqual({ fixedActive: 0, helperActive: 1 });
    expect(localActivePoolCounts('antigravity-cli', 'Claude and GPT models', agyQuota)).toEqual({ fixedActive: 0, helperActive: 1 });

    // 3. Unknown-model PTY helper (no model, no control events) + unknown-model fixed agent (reg.model: null despite stale config.model)
    state.registrations.set('h-unknown-pty', { orchestrator: 'antigravity-cli', runtime: 'pty', projectPath: '/proj' });
    state.runtimes.set('h-unknown-pty', { isRunning: () => true });
    state.known.set('h-unknown-pty', { parentAgentId: 'orch-1' });

    state.registrations.set('fixed-null', { orchestrator: 'antigravity-cli', runtime: 'chat', projectPath: '/proj', model: null });
    state.runtimes.set('fixed-null', { isRunning: () => true });
    state.configs.set('fixed-null', { orchestrator: 'antigravity-cli', model: 'claude-sonnet-4-6' });

    // Both pools conservatively include the unknown-model helper and fixed agent (never dropping to 0 / idle),
    // and fixed-null does NOT wrongly fall back to stale config.model 'claude-sonnet-4-6'.
    expect(localActivePoolCounts('antigravity-cli', 'Gemini Models', agyQuota)).toEqual({ fixedActive: 1, helperActive: 2 });
    expect(localActivePoolCounts('antigravity-cli', 'Claude and GPT models', agyQuota)).toEqual({ fixedActive: 1, helperActive: 2 });
  });
});
