/**
 * Unit tests for the in-frame runtime bootstrap (`runtime-bootstrap.ts`, #4939 step 4).
 *
 * Verifies:
 * - Strict startup order: latch first port -> load React runtime -> build SDK proxy -> import main -> activate()
 * - One-shot port latch (second port is closed and ignored)
 * - Source validation (messages not from `window.parent` are ignored)
 * - Module-load and `activate()` error reporting
 * - Clean deactivation (reverse subscription disposal + `deactivate()` + port close)
 * - Permission violation forwarding to `window.parent`
 */
import { describe, it, expect, vi } from 'vitest';
import type { PluginManifest } from '../../../shared/plugin-types';
import { installRuntimeBootstrap, type RuntimeBootstrapWindowLike } from './runtime-bootstrap';
import type { IsolatedMessagePortLike } from './sdk-proxy';

function createMockPort() {
  const close = vi.fn();
  const start = vi.fn();
  const postMessage = vi.fn();
  const port: IsolatedMessagePortLike = {
    postMessage,
    start,
    close,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  return { port, close, start, postMessage };
}

function createMockWindow() {
  const listeners = new Set<(event: MessageEvent) => void>();
  const parentPosted: Array<{ msg: unknown; targetOrigin: string }> = [];
  const parent = {
    postMessage: (msg: unknown, targetOrigin: string) => {
      parentPosted.push({ msg, targetOrigin });
    },
  };
  const win: RuntimeBootstrapWindowLike = {
    parent,
    addEventListener: (_type, cb) => { listeners.add(cb); },
    removeEventListener: (_type, cb) => { listeners.delete(cb); },
  };
  const dispatch = (event: Partial<MessageEvent>) => {
    for (const cb of listeners) cb(event as MessageEvent);
  };
  return { win, parent, parentPosted, dispatch };
}

const SAMPLE_MANIFEST: PluginManifest = {
  id: 'sample-isolated',
  name: 'Sample Isolated',
  version: '1.0.0',
  engine: { api: 0.9 },
  scope: 'app',
  permissions: [],
};

function makeBootstrapMessage(activationId = 'act-1') {
  return {
    type: 'clubhouse-isolated:bootstrap' as const,
    activationId,
    entryUrl: 'clubhouse-plugin-sandbox://p-abc123/v1/dist/main.js',
    manifest: SAMPLE_MANIFEST,
    context: {
      pluginId: 'sample-isolated',
      pluginPath: '/plugins/sample-isolated',
      scope: 'app' as const,
      settings: { k: 'v' },
    },
    mode: 'app' as const,
    snapshot: {
      settings: { k: 'v' },
      title: 'Sample Isolated',
      popouts: [],
      dataDir: '/data/sample-isolated/files',
      workspaceRoot: '/data/sample-isolated/workspace',
    },
  };
}

describe('installRuntimeBootstrap (#4939 step 4)', () => {
  it('latches only the first port, loads React, builds API, and only then imports main and calls activate', async () => {
    const order: string[] = [];
    const { win, parent, parentPosted, dispatch } = createMockWindow();
    const firstPort = createMockPort();
    const secondPort = createMockPort();

    const handle = installRuntimeBootstrap({
      win,
      loadReactRuntime: () => {
        order.push('react');
      },
      createApi: (ctx, mode, manifest, transport, readModel, onViolation) => {
        order.push('api');
        expect(ctx.pluginId).toBe('sample-isolated');
        expect(mode).toBe('app');
        expect(manifest.id).toBe('sample-isolated');
        expect(transport).toBeDefined();
        expect(readModel).toBeDefined();
        expect(typeof onViolation).toBe('function');
        return { context: { mode: 'app' } } as never;
      },
      importModule: async (url) => {
        order.push(`import:${url}`);
        return {
          activate: async (ctx, api) => {
            order.push(`activate:${ctx.pluginId}:${api.context.mode}`);
          },
        };
      },
    });

    // Immediately announces readiness
    expect(parentPosted).toEqual([{ msg: { type: 'clubhouse-isolated:frame-ready' }, targetOrigin: '*' }]);
    expect(handle.isPortLatched()).toBe(false);

    // Ignores messages from non-parent sources
    dispatch({
      source: {} as MessageEventSource,
      data: makeBootstrapMessage('spoofed'),
      ports: [secondPort.port as unknown as MessagePort],
    });
    expect(handle.isPortLatched()).toBe(false);
    expect(order).toEqual([]);

    // First real parent bootstrap message latches port1
    dispatch({
      source: parent as unknown as MessageEventSource,
      data: makeBootstrapMessage('act-1'),
      ports: [firstPort.port as unknown as MessagePort],
    });

    // Second port handoff is immediately closed and ignored
    dispatch({
      source: parent as unknown as MessageEventSource,
      data: makeBootstrapMessage('act-2'),
      ports: [secondPort.port as unknown as MessagePort],
    });

    await vi.waitFor(() => {
      expect(parentPosted).toContainEqual({
        msg: { type: 'clubhouse-isolated:activate-ok', activationId: 'act-1' },
        targetOrigin: '*',
      });
    });

    expect(handle.isPortLatched()).toBe(true);
    expect(handle.getPortRelayCount()).toBe(2);
    expect(handle.getActivationId()).toBe('act-1');
    expect(firstPort.start).toHaveBeenCalledTimes(1);
    expect(firstPort.close).not.toHaveBeenCalled();
    expect(secondPort.close).toHaveBeenCalledTimes(1);
    expect(order).toEqual([
      'react',
      'api',
      'import:clubhouse-plugin-sandbox://p-abc123/v1/dist/main.js',
      'activate:sample-isolated:app',
    ]);

    handle.dispose();
  });

  it('reports module load failures and activate() throws distinctly', async () => {
    const { win, parent, parentPosted, dispatch } = createMockWindow();
    const port1 = createMockPort();

    const handle = installRuntimeBootstrap({
      win,
      loadReactRuntime: () => {},
      importModule: async () => {
        throw new Error('Failed to fetch ./missing.js');
      },
    });

    dispatch({
      source: parent as unknown as MessageEventSource,
      data: makeBootstrapMessage('act-err'),
      ports: [port1.port as unknown as MessagePort],
    });

    await vi.waitFor(() => {
      expect(parentPosted.some((p) => (p.msg as { type: string }).type === 'clubhouse-isolated:activate-error')).toBe(true);
    });

    const errEvent = parentPosted.find((p) => (p.msg as { type: string }).type === 'clubhouse-isolated:activate-error')!;
    expect(errEvent.msg).toMatchObject({
      type: 'clubhouse-isolated:activate-error',
      activationId: 'act-err',
      phase: 'module',
      message: 'Failed to fetch ./missing.js',
    });

    handle.dispose();
  });

  it('forwards permission violations to window.parent when plugin invokes an undeclared API', async () => {
    const { win, parent, parentPosted, dispatch } = createMockWindow();
    const port1 = createMockPort();

    const handle = installRuntimeBootstrap({
      win,
      loadReactRuntime: () => {},
      importModule: async () => ({
        activate: (_ctx, api) => {
          api.storage.global.read('secret');
        },
      }),
    });

    dispatch({
      source: parent as unknown as MessageEventSource,
      data: makeBootstrapMessage('act-perm'),
      ports: [port1.port as unknown as MessagePort],
    });

    await vi.waitFor(() => {
      expect(parentPosted.some((p) => (p.msg as { type: string }).type === 'clubhouse-isolated:activate-error')).toBe(true);
    });

    expect(parentPosted).toContainEqual({
      msg: {
        type: 'clubhouse-isolated:permission-violation',
        activationId: 'act-perm',
        pluginId: 'sample-isolated',
        permission: 'storage',
        apiName: 'storage',
      },
      targetOrigin: '*',
    });
    expect(parentPosted.find((p) => (p.msg as { type: string }).type === 'clubhouse-isolated:activate-error')?.msg).toMatchObject({
      phase: 'activate',
      message: "Plugin 'sample-isolated' requires 'storage' permission to use api.storage",
    });

    handle.dispose();
  });

  it('disposes subscriptions in reverse order, calls deactivate(), and closes port on deactivate message', async () => {
    const events: string[] = [];
    const { win, parent, parentPosted, dispatch } = createMockWindow();
    const port1 = createMockPort();

    const handle = installRuntimeBootstrap({
      win,
      loadReactRuntime: () => {},
      importModule: async () => ({
        activate: (ctx) => {
          ctx.subscriptions.push({ dispose: () => events.push('sub-1') });
          ctx.subscriptions.push({ dispose: () => events.push('sub-2') });
        },
        deactivate: async () => {
          events.push('deactivate');
        },
      }),
    });

    dispatch({
      source: parent as unknown as MessageEventSource,
      data: makeBootstrapMessage('act-deact'),
      ports: [port1.port as unknown as MessagePort],
    });

    await vi.waitFor(() => {
      expect(parentPosted).toContainEqual({
        msg: { type: 'clubhouse-isolated:activate-ok', activationId: 'act-deact' },
        targetOrigin: '*',
      });
    });

    dispatch({
      source: parent as unknown as MessageEventSource,
      data: { type: 'clubhouse-isolated:deactivate', activationId: 'act-deact' },
    });

    await vi.waitFor(() => {
      expect(parentPosted).toContainEqual({
        msg: { type: 'clubhouse-isolated:deactivate-done', activationId: 'act-deact' },
        targetOrigin: '*',
      });
    });

    expect(events).toEqual(['sub-2', 'sub-1', 'deactivate']);
    expect(port1.close).toHaveBeenCalledTimes(1);
    handle.dispose();
  });
});
