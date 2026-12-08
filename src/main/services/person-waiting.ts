/**
 * Read-only projection of items outside a chat that are waiting on a person
 * right now: grant requests (held-message approvals among them) and permission
 * approvals mirrored for a phone or another computer.
 *
 * Nothing here can read, answer, or change a request, and no raw tool,
 * command, input, path, or request text is ever included.
 */
import * as os from 'os';
import { getSettings as getAnnexSettings } from './annex-settings';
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
      /**
       * Safe, person-set computer name to speak (stripped of any domain or
       * `.local` suffix), or undefined when no custom alias was set. Never
       * carries raw `os.hostname()`, FQDN, or the default `Clubhouse on <host>`.
       */
      readonly hostLabel?: string;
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

function stripDomainSuffix(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  // Strip `.local` unconditionally, and strip DNS-style domain suffixes on single-token hostnames.
  const withoutLocal = trimmed.replace(/\.local$/i, '');
  if (!withoutLocal.includes(' ')) {
    return withoutLocal.replace(/(\.[a-z0-9-]+)+$/i, '').trim();
  }
  return withoutLocal.trim();
}

function containsRawHostname(candidate: string, hostname: string, firstLabel: string): boolean {
  const lower = candidate.toLowerCase();
  const hostLower = hostname.toLowerCase();
  const labelLower = firstLabel.toLowerCase();
  if (hostLower && (lower === hostLower || lower.includes(hostLower))) return true;
  if (labelLower && (lower === labelLower || lower.includes(labelLower))) return true;
  if (hostLower && lower === `clubhouse on ${hostLower}`) return true;
  if (labelLower && lower === `clubhouse on ${labelLower}`) return true;
  return false;
}

/**
 * Return the person-set computer alias safe to speak to a voice provider, or
 * `undefined` when the machine is still on default settings.
 *
 * Default Annex settings set `alias = os.hostname()` and
 * `deviceName = "Clubhouse on <hostname>"`, which can expose the owner's name
 * or a corporate FQDN. Only a custom name that differs from every form of the
 * raw hostname (full, first label, FQDN, default deviceName) is ever returned,
 * with any `.local` or DNS domain suffix stripped.
 */
export function spokenHostAlias(options?: {
  alias?: string;
  deviceName?: string;
  hostname?: string;
}): string | undefined {
  const hostname = (options?.hostname ?? os.hostname()).trim();
  const firstLabel = stripDomainSuffix(hostname);

  let alias = options?.alias;
  let deviceName = options?.deviceName;
  if (alias === undefined && deviceName === undefined) {
    try {
      const settings = getAnnexSettings();
      alias = settings.alias;
      deviceName = settings.deviceName;
    } catch {
      // telemetry-exempt: unreadable settings fall back to neutral phrasing, never raw hostname.
      return undefined;
    }
  }

  for (const raw of [alias, deviceName]) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (containsRawHostname(trimmed, hostname, firstLabel)) continue;
    const stripped = stripDomainSuffix(trimmed);
    if (!stripped) continue;
    if (containsRawHostname(stripped, hostname, firstLabel)) continue;
    return stripped;
  }
  return undefined;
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

  for (const grant of listGrantRequests(now)) {
    const createdAt = Date.parse(grant.createdAt);
    const parsedExpires = Date.parse(grant.expiresAt);
    const expiresAt = Number.isFinite(parsedExpires) ? parsedExpires : null;
    if (expiresAt !== null && expiresAt <= now) continue;
    const isMine = mine.has(grant.agentId);
    if (isMine) mineCount++;
    else othersCount++;
    const rawId = typeof grant.requestId === 'string' ? grant.requestId.trim() : '';
    if (!rawId || !Number.isFinite(createdAt)) continue;
    items.push(Object.freeze({
      id: `grant:${rawId}`,
      host,
      scope: isMine ? 'dispatcher' : 'elsewhere',
      requester: 'Clubhouse',
      action: 'Review app request',
      createdAt,
      expiresAt,
      snapshotAt: now,
    }));
  }

  for (const perm of listPending()) {
    const createdAt = perm.createdAt;
    const expiresAt = Number.isFinite(perm.createdAt) && Number.isFinite(perm.timeoutMs)
      ? perm.createdAt + perm.timeoutMs
      : null;
    if (expiresAt !== null && expiresAt <= now) continue;
    const isMine = mine.has(perm.agentId);
    if (isMine) mineCount++;
    else othersCount++;
    const rawId = typeof perm.requestId === 'string' ? perm.requestId.trim() : '';
    if (!rawId || !Number.isFinite(createdAt)) continue;
    items.push(Object.freeze({
      id: `perm:${rawId}`,
      host,
      scope: isMine ? 'dispatcher' : 'elsewhere',
      requester: isMine ? 'Dispatcher' : 'Agent',
      action: 'Review permission',
      createdAt,
      expiresAt,
      snapshotAt: now,
    }));
  }

  return {
    mine: mineCount,
    others: othersCount,
    items: Object.freeze(items),
  };
}
