import { isRecord } from './records';
/**
 * The review, single submit and GET-only recovery contract shared by the native-picker
 * alternatives (HOST-15): agent icons and folder settings. A controller reads a view that
 * carries a revision, asks the host to review one change against that revision, submits
 * the returned admission exactly once, and recovers a lost reply only with a GET.
 *
 * Nothing here names a controller path. The controller chooses bytes or types a host path;
 * the host validates and decides.
 */
export interface HostOperationAdmission<Summary> { operation: string; admission: string; summary: Summary }
export interface HostOperationReceipt<Subject, Result = never> {
  operation: string;
  subject: Subject;
  state: 'pending' | 'settled';
  /** True: the host applied it. False: the host refused before any effect. Null: the host cannot say. */
  applied: boolean | null;
  error?: string;
  /** Optional feature result, retained on the original receipt for GET-only recovery. */
  result?: Result;
}
/** `records` is the host-wide cap on admissions and retained receipts; `perOwner` is what one owner may hold of it, so one paired person cannot fill it. */
export const HOST_OPERATION_LIMITS = { records: 64, perOwner: 8, admissionMs: 300_000, receiptMs: 900_000, responseBytes: 64 * 1024 } as const;

export const isRevision = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
export const isOperationId = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9-]{36}$/.test(v);

/** A submit body: the operation and its token, nothing else. */
export function isHostOperationCommit(v: unknown): v is { operation: string; admission: string } {
  return isRecord(v) && Object.keys(v).every(k => k === 'operation' || k === 'admission')
    && isOperationId(v.operation) && isRevision(v.admission);
}
export function isHostOperationAdmission<Summary>(v: unknown, summary: (s: unknown) => s is Summary): v is HostOperationAdmission<Summary> {
  return isRecord(v) && Object.keys(v).every(k => ['operation', 'admission', 'summary'].includes(k))
    && isOperationId(v.operation) && isRevision(v.admission) && summary(v.summary);
}
/** `prefix` bounds the error family, so one feature's code can never read as another's. */
export function isHostOperationReceipt<Subject, Result = never>(
  v: unknown, operation: string, prefix: string, subject: (s: unknown) => s is Subject, result?: (r: unknown) => r is Result,
): v is HostOperationReceipt<Subject, Result> {
  return isRecord(v) && Object.keys(v).every(k => ['operation', 'subject', 'state', 'applied', 'error', 'result'].includes(k))
    && v.operation === operation && subject(v.subject) && (v.state === 'pending' || v.state === 'settled')
    && (v.applied === null || typeof v.applied === 'boolean')
    && (!('result' in v) || !!result && result(v.result))
    && (v.state !== 'pending' || v.applied === null && v.error === undefined && v.result === undefined)
    && (v.error === undefined || typeof v.error === 'string' && v.error.startsWith(`${prefix}_`) && /^[a-z_]{1,100}$/.test(v.error));
}

/** A route template as an exact pattern: each `{placeholder}` is one whole path segment. */
const routePattern = (template: string): RegExp => new RegExp(`^${template.split('/')
  .map(segment => segment.startsWith('{') ? '([^/?]+)' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('/')}$`);

export type HostOperationAction = 'view' | 'review' | 'submit' | 'status';

/** The routes of a reviewed host operation: each view, the review of a change to it, then the one submit and its receipt. */
export function hostOperationRoutes(kind: string, views: string[]): Array<{ method: string; pattern: RegExp; action: HostOperationAction }> {
  return [
    ...views.flatMap(view => [
      { method: 'GET', pattern: routePattern(view), action: 'view' as const },
      { method: 'POST', pattern: routePattern(`${view}/reviews`), action: 'review' as const },
    ]),
    { method: 'POST', pattern: routePattern(`/api/v1/${kind}/operations`), action: 'submit' },
    { method: 'GET', pattern: routePattern(`/api/v1/${kind}/operations/{operation}`), action: 'status' },
  ];
}
