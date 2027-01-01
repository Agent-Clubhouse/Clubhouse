import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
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
