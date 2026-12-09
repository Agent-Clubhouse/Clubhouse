/**
 * Host handlers for group-project remote parity (#4677).
 *
 * Delegates to the same host services and validation rules as local IPC
 * handlers in src/main/ipc/group-project-handlers.ts while loading services
 * lazily via dynamic import, bounding list/response sizes, redacting secrets,
 * and sanitizing embedded host paths. Reads never rewrite saved group data.
 */
import * as path from 'path';
import type { GroupProjectRosterView } from '../../shared/group-project-roster';
import {
  GROUP_CREATE_REQUEST_MISSING_MESSAGE,
  type AutoJoinPreview,
  type GroupProject,
  type GroupProjectCoverage,
  type GroupProjectCreateHost,
  type GroupProjectCreateOptions,
  type GroupProjectMembershipOptions,
  type GroupProjectMembershipView,
  type GroupProjectOperations,
  type GroupProjectRolesView,
  type GroupProjectScope,
  type GroupProjectScopeOptions,
  type RemoteCreateOutcome,
} from '../../shared/group-project-types';
import type { PasteSubmitTiming } from '../orchestrators';
import { ChatNonAdmissionError } from '../../shared/chat/runtime';
import type { WriteAuthor } from '../../shared/group-project-network';
import type { GroupWriteScope } from './group-project-write-authority';
import type { RemoteCreateCommitGuard } from './group-project-remote-create';
import {
  GROUP_PARITY_MAX_LIST_LIMIT,
  GROUP_PARITY_MAX_MESSAGE_BYTES,
  GROUP_PARITY_MAX_RESPONSE_BYTES,
  isGroupParityOwnGrant,
  isGroupParityOwnGrantMode,
  isValidGroupAutomaticMembershipInput,
  isValidGroupConfirmLeavingInput,
  isValidGroupCreateHostTarget,
  isValidGroupCreateName,
  isValidGroupCreateOptionsInput,
  isValidGroupCreateRequestId,
  isValidGroupMemberAddress,
  isValidGroupMembershipOptionsInput,
  isValidGroupParityId,
  isValidGroupScopeInput,
  type GroupParityOwnGrant,
  type GroupParityOwnGrantMode,
} from '../../shared/remote-group-parity';
import { isForbiddenAnnexDeviceNameCode, sanitizeAnnexDeviceName } from '../../shared/annex-device-name';
import { redactSecretValues } from '../telemetry/diag-redaction';

export interface GroupParityReply { status: number; body: unknown; committed?: boolean }

const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;
const EMBEDDED_POSIX_PATH_RE = /(^|[\s('"`])((?:\/[A-Za-z0-9._@-]+){2,}\/?)/g;
const EMBEDDED_WIN_PATH_RE = /(^|[\s('"`])([A-Za-z]:\\(?:[^\s'"`),;:]+))/g;

export interface GroupParityRuntimeHandle {
  kind: 'pty' | 'structured' | string;
  sendMessage: (message: string, options?: { source?: string; beforeInput?: () => void }) => Promise<unknown>;
}

class GroupParityAuthorizationRevokedError extends Error {
  constructor() {
    super('authorization_revoked');
    this.name = 'GroupParityAuthorizationRevokedError';
  }
}

function makeAssertAuthorized(authorized: () => boolean): () => void {
  return () => {
    if (!authorized()) throw new GroupParityAuthorizationRevokedError();
  };
}

const DEFAULT_PASTE_SUBMIT_TIMING: PasteSubmitTiming = {
  initialDelayMs: 350,
  retryDelayMs: 300,
  finalCheckDelayMs: 250,
  chunkSize: 512,
  chunkDelayMs: 30,
};

export interface AnnexGroupParityDeps {
  listGroups: () => Promise<GroupProject[]>;
  getGroup: (id: string) => Promise<GroupProject | null>;
  getRegistryGroup: (id: string) => Promise<GroupProject | null>;
  touchRegistry: () => Promise<void>;
  scopeOptions: () => Promise<GroupProjectScopeOptions>;
  operations: (id: string) => Promise<GroupProjectOperations>;
  estimateTrim: (id: string, maxPerTopic: number, maxTotal: number) => Promise<number>;
  describeMembership: (id: string) => Promise<GroupProjectMembershipView>;
  previewAutoJoin: (scope: GroupProjectScope, options?: GroupProjectMembershipOptions) => Promise<AutoJoinPreview>;
  listCoverage: (groupProjectId?: string) => Promise<GroupProjectCoverage[]>;
  describeRoster: (id: string) => Promise<GroupProjectRosterView>;
  dismissRefusals: (id: string) => Promise<void>;
  setRetention: (id: string, maxPerTopic: number, maxTotal: number, options?: { withinExclusive?: boolean }) => Promise<number>;
  answerAutoJoinOffer: (id: string, accept: boolean, options?: { withinExclusive?: boolean; skipReconcile?: boolean }) => Promise<GroupProjectMembershipView>;
  addMember: (id: string, agentId: string, options?: { withinExclusive?: boolean; skipReconcile?: boolean }) => Promise<GroupProjectMembershipView>;
  excludeMember: (id: string, agentId: string, options?: { withinExclusive?: boolean; skipReconcile?: boolean }) => Promise<GroupProjectMembershipView>;
  confirmUnlinkedMembers: (id: string, confirmLeaving: string[], options?: { withinExclusive?: boolean; skipReconcile?: boolean }) => Promise<GroupProjectMembershipView>;
  setAutomaticMembership: (id: string, options: GroupProjectMembershipOptions, runOptions?: { withinExclusive?: boolean; skipReconcile?: boolean }) => Promise<GroupProjectMembershipView>;
  listCreateHosts: () => Promise<GroupProjectCreateHost[]>;
  createOnHost: (
    host: string,
    name: string,
    options: GroupProjectCreateOptions | undefined,
    retryOf: string | undefined,
    commitGuard: RemoteCreateCommitGuard,
  ) => Promise<RemoteCreateOutcome>;
  reconcileMembership: () => Promise<void>;
  setOwnGrant: (id: string, grant: GroupParityOwnGrant, mode: GroupParityOwnGrantMode, options: { author: WriteAuthor; withinExclusive?: boolean }) => Promise<void>;
  describeRoles: (id: string) => Promise<GroupProjectRolesView>;
  getAgentRegistration: (agentId: string) => Promise<{ orchestrator: string; runtime: string } | null>;
  getAgentRuntime: (agentId: string) => Promise<GroupParityRuntimeHandle | null>;
  getPasteSubmitTiming: (orchestrator: string) => Promise<PasteSubmitTiming | undefined>;
  injectPtyText: (agentId: string, message: string, timing: PasteSubmitTiming, beforeInput?: () => void) => Promise<void>;
  exclusive: <T>(id: string, fn: () => Promise<T>) => Promise<T>;
  withGroupWriteScope: <T>(scope: GroupWriteScope, run: () => Promise<T>) => Promise<T>;
  maxResponseBytes?: number;
}

function getDefaultDeps(): AnnexGroupParityDeps {
  return {
    listGroups: async () => (await import('./group-project-host')).groupProjectHost.list(),
    getGroup: async (id) => (await import('./group-project-host')).groupProjectHost.get(id),
    getRegistryGroup: async (id) => (await import('./group-project-registry')).groupProjectRegistry.get(id),
    touchRegistry: async () => { (await import('./group-project-registry')).groupProjectRegistry.touch(); },
    scopeOptions: async () => (await import('./group-project-host')).groupProjectHost.scopeOptions(),
    operations: async (id) => (await import('./group-project-host')).groupProjectHost.operations(id),
    estimateTrim: async (id, maxPerTopic, maxTotal) => (await import('./group-project-host')).groupProjectHost.estimateTrim(id, maxPerTopic, maxTotal),
    describeMembership: async (id) => (await import('./group-project-membership')).describeMembership(id),
    previewAutoJoin: async (scope, options) => {
      const mod = await import('./group-project-membership');
      return options !== undefined ? mod.previewAutoJoin(scope, options) : mod.previewAutoJoin(scope);
    },
    listCoverage: async (groupProjectId) => {
      const mod = await import('./group-project-coverage');
      return groupProjectId !== undefined ? mod.listCoverage(groupProjectId) : mod.listCoverage();
    },
    describeRoster: async (id) => (await import('./group-project-roster')).groupProjectRoster.describe(id),
    dismissRefusals: async (id) => (await import('./group-project-host')).groupProjectHost.dismissRefusals(id),
    setRetention: async (id, maxPerTopic, maxTotal, options) => {
      const host = (await import('./group-project-host')).groupProjectHost;
      return options !== undefined ? host.setRetention(id, maxPerTopic, maxTotal, options) : host.setRetention(id, maxPerTopic, maxTotal);
    },
    answerAutoJoinOffer: async (id, accept, options) => {
      const mod = await import('./group-project-membership');
      return options !== undefined ? mod.answerAutoJoinOffer(id, accept, options) : mod.answerAutoJoinOffer(id, accept);
    },
    addMember: async (id, agentId, options) => {
      const mod = await import('./group-project-membership');
      return options !== undefined ? mod.addMember(id, agentId, options) : mod.addMember(id, agentId);
    },
    excludeMember: async (id, agentId, options) => {
      const mod = await import('./group-project-membership');
      return options !== undefined ? mod.excludeMember(id, agentId, options) : mod.excludeMember(id, agentId);
    },
    confirmUnlinkedMembers: async (id, confirmLeaving, options) => {
      const mod = await import('./group-project-membership');
      return options !== undefined ? mod.confirmUnlinkedMembers(id, confirmLeaving, options) : mod.confirmUnlinkedMembers(id, confirmLeaving);
    },
    setAutomaticMembership: async (id, options, runOptions) => {
      const mod = await import('./group-project-membership');
      return runOptions !== undefined ? mod.setAutomaticMembership(id, options, runOptions) : mod.setAutomaticMembership(id, options);
    },
    listCreateHosts: async () => (await import('./group-project-remote-create')).groupProjectRemoteCreate.listHosts(),
    createOnHost: async (host, name, options, retryOf, commitGuard) => (
      await import('./group-project-remote-create')
    ).groupProjectRemoteCreate.createOn(host, name, options, retryOf, { kind: 'person' }, commitGuard),
    reconcileMembership: async () => (await import('./group-project-membership')).reconcileAutoJoinMembership(),
    setOwnGrant: async (id, grant, mode, options) => {
      await (await import('./group-project-roles')).setOwnGrant(id, grant, mode, options);
    },
    describeRoles: async (id) => (await import('./group-project-roles')).describeGroupProjectRoles(id),
    getAgentRegistration: async (agentId) => {
      const reg = (await import('./agent-registry')).agentRegistry.get(agentId);
      return reg ? { orchestrator: reg.orchestrator, runtime: reg.runtime } : null;
    },
    getAgentRuntime: async (agentId) => (await import('./agent-runtime')).getAgentRuntime(agentId) ?? null,
    getPasteSubmitTiming: async (orchestrator) => (await import('../orchestrators')).getProvider(orchestrator)?.getPasteSubmitTiming(),
    injectPtyText: async (agentId, message, timing, beforeInput) => {
      const mod = await import('./agent-runtime/pty-input');
      return beforeInput ? mod.injectPtyText(agentId, message, timing, beforeInput) : mod.injectPtyText(agentId, message, timing);
    },
    exclusive: async (id, fn) => (await import('./group-project-host')).groupProjectHost.exclusive(id, () => fn()),
    withGroupWriteScope: async (scope, run) => (await import('./group-project-write-authority')).withGroupWriteScope(scope, run),
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const refuse = (status: number, error: string): GroupParityReply => ({ status, body: { error } });
const revoked = (): GroupParityReply => refuse(403, 'authorization_revoked');
const outcomeUnknown = (): GroupParityReply => ({ status: 409, body: { error: 'group_write_outcome_unknown', committed: true }, committed: true });

function decodeSegment(raw: string): string | null {
  try { return decodeURIComponent(raw); } catch {
    // telemetry-exempt: malformed URL segment maps to a 400 invalid_id refusal.
    return null;
  }
}

function parseNonNegInt(raw: string | null): number | null {
  if (raw === null || !/^(0|[1-9][0-9]{0,15})$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function parsePositiveInt(raw: string | null): number | null {
  if (raw === null || !/^[1-9][0-9]{0,15}$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

function sanitizeDisplayPath(value: string): string {
  const clean = redactSecretValues(value);
  if (!clean.startsWith('~') && (path.isAbsolute(clean) || WINDOWS_ABS_RE.test(clean))) {
    const base = path.posix.basename(clean.replace(/\\/g, '/').replace(/\/+$/, ''));
    return clean.endsWith('/') ? `.../${base}/` : `.../${base}`;
  }
  return clean;
}

function sanitizeText(text: string): string {
  const clean = redactSecretValues(text);
  const noPosix = clean.replace(EMBEDDED_POSIX_PATH_RE, (_m, lead: string, abs: string) => `${lead}${sanitizeDisplayPath(abs)}`);
  return noPosix.replace(EMBEDDED_WIN_PATH_RE, (_m, lead: string, abs: string) => `${lead}${sanitizeDisplayPath(abs)}`);
}

function stripForbiddenNameChars(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (isForbiddenAnnexDeviceNameCode(code)) continue;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i] + text[i + 1];
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    out += text[i];
  }
  return out;
}

function sanitizeMemberName(name: string): string {
  return sanitizeAnnexDeviceName(sanitizeText(name));
}

function sanitizeDeviceName(name: string, fallback = ''): string {
  return sanitizeAnnexDeviceName(sanitizeText(name)) || fallback;
}

function sanitizeReasonText(reason: string): string {
  return stripForbiddenNameChars(sanitizeText(reason));
}

function sanitizeGroupProject(gp: GroupProject): GroupProject {
  // Preserve user-authored name, description and instructions verbatim so remote read -> edit -> save
  // never corrupts instructions; sanitize only host-derived fields (hostName and refusal reasons).
  return {
    ...gp,
    ...(gp.hostName !== undefined && { hostName: sanitizeDeviceName(gp.hostName) }),
    ...(gp.network && {
      network: {
        ...gp.network,
        refusals: gp.network.refusals.map((r) => ({ ...r, reason: sanitizeReasonText(r.reason) })),
      },
    }),
  };
}

function sanitizeOperations(ops: GroupProjectOperations): GroupProjectOperations {
  return {
    ...ops,
    operations: ops.operations.map((op) => ({
      ...op,
      outcome: 'reason' in op.outcome ? { ...op.outcome, reason: sanitizeReasonText(op.outcome.reason) } : op.outcome,
    })),
  };
}

function sanitizeResolvedMember<T extends { name: string; projectName?: string }>(member: T): T {
  return {
    ...member,
    name: sanitizeMemberName(member.name),
    ...(member.projectName !== undefined && { projectName: sanitizeReasonText(member.projectName) }),
  };
}

function sanitizeMembership(view: GroupProjectMembershipView): GroupProjectMembershipView {
  return {
    ...view,
    ...(view.deferred !== undefined && { deferred: sanitizeReasonText(view.deferred) }),
    ...(view.automaticMembership && {
      automaticMembership: {
        ...view.automaticMembership,
        projectName: sanitizeMemberName(view.automaticMembership.projectName),
      },
    }),
    members: view.members.map(sanitizeResolvedMember),
    excluded: view.excluded.map((e) => ({ ...e, name: sanitizeMemberName(e.name) })),
    ...(view.coverageLeaving && {
      coverageLeaving: view.coverageLeaving.map(sanitizeResolvedMember),
    }),
    ...(view.autoJoinOffer && {
      autoJoinOffer: {
        ...view.autoJoinOffer,
        wouldJoin: view.autoJoinOffer.wouldJoin.map(sanitizeResolvedMember),
      },
    }),
  };
}

function sanitizeAutoJoinPreview(preview: AutoJoinPreview): AutoJoinPreview {
  return {
    ...preview,
    wouldJoin: preview.wouldJoin.map(sanitizeResolvedMember),
    unreadableProjects: preview.unreadableProjects.map((p) => ({
      ...p,
      name: sanitizeReasonText(p.name),
      ...(p.reason !== undefined && { reason: sanitizeReasonText(p.reason) }),
    })),
    ...(preview.lastSeen && {
      lastSeen: preview.lastSeen.map((m) => ({
        ...sanitizeResolvedMember(m),
        machineName: sanitizeDeviceName(m.machineName, 'another computer'),
      })),
    }),
  };
}

function sanitizeCreateHost(host: GroupProjectCreateHost): GroupProjectCreateHost {
  return {
    ...host,
    name: sanitizeDeviceName(host.name, host.machine === null ? 'This computer' : 'another computer'),
    ...(host.reason !== undefined && { reason: sanitizeReasonText(host.reason) }),
  };
}

function sanitizeCreateOutcome(outcome: RemoteCreateOutcome): RemoteCreateOutcome {
  const hostName = sanitizeDeviceName(outcome.hostName, 'another computer');
  if (outcome.status === 'created') {
    return {
      ...outcome,
      hostName,
      project: outcome.project ? sanitizeGroupProject(outcome.project) : null,
    };
  }
  if (outcome.status === 'waiting') {
    return { ...outcome, hostName };
  }
  return { ...outcome, hostName, reason: sanitizeReasonText(outcome.reason) };
}

function mapGroupError(err: unknown): GroupParityReply | null {
  if (!(err instanceof Error)) return null;
  const name = err.name;
  const code = (err as { code?: unknown }).code;
  if (name === 'GroupProjectHostError' && typeof code === 'string') {
    const status = code === 'not_found' ? 404
      : code === 'refused' ? 403
        : code === 'not_host' || code === 'network_unavailable' || code === 'changed' || code === 'read_only' ? 409 : 400;
    return refuse(status, code);
  }
  if (name === 'GroupProjectScopeError' && typeof code === 'string') {
    return refuse(code === 'network_unavailable' ? 409 : 400, code);
  }
  if (name === 'GroupProjectNetworkError') return refuse(400, 'invalid_body');
  if (err.message === 'That agent does not exist here.') return refuse(404, 'agent_not_found');
  if (err.message === 'A quick agent joins a group project only on the machine that hosts it.') return refuse(409, 'not_host');
  if (err.message === 'Review who leaves the unlinked project copy before changing automatic membership.') return refuse(409, 'unlinked_members_pending');
  if (/could not be (verified|checked)/i.test(err.message)) return refuse(409, 'inventory_unavailable');
  if (err.message === 'Invalid automatic membership options.') return refuse(400, 'invalid_body');
  if (err.message === GROUP_CREATE_REQUEST_MISSING_MESSAGE) return refuse(404, 'request_not_found');
  if (err.message === 'A group project hosted on another computer must be shared with your network.') return refuse(400, 'invalid_scope');
  if (err.message === 'This computer has no Annex Network identity.') return refuse(409, 'network_unavailable');
  if (/does not exist\.$/i.test(err.message)) return refuse(404, 'group_project_not_found');
  return null;
}

export function createAnnexGroupParityHost(deps: AnnexGroupParityDeps = getDefaultDeps()) {
  const maxBytes = deps.maxResponseBytes ?? GROUP_PARITY_MAX_RESPONSE_BYTES;
  function cappedOk(body: unknown): GroupParityReply {
    if (Buffer.byteLength(JSON.stringify(body), 'utf8') > maxBytes) return refuse(413, 'response_too_large');
    return { status: 200, body };
  }

  async function listGroups(params: URLSearchParams, authorized: () => boolean): Promise<GroupParityReply> {
    if (!authorized()) return revoked();
    for (const key of params.keys()) {
      if (!['offset', 'limit'].includes(key) || params.getAll(key).length !== 1) return refuse(400, 'invalid_query');
    }
    const offset = params.has('offset') ? parseNonNegInt(params.get('offset')) : 0;
    const limit = params.has('limit') ? parseNonNegInt(params.get('limit')) : GROUP_PARITY_MAX_LIST_LIMIT;
    if (offset === null || limit === null || limit < 1 || limit > GROUP_PARITY_MAX_LIST_LIMIT) return refuse(400, 'invalid_query');
    try {
      const all = await deps.listGroups();
      if (!authorized()) return revoked();
      const total = all.length;
      const projects = all.slice(offset, offset + limit).map(sanitizeGroupProject);
      const next = offset + projects.length < total ? offset + projects.length : null;
      return cappedOk({ projects, total, offset, next });
    } catch (err) {
      // telemetry-exempt: domain errors map to bounded HTTP status; unexpected errors rethrow to annex-server.
      return mapGroupError(err) ?? (() => { throw err; })();
    }
  }

  async function getGroup(idRaw: string, authorized: () => boolean): Promise<GroupParityReply> {
    if (!authorized()) return revoked();
    const id = decodeSegment(idRaw);
    if (!id || !isValidGroupParityId(id)) return refuse(400, 'invalid_id');
    try {
      const project = await deps.getGroup(id);
      if (!authorized()) return revoked();
      if (!project) return refuse(404, 'group_project_not_found');
      return cappedOk({ project: sanitizeGroupProject(project) });
    } catch (err) {
      // telemetry-exempt: domain errors map to bounded HTTP status; unexpected errors rethrow to annex-server.
      return mapGroupError(err) ?? (() => { throw err; })();
    }
  }

  async function scopeOptions(authorized: () => boolean): Promise<GroupParityReply> {
    if (!authorized()) return revoked();
    const options = await deps.scopeOptions();
    if (!authorized()) return revoked();
    return cappedOk({ options });
  }

  async function operations(idRaw: string, authorized: () => boolean): Promise<GroupParityReply> {
    if (!authorized()) return revoked();
    const id = decodeSegment(idRaw);
    if (!id || !isValidGroupParityId(id)) return refuse(400, 'invalid_id');
    try {
      const ops = await deps.operations(id);
      if (!authorized()) return revoked();
      return cappedOk({ operations: sanitizeOperations(ops) });
    } catch (err) {
      // telemetry-exempt: domain errors map to bounded HTTP status; unexpected errors rethrow to annex-server.
      return mapGroupError(err) ?? (() => { throw err; })();
    }
  }

  async function getRetention(idRaw: string, authorized: () => boolean): Promise<GroupParityReply> {
    if (!authorized()) return revoked();
    const id = decodeSegment(idRaw);
    if (!id || !isValidGroupParityId(id)) return refuse(400, 'invalid_id');
    const project = await deps.getRegistryGroup(id);
    if (!authorized()) return revoked();
    // Match local IPC exactly: return saved limits or {500, 2500} defaults without clamping or rewriting metadata.
    return cappedOk({
      maxPerTopic: (project?.metadata?.maxPerTopic as number) ?? 500,
      maxTotal: (project?.metadata?.maxTotal as number) ?? 2500,
    });
  }

  async function estimateTrim(idRaw: string, params: URLSearchParams, authorized: () => boolean): Promise<GroupParityReply> {
    if (!authorized()) return revoked();
    const id = decodeSegment(idRaw);
    if (!id || !isValidGroupParityId(id)) return refuse(400, 'invalid_id');
    for (const key of params.keys()) {
      if (!['maxPerTopic', 'maxTotal'].includes(key) || params.getAll(key).length !== 1) return refuse(400, 'invalid_query');
    }
    const maxPerTopic = parsePositiveInt(params.get('maxPerTopic'));
    const maxTotal = parsePositiveInt(params.get('maxTotal'));
    if (maxPerTopic === null || maxTotal === null) return refuse(400, 'invalid_query');
    try {
      const project = await deps.getRegistryGroup(id);
      if (!authorized()) return revoked();
      if (!project) return refuse(404, 'group_project_not_found');
      const wouldRemove = await deps.estimateTrim(id, maxPerTopic, maxTotal);
      if (!authorized()) return revoked();
      return cappedOk({ wouldRemove });
    } catch (err) {
      // telemetry-exempt: domain errors map to bounded HTTP status; unexpected errors rethrow to annex-server.
      return mapGroupError(err) ?? (() => { throw err; })();
    }
  }

  async function listMembers(idRaw: string, authorized: () => boolean): Promise<GroupParityReply> {
    if (!authorized()) return revoked();
    const id = decodeSegment(idRaw);
    if (!id || !isValidGroupParityId(id)) return refuse(400, 'invalid_id');
    try {
      const membership = await deps.describeMembership(id);
      if (!authorized()) return revoked();
      return cappedOk({ membership: sanitizeMembership(membership) });
    } catch (err) {
      // telemetry-exempt: domain errors map to bounded HTTP status; unexpected errors rethrow to annex-server.
      return mapGroupError(err) ?? (() => { throw err; })();
    }
  }

  async function previewAutoJoin(body: unknown, authorized: () => boolean): Promise<GroupParityReply> {
    if (!authorized()) return revoked();
    if (!isRecord(body) || Object.keys(body).some((k) => k !== 'scope' && k !== 'options')) return refuse(400, 'invalid_body');
    if (!isValidGroupScopeInput(body.scope)) return refuse(400, 'invalid_body');
    let options: GroupProjectMembershipOptions | undefined;
    if (body.options !== undefined) {
      if (!isValidGroupMembershipOptionsInput(body.options)) return refuse(400, 'invalid_body');
      options = body.options;
    }
    try {
      const preview = options !== undefined ? await deps.previewAutoJoin(body.scope, options) : await deps.previewAutoJoin(body.scope);
      if (!authorized()) return revoked();
      return cappedOk({ preview: sanitizeAutoJoinPreview(preview) });
    } catch (err) {
      // telemetry-exempt: domain errors map to bounded HTTP status; unexpected errors rethrow to annex-server.
      return mapGroupError(err) ?? (() => { throw err; })();
    }
  }

  async function getCoverage(params: URLSearchParams, authorized: () => boolean): Promise<GroupParityReply> {
    if (!authorized()) return revoked();
    for (const key of params.keys()) {
      if (!['groupProjectId', 'offset', 'limit'].includes(key) || params.getAll(key).length !== 1) return refuse(400, 'invalid_query');
    }
    const groupProjectId = params.has('groupProjectId') ? params.get('groupProjectId') : undefined;
    if (groupProjectId !== undefined && !isValidGroupParityId(groupProjectId)) return refuse(400, 'invalid_query');
    const offset = params.has('offset') ? parseNonNegInt(params.get('offset')) : 0;
    const limit = params.has('limit') ? parseNonNegInt(params.get('limit')) : GROUP_PARITY_MAX_LIST_LIMIT;
    if (offset === null || limit === null || limit < 1 || limit > GROUP_PARITY_MAX_LIST_LIMIT) return refuse(400, 'invalid_query');
    try {
      const all = groupProjectId !== undefined ? await deps.listCoverage(groupProjectId) : await deps.listCoverage();
      if (!authorized()) return revoked();
      const total = all.length;
      const coverage = all.slice(offset, offset + limit);
      const next = offset + coverage.length < total ? offset + coverage.length : null;
      return cappedOk({ coverage, total, offset, next });
    } catch (err) {
      // telemetry-exempt: domain errors map to bounded HTTP status; unexpected errors rethrow to annex-server.
      return mapGroupError(err) ?? (() => { throw err; })();
    }
  }

  async function getRoster(idRaw: string, authorized: () => boolean): Promise<GroupParityReply> {
    if (!authorized()) return revoked();
    const id = decodeSegment(idRaw);
    if (!id || !isValidGroupParityId(id)) return refuse(400, 'invalid_id');
    try {
      const roster = await deps.describeRoster(id);
      if (!authorized()) return revoked();
      return cappedOk({ roster });
    } catch (err) {
      // telemetry-exempt: domain errors map to bounded HTTP status; unexpected errors rethrow to annex-server.
      return mapGroupError(err) ?? (() => { throw err; })();
    }
  }

  async function dismissRefusals(idRaw: string, body: unknown, authorized: () => boolean): Promise<GroupParityReply> {
    if (!authorized()) return revoked();
    const id = decodeSegment(idRaw);
    if (!id || !isValidGroupParityId(id)) return refuse(400, 'invalid_id');
    if (body !== undefined && (!isRecord(body) || Object.keys(body).length > 0)) return refuse(400, 'invalid_body');
    const assertAuthorized = makeAssertAuthorized(authorized);
    const scope: GroupWriteScope = { groupProjectId: id, active: true, effects: new Set(), check: assertAuthorized };
    try {
      await deps.withGroupWriteScope(scope, () => deps.dismissRefusals(id));
      if (!authorized()) return scope.effects.size > 0 ? outcomeUnknown() : revoked();
      const reply = cappedOk({ dismissed: true });
      return scope.effects.size > 0 ? { ...reply, committed: true } : reply;
    } catch (err) {
      // telemetry-exempt: admitted effects report outcome_unknown; pre-effect revocations and domain errors map to bounded HTTP status.
      if (scope.effects.size > 0) return outcomeUnknown();
      if (err instanceof GroupParityAuthorizationRevokedError) return revoked();
      return mapGroupError(err) ?? (() => { throw err; })();
    }
  }

  async function saveRetention(idRaw: string, body: unknown, authorized: () => boolean): Promise<GroupParityReply> {
    if (!authorized()) return revoked();
    const id = decodeSegment(idRaw);
    if (!id || !isValidGroupParityId(id)) return refuse(400, 'invalid_id');
    if (!isRecord(body) || Object.keys(body).some((k) => k !== 'maxPerTopic' && k !== 'maxTotal')) return refuse(400, 'invalid_body');
    const { maxPerTopic, maxTotal } = body;
    if (typeof maxPerTopic !== 'number' || !Number.isSafeInteger(maxPerTopic) || maxPerTopic < 1
      || typeof maxTotal !== 'number' || !Number.isSafeInteger(maxTotal) || maxTotal < 1) {
      return refuse(400, 'invalid_body');
    }
    const assertAuthorized = makeAssertAuthorized(authorized);
    const scope: GroupWriteScope = { groupProjectId: id, active: true, effects: new Set(), check: assertAuthorized };
    try {
      const trimmed = await deps.exclusive(id, () =>
        deps.withGroupWriteScope(scope, () => deps.setRetention(id, maxPerTopic, maxTotal, { withinExclusive: true })),
      );
      await deps.touchRegistry();
      if (!authorized()) return scope.effects.size > 0 ? outcomeUnknown() : revoked();
      const reply = cappedOk({ saved: true, trimmed });
      return scope.effects.size > 0 ? { ...reply, committed: true } : reply;
    } catch (err) {
      // telemetry-exempt: admitted effects report outcome_unknown; pre-effect revocations and domain errors map to bounded HTTP status.
      if (scope.effects.size > 0) return outcomeUnknown();
      if (err instanceof GroupParityAuthorizationRevokedError) return revoked();
      return mapGroupError(err) ?? (() => { throw err; })();
    }
  }

  // Note: PTY injection does not verify PTY process identity, matching local group-project:inject-message.
  async function injectMessage(body: unknown, authorized: () => boolean): Promise<GroupParityReply> {
    if (!authorized()) return revoked();
    if (!isRecord(body) || Object.keys(body).some((k) => k !== 'agentId' && k !== 'message')) return refuse(400, 'invalid_body');
    const { agentId, message } = body;
    if (!isValidGroupParityId(agentId) || typeof message !== 'string' || message.length === 0) return refuse(400, 'invalid_body');
    if (Buffer.byteLength(message, 'utf8') > GROUP_PARITY_MAX_MESSAGE_BYTES) return refuse(413, 'payload_too_large');
    const reg = await deps.getAgentRegistration(agentId);
    if (!authorized()) return revoked();
    if (!reg) return refuse(404, 'agent_not_found');
    const runtime = await deps.getAgentRuntime(agentId);
    if (!authorized()) return revoked();
    if (!runtime) return refuse(409, 'runtime_unsupported');
    const assertAuthorized = makeAssertAuthorized(authorized);
    try {
      if (runtime.kind === 'pty') {
        const timing = (await deps.getPasteSubmitTiming(reg.orchestrator)) ?? DEFAULT_PASTE_SUBMIT_TIMING;
        assertAuthorized();
        await deps.injectPtyText(agentId, message, timing, assertAuthorized);
      } else {
        assertAuthorized();
        await runtime.sendMessage(message, { source: 'group_project', beforeInput: assertAuthorized });
      }
    } catch (err) {
      // telemetry-exempt: revoked authorization maps to 403; unexpected errors rethrow to annex-server.
      if (err instanceof GroupParityAuthorizationRevokedError
        || (err instanceof ChatNonAdmissionError && err.cause instanceof GroupParityAuthorizationRevokedError)) {
        return revoked();
      }
      throw err;
    }
    if (!authorized()) return outcomeUnknown();
    return { ...cappedOk({ injected: true }), committed: true };
  }

  async function answerAutoJoinOffer(idRaw: string, body: unknown, authorized: () => boolean): Promise<GroupParityReply> {
    if (!authorized()) return revoked();
    const id = decodeSegment(idRaw);
    if (!id || !isValidGroupParityId(id)) return refuse(400, 'invalid_id');
    if (!isRecord(body) || Object.keys(body).some((k) => k !== 'accept') || typeof body.accept !== 'boolean') return refuse(400, 'invalid_body');
    const accept = body.accept;
    const assertAuthorized = makeAssertAuthorized(authorized);
    const scope: GroupWriteScope = { groupProjectId: id, active: true, effects: new Set(), check: assertAuthorized };
    try {
      await deps.exclusive(id, () =>
        deps.withGroupWriteScope(scope, () => deps.answerAutoJoinOffer(id, accept, { withinExclusive: true, skipReconcile: true })),
      );
      // Run global membership reconcile outside BOTH exclusive() and withGroupWriteScope()
      // so it cannot trip run()'s re-entrancy guard or another group's GroupWriteScope check.
      await deps.reconcileMembership();
      const membership = await deps.describeMembership(id);
      if (!authorized()) return scope.effects.size > 0 ? outcomeUnknown() : revoked();
      const reply = cappedOk({ membership: sanitizeMembership(membership) });
      return scope.effects.size > 0 ? { ...reply, committed: true } : reply;
    } catch (err) {
      // telemetry-exempt: admitted effects report outcome_unknown; pre-effect revocations and domain errors map to bounded HTTP status.
      if (scope.effects.size > 0) return outcomeUnknown();
      if (err instanceof GroupParityAuthorizationRevokedError) return revoked();
      return mapGroupError(err) ?? (() => { throw err; })();
    }
  }

  async function setOwnGrant(
    idRaw: string,
    body: unknown,
    author: WriteAuthor,
    authorized: () => boolean,
  ): Promise<GroupParityReply> {
    if (!authorized()) return revoked();
    const id = decodeSegment(idRaw);
    if (!id || !isValidGroupParityId(id)) return refuse(400, 'invalid_id');
    if (!isRecord(body) || Object.keys(body).some((k) => k !== 'grant' && k !== 'mode')) return refuse(400, 'invalid_body');
    if (!isGroupParityOwnGrant(body.grant) || !isGroupParityOwnGrantMode(body.mode)) return refuse(400, 'invalid_body');
    const grant = body.grant;
    const mode = body.mode;
    const assertAuthorized = makeAssertAuthorized(authorized);
    const scope: GroupWriteScope = { groupProjectId: id, active: true, effects: new Set(), check: assertAuthorized };
    try {
      await deps.exclusive(id, () =>
        deps.withGroupWriteScope(scope, () => deps.setOwnGrant(id, grant, mode, { author, withinExclusive: true })),
      );
      const roles = await deps.describeRoles(id);
      if (!authorized()) return scope.effects.size > 0 ? outcomeUnknown() : revoked();
      const reply = cappedOk({ roles });
      return scope.effects.size > 0 ? { ...reply, committed: true } : reply;
    } catch (err) {
      // telemetry-exempt: admitted effects report outcome_unknown; pre-effect revocations and domain errors map to bounded HTTP status.
      if (scope.effects.size > 0) return outcomeUnknown();
      if (err instanceof GroupParityAuthorizationRevokedError) return revoked();
      return mapGroupError(err) ?? (() => { throw err; })();
    }
  }

  async function runMembershipWrite(
    id: string,
    authorized: () => boolean,
    mutate: () => Promise<unknown>,
  ): Promise<GroupParityReply> {
    const assertAuthorized = makeAssertAuthorized(authorized);
    const scope: GroupWriteScope = { groupProjectId: id, active: true, effects: new Set(), check: assertAuthorized };
    try {
      await deps.exclusive(id, () => deps.withGroupWriteScope(scope, mutate));
      await deps.reconcileMembership();
      const membership = await deps.describeMembership(id);
      if (!authorized()) return scope.effects.size > 0 ? outcomeUnknown() : revoked();
      const reply = cappedOk({ membership: sanitizeMembership(membership) });
      return scope.effects.size > 0 ? { ...reply, committed: true } : reply;
    } catch (err) {
      // telemetry-exempt: admitted effects report outcome_unknown; pre-effect revocations and domain errors map to bounded HTTP status.
      if (scope.effects.size > 0) return outcomeUnknown();
      if (err instanceof GroupParityAuthorizationRevokedError) return revoked();
      return mapGroupError(err) ?? (() => { throw err; })();
    }
  }

  async function addMember(idRaw: string, body: unknown, authorized: () => boolean): Promise<GroupParityReply> {
    if (!authorized()) return revoked();
    const id = decodeSegment(idRaw);
    if (!id || !isValidGroupParityId(id)) return refuse(400, 'invalid_id');
    if (!isRecord(body) || Object.keys(body).some((k) => k !== 'agentId') || !isValidGroupMemberAddress(body.agentId)) {
      return refuse(400, 'invalid_body');
    }
    const agentId = body.agentId;
    return runMembershipWrite(id, authorized, () => deps.addMember(id, agentId, { withinExclusive: true, skipReconcile: true }));
  }

  async function excludeMember(idRaw: string, body: unknown, authorized: () => boolean): Promise<GroupParityReply> {
    if (!authorized()) return revoked();
    const id = decodeSegment(idRaw);
    if (!id || !isValidGroupParityId(id)) return refuse(400, 'invalid_id');
    if (!isRecord(body) || Object.keys(body).some((k) => k !== 'agentId') || !isValidGroupMemberAddress(body.agentId)) {
      return refuse(400, 'invalid_body');
    }
    const agentId = body.agentId;
    return runMembershipWrite(id, authorized, () => deps.excludeMember(id, agentId, { withinExclusive: true, skipReconcile: true }));
  }

  async function confirmUnlinkedMembers(idRaw: string, body: unknown, authorized: () => boolean): Promise<GroupParityReply> {
    if (!authorized()) return revoked();
    const id = decodeSegment(idRaw);
    if (!id || !isValidGroupParityId(id)) return refuse(400, 'invalid_id');
    if (!isRecord(body) || Object.keys(body).some((k) => k !== 'confirmLeaving') || !isValidGroupConfirmLeavingInput(body.confirmLeaving)) {
      return refuse(400, 'invalid_body');
    }
    const confirmLeaving = body.confirmLeaving;
    return runMembershipWrite(id, authorized, () => deps.confirmUnlinkedMembers(id, confirmLeaving, { withinExclusive: true, skipReconcile: true }));
  }

  async function setAutomaticMembership(idRaw: string, body: unknown, authorized: () => boolean): Promise<GroupParityReply> {
    if (!authorized()) return revoked();
    const id = decodeSegment(idRaw);
    if (!id || !isValidGroupParityId(id)) return refuse(400, 'invalid_id');
    if (!isValidGroupAutomaticMembershipInput(body)) return refuse(400, 'invalid_body');
    const options: GroupProjectMembershipOptions = { autoJoin: body.autoJoin, includeLinkedComputers: body.includeLinkedComputers };
    return runMembershipWrite(id, authorized, () => deps.setAutomaticMembership(id, options, { withinExclusive: true, skipReconcile: true }));
  }

  async function listCreateHosts(authorized: () => boolean): Promise<GroupParityReply> {
    if (!authorized()) return revoked();
    try {
      const hosts = (await deps.listCreateHosts()).map(sanitizeCreateHost);
      if (!authorized()) return revoked();
      return cappedOk({ hosts });
    } catch (err) {
      // telemetry-exempt: domain errors map to bounded HTTP status; unexpected errors rethrow to annex-server.
      return mapGroupError(err) ?? (() => { throw err; })();
    }
  }

  async function createOnHost(body: unknown, authorized: () => boolean): Promise<GroupParityReply> {
    if (!authorized()) return revoked();
    if (!isRecord(body) || Object.keys(body).some((k) => k !== 'host' && k !== 'name' && k !== 'options' && k !== 'retryOf')) {
      return refuse(400, 'invalid_body');
    }
    if (!isValidGroupCreateHostTarget(body.host) || !isValidGroupCreateName(body.name)) return refuse(400, 'invalid_body');
    let options: GroupProjectCreateOptions | undefined;
    if (body.options !== undefined) {
      if (!isValidGroupCreateOptionsInput(body.options)) return refuse(400, 'invalid_body');
      options = body.options;
    }
    let retryOf: string | undefined;
    if (body.retryOf !== undefined) {
      if (!isValidGroupCreateRequestId(body.retryOf)) return refuse(400, 'invalid_body');
      retryOf = body.retryOf;
    }
    if (retryOf === undefined && (!options?.scope || options.scope.reach !== 'network')) {
      return refuse(400, 'invalid_body');
    }
    const assertAuthorized = makeAssertAuthorized(authorized);
    let committed = false;
    const commitGuard: RemoteCreateCommitGuard = {
      assertAuthorized,
      onCommitted: () => { committed = true; },
    };
    try {
      const outcome = await deps.createOnHost(body.host, body.name, options, retryOf, commitGuard);
      if (!authorized()) return committed ? outcomeUnknown() : revoked();
      const reply = cappedOk({ outcome: sanitizeCreateOutcome(outcome) });
      return committed ? { ...reply, committed: true } : reply;
    } catch (err) {
      // telemetry-exempt: admitted effects report outcome_unknown; pre-effect revocations and domain errors map to bounded HTTP status.
      if (committed) return outcomeUnknown();
      if (err instanceof GroupParityAuthorizationRevokedError) return revoked();
      return mapGroupError(err) ?? (() => { throw err; })();
    }
  }

  return {
    listGroups,
    getGroup,
    scopeOptions,
    operations,
    getRetention,
    estimateTrim,
    listMembers,
    previewAutoJoin,
    getCoverage,
    getRoster,
    dismissRefusals,
    saveRetention,
    injectMessage,
    answerAutoJoinOffer,
    setOwnGrant,
    addMember,
    excludeMember,
    confirmUnlinkedMembers,
    setAutomaticMembership,
    listCreateHosts,
    createOnHost,
  };
}

export function createDefaultAnnexGroupParityHost() {
  return createAnnexGroupParityHost(getDefaultDeps());
}
