import { useEffect, useRef, useState, type WebViewHTMLAttributes } from 'react';
import type { PanelBrowserState } from '../../shared/panel-browser';
import { normalizeAddress, validateUrl } from '../plugins/builtin/browser/url-validation';
import { usePluginStore } from '../plugins/plugin-store';
import { useChatStore } from '../stores/chatStore';
import { tel } from '../telemetry';
import { panelScopeKey, useAgentPanelStore, DEFAULT_PANEL, type AgentPanelScope } from './agentPanelStore';
import { resolvePanelTarget } from './agentPanelChatBridge';
import { panelButton, panelField } from './agentPanelStyles';
import { EmptyState } from '../components/EmptyState';

const report = (error: unknown) => tel.exception(error, { handled: true });
function Page({ scope, id, initialUrl, focused, state, activity }: {
  scope: AgentPanelScope; id: string; initialUrl: string; focused: boolean;
  state?: PanelBrowserState; activity: (id: string) => void;
}) {
  const settings = usePluginStore(s => s.pluginSettings[`${scope.projectId}:browser`]);
  const protocols = { allowLocalhost: settings?.allowLocalhost === true, allowFileProtocol: settings?.allowFileProtocol === true };
  const [url, setUrl] = useState(initialUrl.startsWith('Browser ') ? '' : initialUrl);
  const [address, setAddress] = useState(url);
  const [pageUrl, setPageUrl] = useState(url);
  const [error, setError] = useState('');
  const [blocked, setBlocked] = useState(false);
  const blockedRef = useRef(false);
  const protocolsRef = useRef(protocols); protocolsRef.current = protocols;
  const [note, setNote] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const guest = useRef<HTMLWebViewElement>(null);
  const activityRef = useRef(activity); activityRef.current = activity;
  const valid = !blocked && !!url && validateUrl(url, protocols).valid && validateUrl(pageUrl, protocols).valid;
  useEffect(() => {
    const view = guest.current as (HTMLWebViewElement & { getWebContentsId(): number; getURL(): string; getTitle(): string }) | null;
    if (!view) return;
    let active = true;
    let registered = false;
    const ready = () => {
      // dom-ready recurs after navigation; registering again would reset take over.
      if (registered) return;
      registered = true;
      void window.clubhouse.panelBrowser.registerTab({ agentId: scope.agentId, tabId: id, webContentsId: view.getWebContentsId(), label: url.slice(0, 256) })
        .then(() => { if (!active) void window.clubhouse.panelBrowser.unregisterTab(scope.agentId, id).catch(report); }).catch(report);
    };
    const destination = (event: Event) => (event as Event & { url?: string }).url ?? view.getURL();
    // Main's applyWebviewGuestGuards provides cancellable pre-load scheme/file://
    // enforcement for persist:plugin-browser. Renderer navigation events cannot cancel
    // loading; these checks refuse/unmount the guest as defense in depth for renderer
    // protocol settings such as allowLocalhost.
    const checkNavigation = (event: Event) => {
      if (blockedRef.current) return false;
      const result = validateUrl(destination(event), protocolsRef.current);
      if (result.valid) return true;
      setError(result.error ?? 'Navigation refused by Browser policy.');
      blockedRef.current = true;
      setBlocked(true);
      return false;
    };
    const willNavigate = (event: Event) => { checkNavigation(event); };
    const redirect = (event: Event) => { checkNavigation(event); };
    const navigate = (event: Event) => {
      if (!checkNavigation(event)) return;
      const currentUrl = destination(event);
      setError('');
      setAddress(currentUrl); setPageUrl(currentUrl);
      const store = useAgentPanelStore.getState();
      const panel = store.panels[panelScopeKey(scope)];
      const tabs = panel?.innerTabs.browser;
      if (tabs) store.update(scope, { innerTabs: { ...panel.innerTabs, browser: { ...tabs,
        tabs: tabs.tabs.map(tab => tab.id === id ? { ...tab, title: currentUrl } : tab) } } });
      activityRef.current(id);
    };
    const titled = () => setTitle(view.getTitle());
    view.addEventListener('dom-ready', ready);
    view.addEventListener('will-navigate', willNavigate);
    view.addEventListener('did-redirect-navigation', redirect);
    view.addEventListener('did-navigate', navigate);
    view.addEventListener('did-navigate-in-page', navigate);
    view.addEventListener('page-title-updated', titled);
    return () => {
      active = false;
      view.removeEventListener('dom-ready', ready);
      view.removeEventListener('will-navigate', willNavigate);
      view.removeEventListener('did-redirect-navigation', redirect);
      view.removeEventListener('did-navigate', navigate);
      view.removeEventListener('did-navigate-in-page', navigate);
      view.removeEventListener('page-title-updated', titled);
      void window.clubhouse.panelBrowser.unregisterTab(scope.agentId, id).catch(report);
    };
  }, [id, scope.agentId, valid]);
  const navigate = () => {
    const next = normalizeAddress(address), result = validateUrl(next, protocols);
    setError(result.error ?? '');
    if (result.valid) { blockedRef.current = false; setBlocked(false); setUrl(next); setPageUrl(next); }
  };
  return <div hidden={!focused} className={`h-full flex-col text-xs ${focused ? 'flex' : 'hidden'}`}>
    <div className="flex flex-wrap items-center gap-1 px-2 py-1.5 border-b border-surface-0">
      <button type="button" className={panelButton} onClick={() => (guest.current as unknown as { goBack(): void } | null)?.goBack()}>Back</button>
      <button type="button" className={panelButton} onClick={() => (guest.current as unknown as { goForward(): void } | null)?.goForward()}>Forward</button>
      <button type="button" className={panelButton} onClick={() => (guest.current as unknown as { reload(): void } | null)?.reload()}>Reload</button>
      <input aria-label="Address" placeholder="Address" className={`${panelField} flex-1 basis-40`} value={address} onChange={event => setAddress(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') navigate(); }} />
      <button type="button" className={panelButton} onClick={navigate}>Go</button>
      {state?.takenOver ? <><span className="text-ctp-subtext0">You took over</span><button type="button" className={panelButton} onClick={() => void window.clubhouse.panelBrowser.setTakeOver(scope.agentId, id, false).catch(report)}>Hand back</button></>
        : state?.driving && <><span className="text-ctp-subtext0">Agent driving</span><button type="button" className={panelButton} onClick={() => void window.clubhouse.panelBrowser.setTakeOver(scope.agentId, id, true).catch(report)}>Take over</button></>}
      <button type="button" className={panelButton} disabled={!valid} onClick={() => setNote('')}>Comment</button>
    </div>
    {error && <p role="alert" className="px-3 py-2 text-ctp-red">{error}</p>}
    {note !== null && <form className="flex flex-wrap items-end gap-1 px-2 py-1.5 border-b border-surface-0" onSubmit={event => {
      event.preventDefault();
      const target = resolvePanelTarget(scope);
      if (!target || !note.trim()) return;
      void useChatStore.getState().send(target.agentId, `Page comment: ${title || pageUrl}\n${pageUrl}\n\n${note.trim()}`).then(() => setNote(null)).catch(report);
    }}><label className="flex flex-col gap-1 w-full text-ctp-subtext0">Page note<textarea className={panelField} rows={3} maxLength={2000} value={note} onChange={event => setNote(event.target.value)} /></label>
      <button type="submit" className={panelButton}>Send comment</button><button type="button" className={panelButton} onClick={() => setNote(null)}>Cancel</button></form>}
    {valid ? <webview ref={guest} src={url} partition="persist:plugin-browser" className="flex-1 w-full" {...({ nodeintegration: 'false', sandbox: 'true', contextIsolation: 'true' } as unknown as WebViewHTMLAttributes<HTMLWebViewElement>)} /> : <div className="flex-1 min-h-0 flex items-center justify-center p-4"><EmptyState title="Enter an allowed URL to browse." description="Type an address above and press Enter." /></div>}
  </div>;
}
/** `allowedTabIds` limits which tabs load before the user has visited Browser. */
export function AgentPanelBrowserSurface({ scope, allowedTabIds }: { scope: AgentPanelScope; allowedTabIds?: readonly string[] }) {
  const panel = useAgentPanelStore(s => s.panels[panelScopeKey(scope)] ?? DEFAULT_PANEL);
  const [states, setStates] = useState<PanelBrowserState[]>([]);
  const seen = useRef(new Map<string, number>());
  const activity = (id: string) => {
    const store = useAgentPanelStore.getState(), current = store.panels[panelScopeKey(scope)] ?? DEFAULT_PANEL;
    const tabs = current.innerTabs.browser;
    if (!tabs) return;
    store.update(scope, { ...(current.follow ? { open: true, surface: 'browser' as const } : {}),
      changed: { ...current.changed, browser: !current.follow }, innerTabs: { ...current.innerTabs, browser: {
        activeTab: current.follow ? id : tabs.activeTab,
        tabs: tabs.tabs.map(tab => tab.id === id ? { ...tab, changed: !current.follow } : tab),
      } } });
  };
  const activityRef = useRef(activity); activityRef.current = activity;
  useEffect(() => {
    if (scope.hostId !== 'local' || !window.clubhouse.panelBrowser) return;
    let active = true, received = false;
    const receive = (snapshot: PanelBrowserState[]) => {
      if (!active) return;
      const own = snapshot.filter(state => state.agentId === scope.agentId);
      setStates(own);
      for (const state of own) {
        if (state.lastActionAt > (seen.current.get(state.tabId) ?? 0)) activityRef.current(state.tabId);
        seen.current.set(state.tabId, state.lastActionAt);
      }
    };
    const off = window.clubhouse.panelBrowser.onStateChanged(snapshot => { received = true; receive(snapshot); });
    void window.clubhouse.panelBrowser.listState().then(snapshot => { if (!received) receive(snapshot); }).catch(report);
    return () => { active = false; off(); seen.current.clear(); void window.clubhouse.panelBrowser.unregisterAgent(scope.agentId).catch(report); };
  }, [scope.hostId, scope.agentId]);
  if (scope.hostId !== 'local') return <p className="p-4 text-sm text-ctp-subtext0">Browser tabs live on the remote computer. Remote browser streaming is unavailable.</p>;
  if (!panel.innerTabs.browser?.tabs.length) return <div className="h-full flex items-center justify-center p-4">
    <EmptyState title="No browser tabs open" description="Open a tab to preview a page."
      action={<button type="button" className={`${panelButton} text-xs`} onClick={() => useAgentPanelStore.getState().addTab(scope, 'browser')}>New browser tab</button>} />
  </div>;
  return <div className="h-full">{panel.innerTabs.browser.tabs.filter(tab => !allowedTabIds || allowedTabIds.includes(tab.id)).map(tab => <Page key={tab.id} scope={scope} id={tab.id} initialUrl={tab.title}
    focused={panel.innerTabs.browser?.activeTab === tab.id} state={states.find(state => state.tabId === tab.id)} activity={activity} />)}</div>;
}
