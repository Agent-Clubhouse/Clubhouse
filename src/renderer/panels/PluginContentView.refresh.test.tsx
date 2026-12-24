import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { PluginContext, PluginManifest } from '../../shared/plugin-types';
import { setContextManifest } from '../plugins/context-manifests';
import { createPluginAPI } from '../plugins/plugin-api-factory';
import { activatePlugin, getActiveContext } from '../plugins/plugin-loader';
import { usePluginStore } from '../plugins/plugin-store';
import { PluginContentView } from './PluginContentView';

vi.mock('../plugins/plugin-loader', () => ({ getActiveContext: vi.fn(), activatePlugin: vi.fn(), hotReloadPlugin: vi.fn() }));
vi.mock('../plugins/plugin-api-factory', () => ({ createPluginAPI: vi.fn() }));

const manifest = (version: string, permissions: PluginManifest['permissions']): PluginManifest =>
  ({ id: 'notes', name: 'Notes', version, engine: { api: 0.9 }, scope: 'app', permissions });

afterEach(() => { cleanup(); usePluginStore.setState({ plugins: {}, modules: {}, appEnabled: [] }); });

it('gives a panel opened after a refresh the manifest its plugin started with', () => {
  const ctx: PluginContext = { pluginId: 'notes', pluginPath: '/plugins/notes', scope: 'app', subscriptions: [], settings: {} };
  const started = manifest('1.0.0', ['storage']);
  setContextManifest(ctx, started);
  vi.mocked(getActiveContext).mockReturnValue(ctx);
  vi.mocked(createPluginAPI).mockReturnValue({} as ReturnType<typeof createPluginAPI>);
  usePluginStore.setState({ modules: { notes: { MainPanel: () => <div>Notes panel</div> } } });
  usePluginStore.getState().registerPlugin(started, 'community', '/plugins/notes', 'activated');
  usePluginStore.getState().registerPlugin(manifest('2.0.0', ['storage', 'commands']), 'community', '/plugins/notes', 'activated');

  render(<PluginContentView pluginId="notes" mode="app" />);

  expect(screen.getByText('Notes panel')).toBeDefined();
  expect(createPluginAPI).toHaveBeenCalledWith(ctx, 'app', started);
});

it.each(['deactivated', 'registered'] as const)('leaves a plugin that is off stopped while its view is open, and starts it once it is on (%s)', async (status) => {
  vi.mocked(getActiveContext).mockReturnValue(undefined);
  vi.mocked(activatePlugin).mockResolvedValue(undefined);
  usePluginStore.getState().registerPlugin(manifest('1.0.0', []), 'community', '/plugins/notes', status);

  render(<PluginContentView pluginId="notes" mode="app" />);
  await act(async () => { usePluginStore.getState().bumpContextRevision(); });

  expect(screen.getByText('Plugin is not activated')).toBeDefined();
  expect(activatePlugin).not.toHaveBeenCalled();

  act(() => { usePluginStore.getState().enableApp('notes'); });
  await waitFor(() => expect(activatePlugin).toHaveBeenCalledWith('notes'));
});
