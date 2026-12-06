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
import type {
  AutoJoinPreview,
  GroupProject,
  GroupProjectCoverage,
  GroupProjectMembershipOptions,
  GroupProjectMembershipView,
  GroupProjectOperations,
  GroupProjectScope,
  GroupProjectScopeOptions,
} from '../../shared/group-project-types';
import {
  GROUP_PARITY_MAX_LIST_LIMIT,
  GROUP_PARITY_MAX_RESPONSE_BYTES,
  isValidGroupMembershipOptionsInput,
  isValidGroupParityId,
  isValidGroupScopeInput,
} from '../../shared/remote-group-parity';
import { redactSecretValues } from '../telemetry/diag-redaction';

export interface GroupParityReply { status: number; body: unknown }

const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;
const EMBEDDED_POSIX_PATH_RE = /(^|[\s('"`])((?:\/[A-Za-z0-9._@-]+){2,}\/?)/g;
const EMBEDDED_WIN_PATH_RE = /(^|[\s('"`])([A-Za-z]:\\(?:[^\s'"`),;:]+))/g;

export interface AnnexGroupParityDeps {
  listGroups: () => Promise<GroupProject[]>;
  getGroup: (id: string) => Promise<GroupProject | null>;
  getRegistryGroup: (id: string) => Promise<GroupProject | null>;
  scopeOptions: () => Promise<GroupProjectScopeOptions>;
  operations: (id: string) => Promise<GroupProjectOperations>;
  estimateTrim: (id: string, maxPerTopic: number, maxTotal: number) => Promise<number>;
  describeMembership: (id: string) => Promise<GroupProjectMembershipView>;
  previewAutoJoin: (scope: GroupProjectScope, options?: GroupProjectMembershipOptions) => Promise<AutoJoinPreview>;
  listCoverage: (groupProjectId?: string) => Promise<GroupProjectCoverage[]>;
  describeRoster: (id: string) => Promise<GroupProjectRosterView>;
  maxResponseBytes?: number;
}

function getDefaultDeps(): AnnexGroupParityDeps {
  return {
    listGroups: async () => (await import('./group-project-host')).groupProjectHost.list(),
    getGroup: async (id) => (await import('./group-project-host')).groupProjectHost.get(id),
    getRegistryGroup: async (id) => (await import('./group-project-registry')).groupProjectRegistry.get(id),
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
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const refuse = (status: number, error: string): GroupParityReply => ({ status, body: { error } });
const revoked = (): GroupParityReply => refuse(403, 'authorization_revoked');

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

function sanitizeGroupProject(gp: GroupProject): GroupProject {
  // Preserve user-authored name, description and instructions verbatim so remote read -> edit -> save
  // never corrupts instructions; sanitize only host-derived fields (hostName and refusal reasons).
  return {
    ...gp,
    ...(gp.hostName !== undefined && { hostName: sanitizeText(gp.hostName) }),
    ...(gp.network && {
      network: {
        ...gp.network,
        refusals: gp.network.refusals.map((r) => ({ ...r, reason: sanitizeText(r.reason) })),
      },
    }),
  };
}

function sanitizeOperations(ops: GroupProjectOperations): GroupProjectOperations {
  return {
    ...ops,
    operations: ops.operations.map((op) => ({
      ...op,
      outcome: 'reason' in op.outcome ? { ...op.outcome, reason: sanitizeText(op.outcome.reason) } : op.outcome,
    })),
  };
}

function sanitizeMembership(view: GroupProjectMembershipView): GroupProjectMembershipView {
  return {
    ...view,
    ...(view.deferred !== undefined && { deferred: sanitizeText(view.deferred) }),
    members: view.members.map((m) => ({
      ...m,
      name: sanitizeText(m.name),
      ...(m.projectName !== undefined && { projectName: sanitizeText(m.projectName) }),
    })),
    excluded: view.excluded.map((e) => ({ ...e, name: sanitizeText(e.name) })),
    ...(view.coverageLeaving && {
      coverageLeaving: view.coverageLeaving.map((m) => ({
        ...m,
        name: sanitizeText(m.name),
        ...(m.projectName !== undefined && { projectName: sanitizeText(m.projectName) }),
      })),
    }),
  };
}

function sanitizeAutoJoinPreview(preview: AutoJoinPreview): AutoJoinPreview {
  return {
    ...preview,
    wouldJoin: preview.wouldJoin.map((m) => ({
      ...m,
      name: sanitizeText(m.name),
      ...(m.projectName !== undefined && { projectName: sanitizeText(m.projectName) }),
    })),
    unreadableProjects: preview.unreadableProjects.map((p) => ({
      ...p,
      name: sanitizeText(p.name),
      reason: sanitizeText(p.reason),
    })),
  };
}

function mapGroupError(err: unknown): GroupParityReply | null {
  if (!(err instanceof Error)) return null;
  const name = err.name;
  const code = (err as { code?: unknown }).code;
  if (name === 'GroupProjectHostError' && typeof code === 'string') {
    const status = code === 'not_found' ? 404
      : code === 'refused' ? 403
        : code === 'not_host' || code === 'network_unavailable' ? 409 : 400;
    return refuse(status, code);
  }
  if (name === 'GroupProjectScopeError' && typeof code === 'string') {
    return refuse(code === 'network_unavailable' ? 409 : 400, code);
  }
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
  };
}

export function createDefaultAnnexGroupParityHost() {
  return createAnnexGroupParityHost(getDefaultDeps());
}
