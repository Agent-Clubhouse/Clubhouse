import { useEffect } from 'react';
import { applyPaneRequest, type PaneState } from '../../shared/agent-panel-mcp';
import { DEFAULT_PANEL, cleanTabFallbackTitle, panelScopeKey, resolveBrowserTabUrl, useAgentPanelStore, type AgentPanelScope, type AgentPanelState, type PanelTab } from './agentPanelStore';
import { reportChromeActionFailed } from './telemetry';
const lastAppliedSeq = new Map<string, number>();
export function resetPaneAppliedSequencesForTesting(): void { lastAppliedSeq.clear(); }
export function useAgentPanelMcpSync(scope: AgentPanelScope | null): void {
 useEffect(() => {
 if (!scope || scope.hostId !== 'local') return;
 const key = panelScopeKey(scope);
 let active = true;
 let applying = false;
 let hydrating = true;
 let queue: Promise<void> = Promise.resolve();
 const snapshot = () => {
 const state = useAgentPanelStore.getState().panels[key] ?? DEFAULT_PANEL;
 return { ...state, selection: state.selection ?? null };
 };
 const report = (error: unknown) => reportChromeActionFailed('chrome_state_save', error);
 const publish = () => window.clubhouse.agentPanel.publish(scope.agentId, snapshot(), lastAppliedSeq.get(scope.agentId) ?? 0);
 // Subscribe before reading. Unmounted readers neither apply nor acknowledge replies.
 // Applied sequences survive shell remounts so retries after a lost ack are idempotent.
 const sync = () => {
 queue = queue.then(async () => {
 if (!active) return;
 const commands = await window.clubhouse.agentPanel.sync(scope.agentId, snapshot());
 if (!active) return;
 let through = lastAppliedSeq.get(scope.agentId) ?? 0;
 let state: PaneState = snapshot();
 let changed = false;
 const browserTabs: string[] = [];
 for (const command of commands) {
 if (command.seq <= through) continue;
 const request = command.request;
 const previousBrowser = state.innerTabs.browser;
 const previousTab = previousBrowser?.activeTab;
 const matchingBefore = request?.surface === 'browser' && request.url
  ? previousBrowser?.tabs.find(tab => resolveBrowserTabUrl(tab as PanelTab) === request.url)
  : undefined;
 const next = applyPaneRequest(state, request);
 if (request?.surface === 'browser' && request.url) {
  const nextBrowser = next.innerTabs.browser;
  if (matchingBefore && previousBrowser && nextBrowser) {
   // applyPaneRequest matches existing tabs by tab.title === request.url, so once
   // page-title-updated sets a real title it would otherwise append a duplicate tab.
   const follow = state.follow && (matchingBefore as PanelTab).follow !== false;
   next.innerTabs = {
    ...next.innerTabs,
    browser: {
     tabs: previousBrowser.tabs.map(tab => tab.id === matchingBefore.id
      ? { ...tab, url: (tab as PanelTab).url ?? request.url, changed: !follow }
      : tab),
     activeTab: follow ? matchingBefore.id : previousBrowser.activeTab,
    },
   };
   next.backgroundOpen = !follow;
   next.surface = follow ? 'browser' : state.surface;
   next.changed = { ...next.changed, browser: !follow };
   browserTabs.push(matchingBefore.id);
  } else if (nextBrowser) {
   const created = nextBrowser.tabs.find(tab => tab.title === request.url && !(tab as PanelTab).url);
   if (created) {
    next.innerTabs = {
     ...next.innerTabs,
     browser: {
      ...nextBrowser,
      tabs: nextBrowser.tabs.map(tab => tab.id === created.id
       ? { ...tab, title: cleanTabFallbackTitle(request.url!), url: request.url }
       : tab),
     },
    };
    browserTabs.push(created.id);
   } else {
    const tabId = nextBrowser.tabs.find(tab => resolveBrowserTabUrl(tab as PanelTab) === request.url)?.id;
    if (tabId) browserTabs.push(tabId);
   }
  }
 } else if (request?.surface === 'browser') {
  const tabId = previousTab ?? 'browser';
  if (tabId) browserTabs.push(tabId);
 }
 // A background request should not mount the last plugin in a closed panel.
 if (!state.open && state.surface.startsWith('plugin:') && next.backgroundOpen) next.open = false;
 state = next;
 through = command.seq;
 changed = true;
 }
 if (changed) {
 applying = true;
 useAgentPanelStore.getState().update(scope, state as Partial<AgentPanelState>);
 applying = false;
 lastAppliedSeq.set(scope.agentId, through);
 for (const tabId of browserTabs) useAgentPanelStore.getState().requestBrowserMount(scope, tabId);
 }
 hydrating = false;
 await publish();
 }).catch(report);
 };
 const stop = window.clubhouse.agentPanel.onCommand(command => {
 if (command.agentId === scope.agentId) sync();
 });
 const unsubscribe = useAgentPanelStore.subscribe((state, previous) => {
 if (active && !hydrating && !applying && state.panels[key] !== previous.panels[key]) void publish().catch(report);
 });
 sync();
 return () => { active = false; stop(); unsubscribe(); };
 }, [scope?.hostId, scope?.projectId, scope?.agentId]);
}
