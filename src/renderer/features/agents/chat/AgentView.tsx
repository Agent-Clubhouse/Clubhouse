/**
 * Runtime-aware agent view for surfaces outside the main agent pane: the
 * popout window, canvas cards and plugins (`api.widgets.AgentView`). It shows
 * ChatView for an agent running in chat and its terminal otherwise
 * (docs/structured-chat-research.md §7, "Popout, canvas and plugin views").
 * Switching runtimes stays in the main pane.
 */

import { isRemoteAgentId, useRemoteProjectStore } from '../../../stores/remoteProjectStore';
import { useAgentStore } from '../../../stores/agentStore';
import { AgentTerminal } from '../AgentTerminal';
import { AgentRuntimePane } from './AgentRuntimePane';
import type { ChatViewContext } from './ChatView';

export interface AgentViewProps {
  agentId: string;
  focused?: boolean;
  zoneThemeId?: string;
  /** Where it's shown: canvas cards read a transcript tail and don't announce replies. Plugins get 'plugin'. */
  context?: ChatViewContext;
}

export function AgentView({ agentId, focused, zoneThemeId, context = 'plugin' }: AgentViewProps) {
  const localAgent = useAgentStore((s) => s.agents[agentId]);
  const remoteAgent = useRemoteProjectStore((s) => s.remoteAgents[agentId]);
  const agent = isRemoteAgentId(agentId) ? remoteAgent : localAgent;
  const terminal = <AgentTerminal agentId={agentId} focused={focused} zoneThemeId={zoneThemeId} />;
  if (!agent && isRemoteAgentId(agentId)) return <div role="status">Remote agent unavailable. Reconnect to its computer and try again.</div>;
  if (!agent) return terminal;
  return <AgentRuntimePane key={agentId} agent={agent} terminal={terminal} canSwitch={false} context={context} />;
}
