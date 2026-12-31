/** The logger's own lines, as the local recorder writes them, add up in the rollup (S1 of docs/usage-attribution.md). */
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../project-store', () => ({ list: async (): Promise<[]> => [], projectPathKey: (p: string) => p, onProjectsChanged: () => () => {} }));

import type { ChatEvent } from '../../../shared/chat';
import { rollupUsage } from '../../../shared/usage-rollup.mjs';
import { storeLines, usageRecords } from '../../../../scripts/usage-rollup.mjs';
import { USAGE_PREFERENCES_FILE } from '../usage-store-files.mjs';
import { publishChatEvent } from './chat-event-bus';
import { _resetUsageAttributionForTesting, startUsageAttributionLog } from './usage-attribution-log';

let tmp: string;
let seq = 0;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-rollup-'));
  _resetUsageAttributionForTesting();
});
afterEach(() => {
  _resetUsageAttributionForTesting();
  removeTestTempDirSync(tmp);
});

function emit(type: string, data: unknown, turnId?: string): void {
  publishChatEvent({ v: 1, agentId: 'h1', sessionId: 's1', seq: ++seq, ts: seq, type, data, ...(turnId && { turnId }) } as unknown as ChatEvent);
}

describe('usage log to rollup', () => {
  it('reads existing saved and exported cache-only totals without rewriting them', () => {
    const file = path.join(tmp, 'telemetry-historical.jsonl');
    const record = {
      t: 'diag', ts: '2026-11-24T10:00:00.000Z', ns: 'core:usage', level: 'info', msg: 'Usage turn',
      meta: { kind: 'run', driver: 'terminal', provider: 'claude-code', agentId: 'a', sessionId: 's', turnId: 'old', input: 7, cachedInput: 7, source: 'summed_calls' },
    };
    const bytes = `${JSON.stringify(record)}\n`;
    fs.writeFileSync(file, bytes);
    const exported = JSON.parse(JSON.stringify([...usageRecords([file])]));
    for (const records of [usageRecords([file]), exported]) {
      expect(rollupUsage(records, { groupBy: ['provider'] }).rows).toEqual([
        expect.objectContaining({ provider: 'claude-code', turns: 1, input: 7, cachedInput: 7, output: null }),
      ]);
    }
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
  });

  it('sums the turns a resumed session logged, without its lifetime total', () => {
    const file = path.join(tmp, 'telemetry-2026-11-24T10-00-00.000.jsonl');
    const out: string[] = [JSON.stringify({ t: 'signal', name: 'other' })];
    startUsageAttributionLog({
      agentInfo: () => ({ role: 'helper', parentAgentId: 'orch' }),
      // As the local recorder writes a diag line.
      log: (msg, meta) => out.push(JSON.stringify({ t: 'diag', ts: '2026-11-24T10:00:00.000Z', ns: 'core:usage', level: 'info', msg, meta })),
      now: () => 0,
    });
    emit('session_started', { driver: 'codex_app_server', provider: 'codex-cli', cwd: '/w', resumed: true, capabilities: {} });
    for (const [id, input] of [['t1', 100], ['t2', 50]] as const) {
      emit('turn_started', { trigger: 'prompt' }, id);
      emit('usage', { scope: 'session', threadId: 'th', tokens: { input: 10_000 + input, output: 10 } }, id);
      emit('turn_ended', { stopReason: 'end_turn', usage: { input, cachedInput: input / 2, output: 1 } }, id);
    }
    emit('session_ended', { reason: 'stopped' });
    fs.writeFileSync(file, `${out.join('\n')}\n`);

    const result = rollupUsage(usageRecords([file]), { groupBy: ['provider', 'role', 'parentAgentId', 'source'] });
    expect(result.rows).toEqual([expect.objectContaining({ provider: 'codex-cli', role: 'helper', parentAgentId: 'orch', source: 'cumulative_delta', turns: 2, input: 150, cachedInput: 75, output: 2 })]);
    expect(result.sessionTotalsSkipped).toBe(1);
  });
});

describe('usage store lines for the script', () => {
  const file = (day: string) => path.join(tmp, `usage-${day}.jsonl`);
  const today = new Date().toISOString().slice(0, 10);
  const record = (recordId: string, day = today) => `${JSON.stringify({ ts: `${day}T00:00:00.000Z`, ns: 'core:usage', msg: 'Usage turn', meta: { recordId, output: 1 } })}\n`;
  const read = () => {
    const failed: string[] = [];
    const lines = [...storeLines(tmp, (name: string) => failed.push(path.basename(name)))];
    return { lines, failed };
  };

  it('retains older files by default and excludes them with configured retention', () => {
    const oldDay = '2020-01-01';
    const old = record('old', oldDay);
    const recent = record('r1');
    fs.writeFileSync(file(today), recent);
    fs.writeFileSync(file(oldDay), old);
    expect(read()).toEqual({ lines: [old.trimEnd(), recent.trimEnd()], failed: [] });

    fs.writeFileSync(path.join(tmp, USAGE_PREFERENCES_FILE), JSON.stringify({ retentionDays: 90 }));
    expect(read()).toEqual({ lines: [recent.trimEnd()], failed: [] });
  });

  it.skipIf(process.platform === 'win32').each(['symlinkSync', 'linkSync'] as const)('refuses a file made with %s, and says so', (link) => {
    const target = path.join(tmp, 'elsewhere');
    fs.writeFileSync(target, record('r1'));
    fs[link](target, file(today));
    expect(read()).toEqual({ lines: [], failed: [`usage-${today}.jsonl`] });
  });
});
