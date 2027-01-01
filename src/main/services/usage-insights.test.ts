import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { evaluateActionUsageThreshold } from '../../shared/actions/usage';
import type { UsageLedgerTurn } from '../../shared/usage-ledger';
import { isUsageLedgerCommand } from '../../shared/usage-ledger';
import { clearUsageHistory, _resetUsageStoreForTesting, recordUsageTurn, startUsageStore, usageRecordId, usageStoreFiles } from './usage-attribution-store';
import { readUsageBackfillState, runUsageBackfill, scanProviderUsageHistory } from './usage-backfill';
import { readUsageJson } from './usage-history-json';
import { readLedgerWindow, readUsageInsights, rollupUsageInsights, usageAdvisories, usageQuotaPacing } from './usage-insights';
import { appLog } from './log-service';
import { usageCsvField, usageExportRows } from './usage-ledger-controls';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));

const NOW = Date.parse('2026-12-31T12:00:00.000Z');
const WHEN = '2026-12-30T12:00:00.000Z';
const hour = 3_600_000;
let home: string;
let dir: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(tmpdir(), 'usage-ledger-'));
  dir = path.join(home, 'usage');
  startUsageStore({ dir, recording: () => true, now: () => NOW });
});
afterEach(() => {
  _resetUsageStoreForTesting();
  removeTestTempDirSync(home);
});

function write(file: string, rows: object[]): string {
  const target = path.join(home, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  return target;
}

const turn = (overrides: Partial<UsageLedgerTurn>): UsageLedgerTurn => ({
  timestamp: WHEN, sourceKind: 'live', completeness: 'complete', cacheSemantics: 'unknown', turns: 1, ...overrides,
});

function historyFixtures() {
  const codex = { input_tokens: 20, cached_input_tokens: 10, output_tokens: 4, reasoning_output_tokens: 1 };
  const tokenEvent = { type: 'event_msg', timestamp: WHEN, payload: {
    type: 'token_count', info: { last_token_usage: codex, total_token_usage: codex },
  } };
  return [
    write('.claude/projects/project/session-claude.jsonl', [
      { type: 'user', message: { content: 'FORBIDDEN-PROMPT' } },
      { type: 'assistant', sessionId: 'session-claude', timestamp: WHEN, message: {
        id: 'message-1', model: 'claude-model', content: [{ text: 'FORBIDDEN-TRANSCRIPT' }],
        usage: { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 20, cache_creation_input_tokens: 30 },
      } },
    ]),
    write('.codex/sessions/2026/12/30/rollout-1.jsonl', [
      { type: 'session_meta', payload: { id: 'session-codex' } },
      { type: 'turn_context', payload: { model: 'gpt-test', turn_id: 'turn-1' } },
      tokenEvent,
      { ...tokenEvent, timestamp: '2026-12-30T12:00:02.000Z' },
      { type: 'response_item', payload: { content: 'FORBIDDEN-CODE' } },
    ]),
    write('.copilot/session-state/session-copilot/events.jsonl', [
      { type: 'assistant.usage', id: 'usage-1', timestamp: WHEN, data: {
        inputTokens: 9, outputTokens: 5, cacheReadTokens: 2, costUsd: 0.42, model: 'github-copilot/gpt-5', prompt: 'FORBIDDEN-PROMPT',
      } },
    ]),
    write('.gemini/antigravity-cli/conversations/session-agy/usage.jsonl', [
      { type: 'turn_usage', turnId: 'turn-1', timestamp: WHEN,
        model: 'gemini-test', usage: { inputTokens: 11, outputTokens: 2, durationMs: 500 } },
    ]),
  ];
}

describe('usage ledger', () => {
  it('projects only allowlisted metadata and rejects malformed and ambiguous evidence', () => {
    expect(readUsageJson('{"secret":{"source":"let x = 1;"},"usage":{"input":2,"text":"private"}}', { usage: { input: true } }))
      .toEqual({ usage: { input: 2 } });
    for (const invalid of ['{"usage":1,"usage":2}', '{"text":"bad\\x"}', '{"text":[1,]}', '{"unused":0} trailing']) {
      expect(() => readUsageJson(invalid, { usage: true })).toThrow('Invalid usage history JSON.');
    }
  });

  it('imports all four recognized histories twice without modifying a source or double counting', async () => {
    const fixtures = historyFixtures();
    const original = fixtures.map((file) => fs.readFileSync(file, 'utf8'));
    const first = await runUsageBackfill(home, NOW);
    _resetUsageStoreForTesting();
    startUsageStore({ dir, recording: () => true, now: () => NOW });
    const second = await runUsageBackfill(home, NOW + 10);
    expect(second.providers).toEqual(first.providers);
    expect(readUsageBackfillState(dir)).toEqual(second);
    expect(first.providers.map((p) => [p.provider, p.eligible, p.through])).toEqual([
      ['claude-code', 1, WHEN], ['codex-cli', 1, WHEN], ['copilot-cli', 1, WHEN], ['antigravity-cli', 1, WHEN],
    ]);
    expect(fixtures.map((file) => fs.readFileSync(file, 'utf8'))).toEqual(original);
    const lines = fs.readFileSync(usageStoreFiles(dir)![0], 'utf8');
    expect(lines.trim().split('\n')).toHaveLength(4);
    expect(lines).not.toMatch(/FORBIDDEN|prompt|content/);
    const { turns } = await readLedgerWindow({ timeframe: 'all' }, dir, NOW);
    expect(turns).toHaveLength(4);
    expect(turns.find((t) => t.provider === 'copilot-cli')?.costUsdEquiv).toBe(0.42);
  });

  it('deduplicates copied Claude requests across sessions and recognizes an earlier session-scoped import', async () => {
    const usage = { input_tokens: 10, output_tokens: 3 };
    const original = {
      type: 'assistant', sessionId: 'original-session', timestamp: WHEN, message: { id: 'message-1', usage },
    };
    const copy = { ...original, sessionId: 'fork-session' };
    write('.claude/projects/project/original-session.jsonl', [original]);
    write('.claude/projects/project/fork-session.jsonl', [
      copy,
      { ...copy, requestId: 'request-2', message: { usage } },
    ]);
    const oldMeta = { provider: 'claude-code', nativeSessionId: 'fork-session', turnId: 'message-1', sourceKind: 'backfill' };
    const oldRecordId = usageRecordId(oldMeta, WHEN);
    const ledger = write('usage/usage-2026-12-30.jsonl', [{
      ts: WHEN, ns: 'core:usage', msg: 'Usage turn', meta: {
        ...oldMeta, recordId: oldRecordId, input: 10, output: 3, cacheSemantics: 'anthropic_additive',
      },
    }]);

    const first = await runUsageBackfill(home, NOW);
    expect(first.providers[0]).toMatchObject({ eligible: 2 });
    await runUsageBackfill(home, NOW);
    expect(fs.readFileSync(ledger, 'utf8').trim().split('\n')).toHaveLength(2);
    const { turns } = await readLedgerWindow({ timeframe: 'all', provider: 'claude-code' }, dir, NOW);
    expect(turns.map((row) => row.turnId).sort()).toEqual(['message-1', 'request-2']);

    const scoped = await scanProviderUsageHistory(home, 'claude-code', {
      now: NOW, ownedSessions: new Set([JSON.stringify(['claude-code', 'original-session'])]), ownedRuns: new Map(),
    });
    expect(scoped.turns.map((row) => row.turnId)).toEqual(['request-2']);
  });

  it('records how many Claude sidechain usage records and Codex subagent rollouts were excluded', async () => {
    historyFixtures();
    write('.claude/projects/project/sidechain.jsonl', [{
      type: 'assistant', sessionId: 'sidechain', isSidechain: true, timestamp: WHEN,
      message: { id: 'sidechain-message', usage: { input_tokens: 500, output_tokens: 100 } },
    }]);
    for (const [name, subagent] of [['review', 'review'], ['spawn', { thread_spawn: {} }]] as const) {
      write(`.codex/sessions/2026/12/30/rollout-${name}.jsonl`, [
        { type: 'session_meta', payload: { id: `session-${name}`, source: { subagent } } },
        { type: 'token_usage_record', timestamp: WHEN, payload: { response_id: `response-${name}`, usage: { input_tokens: 700, output_tokens: 100 } } },
      ]);
    }
    const result = await runUsageBackfill(home, NOW);
    expect(result.providers[0]).toMatchObject({ status: 'complete', eligible: 1, excludedSidechainRecords: 1 });
    expect(result.providers[1]).toMatchObject({ status: 'complete', eligible: 1, excludedSubagentRollouts: 2 });
    expect(readUsageBackfillState(dir)).toEqual(result);
    expect((await readLedgerWindow({ timeframe: 'all' }, dir, NOW)).turns).toHaveLength(4);
  });

  it('continues backfill after a torn ledger line and keeps valid prior imports deduplicated', async () => {
    const [claude] = historyFixtures();
    await runUsageBackfill(home, NOW);
    const ledger = path.join(dir, 'usage-2026-12-30.jsonl');
    fs.appendFileSync(ledger, '{"ts":"2026-12-30');
    fs.appendFileSync(claude, JSON.stringify({
      type: 'assistant', sessionId: 'session-claude', timestamp: WHEN,
      message: { id: 'new-request', usage: { input_tokens: 99, output_tokens: 2 } },
    }) + '\n');
    const state = await runUsageBackfill(home, NOW);
    expect(state.skippedLedgerLines).toBe(1);
    expect(readUsageBackfillState(dir)).toEqual(state);
    expect(appLog).toHaveBeenCalledWith('core:usage', 'warn', 'Skipped malformed usage ledger records during backfill', { meta: { count: 1 } });
    expect((await readLedgerWindow({ timeframe: 'all' }, dir, NOW)).turns).toHaveLength(5);
    expect(fs.readFileSync(ledger, 'utf8').trim().split('\n')).toHaveLength(6);
  });

  it('fails closed when an entire ledger day cannot be indexed', async () => {
    historyFixtures();
    fs.mkdirSync(path.join(dir, 'usage-2026-12-30.jsonl'));
    await expect(runUsageBackfill(home, NOW)).rejects.toThrow('Usage history contains unreadable days.');
  });

  it('uses Codex response usage once when its rollout reports both representations', async () => {
    historyFixtures();
    const file = path.join(home, '.codex/sessions/2026/12/30/rollout-1.jsonl');
    fs.appendFileSync(file, JSON.stringify({
      type: 'token_usage_record', timestamp: WHEN,
      payload: { response_id: 'response-1', turn_id: 'turn-1', usage: { input_tokens: 20, output_tokens: 4 } },
    }) + '\n');
    const scan = await scanProviderUsageHistory(home, 'codex-cli', { now: NOW, ownedSessions: new Set(), ownedRuns: new Map() });
    expect(scan.turns).toMatchObject([{ turnId: 'response-1', input: 20, output: 4 }]);
  });

  it('omits aggregates from Claude stats and reports unsupported databases without opening them', async () => {
    write('.claude/stats-cache.json', []);
    fs.writeFileSync(path.join(home, '.claude/stats-cache.json'), JSON.stringify({
      firstSessionDate: WHEN, totalSessions: 2, modelUsage: { model: { inputTokens: 999_999 } },
    }));
    write('.copilot/session-store.db', []);
    write('.gemini/antigravity-cli/conversation_summaries.db', []);
    const scan = await runUsageBackfill(home, NOW);
    expect(scan.providers.map((row) => row.reason)).toEqual(['no_usage_events', 'no_source', 'unsupported_format', 'unsupported_format']);
    expect(usageStoreFiles(dir)).toEqual([]);
  });

  it.skipIf(!['darwin', 'linux'].includes(process.platform) || !process.getBuiltinModule('node:sqlite'))(
    'reads only Copilot DB usage columns from a checked read-only snapshot without double counting JSONL', async () => {
      const fixture = historyFixtures()[2];
      const dbPath = path.join(home, '.copilot', 'session-store.db');
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite')!;
      const db = new DatabaseSync(dbPath);
      try {
        db.exec(`
          PRAGMA journal_mode=WAL;
          PRAGMA wal_autocheckpoint=0;
          CREATE TABLE assistant_usage_events (
            id INTEGER PRIMARY KEY, session_id TEXT, event_id TEXT, created_at TEXT, model TEXT,
            input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
            reasoning_tokens INTEGER, duration_ms INTEGER, prompt TEXT
          );
          INSERT INTO assistant_usage_events VALUES
            (1, 'session-copilot', 'usage-1', '${WHEN}', 'github-copilot/gpt-5', 9, 5, 2, 0, 1, 20, 'FORBIDDEN-PROMPT'),
            (2, 'session-db-only', 'usage-2', '2026-12-30 12:00:00', 'gpt-test', 16, 7, 2, 1, 1, 123, 'FORBIDDEN-TRANSCRIPT');
          PRAGMA wal_checkpoint(TRUNCATE);
          INSERT INTO assistant_usage_events VALUES
            (3, 'pending-wal', 'usage-3', '${WHEN}', 'gpt-test', 50, 50, 1, 1, 1, 10, 'pending');
        `);
        const paths = [fixture, dbPath, dbPath + '-wal', dbPath + '-shm'];
        const before = paths.map((file) => fs.readFileSync(file));
        const result = await scanProviderUsageHistory(home, 'copilot-cli', { now: NOW, ownedSessions: new Set(), ownedRuns: new Map() });
        expect(result.report).toMatchObject({ status: 'partial', eligible: 2 });
        expect(result.turns).toMatchObject([
          { turnId: 'usage-1', input: 9, durationMs: 20 }, { turnId: 'usage-2', input: 16, durationMs: 123 },
        ]);
        expect(JSON.stringify(result)).not.toMatch(/FORBIDDEN|pending-wal/);
        expect(paths.map((file) => fs.readFileSync(file))).toEqual(before);
      } finally { db.close(); }
    },
  );

  it.skipIf(process.platform === 'win32')('refuses linked directories, linked leaves, oversized files, and malformed events', async () => {
    const fixture = historyFixtures()[0];
    fs.symlinkSync(path.dirname(fixture), path.join(home, '.claude/projects/link'));
    fs.symlinkSync(fixture, path.join(home, '.claude/projects/symlink.jsonl'));
    fs.linkSync(fixture, path.join(home, '.claude/projects/hardlink.jsonl'));
    const oversized = write('.claude/projects/oversized.jsonl', []);
    fs.truncateSync(oversized, 4 * 1024 * 1024 + 1);
    fs.writeFileSync(write('.claude/projects/malformed.jsonl', []), '{"usage":invalid}\n');
    const result = await scanProviderUsageHistory(home, 'claude-code', { now: NOW, ownedSessions: new Set(), ownedRuns: new Map() });
    expect(result.report).toMatchObject({ status: 'partial', reason: 'bounded_or_unreadable', skipped: 6, eligible: 0 });
    expect(result.turns).toEqual([]);
  });

  it('deduplicates an exact live record ID through restart and suppresses an imported session when live attribution appears', async () => {
    historyFixtures();
    await runUsageBackfill(home, NOW);
    const live = { recordId: 'live-first', provider: 'claude-code', nativeSessionId: 'session-claude', sessionId: 'local-session', turnId: 'turn-1',
      projectId: 'p-1', agentId: 'a-1', cacheSemantics: 'anthropic_additive', input: 12, cachedInput: 24, cacheWrite: 25, output: 5 };
    recordUsageTurn(live, NOW);
    startUsageStore({ dir, recording: () => true, now: () => NOW });
    recordUsageTurn(live, NOW + 1);
    recordUsageTurn({ ...live, recordId: 'live-next-day' }, NOW + 24 * hour);
    const nextDay = fs.readFileSync(path.join(dir, 'usage-2027-01-01.jsonl'), 'utf8');
    expect(JSON.parse(nextDay).meta.recordId).toBe('live-next-day');
    const lines = fs.readFileSync(path.join(dir, 'usage-2026-12-31.jsonl'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    const all = await readLedgerWindow({ timeframe: 'all', provider: 'claude-code' }, dir, NOW + 1);
    expect(all.turns).toHaveLength(1);
    expect(all.turns[0]).toMatchObject({ input: 12, sourceKind: 'live', agentId: 'a-1' });
    const scoped = await readUsageInsights({ timeframe: 'today', provider: 'claude-code', projectId: 'p-1', agentId: 'a-1', sessionId: 'local-session' }, dir, NOW + 1);
    expect(scoped.totals).toMatchObject({ turns: 1, input: 61, output: 5, cacheHitRatio: 24 / 61 });
  });

  it('requires explicit clear confirmation and fences old files and future backfill after clear', async () => {
    expect(isUsageLedgerCommand({ operation: 'clear' })).toBe(false);
    expect(isUsageLedgerCommand({ operation: 'clear', confirm: true })).toBe(false);
    expect(isUsageLedgerCommand({ operation: 'clear', confirm: 'clear_usage_history', directory: '/' })).toBe(false);
    expect(isUsageLedgerCommand({ operation: 'clear', confirm: 'clear_usage_history' })).toBe(true);
    historyFixtures();
    await runUsageBackfill(home, NOW);
    clearUsageHistory(dir, NOW);
    expect(usageStoreFiles(dir)).toEqual([]);
    expect(readUsageBackfillState(dir)).toBeNull();
    expect((await runUsageBackfill(home, NOW + 5)).providers.every((row) => row.eligible === 0)).toBe(true);
    recordUsageTurn({ provider: 'codex-cli', sessionId: 'new', turnId: 'turn-2' }, NOW + 5);
    expect((await readLedgerWindow({ timeframe: 'all' }, dir, NOW + 5)).turns).toMatchObject([{ sessionId: 'new', completeness: 'unreported' }]);
  });

  it('keeps sanitized JSON and CSV exports explicit and neutralizes spreadsheet formulas', async () => {
    const daily = path.join(dir, 'usage-2026-12-30.jsonl');
    fs.writeFileSync(daily, JSON.stringify({ ts: WHEN, ns: 'core:usage', msg: 'Usage turn', meta: {
      provider: 'codex-cli', model: 'openai/gpt-test', projectId: '=CMD()', agentId: '../secret', prompt: 'FORBIDDEN-PROMPT',
      durationMs: 123, output: 0,
    } }));
    const { turns } = await readLedgerWindow({ timeframe: 'all' }, dir, NOW);
    const json = [...usageExportRows('json', turns)].join('');
    const csv = [...usageExportRows('csv', turns)].join('');
    expect(JSON.parse(json).turns).toMatchObject([{ model: 'openai/gpt-test', durationMs: 123, output: 0 }]);
    expect(json + csv).not.toMatch(/FORBIDDEN|CMD|secret/);
    expect(csv).toContain('"openai/gpt-test"');
    expect(['=x', ' +x', '@x', '-x', '\tplain', '\rplain', '\nplain'].map(usageCsvField)).toEqual([
      '"\'=x"', '"\' +x"', '"\'@x"', '"\'-x"', '"\'\tplain"', '"\'\rplain"', '"\'\nplain"',
    ]);
    expect(usageCsvField('a"b')).toBe('"a""b"');
  });
});

describe('usage insights math and advisory contract', () => {
  it('uses additive and inclusive denominators, excludes reasoning from totals, and distinguishes missing counts', () => {
    const rows = [
      turn({ input: 10, cachedInput: 20, cacheWrite: 30, output: 5, costUsdEquiv: 0.2, cacheSemantics: 'anthropic_additive' }),
      turn({ input: 80, cachedInput: 20, output: 10, reasoning: 7, cacheSemantics: 'openai_inclusive' }),
      turn({ completeness: 'unreported' }),
      turn({ input: 100, cachedInput: 75, completeness: 'partial' }),
    ];
    const report = rollupUsageInsights(rows, Date.parse(WHEN), NOW);
    expect(report.cache.map(({ totals }) => [totals.input, totals.uncachedInput, totals.cacheHitRatio, totals.cacheWriteRatio]))
      .toEqual([[60, 10, 20 / 60, 30 / 60], [80, 60, 20 / 80, null], [100, null, null, null]]);
    expect(report.totals).toMatchObject({ input: 240, output: 15, reasoning: 7, unreportedTurns: 1, partialTurns: 1,
      cachedInput: 115, cacheHitRatio: 40 / 140, cacheHitReportedTurns: 2, tokensPerTurn: 77.5, costUsdEquiv: 0.2, costReportedTurns: 1, costUsdPerTurn: 0.2 });
  });

  it('bounds breakdowns and flags high-turn and heavy-cache sessions', () => {
    const rows = Array.from({ length: 90 }, (_, i) => turn({
      provider: 'claude-code', sessionId: i < 60 ? 'runaway' : `session-${i}`, model: `model-${i}`,
      cacheSemantics: 'anthropic_additive', input: 10, output: 2, cachedInput: 1, cacheWrite: 500_000,
    }));
    const report = rollupUsageInsights(rows, null, NOW);
    expect(report.totals.turns).toBe(90);
    expect(report.truncated).toBe(true);
    expect(report.breakdowns.model).toHaveLength(12);
    expect(report.outliers[0]).toMatchObject({ id: 'runaway', reasons: ['high_turn_count', 'cache_write_heavy'] });
    expect(report.timeline.length).toBeLessThanOrEqual(60);
  });

  it('says who and when behind session and agent rows, and how many turns the average divides by', () => {
    const later = new Date(Date.parse(WHEN) + 60_000).toISOString();
    const report = rollupUsageInsights([
      turn({ sessionId: 's', provider: 'claude-code', timestamp: later, input: 10, output: 2 }),
      turn({ sessionId: 's', provider: 'claude-code', agentId: 'a', projectId: 'p', input: 10 }),
      turn({ sessionId: 's', provider: 'claude-code', completeness: 'unreported' }),
    ], null, NOW);
    expect(report.totals).toMatchObject({ turns: 3, pairedTurns: 1, unreportedTurns: 1 });
    expect(report.breakdowns.sessionId[0]).toMatchObject({ id: 's', provider: 'claude-code', agentId: 'a', projectId: 'p', lastTimestamp: later });
    expect(report.breakdowns.agentId.find((row) => row.id === 'a')).toMatchObject({ projectId: 'p', lastTimestamp: WHEN });
    expect(report.breakdowns.provider[0]).not.toHaveProperty('lastTimestamp');
  });

  it('derives actual burn, reset-relative pace and advisory-only 90% threshold signals from fresh quota evidence', () => {
    const reset = NOW + 12 * hour;
    const windows = usageQuotaPacing({ provider: 'codex-cli' }, NOW, {
      read: () => ({ state: 'known', source: 'cli_query', asOf: new Date(NOW).toISOString(), weekly: {
        usedPercent: 90, resetsAt: new Date(reset).toISOString(),
      } }),
      times: () => ({ weekly: NOW }),
      history: () => ({ weekly: [[NOW - hour, 80, reset], [NOW - hour / 2, 85, reset], [NOW, 90, reset]] }),
    });
    expect(windows).toMatchObject([{ provider: 'codex-cli', window: 'weekly', burnPerHour: 10, projectedExhaustionAt: NOW + hour, pacePercent: 92.86 }]);
    const advisories = usageAdvisories(windows, NOW);
    expect(advisories.autoRuleHints).toEqual([{ provider: 'codex-cli', resetsAt: reset, kind: 'review_preference' }]);
    const condition = { metric: 'quota_used_percent', provider: 'codex-cli', window: 'weekly', atLeast: 90 } as const;
    expect(evaluateActionUsageThreshold(condition, advisories.thresholds, NOW)).toBe(true);
    expect(evaluateActionUsageThreshold({ ...condition, atLeast: 91 }, advisories.thresholds, NOW)).toBe(false);
    expect(evaluateActionUsageThreshold(condition, advisories.thresholds, NOW + hour)).toBeNull();
    expect(evaluateActionUsageThreshold(condition, advisories.thresholds, NOW - 1)).toBeNull();
  });
});

describe('local calendar days and unlinked runs (America/Chicago, New Year’s Eve)', () => {
  // 23:33 on Dec 31 here is already 2027 in UTC.
  const EVE = Date.parse('2026-12-31T23:33:00-06:00');
  const at = (local: string) => Date.parse(`${local}-06:00`);
  beforeEach(() => {
    vi.stubEnv('TZ', 'America/Chicago');
    startUsageStore({ dir, recording: () => true, now: () => EVE });
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  const record = (id: string, local: string, meta: Record<string, unknown> = {}) => recordUsageTurn({
    recordId: id, provider: 'codex-cli', sessionId: id, nativeSessionId: id, input: 10, output: 1, ...meta,
  }, at(local));

  it('starts Today at local midnight and YTD on local January 1, across UTC day files', async () => {
    record('last-year', '2025-12-31T23:59:00');
    record('january', '2026-01-01T00:30:00');
    record('yesterday', '2026-12-30T23:59:00');
    record('morning', '2026-12-31T00:05:00');
    record('evening', '2026-12-31T23:00:00');
    const ids = async (timeframe: 'today' | '7d' | 'ytd') => (await readLedgerWindow({ timeframe }, dir, EVE)).turns.map((row) => row.recordId).sort();
    expect(await ids('today')).toEqual(['evening', 'morning']);
    expect(await ids('7d')).toEqual(['evening', 'morning', 'yesterday']);
    expect(await ids('ytd')).toEqual(['evening', 'january', 'morning', 'yesterday']);
    expect((await readLedgerWindow({ timeframe: 'today' }, dir, EVE)).since).toBe('2026-12-31');
    expect((await readLedgerWindow({ timeframe: 'ytd' }, dir, EVE)).since).toBe('2026-01-01');
  });

  it('buckets today by hour from local midnight and longer periods by local day', async () => {
    record('morning', '2026-12-31T00:05:00');
    const today = await readUsageInsights({ timeframe: 'today' }, dir, EVE);
    expect(today.timeline).toHaveLength(24);
    expect(today.timeline[0]).toMatchObject({ start: '2026-12-31T06:00:00.000Z', turns: 1 });
    const week = await readUsageInsights({ timeframe: '7d' }, dir, EVE);
    expect(week.timeline.map((point) => point.start)).toEqual(
      [25, 26, 27, 28, 29, 30, 31].map((day) => `2026-12-${day}T06:00:00.000Z`));
    expect(week.timeline[6]).toMatchObject({ turns: 1, end: new Date(EVE).toISOString() });
    // A 25-hour day is still one day of hours.
    const fallBack = rollupUsageInsights([], at('2026-11-01T00:00:00') + hour, Date.parse('2026-11-01T23:30:00-06:00'));
    expect(fallBack.timeline.length).toBeGreaterThan(20);
    // A range across the spring change keeps local midnights.
    const spring = rollupUsageInsights([], at('2026-03-07T00:00:00'), Date.parse('2026-03-09T12:00:00-05:00'));
    expect(spring.timeline.map((point) => point.start)).toEqual(
      ['2026-03-07T06:00:00.000Z', '2026-03-08T06:00:00.000Z', '2026-03-09T05:00:00.000Z']);
  });

  const imported = (id: string, local: string) => ({
    ts: new Date(at(local)).toISOString(), ns: 'core:usage', msg: 'Usage turn',
    meta: { recordId: id, provider: 'codex-cli', nativeSessionId: `native-${id}`, sourceKind: 'backfill', input: 100, output: 1 },
  });

  it('keeps imported history from before and after a run with no native session, dropping only what the run covers', async () => {
    write('usage/usage-2026-12-31.jsonl', [
      imported('before', '2026-12-31T10:00:00'), imported('during', '2026-12-31T12:05:00'), imported('after', '2026-12-31T12:20:00'),
    ]);
    // A headless run: no native session id, ten minutes long.
    recordUsageTurn({ recordId: 'run', provider: 'codex-cli', sessionId: `headless:${at('2026-12-31T12:00:00')}`, input: 100, output: 1, completeness: 'complete' }, at('2026-12-31T12:10:00'));
    const { turns } = await readLedgerWindow({ timeframe: 'today' }, dir, EVE);
    expect(turns.map((row) => row.recordId).sort()).toHaveLength(3);
    expect(turns.filter((row) => row.sourceKind === 'live')).toHaveLength(1);
    expect(turns.reduce((sum, row) => sum + (row.input ?? 0), 0)).toBe(300);
  });

  it('owns nothing for a run that reported no tokens, and times a chat turn by its duration', async () => {
    write('usage/usage-2026-12-31.jsonl', [imported('early', '2026-12-31T08:00:00'), imported('inside', '2026-12-31T11:59:30'), imported('late', '2026-12-31T14:00:00')]);
    recordUsageTurn({ recordId: 'silent', provider: 'codex-cli', sessionId: 'terminal:1' }, at('2026-12-31T15:00:00'));
    recordUsageTurn({ recordId: 'chat', provider: 'codex-cli', sessionId: 'local', input: 5, output: 1, durationMs: 60_000 }, at('2026-12-31T12:00:00'));
    const { turns } = await readLedgerWindow({ timeframe: 'today' }, dir, EVE);
    expect(turns.filter((row) => row.sourceKind === 'backfill').map((row) => row.input)).toEqual([100, 100]);
  });

  it('imports history outside an unlinked run', async () => {
    historyFixtures();
    recordUsageTurn({ recordId: 'run', provider: 'claude-code', sessionId: `headless:${at('2026-12-31T12:00:00')}`, input: 1, output: 1 }, at('2026-12-31T12:10:00'));
    const result = await runUsageBackfill(home, EVE);
    expect(result.providers[0]).toMatchObject({ eligible: 1 });
  });

  it('reads pre-marker Claude rows and marked rows to the same inclusive input', async () => {
    const parts = { provider: 'claude-code', output: 5, cachedInput: 20, cacheWrite: 30, completeness: 'complete' };
    record('legacy', '2026-12-31T09:00:00', { ...parts, input: 60 });
    record('marked', '2026-12-31T09:01:00', { ...parts, input: 10, cacheSemantics: 'anthropic_additive' });
    record('inclusive', '2026-12-31T09:02:00', { input: 60, cachedInput: 20, output: 5, completeness: 'complete', cacheSemantics: 'openai_inclusive' });
    const report = await readUsageInsights({ timeframe: 'today' }, dir, EVE);
    expect(report.totals).toMatchObject({ input: 180, uncachedInput: 60, output: 15, partialTurns: 0, unreportedTurns: 0 });
  });
});
