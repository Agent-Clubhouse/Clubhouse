/**
 * Security & functional unit + integration tests for scoped storage, settings,
 * files (including `externalRoots` / `forRoot`), `files.watch`, and
 * `workspace*` through `PluginBroker` (#4939 step 5).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { app } from 'electron';
import type { FileEvent, PluginManifest, PluginPermission } from '../../shared/plugin-types';
import type { Project } from '../../shared/types';
import {
  isForbiddenBrokerMethodName,
  PLUGIN_BROKER_PROTOCOL_VERSION,
  type PluginBrokerEventMessage,
  type PluginBrokerResponse,
  type PluginBrokerRevokedEvent,
} from '../../shared/plugin-broker-protocol';
import {
  PluginBroker,
  pluginBroker,
  type BrokerMessageChannel,
  type BrokerMessagePort,
} from './plugin-broker';
import { registerPluginBrokerDataMethods, type PluginBrokerDataHandle } from './plugin-broker-data';
import * as pluginStorage from './plugin-storage';
import {
  createIsolatedPluginAPI,
  IsolatedBrokerClient,
  IsolatedReadModelStore,
  type IsolatedMessagePortLike,
} from '../../renderer/plugins/isolation/sdk-proxy';

interface TestPort extends BrokerMessagePort {
  readonly sent: unknown[];
  readonly isClosed: () => boolean;
}

function createInMemoryChannelPair(): {
  channel: BrokerMessageChannel;
  mainPort: TestPort;
  pluginPort: TestPort;
} {
  const makeSide = (getPeer: () => {
    emit: (event: string, payload?: unknown) => void;
    closed: boolean;
  }) => {
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const sent: unknown[] = [];
    let closed = false;
    const emit = (event: string, payload?: unknown) => {
      for (const fn of listeners.get(event) ?? []) fn(payload);
    };
    const port: TestPort = {
      sent,
      isClosed: () => closed,
      postMessage: (data: unknown) => {
        sent.push(data);
        if (closed) return;
        const peer = getPeer();
        if (peer.closed) return;
        queueMicrotask(() => {
          if (!peer.closed) peer.emit('message', { data });
        });
      },
      start: () => {},
      close: () => {
        if (closed) return;
        closed = true;
        emit('close');
        const peer = getPeer();
        if (!peer.closed) peer.emit('close');
      },
      on: (event: 'message' | 'close', listener: ((event: { data: unknown }) => void) | (() => void)) => {
        let set = listeners.get(event);
        if (!set) {
          set = new Set();
          listeners.set(event, set);
        }
        set.add(listener as (...args: unknown[]) => void);
        return port;
      },
      removeListener: (event: 'message' | 'close', listener: ((event: { data: unknown }) => void) | (() => void)) => {
        listeners.get(event)?.delete(listener as (...args: unknown[]) => void);
        return port;
      },
    };
    return { port, emit, get closed() { return closed; } };
  };

  const ref: { side2?: ReturnType<typeof makeSide> } = {};
  const side1 = makeSide(() => ref.side2!);
  const side2 = makeSide(() => side1);
  ref.side2 = side2;

  return {
    channel: { port1: side1.port, port2: side2.port },
    mainPort: side1.port,
    pluginPort: side2.port,
  };
}

function asBrowserMessagePort(port: BrokerMessagePort): IsolatedMessagePortLike {
  return {
    postMessage: (msg) => port.postMessage(msg),
    start: () => port.start(),
    close: () => port.close(),
    addEventListener: (_type, listener) => { port.on('message', listener); },
    removeEventListener: (_type, listener) => { port.removeListener?.('message', listener); },
  };
}

let rpcSeq = 0;

function sendRpc(
  pluginPort: BrokerMessagePort,
  method: string,
  params?: Record<string, unknown>,
  extraEnvelope?: Record<string, unknown>,
): Promise<PluginBrokerResponse> {
  const id = `rpc-${++rpcSeq}`;
  return new Promise((resolve) => {
    const onMsg = (ev: { data: unknown }) => {
      const msg = ev.data as PluginBrokerResponse | PluginBrokerRevokedEvent | PluginBrokerEventMessage;
      if (msg && typeof msg === 'object' && msg.type === 'response' && msg.id === id) {
        pluginPort.removeListener?.('message', onMsg);
        resolve(msg);
      }
    };
    pluginPort.on('message', onMsg);
    pluginPort.postMessage({
      v: PLUGIN_BROKER_PROTOCOL_VERSION,
      type: 'request',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
      ...(extraEnvelope ?? {}),
    });
  });
}

function makeManifest(
  id: string,
  permissions: PluginPermission[],
  extras: Partial<PluginManifest> = {},
): PluginManifest {
  return {
    id,
    name: `Plugin ${id}`,
    version: '1.0.0',
    engine: { api: 0.9 },
    scope: 'project',
    permissions,
    contributes: { help: {} },
    ...extras,
  };
}

describe('PluginBroker scoped data methods (#4939 step 5)', () => {
  let tmpRoot: string;
  let homeDir: string;
  let projectADir: string;
  let projectBDir: string;
  let outsideDir: string;
  let externalRootDir: string;
  let manifests: Map<string, PluginManifest>;
  let projects: Project[];
  let projectEnabledMap: Map<string, Set<string>>;
  let broker: PluginBroker;
  let dataHandle: PluginBrokerDataHandle;
  let showItemInFolderMock: ReturnType<typeof vi.fn>;
  let broadcastSettingSyncedMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'clubhouse-broker-data-'));
    homeDir = path.join(tmpRoot, 'home');
    projectADir = path.join(tmpRoot, 'project-a');
    projectBDir = path.join(tmpRoot, 'project-b');
    outsideDir = path.join(tmpRoot, 'outside-secret');
    externalRootDir = path.join(tmpRoot, 'external-docs');

    await Promise.all([
      fsp.mkdir(homeDir, { recursive: true }),
      fsp.mkdir(projectADir, { recursive: true }),
      fsp.mkdir(projectBDir, { recursive: true }),
      fsp.mkdir(outsideDir, { recursive: true }),
      fsp.mkdir(externalRootDir, { recursive: true }),
    ]);

    vi.spyOn(app, 'getPath').mockReturnValue(homeDir);

    manifests = new Map();
    projects = [
      { id: 'proj-a', name: 'Project A', path: projectADir },
      { id: 'proj-b', name: 'Project B', path: projectBDir },
    ];
    projectEnabledMap = new Map([
      ['proj-a', new Set(['plugin-a', 'plugin-b'])],
      ['proj-b', new Set(['plugin-b'])],
    ]);

    showItemInFolderMock = vi.fn();
    broadcastSettingSyncedMock = vi.fn();

    broker = new PluginBroker({
      enabled: true,
      createChannel: () => createInMemoryChannelPair().channel,
      liveness: {
        isSafeModeActive: () => false,
        isExternalPluginsEnabled: () => true,
        getManifest: (id) => manifests.get(id),
        isBuiltinPlugin: () => false,
        isPluginEnabled: (pluginId, projectId) => {
          if (!manifests.has(pluginId)) return false;
          if (projectId !== undefined) {
            return projectEnabledMap.get(projectId)?.has(pluginId) ?? false;
          }
          return true;
        },
        isPluginPendingApproval: () => false,
      },
    });

    dataHandle = registerPluginBrokerDataMethods(broker, {
      getHomeDir: () => homeDir,
      listProjects: async () => projects,
      getManifest: (id) => manifests.get(id),
      isPluginEnabledInProject: async (pluginId, projectId) =>
        projectEnabledMap.get(projectId)?.has(pluginId) ?? false,
      showItemInFolder: showItemInFolderMock as (p: string) => void,
      broadcastSettingSynced: broadcastSettingSyncedMock as (payload: {
        pluginId: string;
        scope: string;
        key: string;
        value: unknown;
      }) => void,
      watchDebounceMs: 25,
    });
  });

  afterEach(async () => {
    dataHandle.watchRegistry.stopAll();
    broker.revokeAll('manual');
    vi.restoreAllMocks();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  // ── Production dormancy & structural invariants ──────────────────────

  it('keeps production pluginBroker singleton dormant with no methods registered', () => {
    expect(pluginBroker.isEnabled()).toBe(false);
    expect(pluginBroker.listRegisteredMethods()).toEqual([]);
  });

  it('registers zero forbidden or approval-capable broker methods', () => {
    const methods = broker.listRegisteredMethods();
    expect(methods.length).toBeGreaterThan(20);
    for (const method of methods) {
      expect(isForbiddenBrokerMethodName(method)).toBe(false);
    }
  });

  // ── 1. Cross-plugin KV isolation & on-disk layout parity ─────────────

  describe('scoped storage isolation and on-disk layout', () => {
    it('prevents plugin A port from reading, writing, deleting, or listing plugin B keys even when smuggling pluginId or projectPath', async () => {
      manifests.set('plugin-a', makeManifest('plugin-a', ['storage']));
      manifests.set('plugin-b', makeManifest('plugin-b', ['storage']));

      // Seed plugin B's KV in global, project, and project-local scopes
      await pluginStorage.writeKey({ pluginId: 'plugin-b', scope: 'global', key: 'secret', value: 'b-global-secret' });
      await pluginStorage.writeKey({ pluginId: 'plugin-b', scope: 'project', key: 'secret', value: 'b-proj-secret', projectPath: projectADir });
      await pluginStorage.writeKey({ pluginId: 'plugin-b', scope: 'project-local', key: 'secret', value: 'b-local-secret', projectPath: projectADir });

      const portA = broker.mintPort({ pluginId: 'plugin-a', projectId: 'proj-a' });
      const portB = broker.mintPort({ pluginId: 'plugin-b', projectId: 'proj-a' });

      // Plugin A attempts to read B's keys by smuggling pluginId in params AND top-level envelope
      for (const scope of ['global', 'project', 'projectLocal'] as const) {
        const readRes = await sendRpc(
          portA.port,
          `storage.${scope}.read`,
          { key: 'secret', pluginId: 'plugin-b', projectPath: projectBDir },
          { pluginId: 'plugin-b' },
        );
        expect(readRes.ok).toBe(true);
        if (readRes.ok) expect(readRes.result).toBeUndefined();

        const listRes = await sendRpc(
          portA.port,
          `storage.${scope}.list`,
          { pluginId: 'plugin-b', projectPath: projectBDir },
          { pluginId: 'plugin-b' },
        );
        expect(listRes.ok).toBe(true);
        if (listRes.ok) expect(listRes.result).toEqual([]);

        // Plugin A writing 'secret' writes ONLY to plugin-a's namespace, never plugin-b's
        const writeRes = await sendRpc(
          portA.port,
          `storage.${scope}.write`,
          { key: 'secret', value: 'a-overwrite', pluginId: 'plugin-b' },
          { pluginId: 'plugin-b' },
        );
        expect(writeRes.ok).toBe(true);

        // Plugin A deleting 'secret' deletes ONLY plugin-a's key, leaving plugin-b untouched
        const delRes = await sendRpc(
          portA.port,
          `storage.${scope}.delete`,
          { key: 'secret', pluginId: 'plugin-b' },
          { pluginId: 'plugin-b' },
        );
        expect(delRes.ok).toBe(true);
      }

      // Verify plugin B's values are completely intact on disk and via port B
      const bGlobal = await sendRpc(portB.port, 'storage.global.read', { key: 'secret' });
      const bProj = await sendRpc(portB.port, 'storage.project.read', { key: 'secret' });
      const bLocal = await sendRpc(portB.port, 'storage.projectLocal.read', { key: 'secret' });
      expect(bGlobal.ok && bGlobal.result).toBe('b-global-secret');
      expect(bProj.ok && bProj.result).toBe('b-proj-secret');
      expect(bLocal.ok && bLocal.result).toBe('b-local-secret');
    });

    it('reads and writes the exact existing on-disk KV paths used by the in-realm path', async () => {
      manifests.set('plugin-a', makeManifest('plugin-a', ['storage']));
      // Pre-existing in-realm value on disk
      await pluginStorage.writeKey({ pluginId: 'plugin-a', scope: 'global', key: 'legacy-key', value: { count: 7 } });

      const portA = broker.mintPort({ pluginId: 'plugin-a', projectId: 'proj-a' });
      const readLegacy = await sendRpc(portA.port, 'storage.global.read', { key: 'legacy-key' });
      expect(readLegacy.ok && readLegacy.result).toEqual({ count: 7 });

      await sendRpc(portA.port, 'storage.global.write', { key: 'g-key', value: 'global-val' });
      await sendRpc(portA.port, 'storage.project.write', { key: 'p-key', value: 'proj-val' });
      await sendRpc(portA.port, 'storage.projectLocal.write', { key: 'pl-key', value: 'local-val' });

      expect(JSON.parse(await fsp.readFile(path.join(homeDir, '.clubhouse', 'plugin-data', 'plugin-a', 'kv', 'g-key.json'), 'utf-8'))).toBe('global-val');
      expect(JSON.parse(await fsp.readFile(path.join(projectADir, '.clubhouse', 'plugin-data', 'plugin-a', 'kv', 'p-key.json'), 'utf-8'))).toBe('proj-val');
      expect(JSON.parse(await fsp.readFile(path.join(projectADir, '.clubhouse', 'plugin-data-local', 'plugin-a', 'kv', 'pl-key.json'), 'utf-8'))).toBe('local-val');
      // Legacy key untouched
      expect(JSON.parse(await fsp.readFile(path.join(homeDir, '.clubhouse', 'plugin-data', 'plugin-a', 'kv', 'legacy-key.json'), 'utf-8'))).toEqual({ count: 7 });
    });

    it('refuses path traversal and symlink escape in storage keys and kv directory', async () => {
      manifests.set('plugin-a', makeManifest('plugin-a', ['storage']));
      const portA = broker.mintPort({ pluginId: 'plugin-a', projectId: 'proj-a' });

      for (const badKey of ['../plugin-b/kv/secret', '..\\plugin-b\\kv\\secret', '..', '.', 'sub/key', 'key\0x']) {
        const res = await sendRpc(portA.port, 'storage.global.read', { key: badKey });
        expect(res).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
      }

      // Symlink planted inside plugin-a's kv dir pointing to an outside file
      const kvDir = path.join(homeDir, '.clubhouse', 'plugin-data', 'plugin-a', 'kv');
      await fsp.mkdir(kvDir, { recursive: true });
      const outsideSecret = path.join(outsideDir, 'stolen.json');
      await fsp.writeFile(outsideSecret, JSON.stringify('top-secret'), 'utf-8');
      await fsp.symlink(outsideSecret, path.join(kvDir, 'escaped.json'));

      const readEscaped = await sendRpc(portA.port, 'storage.global.read', { key: 'escaped' });
      expect(readEscaped).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });

      // Dangling symlink pointing outside kv dir must refuse writes without creating outside file
      const danglingTarget = path.join(outsideDir, 'dangling-write.json');
      await fsp.symlink(danglingTarget, path.join(kvDir, 'dangling.json'));
      const writeDangling = await sendRpc(portA.port, 'storage.global.write', { key: 'dangling', value: 'pwn' });
      expect(writeDangling).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
      expect(fs.existsSync(danglingTarget)).toBe(false);
    });
  });

  // ── 2. Reserved namespaces unreachable from any port ─────────────────

  describe('reserved namespaces (_system, _agentconfig:)', () => {
    it('makes _system and _agentconfig: unreachable via port minting, storage, settings, and cross-plugin workspace', async () => {
      await pluginStorage.writeKey({ pluginId: '_system', scope: 'global', key: 'app-enabled', value: ['plugin-a'] });
      await pluginStorage.writeKey({ pluginId: '_agentconfig:plugin-b', scope: 'project', key: 'injected-skills', value: ['s1'], projectPath: projectADir });

      for (const reserved of ['_system', '_agentconfig:plugin-a', '_agentconfig:plugin-b', '_agentconfig', '_private']) {
        manifests.set(reserved, makeManifest(reserved, ['storage', 'files', 'workspace', 'workspace.shared']));
        expect(() => broker.mintPort({ pluginId: reserved })).toThrow();
      }

      manifests.set('plugin-a', makeManifest('plugin-a', ['storage', 'files', 'workspace', 'workspace.cross-plugin']));
      const portA = broker.mintPort({ pluginId: 'plugin-a', projectId: 'proj-a' });

      // Cannot reach _system or _agentconfig via storage smuggling
      const sysRead = await sendRpc(
        portA.port,
        'storage.global.read',
        { key: 'app-enabled', pluginId: '_system' },
        { pluginId: '_system' },
      );
      expect(sysRead.ok && sysRead.result).toBeUndefined();

      const acRead = await sendRpc(
        portA.port,
        'storage.project.read',
        { key: 'injected-skills', pluginId: '_agentconfig:plugin-b' },
        { pluginId: '_agentconfig:plugin-b' },
      );
      expect(acRead.ok && acRead.result).toBeUndefined();

      // Cannot reach _system or _agentconfig via workspace.forPlugin even if a stale manifest exists
      for (const reserved of ['_system', '_agentconfig:plugin-b', '_agentconfig']) {
        const wsRes = await sendRpc(portA.port, 'workspace.forPlugin.readFile', {
          targetPluginId: reserved,
          relativePath: 'any.txt',
        });
        expect(wsRes).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
      }
    });
  });

  // ── 3. Settings (`settings.set`) ─────────────────────────────────────

  describe('settings.set', () => {
    it('persists settings strictly under port pluginId and refuses overwriting externalRoots settingKeys', async () => {
      manifests.set('plugin-a', makeManifest('plugin-a', ['files', 'files.external'], {
        externalRoots: [{ settingKey: 'docsPath', root: 'docs' }],
      }));
      const portA = broker.mintPort({ pluginId: 'plugin-a', projectId: 'proj-a' });

      // Ordinary setting succeeds, persists to _system KV, and broadcasts sync event
      const okRes = await sendRpc(portA.port, 'settings.set', { key: 'theme', value: 'compact', pluginId: 'plugin-b' });
      expect(okRes.ok).toBe(true);
      const saved = await pluginStorage.readKey({
        pluginId: '_system',
        scope: 'global',
        key: 'settings-proj-a-plugin-a',
      });
      expect(saved).toEqual({ theme: 'compact' });
      expect(broadcastSettingSyncedMock).toHaveBeenCalledWith({
        pluginId: 'plugin-a',
        scope: 'proj-a',
        key: 'theme',
        value: 'compact',
      });

      // Attempting to overwrite an externalRoots settingKey is refused
      const escalateRes = await sendRpc(portA.port, 'settings.set', { key: 'docsPath', value: outsideDir });
      expect(escalateRes).toMatchObject({ ok: false, error: { code: 'permission_denied' } });

      // Prototype-pollution keys are refused
      const protoRes = await sendRpc(portA.port, 'settings.set', { key: '__proto__', value: {} });
      expect(protoRes).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    });
  });

  // ── 4. Files, dataDir, traversal/symlink refusal & externalRoots ─────

  describe('files and externalRoots', () => {
    it('confines files.* to bound project root and own dataDir, blocking plugin B dataDir, traversal, and symlink escape', async () => {
      manifests.set('plugin-a', makeManifest('plugin-a', ['files']));
      manifests.set('plugin-b', makeManifest('plugin-b', ['files']));

      await fsp.writeFile(path.join(projectADir, 'hello.txt'), 'from-proj-a', 'utf-8');
      await fsp.writeFile(path.join(outsideDir, 'secret.txt'), 'outside-secret', 'utf-8');

      const dataDirA = path.join(homeDir, '.clubhouse', 'plugin-data', 'plugin-a', 'files', 'proj-a');
      const dataDirB = path.join(homeDir, '.clubhouse', 'plugin-data', 'plugin-b', 'files', 'proj-a');
      await fsp.mkdir(dataDirA, { recursive: true });
      await fsp.mkdir(dataDirB, { recursive: true });
      await fsp.writeFile(path.join(dataDirA, 'own.txt'), 'own-data', 'utf-8');
      await fsp.writeFile(path.join(dataDirB, 'private.txt'), 'b-private-data', 'utf-8');

      // Plant symlinks inside projectADir pointing outside
      await fsp.symlink(path.join(outsideDir, 'secret.txt'), path.join(projectADir, 'link-out.txt'));
      await fsp.symlink(path.join(outsideDir, 'new-pwn.txt'), path.join(projectADir, 'dangling-out.txt'));
      await fsp.symlink(outsideDir, path.join(projectADir, 'dir-out'));

      const portA = broker.mintPort({ pluginId: 'plugin-a', projectId: 'proj-a' });

      // Own project file and own dataDir file work
      expect((await sendRpc(portA.port, 'files.readFile', { relativePath: 'hello.txt' }))).toMatchObject({ ok: true, result: 'from-proj-a' });
      expect((await sendRpc(portA.port, 'files.readFile', { relativePath: path.join(dataDirA, 'own.txt') }))).toMatchObject({ ok: true, result: 'own-data' });

      // Plugin B's dataDir is refused
      const readB = await sendRpc(portA.port, 'files.readFile', { relativePath: path.join(dataDirB, 'private.txt') });
      expect(readB).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });

      // Traversal & absolute escapes are refused
      for (const badPath of ['../outside-secret/secret.txt', '..\\outside-secret\\secret.txt', path.join(outsideDir, 'secret.txt'), path.join(projectBDir, 'x.txt')]) {
        const r = await sendRpc(portA.port, 'files.readFile', { relativePath: badPath });
        expect(r).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
      }

      // Symlink escapes (existing file, dangling file write, directory symlink) are refused
      expect(await sendRpc(portA.port, 'files.readFile', { relativePath: 'link-out.txt' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
      expect(await sendRpc(portA.port, 'files.writeFile', { relativePath: 'dangling-out.txt', content: 'x' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
      expect(fs.existsSync(path.join(outsideDir, 'new-pwn.txt'))).toBe(false);
      expect(await sendRpc(portA.port, 'files.readFile', { relativePath: 'dir-out/secret.txt' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
      expect(await sendRpc(portA.port, 'files.delete', { relativePath: 'dir-out/secret.txt' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
      expect(fs.existsSync(path.join(outsideDir, 'secret.txt'))).toBe(true);

      // Deleting the root itself is refused
      expect(await sendRpc(portA.port, 'files.delete', { relativePath: '.' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });

      // Deleting the symlink itself removes the link without removing the outside target (#3177)
      expect(await sendRpc(portA.port, 'files.delete', { relativePath: 'link-out.txt' })).toMatchObject({ ok: true });
      expect(fs.existsSync(path.join(outsideDir, 'secret.txt'))).toBe(true);
    });

    it('enforces files.external AND its parent files permission for external roots per PERMISSION_HIERARCHY', async () => {
      await fsp.writeFile(path.join(externalRootDir, 'guide.md'), '# Guide', 'utf-8');
      await fsp.writeFile(path.join(outsideDir, 'secret.txt'), 'nope', 'utf-8');
      await fsp.symlink(path.join(outsideDir, 'secret.txt'), path.join(externalRootDir, 'escape.txt'));

      // Configure external root in trusted _system KV settings for three plugins
      for (const pid of ['only-files', 'only-external', 'both-perms']) {
        projectEnabledMap.get('proj-a')!.add(pid);
        await pluginStorage.writeKey({
          pluginId: '_system',
          scope: 'global',
          key: `settings-proj-a-${pid}`,
          value: { docsPath: externalRootDir },
        });
      }

      // 1. Only parent `files` (no `files.external`): parent MUST NOT satisfy child
      manifests.set('only-files', makeManifest('only-files', ['files'], {
        externalRoots: [{ settingKey: 'docsPath', root: 'docs' }],
      }));
      const pOnlyFiles = broker.mintPort({ pluginId: 'only-files', projectId: 'proj-a' });
      const res1 = await sendRpc(pOnlyFiles.port, 'files.readFile', { root: 'docs', relativePath: 'guide.md' });
      expect(res1).toMatchObject({ ok: false, error: { code: 'permission_denied' } });

      // 2. Only child `files.external` (no parent `files`): MUST also be refused per hierarchy
      manifests.set('only-external', makeManifest('only-external', ['files.external'], {
        externalRoots: [{ settingKey: 'docsPath', root: 'docs' }],
      }));
      const pOnlyExt = broker.mintPort({ pluginId: 'only-external', projectId: 'proj-a' });
      const res2 = await sendRpc(pOnlyExt.port, 'files.readFile', { root: 'docs', relativePath: 'guide.md' });
      expect(res2).toMatchObject({ ok: false, error: { code: 'permission_denied' } });

      // 3. Both `files` and `files.external`: declared root works, undeclared/traversal/symlink refused
      manifests.set('both-perms', makeManifest('both-perms', ['files', 'files.external'], {
        externalRoots: [{ settingKey: 'docsPath', root: 'docs' }],
      }));
      const pBoth = broker.mintPort({ pluginId: 'both-perms', projectId: 'proj-a' });

      const okRead = await sendRpc(pBoth.port, 'files.readFile', { root: 'docs', relativePath: 'guide.md' });
      expect(okRead).toMatchObject({ ok: true, result: '# Guide' });

      const undeclared = await sendRpc(pBoth.port, 'files.readFile', { root: 'other', relativePath: 'guide.md' });
      expect(undeclared).toMatchObject({ ok: false, error: { code: 'permission_denied' } });

      const trav = await sendRpc(pBoth.port, 'files.readFile', { root: 'docs', relativePath: '../outside-secret/secret.txt' });
      expect(trav).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });

      const sym = await sendRpc(pBoth.port, 'files.readFile', { root: 'docs', relativePath: 'escape.txt' });
      expect(sym).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
    });
  });

  // ── 5. Workspace, cross-plugin read-only & cross-project consent ─────

  describe('workspace, workspace.forPlugin, and workspace.forProject', () => {
    it('isolates own workspace and enforces read-only bilateral consent for workspace.forPlugin', async () => {
      manifests.set('plugin-a', makeManifest('plugin-a', ['workspace', 'workspace.cross-plugin']));
      manifests.set('plugin-b', makeManifest('plugin-b', ['workspace', 'workspace.shared']));
      manifests.set('plugin-c', makeManifest('plugin-c', ['workspace'])); // NOT shared

      const wsB = path.join(homeDir, '.clubhouse', 'plugin-data', 'plugin-b', 'workspace');
      const wsC = path.join(homeDir, '.clubhouse', 'plugin-data', 'plugin-c', 'workspace');
      await fsp.mkdir(wsB, { recursive: true });
      await fsp.mkdir(wsC, { recursive: true });
      await fsp.writeFile(path.join(wsB, 'shared.txt'), 'hello-from-b', 'utf-8');
      await fsp.writeFile(path.join(wsC, 'private.txt'), 'secret-c', 'utf-8');

      const portA = broker.mintPort({ pluginId: 'plugin-a', projectId: 'proj-a' });

      // Own workspace write + read + list + exists
      expect(await sendRpc(portA.port, 'workspace.writeFile', { relativePath: 'mine.txt', content: 'hello-a' })).toMatchObject({ ok: true });
      expect(await sendRpc(portA.port, 'workspace.readFile', { relativePath: 'mine.txt' })).toMatchObject({ ok: true, result: 'hello-a' });
      expect(await sendRpc(portA.port, 'workspace.exists', { relativePath: 'mine.txt' })).toMatchObject({ ok: true, result: true });
      expect(await sendRpc(portA.port, 'workspace.exists', { relativePath: 'missing.txt' })).toMatchObject({ ok: true, result: false });
      expect(await sendRpc(portA.port, 'workspace.exists', { relativePath: '../plugin-b/workspace/shared.txt' })).toMatchObject({
        ok: false,
        error: { code: 'namespace_violation' },
      });

      // Cross-plugin read on plugin-b (has workspace.shared) succeeds
      expect(await sendRpc(portA.port, 'workspace.forPlugin.readFile', {
        targetPluginId: 'plugin-b',
        relativePath: 'shared.txt',
      })).toMatchObject({ ok: true, result: 'hello-from-b' });

      // Cross-plugin write/delete/mkdir do not exist on broker (strictly read-only)
      for (const writeMethod of ['workspace.forPlugin.writeFile', 'workspace.forPlugin.delete', 'workspace.forPlugin.mkdir']) {
        const res = await sendRpc(portA.port, writeMethod, {
          targetPluginId: 'plugin-b',
          relativePath: 'shared.txt',
          content: 'tamper',
        });
        expect(res).toMatchObject({ ok: false, error: { code: 'unknown_method' } });
      }

      // Cross-plugin read on plugin-c (missing workspace.shared) is refused
      expect(await sendRpc(portA.port, 'workspace.forPlugin.readFile', {
        targetPluginId: 'plugin-c',
        relativePath: 'private.txt',
      })).toMatchObject({ ok: false, error: { code: 'permission_denied' } });
    });

    it('enforces workspace.cross-project permission and bilateral target-project enablement', async () => {
      manifests.set('plugin-a', makeManifest('plugin-a', ['workspace', 'workspace.cross-project']));
      const portA = broker.mintPort({ pluginId: 'plugin-a', projectId: 'proj-a' });

      // plugin-a is NOT enabled in proj-b -> refused
      expect(await sendRpc(portA.port, 'workspace.forProject.writeFile', {
        targetProjectId: 'proj-b',
        relativePath: 'note.txt',
        content: 'blocked',
      })).toMatchObject({ ok: false, error: { code: 'permission_denied' } });

      // Enable plugin-a in proj-b -> succeeds and isolates to proj-b/.clubhouse/plugin-data/plugin-a
      projectEnabledMap.get('proj-b')!.add('plugin-a');
      expect(await sendRpc(portA.port, 'workspace.forProject.writeFile', {
        targetProjectId: 'proj-b',
        relativePath: 'note.txt',
        content: 'allowed',
      })).toMatchObject({ ok: true });
      expect(await sendRpc(portA.port, 'workspace.forProject.readFile', {
        targetProjectId: 'proj-b',
        relativePath: 'note.txt',
      })).toMatchObject({ ok: true, result: 'allowed' });

      // Traversal out of plugin-a's project-data subdir into plugin-b's subdir is refused
      expect(await sendRpc(portA.port, 'workspace.forProject.readFile', {
        targetProjectId: 'proj-b',
        relativePath: '../plugin-b/secret.txt',
      })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
    });
  });

  // ── 6. Scoped file watching + automatic cleanup on port revocation ───

  describe('files.watch and workspace.watch', () => {
    it('streams scoped file events over the port, refuses traversal globs, and closes watchers on port revocation', async () => {
      manifests.set('plugin-a', makeManifest('plugin-a', ['files', 'files.watch', 'workspace', 'workspace.watch']));
      const portA = broker.mintPort({ pluginId: 'plugin-a', projectId: 'proj-a' });

      // Traversal glob is refused
      const badGlob = await sendRpc(portA.port, 'files.watch', {
        subscriptionId: 'sub-bad',
        glob: '../outside-secret/**/*',
      });
      expect(badGlob).toMatchObject({ ok: false, error: { code: 'invalid_request' } });

      // Symlinked subdirectory glob is refused
      await fsp.symlink(outsideDir, path.join(projectADir, 'sym-watch'));
      const symGlob = await sendRpc(portA.port, 'files.watch', {
        subscriptionId: 'sub-sym',
        glob: 'sym-watch/**/*',
      });
      expect(symGlob).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });

      // Valid watch delivers events over the port
      const receivedEvents: PluginBrokerEventMessage[] = [];
      portA.port.on('message', (ev) => {
        const msg = ev.data as PluginBrokerEventMessage;
        if (msg && typeof msg === 'object' && msg.type === 'event') {
          receivedEvents.push(msg);
        }
      });

      const startRes = await sendRpc(portA.port, 'files.watch', {
        subscriptionId: 'sub-1',
        glob: '*.txt',
      });
      expect(startRes).toMatchObject({ ok: true });
      expect(dataHandle.watchRegistry.getActiveCount()).toBe(1);

      await fsp.writeFile(path.join(projectADir, 'watched.txt'), 'updated', 'utf-8');
      await vi.waitFor(() => {
        expect(receivedEvents.length).toBeGreaterThanOrEqual(1);
      }, { timeout: 2000 });
      expect(receivedEvents[0].channel).toBe('files.watch');
      expect(receivedEvents[0].subscriptionId).toBe('sub-1');
      const payload = receivedEvents[0].payload as FileEvent[];
      expect(payload.some((e) => path.basename(e.path) === 'watched.txt')).toBe(true);

      // Revoking the port automatically closes all watchers opened by this activation
      portA.revoke('disabled');
      expect(dataHandle.watchRegistry.getActiveCount()).toBe(0);
    });
  });

  // ── 7. Full SDK proxy <-> PluginBroker integration round-trip ────────

  describe('createIsolatedPluginAPI <-> PluginBroker integration', () => {
    it('wires storage, settings, files, externalRoots, and workspace through the broker port without sending pluginId', async () => {
      const manifest = makeManifest('plugin-a', [
        'storage',
        'files',
        'files.external',
        'workspace',
        'workspace.cross-plugin',
      ], {
        externalRoots: [{ settingKey: 'docsPath', root: 'docs' }],
      });
      manifests.set('plugin-a', manifest);
      manifests.set('plugin-b', makeManifest('plugin-b', ['workspace', 'workspace.shared']));

      await fsp.writeFile(path.join(projectADir, 'readme.md'), 'project-readme', 'utf-8');
      await fsp.writeFile(path.join(externalRootDir, 'ext.md'), 'external-doc', 'utf-8');
      const wsB = path.join(homeDir, '.clubhouse', 'plugin-data', 'plugin-b', 'workspace');
      await fsp.mkdir(wsB, { recursive: true });
      await fsp.writeFile(path.join(wsB, 'info.txt'), 'from-b', 'utf-8');
      await pluginStorage.writeKey({
        pluginId: '_system',
        scope: 'global',
        key: 'settings-proj-a-plugin-a',
        value: { docsPath: externalRootDir },
      });

      const minted = broker.mintPort({ pluginId: 'plugin-a', projectId: 'proj-a' });
      const client = new IsolatedBrokerClient(asBrowserMessagePort(minted.port));
      const readModel = new IsolatedReadModelStore({
        settings: { docsPath: externalRootDir },
        dataDir: path.join(homeDir, '.clubhouse', 'plugin-data', 'plugin-a', 'files', 'proj-a'),
        workspaceRoot: path.join(homeDir, '.clubhouse', 'plugin-data', 'plugin-a', 'workspace'),
      });
      const api = createIsolatedPluginAPI(
        {
          pluginId: 'plugin-a',
          pluginPath: '/plugins/plugin-a',
          scope: 'project',
          projectId: 'proj-a',
          projectPath: projectADir,
          subscriptions: [],
          settings: { docsPath: externalRootDir },
        },
        'project',
        manifest,
        { transport: client, readModel },
      );

      // Storage round-trip
      await api.storage.global.write('greeting', 'hello');
      expect(await api.storage.global.read('greeting')).toBe('hello');
      expect(await api.storage.global.list()).toEqual(['greeting']);
      await api.storage.global.delete('greeting');
      expect(await api.storage.global.read('greeting')).toBeUndefined();

      // Files + external root round-trip
      expect(await api.files.readFile('readme.md')).toBe('project-readme');
      await api.files.writeFile('written.txt', 'via-broker');
      expect(await fsp.readFile(path.join(projectADir, 'written.txt'), 'utf-8')).toBe('via-broker');
      const extApi = api.files.forRoot('docs');
      expect(await extApi.readFile('ext.md')).toBe('external-doc');

      // Workspace + read-only cross-plugin round-trip
      await api.workspace.writeFile('state.json', '{"ok":true}');
      expect(await api.workspace.readFile('state.json')).toBe('{"ok":true}');
      expect(await api.workspace.forPlugin('plugin-b').readFile('info.txt')).toBe('from-b');

      // Settings write persists through main
      api.settings.set('density', 'compact');
      await vi.waitFor(async () => {
        const persisted = await pluginStorage.readKey({
          pluginId: '_system',
          scope: 'global',
          key: 'settings-proj-a-plugin-a',
        }) as Record<string, unknown>;
        expect(persisted?.density).toBe('compact');
      });

      client.close();
    });
  });
});
