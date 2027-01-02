import * as fs from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { UsageBackfillProgress } from '../../shared/usage-ledger';
import { _resetUsageStoreForTesting, recordUsageTurn, startUsageStore } from './usage-attribution-store';
import { readUsageBackfillState } from './usage-backfill';
import { readLedgerWindow } from './usage-insights';
import {
  backfillUsageOnce, cancelUsageBackfill, exportUsageLedger, isUsageBackfillRunning,
  onUsageBackfillProgress, runManagedUsageBackfill, withUsageLedger,
} from './usage-ledger-controls';

const fixture = vi.hoisted(() => ({ root: '' }));
vi.mock('os', async (original) => ({
  ...await original<typeof import('os')>(),
  homedir: () => fixture.root,
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

let destinationDir: string;

beforeEach(() => {
  fixture.root = fs.mkdtempSync(path.join(tmpdir(), 'usage-export-'));
  const dir = path.join(fixture.root, 'usage');
  destinationDir = path.join(fixture.root, 'exports');
  fs.mkdirSync(destinationDir);
  startUsageStore({ dir, recording: () => true });
  recordUsageTurn({ recordId: 'turn-1', provider: 'codex-cli', output: 42 }, Date.now() - 1000);
});

afterEach(() => {
  _resetUsageStoreForTesting();
  removeTestTempDirSync(fixture.root);
});

it('replaces an existing export with complete JSON and retains private file permissions', async () => {
  const destination = path.join(destinationDir, 'usage.json');
  fs.writeFileSync(destination, 'older export', { mode: 0o644 });

  await exportUsageLedger(destination, 'json', { timeframe: 'all' });

  expect(JSON.parse(fs.readFileSync(destination, 'utf8'))).toMatchObject({
    version: 1, turns: [{ recordId: 'turn-1', output: 42 }],
  });
  if (process.platform !== 'win32') expect(fs.statSync(destination).mode & 0o777).toBe(0o600);
  expect(fs.readdirSync(destinationDir)).toEqual(['usage.json']);
});

it.skipIf(process.platform === 'win32').each(['symlinkSync', 'linkSync'] as const)(
  'refuses a destination made with %s and removes its own staging file',
  async (link) => {
    const target = path.join(fixture.root, 'target');
    const destination = path.join(destinationDir, 'usage.csv');
    fs.writeFileSync(target, 'keep this file');
    fs[link](target, destination);

    await expect(exportUsageLedger(destination, 'csv', { timeframe: 'all' })).rejects.toMatchObject({ code: 'EUNSAFE' });

    expect(fs.readFileSync(destination, 'utf8')).toBe('keep this file');
    expect(fs.readFileSync(target, 'utf8')).toBe('keep this file');
    expect(fs.readdirSync(destinationDir)).toEqual(['usage.csv']);
  },
);

it('broadcasts throttled progress across providers and always resets running=false on completion or error', async () => {
  const projectDir = path.join(fixture.root, '.claude', 'projects', 'demo');
  fs.mkdirSync(projectDir, { recursive: true });
  const when = new Date(Date.now() - 10_000).toISOString();
  for (let i = 0; i < 15; i++) {
    fs.writeFileSync(path.join(projectDir, `s-${i}.jsonl`), JSON.stringify({
      type: 'assistant',
      sessionId: `s-${i}`,
      timestamp: when,
      message: { id: `m-${i}`, usage: { input_tokens: 10, output_tokens: 2 } },
    }) + '\n');
  }

  const events: UsageBackfillProgress[] = [];
  const off = onUsageBackfillProgress((progress) => events.push(progress));
  try {
    expect(cancelUsageBackfill()).toBe(false);
    expect(isUsageBackfillRunning()).toBe(false);

    const state = await runManagedUsageBackfill({ home: fixture.root, throttleMs: 60_000 });
    expect(state.providers.find((row) => row.provider === 'claude-code')).toMatchObject({ status: 'complete', eligible: 15 });
    expect(isUsageBackfillRunning()).toBe(false);

    expect(events[0]).toMatchObject({ running: true, phase: 'indexing' });
    expect(events.some((event) => event.running && event.provider === 'claude-code')).toBe(true);
    expect(events.at(-1)).toMatchObject({ running: false, filesScanned: 15, turnsImported: 15 });
    // Throttling collapses rapid intra-provider updates: 1 indexing + 4 provider transitions + 1 final reset = 6.
    expect(events.length).toBeLessThanOrEqual(7);

    // Also resets running=false if backfill throws (e.g. unreadable ledger day).
    events.length = 0;
    fs.mkdirSync(path.join(fixture.root, 'usage', 'usage-2026-12-30.jsonl'));
    await expect(runManagedUsageBackfill({ home: fixture.root })).rejects.toThrow('Usage history contains unreadable days.');
    expect(isUsageBackfillRunning()).toBe(false);
    expect(events.at(-1)).toMatchObject({ running: false });
  } finally {
    off();
  }
});

it('cancels an active managed backfill immediately and emits cancelling followed by running=false', async () => {
  const projectDir = path.join(fixture.root, '.claude', 'projects', 'cancel');
  fs.mkdirSync(projectDir, { recursive: true });
  const when = new Date(Date.now() - 10_000).toISOString();
  const lines = Array.from({ length: 12 }, (_, i) => JSON.stringify({
    type: 'assistant',
    sessionId: 'cancel',
    timestamp: when,
    message: { id: `m-${i}`, usage: { input_tokens: 5, output_tokens: 1 } },
  })).join('\n') + '\n';
  fs.writeFileSync(path.join(projectDir, 'cancel.jsonl'), lines);

  const seen: UsageBackfillProgress[] = [];
  let cancelled = false;
  const state = await runManagedUsageBackfill({
    home: fixture.root,
    batchSize: 3,
    throttleMs: 0,
    onProgress: (progress) => {
      seen.push(progress);
      if (progress.running && progress.turnsImported >= 3 && !cancelled) {
        cancelled = true;
        expect(isUsageBackfillRunning()).toBe(true);
        expect(cancelUsageBackfill()).toBe(true);
      }
    },
  });

  expect(cancelled).toBe(true);
  expect(isUsageBackfillRunning()).toBe(false);
  expect(seen.some((event) => event.running && event.phase === 'cancelling')).toBe(true);
  expect(seen.at(-1)).toMatchObject({ running: false });
  expect(state.providers.find((row) => row.provider === 'claude-code')).toMatchObject({ status: 'partial', reason: 'cancelled' });
  expect(state.providers.find((row) => row.provider === 'codex-cli')).toMatchObject({ status: 'partial', reason: 'cancelled', eligible: 0 });
});

it('cancels a backfill queued behind a blocked withUsageLedger read without scanning', async () => {
  const projectDir = path.join(fixture.root, '.claude', 'projects', 'queued');
  fs.mkdirSync(projectDir, { recursive: true });
  const when = new Date(Date.now() - 10_000).toISOString();
  fs.writeFileSync(path.join(projectDir, 'q.jsonl'), JSON.stringify({
    type: 'assistant',
    sessionId: 'q',
    timestamp: when,
    message: { id: 'qm-1', usage: { input_tokens: 10, output_tokens: 2 } },
  }) + '\n');

  let releaseRead!: () => void;
  let readStartedResolve!: () => void;
  const readStarted = new Promise<void>((resolve) => { readStartedResolve = resolve; });
  const blockedRead = withUsageLedger(() => new Promise<void>((resolve) => {
    releaseRead = resolve;
    readStartedResolve();
  }));
  await readStarted;

  const seen: UsageBackfillProgress[] = [];
  const queuedBackfill = runManagedUsageBackfill({
    home: fixture.root,
    throttleMs: 0,
    onProgress: (progress) => seen.push(progress),
  });

  // Backfill is registered immediately even while queued behind blockedRead.
  expect(isUsageBackfillRunning()).toBe(true);
  expect(cancelUsageBackfill()).toBe(true);
  expect(seen.some((event) => event.running && event.phase === 'cancelling')).toBe(true);

  releaseRead();
  await blockedRead;
  const state = await queuedBackfill;

  expect(isUsageBackfillRunning()).toBe(false);
  expect(seen.at(-1)).toMatchObject({ running: false });
  expect(state.providers.every((row) => row.status === 'partial' && row.reason === 'cancelled' && row.eligible === 0)).toBe(true);
  const { turns } = await readLedgerWindow({ timeframe: 'all', provider: 'claude-code' }, path.join(fixture.root, 'usage'));
  expect(turns).toHaveLength(0);
});

it('allows backfillUsageOnce to retry and complete on next launch after a shutdown abort', async () => {
  const defaultDir = path.join(fixture.root, '.clubhouse', 'usage');
  startUsageStore({ dir: defaultDir, recording: () => true });

  const projectDir = path.join(fixture.root, '.claude', 'projects', 'startup');
  fs.mkdirSync(projectDir, { recursive: true });
  const when = new Date(Date.now() - 10_000).toISOString();
  const lines = Array.from({ length: 12 }, (_, i) => JSON.stringify({
    type: 'assistant',
    sessionId: 'startup',
    timestamp: when,
    message: { id: `sm-${i}`, usage: { input_tokens: 5, output_tokens: 1 } },
  })).join('\n') + '\n';
  fs.writeFileSync(path.join(projectDir, 'startup.jsonl'), lines);

  let aborted = false;
  await backfillUsageOnce({
    home: fixture.root,
    batchSize: 3,
    throttleMs: 0,
    onProgress: (progress) => {
      if (progress.running && progress.turnsImported >= 3 && !aborted) {
        aborted = true;
        expect(cancelUsageBackfill({ persistCancelled: false })).toBe(true);
      }
    },
  });

  expect(aborted).toBe(true);
  // Shutdown abort must NOT persist a cancelled watermark so next launch retries.
  expect(readUsageBackfillState(defaultDir)).toBeNull();
  expect((await readLedgerWindow({ timeframe: 'all', provider: 'claude-code' }, defaultDir)).turns).toHaveLength(3);

  // Next launch retries backfillUsageOnce() and finishes without duplicating flushed rows.
  await backfillUsageOnce({ home: fixture.root, batchSize: 3 });
  expect(readUsageBackfillState(defaultDir)?.providers.find((row) => row.provider === 'claude-code')).toMatchObject({
    status: 'complete',
    eligible: 12,
  });
  expect((await readLedgerWindow({ timeframe: 'all', provider: 'claude-code' }, defaultDir)).turns).toHaveLength(12);
});
