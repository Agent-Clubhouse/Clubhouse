import type { GrantRequest } from '../../shared/grant-requests';
import type { GrantRequestChange } from './grant-requests';
import type { AgentAttentionPayload } from './clubhouse-mcp/tools/notify-tools';

/** Presentation only. Restores of the same request never create another alert. */
export function createGrantAttentionNotifier(
  send: (agentId: string, payload: AgentAttentionPayload) => void,
  resolveName: (request: GrantRequest) => Promise<string | undefined>,
): (change: GrantRequestChange) => Promise<void> {
  const seen = new Set<string>();
  return async (change) => {
    if (change.kind !== 'added' || seen.has(change.request.requestId)) return;
    const request = change.request;
    seen.add(request.requestId);
    let name: string | undefined;
    try { name = await resolveName(request); } catch {
      // telemetry-exempt: presentation lookup failure uses a neutral label, never an internal id.
    }
    send(request.agentId, {
      requestId: request.requestId,
      title: `${name?.trim() || 'Unknown agent'} needs you`,
      message: 'Open Needs you to review this approval request and choose an answer.',
    });
  };
}
