import { useEffect, useRef, useState, type WebViewHTMLAttributes } from 'react';
import { normalizeBrowserUserAgent } from '../../shared/browser-user-agent';
import type { PanelBrowserState } from '../../shared/panel-browser';
import { normalizeAddress, validateUrl } from '../plugins/builtin/browser/url-validation';
import { usePluginStore } from '../plugins/plugin-store';
import { tel } from '../telemetry';
import {
  DEFAULT_PANEL,
  cleanTabFallbackTitle,
  isPlaceholderBrowserTabTitle,
  panelScopeKey,
  resolveBrowserTabUrl,
  sanitizeBrowserTabTitle,
  useAgentPanelStore,
  type AgentPanelScope,
  type PanelTab,
} from './agentPanelStore';
import { panelButton } from './agentPanelStyles';
import { EmptyState } from '../components/EmptyState';

type BrowserGuestElement = HTMLWebViewElement & {
  getWebContentsId(): number;
  getURL?: () => string;
  getTitle?: () => string;
  canGoBack?: () => boolean;
  canGoForward?: () => boolean;
  goBack?: () => void;
  goForward?: () => void;
  reload?: () => void;
  loadURL?: (url: string) => Promise<void> | void;
};

const navIcons = {
  back: 'M19 12H5m6-6-6 6 6 6',
  forward: 'M5 12h14m-6-6 6 6-6 6',
  reload: 'M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6',
};

function NavIcon({ name }: { name: keyof typeof navIcons }) {
  return (
    <svg
      width="16"
      height="16"
      className="shrink-0"
      viewBox="0 0 24 24"
      strokeWidth={1.8}
      stroke="currentColor"
      fill="none"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={navIcons[name]} />
    </svg>
  );
}

const navButton = 'inline-flex items-center justify-center shrink-0 h-7 w-7 rounded-md text-ctp-subtext0 hover:text-ctp-text hover:bg-surface-0 disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-ctp-subtext0 focus-ring';
const actionButton = 'inline-flex items-center justify-center shrink-0 h-7 px-2.5 rounded-md border border-surface-1 bg-ctp-base text-xs text-ctp-subtext0 hover:text-ctp-text hover:bg-surface-0 disabled:opacity-40 disabled:hover:bg-ctp-base disabled:hover:text-ctp-subtext0 focus-ring';
const addressField = 'min-w-0 flex-1 basis-40 h-7 px-2.5 rounded-md bg-ctp-base border border-surface-1 text-xs text-ctp-text placeholder:text-ctp-placeholder focus-ring';

const report = (error: unknown) => tel.exception(error, { handled: true });

function samePageWithoutHash(left: string, right: string): boolean {
  if (!left || !right) return false;
  if (left === right) return true;
  try {
    const a = new URL(left);
    const b = new URL(right);
    a.hash = '';
    b.hash = '';
    return a.href === b.href;
  } catch {
    // telemetry-exempt: unparseable strings cannot match by ignoring URL hash.
    return false;
  }
}

function updateBrowserTab(
  scope: AgentPanelScope,
  id: string,
  updater: (tab: PanelTab) => PanelTab,
): void {
  const store = useAgentPanelStore.getState();
  const panel = store.panels[panelScopeKey(scope)];
  const tabs = panel?.innerTabs.browser;
  if (!tabs) return;
  let changed = false;
  const nextTabs = tabs.tabs.map(tab => {
    if (tab.id !== id) return tab;
    const nextTab = updater(tab);
    if (nextTab.title === tab.title && nextTab.url === tab.url) return tab;
    changed = true;
    return nextTab;
  });
  if (!changed) return;
  store.update(scope, { innerTabs: { ...panel.innerTabs, browser: { ...tabs, tabs: nextTabs } } });
}

function browserTabRegistrationLabel(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return sanitizeBrowserTabTitle(parsed.host) || cleanTabFallbackTitle(url);
    }
    return parsed.protocol === 'file:' ? 'Local file' : cleanTabFallbackTitle(url);
  } catch {
    // telemetry-exempt: non-URL strings fall back to sanitized text.
    return cleanTabFallbackTitle(url);
  }
}

function Page({ scope, id, initialUrl, focused, state, activity }: {
  scope: AgentPanelScope; id: string; initialUrl: string; focused: boolean;
  state?: PanelBrowserState; activity: (id: string) => void;
}) {
  const settings = usePluginStore(s => s.pluginSettings[`${scope.projectId}:browser`]);
  const protocols = { allowLocalhost: settings?.allowLocalhost === true, allowFileProtocol: settings?.allowFileProtocol === true };
  const [url, setUrl] = useState(initialUrl);
  const [address, setAddress] = useState(initialUrl);
  const [pageUrl, setPageUrl] = useState(initialUrl);
  const [error, setError] = useState('');
  const [blocked, setBlocked] = useState(false);
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  const blockedRef = useRef(false);
  const scopeRef = useRef(scope); scopeRef.current = scope;
  const protocolsRef = useRef(protocols); protocolsRef.current = protocols;
  const pageUrlRef = useRef(initialUrl);
  const lastTitledUrlRef = useRef('');
  const guest = useRef<HTMLWebViewElement>(null);
  const activityRef = useRef(activity); activityRef.current = activity;
  const valid = !blocked && !!url && validateUrl(url, protocols).valid && validateUrl(pageUrl, protocols).valid;
  const browserUserAgent = typeof navigator !== 'undefined' && navigator.userAgent
    ? normalizeBrowserUserAgent(navigator.userAgent)
    : '';
  useEffect(() => {
    if (!valid) {
      setCanGoBack(false);
      setCanGoForward(false);
      return;
    }
    const view = guest.current as BrowserGuestElement | null;
    if (!view) return;
    let active = true;
    let registered = false;
    const updateNavState = () => {
      setCanGoBack(typeof view.canGoBack === 'function' ? Boolean(view.canGoBack()) : false);
      setCanGoForward(typeof view.canGoForward === 'function' ? Boolean(view.canGoForward()) : false);
    };
    const ready = () => {
      updateNavState();
      // dom-ready recurs after navigation; registering again would reset take over.
      if (registered) return;
      registered = true;
      const label = browserTabRegistrationLabel(pageUrlRef.current || url);
      void window.clubhouse.panelBrowser.registerTab({ agentId: scopeRef.current.agentId, tabId: id, webContentsId: view.getWebContentsId(), label })
        .then(() => { if (!active) void window.clubhouse.panelBrowser.unregisterTab(scopeRef.current.agentId, id).catch(report); }).catch(report);
    };
    const destination = (event: Event) => (event as Event & { url?: string }).url ?? (typeof view.getURL === 'function' ? view.getURL() : '');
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
      setCanGoBack(false);
      setCanGoForward(false);
      return false;
    };
    const willNavigate = (event: Event) => { checkNavigation(event); };
    const redirect = (event: Event) => { checkNavigation(event); };
    const navigate = (event: Event) => {
      if (
        event.type === 'did-navigate-in-page'
        && 'isMainFrame' in event
        && (event as Event & { isMainFrame?: boolean }).isMainFrame === false
      ) {
        return;
      }
      if (!checkNavigation(event)) return;
      const currentUrl = destination(event);
      setError('');
      setAddress(currentUrl);
      setPageUrl(currentUrl);
      pageUrlRef.current = currentUrl;
      updateNavState();
      const isInPage = event.type === 'did-navigate-in-page';
      updateBrowserTab(scopeRef.current, id, tab => {
        const previousUrl = resolveBrowserTabUrl(tab);
        const previousFallback = previousUrl ? cleanTabFallbackTitle(previousUrl) : '';
        const hasRealTitle = !!tab.title && !isPlaceholderBrowserTabTitle(tab.title) && tab.title !== previousFallback;
        const titledForCurrent = lastTitledUrlRef.current === currentUrl;
        const keepTitle = hasRealTitle && (titledForCurrent || samePageWithoutHash(previousUrl, currentUrl) || isInPage);
        return {
          ...tab,
          url: currentUrl,
          title: keepTitle ? tab.title : cleanTabFallbackTitle(currentUrl),
        };
      });
      activityRef.current(id);
    };
    const titled = (event: Event) => {
      const rawTitle = (event as Event & { title?: string }).title
        || (typeof view.getTitle === 'function' ? view.getTitle() : '');
      const nextTitle = sanitizeBrowserTabTitle(rawTitle);
      if (!nextTitle) return;
      const titledUrl = (typeof view.getURL === 'function' ? view.getURL() : '') || pageUrlRef.current;
      if (titledUrl) lastTitledUrlRef.current = titledUrl;
      updateBrowserTab(scopeRef.current, id, tab => ({
        ...tab,
        title: nextTitle,
        ...(tab.url === undefined && titledUrl ? { url: titledUrl } : {}),
      }));
    };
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
      void window.clubhouse.panelBrowser.unregisterTab(scopeRef.current.agentId, id).catch(report);
    };
  }, [id, scope.agentId, valid]);
  const navigate = () => {
    const next = normalizeAddress(address), result = validateUrl(next, protocols);
    setError(result.error ?? '');
    if (result.valid) {
      const wasBlocked = blockedRef.current;
      blockedRef.current = false;
      setBlocked(false);
      setAddress(next);
      setUrl(next);
      setPageUrl(next);
      pageUrlRef.current = next;
      updateBrowserTab(scopeRef.current, id, tab => {
        const previousUrl = resolveBrowserTabUrl(tab);
        const keepTitle = samePageWithoutHash(previousUrl, next) && !!tab.title && !isPlaceholderBrowserTabTitle(tab.title);
        return {
          ...tab,
          url: next,
          title: keepTitle ? tab.title : cleanTabFallbackTitle(next),
        };
      });
      if (!wasBlocked && next === url && next !== pageUrl) {
        const view = guest.current as BrowserGuestElement | null;
        if (typeof view?.loadURL === 'function') {
          void Promise.resolve(view.loadURL(next)).catch(report);
        }
      }
    }
  };
  return <div hidden={!focused} className={`h-full flex-col text-xs ${focused ? 'flex' : 'hidden'}`}>
    <div className="flex flex-wrap min-h-[44px] items-center gap-1 px-2 py-1.5 border-b border-surface-0 bg-ctp-mantle">
      <button type="button" className={navButton} aria-label="Back" title="Back" disabled={!valid || !canGoBack} onClick={() => (guest.current as BrowserGuestElement | null)?.goBack?.()}><NavIcon name="back" /></button>
      <button type="button" className={navButton} aria-label="Forward" title="Forward" disabled={!valid || !canGoForward} onClick={() => (guest.current as BrowserGuestElement | null)?.goForward?.()}><NavIcon name="forward" /></button>
      <button type="button" className={navButton} aria-label="Reload" title="Reload" disabled={!valid} onClick={() => (guest.current as BrowserGuestElement | null)?.reload?.()}><NavIcon name="reload" /></button>
      <input aria-label="Address" placeholder="Address" className={addressField} value={address} onChange={event => setAddress(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') navigate(); }} />
      <button type="button" className={actionButton} title="Go to address" onClick={navigate}>Go</button>
      {state?.takenOver ? <><span className="px-1 text-ctp-subtext0">You took over</span><button type="button" className={actionButton} onClick={() => void window.clubhouse.panelBrowser.setTakeOver(scope.agentId, id, false).catch(report)}>Hand back</button></>
        : state?.driving && <><span className="px-1 text-ctp-subtext0">Agent driving</span><button type="button" className={actionButton} onClick={() => void window.clubhouse.panelBrowser.setTakeOver(scope.agentId, id, true).catch(report)}>Take over</button></>}
    </div>
    {error && <p role="alert" className="px-3 py-1.5 border-b border-surface-0 bg-ctp-mantle text-ctp-red">{error}</p>}
    {valid ? <webview ref={guest} src={url} partition="persist:plugin-browser" className="flex-1 w-full" {...({ nodeintegration: 'false', sandbox: 'true', contextIsolation: 'true', ...(browserUserAgent ? { useragent: browserUserAgent } : {}) } as unknown as WebViewHTMLAttributes<HTMLWebViewElement>)} /> : <div className="flex-1 min-h-0 flex items-center justify-center p-4"><EmptyState title="Enter an address to browse" description="Type it above and press Enter." /></div>}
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
  if (scope.hostId !== 'local') return <p className="p-4 text-sm text-ctp-subtext0">These browser tabs can’t be viewed from here. Open them on the agent’s computer.</p>;
  if (!panel.innerTabs.browser?.tabs.length) return <div className="h-full flex items-center justify-center p-4">
    <EmptyState title="No browser tabs open" description="Open a tab to preview a page."
      action={<button type="button" className={`${panelButton} text-xs`} onClick={() => useAgentPanelStore.getState().addTab(scope, 'browser')}>New browser tab</button>} />
  </div>;
  return <div className="h-full">{panel.innerTabs.browser.tabs.filter(tab => !allowedTabIds || allowedTabIds.includes(tab.id)).map(tab => <Page key={tab.id} scope={scope} id={tab.id} initialUrl={resolveBrowserTabUrl(tab)}
    focused={panel.innerTabs.browser?.activeTab === tab.id} state={states.find(state => state.tabId === tab.id)} activity={activity} />)}</div>;
}
