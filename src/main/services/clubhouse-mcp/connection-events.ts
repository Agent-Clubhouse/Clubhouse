/**
 * Agent MCP connection events. The bridge server reports each completed
 * handshake here; consumers (group-project lifecycle) subscribe without
 * importing the server itself.
 */
import { listenerSet } from '../../util/listener-set';

export type AgentConnectedListener = (agentId: string) => void;

const listeners = listenerSet<Parameters<AgentConnectedListener>>();

/** Subscribe to completed agent MCP handshakes. Returns an unsubscribe function. */
export const onAgentMcpConnected = listeners.on;

/** Called by the bridge server when an agent finishes the MCP handshake. */
export function emitAgentMcpConnected(agentId: string): void {
  listeners.emit(agentId);
}
