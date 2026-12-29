import { trackSessionCapture } from './session-capture-barrier';
import type { DurableAgentConfig } from '../../shared/types';

// A wired wake owns queue preparation before spawnAgent and cleanup after it.
// The launcher's per-agent start guard alone can't cover those two intervals.
export const wiredWakes = new Set<string>();

/** Auto leaves the saved CLI pinned. Only reuse a pool model on its own CLI. */
export function pendingPoolModel(config: DurableAgentConfig): string | undefined {
  const move = config.providerMove;
  return move?.bootstrapPending && move.reason?.startsWith('auto_failover:')
    && move.previousProvider === move.targetProvider && move.targetProvider === config.orchestrator
    ? move.targetModel : undefined;
}

// If storage fails, a later app or wired wake in this process retries the write
// before reading the queue. Only keep IDs, never message text.
const unfinishedRemovals = new Map<string, readonly string[]>();

export async function retryQueueRemoval(agentId: string): Promise<void> {
  const ids = unfinishedRemovals.get(agentId);
  if (ids) await retireUncertainInput(agentId, ids);
}

/** Never replay a possibly accepted input. Leave the handoff pending for any unsent tail. */
export async function retireUncertainInput(agentId: string, ids: readonly string[]): Promise<void> {
  if (!ids.length) return;
  const removal = import('./provider-move-bootstrap').then(async ({ removePreservedQueueMessages }) => {
    await removePreservedQueueMessages(agentId, ids, { strict: true });
  });
  trackSessionCapture(agentId, removal);
  try {
    await removal;
    unfinishedRemovals.delete(agentId);
  } catch (cause) {
    unfinishedRemovals.set(agentId, ids);
    throw Object.assign(new Error('Delivery unknown. The saved queue could not be updated. Check the agent and fix the storage error before waking it again.'), {
      code: 'chat_input_outcome_unknown', preservedQueueRemovalFailed: true, cause,
    });
  }
}
