import { describe, it, expect, beforeEach } from 'vitest';
import { usePluginStore, MAX_PERMISSION_VIOLATIONS } from './plugin-store';
import type { PluginManifest } from '../../shared/plugin-types';

function getState() {
  return usePluginStore.getState();
}

const testManifest: PluginManifest = {
  id: 'test-plugin',
  name: 'Test Plugin',
  version: '1.0.0',
  engine: { api: 0.1 },
  scope: 'project',
};

const appManifest: PluginManifest = {
  id: 'app-plugin',
  name: 'App Plugin',
  version: '1.0.0',
  engine: { api: 0.1 },
  scope: 'app',
};

describe('pluginStore', () => {
  beforeEach(() => {
    usePluginStore.setState({
      plugins: {},
      projectEnabled: {},
      appEnabled: [],
      modules: {},
      safeModeActive: false,
      pluginSettings: {},
      externalPluginsEnabled: false,
      permissionViolations: [],
      pluginTitles: {},
    });
  });

  describe('registerPlugin', () => {
    it('adds a plugin to the registry', () => {
      getState().registerPlugin(testManifest, 'community', '/path/to/plugin');
      expect(getState().plugins['test-plugin']).toBeDefined();
      expect(getState().plugins['test-plugin'].manifest.name).toBe('Test Plugin');
      expect(getState().plugins['test-plugin'].source).toBe('community');
      expect(getState().plugins['test-plugin'].status).toBe('registered');
    });

    it('registers with a custom status', () => {
      getState().registerPlugin(testManifest, 'community', '/path', 'incompatible', 'Bad API');
      expect(getState().plugins['test-plugin'].status).toBe('incompatible');
      expect(getState().plugins['test-plugin'].error).toBe('Bad API');
    });

    it('updates the entry when the same folder registers again', () => {
      expect(getState().registerPlugin(testManifest, 'community', '/path')).toBe(true);
      expect(getState().registerPlugin({ ...testManifest, version: '2.0.0' }, 'marketplace', '/path')).toBe(true);
      expect(getState().plugins['test-plugin']).toMatchObject({ manifest: { version: '2.0.0' }, source: 'marketplace' });
    });

    it.each(['community', 'marketplace'] as const)('refuses a %s plugin whose id another folder registered', (source) => {
      getState().registerPlugin(testManifest, 'community', '/path/v1', 'activated');
      const before = getState().plugins;
      expect(getState().registerPlugin({ ...testManifest, version: '2.0.0' }, source, '/path/v2')).toBe(false);
      expect(getState().plugins).toBe(before);
    });

    it('lets another folder use an id once its plugin is removed', () => {
      getState().registerPlugin(testManifest, 'community', '/path/v1');
      getState().removePlugin('test-plugin');
      expect(getState().registerPlugin(testManifest, 'community', '/path/v2')).toBe(true);
      expect(getState().plugins['test-plugin'].pluginPath).toBe('/path/v2');
    });

    it('releases an id for another folder, keeping where the plugin is enabled', () => {
      getState().registerPlugin(testManifest, 'community', '/path/v1');
      getState().setPluginModule('test-plugin', {});
      getState().enableApp('test-plugin');
      getState().enableForProject('proj-1', 'test-plugin');

      getState().releasePlugin('test-plugin');

      expect(getState().plugins['test-plugin']).toBeUndefined();
      expect(getState().modules['test-plugin']).toBeUndefined();
      expect(getState().appEnabled).toEqual(['test-plugin']);
      expect(getState().projectEnabled['proj-1']).toEqual(['test-plugin']);
      expect(getState().registerPlugin(testManifest, 'community', '/path/v2')).toBe(true);
    });

    it('refuses an external plugin with the id of a registered built-in plugin', () => {
      getState().registerPlugin(appManifest, 'builtin', '');
      const before = getState().plugins;
      expect(getState().registerPlugin(appManifest, 'community', '/path')).toBe(false);
      expect(getState().registerPlugin(appManifest, 'community', '')).toBe(false);
      expect(getState().plugins).toBe(before);
    });

    it('refuses a reserved built-in id even while that built-in is not registered', () => {
      expect(getState().registerPlugin({ ...testManifest, id: 'goobers' }, 'community', '/path')).toBe(false);
      expect(getState().plugins.goobers).toBeUndefined();
      expect(getState().registerPlugin({ ...testManifest, id: 'goobers' }, 'builtin', '')).toBe(true);
    });
  });

  describe('setPluginStatus', () => {
    it('updates status of an existing plugin', () => {
      getState().registerPlugin(testManifest, 'community', '/path');
      getState().setPluginStatus('test-plugin', 'activated');
      expect(getState().plugins['test-plugin'].status).toBe('activated');
    });

    it('does nothing for unknown plugin', () => {
      const before = { ...getState().plugins };
      getState().setPluginStatus('nonexistent', 'activated');
      expect(getState().plugins).toEqual(before);
    });

    it('can set error message', () => {
      getState().registerPlugin(testManifest, 'community', '/path');
      getState().setPluginStatus('test-plugin', 'errored', 'Something broke');
      expect(getState().plugins['test-plugin'].error).toBe('Something broke');
    });

    it('clears stale error when transitioning to activated without explicit error', () => {
      getState().registerPlugin(testManifest, 'community', '/path');
      getState().setPluginStatus('test-plugin', 'errored', 'Old error');
      expect(getState().plugins['test-plugin'].error).toBe('Old error');

      getState().setPluginStatus('test-plugin', 'activated');
      expect(getState().plugins['test-plugin'].status).toBe('activated');
      expect(getState().plugins['test-plugin'].error).toBeUndefined();
    });

    it('preserves error when explicitly passed during status change', () => {
      getState().registerPlugin(testManifest, 'community', '/path');
      getState().setPluginStatus('test-plugin', 'errored', 'First error');
      getState().setPluginStatus('test-plugin', 'errored', 'Updated error');
      expect(getState().plugins['test-plugin'].error).toBe('Updated error');
    });
  });

  describe('setPluginModule / removePluginModule', () => {
    it('stores and retrieves a module', () => {
      const mockModule = { activate: () => {} };
      getState().setPluginModule('test-plugin', mockModule);
      expect(getState().modules['test-plugin']).toBe(mockModule);
    });

    it('removes a module', () => {
      getState().setPluginModule('test-plugin', { activate: () => {} });
      getState().removePluginModule('test-plugin');
      expect(getState().modules['test-plugin']).toBeUndefined();
    });
  });

  describe('project plugin enable/disable', () => {
    it('enables a plugin for a project', () => {
      getState().enableForProject('proj-1', 'test-plugin');
      expect(getState().projectEnabled['proj-1']).toContain('test-plugin');
    });

    it('does not duplicate when enabling twice', () => {
      getState().enableForProject('proj-1', 'test-plugin');
      getState().enableForProject('proj-1', 'test-plugin');
      expect(getState().projectEnabled['proj-1'].filter((id) => id === 'test-plugin')).toHaveLength(1);
    });

    it('disables a plugin for a project', () => {
      getState().enableForProject('proj-1', 'test-plugin');
      getState().enableForProject('proj-1', 'other-plugin');
      getState().disableForProject('proj-1', 'test-plugin');
      expect(getState().projectEnabled['proj-1']).not.toContain('test-plugin');
      expect(getState().projectEnabled['proj-1']).toContain('other-plugin');
    });

    it('loadProjectPluginConfig replaces entire list', () => {
      getState().enableForProject('proj-1', 'old-plugin');
      getState().loadProjectPluginConfig('proj-1', ['new-a', 'new-b']);
      expect(getState().projectEnabled['proj-1']).toEqual(['new-a', 'new-b']);
    });

    it('projects are isolated', () => {
      getState().enableForProject('proj-1', 'plugin-a');
      getState().enableForProject('proj-2', 'plugin-b');
      expect(getState().projectEnabled['proj-1']).toEqual(['plugin-a']);
      expect(getState().projectEnabled['proj-2']).toEqual(['plugin-b']);
    });
  });

  describe('app plugin enable/disable', () => {
    it('enables an app plugin', () => {
      getState().enableApp('app-plugin');
      expect(getState().appEnabled).toContain('app-plugin');
    });

    it('does not duplicate when enabling twice', () => {
      getState().enableApp('app-plugin');
      getState().enableApp('app-plugin');
      expect(getState().appEnabled.filter((id) => id === 'app-plugin')).toHaveLength(1);
    });

    it('disables an app plugin', () => {
      getState().enableApp('app-plugin');
      getState().disableApp('app-plugin');
      expect(getState().appEnabled).not.toContain('app-plugin');
    });

    it('loadAppPluginConfig replaces entire list', () => {
      getState().enableApp('old');
      getState().loadAppPluginConfig(['new-a', 'new-b']);
      expect(getState().appEnabled).toEqual(['new-a', 'new-b']);
    });
  });

  describe('plugin settings', () => {
    it('sets a single setting', () => {
      getState().setPluginSetting('proj-1', 'test-plugin', 'theme', 'dark');
      expect(getState().pluginSettings['proj-1:test-plugin']).toEqual({ theme: 'dark' });
    });

    it('preserves other settings when updating one', () => {
      getState().setPluginSetting('app', 'test-plugin', 'a', 1);
      getState().setPluginSetting('app', 'test-plugin', 'b', 2);
      expect(getState().pluginSettings['app:test-plugin']).toEqual({ a: 1, b: 2 });
    });

    it('loadPluginSettings replaces settings for a key', () => {
      getState().setPluginSetting('app', 'test-plugin', 'old', true);
      getState().loadPluginSettings('app:test-plugin', { fresh: 'data' });
      expect(getState().pluginSettings['app:test-plugin']).toEqual({ fresh: 'data' });
    });
  });

  describe('permission violations', () => {
    const violation = {
      pluginId: 'bad-plugin',
      pluginName: 'Bad Plugin',
      permission: 'git' as const,
      apiName: 'git',
      timestamp: 1000,
    };

    it('permissionViolations starts empty', () => {
      expect(getState().permissionViolations).toEqual([]);
    });

    it('recordPermissionViolation adds entries', () => {
      getState().recordPermissionViolation(violation);
      expect(getState().permissionViolations).toHaveLength(1);
      expect(getState().permissionViolations[0]).toEqual(violation);
    });

    it('multiple violations accumulate', () => {
      getState().recordPermissionViolation(violation);
      getState().recordPermissionViolation({
        ...violation,
        pluginId: 'other-plugin',
        pluginName: 'Other Plugin',
        permission: 'files',
        apiName: 'files',
      });
      expect(getState().permissionViolations).toHaveLength(2);
    });

    it('clearPermissionViolation removes by pluginId', () => {
      getState().recordPermissionViolation(violation);
      getState().recordPermissionViolation({
        ...violation,
        pluginId: 'other-plugin',
        pluginName: 'Other Plugin',
      });
      getState().clearPermissionViolation('bad-plugin');
      expect(getState().permissionViolations).toHaveLength(1);
      expect(getState().permissionViolations[0].pluginId).toBe('other-plugin');
    });

    it('clearPermissionViolation is a no-op for unknown pluginId', () => {
      getState().recordPermissionViolation(violation);
      getState().clearPermissionViolation('nonexistent');
      expect(getState().permissionViolations).toHaveLength(1);
    });

    it('caps violations at MAX_PERMISSION_VIOLATIONS, dropping oldest', () => {
      for (let i = 0; i < MAX_PERMISSION_VIOLATIONS + 20; i++) {
        getState().recordPermissionViolation({
          ...violation,
          pluginId: `plugin-${i}`,
          timestamp: i,
        });
      }
      const violations = getState().permissionViolations;
      expect(violations).toHaveLength(MAX_PERMISSION_VIOLATIONS);
      // Oldest entries (0..19) should have been dropped
      expect(violations[0].pluginId).toBe('plugin-20');
      expect(violations[violations.length - 1].pluginId).toBe(`plugin-${MAX_PERMISSION_VIOLATIONS + 19}`);
    });

    it('does not trim when at exactly the limit', () => {
      for (let i = 0; i < MAX_PERMISSION_VIOLATIONS; i++) {
        getState().recordPermissionViolation({
          ...violation,
          pluginId: `plugin-${i}`,
          timestamp: i,
        });
      }
      expect(getState().permissionViolations).toHaveLength(MAX_PERMISSION_VIOLATIONS);
      expect(getState().permissionViolations[0].pluginId).toBe('plugin-0');
    });
  });

  describe('removePlugin', () => {
    it('removes plugin from registry', () => {
      getState().registerPlugin(testManifest, 'community', '/path');
      getState().removePlugin('test-plugin');
      expect(getState().plugins['test-plugin']).toBeUndefined();
    });

    it('removes plugin module', () => {
      getState().registerPlugin(testManifest, 'community', '/path');
      getState().setPluginModule('test-plugin', { activate: () => {} });
      getState().removePlugin('test-plugin');
      expect(getState().modules['test-plugin']).toBeUndefined();
    });

    it('removes plugin from appEnabled', () => {
      getState().registerPlugin(testManifest, 'community', '/path');
      getState().enableApp('test-plugin');
      getState().enableApp('other-plugin');
      getState().removePlugin('test-plugin');
      expect(getState().appEnabled).toEqual(['other-plugin']);
    });

    it('removes plugin from all projectEnabled lists', () => {
      getState().registerPlugin(testManifest, 'community', '/path');
      getState().enableForProject('proj-1', 'test-plugin');
      getState().enableForProject('proj-1', 'other-plugin');
      getState().enableForProject('proj-2', 'test-plugin');
      getState().removePlugin('test-plugin');
      expect(getState().projectEnabled['proj-1']).toEqual(['other-plugin']);
      expect(getState().projectEnabled['proj-2']).toEqual([]);
    });

    it('does not affect other plugins', () => {
      getState().registerPlugin(testManifest, 'community', '/path');
      getState().registerPlugin(appManifest, 'builtin', '');
      getState().setPluginModule('test-plugin', {});
      getState().setPluginModule('app-plugin', {});
      getState().removePlugin('test-plugin');
      expect(getState().plugins['app-plugin']).toBeDefined();
      expect(getState().modules['app-plugin']).toBeDefined();
    });

    it('is a no-op for unknown plugin id', () => {
      getState().registerPlugin(testManifest, 'community', '/path');
      getState().removePlugin('nonexistent');
      expect(getState().plugins['test-plugin']).toBeDefined();
    });
  });

  describe('externalPluginsEnabled', () => {
    it('defaults to false', () => {
      expect(getState().externalPluginsEnabled).toBe(false);
    });

    it('can be set to true', () => {
      getState().setExternalPluginsEnabled(true);
      expect(getState().externalPluginsEnabled).toBe(true);
    });

    it('can be toggled back to false', () => {
      getState().setExternalPluginsEnabled(true);
      getState().setExternalPluginsEnabled(false);
      expect(getState().externalPluginsEnabled).toBe(false);
    });
  });

  describe('safe mode', () => {
    it('defaults to false', () => {
      expect(getState().safeModeActive).toBe(false);
    });

    it('can be set to true', () => {
      getState().setSafeModeActive(true);
      expect(getState().safeModeActive).toBe(true);
    });

    it('can be toggled back to false', () => {
      getState().setSafeModeActive(true);
      getState().setSafeModeActive(false);
      expect(getState().safeModeActive).toBe(false);
    });
  });

  describe('pluginTitles', () => {
    it('defaults to empty object', () => {
      expect(getState().pluginTitles).toEqual({});
    });

    it('setPluginTitle sets a dynamic title', () => {
      getState().setPluginTitle('hub', 'Hub: My Hub');
      expect(getState().pluginTitles['hub']).toBe('Hub: My Hub');
    });

    it('setPluginTitle overwrites previous title', () => {
      getState().setPluginTitle('hub', 'Hub: First');
      getState().setPluginTitle('hub', 'Hub: Second');
      expect(getState().pluginTitles['hub']).toBe('Hub: Second');
    });

    it('clearPluginTitle removes the title', () => {
      getState().setPluginTitle('hub', 'Hub: My Hub');
      getState().clearPluginTitle('hub');
      expect(getState().pluginTitles['hub']).toBeUndefined();
    });

    it('clearPluginTitle is safe for non-existent plugin', () => {
      getState().clearPluginTitle('nonexistent');
      expect(getState().pluginTitles).toEqual({});
    });

    it('different plugins have independent titles', () => {
      getState().setPluginTitle('hub', 'Hub: Alpha');
      getState().setPluginTitle('files', 'Files: Beta');
      expect(getState().pluginTitles['hub']).toBe('Hub: Alpha');
      expect(getState().pluginTitles['files']).toBe('Files: Beta');
    });
  });
});
