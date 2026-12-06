/**
 * Lightweight in-process tracker of active Scribe pass helper agent IDs (#4755).
 *
 * Leaf module with zero imports so event collection, Actions wake triggers, and
 * ScribeRuntime can exclude all Scribe pass helpers immediately upon spawn
 * (before async agents.json diffs complete) without circular dependencies.
 */

const activeScribePassHelpers = new Set<string>();

export function markScribePassHelper(agentId: string): void {
  if (agentId) activeScribePassHelpers.add(agentId);
}

export function unmarkScribePassHelper(agentId: string): void {
  if (agentId) activeScribePassHelpers.delete(agentId);
}

export function isTrackedScribePassHelper(agentId: string | undefined | null): boolean {
  return !!agentId && activeScribePassHelpers.has(agentId);
}

export function _clearTrackedScribePassHelpersForTesting(): void {
  activeScribePassHelpers.clear();
}
