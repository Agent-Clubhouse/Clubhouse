/**
 * Dispatcher helper approval rows for the phone's agent state read (#5685).
 *
 * A Dispatcher helper isn't a project agent, so the phone has no row to show
 * its pending approvals on. Each running helper gets a row with a fixed label
 * (never its name) and, when it is waiting, its oldest queued request as a
 * permission_request event the phone answers through permission-response.
 */
import type { PendingPermissionInfo } from '../../shared/permission-types';
import { CHAT_CONTRACT_VERSION } from '../../shared/chat/events';
import { agentRegistry } from './agent-registry';
import { boundToolInput } from './annex-chat-bounds';
import { getDispatcherRoleAgent } from './dispatcher/dispatcher-service';
import { getDispatcherPath } from './dispatcher/dispatcher-paths';
import { listHelpersEverywhere } from './helper-index';
import { appLog } from './log-service';

export const DISPATCHER_HELPER_LABEL = 'Dispatcher helper';

/** Ids of the Dispatcher's running helpers, oldest first. An unreadable index lists none, so the rest of the read still answers. */
export async function runningDispatcherHelperIds(): Promise<string[]> {
  const controller = getDispatcherRoleAgent('work');
  if (!controller) return [];
  let entries: Awaited<ReturnType<typeof listHelpersEverywhere>>;
  try {
    entries = await listHelpersEverywhere(getDispatcherPath(), controller.agentId);
  } catch (err) {
    // telemetry-exempt: the phone re-reads agent state on its next event or reconnect.
    appLog('core:annex', 'warn', 'Dispatcher helper rows unavailable', { meta: { errno: (err as NodeJS.ErrnoException)?.code ?? 'unknown' } });
    return [];
  }
  return entries
    .filter((entry) => (entry.controllerHelper === true || entry.config.controllerHelper === true)
      && !entry.config.disposedAt && !!agentRegistry.get(entry.config.id))
    .map((entry) => entry.config.id);
}

/** The oldest queued request as the phone's ordinary permission_request event. */
export function oldestPermissionEvent(agentId: string, sessionId: string | null, pending: readonly PendingPermissionInfo[]) {
  const oldest = pending.filter((p) => p.agentId === agentId)
    .reduce<PendingPermissionInfo | null>((first, p) => (!first || p.createdAt < first.createdAt ? p : first), null);
  if (!oldest) return undefined;
  const { toolInput, toolInputTruncated } = boundToolInput(oldest.toolInput);
  return {
    v: CHAT_CONTRACT_VERSION, type: 'permission_request' as const, agentId, sessionId, seq: 0, ts: oldest.createdAt,
    data: {
      requestId: oldest.requestId,
      title: oldest.message || oldest.toolName,
      toolName: oldest.toolName,
      rawInput: { ...toolInput, ...(toolInputTruncated && { toolInputTruncated }) },
      options: [
        { optionId: 'allow', kind: 'allow_once' as const, label: 'Allow' },
        { optionId: 'deny', kind: 'reject_once' as const, label: 'Deny' },
      ],
      ...(oldest.reason && { reason: oldest.reason }),
    },
  };
}
