import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { AgentArtifactApi, AgentArtifactConfirmResult, AgentArtifactConsent, AgentArtifactPin, AgentArtifactFrame, AgentArtifactMetadata } from '../../shared/agent-artifact-types';
import { AGENT_ARTIFACT_AGENT_WAITING } from '../../shared/agent-artifact-types';
import { DISPATCHER_PROJECT_ID } from '../../shared/dispatcher-types';
import { AgentPanelArtifactsSurface } from './AgentPanelArtifactsSurface';
import { DEFAULT_PANEL, DISPATCHER_PANEL_SURFACES, panelScopeKey, useAgentPanelStore } from './agentPanelStore';
const scope = { hostId: 'local', projectId: 'project', agentId: 'owner' };
const artifact: AgentArtifactMetadata = { hostId: 'host', pairingIncarnation: 'local', projectId: 'project', agentId: 'owner', artifactId: 'report', title: 'Report', versions: [1, 2], latestVersion: 2 };
const status = { dirty: false, hasRemoteUrls: false, blockedRemoteRequests: 0, documentGeneration: 'document' };
const pixels: AgentArtifactFrame = { image: 'data:image/png;base64,aGVsbG8=', width: 800, height: 600, dirty: false, dataRevision: 1, clearGeneration: 0, documentGeneration: 'document' };
const anchor = { selector: '#chart', textQuote: '<chart>Untrusted quote', offset: 0, rect: { x: 10, y: 20, width: 40, height: 60 } };
let original: AgentArtifactApi;
let api: AgentArtifactApi;
async function settle() { await act(async () => { await Promise.resolve(); }); }
async function capture() { await act(async () => { await vi.advanceTimersByTimeAsync(250); }); }
beforeEach(() => {
  vi.useFakeTimers();
  original = window.clubhouse.agentArtifact;
  api = {
    ...original,
    list: vi.fn<AgentArtifactApi['list']>().mockResolvedValue([artifact]),
    open: vi.fn<AgentArtifactApi['open']>().mockResolvedValue({ view: 'owned-view', documentGeneration: 'document' }),
    close: vi.fn<AgentArtifactApi['close']>().mockResolvedValue(undefined),
    setBounds: vi.fn<AgentArtifactApi['setBounds']>().mockResolvedValue(undefined),
    status: vi.fn<AgentArtifactApi['status']>().mockResolvedValue(status),
    frame: vi.fn<AgentArtifactApi['frame']>().mockResolvedValue(pixels),
    input: vi.fn<AgentArtifactApi['input']>().mockResolvedValue(undefined),
    consent: vi.fn<AgentArtifactApi['consent']>().mockImplementation(async (_id, enabled) => ({ enabled, version: 2, disclosure: 'External scripts can access shared data.' })),
    observe: vi.fn<AgentArtifactApi['observe']>().mockResolvedValue({ token: 'observed', anchor, documentGeneration: 'document' }),
    previewComment: vi.fn<AgentArtifactApi['previewComment']>().mockResolvedValue({ token: 'comment-review', kind: 'comment', payload: 'exact reviewed comment', image: pixels.image, expiresAt: 60000 }),
    previewChanges: vi.fn<AgentArtifactApi['previewChanges']>().mockResolvedValue({ token: 'changes-review', kind: 'send-changes', payload: 'exact bounded diff', expiresAt: 60000 }),
    pins: vi.fn<AgentArtifactApi['pins']>().mockResolvedValue([]),
    confirm: vi.fn<AgentArtifactApi['confirm']>().mockResolvedValue(undefined),
    previewReply: vi.fn<AgentArtifactApi['previewReply']>().mockResolvedValue({ token: 'reply-review', kind: 'comment', payload: 'exact reviewed reply', expiresAt: 60000 }),
    mentionTargets: vi.fn<AgentArtifactApi['mentionTargets']>().mockResolvedValue([{ agentId: 'chat', name: 'Navi', kind: 'dispatcher', running: true }]),
  };
  window.clubhouse.agentArtifact = api;
  useAgentPanelStore.setState({ panels: {} });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 600));
});
afterEach(async () => { cleanup(); await settle(); vi.useRealTimers(); vi.restoreAllMocks(); window.clubhouse.agentArtifact = original; });
describe('trusted artifact surface', () => {
  it('reconciles legacy tabs, hides irrelevant disclosure and gives the only header the shell actions', async () => {
    const id = '3beeabae-c842-44db-bbbd-e1fe094cf2fd';
    vi.mocked(api.list).mockResolvedValue([{ ...artifact, artifactId: id, versionDetails: [{ version: 2, createdAt: 1, bytes: 2048 }] }]);
    useAgentPanelStore.getState().update(scope, { open: true, innerTabs: { artifacts: { tabs: [{ id, title: id }], activeTab: id } } });
    render(<AgentPanelArtifactsSurface scope={scope} />); await settle();
    const panel = () => useAgentPanelStore.getState().panels[panelScopeKey(scope)];
    expect(panel().innerTabs.artifacts?.tabs[0].title).toBe('Report');
    expect(document.body.textContent).not.toContain(id);
    expect(screen.getByRole('banner')).toHaveClass('h-[44px]');
    expect(screen.queryByRole('button', { name: 'Remote content' })).toBeNull();
    expect(screen.queryByText(/External scripts/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Version 2' })); await settle();
    expect(screen.getByText(/2 KB/)).toBeVisible();
    expect(api.setBounds).toHaveBeenLastCalledWith('owned-view', null);
    expect(screen.getByRole('img')).toHaveAttribute('src', pixels.image);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(api.setBounds).toHaveBeenLastCalledWith('owned-view', { x: 0, y: 0, width: 800, height: 600 });
    fireEvent.click(screen.getByRole('button', { name: 'More artifact options' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Follow' }));
    expect(panel().follow).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Pin panel beside chat' }));
    expect(panel().sheet).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Expand panel' }));
    expect(panel().expanded).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Close panel' }));
    expect(panel().open).toBe(false);
  });
  it('freezes for file previews and deactivation and reattaches without reopening', async () => {
    const mounted = render(<AgentPanelArtifactsSurface scope={scope} />); await settle();
    const overlay = document.createElement('aside');
    overlay.setAttribute('data-file-preview', '');
    try {
      document.body.append(overlay); await settle(); await capture();
      expect(api.setBounds).toHaveBeenLastCalledWith('owned-view', null);
      expect(api.frame).toHaveBeenCalledExactlyOnceWith('owned-view', 800, 600);
    } finally { overlay.remove(); }
    await settle(); await capture();
    expect(api.setBounds).toHaveBeenLastCalledWith('owned-view', { x: 0, y: 0, width: 800, height: 600 });
    mounted.rerender(<AgentPanelArtifactsSurface scope={scope} active={false} />); await settle();
    expect(api.setBounds).toHaveBeenLastCalledWith('owned-view', null);
    expect(api.frame).toHaveBeenCalledTimes(2);
    mounted.rerender(<AgentPanelArtifactsSurface scope={scope} />); await settle();
    expect(api.open).toHaveBeenCalledTimes(1);
    expect(api.setBounds).toHaveBeenLastCalledWith('owned-view', { x: 0, y: 0, width: 800, height: 600 });
  });
  it('shows Dispatcher Chat artifacts in its synthetic project and refuses foreign project material', async () => {
    const dispatcherScope = { hostId: 'local', projectId: DISPATCHER_PROJECT_ID, agentId: 'chat', allowedSurfaces: DISPATCHER_PANEL_SURFACES };
    const own = { ...artifact, projectId: DISPATCHER_PROJECT_ID, agentId: 'chat' };
    vi.mocked(api.list).mockResolvedValue([own, { ...artifact, artifactId: 'foreign' }]);
    useAgentPanelStore.getState().update(dispatcherScope, { open: true, surface: 'artifacts', innerTabs: { artifacts: {
      tabs: [{ id: 'report', artifactId: 'report', version: 1, title: 'Plan' }], activeTab: 'report',
    } } });
    render(<AgentPanelArtifactsSurface scope={dispatcherScope} />); await settle(); await capture();
    expect(api.open).toHaveBeenCalledExactlyOnceWith('report', 1);
    expect(screen.getByText('v1')).toBeInTheDocument();
    expect(api.setBounds).toHaveBeenCalledWith('owned-view', { x: 0, y: 0, width: 800, height: 600 });
    expect(api.frame).not.toHaveBeenCalled();
    expect(api.open).not.toHaveBeenCalledWith('foreign', expect.anything());
  });
  it('shows an empty state without opening another agent or project artifact', async () => {
    vi.mocked(api.list).mockResolvedValue([{ ...artifact, agentId: 'foreign' }, { ...artifact, projectId: 'foreign' }]);
    render(<AgentPanelArtifactsSurface scope={scope} />); await settle();
    expect(screen.getByText(/No artifacts yet/)).toBeInTheDocument();
    expect(api.open).not.toHaveBeenCalled(); expect(api.confirm).not.toHaveBeenCalled();
  });
  it('mounts the selected immutable version and exposes remote content only through human consent', async () => {
    vi.mocked(api.status).mockResolvedValue({ ...status, hasRemoteUrls: true });
    render(<AgentPanelArtifactsSurface scope={scope} />); await settle(); await capture();
    expect(api.open).toHaveBeenCalledWith('report', 2);
    expect(screen.getByText('v2')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remote content' })); await settle();
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    expect(screen.getByText(/External scripts can read and change/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox')); await settle();
    expect(api.consent).toHaveBeenCalledWith('owned-view', true);
    expect(screen.getByRole('checkbox')).toBeChecked();
    fireEvent.click(screen.getByRole('checkbox')); await settle();
    expect(api.consent).toHaveBeenLastCalledWith('owned-view', false);
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    fireEvent.click(screen.getByRole('checkbox')); await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Version 2' }));
    fireEvent.click(screen.getByRole('button', { name: 'Previous version' })); await settle();
    expect(api.close).toHaveBeenCalledWith('owned-view'); expect(api.open).toHaveBeenLastCalledWith('report', 1);
    fireEvent.click(screen.getByRole('button', { name: 'Remote content' }));
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Version 1' }));
    expect(screen.getByRole('button', { name: 'Previous version' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Next version' })); await settle();
    expect(api.open).toHaveBeenLastCalledWith('report', 2);
  });
  it('revokes immediately during a deferred enable and ignores its stale completion', async () => {
    vi.mocked(api.status).mockResolvedValue({ ...status, blockedRemoteRequests: 1 });
    let resolveEnable: ((value: AgentArtifactConsent) => void) | undefined;
    vi.mocked(api.consent).mockImplementation((_id, enabled) => enabled
      ? new Promise<AgentArtifactConsent>(resolve => { resolveEnable = resolve; })
      : Promise.resolve({ enabled: false, version: 2, disclosure: 'Revoked' }));
    render(<AgentPanelArtifactsSurface scope={scope} />); await settle(); await capture();
    fireEvent.click(screen.getByRole('button', { name: 'Remote content' }));
    expect(screen.getByText('1 remote request blocked')).toBeVisible();
    fireEvent.click(screen.getByRole('checkbox')); await settle();
    expect(api.consent).toHaveBeenCalledExactlyOnceWith('owned-view', true);
    expect(screen.getByRole('checkbox')).toBeChecked();
    expect(screen.getByRole('checkbox')).toBeEnabled();
    fireEvent.click(screen.getByRole('checkbox')); await settle();
    // The enable is still unresolved: revocation must already have reached the host.
    expect(api.consent).toHaveBeenLastCalledWith('owned-view', false);
    expect(api.consent).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Remote content' }));
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    await act(async () => { resolveEnable!({ enabled: true, version: 2, disclosure: 'Stale enable' }); }); await settle();
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(api.consent).toHaveBeenCalledTimes(2);
  });
  it('shows Send changes only when the host dirty predicate is true and confirms only on human send', async () => {
    render(<AgentPanelArtifactsSurface scope={scope} />); await settle(); await capture();
    expect(screen.queryByRole('button', { name: 'Send changes' })).not.toBeInTheDocument();
    vi.mocked(api.status).mockResolvedValue({ ...status, dirty: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    fireEvent.click(screen.getByRole('button', { name: 'Send changes' })); await settle();
    expect(api.previewChanges).toHaveBeenCalledWith('owned-view');
    expect(screen.getByText('exact bounded diff')).toBeInTheDocument(); expect(api.confirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm & Send' })); await settle();
    expect(api.confirm).toHaveBeenCalledExactlyOnceWith('changes-review');
  });
  it('captures host click coordinates and previews the quote and native crop but no selector, without automatic sending', async () => {
    render(<AgentPanelArtifactsSurface scope={scope} />); await settle(); await capture();
    fireEvent.click(screen.getByRole('button', { name: 'Comment' })); await settle();
    fireEvent.click(screen.getByRole('group', { name: 'Artifact surface' }), { clientX: 50, clientY: 60 }); await settle();
    expect(api.observe).toHaveBeenCalledWith('owned-view', 50, 60); expect(api.input).not.toHaveBeenCalled();
    expect(document.body.innerHTML).not.toContain('#chart'); expect(screen.getByText('<chart>Untrusted quote')).toBeInTheDocument();
    expect(document.querySelector('chart')).toBeNull();
    fireEvent.change(screen.getByRole('textbox', { name: 'Comment text' }), { target: { value: 'Change this' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review comment' })); await settle();
    expect(api.previewComment).toHaveBeenCalledWith('owned-view', 'observed', 'Change this');
    expect(screen.getByRole('img', { name: 'Native cropped preview of comment anchor' })).toHaveAttribute('src', pixels.image);
    expect(api.confirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm & Send' })); await settle();
    expect(api.confirm).toHaveBeenCalledExactlyOnceWith('comment-review');
  });
  it('labels detached pin creation versions and preserves state while hidden', async () => {
    vi.mocked(api.pins).mockResolvedValue([{ id: 'pin', version: 1, anchor, detached: true, comment: 'Earlier comment' }, { id: 'pin2', version: 2, anchor, detached: false, comment: 'Anchored comment' }]);
    const mounted = render(<AgentPanelArtifactsSurface scope={scope} />); await settle(); await capture();
    fireEvent.click(screen.getByRole('button', { name: 'Pins / Comments' })); await settle();
    expect(screen.getByText('Detached · v1')).toBeInTheDocument();
    expect(screen.getByText('Pinned · v2')).toBeInTheDocument();
    const captures = vi.mocked(api.frame).mock.calls.length;
    mounted.rerender(<AgentPanelArtifactsSurface scope={scope} active={false} />); await settle();
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(api.frame).toHaveBeenCalledTimes(captures); expect(api.close).not.toHaveBeenCalled();
    mounted.rerender(<AgentPanelArtifactsSurface scope={scope} />); await settle();
    expect(screen.getByText('Earlier comment')).toBeInTheDocument(); expect(api.open).toHaveBeenCalledTimes(1);
  });
  it('moves the native rectangle only for actual layout changes and ignores late freeze captures', async () => {
    let measure: () => void;
    class Observer {
      constructor(callback: () => void) { measure = callback; }
      observe() {}
      disconnect() {}
    }
    const originalObserver = Object.getOwnPropertyDescriptor(window, 'ResizeObserver');
    Object.defineProperty(window, 'ResizeObserver', { configurable: true, value: Observer });
    try {
      let release: (result: AgentArtifactFrame) => void;
      vi.mocked(api.frame).mockImplementationOnce(() => new Promise(done => { release = done; }));
      render(<AgentPanelArtifactsSurface scope={scope} />); await settle();
      vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue(new DOMRect(320.4, 44, 460.6, 900));
      act(() => { measure(); measure(); });
      const rect = { x: 320, y: 44, width: 461, height: 900 };
      expect(api.setBounds).toHaveBeenCalledTimes(2);
      expect(api.setBounds).toHaveBeenLastCalledWith('owned-view', rect);
      fireEvent.click(screen.getByRole('button', { name: 'Comment' }));
      expect(api.frame).toHaveBeenCalledWith('owned-view', 461, 900);
      expect(api.setBounds).toHaveBeenLastCalledWith('owned-view', null);
      fireEvent.click(screen.getByRole('button', { name: 'Comment' }));
      await act(async () => { release(pixels); });
      expect(api.setBounds).toHaveBeenLastCalledWith('owned-view', rect);
      expect(screen.queryByRole('img')).toBeNull();
    } finally {
      if (originalObserver) Object.defineProperty(window, 'ResizeObserver', originalObserver);
      else Reflect.deleteProperty(window, 'ResizeObserver');
    }
  });
  it('detaches immediately but coalesces rapid menu captures and preserves anchors in a narrowed viewport', async () => {
    render(<AgentPanelArtifactsSurface scope={scope} />); await settle();
    const version = screen.getByRole('button', { name: 'Version 2' });
    fireEvent.click(version); await settle();
    expect(api.frame).toHaveBeenCalledTimes(1);
    fireEvent.click(version);
    fireEvent.click(screen.getByRole('button', { name: 'Pins / Comments' }));
    expect(api.setBounds).toHaveBeenLastCalledWith('owned-view', null);
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Comment' })); await settle();
    expect(api.frame).toHaveBeenCalledTimes(1);
    await capture();
    expect(api.frame).toHaveBeenCalledTimes(2);
    const image = screen.getByRole('img');
    expect(image).toHaveClass('object-cover', 'object-left-top');
    vi.spyOn(image, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 50, 400, 600));
    fireEvent.click(screen.getByRole('group', { name: 'Artifact surface' }), { clientX: 200, clientY: 350 }); await settle();
    expect(api.observe).toHaveBeenCalledWith('owned-view', 100, 300);
  });
  it('waits for an outstanding frame before capturing a different overlay', async () => {
    let release!: (result: AgentArtifactFrame) => void;
    vi.mocked(api.frame).mockImplementationOnce(() => new Promise(done => { release = done; }));
    render(<AgentPanelArtifactsSurface scope={scope} />); await settle();
    const version = screen.getByRole('button', { name: 'Version 2' });
    fireEvent.click(version);
    fireEvent.click(version);
    fireEvent.click(screen.getByRole('button', { name: 'More artifact options' }));
    await capture();
    expect(api.frame).toHaveBeenCalledTimes(1);
    await act(async () => { release({ ...pixels, image: 'stale' }); });
    expect(screen.queryByRole('img')).toBeNull();
    await capture();
    expect(api.frame).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('img')).toHaveAttribute('src', pixels.image);
  });
  it('uses native input without forwarding clicks, keys, wheel bursts or polling frames', async () => {
    render(<AgentPanelArtifactsSurface scope={scope} />); await settle(); await capture();
    fireEvent.click(screen.getByRole('group', { name: 'Artifact surface' }), { clientX: 25, clientY: 30 });
    const group = screen.getByRole('group', { name: 'Artifact surface' });
    for (let i = 0; i < 100; i++) fireEvent.wheel(group, { deltaY: i });
    fireEvent.keyDown(group, { key: 'Meta' });
    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
    expect(api.input).not.toHaveBeenCalled();
    expect(api.frame).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(api.observe).not.toHaveBeenCalled(); expect(api.confirm).not.toHaveBeenCalled();
  });
  it('refuses stale confirmations without retry and keeps the failure visible', async () => {
    vi.mocked(api.status).mockResolvedValue({ ...status, dirty: true });
    vi.mocked(api.confirm).mockRejectedValue(new Error('stale'));
    render(<AgentPanelArtifactsSurface scope={scope} />); await settle(); await capture();
    fireEvent.click(screen.getByRole('button', { name: 'Send changes' })); await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm & Send' })); await settle();
    expect(screen.getByRole('alert')).toHaveTextContent('Review again'); expect(api.confirm).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Confirm & Send' })).not.toBeInTheDocument();
  });
  it.each([
    [AGENT_ARTIFACT_AGENT_WAITING, 'The agent is waiting for an answer in its terminal, so nothing was sent. Answer it there first, then send again.'],
    [`${AGENT_ARTIFACT_AGENT_WAITING} PRIVATE_DETAIL`, 'This action could not complete.'],
    ['PRIVATE_DETAIL', 'This action could not complete.'],
  ])('says why a comment was not sent (%s) without the error\'s own text, and keeps the comment', async (message, shown) => {
    // As Electron hands a main-process error to the renderer.
    vi.mocked(api.confirm).mockRejectedValue(new Error(`Error invoking remote method 'agent-artifact:confirm': Error: ${message}`));
    render(<AgentPanelArtifactsSurface scope={scope} />); await settle(); await capture();
    fireEvent.click(screen.getByRole('button', { name: 'Comment' })); await settle();
    fireEvent.click(screen.getByRole('group', { name: 'Artifact surface' }), { clientX: 50, clientY: 60 }); await settle();
    fireEvent.change(screen.getByRole('textbox', { name: 'Comment text' }), { target: { value: 'Change this' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review comment' })); await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm & Send' })); await settle();
    expect(screen.getByRole('alert')).toHaveTextContent(shown);
    expect(document.body.textContent).not.toMatch(/PRIVATE_DETAIL|agent-artifact:/);
    expect(screen.getByRole('textbox', { name: 'Comment text' })).toHaveValue('Change this');
  });
  it('closes a late opening view after unmount without starting captures', async () => {
    let resolve: ((value: { view: string; documentGeneration: string }) => void) | undefined;
    vi.mocked(api.open).mockImplementation(() => new Promise(done => { resolve = done; }));
    const mounted = render(<AgentPanelArtifactsSurface scope={scope} />); await settle();
    expect(api.open).toHaveBeenCalledTimes(1); mounted.unmount();
    await act(async () => { resolve!({ view: 'late', documentGeneration: 'late' }); }); await settle();
    expect(api.close).toHaveBeenCalledExactlyOnceWith('late'); expect(api.frame).not.toHaveBeenCalled();
  });
  it('fails closed on a remote panel without using the local artifact catalog', async () => {
    render(<AgentPanelArtifactsSurface scope={{ ...scope, hostId: 'remote:host' }} />); await settle();
    expect(screen.getByText('Artifacts are unavailable on this remote panel.')).toBeInTheDocument();
    expect(api.list).not.toHaveBeenCalled(); expect(api.open).not.toHaveBeenCalled();
  });
  it('uses MCP artifact/version selection and renders a selector only for multiple owned artifacts', async () => {
    vi.mocked(api.list).mockResolvedValue([artifact, { ...artifact, artifactId: 'second', title: 'Second' }]);
    useAgentPanelStore.setState({ panels: { [panelScopeKey(scope)]: { ...DEFAULT_PANEL, innerTabs: { artifacts: { activeTab: 'report', tabs: [{ id: 'report', title: 'Report', artifactId: 'report', version: 1 }] } } } } });
    render(<AgentPanelArtifactsSurface scope={scope} />); await settle();
    expect(api.open).toHaveBeenCalledWith('report', 1);
    fireEvent.click(screen.getByRole('button', { name: 'Switch artifact, Report' }));
    fireEvent.click(screen.getByText('Second')); await settle();
    expect(api.open).toHaveBeenLastCalledWith('second', 2);
  });

  describe('comment threads', () => {
    const pin: AgentArtifactPin = { id: 'pin', version: 2, anchor, detached: false, comment: 'Root comment', createdAt: 1 };
    const reply = { id: 'reply', authorKind: 'agent' as const, authorName: 'Scout', body: 'Fixed it', createdAt: 2 };
    const waiting: AgentArtifactConfirmResult = { threadId: 'pin', deliveries: [
      { agentId: 'chat', name: 'Navi', status: 'delivered' }, { agentId: 'scout', name: 'Scout', status: 'waiting', reason: AGENT_ARTIFACT_AGENT_WAITING },
    ] };
    async function openFromMenu() {
      render(<AgentPanelArtifactsSurface scope={scope} />); await settle(); await capture();
      fireEvent.click(screen.getByRole('button', { name: 'Pins / Comments' })); await settle();
      fireEvent.click(screen.getByRole('button', { name: /Root comment/ })); await settle(); await capture();
    }
    async function reviewReply(text: string) {
      fireEvent.change(screen.getByRole('textbox', { name: 'Reply text' }), { target: { value: text } });
      fireEvent.click(screen.getByRole('button', { name: 'Review reply' })); await settle();
    }
    async function reviewComment() {
      render(<AgentPanelArtifactsSurface scope={scope} />); await settle(); await capture();
      fireEvent.click(screen.getByRole('button', { name: 'Comment' })); await settle(); await capture();
      fireEvent.click(screen.getByRole('group', { name: 'Artifact surface' }), { clientX: 50, clientY: 60 }); await settle();
      fireEvent.change(screen.getByRole('textbox', { name: 'Comment text' }), { target: { value: 'Change this' } });
      fireEvent.click(screen.getByRole('button', { name: 'Review comment' })); await settle();
    }

    it('selects the most recently edited artifact by default', async () => {
      const at = (createdAt: number) => ({ versionDetails: [{ version: 2, createdAt, bytes: 1 }] });
      vi.mocked(api.list).mockResolvedValue([{ ...artifact, ...at(1) }, { ...artifact, artifactId: 'recent', ...at(2) }]);
      render(<AgentPanelArtifactsSurface scope={scope} />); await settle();
      expect(api.open).toHaveBeenCalledExactlyOnceWith('recent', 2);
    });
    it('opens a thread from the menu over a detached view, shows live agent replies, and reattaches on close', async () => {
      vi.mocked(api.pins).mockResolvedValue([pin]);
      await openFromMenu();
      expect(screen.getByRole('dialog', { name: 'Comment · v2' })).toBeInTheDocument();
      expect(screen.queryByRole('complementary', { name: 'Artifact pins' })).toBeNull();
      expect(api.setBounds).toHaveBeenLastCalledWith('owned-view', null);
      vi.mocked(api.pins).mockResolvedValue([{ ...pin, replies: [reply] }]);
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(screen.getByText('Fixed it')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Close' })); await settle();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(api.setBounds).toHaveBeenLastCalledWith('owned-view', { x: 0, y: 0, width: 800, height: 600 });
      const reads = vi.mocked(api.pins).mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
      expect(vi.mocked(api.pins).mock.calls.length).toBeLessThanOrEqual(reads + 1);
    });
    it('opens a thread from its marker without observing the artifact under it', async () => {
      vi.mocked(api.pins).mockResolvedValue([pin]);
      render(<AgentPanelArtifactsSurface scope={scope} />); await settle(); await capture();
      expect(screen.queryByRole('button', { name: 'Open comment 1' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Comment' })); await settle(); await capture();
      fireEvent.click(screen.getByRole('button', { name: 'Open comment 1' })); await settle();
      expect(screen.getByRole('dialog', { name: 'Comment · v2' })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('dialog'));
      expect(api.observe).not.toHaveBeenCalled();
    });
    it('sends a reply only after confirmation, then keeps the thread open with an empty draft', async () => {
      vi.mocked(api.pins).mockResolvedValue([pin]);
      await openFromMenu();
      fireEvent.click(screen.getByRole('checkbox', { name: 'Assign to Navi' }));
      await reviewReply('Thanks');
      expect(api.previewReply).toHaveBeenCalledExactlyOnceWith('owned-view', 'pin', 'Thanks', { assignToDispatcher: true });
      expect(screen.getByText('exact reviewed reply')).toBeInTheDocument(); expect(api.confirm).not.toHaveBeenCalled();
      vi.mocked(api.pins).mockResolvedValue([{ ...pin, replies: [{ ...reply, authorKind: 'user', authorName: 'User', body: 'Thanks' }] }]);
      fireEvent.click(screen.getByRole('button', { name: 'Confirm & Send' })); await settle(); await settle();
      expect(api.confirm).toHaveBeenCalledExactlyOnceWith('reply-review');
      expect(screen.getByText('Thanks')).toBeInTheDocument();
      expect(screen.getByRole('textbox', { name: 'Reply text' })).toHaveValue('');
      expect(screen.queryByRole('status')).toBeNull();
    });
    it('returns to the draft when a review is cancelled', async () => {
      vi.mocked(api.pins).mockResolvedValue([pin]);
      await openFromMenu(); await reviewReply('Thanks');
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); await settle();
      expect(screen.getByRole('textbox', { name: 'Reply text' })).toHaveValue('Thanks'); expect(api.confirm).not.toHaveBeenCalled();
    });
    it('opens the saved thread with a plain notice when only some agents got a new comment', async () => {
      vi.mocked(api.confirm).mockResolvedValue(waiting);
      await reviewComment();
      vi.mocked(api.pins).mockResolvedValue([pin]);
      fireEvent.click(screen.getByRole('button', { name: 'Confirm & Send' })); await settle(); await settle();
      expect(screen.getByRole('dialog', { name: 'Comment · v2' })).toHaveTextContent('Root comment');
      expect(screen.getByRole('status')).toHaveTextContent('Comment saved. Scout is waiting for an answer');
      expect(document.body.textContent).not.toContain('agent-artifact:');
    });
    it('never asks to send again when only the refresh after sending failed', async () => {
      vi.mocked(api.confirm).mockResolvedValue(waiting);
      await reviewComment();
      vi.mocked(api.pins).mockRejectedValue(new Error('stale'));
      fireEvent.click(screen.getByRole('button', { name: 'Confirm & Send' })); await settle(); await settle();
      expect(screen.queryByRole('alert')).toBeNull(); expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.getByRole('status')).toHaveTextContent('Scout is waiting');
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
      expect(screen.queryByRole('status')).toBeNull();
    });
    it('keeps the card in a stacking context below an open toolbar menu', async () => {
      vi.mocked(api.status).mockResolvedValue({ ...status, hasRemoteUrls: true });
      vi.mocked(api.pins).mockResolvedValue([pin]);
      await openFromMenu();
      fireEvent.click(screen.getByRole('button', { name: 'Remote content' })); await settle();
      const surface = screen.getByRole('group', { name: 'Artifact surface' });
      const header = screen.getByRole('banner');
      expect(surface).toContainElement(screen.getByRole('dialog', { name: 'Comment · v2' }));
      expect(header).toContainElement(screen.getByText(/External scripts can read and change/));
      expect(surface).toHaveClass('relative', 'isolate', 'z-0'); expect(surface).not.toContainElement(header);
      expect(header).toHaveClass('relative', 'z-raised');
    });
    it.each(['previewComment', 'previewReply', 'observe'] as const)('ignores a %s that resolves after consent is revoked', async method => {
      vi.mocked(api.status).mockResolvedValue({ ...status, hasRemoteUrls: true });
      vi.mocked(api.pins).mockResolvedValue([pin]);
      let release!: () => void;
      const hold = <T,>(value: T) => new Promise<T>(done => { release = () => done(value); });
      const late = { token: 'late', kind: 'comment' as const, payload: 'late payload', expiresAt: 60000 };
      if (method === 'observe') vi.mocked(api.observe).mockImplementation(() => hold({ token: 'late', anchor, documentGeneration: 'document' }));
      else vi.mocked(api[method]).mockImplementation(() => hold(late));
      render(<AgentPanelArtifactsSurface scope={scope} />); await settle(); await capture();
      fireEvent.click(screen.getByRole('button', { name: 'Remote content' }));
      fireEvent.click(screen.getByRole('checkbox', { name: /Allow remote/ })); await settle();
      fireEvent.click(screen.getByRole('button', { name: 'Comment' })); await settle(); await capture();
      if (method === 'previewReply') { fireEvent.click(screen.getByRole('button', { name: 'Open comment 1' })); await settle(); await reviewReply('Hi'); }
      else {
        fireEvent.click(screen.getByRole('group', { name: 'Artifact surface' }), { clientX: 50, clientY: 60 }); await settle();
        if (method === 'previewComment') {
          fireEvent.change(screen.getByRole('textbox', { name: 'Comment text' }), { target: { value: 'Hi' } });
          fireEvent.click(screen.getByRole('button', { name: 'Review comment' })); await settle();
        }
      }
      expect(api[method]).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole('button', { name: 'Remote content' }));
      fireEvent.click(screen.getByRole('checkbox', { name: /Allow remote/ })); await settle();
      expect(api.consent).toHaveBeenLastCalledWith('owned-view', false);
      await act(async () => { release(); }); await settle();
      expect(screen.queryByRole('dialog')).toBeNull(); expect(screen.queryByText('late payload')).toBeNull();
    });
    it('explains an ambiguous name and keeps the draft', async () => {
      vi.mocked(api.pins).mockResolvedValue([pin]);
      vi.mocked(api.previewReply).mockRejectedValue(new Error("Error invoking remote method 'x': Error: agent-artifact:ambiguous"));
      await openFromMenu(); await reviewReply('@Scout look');
      expect(screen.getByRole('alert')).toHaveTextContent('Pick one from the @ list');
      expect(screen.getByRole('textbox', { name: 'Reply text' })).toHaveValue('@Scout look');
    });
    it('closes a thread that no longer exists and shows the live artifact again', async () => {
      vi.mocked(api.pins).mockResolvedValue([pin]);
      await openFromMenu();
      vi.mocked(api.pins).mockResolvedValue([]);
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(api.setBounds).toHaveBeenLastCalledWith('owned-view', { x: 0, y: 0, width: 800, height: 600 });
    });
  });
});
