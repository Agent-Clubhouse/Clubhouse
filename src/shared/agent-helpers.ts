import type { DurableAgentConfig } from './types';

/**
 * Helpers (#2224): a helper is a durable agent whose `parentAgentId` names
 * another durable agent. These pure functions are shared by main and renderer.
 */

/**
 * A value that can be a reasoning effort level. It reaches a CLI's arguments
 * (and a shell, with a command prefix), so anything else is never passed. Which
 * levels a model takes is the CLI's to say: see checkHelperEffort.
 */
export function isEffortValue(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value);
}

/** True when a durable agent has been disposed and must not spawn. */
export function isDisposedAgent(config: Pick<DurableAgentConfig, 'disposedAt'> | null | undefined): boolean {
  return !!config?.disposedAt;
}

/** A disposed helper cut down to what tells a list that it's gone. */
export function briefDisposedAgent(config: DurableAgentConfig): DurableAgentConfig {
  const { id, name, color, createdAt, disposedAt } = config;
  return { id, name, color, createdAt, disposedAt };
}

/**
 * The helper `ref` names: by id, else by case-insensitive name, live before
 * disposed. `'several'` when more than one live helper has that name.
 */
export function pickHelper<T extends { config: Pick<DurableAgentConfig, 'id' | 'name' | 'disposedAt'> }>(
  helpers: readonly T[],
  ref: string,
): T | 'several' | undefined {
  const byId = helpers.find((h) => h.config.id === ref);
  if (byId) return byId;
  const wanted = ref.trim().toLowerCase();
  const byName = helpers.filter((h) => h.config.name.toLowerCase() === wanted);
  const live = byName.filter((h) => !isDisposedAgent(h.config));
  if (live.length > 1) return 'several';
  return live[0] ?? (byName.length === 1 ? byName[0] : undefined);
}

/**
 * Why `childId` can't take `parentId` as its parent, or null when it can.
 * Rejects self-parenting, unknown agents and any link that would make the
 * child its own ancestor.
 */
export function parentLinkError(
  agents: ReadonlyArray<Pick<DurableAgentConfig, 'id' | 'parentAgentId'>>,
  childId: string,
  parentId: string,
): string | null {
  return parentLinkErrorIn(new Map(agents.map((a) => [a.id, a])), childId, parentId);
}

/** `parentLinkError` for a caller that checks many links and keeps one index of the agents. */
export function parentLinkErrorIn(
  byId: ReadonlyMap<string, Pick<DurableAgentConfig, 'id' | 'parentAgentId'>>,
  childId: string,
  parentId: string,
): string | null {
  if (childId === parentId) return 'An agent cannot be its own parent';
  if (!byId.has(childId)) return 'Agent not found';
  if (!byId.has(parentId)) return 'Parent agent not found';
  const seen = new Set<string>();
  let cursor: string | undefined = parentId;
  while (cursor) {
    if (cursor === childId) return 'That parent would create a cycle';
    // A cycle already on disk must not hang the walk.
    if (seen.has(cursor)) break;
    seen.add(cursor);
    cursor = byId.get(cursor)?.parentAgentId;
  }
  return null;
}
