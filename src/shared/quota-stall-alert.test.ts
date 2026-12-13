import { describe, expect, it } from 'vitest';
import type { QuotaView } from './helper-routing';
import {
  DEFAULT_QUOTA_ALERT_UNKNOWN_RESET_COOLDOWN_MS,
  QUOTA_ALERT_TAG,
  QUOTA_ALERT_VERSION,
  QuotaAlertTracker,
  evaluateQuotaForAgent,
  extractReadableWindows,
  formatQuotaStallAlertBatch,
  isQuotaStallAlert,
  sanitizeAlertLabel,
  type QuotaStallAlert,
} from './quota-stall-alert';

const NOW = Date.parse('2026-12-05T18:00:00.000Z');
const IN_2H = new Date(NOW + 2 * 60 * 60_000).toISOString();
const IN_7D = new Date(NOW + 7 * 24 * 60 * 60_000).toISOString();
const AS_OF = new Date(NOW - 30_000).toISOString();

function makeAlert(overrides: Partial<QuotaStallAlert> = {}): QuotaStallAlert {
  return {
    version: QUOTA_ALERT_VERSION,
    scope: 'local',
    machine: { id: 'local', name: 'Studio' },
    agent: { id: 'orch-1', address: 'orch-1', name: 'Clubhouse-Orchestrator', orchestrates: true },
    provider: 'claude-code',
    state: 'near_limit',
    trigger: 'provider_quota',
    limitingWindow: 'fiveHour',
    usedPercent: 96,
    resetsAt: IN_2H,
    observedAt: AS_OF,
    ...overrides,
  };
}

describe('evaluateQuotaForAgent', () => {
  it('keeps unknown/unmeasured providers explicitly unknown and never alerts', () => {
    const unknownCases: QuotaView[] = [
      { state: 'unknown', unknownReason: 'not_supported', source: 'none', asOf: null },
      { state: 'unknown', unknownReason: 'not_applicable', source: 'cli_query', asOf: AS_OF },
      { state: 'unknown', unknownReason: 'stale', source: 'cli_query', asOf: AS_OF },
      { state: 'unknown', unknownReason: 'read_failed', source: 'none', asOf: null },
      { state: 'unknown', unknownReason: 'not_read', source: 'none', asOf: null },
    ];
    for (const quota of unknownCases) {
      expect(evaluateQuotaForAgent('copilot-cli', quota, NOW)).toEqual({ kind: 'unknown' });
    }
    expect(evaluateQuotaForAgent('claude-code', undefined, NOW)).toEqual({ kind: 'unknown' });
  });

  it('detects near_limit without ever inferring exhausted from 100% used alone', () => {
    const quota: QuotaView = {
      state: 'near_limit',
      source: 'cli_query',
      asOf: AS_OF,
      limitingWindow: 'fiveHour',
      resetsAt: IN_2H,
      fiveHour: { usedPercent: 100, resetsAt: IN_2H },
      weekly: { usedPercent: 40, resetsAt: IN_7D },
    };
    expect(evaluateQuotaForAgent('claude-code', quota, NOW)).toEqual({
      kind: 'alert',
      state: 'near_limit',
      limitingWindow: 'fiveHour',
      usedPercent: 100,
      resetsAt: IN_2H,
      observedAt: AS_OF,
    });
  });

  it('detects exhausted when the provider explicitly reported limitReached', () => {
    const quota: QuotaView = {
      state: 'exhausted',
      source: 'session_event',
      asOf: AS_OF,
      limitingWindow: 'fiveHour',
      resetsAt: IN_2H,
      fiveHour: { usedPercent: 98, resetsAt: IN_2H, limitReached: true },
    };
    expect(evaluateQuotaForAgent('claude-code', quota, NOW)).toEqual({
      kind: 'alert',
      state: 'exhausted',
      limitingWindow: 'fiveHour',
      usedPercent: 98,
      resetsAt: IN_2H,
      observedAt: AS_OF,
    });
  });

  it('respects configurable nearLimitPercent threshold both below and above default 95%', () => {
    const quota: QuotaView = {
      state: 'low',
      source: 'cli_query',
      asOf: AS_OF,
      limitingWindow: 'weekly',
      resetsAt: IN_7D,
      weekly: { usedPercent: 88, resetsAt: IN_7D },
    };
    expect(evaluateQuotaForAgent('codex-cli', quota, NOW)).toMatchObject({ kind: 'healthy', usedPercent: 88 });
    expect(evaluateQuotaForAgent('codex-cli', quota, NOW, { nearLimitPercent: 85 })).toMatchObject({
      kind: 'alert',
      state: 'near_limit',
      limitingWindow: 'weekly',
      usedPercent: 88,
    });
    const at96: QuotaView = { ...quota, state: 'near_limit', weekly: { usedPercent: 96, resetsAt: IN_7D } };
    expect(evaluateQuotaForAgent('codex-cli', at96, NOW, { nearLimitPercent: 98 })).toMatchObject({ kind: 'healthy', usedPercent: 96 });
  });

  it('applies exact model-scoped windows only to agents running that model', () => {
    const quota: QuotaView = {
      state: 'known',
      source: 'cli_query',
      asOf: AS_OF,
      limitingWindow: 'weekly',
      resetsAt: IN_7D,
      weekly: { usedPercent: 35, resetsAt: IN_7D },
      modelWindows: [{ name: 'Opus', usedPercent: 97, resetsAt: IN_7D }],
    };
    expect(evaluateQuotaForAgent('claude-code', quota, NOW, { model: 'sonnet' })).toMatchObject({ kind: 'healthy', limitingWindow: 'weekly' });
    expect(evaluateQuotaForAgent('claude-code', quota, NOW, { model: 'opus' })).toMatchObject({
      kind: 'alert',
      state: 'near_limit',
      limitingWindow: 'model:Opus',
      usedPercent: 97,
      resetsAt: IN_7D,
    });
  });

  it.each(['known', 'exhausted'] as const)('uses the same 5-hour key for detection and recovery on a %s provider view', (state) => {
    const quota: QuotaView = {
      state, source: 'cli_query', asOf: AS_OF, unscopedLimitReached: false,
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly', window: 'weekly', usedPercent: 0, resetsAt: IN_7D },
        { group: 'Claude/GPT', bucket: 'Weekly', window: 'weekly', usedPercent: 10, resetsAt: IN_7D },
        { group: 'Claude/GPT', bucket: '5-hour', window: '5h', usedPercent: 100, limitReached: true, resetsAt: null },
      ],
    };
    const agent = { model: 'claude-sonnet-4-6' };
    expect(evaluateQuotaForAgent('antigravity-cli', quota, NOW, agent)).toMatchObject({
      kind: 'alert', state: 'exhausted', limitingWindow: 'fiveHour', usedPercent: 100, resetsAt: null,
    });
    expect(extractReadableWindows('antigravity-cli', quota, NOW, agent)).toEqual([
      { windowName: 'weekly', usedPercent: 10, resetsAt: IN_7D, limitReached: false },
      { windowName: 'fiveHour', usedPercent: 100, resetsAt: null, limitReached: true },
    ]);
  });

  it('scopes Antigravity bucket groups by agent model family', () => {
    const quota: QuotaView = {
      state: 'near_limit',
      source: 'cli_query',
      asOf: AS_OF,
      limitingWindow: 'other',
      resetsAt: IN_2H,
      buckets: [
        { group: 'Gemini Models', bucket: 'g', window: '5h', usedPercent: 20, resetsAt: IN_2H },
        { group: 'Claude Models', bucket: 'c', window: '5h', usedPercent: 97, resetsAt: IN_2H },
      ],
    };
    expect(evaluateQuotaForAgent('antigravity-cli', quota, NOW, { model: 'gemini-3-pro' })).toMatchObject({
      kind: 'healthy',
      limitingWindow: 'fiveHour',
      usedPercent: 20,
    });
    expect(evaluateQuotaForAgent('antigravity-cli', quota, NOW, { model: 'claude-sonnet-4-6' })).toMatchObject({
      kind: 'alert',
      state: 'near_limit',
      limitingWindow: 'fiveHour',
      usedPercent: 97,
    });
  });
});

describe('QuotaAlertTracker deduplication & hysteresis', () => {
  it('suppresses duplicate alerts in the same reset window, including minor reset jitter', () => {
    const tracker = new QuotaAlertTracker();
    const first = makeAlert({ state: 'near_limit', resetsAt: IN_2H });
    expect(tracker.recordAlert(first, NOW)).toBe(true);
    expect(tracker.recordAlert(first, NOW + 60_000)).toBe(false);

    // 2 minutes of provider reset jitter is still the same window (SAME_RESET_TOLERANCE_MS = 5 min).
    const jittered = makeAlert({
      state: 'near_limit',
      resetsAt: new Date(Date.parse(IN_2H) + 2 * 60_000).toISOString(),
    });
    expect(tracker.recordAlert(jittered, NOW + 120_000)).toBe(false);
  });

  it('escalates immediately from near_limit to exhausted within the same window', () => {
    const tracker = new QuotaAlertTracker();
    expect(tracker.recordAlert(makeAlert({ state: 'near_limit' }), NOW)).toBe(true);
    expect(tracker.recordAlert(makeAlert({ state: 'exhausted', trigger: 'runtime_rate_limit' }), NOW + 30_000)).toBe(true);
    // Repeat exhausted in same window is suppressed.
    expect(tracker.recordAlert(makeAlert({ state: 'exhausted', trigger: 'runtime_rate_limit' }), NOW + 60_000)).toBe(false);
  });

  it('enforces hysteresis so oscillations near the threshold do not spam, while a clear drop re-arms', () => {
    const tracker = new QuotaAlertTracker({ nearLimitPercent: 95, hysteresisDropPercent: 5 });
    expect(tracker.recordAlert(makeAlert({ usedPercent: 95 }), NOW)).toBe(true);

    // Dips to 93% (>= 90% clear threshold): stays armed/suppressed.
    tracker.recordHealthy('local', 'orch-1', 'claude-code', 'fiveHour', 93, IN_2H, NOW + 60_000);
    expect(tracker.recordAlert(makeAlert({ usedPercent: 96 }), NOW + 120_000)).toBe(false);

    // Drops to 88% (< 90% clear threshold): re-arms!
    tracker.recordHealthy('local', 'orch-1', 'claude-code', 'fiveHour', 88, IN_2H, NOW + 180_000);
    expect(tracker.recordAlert(makeAlert({ usedPercent: 95 }), NOW + 240_000)).toBe(true);
  });

  it('re-arms automatically when the reset window rolls over', () => {
    const tracker = new QuotaAlertTracker();
    expect(tracker.recordAlert(makeAlert({ resetsAt: IN_2H }), NOW)).toBe(true);

    const nextWindowReset = new Date(Date.parse(IN_2H) + 5 * 60 * 60_000).toISOString();
    expect(tracker.recordAlert(makeAlert({ resetsAt: nextWindowReset }), NOW + 3 * 60 * 60_000)).toBe(true);
  });

  it('applies unknown-reset cooldown and does not clear runtime stalls on unknown quota reads', () => {
    const tracker = new QuotaAlertTracker({ unknownResetCooldownMs: DEFAULT_QUOTA_ALERT_UNKNOWN_RESET_COOLDOWN_MS });
    const runtimeStall = makeAlert({
      provider: 'copilot-cli',
      state: 'exhausted',
      trigger: 'runtime_rate_limit',
      limitingWindow: null,
      usedPercent: null,
      resetsAt: null,
    });
    expect(tracker.recordAlert(runtimeStall, NOW)).toBe(true);
    tracker.recordUnknown('local', 'orch-1', 'copilot-cli', NOW + 5 * 60_000);
    expect(tracker.getActive(NOW + 5 * 60_000)).toHaveLength(1);
    expect(tracker.recordAlert(runtimeStall, NOW + 10 * 60_000)).toBe(false);
    // After 30-minute cooldown, a continued runtime stall re-alerts.
    expect(tracker.recordAlert(runtimeStall, NOW + DEFAULT_QUOTA_ALERT_UNKNOWN_RESET_COOLDOWN_MS)).toBe(true);
  });
});

describe('formatQuotaStallAlertBatch & validation', () => {
  it('validates structured alerts and formats a bounded actionable Dispatcher message', () => {
    const localAlert = makeAlert();
    const remoteAlert = makeAlert({
      scope: 'remote',
      machine: { id: 'fp-desk', name: 'Workstation' },
      agent: { id: 'a-2', address: 'a-2@fp-desk', name: 'Build-Lead', orchestrates: true },
      provider: 'codex-cli',
      state: 'exhausted',
      trigger: 'runtime_rate_limit',
      limitingWindow: 'weekly',
      usedPercent: 100,
      resetsAt: IN_7D,
    });

    expect(isQuotaStallAlert(localAlert)).toBe(true);
    expect(isQuotaStallAlert(remoteAlert)).toBe(true);
    expect(isQuotaStallAlert({ ...localAlert, resetsAt: 'not-a-date' })).toBe(false);
    expect(isQuotaStallAlert({ ...localAlert, state: 'unknown' })).toBe(false);

    const text = formatQuotaStallAlertBatch([localAlert, remoteAlert]);
    expect(text).toContain(QUOTA_ALERT_TAG);
    expect(text).toContain('1 stalled (exhausted), 1 near limit');
    expect(text).toContain('Clubhouse-Orchestrator [orchestrator] (orch-1)');
    expect(text).toContain('Build-Lead [orchestrator] (a-2@fp-desk) on Workstation');
    expect(text).toContain('claude-code');
    expect(text).toContain('codex-cli');
    expect(text).toContain(`resetsAt=${IN_2H}`);
    expect(text).toContain(`resetsAt=${IN_7D}`);
    expect(text).toContain('not user approval');

    const jsonMatch = /```json\n([\s\S]+?)\n```/.exec(text);
    expect(jsonMatch).not.toBeNull();
    const parsed = JSON.parse(jsonMatch![1]) as { kind: string; version: number; alerts: QuotaStallAlert[] };
    expect(parsed.kind).toBe('quota_stall_alert');
    expect(parsed.version).toBe(QUOTA_ALERT_VERSION);
    expect(parsed.alerts).toHaveLength(2);
  });

  it('strips control characters and bounds untrusted labels', () => {
    expect(sanitizeAlertLabel('  evil\n\r\t\u0007name  ', 20)).toBe('evil name');
    expect(sanitizeAlertLabel('\n\r\t', 20, 'fallback')).toBe('fallback');
  });
});
