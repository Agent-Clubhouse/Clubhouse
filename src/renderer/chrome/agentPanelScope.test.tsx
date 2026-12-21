import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { useDispatcherStore } from '../features/dispatcher/dispatcherStore';
import { DISPATCHER_PROJECT_ID } from '../../shared/dispatcher-types';
import { DISPATCHER_PANEL_SURFACES } from './agentPanelStore';
import { useAgentPanelScope } from './agentPanelScope';
import { AgentPanelShell } from './AgentPanelShell';
import { ChromeTitleBar } from './ChromeTitleBar';
import { panelScopeKey, useAgentPanelStore } from './agentPanelStore';
import { useChromeFlagStore } from './chromeFlag';
import { getCommandActions } from '../features/command-palette/command-actions';
import { useChromeStore } from './chromeStore';
import { useUIStore } from '../stores/uiStore';
import { useProjectStore } from '../stores/projectStore';
import { useAgentStore } from '../stores/agentStore';
import { useQuickAgentStore } from '../stores/quickAgentStore';
import { useRemoteProjectStore } from '../stores/remoteProjectStore';
import { useAnnexClientStore } from '../stores/annexClientStore';
import { useWelcomeTourStore } from '../features/welcome-tour/welcomeTourStore';
beforeEach(() => {
  useDispatcherStore.setState({ state: null, project: null });
  useChromeFlagStore.setState({ enabled: true });
  useAgentPanelStore.setState({ panels: {}, activeScope: null });
  useUIStore.setState({ explorerTab: 'agents', dispatcherOpen: false, activeHostId: null });
  useProjectStore.setState({ activeProjectId: 'p' });
  useAgentStore.setState({ activeAgentId: 'a', agentSettingsOpenFor: null, agents: { a: { id: 'a', projectId: 'p', kind: 'durable' } as never } });
  useChromeStore.setState({ projectScopeId: null, newAgent: null });
  useQuickAgentStore.setState({ selectedCompletedId: null });
  useWelcomeTourStore.setState({ open: false });
  useRemoteProjectStore.setState({ remoteAgents: {} });
  useAnnexClientStore.setState({ satellites: [] });
});
afterEach(() => { cleanup(); useChromeFlagStore.setState({ enabled: false }); });
describe('agent panel eligibility and identity', () => {
  it('resolves the local Dispatcher chat synthetic project independently of selected project, agent and host', () => {
    useUIStore.setState({ dispatcherOpen: true, activeHostId: 'remote-host' });
    useProjectStore.setState({ activeProjectId: null });
    useAgentStore.setState({ activeAgentId: null });
    const hook = renderHook(() => useAgentPanelScope());
    expect(hook.result.current).toBeNull();
    act(() => useDispatcherStore.setState({ project: { id: DISPATCHER_PROJECT_ID, name: 'Dispatcher', path: '/chat' },
      state: { chatAgentId: 'chat', agentId: 'controller' } as never }));
    expect(hook.result.current).toEqual({ hostId: 'local', projectId: DISPATCHER_PROJECT_ID, agentId: 'chat', allowedSurfaces: DISPATCHER_PANEL_SURFACES });
    useAgentPanelStore.getState().setActiveScope(hook.result.current);
    expect(getCommandActions().filter(action => action.id.startsWith('panel-surface-')).map(action => action.id)).toEqual(['panel-surface-4', 'panel-surface-5']);
    act(() => useUIStore.setState({ dispatcherOpen: false }));
    expect(hook.result.current).toBeNull();
  });
  it('restores an ordinary helper scope without restrictions after leaving the Dispatcher', () => {
    useUIStore.setState({ dispatcherOpen: true });
    useDispatcherStore.setState({ project: { id: DISPATCHER_PROJECT_ID, name: 'Dispatcher', path: '/chat' },
      state: { chatAgentId: 'chat' } as never });
    const hook = renderHook(() => useAgentPanelScope());
    expect(hook.result.current?.allowedSurfaces).toEqual(['browser', 'artifacts']);
    act(() => useUIStore.setState({ dispatcherOpen: false }));
    expect(hook.result.current).toEqual({ hostId: 'local', projectId: 'p', agentId: 'a' });
  });
  it('supports never-networked local installs without depending on activeHostId', () => {
    useUIStore.setState({ activeHostId: 'unrelated-host' });
    expect(renderHook(() => useAgentPanelScope()).result.current).toEqual({ hostId: 'local', projectId: 'p', agentId: 'a' });
  });
  it.each(['settings', 'help', 'plugin:canvas', 'plugin:app:canvas', 'plugin:app:group-projects'])('hides panel actions on %s', explorerTab => {
    useUIStore.setState({ explorerTab });
    expect(renderHook(() => useAgentPanelScope()).result.current).toBeNull();
  });
  it('keeps Quick Agent and completed quick-agent views unchanged', () => {
    useAgentStore.setState({ agents: { a: { id: 'a', projectId: 'p', kind: 'quick' } as never } });
    expect(renderHook(() => useAgentPanelScope()).result.current).toBeNull();
    useAgentStore.setState({ agents: { a: { id: 'a', projectId: 'p', kind: 'durable' } as never } });
    useQuickAgentStore.setState({ selectedCompletedId: 'quick' });
    expect(renderHook(() => useAgentPanelScope()).result.current).toBeNull();
  });
  it('hides on project root, agent Settings and New agent pages', () => {
    useChromeStore.setState({ projectScopeId: 'p' });
    expect(renderHook(() => useAgentPanelScope()).result.current).toBeNull();
    useChromeStore.setState({ projectScopeId: null });
    useAgentStore.setState({ agentSettingsOpenFor: 'a' });
    expect(renderHook(() => useAgentPanelScope()).result.current).toBeNull();
    useAgentStore.setState({ agentSettingsOpenFor: null });
    useChromeStore.setState({ newAgent: { seq: 1, kind: 'durable' } as never });
    expect(renderHook(() => useAgentPanelScope()).result.current).toBeNull();
  });
  it('removes panel controls for a popped-out agent and restores its panel on pop-back-in', async () => {
    let popoutsChanged: (() => void) | undefined;
    const listPopouts = vi.fn<typeof window.clubhouse.window.listPopouts>().mockResolvedValue([]);
    window.clubhouse.window.listPopouts = listPopouts;
    window.clubhouse.window.onPopoutsChanged = callback => { popoutsChanged = callback; return () => { popoutsChanged = undefined; }; };
    function AgentView() {
      const scope = useAgentPanelScope();
      return <><ChromeTitleBar /><AgentPanelShell scope={scope}><div>Agent chat</div></AgentPanelShell></>;
    }
    render(<AgentView />);
    await waitFor(() => expect(listPopouts).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('button', { name: /^Browser$/ }));
    const key = panelScopeKey({ hostId: 'local', projectId: 'p', agentId: 'a' });
    const saved = useAgentPanelStore.getState().panels[key];
    listPopouts.mockResolvedValue([{ windowId: 1, params: { type: 'agent', agentId: 'a', projectId: 'p' } }]);
    await act(async () => { popoutsChanged?.(); });
    expect(screen.queryByRole('toolbar', { name: 'Agent panel surfaces' })).toBeNull();
    expect(screen.queryByTestId('chrome-panel-toggle')).toBeNull();
    expect(getCommandActions().some(action => action.id === 'toggle-agent-panel' || action.id.startsWith('panel-surface-'))).toBe(false);
    expect(useAgentPanelStore.getState().panels[key]).toEqual(saved);
    listPopouts.mockResolvedValue([]);
    await act(async () => { popoutsChanged?.(); });
    expect(screen.getByRole('toolbar', { name: 'Agent panel surfaces' })).toBeVisible();
    expect(screen.getByTestId('chrome-panel-toggle')).toBeVisible();
    expect(screen.getByRole('button', { name: /^Browser$/ })).toHaveAttribute('aria-pressed', 'true');
    expect(getCommandActions().some(action => action.id === 'toggle-agent-panel')).toBe(true);
    expect(useAgentPanelStore.getState().panels[key]).toEqual(saved);
  });
  it('uses the pinned satellite identity and original ids, refusing missing or mismatched host identity', () => {
    useProjectStore.setState({ activeProjectId: 'remote||routing||p' });
    useAgentStore.setState({ activeAgentId: 'remote||routing||a' });
    useRemoteProjectStore.setState({ remoteAgents: { 'remote||routing||a': { id: 'remote||routing||a', projectId: 'remote||routing||p', kind: 'durable' } as never } });
    expect(renderHook(() => useAgentPanelScope()).result.current).toBeNull();
    useAnnexClientStore.setState({ satellites: [{ id: 'routing', fingerprint: 'PINNED' }] as never });
    expect(renderHook(() => useAgentPanelScope()).result.current).toEqual({ hostId: 'remote:pinned', projectId: 'p', agentId: 'a' });
    useProjectStore.setState({ activeProjectId: 'remote||other||p' });
    expect(renderHook(() => useAgentPanelScope()).result.current).toBeNull();
  });
});
