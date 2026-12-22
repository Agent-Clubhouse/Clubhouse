import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { LegacyPluginSurface } from './LegacyPluginSurface';
import { usePluginStore } from '../plugins/plugin-store';

vi.mock('../panels/PluginContentView', () => ({
  PluginContentView: () => <div>Plugin content</div>,
  PluginErrorBoundary: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('../plugins/plugin-loader', () => ({ getActiveContext: () => ({}) }));
vi.mock('../plugins/plugin-api-factory', () => ({ createPluginAPI: () => ({}) }));
vi.mock('../plugins/plugin-context', () => ({ PluginAPIProvider: ({ children }: { children: ReactNode }) => <>{children}</> }));
const tab = { id: 'notes', label: 'Notes', mode: 'project' as const, layout: 'sidebar-content' as const };
afterEach(() => { cleanup(); usePluginStore.setState({ modules: {} }); });

it('renders no sidebar wrapper for a plugin without a SidebarPanel', () => {
  usePluginStore.setState({ modules: { notes: {} } });
  render(<LegacyPluginSurface tab={tab} />);
  const surface = screen.getByTestId('legacy-plugin-surface-notes');
  expect(surface.children).toHaveLength(1);
  expect(surface.querySelector('.border-b')).toBeNull();
});

it('bounds a plugin SidebarPanel above the content', () => {
  usePluginStore.setState({ modules: { notes: { SidebarPanel: () => <div>Sidebar</div> } } });
  render(<LegacyPluginSurface tab={tab} />);
  expect(screen.getByTestId('legacy-plugin-surface-notes').children).toHaveLength(2);
  expect(screen.getByText('Sidebar').closest('.border-b')).not.toBeNull();
});
