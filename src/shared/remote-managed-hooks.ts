import { MANAGED_HOOK_CAPABILITIES, type ManagedHookRequest, type ManagedHookStatus, type ManagedHookReview } from './managed-hook-types';

export const HOOK_REMOTE_LIMITS = Object.freeze({ requestBytes: 4096, chunkBytes: 48 * 1024,
  replyBytes: 128 * 1024, reviewBytes: 40 * 1024 * 1024, totalBytes: 64 * 1024 * 1024, sessions: 8, ttlMs: 10 * 60 * 1000 });
export interface RemoteHookRequest {
  version: 1;
  action: 'status' | ManagedHookRequest['action'] | 'chunk';
  pluginId?: string; constituentKey?: string; reviewId?: string; expectedDigest?: string;
  inspectionId?: string; offset?: number; contentProof?: string;
}
export interface RemoteHookReply {
  version: 1;
  capabilities: typeof MANAGED_HOOK_CAPABILITIES;
  statuses?: ManagedHookStatus[];
  status?: ManagedHookStatus;
  inspection?: { id: string; size: number; sha256: string; expiresAt: number };
  chunk?: { offset: number; data: string; nextOffset: number; complete: boolean; contentProof?: string };
  error?: 'unsupported' | 'stale' | 'unavailable' | 'invalid';
}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const identifier = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(v)
  && !['__proto__', 'constructor', 'prototype'].includes(v);
const sha = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const closed = (v: Record<string, unknown>, keys: readonly string[]) => Object.keys(v).every(key => keys.includes(key));
export function isRemoteHookRequest(v: unknown): v is RemoteHookRequest {
  if (!object(v) || !closed(v, ['version', 'action', 'pluginId', 'constituentKey', 'reviewId', 'expectedDigest', 'inspectionId', 'offset', 'contentProof'])
    || v.version !== 1 || !['status', 'propose', 'review', 'approve', 'deny', 'revoke', 'cancel', 'chunk'].includes(String(v.action))) return false;
  if (v.action === 'status') return Object.keys(v).length === 2;
  if (!identifier(v.pluginId) || !identifier(v.constituentKey)) return false;
  if (v.action === 'propose') return Object.keys(v).length === 4;
  if (!identifier(v.reviewId) || !sha(v.expectedDigest)) return false;
  if (v.action === 'chunk') return identifier(v.inspectionId) && Number.isSafeInteger(v.offset) && Number(v.offset) >= 0
    && v.contentProof === undefined;
  if (v.action === 'approve') return identifier(v.inspectionId) && identifier(v.contentProof) && v.offset === undefined;
  return v.inspectionId === undefined && v.offset === undefined && v.contentProof === undefined;
}
export function isManagedHookRequest(v: unknown): v is ManagedHookRequest {
  return object(v) && closed(v, ['action', 'pluginId', 'constituentKey', 'reviewId', 'expectedDigest'])
    && isRemoteHookRequest({ version: 1, ...v, ...(v.action === 'approve' ? { inspectionId: 'local', contentProof: 'local' } : {}) });
}
export function isHookStatus(v: unknown): v is ManagedHookStatus {
  return object(v) && closed(v, ['pluginId', 'constituentKey', 'executionPlanDigest', 'state', 'registration', 'lastInvocation', 'capability', 'reason', 'reviewId', 'expiresAt'])
    && identifier(v.pluginId) && identifier(v.constituentKey) && object(v.executionPlanDigest)
    && closed(v.executionPlanDigest, ['version', 'algorithm', 'sha256']) && v.executionPlanDigest.version === 1 && v.executionPlanDigest.algorithm === 'sha256' && sha(v.executionPlanDigest.sha256)
    && ['unapproved', 'proposed', 'reviewed', 'approved', 'denied', 'revoked', 'retired', 'stale', 'expired'].includes(String(v.state))
    && ['not_registered', 'registered', 'retired'].includes(String(v.registration))
    && ['never', 'not_matched', 'queued', 'running', 'observed', 'denied', 'failed', 'timed_out', 'malformed', 'cancelled', 'cancellation_pending'].includes(String(v.lastInvocation))
    && ['unsupported', 'eligible'].includes(String(v.capability))
    && ['needs_you_exact_plan', 'provider_confinement_evidence_unavailable'].includes(String(v.reason))
    && (v.reviewId === null || identifier(v.reviewId)) && (v.expiresAt === null || Number.isSafeInteger(v.expiresAt));
}
export function isRemoteHookReply(v: unknown): v is RemoteHookReply {
  if (!object(v) || !closed(v, ['version', 'capabilities', 'statuses', 'status', 'inspection', 'chunk', 'error']) || v.version !== 1
    || JSON.stringify(v.capabilities) !== JSON.stringify(MANAGED_HOOK_CAPABILITIES)) return false;
  const branches = ['statuses', 'status', 'inspection', 'chunk', 'error'].filter(key => v[key] !== undefined);
  if (branches.length !== 1) return false;
  if (v.statuses !== undefined) return Array.isArray(v.statuses) && v.statuses.length <= 1000 && v.statuses.every(isHookStatus);
  if (v.status !== undefined) return isHookStatus(v.status);
  if (v.error !== undefined) return ['unsupported', 'stale', 'unavailable', 'invalid'].includes(String(v.error));
  if (v.inspection !== undefined) {
    const i = v.inspection;
    return object(i) && closed(i, ['id', 'size', 'sha256', 'expiresAt']) && identifier(i.id) && sha(i.sha256)
      && Number.isSafeInteger(i.size) && Number(i.size) > 0 && Number(i.size) <= HOOK_REMOTE_LIMITS.reviewBytes && Number.isSafeInteger(i.expiresAt);
  }
  const c = v.chunk;
  return object(c) && closed(c, ['offset', 'data', 'nextOffset', 'complete', 'contentProof']) && Number.isSafeInteger(c.offset) && Number(c.offset) >= 0
    && Number.isSafeInteger(c.nextOffset) && Number(c.nextOffset) >= Number(c.offset) && Number(c.nextOffset) <= HOOK_REMOTE_LIMITS.reviewBytes
    && typeof c.data === 'string' && c.data.length <= Math.ceil(HOOK_REMOTE_LIMITS.chunkBytes / 3) * 4 && /^[A-Za-z0-9+/]*={0,2}$/.test(c.data)
    && typeof c.complete === 'boolean' && (c.complete ? identifier(c.contentProof) : c.contentProof === undefined);
}

/** Complete content channel only. Content is inert and never accepted as host execution input. */
export function isHookReview(v: unknown): v is ManagedHookReview {
  if (!object(v) || !closed(v, ['status', 'event', 'cadence', 'matcher', 'projectedMatcher', 'nativeMapping', 'sourceContract', 'projectedInput', 'projectedOutput',
    'command', 'args', 'interpreter', 'timeoutSeconds', 'asynchronous', 'failure', 'cwd', 'envNames', 'writableBindings', 'restrictions', 'files'])
    || !isHookStatus(v.status) || !object(v.matcher) || !closed(v.matcher, ['language', 'dialect', 'pattern'])
    || !['all', 'exact', 'regex'].includes(String(v.matcher.language)) || !Array.isArray(v.files) || v.files.length > 1000) return false;
  if (v.projectedMatcher !== null && (!object(v.projectedMatcher) || !closed(v.projectedMatcher, ['language', 'dialect', 'pattern']) || !['all', 'exact', 'regex'].includes(String(v.projectedMatcher.language)))) return false;
  const safe = (value: unknown, max = 4096): value is string => typeof value === 'string' && value.length <= max;
  for (const key of ['event', 'cadence', 'sourceContract', 'projectedInput', 'projectedOutput', 'command', 'interpreter']) if (!safe(v[key])) return false;
  if (v.nativeMapping !== null && !safe(v.nativeMapping) || v.matcher.pattern !== undefined && !safe(v.matcher.pattern, 128)
    || v.matcher.dialect !== undefined && !safe(v.matcher.dialect, 128)) return false;
  for (const key of ['args', 'envNames', 'writableBindings', 'restrictions']) if (!Array.isArray(v[key]) || (v[key] as unknown[]).length > 128 || !(v[key] as unknown[]).every(item => safe(item))) return false;
  let bytes = 0;
  const paths = new Set<string>();
  for (const file of v.files) {
    if (!object(file) || !closed(file, ['path', 'encoding', 'content', 'sha256', 'executable']) || !safe(file.path, 1024)
      || file.path.startsWith('/') || /[\\:~]/.test(file.path) || file.path.split('/').some(p => !p || p === '.' || p === '..')
      || paths.has(file.path.toLowerCase()) || !['utf8', 'base64'].includes(String(file.encoding)) || !safe(file.content, 8 * 1024 * 1024)
      || !sha(file.sha256) || typeof file.executable !== 'boolean') return false;
    paths.add(file.path.toLowerCase()); bytes += file.content.length;
  }
  return bytes <= HOOK_REMOTE_LIMITS.reviewBytes && Number.isInteger(v.timeoutSeconds) && Number(v.timeoutSeconds) > 0 && Number(v.timeoutSeconds) <= 60
    && typeof v.asynchronous === 'boolean' && v.failure === 'deny' && ['bundle-root', 'worktree'].includes(String(v.cwd));
}
