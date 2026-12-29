import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as os from 'os';
import type { Dirent } from 'fs';
import * as path from 'path';
import { app } from 'electron';

type Entry = Pick<Dirent, 'name' | 'isDirectory' | 'isSymbolicLink'>;
const readDirectory = vi.hoisted(() => vi.fn<() => Promise<Entry[]>>());

function entry(name: string, kind: 'directory' | 'symlink' | 'file' = 'directory'): Entry {
  return { name, isDirectory: () => kind === 'directory', isSymbolicLink: () => kind === 'symlink' };
}

vi.mock('fs/promises', () => ({
  readFile: vi.fn(),
  readdir: readDirectory,
  realpath: vi.fn(),
  stat: vi.fn(),
  lstat: vi.fn(),
  unlink: vi.fn(),
  rm: vi.fn(),
}));

vi.mock('./fs-utils', () => ({
  pathExists: vi.fn(),
}));

vi.mock('./plugin-manifest-registry', () => ({
  registerTrustedManifest: vi.fn(),
}));

vi.mock('./agent-settings-service', () => ({
  listSourceSkills: vi.fn(async () => []),
  listSourceAgentTemplates: vi.fn(async () => []),
  deleteSourceSkill: vi.fn(async () => undefined),
  deleteSourceAgentTemplate: vi.fn(async () => undefined),
  readProjectAgentDefaults: vi.fn(async () => ({})),
  writeProjectAgentDefaults: vi.fn(async () => undefined),
  // Forwards to the read and write mocks, as the real queue reads then writes (#3262).
  updateProjectAgentDefaults: vi.fn(async (projectPath: string, update: (d: Record<string, unknown>) => Record<string, unknown> | null) => {
    const settings = await import('./agent-settings-service');
    const next = update(await settings.readProjectAgentDefaults(projectPath));
    if (next) await settings.writeProjectAgentDefaults(projectPath, next);
    return next;
  }),
}));

import * as fsp from 'fs/promises';
import { pathExists } from './fs-utils';
import * as agentSettings from './agent-settings-service';
import { registerTrustedManifest } from './plugin-manifest-registry';
import {
  discoverCommunityPlugins,
  uninstallPlugin,
  listProjectPluginInjections,
  cleanupProjectPluginInjections,
  listOrphanedPluginIds,
  getCommunityPluginsDir,
} from './plugin-discovery';

const PLUGINS_DIR = path.join(app.getPath('home'), '.clubhouse', 'plugins');
const PLUGIN_DATA_DIR = path.join(app.getPath('home'), '.clubhouse', 'plugin-data');

describe('plugin-discovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('discoverCommunityPlugins', () => {
    it('returns empty array when plugins dir does not exist', async () => {
      vi.mocked(pathExists).mockResolvedValue(false);
      expect(await discoverCommunityPlugins()).toEqual([]);
    });

    it('reports a folder it cannot read when asked, and takes a missing one as empty', async () => {
      vi.mocked(pathExists).mockResolvedValue(true);
      readDirectory.mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }));
      expect(await discoverCommunityPlugins()).toEqual([]);
      await expect(discoverCommunityPlugins({ failOnUnreadable: true })).rejects.toThrow('denied');

      readDirectory.mockRejectedValue(Object.assign(new Error('gone'), { code: 'ENOENT' }));
      expect(await discoverCommunityPlugins({ failOnUnreadable: true })).toEqual([]);
    });

    const cases = [
      {
        test: 'discovers plugins with valid manifest.json', folder: 'my-plugin', api: 0.1,
        fields: { id: 'my-plugin', name: 'My Plugin' },
      },
      {
        test: 'sets fromMarketplace true when .marketplace marker exists', folder: 'market-plugin', api: 0.9,
        fields: { id: 'market-plugin', name: 'Market Plugin' }, marketplace: true,
      },
      {
        test: 'sets fromMarketplace false when .marketplace marker is absent', folder: 'local-plugin', api: 0.9,
        fields: { id: 'local-plugin', name: 'Local Plugin' },
      },
      {
        test: 'keeps discovery read-only so it cannot bypass registry policy', folder: 'my-plugin', api: 0.9,
        fields: { id: 'my-plugin', name: 'My Plugin', allowedCommands: ['git'] },
      },
      {
        test: 'does not register manifest without an id', folder: 'no-id-plugin', api: 0.9,
        fields: { name: 'No ID' },
      },
    ];
    for (const { test, folder, api, fields, marketplace = false } of cases) {
      it(test, async () => {
        const manifest = { ...fields, version: '1.0.0', engine: { api }, scope: 'project' };
        const pluginPath = path.join(PLUGINS_DIR, folder);
        const files = [PLUGINS_DIR, path.join(pluginPath, 'manifest.json')];
        if (marketplace) files.push(path.join(pluginPath, '.marketplace'));
        vi.mocked(pathExists).mockImplementation(async p => files.includes(String(p)));
        readDirectory.mockResolvedValue([entry(folder)]);
        vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify(manifest));

        expect(await discoverCommunityPlugins()).toEqual([{ manifest, pluginPath, fromMarketplace: marketplace }]);
        expect(registerTrustedManifest).not.toHaveBeenCalled();
      });
    }

    it('skips non-directory entries', async () => {
      vi.mocked(pathExists).mockResolvedValue(true);
      readDirectory.mockResolvedValue([entry('readme.md', 'file')]);

      const result = await discoverCommunityPlugins();
      expect(result).toEqual([]);
    });

    it('skips directories without manifest.json', async () => {
      vi.mocked(pathExists).mockImplementation(async (p: any) => {
        const s = String(p);
        if (s === PLUGINS_DIR) return true;
        if (s.endsWith('manifest.json')) return false;
        return false;
      });
      readDirectory.mockResolvedValue([entry('incomplete')]);

      const result = await discoverCommunityPlugins();
      expect(result).toEqual([]);
    });

    it('skips plugins with invalid JSON', async () => {
      vi.mocked(pathExists).mockResolvedValue(true);
      readDirectory.mockResolvedValue([entry('bad-json')]);
      vi.mocked(fsp.readFile).mockResolvedValue('{{not valid json');

      const result = await discoverCommunityPlugins();
      expect(result).toEqual([]);
    });

    it('discovers multiple plugins', async () => {
      vi.mocked(pathExists).mockResolvedValue(true);
      readDirectory.mockResolvedValue([entry('plugin-a'), entry('plugin-b')]);
      vi.mocked(fsp.readFile).mockImplementation(async (p: any) => {
        const s = String(p);
        if (s.includes('plugin-a')) {
          return JSON.stringify({ id: 'plugin-a', name: 'A', version: '1.0.0', engine: { api: 0.1 }, scope: 'project' });
        }
        return JSON.stringify({ id: 'plugin-b', name: 'B', version: '2.0.0', engine: { api: 0.1 }, scope: 'app' });
      });

      const result = await discoverCommunityPlugins();
      expect(result).toHaveLength(2);
      expect(result.map((r) => r.manifest.id)).toEqual(['plugin-a', 'plugin-b']);
    });

    it('discovers symlinked plugin directories', async () => {
      vi.mocked(pathExists).mockImplementation(async (p: any) => {
        const s = String(p);
        if (s === PLUGINS_DIR) return true;
        if (s.endsWith('manifest.json')) return true;
        return false;
      });
      readDirectory.mockResolvedValue([entry('my-plugin', 'symlink')]);
      vi.mocked(fsp.stat).mockResolvedValue({ isDirectory: () => true } as any);
      vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify({
        id: 'my-plugin',
        name: 'My Plugin',
        version: '1.0.0',
        engine: { api: 0.1 },
        scope: 'project',
      }));

      const result = await discoverCommunityPlugins();
      expect(result).toHaveLength(1);
      expect(result[0].manifest.id).toBe('my-plugin');
      expect(fsp.stat).toHaveBeenCalledWith(path.join(PLUGINS_DIR, 'my-plugin'));
    });

    it('skips symlinks pointing to non-directories', async () => {
      vi.mocked(pathExists).mockResolvedValue(true);
      readDirectory.mockResolvedValue([entry('some-file', 'symlink')]);
      vi.mocked(fsp.stat).mockResolvedValue({ isDirectory: () => false } as any);

      const result = await discoverCommunityPlugins();
      expect(result).toEqual([]);
    });

    it('skips broken symlinks', async () => {
      vi.mocked(pathExists).mockResolvedValue(true);
      readDirectory.mockResolvedValue([entry('broken-link', 'symlink')]);
      vi.mocked(fsp.stat).mockRejectedValue(new Error('ENOENT'));

      const result = await discoverCommunityPlugins();
      expect(result).toEqual([]);
    });

    it('handles unreadable plugins dir gracefully', async () => {
      vi.mocked(pathExists).mockResolvedValue(true);
      readDirectory.mockRejectedValue(new Error('EACCES'));
      expect(await discoverCommunityPlugins()).toEqual([]);
    });
  });

  describe('uninstallPlugin', () => {
    it('removes plugin directory recursively with async rm', async () => {
      vi.mocked(fsp.lstat).mockResolvedValue({
        isSymbolicLink: () => false,
      } as any);
      vi.mocked(fsp.rm).mockResolvedValue(undefined);

      await uninstallPlugin('my-plugin');

      expect(fsp.rm).toHaveBeenCalledWith(
        path.join(PLUGINS_DIR, 'my-plugin'),
        { recursive: true, force: true },
      );
      expect(fsp.unlink).not.toHaveBeenCalled();
    });

    it('removes only the symlink when plugin is a symlink', async () => {
      vi.mocked(fsp.lstat).mockResolvedValue({
        isSymbolicLink: () => true,
      } as any);
      vi.mocked(fsp.unlink).mockResolvedValue(undefined);
      vi.mocked(fsp.rm).mockResolvedValue(undefined);

      await uninstallPlugin('linked-plugin');

      expect(fsp.unlink).toHaveBeenCalledWith(
        path.join(PLUGINS_DIR, 'linked-plugin'),
      );
      // rm is still called for data dir cleanup
      expect(fsp.rm).toHaveBeenCalledWith(
        path.join(PLUGIN_DATA_DIR, 'linked-plugin'),
        { recursive: true, force: true },
      );
    });

    it('does nothing when plugin path does not exist', async () => {
      vi.mocked(fsp.lstat).mockRejectedValue(
        Object.assign(new Error('ENOENT'), { code: 'ENOENT' }),
      );

      await uninstallPlugin('nonexistent');

      expect(fsp.rm).not.toHaveBeenCalled();
      expect(fsp.unlink).not.toHaveBeenCalled();
    });

    it('cleans up plugin data directory on uninstall', async () => {
      vi.mocked(fsp.lstat).mockResolvedValue({
        isSymbolicLink: () => false,
      } as any);
      vi.mocked(fsp.rm).mockResolvedValue(undefined);

      await uninstallPlugin('my-plugin');

      expect(fsp.rm).toHaveBeenCalledWith(
        path.join(PLUGIN_DATA_DIR, 'my-plugin'),
        { recursive: true, force: true },
      );
    });

    it.each(['../../../etc/passwd', '../../etc', 'foo/bar', 'foo\\bar', 'foo\0bar'])('rejects unsafe plugin ID %j before disk access', async (id) => {
      await expect(uninstallPlugin(id)).rejects.toThrow('Invalid plugin ID');
      expect(fsp.lstat).not.toHaveBeenCalled();
      expect(fsp.rm).not.toHaveBeenCalled();
      expect(fsp.unlink).not.toHaveBeenCalled();
    });

    it('does not fail if data directory cleanup throws', async () => {
      vi.mocked(fsp.lstat).mockResolvedValue({
        isSymbolicLink: () => false,
      } as any);
      let callCount = 0;
      vi.mocked(fsp.rm).mockImplementation(async () => {
        callCount++;
        if (callCount === 2) throw new Error('ENOENT');
      });

      // Should not throw even if data dir rm fails
      await expect(uninstallPlugin('my-plugin')).resolves.toBeUndefined();
    });
  });

  describe('listProjectPluginInjections', () => {
    const PROJECT_PATH = '/my/project';

    it('returns empty result when no injections exist', async () => {
      vi.mocked(agentSettings.listSourceSkills).mockResolvedValue([]);
      vi.mocked(agentSettings.listSourceAgentTemplates).mockResolvedValue([]);
      vi.mocked(agentSettings.readProjectAgentDefaults).mockResolvedValue({});

      const result = await listProjectPluginInjections('my-plugin', PROJECT_PATH);
      expect(result).toEqual({
        skills: [],
        agentTemplates: [],
        hasInstructions: false,
        permissionAllowCount: 0,
        permissionDenyCount: 0,
        mcpServerNames: [],
      });
    });

    it('returns injected skills (stripping prefix)', async () => {
      vi.mocked(agentSettings.listSourceSkills).mockResolvedValue([
        { name: 'plugin-my-plugin-skill-one', path: '/p', hasReadme: false },
        { name: 'plugin-my-plugin-skill-two', path: '/p', hasReadme: false },
        { name: 'other-skill', path: '/p', hasReadme: false },
      ]);
      vi.mocked(agentSettings.listSourceAgentTemplates).mockResolvedValue([]);
      vi.mocked(agentSettings.readProjectAgentDefaults).mockResolvedValue({});

      const result = await listProjectPluginInjections('my-plugin', PROJECT_PATH);
      expect(result.skills).toEqual(['skill-one', 'skill-two']);
    });

    it('returns injected agent templates (stripping prefix)', async () => {
      vi.mocked(agentSettings.listSourceSkills).mockResolvedValue([]);
      vi.mocked(agentSettings.listSourceAgentTemplates).mockResolvedValue([
        { name: 'plugin-my-plugin-my-template', path: '/p', hasReadme: false },
      ]);
      vi.mocked(agentSettings.readProjectAgentDefaults).mockResolvedValue({});

      const result = await listProjectPluginInjections('my-plugin', PROJECT_PATH);
      expect(result.agentTemplates).toEqual(['my-template']);
    });

    it('detects instructions block', async () => {
      vi.mocked(agentSettings.listSourceSkills).mockResolvedValue([]);
      vi.mocked(agentSettings.listSourceAgentTemplates).mockResolvedValue([]);
      vi.mocked(agentSettings.readProjectAgentDefaults).mockResolvedValue({
        instructions: '<!-- plugin:my-plugin:start -->\nHello\n<!-- plugin:my-plugin:end -->',
      });

      const result = await listProjectPluginInjections('my-plugin', PROJECT_PATH);
      expect(result.hasInstructions).toBe(true);
    });

    it('counts permission rules', async () => {
      vi.mocked(agentSettings.listSourceSkills).mockResolvedValue([]);
      vi.mocked(agentSettings.listSourceAgentTemplates).mockResolvedValue([]);
      vi.mocked(agentSettings.readProjectAgentDefaults).mockResolvedValue({
        permissions: {
          allow: ['Bash(read:**) /* plugin:my-plugin */'],
          deny: ['Bash(write:/etc/**) /* plugin:my-plugin */', 'Bash(rm:**) /* plugin:my-plugin */'],
        },
      });

      const result = await listProjectPluginInjections('my-plugin', PROJECT_PATH);
      expect(result.permissionAllowCount).toBe(1);
      expect(result.permissionDenyCount).toBe(2);
    });

    it('lists MCP server names (stripping prefix)', async () => {
      vi.mocked(agentSettings.listSourceSkills).mockResolvedValue([]);
      vi.mocked(agentSettings.listSourceAgentTemplates).mockResolvedValue([]);
      vi.mocked(agentSettings.readProjectAgentDefaults).mockResolvedValue({
        mcpJson: JSON.stringify({ mcpServers: { 'plugin-my-plugin-server': {}, 'other-server': {} } }),
      });

      const result = await listProjectPluginInjections('my-plugin', PROJECT_PATH);
      expect(result.mcpServerNames).toEqual(['server']);
    });
  });

  describe('cleanupProjectPluginInjections', () => {
    const PROJECT_PATH = '/my/project';

    beforeEach(() => {
      vi.mocked(fsp.rm).mockResolvedValue(undefined);
    });

    it('deletes source skills with the plugin prefix', async () => {
      vi.mocked(agentSettings.listSourceSkills).mockResolvedValue([
        { name: 'plugin-my-plugin-skill', path: '/p', hasReadme: false },
        { name: 'other-skill', path: '/p', hasReadme: false },
      ]);
      vi.mocked(agentSettings.listSourceAgentTemplates).mockResolvedValue([]);
      vi.mocked(agentSettings.readProjectAgentDefaults).mockResolvedValue({});

      await cleanupProjectPluginInjections('my-plugin', PROJECT_PATH);

      expect(agentSettings.deleteSourceSkill).toHaveBeenCalledWith(PROJECT_PATH, 'plugin-my-plugin-skill');
      expect(agentSettings.deleteSourceSkill).not.toHaveBeenCalledWith(PROJECT_PATH, 'other-skill');
    });

    it('strips instruction block and writes back defaults', async () => {
      vi.mocked(agentSettings.listSourceSkills).mockResolvedValue([]);
      vi.mocked(agentSettings.listSourceAgentTemplates).mockResolvedValue([]);
      vi.mocked(agentSettings.readProjectAgentDefaults).mockResolvedValue({
        instructions: 'Before\n\n<!-- plugin:my-plugin:start -->\nContent\n<!-- plugin:my-plugin:end -->',
      });

      await cleanupProjectPluginInjections('my-plugin', PROJECT_PATH);

      expect(agentSettings.writeProjectAgentDefaults).toHaveBeenCalledWith(
        PROJECT_PATH,
        expect.objectContaining({ instructions: 'Before' }),
      );
    });

    it('removes tagged permission rules', async () => {
      vi.mocked(agentSettings.listSourceSkills).mockResolvedValue([]);
      vi.mocked(agentSettings.listSourceAgentTemplates).mockResolvedValue([]);
      vi.mocked(agentSettings.readProjectAgentDefaults).mockResolvedValue({
        permissions: {
          allow: ['Bash(read:**) /* plugin:my-plugin */', 'Manual(rule)'],
          deny: [],
        },
      });

      await cleanupProjectPluginInjections('my-plugin', PROJECT_PATH);

      expect(agentSettings.writeProjectAgentDefaults).toHaveBeenCalledWith(
        PROJECT_PATH,
        expect.objectContaining({
          permissions: { allow: ['Manual(rule)'], deny: [] },
        }),
      );
    });

    it('removes MCP servers with plugin prefix', async () => {
      vi.mocked(agentSettings.listSourceSkills).mockResolvedValue([]);
      vi.mocked(agentSettings.listSourceAgentTemplates).mockResolvedValue([]);
      vi.mocked(agentSettings.readProjectAgentDefaults).mockResolvedValue({
        mcpJson: JSON.stringify({ mcpServers: { 'plugin-my-plugin-srv': {}, 'keep-me': {} } }),
      });

      await cleanupProjectPluginInjections('my-plugin', PROJECT_PATH);

      expect(agentSettings.writeProjectAgentDefaults).toHaveBeenCalledWith(
        PROJECT_PATH,
        expect.objectContaining({
          mcpJson: JSON.stringify({ mcpServers: { 'keep-me': {} } }, null, 2),
        }),
      );
    });

    it('removes the _agentconfig storage directory', async () => {
      vi.mocked(agentSettings.listSourceSkills).mockResolvedValue([]);
      vi.mocked(agentSettings.listSourceAgentTemplates).mockResolvedValue([]);
      vi.mocked(agentSettings.readProjectAgentDefaults).mockResolvedValue({});

      await cleanupProjectPluginInjections('my-plugin', PROJECT_PATH);

      expect(fsp.rm).toHaveBeenCalledWith(
        path.join(PROJECT_PATH, '.clubhouse', 'plugin-data', '_agentconfig:my-plugin'),
        { recursive: true, force: true },
      );
    });

    it('rejects pluginId containing path separators', async () => {
      await expect(cleanupProjectPluginInjections('../../etc', PROJECT_PATH)).rejects.toThrow('Invalid plugin ID');
      await expect(cleanupProjectPluginInjections('foo/bar', PROJECT_PATH)).rejects.toThrow('Invalid plugin ID');
      expect(fsp.rm).not.toHaveBeenCalled();
    });

    it('does not write defaults when nothing changed', async () => {
      vi.mocked(agentSettings.listSourceSkills).mockResolvedValue([]);
      vi.mocked(agentSettings.listSourceAgentTemplates).mockResolvedValue([]);
      vi.mocked(agentSettings.readProjectAgentDefaults).mockResolvedValue({
        instructions: 'No plugin markers here',
      });

      await cleanupProjectPluginInjections('my-plugin', PROJECT_PATH);

      expect(agentSettings.writeProjectAgentDefaults).not.toHaveBeenCalled();
    });
  });

  describe('listOrphanedPluginIds', () => {
    const PROJECT_PATH = '/my/project';

    it('returns empty array when no plugin-data dir exists', async () => {
      readDirectory.mockRejectedValue(new Error('ENOENT'));
      vi.mocked(agentSettings.readProjectAgentDefaults).mockResolvedValue({});

      const result = await listOrphanedPluginIds(PROJECT_PATH, ['plugin-a']);
      expect(result).toEqual([]);
    });

    it('finds orphaned _agentconfig directories', async () => {
      readDirectory.mockResolvedValue([
        entry('_agentconfig:orphan-plugin'),
        entry('_agentconfig:known-plugin'),
        entry('other-dir'),
      ]);
      vi.mocked(agentSettings.readProjectAgentDefaults).mockResolvedValue({});

      const result = await listOrphanedPluginIds(PROJECT_PATH, ['known-plugin']);
      expect(result).toContain('orphan-plugin');
      expect(result).not.toContain('known-plugin');
    });

    it('finds orphaned plugin IDs from instruction markers', async () => {
      readDirectory.mockRejectedValue(new Error('ENOENT'));
      vi.mocked(agentSettings.readProjectAgentDefaults).mockResolvedValue({
        instructions: '<!-- plugin:ghost-plugin:start -->\nHello\n<!-- plugin:ghost-plugin:end -->',
      });

      const result = await listOrphanedPluginIds(PROJECT_PATH, ['other-plugin']);
      expect(result).toContain('ghost-plugin');
    });

    it('finds orphaned plugin IDs from permission rule comments', async () => {
      readDirectory.mockRejectedValue(new Error('ENOENT'));
      vi.mocked(agentSettings.readProjectAgentDefaults).mockResolvedValue({
        permissions: { allow: ['Bash(read:**) /* plugin:ghost-plugin */'] },
      });

      const result = await listOrphanedPluginIds(PROJECT_PATH, ['other-plugin']);
      expect(result).toContain('ghost-plugin');
    });

    it('does not flag known plugins as orphans', async () => {
      readDirectory.mockResolvedValue([entry('_agentconfig:known-plugin')]);
      vi.mocked(agentSettings.readProjectAgentDefaults).mockResolvedValue({
        instructions: '<!-- plugin:known-plugin:start -->\nHello\n<!-- plugin:known-plugin:end -->',
        permissions: { allow: ['Bash(read:**) /* plugin:known-plugin */'] },
      });

      const result = await listOrphanedPluginIds(PROJECT_PATH, ['known-plugin']);
      expect(result).toEqual([]);
    });
  });
});

describe('getCommunityPluginsDir — CLUBHOUSE_PLUGINS_DIR seam (Part B guardrail)', () => {
  const ORIG_ENV = process.env.CLUBHOUSE_PLUGINS_DIR;
  const ORIG_PACKAGED = (app as { isPackaged: boolean }).isPackaged;

  afterEach(() => {
    if (ORIG_ENV === undefined) delete process.env.CLUBHOUSE_PLUGINS_DIR;
    else process.env.CLUBHOUSE_PLUGINS_DIR = ORIG_ENV;
    (app as { isPackaged: boolean }).isPackaged = ORIG_PACKAGED;
  });

  it('honors CLUBHOUSE_PLUGINS_DIR in an unpackaged (dev/E2E) build', () => {
    (app as { isPackaged: boolean }).isPackaged = false;
    process.env.CLUBHOUSE_PLUGINS_DIR = path.join(os.tmpdir(), 'sandbox-plugins');
    expect(getCommunityPluginsDir()).toBe(path.join(os.tmpdir(), 'sandbox-plugins'));
  });

  it('IGNORES CLUBHOUSE_PLUGINS_DIR in a packaged build — cannot widen the prod allowed-root', () => {
    (app as { isPackaged: boolean }).isPackaged = true;
    process.env.CLUBHOUSE_PLUGINS_DIR = path.join(os.tmpdir(), 'sandbox-plugins');
    const result = getCommunityPluginsDir();
    expect(result).not.toBe(path.join(os.tmpdir(), 'sandbox-plugins'));
    expect(result.endsWith(path.join('.clubhouse', 'plugins'))).toBe(true);
  });

  it('falls back to the home plugins dir when no override is set', () => {
    (app as { isPackaged: boolean }).isPackaged = false;
    delete process.env.CLUBHOUSE_PLUGINS_DIR;
    expect(getCommunityPluginsDir().endsWith(path.join('.clubhouse', 'plugins'))).toBe(true);
  });
});
