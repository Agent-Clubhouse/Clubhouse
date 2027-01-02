/**
 * Bonjour (mDNS) instances that never throw (#1921).
 *
 * `bonjour-service` throws from its send callback unless it's given an error
 * callback, and its multicast socket emits `error` with no listener when it
 * can't bind. Either reached `uncaughtException` after a Wi-Fi change, sleep or
 * a VPN coming up (`send EADDRNOTAVAIL 224.0.0.251:5353`). Every Annex Bonjour
 * instance is made here, with both handled and logged at warn.
 */
import Bonjour from 'bonjour-service';
import type { EventEmitter } from 'events';
import { appLog } from './log-service';
import { logFailure } from './log-failure';
import { annexStatusChanged } from './annex-status-signal';
import { errorText } from '../../shared/error-text';

export type MdnsRole = 'advertise' | 'discover';

export interface MdnsErrorInfo {
  /** The socket couldn't be bound, so this instance is dead and should be made again. */
  fatal: boolean;
  code: string;
}

/**
 * What this process has observed of each mDNS role, kept for status (HOST-07).
 * Clubhouse cannot see the OS Local Network or firewall prompt, so this only
 * records what the sockets reported; it is never proof that other computers can see us.
 */
interface RoleObservation { startedAt: number; stoppedAt?: number; upAt?: number; lastError?: { code: string; at: number; fatal: boolean } }
const observed = new Map<MdnsRole, RoleObservation>();
/** Error codes seen when the OS refuses local-network or multicast traffic. Other codes (no route, no network) have many causes. */
const OS_BLOCK_CODES = new Set(['EPERM', 'EACCES', 'EHOSTUNREACH']);

export type MdnsObservedState = 'unknown' | 'stopped' | 'error' | 'confirmed' | 'unconfirmed';
export interface MdnsObservation {
  state: MdnsObservedState;
  /** The newest socket error code, only while it still counts against the role. */
  errorCode?: string;
  errorAt?: number;
  /** The error code is one the OS uses when it refuses local-network traffic; a hint, not a finding. */
  possibleOsBlock: boolean;
}

/** The advertiser's publish was reported up by the mDNS stack. Says nothing about who can see it. */
export function markMdnsUp(role: MdnsRole, now = Date.now()): void {
  const entry = observed.get(role);
  if (!entry || entry.stoppedAt !== undefined) return;
  entry.upAt = now;
  annexStatusChanged();
}

/** The role's instance was shut down on purpose. Callers say so: wrapping `destroy` here would replace what they and their tests hold. */
export function markMdnsStopped(role: MdnsRole, now = Date.now()): void {
  const entry = observed.get(role);
  if (!entry || entry.stoppedAt !== undefined) return;
  entry.stoppedAt = now;
  annexStatusChanged();
}

/** Stops a browser, service or instance. One that is already gone may throw, which is only logged. */
export function stopMdnsPart(namespace: string, failed: string, stop: () => void): void {
  try { stop(); } catch (err) {
    // telemetry-exempt: a part that is already gone may throw; it is logged at debug and nothing else is needed.
    appLog(namespace, 'debug', failed, { meta: { error: errorText(err) } });
  }
}

/** What has been observed for `role`; `unknown` when nothing started in this run. */
export function observeMdns(role: MdnsRole, windowMs: number, now = Date.now()): MdnsObservation {
  const entry = observed.get(role);
  if (!entry) return { state: 'unknown', possibleOsBlock: false };
  const error = entry.lastError;
  const recent = !!error && error.at > now - windowMs && (entry.upAt === undefined || error.at >= entry.upAt);
  if (entry.stoppedAt !== undefined) return { state: 'stopped', possibleOsBlock: false };
  if (recent) {
    const code = /^[A-Z0-9_]{1,32}$/.test(error!.code) ? error!.code : 'UNKNOWN';
    return { state: 'error', errorCode: code, errorAt: error!.at, possibleOsBlock: OS_BLOCK_CODES.has(code) };
  }
  return { state: entry.upAt !== undefined ? 'confirmed' : 'unconfirmed', possibleOsBlock: false };
}

/** How often the same error from the same role is logged. */
const LOG_EVERY_MS = 60_000;
const lastLogged = new Map<string, number>();

function codeOf(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code ? code : 'unknown';
}

function logOnce(role: MdnsRole, err: unknown, fatal: boolean): void {
  const code = codeOf(err);
  const key = `${role}:${code}:${fatal}`;
  const now = Date.now();
  if ((lastLogged.get(key) ?? -Infinity) + LOG_EVERY_MS > now) return;
  lastLogged.set(key, now);
  logFailure('core:annex', fatal ? 'mDNS socket could not start' : 'mDNS send failed', err, { role, code });
}

/**
 * A Bonjour instance whose socket errors are logged instead of thrown.
 * `onError` hears each one; a `fatal` one means the instance should be replaced.
 */
export function createBonjour(role: MdnsRole, onError?: (info: MdnsErrorInfo) => void): InstanceType<typeof Bonjour> {
  const entry: RoleObservation = { startedAt: Date.now() };
  observed.set(role, entry);
  annexStatusChanged();
  const report = (err: unknown, fatal: boolean): void => {
    entry.lastError = { code: codeOf(err), at: Date.now(), fatal };
    annexStatusChanged();
    logOnce(role, err, fatal);
    try { onError?.({ fatal, code: codeOf(err) }); } catch { /* telemetry-exempt: a failing handler must not throw out of a socket callback */ }
  };
  const bonjour = new Bonjour({}, (err: unknown) => report(err, false));
  // The multicast socket inside: `error` when it can't bind (with no listener, a throw),
  // `warning` for send and socket errors it recovers from.
  const mdns = (bonjour as unknown as { server?: { mdns?: EventEmitter } }).server?.mdns;
  mdns?.on('error', (err: unknown) => report(err, true));
  mdns?.on('warning', (err: unknown) => report(err, false));
  return bonjour;
}

/** Test helper: forget which errors were logged. */
export function resetMdnsLogForTests(): void {
  lastLogged.clear();
  observed.clear();
}
