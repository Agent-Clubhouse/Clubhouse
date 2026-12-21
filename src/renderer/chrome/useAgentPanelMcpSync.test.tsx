import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, renderHook, waitFor, render } from '@testing-library/react';
import { emptyPane, openPane, validatePaneOpen, type PaneCommand } from '../../shared/agent-panel-mcp';
import { DEFAULT_PANEL, panelScopeKey, useAgentPanelStore } from './agentPanelStore';
import { useAgentPanelMcpSync } from './useAgentPanelMcpSync';
import { AgentPanelBrowserSurface } from './AgentPanelBrowserSurface';
const scope = { hostId: 'local', projectId: 'project', agentId: 'caller' };
const key = panelScopeKey(scope);
beforeEach(() => {
 localStorage.clear();
 useAgentPanelStore.setState({ panels: {}, activeScope: null });
 vi.mocked(window.clubhouse.agentPanel.sync).mockResolvedValue(null);
 vi.mocked(window.clubhouse.agentPanel.publish).mockResolvedValue(undefined);
 vi.mocked(window.clubhouse.agentPanel.onCommand).mockReturnValue(() => {});
 vi.mocked(window.clubhouse.panelBrowser.listState).mockResolvedValue([]);
 vi.mocked(window.clubhouse.panelBrowser.onStateChanged).mockReturnValue(() => {});
 vi.mocked(window.clubhouse.panelBrowser.unregisterAgent).mockResolvedValue(undefined);
 vi.mocked(window.clubhouse.panelBrowser.unregisterTab).mockResolvedValue(undefined);
});
afterEach(cleanup);
it.each([true, false])('hydrates queued browser opening against saved Follow=%s and creates a real Browser guest', async follow => {
 useAgentPanelStore.getState().update(scope, { follow, surface: 'files' });
 // This is the host sync response after draining the queued pane_open request.
 const request = validatePaneOpen({ surface: 'browser', url: 'https://example.com/queued' });
 vi.mocked(window.clubhouse.agentPanel.sync).mockImplementation(async (_agentId, state) => openPane(state, request));
 renderHook(() => useAgentPanelMcpSync(scope));
 await waitFor(() => expect(useAgentPanelStore.getState().panels[key].innerTabs.browser?.tabs).toHaveLength(1));
 const state = useAgentPanelStore.getState().panels[key];
 expect(state.open).toBe(true);
 expect(state.surface).toBe(follow ? 'browser' : 'files');
 expect(state.changed.browser).toBe(!follow);
 expect(state.innerTabs.browser?.tabs[0]).toMatchObject({ title: request.url, changed: !follow });
 const view = render(<AgentPanelBrowserSurface scope={scope} />);
 expect(view.container.querySelector('webview')?.getAttribute('src')).toBe(request.url);
});
it('hydrates queued close before publishing renderer state', async () => {
 useAgentPanelStore.getState().update(scope, { open: true });
 vi.mocked(window.clubhouse.agentPanel.sync).mockImplementation(async (_agentId, state) => ({ ...state, open: false }));
 renderHook(() => useAgentPanelMcpSync(scope));
 expect(window.clubhouse.agentPanel.publish).not.toHaveBeenCalled();
 await waitFor(() => expect(useAgentPanelStore.getState().panels[key].open).toBe(false));
 expect(window.clubhouse.agentPanel.publish).toHaveBeenCalledWith(scope.agentId, expect.objectContaining({ open: false }));
});
it('drains live own commands and ignores other agents', async () => {
 let listener: ((command: PaneCommand) => void) | undefined;
 vi.mocked(window.clubhouse.agentPanel.onCommand).mockImplementation(callback => { listener = callback; return () => {}; });
 renderHook(() => useAgentPanelMcpSync(scope));
 await waitFor(() => expect(window.clubhouse.agentPanel.sync).toHaveBeenCalledTimes(1));
 listener!({ agentId: 'victim', state: emptyPane() });
 expect(window.clubhouse.agentPanel.sync).toHaveBeenCalledTimes(1);
 listener!({ agentId: scope.agentId, state: emptyPane() });
 await waitFor(() => expect(window.clubhouse.agentPanel.sync).toHaveBeenCalledTimes(2));
});
it('ignores pending replies after unmount and leaves remote scopes alone', async () => {
 let finish: ((value: ReturnType<typeof emptyPane>) => void) | undefined;
 vi.mocked(window.clubhouse.agentPanel.sync).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
 const hook = renderHook(() => useAgentPanelMcpSync(scope));
 await waitFor(() => expect(finish).toBeDefined());
 hook.unmount();
 finish!({ ...emptyPane(), open: true });
 await Promise.resolve();
 expect(useAgentPanelStore.getState().panels[key] ?? DEFAULT_PANEL).toEqual(DEFAULT_PANEL);
 renderHook(() => useAgentPanelMcpSync({ ...scope, hostId: 'remote:host' }));
 expect(window.clubhouse.agentPanel.sync).toHaveBeenCalledTimes(1);
});
