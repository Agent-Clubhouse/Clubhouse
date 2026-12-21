import { useEffect } from 'react';
import { DEFAULT_PANEL, panelScopeKey, useAgentPanelStore, type AgentPanelScope, type AgentPanelState } from './agentPanelStore';
import { reportChromeActionFailed } from './telemetry';
export function useAgentPanelMcpSync(scope: AgentPanelScope | null): void {
 useEffect(() => {
 if (!scope || scope.hostId !== 'local') return;
 const key = panelScopeKey(scope);
 const publish = () => {
 const state = useAgentPanelStore.getState().panels[key] ?? DEFAULT_PANEL;
 void window.clubhouse.agentPanel.publish(scope.agentId, { ...state, selection: state.selection ?? null })
 .catch(error => reportChromeActionFailed('chrome_state_save', error));
 };
 const stop = window.clubhouse.agentPanel.onCommand(command => {
 if (command.agentId === scope.agentId) useAgentPanelStore.getState().update(scope, command.state as Partial<AgentPanelState>);
 });
 publish();
 const unsubscribe = useAgentPanelStore.subscribe((state, previous) => {
 if (state.panels[key] !== previous.panels[key]) publish();
 });
 return () => { stop(); unsubscribe(); };
 }, [scope?.hostId, scope?.projectId, scope?.agentId]);
}
