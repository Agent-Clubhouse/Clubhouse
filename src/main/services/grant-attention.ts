import type { GrantRequestChange } from './grant-requests';
import type { AgentAttentionPayload } from './clubhouse-mcp/tools/notify-tools';

/** Presentation only. Restores of the same request never create another alert. */
export function createGrantAttentionNotifier(send: (agentId: string, payload: AgentAttentionPayload) => void): (change: GrantRequestChange) => void {
  const seen = new Set<string>();
  return (change) => {
    if (change.kind !== 'added' || seen.has(change.request.requestId)) return;
    const request = change.request;
    seen.add(request.requestId);
    send(request.agentId, {
      requestId: request.requestId,
      title: `${request.agentName} needs you`,
      message: 'Open Needs you to review this approval request and choose an answer.',
    });
  };
}
