import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor, render } from '@testing-library/react';
import { DISPATCHER_PROJECT_ID } from '../../shared/dispatcher-types';
import { emptyPane, validatePaneOpen, type PaneCommand, type QueuedPaneCommand } from '../../shared/agent-panel-mcp';
import { DEFAULT_PANEL, DISPATCHER_PANEL_SURFACES, panelScopeKey, useAgentPanelStore } from './agentPanelStore';
import { useAgentPanelMcpSync, resetPaneAppliedSequencesForTesting } from './useAgentPanelMcpSync';
import { AgentPanelBrowserSurface } from './AgentPanelBrowserSurface';
const registry = vi.hoisted(() => ({ get: vi.fn(), auth: vi.fn() }));
vi.mock('../../main/services/agent-registry', () => ({ agentRegistry: { get: registry.get, onAuthChange: registry.auth } }));
import { commandPane, publishPaneState, syncPaneState } from '../../main/services/agent-panel-mcp-bridge';
const scope = { hostId: 'local', projectId: 'project', agentId: 'caller' };
const key = panelScopeKey(scope);
beforeEach(() => {
 registry.get.mockImplementation(vi.fn(() => ({})));
 const pending = syncPaneState('caller', emptyPane());
 publishPaneState('caller', emptyPane(), pending.length ? pending[pending.length - 1].seq : 0);
 resetPaneAppliedSequencesForTesting();
 localStorage.clear();
 useAgentPanelStore.setState({ panels: {}, activeScope: null, liveBrowserTabs: {} });
 window.clubhouse.agentPanel.sync = vi.fn<typeof window.clubhouse.agentPanel.sync>().mockResolvedValue([]);
 window.clubhouse.agentPanel.publish = vi.fn<typeof window.clubhouse.agentPanel.publish>().mockResolvedValue(undefined);
 window.clubhouse.agentPanel.onCommand = vi.fn<typeof window.clubhouse.agentPanel.onCommand>().mockReturnValue(() => {});
 window.clubhouse.panelBrowser.listState = vi.fn<typeof window.clubhouse.panelBrowser.listState>().mockResolvedValue([]);
 window.clubhouse.panelBrowser.onStateChanged = vi.fn<typeof window.clubhouse.panelBrowser.onStateChanged>().mockReturnValue(() => {});
 window.clubhouse.panelBrowser.unregisterAgent = vi.fn<typeof window.clubhouse.panelBrowser.unregisterAgent>().mockResolvedValue(undefined);
 window.clubhouse.panelBrowser.unregisterTab = vi.fn<typeof window.clubhouse.panelBrowser.unregisterTab>().mockResolvedValue(undefined);
});
afterEach(cleanup);
it.each([{ follow: true, dispatcher: false }, { follow: false, dispatcher: false }, { follow: true, dispatcher: true }, { follow: false, dispatcher: true }])('hydrates queued browser opening against saved Follow=$follow, Dispatcher=$dispatcher and creates a real Browser guest', async ({ follow, dispatcher }) => {
 const targetScope = dispatcher ? { hostId: 'local', projectId: DISPATCHER_PROJECT_ID, agentId: 'chat', allowedSurfaces: DISPATCHER_PANEL_SURFACES } : scope;
 const targetKey = panelScopeKey(targetScope);
 useAgentPanelStore.getState().update(targetScope, { follow, surface: 'files' });
 const request = validatePaneOpen({ surface: 'browser', url: 'https://example.com/queued' });
 vi.mocked(window.clubhouse.agentPanel.sync).mockResolvedValue([{ seq: 1, request }]);
 renderHook(() => useAgentPanelMcpSync(targetScope));
 await waitFor(() => expect(useAgentPanelStore.getState().panels[targetKey].innerTabs.browser?.tabs).toHaveLength(1));
 const state = useAgentPanelStore.getState().panels[targetKey];
 expect(state.open).toBe(true);
 expect(state.surface).toBe(follow ? 'browser' : dispatcher ? 'artifacts' : 'files');
 expect(state.changed.browser).toBe(!follow);
 expect(useAgentPanelStore.getState().liveBrowserTabs[targetKey]).toEqual([state.innerTabs.browser?.tabs[0].id]);
 expect(state.innerTabs.browser?.tabs[0]).toMatchObject({ title: request.url, url: request.url, changed: !follow });
 const view = render(<AgentPanelBrowserSurface scope={targetScope} />);
 expect(view.container.querySelector('webview')?.getAttribute('src')).toBe(request.url);
 expect(window.clubhouse.agentPanel.publish).toHaveBeenCalledWith(targetScope.agentId, expect.objectContaining({ surface: state.surface }), 1);
});
it('hydrates queued close before publishing renderer state', async () => {
 useAgentPanelStore.getState().update(scope, { open: true });
 vi.mocked(window.clubhouse.agentPanel.sync).mockResolvedValue([{ seq: 1, request: null }]);
 renderHook(() => useAgentPanelMcpSync(scope));
 expect(window.clubhouse.agentPanel.publish).not.toHaveBeenCalled();
 await waitFor(() => expect(useAgentPanelStore.getState().panels[key].open).toBe(false));
 expect(window.clubhouse.agentPanel.publish).toHaveBeenCalledWith(scope.agentId, expect.objectContaining({ open: false }), 1);
});
it('reuses an existing browser tab matched by url without overwriting its page title on pane_open', async () => {
 const url = 'https://example.com/existing';
 useAgentPanelStore.getState().update(scope, {
  follow: true,
  open: true,
  surface: 'files',
  innerTabs: {
   browser: {
    activeTab: 'pane-browser-1',
    tabs: [{ id: 'pane-browser-1', title: 'Example Domain', url }],
   },
  },
 });
 const request = validatePaneOpen({ surface: 'browser', url });
 vi.mocked(window.clubhouse.agentPanel.sync).mockResolvedValue([{ seq: 1, request }]);
 renderHook(() => useAgentPanelMcpSync(scope));
 await waitFor(() => expect(useAgentPanelStore.getState().panels[key].surface).toBe('browser'));
 const tabs = useAgentPanelStore.getState().panels[key].innerTabs.browser!.tabs;
 expect(tabs).toHaveLength(1);
 expect(tabs[0]).toMatchObject({ id: 'pane-browser-1', title: 'Example Domain', url, changed: false });
 expect(useAgentPanelStore.getState().liveBrowserTabs[key]).toEqual(['pane-browser-1']);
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
 let finish: ((value: QueuedPaneCommand[]) => void) | undefined;
 vi.mocked(window.clubhouse.agentPanel.sync).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
 const hook = renderHook(() => useAgentPanelMcpSync(scope));
 await waitFor(() => expect(finish).toBeDefined());
 hook.unmount();
 finish!([{ seq: 1, request: { surface: 'terminal' } }]);
 await Promise.resolve();
 expect(useAgentPanelStore.getState().panels[key] ?? DEFAULT_PANEL).toEqual(DEFAULT_PANEL);
 renderHook(() => useAgentPanelMcpSync({ ...scope, hostId: 'remote:host' }));
 expect(window.clubhouse.agentPanel.sync).toHaveBeenCalledTimes(1);
});

it('replays an unacked bridge command after unmount-before-reply and applies and acks it exactly once', async () => {
 commandPane(scope.agentId, { surface: 'browser', url: 'https://example.com/replay' });
 const commands = syncPaneState(scope.agentId, emptyPane());
 let finish: ((value: QueuedPaneCommand[]) => void) | undefined;
 vi.mocked(window.clubhouse.agentPanel.sync).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
 vi.mocked(window.clubhouse.agentPanel.publish).mockImplementation(async (agentId, state, ackedSeq) => publishPaneState(agentId, state, ackedSeq));
 const first = renderHook(() => useAgentPanelMcpSync(scope));
 await waitFor(() => expect(finish).toBeDefined());
 first.unmount();
 await act(async () => { finish!(commands); });
 expect(window.clubhouse.agentPanel.publish).not.toHaveBeenCalled();
 expect(syncPaneState(scope.agentId, emptyPane())).toEqual(commands);
 vi.mocked(window.clubhouse.agentPanel.sync).mockImplementation(async (agentId, state) => syncPaneState(agentId, state));
 const updates = vi.fn<() => void>();
 const off = useAgentPanelStore.subscribe((state, previous) => {
  if (state.panels[key] !== previous.panels[key]) updates();
 });
 const second = renderHook(() => useAgentPanelMcpSync(scope));
 await waitFor(() => expect(window.clubhouse.agentPanel.publish).toHaveBeenCalledWith(scope.agentId,
  expect.objectContaining({ open: true, surface: 'browser' }), commands[0].seq));
 expect(updates).toHaveBeenCalledTimes(1);
 expect(useAgentPanelStore.getState().panels[key].innerTabs.browser?.tabs).toHaveLength(1);
 const current = { ...useAgentPanelStore.getState().panels[key], selection: null };
 expect(syncPaneState(scope.agentId, current)).toEqual([]);
 second.unmount();
 // A stale duplicate response also skips application via the remembered sequence.
 vi.mocked(window.clubhouse.agentPanel.sync).mockResolvedValue(commands);
 renderHook(() => useAgentPanelMcpSync(scope));
 await waitFor(() => expect(window.clubhouse.agentPanel.publish).toHaveBeenCalledTimes(2));
 expect(updates).toHaveBeenCalledTimes(1);
 expect(syncPaneState(scope.agentId, current)).toEqual([]);
 off();
});

it.each([true, false])('keeps a remapped selection and its visibility on a Follow-off pane_open (open=%s)', async open => {
 const request = validatePaneOpen({ surface: 'files', path: 'notes.md' });
 useAgentPanelStore.getState().update(scope, { open, surface: 'plugin:notes', follow: false });
 vi.mocked(window.clubhouse.agentPanel.sync).mockResolvedValue([{ seq: 1, request }]);
 renderHook(() => useAgentPanelMcpSync(scope));
 await waitFor(() => expect(useAgentPanelStore.getState().panels[key].changed.files).toBe(true));
 expect(useAgentPanelStore.getState().panels[key]).toMatchObject({
  open, surface: 'plugin:notes', innerTabs: { files: { tabs: [{ id: 'notes.md' }], activeTab: null } },
 });
 expect(() => validatePaneOpen({ surface: 'plugin:notes' })).toThrow('Invalid surface');
});
