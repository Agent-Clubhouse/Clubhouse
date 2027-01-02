import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { AGENT_ARTIFACT_AGENT_WAITING, AGENT_ARTIFACT_AWAITING_RECEIPT, type AgentArtifactConfirmation, type AgentArtifactConfirmResult, type AgentArtifactMentionTarget, type AgentArtifactStatus, type AgentArtifactMetadata, type AgentArtifactObservation, type AgentArtifactPin } from '../../shared/agent-artifact-types';
import { DEFAULT_PANEL, panelScopeKey, useAgentPanelStore, type AgentPanelScope, type SurfaceTabs } from './agentPanelStore';
import { sortArtifactsByRecent } from '../../shared/agent-artifact-ordering';
import { artifactPanelTitle } from '../../shared/agent-panel-mcp';
import { DISPATCHER_PROJECT_ID } from '../../shared/dispatcher-types';
import { ArtifactToolbar, type ArtifactMenu } from './ArtifactToolbar';
import { ArtifactCommentCard, ArtifactPinMarkers, deliveryNotice, type ArtifactDraftEditor } from './ArtifactCommentCard';
import { artifactDraftStore, draftStatusLabel, reviewedDraft, unsettledPins, useArtifactDrafts, type ArtifactDraftItem, type ArtifactDraftStore, type ReviewedArtifactDraft } from './useArtifactDrafts';
import { useDispatcherStore } from '../features/dispatcher/dispatcherStore';
import { useArtifactViewport } from './useArtifactViewport';
import { tel } from '../telemetry';
import { panelButton } from './agentPanelStyles';
import { EmptyState } from '../components/EmptyState';
import { ipcErrorMessage } from '../utils/ipc-error';

const report = (error: unknown) => tel.exception(error, { handled: true });
const draftKeyFor = (scopeKey: string, artifactId: string) => `${scopeKey}\n${artifactId}`;
/** A stuck draft write must not keep a view open for good. */
const DRAFT_CLOSE_WAIT_MS = 5000;
/** Only used here, to tell a settled draft from a failed action. */
const settledDraft = 'draft-settled';
const failedAction = 'This action could not complete. Review again; the artifact may have changed or its agent may be unavailable.';

function sameStringList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameArtifacts(a: readonly AgentArtifactMetadata[], b: readonly AgentArtifactMetadata[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (x === y) continue;
    if (x.hostId !== y.hostId || x.pairingIncarnation !== y.pairingIncarnation || x.projectId !== y.projectId
      || x.agentId !== y.agentId || x.artifactId !== y.artifactId || x.title !== y.title
      || x.latestVersion !== y.latestVersion || x.shared !== y.shared || x.ownerName !== y.ownerName
      || x.projectName !== y.projectName || x.versions.length !== y.versions.length) return false;
    for (let j = 0; j < x.versions.length; j++) if (x.versions[j] !== y.versions[j]) return false;
    if (x.versionDetails !== y.versionDetails) {
      if (!x.versionDetails || !y.versionDetails || x.versionDetails.length !== y.versionDetails.length) return false;
      for (let j = 0; j < x.versionDetails.length; j++) {
        const xd = x.versionDetails[j], yd = y.versionDetails[j];
        if (xd.version !== yd.version || xd.createdAt !== yd.createdAt || xd.bytes !== yd.bytes) return false;
      }
    }
  }
  return true;
}

function sameStatus(a: AgentArtifactStatus | null, b: AgentArtifactStatus): boolean {
  return !!a && a.dirty === b.dirty && a.hasRemoteUrls === b.hasRemoteUrls
    && a.blockedRemoteRequests === b.blockedRemoteRequests && a.documentGeneration === b.documentGeneration;
}

function samePins(a: readonly AgentArtifactPin[], b: readonly AgentArtifactPin[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (x === y) continue;
    if (x.id !== y.id || x.version !== y.version || x.detached !== y.detached || x.comment !== y.comment
      || x.createdAt !== y.createdAt || x.authorName !== y.authorName
      || x.anchor.selector !== y.anchor.selector || x.anchor.textQuote !== y.anchor.textQuote
      || x.anchor.offset !== y.anchor.offset || x.anchor.rect.x !== y.anchor.rect.x
      || x.anchor.rect.y !== y.anchor.rect.y || x.anchor.rect.width !== y.anchor.rect.width
      || x.anchor.rect.height !== y.anchor.rect.height || !sameStringList(x.mentions, y.mentions)) return false;
    if (x.replies !== y.replies) {
      if (!x.replies || !y.replies || x.replies.length !== y.replies.length) return false;
      for (let j = 0; j < x.replies.length; j++) {
        const xr = x.replies[j], yr = y.replies[j];
        if (xr.id !== yr.id || xr.authorKind !== yr.authorKind || xr.authorId !== yr.authorId
          || xr.authorName !== yr.authorName || xr.body !== yr.body || xr.createdAt !== yr.createdAt
          || !sameStringList(xr.mentions, yr.mentions)) return false;
      }
    }
  }
  return true;
}

/** Host chrome renders trusted native pixels; the artifact never enters the app DOM. */
export function AgentPanelArtifactsSurface({ scope, active = true, overlay = false, canSplit = true }: { scope: AgentPanelScope; active?: boolean; overlay?: boolean; canSplit?: boolean }) {
  const api = window.clubhouse.agentArtifact;
  const scopeKey = panelScopeKey(scope);
  const panel = useAgentPanelStore(s => s.panels[scopeKey] ?? DEFAULT_PANEL);
  const tabs = panel.innerTabs.artifacts;
  const requested = tabs?.tabs.find(tab => tab.id === tabs.activeTab);
  const [artifacts, setArtifacts] = useState<AgentArtifactMetadata[]>([]);
  const [selection, setSelection] = useState<{ id: string; version: number } | null>(null);
  const [reload, setReload] = useState(0);
  const [opened, setOpened] = useState<{ view: string; id: string; version: number; store: ArtifactDraftStore } | null>(null);
  const view = opened?.view ?? null;
  const [status, setStatus] = useState<AgentArtifactStatus | null>(null);
  const [pins, setPins] = useState<AgentArtifactPin[]>([]);
  const [menu, setMenu] = useState<ArtifactMenu | null>(null);
  const [commentMode, setCommentMode] = useState(false);
  const [observation, setObservation] = useState<AgentArtifactObservation | null>(null);
  const [activePinId, setActivePinId] = useState<string | null>(null);
  const [targets, setTargets] = useState<AgentArtifactMentionTarget[] | null>(null);
  const [draft, setDraft] = useState(0);
  const [notice, setNotice] = useState('');
  /** The draft being edited, once typed in or opened from the list. */
  const [draftKey, setDraftKey] = useState<string | null>(null);
  const [draftsFor, setDraftsFor] = useState<typeof opened>(null);
  const [pinsRead, setPinsRead] = useState(false);
  const artifactsRef = useRef(artifacts); artifactsRef.current = artifacts;
  const selectionRef = useRef(selection); selectionRef.current = selection;
  const statusRef = useRef(status); statusRef.current = status;
  const pinsRef = useRef(pins); pinsRef.current = pins;
  const pinsReadRef = useRef(pinsRead); pinsReadRef.current = pinsRead;
  const activePinIdRef = useRef(activePinId); activePinIdRef.current = activePinId;
  const pendingDraft = useRef<{ id: string; version: number; key: string } | null>(null);
  const placing = useRef<string | null>(null);
  const reviewed = useRef<{ key: string; draft: ReviewedArtifactDraft } | null>(null);
  // Bumped whenever open cards are dismissed, so a late preview cannot bring one back.
  const cardSession = useRef(0);
  const pinRequest = useRef(0);
  const appliedPins = useRef(0);
  const dispatcherName = useDispatcherStore(s => s.state?.config?.name);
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
  const activePin = pins.find(pin => pin.id === activePinId);
  const selected = artifacts.find(row => row.artifactId === selection?.id);
  const store = opened?.store ?? null;
  const drafts = useArtifactDrafts(store);
  const heldDraft = drafts.find(item => item.key === draftKey);
  // The draft card stays open even when its live spot or thread is gone.
  const draftCard = !!heldDraft;
  const threadDraft = activePinId ? drafts.find(item => item.threadId === activePinId && item.version === opened?.version) : undefined;
  const editorKey = heldDraft?.key ?? (activePinId ? threadDraft?.key ?? `thread:${activePinId}:${opened?.version}`
    : observation ? `observation:${observation.token}` : null);
  const entry = drafts.find(item => item.key === editorKey);
  // Replies are saved per version, so one written earlier is only named here.
  const olderReply = activePinId && opened
    ? drafts.find(item => item.threadId === activePinId && item.version < opened.version && selected?.versions.includes(item.version)) : undefined;
  useEffect(() => store && editorKey ? store.hold(editorKey) : undefined, [store, editorKey]);
  const unavailable = useCallback(() => setError('Artifact view is unavailable. Reopen its version to retry.'), []);
  const frame = useArtifactViewport(viewport, view, active,
    !!(menu || commentMode || observation || preview || activePinId || draftCard || consentPending || busy), unavailable);

  useEffect(() => {
    if (!active || scope.hostId !== 'local') return;
    let cancelled = false;
    let pending = false;
    // The host decides which connected agents' artifacts the Dispatcher's panel may show.
    const dispatcher = scope.projectId === DISPATCHER_PROJECT_ID;
    const refresh = async (): Promise<void> => {
      if (pending) return;
      pending = true;
      try {
        const rows = sortArtifactsByRecent((await (dispatcher ? api.list('dispatcher') : api.list())).filter(row => row.versions.length > 0
          && (row.agentId === scope.agentId && row.projectId === scope.projectId || dispatcher && row.shared)));
        if (cancelled) return;
        if (!sameArtifacts(artifactsRef.current, rows)) {
          artifactsRef.current = rows;
          setArtifacts(rows);
        }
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
        const previousSelection = selectionRef.current;
        const wanted = rows.find(row => row.artifactId === (requested?.artifactId ?? requested?.id));
        const nextSelection = wanted
          ? { id: wanted.artifactId, version: wanted.versions.includes(requested?.version ?? 0) ? requested!.version! : previousSelection?.id === wanted.artifactId ? previousSelection.version : wanted.latestVersion }
          : previousSelection && rows.some(row => row.artifactId === previousSelection.id && row.versions.includes(previousSelection.version))
            ? previousSelection
            : rows[0] ? { id: rows[0].artifactId, version: rows[0].latestVersion } : null;
        if (nextSelection?.id !== previousSelection?.id || nextSelection?.version !== previousSelection?.version) {
          selectionRef.current = nextSelection;
          setSelection(nextSelection);
        }
      } catch {
        // telemetry-exempt: no private artifact IDs or content in bounded UI errors.
        if (!cancelled) setError('Artifacts are unavailable.');
      } finally { pending = false; }
    };
    const onVisibilityChange = () => { if (!document.hidden) void refresh(); };
    void refresh();
    const timer: number = window.setInterval((): void => { if (!document.hidden) void refresh(); }, 1500);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => { cancelled = true; window.clearInterval(timer); document.removeEventListener('visibilitychange', onVisibilityChange); };
  }, [api, active, scope.hostId, scope.projectId, scope.agentId, requested?.id, requested?.artifactId, requested?.version]);

  useEffect(() => {
    consentRequest.current += 1; setConsentPending(null);
    statusRef.current = null; pinsRef.current = []; pinsReadRef.current = false; activePinIdRef.current = null;
    setMenu(null); setCommentMode(false); setBusy(false); setOpened(null); currentView.current = null; setStatus(null); setPins([]); setPreview(null); setObservation(null); setActivePinId(null); setNotice(''); setConsent(false); setError('');
    setDraftKey(null); setPinsRead(false); placing.current = null;
    if (!selection || scope.hostId !== 'local') return;
    let cancelled = false;
    let owned: string | null = null;
    let writer: ArtifactDraftStore | null = null;
    lifecycle.current = lifecycle.current.then(async () => {
      if (cancelled) return;
      const shown = await api.open(selection.id, selection.version); owned = shown.view;
      if (!cancelled) {
        // Only a current open binds the drafts: a late answer may carry data that was since cleared.
        writer = artifactDraftStore(api, draftKeyFor(scopeKey, selection.id), shown.draftScope);
        generation.current = shown.documentGeneration; currentView.current = shown.view;
        setOpened({ view: shown.view, id: selection.id, version: selection.version, store: writer });
      }
    }).catch(() => {
      // telemetry-exempt: bounded host-view failure; private source is never logged.
      if (!cancelled) setError('Unable to open this artifact version.');
    });
    return () => {
      cancelled = true; consentRequest.current += 1;
      lifecycle.current = lifecycle.current.then(async () => {
        if (!owned) return;
        // Draft writes need their view, so they finish before it closes.
        const writes = writer?.pending(owned);
        if (writes) await Promise.race([writes, new Promise(done => window.setTimeout(done, DRAFT_CLOSE_WAIT_MS))]);
        await api.close(owned);
      }).catch(report);
    };
  }, [api, scopeKey, scope.hostId, scope.projectId, scope.agentId, selection?.id, selection?.version, reload]);

  // Poll only the small owner-bound status. Native composition needs no pixel or input loop.
  useEffect(() => {
    if (!view || !active || consentPending) return;
    let cancelled = false;
    let pending = false;
    let timer: number | undefined;
    const refresh = async () => {
      if (pending) return;
      pending = true;
      try {
        const next = await api.status(view);
        if (cancelled) return;
        if (next.documentGeneration !== generation.current) {
          generation.current = next.documentGeneration;
          cardSession.current += 1;
          setObservation(null);
          setPreview(null);
        }
        if (!sameStatus(statusRef.current, next)) {
          statusRef.current = next;
          setStatus(next);
        }
        if (!document.hidden) timer = window.setTimeout(() => { if (!document.hidden) void refresh(); }, 1000);
      } catch {
        // telemetry-exempt: guest retirement is reported without exposing private identifiers.
        if (!cancelled) unavailable();
      } finally { pending = false; }
    };
    const onVisibilityChange = () => {
      if (cancelled) return;
      window.clearTimeout(timer);
      timer = undefined;
      if (!document.hidden) void refresh();
    };
    void refresh();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => { cancelled = true; window.clearTimeout(timer); document.removeEventListener('visibilitychange', onVisibilityChange); };
  }, [api, view, active, consentPending, unavailable]);

  // Overlapping reads may settle out of order; an older one never replaces a newer one.
  const loadPins = useCallback(async (id: string) => {
    const request = ++pinRequest.current;
    const value = await api.pins(id);
    if (currentView.current !== id || request < appliedPins.current) return null;
    appliedPins.current = request;
    if (!samePins(pinsRef.current, value)) {
      pinsRef.current = value;
      setPins(value);
    }
    if (!pinsReadRef.current) {
      pinsReadRef.current = true;
      setPinsRead(true);
    }
    if (activePinIdRef.current !== null && !value.some(pin => pin.id === activePinIdRef.current)) {
      activePinIdRef.current = null;
      setActivePinId(null);
    }
    return value;
  }, [api]);

  // Agents reply at any time, so an open thread or list keeps reading. Entering
  // comment mode reads once more to place markers on the newly frozen frame.
  useEffect(() => {
    if (!view || !active || consentPending) return;
    let cancelled = false;
    let pending = false;
    let timer: number | undefined;
    const refresh = async () => {
      if (pending) return;
      pending = true;
      try { await loadPins(view); }
      catch {
        // telemetry-exempt: bounded pin status, without logging untrusted selectors or comments.
        if (!cancelled && showPins) setError('Artifact comments are unavailable.');
      } finally { pending = false; }
      if (!cancelled && (showPins || activePinId) && !document.hidden) timer = window.setTimeout(() => { if (!document.hidden) void refresh(); }, 2000);
    };
    const onVisibilityChange = () => {
      if (cancelled) return;
      window.clearTimeout(timer);
      timer = undefined;
      if (!document.hidden && (showPins || activePinId)) void refresh();
    };
    void refresh();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => { cancelled = true; window.clearTimeout(timer); document.removeEventListener('visibilitychange', onVisibilityChange); };
  }, [loadPins, view, active, showPins, activePinId, commentMode, consentPending]);

  // Read on opening the view, on returning to the panel and around the drafts list.
  const listingDrafts = menu === 'drafts';
  useEffect(() => {
    if (!opened || !store || !active || consentPending) return;
    let cancelled = false;
    void store.load(opened.view).then(read => {
      if (cancelled) return;
      setDraftsFor(opened);
      if (!read) setError('Clubhouse can’t read drafts. Copy any unsaved text and check folder access before reopening.');
    });
    return () => { cancelled = true; };
  }, [opened, store, active, listingDrafts, consentPending]);
  // The host removes a sent draft once its agent confirms it, so keep reading until then.
  // A confirmation can also follow a doubt.
  const unsettled = drafts.some(item => item.awaiting || item.uncertain);
  useEffect(() => {
    if (!opened || !store || !active || consentPending || !unsettled) return;
    const onVisibilityChange = () => { if (!document.hidden) void store.load(opened.view); };
    const timer = window.setInterval(() => { if (!document.hidden) void store.load(opened.view); }, 2000);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', onVisibilityChange); };
  }, [opened, store, active, consentPending, unsettled]);

  const showDraft = useCallback((item: ArtifactDraftItem) => {
    setDraftKey(item.key);
    if (item.threadId) setActivePinId(item.threadId);
  }, []);
  // A draft from another version is shown once that version and its drafts are open.
  useEffect(() => {
    const wanted = pendingDraft.current;
    if (!wanted || !opened || draftsFor !== opened || opened.id !== wanted.id || opened.version !== wanted.version) return;
    pendingDraft.current = null;
    const item = drafts.find(draftItem => draftItem.key === wanted.key);
    if (item) showDraft(item);
  }, [opened, draftsFor, drafts, showDraft]);

  const composing = !!(observation || activePinId || draftCard);
  useEffect(() => {
    if (!composing || !active) return;
    let cancelled = false;
    setTargets(null);
    void api.mentionTargets().then(value => { if (!cancelled) setTargets(value); }, () => {
      // telemetry-exempt: targets stay unknown, and the review says so when it matters.
    });
    return () => { cancelled = true; };
  }, [api, active, composing]);

  const run = async (action: (id: string, live: () => boolean) => Promise<void>, fallback = failedAction) => {
    if (!view || busy || consentPending) return;
    const id = view, session = cardSession.current; setBusy(true); setError('');
    const live = () => currentView.current === id && cardSession.current === session;
    try {
      // Observing and approving replace host state that a draft write may still need.
      const writes = store?.pending(id);
      if (writes) { await writes; if (!live()) return; }
      await action(id, live);
    }
    catch (failure) {
      // telemetry-exempt: confirmation can fail closed on stale data or stopped runtime. The error's own text is never shown.
      if (currentView.current === id) {
        const reason = ipcErrorMessage(failure);
        setPreview(null);
        setError(reason === AGENT_ARTIFACT_AGENT_WAITING
          ? 'The agent is waiting for an answer in its terminal, so nothing was sent. Answer it there first, then send again.'
          : reason === 'agent-artifact:ambiguous'
            ? 'More than one agent has that name, so nothing was sent. Pick one from the @ list, then review again.'
            : reason === 'agent-artifact:recipients'
              ? 'The recipients changed. Pick the @mentions again or untick Assign to Dispatcher if it’s unavailable, then review.'
              : reason === settledDraft
                ? 'This draft was confirmed or removed in the meantime, so nothing was sent again.'
                : fallback);
      }
    } finally { if (currentView.current === id) setBusy(false); }
  };
  /** Reads the drafts after a refusal. A draft the host no longer had is not a failed send. */
  const refused = async (failure: unknown, key: string, read: Promise<boolean>) => {
    if (!await read || ipcErrorMessage(failure) !== 'agent-artifact:not-found') return failure;
    const left = store?.get(key);
    return !left || left.state === 'gone' ? new Error(settledDraft) : failure;
  };
  const closeCard = () => {
    cardSession.current += 1; pendingDraft.current = null; placing.current = null;
    setPreview(null); setObservation(null); setActivePinId(null); setDraftKey(null); setNotice('');
  };
  const openPin = (id: string) => { closeCard(); setError(''); setActivePinId(id); };
  // Nothing is sent from here: the host previews the saved revision, and only Confirm sends it.
  const review = (): Promise<void> => run(async (id, live) => {
    setNotice('');
    if (!store || !editorKey) return;
    const item = await store.settle(editorKey, id);
    // Copied before the preview: the draft can be edited while a slow send is under way.
    const snapshot = item && reviewedDraft(item);
    if (!item || !snapshot || !live()) return;
    try {
      const value = await api.previewDraft(id, snapshot.id, snapshot.revision);
      if (value && live()) { reviewed.current = { key: item.key, draft: snapshot }; setPreview(value); }
    } catch (failure) {
      throw await refused(failure, item.key, store.load(id));
    }
  });
  const confirm = (): Promise<void> => {
    const shown = preview?.kind === 'comment' ? reviewed.current : null;
    return run(async (id, live) => {
      if (!preview) return;
      let result: AgentArtifactConfirmResult | undefined;
      try { result = await api.confirm(preview.token) as AgentArtifactConfirmResult | undefined; }
      catch (failure) {
        // The host says whether the draft survived and whether delivery is in doubt.
        if (!store) throw failure;
        const read = store.reload(id);
        if (shown) throw await refused(failure, shown.key, read);
        await read;
        throw failure;
      }
      // It is sent. A failed refresh below must never ask the person to send it again.
      const problems = deliveryNotice(result?.deliveries);
      let kept = '';
      if (store) {
        const awaiting = !!result?.deliveries?.some(item => item.reason === AGENT_ARTIFACT_AWAITING_RECEIPT);
        if (shown && !problems && !awaiting) store.sent(shown.key, shown.draft);
        const read = await store.reload(id);
        if (shown && awaiting && !read) store.markUncertain(shown.key);
        if (shown && problems) {
          if (!read) store.markUncertain(shown.key);
          const item = store.get(shown.key);
          if (item) kept = ` Your draft is kept.${item.uncertain && !item.awaiting ? ' Check first: sending it again could repeat it.' : ''}`;
        }
      }
      if (currentView.current !== id) return;
      const updated = await loadPins(id).catch((): null => null); // telemetry-exempt: pins are read again when next shown.
      if (currentView.current !== id) return;
      setPreview(null); setObservation(null); setDraftKey(null); setNotice(problems + kept); setDraft(value => value + 1);
      if (activePinId || !live()) return;
      setCommentMode(false);
      const saved = result?.threadId;
      if (problems && saved && updated?.some(pin => pin.id === saved)) setActivePinId(saved);
    }, shown ? 'This action could not complete. Your draft says whether it was sent.' : failedAction);
  };
  // Explicit removal only. An open thread stays open with an empty reply.
  const removeDraft = (arrived = false): Promise<void> => run(async (id, live) => {
    if (!store || !editorKey) return;
    if (!await (arrived ? store.arrived(editorKey, id) : store.remove(editorKey, id)) || !live()) return;
    setDraft(value => value + 1);
    if (activePinId) setDraftKey(null); else closeCard();
  });
  const openDraft = (key: string) => {
    const item = drafts.find(draftItem => draftItem.key === key);
    if (!item || !opened) return;
    closeCard(); setCommentMode(false); setError('');
    if (item.version === opened.version) showDraft(item);
    else {
      pendingDraft.current = { id: opened.id, version: item.version, key };
      choose(opened.id, item.version);
    }
  };
  // Revocation bypasses the general action lock and supersedes any pending enable.
  const changeConsent = async (enabled: boolean) => {
    if (!view || (enabled && (busy || consentPending))) return;
    const id = view, request = ++consentRequest.current;
    setConsentPending(enabled ? 'enable' : 'revoke');
    if (!enabled) setConsent(false);
    closeCard(); setCommentMode(false); setError('');
    try {
      // Enabling waits for draft writes. Revoking never does: it only starts what can go first.
      if (!enabled) store?.saveNow(id);
      else {
        const writes = store?.pending(id);
        if (writes) await writes;
        if (consentRequest.current !== request) return;
      }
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
    const next = { id, version };
    selectionRef.current = next;
    setSelection(next);
    const existing: SurfaceTabs = tabs ?? { tabs: [], activeTab: null };
    const nextTabs = existing.tabs.some(tab => tab.id === id)
      ? existing.tabs.map(tab => tab.id === id ? { ...tab, artifactId: id, version, pendingVersion: undefined, changed: false } : tab)
      : [...existing.tabs, { id, title: artifactPanelTitle(artifacts.find(row => row.artifactId === id)?.title), artifactId: id, version, changed: false }];
    useAgentPanelStore.getState().update(scope, { changed: { ...panel.changed, artifacts: nextTabs.some(tab => tab.changed) }, innerTabs: { ...panel.innerTabs, artifacts: { tabs: nextTabs, activeTab: id } } });
  };
  const cardPin = activePin ?? (heldDraft?.threadId ? pins.find(pin => pin.id === heldDraft.threadId) : undefined);
  const cardAnchor = observation?.anchor ?? cardPin?.anchor ?? entry?.anchor;
  const orphaned = !!entry?.threadId && !cardPin;
  const pinStates = unsettledPins(drafts), pinState = activePinId && pinStates.get(activePinId);
  const editor: ArtifactDraftEditor | undefined = store && opened && editorKey ? {
    key: `${editorKey}:${entry?.epoch ?? 0}:${store.sends(editorKey)}`,
    body: entry?.body,
    heading: draftCard && !observation && !cardPin ? `Draft ${entry?.threadId ? 'reply' : 'comment'} · v${entry?.version}` : undefined,
    reply: !!(activePinId || entry?.threadId),
    loading: draftsFor !== opened,
    status: entry?.state,
    saveHint: entry?.saveHint,
    uncertain: entry?.uncertain,
    awaiting: entry?.awaiting,
    notSent: entry?.notSent,
    partly: entry?.partly,
    edited: entry?.edited,
    missed: entry?.missed,
    removeFailed: entry?.removeFailed,
    blocked: store.retired ? 'This artifact’s saved data was cleared. Reopen the artifact.'
      : entry?.afterSend ? 'Your earlier text was sent. This later text wasn’t. Copy it, then remove this draft.' : !orphaned ? undefined : pinsRead ? 'This thread is no longer available. Copy your text or remove the draft.' : 'Loading the thread…',
    onChange: body => {
      const anchor = observation?.anchor ?? cardPin?.anchor ?? entry?.anchor;
      if (!anchor) return;
      store.edit(editorKey, body, { view: opened.view, version: opened.version, anchor,
        threadId: entry?.threadId ?? activePinId ?? undefined, observationToken: observation?.token });
      setDraftKey(editorKey);
    },
    onRemove: entry ? () => { void removeDraft(); } : undefined,
    onArrived: entry ? () => { void removeDraft(true); } : undefined,
    onRetry: () => { void store.settle(editorKey, opened.view); },
    onKeepMine: () => store.keepMine(editorKey, opened.view),
    onUseSaved: () => store.useSaved(editorKey),
    onPlace: entry && !entry.id && !entry.threadId ? () => {
      const key = entry.key;
      closeCard(); setCommentMode(true); placing.current = key;
    } : undefined,
  } : undefined;
  const draftRows = drafts.map(item => ({ key: item.key, version: item.version, reply: !!item.threadId, text: item.body.text,
    status: draftStatusLabel(item), available: !!selected?.versions.includes(item.version) }));
  return <div className="h-full flex flex-col min-h-0 min-w-0 text-sm">
    <ArtifactToolbar artifacts={artifacts} selected={selected} version={selection?.version}
      choose={(id, version) => { pendingDraft.current = null; choose(id, version); }} drafts={draftRows} openDraft={openDraft}
      panel={panel} patch={patch => useAgentPanelStore.getState().update(scope, patch)} overlay={overlay} canSplit={canSplit}
      menu={active ? menu : null} setMenu={setMenu} ready={!!view} busy={busy} pins={pins} openPin={openPin} commentMode={commentMode}
      toggleComment={() => { setCommentMode(!commentMode); closeCard(); }}
      hasRemoteUrls={!!status?.hasRemoteUrls} blocked={status?.blockedRemoteRequests ?? 0}
      consent={consent} pending={consentPending} changeConsent={enabled => void changeConsent(enabled)} />
    {error && <div role="alert" className="flex items-center gap-2 p-2 text-xs text-ctp-red border-b border-surface-0">
      {error}
      {selection && <button type="button" className={panelButton} disabled={busy} onClick={() => setReload(value => value + 1)}>Reopen artifact</button>}
    </div>}
    {notice && !activePin && <div role="status" className="flex items-center gap-2 p-2 text-xs text-ctp-warning border-b border-surface-0">
      <span className="min-w-0 break-words">{notice}</span>
      <button type="button" className={panelButton + ' ml-auto'} onClick={() => setNotice('')}>Dismiss</button>
    </div>}
    {scope.hostId !== 'local' ? <p className="p-4 text-sm text-ctp-subtext0">Artifacts can’t be viewed from another computer.</p>
      : !artifacts.length ? <div className="flex-1 flex items-center justify-center p-4"><EmptyState title="No artifacts yet" description="Ask your agent to show you a page or file." /></div> : <>
      {(status?.dirty || commentMode || olderReply) && <div className="flex items-center gap-2 px-3 py-1 text-xs border-b border-surface-0 text-ctp-subtext0">
        {commentMode && <span>{pins.length ? 'Click the artifact to add a comment, or a number to open one.' : 'Click the artifact to add a comment.'}</span>}
        {olderReply && <span className="min-w-0 break-words">A reply draft for this thread is on v{olderReply.version}. Open it from Drafts.</span>}
        {status?.dirty && <button type="button" className={panelButton + ' ml-auto'} disabled={busy || !!consentPending || composing || !!preview} onClick={() => void run(async (id, live) => { const value = await api.previewChanges(id); if (live()) setPreview(value); })}>Send changes</button>}
      </div>}
      {/* Its own stacking context, so cards and markers stay under the toolbar's menus. */}
      <div ref={viewport} role="group" aria-label="Artifact surface" className={`relative isolate z-0 flex-1 min-h-0 min-w-0 overflow-hidden ${commentMode ? 'cursor-crosshair' : ''}`}
        onClick={event => {
          if (!frame || !commentMode || menu || composing || preview || (event.target as Element).closest('[data-artifact-overlay]')) return;
          const coordinates = point(event);
          if (!coordinates) return;
          void run(async (id, live) => {
            const value = await api.observe(id, coordinates.x, coordinates.y);
            if (!live()) return;
            const key = placing.current;
            placing.current = null;
            if (value && key && store?.get(key)) { store.place(key, id, value.token, value.anchor); setDraftKey(key); }
            else setObservation(value);
          });
        }}>
        {frame && <img src={frame.image} alt="Artifact rendered in an isolated sandbox" draggable={false} className="w-full h-full object-cover object-left-top pointer-events-none" />}
        {!view && !error && <p className="p-4">Opening artifact…</p>}
        {frame && (commentMode || activePinId) && <ArtifactPinMarkers pins={pins} unsettled={pinStates} version={selection?.version} frame={frame} activeId={activePinId}
          disabled={busy || !!observation || !!preview} onOpen={openPin} />}
        {(observation || activePin || draftCard || preview) && <ArtifactCommentCard key={observation?.token ?? activePinId ?? draftKey ?? 'changes'} anchor={cardAnchor}
          pin={cardPin} frame={frame} targets={targets} dispatcherName={dispatcherName} preview={preview} busy={busy} notice={notice || (pinState ? `${pinState}. Open this comment from Drafts.` : '')} draft={draft} editor={editor}
          onReview={() => { void review(); }} onConfirm={() => { void confirm(); }} onBack={() => setPreview(null)} onClose={closeCard} />}
      </div>
    </>}
  </div>;
}
