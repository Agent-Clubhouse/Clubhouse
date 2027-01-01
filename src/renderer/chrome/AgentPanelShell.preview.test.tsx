import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentPanelShell } from './AgentPanelShell';
import { panelScopeKey, useAgentPanelStore } from './agentPanelStore';
import { FilePreviewHost } from '../components/FilePreviewHost';
import { hasOpenModal } from '../components/layers';
import { useFilePreviewStore } from '../stores/filePreviewStore';
import { useProjectStore } from '../stores/projectStore';

vi.mock('./pluginTabSurfaces', () => ({ useLegacyPluginTabs: () => [] }));
vi.mock('./AgentPanelFilesSurface', () => ({ AgentPanelFilesSurface: () => <div /> }));
vi.mock('./AgentPanelChangesSurface', () => ({ AgentPanelChangesSurface: () => <div /> }));
vi.mock('./AgentPanelArtifactsSurface', () => ({ AgentPanelArtifactsSurface: () => <div /> }));

const scope = { hostId: 'local', projectId: 'project', agentId: 'agent' };
const read = vi.fn();
const guestState = { id: 'v1', partition: 'html-preview-v1', url: 'https://v1.invalid/bootstrap', remote: false, state: 'starting' as const, canRememberFile: true, canRememberProject: true };
let htmlPreview: { open: ReturnType<typeof vi.fn>; status: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
let available = 1000;

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('innerWidth', 1500);
  available = 1000;
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => available);
  useProjectStore.setState({ activeProjectId: scope.projectId });
  useAgentPanelStore.setState({ panels: {}, activeScope: null });
  useFilePreviewStore.getState().close();
  read.mockReset().mockResolvedValue({ path: '/scratch/report.html', preview: { kind: 'text', size: 15, name: 'report.html', text: '<h1>Report</h1>' } });
  window.clubhouse.file.preview = read;
  htmlPreview = { open: vi.fn(async () => guestState), status: vi.fn(async () => guestState), close: vi.fn(async () => {}) };
  Object.assign(window.clubhouse, { htmlPreview });
});
afterEach(() => {
  cleanup();
  useFilePreviewStore.getState().close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Passes `previewOpen` as ChromeBody does. */
function Shell({ withScope = true }: { withScope?: boolean }) {
  const previewOpen = useFilePreviewStore(s => s.target !== null && s.visible);
  return <AgentPanelShell scope={withScope ? scope : null} preview={<FilePreviewHost />} previewOpen={previewOpen}>Chat</AgentPanelShell>;
}
const shell = (withScope = true) => <Shell withScope={withScope} />;
const toggle = () => screen.getByRole('button', { name: 'File preview' });
const panel = () => screen.getByTestId('local-file-preview');
const openReport = async () => {
  act(() => useFilePreviewStore.getState().open('/scratch/report.html'));
  return screen.findByTestId('html-preview-guest');
};
const setWidth = (width: number) => act(() => {
  vi.stubGlobal('innerWidth', width);
  available = width;
  window.dispatchEvent(new Event('resize'));
});
const rail = () => screen.getByTestId('agent-panel-rail');
const dismiss = () => screen.getByRole('button', { name: 'Close' });
const panelState = () => useAgentPanelStore.getState().panels[panelScopeKey(scope)];

describe('file preview as a rail item', () => {
  it('appears only while a file is open', async () => {
    render(shell());
    expect(screen.queryByRole('button', { name: 'File preview' })).toBeNull();
    await openReport();
    expect(toggle()).toHaveAttribute('aria-pressed', 'true');
    expect(toggle()).toHaveAttribute('aria-controls', panel().id);
  });

  it.each([1500, 564])('hides and restores the same guest without closing or re-reading at %ipx', async width => {
    setWidth(width);
    render(shell());
    const guest = await openReport();
    const aside = panel();
    const target = useFilePreviewStore.getState().target;

    toggle().focus();
    fireEvent.click(toggle());
    expect(toggle()).toHaveAttribute('aria-pressed', 'false');
    expect(toggle()).toHaveFocus();
    expect(panel()).toBe(aside);
    expect(aside).toHaveAttribute('inert');
    expect(aside).toHaveClass('invisible');
    expect(aside).not.toHaveAttribute('aria-modal');
    expect(screen.queryByTestId('file-preview-backdrop')).toBeNull();
    expect(screen.getByTestId('html-preview-guest')).toBe(guest);
    expect(useFilePreviewStore.getState().target).toBe(target);
    expect(hasOpenModal()).toBe(false);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(useFilePreviewStore.getState().target).toBe(target);

    fireEvent.click(toggle());
    expect(toggle()).toHaveAttribute('aria-pressed', 'true');
    expect(aside).not.toHaveAttribute('inert');
    expect(aside).not.toHaveClass('invisible');
    expect(screen.getByTestId('html-preview-guest')).toBe(guest);
    expect(read).toHaveBeenCalledOnce();
    expect(htmlPreview.open).toHaveBeenCalledOnce();
    expect(htmlPreview.close).not.toHaveBeenCalled();
  });

  it('shows again when a file is opened while hidden', async () => {
    render(shell());
    await openReport();
    fireEvent.click(toggle());
    await openReport();
    expect(toggle()).toHaveAttribute('aria-pressed', 'true');
    expect(panel()).not.toHaveAttribute('inert');
  });

  it.each([1500, 564])('closes from its header, dropping the rail item and returning focus at %ipx', async width => {
    setWidth(width);
    render(<><button type="button">Opener</button>{shell()}</>);
    screen.getByRole('button', { name: 'Opener' }).focus();
    await openReport();
    fireEvent.click(toggle());
    toggle().focus();
    fireEvent.click(toggle());
    const dismiss = screen.getByRole('button', { name: 'Close' });
    dismiss.focus();
    fireEvent.click(dismiss);
    expect(useFilePreviewStore.getState().target).toBeNull();
    expect(screen.queryByTestId('local-file-preview')).toBeNull();
    expect(screen.queryByRole('button', { name: 'File preview' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Opener' })).toHaveFocus();
  });

  it('keeps the rail clear of the drawer backdrop and puts the drawer away for another surface', async () => {
    setWidth(564);
    render(shell());
    await openReport();
    expect(screen.getByTestId('file-preview-backdrop')).toHaveStyle({ right: '40px' });
    fireEvent.click(screen.getByRole('button', { name: 'Files' }));
    expect(toggle()).toHaveAttribute('aria-pressed', 'false');
    expect(panelState()).toMatchObject({ open: true, surface: 'files' });
    expect(screen.getByTestId('agent-panel')).toBeVisible();

    // Back over the open surface: picking it again uncovers it rather than closing it.
    fireEvent.click(toggle());
    fireEvent.click(screen.getByRole('button', { name: 'Files' }));
    expect(toggle()).toHaveAttribute('aria-pressed', 'false');
    expect(panelState()).toMatchObject({ open: true, surface: 'files' });
  });

  it('leaves a docked preview showing when another surface is picked', async () => {
    render(shell());
    await openReport();
    fireEvent.click(screen.getByRole('button', { name: 'Files' }));
    expect(toggle()).toHaveAttribute('aria-pressed', 'true');
    expect(panelState()).toMatchObject({ open: true, surface: 'files' });
  });

  it('leaves Escape and the modal sheet to the agent panel while hidden', async () => {
    setWidth(564);
    render(shell());
    await openReport();
    fireEvent.click(screen.getByRole('button', { name: 'Files' }));
    expect(screen.getByRole('dialog', { name: 'Files panel' })).toHaveAttribute('aria-modal', 'true');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(panelState().open).toBe(false);
    expect(useFilePreviewStore.getState().target).not.toBeNull();
    expect(hasOpenModal()).toBe(false);
  });

  it('stays hidden in a view without a rail and is still there back on the agent', async () => {
    const view = render(shell());
    const guest = await openReport();
    fireEvent.click(toggle());
    view.rerender(shell(false));
    expect(panel()).toHaveAttribute('inert');
    view.rerender(shell());
    fireEvent.click(toggle());
    expect(panel()).not.toHaveAttribute('inert');
    expect(screen.getByTestId('html-preview-guest')).toBe(guest);
  });
});

/** The page around the shell, with a link and a composer in the chat. */
function Page() {
  const previewOpen = useFilePreviewStore(s => s.target !== null && s.visible);
  return <>
    <button type="button">Sidebar</button>
    <AgentPanelShell scope={scope} preview={<FilePreviewHost />} previewOpen={previewOpen}>
      <button type="button" onClick={() => useFilePreviewStore.getState().open('/scratch/report.html')}>report.html</button>
      <textarea aria-label="Composer" />
    </AgentPanelShell>
  </>;
}

describe('file preview keyboard focus', () => {
  const openFromChat = async (user: ReturnType<typeof userEvent.setup>) => {
    screen.getByRole('button', { name: 'report.html' }).focus();
    await user.keyboard('{Enter}');
    return screen.findByTestId('html-preview-guest');
  };

  it.each([false, true])('goes round the drawer and the rail, never the page behind (shift: %s)', async shift => {
    const user = userEvent.setup();
    setWidth(564);
    render(<Page />);
    await openFromChat(user);
    const visited: Element[] = [];
    for (let i = 0; i < 60; i++) {
      await user.tab({ shift });
      if (document.activeElement === visited[0]) break;
      visited.push(document.activeElement!);
    }
    expect(document.activeElement).toBe(visited[0]);
    expect(visited).toContain(dismiss());
    expect(visited).toContain(screen.getByRole('button', { name: 'Open' }));
    for (const item of within(rail()).getAllByRole('button')) expect(visited).toContain(item);
    for (const item of visited) expect(panel().contains(item) || rail().contains(item)).toBe(true);
  });

  it('brings Tab back into the drawer from the page behind it', async () => {
    const user = userEvent.setup();
    setWidth(564);
    render(<Page />);
    await openFromChat(user);
    screen.getByRole('textbox', { name: 'Composer' }).focus();
    await user.tab();
    expect(dismiss()).toHaveFocus();
    screen.getByRole('textbox', { name: 'Composer' }).focus();
    await user.tab({ shift: true });
    expect(rail()).toContainElement(document.activeElement as HTMLElement);
  });

  it('counts the rail as part of the modal drawer only while they are side by side', async () => {
    setWidth(564);
    const view = render(shell());
    await openReport();
    expect(panel()).toHaveAttribute('aria-owns', rail().id);
    fireEvent.click(toggle());
    expect(panel()).not.toHaveAttribute('aria-owns');
    fireEvent.click(toggle());
    view.rerender(shell(false));
    expect(panel()).toHaveAttribute('aria-modal', 'true');
    expect(panel()).not.toHaveAttribute('aria-owns');
  });

  it.each([1500, 564])('focuses the panel, not Close, when a chat link opens or re-shows it at %ipx', async width => {
    const user = userEvent.setup();
    setWidth(width);
    render(<Page />);
    await openFromChat(user);
    expect(panel()).toHaveFocus();
    toggle().focus();
    await user.keyboard('{Enter}');
    expect(panel()).toHaveAttribute('inert');
    await openFromChat(user);
    expect(panel()).toHaveFocus();
    await user.keyboard('{Enter} ');
    expect(useFilePreviewStore.getState()).toMatchObject({ visible: true, target: { path: '/scratch/report.html' } });
  });

  it.each([[1500, '{Enter}'], [1500, ' '], [564, '{Enter}'], [564, ' ']])('keeps hiding and showing from the rail at %ipx with %j', async (width, key) => {
    const user = userEvent.setup();
    setWidth(width);
    render(<Page />);
    const guest = await openFromChat(user);
    toggle().focus();
    for (const pressed of ['false', 'true', 'false', 'true']) {
      await user.keyboard(key);
      expect(toggle()).toHaveAttribute('aria-pressed', pressed);
      expect(toggle()).toHaveFocus();
    }
    expect(screen.getByTestId('html-preview-guest')).toBe(guest);
  });

  it.each([1500, 564])('returns to the opener when Escape closes it from its rail item at %ipx', async width => {
    const user = userEvent.setup();
    setWidth(width);
    render(<Page />);
    await openFromChat(user);
    act(() => toggle().focus());
    // One press per layer: the rail item's tooltip, then the preview.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(useFilePreviewStore.getState().target).not.toBeNull();
    await user.keyboard('{Escape}');
    expect(useFilePreviewStore.getState().target).toBeNull();
    expect(screen.getByRole('button', { name: 'report.html' })).toHaveFocus();
  });

  it('falls back to the rail when nothing had focus before it opened', async () => {
    setWidth(564);
    render(shell());
    await openReport();
    dismiss().focus();
    fireEvent.click(dismiss());
    expect(screen.getByRole('button', { name: 'Files' })).toHaveFocus();
  });

  it('keeps focus on its rail item when it takes over from an open sheet and gives it back', async () => {
    const user = userEvent.setup();
    setWidth(564);
    render(<Page />);
    await openFromChat(user);
    screen.getByRole('button', { name: 'Files' }).focus();
    await user.keyboard('{Enter}');
    const sheet = screen.getByRole('dialog', { name: 'Files panel' });
    expect(sheet).toContainElement(document.activeElement as HTMLElement);
    toggle().focus();
    await user.keyboard('{Enter}');
    expect(toggle()).toHaveAttribute('aria-pressed', 'true');
    expect(toggle()).toHaveFocus();
    expect(sheet).not.toHaveAttribute('aria-modal');
    await user.keyboard('{Enter}');
    expect(sheet).toHaveAttribute('aria-modal', 'true');
    expect(toggle()).toHaveFocus();
    await user.tab();
    expect(sheet).toContainElement(document.activeElement as HTMLElement);
  });

  it('takes focus from the sheet whose file it opens, and returns it on close', async () => {
    const user = userEvent.setup();
    setWidth(564);
    render(<Page />);
    screen.getByRole('button', { name: 'Files' }).focus();
    await user.keyboard('{Enter}');
    const inSheet = document.activeElement as HTMLElement;
    expect(screen.getByTestId('agent-panel')).toContainElement(inSheet);
    await openReport();
    expect(panel()).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(inSheet).toHaveFocus();
    expect(panelState().open).toBe(true);
    await user.keyboard('{Escape}');
    expect(panelState().open).toBe(false);
    expect(hasOpenModal()).toBe(false);
  });

  it.each([1500, 564])('survives rapid open, hide, switch and close at %ipx', async width => {
    setWidth(width);
    render(<Page />);
    const store = useFilePreviewStore.getState;
    await openReport();
    const aside = panel();
    const scroller = screen.getByTestId('html-preview');
    scroller.scrollTop = 120;
    act(() => { store().toggle(); store().toggle(); store().toggle(); });
    expect(aside).toHaveAttribute('inert');
    fireEvent.click(screen.getByRole('button', { name: 'Files' }));
    fireEvent.click(screen.getByRole('button', { name: 'Changes' }));
    fireEvent.click(toggle());
    expect(panel()).toBe(aside);
    expect(screen.getByTestId('html-preview')).toBe(scroller);
    expect(scroller.scrollTop).toBe(120);
    expect(htmlPreview.open).toHaveBeenCalledOnce();

    fireEvent.click(toggle());
    act(() => store().open('/scratch/report.html'));
    act(() => store().open('/scratch/other.html'));
    await screen.findByTestId('html-preview-guest');
    expect(panel()).toBe(aside);
    expect(toggle()).toHaveAttribute('aria-pressed', 'true');
    expect(read).toHaveBeenLastCalledWith('/scratch/other.html');

    await act(async () => store().close());
    expect(screen.queryByTestId('local-file-preview')).toBeNull();
    expect(screen.queryByTestId('file-preview-backdrop')).toBeNull();
    expect(store()).toMatchObject({ target: null, visible: false, drawer: false });
    expect(htmlPreview.close).toHaveBeenCalledTimes(htmlPreview.open.mock.calls.length);
    act(() => store().toggle());
    expect(store().visible).toBe(false);
    act(() => useAgentPanelStore.getState().update(scope, { open: false }));
    expect(hasOpenModal()).toBe(false);
  });
});
