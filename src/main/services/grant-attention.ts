import { APP_UPDATE_OWNER_ID } from '../../shared/app-update';
import type { GrantRequest } from '../../shared/grant-requests';
import type { GrantRequestChange } from './grant-requests';
import type { AgentAttentionPayload } from './clubhouse-mcp/tools/notify-tools';

/** Names the host itself writes on requests no agent made. */
const APP_LABELS: ReadonlySet<string> = new Set(['Clubhouse', 'Project management']);

/** Presentation only. Restores of the same request never create another alert. */
export function createGrantAttentionNotifier(
  send: (agentId: string, payload: AgentAttentionPayload) => void,
  resolveName: (request: GrantRequest) => Promise<string | undefined>,
  computerName: (machine: string) => string | undefined,
): (change: GrantRequestChange) => Promise<void> {
  const requester = async (request: GrantRequest): Promise<string | undefined> => {
    // Another computer asked: never name the local agent it was placed on, or show the caller's address.
    const machine = request.remoteCaller?.machine ?? request.remoteCreateReview?.machine;
    if (machine !== undefined) {
      const label = computerName(machine)?.trim();
      return label ? `Another computer (${label})` : 'Another computer';
    }
    if (request.agentId === APP_UPDATE_OWNER_ID && APP_LABELS.has(request.agentName)) return request.agentName;
    return resolveName(request);
  };
  const seen = new Set<string>();
  return async (change) => {
    if (change.kind !== 'added' || seen.has(change.request.requestId)) return;
    const request = change.request;
    seen.add(request.requestId);
    let name: string | undefined;
    try { name = await requester(request); } catch {
      // telemetry-exempt: presentation lookup failure uses a neutral label, never an internal id.
    }
    send(request.agentId, {
      requestId: request.requestId,
      title: `${name?.trim() || 'Unknown agent'} needs you`,
      message: 'Open Needs you to review this approval request and choose an answer.',
    });
  };
}
