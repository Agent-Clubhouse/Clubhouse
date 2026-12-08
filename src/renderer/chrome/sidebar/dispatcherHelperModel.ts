import { parseNamespacedId } from '../../stores/remoteProjectStore';

/**
 * Pure machine-scoped identity and feed reconciliation for Dispatcher
 * controller helpers in the desktop sidebar (#5246).
 *
 * The normal helper-ownership feed (`dispatcher:helper-summaries`) and the
 * debug inspector feed (`dispatcher:inspect-helpers`) both read the local
 * controller's helper registry. Reconciling by `(machine, agentId)` ensures:
 * - each live helper renders once with a single activity authority;
 * - distinct local helpers that share a display name never collide;
 * - remote helpers on another machine (namespaced `remote||<sat>||<id>` or
 *   explicit `machineId`) remain independent even with the same display name
 *   or raw agentId;
 * - distinct debug-only helpers remain visible while disposed records stay hidden.
 */

export interface MachineScopedHelperRecord {
  agentId: string;
  machineId?: string | null;
}

export interface ReconciledDispatcherHelpers<
  TOwned extends MachineScopedHelperRecord,
  TDebug extends MachineScopedHelperRecord & { status: string; disposedAt?: string },
> {
  /** Deduplicated ownership helpers (single authority for live task activity). */
  ownedHelpers: TOwned[];
  /** Machine-scoped identity keys of every rendered ownership helper. */
  ownedKeys: ReadonlySet<string>;
  /** Live debug-only helpers whose machine-scoped identity is not already owned. */
  debugOnlyHelpers: TDebug[];
}

/**
 * Canonical machine-scoped identity key for a helper row: `(machine, agentId)`.
 * Never keyed on display name.
 */
export function dispatcherHelperIdentityKey(agentId: string, machineId?: string | null): string {
  const namespaced = parseNamespacedId(agentId);
  if (namespaced) {
    return `remote:${namespaced.satelliteId.toLowerCase()}:${namespaced.agentId}`;
  }
  const explicitMachine = machineId?.trim().toLowerCase();
  if (explicitMachine) {
    return `machine:${explicitMachine}:${agentId}`;
  }
  return `local:${agentId}`;
}

/** Deduplicate helper records by machine-scoped `(machine, agentId)` identity, preserving order. */
export function dedupeDispatcherHelpers<T extends MachineScopedHelperRecord>(
  helpers: readonly T[],
): { items: T[]; keys: Set<string> } {
  const keys = new Set<string>();
  const items: T[] = [];
  for (const helper of helpers) {
    const key = dispatcherHelperIdentityKey(helper.agentId, helper.machineId);
    if (keys.has(key)) continue;
    keys.add(key);
    items.push(helper);
  }
  return { items, keys };
}

/**
 * Reconcile ownership helpers against inspector helpers so each local helper
 * renders once in the ownership rail while distinct live debug-only helpers
 * remain visible under the debug controller.
 */
export function reconcileDispatcherSidebarHelpers<
  TOwned extends MachineScopedHelperRecord,
  TDebug extends MachineScopedHelperRecord & { status: string; disposedAt?: string },
>(
  ownershipHelpers: readonly TOwned[],
  debugHelpers: readonly TDebug[],
): ReconciledDispatcherHelpers<TOwned, TDebug> {
  const { items: ownedHelpers, keys: ownedKeys } = dedupeDispatcherHelpers(ownershipHelpers);
  const seenDebug = new Set<string>();
  const debugOnlyHelpers: TDebug[] = [];
  for (const helper of debugHelpers) {
    if (helper.disposedAt || helper.status === 'disposed') continue;
    const key = dispatcherHelperIdentityKey(helper.agentId, helper.machineId);
    if (ownedKeys.has(key) || seenDebug.has(key)) continue;
    seenDebug.add(key);
    debugOnlyHelpers.push(helper);
  }
  return { ownedHelpers, ownedKeys, debugOnlyHelpers };
}
