import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
vi.mock('fs/promises', async original => { const actual = await original<typeof import('fs/promises')>(); return { ...actual, open: vi.fn(actual.open) }; });
import * as os from 'node:os';
import * as path from 'node:path';
vi.mock('electron', () => ({ app: { getPath: () => '/unused' } }));
import { readRestartReceiptForDisplay } from './state-store';
let dir: string;
const receipt = { id: 'restart-test', agentId: 'a', requestedAt: '2026-12-02T20:00:00Z', whenTurnEnds: false, fresh: false, outcome: 'requested', requestedParts: [] };
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'restart-inspection-')); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });
const write = (value: unknown) => fs.writeFile(path.join(dir, 'state.json'), JSON.stringify(value));
describe('passive bounded restart receipt inspection', () => {
  it('distinguishes a missing history file from unavailable metadata without creating anything', async () => {
    expect(await readRestartReceiptForDisplay('a', dir)).toBeNull();
    expect(await fs.readdir(dir)).toEqual([]);
  });
  it('refuses requested history moved away after leaf observation but before open (#4293 review)', async () => {
    await write({ version: 1, restarts: [receipt] });
    const open = vi.mocked(fs.open).getMockImplementation()!;
    vi.mocked(fs.open).mockImplementationOnce(async (...args: Parameters<typeof fs.open>) => {
      await fs.rename(path.join(dir, 'state.json'), path.join(dir, 'retained-history.json'));
      return open(...args);
    });
    await expect(readRestartReceiptForDisplay('a', dir)).rejects.toThrow('unavailable');
    expect(JSON.parse(await fs.readFile(path.join(dir, 'retained-history.json'), 'utf8')).restarts[0].outcome).toBe('requested');
  });

  it.each([1, 2])('returns only the selected last validated receipt from state v%s and never changes the file', async version => {
    await write({ version, restarts: [receipt, { ...receipt, outcome: 'failed' }] });
    const before = await fs.readFile(path.join(dir, 'state.json'));
    expect(await readRestartReceiptForDisplay('a', dir)).toMatchObject({ agentId: 'a', outcome: 'failed' });
    expect(await fs.readFile(path.join(dir, 'state.json'))).toEqual(before);
    expect(await fs.readdir(dir)).toEqual(['state.json']);
  });
  it.each([{ version: 1, restarts: {} }, { version: 1, restarts: [{ ...receipt, outcome: 'malformed' }] }, { version: 3, restarts: [receipt] }, { version: 1, restarts: Array.from({ length: 101 }, () => receipt) }])('refuses damaged or unbounded history instead of dropping it', async value => {
    await write(value); await expect(readRestartReceiptForDisplay('a', dir)).rejects.toThrow('unavailable');
    expect(await fs.readdir(dir)).toEqual(['state.json']);
  });
  it('refuses malformed JSON and an oversized file without writing a recovery marker', async () => {
    await fs.writeFile(path.join(dir, 'state.json'), '{broken');
    await expect(readRestartReceiptForDisplay('a', dir)).rejects.toThrow('unavailable');
    await fs.writeFile(path.join(dir, 'state.json'), ' '.repeat(512 * 1024 + 1));
    await expect(readRestartReceiptForDisplay('a', dir)).rejects.toThrow('unavailable');
    expect(await fs.readdir(dir)).toEqual(['state.json']);
  });
  it.skipIf(process.platform === 'win32')('refuses a symlink instead of following it', async () => {
    await fs.writeFile(path.join(dir, 'other.json'), JSON.stringify({ version: 1, restarts: [receipt] }));
    await fs.symlink(path.join(dir, 'other.json'), path.join(dir, 'state.json'));
    await expect(readRestartReceiptForDisplay('a', dir)).rejects.toThrow('unavailable');
  });
});
