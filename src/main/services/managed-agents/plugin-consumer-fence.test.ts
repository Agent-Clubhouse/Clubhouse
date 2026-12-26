import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { app } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import type { CatalogEntry } from '../../../shared/asset-catalog-types';
import { assetCatalogDir } from '../asset-catalog/store';
import { getBaseDirPath } from '../base-dir';
import { managedStateDir } from './state-store';
import { ManagedError } from './service';
import { pluginConsumerFence } from './plugin-consumer-fence';

vi.mock('node:fs', async original => ({ ...await original<typeof import('node:fs')>() }));

let root: string, userData: string, project: string, catalog: string, revisions: string, folder: string;
const registry = async () => ({ readable: true, projects: [{ path: path.join(root, 'first') }, { path: project }] });
const stale = { code: 'stale', message: 'Shared plugin evidence changed. Preview again.' };
const failed = (message: string) => ({ code: 'failed', message });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'fence-'));
  userData = path.join(root, 'data');
  project = path.join(root, 'project');
  vi.spyOn(app, 'getPath').mockImplementation(name => name === 'userData' ? userData : root);
  catalog = path.join(assetCatalogDir(), 'catalog.json');
  revisions = path.join(assetCatalogDir(), 'revisions');
  folder = path.join(revisions, 'rules');
});

afterEach(() => { removeTestTempDirSync(root); });

function write(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function entry(count = 1): CatalogEntry {
  return {
    id: 'rules', name: 'Rules', kind: 'block', owner: { kind: 'library' }, source: { kind: 'user' },
    createdAt: 'today', headRevision: count,
    revisions: Array.from({ length: count }, (_, i) => ({
      revision: i + 1, savedAt: 'today', contentHash: 'a'.repeat(64), projection: { kind: 'block', bytes: 1 },
    })),
  };
}

describe('consumer records', () => {
  it('fails closed on an unreadable registry', async () => {
    await expect(pluginConsumerFence(async () => ({ readable: false, projects: [] })))
      .rejects.toMatchObject(failed('Plugin consumer registry is unavailable.'));
  });

  it('rechecks the registry after awaiting the project list, before returning a fence', async () => {
    const file = path.join(getBaseDirPath(), 'projects.json');
    write(file, []);
    await expect(pluginConsumerFence(async () => {
      write(file, [{ path: project }]);
      return registry();
    })).rejects.toMatchObject(stale);
  });

  const settings = ['free-agent-settings', 'chat-runtime-settings', 'experimental-settings', 'orchestrator-settings', 'agent-grants'];
  it.each([
    'projects.json', 'state.json', 'catalog.json', 'agents.json', 'settings.json',
    ...settings.flatMap(name => [name + '.json', name + '.json.bak']),
  ])('detects a newly appearing %s', async name => {
    const paths: Record<string, string> = {
      'projects.json': getBaseDirPath(), 'state.json': managedStateDir(), 'catalog.json': assetCatalogDir(),
      'agents.json': path.join(project, '.clubhouse'), 'settings.json': path.join(project, '.clubhouse'),
    };
    const check = await pluginConsumerFence(registry);
    expect(check).not.toThrow();
    write(path.join(paths[name] ?? userData, name), {});
    expect(check).toThrow(ManagedError);
    expect(check).toThrow(expect.objectContaining(stale));
  });

  it.each([2, 3])('accepts catalog version %i', async version => {
    write(catalog, { version, assets: {} });
    expect(await pluginConsumerFence(registry)).not.toThrow();
  });

  it.each([
    { value: 'text' }, { value: [] }, { value: { version: 1, assets: {} } },
    { value: { version: 3, assets: null } }, { value: { version: 3, assets: 1 } },
    { value: { version: 3, assets: [] } }, { value: { version: 3, assets: { wrong: entry() } } },
    { value: { version: 3, assets: { rules: { ...entry(), revisions: [] } } } },
  ])('refuses invalid catalog evidence %#', async ({ value }) => {
    write(catalog, value);
    await expect(pluginConsumerFence(registry)).rejects.toMatchObject(failed('Plugin catalog evidence is invalid.'));
  });
});

describe('revision evidence', () => {
  beforeEach(() => {
    write(catalog, { version: 3, assets: { rules: entry() } });
  });

  it('witnesses even older revisions but skips deleted assets with no files', async () => {
    const removed = { ...entry(), id: 'gone', deletedAt: 'today' };
    write(catalog, { version: 3, assets: { rules: entry(2), gone: removed } });
    const first = path.join(folder, '1.json');
    write(first, 'first');
    write(path.join(folder, '2.json'), 'second');
    const check = await pluginConsumerFence(registry);
    expect(check).not.toThrow();
    write(first, 'changed on disk');
    expect(check).toThrow(expect.objectContaining(stale));
  });

  it.each(['file', 'junction'])('rejects a parent that is a %s', async kind => {
    fs.mkdirSync(revisions);
    if (kind === 'file') fs.writeFileSync(folder, '');
    else {
      const target = path.join(root, 'redirect');
      write(path.join(target, '1.json'), {});
      fs.symlinkSync(target, folder, 'junction');
    }
    await expect(pluginConsumerFence(registry)).rejects.toMatchObject(failed('Plugin revision evidence is unavailable.'));
  });

  it('detects replacing the revisions root even when its contents are moved back intact', async () => {
    write(path.join(folder, '1.json'), {});
    const check = await pluginConsumerFence(registry);
    const old = path.join(root, 'old');
    fs.renameSync(revisions, old);
    fs.mkdirSync(revisions);
    fs.renameSync(path.join(old, 'rules'), folder);
    expect(check).toThrow(expect.objectContaining(stale));
  });

  // Inject only revision I/O. Mutable records still go through readTemplatePrimary on disk.
  function revisionIO() {
    const file = path.join(folder, '1.json');
    write(file, {});
    const fileStat = fs.lstatSync(file, { bigint: true });
    const rootStat = fs.lstatSync(revisions, { bigint: true });
    const folderStat = fs.lstatSync(folder, { bigint: true });
    const io = {
      parent: (name: string) => name === revisions ? rootStat : folderStat,
      named: () => fileStat,
      descriptor: () => fileStat,
      opens: 0, closes: 0, flags: undefined as string | number | undefined,
    };
    const { lstatSync, openSync, fstatSync, closeSync } = fs;
    const fd = -1;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((name: fs.PathLike, opts?: fs.StatSyncOptions) => {
      if (name === revisions || name === folder) return io.parent(name);
      if (String(name).startsWith(folder + path.sep)) return io.named();
      return lstatSync(name, opts);
    }) as typeof fs.lstatSync);
    vi.spyOn(fs, 'openSync').mockImplementation((name, flags, mode) => {
      if (!String(name).startsWith(folder + path.sep)) return openSync(name, flags, mode);
      io.opens++;
      io.flags = flags;
      return fd;
    });
    vi.spyOn(fs, 'fstatSync').mockImplementation(((handle: number, opts?: fs.StatOptions) =>
      handle === fd ? io.descriptor() : fstatSync(handle, opts)) as typeof fs.fstatSync);
    vi.spyOn(fs, 'closeSync').mockImplementation(handle => {
      if (handle === fd) io.closes++;
      else closeSync(handle);
    });
    return io;
  }

  it('rechecks the asset directory type before opening, even with identical identity fields', async () => {
    const io = revisionIO();
    const check = await pluginConsumerFence(registry);
    const opens = io.opens;
    io.parent(folder).isDirectory = () => false;
    expect(check).toThrow(expect.objectContaining(stale));
    expect(io.opens).toBe(opens);
  });

  it.each(['dev', 'ino', 'birthtimeNs', 'size', 'mtimeNs', 'ctimeNs'] as const)(
    'invalidates consent when only revision %s changes between checks', async field => {
      const io = revisionIO();
      const check = await pluginConsumerFence(registry);
      // The name and descriptor agree on both reads. Only the saved witness differs.
      io.named()[field] += 1n;
      expect(check).toThrow(expect.objectContaining(stale));
      expect(io.closes).toBe(io.opens);
    },
  );

  it('stops before opening revision 20,001', async () => {
    const io = revisionIO();
    write(catalog, { version: 3, assets: { rules: entry(20_001) } });
    await expect(pluginConsumerFence(registry)).rejects.toMatchObject(failed('Plugin review inventory exceeds the host read limit.'));
    expect(io.opens).toBe(20_000);
    expect(io.closes).toBe(io.opens);
  });

  const limit = 128n * 1024n * 1024n;
  it('accepts exactly 128 MiB with read-only, no-follow and nonblocking flags where available', async () => {
    const io = revisionIO();
    io.named().size = limit;
    await pluginConsumerFence(registry);
    expect(io.flags).toBe(fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    expect(io.opens).toBe(2);
    expect(io.closes).toBe(io.opens);
  });

  it.each([{ isFile: () => false }, { nlink: 2n }, { size: limit + 1n }])('closes a refused descriptor %#', async override => {
    const io = revisionIO();
    const stat = Object.assign(io.descriptor(), override);
    io.descriptor = () => stat;
    await expect(pluginConsumerFence(registry)).rejects.toMatchObject(failed('Plugin revision evidence exceeds the host read limit.'));
    expect(io.closes).toBe(1);
  });

  it.each(['link', 'named file', 'open descriptor'])('refuses a race on the %s and still closes', async race => {
    const io = revisionIO();
    const stat = io.named();
    const changed = Object.create(stat) as fs.BigIntStats;
    if (race === 'link') changed.isSymbolicLink = () => true;
    else changed.ino = stat.ino + 1n;
    if (race === 'open descriptor') {
      let reads = 0;
      io.descriptor = () => ++reads === 1 ? stat : changed;
    } else io.named = () => changed;
    await expect(pluginConsumerFence(registry)).rejects.toMatchObject({ code: 'stale' });
    expect(io.closes).toBe(1);
  });
});
