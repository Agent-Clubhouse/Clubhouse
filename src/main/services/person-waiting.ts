/**
 * Read-only projection of items outside a chat that are waiting on a person
 * right now: grant requests (held-message approvals among them) and permission
 * approvals mirrored for a phone or another computer.
 *
 * Nothing here can read, answer, or change a request, and no raw tool,
 * command, input, path, or request text is ever included.
 */
import * as os from 'os';
import { listGrantRequests } from './grant-requests';
import { listPending } from './annex-permission-queue';

/**
 * Safe, read-only metadata for one pending item waiting on the person (#5270).
 *
 * All timestamp fields (`createdAt`, `expiresAt`, `snapshotAt`) are UTC epoch
 * milliseconds. Authoritative identity is `(host, id)` together.
 * `id` is source-qualified and opaque — it must never be spoken.
 */
export interface PersonWaitingItem {
  readonly id: string;
  readonly host: string;
  readonly scope: 'dispatcher' | 'elsewhere';
  readonly requester: 'Clubhouse' | 'Dispatcher' | 'Agent';
  readonly action: 'Review app request' | 'Review permission';
  /** UTC epoch milliseconds when the request was created. */
  readonly createdAt: number;
  /** UTC epoch milliseconds when the request expires, or null if none. */
  readonly expiresAt: number | null;
  /** UTC epoch milliseconds when this host snapshot was read. */
  readonly snapshotAt: number;
}

/**
 * Port-level snapshot envelope for waiting items (#5270).
 *
 * Per-item `snapshotAt` cannot prove that an empty `items: []` is fresh, so
 * callers receive an explicit status plus a local receipt/monotonic `capturedAt`
 * timestamp in milliseconds (avoiding remote wall-clock skew).
 */
export type PersonWaitingSnapshot =
  | {
      readonly status: 'fresh';
      /** Local monotonic/receipt timestamp in milliseconds. */
      readonly capturedAt: number;
      readonly items: readonly PersonWaitingItem[];
    }
  | { readonly status: 'unknown' };

export interface PersonWaitingCount {
  /** Asked by one of the given agents. */
  mine: number;
  /** Asked by any other agent. */
  others: number;
  /** Additive read-only projection of live, non-expired waiting items (#5270). */
  readonly items?: readonly PersonWaitingItem[];
}

export interface PersonWaitingOptions {
  /** UTC epoch milliseconds for live-read expiry filtering (default Date.now()). */
  now?: number;
  /** Authoritative host id override (default os.hostname()). */
  host?: string;
}

function localHostId(override?: string): string {
  const trimmed = override?.trim();
  if (trimmed) return trimmed;
  const host = os.hostname().trim();
  return host || 'this-computer';
}

export function personWaitingCount(
  agentIds: readonly string[],
  options?: PersonWaitingOptions,
): PersonWaitingCount {
  const now = options?.now ?? Date.now();
  const host = localHostId(options?.host);
  const mine = new Set(agentIds);
  let mineCount = 0;
  let othersCount = 0;
  const items: PersonWaitingItem[] = [];

  const add = (
    kind: 'grant' | 'perm',
    { agentId, requestId }: { agentId: string; requestId: string },
    createdAt: number,
    expiresAt: number | null,
  ): void => {
    if (expiresAt !== null && expiresAt <= now) return;
    const isMine = mine.has(agentId);
    if (isMine) mineCount++;
    else othersCount++;
    const rawId = typeof requestId === 'string' ? requestId.trim() : '';
    if (!rawId || !Number.isFinite(createdAt)) return;
    items.push(Object.freeze({
      id: `${kind}:${rawId}`,
      host,
      scope: isMine ? 'dispatcher' : 'elsewhere',
      requester: kind === 'grant' ? 'Clubhouse' : isMine ? 'Dispatcher' : 'Agent',
      action: kind === 'grant' ? 'Review app request' : 'Review permission',
      createdAt,
      expiresAt,
      snapshotAt: now,
    }));
  };

  for (const grant of listGrantRequests(now)) {
    const expiresAt = Date.parse(grant.expiresAt);
    add('grant', grant, Date.parse(grant.createdAt), Number.isFinite(expiresAt) ? expiresAt : null);
  }
  for (const perm of listPending()) {
    const { createdAt, timeoutMs } = perm;
    add('perm', perm, createdAt, Number.isFinite(createdAt) && Number.isFinite(timeoutMs) ? createdAt + timeoutMs : null);
  }

  return {
    mine: mineCount,
    others: othersCount,
    items: Object.freeze(items),
  };
}
