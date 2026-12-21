import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useEffect } from 'react';
import { AgentPanelShell, panelGeometry } from './AgentPanelShell';
import { DEFAULT_PANEL, panelScopeKey, useAgentPanelStore } from './agentPanelStore';
import { useLegacyPluginTabs } from './pluginTabSurfaces';
import { Modal } from '../components/Modal';
import { useKeyboardShortcutsStore } from '../stores/keyboardShortcutsStore';
const lifecycle = vi.hoisted(() => ({ mount: vi.fn(), unmount: vi.fn() }));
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
  vi.mocked(useLegacyPluginTabs).mockReturnValue([]);
  lifecycle.mount.mockClear();
  lifecycle.unmount.mockClear();
  localStorage.clear();
  available = 1000;
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => available);
  useAgentPanelStore.setState({ panels: {}, activeScope: null });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const shell = (child = <textarea aria-label="Chat draft" defaultValue="unsent" />) => <AgentPanelShell scope={scope}>{child}</AgentPanelShell>;
describe('agent panel shell', () => {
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
    const unmount = vi.fn();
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
    const nestedClose = vi.fn();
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
    const nestedClose = vi.fn();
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
    fireEvent.click(screen.getByRole('button', { name: 'New terminal tab' }));
    view.rerender(<AgentPanelShell scope={null}><div>Settings or Canvas</div></AgentPanelShell>);
    expect(screen.queryByRole('toolbar')).toBeNull();
    expect(useAgentPanelStore.getState().activeScope).toBeNull();
    view.rerender(shell());
    expect(screen.getByRole('tab', { name: 'Terminal 1' })).toHaveAttribute('aria-selected', 'true');
  });
  it('keeps visited surface sessions mounted across close, other surfaces, and Settings', () => {
    const unmount = vi.fn();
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
    fireEvent.click(screen.getByRole('button', { name: surface }));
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
  it('computes split bounds after the sidebar, not from the window', () => {
    expect(panelGeometry(1200 - 480, 600)).toMatchObject({ canSplit: true, width: 354 });
    expect(panelGeometry(1000 - 480, 420).canSplit).toBe(false);
    expect(panelGeometry(1200 - 220, 420)).toMatchObject({ canSplit: true, width: 420 });
  });
});
