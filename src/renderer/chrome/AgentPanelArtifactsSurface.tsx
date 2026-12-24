import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { AGENT_ARTIFACT_AGENT_WAITING, AGENT_ARTIFACT_REMOTE_DISCLOSURE, type AgentArtifactConfirmation, type AgentArtifactFrame, type AgentArtifactInput, type AgentArtifactMetadata, type AgentArtifactObservation, type AgentArtifactPin } from '../../shared/agent-artifact-types';
import { DEFAULT_PANEL, panelScopeKey, useAgentPanelStore, type AgentPanelScope, type SurfaceTabs } from './agentPanelStore';
import { tel } from '../telemetry';
import { panelButton, panelField } from './agentPanelStyles';
import { EmptyState } from '../components/EmptyState';
import { ipcErrorMessage } from '../utils/ipc-error';

const report = (error: unknown) => tel.exception(error, { handled: true });

/** Host chrome renders trusted native pixels; the artifact never enters the app DOM. */
export function AgentPanelArtifactsSurface({ scope, active = true }: { scope: AgentPanelScope; active?: boolean }) {
  const api = window.clubhouse.agentArtifact;
  const panel = useAgentPanelStore(s => s.panels[panelScopeKey(scope)] ?? DEFAULT_PANEL);
  const tabs = panel.innerTabs.artifacts;
  const requested = tabs?.tabs.find(tab => tab.id === tabs.activeTab);
  const [artifacts, setArtifacts] = useState<AgentArtifactMetadata[]>([]);
  const [selection, setSelection] = useState<{ id: string; version: number } | null>(null);
  const [reload, setReload] = useState(0);
  const [view, setView] = useState<string | null>(null);
  const [frame, setFrame] = useState<AgentArtifactFrame | null>(null);
  const [pins, setPins] = useState<AgentArtifactPin[]>([]);
  const [showPins, setShowPins] = useState(false);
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
  const lifecycle = useRef<Promise<void>>(Promise.resolve());
  const generation = useRef('');
  const currentView = useRef(view); currentView.current = view;
  const selected = artifacts.find(row => row.artifactId === selection?.id);
  const versionIndex = selected?.versions.indexOf(selection?.version ?? 0) ?? -1;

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
    generation.current = ''; setBusy(false); setView(null); currentView.current = null; setFrame(null); setPins([]); setPreview(null); setObservation(null); setConsent(false); setComment(''); setError('');
    if (!selection || scope.hostId !== 'local') return;
    let cancelled = false;
    let owned: string | null = null;
    lifecycle.current = lifecycle.current.then(async () => {
      if (cancelled) return;
      const opened = await api.open(selection.id, selection.version); owned = opened.view;
      if (!cancelled) { currentView.current = opened.view; setView(opened.view); }
    }).catch(() => {
      // telemetry-exempt: bounded host-view failure; private source is never logged.
      if (!cancelled) setError('Unable to open this artifact version.');
    });
    return () => {
      cancelled = true; consentRequest.current += 1;
      lifecycle.current = lifecycle.current.then(async () => { if (owned) await api.close(owned); }).catch(report);
    };
  }, [api, scope.hostId, scope.projectId, scope.agentId, selection?.id, selection?.version, reload]);

  // Single in-flight capture, bounded viewport, and no capture work while hidden.
  useEffect(() => {
    if (!view || !active || observation || preview || busy || consentPending) return;
    let cancelled = false;
    let timer: number | undefined;
    const refresh = async (): Promise<void> => {
      try {
        const bounds = viewport.current?.getBoundingClientRect();
        const width = Math.max(1, Math.min(1440, Math.floor(bounds?.width || 800)));
        const height = Math.max(1, Math.min(1080, Math.floor(bounds?.height || 600)));
        const result = await api.frame(view, width, height);
        if (!cancelled) {
          if (generation.current && generation.current !== result.documentGeneration) { setObservation(null); setPreview(null); }
          generation.current = result.documentGeneration; setFrame(result);
        }
      } catch {
        // telemetry-exempt: bounded stale/capture failure; no native errors or content exposed.
        if (!cancelled) { setFrame(null); setPreview(null); setError('Artifact view is unavailable. Reopen its version to retry.'); cancelled = true; }
      } finally { if (!cancelled) timer = window.setTimeout((): void => { void refresh(); }, 500); }
    };
    timer = window.setTimeout((): void => { void refresh(); }, 250);
    return () => { cancelled = true; if (timer !== undefined) window.clearTimeout(timer); };
  }, [api, view, active, observation, preview, busy, consentPending]);

  useEffect(() => {
    if (!view || !showPins) return;
    let cancelled = false;
    void api.pins(view).then(value => { if (!cancelled) setPins(value); }, () => {
      // telemetry-exempt: bounded pin status, without logging untrusted selectors or comments.
      if (!cancelled) setError('Artifact comments are unavailable.');
    });
    return () => { cancelled = true; };
  }, [api, view, showPins]);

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
    setPreview(null); setObservation(null); setFrame(null); setError('');
    try {
      const result = await api.consent(id, enabled);
      if (currentView.current === id && consentRequest.current === request) setConsent(result.enabled);
    } catch {
      // telemetry-exempt: bounded consent failure; stale enable replies have no UI authority.
      if (currentView.current === id && consentRequest.current === request) setError('Remote-content consent could not complete. Reopen the artifact to retry.');
    } finally {
      if (currentView.current === id && consentRequest.current === request) setConsentPending(null);
    }
  };
  const input = (event: AgentArtifactInput) => { if (view && frame && active && !busy && !consentPending && !commentMode && !preview && !observation) void api.input(view, event).catch(() => {
    // telemetry-exempt: bounded input failure, with no private key or content logging.
    setError('Artifact input is unavailable.');
  }); };
  const point = (event: MouseEvent<HTMLDivElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    return { x: Math.max(0, Math.min((frame?.width ?? 1) - 1, Math.floor((event.clientX - bounds.left) * (frame?.width ?? 1) / Math.max(1, bounds.width)))), y: Math.max(0, Math.min((frame?.height ?? 1) - 1, Math.floor((event.clientY - bounds.top) * (frame?.height ?? 1) / Math.max(1, bounds.height)))) };
  };
  const keyboard = (event: KeyboardEvent<HTMLDivElement>, type: 'keyDown' | 'keyUp') => {
    if (commentMode || preview || observation || event.key === 'Tab') return;
    event.preventDefault();
    const modifiers: Array<'shift' | 'control' | 'alt' | 'meta'> = [];
    if (event.shiftKey) modifiers.push('shift'); if (event.ctrlKey) modifiers.push('control'); if (event.altKey) modifiers.push('alt'); if (event.metaKey) modifiers.push('meta');
    input({ type, keyCode: ({ ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down', ' ': 'Space' } as Record<string, string>)[event.key] ?? event.key, modifiers });
    if (type === 'keyDown' && [...event.key].length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) input({ type: 'char', keyCode: event.key, modifiers });
  };
  const choose = (id: string, version: number) => {
    setSelection({ id, version });
    const existing: SurfaceTabs = tabs ?? { tabs: [], activeTab: null };
    const nextTabs = existing.tabs.some(tab => tab.id === id)
      ? existing.tabs.map(tab => tab.id === id ? { ...tab, artifactId: id, version, pendingVersion: undefined, changed: false } : tab)
      : [...existing.tabs, { id, title: artifacts.find(row => row.artifactId === id)?.title ?? id, artifactId: id, version, changed: false }];
    useAgentPanelStore.getState().update(scope, { changed: { ...panel.changed, artifacts: nextTabs.some(tab => tab.changed) }, innerTabs: { ...panel.innerTabs, artifacts: { tabs: nextTabs, activeTab: id } } });
  };
  if (scope.hostId !== 'local') return <p className="p-4 text-sm text-ctp-subtext0">Artifacts are unavailable on this remote panel.</p>;
  return <div className="h-full flex flex-col min-h-0 text-sm">
    {error && <p role="alert" className="p-2 text-xs text-ctp-red">{error}</p>}
    {error && selection && !frame && <button type="button" className={panelButton} disabled={busy} onClick={() => setReload(value => value + 1)}>Reopen artifact</button>}
    {!artifacts.length ? <div className="flex-1 flex items-center justify-center p-4"><EmptyState title="No artifacts yet" description="Your agent can publish a folder with artifact_show." /></div> : <>
      <header className="flex flex-wrap gap-1.5 px-2 py-1.5 items-center text-xs">
        {artifacts.length > 1 ? <label className="inline-flex items-center gap-1.5 text-ctp-subtext0">Artifact <select aria-label="Artifact" className={panelField} value={selection?.id ?? ''} onChange={event => { const row = artifacts.find(a => a.artifactId === event.target.value); if (row) choose(row.artifactId, row.latestVersion); }}>{artifacts.map(row => <option key={row.artifactId} value={row.artifactId}>{row.title}</option>)}</select></label> : <strong className="mr-1 truncate">{selected?.title}</strong>}
        <button type="button" className={panelButton} aria-label="Previous version" disabled={versionIndex <= 0 || busy} onClick={() => selected && choose(selected.artifactId, selected.versions[versionIndex - 1])}>←</button>
        <span className="text-ctp-subtext0 tabular-nums">Version {selection?.version}</span>
        <button type="button" className={panelButton} aria-label="Next version" disabled={!selected || versionIndex >= selected.versions.length - 1 || busy} onClick={() => selected && choose(selected.artifactId, selected.versions[versionIndex + 1])}>→</button>
        <button type="button" className={panelButton} aria-pressed={commentMode} onClick={() => setCommentMode(!commentMode)}>Comment</button>
        <button type="button" className={panelButton} aria-expanded={showPins} onClick={() => setShowPins(!showPins)}>Pins / Comments</button>
        {frame?.dirty && <button type="button" className={panelButton} disabled={busy} onClick={() => void run(async id => { const value = await api.previewChanges(id); if (currentView.current === id) { setObservation(null); setPreview(value); } })}>Send changes</button>}
      </header>
      <div className="flex flex-col gap-1 px-3 py-2 text-xs text-ctp-subtext0 border-y border-surface-0 bg-ctp-mantle">
        <p>{AGENT_ARTIFACT_REMOTE_DISCLOSURE}</p>
        <label className="inline-flex items-center gap-1.5 text-ctp-text"><input type="checkbox" checked={consent || consentPending === 'enable'} disabled={!view || consentPending === 'revoke' || (busy && !consent && consentPending !== 'enable')} onChange={event => void changeConsent(event.target.checked)} /> Allow remote content for this version</label>
        {consentPending && <p role="status">{consentPending === 'enable' ? 'Enabling remote content… Uncheck to revoke immediately.' : 'Revoking remote content…'}</p>}
      </div>
      {showPins && <aside aria-label="Artifact pins" className="p-2 max-h-48 overflow-auto">
        {!pins.length && <p>No comments yet.</p>}
        <ul>{pins.map(pin => <li key={pin.id}><strong>{pin.detached ? `Detached · made on version ${pin.version}` : `Anchored · made on version ${pin.version}`}</strong><code className="block">{pin.anchor.selector}</code><p>{pin.comment}</p></li>)}</ul>
      </aside>}
      <div ref={viewport} role="group" aria-label="Artifact surface" tabIndex={0} className={`flex-1 min-h-48 min-w-0 overflow-hidden focus-visible:outline focus-visible:outline-2 focus-visible:outline-ctp-blue ${commentMode ? 'cursor-crosshair' : ''}`}
        onKeyDown={event => keyboard(event, 'keyDown')} onKeyUp={event => keyboard(event, 'keyUp')}
        onClick={event => {
          if (!frame) return;
          const coordinates = point(event);
          if (commentMode) void run(async id => { const value = await api.observe(id, coordinates.x, coordinates.y); if (currentView.current === id) { setObservation(value); setComment(''); setPreview(null); } });
          else input({ type: 'click', ...coordinates });
        }}
        onWheel={event => { if (frame) input({ type: 'wheel', ...point(event), deltaX: Math.max(-2048, Math.min(2048, -event.deltaX)), deltaY: Math.max(-2048, Math.min(2048, -event.deltaY)) }); }}>
        {frame ? <img src={frame.image} alt="Artifact rendered in an isolated sandbox" draggable={false} className="w-full h-full object-fill pointer-events-none" /> : <p className="p-4">Opening isolated artifact…</p>}
      </div>
      {(observation || preview) && <div role="dialog" aria-label="Review artifact message" className="p-3 border border-surface-1 max-h-80 overflow-auto">
        {observation && <><p>Anchor: <code>{observation.anchor.selector}</code></p><blockquote>{observation.anchor.textQuote}</blockquote>
          {!preview && <><label>Comment text<textarea aria-label="Comment text" className={`${panelField} block w-full my-1`} maxLength={2000} value={comment} onChange={event => setComment(event.target.value)} /></label>
            <button type="button" className={panelButton} disabled={busy || !comment.trim()} onClick={() => void run(async id => { const value = await api.previewComment(id, observation.token, comment); if (currentView.current === id) setPreview(value); })}>Review comment</button></>}
        </>}
        {preview && <><p>Untrusted artifact content — review the exact message below.</p>{preview.image && <img src={preview.image} alt="Native cropped preview of comment anchor" />}
          {preview.kind === 'comment' && <p>{comment}</p>}
          <details open={preview.kind === 'send-changes'}><summary>Exact message payload</summary><pre className="text-xs whitespace-pre-wrap break-words">{preview.payload}</pre></details>
          <button type="button" className={panelButton} disabled={busy} onClick={() => void run(async id => { await api.confirm(preview.token); if (currentView.current === id) { setPreview(null); setObservation(null); setComment(''); setPins(await api.pins(id)); } })}>Confirm &amp; Send</button></>}
        <button type="button" className={panelButton} disabled={busy} onClick={() => { setPreview(null); setObservation(null); }}>Cancel</button>
      </div>}
    </>}
  </div>;
}
