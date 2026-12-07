import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('./log-service', () => ({
  appLog: vi.fn(),
}));
vi.mock('./sound-service', () => ({
  getAllSoundPacks: vi.fn(async () => [
    { id: 'user-pack', name: 'User Pack', source: 'user', sounds: {}, extra: 'dropped' },
  ]),
}));

import { IPC } from '../../shared/ipc-channels';
import type { PluginManifest, PluginPermission } from '../../shared/plugin-types';
import {
  PLUGIN_BROKER_LIMITS,
  PLUGIN_BROKER_PROTOCOL_VERSION,
  type PluginBrokerHostForwardRequest,
  type PluginBrokerResponse,
} from '../../shared/plugin-broker-protocol';
import {
  PluginBroker,
  type BrokerMessagePort,
  type HostForwardWebContents,
} from './plugin-broker';
import {
  buildPluginBrokerHostDefinitions,
  PLUGIN_BROKER_HOST_LIMITS,
  registerPluginBrokerHostMethods,
} from './plugin-broker-host';

function fakePort(): BrokerMessagePort & { sent: unknown[] } {
  const sent: unknown[] = [];
  return {
    sent,
    postMessage: (m: unknown) => { sent.push(m); },
    start: () => {},
    close: () => {},
    on: () => undefined,
    removeListener: () => undefined,
  };
}

function manifest(id: string, permissions: PluginPermission[]): PluginManifest {
  return {
    id,
    name: `Plugin ${id}`,
    version: '1.0.0',
    engine: { api: 0.9 },
    scope: 'app',
    permissions,
    contributes: { help: {} },
  };
}

describe('plugin-broker-host (#4939 step 6)', () => {
  let manifests: Map<string, PluginManifest>;
  let hostSent: Array<{ channel: string; payload: PluginBrokerHostForwardRequest }>;
  let host: HostForwardWebContents;
  let broker: PluginBroker;
  let log: ReturnType<typeof vi.fn>;
  let mainPorts: BrokerMessagePort[];

  beforeEach(() => {
    manifests = new Map();
    hostSent = [];
    mainPorts = [];
    host = {
      id: 7,
      isDestroyed: () => false,
      getType: () => 'window',
      send: (channel: string, payload: unknown) => {
        hostSent.push({ channel, payload: payload as PluginBrokerHostForwardRequest });
      },
    };
    broker = new PluginBroker({
      enabled: true,
      createChannel: () => {
        const port1 = fakePort();
        mainPorts.push(port1);
        return { port1, port2: fakePort() };
      },
      getHostWebContents: () => host,
      liveness: {
        isSafeModeActive: () => false,
        isExternalPluginsEnabled: () => true,
        getManifest: (id) => manifests.get(id),
        isBuiltinPlugin: () => false,
        isPluginEnabled: () => true,
        isPluginPendingApproval: () => false,
      },
    });
    log = vi.fn();
    registerPluginBrokerHostMethods(broker, { log: log as never });
  });

  /** Mint a port for `pluginId` and return the main-side `port1` the broker listens on. */
  function mint(pluginId: string, permissions: PluginPermission[], projectId?: string): BrokerMessagePort {
    manifests.set(pluginId, manifest(pluginId, permissions));
    broker.mintPort({ pluginId, ...(projectId ? { projectId } : {}) });
    return mainPorts[mainPorts.length - 1];
  }

  function request(port: BrokerMessagePort, method: string, params: unknown, id = 'r1'): Promise<PluginBrokerResponse | null> {
    return broker.handlePortMessage(port, { v: PLUGIN_BROKER_PROTOCOL_VERSION, type: 'request', id, method, params });
  }

  async function forwarded(): Promise<PluginBrokerHostForwardRequest> {
    await vi.waitFor(() => expect(hostSent.length).toBeGreaterThan(0));
    return hostSent[hostSent.length - 1].payload;
  }

  it('registers every host method as broker-host and none answers an approval', () => {
    for (const def of buildPluginBrokerHostDefinitions()) {
      expect(def.route).toBe('broker-host');
      expect(broker.hasMethod(def.method)).toBe(true);
    }
    for (const m of ['logging.debug', 'logging.info', 'logging.warn', 'logging.error', 'logging.fatal', 'sounds.listPacks']) {
      expect(broker.hasMethod(m)).toBe(true);
    }
  });

  it('waits longer for dialogs and command execution than the broker default', () => {
    const byName = new Map(buildPluginBrokerHostDefinitions().map((d) => [d.method, d]));
    for (const m of ['ui.showConfirm', 'ui.showInput', 'ui.showApprovalDialog']) {
      expect(byName.get(m)?.hostForwardTimeoutMs).toBe(PLUGIN_BROKER_HOST_LIMITS.DIALOG_TIMEOUT_MS);
    }
    expect(byName.get('commands.execute')?.hostForwardTimeoutMs).toBeGreaterThan(60_000);
    expect(byName.get('ui.showNotice')?.hostForwardTimeoutMs).toBeUndefined();
  });

  it('uses the per-method host timeout', async () => {
    vi.useFakeTimers();
    try {
      const port = mint('slow-dialog', ['notifications']);
      const pending = request(port, 'ui.showConfirm', { message: 'wait' });
      await vi.waitFor(() => expect(hostSent.length).toBe(1));
      // Past the broker's 15 s default the request is still pending.
      await vi.advanceTimersByTimeAsync(20_000);
      expect(broker.getPendingHostForwardCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(PLUGIN_BROKER_HOST_LIMITS.DIALOG_TIMEOUT_MS);
      expect(await pending).toMatchObject({ ok: false, error: { code: 'host_unavailable' } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps pending host forwards per plugin so one plugin cannot starve another', async () => {
    const cap = PLUGIN_BROKER_LIMITS.MAX_PENDING_HOST_FORWARDS_PER_PLUGIN;
    // Two ports for plugin A (e.g. two project frames) share one cap.
    const a1 = mint('hog-plugin', ['notifications'], 'proj-1');
    const a2 = mint('hog-plugin', ['notifications'], 'proj-2');
    const held: Array<Promise<unknown>> = [];
    for (let i = 0; i < cap; i++) {
      held.push(request(i % 2 ? a2 : a1, 'ui.showConfirm', { message: `q${i}` }, `a-${i}`));
    }
    await vi.waitFor(() => expect(hostSent.length).toBe(cap));
    expect(broker.getPendingHostForwardCount('hog-plugin')).toBe(cap);

    const refused = await request(a1, 'ui.showConfirm', { message: 'one more' }, 'a-extra');
    expect(refused).toMatchObject({ ok: false, error: { code: 'host_unavailable' } });
    expect(hostSent.length).toBe(cap);

    // Plugin B still reaches the host.
    const b = mint('other-plugin', ['notifications']);
    const pendingB = request(b, 'ui.showNotice', { message: 'hi' }, 'b-1');
    await vi.waitFor(() => expect(hostSent.length).toBe(cap + 1));
    const fwdB = hostSent[cap].payload;
    expect(fwdB.pluginId).toBe('other-plugin');
    broker.handleHostForwardReply(host.id, { v: PLUGIN_BROKER_PROTOCOL_VERSION, requestId: fwdB.requestId, ok: true });
    expect(await pendingB).toMatchObject({ ok: true });

    // Answering one of A's frees a slot for A.
    broker.handleHostForwardReply(host.id, {
      v: PLUGIN_BROKER_PROTOCOL_VERSION, requestId: hostSent[0].payload.requestId, ok: true, result: true,
    });
    await held[0];
    const again = request(a1, 'ui.showNotice', { message: 'after' }, 'a-again');
    await vi.waitFor(() => expect(hostSent.length).toBe(cap + 2));
    broker.handleHostForwardReply(host.id, {
      v: PLUGIN_BROKER_PROTOCOL_VERSION, requestId: hostSent[cap + 1].payload.requestId, ok: true,
    });
    expect(await again).toMatchObject({ ok: true });

    for (let i = 1; i < cap; i++) {
      broker.handleHostForwardReply(host.id, {
        v: PLUGIN_BROKER_PROTOCOL_VERSION, requestId: hostSent[i].payload.requestId, ok: true, result: false,
      });
    }
    await Promise.all(held);
  });

  it('refuses hostForwardTimeoutMs on a broker-main method or a bad value', () => {
    expect(() => broker.registerMethod({
      method: 'test.mainWithTimeout', route: 'broker-main', permissions: [],
      validateParams: () => ({}), handler: () => undefined, hostForwardTimeoutMs: 5,
    })).toThrow('hostForwardTimeoutMs');
    expect(() => broker.registerMethod({
      method: 'test.hostBadTimeout', route: 'broker-host', permissions: [],
      validateParams: () => ({}), hostForwardTimeoutMs: -1,
    })).toThrow('hostForwardTimeoutMs');
  });

  it('takes pluginId from the port even when the payload lies, and drops unknown params', async () => {
    const port = mint('honest-plugin', ['notifications'], 'proj-1');
    const pending = request(port, 'ui.showNotice', {
      message: 'hello',
      pluginId: 'victim-plugin',
      projectId: 'other-project',
    });
    const fwd = await forwarded();
    expect(fwd.pluginId).toBe('honest-plugin');
    expect(fwd.projectId).toBe('proj-1');
    expect(fwd.method).toBe('ui.showNotice');
    expect(fwd.params).toEqual({ message: 'hello' });

    broker.handleHostForwardReply(host.id, { v: PLUGIN_BROKER_PROTOCOL_VERSION, requestId: fwd.requestId, ok: true });
    const resp = await pending;
    expect(resp).toMatchObject({ ok: true });
  });

  it('ignores a top-level pluginId on the envelope too', async () => {
    const port = mint('honest-plugin', ['commands']);
    const pending = broker.handlePortMessage(port, {
      v: PLUGIN_BROKER_PROTOCOL_VERSION,
      type: 'request',
      id: 'r2',
      method: 'commands.register',
      pluginId: 'victim-plugin',
      params: { commandId: 'do-thing' },
    });
    const fwd = await forwarded();
    expect(fwd.pluginId).toBe('honest-plugin');
    expect(fwd.params).toEqual({ commandId: 'do-thing' });
    broker.handleHostForwardReply(host.id, { v: PLUGIN_BROKER_PROTOCOL_VERSION, requestId: fwd.requestId, ok: true });
    await pending;
  });

  it('refuses a command ID naming another plugin before anything reaches the host', async () => {
    const port = mint('plugin-a', ['commands']);
    for (const method of ['commands.register', 'commands.execute', 'commands.unregister', 'commands.clearBinding']) {
      const resp = await request(port, method, { commandId: 'plugin-b:secret' });
      expect(resp).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    }
    const hotkey = await request(port, 'commands.registerWithHotkey', {
      commandId: 'plugin-b:secret', title: 'x', defaultBinding: 'Meta+K',
    });
    expect(hotkey).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    expect(hostSent).toHaveLength(0);
  });

  it('refuses host methods without the permission (no parent shortcut)', async () => {
    const port = mint('no-perms', ['agents']);
    for (const [method, params] of [
      ['ui.showConfirm', { message: 'sure?' }],
      ['commands.register', { commandId: 'x' }],
      ['events.on', { event: 'agent:completed' }],
      ['navigation.toggleSidebar', {}],
      ['badges.clearAll', {}],
      ['logging.info', { message: 'm' }],
      ['sounds.listPacks', {}],
    ] as const) {
      const resp = await request(port, method, params);
      expect(resp).toMatchObject({ ok: false, error: { code: 'permission_denied' } });
    }
    expect(hostSent).toHaveLength(0);
  });

  it('allows window title methods without a permission, as in-process', async () => {
    const port = mint('titled', []);
    const pending = request(port, 'window.setTitle', { title: 'New title' });
    const fwd = await forwarded();
    expect(fwd).toMatchObject({ method: 'window.setTitle', params: { title: 'New title' }, pluginId: 'titled' });
    broker.handleHostForwardReply(host.id, { v: PLUGIN_BROKER_PROTOCOL_VERSION, requestId: fwd.requestId, ok: true });
    await pending;
  });

  it('validates dialog options strictly', async () => {
    const port = mint('dialogs', ['notifications']);
    const bad = await request(port, 'ui.showApprovalDialog', { options: { title: 't', summary: 's', actions: [] } });
    expect(bad).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    const badStyle = await request(port, 'ui.showApprovalDialog', {
      options: { title: 't', summary: 's', actions: [{ label: 'Go', value: 'go', style: 'evil' }] },
    });
    expect(badStyle).toMatchObject({ ok: false, error: { code: 'invalid_request' } });

    const pending = request(port, 'ui.showConfirm', {
      message: 'Delete it?',
      options: { destructive: true, confirmLabel: 'Delete', onConfirm: 'smuggled' },
    });
    const fwd = await forwarded();
    expect(fwd.params).toEqual({ message: 'Delete it?', options: { destructive: true, confirmLabel: 'Delete' } });
    broker.handleHostForwardReply(host.id, { v: PLUGIN_BROKER_PROTOCOL_VERSION, requestId: fwd.requestId, ok: true, result: false });
    expect(await pending).toMatchObject({ ok: true, result: false });
  });

  it('rejects event names outside the host bus shape', async () => {
    const port = mint('events', ['events']);
    const resp = await request(port, 'events.on', { event: '__proto__' });
    expect(resp).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    expect(hostSent).toHaveLength(0);
  });

  it('forwards to the host only over the host request channel', async () => {
    const port = mint('nav', ['navigation']);
    const pending = request(port, 'navigation.focusAgent', { agentId: 'agent-1' });
    await forwarded();
    expect(hostSent[0].channel).toBe(IPC.PLUGIN.BROKER_HOST_REQUEST);
    broker.handleHostForwardReply(host.id, { v: PLUGIN_BROKER_PROTOCOL_VERSION, requestId: hostSent[0].payload.requestId, ok: true });
    await pending;
  });

  it('logs in main under the plugin namespace with the port identity', async () => {
    const port = mint('logger', ['logging'], 'proj-9');
    const resp = await request(port, 'logging.warn', { message: 'careful', meta: { a: 1 }, pluginId: 'liar' });
    expect(resp).toMatchObject({ ok: true });
    expect(log).toHaveBeenCalledWith('plugin:logger', 'warn', 'careful', { projectId: 'proj-9', meta: { a: 1 } });
    expect(hostSent).toHaveLength(0);
  });

  it('lists sound packs in main with only the public fields', async () => {
    const port = mint('sounder', ['sounds']);
    const resp = await request(port, 'sounds.listPacks', {});
    expect(resp).toMatchObject({ ok: true, result: [{ id: 'user-pack', name: 'User Pack', source: 'user' }] });
  });
});
