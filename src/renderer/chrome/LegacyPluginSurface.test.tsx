import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { PluginContext, PluginManifest } from '../../shared/plugin-types';
import { LegacyPluginSurface } from './LegacyPluginSurface';
import { activeContexts, activationContextKey } from '../plugins/plugin-starts';
import { setContextManifest } from '../plugins/context-manifests';
import { usePluginStore } from '../plugins/plugin-store';
import { usePluginUpdateStore } from '../stores/pluginUpdateStore';
import { useProjectStore } from '../stores/projectStore';

const tab = { id: 'notes', label: 'Notes', mode: 'project' as const, layout: 'sidebar-content' as const };
const manifest: PluginManifest = {
  id: tab.id, name: tab.label, scope: 'dual', version: '1.0.0', engine: { api: 0.8 },
  contributes: { tab: { label: tab.label } },
};
const projectId = 'remote||sat||p';

function activate(project?: string) {
  const ctx: PluginContext = { pluginId: tab.id, pluginPath: '/notes', scope: 'dual', projectId: project, settings: {}, subscriptions: [] };
  setContextManifest(ctx, manifest);
  activeContexts.set(activationContextKey(tab.id, project), ctx);
}

beforeEach(() => {
  useProjectStore.setState({ activeProjectId: projectId });
  const store = usePluginStore.getState();
  store.registerPlugin(manifest, 'community', '/notes', 'activated');
  store.enableApp(tab.id);
  store.enableForProject(projectId, tab.id);
  store.setPluginModule(tab.id, {
    SidebarPanel: ({ api }) => <div>Sidebar {api.context.mode} {api.context.projectId}</div>,
    MainPanel: ({ api }) => <div>Main {api.context.mode} {api.context.projectId}</div>,
  });
  activate(projectId);
  activate();
});
afterEach(() => {
  cleanup();
  usePluginUpdateStore.setState({ updating: {} });
  activeContexts.delete(tab.id);
  activeContexts.delete(activationContextKey(tab.id, projectId));
  usePluginStore.getState().removePlugin(tab.id);
});

it('renders no sidebar wrapper for a plugin without a SidebarPanel', () => {
  usePluginStore.getState().setPluginModule(tab.id, { MainPanel: () => <div>Content</div> });
  render(<LegacyPluginSurface tab={tab} projectId={projectId} />);
  const surface = screen.getByTestId('legacy-plugin-surface-notes');
  expect(surface.children).toHaveLength(1);
  expect(surface.querySelector('.border-b')).toBeNull();
  expect(screen.getByText('Content')).toBeVisible();
});

it('binds both panels to the same namespaced project and drops both when it no longer matches', () => {
  render(<LegacyPluginSurface tab={tab} projectId={projectId} />);
  expect(screen.getByText(`Sidebar project ${projectId}`).closest('.border-b')).not.toBeNull();
  expect(screen.getByText(`Main project ${projectId}`)).toBeVisible();
  act(() => useProjectStore.setState({ activeProjectId: 'p' }));
  expect(screen.queryByTestId('legacy-plugin-surface-notes')).toBeNull();
});

it('uses the app context for both panels without inheriting the active project', () => {
  render(<LegacyPluginSurface tab={{ ...tab, mode: 'app' }} projectId={projectId} />);
  expect(screen.getByText('Sidebar app')).toBeVisible();
  expect(screen.getByText('Main app')).toBeVisible();
});

it('does not borrow an app context when a project stops, and recovers on reactivation', () => {
  render(<LegacyPluginSurface tab={tab} projectId={projectId} />);
  activeContexts.delete(activationContextKey(tab.id, projectId));
  act(() => usePluginStore.getState().bumpContextRevision());
  expect(screen.queryByText(/^Sidebar/)).toBeNull();
  expect(screen.getByText('Plugin is not activated')).toBeVisible();
  activate(projectId);
  act(() => usePluginStore.getState().bumpContextRevision());
  expect(screen.getByText(`Sidebar project ${projectId}`)).toBeVisible();
  expect(screen.getByText(`Main project ${projectId}`)).toBeVisible();
});

it('takes down both old panels during a hot reload and leaves the original loading host visible', () => {
  render(<LegacyPluginSurface tab={tab} projectId={projectId} />);
  act(() => usePluginUpdateStore.setState({ updating: { notes: 'reloading' } }));
  expect(screen.queryByText(/^Sidebar/)).toBeNull();
  expect(screen.queryByText(/^Main/)).toBeNull();
  expect(screen.getByText(/Reloading plugin/)).toBeVisible();
});
