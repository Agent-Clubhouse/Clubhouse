/**
 * Unit tests for the in-frame isolated `PluginAPI` SDK proxy (#4939 step 4).
 *
 * Verifies:
 * - Exact key-set equality against `createPluginAPI()` for API 0.7, 0.8, and 0.9
 *   (including `storage.*.*`, `workspace.forPlugin`, `workspace.forProject`,
 *   `files.forRoot`, and legacy `hub` on 0.7/0.8 only).
 * - `permissionDeniedProxy` and `unavailableAPIProxy` call-time throw semantics
 *   (safe on property read / symbol access, throws and reports violation on call).
 * - `IsolatedBrokerClient` never sends `pluginId` and rejects on port revocation.
 * - Removed API stubs reject/no-op in-frame without broker traffic.
 * - Read-model sync getters and reactive subscriptions.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createPluginAPI } from '../plugin-api-factory';
import { createMockContext, installMockWindowClubhouse } from '../testing';
import { usePluginStore } from '../plugin-store';
import { useProjectStore } from '../../stores/projectStore';
import {
  INVENTORY_API_VERSIONS,
  type SupportedPluginApiVersion,
} from '../../../shared/plugin-isolation-inventory';
import { ALL_PLUGIN_PERMISSIONS, type PluginManifest } from '../../../shared/plugin-types';
import {
  PLUGIN_BROKER_PROTOCOL_VERSION,
  type PluginBrokerRequest,
} from '../../../shared/plugin-broker-protocol';
import {
  createIsolatedPluginAPI,
  IsolatedBrokerClient,
  IsolatedBrokerClientError,
  IsolatedReadModelStore,
  type IsolatedMessagePortLike,
} from './sdk-proxy';

installMockWindowClubhouse();

function makeManifest(
  apiVersion: SupportedPluginApiVersion,
  permissions = [...ALL_PLUGIN_PERMISSIONS],
): PluginManifest {
  return {
    id: 'isolated-sdk-test',
    name: 'Isolated SDK Test',
    version: '1.0.0',
    engine: { api: apiVersion },
    scope: 'dual',
    permissions,
    externalRoots: [{ settingKey: 'extRoot', root: 'ext' }],
    allowedCommands: ['echo'],
    contributes: { help: {} },
  };
}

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

function createFakePort(): {
  port: IsolatedMessagePortLike;
  sent: unknown[];
  deliver: (data: unknown) => void;
  isClosed: () => boolean;
} {
  const listeners = new Set<(event: { data: unknown }) => void>();
  const sent: unknown[] = [];
  let closed = false;

  const port: IsolatedMessagePortLike = {
    postMessage: (msg) => { sent.push(msg); },
    start: () => {},
    close: () => { closed = true; },
    addEventListener: (_type, cb) => { listeners.add(cb); },
    removeEventListener: (_type, cb) => { listeners.delete(cb); },
  };

  return {
    port,
    sent,
    deliver: (data) => {
      for (const cb of listeners) cb({ data });
    },
    isClosed: () => closed,
  };
}

describe('createIsolatedPluginAPI (#4939 step 4)', () => {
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
      appEnabled: ['isolated-sdk-test'],
      projectEnabled: { 'proj-target': ['isolated-sdk-test'] },
      pluginSettings: {
        'proj-1:isolated-sdk-test': { extRoot: '/tmp/ext-root' },
      },
    });
  });

  for (const version of INVENTORY_API_VERSIONS) {
    it(`matches createPluginAPI() key set exactly for API ${version}`, () => {
      const ctx = createMockContext({
        pluginId: 'isolated-sdk-test',
        scope: 'dual',
        projectId: 'proj-1',
        projectPath: '/tmp/proj-1',
      });
      const manifest = makeManifest(version);
      const inRealmApi = createPluginAPI(ctx, 'project', manifest);
      const { port } = createFakePort();
      const isolatedApi = createIsolatedPluginAPI(ctx, 'project', manifest, {
        transport: new IsolatedBrokerClient(port),
      });

      expect(enumerateRuntimePluginApiKeys(isolatedApi)).toEqual(
        enumerateRuntimePluginApiKeys(inRealmApi),
      );
      expect(Object.keys(isolatedApi).sort()).toEqual(Object.keys(inRealmApi).sort());

      if (version < 0.9) {
        expect('hub' in isolatedApi).toBe(true);
        expect(Object.isFrozen((isolatedApi as unknown as { hub: object }).hub)).toBe(true);
      } else {
        expect('hub' in isolatedApi).toBe(false);
      }
    });
  }

  it('matches sub-handle key sets for workspace.forPlugin, workspace.forProject, and files.forRoot', () => {
    const ctx = createMockContext({
      pluginId: 'isolated-sdk-test',
      scope: 'dual',
      projectId: 'proj-1',
      projectPath: '/tmp/proj-1',
    });
    const manifest = makeManifest(0.9);
    const inRealmApi = createPluginAPI(ctx, 'project', manifest);
    const { port } = createFakePort();
    const isolatedApi = createIsolatedPluginAPI(ctx, 'project', manifest, {
      transport: new IsolatedBrokerClient(port),
    });

    expect(Object.keys(isolatedApi.workspace.forPlugin('shared-target')).sort()).toEqual(
      Object.keys(inRealmApi.workspace.forPlugin('shared-target')).sort(),
    );
    expect(Object.keys(isolatedApi.workspace.forProject('proj-target')).sort()).toEqual(
      Object.keys(inRealmApi.workspace.forProject('proj-target')).sort(),
    );
    expect(Object.keys(isolatedApi.files.forRoot('ext')).sort()).toEqual(
      Object.keys(inRealmApi.files.forRoot('ext')).sort(),
    );
  });

  it('preserves permissionDeniedProxy semantics: safe on property read, throws & reports once on call', () => {
    const ctx = createMockContext({
      pluginId: 'denied-plugin',
      scope: 'project',
      projectId: 'proj-1',
      projectPath: '/tmp/proj-1',
    });
    const manifest = makeManifest(0.9, []); // no permissions granted
    const onViolation = vi.fn();
    const { port, sent } = createFakePort();
    const api = createIsolatedPluginAPI(ctx, 'project', manifest, {
      transport: new IsolatedBrokerClient(port),
      onPermissionViolation: onViolation,
    });

    // React 19 prop diffing reads properties and symbols — must NOT throw.
    expect(() => api.git).not.toThrow();
    expect(() => api.git.status).not.toThrow();
    expect((api.git as unknown as Record<symbol, unknown>)[Symbol.toPrimitive]).toBeUndefined();
    expect(onViolation).not.toHaveBeenCalled();

    // Calling throws at invocation time and reports once per pluginId:permission.
    expect(() => api.git.status()).toThrow(
      "Plugin 'denied-plugin' requires 'git' permission to use api.git",
    );
    expect(() => api.git.log()).toThrow(
      "Plugin 'denied-plugin' requires 'git' permission to use api.git",
    );
    expect(onViolation).toHaveBeenCalledTimes(1);
    expect(onViolation).toHaveBeenCalledWith('denied-plugin', 'git', 'git');
    // Zero broker traffic sent on denied calls.
    expect(sent).toHaveLength(0);
  });

  it('enforces sub-permissions separately without parent satisfying child', () => {
    const ctx = createMockContext({
      pluginId: 'subperm-plugin',
      scope: 'project',
      projectId: 'proj-1',
      projectPath: '/tmp/proj-1',
    });
    const manifest = makeManifest(0.9, ['files', 'workspace', 'agent-config']);
    const onViolation = vi.fn();
    const { port } = createFakePort();
    const api = createIsolatedPluginAPI(ctx, 'project', manifest, {
      transport: new IsolatedBrokerClient(port),
      onPermissionViolation: onViolation,
    });

    expect(() => api.files.forRoot('ext')).toThrow(/requires 'files\.external' permission/);
    expect(() => api.files.watch('**/*.ts', () => {})).toThrow(/requires 'files\.watch' permission/);
    expect(() => api.workspace.forPlugin('other')).toThrow(/requires 'workspace\.cross-plugin' permission/);
    expect(() => api.workspace.forProject('proj-2')).toThrow(/requires 'workspace\.cross-project' permission/);
    expect(() => api.agentConfig.injectMcpServers({})).toThrow(/requires 'agent-config\.mcp' permission/);
    expect(() => api.agentConfig.getPermissionRules()).toThrow(/requires 'agent-config\.permissions' permission/);
  });

  it('preserves unavailableAPIProxy semantics for scope-restricted APIs', () => {
    const ctx = createMockContext({
      pluginId: 'app-only-plugin',
      scope: 'app',
      projectId: undefined,
      projectPath: undefined,
    });
    const manifest: PluginManifest = {
      ...makeManifest(0.9),
      id: 'app-only-plugin',
      scope: 'app',
    };
    const { port } = createFakePort();
    const api = createIsolatedPluginAPI(ctx, 'app', manifest, {
      transport: new IsolatedBrokerClient(port),
    });

    // Safe on property read
    expect(() => api.project.readFile).not.toThrow();
    // Throws on invocation
    expect(() => api.project.readFile('a.txt')).toThrow(
      'api.project is not available for app-scoped plugins',
    );
    expect(() => api.git.status()).toThrow(
      'api.git is not available for app-scoped plugins',
    );
  });

  it('sends broker requests without pluginId and rejects when port is revoked', async () => {
    const ctx = createMockContext({
      pluginId: 'rpc-plugin',
      scope: 'dual',
      projectId: 'proj-1',
      projectPath: '/tmp/proj-1',
    });
    const fake = createFakePort();
    const client = new IsolatedBrokerClient(fake.port);
    const api = createIsolatedPluginAPI(ctx, 'project', makeManifest(0.9), {
      transport: client,
    });

    const promise = api.storage.global.read('theme');
    expect(fake.sent).toHaveLength(1);
    const req = fake.sent[0] as PluginBrokerRequest & Record<string, unknown>;
    expect(req.v).toBe(PLUGIN_BROKER_PROTOCOL_VERSION);
    expect(req.type).toBe('request');
    expect(req.method).toBe('storage.global.read');
    expect(req.params).toEqual({ key: 'theme' });
    expect('pluginId' in req).toBe(false);

    fake.deliver({
      v: PLUGIN_BROKER_PROTOCOL_VERSION,
      type: 'response',
      id: req.id,
      ok: true,
      result: 'catppuccin',
    });
    await expect(promise).resolves.toBe('catppuccin');

    // In-flight request rejects immediately when broker revokes the port
    const pending = api.git.status();
    fake.deliver({
      v: PLUGIN_BROKER_PROTOCOL_VERSION,
      type: 'revoked',
      reason: 'disabled',
    });
    await expect(pending).rejects.toThrow(IsolatedBrokerClientError);
    await expect(api.git.status()).rejects.toThrow('Plugin port has been revoked');
    expect(client.isRevoked()).toBe(true);
    expect(client.getRevokeReason()).toBe('disabled');
  });

  it('keeps removed methods as non-broker in-frame stubs', async () => {
    const ctx = createMockContext({
      pluginId: 'removed-check',
      scope: 'dual',
      projectId: 'proj-1',
      projectPath: '/tmp/proj-1',
    });
    const fake = createFakePort();
    const api = createIsolatedPluginAPI(ctx, 'project', makeManifest(0.9), {
      transport: new IsolatedBrokerClient(fake.port),
    });

    await expect(api.mcp.contributeTools([])).rejects.toThrow(/removed in Clubhouse 1\.0/);
    await expect(api.mcp.removeTools()).rejects.toThrow(/removed in Clubhouse 1\.0/);
    await expect(api.mcp.listContributedTools()).rejects.toThrow(/removed in Clubhouse 1\.0/);
    expect(typeof api.mcp.onToolCall(async () => ({ content: [] })).dispose).toBe('function');

    await expect(api.agents.spawnCompanion()).rejects.toThrow(/removed in Clubhouse 1\.0/);
    await expect(api.agents.getCompanionStatus()).rejects.toThrow(/removed in Clubhouse 1\.0/);
    await expect(api.agents.getCompanionWorkspace()).rejects.toThrow(/removed in Clubhouse 1\.0/);

    expect(typeof api.agentConfig.registerAgentTemplate({ name: 'x', promptContent: 'y' }).dispose).toBe('function');
    expect(fake.sent).toHaveLength(0);
  });

  it('serves sync getters and reactive subscriptions from IsolatedReadModelStore', () => {
    const ctx = createMockContext({
      pluginId: 'readmodel-plugin',
      scope: 'dual',
      projectId: 'proj-1',
      projectPath: '/tmp/proj-1',
      settings: { greeting: 'hello' },
    });
    const fake = createFakePort();
    const readModel = new IsolatedReadModelStore({
      settings: { greeting: 'hello' },
      title: 'My Plugin',
      dataDir: '/data/readmodel-plugin/files/proj-1',
      workspaceRoot: '/data/readmodel-plugin/workspace',
      projects: [{ id: 'proj-1', name: 'P1', path: '/tmp/proj-1' }],
      activeProject: { id: 'proj-1', name: 'P1', path: '/tmp/proj-1' },
    });

    const api = createIsolatedPluginAPI(ctx, 'project', makeManifest(0.9), {
      transport: new IsolatedBrokerClient(fake.port),
      readModel,
    });

    expect(api.settings.get('greeting')).toBe('hello');
    expect(api.settings.getAll()).toEqual({ greeting: 'hello' });
    expect(api.window.getTitle()).toBe('My Plugin');
    expect(api.files.dataDir).toBe('/data/readmodel-plugin/files/proj-1');
    expect(api.workspace.root).toBe('/data/readmodel-plugin/workspace');
    expect(api.projects.list()).toHaveLength(1);
    expect(api.projects.getActive()?.id).toBe('proj-1');

    const changes: Array<[string, unknown]> = [];
    const sub = api.settings.onChange((k, v) => changes.push([k, v]));
    api.settings.set('greeting', 'world');
    expect(api.settings.get('greeting')).toBe('world');
    expect(changes).toEqual([['greeting', 'world']]);
    sub.dispose();

    // Type guard matches plugin-api-settings.ts throw semantics on mismatch
    const isNumber = (v: unknown): v is number => typeof v === 'number';
    expect(() => api.settings.get('greeting', isNumber)).toThrow(/stored value failed type validation/);
    expect(api.settings.get('missing', isNumber)).toBeUndefined();
  });

  it('streams broker watch events to files.watch and workspace*.watch callbacks and disposes cleanly (#4939 step 5)', () => {
    const ctx = createMockContext({
      pluginId: 'watch-plugin',
      scope: 'dual',
      projectId: 'proj-1',
      projectPath: '/tmp/proj-1',
    });
    const fake = createFakePort();
    const client = new IsolatedBrokerClient(fake.port);
    const api = createIsolatedPluginAPI(ctx, 'project', makeManifest(0.9), {
      transport: client,
    });

    const receivedFiles: unknown[] = [];
    const filesSub = api.files.watch('**/*.ts', (events) => receivedFiles.push(events));
    const startReq = fake.sent[0] as PluginBrokerRequest;
    expect(startReq.method).toBe('files.watch');
    const subId = (startReq.params as { subscriptionId: string; glob: string }).subscriptionId;
    expect((startReq.params as { glob: string }).glob).toBe('**/*.ts');

    fake.deliver({
      v: PLUGIN_BROKER_PROTOCOL_VERSION,
      type: 'event',
      channel: 'files.watch',
      subscriptionId: subId,
      payload: [{ type: 'modified', path: '/tmp/proj-1/a.ts' }],
    });
    expect(receivedFiles).toEqual([[{ type: 'modified', path: '/tmp/proj-1/a.ts' }]]);

    filesSub.dispose();
    const disposeReq = fake.sent[1] as PluginBrokerRequest;
    expect(disposeReq.method).toBe('files.watch.dispose');
    expect(disposeReq.params).toEqual({ subscriptionId: subId });

    // Events after dispose are ignored
    fake.deliver({
      v: PLUGIN_BROKER_PROTOCOL_VERSION,
      type: 'event',
      channel: 'files.watch',
      subscriptionId: subId,
      payload: [{ type: 'deleted', path: '/tmp/proj-1/a.ts' }],
    });
    expect(receivedFiles).toHaveLength(1);

    // External root FilesAPI preserves createFilesAPIForRoot restrictions
    const ext = api.files.forRoot('ext');
    expect(() => ext.dataDir).toThrow('dataDir is not available on external root FilesAPI');
    expect(() => ext.forRoot('ext')).toThrow('no nesting');
    expect(() => ext.watch('**/*', () => {})).toThrow('watch() is not available on external root FilesAPI');
  });
});
