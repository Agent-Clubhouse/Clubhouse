import { useEffect } from 'react';
import { DEFAULT_PANEL, panelScopeKey, useAgentPanelStore, type AgentPanelScope, type AgentPanelState } from './agentPanelStore';
import { reportChromeActionFailed } from './telemetry';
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
 const publish = () => {
 if (active) void window.clubhouse.agentPanel.publish(scope.agentId, snapshot()).catch(report);
 };
 // Subscribe before draining so a command arriving during mount cannot be lost.
 // Serialize drains and sample the store at execution time, after earlier replies apply.
 const sync = () => {
 queue = queue.then(async () => {
 if (!active) return;
 const state = await window.clubhouse.agentPanel.sync(scope.agentId, snapshot());
 if (!active) return;
 if (state) {
 applying = true;
 useAgentPanelStore.getState().update(scope, state as Partial<AgentPanelState>);
 applying = false;
 }
 hydrating = false;
 publish();
 }).catch(report);
 };
 const stop = window.clubhouse.agentPanel.onCommand(command => {
 if (command.agentId === scope.agentId) sync();
 });
 const unsubscribe = useAgentPanelStore.subscribe((state, previous) => {
 if (!hydrating && !applying && state.panels[key] !== previous.panels[key]) publish();
 });
 sync();
 return () => { active = false; stop(); unsubscribe(); };
 }, [scope?.hostId, scope?.projectId, scope?.agentId]);
}
