import * as fs from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { _resetUsageStoreForTesting, recordUsageTurn, startUsageStore } from './usage-attribution-store';
import { exportUsageLedger } from './usage-ledger-controls';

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
