import { MANAGED_HOOK_CAPABILITIES, MANAGED_HOOK_EVENTS, type ManagedHookRequest, type ManagedHookStatus, type ManagedHookReview, type ManagedHookFinalPlan } from './managed-hook-types';

export const HOOK_REMOTE_LIMITS = Object.freeze({ requestBytes: 4096, chunkBytes: 48 * 1024,
  replyBytes: 128 * 1024, reviewBytes: 40 * 1024 * 1024, totalBytes: 64 * 1024 * 1024, sessions: 8, ttlMs: 10 * 60 * 1000 });
export const MANAGED_HOOK_REMOTE_CAPABILITIES = Object.freeze({ ...MANAGED_HOOK_CAPABILITIES,
  path: '/api/v1/projects/{projectId}/agents/{agentId}/managed-hooks', chunkBytes: HOOK_REMOTE_LIMITS.chunkBytes,
  completeContentRequired: true, unsupportedProductionTuples: true });
export interface RemoteHookRequest {
  version: 1;
  action: 'status' | ManagedHookRequest['action'] | 'chunk';
  pluginId?: string; constituentKey?: string; reviewId?: string; expectedDigest?: string;
  inspectionId?: string; offset?: number; contentProof?: string;
}
export interface RemoteHookReply {
  version: 1;
  capabilities: typeof MANAGED_HOOK_REMOTE_CAPABILITIES;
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
    || JSON.stringify(v.capabilities) !== JSON.stringify(MANAGED_HOOK_REMOTE_CAPABILITIES)) return false;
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
  if (!object(v) || !closed(v, ['finalPlan', 'status', 'event', 'cadence', 'matcher', 'projectedMatcher', 'nativeMapping', 'sourceContract', 'projectedInput', 'projectedOutput',
    'command', 'args', 'interpreter', 'timeoutSeconds', 'asynchronous', 'failure', 'cwd', 'envNames', 'writableBindings', 'restrictions', 'files'])
    || !isHookStatus(v.status) || !isHookFinalPlan(v.finalPlan)
    || v.finalPlan.digestContext.proposed.sha256 !== v.status.executionPlanDigest.sha256 || !object(v.matcher) || !closed(v.matcher, ['language', 'dialect', 'pattern'])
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
  return bytes <= HOOK_REMOTE_LIMITS.reviewBytes && new TextEncoder().encode(JSON.stringify(v)).length <= HOOK_REMOTE_LIMITS.reviewBytes && Number.isInteger(v.timeoutSeconds) && Number(v.timeoutSeconds) > 0 && Number(v.timeoutSeconds) <= 60
    && typeof v.asynchronous === 'boolean' && v.failure === 'deny' && ['bundle-root', 'worktree'].includes(String(v.cwd));
}

const reviewText = (v: unknown, max = 128): v is string => typeof v === 'string' && v.length > 0 && v.length <= max
  && !Array.from(v).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
  && !/(?:^|[ "'=])(?:[A-Za-z]:[\\/]|\\\\|\/(?!\/)|~[\\/])/.test(v);
const oneOf = (v: unknown, choices: readonly string[]) => typeof v === 'string' && choices.includes(v);
const integer = (v: unknown, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(v) && Number(v) >= 0 && Number(v) <= max;
const digest = (v: unknown) => object(v) && closed(v, ['version', 'algorithm', 'sha256']) && v.version === 1 && v.algorithm === 'sha256' && sha(v.sha256);
const reviewList = (v: unknown, max: number, check: (item: unknown) => boolean): v is unknown[] => Array.isArray(v) && v.length <= max && v.every(check);
const planItemId = (v: unknown) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,256}$/.test(v) && !['__proto__', 'constructor', 'prototype'].includes(v);
const environmentNames = (v: unknown) => reviewList(v, 128, name => typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name));
const names = (v: unknown, max = 1000) => reviewList(v, max, identifier);
function member(v: unknown): v is string {
  return reviewText(v, 1024) && v === v.normalize('NFC') && !v.startsWith('/') && !/[\\:~]/.test(v)
    && v.split('/').length <= 16 && v.split('/').every(part => !!part && part !== '.' && part !== '..' && !part.endsWith('.') && !part.endsWith(' ')
      && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part));
}
function reviewFile(v: unknown): boolean {
  return object(v) && closed(v, ['path', 'sha256', 'bytes', 'executable', 'mode']) && member(v.path) && sha(v.sha256)
    && integer(v.bytes, 5 * 1024 * 1024) && typeof v.executable === 'boolean' && v.mode === (v.executable ? '0500' : '0400');
}
function reviewMatcher(v: unknown): boolean {
  return object(v) && closed(v, ['language', 'dialect', 'pattern']) && oneOf(v.language, ['all', 'exact', 'regex'])
    && (v.dialect === undefined || reviewText(v.dialect)) && (v.pattern === undefined || reviewText(v.pattern, 1024))
    && (v.language === 'all' || typeof v.pattern === 'string');
}
function repositoryUrl(v: unknown): boolean {
  if (v === null) return true;
  if (!reviewText(v, 2048)) return false;
  try { const url = new URL(v); return url.protocol === 'https:' && !!url.hostname && !url.username && !url.password && !url.search && !url.hash; }
  catch { // telemetry-exempt: malformed public provenance is refused without echoing its content
    return false;
  }
}
/** Closed complete content DTO. Host binding records, secret handles and local paths have no wire field. */
export function isHookFinalPlan(v: unknown): v is ManagedHookFinalPlan {
  if (!object(v) || !closed(v, ['version', 'target', 'digestContext', 'provenance', 'selections', 'plugins', 'projection', 'protectedComposition', 'nativeIsolation'])
    || v.version !== 1 || !object(v.target) || !closed(v.target, ['provider', 'runtime', 'platform', 'adapterVersion'])
    || !identifier(v.target.provider) || !identifier(v.target.runtime) || !identifier(v.target.platform) || !integer(v.target.adapterVersion) || Number(v.target.adapterVersion) < 1
    || !object(v.digestContext) || !closed(v.digestContext, ['previous', 'proposed']) || !digest(v.digestContext.proposed)
    || v.digestContext.previous !== null && !digest(v.digestContext.previous)) return false;
  if (!reviewList(v.provenance, 200, p => object(p) && closed(p, ['pluginId', 'format', 'importerVersion', 'manifestSha256', 'sourceSnapshotSha256', 'repositoryUrl', 'commit'])
    && identifier(p.pluginId) && oneOf(p.format, ['claude-code', 'antigravity', 'clubhouse']) && integer(p.importerVersion) && Number(p.importerVersion) > 0
    && sha(p.manifestSha256) && sha(p.sourceSnapshotSha256) && repositoryUrl(p.repositoryUrl) && (p.commit === null || identifier(p.commit)))
    || !reviewList(v.selections, 200, s => object(s) && closed(s, ['id', 'enabled', 'excludedConstituents']) && identifier(s.id) && typeof s.enabled === 'boolean' && names(s.excludedConstituents))
    || !reviewList(v.plugins, 200, p => object(p) && closed(p, ['id', 'revision', 'scope', 'integrity', 'constituents', 'inventory'])
      && identifier(p.id) && (p.revision === null || integer(p.revision) && Number(p.revision) > 0) && (p.scope === null || oneOf(p.scope, ['app', 'project']))
      && oneOf(p.integrity, ['verified', 'missing', 'corrupt']) && (p.integrity !== 'verified' || p.revision !== null && p.scope !== null)
      && reviewList(p.constituents, 1000, c => object(c) && closed(c, ['key', 'kind', 'assetId', 'revision', 'sha256']) && identifier(c.key)
        && oneOf(c.kind, ['skill', 'rule', 'mcp', 'hook']) && identifier(c.assetId) && integer(c.revision) && Number(c.revision) > 0 && sha(c.sha256))
      && reviewList(p.inventory, 1000, reviewFile))) return false;
  const selections = v.selections, plugins = v.plugins;
  if (selections.length !== plugins.length || !selections.every((s, index) => { const plugin = plugins[index]; return object(s) && object(plugin) && s.id === plugin.id; })) return false;
  const projection = v.projection;
  if (!object(projection) || !closed(projection, ['instructions', 'skills', 'mcps', 'handlerOrder', 'blocked', 'reasonCodes'])
    || typeof projection.blocked !== 'boolean' || !names(projection.reasonCodes, 200000) || !object(projection.instructions)
    || !closed(projection.instructions, ['destination', 'bytes', 'sha256', 'order']) || !member(projection.instructions.destination)
    || !integer(projection.instructions.bytes) || !sha(projection.instructions.sha256)
    || !reviewList(projection.instructions.order, 200000, b => object(b) && closed(b, ['id', 'revision', 'bytes', 'sha256'])
      && planItemId(b.id) && integer(b.revision) && Number(b.revision) > 0 && integer(b.bytes) && sha(b.sha256))
    || !reviewList(projection.skills, 200000, s => object(s) && closed(s, ['id', 'revision', 'destination', 'files']) && planItemId(s.id)
      && integer(s.revision) && Number(s.revision) > 0 && member(s.destination) && reviewList(s.files, 1000, reviewFile))
    || !reviewList(projection.mcps, 200000, m => object(m) && closed(m, ['id', 'revision', 'origin', 'serverKey', 'transport', 'definitionSha256', 'envNames', 'selected', 'excluded', 'route'])
      && planItemId(m.id) && integer(m.revision) && Number(m.revision) > 0 && oneOf(m.origin, ['standalone', 'bundled']) && identifier(m.serverKey)
      && oneOf(m.transport, ['stdio', 'http', 'sse']) && sha(m.definitionSha256) && environmentNames(m.envNames) && typeof m.selected === 'boolean' && typeof m.excluded === 'boolean'
      && m.route === (m.origin === 'bundled' ? 'installation_route_disabled' : 'ordinary'))
    || !reviewList(projection.handlerOrder, 200000, h => object(h) && closed(h, ['pluginId', 'constituentKey', 'event', 'nativeMapping', 'sourceContract', 'commandSha256', 'argsSha256', 'contractSha256', 'matcher', 'timeoutSeconds', 'asynchronous', 'cwd', 'envNames', 'selected', 'excluded'])
      && identifier(h.pluginId) && identifier(h.constituentKey) && oneOf(h.event, [...MANAGED_HOOK_EVENTS, 'unknown']) && (h.nativeMapping === null || identifier(h.nativeMapping))
      && oneOf(h.sourceContract, ['claude-code', 'antigravity', 'clubhouse', 'copilot', 'codex']) && sha(h.commandSha256) && sha(h.argsSha256) && sha(h.contractSha256)
      && reviewMatcher(h.matcher) && integer(h.timeoutSeconds, 60) && Number(h.timeoutSeconds) > 0 && typeof h.asynchronous === 'boolean' && oneOf(h.cwd, ['bundle-root', 'worktree'])
      && environmentNames(h.envNames) && typeof h.selected === 'boolean' && typeof h.excluded === 'boolean')) return false;
  const composition = v.protectedComposition, isolation = v.nativeIsolation;
  return object(composition) && closed(composition, ['version', 'provider', 'mandatoryFirst', 'pluginCanReplace', 'pluginCanExclude', 'pluginCanOverwriteArray', 'callbackCredentials', 'permissionEvent', 'mandatoryHandlers', 'statusIsPermissionEnforcement', 'failure', 'cleanup'])
    && identifier(composition.version) && composition.provider === v.target.provider && composition.mandatoryFirst === true && composition.pluginCanReplace === false
    && composition.pluginCanExclude === false && composition.pluginCanOverwriteArray === false && composition.callbackCredentials === 'host-only'
    && (composition.permissionEvent === null || identifier(composition.permissionEvent)) && names(composition.mandatoryHandlers, 128)
    && composition.statusIsPermissionEnforcement === false && composition.failure === 'deny' && composition.cleanup === 'ownership-receipt-only'
    && object(isolation) && closed(isolation, ['version', 'strategy', 'reload', 'effectiveRuntime', 'hostWitness']) && isolation.version === 1
    && isolation.strategy === 'isolate-or-refuse' && isolation.reload === 'recheck-every-launch-resume-dispatch'
    && isolation.effectiveRuntime === v.target.runtime && isolation.hostWitness === 'required-host-only';
}
