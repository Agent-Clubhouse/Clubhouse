import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { classifyQuota } from '../../shared/helper-routing';
import { AGY_GROUP_QUOTA_WINDOWS, AGY_QUOTA_AS_OF } from '../../shared/__fixtures__/antigravity-group-quota';

vi.mock('../telemetry/local-control', () => ({ getLogDir: () => '/nonexistent-log-dir' }));
vi.mock('./log-settings', () => ({ getSettings: () => ({ enabled: true, namespaces: {}, minLogLevel: 'info' }) }));
vi.mock('./provider-quota', () => ({ readProviderQuota: vi.fn(), forceProviderQuota: vi.fn(), peekQuotaWindowTimes: vi.fn(() => ({})) }));
vi.mock('./quota-history', () => ({ quotaHistory: vi.fn(() => ({})), quotaHistoryV2: vi.fn(() => ({})) }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { forceProviderQuota, readProviderQuota } from './provider-quota';
import { readProviderUsage } from './provider-usage';
import { readUsageRecords, readUsageSummary } from './usage-summary';

const NOW = Date.parse('2026-11-24T12:00:00.000Z');
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-summary-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const line = (meta: Record<string, unknown>, ts = '2026-11-24T10:00:00.000Z') => JSON.stringify({ t: 'diag', ts, ns: 'core:usage', level: 'info', msg: 'Usage turn', meta });
const quota = { state: 'known' as const, source: 'cli_query' as const, asOf: null, limitingWindow: 'weekly' as const, weekly: { usedPercent: 40, resetsAt: null } };

describe('readUsageSummary', () => {
  it.each([false, true])('reports provider availability with named limits for Usage and Dispatcher (all reached: %s)', async (allReached) => {
    const now = AGY_QUOTA_AS_OF;
    const windows = AGY_GROUP_QUOTA_WINDOWS.map((w) => allReached && w.window === 'weekly'
      ? { ...w, limitReached: true, usedPercent: 100 } : w);
    const raw = { ...classifyQuota(windows, now), source: 'cli_query' as const };
    const summary = await readUsageSummary(1, { dir, now, readQuota: async () => raw });
    const view = summary.providers.find((p) => p.id === 'antigravity-cli')!.quota!;
    expect(view.state).toBe(allReached ? 'exhausted' : 'known');
    expect(view.buckets).toContainEqual(expect.objectContaining({
      group: 'Claude and GPT models', limitReached: true, resetsAt: '2026-12-18T19:29:00.000Z',
    }));
    expect(view.resetsAt).toBe(allReached ? raw.resetsAt : undefined);

    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    vi.mocked(readProviderQuota).mockResolvedValue(raw);
    try {
      const report = (await readProviderUsage(1)).providers.find((p) => p.provider === 'antigravity-cli')!;
      expect(report.quota.state).toBe(view.state);
      expect(report.quota.buckets).toContainEqual(expect.objectContaining({
        group: 'Claude and GPT models', remainingPercent: 0, limitReached: true, resetsAt: '2026-12-18T19:29:00.000Z',
      }));
    } finally {
      clock.mockRestore();
      vi.mocked(readProviderQuota).mockReset();
    }
  });

  it('lists every provider, reads limits only where they can be read, and totals usage by provider and role', async () => {
    fs.writeFileSync(path.join(dir, 'telemetry-a.jsonl'), [
      JSON.stringify({ t: 'signal', name: 'other' }),
      line({ agentId: 'a', sessionId: 's', turnId: 't1', provider: 'codex-cli', role: 'helper', input: 100, cachedInput: 90, output: 5 }),
      line({ agentId: 'b', sessionId: 's', turnId: 't1', provider: 'claude-code', role: 'dispatcher', input: 10, output: 1 }),
      line({ agentId: 'c', sessionId: 's', turnId: 't1', provider: 'future-cli', role: 'agent', input: 1, output: 1 }),
      line({ agentId: 'a', sessionId: 's', turnId: 'old', provider: 'codex-cli', role: 'helper', input: 999 }, '2026-11-20T10:00:00.000Z'),
      '{"ns":"core:usage" broken',
    ].join('\n') + '\n');
    const readQuota = vi.fn(async () => quota);
    const summary = await readUsageSummary(1, { dir, now: NOW, readQuota, linesRecorded: true });

    expect(summary.since).toBe('2026-11-24');
    expect(summary.noLines).toBe(false);
    const byId = Object.fromEntries(summary.providers.map((p) => [p.id, p]));
    expect(Object.keys(byId)).toEqual(expect.arrayContaining(['claude-code', 'codex-cli', 'copilot-cli']));
    // Limits are read only for providers with a reader; Copilot's are unknown.
    expect(byId['copilot-cli']).toMatchObject({ quotaKind: 'unknown' });
    expect(byId['copilot-cli'].quota).toBeUndefined();
    expect(readQuota).not.toHaveBeenCalledWith('copilot-cli');
    expect(byId['codex-cli']).toMatchObject({ quotaKind: 'reader', quota, usage: { turns: 1, input: 100, cachedInput: 90, output: 5, reasoning: null } });
    expect(byId['copilot-cli'].usage).toBeUndefined();
    expect(summary.otherProviders).toEqual([expect.objectContaining({ provider: 'future-cli', input: 1 })]);
    expect(summary.roles.map((r) => r.role)).toEqual(['agent', 'dispatcher', 'helper']);
  });

  it('says there are no lines, not zero use, and whether lines are being recorded', async () => {
    const summary = await readUsageSummary(7, { dir, now: NOW, readQuota: vi.fn(async () => quota), linesRecorded: false });
    expect(summary).toMatchObject({ days: 7, since: '2026-11-18', noLines: true, linesRecorded: false, roles: [], otherProviders: [] });
    expect(summary.providers.every((p) => p.usage === undefined)).toBe(true);
  });

  it('a quota read that fails leaves the limit unknown', async () => {
    const summary = await readUsageSummary(1, { dir, now: NOW, readQuota: vi.fn(async () => { throw new Error('boom'); }), linesRecorded: true });
    expect(summary.providers.find((p) => p.id === 'claude-code')?.quota).toBeUndefined();
  });

  it('asks each CLI now only when told to refresh', async () => {
    vi.mocked(readProviderQuota).mockResolvedValue(quota);
    vi.mocked(forceProviderQuota).mockResolvedValue({ quota: { ...quota, weekly: { usedPercent: 41, resetsAt: null } }, outcome: 'ok' });
    const cached = await readUsageSummary(1, { dir, now: NOW, linesRecorded: true });
    expect(forceProviderQuota).not.toHaveBeenCalled();
    expect(cached.providers.find((p) => p.id === 'codex-cli')?.quota?.weekly?.usedPercent).toBe(40);
    vi.mocked(readProviderQuota).mockClear();
    const fresh = await readUsageSummary(1, { dir, now: NOW, refreshQuota: true, linesRecorded: true });
    expect(readProviderQuota).not.toHaveBeenCalled();
    expect(forceProviderQuota).toHaveBeenCalledWith('codex-cli');
    expect(forceProviderQuota).not.toHaveBeenCalledWith('copilot-cli');
    expect(fresh.providers.find((p) => p.id === 'codex-cli')?.quota?.weekly?.usedPercent).toBe(41);
  });

  it.each(['failed', 'timed_out'] as const)('does not present cached Antigravity limits as a successful refresh after %s', async (outcome) => {
    vi.mocked(forceProviderQuota).mockResolvedValue({ quota: { ...quota, asOf: new Date(NOW - 60_000).toISOString() }, outcome });
    const summary = await readUsageSummary(1, { dir, now: NOW, refreshQuota: true });
    const agy = summary.providers.find((p) => p.id === 'antigravity-cli')!;
    expect(agy.quota).toEqual({ state: 'unknown', unknownReason: outcome === 'failed' ? 'read_failed' : 'not_read', source: 'cli_query', asOf: new Date(NOW - 60_000).toISOString() });
    expect(agy.projections).toBeUndefined();
  });

  it('adds where recent readings lead, only for a provider with enough of them', async () => {
    const reset = NOW + 4 * 86_400_000;
    const reading = { ...quota, weekly: { usedPercent: 50, resetsAt: new Date(reset).toISOString() } };
    const history = (id: string) => (id === 'codex-cli' ? { weekly: [[NOW - 3_600_000, 40, reset], [NOW - 1_800_000, 45, reset], [NOW, 50, reset]] as const } : {});
    const summary = await readUsageSummary(1, { dir, now: NOW, readQuota: vi.fn(async () => reading), history: history as never, linesRecorded: true });
    expect(summary.providers.find((p) => p.id === 'codex-cli')?.projections?.weekly).toEqual([expect.objectContaining({ lookback: '2h', outcome: 'runs_out' })]);
    expect(summary.providers.find((p) => p.id === 'claude-code')).not.toHaveProperty('projections');
  });

  it('says when each window it shows was read, since the reading’s own time is only the oldest', async () => {
    const windowTimes = (id: string): Record<string, number> => (id === 'codex-cli' ? { weekly: NOW - 600_000, fiveHour: NOW } : {});
    const summary = await readUsageSummary(1, { dir, now: NOW, readQuota: vi.fn(async () => quota), windowTimes, linesRecorded: true });
    // Only the windows the reading lists: this one has no 5-hour window.
    expect(summary.providers.find((p) => p.id === 'codex-cli')?.windowReadAt).toEqual({ weekly: new Date(NOW - 600_000).toISOString() });
    expect(summary.providers.find((p) => p.id === 'claude-code')).not.toHaveProperty('windowReadAt');
  });

  it('skips files last written before the period and lines stamped before it', async () => {
    const old = path.join(dir, 'telemetry-old.jsonl');
    fs.writeFileSync(old, line({ agentId: 'x', sessionId: 's', turnId: 't', provider: 'codex-cli', role: 'agent', input: 7 }) + '\n');
    const before = new Date(Date.parse('2026-11-20T00:00:00.000Z'));
    fs.utimesSync(old, before, before);
    fs.writeFileSync(path.join(dir, 'telemetry-new.jsonl'), [
      // Before the period and broken: never parsed, so not even counted as malformed.
      '{"t":"diag","ts":"2026-11-23T10:00:00.000Z","ns":"core:usage" broken',
      line({ agentId: 'a', sessionId: 's', turnId: 't1', provider: 'codex-cli', role: 'helper', input: 3, output: 1 }),
    ].join('\n') + '\n');
    const summary = await readUsageSummary(1, { dir, now: NOW, readQuota: vi.fn(async () => quota), linesRecorded: true });
    expect(summary.providers.find((p) => p.id === 'codex-cli')?.usage).toMatchObject({ turns: 1, input: 3 });
    expect(summary.roles).toEqual([expect.objectContaining({ role: 'helper', turns: 1 })]);
    expect(await readUsageRecords(dir, '2026-11-24')).toHaveLength(1);
  });

  it('attaches provider-scoped role attribution without copying global totals', async () => {
    fs.writeFileSync(path.join(dir, 'telemetry-roles.jsonl'), [
      line({ agentId: 'a', sessionId: 's', turnId: 't1', provider: 'codex-cli', role: 'helper', input: 100, output: 10 }),
      line({ agentId: 'b', sessionId: 's', turnId: 't2', provider: 'codex-cli', role: 'orchestrator', input: 50, output: 5 }),
      line({ agentId: 'c', sessionId: 's', turnId: 't3', provider: 'claude-code', role: 'dispatcher', input: 20, output: 2 }),
    ].join('\n') + '\n');
    const summary = await readUsageSummary(1, { dir, now: NOW, readQuota: vi.fn(async () => quota), linesRecorded: true });
    const byId = Object.fromEntries(summary.providers.map((p) => [p.id, p]));

    expect(byId['codex-cli'].roles).toEqual([
      expect.objectContaining({ role: 'helper', turns: 1, input: 100, output: 10 }),
      expect.objectContaining({ role: 'orchestrator', turns: 1, input: 50, output: 5 }),
    ]);
    expect(byId['claude-code'].roles).toEqual([
      expect.objectContaining({ role: 'dispatcher', turns: 1, input: 20, output: 2 }),
    ]);
    // Providers with no logged turns get an honest empty list, never global totals.
    expect(byId['copilot-cli'].roles).toEqual([]);
    expect(byId['antigravity-cli'].roles).toEqual([]);
    expect(summary.roles.map((r) => r.role)).toEqual(['dispatcher', 'helper', 'orchestrator']);
  });

  it('attaches detached, bounded 15-day quotaHistory series for reader providers and omits empty or unknown ones', async () => {
    const reset1 = NOW - 2 * 86_400_000;
    const reset2 = NOW + 5 * 86_400_000;
    const sourceSamples = [
      { at: NOW - 4 * 86_400_000, usedPercent: 30, resetsAt: reset1, activity: { fixedActive: 1, helperActive: 0 } },
      { at: NOW - 3 * 86_400_000, usedPercent: 85, resetsAt: reset1, activity: { fixedActive: 1, helperActive: 2 } },
      { at: NOW - 86_400_000, usedPercent: 15, resetsAt: reset2 },
      { at: NOW, usedPercent: 40, resetsAt: reset2 },
    ];
    const historyV2 = vi.fn((id: string) => (id === 'codex-cli' ? { weekly: sourceSamples } : {}));
    const summary = await readUsageSummary(1, { dir, now: NOW, readQuota: vi.fn(async () => quota), historyV2: historyV2 as never, linesRecorded: true });
    const byId = Object.fromEntries(summary.providers.map((p) => [p.id, p]));

    expect(byId['codex-cli'].quotaHistory).toEqual([
      {
        windowKey: 'weekly',
        label: 'Weekly',
        samples: sourceSamples,
      },
    ]);
    // Detached copy: mutating the source array does not mutate the summary.
    sourceSamples[0].usedPercent = 99;
    expect(byId['codex-cli'].quotaHistory![0].samples[0].usedPercent).toBe(30);
    // Providers with empty history or quotaKind 'unknown' omit quotaHistory.
    expect(byId['claude-code']).not.toHaveProperty('quotaHistory');
    expect(byId['copilot-cli']).not.toHaveProperty('quotaHistory');
    expect(historyV2).not.toHaveBeenCalledWith('copilot-cli', expect.anything());
  });

  it('uniformly thins dense multi-reset 15-day series without truncating the oldest days or endpoints', async () => {
    const DAY_MS = 24 * 60 * 60_000;
    const start = NOW - 15 * DAY_MS;
    const epochs = 200; // >360 boundary-adjacent points across 15 days
    const step = (15 * DAY_MS) / epochs;
    const dense = Array.from({ length: epochs }, (_, e) => {
      const epochStart = Math.round(start + e * step);
      const epochEnd = Math.round(start + (e + 1) * step);
      return [
        { at: epochStart, usedPercent: 5 + (e % 20), resetsAt: epochEnd },
        { at: Math.round(epochStart + step * 0.5), usedPercent: 80, resetsAt: epochEnd },
      ];
    }).flat();
    dense[dense.length - 1] = { at: NOW, usedPercent: 64, resetsAt: NOW + 3_600_000 };

    const historyV2 = vi.fn((id: string) => (id === 'codex-cli' ? { fiveHour: dense } : {}));
    const summary = await readUsageSummary(1, { dir, now: NOW, readQuota: vi.fn(async () => quota), historyV2: historyV2 as never, linesRecorded: true });
    const series = summary.providers.find((p) => p.id === 'codex-cli')?.quotaHistory?.[0];

    expect(series).toBeDefined();
    expect(series!.samples.length).toBeLessThanOrEqual(360);
    expect(series!.samples[0]).toEqual(dense[0]);
    expect(series!.samples[series!.samples.length - 1]).toEqual(dense[dense.length - 1]);
    // Full 15-day span is preserved (never tail-truncated).
    expect(series!.samples[series!.samples.length - 1].at - series!.samples[0].at).toBe(15 * DAY_MS);
  });
});
