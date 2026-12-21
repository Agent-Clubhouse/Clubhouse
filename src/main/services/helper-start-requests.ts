/**
 * Helper starts waiting on the user (#2234). Under the control levels
 * "ask-before-start" and "ask-everything", start_helper records the start
 * here instead of creating anything. The user approves or declines it from
 * Needs you or the orchestrator's Helpers card; each request is used up
 * once, and only for the project main recorded it in.
 *
 * Kept in memory: requests are gone when the app quits, and each expires
 * after START_REQUEST_TTL_MS. An orchestrator has at most
 * MAX_PENDING_STARTS_PER_ORCHESTRATOR waiting at once, and asking again for
 * the same start reuses the waiting request.
 */

import * as path from 'path';
import { randomUUID, createHash } from 'crypto';
import type { HelperStartArgs, HelperStartRequest } from '../../shared/types';
import type { DisplayReceipt, DisplayValue } from './display-settings';
import { redactChangeText } from './read-only-display-text';
import { display } from './remote-details-presentation';
import { PendingRequestQueue } from './pending-request-queue';

export const START_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_PENDING_STARTS_PER_ORCHESTRATOR = 3;

/** What changed: a request was added, or requests were closed (answered, expired or dropped). */
export type StartRequestChange =
  | { kind: 'added'; request: HelperStartRequest }
  | { kind: 'closed'; requestIds: string[] };

type Listener = (change: StartRequestChange) => void;

// Maintained only by existing mutation paths. Display never materializes an
// index, scans unrelated requests, sweeps expiry, or touches timers/listeners.
const pending = new PendingRequestQueue<HelperStartRequest, StartRequestChange>({
  key: (request) => request.requestId,
  owner: (request) => ownerKey(request.projectPath, request.orchestratorId),
  expiry: {
    at: (request) => Date.parse(request.expiresAt),
    timer: { delay: () => START_REQUEST_TTL_MS + 1 },
    expired: (gone) => emit({ kind: 'closed', requestIds: gone.map((request) => request.requestId) }),
  },
});

function norm(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}
const ownerKey = (projectPath: string, orchestratorId: string) => JSON.stringify([norm(projectPath), orchestratorId]);

function emit(change: StartRequestChange): void {
  if (change.kind === 'closed' && change.requestIds.length === 0) return;
  pending.emit(change);
}

/** The fields that make two starts the same request. */
const ARG_KEYS: ReadonlyArray<keyof HelperStartArgs> = ['name', 'task', 'persona', 'cli', 'model', 'effort', 'difficulty', 'access', 'branchFrom', 'folder', 'project'];

function sameArgs(a: HelperStartArgs, b: HelperStartArgs): boolean {
  return ARG_KEYS.every((k) => (a[k] ?? null) === (b[k] ?? null));
}

/** Drop every expired request. */
function sweep(now: number): void {
  pending.expire(now);
}

export type RecordStartResult =
  | { ok: true; request: HelperStartRequest; reused: boolean }
  | { ok: false; reason: 'too_many'; waiting: number };

/**
 * Record a start the user has to approve. The same start from the same
 * orchestrator reuses its waiting request; a new one is refused while the
 * orchestrator already has MAX_PENDING_STARTS_PER_ORCHESTRATOR waiting.
 */
export function recordStartRequest(
  projectPath: string,
  orchestratorId: string,
  orchestratorName: string,
  args: HelperStartArgs,
  now = Date.now(),
  warning?: HelperStartRequest['warning'],
): RecordStartResult {
  sweep(now);
  const result = pending.record({
    mine: (r) => r.orchestratorId === orchestratorId && norm(r.projectPath) === norm(projectPath),
    duplicate: (r) => sameArgs(r.args, args),
    reuse: () => true,
    limit: MAX_PENDING_STARTS_PER_ORCHESTRATOR,
    create: () => ({
      requestId: `hstart_${randomUUID()}`,
      projectPath, orchestratorId, orchestratorName,
      args: { ...args },
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + START_REQUEST_TTL_MS).toISOString(),
      ...(warning && { warning }),
    }),
  });
  if (result.ok === false) return result;
  if (!result.reused) emit({ kind: 'added', request: result.entry });
  return { ok: true, request: result.entry, reused: result.reused };
}

/**
 * Use up a waiting request. Returns it once; null for an unknown or expired
 * id, or one recorded for another project (which stays waiting).
 */
export function takeStartRequest(projectPath: string, requestId: string, now = Date.now()): HelperStartRequest | null {
  sweep(now);
  const request = pending.get(requestId);
  if (!request || norm(request.projectPath) !== norm(projectPath)) return null;
  pending.take(requestId);
  emit({ kind: 'closed', requestIds: [requestId] });
  return request;
}

/** A waiting request in this project, without using it up; null for an unknown, expired or other-project id. */
export function peekStartRequest(projectPath: string, requestId: string, now = Date.now()): HelperStartRequest | null {
  sweep(now);
  const request = pending.get(requestId);
  return request && norm(request.projectPath) === norm(projectPath) ? request : null;
}

/** Every waiting request, oldest first. */
export function listStartRequests(now = Date.now()): HelperStartRequest[] {
  sweep(now);
  return [...pending.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

export type HelperRequestDisplayText = { state: 'ok'; text: string; truncated: boolean }
  | { state: 'withheld'; reason: 'safety' | 'read-limit' | 'unavailable' };
export interface HelperStartRequestDisplay {
  requestId: string;
  status: 'awaiting-approval';
  name: HelperRequestDisplayText;
  task: HelperRequestDisplayText;
  warning?: HelperRequestDisplayText;
  createdAt: string;
  expiresAt: string;
}
function safeRequestText(value: unknown, maximum: number): HelperRequestDisplayText {
  if (typeof value !== 'string') return { state: 'withheld', reason: 'unavailable' };
  if (value.length > 64 * 1024) return { state: 'withheld', reason: 'read-limit' };
  if (!value.trim()) return { state: 'withheld', reason: 'unavailable' };
  // Reuse the reviewed conservative policy before truncation. This is not a
  // general promise that arbitrary prompts can be classified as secret-free.
  const safe = redactChangeText(value);
  return safe === null ? { state: 'withheld', reason: 'safety' }
    : { state: 'ok', text: display(safe, maximum), truncated: safe.length > maximum };
}

/** At most three selected active requests. No sweeping getters or raw args. */
export function readStartRequestsForDisplay(projectPath: string, orchestratorId: string, options: { receipts?: DisplayReceipt[] } = {}): DisplayValue<HelperStartRequestDisplay[]> {
  if (typeof projectPath !== 'string' || projectPath.length > 4096 || typeof orchestratorId !== 'string' || !orchestratorId || orchestratorId.length > 240) return { state: 'unavailable', reason: 'invalid', inputs: [] };
  const owner = ownerKey(projectPath, orchestratorId);
  const read = (): { result: DisplayValue<HelperStartRequestDisplay[]>; stamp: string } => {
    const source = createHash('sha256');
    const stampText = (value: unknown) => typeof value === 'string' ? value.length <= 64 * 1024 ? value : { length: value.length, withheld: 'read-limit' } : { type: typeof value };
    const now = Date.now(), inputs = [{ field: 'Selected pending helper starts', source: 'host-cache' as const, observedAt: now }];
    const ids = pending.ownerKeys(owner);
    if ((ids?.size ?? 0) > MAX_PENDING_STARTS_PER_ORCHESTRATOR) return { result: { state: 'unavailable', reason: 'limit', inputs }, stamp: 'limit' };
    const value: HelperStartRequestDisplay[] = [];
    for (const id of ids ?? []) {
      const request = pending.get(id);
      if (!request || request.requestId !== id || pending.ownerOf(id) !== owner || request.orchestratorId !== orchestratorId
        || typeof request.projectPath !== 'string' || request.projectPath.length > 4096 || norm(request.projectPath) !== norm(projectPath)
        || !request.args || typeof request.args !== 'object' || Array.isArray(request.args)
        || typeof request.createdAt !== 'string' || request.createdAt.length > 64 || !Number.isFinite(Date.parse(request.createdAt))
        || typeof request.expiresAt !== 'string' || request.expiresAt.length > 64 || !Number.isFinite(Date.parse(request.expiresAt))
        || Date.parse(request.expiresAt) <= Date.parse(request.createdAt)) return { result: { state: 'unavailable', reason: 'changed', inputs }, stamp: 'changed' };
      if (Date.parse(request.expiresAt) <= now) continue;
      source.update(JSON.stringify([id, stampText(request.args.name), stampText(request.args.task), stampText(request.warning?.message)]));
      value.push({ requestId: id, status: 'awaiting-approval', name: safeRequestText(request.args.name, 240), task: safeRequestText(request.args.task, 2048), ...(request.warning !== undefined && { warning: safeRequestText(request.warning?.message, 1024) }), createdAt: request.createdAt, expiresAt: request.expiresAt });
    }
    value.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    return { result: { state: 'ok', value, inputs }, stamp: source.digest('hex') };
  };
  const observed = read(), result = observed.result;
  if (options.receipts) {
    const signature = JSON.stringify({ state: result.state, value: result.state === 'ok' ? result.value : undefined, stamp: observed.stamp });
    options.receipts.push({ current: () => {
      try {
        const next = read(), now = next.result;
        return JSON.stringify({ state: now.state, value: now.state === 'ok' ? now.value : undefined, stamp: next.stamp }) === signature;
      } catch {
        // telemetry-exempt: a failed display receipt read refuses stale evidence
        return false;
      }
    } });
  }
  return result;
}

/** The orchestrators with waiting requests, with their projects. */
export function orchestratorsWithRequests(): Array<{ projectPath: string; orchestratorId: string }> {
  const seen = new Map<string, { projectPath: string; orchestratorId: string }>();
  for (const r of pending.values()) seen.set(`${norm(r.projectPath)}\0${r.orchestratorId}`, { projectPath: r.projectPath, orchestratorId: r.orchestratorId });
  return [...seen.values()];
}

/** Drop an orchestrator's waiting requests (it stopped orchestrating, or was disposed or deleted). Returns their ids. */
export function dropStartRequestsFor(orchestratorId: string, projectPath?: string): string[] {
  const ids = [...pending.values()]
    .filter((r) => r.orchestratorId === orchestratorId && (projectPath === undefined || norm(r.projectPath) === norm(projectPath)))
    .map((r) => r.requestId);
  for (const id of ids) pending.remove(id);
  emit({ kind: 'closed', requestIds: ids });
  return ids;
}

/** Subscribe to added and closed requests. Returns the unsubscribe function. */
export function onStartRequestsChanged(listener: Listener): () => void {
  return pending.subscribe(listener);
}

export function _resetStartRequestsForTesting(options: { keepListeners?: boolean } = {}): void {
  pending.reset(options);
}
