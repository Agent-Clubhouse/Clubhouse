/**
 * Permission-filtered read-models for isolated plugins (#4939 step 6).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { PluginManifest, PluginPermission } from '../../../shared/plugin-types';
import { pluginHotkeyRegistry } from '../plugin-hotkeys';
import { usePluginStore } from '../plugin-store';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import type { ActiveIsolatedFrameInfo, IsolatedFrameLifecycleListener } from './frame-host';
import {
  buildIsolatedReadModel,
  filterReadModelByPermission,
  IsolatedReadModelPublisher,
  manifestGrants,
  projectsApiAvailable,
  READ_MODEL_FIELD_PERMISSIONS,
} from './read-model';

function manifest(permissions: PluginPermission[], extra: Partial<PluginManifest> = {}): PluginManifest {
  return {
    id: 'reader',
    name: 'Reader',
    version: '1.0.0',
    engine: { api: 0.9 },
    scope: 'app',
    permissions,
    contributes: { help: {} },
    ...extra,
  };
}

describe('manifestGrants', () => {
  it('a parent never satisfies a child', () => {
    expect(manifestGrants(manifest(['files']), 'files.watch')).toBe(false);
    expect(manifestGrants(manifest(['agents']), 'agents.free-agent-mode')).toBe(false);
  });

  it('a child needs its parent too', () => {
    expect(manifestGrants(manifest(['files.watch']), 'files.watch')).toBe(false);
    expect(manifestGrants(manifest(['files', 'files.watch']), 'files.watch')).toBe(true);
  });

  it('is false without a manifest or permissions', () => {
    expect(manifestGrants(undefined, 'agents')).toBe(false);
    expect(manifestGrants({ permissions: undefined as never }, 'agents')).toBe(false);
  });
});

describe('filterReadModelByPermission', () => {
  const full = {
    title: 'T',
    projects: [{ id: 'p1', name: 'one', path: '/one' }],
    activeProject: null,
    agents: [],
    completedAgents: [],
    detailedStatuses: {},
    orchestrators: [],
    commandBindings: { run: 'Meta+K' },
    theme: { id: 'x', name: 'X', type: 'dark' as const, colors: {}, hljs: {}, terminal: {} },
  };

  it('has no agents snapshot without the agents permission', () => {
    const out = filterReadModelByPermission(manifest(['projects', 'theme', 'commands']), full);
    expect(out).not.toHaveProperty('agents');
    expect(out).not.toHaveProperty('completedAgents');
    expect(out).not.toHaveProperty('detailedStatuses');
    expect(out).not.toHaveProperty('orchestrators');
    expect(out).toHaveProperty('projects');
  });

  it('keeps only ungated fields with no permissions', () => {
    expect(Object.keys(filterReadModelByPermission(manifest([]), full))).toEqual(['title']);
  });

  it('keeps every field when all permissions are granted', () => {
    const out = filterReadModelByPermission(manifest(['projects', 'agents', 'commands', 'theme']), full);
    expect(Object.keys(out).sort()).toEqual(Object.keys(READ_MODEL_FIELD_PERMISSIONS).sort());
  });

  it('a child permission does not grant the parent field', () => {
    const out = filterReadModelByPermission(manifest(['agents.free-agent-mode' as PluginPermission]), full);
    expect(out).not.toHaveProperty('agents');
  });
});

describe('buildIsolatedReadModel', () => {
  beforeEach(() => {
    pluginHotkeyRegistry.clear();
    useProjectStore.setState({ projects: [{ id: 'p1', name: 'one', path: '/projects/one' }], activeProjectId: 'p1' } as never);
    useAgentStore.setState({
      agents: {
        a1: { id: 'a1', projectId: 'p1', name: 'alpha', kind: 'durable', status: 'running', color: 'blue' },
        a2: { id: 'a2', projectId: 'p2', name: 'beta', kind: 'durable', status: 'sleeping', color: 'red' },
      },
    } as never);
    usePluginStore.setState({ pluginTitles: {} } as never);
  });

  it('returns snapshot data matching the in-process getters', () => {
    pluginHotkeyRegistry.register('reader', 'run', 'Run', () => {}, 'Meta+Shift+1');
    const out = buildIsolatedReadModel({
      pluginId: 'reader',
      projectId: 'p1',
      projectPath: '/projects/one',
      manifest: manifest(['projects', 'agents', 'commands', 'theme']),
    });
    expect(out.agents?.map((a) => a.id)).toEqual(['a1']);
    expect(out.projects?.[0]).toMatchObject({ id: 'p1', path: '/projects/one' });
    expect(out.activeProject).toMatchObject({ id: 'p1' });
    expect(out.commandBindings).toEqual({ run: 'Meta+Shift+1' });
    expect(out.theme?.id).toBeTruthy();
    expect(out.detailedStatuses).toHaveProperty('a1');
    expect(out.title).toBe('Reader');
  });

  it('withholds projects from project plugins below API 0.8, as in-process', () => {
    const perms: PluginPermission[] = ['projects'];
    const old = buildIsolatedReadModel({
      pluginId: 'reader', projectId: 'p1', manifest: manifest(perms, { scope: 'project', engine: { api: 0.7 } }),
    });
    expect(old).not.toHaveProperty('projects');
    expect(old).not.toHaveProperty('activeProject');
    const current = buildIsolatedReadModel({
      pluginId: 'reader', projectId: 'p1', manifest: manifest(perms, { scope: 'project', engine: { api: 0.8 } }),
    });
    expect(current).toHaveProperty('projects');
    expect(projectsApiAvailable({ scope: 'dual', engine: { api: 0.7 } })).toBe(true);
    expect(projectsApiAvailable({ scope: 'app', engine: { api: 0.7 } })).toBe(true);
  });

  it('never reads a denied store into the snapshot', () => {
    const out = buildIsolatedReadModel({ pluginId: 'reader', manifest: manifest(['theme']) });
    expect(Object.keys(out).sort()).toEqual(['theme', 'title']);
  });

  it('uses the dynamic title, else the manifest tab title', () => {
    const m = manifest([], { contributes: { help: {}, tab: { label: 'Tab Label' } } as never });
    expect(buildIsolatedReadModel({ pluginId: 'reader', manifest: m }).title).toBe('Tab Label');
    usePluginStore.getState().setPluginTitle('reader', 'Dynamic');
    expect(buildIsolatedReadModel({ pluginId: 'reader', manifest: m }).title).toBe('Dynamic');
  });
});

describe('IsolatedReadModelPublisher', () => {
  function setup(initial: Record<string, unknown>) {
    let current = { ...initial };
    let vars: Record<string, string> = { '--ctp-base': '1 2 3' };
    let onHostChange: () => void = () => {};
    const listeners = new Set<IsolatedFrameLifecycleListener>();
    const frame: ActiveIsolatedFrameInfo = {
      contextKey: 'reader',
      activationId: 'act-1',
      pluginId: 'reader',
      manifest: manifest(['agents']),
    };
    const frames: ActiveIsolatedFrameInfo[] = [];
    const posted: Array<Record<string, unknown>> = [];
    const publisher = new IsolatedReadModelPublisher({
      frameHost: {
        listActiveFrames: () => frames,
        postToFrame: (_key, message) => { posted.push(message); return true; },
        addLifecycleListener: (l) => { listeners.add(l); return () => listeners.delete(l); },
      },
      build: () => current,
      buildThemeVars: () => vars,
      subscribeHostState: (cb) => { onHostChange = cb; return () => { onHostChange = () => {}; }; },
      schedule: (fn) => fn(),
    });
    publisher.start();
    return {
      publisher,
      posted,
      activate: () => {
        publisher.bootstrapSnapshot({ ...frame });
        frames.push(frame);
        for (const l of listeners) l.onFrameActivated?.(frame);
      },
      change: (next: Record<string, unknown>) => { current = next; onHostChange(); },
      setVars: (next: Record<string, string>) => { vars = next; onHostChange(); },
      /** Replace the frame with a new activation under the same context key. */
      reactivate: (activationId: string) => {
        const next = { ...frame, activationId };
        publisher.bootstrapSnapshot(next);
        frames.splice(0, frames.length, next);
        for (const l of listeners) l.onFrameActivated?.(next);
        return next;
      },
      removed: (info: ActiveIsolatedFrameInfo) => { for (const l of listeners) l.onFrameRemoved?.(info); },
      frame,
    };
  }

  it('a stale activation\'s removal keeps the newer activation\'s baseline', () => {
    const t = setup({ title: 'T', agents: [] });
    t.activate();
    t.reactivate('act-2');
    t.removed(t.frame); // late removal of act-1
    t.posted.length = 0;
    t.change({ title: 'T', agents: [] });
    // Baseline for act-2 survived: nothing re-sent, theme vars not re-forced.
    expect(t.posted).toEqual([]);
  });

  it('pushes theme variables on activation and nothing already in the bootstrap snapshot', () => {
    const t = setup({ title: 'T', agents: [] });
    t.activate();
    expect(t.posted).toEqual([{ type: 'clubhouse-isolated:theme-vars', vars: { '--ctp-base': '1 2 3' } }]);
  });

  it('pushes only the fields that changed', () => {
    const t = setup({ title: 'T', agents: [] });
    t.activate();
    t.posted.length = 0;
    t.change({ title: 'T', agents: [{ id: 'a1', status: 'running' }] });
    expect(t.posted).toEqual([{
      type: 'clubhouse-isolated:snapshot-update',
      snapshot: { agents: [{ id: 'a1', status: 'running' }] },
    }]);
    t.posted.length = 0;
    t.change({ title: 'T', agents: [{ id: 'a1', status: 'running' }] });
    expect(t.posted).toEqual([]);
  });

  it('pushes theme variables again only when they change', () => {
    const t = setup({ title: 'T' });
    t.activate();
    t.posted.length = 0;
    t.setVars({ '--ctp-base': '1 2 3' });
    expect(t.posted).toEqual([]);
    t.setVars({ '--ctp-base': '9 9 9' });
    expect(t.posted).toEqual([{ type: 'clubhouse-isolated:theme-vars', vars: { '--ctp-base': '9 9 9' } }]);
  });

  it('stops pushing after stop()', () => {
    const t = setup({ title: 'T' });
    t.activate();
    t.publisher.stop();
    t.posted.length = 0;
    t.change({ title: 'Other' });
    expect(t.posted).toEqual([]);
    expect(vi.isMockFunction(t.publisher.flush)).toBe(false);
  });
});
