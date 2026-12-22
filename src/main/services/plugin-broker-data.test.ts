/**
 * Security & functional unit + integration tests for scoped storage, settings,
 * files (including `externalRoots` / `forRoot`), `files.watch`, and
 * `workspace*` through `PluginBroker` (#4939 step 5).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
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

/**
 * Windows-safe symlink creator: returns `false` if the host OS does not permit
 * unprivileged symlink creation (EPERM/EACCES), allowing real-FS symlink checks
 * to skip cleanly while mock-based canonical-root tests always run everywhere.
 */
async function trySymlink(
  target: string,
  linkPath: string,
  type?: 'file' | 'dir' | 'junction',
): Promise<boolean> {
  try {
    await fsp.symlink(target, linkPath, type);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EPERM' || code === 'EACCES') {
      return false;
    }
    throw err;
  }
}

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface FakeFSWatcher extends EventEmitter {
  close: ReturnType<typeof vi.fn>;
  ref: () => FakeFSWatcher;
  unref: () => FakeFSWatcher;
}

function createFakeFSWatcher(): FakeFSWatcher {
  const emitter = new EventEmitter() as FakeFSWatcher;
  emitter.close = vi.fn();
  emitter.ref = () => emitter;
  emitter.unref = () => emitter;
  return emitter;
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
      if (await trySymlink(outsideSecret, path.join(kvDir, 'escaped.json'), 'file')) {
        const readEscaped = await sendRpc(portA.port, 'storage.global.read', { key: 'escaped' });
        expect(readEscaped).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
      }

      // Dangling symlink pointing outside kv dir must refuse writes without creating outside file
      const danglingTarget = path.join(outsideDir, 'dangling-write.json');
      if (await trySymlink(danglingTarget, path.join(kvDir, 'dangling.json'), 'file')) {
        const writeDangling = await sendRpc(portA.port, 'storage.global.write', { key: 'dangling', value: 'pwn' });
        expect(writeDangling).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
        expect(fs.existsSync(danglingTarget)).toBe(false);
      }
    });
  });

  // ── 2. Reserved namespaces unreachable from any port ─────────────────

  describe('reserved namespaces (_system, _agentconfig:)', () => {
    it('makes _system and _agentconfig: unreachable via port minting, storage, settings, and cross-plugin workspace', async () => {
      // Seed real _system KV on disk (valid path on all OSes). Do NOT create
      // `_agentconfig:plugin-b` on disk because `:` is invalid in Windows paths;
      // assert via spies that neither broker storage nor workspace ever touches
      // a reserved namespace path.
      await pluginStorage.writeKey({ pluginId: '_system', scope: 'global', key: 'app-enabled', value: ['plugin-a'] });

      for (const reserved of ['_system', '_agentconfig:plugin-a', '_agentconfig:plugin-b', '_agentconfig', '_private']) {
        manifests.set(reserved, makeManifest(reserved, ['storage', 'files', 'workspace', 'workspace.shared']));
        expect(() => broker.mintPort({ pluginId: reserved })).toThrow();
      }

      const resolveRealPathSpy = vi.fn(async (p: string) => path.resolve(p));
      const guardedBroker = new PluginBroker({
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
      const guardedHandle = registerPluginBrokerDataMethods(guardedBroker, {
        getHomeDir: () => homeDir,
        listProjects: async () => projects,
        getManifest: (id) => manifests.get(id),
        isPluginEnabledInProject: async (pluginId, projectId) =>
          projectEnabledMap.get(projectId)?.has(pluginId) ?? false,
        resolveRealPath: resolveRealPathSpy,
      });

      const readKeySpy = vi.spyOn(pluginStorage, 'readKey');

      try {
        manifests.set('plugin-a', makeManifest('plugin-a', ['storage', 'files', 'workspace', 'workspace.cross-plugin']));
        const portA = guardedBroker.mintPort({ pluginId: 'plugin-a', projectId: 'proj-a' });

        // Cannot reach _system or _agentconfig via storage smuggling — main always
        // ignores request/envelope pluginId and scopes strictly to port pluginId.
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

        // Confirm pluginStorage.readKey was only ever called for plugin-a, never a reserved namespace
        expect(readKeySpy).toHaveBeenCalled();
        for (const [req] of readKeySpy.mock.calls) {
          expect(req.pluginId).toBe('plugin-a');
        }

        // Cannot reach _system or _agentconfig via workspace.forPlugin even if a stale manifest exists,
        // and refusal must occur BEFORE any filesystem resolution.
        resolveRealPathSpy.mockClear();
        for (const reserved of ['_system', '_agentconfig:plugin-b', '_agentconfig']) {
          const wsRes = await sendRpc(portA.port, 'workspace.forPlugin.readFile', {
            targetPluginId: reserved,
            relativePath: 'any.txt',
          });
          expect(wsRes).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
        }
        expect(resolveRealPathSpy).not.toHaveBeenCalled();
      } finally {
        readKeySpy.mockRestore();
        guardedHandle.watchRegistry.stopAll();
        guardedBroker.revokeAll('manual');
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

      // Plant symlinks inside projectADir pointing outside (Windows-safe)
      const hasFileLink = await trySymlink(path.join(outsideDir, 'secret.txt'), path.join(projectADir, 'link-out.txt'), 'file');
      const hasDanglingLink = await trySymlink(path.join(outsideDir, 'new-pwn.txt'), path.join(projectADir, 'dangling-out.txt'), 'file');
      const hasDirLink = await trySymlink(outsideDir, path.join(projectADir, 'dir-out'), 'dir');

      const portA = broker.mintPort({ pluginId: 'plugin-a', projectId: 'proj-a' });

      // Own project file and own dataDir file work
      expect((await sendRpc(portA.port, 'files.readFile', { relativePath: 'hello.txt' }))).toMatchObject({ ok: true, result: 'from-proj-a' });
      expect((await sendRpc(portA.port, 'files.readFile', { relativePath: path.join(dataDirA, 'own.txt') }))).toMatchObject({ ok: true, result: 'own-data' });

      // Plugin B's dataDir is refused
      const readB = await sendRpc(portA.port, 'files.readFile', { relativePath: path.join(dataDirB, 'private.txt') });
      expect(readB).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });

      // Traversal, absolute escapes & Windows drive-relative prefixes are refused
      for (const badPath of ['../outside-secret/secret.txt', '..\\outside-secret\\secret.txt', 'C:secret.txt', 'd:sub\\file.txt', path.join(outsideDir, 'secret.txt'), path.join(projectBDir, 'x.txt')]) {
        const r = await sendRpc(portA.port, 'files.readFile', { relativePath: badPath });
        expect(r).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
      }

      // Symlink escapes (existing file, dangling file write, directory symlink) are refused
      if (hasFileLink) {
        expect(await sendRpc(portA.port, 'files.readFile', { relativePath: 'link-out.txt' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
      }
      if (hasDanglingLink) {
        expect(await sendRpc(portA.port, 'files.writeFile', { relativePath: 'dangling-out.txt', content: 'x' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
        expect(fs.existsSync(path.join(outsideDir, 'new-pwn.txt'))).toBe(false);
      }
      if (hasDirLink) {
        expect(await sendRpc(portA.port, 'files.readFile', { relativePath: 'dir-out/secret.txt' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
        expect(await sendRpc(portA.port, 'files.delete', { relativePath: 'dir-out/secret.txt' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
        expect(fs.existsSync(path.join(outsideDir, 'secret.txt'))).toBe(true);
      }

      // Deleting the root itself is refused
      expect(await sendRpc(portA.port, 'files.delete', { relativePath: '.' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });

      // Deleting the symlink itself removes the link without removing the outside target (#3177)
      if (hasFileLink) {
        expect(await sendRpc(portA.port, 'files.delete', { relativePath: 'link-out.txt' })).toMatchObject({ ok: true });
        expect(fs.existsSync(path.join(outsideDir, 'secret.txt'))).toBe(true);
      }
    });

    it('enforces files.external AND its parent files permission for external roots per PERMISSION_HIERARCHY', async () => {
      await fsp.writeFile(path.join(externalRootDir, 'guide.md'), '# Guide', 'utf-8');
      await fsp.writeFile(path.join(outsideDir, 'secret.txt'), 'nope', 'utf-8');
      const hasExtSymlink = await trySymlink(path.join(outsideDir, 'secret.txt'), path.join(externalRootDir, 'escape.txt'), 'file');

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

      if (hasExtSymlink) {
        const sym = await sendRpc(pBoth.port, 'files.readFile', { root: 'docs', relativePath: 'escape.txt' });
        expect(sym).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
      }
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

      // Traversal and Windows drive-relative globs are refused
      for (const glob of ['../outside-secret/**/*', 'C:*.txt', 'D:sub/**/*']) {
        const badGlob = await sendRpc(portA.port, 'files.watch', {
          subscriptionId: 'sub-bad',
          glob,
        });
        expect(badGlob).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
      }

      // Symlinked subdirectory glob is refused (Windows-safe)
      if (await trySymlink(outsideDir, path.join(projectADir, 'sym-watch'), 'dir')) {
        const symGlob = await sendRpc(portA.port, 'files.watch', {
          subscriptionId: 'sub-sym',
          glob: 'sym-watch/**/*',
        });
        expect(symGlob).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
      }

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

  describe('every method, on each set of files it is offered for', () => {
    const REFUSED = { ok: false, error: { code: 'namespace_violation' } };
    const INVALID = { ok: false, error: { code: 'invalid_request' } };
    const DENIED = { ok: false, error: { code: 'permission_denied' } };
    const EVERYTHING: PluginPermission[] = ['files', 'files.external', 'files.watch', 'storage', 'workspace', 'workspace.watch', 'workspace.cross-plugin', 'workspace.cross-project'];
    /** What each set of files needs (beyond `watch`), how a call names it, and the operations it offers. */
    const SETS = {
      files: { needs: ['files'], watch: 'files.watch', at: {}, operations: ['readTree', 'readFile', 'readBinary', 'writeFile', 'stat', 'rename', 'copy', 'mkdir', 'delete', 'showInFolder', 'search'] },
      workspace: { needs: ['workspace'], watch: 'workspace.watch', at: {}, operations: ['readFile', 'writeFile', 'mkdir', 'delete', 'stat', 'exists', 'listDir', 'readTree'] },
      'workspace.forPlugin': { needs: ['workspace.cross-plugin'], watch: 'workspace.watch', at: { targetPluginId: 'plugin-b' }, operations: ['readFile', 'stat', 'exists', 'listDir'] },
      'workspace.forProject': { needs: ['workspace.cross-project'], watch: 'workspace.watch', at: { targetProjectId: 'proj-b' }, operations: ['readFile', 'writeFile', 'exists', 'listDir'] },
    } as const;
    type SetName = keyof typeof SETS;
    const setNames = Object.keys(SETS) as SetName[];
    const operations = setNames.flatMap((set) => SETS[set].operations.map((operation) => [set, operation] as const));

    let folders: Record<SetName, string>;
    let port: BrokerMessagePort;
    const call = (method: string, params: Record<string, unknown> = {}) => sendRpc(port, method, params);
    /** Call an operation with `file` as each path it takes. */
    const on = (set: SetName, operation: string, file: string, more: Record<string, unknown> = {}) =>
      call(`${set}.${operation}`, { ...SETS[set].at, relativePath: file, oldPath: file, newPath: 'moved.txt', sourcePath: file, destPath: 'copied.txt', content: 'new', query: 'note', ...more });
    const mint = (permissions: PluginPermission[]) => {
      manifests.set('plugin-a', makeManifest('plugin-a', permissions, { externalRoots: [{ settingKey: 'docsPath', root: 'docs' }] }));
      port = broker.mintPort({ pluginId: 'plugin-a', projectId: 'proj-a' }).port;
    };

    beforeEach(async () => {
      projectEnabledMap.get('proj-b')!.add('plugin-a');
      manifests.set('plugin-b', makeManifest('plugin-b', ['workspace', 'workspace.shared']));
      mint(EVERYTHING);
      const data = path.join(homeDir, '.clubhouse', 'plugin-data');
      folders = {
        files: projectADir,
        workspace: path.join(data, 'plugin-a', 'workspace'),
        'workspace.forPlugin': path.join(data, 'plugin-b', 'workspace'),
        'workspace.forProject': path.join(projectBDir, '.clubhouse', 'plugin-data', 'plugin-a'),
      };
      await fsp.writeFile(path.join(outsideDir, 'secret.txt'), 'secret');
      for (const folder of Object.values(folders)) {
        await fsp.mkdir(path.join(folder, 'sub', 'deep'), { recursive: true });
        await fsp.writeFile(path.join(folder, 'note.txt'), 'a note');
        await fsp.writeFile(path.join(folder, '.hidden'), '');
      }
    });

    it('offers exactly these methods', () => {
      const files = setNames.flatMap((set) => [...SETS[set].operations, 'watch', 'watch.dispose'].map((operation) => `${set}.${operation}`));
      const storage = ['project', 'projectLocal', 'global'].flatMap((scope) => ['read', 'write', 'delete', 'list'].map((operation) => `storage.${scope}.${operation}`));
      expect([...broker.listRegisteredMethods()].sort()).toEqual([...files, ...storage, 'settings.set'].sort());
    });

    it.each(operations)('%s.%s needs its permission, and no other', async (set, operation) => {
      const needs: PluginPermission[] = [...SETS[set].needs];
      mint(EVERYTHING.filter((permission) => !needs.includes(permission)));
      expect(await on(set, operation, 'note.txt')).toMatchObject(DENIED);
      mint([...needs, ...(set === 'files' ? [] : ['workspace' as const])]);
      expect(await on(set, operation, operation === 'mkdir' ? 'made' : /Tree|Dir$/.test(operation) ? 'sub' : 'note.txt')).toMatchObject({ ok: true });
    });

    it.each(setNames.flatMap((set) => [[set, 'watch'], [set, 'watch.dispose']] as const))('%s.%s needs the watch permission as well', async (set, operation) => {
      const params = { ...SETS[set].at, subscriptionId: 's1', glob: '**/*' };
      for (const missing of new Set<PluginPermission>([SETS[set].watch, ...(set === 'files' ? [] : SETS[set].needs)])) {
        mint(EVERYTHING.filter((permission) => permission !== missing));
        expect(await call(`${set}.${operation}`, params)).toMatchObject(DENIED);
      }
      mint(EVERYTHING);
      expect(await call(`${set}.${operation}`, params)).toMatchObject({ ok: true });
    });

    it.each(operations.filter(([, operation]) => operation !== 'search'))('%s.%s stays inside its own files', async (set, operation) => {
      const linked = await trySymlink(outsideDir, path.join(folders[set], 'way-out'), 'dir');
      for (const file of ['../note.txt', path.join(outsideDir, 'secret.txt'), ...(linked ? ['way-out/secret.txt'] : [])]) {
        expect(await on(set, operation, file)).toMatchObject(REFUSED);
        if (operation === 'rename') expect(await on(set, operation, 'note.txt', { newPath: file })).toMatchObject(REFUSED);
        if (operation === 'copy') expect(await on(set, operation, 'note.txt', { destPath: file })).toMatchObject(REFUSED);
      }
      expect(await fsp.readdir(outsideDir)).toEqual(['secret.txt']);
      expect(await fsp.readFile(path.join(outsideDir, 'secret.txt'), 'utf-8')).toBe('secret');
      expect(await fsp.readFile(path.join(folders[set], 'note.txt'), 'utf-8')).toBe('a note');
    });

    it.each(operations.filter(([, operation]) => operation !== 'search'))('%s.%s refuses a path that isn\'t one', async (set, operation) => {
      for (const file of ['', 7, 'a\0b', 'x'.repeat(4097)]) {
        expect(await on(set, operation, file as string)).toMatchObject(INVALID);
        if (operation === 'rename') expect(await on(set, operation, 'note.txt', { newPath: file })).toMatchObject(INVALID);
        if (operation === 'copy') expect(await on(set, operation, 'note.txt', { destPath: file })).toMatchObject(INVALID);
      }
    });

    it.each([['workspace', 'writeFile'], ['workspace', 'delete'], ['workspace.forProject', 'writeFile'], ['files', 'delete'], ['files', 'rename']] as const)('%s.%s refuses the folder itself', async (set, operation) => {
      expect(await on(set, operation, '.')).toMatchObject(REFUSED);
      expect(await fsp.readFile(path.join(folders[set], 'note.txt'), 'utf-8')).toBe('a note');
    });

    it('files.rename and files.copy refuse to replace the folder itself', async () => {
      expect(await on('files', 'rename', 'sub', { newPath: '.' })).toMatchObject(REFUSED);
      expect(await on('files', 'copy', 'sub', { destPath: '.' })).toMatchObject(REFUSED);
    });

    it.each(setNames)('%s: reads what is there', async (set) => {
      const offered: readonly string[] = SETS[set].operations;
      expect(await on(set, 'readFile', 'note.txt')).toMatchObject({ ok: true, result: 'a note' });
      if (offered.includes('stat')) expect(await on(set, 'stat', 'note.txt')).toMatchObject({ ok: true, result: { size: 6, isFile: true, isDirectory: false } });
      if (offered.includes('exists')) {
        expect(await on(set, 'exists', 'note.txt')).toMatchObject({ ok: true, result: true });
        expect(await on(set, 'exists', 'gone.txt')).toMatchObject({ ok: true, result: false });
      }
      if (offered.includes('listDir')) {
        const root = await fsp.realpath(folders[set]);
        const entries = { ok: true, result: [{ name: 'sub', path: path.join(root, 'sub'), isDirectory: true }, { name: 'note.txt', path: path.join(root, 'note.txt'), isDirectory: false }] };
        expect(await call(`${set}.listDir`, { ...SETS[set].at })).toEqual(expect.objectContaining(entries));
        expect(await on(set, 'listDir', 'sub')).toMatchObject({ ok: true, result: [{ name: 'deep' }] });
      }
    });

    it('readTree starts at the root, and shows hidden files in a project but not in a workspace', async () => {
      const names = async (set: SetName, options?: unknown) =>
        ((await call(`${set}.readTree`, { options })) as { result: Array<{ name: string }> }).result.map((node) => node.name).filter((name) => name !== '.clubhouse');
      expect(await names('files')).toEqual(['sub', 'note.txt']);
      expect(await names('files', { includeHidden: true })).toEqual(expect.arrayContaining(['.hidden', 'note.txt']));
      expect(await names('workspace', { includeHidden: true })).toEqual(['sub', 'note.txt']);
      for (const set of ['files', 'workspace'] as const) {
        const shallow = (await call(`${set}.readTree`, { options: { depth: 1 } })) as { result: Array<{ name: string; children?: unknown[] }> };
        expect(shallow.result.find((node) => node.name === 'sub')?.children ?? []).toEqual([]);
        expect(await call(`${set}.readTree`, { options: { depth: -1 } })).toMatchObject(INVALID);
      }
    });

    it.each(['workspace', 'workspace.forProject'] as const)('%s.writeFile creates the workspace when it isn\'t there yet', async (set) => {
      await fsp.rm(folders[set], { recursive: true });
      expect(await on(set, 'writeFile', 'first.txt')).toMatchObject({ ok: true });
      expect(await fsp.readFile(path.join(folders[set], 'first.txt'), 'utf-8')).toBe('new');
      expect(await on(set, 'writeFile', 'first.txt', { content: 3 })).toMatchObject(INVALID);
    });

    it('files: changes only what the call names', async () => {
      const at = (...names: string[]) => path.join(projectADir, ...names);
      expect(await on('files', 'writeFile', 'made.txt', { content: 3 })).toMatchObject(INVALID);
      expect(await on('files', 'writeFile', 'made.txt')).toMatchObject({ ok: true });
      expect(await on('files', 'copy', 'made.txt')).toMatchObject({ ok: true });
      expect(await on('files', 'rename', 'made.txt')).toMatchObject({ ok: true });
      expect(await on('files', 'mkdir', 'a/b')).toMatchObject({ ok: true });
      expect([at('made.txt'), at('moved.txt'), at('copied.txt'), at('a', 'b')].map((file) => fs.existsSync(file))).toEqual([false, true, true, true]);
      expect(await fsp.readFile(at('copied.txt'), 'utf-8')).toBe('new');

      expect(await on('files', 'readBinary', 'note.txt')).toMatchObject({ ok: true, result: expect.stringContaining(Buffer.from('a note').toString('base64')) });
      expect(await on('files', 'showInFolder', 'note.txt')).toMatchObject({ ok: true });
      expect(showItemInFolderMock.mock.calls).toEqual([[await fsp.realpath(at('note.txt'))]]);
    });

    it.each(['files', 'workspace'] as const)('%s: moves and deletes a link, never what it points to', async (set) => {
      if (!await trySymlink(path.join(outsideDir, 'secret.txt'), path.join(folders[set], 'link'), 'file')) return;
      if (set === 'files') {
        expect(await on(set, 'rename', 'link', { newPath: 'link-2' })).toMatchObject({ ok: true });
        expect(await on(set, 'rename', 'link-2', { newPath: 'link' })).toMatchObject({ ok: true });
        expect(await on(set, 'copy', 'note.txt', { destPath: 'link' })).toMatchObject(REFUSED);
        await fsp.symlink(path.join(outsideDir, 'secret.txt'), path.join(folders[set], 'replaced'), 'file');
        expect(await on(set, 'rename', 'note.txt', { newPath: 'replaced' })).toMatchObject({ ok: true });
        expect(await fsp.readFile(path.join(folders[set], 'replaced'), 'utf-8')).toBe('a note');
      }
      expect(await on(set, 'delete', 'link')).toMatchObject({ ok: true });
      expect(fs.existsSync(path.join(folders[set], 'link'))).toBe(false);
      expect(await fsp.readFile(path.join(outsideDir, 'secret.txt'), 'utf-8')).toBe('secret');
    });

    it('files.search looks through the project, and refuses a query that is too long', async () => {
      const found = await call('files.search', { query: 'a note' });
      expect(found).toMatchObject({ ok: true });
      expect(JSON.stringify(found)).toContain('note.txt');
      expect(JSON.stringify(found)).not.toContain('secret.txt');
      for (const query of ['x'.repeat(1025), 'a\0', 4]) expect(await call('files.search', { query })).toMatchObject(INVALID);
      expect(await call('files.search', { query: 'a', options: 'all' })).toMatchObject(INVALID);
    });

    it.each(SETS.files.operations)('files.%s on an external root needs files.external as well', async (operation) => {
      mint(['files']);
      expect(await on('files', operation, 'guide.md', { root: 'docs' })).toMatchObject(DENIED);
      mint(['files', 'files.external']);
      expect(await on('files', operation, 'guide.md', { root: 'undeclared' })).toMatchObject(DENIED);
      expect(await on('files', operation, 'guide.md', { root: '' })).toMatchObject(INVALID);
    });

    it('reads an external root the person chose, but never watches it', async () => {
      await fsp.writeFile(path.join(externalRootDir, 'guide.md'), '# Guide');
      await pluginStorage.writeKey({ pluginId: '_system', scope: 'global', key: 'settings-proj-a-plugin-a', value: { docsPath: externalRootDir } });
      expect(await on('files', 'readFile', 'guide.md', { root: 'docs' })).toMatchObject({ ok: true, result: '# Guide' });
      expect(await call('files.watch', { subscriptionId: 's1', glob: '**/*', root: 'docs' })).toMatchObject(INVALID);
    });

    it.each(setNames)('%s.watch refuses a bad glob or subscription', async (set) => {
      const good = { ...SETS[set].at, subscriptionId: 's1', glob: '**/*' };
      expect(await call(`${set}.watch`, { ...good, glob: '../*' })).toMatchObject(INVALID);
      expect(await call(`${set}.watch`, { ...good, subscriptionId: 'not one' })).toMatchObject(INVALID);
      expect(await call(`${set}.watch.dispose`, { subscriptionId: 'not one' })).toMatchObject(INVALID);
    });

    it.each(['readFile', 'stat', 'exists', 'listDir', 'watch'])('workspace.forPlugin.%s reaches only a plugin that shares its workspace', async (operation) => {
      const more = { subscriptionId: 's1', glob: '**/*' };
      manifests.set('plugin-c', makeManifest('plugin-c', ['workspace']));
      for (const targetPluginId of ['plugin-c', 'unknown']) expect(await on('workspace.forPlugin', operation, 'note.txt', { ...more, targetPluginId })).toMatchObject(DENIED);
      expect(await on('workspace.forPlugin', operation, 'note.txt', { ...more, targetPluginId: '_system' })).toMatchObject(REFUSED);
      for (const targetPluginId of ['', 4, undefined]) expect(await on('workspace.forPlugin', operation, 'note.txt', { ...more, targetPluginId })).toMatchObject(INVALID);
    });

    it.each(['readFile', 'writeFile', 'exists', 'listDir', 'watch'])('workspace.forProject.%s reaches only a project that has the plugin on', async (operation) => {
      const more = { subscriptionId: 's1', glob: '**/*' };
      projectEnabledMap.get('proj-b')!.delete('plugin-a');
      expect(await on('workspace.forProject', operation, 'note.txt', more)).toMatchObject(DENIED);
      for (const targetProjectId of ['../proj-b', '', undefined, 'unknown']) expect(await on('workspace.forProject', operation, 'note.txt', { ...more, targetProjectId })).toMatchObject(INVALID);
    });

    it('storage: refuses a linked key or backup, and only ever deletes a linked backup\'s link', async () => {
      const kv = path.join(homeDir, '.clubhouse', 'plugin-data', 'plugin-a', 'kv');
      await fsp.mkdir(kv, { recursive: true });
      const outside = path.join(outsideDir, 'secret.txt');
      for (const suffix of ['.json', '.json.bak']) {
        if (!await trySymlink(outside, path.join(kv, `linked${suffix}`), 'file')) return;
        expect(await call('storage.global.read', { key: 'linked' })).toMatchObject(REFUSED);
        expect(await call('storage.global.write', { key: 'linked', value: 1 })).toMatchObject(REFUSED);
        expect(await call('storage.global.delete', { key: 'linked' })).toMatchObject({ ok: suffix === '.json.bak' });
        expect(await fsp.readdir(kv)).toEqual(suffix === '.json.bak' ? [] : ['linked.json']);
        expect(await fsp.readFile(outside, 'utf-8')).toBe('secret');
        await fsp.rm(path.join(kv, `linked${suffix}`), { force: true });
      }
      expect(await call('storage.global.write', { key: 'plain' })).toMatchObject(INVALID);
      expect(await call('storage.global.write', { key: 'plain', value: null })).toMatchObject({ ok: true });
      expect(await call('storage.global.list')).toMatchObject({ ok: true, result: ['plain'] });
    });
  });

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

  // ── 8. Canonical root pinning: symlinked plugin root & sibling symlinks ──

  describe('canonical root pinning against symlinked plugin roots and sibling symlinks', () => {
    /**
     * Build a fresh broker whose `resolveRealPath` simulates a symlink redirecting
     * any path at or under `fromPrefix` onto `toPrefix` (running on all OSes
     * regardless of symlink privileges).
     */
    function createRedirectedBroker(
      redirects: ReadonlyArray<readonly [string, string]>,
    ): { subBroker: PluginBroker; subHandle: PluginBrokerDataHandle } {
      const subBroker = new PluginBroker({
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
      const subHandle = registerPluginBrokerDataMethods(subBroker, {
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
        resolveRealPath: async (p: string) => {
          const norm = path.resolve(p);
          for (const [fromRaw, toRaw] of redirects) {
            const from = path.resolve(fromRaw);
            const to = path.resolve(toRaw);
            if (norm === from) return to;
            if (norm.startsWith(from + path.sep)) {
              return path.join(to, norm.slice(from.length + 1));
            }
          }
          return norm;
        },
      });
      return { subBroker, subHandle };
    }

    it('refuses pluginStorageDir pointing to _system across storage, files, workspace, and cross-project (mocked, all OSes)', async () => {
      manifests.set('plugin-a', makeManifest('plugin-a', [
        'storage',
        'files',
        'workspace',
        'workspace.cross-project',
      ]));
      projectEnabledMap.get('proj-b')!.add('plugin-a');

      const globalRoot = path.join(homeDir, '.clubhouse', 'plugin-data');
      const { subBroker, subHandle } = createRedirectedBroker([
        [path.join(projectADir, '.clubhouse', 'plugin-data', 'plugin-a'), path.join(projectADir, '.clubhouse', 'plugin-data', '_system')],
        [path.join(projectADir, '.clubhouse', 'plugin-data-local', 'plugin-a'), path.join(projectADir, '.clubhouse', 'plugin-data-local', '_system')],
        [path.join(globalRoot, 'plugin-a'), path.join(globalRoot, '_system')],
        [path.join(projectBDir, '.clubhouse', 'plugin-data', 'plugin-a'), path.join(projectBDir, '.clubhouse', 'plugin-data', '_system')],
      ]);

      try {
        const portA = subBroker.mintPort({ pluginId: 'plugin-a', projectId: 'proj-a' });
        const dataDirA = path.join(globalRoot, 'plugin-a', 'files', 'proj-a');

        for (const scope of ['project', 'projectLocal', 'global'] as const) {
          expect(await sendRpc(portA.port, `storage.${scope}.read`, { key: 'secret' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
          expect(await sendRpc(portA.port, `storage.${scope}.write`, { key: 'secret', value: 'x' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
          expect(await sendRpc(portA.port, `storage.${scope}.delete`, { key: 'secret' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
          expect(await sendRpc(portA.port, `storage.${scope}.list`)).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
        }

        expect(await sendRpc(portA.port, 'files.readFile', { relativePath: path.join(dataDirA, 'own.txt') })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
        expect(await sendRpc(portA.port, 'files.writeFile', { relativePath: path.join(dataDirA, 'own.txt'), content: 'pwn' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });

        expect(await sendRpc(portA.port, 'workspace.readFile', { relativePath: 'state.txt' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
        expect(await sendRpc(portA.port, 'workspace.writeFile', { relativePath: 'state.txt', content: 'pwn' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });

        expect(await sendRpc(portA.port, 'workspace.forProject.readFile', { targetProjectId: 'proj-b', relativePath: 'note.txt' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
        expect(await sendRpc(portA.port, 'workspace.forProject.writeFile', { targetProjectId: 'proj-b', relativePath: 'note.txt', content: 'pwn' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
      } finally {
        subHandle.watchRegistry.stopAll();
        subBroker.revokeAll('manual');
      }
    });

    it('refuses sibling symlink plugin-a -> plugin-b across storage, files, workspace, cross-plugin, and cross-project (mocked, all OSes)', async () => {
      manifests.set('plugin-a', makeManifest('plugin-a', [
        'storage',
        'files',
        'workspace',
        'workspace.cross-plugin',
        'workspace.cross-project',
      ]));
      manifests.set('plugin-b', makeManifest('plugin-b', ['storage', 'workspace', 'workspace.shared']));
      manifests.set('plugin-c', makeManifest('plugin-c', ['workspace']));
      projectEnabledMap.get('proj-b')!.add('plugin-a');

      const globalRoot = path.join(homeDir, '.clubhouse', 'plugin-data');
      const { subBroker, subHandle } = createRedirectedBroker([
        [path.join(projectADir, '.clubhouse', 'plugin-data', 'plugin-a'), path.join(projectADir, '.clubhouse', 'plugin-data', 'plugin-b')],
        [path.join(projectADir, '.clubhouse', 'plugin-data-local', 'plugin-a'), path.join(projectADir, '.clubhouse', 'plugin-data-local', 'plugin-b')],
        [path.join(globalRoot, 'plugin-a'), path.join(globalRoot, 'plugin-b')],
        [path.join(globalRoot, 'plugin-b', 'workspace'), path.join(globalRoot, 'plugin-c', 'workspace')],
        [path.join(projectBDir, '.clubhouse', 'plugin-data', 'plugin-a'), path.join(projectBDir, '.clubhouse', 'plugin-data', 'plugin-b')],
      ]);

      try {
        const portA = subBroker.mintPort({ pluginId: 'plugin-a', projectId: 'proj-a' });
        const dataDirA = path.join(globalRoot, 'plugin-a', 'files', 'proj-a');

        for (const scope of ['project', 'projectLocal', 'global'] as const) {
          expect(await sendRpc(portA.port, `storage.${scope}.read`, { key: 'secret' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
          expect(await sendRpc(portA.port, `storage.${scope}.write`, { key: 'secret', value: 'x' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
          expect(await sendRpc(portA.port, `storage.${scope}.list`)).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
        }

        expect(await sendRpc(portA.port, 'files.readFile', { relativePath: path.join(dataDirA, 'private.txt') })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
        expect(await sendRpc(portA.port, 'files.writeFile', { relativePath: path.join(dataDirA, 'private.txt'), content: 'pwn' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });

        expect(await sendRpc(portA.port, 'workspace.readFile', { relativePath: 'shared.txt' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
        expect(await sendRpc(portA.port, 'workspace.writeFile', { relativePath: 'shared.txt', content: 'pwn' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });

        // Cross-plugin target workspace symlinked from plugin-b to non-shared plugin-c
        expect(await sendRpc(portA.port, 'workspace.forPlugin.readFile', { targetPluginId: 'plugin-b', relativePath: 'private.txt' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });

        // Cross-project symlink from plugin-a to plugin-b
        expect(await sendRpc(portA.port, 'workspace.forProject.readFile', { targetProjectId: 'proj-b', relativePath: 'secret.txt' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
        expect(await sendRpc(portA.port, 'workspace.forProject.writeFile', { targetProjectId: 'proj-b', relativePath: 'secret.txt', content: 'pwn' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
      } finally {
        subHandle.watchRegistry.stopAll();
        subBroker.revokeAll('manual');
      }
    });

    it('refuses real-filesystem symlinked plugin roots to _system and sibling plugin-b (Windows-safe)', async () => {
      manifests.set('plugin-a', makeManifest('plugin-a', [
        'storage',
        'files',
        'workspace',
        'workspace.cross-project',
      ]));
      projectEnabledMap.get('proj-b')!.add('plugin-a');

      const projADataBase = path.join(projectADir, '.clubhouse', 'plugin-data');
      const projBDataBase = path.join(projectBDir, '.clubhouse', 'plugin-data');
      const globalDataBase = path.join(homeDir, '.clubhouse', 'plugin-data');

      await Promise.all([
        fsp.mkdir(path.join(projADataBase, '_system', 'kv'), { recursive: true }),
        fsp.mkdir(path.join(projBDataBase, 'plugin-b'), { recursive: true }),
        fsp.mkdir(path.join(globalDataBase, 'plugin-b', 'kv'), { recursive: true }),
        fsp.mkdir(path.join(globalDataBase, 'plugin-b', 'files', 'proj-a'), { recursive: true }),
        fsp.mkdir(path.join(globalDataBase, 'plugin-b', 'workspace'), { recursive: true }),
      ]);
      await fsp.writeFile(path.join(projADataBase, '_system', 'kv', 'sys.json'), JSON.stringify('sys-secret'), 'utf-8');
      await fsp.writeFile(path.join(projBDataBase, 'plugin-b', 'secret.txt'), 'b-proj-secret', 'utf-8');
      await fsp.writeFile(path.join(globalDataBase, 'plugin-b', 'kv', 'key.json'), JSON.stringify('b-global'), 'utf-8');
      await fsp.writeFile(path.join(globalDataBase, 'plugin-b', 'files', 'proj-a', 'f.txt'), 'b-file', 'utf-8');
      await fsp.writeFile(path.join(globalDataBase, 'plugin-b', 'workspace', 'w.txt'), 'b-ws', 'utf-8');

      const linkedSys = await trySymlink(path.join(projADataBase, '_system'), path.join(projADataBase, 'plugin-a'), 'dir');
      const linkedSiblingGlobal = await trySymlink(path.join(globalDataBase, 'plugin-b'), path.join(globalDataBase, 'plugin-a'), 'dir');
      const linkedSiblingCrossProj = await trySymlink(path.join(projBDataBase, 'plugin-b'), path.join(projBDataBase, 'plugin-a'), 'dir');

      const portA = broker.mintPort({ pluginId: 'plugin-a', projectId: 'proj-a' });

      if (linkedSys) {
        expect(await sendRpc(portA.port, 'storage.project.read', { key: 'sys' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
        expect(await sendRpc(portA.port, 'storage.project.write', { key: 'sys', value: 'pwn' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
        expect(JSON.parse(await fsp.readFile(path.join(projADataBase, '_system', 'kv', 'sys.json'), 'utf-8'))).toBe('sys-secret');
      }

      if (linkedSiblingGlobal) {
        const dataDirA = path.join(globalDataBase, 'plugin-a', 'files', 'proj-a');
        expect(await sendRpc(portA.port, 'storage.global.read', { key: 'key' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
        expect(await sendRpc(portA.port, 'files.readFile', { relativePath: path.join(dataDirA, 'f.txt') })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
        expect(await sendRpc(portA.port, 'workspace.readFile', { relativePath: 'w.txt' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
      }

      if (linkedSiblingCrossProj) {
        expect(await sendRpc(portA.port, 'workspace.forProject.readFile', { targetProjectId: 'proj-b', relativePath: 'secret.txt' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
        expect(await sendRpc(portA.port, 'workspace.forProject.writeFile', { targetProjectId: 'proj-b', relativePath: 'secret.txt', content: 'pwn' })).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
        expect(await fsp.readFile(path.join(projBDataBase, 'plugin-b', 'secret.txt'), 'utf-8')).toBe('b-proj-secret');
      }
    });
  });

  // ── 9. BrokerWatchRegistry.start race conditions & error cleanup ──────

  describe('BrokerWatchRegistry start race conditions and error cleanup', () => {
    function createRaceHarness(opts: { maxWatchesPerActivation?: number; gate?: Promise<void> } = {}) {
      const watchers: FakeFSWatcher[] = [];
      const watchFsMock = vi.fn((_dir: fs.PathLike, _options?: unknown, _listener?: unknown) => {
        const w = createFakeFSWatcher();
        watchers.push(w);
        return w as unknown as fs.FSWatcher;
      });
      const subBroker = new PluginBroker({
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
      const subHandle = registerPluginBrokerDataMethods(subBroker, {
        getHomeDir: () => homeDir,
        listProjects: async () => projects,
        getManifest: (id) => manifests.get(id),
        isPluginEnabledInProject: async (pluginId, projectId) =>
          projectEnabledMap.get(projectId)?.has(pluginId) ?? false,
        resolveRealPath: async (p: string) => {
          if (opts.gate) await opts.gate;
          return path.resolve(p);
        },
        watchFs: watchFsMock as unknown as typeof fs.watch,
        watchDebounceMs: 10,
        maxWatchesPerActivation: opts.maxWatchesPerActivation ?? 2,
      });
      return { subBroker, subHandle, watchFsMock, watchers };
    }

    it('cancels a pending watch start without opening fs.watch if the port is revoked mid-start', async () => {
      manifests.set('plugin-a', makeManifest('plugin-a', ['files', 'files.watch']));
      const gate = createDeferred<void>();
      const { subBroker, subHandle, watchFsMock } = createRaceHarness({ gate: gate.promise });

      try {
        const portA = subBroker.mintPort({ pluginId: 'plugin-a', projectId: 'proj-a' });
        const startPromise = sendRpc(portA.port, 'files.watch', {
          subscriptionId: 'sub-revoke',
          glob: '*.txt',
        });

        await vi.waitFor(() => {
          expect(subHandle.watchRegistry.getActiveCount()).toBe(1);
          expect(subHandle.watchRegistry.getActivationCount(portA.activationId)).toBe(1);
        });

        // Revoke while start() is paused on resolveRealPath
        portA.revoke('disabled');
        expect(subHandle.watchRegistry.getActiveCount()).toBe(0);
        expect(subHandle.watchRegistry.getActivationCount(portA.activationId)).toBe(0);

        gate.resolve();
        // Port is closed so startPromise will not receive a reply; flush microtasks
        // until the resumed async start() exits after observing cancellation.
        for (let i = 0; i < 6; i++) {
          await Promise.resolve();
        }

        expect(watchFsMock).not.toHaveBeenCalled();
        expect(subHandle.watchRegistry.getActiveCount()).toBe(0);
        expect(subHandle.watchRegistry.getActivationCount(portA.activationId)).toBe(0);
        void startPromise;
      } finally {
        subHandle.watchRegistry.stopAll();
        subBroker.revokeAll('manual');
      }
    });

    it('cancels a pending watch start cleanly when dispose arrives before start finishes', async () => {
      manifests.set('plugin-a', makeManifest('plugin-a', ['files', 'files.watch']));
      const gate = createDeferred<void>();
      const { subBroker, subHandle, watchFsMock } = createRaceHarness({ gate: gate.promise });

      try {
        const portA = subBroker.mintPort({ pluginId: 'plugin-a', projectId: 'proj-a' });
        const startPromise = sendRpc(portA.port, 'files.watch', {
          subscriptionId: 'sub-dispose',
          glob: '*.txt',
        });

        await vi.waitFor(() => {
          expect(subHandle.watchRegistry.getActiveCount()).toBe(1);
        });

        // Dispose immediately while start() is still awaiting
        const disposeRes = await sendRpc(portA.port, 'files.watch.dispose', {
          subscriptionId: 'sub-dispose',
        });
        expect(disposeRes).toMatchObject({ ok: true });
        expect(subHandle.watchRegistry.getActiveCount()).toBe(0);
        expect(subHandle.watchRegistry.getActivationCount(portA.activationId)).toBe(0);

        gate.resolve();
        const startRes = await startPromise;
        expect(startRes).toMatchObject({ ok: true });
        expect(watchFsMock).not.toHaveBeenCalled();
        expect(subHandle.watchRegistry.getActiveCount()).toBe(0);
        expect(subHandle.watchRegistry.getActivationCount(portA.activationId)).toBe(0);
      } finally {
        subHandle.watchRegistry.stopAll();
        subBroker.revokeAll('manual');
      }
    });

    it('enforces maxWatchesPerActivation synchronously across concurrent watch starts', async () => {
      manifests.set('plugin-a', makeManifest('plugin-a', ['files', 'files.watch']));
      const gate = createDeferred<void>();
      const { subBroker, subHandle, watchFsMock } = createRaceHarness({
        maxWatchesPerActivation: 2,
        gate: gate.promise,
      });

      try {
        const portA = subBroker.mintPort({ pluginId: 'plugin-a', projectId: 'proj-a' });

        // Fire 3 concurrent starts while all are blocked at the gate
        const p1 = sendRpc(portA.port, 'files.watch', { subscriptionId: 'sub-1', glob: '*.txt' });
        const p2 = sendRpc(portA.port, 'files.watch', { subscriptionId: 'sub-2', glob: '*.md' });
        const p3 = sendRpc(portA.port, 'files.watch', { subscriptionId: 'sub-3', glob: '*.json' });

        // The 3rd start is synchronously rate-limited before the gate even opens
        expect(await p3).toMatchObject({ ok: false, error: { code: 'rate_limited' } });
        expect(subHandle.watchRegistry.getActiveCount()).toBe(2);
        expect(subHandle.watchRegistry.getActivationCount(portA.activationId)).toBe(2);

        gate.resolve();
        expect(await p1).toMatchObject({ ok: true });
        expect(await p2).toMatchObject({ ok: true });
        expect(watchFsMock).toHaveBeenCalledTimes(2);
        expect(subHandle.watchRegistry.getActiveCount()).toBe(2);
        expect(subHandle.watchRegistry.getActivationCount(portA.activationId)).toBe(2);
      } finally {
        subHandle.watchRegistry.stopAll();
        subBroker.revokeAll('manual');
      }
    });

    it('closes the watcher and releases the slot when FSWatcher emits an error event', async () => {
      manifests.set('plugin-a', makeManifest('plugin-a', ['files', 'files.watch']));
      const { subBroker, subHandle, watchers } = createRaceHarness();

      try {
        const portA = subBroker.mintPort({ pluginId: 'plugin-a', projectId: 'proj-a' });
        const res = await sendRpc(portA.port, 'files.watch', {
          subscriptionId: 'sub-err',
          glob: '*.txt',
        });
        expect(res).toMatchObject({ ok: true });
        expect(watchers).toHaveLength(1);
        expect(subHandle.watchRegistry.getActiveCount()).toBe(1);
        expect(subHandle.watchRegistry.getActivationCount(portA.activationId)).toBe(1);

        // Emit error event from underlying FSWatcher
        watchers[0].emit('error', new Error('EMFILE'));

        expect(watchers[0].close).toHaveBeenCalledTimes(1);
        expect(subHandle.watchRegistry.getActiveCount()).toBe(0);
        expect(subHandle.watchRegistry.getActivationCount(portA.activationId)).toBe(0);
      } finally {
        subHandle.watchRegistry.stopAll();
        subBroker.revokeAll('manual');
      }
    });
  });
});
