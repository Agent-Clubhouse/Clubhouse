/**
 * In-frame host-state behaviour for isolated plugins (#4939 step 6):
 * sync getters read the pushed snapshot, command handlers stay in the frame
 * and run on host dispatch, host events reach `events.on` handlers, and theme
 * CSS variables are applied (sanitized).
 */
import { describe, it, expect, vi } from 'vitest';
import type { PluginContext, PluginManifest, PluginPermission } from '../../../shared/plugin-types';
import { installRuntimeBootstrap, sanitizeThemeVars, type RuntimeBootstrapWindowLike } from './runtime-bootstrap';
import {
  createIsolatedPluginAPI,
  IsolatedHostDispatch,
  IsolatedReadModelStore,
  type IsolatedMessagePortLike,
} from './sdk-proxy';

const ALL: PluginPermission[] = ['projects', 'agents', 'commands', 'events', 'theme', 'notifications'];

function manifest(permissions: PluginPermission[] = ALL): PluginManifest {
  return {
    id: 'frame-plugin',
    name: 'Frame Plugin',
    version: '1.0.0',
    engine: { api: 0.9 },
    scope: 'project',
    permissions,
  };
}

function ctx(): PluginContext {
  return {
    pluginId: 'frame-plugin',
    pluginPath: '/plugins/frame-plugin',
    scope: 'project',
    projectId: 'p1',
    projectPath: '/projects/one',
    subscriptions: [],
    settings: {},
  };
}

function transport() {
  return {
    call: vi.fn(async () => undefined),
    notify: vi.fn(),
  };
}

describe('sync getters read the pushed read-model', () => {
  it('returns snapshot data, and follows diffs', () => {
    const readModel = new IsolatedReadModelStore({
      title: 'Frame Plugin',
      projects: [{ id: 'p1', name: 'one', path: '/projects/one' }],
      activeProject: { id: 'p1', name: 'one', path: '/projects/one' },
      agents: [{ id: 'a1', name: 'alpha', kind: 'durable', status: 'running', color: 'blue', projectId: 'p1' }] as never,
      completedAgents: [
        { id: 'q1', projectId: 'p1', name: 'q', mission: 'm', summary: null, filesModified: [], exitCode: 0, completedAt: 1 },
        { id: 'q2', projectId: 'p2', name: 'q', mission: 'm', summary: null, filesModified: [], exitCode: 0, completedAt: 1 },
      ] as never,
      detailedStatuses: { a1: { state: 'working', message: 'busy' } as never },
      commandBindings: { run: 'Meta+K' },
      theme: { id: 'night', name: 'Night', type: 'dark', colors: { accent: '#fff' }, hljs: {}, terminal: {} },
    });
    const api = createIsolatedPluginAPI(ctx(), 'project', manifest(), { transport: transport(), readModel });

    expect(api.projects.list()).toEqual([{ id: 'p1', name: 'one', path: '/projects/one' }]);
    expect(api.projects.getActive()).toMatchObject({ id: 'p1' });
    expect(api.agents.list().map((a) => a.id)).toEqual(['a1']);
    expect(api.agents.listCompleted().map((a) => a.id)).toEqual(['q1']);
    expect(api.agents.listCompleted('p2').map((a) => a.id)).toEqual(['q2']);
    expect(api.agents.getDetailedStatus('a1')).toMatchObject({ state: 'working' });
    expect(api.commands.getBinding('run')).toBe('Meta+K');
    expect(api.theme.getCurrent().id).toBe('night');
    expect(api.theme.getColor('accent')).toBe('#fff');
    expect(api.window.getTitle()).toBe('Frame Plugin');
    expect(api.context).toEqual({ mode: 'project', projectId: 'p1', projectPath: '/projects/one' });

    const statusCb = vi.fn();
    api.agents.onStatusChange(statusCb);
    readModel.update({
      agents: [{ id: 'a1', name: 'alpha', kind: 'durable', status: 'sleeping', color: 'blue', projectId: 'p1' }] as never,
      title: 'Renamed',
    });
    expect(statusCb).toHaveBeenCalledWith('a1', 'sleeping', 'running');
    expect(api.window.getTitle()).toBe('Renamed');
  });

  it('has nothing to read for a field the host withheld', () => {
    const readModel = new IsolatedReadModelStore({ title: 'Frame Plugin' });
    const api = createIsolatedPluginAPI(ctx(), 'project', manifest(), { transport: transport(), readModel });
    expect(api.agents.list()).toEqual([]);
    expect(api.projects.list()).toEqual([]);
    expect(api.commands.getBinding('run')).toBeNull();
  });
});

describe('commands and events stay in the frame', () => {
  it('register keeps the handler local and sends only the command ID', async () => {
    const t = transport();
    const hostDispatch = new IsolatedHostDispatch();
    const api = createIsolatedPluginAPI(ctx(), 'project', manifest(), { transport: t, hostDispatch });
    const handler = vi.fn();
    const d = api.commands.register('run', handler);
    expect(t.notify).toHaveBeenCalledWith('commands.register', { commandId: 'run' });

    await hostDispatch.runCommand('run', [1, 2]);
    expect(handler).toHaveBeenCalledWith(1, 2);

    d.dispose();
    expect(t.notify).toHaveBeenCalledWith('commands.unregister', { commandId: 'run' });
    await expect(hostDispatch.runCommand('run', [])).rejects.toThrow('Command not found');
  });

  it('a replaced handler\'s old disposable does not unregister the new one', () => {
    const t = transport();
    const hostDispatch = new IsolatedHostDispatch();
    const api = createIsolatedPluginAPI(ctx(), 'project', manifest(), { transport: t, hostDispatch });
    const first = api.commands.register('run', vi.fn());
    api.commands.registerWithHotkey('run', 'Run', vi.fn(), 'Meta+K');
    t.notify.mockClear();
    first.dispose();
    expect(t.notify).not.toHaveBeenCalled();
    expect(hostDispatch.hasCommand('run')).toBe(true);
  });

  it('events.on subscribes once per event and unsubscribes after the last handler', () => {
    const t = transport();
    const hostDispatch = new IsolatedHostDispatch();
    const api = createIsolatedPluginAPI(ctx(), 'project', manifest(), { transport: t, hostDispatch });
    const h1 = vi.fn();
    const h2 = vi.fn();
    const d1 = api.events.on('agent:completed', h1);
    const d2 = api.events.on('agent:completed', h2);
    expect(t.notify.mock.calls.filter(([m]) => m === 'events.on')).toHaveLength(1);

    hostDispatch.emitEvent('agent:completed', [{ agentId: 'a1' }]);
    expect(h1).toHaveBeenCalledWith({ agentId: 'a1' });
    expect(h2).toHaveBeenCalledWith({ agentId: 'a1' });

    d1.dispose();
    d1.dispose();
    expect(t.notify).not.toHaveBeenCalledWith('events.off', expect.anything());
    d2.dispose();
    expect(t.notify).toHaveBeenCalledWith('events.off', { event: 'agent:completed' });
  });

  it('showConfirm forwards its options', async () => {
    const t = transport();
    const api = createIsolatedPluginAPI(ctx(), 'project', manifest(), { transport: t });
    await api.ui.showConfirm('Delete?', { destructive: true });
    expect(t.call).toHaveBeenCalledWith('ui.showConfirm', { message: 'Delete?', options: { destructive: true } });
  });
});

describe('runtime bootstrap host dispatch', () => {
  function setup() {
    const listeners = new Set<(event: MessageEvent) => void>();
    const posted: unknown[] = [];
    const parent = { postMessage: (msg: unknown) => { posted.push(msg); } };
    const win: RuntimeBootstrapWindowLike = {
      parent,
      addEventListener: (_t, cb) => { listeners.add(cb); },
      removeEventListener: (_t, cb) => { listeners.delete(cb); },
    };
    const dispatch = (data: unknown, source: unknown = parent, ports: unknown[] = []) => {
      for (const cb of listeners) cb({ data, source, ports } as unknown as MessageEvent);
    };
    const port: IsolatedMessagePortLike = {
      postMessage: vi.fn(),
      start: vi.fn(),
      close: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const applied: Array<Record<string, string>> = [];
    const handler = vi.fn();
    const eventHandler = vi.fn();
    installRuntimeBootstrap({
      win,
      loadReactRuntime: () => {},
      applyThemeVars: (vars) => { applied.push(vars); },
      importModule: async () => ({
        activate: (_c, api) => {
          api.commands.register('go', handler);
          api.commands.register('fails', () => { throw new Error('nope'); });
          api.events.on('agent:spawned', eventHandler);
        },
      }),
    });
    dispatch({
      type: 'clubhouse-isolated:bootstrap',
      activationId: 'act-1',
      entryUrl: 'clubhouse-plugin-sandbox://p-abc/v1/main.js',
      manifest: manifest(),
      context: { pluginId: 'frame-plugin', pluginPath: '/p', scope: 'project', settings: {} },
      mode: 'project',
      snapshot: { settings: {}, title: 't', popouts: [], dataDir: '', workspaceRoot: '' },
    }, parent, [port]);
    return { dispatch, posted, applied, handler, eventHandler, parent };
  }

  it('runs a command on host invoke and reports the result', async () => {
    const t = setup();
    await vi.waitFor(() => expect(t.posted).toContainEqual({ type: 'clubhouse-isolated:activate-ok', activationId: 'act-1' }));

    t.dispatch({ type: 'clubhouse-isolated:command-invoke', activationId: 'act-1', invocationId: 'i1', commandId: 'go', args: ['x'] });
    await vi.waitFor(() => expect(t.posted).toContainEqual({
      type: 'clubhouse-isolated:command-result', activationId: 'act-1', invocationId: 'i1', ok: true,
    }));
    expect(t.handler).toHaveBeenCalledWith('x');

    t.dispatch({ type: 'clubhouse-isolated:command-invoke', activationId: 'act-1', invocationId: 'i2', commandId: 'fails', args: [] });
    await vi.waitFor(() => expect(t.posted).toContainEqual({
      type: 'clubhouse-isolated:command-result', activationId: 'act-1', invocationId: 'i2', ok: false, message: 'nope',
    }));
  });

  it('ignores invokes for another activation or from a non-parent source', async () => {
    const t = setup();
    await vi.waitFor(() => expect(t.posted).toContainEqual({ type: 'clubhouse-isolated:activate-ok', activationId: 'act-1' }));
    t.dispatch({ type: 'clubhouse-isolated:command-invoke', activationId: 'act-2', invocationId: 'i1', commandId: 'go', args: [] });
    t.dispatch({ type: 'clubhouse-isolated:command-invoke', activationId: 'act-1', invocationId: 'i1', commandId: 'go', args: [] }, {});
    t.dispatch({ type: 'clubhouse-isolated:event', activationId: 'act-1', event: 'agent:spawned', args: [] }, {});
    await Promise.resolve();
    await Promise.resolve();
    expect(t.handler).not.toHaveBeenCalled();
    expect(t.eventHandler).not.toHaveBeenCalled();
  });

  it('delivers host events and applies sanitized theme variables', async () => {
    const t = setup();
    await vi.waitFor(() => expect(t.posted).toContainEqual({ type: 'clubhouse-isolated:activate-ok', activationId: 'act-1' }));
    t.dispatch({ type: 'clubhouse-isolated:event', activationId: 'act-1', event: 'agent:spawned', args: [{ agentId: 'a9' }] });
    expect(t.eventHandler).toHaveBeenCalledWith({ agentId: 'a9' });

    t.dispatch({
      type: 'clubhouse-isolated:theme-vars',
      activationId: 'act-1',
      vars: { '--ctp-base': '30 30 46', 'color': 'red', '--x;y': 'z', '--ok': 5 },
    });
    expect(t.applied).toEqual([{ '--ctp-base': '30 30 46' }]);
  });
});

describe('sanitizeThemeVars', () => {
  it('keeps only bounded CSS custom properties', () => {
    expect(sanitizeThemeVars(null)).toEqual({});
    expect(sanitizeThemeVars(['--a'])).toEqual({});
    expect(sanitizeThemeVars({ '--a': 'x'.repeat(3000), '--b': 'ok' })).toEqual({ '--b': 'ok' });
  });
});
