import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useEffect } from 'react';
import * as filesSurface from './AgentPanelFilesSurface';
import * as changesSurface from './AgentPanelChangesSurface';
import { AgentPanelShell, panelGeometry } from './AgentPanelShell';
import { DEFAULT_PANEL, DISPATCHER_PANEL_SURFACES, PANEL_SURFACES, toggleActiveAgentPanel, panelScopeKey, useAgentPanelStore } from './agentPanelStore';
import { useLegacyPluginTabs } from './pluginTabSurfaces';
import { Modal } from '../components/Modal';
import { useKeyboardShortcutsStore } from '../stores/keyboardShortcutsStore';
const OriginalFilesSurface = filesSurface.AgentPanelFilesSurface;
const OriginalChangesSurface = changesSurface.AgentPanelChangesSurface;
const lifecycle = vi.hoisted(() => ({ mount: vi.fn<(surface: string) => void>(), unmount: vi.fn<(surface: string) => void>() }));
vi.mock('./pluginTabSurfaces', () => ({ useLegacyPluginTabs: vi.fn() }));
vi.mock('./LegacyPluginSurface', () => ({ LegacyPluginSurface: ({ tab }: { tab: { id: string } }) => <div data-testid={`legacy-plugin-surface-${tab.id}`} /> }));
vi.mock('./AgentPanelTerminalSurface', () => ({ AgentPanelTerminalSurface: () => {
  useEffect(() => { lifecycle.mount('terminal'); return () => lifecycle.unmount('terminal'); }, []);
  return <div data-testid="persistent-terminal" />;
} }));
vi.mock('./AgentPanelBrowserSurface', () => ({ AgentPanelBrowserSurface: () => {
  useEffect(() => { lifecycle.mount('browser'); return () => lifecycle.unmount('browser'); }, []);
  return <div data-testid="persistent-browser" />;
} }));
vi.mock('./AgentPanelArtifactsSurface', () => ({ AgentPanelArtifactsSurface: () => {
  useEffect(() => { lifecycle.mount('artifacts'); return () => lifecycle.unmount('artifacts'); }, []);
  return <div data-testid="persistent-artifacts" />;
} }));
const scope = { hostId: 'local', projectId: 'project', agentId: 'agent' };
let available = 1000;
beforeEach(() => {
  vi.mocked(useLegacyPluginTabs).mockImplementation(vi.fn(() => []));
  lifecycle.mount.mockImplementation(vi.fn<(surface: string) => void>());
  lifecycle.unmount.mockImplementation(vi.fn<(surface: string) => void>());
  vi.spyOn(filesSurface, 'AgentPanelFilesSurface').mockImplementation(OriginalFilesSurface);
  vi.spyOn(changesSurface, 'AgentPanelChangesSurface').mockImplementation(OriginalChangesSurface);
  localStorage.clear();
  available = 1000;
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => available);
  useAgentPanelStore.setState({ panels: {}, activeScope: null });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const shell = (child = <textarea aria-label="Chat draft" defaultValue="unsent" />) => <AgentPanelShell scope={scope}>{child}</AgentPanelShell>;
describe('agent panel shell', () => {
  it('restricts Dispatcher mounts and rail, clamps saved state, and restores the full helper panel', () => {
    vi.mocked(useLegacyPluginTabs).mockReturnValue([{ id: 'canvas', label: 'Canvas', layout: 'sidebar-content' } as never]);
    const dispatcherScope = { hostId: 'local', projectId: 'dispatcher', agentId: 'chat', allowedSurfaces: DISPATCHER_PANEL_SURFACES };
    useAgentPanelStore.setState({ panels: { [panelScopeKey(dispatcherScope)]: { ...DEFAULT_PANEL, open: true, surface: 'plugin:canvas' } } });
    const view = render(<AgentPanelShell scope={dispatcherScope} pluginSlot={<button>Plugin extra</button>}>Chat</AgentPanelShell>);
    expect(within(screen.getByRole('toolbar')).getAllByRole('button').map(button => button.getAttribute('aria-label'))).toEqual(['Browser', 'Artifacts']);
    expect(screen.queryByRole('button', { name: 'Canvas' })).toBeNull();
    expect(screen.queryByText('Plugin extra')).toBeNull();
    expect(screen.queryByTestId('legacy-plugin-surface-canvas')).toBeNull();
    expect(screen.queryByTestId('persistent-terminal')).toBeNull();
    expect(filesSurface.AgentPanelFilesSurface).not.toHaveBeenCalled();
    expect(changesSurface.AgentPanelChangesSurface).not.toHaveBeenCalled();
    expect(lifecycle.mount.mock.calls.map(call => call[0])).toEqual(['artifacts']);
    expect(screen.getByTestId('agent-panel-surface-artifacts')).toBeVisible();
    expect(screen.queryByTestId('persistent-browser')).toBeNull();
    const artifacts = screen.getByTestId('persistent-artifacts');
    fireEvent.click(screen.getByRole('button', { name: /^Browser$/ }));
    const browser = screen.getByTestId('persistent-browser');
    fireEvent.click(screen.getByRole('button', { name: 'New browser tab' }));
    fireEvent.click(screen.getByRole('button', { name: /^Artifacts$/ }));
    expect(screen.getByTestId('persistent-browser')).toBe(browser);
    expect(screen.getByTestId('persistent-artifacts')).toBe(artifacts);
    expect(lifecycle.unmount).not.toHaveBeenCalled();
    for (const surface of ['files', 'changes', 'terminal', 'plugin:canvas'] as const) {
      act(() => useAgentPanelStore.getState().update(dispatcherScope, { surface }));
      expect(useAgentPanelStore.getState().panels[panelScopeKey(dispatcherScope)].surface).toBe('artifacts');
      act(() => toggleActiveAgentPanel(surface));
      expect(screen.getByTestId('agent-panel-surface-artifacts')).toBeVisible();
    }
    view.rerender(<AgentPanelShell scope={scope}>Helper chat</AgentPanelShell>);
    for (const label of ['Files', 'Changes', 'Terminal', 'Browser', 'Artifacts', 'Canvas']) expect(screen.getByRole('button', { name: new RegExp('^' + label + '$') })).toBeVisible();
    for (const surface of PANEL_SURFACES) {
      act(() => toggleActiveAgentPanel(surface));
      expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)].surface).toBe(surface);
    }
    view.rerender(<AgentPanelShell scope={dispatcherScope}>Chat</AgentPanelShell>);
    expect(screen.getByTestId('agent-panel-surface-artifacts')).toBeVisible();
    expect(screen.queryByRole('button', { name: /^Files$/ })).toBeNull();
  });
  it('navigates only the two Dispatcher rail buttons while preserving fixed shortcut slots', () => {
    const dispatcherScope = { ...scope, agentId: 'chat', allowedSurfaces: DISPATCHER_PANEL_SURFACES };
    render(<AgentPanelShell scope={dispatcherScope}>Chat</AgentPanelShell>);
    const browser = screen.getByRole('button', { name: /^Browser$/ });
    const artifacts = screen.getByRole('button', { name: /^Artifacts$/ });
    browser.focus();
    fireEvent.keyDown(browser, { key: 'ArrowDown' }); expect(artifacts).toHaveFocus();
    fireEvent.keyDown(artifacts, { key: 'ArrowDown' }); expect(browser).toHaveFocus();
    fireEvent.keyDown(browser, { key: 'ArrowUp' }); expect(artifacts).toHaveFocus();
    fireEvent.keyDown(artifacts, { key: 'Home' }); expect(browser).toHaveFocus();
    fireEvent.keyDown(browser, { key: 'End' }); expect(artifacts).toHaveFocus();
    act(() => toggleActiveAgentPanel(PANEL_SURFACES[3]));
    expect(screen.getByTestId('agent-panel-surface-browser')).toBeVisible();
    act(() => toggleActiveAgentPanel(PANEL_SURFACES[4]));
    expect(screen.getByTestId('agent-panel-surface-artifacts')).toBeVisible();
  });
  it('keeps a 40px toolbar, fixed slots and plugin slot while toggling surfaces open and closed', () => {
    render(shell());
    expect(screen.getByRole('toolbar')).toHaveClass('w-[40px]');
    expect(screen.getByTestId('agent-panel-plugin-slot')).toBeInTheDocument();
    for (const label of ['Files', 'Changes', 'Terminal', 'Browser', 'Artifacts']) {
      fireEvent.click(screen.getByRole('button', { name: new RegExp('^' + label + '$') }));
      expect(screen.getByRole('region', { name: `${label} panel` })).toBeVisible();
      expect(screen.getByRole('button', { name: new RegExp('^' + label + '$') })).toHaveAttribute('aria-pressed', 'true');
      fireEvent.click(screen.getByRole('button', { name: new RegExp('^' + label + '$') }));
      expect(screen.getByTestId('agent-panel')).not.toBeVisible();
      expect(screen.getByRole('toolbar')).toBeVisible();
    }
  });
  it('moves keyboard focus through the rail toolbar without activating a surface', () => {
    render(shell());
    const files = screen.getByRole('button', { name: /^Files$/ });
    files.focus();
    fireEvent.keyDown(files, { key: 'ArrowDown' });
    expect(screen.getByRole('button', { name: /^Changes$/ })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: 'End' });
    expect(screen.getByRole('button', { name: /^Artifacts$/ })).toHaveFocus();
    expect(screen.getByTestId('agent-panel')).not.toBeVisible();
  });
  it('expands and restores the same chat DOM and width without losing drafts or active tabs', () => {
    const unmount = vi.fn<() => void>();
    function Chat() { useEffect(() => unmount, []); return <textarea aria-label="Chat draft" defaultValue="unsent" />; }
    render(shell(<Chat />));
    const draft = screen.getByRole('textbox');
    fireEvent.change(draft, { target: { value: 'keep this' } });
    fireEvent.click(screen.getByRole('button', { name: /^Browser$/ }));
    fireEvent.click(screen.getByRole('button', { name: 'New browser tab' }));
    const saved = useAgentPanelStore.getState().panels[panelScopeKey(scope)];
    fireEvent.click(screen.getByRole('button', { name: 'Expand panel' }));
    expect(screen.getByTestId('agent-panel')).toHaveAttribute('data-mode', 'expanded');
    expect(unmount).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Restore chat and panel' }));
    expect(screen.getByRole('textbox')).toBe(draft);
    expect(draft).toHaveValue('keep this');
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)]).toMatchObject({ width: saved.width, innerTabs: saved.innerTabs });
  });
  it('uses available body width for sheet/pin, respects nested dialog Escape, and returns focus', () => {
    available = 600;
    render(shell());
    const opener = screen.getByRole('button', { name: /^Files$/ });
    opener.focus(); fireEvent.click(opener);
    expect(screen.getByRole('dialog', { name: 'Files panel' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Pin panel beside chat' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Pin panel beside chat' })).toHaveAttribute('title', expect.stringContaining('Widen'));
    const nestedClose = vi.fn<() => void>();
    const nested = render(<Modal open onClose={nestedClose} title="Nested">Nested</Modal>);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(nestedClose).toHaveBeenCalledOnce();
    expect(screen.getByTestId('agent-panel')).toBeVisible();
    nested.unmount();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByTestId('agent-panel')).not.toBeVisible();
    expect(opener).toHaveFocus();
    fireEvent.click(opener);
    // Widening the actual body makes pin available, even with a wide sidebar.
    available = 800; act(() => window.dispatchEvent(new Event('resize')));
    expect(screen.getByRole('button', { name: 'Pin panel beside chat' })).toBeEnabled();
    expect(screen.getByTestId('agent-panel')).toHaveAttribute('data-mode', 'split');
    fireEvent.click(screen.getByRole('button', { name: 'Pin panel beside chat' }));
    expect(screen.getByTestId('agent-panel')).toHaveAttribute('data-mode', 'sheet');
    fireEvent.click(screen.getByRole('button', { name: 'Pin panel beside chat' }));
    expect(screen.getByTestId('agent-panel')).toHaveAttribute('data-mode', 'split');
  });
  it.each(['split', 'sheet'] as const)('keeps an existing nested dialog above a responsive sheet starting from %s', initialMode => {
    available = initialMode === 'sheet' ? 600 : 1000;
    render(shell());
    fireEvent.click(screen.getByRole('button', { name: /^Files$/ }));
    const nestedClose = vi.fn<() => void>();
    const nested = render(<Modal open onClose={nestedClose} title="Nested resize dialog">
      <button type="button">Nested first</button><button type="button">Nested last</button>
    </Modal>);
    const dialog = screen.getByRole('dialog', { name: 'Nested resize dialog' });
    const last = within(dialog).getByRole('button', { name: 'Nested last' });
    last.focus();
    // Cover both split -> nested -> sheet and sheet -> nested -> split -> sheet.
    if (initialMode === 'sheet') {
      available = 1000; act(() => window.dispatchEvent(new Event('resize')));
      expect(screen.getByTestId('agent-panel')).toHaveAttribute('data-mode', 'split');
      expect(last).toHaveFocus();
    }
    available = 600; act(() => window.dispatchEvent(new Event('resize')));
    expect(screen.getByTestId('agent-panel')).toHaveAttribute('data-mode', 'sheet');
    expect(last).toHaveFocus();
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(within(dialog).getByRole('button', { name: /^Close$/ })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(nestedClose).toHaveBeenCalledOnce();
    expect(screen.getByTestId('agent-panel')).toBeVisible();
    nested.unmount();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByTestId('agent-panel')).not.toBeVisible();
  });
  it('moves chat focus into a responsive sheet and restores chat when returning to split', () => {
    render(shell());
    const opener = screen.getByRole('button', { name: /^Files$/ });
    opener.focus(); fireEvent.click(opener);
    const composer = screen.getByRole('textbox', { name: 'Chat draft' });
    composer.focus();
    available = 645; act(() => window.dispatchEvent(new Event('resize')));
    const sheet = screen.getByRole('dialog', { name: 'Files panel' });
    expect(within(sheet).getByRole('switch', { name: /^Follow$/ })).toHaveFocus();
    expect(composer.closest('[inert]')).not.toBeNull();
    available = 1000; act(() => window.dispatchEvent(new Event('resize')));
    expect(screen.getByTestId('agent-panel')).toHaveAttribute('data-mode', 'split');
    expect(composer).toHaveFocus();
    available = 645; act(() => window.dispatchEvent(new Event('resize')));
    expect(within(screen.getByRole('dialog', { name: 'Files panel' })).getByRole('switch', { name: /^Follow$/ })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Close panel' }));
    expect(opener).toHaveFocus();
    expect(screen.getByRole('textbox', { name: 'Chat draft' })).toBe(composer);
  });
  it('resizes with keyboard bounds and retains the preferred width across a narrow body', () => {
    render(shell());
    fireEvent.click(screen.getByRole('button', { name: /^Files$/ }));
    const divider = screen.getByRole('separator', { name: 'Resize agent panel' });
    fireEvent.keyDown(divider, { key: 'ArrowLeft' });
    expect(divider).toHaveAttribute('aria-valuenow', '440');
    fireEvent.keyDown(divider, { key: 'End' });
    expect(divider).toHaveAttribute('aria-valuenow', '634');
    available = 600; act(() => window.dispatchEvent(new Event('resize')));
    expect(screen.getByTestId('agent-panel')).toHaveAttribute('data-mode', 'sheet');
    available = 1000; act(() => window.dispatchEvent(new Event('resize')));
    expect(screen.getByRole('separator', { name: 'Resize agent panel' })).toHaveAttribute('aria-valuenow', '634');
  });
  it('hides rail and actions with no scope, restoring the selected agent state on return', () => {
    const view = render(shell());
    fireEvent.click(screen.getByRole('button', { name: /^Terminal$/ }));
    view.rerender(<AgentPanelShell scope={null}><div>Settings or Canvas</div></AgentPanelShell>);
    expect(screen.queryByRole('toolbar')).toBeNull();
    expect(useAgentPanelStore.getState().activeScope).toBeNull();
    view.rerender(shell());
    expect(screen.getByRole('tab', { name: 'Terminal 1' })).toHaveAttribute('aria-selected', 'true');
  });
  it('keeps visited surface sessions mounted across close, other surfaces, and Settings', () => {
    const unmount = vi.fn<(name: string) => void>();
    function Surface({ name }: { name: string }) { useEffect(() => () => unmount(name), [name]); return <input aria-label={`${name} session`} defaultValue="session" />; }
    const renderSurface = (name: string) => <Surface name={name} />;
    const view = render(<AgentPanelShell scope={scope} renderSurface={renderSurface}><div>Chat</div></AgentPanelShell>);
    fireEvent.click(screen.getByRole('button', { name: /^Terminal$/ }));
    const session = screen.getByRole('textbox', { name: 'terminal session' });
    fireEvent.change(session, { target: { value: 'running work' } });
    fireEvent.click(screen.getByRole('button', { name: /^Browser$/ }));
    view.rerender(<AgentPanelShell scope={null} renderSurface={renderSurface}><div>Settings</div></AgentPanelShell>);
    view.rerender(<AgentPanelShell scope={scope} renderSurface={renderSurface}><div>Chat</div></AgentPanelShell>);
    fireEvent.click(screen.getByRole('button', { name: /^Terminal$/ }));
    expect(screen.getByRole('textbox', { name: 'terminal session' })).toBe(session);
    expect(session).toHaveValue('running work');
    expect(unmount).not.toHaveBeenCalled();
  });
  it('shows configured shortcut tooltips and a non-color-only activity dot', () => {
    useKeyboardShortcutsStore.setState(s => ({ shortcuts: { ...s.shortcuts, 'panel-surface-4': { id: 'panel-surface-4', label: 'Browser', category: 'Panel', defaultBinding: '', currentBinding: 'Meta+Shift+P' } } }));
    useAgentPanelStore.setState({ panels: { [panelScopeKey(scope)]: { ...DEFAULT_PANEL, changed: { browser: true } } } });
    render(shell());
    expect(screen.getByLabelText('New activity')).toHaveTextContent('●');
    fireEvent.keyDown(document, { key: 'Tab' });
    act(() => screen.getByRole('button', { name: /^Browser$/ }).focus());
    expect(screen.getByRole('tooltip')).toHaveTextContent('P');
  });
  it.each(['Terminal', 'Browser', 'Artifacts'])('preserves native surface mounts across %s to legacy plugin switches', surface => {
    vi.mocked(useLegacyPluginTabs).mockReturnValue([{ id: 'notes', label: 'Notes', mode: 'project', layout: 'sidebar-content' }]);
    render(shell());
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    fireEvent.click(screen.getByRole('button', { name: 'Browser' }));
    if (surface !== 'Browser') fireEvent.click(screen.getByRole('button', { name: surface }));
    const terminal = screen.getByTestId('persistent-terminal');
    const browser = screen.getByTestId('persistent-browser');
    const artifacts = screen.getByTestId('persistent-artifacts');
    expect(screen.getByTestId(`persistent-${surface.toLowerCase()}`)).toBeVisible();
    for (let index = 0; index < 2; index++) {
      fireEvent.click(screen.getByRole('button', { name: 'Notes' }));
      expect(screen.getByTestId('legacy-plugin-surface-notes')).toBeVisible();
      expect(terminal).not.toBeVisible();
      expect(browser).not.toBeVisible();
      expect(artifacts).not.toBeVisible();
      expect(lifecycle.unmount).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: surface }));
      expect(screen.queryByTestId('legacy-plugin-surface-notes')).toBeNull();
      expect(screen.getByTestId('persistent-terminal')).toBe(terminal);
      expect(screen.getByTestId('persistent-browser')).toBe(browser);
      expect(screen.getByTestId('persistent-artifacts')).toBe(artifacts);
      expect(screen.getByTestId(`persistent-${surface.toLowerCase()}`)).toBeVisible();
    }
    expect(lifecycle.mount.mock.calls).toEqual([['artifacts'], ['terminal'], ['browser']]);
    expect(lifecycle.unmount).not.toHaveBeenCalled();
  });
  it('keeps each close button beside its own tab without nesting buttons', () => {
    render(shell());
    fireEvent.click(screen.getByRole('button', { name: /^Terminal$/ }));
    expect(screen.queryByRole('switch', { name: /^Follow$/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'New terminal tab' }));
    const list = screen.getByRole('tablist', { name: 'Terminal tabs' });
    expect(within(list).getAllByRole('button').concat(within(list).getAllByRole('tab'))).toHaveLength(5);
    expect(Array.from(list.querySelectorAll('button'), button => button.getAttribute('aria-label') ?? button.textContent))
      .toEqual(['Terminal 1', 'Close Terminal 1', 'Terminal 2', 'Close Terminal 2', 'New terminal tab']);
    expect(list.querySelector('button button')).toBeNull();
    const second = within(list).getByRole('tab', { name: 'Terminal 2' });
    fireEvent.keyDown(second, { key: 'ArrowLeft' });
    expect(within(list).getByRole('tab', { name: 'Terminal 1' })).toHaveFocus();
    expect(within(list).getByRole('tab', { name: 'Terminal 1' })).toHaveAttribute('aria-selected', 'true');
  });
  it.each(['Terminal', 'Browser', 'Artifacts'])('omits the tab bar for %s with no tabs', surface => {
    render(shell());
    fireEvent.click(screen.getByRole('button', { name: surface }));
    act(() => useAgentPanelStore.getState().update(scope, { innerTabs: {} }));
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByRole('button', { name: /^New .* tab$/ })).toBeNull();
  });
  it('offers no new Browser tab to a remote agent', () => {
    const remote = { ...scope, hostId: 'remote:pinned' };
    useAgentPanelStore.setState({ panels: { [panelScopeKey(remote)]: { ...DEFAULT_PANEL, open: true, surface: 'browser',
      innerTabs: { browser: { tabs: [{ id: 'saved', title: 'Saved page' }], activeTab: 'saved' } } } } });
    render(<AgentPanelShell scope={remote}>Chat</AgentPanelShell>);
    expect(screen.getByRole('tab', { name: 'Saved page' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'New browser tab' })).toBeNull();
    act(() => useAgentPanelStore.getState().addTab(remote, 'browser'));
    expect(useAgentPanelStore.getState().panels[panelScopeKey(remote)].innerTabs.browser?.tabs).toHaveLength(1);
  });
  it('computes split bounds after the sidebar, not from the window', () => {
    expect(panelGeometry(1200 - 480, 600)).toMatchObject({ canSplit: true, width: 354 });
    expect(panelGeometry(1000 - 480, 420).canSplit).toBe(false);
    expect(panelGeometry(1200 - 220, 420)).toMatchObject({ canSplit: true, width: 420 });
  });
});
