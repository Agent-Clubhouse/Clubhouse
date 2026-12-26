import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { HelperRouting, QuotaView } from '../../shared/helper-routing';
import { HELPER_TELEMETRY_LIMITS } from '../../shared/telemetry/helper-usage-contract';
import { passThroughSink } from '../telemetry/__test-utils__/producing-runtime';
import { setLocalSink } from '../telemetry/facade';
import * as ledger from '../telemetry/helper-decision-ledger';
import { _resetHelperUsageForTests, recordHelperDecision } from '../telemetry/helper-usage';
import { getAutoBudgetRules } from './orchestration-settings';
import type { AutoOption } from './helper-start-request';
import { autoDecisionRecord, noCandidate, recordQuota, startDecisionRecord } from './helper-decision-record';

vi.mock('./provider-quota', () => ({ peekQuotaCalibrationPlan: vi.fn() }));
vi.mock('../orchestrators', () => ({ getAllProviders: () => [{ id: 'codex-cli' }, { id: 'claude-code' }] }));
vi.mock('./helper-routing-settings', () => ({ helperRoutingRevision: () => 'r3.1' }));
vi.mock('./orchestration-settings', () => ({ getAutoBudgetRules: vi.fn() }));
vi.mock('./orchestrator-settings', () => ({ getSettings: () => ({ enabled: [] }) }));
afterEach(() => { vi.restoreAllMocks(); });

const now = 1_800_000_000_000;
const quota: QuotaView = { state: 'known', source: 'cli_query', asOf: new Date(now).toISOString() };
const option = (key: string, fields: Partial<AutoOption> = {}): AutoOption => ({
  provider: 'codex-cli', key, pool: key, quota, configuredCell: { model: 'configured', effort: null },
  cell: { cell: { model: key, effort: 'high' }, source: 'custom_mapping', fallback: 'none' },
  ...fields,
});
const args = {
  decisionId: 'decision', now, difficulty: 'hard', orchestratorCli: 'claude-code',
  skipped: {}, load: { 'codex-cli': { live: 2, reserved: 1 } },
} as const;
const routing: HelperRouting = {
  mode: 'auto', balanced: true, decidedAt: quota.asOf!, policyVersion: 1, context: { status: 'none' },
  requested: { provider: 'auto', model: null, effort: null, difficulty: 'hard' },
  resolved: { provider: 'codex-cli', model: 'alpha', effort: 'high', difficulty: 'hard' },
  source: { provider: 'auto', model: 'custom_mapping', effort: 'custom_mapping' },
  reason: 'fair_rotation', fallback: 'none',
};

describe('decision quota', () => {
  it('keeps zeroes, rounds finite readings, drops unknowns and only serializes the chosen model window', () => {
    expect(recordQuota({
      ...quota, weekly: { usedPercent: 0, resetsAt: new Date(0).toISOString() },
      fiveHour: { usedPercent: 95.678, resetsAt: 'invalid', limitReached: true },
      otherWindows: [{ usedPercent: Infinity, resetsAt: null }],
      modelWindows: [
        { name: 'ALPHA', usedPercent: 2, resetsAt: null },
        { name: 'private', usedPercent: 5, resetsAt: null },
      ],
    }, 'Alpha')).toStrictEqual({
      state: 'known', quality: 'fresh', source: 'cli_query', asOfMs: now,
      windows: [
        { name: 'weekly', usedBp: 0, resetsAtMs: 0 }, { name: 'fiveHour', usedBp: 9568, limitReached: true },
        { name: 'other' }, { name: 'model', usedBp: 200 },
      ],
    });
  });

  it('distinguishes a stale reading from a missing reading without inventing windows', () => {
    const stale = { ...quota, state: 'unknown', unknownReason: 'stale' } as const;
    expect(recordQuota(stale, 'alpha')).toStrictEqual({
      state: 'unknown', source: quota.source, unknownReason: 'stale', asOfMs: now, quality: 'stale',
    });
    expect(recordQuota({ state: 'unknown', source: 'none', asOf: null }, 'alpha')).toStrictEqual({
      state: 'unknown', source: 'none', quality: 'unknown',
    });
  });
});

describe('Auto receipts', () => {
  it('isolates a chosen pool from a sibling exclusion and records zero rank, load and rotation indices', () => {
    const record = autoDecisionRecord({
      ...args, routing, options: [option('alpha'), option('beta')], taskProfile: 'review',
      skipped: { 'codex-cli': 'quota_exhausted', 'claude-code': 'cli_disabled' },
      keySkipped: { beta: 'cooling_down' }, cooldownCleared: { 'codex-cli': 'later_reset' },
      decision: {
        ok: true, key: 'alpha', provider: 'codex-cli', reason: 'fair_rotation', basis: 'weekly_used', tier: 'headroom',
        evaluations: [{ provider: 'codex-cli', key: 'alpha', verified: true, load: 3, tier: 'headroom', rank: 0,
          score: { basis: 'weekly_used', weeklyUsedBp: 450 } }],
        tie: { set: ['alpha', 'other'], cursorKey: 'rotation', byLoad: true, bandBp: 0, cursorBefore: 'other', cursorAfter: 'alpha' },
      },
    });
    expect(record).toMatchObject({
      outcome: 'chosen', resolved: routing.resolved, requested: routing.requested, source: routing.source, reason: routing.reason,
      taskProfile: 'review', mappingKind: 'custom', mappingRevision: 'r3.1', settings: { enabledProviders: 2 },
      tie: { setSize: 2, reason: 'rotation', cursorBefore: 1, cursorAfter: 0 },
      candidates: [
        { pool: 'alpha', eligible: true, chosen: true, tier: 0, load: args.load['codex-cli'], cooldownClearedReason: 'later_reset',
          mapped: { model: 'alpha', effort: 'high', verified: true }, score: { weeklyUsedBp: 450, rank: 0 } },
        { pool: 'beta', eligible: false, excluded: 'cooling_down' },
        { provider: 'claude-code', eligible: false, excluded: 'cli_disabled', load: { live: 0, reserved: 0 } },
      ],
    });
    expect(record.candidates[1]).not.toHaveProperty('chosen');
    expect(record).not.toHaveProperty('refusalCode');
  });

  it('fingerprints effective cells independently of enumeration order and load', () => {
    const options = [option('z'), option('a')];
    const first = autoDecisionRecord({ ...args, options });
    const changed = option('z');
    changed.cell.cell.effort = null;
    expect(autoDecisionRecord({ ...args, options: [changed, option('a')] }).mappingFingerprint).not.toBe(first.mappingFingerprint);
    expect(first.mappingFingerprint).toMatch(/^[a-f0-9]{16}$/);
    expect(autoDecisionRecord({ ...args, options: [...options].reverse(), load: {} }).mappingFingerprint).toBe(first.mappingFingerprint);
    expect(autoDecisionRecord({ ...args, options: [option('b'), option('a')] }).mappingFingerprint).not.toBe(first.mappingFingerprint);
  });

  it('reports mixed and unverified mappings with the active budget thresholds', () => {
    const custom = option('alpha');
    const builtin = option('beta');
    builtin.cell.source = 'builtin_mapping';
    builtin.cell.fallback = 'model_unverified';
    expect(autoDecisionRecord({ ...args, options: [] })).toMatchObject({
      mappingKind: 'none', thresholds: { quotaLowBp: 8000, quotaNearLimitBp: 9500, quotaStaleMs: 900000 },
    });
    vi.mocked(getAutoBudgetRules).mockReturnValueOnce({ mode: 'invalid' });
    const record = autoDecisionRecord({ ...args, options: [custom, builtin] });
    expect(record.mappingKind).toBe('mixed');
    expect(record.candidates[1].mapped?.verified).toBe(false);
    expect(record.settings?.autoBudgetMode).toBe('invalid');
    expect(record.thresholds).toStrictEqual({ quotaLowBp: 8000, quotaStaleMs: 900000 });
  });

  it('prefers policy evidence, keeps pool refusals distinct and limits display labels', () => {
    const limited = { ...quota, limitingWindow: 'weekly' } as const;
    const pool = 'a\n' + 'x'.repeat(70);
    const result = noCandidate('hard', { 'codex-cli': 'cli_disabled' }, [
      option('a', { pool, quota: limited }), option('b', { quota: limited }), option('c', { quota: limited }),
    ], undefined, {
      keySkipped: { a: 'cooling_down', b: 'auto_reserve', c: 'cooling_down' },
      poolSkips: [{ provider: 'claude-code', pool: 'only', code: 'no_valid_mapping' }],
      decision: { ok: false, basis: 'weekly_used', evaluations: [{
        key: 'a', provider: 'codex-cli', excluded: 'quota_exhausted', blockingWindow: 'model:alpha',
        score: { basis: 'unmeasured' }, verified: true, load: 0,
      }] },
    });
    expect(result.userReason).toContain(`codex-cli (a ${'x'.repeat(62)}): The provider reports its limit reached (model:alpha)`);
    expect(result.userReason).toContain('codex-cli (b): Auto’s configured reserve would be reached (Weekly limit)');
    expect(result.userReason).toContain('codex-cli (c): It failed to start recently');
    expect(result.userReason).not.toContain('It failed to start recently (Weekly limit)');
    expect(result.userReason).not.toContain('codex-cli:');
    expect(result.message).not.toContain('Read the current mappings');
    expect(result.decision?.candidates).toMatchObject([
      { pool, excluded: 'quota_exhausted', excludedWindow: 'model:alpha' },
      { pool: 'b', excluded: 'auto_reserve', excludedWindow: 'weekly' },
      { pool: 'c', excluded: 'cooling_down' },
      { provider: 'claude-code', pool: 'only', excluded: 'no_valid_mapping' },
    ]);
    expect(result.decision?.candidates[2]).not.toHaveProperty('excludedWindow');
  });

  it('explains the blocking window and mapping change without inventing a choice', () => {
    const result = noCandidate('medium', { 'claude-code': 'mapping_changed' }, [
      option('alpha', { quota: { ...quota, state: 'near_limit', limitingWindow: 'fiveHour' } }),
    ], 'claude-code', { now });
    expect(result.code).toBe('no_candidate');
    expect(result.message).toContain('Read the current mappings');
    expect(result.userReason).toContain('codex-cli (alpha): Close to its limit (5-hour limit)');
    expect(result.decision).toMatchObject({
      decidedAtMs: now, outcome: 'refused', refusalCode: 'no_candidate', fallback: 'candidate_skipped',
      resolved: { provider: null, model: null, effort: null, difficulty: 'medium' },
      candidates: [{ excluded: 'quota_near_limit', excludedWindow: 'fiveHour' }, { excluded: 'mapping_changed' }],
    });
    expect(result.decision).not.toHaveProperty('source');
    expect(result.decision).not.toHaveProperty('reason');
  });
});

it('records an inherited launch without claiming that Auto compared providers', () => {
  const record = startDecisionRecord(undefined, { provider: 'codex-cli', model: 'alpha' }, now);
  expect(record).toMatchObject({
    decidedAtMs: now, mode: 'explicit', outcome: 'chosen', candidates: [], source: { provider: 'orchestrator' },
    requested: { provider: null, model: null, effort: null, difficulty: null },
    resolved: { provider: 'codex-cli', model: 'alpha', effort: null, difficulty: null },
  });
});

it('preserves the routing snapshot over launch defaults and never invents an unnamed provider', () => {
  const preset: HelperRouting = { ...routing, mode: 'preset', balanced: false, reason: 'preset_on_cli', policyVersion: 42 };
  const record = startDecisionRecord(preset, { provider: 'different' }, now);
  expect(record).toMatchObject({
    policyVersion: 42, mode: 'preset', reason: preset.reason, fallback: preset.fallback, source: preset.source,
    requested: preset.requested, resolved: preset.resolved, candidates: [],
  });
  const empty = startDecisionRecord(undefined, {}, now);
  expect(empty).not.toHaveProperty('source');
  expect(empty.decisionId).not.toEqual(record.decisionId);
});

it('bounds candidate events and persists only the chosen helper join across a restart', async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'decision-')));
  const file = path.join(root, 'ledger.json');
  const event = vi.fn();
  const limit = HELPER_TELEMETRY_LIMITS.maxCandidatesPerDecision;
  try {
    setLocalSink({ ...passThroughSink(), event });
    ledger.configureLedger({ file });
    const options = [option('alpha'), ...Array.from({ length: limit }, (_, i) => option('private-pool-' + i))];
    const record = autoDecisionRecord({ ...args, routing, options, taskProfile: 'review' });
    expect(record.candidates.length).toBeGreaterThan(limit);
    recordHelperDecision({ ...record, helperId: 'helper' });
    await ledger.flushLedger();
    expect(event.mock.calls.filter(([name]) => name === 'clubhouse.helper.decision.candidate')).toHaveLength(limit);
    expect(fs.readFileSync(file, 'utf8')).not.toContain('private-pool-');
    _resetHelperUsageForTests();
    ledger.configureLedger({ file });
    expect(ledger.getEntryByDecision(record.decisionId)).toMatchObject({
      helperId: 'helper', ...routing.resolved, decidedAtMs: now, mappingFingerprint: record.mappingFingerprint,
      taskProfile: 'review', spawn: 'orphaned',
    });
    expect(ledger.getEntryByDecision('unknown')).toBeUndefined();
  } finally {
    await ledger.flushLedger();
    _resetHelperUsageForTests();
    setLocalSink(null);
    removeTestTempDirSync(root);
  }
});
