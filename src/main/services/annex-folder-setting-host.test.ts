import { removeTestTempDir } from '../../../test/temp-dir';
import { mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAnnexFolderSettings, parseFolderSettingChange, validateHostFolder, type FolderSettingHostDeps } from './annex-folder-setting-host';
import type { FolderSettingTarget } from '../../shared/remote-folder-setting';

const current = () => undefined;
const commit = (a: { operation: string; admission: string }) => ({ operation: a.operation, admission: a.admission });
let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'folder-setting-')); });
afterEach(async () => { await removeTestTempDir(dir); });

describe('validateHostFolder', () => {
  it('accepts an absolute readable folder on the host and normalizes it', async () => {
    await mkdir(path.join(dir, 'a'));
    expect(await validateHostFolder(path.join(dir, 'a', '..', 'a'))).toBe(path.join(dir, 'a'));
  });
  it('follows a symlink to a folder but refuses files, missing paths, relative paths and control characters', async () => {
    await mkdir(path.join(dir, 'real')); await writeFile(path.join(dir, 'file'), 'x'); await symlink(path.join(dir, 'real'), path.join(dir, 'link'));
    expect(await validateHostFolder(path.join(dir, 'link'))).toBe(path.join(dir, 'link'));
    await expect(validateHostFolder(path.join(dir, 'file'))).rejects.toThrow('folder_setting_not_a_directory');
    await expect(validateHostFolder(path.join(dir, 'missing'))).rejects.toThrow('folder_setting_path_not_found');
    await expect(validateHostFolder('relative/path')).rejects.toThrow('folder_setting_path_invalid');
    await expect(validateHostFolder(`${dir}\u0000`)).rejects.toThrow('folder_setting_path_invalid');
    await expect(validateHostFolder('')).rejects.toThrow('folder_setting_path_invalid');
  });
});

describe('validateHostFolder on Windows', () => {
  // These shapes would reach a network share if resolved; the rule applies before any filesystem call.
  it.each(['\\\\server\\share', '//server/share', '\\\\?\\C:\\x', '\\\\.\\pipe\\x', '\\/host/share'])('refuses %s', async typed => {
    await expect(validateHostFolder(typed, 'win32')).rejects.toThrow('folder_setting_path_invalid');
  });
});

describe('parseFolderSettingChange', () => {
  const target: FolderSettingTarget = { kind: 'goobers.instanceRoot' };
  it('accepts only the four typed fields', () => {
    expect(parseFolderSettingChange({ target, revision: 'a'.repeat(64), expected: '', value: '/x' })).toMatchObject({ value: '/x' });
    expect(() => parseFolderSettingChange({ target, revision: 'a'.repeat(64), expected: '', value: '/x', cwd: '/y' })).toThrow('folder_setting_invalid');
    expect(() => parseFolderSettingChange({ target: { kind: 'plugin.directory', pluginId: '../x', scope: 'app', key: 'k' }, revision: 'a'.repeat(64), expected: '', value: '' })).toThrow('folder_setting_invalid');
  });
});

function host(off = new Set<string>()) {
  const goobers = { root: '', saved: vi.fn(async (v: string) => { goobers.root = v; }) };
  const store: { value: Record<string, unknown> | undefined } = { value: { other: 'keep' } };
  const writeSettings = vi.fn(async (_s: string, _p: string, value: Record<string, unknown>) => { store.value = value; });
  const deps = {
    goobers: { supported: () => true, read: () => goobers.root, write: goobers.saved, validate: async (r: string) => r.endsWith('instance') ? { ok: true, instanceId: 'a'.repeat(32) } : { ok: false, error: { code: 'x', message: 'No instance.yaml' } } },
    projects: async () => ({ projects: [{ id: 'proj', name: 'Proj', path: '/p' }], readable: true }),
    manifests: () => [{ id: 'dirs', name: 'Dirs', scope: 'dual', contributes: { settings: [{ key: 'dir', type: 'directory', label: 'Output', description: 'Where.' }, { key: 'flag', type: 'boolean', label: 'F' }] } }],
    readSettings: async () => store.value, writeSettings,
    enabled: async (manifest: { id: string }, scope: string) => !off.has(`${manifest.id}:${scope}`),
  } as unknown as Partial<FolderSettingHostDeps>;
  const onApplied = vi.fn();
  return { ...createAnnexFolderSettings(onApplied, deps), goobers, store, writeSettings, onApplied };
}
const settle = async (h: ReturnType<typeof host>, operation: string) => {
  await vi.waitFor(() => expect(h.operations.status('o', operation, current).state).toBe('settled'));
  return h.operations.status('o', operation, current);
};
const run = async (h: ReturnType<typeof host>, row: { target: FolderSettingTarget; revision: string; value: string }, value: string) => {
  const admission = await h.operations.admit('o', { target: row.target, revision: row.revision, expected: row.value, value }, current);
  await h.operations.submit('o', commit(admission), current);
  return { admission, receipt: await settle(h, admission.operation) };
};

describe('folder setting host', () => {
  it('lists the Goobers root and only directory plugin settings, per scope, with the host check', async () => {
    const h = host(); const view = await h.read(current);
    expect(view.settings.map(r => [r.target.kind, 'scope' in r.target ? r.target.scope : '', r.scope])).toEqual([
      ['goobers.instanceRoot', '', 'App'], ['plugin.directory', 'app', 'App'], ['plugin.directory', 'proj', 'Proj']]);
    expect(view.settings.some(r => r.label.includes('Flag'))).toBe(false);
  });
  it('leaves out a plugin that is off at app or project level, and refuses to change its setting', async () => {
    const rowsOf = async (h: ReturnType<typeof host>) => (await h.read(current)).settings.map(r => [r.target.kind, 'scope' in r.target ? r.target.scope : ''].join(':'));
    const base = ['goobers.instanceRoot:', 'plugin.directory:app', 'plugin.directory:proj'];
    expect(await rowsOf(host())).toEqual(base);
    expect(await rowsOf(host(new Set(['dirs:app'])))).toEqual(['goobers.instanceRoot:', 'plugin.directory:proj']);
    expect(await rowsOf(host(new Set(['dirs:proj'])))).toEqual(['goobers.instanceRoot:', 'plugin.directory:app']);
    const on = host(); const row = (await on.read(current)).settings.find(r => r.target.kind === 'plugin.directory' && r.target.scope === 'proj')!;
    const off = host(new Set(['dirs:proj']));
    await expect(off.operations.admit('o', { target: row.target, revision: row.revision, expected: row.value, value: '' }, current)).rejects.toThrow('folder_setting_target_unavailable');
  });
  it('saves a host-validated Goobers root through the service and reports the instance check', async () => {
    const h = host(); await mkdir(path.join(dir, 'instance'));
    const row = (await h.read(current)).settings[0];
    const { receipt, admission } = await run(h, row, path.join(dir, 'instance'));
    expect(receipt).toMatchObject({ applied: true }); expect(admission.summary.value).toBe(path.join(dir, 'instance'));
    expect(h.goobers.saved).toHaveBeenCalledExactlyOnceWith(path.join(dir, 'instance'));
    expect((await h.read(current)).settings[0]).toMatchObject({ value: path.join(dir, 'instance'), check: { ok: true } });
  });
  it('saves an existing folder that is not an instance root, as local does, and shows the failed check', async () => {
    const h = host(); await mkdir(path.join(dir, 'plain'));
    await run(h, (await h.read(current)).settings[0], path.join(dir, 'plain'));
    expect((await h.read(current)).settings[0]).toMatchObject({ check: { ok: false, message: 'No instance.yaml' } });
  });
  it('writes one plugin key, keeps its other saved values and tells windows', async () => {
    const h = host(); await mkdir(path.join(dir, 'out'));
    const row = (await h.read(current)).settings.find(r => r.target.kind === 'plugin.directory' && r.target.scope === 'proj')!;
    const { receipt } = await run(h, row, path.join(dir, 'out'));
    expect(receipt).toMatchObject({ applied: true });
    expect(h.writeSettings).toHaveBeenCalledExactlyOnceWith('proj', 'dirs', { other: 'keep', dir: path.join(dir, 'out') });
    expect(h.onApplied).toHaveBeenCalledExactlyOnceWith(row.target, path.join(dir, 'out'));
  });
  it('clears a setting with an empty value without a path check', async () => {
    const h = host(); h.goobers.root = '/old';
    const { receipt } = await run(h, (await h.read(current)).settings[0], '');
    expect(receipt).toMatchObject({ applied: true }); expect(h.goobers.root).toBe('');
  });
  it('refuses a bad path at review, a stale revision, an unchanged value and a target the host does not declare', async () => {
    const h = host(); const row = (await h.read(current)).settings[0];
    await expect(h.operations.admit('o', { target: row.target, revision: row.revision, expected: '', value: path.join(dir, 'missing') }, current)).rejects.toThrow('folder_setting_path_not_found');
    await expect(h.operations.admit('o', { target: row.target, revision: 'b'.repeat(64), expected: '', value: dir }, current)).rejects.toThrow('folder_setting_stale');
    await expect(h.operations.admit('o', { target: row.target, revision: row.revision, expected: '', value: '' }, current)).rejects.toThrow('folder_setting_unchanged');
    await expect(h.operations.admit('o', { target: { kind: 'plugin.directory', pluginId: 'dirs', scope: 'app', key: 'flag' }, revision: row.revision, expected: '', value: dir }, current)).rejects.toThrow('folder_setting_target_unavailable');
  });
  it('refuses when the setting changed on the host between review and apply', async () => {
    const h = host(); await mkdir(path.join(dir, 'a'));
    const row = (await h.read(current)).settings[0];
    const admission = await h.operations.admit('o', { target: row.target, revision: row.revision, expected: '', value: path.join(dir, 'a') }, current);
    h.goobers.root = '/changed-locally';
    await h.operations.submit('o', commit(admission), current);
    expect(await settle(h, admission.operation)).toMatchObject({ applied: false, error: 'folder_setting_stale' });
    expect(h.goobers.saved).not.toHaveBeenCalled();
  });
});

describe('plugin enablement the host reads', () => {
  const storage = { values: new Map<string, unknown>(), goobers: false };
  it('is exercised through the saved lists and defaults the window uses', async () => {
    vi.resetModules();
    vi.doMock('./plugin-storage', () => ({ readKey: async (k: { key: string }) => storage.values.get(k.key), writeKey: vi.fn() }));
    vi.doMock('./experimental-settings', () => ({ getSettingsForRenderer: () => ({ goobers: storage.goobers }) }));
    vi.doMock('./plugin-manifest-registry', () => ({ listAllManifests: () => [], isBuiltinPluginId: (id: string) => id === 'files' }));
    const { createAnnexFolderSettings: create } = await import('./annex-folder-setting-host');
    const manifests = [
      { id: 'files', name: 'Files', scope: 'dual', contributes: { settings: [{ key: 'dir', type: 'directory', label: 'D' }] } },
      { id: 'community', name: 'Community', scope: 'dual', contributes: { settings: [{ key: 'dir', type: 'directory', label: 'D' }] } },
      { id: 'goobers', name: 'Goobers', scope: 'app', contributes: { settings: [{ key: 'dir', type: 'directory', label: 'D' }] } },
    ];
    const rows = async () => {
      const host = create(() => undefined, {
        goobers: { supported: () => false, read: () => '', write: async () => undefined, validate: async () => ({ ok: true }) },
        projects: async () => ({ projects: [{ id: 'proj', name: 'Proj', path: '/p' }], readable: true }),
        manifests: () => manifests, readSettings: async () => undefined,
      } as never);
      return (await host.read(current)).settings.map(r => [(r.target as { pluginId: string }).pluginId, (r.target as { scope: string }).scope].join(':'));
    };
    // Nothing saved: bundled defaults are on, a community plugin is not, Goobers only with its flag.
    expect(await rows()).toEqual(['files:app', 'files:proj']);
    storage.goobers = true;
    expect(await rows()).toEqual(['files:app', 'files:proj', 'goobers:app']);
    // Saved at app level: it joins the defaults. With no saved project list only bundled plugins are on in a project.
    storage.values.set('app-enabled', ['community']);
    expect(await rows()).toEqual(['files:app', 'files:proj', 'community:app', 'goobers:app']);
    // A saved project list is used as it is.
    storage.values.set('project-enabled-proj', ['community']);
    expect(await rows()).toEqual(['files:app', 'community:app', 'community:proj', 'goobers:app']);
    // Not a list: unreadable, so those rows are left out rather than guessed.
    storage.values.set('project-enabled-proj', 'oops');
    expect(await rows()).toEqual(['files:app', 'community:app', 'goobers:app']);
    vi.doUnmock('./plugin-storage'); vi.doUnmock('./experimental-settings'); vi.doUnmock('./plugin-manifest-registry'); vi.resetModules();
  });
});
