import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseCodexRateLimits } from '../orchestrators/quota-probes';
import { CodexChatEventMapper } from '../orchestrators/adapters/codex-chat-events';
import type { ServerNotification } from '../orchestrators/adapters/codex-protocol';
import type { ChatEvent } from '../../shared/chat';
import type { AutoBudgetSetting } from '../../shared/helper-auto-budget';
import { antigravityAutoQuota, quotaPools, type PlanQuotaReading, type QuotaView } from '../../shared/helper-routing';
import { mixedPoolSummary } from './provider-quota-summary';
import { QUOTA_ALERT_TAG, type QuotaStallAlert } from '../../shared/quota-stall-alert';
import type { SatelliteConnection } from './annex-client';
import type { AppEvent } from './app-event-bus';
import type { DispatcherDeliveryRequest } from './clubhouse-mcp/tools/dispatcher-delivery';
import {
  DEFAULT_PROVIDER_NEAR_LIMIT_PERCENT,
  _resetQuotaStallMonitorForTesting,
  _setQuotaStallMonitorDepsForTesting,
  flushQuotaStallAlerts,
  formatProviderNearLimitNotification,
  observeRemoteProviderQuotas,
  startQuotaStallMonitor,
  type LocalDurableAgentInfo,
} from './quota-stall-monitor';
import {
  QUOTA_FAILURE_BACKOFF_MS,
  _resetProviderQuotaForTesting,
  forceProviderQuota,
  isProviderCoolingDownNow,
  isSyntheticQuotaReset,
  maskSyntheticQuotaView,
  onProviderQuotaSignal,
  peekProviderQuota,
  readProviderQuota,
  watchSessionQuota,
  type ProviderQuotaSignal,
} from './provider-quota';

const H = vi.hoisted(() => ({
  providers: new Map<string, { readPlanQuota?: () => Promise<PlanQuotaReading> }>(),
  registrations: new Map<string, { projectPath: string; orchestrator: string; runtime: string; model?: string | null }>(),
  configs: new Map<string, { id: string; name: string; orchestrator?: string; model?: string }>(),
  sessionEvents: new Map<string, ChatEvent[]>(),
  chatListener: null as ((event: ChatEvent) => void) | null,
}));

vi.mock('../orchestrators', () => ({
  getProvider: (id: string) => H.providers.get(id),
}));
vi.mock('./agent-registry', () => ({
  agentRegistry: {
    get: (id: string) => H.registrations.get(id),
    getAllRegistrations: () => new Map(H.registrations),
  },
}));
vi.mock('./agent-config', async (importOriginal) => ({
  ...await importOriginal<typeof import('./agent-config')>(),
  peekCachedDurableConfig: (_projectPath: string, id: string) => H.configs.get(id),
}));
vi.mock('./agent-runtime', async (importOriginal) => ({
  ...await importOriginal<typeof import('./agent-runtime')>(),
  getAgentRuntime: (id: string) => (H.sessionEvents.has(id) ? { getSessionControlEvents: () => H.sessionEvents.get(id) } : undefined),
}));
vi.mock('./agent-runtime/chat-event-bus', () => ({
  onChatEvent: (listener: (event: ChatEvent) => void) => {
    H.chatListener = listener;
    return () => { if (H.chatListener === listener) H.chatListener = null; };
  },
}));
vi.mock('../telemetry/feature-events', () => ({
  helperAutoCooldown: vi.fn(),
  helperQuotaRead: vi.fn(),
}));
vi.mock('../telemetry/helper-usage', () => ({
  recordQuotaSample: vi.fn(),
}));
vi.mock('./quota-history', () => ({
  recordQuotaHistory: vi.fn(),
}));
vi.mock('./log-service', () => ({
  appLog: vi.fn(),
}));
vi.mock('./notification-service', () => ({
  getSettings: () => ({ enabled: true, playSound: true }),
  sendNotification: vi.fn(),
}));
vi.mock('./orchestration-settings', () => ({
  getAutoBudgetSetting: () => undefined,
}));

const BASE_NOW = Date.parse('2026-12-05T18:00:00.000Z');
const IN_2H_MS = BASE_NOW + 2 * 60 * 60_000;
const IN_2H_ISO = new Date(IN_2H_MS).toISOString();
const IN_7D_MS = BASE_NOW + 7 * 24 * 60 * 60_000;
const IN_7D_ISO = new Date(IN_7D_MS).toISOString();

function createHarness(overrides: Parameters<typeof _setQuotaStallMonitorDepsForTesting>[0] = {}) {
  let now = BASE_NOW;
  let agents: LocalDurableAgentInfo[] = [];
  const quotas = new Map<string, QuotaView>();
  const syntheticResets = new Map<string, number>();
  const signalListeners = new Set<(signal: ProviderQuotaSignal) => void>();
  const appListeners = new Set<(event: AppEvent) => void>();
  const remoteReadListeners = new Set<(machine: string, providers: Record<string, unknown>) => void>();
  const satellites = new Map<string, SatelliteConnection>();
  const publishedAlerts: QuotaStallAlert[] = [];
  const delivered: DispatcherDeliveryRequest[] = [];
  let dispatcherEnabled = true;
  let dispatcherId: string | null = 'disp-local';
  const noteBg = vi.fn();
  const clearBg = vi.fn();
  let autoBudgetSetting: AutoBudgetSetting | undefined;
  let notificationSettings = { enabled: true, playSound: true };
  const notifications: Array<{ title: string; body: string; silent: boolean }> = [];
  const telemetrySamples: Array<{ providerId: string; quota: QuotaView }> = [];

  _setQuotaStallMonitorDepsForTesting({
    now: () => now,
    selfMachine: () => ({ id: 'fp-self', name: 'Studio' }),
    runningLocalDurableAgents: () => agents,
    peekProviderQuota: (providerId) => quotas.get(providerId) ?? { state: 'unknown', unknownReason: 'not_read', source: 'none', asOf: null },
    isSyntheticQuotaReset: (providerId, ms) => {
      const s = syntheticResets.get(providerId);
      return s !== undefined && Math.abs(s - ms) <= 1_000;
    },
    onProviderQuotaSignal: (l) => { signalListeners.add(l); return () => { signalListeners.delete(l); }; },
    onAppEvent: (l) => { appListeners.add(l); return () => { appListeners.delete(l); }; },
    publishAppEvent: (ev) => { publishedAlerts.push(ev.alert); },
    onRemoteHelperRoutingRead: (l) => { remoteReadListeners.add(l); return () => { remoteReadListeners.delete(l); }; },
    getSatellite: (fp) => satellites.get(fp.toLowerCase()) ?? null,
    remoteDispatcherId: () => 'remote-disp',
    dispatcherEnabled: () => dispatcherEnabled,
    dispatcherAgentId: () => dispatcherId,
    dispatcherInboxId: (id) => id,
    dispatcherDisplayName: () => 'Dispatcher',
    deliverToDispatcher: async (req) => { delivered.push(req); return { delivered: true, woke: false }; },
    noteBackgroundWork: noteBg,
    clearBackgroundWork: clearBg,
    getAutoBudgetSetting: () => autoBudgetSetting,
    getNotificationSettings: () => notificationSettings,
    sendNotification: (title, body, silent) => { notifications.push({ title, body, silent }); },
    recordQuotaAlertTelemetry: (providerId, quota) => { telemetrySamples.push({ providerId, quota }); },
    ...overrides,
  });

  return {
    get now() { return now; },
    setNow(ms: number) { now = ms; },
    advance(ms: number) { now += ms; },
    setAgents(list: LocalDurableAgentInfo[]) { agents = list; },
    setQuota(provider: string, view: QuotaView) { quotas.set(provider, view); },
    setSyntheticReset(provider: string, ms: number | undefined) {
      if (ms === undefined) syntheticResets.delete(provider);
      else syntheticResets.set(provider, ms);
    },
    setSatellite(sat: SatelliteConnection) { satellites.set(sat.fingerprint.toLowerCase(), sat); },
    setDispatcher(opts: { enabled?: boolean; id?: string | null }) {
      if (opts.enabled !== undefined) dispatcherEnabled = opts.enabled;
      if (opts.id !== undefined) dispatcherId = opts.id;
    },
    setAutoBudgetSetting(setting: AutoBudgetSetting | undefined) {
      autoBudgetSetting = setting;
    },
    setNotificationSettings(next: Partial<{ enabled: boolean; playSound: boolean }>) {
      notificationSettings = { ...notificationSettings, ...next };
    },
    emitQuotaSignal(signal: ProviderQuotaSignal) {
      for (const l of signalListeners) l(signal);
    },
    emitAppEvent(event: AppEvent) {
      for (const l of appListeners) l(event);
    },
    emitRemoteHelperRouting(machine: string, providers: Record<string, unknown>) {
      for (const l of remoteReadListeners) l(machine, providers);
    },
    publishedAlerts,
    delivered,
    notifications,
    telemetrySamples,
    noteBg,
    clearBg,
  };
}

function parseBatch(text: string): { kind: string; version: number; alerts: QuotaStallAlert[] } {
  const m = /```json\n([\s\S]+?)\n```/.exec(text);
  if (!m) throw new Error(`Missing JSON block in alert text:\n${text}`);
  return JSON.parse(m[1]) as { kind: string; version: number; alerts: QuotaStallAlert[] };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(BASE_NOW);
  H.providers.clear();
  H.registrations.clear();
  H.configs.clear();
  H.sessionEvents.clear();
  H.chatListener = null;
  _resetProviderQuotaForTesting();
});

afterEach(async () => {
  await _resetQuotaStallMonitorForTesting();
  _resetProviderQuotaForTesting();
  vi.useRealTimers();
});

describe('quota-stall-monitor (local detection, deduplication, coalescing, unknown handling)', () => {
  it('alerts Dispatcher when running durable agents cross near_limit and coalesces multi-agent bursts', async () => {
    const h = createHarness();
    h.setAgents([
      { id: 'orch-1', name: 'Clubhouse-Orchestrator', provider: 'claude-code', model: 'sonnet', projectName: 'Clubhouse', orchestrates: true },
      { id: 'worker-1', name: 'Docs-Worker', provider: 'claude-code', model: 'sonnet', projectName: 'Clubhouse' },
      { id: 'codex-1', name: 'Codex-Agent', provider: 'codex-cli', projectName: 'Clubhouse' },
    ]);
    h.setQuota('claude-code', {
      state: 'near_limit',
      source: 'cli_query',
      asOf: new Date(BASE_NOW).toISOString(),
      limitingWindow: 'fiveHour',
      resetsAt: IN_2H_ISO,
      fiveHour: { usedPercent: 96, resetsAt: IN_2H_ISO },
      weekly: { usedPercent: 40, resetsAt: IN_7D_ISO },
    });

    startQuotaStallMonitor({ coalesceMs: 500 });
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'claude-code', source: 'cli_query', now: BASE_NOW });

    // Alerts are published immediately to app-event-bus and coalesced before Dispatcher delivery.
    expect(h.publishedAlerts).toHaveLength(2);
    expect(h.delivered).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(500);
    await flushQuotaStallAlerts();

    expect(h.delivered).toHaveLength(1);
    expect(h.noteBg).toHaveBeenCalledWith('disp-local');
    expect(h.delivered[0].text).toContain(QUOTA_ALERT_TAG);
    const batch = parseBatch(h.delivered[0].text);
    expect(batch.alerts).toHaveLength(2);
    expect(batch.alerts.map((a) => a.agent.id).sort()).toEqual(['orch-1', 'worker-1']);
    expect(batch.alerts[0]).toMatchObject({
      scope: 'local',
      machine: { id: 'fp-self', name: 'Studio' },
      provider: 'claude-code',
      state: 'near_limit',
      limitingWindow: 'fiveHour',
      usedPercent: 96,
      resetsAt: IN_2H_ISO,
    });
  });

  it('keeps only the higher-severity exhausted alert when near_limit escalates inside one coalescing window', async () => {
    const h = createHarness();
    h.setAgents([{ id: 'orch-1', name: 'Lead', provider: 'claude-code', orchestrates: true }]);
    h.setQuota('claude-code', {
      state: 'near_limit',
      source: 'session_event',
      asOf: new Date(BASE_NOW).toISOString(),
      limitingWindow: 'fiveHour',
      resetsAt: IN_2H_ISO,
      fiveHour: { usedPercent: 97, resetsAt: IN_2H_ISO },
    });

    startQuotaStallMonitor({ coalesceMs: 1_000 });
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'claude-code', source: 'session_event', now: BASE_NOW });
    h.emitQuotaSignal({ kind: 'runtime_rate_limited', providerId: 'claude-code', agentId: 'orch-1', resetsAt: IN_2H_MS, now: BASE_NOW + 200 });

    await vi.advanceTimersByTimeAsync(1_000);
    await flushQuotaStallAlerts();

    expect(h.delivered).toHaveLength(1);
    const batch = parseBatch(h.delivered[0].text);
    expect(batch.alerts).toHaveLength(1);
    expect(batch.alerts[0]).toMatchObject({
      agent: { id: 'orch-1' },
      state: 'exhausted',
      trigger: 'runtime_rate_limit',
      resetsAt: IN_2H_ISO,
    });
  });

  it('does not produce false positives for unknown/unmeasured providers, but alerts on actual runtime rate_limited errors', async () => {
    const h = createHarness();
    h.setAgents([
      { id: 'cop-1', name: 'Copilot-Agent', provider: 'copilot-cli' },
      { id: 'api-1', name: 'API-Key-Agent', provider: 'codex-cli' },
    ]);
    h.setQuota('copilot-cli', { state: 'unknown', unknownReason: 'not_supported', source: 'none', asOf: null });
    h.setQuota('codex-cli', { state: 'unknown', unknownReason: 'not_applicable', source: 'cli_query', asOf: new Date(BASE_NOW).toISOString() });

    startQuotaStallMonitor({ coalesceMs: 100 });
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'copilot-cli', source: 'cli_query', now: BASE_NOW });
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'codex-cli', source: 'cli_query', now: BASE_NOW });
    h.emitAppEvent({ type: 'agent.awake', agentId: 'cop-1', at: BASE_NOW });
    await vi.advanceTimersByTimeAsync(200);
    await flushQuotaStallAlerts();

    expect(h.delivered).toHaveLength(0);
    expect(h.publishedAlerts).toEqual([]);

    // Actual runtime rate_limited error on Copilot DOES alert with resetsAt: null (never fabricated).
    h.emitQuotaSignal({ kind: 'runtime_rate_limited', providerId: 'copilot-cli', agentId: 'cop-1', now: BASE_NOW + 1_000 });
    await vi.advanceTimersByTimeAsync(200);
    await flushQuotaStallAlerts();

    expect(h.delivered).toHaveLength(1);
    const batch = parseBatch(h.delivered[0].text);
    expect(batch.alerts).toEqual([
      expect.objectContaining({
        agent: expect.objectContaining({ id: 'cop-1', name: 'Copilot-Agent' }),
        provider: 'copilot-cli',
        state: 'exhausted',
        trigger: 'runtime_rate_limit',
        limitingWindow: null,
        usedPercent: null,
        resetsAt: null,
      }),
    ]);
  });

  it('detects terminal StopFailure rate_limit hooks via app-event-bus and ignores non-quota errors', async () => {
    const h = createHarness();
    h.setAgents([{ id: 'term-1', name: 'Terminal-Lead', provider: 'claude-code' }]);
    h.setQuota('claude-code', { state: 'unknown', unknownReason: 'not_read', source: 'none', asOf: null });

    startQuotaStallMonitor({ coalesceMs: 100 });
    h.emitAppEvent({ type: 'agent.error', agentId: 'term-1', via: 'hook', message: 'Claude turn failed: server_error', at: BASE_NOW });
    await vi.advanceTimersByTimeAsync(200);
    expect(h.delivered).toHaveLength(0);

    h.emitAppEvent({ type: 'agent.error', agentId: 'term-1', via: 'hook', message: 'Claude turn failed: rate_limit', at: BASE_NOW + 500 });
    await vi.advanceTimersByTimeAsync(200);
    await flushQuotaStallAlerts();

    expect(h.delivered).toHaveLength(1);
    const batch = parseBatch(h.delivered[0].text);
    expect(batch.alerts[0]).toMatchObject({
      agent: { id: 'term-1', name: 'Terminal-Lead' },
      provider: 'claude-code',
      state: 'exhausted',
      trigger: 'runtime_rate_limit',
      resetsAt: null,
    });
  });

  it('checks cached quota on agent.awake without probing and masks synthetic cooldown resets', async () => {
    const h = createHarness();
    const syntheticMs = BASE_NOW + 30 * 60_000;
    const syntheticIso = new Date(syntheticMs).toISOString();
    h.setAgents([{ id: 'woken-1', name: 'Woken-Agent', provider: 'codex-cli' }]);
    h.setQuota('codex-cli', {
      state: 'exhausted',
      source: 'session_event',
      asOf: new Date(BASE_NOW).toISOString(),
      limitingWindow: 'other',
      resetsAt: syntheticIso,
      otherWindows: [{ usedPercent: null, resetsAt: syntheticIso, limitReached: true }],
    });
    h.setSyntheticReset('codex-cli', syntheticMs);

    startQuotaStallMonitor({ coalesceMs: 100 });
    h.emitAppEvent({ type: 'agent.awake', agentId: 'woken-1', at: BASE_NOW });
    await vi.advanceTimersByTimeAsync(200);
    await flushQuotaStallAlerts();

    expect(h.delivered).toHaveLength(1);
    const batch = parseBatch(h.delivered[0].text);
    expect(batch.alerts[0]).toMatchObject({
      agent: { id: 'woken-1' },
      state: 'exhausted',
      resetsAt: null,
    });
  });

  it('deduplicates repeated alerts in one window, honors hysteresis, and re-alerts on window rollover', async () => {
    const h = createHarness();
    h.setAgents([{ id: 'orch-1', name: 'Orch', provider: 'claude-code' }]);
    const setPct = (usedPercent: number, resetsAt = IN_2H_ISO) => {
      h.setQuota('claude-code', {
        state: usedPercent >= 95 ? 'near_limit' : usedPercent >= 80 ? 'low' : 'known',
        source: 'session_event',
        asOf: new Date(h.now).toISOString(),
        limitingWindow: 'fiveHour',
        resetsAt,
        fiveHour: { usedPercent, resetsAt },
      });
    };

    startQuotaStallMonitor({ coalesceMs: 100 });

    // Initial crossing -> alerts.
    setPct(96);
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'claude-code', source: 'session_event', now: h.now });
    await vi.advanceTimersByTimeAsync(200);
    await flushQuotaStallAlerts();
    expect(h.delivered).toHaveLength(1);

    // Repeat reading at 97% in same window -> suppressed.
    h.advance(60_000);
    setPct(97);
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'claude-code', source: 'session_event', now: h.now });
    await vi.advanceTimersByTimeAsync(200);
    expect(h.delivered).toHaveLength(1);

    // Dips to 93% (within hysteresis band) then back to 96% -> still suppressed.
    h.advance(60_000);
    setPct(93);
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'claude-code', source: 'session_event', now: h.now });
    h.advance(60_000);
    setPct(96);
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'claude-code', source: 'session_event', now: h.now });
    await vi.advanceTimersByTimeAsync(200);
    expect(h.delivered).toHaveLength(1);

    // Next reset window crosses 95% -> re-alerts!
    h.advance(3 * 60 * 60_000);
    const nextReset = new Date(IN_2H_MS + 5 * 60 * 60_000).toISOString();
    setPct(95, nextReset);
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'claude-code', source: 'session_event', now: h.now });
    await vi.advanceTimersByTimeAsync(200);
    await flushQuotaStallAlerts();
    expect(h.delivered).toHaveLength(2);
  });
});

describe('the model a running local agent is watched under', () => {
  const provider = 'antigravity-cli';
  const PARTNER = 'Claude and GPT models';
  type Saved = { orchestrator?: string; model?: string };

  /** Alerts raised about one registered agent, with only the partner pool at its limit. */
  async function alertsFor(
    agent: { model?: string | null; saved?: Saved; live?: string | null },
    partner: 'reached' | 'near_limit' = 'reached',
  ): Promise<QuotaStallAlert[]> {
    const published: QuotaStallAlert[] = [];
    H.registrations.set('agy-1', { projectPath: '/repo', orchestrator: provider, runtime: 'chat', ...(agent.model !== undefined && { model: agent.model }) });
    if (agent.saved) H.configs.set('agy-1', { id: 'agy-1', name: 'Worker', ...agent.saved });
    if (agent.live !== undefined) {
      H.sessionEvents.set('agy-1', [{ v: 2, type: 'model_changed', agentId: 'agy-1', sessionId: 's', seq: 1, ts: BASE_NOW, data: { modelId: agent.live } } as ChatEvent]);
    }
    const bucket = (group: string, window: string, usedPercent: number, resetsAt: number, limitReached = false) => (
      { name: 'agy_bucket', group, bucket: window, window, usedPercent, resetsAt, asOf: BASE_NOW, ...(limitReached && { limitReached: true }) });
    H.providers.set(provider, { readPlanQuota: async () => ({ kind: 'windows', windows: [
      bucket('Gemini Models', 'weekly', 83, IN_7D_MS), bucket('Gemini Models', '5h', 12, IN_2H_MS),
      bucket(PARTNER, 'weekly', 50, IN_7D_MS), bucket(PARTNER, '5h', partner === 'reached' ? 100 : 99, IN_2H_MS, partner === 'reached'),
    ] }) });
    _setQuotaStallMonitorDepsForTesting({
      now: () => BASE_NOW,
      selfMachine: () => ({ id: 'fp-self', name: 'Studio' }),
      publishAppEvent: (event) => { published.push(event.alert); },
      dispatcherEnabled: () => false,
      sendNotification: () => {},
    });
    startQuotaStallMonitor({ coalesceMs: 100 });
    expect((await forceProviderQuota(provider)).outcome).toBe('ok');
    return published;
  }

  describe.each(['reached', 'near_limit'] as const)('partner pool %s', (partner) => {
    it.each<[string, Saved | undefined]>([
      ['the CLI default', { orchestrator: provider, model: 'default' }],
      ['absent', undefined],
      ['left over from another CLI', { orchestrator: 'claude-code', model: 'opus' }],
    ])('does not alert an agent started on Gemini when its saved model is %s', async (_name, saved) => {
      expect(await alertsFor({ model: 'gemini-4-neon-high', saved }, partner)).toEqual([]);
    });

    it('alerts an agent running a partner model, even when its saved model is Gemini', async () => {
      expect(await alertsFor({ model: 'claude-opus-5-5-low', saved: { orchestrator: provider, model: 'gemini-4-neon-high' } }, partner)).toMatchObject([
        { agent: { id: 'agy-1' }, provider, state: partner === 'reached' ? 'exhausted' : 'near_limit', limitingWindow: 'fiveHour' },
      ]);
    });
  });

  it('goes by the model the session reports over the one it was started with', async () => {
    expect(await alertsFor({ model: 'claude-opus-5-5-low', live: 'gemini-4-neon-high' })).toEqual([]);
  });

  it('uses the saved model when nothing newer is known and it was saved for this CLI', async () => {
    expect(await alertsFor({ saved: { orchestrator: provider, model: 'gemini-4-neon-high' } })).toEqual([]);
  });
});

describe('quota-stall-monitor (remote Annex forwarding & satellite observation)', () => {
  function remotePoolHarness() {
    const h = createHarness();
    const provider = 'antigravity-cli';
    let reached = false;
    H.providers.set(provider, {
      readPlanQuota: async () => ({ kind: 'windows', windows: [
        { name: 'agy_bucket', group: 'Gemini Models', bucket: 'Weekly', window: 'weekly', usedPercent: 0, resetsAt: IN_7D_MS, asOf: h.now },
        { name: 'agy_bucket', group: 'Claude/GPT', bucket: 'Weekly', window: 'weekly', usedPercent: 10, resetsAt: IN_7D_MS, asOf: h.now },
        { name: 'agy_bucket', group: 'Claude/GPT', bucket: '5-hour', window: '5h', asOf: h.now,
          ...(reached ? { usedPercent: 100, limitReached: true } : { usedPercent: 5, resetsAt: IN_2H_MS }) },
      ] }),
    });
    h.setSatellite({
      id: 'fp-remote', alias: 'Laptop', icon: '', color: '', fingerprint: 'fp-remote', state: 'connected',
      host: '10.0.0.2', mainPort: 7443, pairingPort: 7444, lastError: null,
      snapshot: {
        machine: { fingerprint: 'fp-remote', name: 'Laptop' },
        projects: [{ id: 'project', name: 'Clubhouse' }],
        agents: { project: [
          { id: 'r-gemini', name: 'Gemini', kind: 'durable', status: 'running', orchestrator: provider, model: 'gemini-3-pro', projectId: 'project' },
          { id: 'r-claude', name: 'Claude', kind: 'durable', status: 'running', orchestrator: provider, model: 'claude-sonnet-4-6', projectId: 'project' },
        ] },
        quickAgents: {}, theme: null, orchestrators: null, pendingPermissions: [], lastSeq: 1,
      },
    });
    startQuotaStallMonitor({ coalesceMs: 100 });
    async function observe(state: 'reached' | 'healthy') {
      reached = state === 'reached';
      await vi.advanceTimersByTimeAsync(1);
      h.setNow(Date.now());
      const { quota: raw, outcome } = await forceProviderQuota(provider);
      expect(outcome).toBe('ok');
      const pools = quotaPools(provider, raw, h.now);
      const summary = mixedPoolSummary(provider, raw, h.now, pools)?.quota ?? antigravityAutoQuota(provider, raw, h.now);
      const host = {
        quota: maskSyntheticQuotaView(provider, summary),
        pools: pools.map((p) => ({ ...p, quota: maskSyntheticQuotaView(provider, p.quota) })),
      };
      expect(host.quota.state).toBe('known');
      if (reached) expect(host.quota.buckets).toContainEqual(expect.objectContaining({ group: 'Claude/GPT', limitReached: true, resetsAt: null }));
      const payload = JSON.parse(JSON.stringify({ [provider]: host }));
      h.emitRemoteHelperRouting('fp-remote', payload);
      expect(payload[provider].quota.state).toBe('known');
    }
    return { observe, delivered: h.delivered, publishedAlerts: h.publishedAlerts };
  }

  it('cancels a pending remote 5-hour alert when a newer reading recovers before the flush', async () => {
    const h = remotePoolHarness();
    await h.observe('reached');
    expect(h.publishedAlerts).toMatchObject([{ agent: { id: 'r-claude' }, limitingWindow: 'fiveHour' }]);
    await h.observe('healthy');
    await vi.advanceTimersByTimeAsync(200);
    await flushQuotaStallAlerts();
    expect(h.delivered).toHaveLength(0);
  });

  it('re-arms a delivered Claude 5-hour alert after recovery without alerting healthy Gemini', async () => {
    const h = remotePoolHarness();
    await h.observe('reached');
    await flushQuotaStallAlerts();
    expect(h.delivered).toHaveLength(1);
    await h.observe('healthy');
    await h.observe('reached');
    await flushQuotaStallAlerts();
    expect(h.delivered).toHaveLength(2);
    for (const delivery of h.delivered) {
      expect(parseBatch(delivery.text).alerts).toMatchObject([
        { scope: 'remote', agent: { id: 'r-claude' }, provider: 'antigravity-cli', state: 'exhausted',
          limitingWindow: 'fiveHour', usedPercent: 100, resetsAt: null },
      ]);
    }
  });

  it('keeps local durable-agent alerts on this computer’s own Dispatcher (#5646)', async () => {
    const h = createHarness();
    h.setAgents([{ id: 'orch-b', name: 'MBP-Orchestrator', provider: 'codex-cli', projectName: 'Clubhouse', orchestrates: true }]);
    h.setQuota('codex-cli', {
      state: 'exhausted',
      source: 'session_event',
      asOf: new Date(BASE_NOW).toISOString(),
      limitingWindow: 'weekly',
      resetsAt: IN_7D_ISO,
      weekly: { usedPercent: 100, resetsAt: IN_7D_ISO, limitReached: true },
    });

    startQuotaStallMonitor({ coalesceMs: 100 });
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'codex-cli', source: 'session_event', now: BASE_NOW });
    await vi.advanceTimersByTimeAsync(200);
    await flushQuotaStallAlerts();

    expect(h.delivered).toHaveLength(1);
    expect(parseBatch(h.delivered[0].text).alerts[0]).toMatchObject({ scope: 'local', agent: { id: 'orch-b' }, state: 'exhausted' });
  });

  it('detects remote running durable agents from existing helper-routing reads and satellite snapshots', async () => {
    const h = createHarness();
    h.setSatellite({
      id: 'fp-remote',
      alias: 'MacBook Pro\n\r',
      icon: '',
      color: '',
      fingerprint: 'FP-REMOTE',
      state: 'connected',
      host: '10.0.0.2',
      mainPort: 7443,
      pairingPort: 7444,
      lastError: null,
      snapshot: {
        machine: { fingerprint: 'FP-REMOTE', name: 'MacBook Pro' },
        dispatcher: { agent: { id: 'remote-disp' } },
        projects: [{ id: 'proj-1', name: 'Clubhouse' }],
        agents: {
          'proj-1': [
            // Running durable agent on Claude Opus -> matches model:Opus window!
            { id: 'r-opus', name: 'Remote-Opus\u0007', kind: 'durable', status: 'running', orchestrator: 'claude-code', model: 'opus', projectId: 'proj-1', orchestration: { orchestrate: true } },
            // Running durable agent on Claude Sonnet -> healthy (weekly is 40%).
            { id: 'r-sonnet', name: 'Remote-Sonnet', kind: 'durable', status: 'running', orchestrator: 'claude-code', model: 'sonnet', projectId: 'proj-1' },
            // Sleeping durable agent -> ignored.
            { id: 'r-sleep', name: 'Sleeping', kind: 'durable', status: 'sleeping', orchestrator: 'claude-code', model: 'opus', projectId: 'proj-1' },
            // Remote Dispatcher -> ignored.
            { id: 'remote-disp', name: 'Dispatcher', kind: 'durable', status: 'running', orchestrator: 'claude-code', model: 'opus', projectId: 'proj-1' },
            // Running durable agent on unknown Copilot -> never false-alerts.
            { id: 'r-cop', name: 'Remote-Copilot', kind: 'durable', status: 'running', orchestrator: 'copilot-cli', projectId: 'proj-1' },
          ],
        },
        quickAgents: {},
        theme: null,
        orchestrators: null,
        pendingPermissions: [],
        lastSeq: 1,
      },
    });

    startQuotaStallMonitor({ coalesceMs: 100 });
    h.emitRemoteHelperRouting('fp-remote', {
      'claude-code': {
        quota: {
          state: 'known',
          source: 'cli_query',
          asOf: new Date(BASE_NOW).toISOString(),
          limitingWindow: 'weekly',
          resetsAt: IN_7D_ISO,
          weekly: { usedPercent: 40, resetsAt: IN_7D_ISO },
          modelWindows: [{ name: 'Opus', usedPercent: 98, resetsAt: IN_7D_ISO }],
        },
      },
      'copilot-cli': {
        quota: { state: 'unknown', unknownReason: 'not_supported', source: 'none', asOf: null },
      },
    });

    await vi.advanceTimersByTimeAsync(200);
    await flushQuotaStallAlerts();

    expect(h.delivered).toHaveLength(1);
    const batch = parseBatch(h.delivered[0].text);
    expect(batch.alerts).toEqual([
      expect.objectContaining({
        scope: 'remote',
        machine: { id: 'fp-remote', name: 'MacBook Pro' },
        agent: {
          id: 'r-opus',
          address: 'r-opus@fp-remote',
          name: 'Remote-Opus',
          projectName: 'Clubhouse',
          orchestrates: true,
        },
        provider: 'claude-code',
        state: 'near_limit',
        limitingWindow: 'model:Opus',
        usedPercent: 98,
        resetsAt: IN_7D_ISO,
      }),
    ]);

    // Repeat identical observation is deduplicated.
    observeRemoteProviderQuotas('fp-remote', {
      'claude-code': {
        quota: {
          state: 'known',
          source: 'cli_query',
          asOf: new Date(BASE_NOW + 30_000).toISOString(),
          limitingWindow: 'weekly',
          resetsAt: IN_7D_ISO,
          weekly: { usedPercent: 40, resetsAt: IN_7D_ISO },
          modelWindows: [{ name: 'Opus', usedPercent: 98, resetsAt: IN_7D_ISO }],
        },
      },
    }, BASE_NOW + 30_000);
    await vi.advanceTimersByTimeAsync(200);
    expect(h.delivered).toHaveLength(1);
  });
});

describe('integration with provider-quota.ts (end-to-end signal wiring, zero secret leakage)', () => {
  const runtimeCases = ['codex-cli', 'claude-code', 'copilot-cli', 'antigravity-cli'].flatMap((provider) =>
    (provider === 'copilot-cli' ? [false] : [false, true]).flatMap((known) =>
      [true, false].map((willRetry) => ({ provider, known, willRetry }))));
  it.each(runtimeCases)('keeps $provider cooldown separate: known=$known retry=$willRetry (#5870)', async ({ provider, known, willRetry }) => {
    const h = createHarness({ now: () => Date.now(), peekProviderQuota, isSyntheticQuotaReset, onProviderQuotaSignal });
    h.setAgents(['a', 'b', 'c'].map((id) => ({ id, name: id, provider })));
    H.registrations.set('a', { projectPath: '/repo', orchestrator: provider, runtime: 'chat' });
    if (known) {
      H.providers.set(provider, { readPlanQuota: async () => ({ kind: 'windows', windows: [{ name: provider === 'antigravity-cli' ? 'agy_bucket' : 'week', ...(provider === 'antigravity-cli' && { group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly' }), usedPercent: 42, resetsAt: IN_7D_MS, asOf: Date.now() }] }) });
      await readProviderQuota(provider);
    }
    const stop = watchSessionQuota();
    startQuotaStallMonitor({ coalesceMs: 100 });
    try {
      H.chatListener!({ v: 2, type: 'error', agentId: 'a', sessionId: 's', seq: 2, ts: Date.now(), data: { code: 'rate_limited', message: 'Rate limited', fatal: false, willRetry } });
      expect(isProviderCoolingDownNow(provider)).toBe(true);
      expect(peekProviderQuota(provider).state).not.toBe('exhausted');
      await vi.advanceTimersByTimeAsync(200);
      await flushQuotaStallAlerts();
      const alerts = h.delivered.flatMap((d) => parseBatch(d.text).alerts);
      expect(alerts).toHaveLength(willRetry ? 0 : 1);
      if (!willRetry) expect(alerts[0]).toMatchObject({ agent: { id: 'a' }, state: 'exhausted', trigger: 'runtime_rate_limit' });
      if (known && provider !== 'antigravity-cli') {
        H.chatListener!({ v: 2, type: 'usage', agentId: 'a', sessionId: 's', seq: 3, ts: Date.now(), data: { scope: 'session', limits: [{ window: 'week', utilization: 0.42, resetsAt: IN_7D_MS }] } });
        expect(peekProviderQuota(provider).state).not.toBe('exhausted');
        expect(isProviderCoolingDownNow(provider)).toBe(true);
      }
      // No authoritative read happens during this interval.
      vi.setSystemTime(BASE_NOW + 30 * 60_000 - 1);
      expect(isProviderCoolingDownNow(provider)).toBe(true);
      vi.setSystemTime(BASE_NOW + 30 * 60_000);
      expect(isProviderCoolingDownNow(provider)).toBe(false);
      if (known) await forceProviderQuota(provider);
      expect(peekProviderQuota(provider).state).not.toBe('exhausted');
      await vi.advanceTimersByTimeAsync(200);
      await flushQuotaStallAlerts();
      expect(h.delivered.flatMap((d) => parseBatch(d.text).alerts)).toHaveLength(willRetry ? 0 : 1);
    } finally { stop(); }
  });

  it.each([false, true])('still alerts every affected agent for provider limit=%s (#5870)', async (reported) => {
    const h = createHarness({ now: () => Date.now(), peekProviderQuota, isSyntheticQuotaReset, onProviderQuotaSignal });
    h.setAgents(['a', 'b', 'c'].map((id) => ({ id, name: id, provider: 'codex-cli' })));
    H.providers.set('codex-cli', { readPlanQuota: async () => ({ kind: 'windows', windows: [{ name: 'week', usedPercent: reported ? 42 : 100, ...(reported && { limitReached: true }), resetsAt: IN_7D_MS, asOf: Date.now() }] }) });
    startQuotaStallMonitor({ coalesceMs: 100 });
    await readProviderQuota('codex-cli');
    await vi.advanceTimersByTimeAsync(200);
    await flushQuotaStallAlerts();
    const alerts = h.delivered.flatMap((d) => parseBatch(d.text).alerts);
    expect(alerts.map((a) => a.agent.id).sort()).toEqual(['a', 'b', 'c']);
    expect(alerts.every((a) => a.state === (reported ? 'exhausted' : 'near_limit'))).toBe(true);
  });

  it.each(['usageLimitExceeded', 'sessionBudgetExceeded', 'rateLimitExceeded', { httpConnectionFailed: { httpStatusCode: 429 } }])('keeps Codex error %j session-scoped through the adapter (#5870)', async (codexErrorInfo) => {
    const h = createHarness({ now: () => Date.now(), peekProviderQuota, isSyntheticQuotaReset, onProviderQuotaSignal });
    h.setAgents(['a', 'b', 'c'].map((id) => ({ id, name: id, provider: 'codex-cli' })));
    H.registrations.set('a', { projectPath: '/repo', orchestrator: 'codex-cli', runtime: 'chat' });
    H.providers.set('codex-cli', { readPlanQuota: async () => parseCodexRateLimits({ primary: { usedPercent: 42, windowDurationMins: 10_080, resetsAt: IN_7D_MS / 1000 }, secondary: null, rateLimitReachedType: null }, Date.now()) });
    await readProviderQuota('codex-cli');
    expect(peekProviderQuota('codex-cli')).toMatchObject({ state: 'known', weekly: { usedPercent: 42 } });
    const stop = watchSessionQuota();
    startQuotaStallMonitor({ coalesceMs: 100 });
    try {
      const mapper = new CodexChatEventMapper();
      const drafts = mapper.mapNotification({ method: 'error', params: { threadId: 't', turnId: 'turn', willRetry: false, error: { message: 'limit', additionalDetails: null, codexErrorInfo } } } as ServerNotification);
      for (const draft of drafts) H.chatListener!({ ...draft, v: 2, agentId: 'a', sessionId: 's', seq: 1, ts: Date.now() } as ChatEvent);
      expect(peekProviderQuota('codex-cli').state).not.toBe('exhausted');
      await vi.advanceTimersByTimeAsync(200);
      await flushQuotaStallAlerts();
      const alerts = h.delivered.flatMap((d) => parseBatch(d.text).alerts);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({ agent: { id: 'a' }, state: 'exhausted', trigger: 'runtime_rate_limit' });
    } finally { stop(); }
  });

  const fullCodexQuota = (reached = false): PlanQuotaReading => parseCodexRateLimits({
    primary: { usedPercent: 42, windowDurationMins: 10_080, resetsAt: IN_7D_MS / 1000 },
    secondary: null, rateLimitReachedType: reached ? 'rate_limit_reached' : null,
  }, Date.now());
  function liveReportHarness(read: () => Promise<PlanQuotaReading>) {
    const h = createHarness({ now: () => Date.now(), peekProviderQuota, isSyntheticQuotaReset, onProviderQuotaSignal });
    h.setAgents(['a', 'b', 'c'].map((id) => ({ id, name: id, provider: 'codex-cli' })));
    H.providers.set('codex-cli', { readPlanQuota: read });
    H.registrations.set('a', { projectPath: '/repo', orchestrator: 'codex-cli', runtime: 'chat' });
    const mapper = new CodexChatEventMapper();
    const stop = watchSessionQuota();
    startQuotaStallMonitor({ coalesceMs: 100 });
    return { h, stop, send(reached: string | null | undefined, withWindows = true, reset = IN_7D_MS) {
      const rateLimits = {
        primary: withWindows ? { usedPercent: 42, windowDurationMins: 10_080, resetsAt: reset / 1000 } : null,
        secondary: null,
        ...(reached !== undefined && { rateLimitReachedType: reached }),
      };
      for (const draft of mapper.mapNotification({ method: 'account/rateLimits/updated', params: { rateLimits } } as ServerNotification)) {
        H.chatListener!({ ...draft, v: 2, agentId: 'a', sessionId: 's', seq: 1, ts: Date.now() } as ChatEvent);
      }
    } };
  }

  it.each([false, true])('null and missing reports start no read: windows=%s (#5870)', async (withWindows) => {
    const read = vi.fn(async () => fullCodexQuota());
    const { h, stop, send } = liveReportHarness(read);
    try {
      send(null, withWindows);
      send(undefined, withWindows);
      await vi.advanceTimersByTimeAsync(200);
      await flushQuotaStallAlerts();
      expect(read).not.toHaveBeenCalled();
      expect(peekProviderQuota('codex-cli').state).not.toBe('exhausted');
      expect(h.delivered).toHaveLength(0);
    } finally { stop(); }
  });

  it.each([false, true].flatMap((withWindows) => ['reached', 'room', 'failed'].map((outcome) => ({ withWindows, outcome }))))('report reads once: windows=$withWindows outcome=$outcome (#5870)', async ({ withWindows, outcome }) => {
    const read = vi.fn(async () => {
      if (outcome === 'failed') throw new Error('unavailable');
      return fullCodexQuota(outcome === 'reached');
    });
    const { h, stop, send } = liveReportHarness(read);
    try {
      send('rate_limit_reached', withWindows);
      expect(peekProviderQuota('codex-cli').state).not.toBe('exhausted');
      send('rate_limit_reached', withWindows);
      await vi.advanceTimersByTimeAsync(200);
      await flushQuotaStallAlerts();
      expect(read).toHaveBeenCalledTimes(1);
      const alerts = h.delivered.flatMap((d) => parseBatch(d.text).alerts);
      expect(alerts).toHaveLength(outcome === 'reached' ? 3 : 0);
      if (outcome === 'reached') {
        expect(peekProviderQuota('codex-cli').state).toBe('exhausted');
        expect(alerts.map((a) => a.agent.id).sort()).toEqual(['a', 'b', 'c']);
        expect(alerts.every((a) => a.state === 'exhausted' && a.trigger === 'provider_quota')).toBe(true);
      } else expect(peekProviderQuota('codex-cli').state).not.toBe('exhausted');
      send('rate_limit_reached', withWindows);
      await vi.advanceTimersByTimeAsync(200);
      expect(read).toHaveBeenCalledTimes(1);
      if (outcome === 'failed') {
        vi.setSystemTime(BASE_NOW + QUOTA_FAILURE_BACKOFF_MS);
        send('rate_limit_reached', withWindows);
        await vi.advanceTimersByTimeAsync(0);
        expect(read).toHaveBeenCalledTimes(2);
      }
    } finally { stop(); }
  });

  it('a routine read moments earlier does not suppress a report read (#5870)', async () => {
    const read = vi.fn(async () => fullCodexQuota());
    const { stop, send } = liveReportHarness(read);
    try {
      await readProviderQuota('codex-cli');
      vi.setSystemTime(BASE_NOW + 1);
      send('rate_limit_reached');
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(2);
    } finally { stop(); }
  });

  it('joining an earlier routine read does not throttle the next report (#5870)', async () => {
    let finish!: (reading: PlanQuotaReading) => void;
    const read = vi.fn(() => new Promise<PlanQuotaReading>((resolve) => { finish = resolve; }));
    const { stop, send } = liveReportHarness(read);
    try {
      const routine = readProviderQuota('codex-cli');
      await vi.advanceTimersByTimeAsync(0);
      send('rate_limit_reached');
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(1);
      finish(fullCodexQuota());
      await routine;
      send('rate_limit_reached');
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(2);
      finish(fullCodexQuota());
      await vi.advanceTimersByTimeAsync(0);
    } finally { stop(); }
  });

  it('respects a routine failure backoff and clears report throttling on test reset (#5870)', async () => {
    const read = vi.fn(async () => { throw new Error('unavailable'); });
    const { stop, send } = liveReportHarness(read);
    try {
      await readProviderQuota('codex-cli');
      send('rate_limit_reached', false);
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(1);
      vi.setSystemTime(BASE_NOW + QUOTA_FAILURE_BACKOFF_MS);
      send('rate_limit_reached', false);
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(2);
      _resetProviderQuotaForTesting();
      send('rate_limit_reached', false);
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(3);
    } finally { stop(); }
  });

  it('does not read for an already exhausted provider (#5870)', async () => {
    const read = vi.fn(async () => fullCodexQuota(true));
    const { stop, send } = liveReportHarness(read);
    try {
      await readProviderQuota('codex-cli');
      send('rate_limit_reached', false);
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(1);
    } finally { stop(); }
  });

  it('a report without a reader consumes no throttle or backoff (#5870)', async () => {
    const read = vi.fn(async () => fullCodexQuota());
    const { stop, send } = liveReportHarness(read);
    try {
      await readProviderQuota('codex-cli');
      expect(peekProviderQuota('codex-cli').state).toBe('known');
      H.providers.set('codex-cli', {});
      send('rate_limit_reached', false);
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(1);
      H.providers.set('codex-cli', { readPlanQuota: read });
      send('rate_limit_reached', false);
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(2);
    } finally { stop(); }
  });

  it('a stale report cannot mark the current 42% window (#5870)', async () => {
    const read = vi.fn(async () => fullCodexQuota());
    const { h, stop, send } = liveReportHarness(read);
    try {
      await readProviderQuota('codex-cli');
      send('rate_limit_reached', true, BASE_NOW - 60_000);
      expect(peekProviderQuota('codex-cli')).toMatchObject({ state: 'known', weekly: { usedPercent: 42, resetsAt: IN_7D_ISO } });
      expect(peekProviderQuota('codex-cli').weekly?.limitReached).toBeUndefined();
      await vi.advanceTimersByTimeAsync(200);
      await flushQuotaStallAlerts();
      expect(read).toHaveBeenCalledTimes(2);
      expect(peekProviderQuota('codex-cli').state).toBe('known');
      expect(h.delivered).toHaveLength(0);
    } finally { stop(); }
  });

  it('propagates real readProviderQuota and chat rate_limited events without leaking raw error text or fake resets', async () => {
    const delivered: DispatcherDeliveryRequest[] = [];
    const secretMarker = 'sk-secret-token-should-never-appear-in-alerts';
    H.providers.set('claude-code', {
      readPlanQuota: async () => ({
        kind: 'windows',
        windows: [{ name: '5h', usedPercent: 96, resetsAt: IN_2H_MS, asOf: BASE_NOW }],
      }),
    });
    H.providers.set('copilot-cli', {});
    H.registrations.set('a-claude', { projectPath: '/repo', orchestrator: 'claude-code', runtime: 'chat' });
    H.registrations.set('a-copilot', { projectPath: '/repo', orchestrator: 'copilot-cli', runtime: 'chat' });

    const stopQuotaWatch = watchSessionQuota();
    _setQuotaStallMonitorDepsForTesting({
      now: () => BASE_NOW,
      selfMachine: () => ({ id: 'fp-self', name: 'LocalHost' }),
      runningLocalDurableAgents: () => [
        { id: 'a-claude', name: 'Claude-Lead', provider: 'claude-code', orchestrates: true },
        { id: 'a-copilot', name: 'Copilot-Worker', provider: 'copilot-cli' },
      ],
      peekProviderQuota,
      isSyntheticQuotaReset,
      onProviderQuotaSignal,
      onAppEvent: () => () => {},
      publishAppEvent: () => {},
      onRemoteHelperRoutingRead: () => () => {},
      dispatcherEnabled: () => true,
      dispatcherAgentId: () => 'disp-1',
      dispatcherInboxId: (id) => id,
      dispatcherDisplayName: () => 'Dispatcher',
      deliverToDispatcher: async (req) => { delivered.push(req); return { delivered: true, woke: false }; },
      noteBackgroundWork: vi.fn(),
      clearBackgroundWork: vi.fn(),
    });

    startQuotaStallMonitor({ coalesceMs: 100 });
    try {
      // 1. Token-free quota read hits 96% -> alerts on Claude-Lead.
      await readProviderQuota('claude-code');
      await vi.advanceTimersByTimeAsync(200);
      await flushQuotaStallAlerts();
      expect(delivered).toHaveLength(1);
      expect(parseBatch(delivered[0].text).alerts[0]).toMatchObject({
        agent: { id: 'a-claude' },
        provider: 'claude-code',
        state: 'near_limit',
        limitingWindow: 'fiveHour',
        usedPercent: 96,
        resetsAt: IN_2H_ISO,
      });

      // 2. Transient willRetry: true rate_limited error does NOT trigger a stall alert.
      H.chatListener!({
        v: 2,
        type: 'error',
        agentId: 'a-copilot',
        sessionId: 's1',
        seq: 1,
        ts: BASE_NOW,
        data: { code: 'rate_limited', message: `429 retry ${secretMarker}`, fatal: false, willRetry: true },
      });
      await vi.advanceTimersByTimeAsync(200);
      expect(delivered).toHaveLength(1);

      // 3. Terminal (non-retrying) rate_limited error on unmeasured Copilot DOES alert, with resetsAt: null and ZERO raw error text.
      H.chatListener!({
        v: 2,
        type: 'error',
        agentId: 'a-copilot',
        sessionId: 's1',
        seq: 2,
        ts: BASE_NOW,
        data: { code: 'rate_limited', message: `Quota exceeded with ${secretMarker}`, fatal: false, willRetry: false },
      });
      await vi.advanceTimersByTimeAsync(200);
      await flushQuotaStallAlerts();
      expect(delivered).toHaveLength(2);
      expect(delivered[1].text).not.toContain(secretMarker);
      expect(parseBatch(delivered[1].text).alerts[0]).toMatchObject({
        agent: { id: 'a-copilot' },
        provider: 'copilot-cli',
        state: 'exhausted',
        trigger: 'runtime_rate_limit',
        limitingWindow: null,
        usedPercent: null,
        resetsAt: null,
      });
    } finally {
      stopQuotaWatch();
    }
  });
});

describe('quota reset seen first by a session event (#5294)', () => {
  const OLD_RESET = 1_797_180_003_000;
  const NEW_RESET = 1_797_390_523_000;
  const BEFORE = Date.parse('2026-12-09T02:31:38.184Z');
  const AFTER = Date.parse('2026-12-09T03:14:46.419Z');
  const usage = (utilization: number, resetsAt: number) => H.chatListener!({
    v: 2, type: 'usage', agentId: 'a-codex', sessionId: 's1', seq: 1, ts: Date.now(),
    data: { scope: 'session', limits: [{ window: 'week', utilization, resetsAt }] },
  });
  const settle = async () => {
    await vi.advanceTimersByTimeAsync(200);
    await flushQuotaStallAlerts();
  };

  it('the old window at 100% then a new window at 0% notifies and alerts nothing new, and re-arms', async () => {
    vi.setSystemTime(BEFORE);
    H.providers.set('codex-cli', {
      readPlanQuota: async () => ({ kind: 'windows', windows: [{ name: 'week', usedPercent: 100, resetsAt: OLD_RESET, limitReached: true, asOf: Date.now() }] }),
    });
    H.registrations.set('a-codex', { projectPath: '/repo', orchestrator: 'codex-cli', runtime: 'chat' });
    const h = createHarness();
    _setQuotaStallMonitorDepsForTesting({
      now: () => Date.now(),
      selfMachine: () => ({ id: 'fp-self', name: 'Studio' }),
      runningLocalDurableAgents: () => [{ id: 'a-codex', name: 'Codex-Agent', provider: 'codex-cli' }],
      peekProviderQuota,
      isSyntheticQuotaReset,
      onProviderQuotaSignal,
      onAppEvent: () => () => {},
      publishAppEvent: () => {},
      onRemoteHelperRoutingRead: () => () => {},
      dispatcherEnabled: () => true,
      dispatcherAgentId: () => 'disp-1',
      dispatcherInboxId: (id) => id,
      dispatcherDisplayName: () => 'Dispatcher',
      deliverToDispatcher: async (req) => { h.delivered.push(req); return { delivered: true, woke: false }; },
      noteBackgroundWork: vi.fn(),
      clearBackgroundWork: vi.fn(),
      getAutoBudgetSetting: () => undefined,
      getNotificationSettings: () => ({ enabled: true, playSound: true }),
      sendNotification: (title, body, silent) => { h.notifications.push({ title, body, silent }); },
      recordQuotaAlertTelemetry: () => {},
    });
    const stop = watchSessionQuota();
    startQuotaStallMonitor({ coalesceMs: 100 });
    try {
      await readProviderQuota('codex-cli');
      await settle();
      expect(h.notifications).toHaveLength(1);
      expect(h.delivered).toHaveLength(1);

      vi.setSystemTime(AFTER);
      usage(0, NEW_RESET);
      usage(1, OLD_RESET);
      await settle();
      expect(h.notifications).toHaveLength(1);
      expect(h.delivered).toHaveLength(1);
      expect(peekProviderQuota('codex-cli')).toMatchObject({ state: 'known', weekly: { usedPercent: 0 } });

      // The new window filling up is a new alert, to the person and the Dispatcher.
      usage(0.97, NEW_RESET);
      await settle();
      expect(h.notifications).toHaveLength(2);
      expect(h.delivered).toHaveLength(2);
      expect(parseBatch(h.delivered[1].text).alerts[0]).toMatchObject({ state: 'near_limit', usedPercent: 97 });
    } finally {
      stop();
    }
  });

  const view = (usedPercent: number): QuotaView => ({
    state: usedPercent >= 95 ? 'near_limit' : 'known',
    source: 'session_event',
    asOf: new Date(BASE_NOW).toISOString(),
    limitingWindow: 'weekly',
    resetsAt: IN_7D_ISO,
    weekly: { usedPercent, resetsAt: IN_7D_ISO },
  });

  it('re-arms the desktop notification when usage drops under an unchanged reset time', () => {
    const h = createHarness();
    startQuotaStallMonitor({ coalesceMs: 100 });
    for (const percent of [97, 0, 97]) {
      h.setQuota('codex-cli', view(percent));
      h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'codex-cli', source: 'session_event', now: BASE_NOW });
    }
    expect(h.notifications).toHaveLength(2);
  });

  it('does not deliver a queued alert that a newer reading has overtaken', async () => {
    const h = createHarness();
    h.setAgents([{ id: 'codex-1', name: 'Codex-Agent', provider: 'codex-cli' }]);
    startQuotaStallMonitor({ coalesceMs: 100 });
    for (const percent of [97, 0]) {
      h.setQuota('codex-cli', view(percent));
      h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'codex-cli', source: 'session_event', now: BASE_NOW });
    }
    await settle();
    expect(h.delivered).toHaveLength(0);
  });
});

describe('regression tests for #4820 review blockers', () => {
  const twoWindowView = (fivePercent: number, weekPercent = 40): QuotaView => ({
    state: fivePercent >= 95 || weekPercent >= 95 ? 'near_limit' : 'known',
    source: 'cli_query',
    asOf: new Date(BASE_NOW).toISOString(),
    limitingWindow: fivePercent >= weekPercent ? 'fiveHour' : 'weekly',
    resetsAt: fivePercent >= weekPercent ? IN_2H_ISO : IN_7D_ISO,
    fiveHour: { usedPercent: fivePercent, resetsAt: IN_2H_ISO },
    weekly: { usedPercent: weekPercent, resetsAt: IN_7D_ISO },
  });

  it('a cooldown leaves both provider resets alone through a partial 5h session update', async () => {
    H.providers.set('claude-code', {
      readPlanQuota: async () => ({
        kind: 'windows',
        windows: [
          { name: 'week', usedPercent: 40, resetsAt: IN_7D_MS, asOf: BASE_NOW },
          { name: '5h', usedPercent: 10, resetsAt: IN_2H_MS, asOf: BASE_NOW },
        ],
      }),
    });
    H.registrations.set('qa-a', { projectPath: '/qa', orchestrator: 'claude-code', runtime: 'chat' });

    await readProviderQuota('claude-code');
    const provider = await import('./provider-quota');
    await provider.noteProviderFailure('claude-code', 'quota');
    const synthetic = BASE_NOW + 30 * 60_000;
    expect(isSyntheticQuotaReset('claude-code', synthetic)).toBe(false);
    expect(isProviderCoolingDownNow('claude-code')).toBe(true);
    expect(peekProviderQuota('claude-code')).toMatchObject({ state: 'known', weekly: { usedPercent: 40, resetsAt: IN_7D_ISO }, fiveHour: { usedPercent: 10, resetsAt: IN_2H_ISO } });

    const stopWatch = watchSessionQuota();
    try {
      H.chatListener!({
        v: 2,
        type: 'usage',
        agentId: 'qa-a',
        sessionId: 'qa',
        seq: 1,
        ts: BASE_NOW,
        data: { scope: 'session', limits: [{ window: '5h', utilization: 0.2, resetsAt: IN_2H_MS }] },
      });
      expect(peekProviderQuota('claude-code')).toMatchObject({ state: 'known', weekly: { usedPercent: 40, resetsAt: IN_7D_ISO }, fiveHour: { usedPercent: 20, resetsAt: IN_2H_ISO } });
      expect(isSyntheticQuotaReset('claude-code', synthetic)).toBe(false);
      expect(isSyntheticQuotaReset('claude-code', IN_2H_MS)).toBe(false);
      expect(peekProviderQuota('claude-code').weekly?.limitReached).toBeUndefined();
      expect(peekProviderQuota('claude-code').fiveHour?.limitReached).toBeUndefined();
    } finally {
      stopWatch();
    }
  });

  it('blocker 1: remote observation masks synthetic resets and never exports them as provider resets', async () => {
    const h = createHarness();
    const syntheticMs = BASE_NOW + 30 * 60_000;
    const syntheticIso = new Date(syntheticMs).toISOString();
    h.setSatellite({
      id: 'fp-remote',
      alias: 'Laptop',
      icon: '',
      color: '',
      fingerprint: 'FP-REMOTE',
      state: 'connected',
      host: '10.0.0.2',
      mainPort: 7443,
      pairingPort: 7444,
      lastError: null,
      snapshot: {
        machine: { fingerprint: 'FP-REMOTE', name: 'Laptop' },
        projects: [{ id: 'p1', name: 'Clubhouse' }],
        agents: {
          p1: [{ id: 'r-1', name: 'Remote-Lead', kind: 'durable', status: 'running', orchestrator: 'claude-code', projectId: 'p1' }],
        },
        quickAgents: {},
        theme: null,
        orchestrators: null,
        pendingPermissions: [],
        lastSeq: 1,
      },
    });

    startQuotaStallMonitor({ coalesceMs: 100 });
    h.emitRemoteHelperRouting('fp-remote', {
      'claude-code': {
        quota: {
          state: 'exhausted',
          source: 'session_event',
          asOf: new Date(BASE_NOW).toISOString(),
          limitingWindow: 'weekly',
          resetsAt: syntheticIso,
          weekly: { usedPercent: 40, resetsAt: syntheticIso, limitReached: true, syntheticReset: true },
        },
      },
    });
    await vi.advanceTimersByTimeAsync(200);
    await flushQuotaStallAlerts();

    expect(h.delivered).toHaveLength(1);
    expect(parseBatch(h.delivered[0].text).alerts[0]).toMatchObject({
      scope: 'remote',
      agent: { id: 'r-1' },
      state: 'exhausted',
      limitingWindow: 'weekly',
      resetsAt: null,
    });
  });

  it('blocker 2: agent.asleep and agent.deleted clear pending and active alerts and fence queued deliveries', async () => {
    const h = createHarness();
    h.setAgents([{ id: 'qa-a', name: 'QA', provider: 'claude-code' }]);
    h.setQuota('claude-code', twoWindowView(96));

    startQuotaStallMonitor({ coalesceMs: 500 });
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'claude-code', source: 'cli_query', now: h.now });

    // Agent stops before coalescing flush -> pending and active alerts cleared; nothing delivered.
    h.setAgents([]);
    h.emitAppEvent({ type: 'agent.asleep', agentId: 'qa-a', at: h.now });
    await flushQuotaStallAlerts();
    expect(h.delivered).toHaveLength(0);

    // Also covers agent.deleted and in-flight queued delivery fencing.
    let releaseFirstDelivery!: () => void;
    const firstDeliveryGate = new Promise<void>((resolve) => { releaseFirstDelivery = resolve; });
    const deliveredBatches: DispatcherDeliveryRequest[] = [];
    let callCount = 0;
    const agents: LocalDurableAgentInfo[] = [
      { id: 'keep-1', name: 'Keep', provider: 'claude-code' },
      { id: 'drop-1', name: 'Drop', provider: 'codex-cli' },
    ];
    await _resetQuotaStallMonitorForTesting();
    let signalFn: ((s: ProviderQuotaSignal) => void) | null = null;
    let appFn: ((e: AppEvent) => void) | null = null;
    _setQuotaStallMonitorDepsForTesting({
      now: () => BASE_NOW,
      selfMachine: () => ({ id: 'fp-self', name: 'Studio' }),
      runningLocalDurableAgents: () => agents,
      peekProviderQuota: () => twoWindowView(96),
      isSyntheticQuotaReset: () => false,
      onProviderQuotaSignal: (l) => { signalFn = l; return () => { signalFn = null; }; },
      onAppEvent: (l) => { appFn = l; return () => { appFn = null; }; },
      publishAppEvent: () => {},
      onRemoteHelperRoutingRead: () => () => {},
      dispatcherEnabled: () => true,
      dispatcherAgentId: () => 'disp-local',
      dispatcherInboxId: (id) => id,
      dispatcherDisplayName: () => 'Dispatcher',
      deliverToDispatcher: async (req) => {
        callCount++;
        if (callCount === 1) await firstDeliveryGate;
        deliveredBatches.push(req);
        return { delivered: true, woke: false };
      },
      noteBackgroundWork: vi.fn(),
      clearBackgroundWork: vi.fn(),
    });
    startQuotaStallMonitor({ coalesceMs: 500 });
    signalFn!({ kind: 'quota_updated', providerId: 'claude-code', source: 'cli_query', now: BASE_NOW });
    const firstFlush = flushQuotaStallAlerts();
    signalFn!({ kind: 'quota_updated', providerId: 'codex-cli', source: 'cli_query', now: BASE_NOW });
    const secondFlush = flushQuotaStallAlerts();

    // Stop/delete drop-1 while secondFlush is queued behind firstFlush.
    agents.splice(1, 1);
    appFn!({ type: 'agent.deleted', agentId: 'drop-1', projectPath: '/p', at: BASE_NOW });
    releaseFirstDelivery();
    await Promise.all([firstFlush, secondFlush]);

    expect(deliveredBatches).toHaveLength(1);
    expect(parseBatch(deliveredBatches[0].text).alerts.map((a) => a.agent.id)).toEqual(['keep-1']);
  });

  it('blocker 2: monitor stop handle clears pending delivery', async () => {
    const h = createHarness();
    h.setAgents([{ id: 'qa-a', name: 'QA', provider: 'claude-code' }]);
    h.setQuota('claude-code', twoWindowView(96));

    const stop = startQuotaStallMonitor({ coalesceMs: 500 });
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'claude-code', source: 'cli_query', now: h.now });
    stop();
    await flushQuotaStallAlerts();

    expect(h.delivered).toHaveLength(0);
  });

  it('blocker 3: burst overflow past 20 alerts drains in bounded batches and failed delivery never marks alerts deduplicated', async () => {
    const h = createHarness();
    h.setAgents(Array.from({ length: 21 }, (_, i) => ({ id: `qa-${i}`, name: `QA-${i}`, provider: 'claude-code' })));
    h.setQuota('claude-code', twoWindowView(96));

    startQuotaStallMonitor({ coalesceMs: 100 });
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'claude-code', source: 'cli_query', now: h.now });
    await flushQuotaStallAlerts();
    await flushQuotaStallAlerts();

    const payloads = h.delivered.map((d) => parseBatch(d.text) as ReturnType<typeof parseBatch> & { totalCount?: number });
    expect(Math.max(payloads.reduce((n, p) => n + p.alerts.length, 0), ...payloads.map((p) => p.totalCount ?? 0))).toBe(21);
    expect(payloads).toHaveLength(2);
    expect(payloads[0].alerts).toHaveLength(20);
    expect(payloads[1].alerts).toHaveLength(1);
  });

  it('blocker 3: undelivered alerts (e.g. Dispatcher off) are not permanently deduplicated', async () => {
    const h = createHarness();
    h.setDispatcher({ enabled: false });
    h.setAgents([{ id: 'qa-off', name: 'QA-Off', provider: 'claude-code' }]);
    h.setQuota('claude-code', twoWindowView(96));

    startQuotaStallMonitor({ coalesceMs: 100 });
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'claude-code', source: 'cli_query', now: h.now });
    await flushQuotaStallAlerts();
    expect(h.delivered).toHaveLength(0);

    // Once Dispatcher is turned on, the next quota observation delivers instead of being suppressed.
    h.setDispatcher({ enabled: true });
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'claude-code', source: 'cli_query', now: h.now + 60_000 });
    await flushQuotaStallAlerts();
    expect(h.delivered).toHaveLength(1);
  });

  it('blocker 4: recovery of a non-limiting window re-arms its own warning while leaving unknown windows untouched', async () => {
    const h = createHarness();
    h.setAgents([{ id: 'qa-a', name: 'QA', provider: 'claude-code' }]);
    h.setQuota('claude-code', twoWindowView(96, 40));

    startQuotaStallMonitor({ coalesceMs: 100 });
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'claude-code', source: 'cli_query', now: h.now });
    await flushQuotaStallAlerts();
    expect(h.delivered).toHaveLength(1);

    // fiveHour drops to 88% (< 90% clear threshold) while weekly becomes the limiting window at 94%.
    h.setQuota('claude-code', twoWindowView(88, 94));
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'claude-code', source: 'cli_query', now: h.now + 60_000 });
    // fiveHour climbs back to 96% -> must re-alert!
    h.setQuota('claude-code', twoWindowView(96, 94));
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'claude-code', source: 'cli_query', now: h.now + 120_000 });
    await flushQuotaStallAlerts();
    expect(h.delivered).toHaveLength(2);

    // Missing/unknown fiveHour window must NOT clear fiveHour's tracked deduplication state.
    h.setQuota('claude-code', {
      state: 'known',
      source: 'cli_query',
      asOf: new Date(h.now + 180_000).toISOString(),
      limitingWindow: 'weekly',
      resetsAt: IN_7D_ISO,
      weekly: { usedPercent: 20, resetsAt: IN_7D_ISO },
      fiveHour: null,
    });
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'claude-code', source: 'cli_query', now: h.now + 180_000 });
    h.setQuota('claude-code', twoWindowView(96, 20));
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'claude-code', source: 'cli_query', now: h.now + 240_000 });
    await flushQuotaStallAlerts();
    expect(h.delivered).toHaveLength(2);
  });
});

describe('provider near-limit user alerts (independent of Auto routing and durable agents)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_NOW);
  });

  afterEach(async () => {
    await _resetQuotaStallMonitorForTesting();
    _resetProviderQuotaForTesting();
    H.providers.clear();
    H.registrations.clear();
    H.chatListener = null;
    vi.useRealTimers();
  });

  it('notifies once when a known quota reading crosses the default 90% threshold with zero Auto helpers or durable agents', () => {
    const h = createHarness();
    h.setAgents([]);
    h.setDispatcher({ enabled: false, id: null });

    startQuotaStallMonitor({ coalesceMs: 100 });

    // Below default 90% threshold -> no notification.
    h.setQuota('claude-code', {
      state: 'low',
      source: 'session_event',
      asOf: new Date(h.now).toISOString(),
      limitingWindow: 'weekly',
      resetsAt: IN_7D_ISO,
      weekly: { usedPercent: DEFAULT_PROVIDER_NEAR_LIMIT_PERCENT - 1, resetsAt: IN_7D_ISO },
      fiveHour: { usedPercent: 30, resetsAt: IN_2H_ISO },
    });
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'claude-code', source: 'session_event', now: h.now });
    expect(h.notifications).toHaveLength(0);

    // Crosses 90% -> notifies user with CLI name, window, percent, and reset time in plain wording.
    h.advance(60_000);
    h.setQuota('claude-code', {
      state: 'low',
      source: 'session_event',
      asOf: new Date(h.now).toISOString(),
      limitingWindow: 'weekly',
      resetsAt: IN_7D_ISO,
      weekly: { usedPercent: DEFAULT_PROVIDER_NEAR_LIMIT_PERCENT, resetsAt: IN_7D_ISO },
      fiveHour: { usedPercent: 35, resetsAt: IN_2H_ISO },
    });
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'claude-code', source: 'session_event', now: h.now });

    expect(h.notifications).toHaveLength(1);
    const [note] = h.notifications;
    expect(note.title).toBe('Claude Code near plan limit');
    expect(note.body).toContain('Claude Code');
    expect(note.body).toContain('90%');
    expect(note.body).toContain('weekly limit');
    expect(note.body).toContain('Resets ');
    expect(note.body).not.toMatch(/[—–]/);
    expect(note.title).not.toMatch(/[—–]/);
    expect(note.body).not.toMatch(/\b(?:NEAR LIMIT|STALLED|QUOTA_ALERT)\b/);
    expect(note.silent).toBe(false);
    expect(h.telemetrySamples).toHaveLength(1);
    expect(h.telemetrySamples[0].providerId).toBe('claude-code');
  });

  it('uses the enabled Auto budget reserve ceiling when present and falls back to 90% when off or invalid', () => {
    const h = createHarness();
    h.setAgents([]);
    h.setAutoBudgetSetting({
      version: 1,
      enabled: true,
      reserves: { 'claude-code': 15, 'codex-cli': 10 },
    });

    startQuotaStallMonitor({ coalesceMs: 100 });

    // Claude Code ceiling is 100 - 15 = 85%: 85% triggers alert.
    h.setQuota('claude-code', {
      state: 'low',
      source: 'cli_query',
      asOf: new Date(h.now).toISOString(),
      limitingWindow: 'weekly',
      resetsAt: IN_7D_ISO,
      weekly: { usedPercent: 85, resetsAt: IN_7D_ISO },
    });
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'claude-code', source: 'cli_query', now: h.now });
    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0].body).toContain('85%');

    // Codex ceiling is 100 - 10 = 90%: 85% does not trigger.
    h.setQuota('codex-cli', {
      state: 'low',
      source: 'cli_query',
      asOf: new Date(h.now).toISOString(),
      limitingWindow: 'fiveHour',
      resetsAt: IN_2H_ISO,
      fiveHour: { usedPercent: 85, resetsAt: IN_2H_ISO },
    });
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'codex-cli', source: 'cli_query', now: h.now });
    expect(h.notifications).toHaveLength(1);

    // Invalid policy falls back to default 90%.
    h.setAutoBudgetSetting('invalid');
    h.setQuota('codex-cli', {
      state: 'low',
      source: 'cli_query',
      asOf: new Date(h.now).toISOString(),
      limitingWindow: 'fiveHour',
      resetsAt: IN_2H_ISO,
      fiveHour: { usedPercent: 90, resetsAt: IN_2H_ISO },
    });
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'codex-cli', source: 'cli_query', now: h.now });
    expect(h.notifications).toHaveLength(2);
    expect(h.notifications[1].title).toBe('Codex near plan limit');
    expect(h.notifications[1].body).toContain('5-hour limit');
  });

  it('dedupes within the same window and re-arms after reset', () => {
    const h = createHarness();
    h.setAgents([]);
    startQuotaStallMonitor({ coalesceMs: 100 });

    // First crossing in fiveHour window -> alerts once.
    h.setQuota('codex-cli', {
      state: 'low',
      source: 'session_event',
      asOf: new Date(h.now).toISOString(),
      limitingWindow: 'fiveHour',
      resetsAt: IN_2H_ISO,
      fiveHour: { usedPercent: 91, resetsAt: IN_2H_ISO },
      weekly: { usedPercent: 40, resetsAt: IN_7D_ISO },
    });
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'codex-cli', source: 'session_event', now: h.now });
    expect(h.notifications).toHaveLength(1);

    // Higher usage and slight reset jitter (+30s) in the same window -> suppressed.
    h.advance(5 * 60_000);
    const jitteredReset = new Date(IN_2H_MS + 30_000).toISOString();
    h.setQuota('codex-cli', {
      state: 'near_limit',
      source: 'session_event',
      asOf: new Date(h.now).toISOString(),
      limitingWindow: 'fiveHour',
      resetsAt: jitteredReset,
      fiveHour: { usedPercent: 97, resetsAt: jitteredReset },
      weekly: { usedPercent: 42, resetsAt: IN_7D_ISO },
    });
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'codex-cli', source: 'session_event', now: h.now });
    expect(h.notifications).toHaveLength(1);

    // Exhausted in the same window -> still suppressed (once per window per CLI).
    h.advance(5 * 60_000);
    h.setQuota('codex-cli', {
      state: 'exhausted',
      source: 'session_event',
      asOf: new Date(h.now).toISOString(),
      limitingWindow: 'fiveHour',
      resetsAt: IN_2H_ISO,
      fiveHour: { usedPercent: 100, resetsAt: IN_2H_ISO, limitReached: true },
      weekly: { usedPercent: 43, resetsAt: IN_7D_ISO },
    });
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'codex-cli', source: 'session_event', now: h.now });
    expect(h.notifications).toHaveLength(1);

    // Different window on same CLI (weekly) alerts independently.
    h.advance(2 * 60 * 60_000); // past fiveHour reset
    const nextFiveHourReset = new Date(h.now + 5 * 60 * 60_000).toISOString();
    h.setQuota('codex-cli', {
      state: 'low',
      source: 'session_event',
      asOf: new Date(h.now).toISOString(),
      limitingWindow: 'weekly',
      resetsAt: IN_7D_ISO,
      fiveHour: { usedPercent: 15, resetsAt: nextFiveHourReset },
      weekly: { usedPercent: 92, resetsAt: IN_7D_ISO },
    });
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'codex-cli', source: 'session_event', now: h.now });
    expect(h.notifications).toHaveLength(2);
    expect(h.notifications[1].body).toContain('weekly limit');

    // New fiveHour window crosses threshold again after reset -> re-armed and alerts!
    h.advance(10 * 60_000);
    h.setQuota('codex-cli', {
      state: 'low',
      source: 'session_event',
      asOf: new Date(h.now).toISOString(),
      limitingWindow: 'fiveHour',
      resetsAt: nextFiveHourReset,
      fiveHour: { usedPercent: 93, resetsAt: nextFiveHourReset },
      weekly: { usedPercent: 92, resetsAt: IN_7D_ISO },
    });
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'codex-cli', source: 'session_event', now: h.now });
    expect(h.notifications).toHaveLength(3);
    expect(h.notifications[2].body).toContain('5-hour limit');
  });

  it('never alerts on unknown quota states and never shows unknown as 0%', () => {
    const h = createHarness();
    h.setAgents([]);
    startQuotaStallMonitor({ coalesceMs: 100 });

    const unknownViews: QuotaView[] = [
      { state: 'unknown', unknownReason: 'not_read', source: 'none', asOf: null },
      { state: 'unknown', unknownReason: 'stale', source: 'cli_query', asOf: new Date(h.now - 30 * 60_000).toISOString() },
      { state: 'unknown', unknownReason: 'not_applicable', source: 'cli_query', asOf: new Date(h.now).toISOString() },
      { state: 'unknown', unknownReason: 'read_failed', source: 'none', asOf: null },
      { state: 'unknown', unknownReason: 'not_supported', source: 'none', asOf: null },
    ];

    for (const view of unknownViews) {
      h.setQuota('copilot-cli', view);
      h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'copilot-cli', source: 'cli_query', now: h.now });
    }

    expect(h.notifications).toHaveLength(0);
    expect(h.telemetrySamples).toHaveLength(0);
  });

  it('names the exhausted group and its reset in a partial provider notification', () => {
    const h = createHarness();
    h.setAgents([]);
    startQuotaStallMonitor({ coalesceMs: 100 });
    h.setQuota('antigravity-cli', {
      state: 'exhausted', source: 'cli_query', asOf: new Date(h.now).toISOString(), unscopedLimitReached: false,
      buckets: [
        { group: 'Gemini Models', bucket: 'weekly', window: 'weekly', usedPercent: 0, resetsAt: IN_7D_ISO },
        { group: 'Claude/GPT', bucket: 'weekly', window: 'weekly', usedPercent: 100, limitReached: true, resetsAt: IN_7D_ISO },
      ],
    });
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'antigravity-cli', source: 'cli_query', now: h.now });
    expect(h.notifications).toMatchObject([{ title: 'Antigravity is partially limited', body: expect.stringMatching(/Limit reached for Claude\/GPT\. Resets /) }]);
  });

  it('notifies for Antigravity bucket-structured quota readings', () => {
    const h = createHarness();
    h.setAgents([]);
    startQuotaStallMonitor({ coalesceMs: 100 });

    h.setQuota('antigravity-cli', {
      state: 'low',
      source: 'cli_query',
      asOf: new Date(h.now).toISOString(),
      buckets: [
        { group: 'Gemini', bucket: 'gemini_week', window: 'weekly', usedPercent: 92, resetsAt: IN_7D_ISO },
        { group: 'Gemini', bucket: 'gemini_5h', window: '5h', usedPercent: 20, resetsAt: IN_2H_ISO },
      ],
    });
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'antigravity-cli', source: 'cli_query', now: h.now });

    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0].title).toBe('Antigravity near plan limit');
    expect(h.notifications[0].body).toContain('92%');
    expect(h.notifications[0].body).toContain('weekly limit');
  });

  it('respects notification settings (enabled and playSound) and omits reset when unknown', () => {
    const h = createHarness();
    h.setAgents([]);
    h.setNotificationSettings({ enabled: false, playSound: false });
    startQuotaStallMonitor({ coalesceMs: 100 });

    h.setQuota('claude-code', {
      state: 'low',
      source: 'cli_query',
      asOf: new Date(h.now).toISOString(),
      limitingWindow: 'weekly',
      resetsAt: null,
      weekly: { usedPercent: 94, resetsAt: null },
    });
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'claude-code', source: 'cli_query', now: h.now });
    expect(h.notifications).toHaveLength(0);

    // Re-enabling notifications allows the alert to fire silently without a reset clause.
    h.setNotificationSettings({ enabled: true, playSound: false });
    h.emitQuotaSignal({ kind: 'quota_updated', providerId: 'claude-code', source: 'cli_query', now: h.now + 10_000 });
    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0].silent).toBe(true);
    expect(h.notifications[0].body).toBe('Claude Code is at 94% of its weekly limit.');
    expect(h.notifications[0].body).not.toContain('Resets');
  });

  it('fires end-to-end from real provider-quota session usage and CLI probe with zero Auto helpers', async () => {
    const notifications: Array<{ title: string; body: string; silent: boolean }> = [];
    const telemetrySamples: Array<{ providerId: string; quota: QuotaView }> = [];
    _setQuotaStallMonitorDepsForTesting({
      now: () => Date.now(),
      selfMachine: () => ({ id: 'fp-self', name: 'Studio' }),
      runningLocalDurableAgents: () => [],
      peekProviderQuota,
      isSyntheticQuotaReset,
      onProviderQuotaSignal,
      onAppEvent: () => () => undefined,
      publishAppEvent: vi.fn(),
      onRemoteHelperRoutingRead: () => () => undefined,
      dispatcherEnabled: () => false,
      dispatcherAgentId: () => null,
      getAutoBudgetSetting: () => undefined,
      getNotificationSettings: () => ({ enabled: true, playSound: true }),
      sendNotification: (title, body, silent) => { notifications.push({ title, body, silent }); },
      recordQuotaAlertTelemetry: (providerId, quota) => { telemetrySamples.push({ providerId, quota }); },
    });

    H.providers.set('claude-code', {
      readPlanQuota: async () => ({
        kind: 'windows',
        windows: [{ name: 'week', usedPercent: 91, resetsAt: IN_7D_MS, asOf: Date.now() }],
      }),
    });
    H.providers.set('codex-cli', {
      readPlanQuota: async () => ({ kind: 'windows', windows: [] }),
    });
    // A top-level / explicit session (not an Auto helper, not in runningLocalDurableAgents).
    H.registrations.set('top-level-codex', { projectPath: '/proj', orchestrator: 'codex-cli', runtime: 'chat' });

    const stopWatch = watchSessionQuota();
    startQuotaStallMonitor({ coalesceMs: 100 });

    // 1. CLI quota probe fires user notification even with zero agents.
    await readProviderQuota('claude-code');
    expect(notifications).toHaveLength(1);
    expect(notifications[0].title).toBe('Claude Code near plan limit');
    expect(notifications[0].body).toContain('91%');

    // 2. Session usage event from an explicit top-level session fires user notification.
    H.chatListener?.({
      type: 'usage',
      agentId: 'top-level-codex',
      ts: Date.now(),
      data: {
        limits: [{ window: '5h', utilization: 0.93, resetsAt: IN_2H_MS }],
      },
    } as ChatEvent);
    expect(notifications).toHaveLength(2);
    expect(notifications[1].title).toBe('Codex near plan limit');
    expect(notifications[1].body).toContain('93%');
    expect(notifications[1].body).toContain('5-hour limit');
    expect(telemetrySamples).toHaveLength(2);

    stopWatch();
  });

  it('formatProviderNearLimitNotification formats exhausted and model-scoped windows in plain wording', () => {
    const note = formatProviderNearLimitNotification({
      providerId: 'claude-code',
      state: 'exhausted',
      limitingWindow: 'model:opus',
      usedPercent: 100,
      resetsAt: IN_7D_ISO,
      now: BASE_NOW,
    });
    expect(note.title).toBe('Claude Code plan limit reached');
    expect(note.body).toContain('opus model limit');
    expect(note.body).toContain('100% used');
    expect(note.body).toContain('Resets ');
    expect(note.body).not.toMatch(/[—–]/);
  });
});
