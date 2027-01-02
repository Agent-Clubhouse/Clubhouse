import { Profiler } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { AgentArtifactApi, AgentArtifactConfirmResult, AgentArtifactConsent, AgentArtifactDraft, AgentArtifactDraftWrite, AgentArtifactPin, AgentArtifactFrame, AgentArtifactMetadata } from '../../shared/agent-artifact-types';
import { AGENT_ARTIFACT_AGENT_WAITING } from '../../shared/agent-artifact-types';
import { DISPATCHER_PROJECT_ID } from '../../shared/dispatcher-types';
import { AgentPanelArtifactsSurface } from './AgentPanelArtifactsSurface';
import { DEFAULT_PANEL, DISPATCHER_PANEL_SURFACES, panelScopeKey, useAgentPanelStore } from './agentPanelStore';
import { DRAFT_WRITE_PAUSE_MS } from './useArtifactDrafts';
const scope = { hostId: 'local', projectId: 'project', agentId: 'owner' };
const artifact: AgentArtifactMetadata = { hostId: 'host', pairingIncarnation: 'local', projectId: 'project', agentId: 'owner', artifactId: 'report', title: 'Report', versions: [1, 2], latestVersion: 2 };
const status = { dirty: false, hasRemoteUrls: false, blockedRemoteRequests: 0, documentGeneration: 'document' };
const pixels: AgentArtifactFrame = { image: 'data:image/png;base64,aGVsbG8=', width: 800, height: 600, dirty: false, dataRevision: 1, clearGeneration: 0, documentGeneration: 'document' };
const anchor = { selector: '#chart', textQuote: '<chart>Untrusted quote', offset: 0, rect: { x: 10, y: 20, width: 40, height: 60 } };
let original: AgentArtifactApi;
let api: AgentArtifactApi;
/** What the host holds: drafts, the version that is open and the draft under review. */
let stored: AgentArtifactDraft[];
let openVersion: number;
let reviewed: string;
let serial: number;
function write(input: AgentArtifactDraftWrite): AgentArtifactDraft {
  const old = 'id' in input ? stored.find(item => item.id === input.id && item.revision === input.revision) : undefined;
  if ('id' in input && !old) throw new Error('agent-artifact:stale');
  const { text, picks, assignToDispatcher } = input;
  const base = old ?? { id: `draft-${++serial}`, version: openVersion, anchor, ...('threadId' in input ? { threadId: input.threadId } : {}) };
  const next: AgentArtifactDraft = { ...base, text, picks, assignToDispatcher, revision: `r${++serial}`, updatedAt: Date.now() };
  stored = [...stored.filter(item => item.id !== next.id), next];
  return { ...next };
}
/** Drains promise chains. Deferred host answers stay deferred. */
async function settle() { await act(async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); }); }
async function capture() { await act(async () => { await vi.advanceTimersByTimeAsync(250); }); }
beforeEach(() => {
  vi.useFakeTimers();
  original = window.clubhouse.agentArtifact;
  stored = []; openVersion = 0; reviewed = ''; serial = 0;
  api = {
    ...original,
    drafts: vi.fn<AgentArtifactApi['drafts']>().mockImplementation(async () => stored.map(item => ({ ...item }))),
    saveDraft: vi.fn<AgentArtifactApi['saveDraft']>().mockImplementation(async (_view, input) => write(input)),
    removeDraft: vi.fn<AgentArtifactApi['removeDraft']>().mockImplementation(async (_view, id) => { stored = stored.filter(item => item.id !== id); }),
    previewDraft: vi.fn<AgentArtifactApi['previewDraft']>().mockImplementation(async (_view, id) => {
      reviewed = id;
      const reply = !!stored.find(item => item.id === id)?.threadId;
      return reply ? { token: 'reply-review', kind: 'comment', payload: 'exact reviewed reply', expiresAt: 60000 }
        : { token: 'comment-review', kind: 'comment', payload: 'exact reviewed comment', image: pixels.image, expiresAt: 60000, draftRecipients: ['Scout'] };
    }),
    list: vi.fn<AgentArtifactApi['list']>().mockResolvedValue([artifact]),
    open: vi.fn<AgentArtifactApi['open']>().mockImplementation(async (_id, version) => { openVersion = version; return { view: 'owned-view', documentGeneration: 'document' }; }),
    close: vi.fn<AgentArtifactApi['close']>().mockResolvedValue(undefined),
    setBounds: vi.fn<AgentArtifactApi['setBounds']>().mockResolvedValue(undefined),
    status: vi.fn<AgentArtifactApi['status']>().mockResolvedValue(status),
    frame: vi.fn<AgentArtifactApi['frame']>().mockResolvedValue(pixels),
    input: vi.fn<AgentArtifactApi['input']>().mockResolvedValue(undefined),
    consent: vi.fn<AgentArtifactApi['consent']>().mockImplementation(async (_id, enabled) => ({ enabled, version: 2, disclosure: 'External scripts can access shared data.' })),
    observe: vi.fn<AgentArtifactApi['observe']>().mockResolvedValue({ token: 'observed', anchor, documentGeneration: 'document' }),
    previewComment: vi.fn<AgentArtifactApi['previewComment']>(),
    previewChanges: vi.fn<AgentArtifactApi['previewChanges']>().mockResolvedValue({ token: 'changes-review', kind: 'send-changes', payload: 'exact bounded diff', expiresAt: 60000 }),
    pins: vi.fn<AgentArtifactApi['pins']>().mockResolvedValue([]),
    confirm: vi.fn<AgentArtifactApi['confirm']>().mockImplementation(async () => { stored = stored.filter(item => item.id !== reviewed); }),
    previewReply: vi.fn<AgentArtifactApi['previewReply']>(),
    mentionTargets: vi.fn<AgentArtifactApi['mentionTargets']>().mockResolvedValue([{ agentId: 'chat', name: 'Navi', kind: 'dispatcher', running: true }]),
  };
  window.clubhouse.agentArtifact = api;
  useAgentPanelStore.setState({ panels: {} });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 600));
});
afterEach(async () => { cleanup(); await settle(); vi.useRealTimers(); vi.restoreAllMocks(); window.clubhouse.agentArtifact = original; });
describe('trusted artifact surface', () => {
  it('shows connected agents\' artifacts in the Dispatcher panel, opens them by id, and drops one that is disconnected', async () => {
    const chat = { hostId: 'local', projectId: DISPATCHER_PROJECT_ID, agentId: 'chat' };
    const own: AgentArtifactMetadata = { ...artifact, projectId: DISPATCHER_PROJECT_ID, agentId: 'chat', artifactId: 'plan', title: 'Plan', versionDetails: [{ version: 2, createdAt: 1, bytes: 1 }] };
    const theirs: AgentArtifactMetadata = { ...artifact, agentId: 'worker', versionDetails: [{ version: 2, createdAt: 9, bytes: 1 }], shared: true, ownerName: 'webapp-lead' };
    vi.mocked(api.list).mockResolvedValue([own, theirs, { ...artifact, agentId: 'stranger', artifactId: 'secret', title: 'Secret' }]);
    render(<AgentPanelArtifactsSurface scope={chat} />); await settle();
    expect(api.list).toHaveBeenCalledWith('dispatcher');
    expect(api.open).toHaveBeenLastCalledWith('report', 2);
    fireEvent.click(screen.getByRole('button', { name: 'Switch artifact, Report, From webapp-lead' })); await settle();
    // Beside the title, and on its row in the switcher.
    expect(screen.getAllByText('From webapp-lead')).toHaveLength(2);
    expect(document.body.textContent).not.toContain('Secret');
    vi.mocked(api.list).mockResolvedValue([own]);
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); }); await settle();
    expect(api.close).toHaveBeenCalledWith('owned-view');
    expect(api.open).toHaveBeenLastCalledWith('plan', 2);
  });
  it('asks only for its own artifacts in any other panel, and ignores a shared row there', async () => {
    vi.mocked(api.list).mockResolvedValue([{ ...artifact, agentId: 'worker', shared: true, ownerName: 'webapp-lead' }]);
    render(<AgentPanelArtifactsSurface scope={scope} />); await settle();
    expect(api.list).toHaveBeenCalledWith();
    expect(api.open).not.toHaveBeenCalled();
    expect(screen.getByText('No artifacts yet')).toBeVisible();
  });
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
    fireEvent.click(screen.getByRole('button', { name: 'Review & send' })); await settle();
    expect(api.saveDraft).toHaveBeenCalledExactlyOnceWith('owned-view', { text: 'Change this', picks: [], assignToDispatcher: false, observationToken: 'observed' });
    expect(api.previewDraft).toHaveBeenCalledExactlyOnceWith('owned-view', 'draft-1', 'r2');
    expect(api.previewComment).not.toHaveBeenCalled();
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
    fireEvent.click(screen.getByRole('button', { name: 'Review & send' })); await settle();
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
    expect(screen.getByText('Artifacts can’t be viewed from another computer.')).toBeInTheDocument();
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
      fireEvent.click(screen.getByRole('button', { name: 'Review & send' })); await settle();
    }
    async function reviewComment() {
      render(<AgentPanelArtifactsSurface scope={scope} />); await settle(); await capture();
      fireEvent.click(screen.getByRole('button', { name: 'Comment' })); await settle(); await capture();
      fireEvent.click(screen.getByRole('group', { name: 'Artifact surface' }), { clientX: 50, clientY: 60 }); await settle();
      fireEvent.change(screen.getByRole('textbox', { name: 'Comment text' }), { target: { value: 'Change this' } });
      fireEvent.click(screen.getByRole('button', { name: 'Review & send' })); await settle();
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
      expect(api.saveDraft).toHaveBeenCalledExactlyOnceWith('owned-view', { text: 'Thanks', picks: [], assignToDispatcher: true, threadId: 'pin' });
      expect(api.previewDraft).toHaveBeenCalledExactlyOnceWith('owned-view', 'draft-1', 'r2');
      expect(api.previewReply).not.toHaveBeenCalled();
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
    it.each(['comment', 'reply', 'observe'] as const)('ignores a late %s answer after consent is revoked', async flow => {
      vi.mocked(api.status).mockResolvedValue({ ...status, hasRemoteUrls: true });
      vi.mocked(api.pins).mockResolvedValue([pin]);
      let release!: () => void;
      const hold = <T,>(value: T) => new Promise<T>(done => { release = () => done(value); });
      const late = { token: 'late', kind: 'comment' as const, payload: 'late payload', expiresAt: 60000 };
      const method = flow === 'observe' ? 'observe' : 'previewDraft';
      if (flow === 'observe') vi.mocked(api.observe).mockImplementation(() => hold({ token: 'late', anchor, documentGeneration: 'document' }));
      else vi.mocked(api.previewDraft).mockImplementation(() => hold(late));
      render(<AgentPanelArtifactsSurface scope={scope} />); await settle(); await capture();
      fireEvent.click(screen.getByRole('button', { name: 'Remote content' }));
      fireEvent.click(screen.getByRole('checkbox', { name: /Allow remote/ })); await settle();
      fireEvent.click(screen.getByRole('button', { name: 'Comment' })); await settle(); await capture();
      if (flow === 'reply') { fireEvent.click(screen.getByRole('button', { name: 'Open comment 1' })); await settle(); await reviewReply('Hi'); }
      else {
        fireEvent.click(screen.getByRole('group', { name: 'Artifact surface' }), { clientX: 50, clientY: 60 }); await settle();
        if (flow === 'comment') {
          fireEvent.change(screen.getByRole('textbox', { name: 'Comment text' }), { target: { value: 'Hi' } });
          fireEvent.click(screen.getByRole('button', { name: 'Review & send' })); await settle();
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
      vi.mocked(api.previewDraft).mockRejectedValue(new Error("Error invoking remote method 'x': Error: agent-artifact:ambiguous"));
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

  describe('unsent drafts', () => {
    const surface = () => screen.getByRole('group', { name: 'Artifact surface' });
    const field = () => screen.getByRole('textbox', { name: 'Comment text' });
    const type = async (value: string) => { fireEvent.change(field(), { target: { value } }); await settle(); };
    async function compose(text = 'Change this') {
      const mounted = render(<AgentPanelArtifactsSurface scope={scope} />); await settle(); await capture();
      fireEvent.click(screen.getByRole('button', { name: 'Comment' })); await settle(); await capture();
      fireEvent.click(surface(), { clientX: 50, clientY: 60 }); await settle();
      await type(text);
      return mounted;
    }
    const close = async () => { fireEvent.click(screen.getByRole('button', { name: 'Close' })); await settle(); };
    async function openDraft(name: RegExp) {
      fireEvent.click(screen.getByRole('button', { name: /^Drafts \(/ })); await settle();
      fireEvent.click(screen.getByRole('button', { name })); await settle(); await settle(); await capture();
    }
    async function previousVersion() {
      fireEvent.click(screen.getByRole('button', { name: 'Version 2' }));
      fireEvent.click(screen.getByRole('button', { name: 'Previous version' })); await settle(); await capture();
    }
    async function reviewAndConfirm() {
      fireEvent.click(screen.getByRole('button', { name: 'Review & send' })); await settle();
      fireEvent.click(screen.getByRole('button', { name: 'Confirm & Send' })); await settle(); await settle();
    }
    const stuckSave = () => {
      let release!: () => void;
      vi.mocked(api.saveDraft).mockImplementationOnce((_view, input) => new Promise(done => { release = () => done(write(input)); }));
      return () => release();
    };

    it('keeps a note through closing the card, remounting and a restart, without sending it', async () => {
      const mounted = await compose(); await close();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.getByRole('button', { name: 'Drafts (1)' })).toBeInTheDocument();
      mounted.unmount(); await settle();
      // A new bridge object has no memory of the old one, as after a restart.
      window.clubhouse.agentArtifact = { ...api };
      render(<AgentPanelArtifactsSurface scope={scope} />); await settle(); await capture();
      await openDraft(/v2 · Comment · Unsent.*Change this/);
      expect(screen.getByRole('dialog', { name: 'Draft comment · v2' })).toBeInTheDocument();
      expect(field()).toHaveValue('Change this');
      expect(api.setBounds).toHaveBeenLastCalledWith('owned-view', null);
      expect(api.previewDraft).not.toHaveBeenCalled(); expect(api.confirm).not.toHaveBeenCalled();
      expect(api.saveDraft).toHaveBeenCalledTimes(1);
    });
    it('reviews the saved revision, shows its recipients and removes it only after delivery', async () => {
      await compose(); await close(); await openDraft(/v2 · Comment/);
      await type('Change this soon');
      fireEvent.click(screen.getByRole('button', { name: 'Review & send' })); await settle();
      expect(api.previewDraft).toHaveBeenCalledExactlyOnceWith('owned-view', 'draft-1', 'r3');
      expect(screen.getByText('To Scout')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Drafts (1)' })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Confirm & Send' })); await settle(); await settle();
      expect(api.confirm).toHaveBeenCalledExactlyOnceWith('comment-review');
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.queryByRole('button', { name: /^Drafts/ })).toBeNull();
      expect(api.previewComment).not.toHaveBeenCalled();
    });
    it('reopens a draft on its own version and keeps the artifact tab', async () => {
      await compose(); await previousVersion();
      expect(screen.queryByRole('dialog')).toBeNull();
      await openDraft(/v2 · Comment/);
      expect(api.open).toHaveBeenLastCalledWith('report', 2);
      expect(field()).toHaveValue('Change this');
      expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)].innerTabs.artifacts).toMatchObject({ activeTab: 'report', tabs: [{ id: 'report', version: 2 }] });
    });
    it('finishes the write before closing the view it uses', async () => {
      const release = stuckSave();
      await compose(); await previousVersion();
      expect(api.close).not.toHaveBeenCalled();
      await act(async () => { release(); }); await settle();
      expect(api.close).toHaveBeenCalledExactlyOnceWith('owned-view');
      expect(stored.map(item => item.text)).toEqual(['Change this']);
    });
    it('does not let a stuck write keep the view open', async () => {
      stuckSave();
      await compose(); await previousVersion();
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(api.close).toHaveBeenCalledExactlyOnceWith('owned-view');
      expect(api.open).toHaveBeenLastCalledWith('report', 1);
    });
    it('revokes remote content while a write is stuck', async () => {
      vi.mocked(api.status).mockResolvedValue({ ...status, hasRemoteUrls: true });
      stuckSave();
      render(<AgentPanelArtifactsSurface scope={scope} />); await settle(); await capture();
      const toggle = async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Remote content' }));
        fireEvent.click(screen.getByRole('checkbox', { name: /Allow remote/ })); await settle();
      };
      await toggle();
      fireEvent.click(screen.getByRole('button', { name: 'Comment' })); await settle(); await capture();
      fireEvent.click(surface(), { clientX: 50, clientY: 60 }); await settle();
      await type('Held');
      await toggle();
      expect(api.consent).toHaveBeenLastCalledWith('owned-view', false);
      expect(screen.getByRole('button', { name: 'Drafts (1)' })).toBeInTheDocument();
    });
    it('removes a draft only when asked', async () => {
      await compose(); await close(); await openDraft(/v2 · Comment/);
      fireEvent.click(screen.getByRole('button', { name: 'Remove draft' })); await settle();
      expect(api.removeDraft).not.toHaveBeenCalled();
      expect(field()).toHaveValue('Change this');
      fireEvent.click(screen.getByRole('button', { name: 'Confirm removal' })); await settle(); await settle();
      expect(api.removeDraft).toHaveBeenCalledExactlyOnceWith('owned-view', 'draft-1', 'r2');
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.queryByRole('button', { name: /^Drafts/ })).toBeNull();
    });
    it('keeps a reply draft with its thread', async () => {
      vi.mocked(api.pins).mockResolvedValue([{ id: 'pin', version: 2, anchor, detached: false, comment: 'Root comment', createdAt: 1 }]);
      render(<AgentPanelArtifactsSurface scope={scope} />); await settle(); await capture();
      const openThread = async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Pins / Comments' })); await settle();
        fireEvent.click(screen.getByRole('button', { name: /Root comment/ })); await settle(); await capture();
      };
      await openThread();
      fireEvent.change(screen.getByRole('textbox', { name: 'Reply text' }), { target: { value: 'Later' } }); await settle();
      await close(); await openThread();
      expect(screen.getByRole('textbox', { name: 'Reply text' })).toHaveValue('Later');
      await close(); await openDraft(/v2 · Reply · Unsent.*Later/);
      expect(screen.getByRole('dialog', { name: 'Comment · v2' })).toHaveTextContent('Root comment');
      expect(screen.getByRole('textbox', { name: 'Reply text' })).toHaveValue('Later');
      expect(api.saveDraft).toHaveBeenCalledTimes(1);
    });
    it('keeps a draft in doubt, says to check, and never sends it again by itself', async () => {
      vi.mocked(api.confirm).mockImplementation(async () => {
        stored = stored.map(item => ({ ...item, deliveryUncertain: true }));
        return { deliveries: [{ agentId: 'scout', name: 'Scout', status: 'unconfirmed' }] };
      });
      await compose(); await reviewAndConfirm();
      expect(screen.getByRole('status')).toHaveTextContent('Check first: sending it again could repeat it.');
      await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
      await openDraft(/v2 · Comment · Not confirmed/);
      expect(screen.getByText(/Sending again could repeat it there/)).toBeInTheDocument();
      expect(api.confirm).toHaveBeenCalledTimes(1); expect(api.previewDraft).toHaveBeenCalledTimes(1);
    });
    it('keeps a sent draft marked until the agent confirms it, then drops it without another action', async () => {
      vi.mocked(api.confirm).mockImplementation(async () => {
        stored = stored.map(item => ({ ...item, revision: 'claimed', deliveryUncertain: true, awaiting: true }));
        return { deliveries: [{ agentId: 'scout', name: 'Scout', status: 'unconfirmed', reason: 'awaiting_receipt' }] };
      });
      await compose(); await reviewAndConfirm();
      expect(screen.queryByText(/Couldn’t confirm/)).toBeNull();
      await openDraft(/v2 · Comment · Waiting for confirmation/);
      expect(field()).toHaveAttribute('readonly');
      stored = [];
      await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
      expect(screen.queryByRole('button', { name: /^Drafts/ })).toBeNull();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(api.confirm).toHaveBeenCalledTimes(1);
    });
    it('takes "It arrived" away as soon as a doubted draft is changed, so new text is never removed with it', async () => {
      await compose(); await close();
      stored = stored.map(item => ({ ...item, revision: 'doubted', deliveryUncertain: true }));
      await openDraft(/v2 · Comment · /);
      expect(screen.getByRole('button', { name: 'It arrived' })).toBeEnabled();
      fireEvent.change(field(), { target: { value: 'Never sent' } });
      expect(screen.queryByRole('button', { name: 'It arrived' })).toBeNull();
      vi.mocked(api.saveDraft).mockImplementationOnce(async () => {
        stored = stored.map(item => ({ ...item, text: 'Never sent', revision: 'edited', edited: true }));
        return stored[0];
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
      expect(screen.queryByRole('button', { name: 'It arrived' })).toBeNull();
      expect(screen.getByText(/Changes since then weren’t sent/)).toBeInTheDocument();
      expect(api.removeDraft).not.toHaveBeenCalled();
      expect(stored).toEqual([expect.objectContaining({ text: 'Never sent' })]);
    });
    it('takes "It arrived" away when another recipient turns out to have missed it', async () => {
      await compose(); await close();
      stored = stored.map(item => ({ ...item, revision: 'doubted', deliveryUncertain: true }));
      await openDraft(/v2 · Comment · /);
      expect(screen.getByRole('button', { name: 'It arrived' })).toBeEnabled();
      stored = stored.map(item => ({ ...item, sent: { threadId: 'pin', missed: ['scout'] } }));
      await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
      expect(screen.queryByRole('button', { name: 'It arrived' })).toBeNull();
      expect(screen.getByText(/didn’t get this/)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Send again' })).toBeEnabled();
    });
    // Given "It arrived" is on screen
    // When a recipient turns out to have missed the send before the card refreshes, and it is clicked
    // Then the draft is kept and says who missed it
    it('reads the draft again before "It arrived" removes it', async () => {
      await compose(); await close();
      stored = stored.map(item => ({ ...item, revision: 'doubted', deliveryUncertain: true }));
      await openDraft(/v2 · Comment · /);
      stored = stored.map(item => ({ ...item, sent: { threadId: 'pin', missed: ['scout'] } }));
      fireEvent.click(screen.getByRole('button', { name: 'It arrived' })); await settle();
      expect(api.removeDraft).not.toHaveBeenCalled();
      expect(screen.getByText(/didn’t get this/)).toBeInTheDocument();
    });
    // Given a draft in doubt and nothing new about it
    // When "It arrived" is clicked
    // Then the draft is read again and removed
    it('removes the draft on "It arrived" when a fresh read still allows it', async () => {
      await compose(); await close();
      stored = stored.map(item => ({ ...item, revision: 'doubted', deliveryUncertain: true }));
      await openDraft(/v2 · Comment · /);
      const reads = vi.mocked(api.drafts).mock.calls.length;
      fireEvent.click(screen.getByRole('button', { name: 'It arrived' })); await settle(); await settle();
      expect(vi.mocked(api.drafts).mock.calls.length).toBeGreaterThan(reads);
      expect(api.removeDraft).toHaveBeenCalledWith(expect.anything(), expect.any(String), 'doubted');
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    // Given a draft in doubt
    // When "Send again" is refused because the draft was confirmed meanwhile
    // Then the card says nothing was sent again
    it('says why when "Send again" itself is refused', async () => {
      await compose(); await close();
      stored = stored.map(item => ({ ...item, revision: 'doubted', deliveryUncertain: true }));
      await openDraft(/v2 · Comment · /);
      vi.mocked(api.previewDraft).mockImplementationOnce(async () => {
        stored = [];
        throw new Error("Error invoking remote method 'agent-artifact:preview-draft': Error: agent-artifact:not-found");
      });
      fireEvent.click(screen.getByRole('button', { name: 'Send again' })); await settle(); await settle();
      expect(screen.getByRole('alert')).toHaveTextContent('This draft was confirmed or removed in the meantime, so nothing was sent again.');
    });
    it.each(['before', 'after'] as const)('says nothing was sent again when the confirmation arrives %s the drafts are read during a resend review', async when => {
      await compose(); await close();
      stored = stored.map(item => ({ ...item, revision: 'doubted', deliveryUncertain: true }));
      await openDraft(/v2 · Comment · /);
      fireEvent.click(screen.getByRole('button', { name: 'Send again' })); await settle();
      stored = [];
      if (when === 'before') await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
      vi.mocked(api.confirm).mockRejectedValueOnce(new Error("Error invoking remote method 'agent-artifact:confirm': Error: agent-artifact:not-found"));
      fireEvent.click(screen.getByRole('button', { name: 'Confirm & Send' })); await settle(); await settle();
      expect(screen.getByRole('alert')).toHaveTextContent('This draft was confirmed or removed in the meantime, so nothing was sent again.');
      expect(screen.queryByText(/Your draft says whether/)).toBeNull();
    });
    it('shows on its pin that a new comment is not settled', async () => {
      vi.mocked(api.pins).mockResolvedValue([{ id: 'pin', version: 2, anchor, detached: false, comment: 'Root comment', createdAt: 1 }]);
      await compose(); await close();
      stored = stored.map(item => ({ ...item, revision: 'sent', deliveryUncertain: true, awaiting: true, sent: { threadId: 'pin' } }));
      fireEvent.click(screen.getByRole('button', { name: /^Drafts/ })); await settle();
      fireEvent.click(screen.getByRole('button', { name: 'Pins / Comments' })); await settle();
      fireEvent.click(screen.getByRole('button', { name: /Root comment/ })); await settle(); await capture();
      expect(screen.getByRole('status')).toHaveTextContent('Waiting for confirmation. Open this comment from Drafts.');
      expect(screen.getByRole('button', { name: 'Open comment 1: Waiting for confirmation' })).toBeInTheDocument();
    });
    it('does not let typing recreate a draft that a failed confirm had already removed', async () => {
      vi.mocked(api.confirm).mockImplementation(async () => { stored = []; throw new Error('lost'); });
      await compose(); await reviewAndConfirm();
      expect(screen.getByRole('alert')).toHaveTextContent('Your draft says whether it was sent.');
      await type('Change this again');
      expect(screen.getByText('This draft was removed or sent elsewhere.')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Review & send' })).toBeDisabled();
      expect(api.saveDraft).toHaveBeenCalledTimes(1); expect(stored).toEqual([]);
    });
    it('explains how to fix mentions and Dispatcher assignment when the recipients changed', async () => {
      vi.mocked(api.confirm).mockRejectedValue(new Error("Error invoking remote method 'agent-artifact:confirm': Error: agent-artifact:recipients"));
      await compose(); await reviewAndConfirm();
      expect(screen.getByRole('alert')).toHaveTextContent('Pick the @mentions again');
      expect(screen.getByRole('alert')).toHaveTextContent('untick Assign to Dispatcher');
      expect(screen.queryByRole('button', { name: 'Confirm & Send' })).toBeNull();
      expect(field()).toHaveValue('Change this');
    });
    it.each([
      ['comment-budget', 'draft limit was reached'],
      ['disk-budget', 'storage is full'],
      ['private-storage', 'can’t access draft storage'],
      ['unknown-path-detail', 'couldn’t verify the save'],
    ])('explains a failed %s save and requires a saved revision before review', async (reason, hint) => {
      const error = new Error("Error invoking remote method 'draft': Error: agent-artifact:" + reason);
      vi.mocked(api.saveDraft).mockRejectedValueOnce(error);
      await compose();
      expect(field()).toHaveValue('Change this');
      expect(screen.getByRole('dialog')).toHaveTextContent(hint);
      expect(screen.getByRole('dialog')).not.toHaveTextContent('unknown-path-detail');
      expect(screen.getByRole('button', { name: 'Review & send' })).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: 'Review & send' })); await settle();
      expect(api.previewDraft).not.toHaveBeenCalled();
      expect(api.confirm).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Retry save' })); await settle();
      expect(screen.getByRole('button', { name: 'Review & send' })).toBeEnabled();
      await reviewAndConfirm();
      expect(api.previewDraft).toHaveBeenCalledTimes(1);
      expect(api.confirm).toHaveBeenCalledTimes(1);
    });
    it('keeps the note editable and blocks a duplicate create while its first save cannot be checked', async () => {
      vi.mocked(api.drafts).mockRejectedValue(new Error('agent-artifact:private-storage'));
      vi.mocked(api.saveDraft).mockRejectedValueOnce(new Error('agent-artifact:private-storage'));
      await compose();
      expect(field()).toHaveValue('Change this');
      expect(screen.getByText(/Draft not saved/)).toHaveTextContent('Copy your text');
      await type('Edited while offline');
      fireEvent.click(screen.getByRole('button', { name: 'Retry save' })); await settle();
      expect(api.saveDraft).toHaveBeenCalledTimes(1);
      expect(api.previewDraft).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: 'Review & send' })).toBeDisabled();
      vi.mocked(api.drafts).mockResolvedValue([]);
      fireEvent.click(screen.getByRole('button', { name: 'Retry save' })); await settle();
      expect(stored.map(row => row.text)).toEqual(['Edited while offline']);
      expect(screen.getByRole('button', { name: 'Review & send' })).toBeEnabled();
    });
    it('keeps the draft marked after partial delivery if the next read fails', async () => {
      vi.mocked(api.confirm).mockImplementation(async () => {
        vi.mocked(api.drafts).mockRejectedValueOnce(new Error('private path'));
        return { deliveries: [
          { agentId: 'a', name: 'Guide', status: 'delivered' },
          { agentId: 'b', name: 'Other', status: 'unavailable' },
        ] };
      });
      await compose(); await reviewAndConfirm();
      expect(screen.getByRole('status')).toHaveTextContent('Check first: sending it again could repeat it.');
      expect(screen.getByRole('button', { name: 'Drafts (1)' })).toBeVisible();
      expect(api.removeDraft).not.toHaveBeenCalled();
      expect(api.confirm).toHaveBeenCalledTimes(1);
    });
    it('keeps text whose save failed through a remount and saves it on request', async () => {
      vi.mocked(api.saveDraft).mockRejectedValueOnce(new Error('disk'));
      const mounted = await compose(); await settle();
      expect(screen.getByText(/Draft not saved/)).toBeInTheDocument();
      mounted.unmount(); await settle();
      render(<AgentPanelArtifactsSurface scope={scope} />); await settle(); await capture();
      await openDraft(/v2 · Comment · Not saved.*Change this/);
      fireEvent.click(screen.getByRole('button', { name: 'Retry save' })); await settle(); await settle();
      expect(screen.getByText('Not sent yet')).toBeInTheDocument();
      expect(stored.map(item => item.text)).toEqual(['Change this']);
    });
    it.each(['saved', 'failed'])('shows no %s text again after its data was cleared, even while loading', async kind => {
      let draftScope = 'first';
      vi.mocked(api.open).mockImplementation(async (_id, version) => { openVersion = version; return { view: 'owned-view', documentGeneration: 'document', draftScope }; });
      if (kind === 'failed') vi.mocked(api.saveDraft).mockRejectedValueOnce(new Error('disk'));
      const first = await compose('Cleared words'); first.unmount(); await settle();
      // The same scope keeps the draft.
      const second = render(<AgentPanelArtifactsSurface scope={scope} />); await settle(); await capture();
      expect(screen.getByRole('button', { name: 'Drafts (1)' })).toBeInTheDocument();
      second.unmount(); await settle();
      // Cleared from Settings.
      draftScope = 'second'; stored = [];
      vi.mocked(api.drafts).mockImplementation(() => new Promise(() => {}));
      render(<AgentPanelArtifactsSurface scope={scope} />); await settle(); await capture();
      expect(screen.queryByRole('button', { name: /^Drafts/ })).toBeNull();
      expect(document.body.textContent).not.toContain('Cleared words');
    });
    it('drops a draft removed in another window once its editor closes', async () => {
      await compose();
      stored = [];
      fireEvent.click(screen.getByRole('button', { name: 'Drafts (1)' })); await settle();
      fireEvent.keyDown(document, { key: 'Escape' }); await settle();
      expect(screen.getByText('This draft was removed or sent elsewhere.')).toBeInTheDocument();
      expect(field()).toHaveValue('Change this');
      await close();
      expect(screen.queryByRole('button', { name: /^Drafts/ })).toBeNull();
      expect(api.saveDraft).toHaveBeenCalledTimes(1);
    });
    it('lists a draft of a missing version without offering a substitute', async () => {
      stored = [{ id: 'old', revision: 'r', version: 9, anchor, text: 'From a removed version', picks: [], assignToDispatcher: false, updatedAt: 1 }];
      render(<AgentPanelArtifactsSurface scope={scope} />); await settle(); await capture();
      fireEvent.click(screen.getByRole('button', { name: 'Drafts (1)' })); await settle();
      expect(screen.getByRole('button', { name: /v9 · Comment · Unsent · Version unavailable/ })).toBeDisabled();
      expect(api.open).toHaveBeenCalledExactlyOnceWith('report', 2);
    });

    const savedTexts = () => vi.mocked(api.saveDraft).mock.calls.map(([, input]) => input.text);
    const pause = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(DRAFT_WRITE_PAUSE_MS); }); };
    const toggleRemote = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Remote content' }));
      fireEvent.click(screen.getByRole('checkbox', { name: /Allow remote/ })); await settle();
    };

    it('writes a burst of typing once, after a pause', async () => {
      await compose('C');
      await type('Ch'); await type('Cha');
      expect(savedTexts()).toEqual(['C']);
      await pause();
      expect(savedTexts()).toEqual(['C', 'Cha']);
    });
    it.each<[string, (unmount: () => void) => Promise<void>]>([
      ['the card closes', async () => { await close(); }],
      ['comment mode is turned off', async () => { fireEvent.click(screen.getByRole('button', { name: 'Comment' })); await settle(); }],
      ['the version changes', async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Version 2' }));
        fireEvent.click(screen.getByRole('button', { name: 'Previous version' })); await settle();
      }],
      ['the panel unmounts', async unmount => { unmount(); await settle(); }],
      ['remote content is enabled', async () => { await toggleRemote(); }],
    ])('writes waiting text without the pause when %s', async (_name, leave) => {
      vi.mocked(api.status).mockResolvedValue({ ...status, hasRemoteUrls: true });
      const mounted = await compose('C');
      await type('Ch');
      expect(savedTexts()).toEqual(['C']);
      await leave(mounted.unmount);
      expect(savedTexts()).toEqual(['C', 'Ch']);
      const written = vi.mocked(api.saveDraft).mock.invocationCallOrder[1];
      for (const later of [...vi.mocked(api.close).mock.invocationCallOrder, ...vi.mocked(api.consent).mock.invocationCallOrder]) {
        expect(written).toBeLessThan(later);
      }
    });
    it('writes waiting text before revoking remote content', async () => {
      vi.mocked(api.status).mockResolvedValue({ ...status, hasRemoteUrls: true });
      await compose('C'); await toggleRemote(); await openDraft(/v2 · Comment/);
      await type('Ch');
      expect(savedTexts()).toEqual(['C']);
      await toggleRemote();
      expect(api.consent).toHaveBeenLastCalledWith('owned-view', false);
      expect(savedTexts()).toEqual(['C', 'Ch']);
      expect(vi.mocked(api.saveDraft).mock.invocationCallOrder[1]).toBeLessThan(vi.mocked(api.consent).mock.invocationCallOrder[1]);
    });

    /** Confirm stays unanswered while the panel is reopened. Each opening gets its own view. */
    function slowSend() {
      let views = 0;
      let finish!: (lost?: boolean) => void;
      vi.mocked(api.open).mockImplementation(async (_id, version) => { openVersion = version; return { view: `view-${++views}`, documentGeneration: 'document' }; });
      vi.mocked(api.confirm).mockImplementation(() => new Promise((done, fail) => {
        finish = lost => {
          stored = stored.filter(item => item.id !== reviewed);
          if (lost) fail(new Error('lost')); else done(undefined);
        };
      }));
      return async (lost?: boolean) => { await act(async () => { finish(lost); }); await settle(); await settle(); };
    }
    const rootPin: AgentArtifactPin = { id: 'pin', version: 2, anchor, detached: false, comment: 'Root comment', createdAt: 1 };
    const reply = () => screen.getByRole('textbox', { name: 'Reply text' });
    async function openThread() {
      fireEvent.click(screen.getByRole('button', { name: 'Pins / Comments' })); await settle();
      fireEvent.click(screen.getByRole('button', { name: /Root comment/ })); await settle(); await capture();
    }
    async function reopen(mounted: { unmount(): void }) {
      mounted.unmount(); await settle();
      render(<AgentPanelArtifactsSurface scope={scope} />); await settle(); await capture();
    }
    async function sendReplyAndReopen() {
      vi.mocked(api.pins).mockResolvedValue([rootPin]);
      const mounted = render(<AgentPanelArtifactsSurface scope={scope} />); await settle(); await capture();
      await openThread();
      fireEvent.change(reply(), { target: { value: 'Thanks' } });
      await reviewAndConfirm();
      await reopen(mounted); await openThread();
      expect(reply()).toHaveValue('Thanks');
    }

    it('keeps text typed after reopening during a slow send, without sending it', async () => {
      const finish = slowSend();
      const mounted = await compose(); await reviewAndConfirm();
      await reopen(mounted); await openDraft(/v2 · Comment/);
      vi.mocked(api.saveDraft).mockRejectedValueOnce(new Error('agent-artifact:busy'));
      await type('Change this later'); await pause();
      await finish();
      expect(field()).toHaveValue('Change this later');
      expect(screen.getByRole('dialog')).toHaveTextContent('Your earlier text was sent. This later text wasn’t.');
      expect(screen.getByRole('button', { name: 'Review & send' })).toBeDisabled();
      await close(); await pause();
      expect(screen.getByRole('button', { name: 'Drafts (1)' })).toBeInTheDocument();
      expect(api.saveDraft).toHaveBeenCalledTimes(2); expect(stored).toEqual([]);
      expect(api.previewDraft).toHaveBeenCalledTimes(1); expect(api.confirm).toHaveBeenCalledTimes(1);
    });
    it('empties a reopened composer once the slow send of its unchanged text finishes', async () => {
      const finish = slowSend();
      await sendReplyAndReopen();
      await finish();
      expect(reply()).toHaveValue('');
      expect(screen.queryByRole('button', { name: /^Drafts/ })).toBeNull();
      expect(api.saveDraft).toHaveBeenCalledTimes(1);
    });
    it('reads through the reopened view when the send answer is lost', async () => {
      const finish = slowSend();
      await sendReplyAndReopen();
      vi.mocked(api.drafts).mockClear();
      await finish(true);
      expect(api.drafts).toHaveBeenCalledExactlyOnceWith('view-2');
      expect(screen.getByText('This draft was removed or sent elsewhere.')).toBeInTheDocument();
      expect(reply()).toHaveValue('Thanks');
      expect(screen.getByRole('button', { name: 'Review & send' })).toBeDisabled();
      expect(api.saveDraft).toHaveBeenCalledTimes(1);
    });
    it('points to a reply draft on an older version without moving it', async () => {
      vi.mocked(api.pins).mockResolvedValue([rootPin]);
      stored = [{ id: 'old', revision: 'r', version: 1, anchor, threadId: 'pin', text: 'Earlier reply', picks: [], assignToDispatcher: false, updatedAt: 1 }];
      render(<AgentPanelArtifactsSurface scope={scope} />); await settle(); await capture();
      expect(screen.queryByText(/A reply draft for this thread/)).toBeNull();
      await openThread();
      expect(screen.getByText('A reply draft for this thread is on v1. Open it from Drafts.')).toBeInTheDocument();
      expect(reply()).toHaveValue('');
      expect(api.saveDraft).not.toHaveBeenCalled();
    });
    it('says how to keep text when drafts cannot be read, without suggesting a reset', async () => {
      vi.mocked(api.drafts).mockRejectedValue(new Error('agent-artifact:private-storage'));
      render(<AgentPanelArtifactsSurface scope={scope} />); await settle(); await capture();
      expect(screen.getByRole('alert')).toHaveTextContent('Copy any unsaved text and check folder access');
      expect(screen.getByRole('alert').textContent).not.toMatch(/reset|discard|delete|clear/i);
    });
  });

  it('skips re-renders when polled list, status, and pins are unchanged and pauses polling while hidden', async () => {
    const pin: AgentArtifactPin = { id: 'pin-1', version: 2, anchor, detached: false, comment: 'Looks good', createdAt: 1 };
    vi.mocked(api.list).mockImplementation(async () => [{ ...artifact, versions: [...artifact.versions] }]);
    vi.mocked(api.status).mockImplementation(async () => ({ ...status }));
    vi.mocked(api.pins).mockImplementation(async () => [{ ...pin, anchor: { ...anchor, rect: { ...anchor.rect } } }]);

    let renders = 0;
    render(
      <Profiler id="artifact-surface" onRender={() => { renders += 1; }}>
        <AgentPanelArtifactsSurface scope={scope} />
      </Profiler>,
    );
    await settle();
    await capture();
    // Open the pins drawer so list, status, and pins pollers are all active.
    fireEvent.click(screen.getByRole('button', { name: 'Pins / Comments' }));
    await settle();
    await capture();

    renders = 0;
    for (let s = 0; s < 10; s++) {
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    }
    expect(renders).toBe(0);

    // Pausing when document.hidden becomes true stops all three pollers.
    const hiddenDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    try {
      fireEvent(document, new Event('visibilitychange'));
      await settle();
      vi.mocked(api.list).mockClear();
      vi.mocked(api.status).mockClear();
      vi.mocked(api.pins).mockClear();

      for (let s = 0; s < 6; s++) {
        await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      }
      expect(api.list).not.toHaveBeenCalled();
      expect(api.status).not.toHaveBeenCalled();
      expect(api.pins).not.toHaveBeenCalled();

      // Returning visible resumes polling immediately.
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      fireEvent(document, new Event('visibilitychange'));
      await settle();
      expect(api.list).toHaveBeenCalledTimes(1);
      expect(api.status).toHaveBeenCalledTimes(1);
      expect(api.pins).toHaveBeenCalledTimes(1);
    } finally {
      if (hiddenDescriptor) Object.defineProperty(document, 'hidden', hiddenDescriptor);
      else Reflect.deleteProperty(document, 'hidden');
    }
  });
});
