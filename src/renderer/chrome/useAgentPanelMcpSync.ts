import { useEffect } from 'react';
import { applyPaneRequest, resolveBrowserTabUrl, type PaneState } from '../../shared/agent-panel-mcp';
import { DEFAULT_PANEL, panelScopeKey, useAgentPanelStore, type AgentPanelScope, type AgentPanelState } from './agentPanelStore';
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
 const previousTab = state.innerTabs.browser?.activeTab;
 const next = applyPaneRequest(state, request);
 // A background request should not mount the last plugin in a closed panel.
 if (!state.open && state.surface.startsWith('plugin:') && next.backgroundOpen) next.open = false;
 state = next;
 if (request?.surface === 'browser') {
 // Mirrors the tab openPane targets: the URL's tab, else the one already active.
 const tabId = request.url ? state.innerTabs.browser?.tabs.find(tab => resolveBrowserTabUrl(tab) === request.url)?.id : previousTab ?? 'browser';
 if (tabId) browserTabs.push(tabId);
 }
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
