import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { AGENT_ARTIFACT_AGENT_WAITING, type AgentArtifactConfirmation, type AgentArtifactStatus, type AgentArtifactMetadata, type AgentArtifactObservation, type AgentArtifactPin } from '../../shared/agent-artifact-types';
import { DEFAULT_PANEL, panelScopeKey, useAgentPanelStore, type AgentPanelScope, type SurfaceTabs } from './agentPanelStore';
import { artifactPanelTitle } from '../../shared/agent-panel-mcp';
import { ArtifactToolbar, type ArtifactMenu } from './ArtifactToolbar';
import { useArtifactViewport } from './useArtifactViewport';
import { tel } from '../telemetry';
import { panelButton, panelField } from './agentPanelStyles';
import { EmptyState } from '../components/EmptyState';
import { ipcErrorMessage } from '../utils/ipc-error';

const report = (error: unknown) => tel.exception(error, { handled: true });

/** Host chrome renders trusted native pixels; the artifact never enters the app DOM. */
export function AgentPanelArtifactsSurface({ scope, active = true, overlay = false, canSplit = true }: { scope: AgentPanelScope; active?: boolean; overlay?: boolean; canSplit?: boolean }) {
  const api = window.clubhouse.agentArtifact;
  const panel = useAgentPanelStore(s => s.panels[panelScopeKey(scope)] ?? DEFAULT_PANEL);
  const tabs = panel.innerTabs.artifacts;
  const requested = tabs?.tabs.find(tab => tab.id === tabs.activeTab);
  const [artifacts, setArtifacts] = useState<AgentArtifactMetadata[]>([]);
  const [selection, setSelection] = useState<{ id: string; version: number } | null>(null);
  const [reload, setReload] = useState(0);
  const [view, setView] = useState<string | null>(null);
  const [status, setStatus] = useState<AgentArtifactStatus | null>(null);
  const [pins, setPins] = useState<AgentArtifactPin[]>([]);
  const [menu, setMenu] = useState<ArtifactMenu | null>(null);
  const [commentMode, setCommentMode] = useState(false);
  const [observation, setObservation] = useState<AgentArtifactObservation | null>(null);
  const [comment, setComment] = useState('');
  const [preview, setPreview] = useState<AgentArtifactConfirmation | null>(null);
  const [consent, setConsent] = useState(false);
  const [consentPending, setConsentPending] = useState<'enable' | 'revoke' | null>(null);
  const consentRequest = useRef(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const viewport = useRef<HTMLDivElement>(null);
  const generation = useRef('');
  const lifecycle = useRef<Promise<void>>(Promise.resolve());
  const currentView = useRef(view); currentView.current = view;
  const showPins = menu === 'pins';
  const selected = artifacts.find(row => row.artifactId === selection?.id);
  const unavailable = useCallback(() => setError('Artifact view is unavailable. Reopen its version to retry.'), []);
  const frame = useArtifactViewport(viewport, view, active,
    !!(menu || commentMode || observation || preview || consentPending || busy), unavailable);

  useEffect(() => {
    if (!active || scope.hostId !== 'local') return;
    let cancelled = false;
    let pending = false;
    const refresh = async (): Promise<void> => {
      if (pending) return;
      pending = true;
      try {
        const rows = (await api.list()).filter(row => row.agentId === scope.agentId && row.projectId === scope.projectId && row.versions.length > 0);
        if (cancelled) return;
        setArtifacts(rows);
        // Reconcile pre-title persisted tabs without overwriting newer queued commands.
        const store = useAgentPanelStore.getState();
        const saved = store.panels[panelScopeKey(scope)]?.innerTabs;
        const existing = saved?.artifacts;
        if (existing) {
          const reconciled = existing.tabs.map(tab => {
            const row = rows.find(item => item.artifactId === (tab.artifactId ?? tab.id));
            const title = artifactPanelTitle(row?.title ?? tab.title);
            return tab.title === title ? tab : { ...tab, title };
          });
          if (reconciled.some((tab, i) => tab !== existing.tabs[i])) {
            store.update(scope, { innerTabs: { ...saved, artifacts: { ...existing, tabs: reconciled } } });
          }
        }
        setSelection(previous => {
          const wanted = rows.find(row => row.artifactId === (requested?.artifactId ?? requested?.id));
          if (wanted) return { id: wanted.artifactId, version: wanted.versions.includes(requested?.version ?? 0) ? requested!.version! : previous?.id === wanted.artifactId ? previous.version : wanted.latestVersion };
          if (previous && rows.some(row => row.artifactId === previous.id && row.versions.includes(previous.version))) return previous;
          return rows[0] ? { id: rows[0].artifactId, version: rows[0].latestVersion } : null;
        });
      } catch {
        // telemetry-exempt: no private artifact IDs or content in bounded UI errors.
        if (!cancelled) setError('Artifacts are unavailable.');
      } finally { pending = false; }
    };
    void refresh();
    const timer: number = window.setInterval((): void => { void refresh(); }, 1500);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [api, active, scope.hostId, scope.projectId, scope.agentId, requested?.id, requested?.artifactId, requested?.version]);

  useEffect(() => {
    consentRequest.current += 1; setConsentPending(null);
    setMenu(null); setCommentMode(false); setBusy(false); setView(null); currentView.current = null; setStatus(null); setPins([]); setPreview(null); setObservation(null); setConsent(false); setComment(''); setError('');
    if (!selection || scope.hostId !== 'local') return;
    let cancelled = false;
    let owned: string | null = null;
    lifecycle.current = lifecycle.current.then(async () => {
      if (cancelled) return;
      const opened = await api.open(selection.id, selection.version); owned = opened.view;
      if (!cancelled) { generation.current = opened.documentGeneration; currentView.current = opened.view; setView(opened.view); }
    }).catch(() => {
      // telemetry-exempt: bounded host-view failure; private source is never logged.
      if (!cancelled) setError('Unable to open this artifact version.');
    });
    return () => {
      cancelled = true; consentRequest.current += 1;
      lifecycle.current = lifecycle.current.then(async () => { if (owned) await api.close(owned); }).catch(report);
    };
  }, [api, scope.hostId, scope.projectId, scope.agentId, selection?.id, selection?.version, reload]);

  // Poll only the small owner-bound status. Native composition needs no pixel or input loop.
  useEffect(() => {
    if (!view || !active || consentPending) return;
    let cancelled = false;
    let timer: number | undefined;
    const refresh = async () => {
      try {
        const next = await api.status(view);
        if (cancelled) return;
        if (next.documentGeneration !== generation.current) {
          generation.current = next.documentGeneration;
          setObservation(null);
          setPreview(null);
        }
        setStatus(next);
        timer = window.setTimeout(() => { void refresh(); }, 1000);
      } catch {
        // telemetry-exempt: guest retirement is reported without exposing private identifiers.
        if (!cancelled) unavailable();
      }
    };
    void refresh();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [api, view, active, consentPending, unavailable]);

  useEffect(() => {
    if (!view || !active || consentPending) return;
    let cancelled = false;
    void api.pins(view).then(value => { if (!cancelled) setPins(value); }, () => {
      // telemetry-exempt: bounded pin status, without logging untrusted selectors or comments.
      if (!cancelled && showPins) setError('Artifact comments are unavailable.');
    });
    return () => { cancelled = true; };
  }, [api, view, active, showPins, consentPending]);

  const run = async (action: (id: string) => Promise<void>) => {
    if (!view || busy || consentPending) return;
    const id = view; setBusy(true); setError('');
    try { await action(id); }
    catch (failure) {
      // telemetry-exempt: confirmation can fail closed on stale data or stopped runtime. The error's own text is never shown.
      if (currentView.current === id) { setPreview(null); setError(ipcErrorMessage(failure) === AGENT_ARTIFACT_AGENT_WAITING
        ? 'The agent is waiting for an answer in its terminal, so nothing was sent. Answer it there first, then send again.'
        : 'This action could not complete. Review again; the artifact may have changed or its agent may be unavailable.'); }
    } finally { if (currentView.current === id) setBusy(false); }
  };
  // Revocation bypasses the general action lock and supersedes any pending enable.
  const changeConsent = async (enabled: boolean) => {
    if (!view || (enabled && (busy || consentPending))) return;
    const id = view, request = ++consentRequest.current;
    setConsentPending(enabled ? 'enable' : 'revoke');
    if (!enabled) setConsent(false);
    setPreview(null); setObservation(null); setCommentMode(false); setError('');
    try {
      const result = await api.consent(id, enabled);
      if (currentView.current === id && consentRequest.current === request) {
        setConsent(result.enabled);
        if (!enabled && consentPending === 'enable') setReload(value => value + 1);
      }
    } catch {
      // telemetry-exempt: bounded consent failure; stale enable replies have no UI authority.
      if (currentView.current === id && consentRequest.current === request) setError('Remote-content consent could not complete. Reopen the artifact to retry.');
    } finally {
      if (currentView.current === id && consentRequest.current === request) setConsentPending(null);
    }
  };
  const point = (event: MouseEvent<HTMLDivElement>) => {
    // A prompt or docked preview can shrink the viewport after capture.
    // Match the top-left object-cover transform without distorting anchors.
    const bounds = event.currentTarget.querySelector('img')?.getBoundingClientRect();
    if (!frame || !bounds || !bounds.width || !bounds.height || event.clientY >= bounds.bottom) return null;
    const scale = Math.max(bounds.width / frame.width, bounds.height / frame.height);
    return {
      x: Math.max(0, Math.min(frame.width - 1, Math.floor((event.clientX - bounds.left) / scale))),
      y: Math.max(0, Math.min(frame.height - 1, Math.floor((event.clientY - bounds.top) / scale))),
    };
  };
  const choose = (id: string, version: number) => {
    setSelection({ id, version });
    const existing: SurfaceTabs = tabs ?? { tabs: [], activeTab: null };
    const nextTabs = existing.tabs.some(tab => tab.id === id)
      ? existing.tabs.map(tab => tab.id === id ? { ...tab, artifactId: id, version, pendingVersion: undefined, changed: false } : tab)
      : [...existing.tabs, { id, title: artifactPanelTitle(artifacts.find(row => row.artifactId === id)?.title), artifactId: id, version, changed: false }];
    useAgentPanelStore.getState().update(scope, { changed: { ...panel.changed, artifacts: nextTabs.some(tab => tab.changed) }, innerTabs: { ...panel.innerTabs, artifacts: { tabs: nextTabs, activeTab: id } } });
  };
  return <div className="h-full flex flex-col min-h-0 min-w-0 text-sm">
    <ArtifactToolbar artifacts={artifacts} selected={selected} version={selection?.version} choose={choose}
      panel={panel} patch={patch => useAgentPanelStore.getState().update(scope, patch)} overlay={overlay} canSplit={canSplit}
      menu={active ? menu : null} setMenu={setMenu} ready={!!view} busy={busy} pins={pins} commentMode={commentMode}
      toggleComment={() => { setCommentMode(!commentMode); setObservation(null); setPreview(null); }}
      hasRemoteUrls={!!status?.hasRemoteUrls} blocked={status?.blockedRemoteRequests ?? 0}
      consent={consent} pending={consentPending} changeConsent={enabled => void changeConsent(enabled)} />
    {error && <div role="alert" className="flex items-center gap-2 p-2 text-xs text-ctp-red border-b border-surface-0">
      {error}
      {selection && <button type="button" className={panelButton} disabled={busy} onClick={() => setReload(value => value + 1)}>Reopen artifact</button>}
    </div>}
    {scope.hostId !== 'local' ? <p className="p-4 text-sm text-ctp-subtext0">Artifacts are unavailable on this remote panel.</p>
      : !artifacts.length ? <div className="flex-1 flex items-center justify-center p-4"><EmptyState title="No artifacts yet" description="Your agent can publish a folder with artifact_show." /></div> : <>
      {(status?.dirty || commentMode) && <div className="flex items-center gap-2 px-3 py-1 text-xs border-b border-surface-0 text-ctp-subtext0">
        {commentMode && <span>Click the artifact to add a comment.</span>}
        {status?.dirty && <button type="button" className={panelButton + ' ml-auto'} disabled={busy || !!consentPending} onClick={() => void run(async id => { const value = await api.previewChanges(id); if (currentView.current === id) { setObservation(null); setPreview(value); } })}>Send changes</button>}
      </div>}
      <div ref={viewport} role="group" aria-label="Artifact surface" className={`relative flex-1 min-h-0 min-w-0 overflow-hidden ${commentMode ? 'cursor-crosshair' : ''}`}
        onClick={event => {
          if (!frame || !commentMode || menu || observation || preview) return;
          const coordinates = point(event);
          if (!coordinates) return;
          void run(async id => { const value = await api.observe(id, coordinates.x, coordinates.y); if (currentView.current === id) { setObservation(value); setComment(''); setPreview(null); } });
        }}>
        {frame && <img src={frame.image} alt="Artifact rendered in an isolated sandbox" draggable={false} className="w-full h-full object-cover object-left-top pointer-events-none" />}
        {!view && !error && <p className="p-4">Opening isolated artifact…</p>}
      </div>
      {(observation || preview) && <div role="dialog" aria-label="Review artifact message" className="p-3 border border-surface-1 max-h-80 overflow-auto">
        {observation && <><p>Anchor: <code>{observation.anchor.selector}</code></p><blockquote>{observation.anchor.textQuote}</blockquote>
          {!preview && <><label>Comment text<textarea aria-label="Comment text" className={`${panelField} block w-full my-1`} maxLength={2000} value={comment} onChange={event => setComment(event.target.value)} /></label>
            <button type="button" className={panelButton} disabled={busy || !comment.trim()} onClick={() => void run(async id => { const value = await api.previewComment(id, observation.token, comment); if (currentView.current === id) setPreview(value); })}>Review comment</button></>}
        </>}
        {preview && <><p>Untrusted artifact content — review the exact message below.</p>{preview.image && <img src={preview.image} alt="Native cropped preview of comment anchor" />}
          {preview.kind === 'comment' && <p>{comment}</p>}
          <details open={preview.kind === 'send-changes'}><summary>Exact message payload</summary><pre className="text-xs whitespace-pre-wrap break-words">{preview.payload}</pre></details>
          <button type="button" className={panelButton} disabled={busy} onClick={() => void run(async id => { await api.confirm(preview.token); if (currentView.current === id) {
            setPreview(null); setObservation(null); setComment(''); setCommentMode(false);
            const updated = await api.pins(id);
            if (currentView.current === id) setPins(updated);
          } })}>Confirm &amp; Send</button></>}
        <button type="button" className={panelButton} disabled={busy} onClick={() => { setPreview(null); setObservation(null); }}>Cancel</button>
      </div>}
    </>}
  </div>;
}
