import * as fs from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { IPC } from '../../shared/ipc-channels';
import type { UsageBackfillProgress } from '../../shared/usage-ledger';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { _resetUsageStoreForTesting, recordUsageTurn, startUsageStore } from './usage-attribution-store';
import { cancelUsageBackfill, exportUsageLedger, isUsageBackfillRunning, runManagedUsageBackfill } from './usage-ledger-controls';

const fixture = vi.hoisted(() => ({ root: '' }));
vi.mock('os', async (original) => ({
  ...await original<typeof import('os')>(),
  homedir: () => fixture.root,
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: vi.fn() }));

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

  vi.mocked(broadcastToAllWindows).mockClear();
  expect(cancelUsageBackfill()).toBe(false);
  expect(isUsageBackfillRunning()).toBe(false);

  const state = await runManagedUsageBackfill({ home: fixture.root, throttleMs: 60_000 });
  expect(state.providers.find((row) => row.provider === 'claude-code')).toMatchObject({ status: 'complete', eligible: 15 });
  expect(isUsageBackfillRunning()).toBe(false);

  const events = vi.mocked(broadcastToAllWindows).mock.calls
    .filter(([channel]) => channel === IPC.APP.USAGE_BACKFILL_PROGRESS)
    .map(([, payload]) => payload as UsageBackfillProgress);
  expect(events[0]).toMatchObject({ running: true, phase: 'indexing' });
  expect(events.some((event) => event.running && event.provider === 'claude-code')).toBe(true);
  expect(events.at(-1)).toMatchObject({ running: false, filesScanned: 15, turnsImported: 15 });
  // Throttling collapses rapid intra-provider updates: 1 indexing + 4 provider transitions + 1 final reset = 6.
  expect(events.length).toBeLessThanOrEqual(7);

  // Also resets running=false if backfill throws (e.g. unreadable ledger day).
  vi.mocked(broadcastToAllWindows).mockClear();
  fs.mkdirSync(path.join(fixture.root, 'usage', 'usage-2026-12-30.jsonl'));
  await expect(runManagedUsageBackfill({ home: fixture.root })).rejects.toThrow('Usage history contains unreadable days.');
  expect(isUsageBackfillRunning()).toBe(false);
  const errorEvents = vi.mocked(broadcastToAllWindows).mock.calls
    .filter(([channel]) => channel === IPC.APP.USAGE_BACKFILL_PROGRESS)
    .map(([, payload]) => payload as UsageBackfillProgress);
  expect(errorEvents.at(-1)).toMatchObject({ running: false });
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
