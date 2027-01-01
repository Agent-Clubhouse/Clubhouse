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
import { recordUsageTurn, startUsageStore, _resetUsageStoreForTesting } from './usage-attribution-store';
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

  it('counts this computer’s calendar days when asked to, and UTC days otherwise', async () => {
    vi.stubEnv('TZ', 'America/Chicago');
    try {
      const turn = (id: string, ts: string) => line({ recordId: id, agentId: id, provider: 'codex-cli', output: 1 }, ts);
      fs.writeFileSync(path.join(dir, 'telemetry-a.jsonl'), [
        turn('yesterday', '2026-12-31T05:59:00.000Z'), turn('morning', '2026-12-31T06:05:00.000Z'), turn('night', '2027-01-01T05:00:00.000Z'),
      ].join('\n') + '\n');
      const now = Date.parse('2026-12-31T23:33:00-06:00');
      const read = (localDays: boolean) => readUsageSummary(1, { dir, now, localDays, readQuota: async () => quota, linesRecorded: true });
      const local = await read(true);
      expect(local).toMatchObject({ since: '2026-12-31', sinceAt: '2026-12-31T06:00:00.000Z' });
      expect(local.providers.find((p) => p.id === 'codex-cli')?.usage?.turns).toBe(2);
      const utc = await read(false);
      expect(utc.since).toBe('2027-01-01');
      expect(utc.sinceAt).toBeUndefined();
      expect(utc.providers.find((p) => p.id === 'codex-cli')?.usage?.turns).toBe(1);
    } finally {
      vi.unstubAllEnvs();
    }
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

  describe('with the usage store', () => {
    let storeDir: string;
    beforeEach(() => { storeDir = path.join(dir, 'usage'); fs.mkdirSync(storeDir); });
    const track = (since: string, extra = {}) => fs.writeFileSync(path.join(storeDir, 'tracking.json'), JSON.stringify({ version: 1, since, ...extra }));
    const log = (name: string, ts: string) => fs.writeFileSync(path.join(dir, name), `${JSON.stringify({ t: 'diag', ts, ns: 'core:mcp', msg: 'x' })}\n`);
    const read = (days: 1 | 7 = 7) => readUsageSummary(days, { dir, storeDir, now: NOW, readQuota: vi.fn(async () => quota), linesRecorded: true });

    it('adds stored and logged turns, counting a turn in both once', async () => {
      const both = { recordId: 'r1', agentId: 'a', sessionId: 's', turnId: 'turn-1', provider: 'codex-cli', role: 'helper', input: 3, output: 1 };
      fs.writeFileSync(path.join(storeDir, 'usage-2026-11-24.jsonl'), `\n${line(both)}\n`);
      fs.writeFileSync(path.join(storeDir, 'usage-2026-11-17.jsonl'), `${line({ ...both, recordId: 'r0' }, '2026-11-17T10:00:00.000Z')}\n`);
      fs.writeFileSync(path.join(dir, 'telemetry-a.jsonl'), [
        line(both, '2026-11-24T10:00:00.003Z'),
        line({ ...both, recordId: undefined, turnId: 'turn-9', input: 5 }, '2026-11-20T10:00:00.000Z'),
      ].join('\n') + '\n');
      expect((await read()).providers.find((p) => p.id === 'codex-cli')?.usage).toMatchObject({ turns: 2, input: 8, output: 2 });
    });

    it('covers days without turns while recording was on', async () => {
      track('2026-11-10T08:00:00.000Z');
      expect(await read()).toMatchObject({ since: '2026-11-18', coverageStart: '2026-11-10', partialHistory: false, noLines: true });
    });

    it('reads other namespaces\' lines as no evidence of usage', async () => {
      log('telemetry-2026-11-12T10-00-00.000.jsonl', '2026-11-19T10:00:00.000Z');
      const summary = await read();
      expect(summary.partialHistory).toBe(true);
      expect(summary).not.toHaveProperty('coverageStart');
    });

    const usage = (ts: string, turnId = ts) => line({ agentId: 'a', sessionId: 's', turnId, provider: 'codex-cli', output: 1 }, ts);
    const drop = (n: number) => JSON.stringify({ t: 'diag', ts: '2026-11-21T10:00:00.000Z', ns: 'core:usage', msg: 'Usage lines dropped over the hourly limit', meta: { dropped: n } });
    const put = (name: string, ...content: string[]) => fs.writeFileSync(path.join(dir, name), `${content.join('\n')}\n`);

    it.each([
      ['a rotated first file', () => { put('telemetry-2026-11-20T10-00-00.000.9.jsonl', usage('2026-11-22T10:00:00.000Z')); put('telemetry-2026-11-20T10-00-00.000.10.jsonl', usage('2026-11-23T10:00:00.000Z')); }],
      ['a missing later file', () => { put('telemetry-2026-11-20T10-00-00.000.jsonl', usage('2026-11-20T10:00:00.000Z')); put('telemetry-2026-11-20T10-00-00.000.2.jsonl', usage('2026-11-22T10:00:00.000Z')); }],
      ['usage lines over the hourly limit', () => put('telemetry-2026-11-20T10-00-00.000.jsonl', usage('2026-11-20T10:00:00.000Z'), drop(5), usage('2026-11-22T10:00:00.000Z'))],
      ['lines the recorder dropped', () => put('telemetry-2026-11-20T10-00-00.000.jsonl', usage('2026-11-20T10:00:00.000Z'), '{"t":"dropped","ts":"2026-11-21T10:00:00.000Z","traces":0,"logs":0,"lines":0,"diag":3}', usage('2026-11-22T10:00:00.000Z'))],
    ])('starts coverage after %s, not at an older fragment', async (_what, write) => {
      put('telemetry-2026-11-19T10-00-00.000.jsonl', usage('2026-11-19T10:00:00.000Z'));
      write();
      track('2026-11-24T09:00:00.000Z');
      expect(await read()).toMatchObject({ coverageStart: '2026-11-22', partialHistory: true });
    });

    it('is partial when recording began partway through the first day asked for', async () => {
      track('2026-11-24T09:00:00.000Z');
      expect(await read(1)).toMatchObject({ since: '2026-11-24', coverageStart: '2026-11-24', partialHistory: true });
    });

    it('lets older usage lines move the start back, but not vouch for a period or cross a break', async () => {
      put('telemetry-2026-11-18T00-00-00.000.jsonl', usage('2026-11-18T00:00:00.000Z'));
      track('2026-11-21T09:00:00.000Z');
      expect(await read()).toMatchObject({ coverageStart: '2026-11-18', partialHistory: true });
      track('2026-11-21T09:00:00.000Z', { resumed: true });
      expect(await read()).toMatchObject({ coverageStart: '2026-11-21', partialHistory: true });
    });

    it.each([
      ['a noted break', { version: 1, broken: true }],
      ['an unknown version', { version: 2, since: '2026-11-10T08:00:00.000Z' }],
      ['no version', { since: '2026-11-10T08:00:00.000Z' }],
    ])('is partial, and joins no logs, with %s in the marker', async (_what, marker) => {
      put('telemetry-2026-11-18T00-00-00.000.jsonl', usage('2026-11-18T00:00:00.000Z'));
      fs.writeFileSync(path.join(storeDir, 'tracking.json'), JSON.stringify(marker));
      const summary = await read();
      expect(summary.partialHistory).toBe(true);
      expect(summary).not.toHaveProperty('coverageStart');
    });

    it('is partial while recording is off, whatever the store covers', async () => {
      track('2026-11-10T08:00:00.000Z');
      const summary = await readUsageSummary(7, { dir, storeDir, now: NOW, readQuota: vi.fn(async () => quota), linesRecorded: false });
      expect(summary).toMatchObject({ coverageStart: '2026-11-10', partialHistory: true });
    });

    it('counts a turn at midnight on one day only, though the log stamped it later', async () => {
      const turn = { recordId: 'r1', at: '2026-11-23T23:59:59.999Z', agentId: 'a', sessionId: 's', provider: 'codex-cli', output: 1 };
      fs.writeFileSync(path.join(storeDir, 'usage-2026-11-23.jsonl'), `${line(turn, turn.at)}\n`);
      put('telemetry-a.jsonl', line(turn, '2026-11-24T00:00:00.002Z'));
      const of = async (now: number) => (await readUsageSummary(1, { dir, storeDir, now, readQuota: vi.fn(async () => quota), linesRecorded: true })).providers.find((p) => p.id === 'codex-cli')?.usage?.turns;
      expect([await of(Date.parse(turn.at)), await of(NOW)]).toEqual([1, undefined]);
    });

    describe('with a damaged day', () => {
      const good = () => line({ recordId: 'r1', agentId: 'a', sessionId: 's', provider: 'codex-cli', output: 1 }, '2026-11-20T10:00:00.000Z');
      beforeEach(() => {
        track('2026-11-10T08:00:00.000Z');
        fs.writeFileSync(path.join(storeDir, 'usage-2026-11-23.jsonl'), `${line({ recordId: 'r2', agentId: 'a', provider: 'codex-cli', output: 1 }, '2026-11-23T10:00:00.000Z')}\n`);
      });
      const day = (text: string, name = 'usage-2026-11-20.jsonl') => fs.writeFileSync(path.join(storeDir, name), text);

      it.each([
        ['cut short', '{"ts":"2026-11-20T09'],
        ['that is no turn', '{"ts":"2026-11-20T09:00:00.000Z","ns":"core:usage","msg":"Usage turn"}'],
      ])('counts the rest, but starts history the day after a line %s', async (_what, bad) => {
        day(`${bad}\n${good()}\n`);
        const summary = await read();
        expect(summary).toMatchObject({ coverageStart: '2026-11-21', partialHistory: true });
        expect(summary.providers.find((p) => p.id === 'codex-cli')?.usage?.turns).toBe(2);
      });

      it('starts history the day after a file it cannot read', async () => {
        fs.mkdirSync(path.join(storeDir, 'usage-2026-11-20.jsonl'));
        const summary = await read();
        expect(summary).toMatchObject({ coverageStart: '2026-11-21', partialHistory: true });
        expect(summary.providers.find((p) => p.id === 'codex-cli')?.usage?.turns).toBe(1);
      });

      it('names no start when the damage is today', async () => {
        day('{"ts', 'usage-2026-11-24.jsonl');
        const summary = await read();
        expect(summary.partialHistory).toBe(true);
        expect(summary).not.toHaveProperty('coverageStart');
      });

      it('is whole again once the damaged day is out of the period', async () => {
        day('{"ts\n');
        expect(await read(1)).toMatchObject({ partialHistory: false });
      });
    });

    it('takes a turn, at its own time, as the only sign the logs cover a day', async () => {
      const other = (msg: string) => JSON.stringify({ t: 'diag', ts: '2026-11-19T10:00:00.000Z', ns: 'core:usage', msg, meta: {} });
      put('telemetry-2026-11-19T10-00-00.000.jsonl', other('Usage session started'), other('Usage session total'),
        line({ recordId: 'r1', at: '2026-11-20T23:59:59.999Z', provider: 'codex-cli' }, '2026-11-21T00:00:00.002Z'));
      expect(await read()).toMatchObject({ coverageStart: '2026-11-20', partialHistory: true });
    });

    it('is partial, and creates nothing, for a new store with recording off', async () => {
      fs.rmdirSync(storeDir);
      startUsageStore({ dir: storeDir, recording: () => false, now: () => NOW });
      try {
        recordUsageTurn({ recordId: 'r1' }, NOW);
        const summary = await readUsageSummary(1, { dir, storeDir, now: NOW, readQuota: vi.fn(async () => quota), linesRecorded: false });
        expect(summary).toMatchObject({ partialHistory: true, linesRecorded: false, noLines: true });
        expect(fs.existsSync(storeDir)).toBe(false);
      } finally {
        _resetUsageStoreForTesting();
      }
    });

    it('counts a turn by its own time when the log line and file are dated just before the period', async () => {
      put('telemetry-a.jsonl', line({ recordId: 'r1', at: '2026-11-24T00:00:00.000Z', provider: 'codex-cli', output: 1 }, '2026-11-23T23:59:59.000Z'));
      const beforeMidnight = new Date('2026-11-23T23:59:59.000Z');
      fs.utimesSync(path.join(dir, 'telemetry-a.jsonl'), beforeMidnight, beforeMidnight);
      const summary = await read(1);
      expect(summary.providers.find((p) => p.id === 'codex-cli')?.usage?.turns).toBe(1);
      expect(summary.coverageStart).toBe('2026-11-24');
    });

    it('names no start when nothing was ever recorded', async () => {
      const summary = await read();
      expect(summary.partialHistory).toBe(true);
      expect(summary).not.toHaveProperty('coverageStart');
    });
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
