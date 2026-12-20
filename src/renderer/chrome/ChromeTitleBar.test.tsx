import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ChromeTitleBar } from './ChromeTitleBar';
import { useChromeStore } from './chromeStore';
import { useAgentPanelStore } from './agentPanelStore';
import { useUIStore } from '../stores/uiStore';
import { useProjectStore } from '../stores/projectStore';
import { useAgentStore } from '../stores/agentStore';

const platform = window.clubhouse.platform;
const scope = { hostId: 'host', projectId: 'p', agentId: 'a' };
beforeEach(() => {
  window.innerWidth = 1400;
  useUIStore.setState({ explorerTab: 'agents', dispatcherOpen: false });
  useProjectStore.setState({ activeProjectId: 'p', projects: [{ id: 'p', name: 'Project', path: '/project' }] as never });
  useAgentStore.setState({ activeAgentId: null, agentSettingsOpenFor: null });
  useChromeStore.setState({ newAgent: null, sidebarCollapsed: false });
  useAgentPanelStore.setState({ panels: {}, activeScope: scope });
});
afterEach(() => { cleanup(); (window.clubhouse as { platform: string }).platform = platform; });
describe('Chrome title bar without project tabs', () => {
  it('retains drag space, breadcrumb and sidebar control without registering or rendering tabs', () => {
    render(<ChromeTitleBar />);
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByTestId('title-more')).toBeNull();
    expect(screen.getByTestId('chrome-title-bar')).toHaveClass('drag-region');
    expect(screen.getByTestId('title-bar')).toHaveTextContent('Project/Agents');
    fireEvent.click(screen.getByTestId('chrome-sidebar-toggle'));
    expect(useChromeStore.getState().sidebarCollapsed).toBe(true);
  });
  it('toggles the active agent panel and hides its toggle when there is no agent scope', () => {
    render(<ChromeTitleBar />);
    fireEvent.click(screen.getByRole('button', { name: 'Show panel' }));
    expect(screen.getByRole('button', { name: 'Hide panel' })).toHaveAttribute('aria-pressed', 'true');
    act(() => useAgentPanelStore.getState().setActiveScope(null));
    expect(screen.queryByTestId('chrome-panel-toggle')).toBeNull();
  });
  it.each(['darwin', 'win32', 'linux'])('preserves OS control clearance on %s', value => {
    (window.clubhouse as { platform: string }).platform = value;
    render(<ChromeTitleBar />);
    expect(screen.getByTestId('chrome-title-bar')).toHaveClass(value === 'darwin' ? 'pl-[78px]' : 'win-overlay-padding');
    expect(screen.getByTestId('chrome-panel-toggle')).toHaveClass('no-drag');
  });
  it('retains the short breadcrumb below 1100px', () => {
    render(<ChromeTitleBar />);
    act(() => { window.innerWidth = 900; window.dispatchEvent(new Event('resize')); });
    expect(screen.getByTestId('title-bar').textContent).toBe('Agents');
  });
});
