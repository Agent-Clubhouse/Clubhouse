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
