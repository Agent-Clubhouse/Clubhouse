import { trackSessionCapture } from './session-capture-barrier';
import type { DurableAgentConfig } from '../../shared/types';

// Wired wakes and Auto switches own queue preparation before spawnAgent and cleanup after it.
// The launcher's per-agent start guard alone can't cover those two intervals.
export const wakeClaims = new Set<string>();

/** Auto leaves the saved CLI pinned. Only reuse a pool model on its own CLI. */
export function pendingPoolModel(config: DurableAgentConfig): string | undefined {
  const move = config.providerMove;
  return move?.bootstrapPending && move.reason?.startsWith('auto_failover:')
    && move.previousProvider === move.targetProvider && move.targetProvider === config.orchestrator
    ? move.targetModel : undefined;
}

// If storage fails, a later app or wired wake in this process retries the write
// before reading the queue. Only keep IDs, never message text.
type InputOutcome = 'confirmed' | 'unknown';
const unfinishedRemovals = new Map<string, { ids: readonly string[]; outcome: InputOutcome }>();

export async function retryQueueRemoval(agentId: string): Promise<void> {
  const pending = unfinishedRemovals.get(agentId);
  if (pending) await retireQueueInput(agentId, pending.ids, pending.outcome);
}

/** Never replay a possibly accepted input. Leave the handoff pending for any unsent tail. */
export async function retireQueueInput(agentId: string, ids: readonly string[], outcome: InputOutcome): Promise<void> {
  if (!ids.length) return;
  const removal = import('./provider-move-bootstrap').then(async ({ removePreservedQueueMessages }) => {
    await removePreservedQueueMessages(agentId, ids, { strict: true });
  });
  trackSessionCapture(agentId, removal);
  try {
    await removal;
    unfinishedRemovals.delete(agentId);
  } catch (cause) {
    unfinishedRemovals.set(agentId, { ids, outcome });
    if (outcome === 'confirmed') throw new Error('Queued input was delivered but the saved queue could not be updated. Check storage before waking the agent again.');
    throw Object.assign(new Error('Delivery unknown. The saved queue could not be updated. Check the agent and fix the storage error before waking it again.'), {
      code: 'chat_input_outcome_unknown', preservedQueueRemovalFailed: true, cause,
    });
  }
}
