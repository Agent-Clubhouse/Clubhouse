import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { removeTestTempDir } from '../../../test/temp-dir';
const h = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', async () => {
  const actual = await vi.importActual<typeof import('../../__mocks__/electron')>('../../__mocks__/electron');
  return { ...actual, app: { ...actual.app, getPath: () => h.dir } };
});
import { createSettingsStore, resetAllSettingsStoresForTests } from './settings-store';
import { withRemoteManagementAuthority } from './remote-management-authority';
function deferred() { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve; }); return { promise, release }; }
beforeEach(async () => { h.dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'conditional-telemetry-store-')); resetAllSettingsStoresForTests(); });
afterEach(async () => { vi.restoreAllMocks(); await removeTestTempDir(h.dir); });

describe('additive conditional settings commit', () => {
  it('compares and swaps the logical value synchronously before separate durable I/O', async () => {
    const store = createSettingsStore('conditional.json', { count: 0 });
    const order: string[] = [];
    await store.update(() => ({ count: 1 }), { prepare: async () => {}, check: () => {}, logicalCommit: commit => {
      order.push('compare'); expect(store.get().count).toBe(0);
      commit(); order.push('logical-commit'); expect(store.get().count).toBe(1);
      expect(fs.existsSync(path.join(h.dir, 'conditional.json'))).toBe(false);
    } });
    expect(order).toEqual(['compare', 'logical-commit']);
    expect(JSON.parse(fs.readFileSync(path.join(h.dir, 'conditional.json'), 'utf8'))).toEqual({ count: 1 });
  });
  it('leaves both cache and disk unchanged when the final logical comparison refuses', async () => {
    const store = createSettingsStore('conditional.json', { count: 0 }); await store.save({ count: 0 });
    const before = fs.readFileSync(path.join(h.dir, 'conditional.json'), 'utf8');
    await expect(store.update(() => ({ count: 1 }), { prepare: async () => {}, check: () => {}, logicalCommit: () => { throw new Error('changed'); } })).rejects.toThrow('changed');
    expect(store.get().count).toBe(0); expect(fs.readFileSync(path.join(h.dir, 'conditional.json'), 'utf8')).toBe(before);
  });
  it('never rolls a failed older persist over a newer logical or durable update', async () => {
    const store = createSettingsStore('conditional.json', { count: 0 }); await store.save({ count: 0 });
    const entered = deferred(), resume = deferred(); const rename = fs.promises.rename; let first = true;
    vi.spyOn(console, 'error').mockImplementation(() => {}); vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => { if (first) { first = false; entered.release(); await resume.promise; throw new Error('synthetic failure'); } return rename(from, to); });
    const older = store.save({ count: 1 }, { prepare: async () => {}, check: () => {}, logicalCommit: commit => commit() }).catch(error => error);
    await entered.promise; const newer = store.save({ count: 2 }); resume.release();
    expect(await older).toBeInstanceOf(Error); await newer;
    expect(store.get().count).toBe(2); expect(JSON.parse(fs.readFileSync(path.join(h.dir, 'conditional.json'), 'utf8')).count).toBe(2);
  });
  it('preserves existing authority checks and the opt-in callback across queued updates', async () => {
    const store = createSettingsStore('conditional.json', { count: 0 }); const logical = vi.fn((commit: () => void) => commit()); const check = vi.fn();
    await withRemoteManagementAuthority(check, () => store.update(() => ({ count: 1 }), { prepare: async () => {}, check: () => {}, logicalCommit: logical }));
    expect(logical).toHaveBeenCalledOnce(); expect(check).toHaveBeenCalled(); expect(store.get().count).toBe(1);
    // Ordinary callers still use the original save path.
    await store.save({ count: 2 }); expect(store.get().count).toBe(2);
  });
});
