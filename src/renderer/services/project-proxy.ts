/**
 * Project Proxy — Routes IPC calls for remote agents through the Annex client (#866).
 *
 * When an agent ID starts with `remote:`, IPC calls are routed through
 * the Annex client WebSocket instead of local PTY/agent handlers.
 * This is transparent to UI components.
 */
import { parseNamespacedId } from '../stores/remoteProjectStore';
import { useAnnexClientStore } from '../stores/annexClientStore';

/**
 * Resize an agent's PTY (local or remote).
 */
export function ptyResize(agentId: string, cols: number, rows: number): void {
  const parsed = parseNamespacedId(agentId);
  if (parsed) {
    useAnnexClientStore.getState().sendPtyResize(parsed.satelliteId, parsed.agentId, cols, rows);
  } else {
    window.clubhouse.pty.resize(agentId, cols, rows);
  }
}

/**
 * Check if an agent ID refers to a remote agent.
 */
export { isRemoteAgentId, parseNamespacedId } from '../stores/remoteProjectStore';
