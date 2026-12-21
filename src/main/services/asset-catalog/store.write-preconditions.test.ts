/** Real disposable catalogue files/atomic renames; no provider, live configuration or device effects. */
import { removeTestTempDir } from '../../../../test/temp-dir';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({ home: '' }));
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>(), promises: await import('fs/promises') }));
vi.mock('node:fs/promises', async original => { const actual = await original<typeof import('node:fs/promises')>(); return { ...actual, rename: vi.fn(actual.rename) }; });
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => fixture.home } }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../settings-audit', () => ({ auditChanged: vi.fn(), appendSettingsAudit: vi.fn(), currentSettingsOrigin: () => ({ surface: 'ui' }) }));
import { createAssetCatalogStore, type AssetCatalogStore, type AssetCatalogWritePrecondition } from './store';
let root: string, store: AssetCatalogStore;
const input = { kind: 'block' as const, name: 'Original', payload: { content: 'Literal custom text' } };
beforeEach(async () => { fixture.home = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'catalog-write-preconditions-'))); root = path.join(fixture.home, 'catalog'); store = createAssetCatalogStore({ dir: root }); });
afterEach(async () => { await removeTestTempDir(fixture.home); });
it('checks before the first native effect and refuses a retired creation without creating a directory', async () => {
  const effect = vi.fn(), committed = vi.fn();
  await expect(store.createAsset(input, undefined, { check: () => { throw new Error('retired'); }, effect, committed })).rejects.toThrow('retired');
  expect(fs.existsSync(root)).toBe(false); expect(effect).not.toHaveBeenCalled(); expect(committed).not.toHaveBeenCalled();
});
it.each(['revision', 'rename'] as const)('refuses a retired %s edit before native effects and preserves the exact primary', async kind => {
  const entry = await store.createAsset(input), before = await fsp.readFile(path.join(root, 'catalog.json'), 'utf8');
  const guard = { check: () => { throw new Error('retired'); }, effect: vi.fn(), committed: vi.fn() };
  await expect(kind === 'revision' ? store.saveRevision({ assetId: entry.id, expectedRevision: 1, payload: { content: 'Never published' } }, guard)
    : store.renameAsset({ assetId: entry.id, expectedName: entry.name, name: 'Never renamed' }, guard)).rejects.toThrow('retired');
  expect(await fsp.readFile(path.join(root, 'catalog.json'), 'utf8')).toBe(before); expect(guard.effect).not.toHaveBeenCalled(); expect(guard.committed).not.toHaveBeenCalled();
});
it('rechecks synchronously after the legacy asynchronous creation precondition and distinguishes orphan revision effects', async () => {
  let current = true;
  const effect = vi.fn(), committed = vi.fn();
  await expect(store.createAsset(input, async () => { await Promise.resolve(); current = false; }, {
    check: () => { if (!current) throw new Error('retired after await'); }, effect, committed,
  })).rejects.toThrow('retired after await');
  expect(Object.keys((await store.read()).assets)).toEqual([]); expect(effect.mock.calls.map(([phase]) => phase)).toEqual(['revision', 'catalog']);
  expect(fs.existsSync(path.join(root, 'revisions'))).toBe(true); expect(committed).not.toHaveBeenCalled();
});
it.runIf(process.platform === 'win32')('rechecks before every native rename retry and never publishes after authority retires during the first attempt', async () => {
  const original = await store.createAsset(input), before = await fsp.readFile(path.join(root, 'catalog.json'), 'utf8');
  let current = true, primaryAttempts = 0;
  vi.mocked(fsp.rename).mockImplementation(async (from, to) => {
    if (to === path.join(root, 'catalog.json')) { primaryAttempts++; current = false; throw Object.assign(new Error('fixture busy'), { code: 'EBUSY' }); }
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    await actual.rename(from, to);
  });
  const retrying = createAssetCatalogStore({ dir: root });
  const committed = vi.fn();
  await expect(retrying.renameAsset({ assetId: original.id, expectedName: original.name, name: 'Next' }, {
    check: () => { if (!current) throw new Error('retired retry'); }, committed,
  })).rejects.toThrow('retired retry');
  expect(primaryAttempts).toBe(1); expect(committed).not.toHaveBeenCalled(); expect(await fsp.readFile(path.join(root, 'catalog.json'), 'utf8')).toBe(before);
});
it('observes each accepted primary once and keeps observer mutation or failure separate from the saved entry', async () => {
  const observed: Array<{ id: string; revision: number; name: string }> = [], phases: string[] = [];
  const guard: AssetCatalogWritePrecondition = { check: vi.fn(), effect: phase => phases.push(phase), committed: entry => {
    observed.push({ id: entry.id, revision: entry.headRevision, name: entry.name });
    (entry as { name: string }).name = 'observer-only mutation'; throw new Error('observer unavailable');
  } };
  const created = await store.createAsset(input, undefined, guard);
  const revised = await store.saveRevision({ assetId: created.id, expectedRevision: 1, payload: { content: 'Next custom text' } }, guard);
  const renamed = await store.renameAsset({ assetId: created.id, expectedName: revised.name, name: 'Renamed' }, guard);
  expect(observed).toEqual([{ id: created.id, revision: 1, name: 'Original' }, { id: created.id, revision: 2, name: 'Original' }, { id: created.id, revision: 2, name: 'Renamed' }]);
  expect(phases).toEqual(['revision', 'catalog', 'revision', 'catalog', 'catalog']); expect(renamed.name).toBe('Renamed');
  expect((await store.read()).assets[created.id].name).toBe('Renamed'); expect(await store.readRevision(created.id, 2)).toEqual({ content: 'Next custom text' });
});
it('checks a queued operation only after its predecessor releases and never revives its retired authority', async () => {
  let markEntered!: () => void, release!: () => void, current = true;
  const entered = new Promise<void>(resolve => { markEntered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = store.createAsset(input, async () => { markEntered(); await gate; });
  await Promise.race([entered, first]);
  const second = store.createAsset({ ...input, name: 'Queued' }, undefined, { check: () => { if (!current) throw new Error('retired queued owner'); } });
  const refused = expect(second).rejects.toThrow('retired queued owner'); current = false; release(); await first; await refused;
  expect(Object.values((await store.read()).assets).map(entry => entry.name)).toEqual(['Original']);
});
