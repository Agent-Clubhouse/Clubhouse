import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('./log-service', () => ({
  appLog: vi.fn(),
}));

import { MessageChannelMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import type { PluginManifest, PluginPermission } from '../../shared/plugin-types';
import {
  PLUGIN_BROKER_PROTOCOL_VERSION,
  type PluginBrokerHostForwardRequest,
  type PluginBrokerResponse,
  type PluginBrokerRevokedEvent,
} from '../../shared/plugin-broker-protocol';
import { HOST_ONLY_PLUGIN_MANAGEMENT_CHANNELS } from '../../shared/plugin-ipc-classification';
import { appLog } from './log-service';
import {
  hasBrokerPermission,
  PLUGIN_BROKER_DORMANT_BY_DEFAULT,
  PluginBroker,
  pluginBroker,
  PluginBrokerError,
  type BrokerMessageChannel,
  type BrokerMessagePort,
  type HostForwardWebContents,
} from './plugin-broker';

interface TestPort extends BrokerMessagePort {
  readonly sent: unknown[];
  readonly isClosed: () => boolean;
  emitMessage(data: unknown): void;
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
      emitMessage: (data: unknown) => emit('message', { data }),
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

function sendRpc(
  pluginPort: BrokerMessagePort,
  payload: Record<string, unknown>,
): Promise<PluginBrokerResponse> {
  return new Promise((resolve) => {
    const onMsg = (ev: { data: unknown }) => {
      const msg = ev.data as PluginBrokerResponse | PluginBrokerRevokedEvent;
      if (msg && typeof msg === 'object' && msg.type === 'response' && msg.id === payload.id) {
        pluginPort.removeListener?.('message', onMsg);
        resolve(msg);
      }
    };
    pluginPort.on('message', onMsg);
    pluginPort.postMessage(payload);
  });
}

function makeManifest(id: string, permissions: PluginPermission[] = ['storage', 'files']): PluginManifest {
  return {
    id,
    name: `Plugin ${id}`,
    version: '1.0.0',
    engine: { api: 0.9 },
    scope: 'dual',
    permissions,
    contributes: { help: {} },
  };
}

describe('PluginBroker core (#4939 step 3)', () => {
  let manifests: Map<string, PluginManifest>;
  let appEnabled: Set<string>;
  let projectEnabled: Map<string, Set<string>>;
  let safeModeActive: boolean;
  let externalEnabled: boolean;
  let nowMs: number;
  let createdPairs: Array<ReturnType<typeof createInMemoryChannelPair>>;
  let hostSent: Array<{ channel: string; payload: PluginBrokerHostForwardRequest }>;
  let hostWebContents: HostForwardWebContents | null;
  let broker: PluginBroker;

  function buildBroker(extra: ConstructorParameters<typeof PluginBroker>[0] = {}): PluginBroker {
    return new PluginBroker({
      enabled: true,
      now: () => nowMs,
      createChannel: () => {
        const pair = createInMemoryChannelPair();
        createdPairs.push(pair);
        return pair.channel;
      },
      getHostWebContents: () => hostWebContents,
      liveness: {
        isSafeModeActive: () => safeModeActive,
        isExternalPluginsEnabled: () => externalEnabled,
        getManifest: (id) => manifests.get(id),
        isBuiltinPlugin: () => false,
        isPluginEnabled: (id, projectId) => {
          if (!appEnabled.has(id)) return false;
          if (projectId !== undefined) {
            return projectEnabled.get(projectId)?.has(id) ?? false;
          }
          return true;
        },
      },
      ...extra,
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    manifests = new Map([
      ['plugin-a', makeManifest('plugin-a', ['storage', 'files', 'files.watch', 'notifications'])],
      ['plugin-b', makeManifest('plugin-b', ['storage', 'files'])],
    ]);
    appEnabled = new Set(['plugin-a', 'plugin-b']);
    projectEnabled = new Map([['proj-1', new Set(['plugin-a', 'plugin-b'])]]);
    safeModeActive = false;
    externalEnabled = true;
    nowMs = 1_000_000;
    createdPairs = [];
    hostSent = [];
    hostWebContents = {
      id: 42,
      isDestroyed: () => false,
      getType: () => 'window',
      send: (channel: string, payload: unknown) => {
        hostSent.push({ channel, payload: payload as PluginBrokerHostForwardRequest });
      },
    };
    broker = buildBroker();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // ── Dormancy ─────────────────────────────────────────────────────────

  describe('dormancy by default', () => {
    it('keeps the production singleton dormant and refuses port minting and host replies', () => {
      expect(PLUGIN_BROKER_DORMANT_BY_DEFAULT).toBe(true);
      expect(pluginBroker.isEnabled()).toBe(false);
      expect(pluginBroker.listRegisteredMethods()).toEqual([]);

      expect(() => pluginBroker.mintPort({ pluginId: 'plugin-a' })).toThrow(PluginBrokerError);
      try {
        pluginBroker.mintPort({ pluginId: 'plugin-a' });
      } catch (err) {
        expect((err as PluginBrokerError).code).toBe('broker_disabled');
      }

      expect(pluginBroker.handleHostForwardReply(42, {
        v: 1,
        requestId: 'any',
        ok: true,
        result: 'ignored',
      })).toBe(false);
    });
  });

  // ── Default-deny method registry & forbidden methods ─────────────────

  describe('method registry and default-deny', () => {
    it('refuses unknown methods by default without invoking any handler', async () => {
      const handler = vi.fn(() => 'ok');
      broker.registerMethod({
        method: 'test.allowed',
        route: 'broker-main',
        permissions: [],
        validateParams: (p) => p,
        handler,
      });

      const minted = broker.mintPort({ pluginId: 'plugin-a' });
      const res = await sendRpc(minted.port, {
        v: PLUGIN_BROKER_PROTOCOL_VERSION,
        type: 'request',
        id: 'req-unknown',
        method: 'test.unregistered',
        params: { secret: 'top-secret-value' },
      });

      expect(res).toEqual({
        v: 1,
        type: 'response',
        id: 'req-unknown',
        ok: false,
        error: { code: 'unknown_method', message: 'Broker method not allowed' },
      });
      expect(handler).not.toHaveBeenCalled();
    });

    it('rejects registering host-management channels and approval-answering methods', () => {
      for (const ch of HOST_ONLY_PLUGIN_MANAGEMENT_CHANNELS) {
        expect(() => broker.registerMethod({
          method: ch,
          route: 'broker-main',
          permissions: [],
          validateParams: (p) => p,
          handler: () => null,
        })).toThrow();
      }

      for (const approvalMethod of [
        'agent:resolve-pending-permission',
        'agent:answer-grant-request',
        'chat:respond-permission',
        'approval.resolve',
        'permission.approve',
        'agents.respondPermission',
      ]) {
        expect(() => broker.registerMethod({
          method: approvalMethod,
          route: 'broker-main',
          permissions: [],
          validateParams: (p) => p,
          handler: () => null,
        }), approvalMethod).toThrow();
      }
    });

    it('validates params schema and refuses invalid params before calling the handler', async () => {
      const handler = vi.fn(() => 'ok');
      broker.registerMethod({
        method: 'test.strict',
        route: 'broker-main',
        permissions: [],
        validateParams: (raw) => {
          if (!raw || typeof raw !== 'object' || typeof (raw as { count?: unknown }).count !== 'number') {
            throw new Error('secret-param-error-value-123');
          }
          return { count: (raw as { count: number }).count };
        },
        handler,
      });

      const minted = broker.mintPort({ pluginId: 'plugin-a' });
      const bad = await sendRpc(minted.port, {
        v: 1,
        type: 'request',
        id: 'bad-1',
        method: 'test.strict',
        params: { count: 'not-a-number-secret' },
      });
      expect(bad).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
      expect(handler).not.toHaveBeenCalled();

      const good = await sendRpc(minted.port, {
        v: 1,
        type: 'request',
        id: 'good-1',
        method: 'test.strict',
        params: { count: 7 },
      });
      expect(good).toEqual({ v: 1, type: 'response', id: 'good-1', ok: true, result: 'ok' });
      expect(handler).toHaveBeenCalledOnce();
    });
  });

  // ── Permission checks & PERMISSION_HIERARCHY ─────────────────────────

  describe('permission checks and PERMISSION_HIERARCHY', () => {
    beforeEach(() => {
      broker.registerMethod({
        method: 'test.files.read',
        route: 'broker-main',
        permissions: ['files'],
        validateParams: () => ({}),
        handler: () => 'read-ok',
      });
      broker.registerMethod({
        method: 'test.files.watch',
        route: 'broker-main',
        permissions: ['files.watch'],
        validateParams: () => ({}),
        handler: () => 'watch-ok',
      });
      broker.registerMethod<{ freeAgentMode: boolean }, string>({
        method: 'test.agents.spawn',
        route: 'broker-main',
        permissions: ['agents'],
        conditionalPermissions: (p) => (p.freeAgentMode ? ['agents.free-agent-mode'] : []),
        validateParams: (raw) => {
          const obj = (raw ?? {}) as { freeAgentMode?: unknown };
          return { freeAgentMode: obj.freeAgentMode === true };
        },
        handler: () => 'spawn-ok',
      });
    });

    it('enforces all four PERMISSION_HIERARCHY cases directly and through broker dispatch', async () => {
      // 1. Permission missing: refused
      manifests.set('p-none', makeManifest('p-none', ['storage']));
      appEnabled.add('p-none');
      const nonePort = broker.mintPort({ pluginId: 'p-none' }).port;
      const rMissing = await sendRpc(nonePort, { v: 1, type: 'request', id: '1', method: 'test.files.read' });
      expect(rMissing).toMatchObject({ ok: false, error: { code: 'permission_denied' } });
      expect(hasBrokerPermission(manifests.get('p-none')!, 'files')).toBe(false);

      // 2. Manifest has ONLY parent ('files'), method requires child ('files.watch'): refused
      //    (A parent NEVER satisfies a child!)
      manifests.set('p-parent-only', makeManifest('p-parent-only', ['files']));
      appEnabled.add('p-parent-only');
      const parentOnlyPort = broker.mintPort({ pluginId: 'p-parent-only' }).port;
      const rParentForChild = await sendRpc(parentOnlyPort, { v: 1, type: 'request', id: '2', method: 'test.files.watch' });
      expect(rParentForChild).toMatchObject({ ok: false, error: { code: 'permission_denied' } });
      expect(hasBrokerPermission(manifests.get('p-parent-only')!, 'files.watch')).toBe(false);

      //    Parent alone DOES satisfy a method that requires the parent ('files')
      const rParentForParent = await sendRpc(parentOnlyPort, { v: 1, type: 'request', id: '2b', method: 'test.files.read' });
      expect(rParentForParent).toEqual({ v: 1, type: 'response', id: '2b', ok: true, result: 'read-ok' });

      // 3. Manifest has ONLY child ('files.watch') without its parent ('files'): refused
      manifests.set('p-child-only', makeManifest('p-child-only', ['files.watch']));
      appEnabled.add('p-child-only');
      const childOnlyPort = broker.mintPort({ pluginId: 'p-child-only' }).port;
      const rChildWithoutParent = await sendRpc(childOnlyPort, { v: 1, type: 'request', id: '3', method: 'test.files.watch' });
      expect(rChildWithoutParent).toMatchObject({ ok: false, error: { code: 'permission_denied' } });
      expect(hasBrokerPermission(manifests.get('p-child-only')!, 'files.watch')).toBe(false);

      // 4. Manifest has BOTH parent and child ('files', 'files.watch'): allowed
      manifests.set('p-both', makeManifest('p-both', ['files', 'files.watch']));
      appEnabled.add('p-both');
      const bothPort = broker.mintPort({ pluginId: 'p-both' }).port;
      const rBothChild = await sendRpc(bothPort, { v: 1, type: 'request', id: '4', method: 'test.files.watch' });
      expect(rBothChild).toEqual({ v: 1, type: 'response', id: '4', ok: true, result: 'watch-ok' });
      const rBothParent = await sendRpc(bothPort, { v: 1, type: 'request', id: '4b', method: 'test.files.read' });
      expect(rBothParent).toEqual({ v: 1, type: 'response', id: '4b', ok: true, result: 'read-ok' });
    });

    it('enforces conditional dangerous child permissions without letting the parent satisfy them', async () => {
      manifests.set('p-agents-base', makeManifest('p-agents-base', ['agents']));
      manifests.set('p-agents-child-only', makeManifest('p-agents-child-only', ['agents.free-agent-mode']));
      manifests.set('p-agents-full', makeManifest('p-agents-full', ['agents', 'agents.free-agent-mode']));
      appEnabled.add('p-agents-base');
      appEnabled.add('p-agents-child-only');
      appEnabled.add('p-agents-full');

      const basePort = broker.mintPort({ pluginId: 'p-agents-base' }).port;
      const childOnlyPort = broker.mintPort({ pluginId: 'p-agents-child-only' }).port;
      const fullPort = broker.mintPort({ pluginId: 'p-agents-full' }).port;

      expect(await sendRpc(basePort, {
        v: 1, type: 'request', id: 'a1', method: 'test.agents.spawn', params: { freeAgentMode: false },
      })).toMatchObject({ ok: true, result: 'spawn-ok' });

      expect(await sendRpc(basePort, {
        v: 1, type: 'request', id: 'a2', method: 'test.agents.spawn', params: { freeAgentMode: true },
      })).toMatchObject({ ok: false, error: { code: 'permission_denied' } });

      expect(await sendRpc(childOnlyPort, {
        v: 1, type: 'request', id: 'a3', method: 'test.agents.spawn', params: { freeAgentMode: true },
      })).toMatchObject({ ok: false, error: { code: 'permission_denied' } });

      expect(await sendRpc(fullPort, {
        v: 1, type: 'request', id: 'a4', method: 'test.agents.spawn', params: { freeAgentMode: true },
      })).toMatchObject({ ok: true, result: 'spawn-ok' });
    });
  });

  // ── Port identity & namespace isolation ──────────────────────────────

  describe('port-bound identity and namespace isolation', () => {
    it('ignores request-carried pluginId and derives identity solely from the port binding', async () => {
      const seenCtx: Array<{ pluginId: string; projectId?: string }> = [];
      broker.registerMethod({
        method: 'test.whoami',
        route: 'broker-main',
        permissions: [],
        validateParams: (p) => p,
        handler: (ctx) => {
          seenCtx.push({ pluginId: ctx.pluginId, projectId: ctx.projectId });
          return { pluginId: ctx.pluginId, projectId: ctx.projectId };
        },
      });

      const portA = broker.mintPort({ pluginId: 'plugin-a', projectId: 'proj-1' }).port;
      const res = await sendRpc(portA, {
        v: 1,
        type: 'request',
        id: 'id-spoof',
        method: 'test.whoami',
        pluginId: 'plugin-b',
        params: { pluginId: 'plugin-b' },
      });

      expect(res).toEqual({
        v: 1,
        type: 'response',
        id: 'id-spoof',
        ok: true,
        result: { pluginId: 'plugin-a', projectId: 'proj-1' },
      });
      expect(seenCtx).toEqual([{ pluginId: 'plugin-a', projectId: 'proj-1' }]);
    });

    it('refuses a plugin addressing another plugin namespace or a reserved host namespace', async () => {
      broker.registerMethod({
        method: 'test.ns.read',
        route: 'broker-main',
        permissions: ['storage'],
        validateParams: (raw) => {
          if (!raw || typeof raw !== 'object' || typeof (raw as { namespace?: unknown }).namespace !== 'string') {
            throw new Error('namespace required');
          }
          return { namespace: (raw as { namespace: string }).namespace };
        },
        handler: (ctx, params) => {
          ctx.assertOwnNamespace(params.namespace);
          return `owned:${ctx.pluginId}`;
        },
      });

      const portA = broker.mintPort({ pluginId: 'plugin-a' }).port;
      const portB = broker.mintPort({ pluginId: 'plugin-b' }).port;

      // Own namespace succeeds for each plugin
      expect(await sendRpc(portA, {
        v: 1, type: 'request', id: 'ns-a-ok', method: 'test.ns.read', params: { namespace: 'plugin-a' },
      })).toMatchObject({ ok: true, result: 'owned:plugin-a' });

      expect(await sendRpc(portB, {
        v: 1, type: 'request', id: 'ns-b-ok', method: 'test.ns.read', params: { namespace: 'plugin-b' },
      })).toMatchObject({ ok: true, result: 'owned:plugin-b' });

      // Cross-plugin and reserved host namespaces are refused
      for (const target of ['plugin-b', '_system', '_agentconfig', '_agentconfig:plugin-a', '_agentconfig:plugin-b', '../plugin-b']) {
        const res = await sendRpc(portA, {
          v: 1,
          type: 'request',
          id: `ns-bad-${target}`,
          method: 'test.ns.read',
          params: { namespace: target },
        });
        expect(res, target).toMatchObject({ ok: false, error: { code: 'namespace_violation' } });
      }

      // Minting a port for a reserved namespace is also refused
      expect(() => broker.mintPort({ pluginId: '_system' })).toThrow(PluginBrokerError);
      expect(() => broker.mintPort({ pluginId: '_agentconfig:plugin-a' })).toThrow(PluginBrokerError);
    });
  });

  // ── Revocation ───────────────────────────────────────────────────────

  describe('port revocation', () => {
    it('revokes ports on disable, uninstall, update, safe mode, and pending-approval, refusing further calls', async () => {
      const handler = vi.fn(() => 'ok');
      broker.registerMethod({
        method: 'test.ping',
        route: 'broker-main',
        permissions: [],
        validateParams: () => ({}),
        handler,
      });

      const mintedA = broker.mintPort({ pluginId: 'plugin-a' });
      const pairA = createdPairs[createdPairs.length - 1];
      const revokedEvents: PluginBrokerRevokedEvent[] = [];
      mintedA.port.on('message', (ev) => {
        const msg = ev.data as PluginBrokerRevokedEvent;
        if (msg?.type === 'revoked') revokedEvents.push(msg);
      });

      // Succeeds before revocation
      expect(await sendRpc(mintedA.port, { v: 1, type: 'request', id: 'p1', method: 'test.ping' }))
        .toMatchObject({ ok: true, result: 'ok' });

      // Revoke on disable
      expect(broker.onPluginDisabled('plugin-a')).toBe(1);
      expect(broker.getActivePortCount('plugin-a')).toBe(0);
      expect(pairA.mainPort.isClosed()).toBe(true);
      await Promise.resolve();
      expect(revokedEvents).toEqual([{ v: 1, type: 'revoked', reason: 'disabled' }]);

      // Direct late/queued delivery on revoked mainPort is refused with port_revoked
      const late = await broker.handlePortMessage(pairA.mainPort, {
        v: 1, type: 'request', id: 'p2', method: 'test.ping',
      });
      expect(late).toMatchObject({ ok: false, error: { code: 'port_revoked' } });
      expect(handler).toHaveBeenCalledTimes(1);

      // Uninstall, update, safe mode, and pending-approval revoke active ports too
      broker.mintPort({ pluginId: 'plugin-a' });
      expect(broker.onPluginUninstalled('plugin-a')).toBe(1);

      broker.mintPort({ pluginId: 'plugin-a' });
      expect(broker.onPluginUpdated('plugin-a')).toBe(1);

      broker.mintPort({ pluginId: 'plugin-a' });
      broker.mintPort({ pluginId: 'plugin-b' });
      expect(broker.onSafeModeActivated()).toBe(2);
      expect(broker.getActivePortCount()).toBe(0);

      broker.mintPort({ pluginId: 'plugin-a' });
      broker.mintPort({ pluginId: 'plugin-b' });
      expect(broker.setPluginPendingApproval('plugin-a', true)).toBe(1);
      expect(broker.getActivePortCount('plugin-a')).toBe(0);
      expect(broker.getActivePortCount('plugin-b')).toBe(1);
      broker.setPluginPendingApproval('plugin-a', false);
    });

    it('drops response if port is revoked while an async handler is in flight', async () => {
      let release!: (value: string) => void;
      broker.registerMethod({
        method: 'test.slow',
        route: 'broker-main',
        permissions: [],
        validateParams: () => ({}),
        handler: () => new Promise<string>((resolve) => { release = resolve; }),
      });

      broker.mintPort({ pluginId: 'plugin-a' });
      const pair = createdPairs[createdPairs.length - 1];

      const inFlight = broker.handlePortMessage(pair.mainPort, {
        v: 1, type: 'request', id: 'slow-1', method: 'test.slow',
      });
      await Promise.resolve();
      broker.onPluginDisabled('plugin-a');
      release('late-value');

      const result = await inFlight;
      expect(result).toBeNull();
      expect(pair.mainPort.sent.filter((m) => (m as { type?: string }).type === 'response')).toEqual([]);
    });
  });

  // ── Liveness gates ───────────────────────────────────────────────────

  describe('liveness gates (disabled, safe mode, external off, pending-approval)', () => {
    beforeEach(() => {
      broker.registerMethod({
        method: 'test.ping',
        route: 'broker-main',
        permissions: [],
        validateParams: () => ({}),
        handler: () => 'pong',
      });
    });

    it('refuses a disabled plugin (app-level and project-level) at mint and on existing ports', async () => {
      const mintedApp = broker.mintPort({ pluginId: 'plugin-a' });
      appEnabled.delete('plugin-a');
      expect(() => broker.mintPort({ pluginId: 'plugin-a' })).toThrow(PluginBrokerError);
      const res = await sendRpc(mintedApp.port, { v: 1, type: 'request', id: 'd1', method: 'test.ping' });
      expect(res).toMatchObject({ ok: false, error: { code: 'plugin_inactive' } });
      expect(broker.getActivePortCount('plugin-a')).toBe(0);

      // Re-enable at app level, disable for proj-1
      appEnabled.add('plugin-a');
      const mintedProj = broker.mintPort({ pluginId: 'plugin-a', projectId: 'proj-1' });
      projectEnabled.get('proj-1')!.delete('plugin-a');
      expect(() => broker.mintPort({ pluginId: 'plugin-a', projectId: 'proj-1' })).toThrow(PluginBrokerError);
      const resProj = await sendRpc(mintedProj.port, { v: 1, type: 'request', id: 'd2', method: 'test.ping' });
      expect(resProj).toMatchObject({ ok: false, error: { code: 'plugin_inactive' } });
    });

    it('refuses requests and minting in safe mode and revokes live ports', async () => {
      const mintedA = broker.mintPort({ pluginId: 'plugin-a' });
      broker.mintPort({ pluginId: 'plugin-b' });

      safeModeActive = true;
      expect(() => broker.mintPort({ pluginId: 'plugin-a' })).toThrow(PluginBrokerError);
      const res = await sendRpc(mintedA.port, { v: 1, type: 'request', id: 'sm-1', method: 'test.ping' });
      expect(res).toMatchObject({ ok: false, error: { code: 'plugin_inactive' } });
      expect(broker.getActivePortCount()).toBe(0);
    });

    it('refuses requests and minting when external-plugins switch is off', async () => {
      const mintedA = broker.mintPort({ pluginId: 'plugin-a' });
      externalEnabled = false;
      expect(() => broker.mintPort({ pluginId: 'plugin-a' })).toThrow(PluginBrokerError);
      const res = await sendRpc(mintedA.port, { v: 1, type: 'request', id: 'ext-1', method: 'test.ping' });
      expect(res).toMatchObject({ ok: false, error: { code: 'plugin_inactive' } });
      expect(broker.getActivePortCount()).toBe(0);
    });

    it('refuses a pending-approval plugin both via lifecycle hook and liveness provider', async () => {
      let pending = false;
      const customBroker = buildBroker({
        liveness: {
          isSafeModeActive: () => false,
          isExternalPluginsEnabled: () => true,
          getManifest: (id) => manifests.get(id),
          isBuiltinPlugin: () => false,
          isPluginEnabled: (id) => appEnabled.has(id),
          isPluginPendingApproval: (id) => id === 'plugin-a' && pending,
        },
      });
      customBroker.registerMethod({
        method: 'test.ping',
        route: 'broker-main',
        permissions: [],
        validateParams: () => ({}),
        handler: () => 'pong',
      });

      const minted = customBroker.mintPort({ pluginId: 'plugin-a' });
      pending = true;
      expect(() => customBroker.mintPort({ pluginId: 'plugin-a' })).toThrow(PluginBrokerError);
      const res = await sendRpc(minted.port, { v: 1, type: 'request', id: 'pa-1', method: 'test.ping' });
      expect(res).toMatchObject({ ok: false, error: { code: 'plugin_inactive' } });
      expect(customBroker.getActivePortCount('plugin-a')).toBe(0);
    });
  });

  // ── Rate and size limits ─────────────────────────────────────────────

  describe('per-plugin rate and size limits', () => {
    it('refuses requests over the per-plugin rate limit without affecting other plugins', async () => {
      const limitedBroker = buildBroker({
        rateLimitMaxRequests: 3,
        rateLimitWindowMs: 5_000,
      });
      limitedBroker.registerMethod({
        method: 'test.ping',
        route: 'broker-main',
        permissions: [],
        validateParams: () => ({}),
        handler: () => 'pong',
      });

      const portA = limitedBroker.mintPort({ pluginId: 'plugin-a' }).port;
      const portB = limitedBroker.mintPort({ pluginId: 'plugin-b' }).port;

      for (let i = 1; i <= 3; i++) {
        expect(await sendRpc(portA, { v: 1, type: 'request', id: `r-${i}`, method: 'test.ping' }))
          .toMatchObject({ ok: true, result: 'pong' });
      }

      // 4th request within window is rate limited for plugin-a
      expect(await sendRpc(portA, { v: 1, type: 'request', id: 'r-4', method: 'test.ping' }))
        .toMatchObject({ ok: false, error: { code: 'rate_limited' } });

      // plugin-b still has its own independent quota
      expect(await sendRpc(portB, { v: 1, type: 'request', id: 'b-1', method: 'test.ping' }))
        .toMatchObject({ ok: true, result: 'pong' });

      // Advancing past the sliding window restores quota
      nowMs += 5_001;
      expect(await sendRpc(portA, { v: 1, type: 'request', id: 'r-5', method: 'test.ping' }))
        .toMatchObject({ ok: true, result: 'pong' });
    });

    it('refuses oversized requests and oversized responses', async () => {
      const handler = vi.fn((_ctx: unknown, params: { bigResponse?: boolean }) =>
        params.bigResponse ? 'R'.repeat(600) : 'ok',
      );
      const boundedBroker = buildBroker({
        maxRequestBytes: 256,
        maxResponseBytes: 256,
      });
      boundedBroker.registerMethod({
        method: 'test.echo',
        route: 'broker-main',
        permissions: [],
        validateParams: (raw) => (raw ?? {}) as { bigResponse?: boolean; payload?: string },
        handler,
      });

      const portA = boundedBroker.mintPort({ pluginId: 'plugin-a' }).port;

      const overReq = await sendRpc(portA, {
        v: 1,
        type: 'request',
        id: 'size-req',
        method: 'test.echo',
        params: { payload: 'X'.repeat(500) },
      });
      expect(overReq).toMatchObject({ ok: false, error: { code: 'payload_too_large' } });
      expect(handler).not.toHaveBeenCalled();

      const overRes = await sendRpc(portA, {
        v: 1,
        type: 'request',
        id: 'size-res',
        method: 'test.echo',
        params: { bigResponse: true },
      });
      expect(overRes).toMatchObject({ ok: false, error: { code: 'payload_too_large' } });
      expect(handler).toHaveBeenCalledOnce();
    });

    it('refuses Map, Set, RegExp, Error, and 1-byte typed-array views over a 50 MB buffer', async () => {
      const handler = vi.fn(() => 'ok');
      broker.registerMethod({
        method: 'test.structured',
        route: 'broker-main',
        permissions: [],
        validateParams: (raw) => raw,
        handler,
      });

      const portA = broker.mintPort({ pluginId: 'plugin-a' }).port;
      const payloads: Array<[string, unknown]> = [
        ['map', new Map([['big', 'a'.repeat(512 * 1024)]])],
        ['set', new Set(['b'.repeat(512 * 1024)])],
        ['regexp', new RegExp('c'.repeat(512 * 1024))],
        ['error', new Error('d'.repeat(512 * 1024))],
        ['slice-50mb', new Uint8Array(new ArrayBuffer(50 * 1024 * 1024), 0, 1)],
      ];

      for (const [label, payload] of payloads) {
        const res = await sendRpc(portA, {
          v: 1,
          type: 'request',
          id: `bypass-${label}`,
          method: 'test.structured',
          params: { payload },
        });
        expect(res, label).toMatchObject({ ok: false, error: { code: 'payload_too_large' } });
      }
      expect(handler).not.toHaveBeenCalled();
    });

    it('catches errors thrown by conditionalPermissions and returns an internal_error refusal without leaking details', async () => {
      const handler = vi.fn(() => 'ok');
      broker.registerMethod({
        method: 'test.cond.throw',
        route: 'broker-main',
        permissions: [],
        conditionalPermissions: () => {
          throw new Error('CONDITIONAL_SECRET_DETAILS');
        },
        validateParams: (raw) => raw,
        handler,
      });

      const portA = broker.mintPort({ pluginId: 'plugin-a' }).port;
      const res = await sendRpc(portA, {
        v: 1,
        type: 'request',
        id: 'cond-err-1',
        method: 'test.cond.throw',
        params: { ok: true },
      });

      expect(res).toEqual({
        v: 1,
        type: 'response',
        id: 'cond-err-1',
        ok: false,
        error: { code: 'internal_error', message: 'Broker request failed' },
      });
      expect(handler).not.toHaveBeenCalled();
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('CONDITIONAL_SECRET_DETAILS');
    });
  });

  // ── Structured refusal logs carry NO values/keys/paths ───────────────

  describe('structured refusal logs', () => {
    it('never leaks keys, paths, values, request IDs, spoofed plugin IDs, or unknown method names into logs or errors', async () => {
      const boundedBroker = buildBroker({
        maxRequestBytes: 200,
        rateLimitMaxRequests: 20,
      });
      boundedBroker.registerMethod({
        method: 'test.secret',
        route: 'broker-main',
        permissions: ['process'],
        validateParams: (raw) => {
          if (!raw || typeof (raw as { key?: unknown }).key !== 'string') throw new Error('SECRET_VALIDATOR_DETAIL');
          return raw as { key: string; namespace?: string };
        },
        handler: (ctx, params) => {
          if (params.namespace) ctx.assertOwnNamespace(params.namespace);
          return 'ok';
        },
      });

      const portA = boundedBroker.mintPort({ pluginId: 'plugin-a' }).port;
      const secrets = [
        'SECRET_KEY_NAME',
        '/Users/alice/private/secret.txt',
        'SUPER_SECRET_VALUE_999',
        'req-secret-correlation-id',
        'spoofed-victim-plugin',
        'unknown.method.with.SECRET_TOKEN',
        'SECRET_VALIDATOR_DETAIL',
        'other-secret-plugin-ns',
      ];

      // 1. Unknown method carrying secret tokens
      const r1 = await sendRpc(portA, {
        v: 1,
        type: 'request',
        id: 'req-secret-correlation-id',
        method: 'unknown.method.with.SECRET_TOKEN',
        pluginId: 'spoofed-victim-plugin',
        params: { key: 'SECRET_KEY_NAME', path: '/Users/alice/private/secret.txt', value: 'SUPER_SECRET_VALUE_999' },
      });

      // 2. Permission denied carrying secrets
      const r2 = await sendRpc(portA, {
        v: 1,
        type: 'request',
        id: 'req-secret-correlation-id',
        method: 'test.secret',
        params: { key: 'SECRET_KEY_NAME', path: '/Users/alice/private/secret.txt', value: 'SUPER_SECRET_VALUE_999' },
      });

      // 3. Invalid params carrying secrets (grant 'process' first)
      manifests.set('plugin-a', makeManifest('plugin-a', ['process']));
      const r3 = await sendRpc(portA, {
        v: 1,
        type: 'request',
        id: 'req-secret-correlation-id',
        method: 'test.secret',
        params: { key: 12345, path: '/Users/alice/private/secret.txt', value: 'SUPER_SECRET_VALUE_999' },
      });

      // 4. Namespace violation carrying secret namespace
      const r4 = await sendRpc(portA, {
        v: 1,
        type: 'request',
        id: 'req-secret-correlation-id',
        method: 'test.secret',
        params: { key: 'SECRET_KEY_NAME', namespace: 'other-secret-plugin-ns' },
      });

      // 5. Oversized payload carrying secrets
      const r5 = await sendRpc(portA, {
        v: 1,
        type: 'request',
        id: 'req-secret-correlation-id',
        method: 'test.secret',
        params: { key: 'SECRET_KEY_NAME', value: `SUPER_SECRET_VALUE_999_${'z'.repeat(300)}` },
      });

      expect(appLog).toHaveBeenCalled();
      const serializedLogs = JSON.stringify(vi.mocked(appLog).mock.calls);
      const serializedErrors = JSON.stringify([r1, r2, r3, r4, r5].map((r) => ('error' in r ? r.error : null)));

      for (const secret of secrets) {
        expect(serializedLogs, `log must not contain ${secret}`).not.toContain(secret);
        expect(serializedErrors, `error must not contain ${secret}`).not.toContain(secret);
      }
    });
  });

  // ── Host-only forward channel ────────────────────────────────────────

  describe('host-only forward channel (broker-host)', () => {
    beforeEach(() => {
      broker.registerMethod({
        method: 'test.ui.notice',
        route: 'broker-host',
        permissions: ['notifications'],
        validateParams: (raw) => {
          if (!raw || typeof raw !== 'object' || typeof (raw as { message?: unknown }).message !== 'string') {
            throw new Error('message required');
          }
          return { message: (raw as { message: string }).message };
        },
      });
    });

    it('forwards broker-host requests with main-authenticated pluginId and resolves from the matching host sender', async () => {
      const portA = broker.mintPort({ pluginId: 'plugin-a', projectId: 'proj-1' }).port;

      const responsePromise = sendRpc(portA, {
        v: 1,
        type: 'request',
        id: 'host-1',
        method: 'test.ui.notice',
        pluginId: 'plugin-b', // must be ignored
        params: { message: 'hello host' },
      });

      await vi.waitFor(() => expect(hostSent).toHaveLength(1));
      expect(hostSent[0].channel).toBe(IPC.PLUGIN.BROKER_HOST_REQUEST);
      expect(hostSent[0].payload).toMatchObject({
        v: 1,
        pluginId: 'plugin-a',
        projectId: 'proj-1',
        method: 'test.ui.notice',
        params: { message: 'hello host' },
      });

      // A reply from a DIFFERENT webContents id is rejected
      expect(broker.handleHostForwardReply(999, {
        v: 1,
        requestId: hostSent[0].payload.requestId,
        ok: true,
        result: { hijacked: true },
      })).toBe(false);

      // Reply from the exact host webContents resolves the plugin RPC
      expect(broker.handleHostForwardReply(42, {
        v: 1,
        requestId: hostSent[0].payload.requestId,
        ok: true,
        result: { delivered: true },
      })).toBe(true);

      await expect(responsePromise).resolves.toEqual({
        v: 1,
        type: 'response',
        id: 'host-1',
        ok: true,
        result: { delivered: true },
      });
    });

    it('refuses when no live host window is available or when the host times out', async () => {
      vi.useFakeTimers();
      const portA = broker.mintPort({ pluginId: 'plugin-a' }).port;

      // No host window
      hostWebContents = null;
      const noHost = await sendRpc(portA, {
        v: 1, type: 'request', id: 'h-no-host', method: 'test.ui.notice', params: { message: 'hi' },
      });
      expect(noHost).toMatchObject({ ok: false, error: { code: 'host_unavailable' } });

      // Timeout when host does not reply
      hostWebContents = {
        id: 42,
        isDestroyed: () => false,
        getType: () => 'window',
        send: () => {},
      };
      const timedOutPromise = sendRpc(portA, {
        v: 1, type: 'request', id: 'h-timeout', method: 'test.ui.notice', params: { message: 'hi' },
      });
      await vi.advanceTimersByTimeAsync(15_001);
      await expect(timedOutPromise).resolves.toMatchObject({
        ok: false,
        error: { code: 'host_unavailable' },
      });
    });

    it('settles pending host forwards and frees slots immediately when peer closes port2', async () => {
      const singleSlotBroker = buildBroker({
        maxPendingHostForwards: 1,
      });
      singleSlotBroker.registerMethod({
        method: 'test.ui.notice',
        route: 'broker-host',
        permissions: ['notifications'],
        validateParams: (raw) => raw,
      });
      manifests.set('plugin-b', makeManifest('plugin-b', ['notifications']));

      const mintedA = singleSlotBroker.mintPort({ pluginId: 'plugin-a' });
      const pairA = createdPairs[createdPairs.length - 1];
      const mintedB = singleSlotBroker.mintPort({ pluginId: 'plugin-b' });

      // Start an in-flight broker-host call on plugin-a (occupies the single slot)
      const inFlight = singleSlotBroker.handlePortMessage(pairA.mainPort, {
        v: 1,
        type: 'request',
        id: 'peer-close-1',
        method: 'test.ui.notice',
        params: { message: 'hanging' },
      });
      await vi.waitFor(() => expect(hostSent).toHaveLength(1));
      expect(singleSlotBroker.getPendingHostForwardCount()).toBe(1);

      // Peer closes port2 -> port1 receives 'close' and immediately cleans up
      mintedA.port.close();

      await expect(inFlight).resolves.toBeNull();
      expect(singleSlotBroker.getPendingHostForwardCount()).toBe(0);
      expect(singleSlotBroker.getActivePortCount('plugin-a')).toBe(0);

      // Late delivery on port1 after peer close is refused with port_revoked
      await expect(singleSlotBroker.handlePortMessage(pairA.mainPort, {
        v: 1,
        type: 'request',
        id: 'peer-close-2',
        method: 'test.ui.notice',
        params: { message: 'late' },
      })).resolves.toMatchObject({ ok: false, error: { code: 'port_revoked' } });

      // The single pendingHostForwards slot is immediately reusable by plugin-b
      const bPromise = sendRpc(mintedB.port, {
        v: 1,
        type: 'request',
        id: 'b-reuse-1',
        method: 'test.ui.notice',
        params: { message: 'from b' },
      });
      await vi.waitFor(() => expect(hostSent).toHaveLength(2));
      expect(singleSlotBroker.handleHostForwardReply(42, {
        v: 1,
        requestId: hostSent[1].payload.requestId,
        ok: true,
        result: 'b-ok',
      })).toBe(true);
      await expect(bPromise).resolves.toMatchObject({ ok: true, result: 'b-ok' });
    });
  });

  // ── Electron mock MessageChannelMain fidelity ────────────────────────

  describe('electron mock MessageChannelMain fidelity', () => {
    it('buffers messages until start() and delivers peer close asynchronously after queued messages', async () => {
      const { port1, port2 } = new MessageChannelMain();
      const events: string[] = [];

      port2.on('message', (ev) => {
        events.push(`msg:${String((ev as { data: unknown }).data)}`);
      });
      port2.on('close', () => {
        events.push('close');
      });

      port1.postMessage('first');
      port1.postMessage('second');
      port1.close();

      // Flush microtasks without calling port2.start(): nothing must be delivered yet
      await Promise.resolve();
      await Promise.resolve();
      expect(events).toEqual([]);

      // Calling port2.start() drains queued messages in FIFO order, then peer close
      port2.start();
      expect(events).toEqual(['msg:first', 'msg:second', 'close']);
    });
  });
});
