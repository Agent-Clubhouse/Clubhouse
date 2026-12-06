import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PluginContext, PluginManifest } from '../../shared/plugin-types';
import { useProjectStore } from '../stores/projectStore';
import { useRemoteProjectStore } from '../stores/remoteProjectStore';
import { usePluginStore } from './plugin-store';
import { createAgentConfigAPI, resolveAgentConfigTarget } from './plugin-api-agent-config';

describe('plugin-api-agent-config remote proxy (#4667 PR 3)', () => {
  const storageMap = new Map<string, unknown>();

  beforeEach(() => {
    vi.clearAllMocks();
    storageMap.clear();
    useProjectStore.setState({
      projects: [{ id: 'local-p1', name: 'Local', path: '/local/repo' } as never],
    });
    useRemoteProjectStore.setState({
      satelliteProjects: {
        'aa:bb': [
          { id: 'remote||aa:bb||proj-1', name: 'Remote 1', path: '/host/repo-1', remote: true, satelliteId: 'aa:bb', satelliteName: 'Host' } as never,
          { id: 'remote||aa:bb||proj-2', name: 'Remote 2', path: '/host/repo-2', remote: true, satelliteId: 'aa:bb', satelliteName: 'Host' } as never,
        ],
      },
    });
    usePluginStore.setState({
      appEnabled: [],
      projectEnabled: {
        'remote||aa:bb||proj-2': ['demo-plugin'],
      },
    });

    window.clubhouse.plugin.storageRead = vi.fn(async ({ key }) => storageMap.get(key) ?? null);
    window.clubhouse.plugin.storageWrite = vi.fn(async ({ key, value }) => { storageMap.set(key, value); });
    window.clubhouse.plugin.storageDelete = vi.fn(async ({ key }) => { storageMap.delete(key); });
    window.clubhouse.plugin.storageList = vi.fn(async () => [...storageMap.keys()]);

    window.clubhouse.agentSettings.writeSourceSkillContent = vi.fn(async () => undefined);
    window.clubhouse.agentSettings.deleteSourceSkill = vi.fn(async () => undefined);
    window.clubhouse.agentSettings.writeSourceAgentTemplateContent = vi.fn(async () => undefined);
    window.clubhouse.agentSettings.deleteSourceAgentTemplate = vi.fn(async () => undefined);
    window.clubhouse.agentSettings.setPluginManagedParts = vi.fn(async () => ({ notes: [] }));
    window.clubhouse.agentSettings.readPluginManagedParts = vi.fn(async () => ({ instructions: 'Remote instructions', mcpServers: [] }));
    window.clubhouse.agentSettings.updatePluginAgentDefaults = vi.fn(async () => undefined);
    window.clubhouse.agentSettings.readProjectAgentDefaults = vi.fn(async () => ({}));
  });

  const manifest: PluginManifest = {
    id: 'demo-plugin',
    name: 'Demo',
    version: '1.0.0',
    engine: { api: 0.7 },
    scope: 'project',
    permissions: ['agent-config', 'agent-config.permissions', 'agent-config.mcp', 'agent-config.cross-project'],
  };

  it('routes remote project agentConfig calls using the remote namespaced project id rather than raw host path', async () => {
    const ctx: PluginContext = {
      pluginId: 'demo-plugin',
      pluginPath: '/plugins/demo',
      scope: 'project',
      projectId: 'remote||aa:bb||proj-1',
      projectPath: '/host/repo-1',
      subscriptions: [],
      settings: {} as never,
    };

    const api = createAgentConfigAPI(ctx, manifest);
    await api.injectSkill('lint', '# Lint');
    expect(window.clubhouse.agentSettings.writeSourceSkillContent).toHaveBeenCalledWith('remote||aa:bb||proj-1', 'plugin-demo-plugin-lint', '# Lint');

    await api.removeSkill('lint');
    expect(window.clubhouse.agentSettings.deleteSourceSkill).toHaveBeenCalledWith('remote||aa:bb||proj-1', 'plugin-demo-plugin-lint');

    await api.injectAgentTemplate('bot', '# Bot');
    expect(window.clubhouse.agentSettings.writeSourceAgentTemplateContent).toHaveBeenCalledWith('remote||aa:bb||proj-1', 'plugin-demo-plugin-bot', '# Bot');

    await api.removeAgentTemplate('bot');
    expect(window.clubhouse.agentSettings.deleteSourceAgentTemplate).toHaveBeenCalledWith('remote||aa:bb||proj-1', 'plugin-demo-plugin-bot');

    await api.appendInstructions('Use strict types');
    expect(window.clubhouse.agentSettings.setPluginManagedParts).toHaveBeenCalledWith('remote||aa:bb||proj-1', 'demo-plugin', { instructions: 'Use strict types' });

    expect(await api.getInstructionAppend()).toBe('Remote instructions');
    expect(window.clubhouse.agentSettings.readPluginManagedParts).toHaveBeenCalledWith('remote||aa:bb||proj-1', 'demo-plugin');

    await api.removePermissionRules();
    expect(window.clubhouse.agentSettings.updatePluginAgentDefaults).toHaveBeenCalledWith('remote||aa:bb||proj-1', 'demo-plugin', { allow: null, deny: null });
  });

  it('resolves cross-project remote targets with bilateral consent and keeps local targets unchanged', () => {
    expect(resolveAgentConfigTarget({ projectId: 'remote||aa:bb||proj-2' }, '/local/repo', 'demo-plugin', manifest, 'local-p1'))
      .toBe('remote||aa:bb||proj-2');

    // Missing bilateral consent on proj-1 is refused.
    expect(() => resolveAgentConfigTarget({ projectId: 'remote||aa:bb||proj-1' }, '/local/repo', 'demo-plugin', manifest, 'local-p1'))
      .toThrow('not enabled in target project');

    // Local target still resolves to local path.
    expect(resolveAgentConfigTarget(undefined, '/local/repo', 'demo-plugin', manifest, 'local-p1'))
      .toBe('/local/repo');
  });
});
