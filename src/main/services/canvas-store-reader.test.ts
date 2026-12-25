import * as fs from 'node:fs';
import * as fsp from 'fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import {
  getAgentCanvasMemberships, getTargetCanvasIndex, listCanvasStoreLocations, readCanvasForNavigation,
  readCanvasStore, readKvKey, type CanvasStoreLocation,
} from './canvas-store-reader';
import { getGlobalPluginDataDir } from './plugin-storage';
import * as projects from './project-store';
import { logFailure } from './log-failure';

vi.mock('./plugin-storage', () => ({ getGlobalPluginDataDir: vi.fn() }));
vi.mock('./project-store', () => ({ peekProjectsChecked: vi.fn(), list: vi.fn() }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));
vi.mock('fs/promises', async (original) => ({ ...await original<typeof import('fs/promises')>() }));

let root: string;
let home: CanvasStoreLocation;
let project: CanvasStoreLocation;
const strict = { strict: true };
const agent = { id: 'v', type: 'agent', agentId: 'a' };
const canvas = { id: 'c', views: [agent] };
const wire = { agentId: 'a', targetId: 'b', targetKind: 'agent', label: 'Talk' };

function put(location: CanvasStoreLocation, file: string, value: unknown) {
  fs.mkdirSync(location.kvDir, { recursive: true });
  fs.writeFileSync(path.join(location.kvDir, file), typeof value === 'string' ? value : JSON.stringify(value));
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-reader-')));
  vi.mocked(getGlobalPluginDataDir).mockReturnValue(root);
  home = { scope: 'app', kvDir: path.join(root, 'canvas', 'kv') };
  const folder = path.join(root, 'work');
  fs.mkdirSync(folder);
  project = {
    scope: 'project', projectId: 'p', projectName: 'Work', projectPath: folder,
    kvDir: path.join(folder, '.clubhouse', 'plugin-data-local', 'canvas', 'kv'),
  };
  const saved = [{ id: 'p', name: 'folder', displayName: 'Work', path: folder }, { id: 'remote', name: 'Remote', path: '' }];
  vi.mocked(projects.peekProjectsChecked).mockResolvedValue({ projects: saved, readable: true });
  vi.mocked(projects.list).mockResolvedValue(saved);
});
afterEach(() => {
  vi.restoreAllMocks();
  removeTestTempDirSync(root);
});

describe('read-only recovery', () => {
  it('distinguishes an unused nested store from an invalid parent without creating directories', async () => {
    expect(await readCanvasStore(home, strict)).toEqual({ location: home, canvases: [], wires: [], problems: [] });
    const blocker = path.join(root, 'canvas');
    fs.writeFileSync(blocker, 'user');
    expect(await readCanvasStore(home, strict)).toEqual({
      location: home, canvases: null, wires: null,
      problems: [expect.stringContaining('instances unusable'), expect.stringContaining('connections unreadable')],
    });
    expect(await readKvKey(home.kvDir, 'x')).toEqual({ status: 'missing' });
    expect(fs.readFileSync(blocker, 'utf8')).toBe('user');
  });

  it('checks the nearest ancestor even when Windows reports a missing child under a regular file', async () => {
    fs.writeFileSync(path.join(root, 'canvas'), 'blocker');
    const missing = Object.assign(new Error('missing'), { code: 'ENOENT' });
    vi.spyOn(fsp, 'readFile').mockRejectedValue(missing);
    vi.spyOn(fsp, 'lstat').mockRejectedValueOnce(missing);
    expect(await readKvKey(home.kvDir, 'x', strict)).toEqual({
      status: 'unreadable', error: 'not a directory: ' + path.join(root, 'canvas'),
    });
  });

  it('verifies a linked directory before accepting a missing key', async () => {
    fs.symlinkSync(path.join(root, 'work'), path.join(root, 'canvas'), 'junction');
    expect(await readKvKey(home.kvDir, 'x', strict)).toEqual({ status: 'missing' });
  });

  it('preserves primary I/O errors with a missing backup and treats ENOTDIR as absent only in permissive mode', async () => {
    const failure = (code: string) => Object.assign(new Error(code), { code });
    const read = vi.spyOn(fsp, 'readFile');
    read.mockRejectedValueOnce(failure('EIO'));
    expect(await readKvKey(root, 'x')).toEqual({ status: 'unreadable', error: 'EIO' });
    read.mockRejectedValue(failure('ENOTDIR'));
    expect(await readKvKey(root, 'x', strict)).toEqual({ status: 'unreadable', error: 'ENOTDIR' });
    expect(await readKvKey(root, 'x')).toEqual({ status: 'missing' });
  });

  it('reports broken recovery data and non-array connections independently', async () => {
    put(home, 'canvas-instances-backup.json', '{');
    put(home, 'canvas-wires.json', {});
    expect(await readCanvasStore(home)).toEqual({
      location: home, canvases: null, wires: null,
      problems: [expect.stringContaining('invalid JSON'), 'canvas connections are not an array'],
    });
  });

  it('prefers a readable primary, then .bak, then the renderer recovery key, leaving all copies intact', async () => {
    const key = 'canvas-instances';
    put(home, key + '.json', '{');
    put(home, key + '.json.bak', [canvas]);
    put(home, key + '-backup.json', [{ id: 'fallback', views: [] }]);
    expect(await readKvKey(home.kvDir, key, strict)).toMatchObject({ status: 'unreadable', error: expect.stringMatching(/invalid JSON/) });
    expect((await readCanvasStore(home)).canvases).toMatchObject([{ id: 'c' }]);
    expect(fs.readFileSync(path.join(home.kvDir, key + '.json'), 'utf8')).toBe('{');
    put(home, key + '.json', []);
    expect(await readKvKey(home.kvDir, key)).toEqual({ status: 'ok', value: [] });
    expect((await readCanvasStore(home)).canvases).toEqual([{ id: 'fallback', name: 'fallback', views: [] }]);
    expect((await readCanvasStore(home, strict)).canvases).toBeNull();
    expect(fs.readdirSync(home.kvDir).sort()).toEqual(['canvas-instances-backup.json', 'canvas-instances.json', 'canvas-instances.json.bak']);
  });

  it('refuses recovery-only instances and wires in strict mode', async () => {
    put(home, 'canvas-instances-backup.json', [canvas]);
    put(home, 'canvas-wires.json.bak', [wire]);
    expect(await readCanvasStore(home, strict)).toMatchObject({
      canvases: null, wires: null, problems: [expect.stringContaining('recovery key'), expect.stringContaining('recovery copy')],
    });
    expect((await readCanvasStore(home)).wires).toEqual([wire]);
  });

  it('keeps valid rows in permissive mode, drops retired types and normalizes missing fields', async () => {
    put(home, 'canvas-instances.json', [null, { id: 'one' }, { id: 'two', views: [false, { id: 'gone', type: 'browser' }, { id: 'v' }] }]);
    expect((await readCanvasStore(home)).canvases).toStrictEqual([
      { id: 'one', name: 'one', views: [] },
      { id: 'two', name: 'two', views: [{
        id: 'v', type: undefined, agentId: null, metadata: null, pluginWidgetType: undefined, title: undefined, displayName: undefined,
      }] },
    ]);
  });
});

describe('strict store validation', () => {
  it.each([
    { rows: [] }, { rows: {} }, { rows: [canvas, null] }, { rows: [canvas, canvas] },
    { rows: [{ ...canvas, id: '' }] }, { rows: [{ id: 'c' }] },
  ])('rejects incomplete or ambiguous instances %# independently of wires', async ({ rows }) => {
    put(home, 'canvas-instances.json', rows);
    put(home, 'canvas-wires.json', [wire]);
    expect(await readCanvasStore(home, strict)).toMatchObject({ canvases: null, wires: [wire], problems: [expect.stringContaining('invalid')] });
  });

  it.each([
    null, { id: 'v', type: 'zone' }, { id: '', type: 'zone' }, { id: 'b', type: 'unknown' }, { id: 'b' },
    { ...agent, id: 'b', agentId: '' }, { ...agent, id: 'b', agentId: 2 },
    { id: 'b', type: 'plugin', metadata: [] }, { id: 'b', type: 'plugin', metadata: { groupProjectId: 2 } },
  ])('never returns a partial canvas for an invalid view %#', async (bad) => {
    put(home, 'canvas-instances.json', [{ id: 'c', views: [agent, bad] }]);
    expect((await readCanvasStore(home, strict)).canvases).toBeNull();
  });

  it.each([
    null, { ...wire, label: '' }, { ...wire, agentId: 5 }, { ...wire, targetKind: 'other' },
    { ...wire, projectName: 4 }, { ...wire, disabledTools: [1] }, { ...wire, disabledTools: {} },
    { ...wire, instructions: ['a'] }, { ...wire, instructions: { tool: 1 } }, { ...wire, instructions: null },
  ])('does not trust malformed wire rows %#', async (bad) => {
    put(home, 'canvas-wires.json', [{ ...wire, targetId: 'other' }, bad]);
    expect(await readCanvasStore(home, strict)).toMatchObject({ canvases: [], wires: null, problems: [expect.stringContaining('invalid')] });
  });

  it('requires unique endpoint pairs across target kinds', async () => {
    put(home, 'canvas-wires.json', [wire, { ...wire, targetKind: 'browser' }]);
    expect(await readCanvasStore(home, strict)).toMatchObject({ wires: null, problems: [expect.stringContaining('duplicate')] });
  });
});

describe('inventory and navigation', () => {
  it('uses only local projects, checks registration without recovery and scopes memberships', async () => {
    expect(await listCanvasStoreLocations(strict)).toEqual([home, project]);
    expect(projects.peekProjectsChecked).toHaveBeenCalledWith(strict);
    expect(projects.list).not.toHaveBeenCalled();
    for (const store of [home, project]) put(store, 'canvas-instances.json', [canvas]);
    const hit = { canvasId: 'c', name: 'c', viewId: 'v' };
    expect(await getAgentCanvasMemberships('a')).toEqual([{ scope: 'app', ...hit }]);
    expect(await getAgentCanvasMemberships('a', 'p', strict)).toEqual([{ scope: 'app', ...hit }, { scope: 'project', projectId: 'p', ...hit }]);
    await expect(getAgentCanvasMemberships('a', 'missing', strict)).rejects.toThrow(/incomplete/);
    put(project, 'canvas-instances.json', '{}');
    await expect(getAgentCanvasMemberships('a', 'p', strict)).rejects.toThrow(/incomplete/);
  });

  it('isolates membership from an unrelated project whose folder became a regular file', async () => {
    const bad = path.join(root, 'bad');
    fs.writeFileSync(bad, 'not a directory');
    vi.mocked(projects.peekProjectsChecked).mockResolvedValue({ readable: true, projects: [
      { id: 'bad', name: 'Bad', path: bad }, { id: 'p', name: 'Work', path: path.join(root, 'work') },
    ] });
    expect(await getAgentCanvasMemberships('a', 'p', strict)).toEqual([]);
    const [broken] = (await getTargetCanvasIndex('browser', 'v')).stores.slice(1);
    expect(broken).toMatchObject({ projectId: 'bad', hits: [], error: expect.stringContaining('Project folder is not a directory') });
    await expect(readCanvasForNavigation('bad')).rejects.toThrow(/folder is unavailable/);
  });

  it('rejects malformed primary views and invalid connections at the navigation boundary', async () => {
    put(home, 'canvas-instances.json', [{ id: 'c', views: [agent, agent] }]);
    await expect(readCanvasForNavigation()).rejects.toThrow(/missing or unreadable/);
    put(home, 'canvas-instances.json', [canvas]);
    expect(await readCanvasForNavigation()).toEqual({ canvases: [canvas], wires: [], zoneWires: [] });
    put(home, 'canvas-wires.json', [wire, wire]);
    await expect(readCanvasForNavigation()).rejects.toThrow(/duplicate/);
  });

  it('reports registry errors for Open and still offers Home to permissive callers', async () => {
    vi.mocked(projects.peekProjectsChecked).mockResolvedValue({ readable: false, projects: [] });
    vi.mocked(projects.list).mockRejectedValue(new Error('offline'));
    expect(await getTargetCanvasIndex('browser', 'v')).toEqual({ stores: [], error: expect.stringContaining('Repair the project list') });
    await expect(readCanvasForNavigation('p')).rejects.toThrow(/Registered projects/);
    expect(await listCanvasStoreLocations()).toEqual([home]);
    expect(logFailure).toHaveBeenCalledOnce();
  });

  it('reports per-store damage without losing a valid target in another store', async () => {
    put(home, 'canvas-instances.json.bak', [canvas]);
    put(project, 'canvas-instances.json', [{ id: 'c', name: 'Canvas', views: [
      { id: 'gp', type: 'plugin', pluginWidgetType: 'plugin:group-project:group-project',
        title: 'Original', displayName: 'Edited', metadata: { groupProjectId: 'g' } },
    ] }]);
    expect(await getTargetCanvasIndex('group-project', 'g')).toEqual({ stores: [
      { scope: 'app', hits: [], error: expect.stringContaining('recovery copy') },
      { scope: 'project', projectName: 'Work', projectId: 'p', hits: [{ canvasId: 'c', name: 'Canvas', viewId: 'gp', nodeName: 'Edited' }] },
    ] });
  });

  it('rechecks registration, returns original renderer fields and refuses damaged zone data on reload', async () => {
    const saved = [{ id: 'c', zoom: 2, views: [{ ...agent, agentId: null }, { id: 'old', type: 'file' }] }];
    put(project, 'canvas-instances.json', saved);
    put(project, 'canvas-wires.json', [{ ...wire, disabledTools: ['edit'], instructions: { read: 'guide' } }]);
    put(project, 'canvas-zone-wires.json', [{ zone: 'z' }]);
    await expect(readCanvasForNavigation('unknown')).rejects.toThrow(/no longer registered/);
    expect(await readCanvasForNavigation('p')).toEqual({
      canvases: saved, wires: [{ ...wire, disabledTools: ['edit'], instructions: { read: 'guide' } }], zoneWires: [{ zone: 'z' }],
    });
    for (const broken of ['{', '{}']) {
      put(project, 'canvas-zone-wires.json', broken);
      await expect(readCanvasForNavigation('p')).rejects.toThrow(/zone connections/);
    }
  });
});
