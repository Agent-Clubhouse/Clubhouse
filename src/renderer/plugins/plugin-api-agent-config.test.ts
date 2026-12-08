import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PluginContext, PluginManifest } from '../../shared/plugin-types';
import { useProjectStore } from '../stores/projectStore';
import { useRemoteProjectStore } from '../stores/remoteProjectStore';
import { usePluginStore } from './plugin-store';
import { createAgentConfigAPI, resolveAgentConfigTarget } from './plugin-api-agent-config';

/**
 * Bookkeeping storage whose calls stay pending until the test releases them. A read
 * takes its value when it is asked for, so one that overlaps another update is stale;
 * a write lands only when released.
 */
function holdStorageCalls(
  storageMap: Map<string, unknown>,
  slot: (req: { key: string; projectPath?: string }) => string,
) {
  const held: Array<{ op: 'read' | 'write'; release: () => void }> = [];
  let arrived = (): void => {};
  let passThrough = false;
  const hold = <T,>(op: 'read' | 'write', finish: () => T): Promise<T> =>
    new Promise<T>((resolve) => {
      const release = () => resolve(finish());
      if (passThrough) {
        release();
        return;
      }
      held.push({ op, release });
      arrived();
    });

  window.clubhouse.plugin.storageRead = vi.fn((req) => {
    const value = storageMap.get(slot(req)) ?? null;
    return hold('read', () => value);
  });
  window.clubhouse.plugin.storageWrite = vi.fn((req) =>
    hold('write', () => { storageMap.set(slot(req), req.value); }));

  return {
    async next() {
      if (held.length === 0) await new Promise<void>((resolve) => { arrived = resolve; });
      return held.shift()!;
    },
    waiting: () => held.map((call) => call.op),
    passThrough: () => { passThrough = true; },
  };
}

/**
 * Starts the injections together, then releases their storage calls one at a time,
 * requiring each read-then-write to be the only one in flight.
 */
async function releaseOverlappingInjections(
  storage: ReturnType<typeof holdStorageCalls>,
  start: () => Array<Promise<void>>,
): Promise<void> {
  let finishSkillWrites = (): void => {};
  const skillsWritten = new Promise<void>((resolve) => { finishSkillWrites = resolve; });
  window.clubhouse.agentSettings.writeSourceSkillContent = vi.fn(() => skillsWritten);

  const injections = start();
  const done = Promise.all(injections);
  expect(window.clubhouse.agentSettings.writeSourceSkillContent).toHaveBeenCalledTimes(injections.length);
  finishSkillWrites();
  // The injections began awaiting first, so by now each has asked for its bookkeeping update.
  await skillsWritten;

  for (let i = 0; i < injections.length; i++) {
    for (const op of ['read', 'write'] as const) {
      const call = await storage.next();
      // Let any already-runnable promise work reach storage while this call is held.
      for (let turn = 0; turn < 20; turn++) await Promise.resolve();
      expect([call.op, ...storage.waiting()]).toEqual([op]);
      call.release();
    }
  }
  await done;
  storage.passThrough();
}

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
    window.clubhouse.agentSettings.getProjectConfigBreakdown = vi.fn(async () => ({
      userInstructions: '',
      pluginInstructionBlocks: [
        { id: 'instructions:plugin:demo-plugin', label: 'Instructions from demo-plugin', value: 'Legacy remote instructions', provenance: { source: 'plugin', pluginId: 'demo-plugin' } },
      ],
      allowRules: [
        { id: 'allow-rule:0', label: 'Read(**)', value: 'Read(**)', provenance: { source: 'user' } },
        { id: 'allow-rule:1', label: 'Bash(npm test)', value: 'Bash(npm test) /* plugin:demo-plugin */', provenance: { source: 'plugin', pluginId: 'demo-plugin' } },
      ],
      denyRules: [
        { id: 'deny-rule:0', label: 'Bash(rm -rf)', value: 'Bash(rm -rf) /* plugin:demo-plugin */', provenance: { source: 'plugin', pluginId: 'demo-plugin' } },
      ],
      skills: [],
      agentTemplates: [],
      mcpServers: [],
      orphanedPluginIds: [],
    }));
    window.clubhouse.project.writeLaunchWrapper = vi.fn(async () => undefined);
    window.clubhouse.project.writeMcpCatalog = vi.fn(async () => undefined);
    window.clubhouse.project.writeDefaultMcps = vi.fn(async () => undefined);
    window.clubhouse.project.writeWrapperCatalogSnapshot = vi.fn(async () => undefined);
    window.clubhouse.annexClient.projectWriteLaunchWrapper = vi.fn(async () => ({ configured: true, binary: 'wrap', separator: '--', envNames: [], hasEnv: false }));
    window.clubhouse.annexClient.projectWriteMcpCatalog = vi.fn(async () => ({ count: 0 }));
    window.clubhouse.annexClient.projectWriteDefaultMcps = vi.fn(async () => []);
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

  it('keeps remote bookkeeping in global plugin storage without passing remote project ids as projectPath (#4862 finding 1)', async () => {
    const ctx: PluginContext = {
      pluginId: 'demo-plugin',
      pluginPath: '/plugins/demo',
      scope: 'project',
      projectId: 'remote||aa:bb||proj-1',
      projectPath: '/host/repo-1',
      subscriptions: [],
      settings: {} as never,
    };
    const callOrder: string[] = [];
    window.clubhouse.agentSettings.setPluginManagedParts = vi.fn(async () => {
      callOrder.push('setPluginManagedParts');
      return { notes: [] };
    });
    window.clubhouse.plugin.storageWrite = vi.fn(async (req) => {
      callOrder.push('storageWrite');
      storageMap.set(req.key, req.value);
    });

    const api = createAgentConfigAPI(ctx, manifest);
    await api.injectSkill('lint', '# Lint');
    await api.injectSkill('format', '# Format', { projectId: 'remote||aa:bb||proj-2' });
    expect(await api.listInjectedSkills()).toEqual(['lint']);
    expect(await api.listInjectedSkills({ projectId: 'remote||aa:bb||proj-2' })).toEqual(['format']);

    await api.injectMcpServers({ srv: { command: 'npx' } });
    expect(await api.getInjectedMcpServers()).toEqual({ srv: { command: 'npx' } });
    expect(callOrder.indexOf('setPluginManagedParts')).toBeLessThan(callOrder.lastIndexOf('storageWrite'));
    await api.removeMcpServers();
    expect(await api.getInjectedMcpServers()).toEqual({});

    // Assert NO storage call ever received a remote||... projectPath or scope:'project'.
    for (const spy of [
      window.clubhouse.plugin.storageRead,
      window.clubhouse.plugin.storageWrite,
      window.clubhouse.plugin.storageDelete,
      window.clubhouse.plugin.storageList,
    ]) {
      for (const [req] of vi.mocked(spy).mock.calls) {
        expect(req.scope).toBe('global');
        expect(req.projectPath).toBeUndefined();
      }
    }
  });

  it('routes remote getPermissionRules, legacy getInstructionAppend, and wrapper presets through remote parity APIs (#4862, #4675)', async () => {
    const ctx: PluginContext = {
      pluginId: 'demo-plugin',
      pluginPath: '/plugins/demo',
      scope: 'project',
      projectId: 'remote||aa:bb||proj-1',
      projectPath: '/host/repo-1',
      subscriptions: [],
      settings: {} as never,
    };
    window.clubhouse.agentSettings.readPluginManagedParts = vi.fn(async () => ({ instructions: null, mcpServers: [] }));

    const api = createAgentConfigAPI(ctx, manifest);
    expect(await api.getInstructionAppend()).toBe('Legacy remote instructions');
    expect(await api.getPermissionRules()).toEqual({
      allow: ['Bash(npm test)'],
      deny: ['Bash(rm -rf)'],
    });
    expect(window.clubhouse.agentSettings.readProjectAgentDefaults).not.toHaveBeenCalled();

    await api.contributeWrapperPreset({
      binary: 'wrap',
      separator: '--',
      orchestratorMap: { 'claude-code': { subcommand: 'claude' } },
      env: { API_TOKEN: 'secret-token' },
      mcpCatalog: [{ id: 'ado', name: 'ADO', description: 'Boards' }],
      defaultMcps: ['ado'],
    });
    expect(window.clubhouse.annexClient.projectWriteLaunchWrapper).toHaveBeenCalledWith('aa:bb', 'proj-1', {
      binary: 'wrap',
      separator: '--',
      orchestratorMap: { 'claude-code': { subcommand: 'claude' } },
      env: { API_TOKEN: 'secret-token' },
      contributingPluginId: 'demo-plugin',
    });
    expect(window.clubhouse.annexClient.projectWriteMcpCatalog).toHaveBeenCalledWith('aa:bb', 'proj-1', [
      { id: 'ado', name: 'ADO', description: 'Boards' },
    ]);
    expect(window.clubhouse.annexClient.projectWriteDefaultMcps).toHaveBeenCalledWith('aa:bb', 'proj-1', ['ado']);

    await api.removeWrapperPreset();
    expect(window.clubhouse.annexClient.projectWriteLaunchWrapper).toHaveBeenLastCalledWith('aa:bb', 'proj-1', null);
    expect(window.clubhouse.annexClient.projectWriteMcpCatalog).toHaveBeenLastCalledWith('aa:bb', 'proj-1', []);
    expect(window.clubhouse.annexClient.projectWriteDefaultMcps).toHaveBeenLastCalledWith('aa:bb', 'proj-1', []);
    expect(window.clubhouse.project.writeLaunchWrapper).not.toHaveBeenCalled();
    expect(window.clubhouse.project.writeWrapperCatalogSnapshot).not.toHaveBeenCalled();

    // Cross-project remote removeWrapperPreset clears wrapper (+ host snapshot atomically via null), catalog, and defaultMcps in order.
    const order: string[] = [];
    window.clubhouse.annexClient.projectWriteLaunchWrapper = vi.fn(async () => { order.push('wrapper:null'); return { configured: false as const }; });
    window.clubhouse.annexClient.projectWriteMcpCatalog = vi.fn(async () => { order.push('catalog:[]'); return { count: 0 }; });
    window.clubhouse.annexClient.projectWriteDefaultMcps = vi.fn(async () => { order.push('mcps:[]'); return []; });
    await api.removeWrapperPreset({ projectId: 'remote||aa:bb||proj-2' });
    expect(order).toEqual(['wrapper:null', 'catalog:[]', 'mcps:[]']);
    expect(window.clubhouse.annexClient.projectWriteLaunchWrapper).toHaveBeenCalledWith('aa:bb', 'proj-2', null);
    expect(window.clubhouse.annexClient.projectWriteMcpCatalog).toHaveBeenCalledWith('aa:bb', 'proj-2', []);
    expect(window.clubhouse.annexClient.projectWriteDefaultMcps).toHaveBeenCalledWith('aa:bb', 'proj-2', []);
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

  it('matches local getPermissionRules output exactly on remote targets (#4667 follow-up item 3)', async () => {
    const rawAllow = ['  Bash(npm test) /* plugin:demo-plugin */', 'Bash(a) /* plugin:demo-plugin */ /* note */'];
    const rawDeny = ['  Bash(rm -rf) /* plugin:demo-plugin */'];
    window.clubhouse.agentSettings.readProjectAgentDefaults = vi.fn(async () => ({
      permissions: { allow: rawAllow, deny: rawDeny },
    }));
    window.clubhouse.agentSettings.getProjectConfigBreakdown = vi.fn(async () => ({
      userInstructions: '',
      pluginInstructionBlocks: [],
      allowRules: rawAllow.map((rule, i) => ({
        id: `allow-rule:${i}`,
        label: rule.replace(/\/\* plugin:[^ ]+ \*\//, '').trim(),
        value: rule,
        provenance: { source: 'plugin' as const, pluginId: 'demo-plugin' },
      })),
      denyRules: rawDeny.map((rule, i) => ({
        id: `deny-rule:${i}`,
        label: rule.replace(/\/\* plugin:[^ ]+ \*\//, '').trim(),
        value: rule,
        provenance: { source: 'plugin' as const, pluginId: 'demo-plugin' },
      })),
      skills: [],
      agentTemplates: [],
      mcpServers: [],
      orphanedPluginIds: [],
    }));

    const localApi = createAgentConfigAPI({
      pluginId: 'demo-plugin',
      pluginPath: '/plugins/demo',
      scope: 'project',
      projectId: 'local-p1',
      projectPath: '/local/repo',
      subscriptions: [],
      settings: {} as never,
    }, manifest);
    const remoteApi = createAgentConfigAPI({
      pluginId: 'demo-plugin',
      pluginPath: '/plugins/demo',
      scope: 'project',
      projectId: 'remote||aa:bb||proj-1',
      projectPath: '/host/repo-1',
      subscriptions: [],
      settings: {} as never,
    }, manifest);

    expect(await remoteApi.getPermissionRules()).toEqual(await localApi.getPermissionRules());
  });

  it('serializes concurrent remote bookkeeping read-modify-writes per plugin (#4667 follow-up item 4)', async () => {
    const storage = holdStorageCalls(storageMap, ({ key }) => key);

    const api = createAgentConfigAPI({
      pluginId: 'demo-plugin',
      pluginPath: '/plugins/demo',
      scope: 'project',
      projectId: 'remote||aa:bb||proj-1',
      projectPath: '/host/repo-1',
      subscriptions: [],
      settings: {} as never,
    }, manifest);

    await releaseOverlappingInjections(storage, () => [
      api.injectSkill('one', '# 1'),
      api.injectSkill('two', '# 2'),
      api.injectSkill('other', '# 3', { projectId: 'remote||aa:bb||proj-2' }),
    ]);

    expect((await api.listInjectedSkills()).sort()).toEqual(['one', 'two']);
    expect(await api.listInjectedSkills({ projectId: 'remote||aa:bb||proj-2' })).toEqual(['other']);
  });

  it('serializes concurrent local injectSkill read-modify-writes per plugin and key', async () => {
    const storage = holdStorageCalls(storageMap, ({ key, projectPath }) => `${projectPath ?? 'global'}:${key}`);

    const api = createAgentConfigAPI({
      pluginId: 'demo-plugin',
      pluginPath: '/plugins/demo',
      scope: 'project',
      projectId: 'local-p1',
      projectPath: '/local/repo',
      subscriptions: [],
      settings: {} as never,
    }, manifest);

    await releaseOverlappingInjections(storage, () => [
      api.injectSkill('one', '# 1'),
      api.injectSkill('two', '# 2'),
    ]);

    expect((await api.listInjectedSkills()).sort()).toEqual(['one', 'two']);
  });
});
