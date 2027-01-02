import * as fs from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { UsageBackfillProgress, UsageLedgerTurn } from '../../shared/usage-ledger';
import { _resetUsageStoreForTesting, recordUsageTurn, startUsageStore, usageStoreFiles } from './usage-attribution-store';
import { BoundedLineFramer, readUsageBackfillState, runUsageBackfill, scanProviderUsageHistory } from './usage-backfill';
import { readLedgerWindow } from './usage-insights';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));

const NOW = Date.parse('2026-12-31T12:00:00.000Z');
const WHEN = '2026-12-30T12:00:00.000Z';

let home: string;
let dir: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(tmpdir(), 'usage-backfill-stream-'));
  dir = path.join(home, 'usage');
  startUsageStore({ dir, recording: () => true, now: () => NOW });
});

afterEach(() => {
  _resetUsageStoreForTesting();
  removeTestTempDirSync(home);
});

function writeRaw(relativePath: string, content: string): string {
  const target = path.join(home, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

function claudeLine(sessionId: string, messageId: string, timestamp = WHEN, inputTokens = 10, outputTokens = 3): string {
  return JSON.stringify({
    type: 'assistant',
    sessionId,
    timestamp,
    message: {
      id: messageId,
      model: 'claude-sonnet-4',
      usage: { input_tokens: inputTokens, output_tokens: outputTokens },
    },
  });
}

describe('streaming usage backfill', () => {
  it('scans more than 512 files completely without hitting the old file cap and stays idempotent on rerun', async () => {
    const fileCount = 600;
    const projectDir = path.join(home, '.claude', 'projects', 'many-sessions');
    fs.mkdirSync(projectDir, { recursive: true });
    for (let i = 0; i < fileCount; i++) {
      const session = `session-${String(i).padStart(4, '0')}`;
      fs.writeFileSync(path.join(projectDir, `${session}.jsonl`), `${claudeLine(session, `msg-${i}`)}\n`);
    }

    const first = await runUsageBackfill(home, NOW);
    const claude = first.providers.find((row) => row.provider === 'claude-code');
    expect(claude).toMatchObject({ status: 'complete', eligible: fileCount, skipped: 0, through: WHEN });
    expect(claude?.reason).toBeUndefined();

    const { turns } = await readLedgerWindow({ timeframe: 'all', provider: 'claude-code' }, dir, NOW);
    expect(turns).toHaveLength(fileCount);

    // Re-running backfill must not duplicate ledger rows and must report 0 newly imported turns.
    const rescanProgress: UsageBackfillProgress[] = [];
    const second = await runUsageBackfill(home, NOW + 1000, {
      onProgress: (progress) => rescanProgress.push(progress),
    });
    expect(second.providers.find((row) => row.provider === 'claude-code')).toMatchObject({ status: 'complete', eligible: fileCount });
    expect(rescanProgress.every((progress) => progress.turnsImported === 0)).toBe(true);
    const rawLines = fs.readFileSync(usageStoreFiles(dir)![0], 'utf8').trim().split('\n');
    expect(rawLines).toHaveLength(fileCount);
  });

  it('batches turns across many small files instead of flushing once per file', async () => {
    const fileCount = 600;
    const projectDir = path.join(home, '.claude', 'projects', 'batched-sessions');
    fs.mkdirSync(projectDir, { recursive: true });
    for (let i = 0; i < fileCount; i++) {
      const session = `batch-${String(i).padStart(4, '0')}`;
      fs.writeFileSync(path.join(projectDir, `${session}.jsonl`), `${claudeLine(session, `bmsg-${i}`)}\n`);
    }

    const batchSizes: number[] = [];
    const result = await scanProviderUsageHistory(home, 'claude-code', {
      now: NOW,
      ownedSessions: new Set(),
      ownedRuns: new Map(),
      batchSize: 250,
      onBatch: (batch) => { batchSizes.push(batch.length); },
    });

    expect(result.report).toMatchObject({ status: 'complete', eligible: fileCount, skipped: 0 });
    expect(batchSizes).toEqual([250, 250, 100]);
  });

  it('streams a >4 MB single JSONL file completely without truncation or leaking prompt text', async () => {
    const filler = 'x'.repeat(48 * 1024);
    const fillerLine = JSON.stringify({ type: 'user', message: { content: `FORBIDDEN-LARGE-${filler}` } });
    const chunks: string[] = [claudeLine('big-session', 'msg-start')];
    for (let i = 0; i < 110; i++) {
      chunks.push(fillerLine);
      if (i === 55) chunks.push(claudeLine('big-session', 'msg-middle'));
    }
    chunks.push(claudeLine('big-session', 'msg-end'));
    const target = writeRaw('.claude/projects/big/big-session.jsonl', chunks.join('\n') + '\n');
    expect(fs.statSync(target).size).toBeGreaterThan(5 * 1024 * 1024);

    const state = await runUsageBackfill(home, NOW);
    const claude = state.providers.find((row) => row.provider === 'claude-code');
    expect(claude).toMatchObject({ status: 'complete', eligible: 3, skipped: 0 });
    expect(claude?.reason).toBeUndefined();

    const { turns } = await readLedgerWindow({ timeframe: 'all', provider: 'claude-code' }, dir, NOW);
    expect(turns.map((turn) => turn.turnId).sort()).toEqual(['msg-end', 'msg-middle', 'msg-start']);
    const ledgerText = fs.readFileSync(usageStoreFiles(dir)![0], 'utf8');
    expect(ledgerText).not.toContain('FORBIDDEN-LARGE');
  });

  it('streams >32 MB aggregate across files for one provider without hitting the old byte cap', async () => {
    const filler = 'y'.repeat(50 * 1024);
    const fillerLine = JSON.stringify({ type: 'user', message: { content: filler } });
    const bodyBlock = Array.from({ length: 100 }, () => fillerLine).join('\n');
    const fileCount = 7; // ~35 MB total
    let totalBytes = 0;
    for (let i = 0; i < fileCount; i++) {
      const target = writeRaw(
        `.claude/projects/heavy/session-${i}.jsonl`,
        `${claudeLine(`session-${i}`, `msg-${i}-a`)}\n${bodyBlock}\n${claudeLine(`session-${i}`, `msg-${i}-b`)}\n`,
      );
      totalBytes += fs.statSync(target).size;
    }
    expect(totalBytes).toBeGreaterThan(32 * 1024 * 1024);

    let maxBytesReported = 0;
    const state = await runUsageBackfill(home, NOW, {
      onProgress: (progress) => {
        if (progress.bytesScanned > maxBytesReported) maxBytesReported = progress.bytesScanned;
      },
    });
    const claude = state.providers.find((row) => row.provider === 'claude-code');
    expect(claude).toMatchObject({ status: 'complete', eligible: fileCount * 2, skipped: 0 });
    expect(claude?.reason).toBeUndefined();
    expect(maxBytesReported).toBe(totalBytes);
  });

  it('streams more than 25,000 events using bounded incremental batches', async () => {
    const totalEvents = 25_500;
    const lines: string[] = new Array(totalEvents);
    for (let i = 0; i < totalEvents; i++) {
      lines[i] = `{"type":"assistant","sessionId":"bulk","timestamp":"${WHEN}","message":{"id":"m-${i}","usage":{"input_tokens":1,"output_tokens":1}}}`;
    }
    writeRaw('.claude/projects/bulk/bulk.jsonl', lines.join('\n') + '\n');

    const batchSizes: number[] = [];
    let streamedTotal = 0;
    const result = await scanProviderUsageHistory(home, 'claude-code', {
      now: NOW,
      ownedSessions: new Set(),
      ownedRuns: new Map(),
      batchSize: 250,
      onBatch: (batch: UsageLedgerTurn[]) => {
        batchSizes.push(batch.length);
        streamedTotal += batch.length;
      },
    });

    expect(result.report).toMatchObject({ status: 'complete', eligible: totalEvents, skipped: 0 });
    expect(result.report.reason).toBeUndefined();
    expect(result.turns).toEqual([]);
    expect(streamedTotal).toBe(totalEvents);
    expect(batchSizes.length).toBeGreaterThanOrEqual(Math.ceil(totalEvents / 250));
    expect(Math.max(...batchSizes)).toBeLessThanOrEqual(250);
  });

  it('enforces the per-line 512 KiB limit without dropping surrounding valid events or weakening symlink checks', async () => {
    const hugeLine = JSON.stringify({ type: 'user', content: 'z'.repeat(600 * 1024) });
    const file = writeRaw(
      '.claude/projects/mixed/session-mixed.jsonl',
      `${claudeLine('session-mixed', 'before-big')}\n${hugeLine}\n${claudeLine('session-mixed', 'after-big')}\n`,
    );
    if (process.platform !== 'win32') {
      fs.symlinkSync(file, path.join(home, '.claude/projects/mixed/symlink.jsonl'));
    }

    const result = await scanProviderUsageHistory(home, 'claude-code', {
      now: NOW,
      ownedSessions: new Set(),
      ownedRuns: new Map(),
    });
    expect(result.report).toMatchObject({
      status: 'partial',
      reason: 'bounded_or_unreadable',
      eligible: 2,
      skipped: process.platform === 'win32' ? 1 : 2,
    });
    expect(result.turns.map((turn) => turn.turnId).sort()).toEqual(['after-big', 'before-big']);
  });

  it('protects live-attributed Claude copies regardless of file visit order when streaming', async () => {
    recordUsageTurn({
      recordId: 'live-owned-1',
      provider: 'claude-code',
      nativeSessionId: 'z-original-session',
      sessionId: 'clubhouse-session-1',
      turnId: 'turn-live',
      input: 100,
      output: 20,
      completeness: 'complete',
    }, NOW - 1000);

    // Put the unowned fork alphabetically BEFORE the owned original session.
    writeRaw('.claude/projects/a-project/a-fork-session.jsonl', [
      claudeLine('a-fork-session', 'shared-live-message'),
      claudeLine('a-fork-session', 'unique-fork-message'),
    ].join('\n') + '\n');
    writeRaw('.claude/projects/z-project/z-original-session.jsonl', [
      claudeLine('z-original-session', 'shared-live-message'),
    ].join('\n') + '\n');

    const state = await runUsageBackfill(home, NOW, { batchSize: 1 });
    expect(state.providers.find((row) => row.provider === 'claude-code')).toMatchObject({
      status: 'complete',
      eligible: 1,
    });

    const { turns } = await readLedgerWindow({ timeframe: 'all', provider: 'claude-code' }, dir, NOW);
    const backfilled = turns.filter((turn) => turn.sourceKind === 'backfill');
    expect(backfilled.map((turn) => turn.turnId)).toEqual(['unique-fork-message']);
  });

  it('aborts cleanly mid-scan, keeps already-flushed turns, and persists honest cancelled state', async () => {
    const claudeLines = Array.from({ length: 12 }, (_, i) => claudeLine('cancel-session', `msg-${i}`)).join('\n') + '\n';
    writeRaw('.claude/projects/p/cancel-session.jsonl', claudeLines);
    writeRaw('.codex/sessions/2026/12/30/rollout-1.jsonl', [
      JSON.stringify({ type: 'session_meta', payload: { id: 'codex-1' } }),
      JSON.stringify({
        type: 'token_usage_record',
        timestamp: WHEN,
        payload: { response_id: 'resp-1', usage: { input_tokens: 15, output_tokens: 5 } },
      }),
    ].join('\n') + '\n');

    const controller = new AbortController();
    const seenProgress: UsageBackfillProgress[] = [];
    const state = await runUsageBackfill(home, NOW, {
      signal: controller.signal,
      batchSize: 3,
      onProgress: (progress) => {
        seenProgress.push(progress);
        if (progress.turnsImported >= 3 && !controller.signal.aborted) {
          controller.abort();
        }
      },
    });

    expect(seenProgress.some((p) => p.phase === 'indexing')).toBe(true);
    expect(seenProgress.some((p) => p.provider === 'claude-code' && p.turnsImported >= 3)).toBe(true);

    const claude = state.providers.find((row) => row.provider === 'claude-code');
    const codex = state.providers.find((row) => row.provider === 'codex-cli');
    expect(claude).toMatchObject({ status: 'partial', reason: 'cancelled' });
    expect(claude!.eligible).toBeGreaterThanOrEqual(3);
    expect(claude!.eligible).toBeLessThan(12);
    expect(codex).toMatchObject({ status: 'partial', reason: 'cancelled', eligible: 0, through: null });

    // Persisted state round-trips 'cancelled' honestly.
    expect(readUsageBackfillState(dir)).toEqual(state);

    // Flushed turns remain safely stored in the ledger.
    const { turns } = await readLedgerWindow({ timeframe: 'all' }, dir, NOW);
    expect(turns).toHaveLength(claude!.eligible);
    expect(turns.every((turn) => turn.provider === 'claude-code')).toBe(true);
  });

  it('handles an already-aborted signal cleanly without scanning any provider', async () => {
    writeRaw('.claude/projects/p/s.jsonl', `${claudeLine('s', 'm1')}\n`);
    const controller = new AbortController();
    controller.abort();

    const state = await runUsageBackfill(home, NOW, { signal: controller.signal });
    expect(state.providers.every((row) => row.status === 'partial' && row.reason === 'cancelled' && row.eligible === 0)).toBe(true);
    expect(readUsageBackfillState(dir)).toEqual(state);
    expect(usageStoreFiles(dir)).toEqual([]);
  });

  it('skips persisting backfill state on shutdown abort while preserving flushed turns', async () => {
    const lines = Array.from({ length: 12 }, (_, i) => claudeLine('shutdown-session', `sd-${i}`)).join('\n') + '\n';
    writeRaw('.claude/projects/p/shutdown-session.jsonl', lines);

    const controller = new AbortController();
    const state = await runUsageBackfill(home, NOW, {
      signal: controller.signal,
      batchSize: 3,
      shouldPersistCancelled: () => false,
      onProgress: (progress) => {
        if (progress.turnsImported >= 3 && !controller.signal.aborted) controller.abort();
      },
    });

    expect(state.providers.find((row) => row.provider === 'claude-code')).toMatchObject({ status: 'partial', reason: 'cancelled', eligible: 3 });
    expect(readUsageBackfillState(dir)).toBeNull();
    const { turns } = await readLedgerWindow({ timeframe: 'all' }, dir, NOW);
    expect(turns).toHaveLength(3);
  });
});

describe('BoundedLineFramer edge cases', () => {
  it('reassembles multi-byte UTF-8 sequences and CRLF split across chunk boundaries and trailing lines without newline', () => {
    const framer = new BoundedLineFramer(1024);
    const full = Buffer.from('alpha—🚀\r\nbeta-café\nfinal-no-newline', 'utf8');
    // Split mid-UTF-8 emoji (after 2 bytes of the 4-byte 🚀) and between \r and \n.
    const emojiOffset = full.indexOf(Buffer.from('🚀', 'utf8'));
    const crOffset = full.indexOf(0x0d);
    const chunks = [
      full.subarray(0, emojiOffset + 2),
      full.subarray(emojiOffset + 2, crOffset + 1),
      full.subarray(crOffset + 1),
    ];

    const lines: Array<string | null> = [];
    for (const chunk of chunks) {
      for (const line of framer.push(chunk)) lines.push(line);
    }
    const trailing = framer.finish();
    if (trailing !== '') lines.push(trailing);

    expect(lines).toEqual(['alpha—🚀', 'beta-café', 'final-no-newline']);
  });

  it('drops oversized lines across chunks as null and frames subsequent lines cleanly', () => {
    const framer = new BoundedLineFramer(16);
    const lines: Array<string | null> = [];
    for (const chunk of [
      Buffer.from('ok-1\n1234567890'),
      Buffer.from('1234567890\nok-2'),
    ]) {
      for (const line of framer.push(chunk)) lines.push(line);
    }
    lines.push(framer.finish());
    expect(lines).toEqual(['ok-1', null, 'ok-2']);
  });
});
