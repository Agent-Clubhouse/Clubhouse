import { DEFAULT_PANEL, cleanTabFallbackTitle, panelScopeKey, resolveBrowserTabUrl, useAgentPanelStore, type AgentPanelScope } from './agentPanelStore';

/** Shared entry point for terminal links and future pane_open callers. */
export function openPanelBrowser(scope: AgentPanelScope, url: string) {
  const store = useAgentPanelStore.getState();
  const panel = store.panels[panelScopeKey(scope)] ?? DEFAULT_PANEL;
  const previous = panel.innerTabs.browser;
  const existing = previous?.tabs.find(tab => resolveBrowserTabUrl(tab) === url);
  const id = existing?.id ?? crypto.randomUUID();
  const tabs = existing ? previous!.tabs : [...(previous?.tabs ?? []), { id, title: cleanTabFallbackTitle(url), url }];
  store.requestBrowserMount(scope, id);
  store.update(scope, { ...(panel.follow ? { open: true, surface: 'browser' as const } : {}),
    changed: { ...panel.changed, browser: !panel.follow },
    innerTabs: { ...panel.innerTabs, browser: { tabs: tabs.map(tab => tab.id === id ? { ...tab, url: tab.url ?? url, changed: !panel.follow } : tab),
      activeTab: panel.follow ? id : previous?.activeTab ?? id } } });
}
