/**
 * Real-module integration tests for `PluginBroker` (#4939 step 3).
 *
 * Why Node `worker_threads.MessageChannel` instead of Electron `MessageChannelMain`:
 * Vitest runs in plain Node (`vitest.config.ts` aliases `electron` to
 * `src/__mocks__/electron.ts`) because Electron's native `MessageChannelMain`
 * C++ Mojo binding only exists inside an Electron process. `node:worker_threads`
 * `MessageChannel` is the closest real-module transport available under Vitest:
 * every message crosses real native V8 structured-clone serialization and async
 * port queues, and `close()` tears down the real port pair.
 *
 * All other modules under test here are REAL (no service mocks):
 * - `plugin-broker.ts` (default read-only liveness reading real disk KV files)
 * - `plugin-manifest-registry.ts` + `plugin-discovery.ts` (real disk manifests)
 * - `plugin-handlers.ts` (`createBrokerHostReplyHandler` + `registerPluginHandlers`)
 * - `validation.ts` / `host-sender.ts` (`withHostValidatedArgs` / `assertHostSender`)
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { MessageChannel, type MessagePort } from 'node:worker_threads';
import { app, BrowserWindow, ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import type { PluginManifest } from '../../shared/plugin-types';
import {
  PLUGIN_BROKER_PROTOCOL_VERSION,
  type PluginBrokerHostForwardRequest,
  type PluginBrokerResponse,
  type PluginBrokerRevokedEvent,
} from '../../shared/plugin-broker-protocol';
import { createBrokerHostReplyHandler, registerPluginHandlers } from '../ipc/plugin-handlers';
import { HOST_SENDER_REFUSED_ERROR } from '../ipc/validation';
import { createMockHostEvent, installTestHostEntryUrl } from '../ipc/__test-utils__/mock-host-event';
import * as registry from './plugin-manifest-registry';
import {
  PluginBroker,
  pluginBroker,
  type BrokerMessageChannel,
  type BrokerMessagePort,
} from './plugin-broker';

vi.mock('./log-service', () => ({
  appLog: vi.fn(),
}));

/**
 * Adapt a real Node `worker_threads.MessagePort` to Electron's `MessagePortMain`
 * contract:
 * - Delivers `message` events as `{ data }` after real V8 structured cloning.
 * - Buffers incoming messages until `start()` is explicitly called (Node's
 *   `worker_threads.MessagePort` implicitly starts on `.on('message')` and
 *   `.addEventListener('message')`, so buffering here ensures a missing
 *   `port.start()` fails the test just like Electron's `MessagePortMain`).
 * - Delivers peer `'close'` after already-queued messages have been drained.
 */
function adaptNodeMessagePort(nodePort: MessagePort): BrokerMessagePort {
  const messageListeners = new Set<(event: { data: unknown }) => void>();
  const closeListeners = new Set<() => void>();
  const queue: Array<{ data: unknown }> = [];
  let started = false;
  let closed = false;
  let peerClosed = false;

  const emitClose = () => {
    for (const fn of [...closeListeners]) fn();
  };

  nodePort.on('message', (data: unknown) => {
    if (closed) return;
    if (started) {
      for (const fn of [...messageListeners]) fn({ data });
    } else {
      queue.push({ data });
    }
  });

  nodePort.on('close', () => {
    if (closed || peerClosed) return;
    peerClosed = true;
    if (started) {
      emitClose();
    }
  });

  const port: BrokerMessagePort = {
    postMessage: (message: unknown) => nodePort.postMessage(message),
    start: () => {
      if (started || closed) return;
      started = true;
      nodePort.start();
      while (queue.length > 0 && !closed) {
        const next = queue.shift()!;
        for (const fn of [...messageListeners]) fn(next);
      }
      if (peerClosed && !closed) {
        emitClose();
      }
    },
    close: () => {
      if (closed) return;
      closed = true;
      queue.length = 0;
      nodePort.close();
      emitClose();
    },
    on: (event: 'message' | 'close', listener: ((event: { data: unknown }) => void) | (() => void)) => {
      if (event === 'message') {
        messageListeners.add(listener as (event: { data: unknown }) => void);
      } else {
        closeListeners.add(listener as () => void);
      }
      return port;
    },
    removeListener: (event: 'message' | 'close', listener: ((event: { data: unknown }) => void) | (() => void)) => {
      if (event === 'message') {
        messageListeners.delete(listener as (event: { data: unknown }) => void);
      } else {
        closeListeners.delete(listener as () => void);
      }
      return port;
    },
  };
  return port;
}

function createRealNodeMessageChannel(): BrokerMessageChannel {
  const { port1, port2 } = new MessageChannel();
  return {
    port1: adaptNodeMessagePort(port1),
    port2: adaptNodeMessagePort(port2),
  };
}

function rpcOverPort(
  port: BrokerMessagePort,
  request: Record<string, unknown>,
): Promise<PluginBrokerResponse> {
  return new Promise((resolve) => {
    const onMessage = (ev: { data: unknown }) => {
      const msg = ev.data as PluginBrokerResponse | PluginBrokerRevokedEvent;
      if (msg && typeof msg === 'object' && msg.type === 'response' && msg.id === request.id) {
        port.removeListener?.('message', onMessage);
        resolve(msg);
      }
    };
    port.on('message', onMessage);
    port.postMessage(request);
  });
}

function waitForRevokedEvent(port: BrokerMessagePort): Promise<PluginBrokerRevokedEvent> {
  return new Promise((resolve) => {
    const onMessage = (ev: { data: unknown }) => {
      const msg = ev.data as PluginBrokerRevokedEvent;
      if (msg && typeof msg === 'object' && msg.type === 'revoked') {
        port.removeListener?.('message', onMessage);
        resolve(msg);
      }
    };
    port.on('message', onMessage);
  });
}

function makeManifest(id: string, permissions: PluginManifest['permissions']): PluginManifest {
  return {
    id,
    name: `Integration ${id}`,
    version: '1.0.0',
    engine: { api: 0.9 },
    scope: 'dual',
    permissions,
    contributes: { help: {} },
  };
}

describe('PluginBroker — real-module integration (#4939 step 3)', () => {
  let home: string;
  let openPorts: BrokerMessagePort[];
  const originalSafeMode = process.env.CLUBHOUSE_SAFE_MODE;
  const originalPluginsDir = process.env.CLUBHOUSE_PLUGINS_DIR;

  async function writeDiskManifest(manifest: PluginManifest): Promise<void> {
    const dir = path.join(home, 'plugins', manifest.id);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest), 'utf-8');
  }

  async function writeSystemKv(key: string, value: unknown): Promise<void> {
    const kvDir = path.join(home, '.clubhouse', 'plugin-data', '_system', 'kv');
    await fs.mkdir(kvDir, { recursive: true });
    await fs.writeFile(path.join(kvDir, `${key}.json`), JSON.stringify(value), 'utf-8');
  }

  beforeEach(async () => {
    openPorts = [];
    delete process.env.CLUBHOUSE_SAFE_MODE;
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'clubhouse-plugin-broker-int-'));
    process.env.CLUBHOUSE_PLUGINS_DIR = path.join(home, 'plugins');
    vi.spyOn(app, 'getPath').mockReturnValue(home);
    installTestHostEntryUrl();
    vi.spyOn(BrowserWindow, 'fromWebContents').mockReturnValue({ isDestroyed: () => false } as never);

    await writeSystemKv('external-plugins-enabled', true);
    await writeSystemKv('app-enabled', ['plugin-alpha', 'plugin-beta']);
    await writeSystemKv('project-enabled-proj-1', ['plugin-alpha', 'plugin-beta']);
    await writeDiskManifest(makeManifest('plugin-alpha', ['storage', 'files', 'files.watch', 'notifications']));
    await writeDiskManifest(makeManifest('plugin-beta', ['storage', 'files']));

    await registry.initializeTrustedManifests();
  });

  afterEach(async () => {
    for (const p of openPorts) {
      try { p.close(); } catch { /* ignore */ }
    }
    registry.clear();
    if (originalSafeMode === undefined) delete process.env.CLUBHOUSE_SAFE_MODE;
    else process.env.CLUBHOUSE_SAFE_MODE = originalSafeMode;
    if (originalPluginsDir === undefined) delete process.env.CLUBHOUSE_PLUGINS_DIR;
    else process.env.CLUBHOUSE_PLUGINS_DIR = originalPluginsDir;
    await fs.rm(home, { recursive: true, force: true });
  });

  it('performs real MessageChannel structured-clone round-trips against real disk manifests and state', async () => {
    const broker = new PluginBroker({
      enabled: true,
      createChannel: createRealNodeMessageChannel,
    });

    broker.registerMethod({
      method: 'integration.whoami',
      route: 'broker-main',
      permissions: ['storage'],
      validateParams: (raw) => {
        const obj = (raw ?? {}) as { namespace?: unknown };
        if (typeof obj.namespace !== 'string') throw new Error('namespace required');
        return { namespace: obj.namespace };
      },
      handler: (ctx, params) => {
        ctx.assertOwnNamespace(params.namespace);
        return {
          boundPluginId: ctx.pluginId,
          projectId: ctx.projectId,
          version: ctx.manifest.version,
        };
      },
    });
    broker.registerMethod({
      method: 'integration.files.watch',
      route: 'broker-main',
      permissions: ['files.watch'],
      validateParams: () => ({}),
      handler: (ctx) => ({ watchedBy: ctx.pluginId }),
    });

    const alpha = broker.mintPort({ pluginId: 'plugin-alpha', projectId: 'proj-1' });
    const beta = broker.mintPort({ pluginId: 'plugin-beta', projectId: 'proj-1' });
    openPorts.push(alpha.port, beta.port);
    alpha.port.start();
    beta.port.start();

    // Round-trip over real MessagePorts with spoofed pluginId ignored
    const alphaRes = await rpcOverPort(alpha.port, {
      v: PLUGIN_BROKER_PROTOCOL_VERSION,
      type: 'request',
      id: 'int-1',
      method: 'integration.whoami',
      pluginId: 'plugin-beta',
      params: { namespace: 'plugin-alpha' },
    });
    expect(alphaRes).toEqual({
      v: 1,
      type: 'response',
      id: 'int-1',
      ok: true,
      result: { boundPluginId: 'plugin-alpha', projectId: 'proj-1', version: '1.0.0' },
    });

    // Cross-plugin namespace refused over real MessagePort
    const crossNs = await rpcOverPort(alpha.port, {
      v: 1,
      type: 'request',
      id: 'int-2',
      method: 'integration.whoami',
      params: { namespace: 'plugin-beta' },
    });
    expect(crossNs).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });

    // Permission hierarchy against real disk manifests:
    // alpha has ['files', 'files.watch'] -> allowed; beta has only parent ['files'] -> refused
    expect(await rpcOverPort(alpha.port, {
      v: 1, type: 'request', id: 'int-3', method: 'integration.files.watch',
    })).toEqual({
      v: 1, type: 'response', id: 'int-3', ok: true, result: { watchedBy: 'plugin-alpha' },
    });
    expect(await rpcOverPort(beta.port, {
      v: 1, type: 'request', id: 'int-4', method: 'integration.files.watch',
    })).toMatchObject({ ok: false, error: { code: 'permission_denied' } });

    // Disabling plugin-alpha on disk (read-only liveness) refuses, sends a revoked event, and tears down port1
    const alphaRevoked = waitForRevokedEvent(alpha.port);
    await writeSystemKv('app-enabled', ['plugin-beta']);
    const afterDisable = await rpcOverPort(alpha.port, {
      v: 1,
      type: 'request',
      id: 'int-5',
      method: 'integration.whoami',
      params: { namespace: 'plugin-alpha' },
    });
    expect(afterDisable).toMatchObject({ ok: false, error: { code: 'plugin_inactive' } });
    expect(await alphaRevoked).toEqual({ v: 1, type: 'revoked', reason: 'disabled' });
    expect(broker.getActivePortCount('plugin-alpha')).toBe(0);

    // plugin-beta remains unaffected until safe mode or external-plugins-enabled is turned off
    expect(await rpcOverPort(beta.port, {
      v: 1,
      type: 'request',
      id: 'int-6',
      method: 'integration.whoami',
      params: { namespace: 'plugin-beta' },
    })).toMatchObject({ ok: true, result: { boundPluginId: 'plugin-beta' } });

    const betaRevoked = waitForRevokedEvent(beta.port);
    await writeSystemKv('external-plugins-enabled', false);
    const afterExternalOff = await rpcOverPort(beta.port, {
      v: 1,
      type: 'request',
      id: 'int-7',
      method: 'integration.whoami',
      params: { namespace: 'plugin-beta' },
    });
    expect(afterExternalOff).toMatchObject({ ok: false, error: { code: 'plugin_inactive' } });
    expect(await betaRevoked).toEqual({ v: 1, type: 'revoked', reason: 'external_disabled' });
    expect(broker.getActivePortCount()).toBe(0);
  });

  it('completes a host-only forward round-trip through the real host-sender-guarded IPC handler', async () => {
    const hostEvent = createMockHostEvent();
    const hostWebContentsId = hostEvent.sender.id;
    const handlerRef: { current?: ReturnType<typeof createBrokerHostReplyHandler> } = {};
    const forwarded: PluginBrokerHostForwardRequest[] = [];

    const broker = new PluginBroker({
      enabled: true,
      createChannel: createRealNodeMessageChannel,
      getHostWebContents: () => ({
        id: hostWebContentsId,
        isDestroyed: () => false,
        getType: () => 'window',
        send: (channel: string, payload: unknown) => {
          expect(channel).toBe(IPC.PLUGIN.BROKER_HOST_REQUEST);
          const req = payload as PluginBrokerHostForwardRequest;
          forwarded.push(req);

          // A subframe trying to forge the reply over the real IPC handler is refused by assertHostSender
          const subframeEvent = createMockHostEvent({
            subframeUrl: 'clubhouse-plugin-sandbox://plugin-alpha/runtime.html',
          });
          expect(() => handlerRef.current!(subframeEvent, {
            v: 1,
            requestId: req.requestId,
            ok: true,
            result: { forged: true },
          })).toThrow(HOST_SENDER_REFUSED_ERROR);

          // The trusted host main frame replies through the real guarded handler
          const accepted = handlerRef.current!(hostEvent, {
            v: 1,
            requestId: req.requestId,
            ok: true,
            result: { echoedPluginId: req.pluginId, message: (req.params as { message: string }).message },
          });
          expect(accepted).toBe(true);
        },
      }),
    });

    handlerRef.current = createBrokerHostReplyHandler(broker);
    broker.registerMethod({
      method: 'integration.host.notice',
      route: 'broker-host',
      permissions: ['notifications'],
      validateParams: (raw) => {
        if (!raw || typeof raw !== 'object' || typeof (raw as { message?: unknown }).message !== 'string') {
          throw new Error('message required');
        }
        return { message: (raw as { message: string }).message };
      },
    });

    const minted = broker.mintPort({ pluginId: 'plugin-alpha', projectId: 'proj-1' });
    openPorts.push(minted.port);
    minted.port.start();

    const response = await rpcOverPort(minted.port, {
      v: 1,
      type: 'request',
      id: 'fwd-int-1',
      method: 'integration.host.notice',
      pluginId: 'plugin-beta',
      params: { message: 'hello from isolated frame' },
    });

    expect(forwarded).toHaveLength(1);
    expect(forwarded[0].pluginId).toBe('plugin-alpha');
    expect(response).toEqual({
      v: 1,
      type: 'response',
      id: 'fwd-int-1',
      ok: true,
      result: {
        echoedPluginId: 'plugin-alpha',
        message: 'hello from isolated frame',
      },
    });
  });

  it('registers IPC.PLUGIN.BROKER_HOST_REPLY as host-guarded and dormant in registerPluginHandlers()', () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    vi.spyOn(ipcMain, 'handle').mockImplementation((channel, handler) => {
      handlers.set(channel, handler as (...args: unknown[]) => unknown);
    });

    registerPluginHandlers();
    const replyHandler = handlers.get(IPC.PLUGIN.BROKER_HOST_REPLY);
    expect(replyHandler).toBeTypeOf('function');
    expect(pluginBroker.isEnabled()).toBe(false);

    // Subframe sender is refused structurally
    const subframe = createMockHostEvent({
      subframeUrl: 'clubhouse-plugin-sandbox://plugin-alpha/runtime.html',
    });
    expect(() => replyHandler!(subframe, { v: 1, requestId: 'r1', ok: true })).toThrow(HOST_SENDER_REFUSED_ERROR);

    // Host sender gets a dormant no-op (false)
    expect(replyHandler!(createMockHostEvent(), { v: 1, requestId: 'r1', ok: true })).toBe(false);
  });

  it('buffers real MessageChannel deliveries until start() and cleans up port1 and pending forwards on peer close', async () => {
    const forwarded: PluginBrokerHostForwardRequest[] = [];
    const broker = new PluginBroker({
      enabled: true,
      maxPendingHostForwards: 1,
      createChannel: createRealNodeMessageChannel,
      getHostWebContents: () => ({
        id: 77,
        isDestroyed: () => false,
        getType: () => 'window',
        send: (_channel: string, payload: unknown) => {
          forwarded.push(payload as PluginBrokerHostForwardRequest);
        },
      }),
    });

    let pingCalls = 0;
    broker.registerMethod({
      method: 'integration.ping',
      route: 'broker-main',
      permissions: [],
      validateParams: () => ({}),
      handler: (ctx) => {
        pingCalls++;
        return { pluginId: ctx.pluginId };
      },
    });
    broker.registerMethod({
      method: 'integration.host.hang',
      route: 'broker-host',
      permissions: ['notifications'],
      validateParams: () => ({}),
    });

    const alpha = broker.mintPort({ pluginId: 'plugin-alpha', projectId: 'proj-1' });
    openPorts.push(alpha.port);

    // Do NOT call alpha.port.start() yet: response must remain buffered even after main replies
    const received: unknown[] = [];
    alpha.port.on('message', (ev) => received.push(ev.data));
    alpha.port.postMessage({
      v: PLUGIN_BROKER_PROTOCOL_VERSION,
      type: 'request',
      id: 'pre-start-1',
      method: 'integration.ping',
    });

    await vi.waitFor(() => expect(pingCalls).toBe(1));
    await new Promise((resolve) => setImmediate(resolve));
    expect(received).toEqual([]);

    // Once start() is called, the buffered response delivers immediately
    alpha.port.start();
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]).toEqual({
      v: 1,
      type: 'response',
      id: 'pre-start-1',
      ok: true,
      result: { pluginId: 'plugin-alpha' },
    });

    // Start a hanging broker-host forward occupying the single slot, then close peer port2
    alpha.port.postMessage({
      v: PLUGIN_BROKER_PROTOCOL_VERSION,
      type: 'request',
      id: 'hang-1',
      method: 'integration.host.hang',
    });
    await vi.waitFor(() => expect(forwarded).toHaveLength(1));
    expect(broker.getPendingHostForwardCount()).toBe(1);
    expect(broker.getActivePortCount('plugin-alpha')).toBe(1);

    alpha.port.close();

    // Peer close propagates over the real MessageChannel and cleans up port1 + pending forwards
    await vi.waitFor(() => {
      expect(broker.getActivePortCount('plugin-alpha')).toBe(0);
      expect(broker.getPendingHostForwardCount()).toBe(0);
    });
  });
});
