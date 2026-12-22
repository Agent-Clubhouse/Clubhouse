import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { app } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { QuotaView } from '../../shared/helper-routing';
import { SAME_RESET_TOLERANCE_MS } from '../../shared/quota-pace';
import type { TelAttr } from '../../shared/telemetry/attributes';
import { passThroughSink } from '../telemetry/__test-utils__/producing-runtime';
import { abortPending, setLocalSink } from '../telemetry/facade';
import * as ledger from '../telemetry/helper-decision-ledger';
import { _resetHelperUsageForTests, recordQuotaSample } from '../telemetry/helper-usage';
import { observeHelperBurn, predictHelperBurn, type ForecastEntry } from './helper-auto-forecast';
import { QuotaPacingTracker, _resetQuotaPacingForTesting } from './helper-quota-pacing';
import { quotaHistory, recordQuotaHistory } from './quota-history';
import { QuotaReadingSeries, quotaWindowDelta, type QuotaReading } from './quota-reading-series';
import { _resetQuotaStallMonitorForTesting, _setQuotaStallMonitorDepsForTesting, startQuotaStallMonitor } from './quota-stall-monitor';
import type { ProviderQuotaSignal } from './provider-quota';
import { resetAllSettingsStoresForTests } from './settings-store';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
// recordQuotaHistory never waits for the disk, so the replay waits for the store's own writes before removing its folder.
const writes = vi.hoisted(() => [] as Promise<void>[]);
vi.mock('./settings-store', async (original) => {
  const real = await original<typeof import('./settings-store')>();
  return { ...real, createSettingsStore: (...args: Parameters<typeof real.createSettingsStore>) => {
    const store = real.createSettingsStore(...args);
    return { ...store, save: (...save: Parameters<typeof store.save>) => { const saved = store.save(...save); writes.push(saved); return saved; } };
  } };
});

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const WEEK_RESET = NOW + 5 * 24 * 60 * MINUTE;
const FIVE_RESET = NOW + 4 * 60 * MINUTE;
const reading = (atMs: number, usedBp: number | undefined, resetsAtMs: number | null): QuotaReading => ({ atMs, usedBp, resetsAtMs });

describe('quota reading series', () => {
  const both = (weekly: number, five: number) => ({
    weekly: { usedBp: weekly, resetsAtMs: WEEK_RESET }, fiveHour: { usedBp: five, resetsAtMs: FIVE_RESET },
  });

  it('compares each reading with the one before it, per account', () => {
    const series = new QuotaReadingSeries();
    expect(series.recordTogether('a', 10, both(100, 1000))).toEqual({});
    expect(series.recordTogether('b', 15, both(700, 7000))).toEqual({});
    expect(series.recordTogether('a', 30, both(200, 2000))).toMatchObject({
      weekly: { sameWindow: true, deltaBp: 100, spanMs: 20 }, fiveHour: { sameWindow: true, deltaBp: 1000, spanMs: 20 },
    });
    expect(series.recordTogether('a', 40, both(250, 2000))).toMatchObject({ weekly: { deltaBp: 50 }, fiveHour: { deltaBp: 0 } });
  });

  it('ignores a duplicate or out-of-order reading', () => {
    const series = new QuotaReadingSeries();
    series.recordTogether('a', 10, both(100, 1000));
    expect(series.recordTogether('a', 10, both(900, 9000))).toBeUndefined();
    expect(series.recordTogether('a', 9, both(900, 9000))).toBeUndefined();
    expect(series.recordTogether('a', 11, both(200, 2000))).toMatchObject({ weekly: { deltaBp: 100, spanMs: 1 } });
  });

  it('records windows read together all or none', () => {
    const series = new QuotaReadingSeries();
    series.recordTogether('a', 20, { fiveHour: { usedBp: 1500, resetsAtMs: FIVE_RESET } });
    expect(series.recordTogether('a', 20, both(900, 9000))).toBeUndefined();
    expect(series.recordTogether('a', 30, both(200, 2000))).toEqual({
      fiveHour: expect.objectContaining({ deltaBp: 500, spanMs: 10 }),
    });
  });

  it('starts over for a forgotten account, or for all when cleared', () => {
    const series = new QuotaReadingSeries();
    series.recordTogether('a', 10, both(100, 1000));
    series.recordTogether('b', 10, both(100, 1000));
    series.forget('a');
    expect(series.recordTogether('a', 5, both(100, 1000))).toEqual({});
    series.clear();
    expect(series.recordTogether('b', 5, both(100, 1000))).toEqual({});
  });

  it('calls resets within the tolerance one window', () => {
    const before = reading(0, 500, WEEK_RESET);
    const at = (resetsAtMs: number, toleranceMs?: number) => quotaWindowDelta(before, reading(1, 400, resetsAtMs), toleranceMs);
    expect(at(WEEK_RESET + SAME_RESET_TOLERANCE_MS)).toEqual({ previous: before, sameWindow: true, deltaBp: -100, spanMs: 1 });
    expect(at(WEEK_RESET - SAME_RESET_TOLERANCE_MS).sameWindow).toBe(true);
    expect(at(WEEK_RESET + SAME_RESET_TOLERANCE_MS + 1).sameWindow).toBe(false);
    expect(at(WEEK_RESET + 1, 0).sameWindow).toBe(false);
    expect(at(WEEK_RESET, 0).sameWindow).toBe(true);
  });

  it('handles a missing reset or percentage', () => {
    expect(quotaWindowDelta(reading(0, 1, null), reading(1, 2, null)).sameWindow).toBe(true);
    expect(quotaWindowDelta(reading(0, 1, null), reading(1, 2, WEEK_RESET)).sameWindow).toBe(false);
    expect(quotaWindowDelta(reading(0, 1, WEEK_RESET), reading(1, 2, null)).sameWindow).toBe(false);
    expect(quotaWindowDelta(reading(0, undefined, null), reading(1, 2, null))).not.toHaveProperty('deltaBp');
  });
});

/**
 * One sequence through every consumer: a normal advance, a reset restated three
 * minutes later, a repeat of that reading's timestamp, then a new 5-hour window.
 * The expected values are what each consumer gave before #5472.
 */
describe('replay across quota consumers', () => {
  interface Step { at: number; asOf: number; week: number; five: number; weekReset: number; fiveReset: number }
  const steps: Step[] = [
    { at: 0, asOf: 0, week: 10, five: 96, weekReset: WEEK_RESET, fiveReset: FIVE_RESET },
    { at: 10, asOf: 10, week: 13, five: 97, weekReset: WEEK_RESET, fiveReset: FIVE_RESET },
    { at: 20, asOf: 20, week: 14, five: 98, weekReset: WEEK_RESET + 3 * MINUTE, fiveReset: FIVE_RESET + 3 * MINUTE },
    { at: 21, asOf: 20, week: 16, five: 98, weekReset: WEEK_RESET + 3 * MINUTE, fiveReset: FIVE_RESET + 3 * MINUTE },
    { at: 30, asOf: 30, week: 15, five: 99, weekReset: WEEK_RESET, fiveReset: FIVE_RESET + 60 * MINUTE },
  ];
  const time = (minutes: number) => NOW + minutes * MINUTE;
  const view = (s: Step): QuotaView => ({
    state: 'known', source: 'cli_query', asOf: new Date(time(s.asOf)).toISOString(),
    limitingWindow: 'fiveHour', resetsAt: new Date(s.fiveReset).toISOString(),
    weekly: { usedPercent: s.week, resetsAt: new Date(s.weekReset).toISOString() },
    fiveHour: { usedPercent: s.five, resetsAt: new Date(s.fiveReset).toISOString() },
  });

  let dir: string;
  let now: number;
  const setNow = (ms: number) => { now = ms; vi.setSystemTime(ms); };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    setNow(NOW);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-replay-'));
    vi.spyOn(app, 'getPath').mockReturnValue(dir);
    resetAllSettingsStoresForTests();
    _resetQuotaPacingForTesting();
  });

  afterEach(async () => {
    await Promise.allSettled(writes.splice(0));
    await ledger.flushLedger();
    await _resetQuotaStallMonitorForTesting();
    _setQuotaStallMonitorDepsForTesting(null);
    _resetHelperUsageForTests();
    setLocalSink(null);
    abortPending();
    vi.restoreAllMocks();
    vi.useRealTimers();
    removeTestTempDirSync(dir);
  });

  it('keeps the same history, and loads a saved file unchanged', async () => {
    const file = path.join(dir, 'usage-quota-history.json');
    fs.writeFileSync(file, JSON.stringify({ providers: { 'claude-code': { weekly: [[time(-60), 8, WEEK_RESET]] } } }));
    for (const s of steps) {
      setNow(time(s.at));
      recordQuotaHistory('claude-code', [
        { name: 'week', usedPercent: s.week, resetsAt: s.weekReset, asOf: time(s.asOf) },
        { name: '5h', usedPercent: s.five, resetsAt: s.fiveReset, asOf: time(s.asOf) },
      ], now);
    }
    await Promise.all(writes.splice(0));
    const kept: ReturnType<typeof quotaHistory> = {
      weekly: [[time(-60), 8, WEEK_RESET], [time(0), 10, WEEK_RESET], [time(10), 13, WEEK_RESET], [time(20), 14, WEEK_RESET], [time(30), 15, WEEK_RESET]],
      fiveHour: [[time(0), 96, FIVE_RESET], [time(10), 97, FIVE_RESET], [time(20), 98, FIVE_RESET], [time(30), 99, FIVE_RESET + 60 * MINUTE]],
    };
    expect(quotaHistory('claude-code')).toEqual(kept);
    // The file itself was rewritten in the current shape, and reads back the same.
    const rows = (window: string) => kept[window].map(([at, usedPercent, resetsAt]) => ({ at, usedPercent, resetsAt }));
    expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({
      version: 2, pacingCohorts: [], providers: { 'claude-code': { weekly: rows('weekly'), fiveHour: rows('fiveHour') } },
    });
    resetAllSettingsStoresForTests();
    expect(quotaHistory('claude-code')).toEqual(kept);
  });

  it('raises the same desktop alerts', () => {
    let listener: ((signal: ProviderQuotaSignal) => void) | undefined;
    let latest = view(steps[0]);
    const sendNotification = vi.fn();
    _setQuotaStallMonitorDepsForTesting({
      now: () => now,
      selfMachine: () => ({ id: 'fp-self', name: 'Studio' }),
      runningLocalDurableAgents: () => [],
      peekProviderQuota: () => latest,
      isSyntheticQuotaReset: () => false,
      onProviderQuotaSignal: (l) => { listener = l; return () => {}; },
      onAppEvent: () => () => {},
      onRemoteHelperRoutingRead: () => () => {},
      getAutoBudgetSetting: () => undefined,
      getNotificationSettings: () => ({ enabled: true, playSound: true }),
      sendNotification,
      recordQuotaAlertTelemetry: () => {},
    });
    startQuotaStallMonitor();
    const sent = steps.map((s) => {
      setNow(time(s.at));
      latest = view(s);
      listener!({ kind: 'quota_updated', providerId: 'claude-code', source: 'cli_query', now });
      return sendNotification.mock.calls.length;
    });
    expect(sent).toEqual([1, 1, 1, 1, 2]);
  });

  it('learns the same pacing pairs', () => {
    const tracker = new QuotaPacingTracker([], NOW);
    for (const s of steps) tracker.observe('claude-code', view(s), undefined, time(s.at));
    expect(tracker.exportCohorts(time(30))).toEqual([{
      provider: 'claude-code', plan: 'unknown', modelGroup: 'default', touchedAtMs: time(30),
      pairs: [{ atMs: time(10), delta5hBp: 100, deltaWeeklyBp: 300 }, { atMs: time(20), delta5hBp: 100, deltaWeeklyBp: 100 }],
    }]);
    expect(tracker.ratioFor('claude-code', undefined, undefined, time(30))).toMatchObject({ source: 'default', observedFiveHourBp: 200, pairs: 2 });
  });

  it('attributes forecast burn only to a reading naming the baseline resets exactly', () => {
    const entry: ForecastEntry = { decisionId: 'd', decidedAtMs: NOW, provider: 'claude-code', model: 'opus', effort: 'high', difficulty: 'hard', spawn: 'started' };
    entry.forecast = predictHelperBurn(entry, [], NOW, {
      state: 'known', source: 'cli_query', quality: 'fresh', asOfMs: NOW,
      windows: [{ name: 'weekly', usedBp: 1000, resetsAtMs: WEEK_RESET }, { name: 'fiveHour', usedBp: 9600, resetsAtMs: FIVE_RESET }],
    });
    entry.forecastRun = { startedMs: NOW, endedMs: time(1), usageSamples: 1, usable: true };
    const outcomes = steps.map((s) => observeHelperBurn(entry, [entry], view(s)));
    expect(outcomes.map((o) => o?.reason)).toEqual([undefined, 'observed', 'reset', 'reset', 'reset']);
    expect(outcomes[1]).toMatchObject({ weekly: { observedBp: 300 }, fiveHour: { observedBp: 100 } });
  });

  it('emits the same telemetry samples', () => {
    const samples: Array<Record<string, unknown>> = [];
    _resetHelperUsageForTests({ now: () => now });
    ledger.configureLedger({ file: path.join(dir, 'ledger.json'), now: () => now });
    setLocalSink({
      ...passThroughSink('standard'),
      event: (name: string, attrs: TelAttr[] = []) => {
        if (name === 'clubhouse.helper_quota.sample') samples.push(Object.fromEntries(attrs.map((a) => [a.key, a.value])));
      },
    });
    for (const s of steps) {
      setNow(time(s.at));
      recordQuotaSample('claude-code', view(s));
    }
    const column = (name: string) => samples.map((s) => s[`clubhouse.helper_quota.${name}`]);
    expect(column('trigger')).toEqual(['first', 'window_change', 'window_change', 'window_change']);
    expect(column('reset_between')).toEqual([undefined, false, true, true]);
    expect(column('weekly_delta_bp')).toEqual([undefined, 300, undefined, undefined]);
    expect(column('five_hour_delta_bp')).toEqual([undefined, 100, undefined, undefined]);
    expect(column('delta_span_ms')).toEqual([undefined, 10 * MINUTE, 10 * MINUTE, 10 * MINUTE]);
  });
});
