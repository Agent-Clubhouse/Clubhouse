/** Real disposable files; fault injection stays on mocked filesystem exports. */
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { removeTestTempDir } from '../../../../test/temp-dir';

const fixture = vi.hoisted(() => ({ home: '', failTarget: '', retireOnOpen: false, current: true, events: [] as string[] }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => fixture.home } }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../settings-audit', () => ({ auditChanged: vi.fn(), appendSettingsAudit: vi.fn(), currentSettingsOrigin: () => ({ surface: 'ui' }) }));
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>(), promises: await import('fs/promises') }));
vi.mock('fs/promises', async original => {
  const actual = await original<typeof import('fs/promises')>();
  return {
    ...actual,
    open: vi.fn(async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args), file = String(args[0]);
      if (fixture.retireOnOpen) fixture.current = false;
      const writeFile = handle.writeFile.bind(handle), sync = handle.sync.bind(handle), close = handle.close.bind(handle);
      vi.spyOn(handle, 'writeFile').mockImplementation(async (...params) => { await writeFile(...params); fixture.events.push(`write:${file}`); });
      vi.spyOn(handle, 'sync').mockImplementation(async () => { await sync(); fixture.events.push(`sync:${file}`); });
      vi.spyOn(handle, 'close').mockImplementation(async () => { await close(); fixture.events.push(`close:${file}`); });
      return handle;
    }),
    rename: vi.fn(async (from: Parameters<typeof actual.rename>[0], to: Parameters<typeof actual.rename>[1]) => {
      fixture.events.push(`rename:${String(from)}`);
      if (String(to).endsWith(fixture.failTarget) && fixture.failTarget) throw Object.assign(new Error('fixture rename failed'), { code: 'ENOSPC' });
      await actual.rename(from, to);
    }),
  };
});
import { createAssetCatalogStore } from './store';

let dir: string;
beforeEach(async () => {
  fixture.home = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'catalog-atomic-')));
  fixture.failTarget = ''; fixture.retireOnOpen = false; fixture.current = true; fixture.events = [];
  dir = path.join(fixture.home, 'catalog');
});
afterEach(async () => { await removeTestTempDir(fixture.home); });

function files(folder: string): string[] {
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? files(path.join(folder, entry.name)) : [path.join(folder, entry.name)]);
}
const input = { kind: 'block' as const, name: 'Doc', payload: { content: 'Saved text' } };

it('flushes and closes both revision and index staging files before each rename', async () => {
  await createAssetCatalogStore({ dir, newId: () => 'asset-1' }).createAsset(input);
  const renames = fixture.events.filter(event => event.startsWith('rename:'));
  expect(renames).toHaveLength(2);
  for (const event of renames) {
    const file = event.slice('rename:'.length);
    expect(fixture.events.indexOf(`write:${file}`)).toBeGreaterThanOrEqual(0);
    expect(fixture.events.indexOf(`write:${file}`)).toBeLessThan(fixture.events.indexOf(`sync:${file}`));
    expect(fixture.events.indexOf(`sync:${file}`)).toBeLessThan(fixture.events.indexOf(`close:${file}`));
    expect(fixture.events.indexOf(`close:${file}`)).toBeLessThan(fixture.events.indexOf(event));
  }
});

it.each(['catalog.json', '1.json'])('removes failed %s staging files and leaves the catalog unpublished', async target => {
  fixture.failTarget = target;
  await expect(createAssetCatalogStore({ dir, newId: () => 'asset-1' }).createAsset(input)).rejects.toThrow('fixture rename failed');
  expect(files(dir).filter(file => /\.tmp[.-]/.test(file))).toEqual([]);
  expect(fs.existsSync(path.join(dir, 'catalog.json'))).toBe(false);
  expect(fs.existsSync(path.join(dir, 'revisions', 'asset-1', '1.json'))).toBe(target === 'catalog.json');
});

it.runIf(process.platform !== 'win32')('carries the catalog permission bits into its replacement', async () => {
  const store = createAssetCatalogStore({ dir, newId: () => 'asset-1' });
  const entry = await store.createAsset(input), file = path.join(dir, 'catalog.json');
  await fsp.chmod(file, 0o640);
  await store.renameAsset({ assetId: entry.id, expectedName: entry.name, name: 'Next' });
  expect((await fsp.stat(file)).mode & 0o777).toBe(0o640);
});

it('rechecks native authority after opening staging and before writing any payload bytes', async () => {
  fixture.retireOnOpen = true;
  const store = createAssetCatalogStore({ dir, newId: () => 'asset-1' });
  await expect(store.createAsset(input, undefined, {
    check: () => { if (!fixture.current) throw new Error('retired during open'); },
  })).rejects.toThrow('retired during open');
  expect(files(dir)).toEqual([]);
  expect(fixture.events.filter(event => event.startsWith('write:') || event.startsWith('sync:') || event.startsWith('rename:'))).toEqual([]);
  expect(fixture.events.filter(event => event.startsWith('close:'))).toHaveLength(1);
});
