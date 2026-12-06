/**
 * Exhaustiveness test for `PLUGIN_ISOLATION_INVENTORY` (#4939).
 *
 * Instantiates the real `createPluginAPI` factory for API 0.7, 0.8 and 0.9
 * (plus the sub-handles returned by `workspace.forPlugin`, `workspace.forProject`,
 * and `files.forRoot`) and fails if any exposed key is unclassified or stale.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { createPluginAPI } from './plugin-api-factory';
import { createMockContext, installMockWindowClubhouse } from './testing';
import { usePluginStore } from './plugin-store';
import { useProjectStore } from '../stores/projectStore';
import {
  INVENTORY_API_VERSIONS,
  PLUGIN_ISOLATION_INVENTORY,
  PLUGIN_WORKSPACE_SUBHANDLE_INVENTORY,
  inventoryKeysForVersion,
  type SupportedPluginApiVersion,
} from '../../shared/plugin-isolation-inventory';
import { ALL_PLUGIN_PERMISSIONS, type PluginManifest } from '../../shared/plugin-types';

installMockWindowClubhouse();

function makeManifest(apiVersion: SupportedPluginApiVersion): PluginManifest {
  return {
    id: 'inventory-test-plugin',
    name: 'Inventory Test Plugin',
    version: '1.0.0',
    engine: { api: apiVersion },
    scope: 'dual',
    permissions: [...ALL_PLUGIN_PERMISSIONS],
    externalRoots: [{ settingKey: 'extRoot', root: 'ext' }],
    allowedCommands: ['echo'],
    contributes: { help: {} },
  };
}

/**
 * Enumerate every leaf member key exposed by a `PluginAPI` instance:
 * - `storage.{project,projectLocal,global}.<method>`
 * - `<namespace>.<member>` for all non-empty namespaces
 * - `<namespace>` itself for intentionally empty legacy namespaces (e.g. `hub` on 0.7/0.8)
 */
function enumerateRuntimePluginApiKeys(api: object): string[] {
  const keys: string[] = [];
  for (const ns of Object.keys(api)) {
    const value = (api as Record<string, unknown>)[ns];
    if (!value || typeof value !== 'object') {
      keys.push(ns);
      continue;
    }
    const subKeys = Object.keys(value);
    if (subKeys.length === 0) {
      keys.push(ns);
      continue;
    }
    if (ns === 'storage') {
      for (const scope of subKeys) {
        const scoped = (value as Record<string, unknown>)[scope];
        if (scoped && typeof scoped === 'object') {
          for (const method of Object.keys(scoped)) {
            keys.push(`storage.${scope}.${method}`);
          }
        }
      }
      continue;
    }
    for (const member of subKeys) {
      keys.push(`${ns}.${member}`);
    }
  }
  return keys.sort();
}

describe('PLUGIN_ISOLATION_INVENTORY runtime exhaustiveness', () => {
  beforeEach(() => {
    useProjectStore.setState({
      projects: [{ id: 'proj-target', name: 'Target Project', path: '/tmp/proj-target' }],
      activeProjectId: 'proj-target',
    });
    usePluginStore.setState({
      plugins: {
        'shared-target': {
          manifest: {
            id: 'shared-target',
            name: 'Shared Target',
            version: '1.0.0',
            engine: { api: 0.9 },
            scope: 'app',
            permissions: ['workspace', 'workspace.shared'],
            contributes: { help: {} },
          },
          status: 'activated',
          source: 'community',
          pluginPath: '/tmp/shared-target',
        },
      },
      appEnabled: ['inventory-test-plugin'],
      projectEnabled: { 'proj-target': ['inventory-test-plugin'] },
      pluginSettings: {
        'proj-1:inventory-test-plugin': { extRoot: '/tmp/ext-root' },
      },
    });
  });

  for (const version of INVENTORY_API_VERSIONS) {
    it(`classifies every PluginAPI key exposed by createPluginAPI for API ${version}`, () => {
      const ctx = createMockContext({
        pluginId: 'inventory-test-plugin',
        scope: 'dual',
        projectId: 'proj-1',
        projectPath: '/tmp/proj-1',
      });
      const api = createPluginAPI(ctx, 'project', makeManifest(version));
      const runtimeKeys = enumerateRuntimePluginApiKeys(api);
      const inventoryKeys = inventoryKeysForVersion(version).sort();

      const unclassified = runtimeKeys.filter((k) => !inventoryKeys.includes(k as never));
      const stale = inventoryKeys.filter((k) => !runtimeKeys.includes(k));

      expect(unclassified, `Unclassified PluginAPI keys for API ${version}`).toEqual([]);
      expect(stale, `Stale inventory keys not present in API ${version}`).toEqual([]);
      expect(runtimeKeys).toEqual(inventoryKeys);
    });
  }

  it('classifies every key on workspace.forPlugin(), workspace.forProject(), and files.forRoot() sub-handles', () => {
    const ctx = createMockContext({
      pluginId: 'inventory-test-plugin',
      scope: 'dual',
      projectId: 'proj-1',
      projectPath: '/tmp/proj-1',
    });
    const api = createPluginAPI(ctx, 'project', makeManifest(0.9));

    const forPluginKeys = Object.keys(api.workspace.forPlugin('shared-target')).map((k) => `workspace.forPlugin.${k}`);
    const forProjectKeys = Object.keys(api.workspace.forProject('proj-target')).map((k) => `workspace.forProject.${k}`);
    const runtimeSubhandleKeys = [...forPluginKeys, ...forProjectKeys].sort();
    const inventorySubhandleKeys = Object.keys(PLUGIN_WORKSPACE_SUBHANDLE_INVENTORY).sort();

    expect(runtimeSubhandleKeys).toEqual(inventorySubhandleKeys);

    // files.forRoot() exposes the exact same FilesAPI surface already classified under `files.*`.
    const forRootKeys = Object.keys(api.files.forRoot('ext')).map((k) => `files.${k}`).sort();
    const filesInventoryKeys = Object.keys(PLUGIN_ISOLATION_INVENTORY)
      .filter((k) => k.startsWith('files.'))
      .sort();
    expect(forRootKeys).toEqual(filesInventoryKeys);
  });

  it('keeps removed methods as non-broker compatibility stubs', async () => {
    const ctx = createMockContext({
      pluginId: 'inventory-test-plugin',
      scope: 'dual',
      projectId: 'proj-1',
      projectPath: '/tmp/proj-1',
    });
    const api = createPluginAPI(ctx, 'project', makeManifest(0.9));

    await expect(api.mcp.contributeTools([])).rejects.toThrow();
    await expect(api.mcp.removeTools()).rejects.toThrow();
    await expect(api.mcp.listContributedTools()).rejects.toThrow();
    expect(typeof api.mcp.onToolCall(async () => ({ content: [] })).dispose).toBe('function');

    await expect(api.agents.spawnCompanion()).rejects.toThrow();
    await expect(api.agents.getCompanionStatus()).rejects.toThrow();
    await expect(api.agents.getCompanionWorkspace()).rejects.toThrow();

    const disposable = api.agentConfig.registerAgentTemplate({ name: 'x', promptContent: 'y' });
    expect(typeof disposable.dispose).toBe('function');
  });
});
