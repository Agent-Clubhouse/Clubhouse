/**
 * Host read handlers for read-only managed-library remote parity (#4662).
 *
 * Delegates to the same host services and validation rules as local IPC
 * handlers in src/main/ipc/managed-agents-handlers.ts while stripping local
 * filesystem paths, redacting secrets/credentials, bounding response sizes,
 * and loading managed-agents / provider services lazily via dynamic import.
 */
import * as path from 'path';
import type {
  ManagedErrorCode,
  ManagedMcpContent,
  ManagedPart,
  ManagedPartConsumer,
  ManagedPartContent,
  ManagedPartKind,
  ManagedPartSummary,
  ProjectPartsInventory,
  ProjectTemplatesInventory,
} from '../../shared/managed-agents-types';
import { isValidParityId } from '../../shared/remote-agent-parity';
import {
  isManagedPartKind,
  isValidManagedCliId,
  isValidManagedPartId,
  MANAGED_PARTS_MAX_LIMIT,
  MANAGED_READS_MAX_RESPONSE_BYTES,
  type RemoteManagedPart,
  type RemoteManagedPartConsumer,
  type RemoteManagedPartSummary,
  type RemoteProjectTemplatesInventory,
} from '../../shared/remote-managed-reads';
import type { OrchestratorId, Project } from '../../shared/types';
import type { OrchestratorProvider } from '../orchestrators/types';
import { isSecretKey, REDACTED, redactSecretValues } from '../telemetry/diag-redaction';
import { isSecretEnvName } from './asset-catalog/validation';
import type { ManagedAgentsService } from './managed-agents/service';

export interface ManagedReadsReply { status: number; body: unknown }

const SECRET_FLAG_RE = /^--?([A-Za-z][\w-]*)(?:=(.*))?$/;
const SECRET_FLAG_NAME_RE = /^(?:pass|pwd|pat|cred|creds|key)$/i;
const MANAGED_ERROR_CODES = new Set<ManagedErrorCode>([
  'not_found', 'stale', 'invalid', 'builtin_read_only', 'in_use', 'not_managed', 'not_permitted', 'name_taken', 'failed',
]);

export interface AnnexManagedReadsDeps {
  getService: () => Promise<ManagedAgentsService>;
  listProjects: () => Promise<Project[]>;
  getProvider: (id: OrchestratorId) => Promise<OrchestratorProvider | undefined>;
  /** Cached-only model list read: never probes CLIs or writes helper-model-catalogs.json. */
  peekModelList: (provider: OrchestratorProvider) => { models: Array<{ id: string; isDefault?: boolean; efforts?: string[] }> } | null;
  managedRootExcludesInEffect: (projectPath: string) => Promise<string[]>;
  projectPartsInventory: (service: ManagedAgentsService, projectPath: string) => Promise<ProjectPartsInventory>;
  allProjectTemplates: (service: ManagedAgentsService) => Promise<ProjectTemplatesInventory[]>;
  maxResponseBytes?: number;
}

function getDefaultDeps(): AnnexManagedReadsDeps {
  return {
    getService: async () => (await import('./managed-agents')).managedAgents(),
    listProjects: async () => (await import('./project-store')).list(),
    getProvider: async (id) => (await import('../orchestrators')).getProvider(id),
    peekModelList: (provider) => provider.peekModels?.() ?? null,
    managedRootExcludesInEffect: async (projectPath) => (await import('./managed-agents/git-excludes')).managedRootExcludesInEffect(projectPath),
    projectPartsInventory: async (service, projectPath) => (await import('./managed-agents/project-parts')).projectPartsInventory(service, projectPath),
    allProjectTemplates: async (service) => (await import('./managed-agents/project-templates')).allProjectTemplates(service),
  };
}

const refuse = (status: number, error: string): ManagedReadsReply => ({ status, body: { error } });
const revoked = (): ManagedReadsReply => refuse(403, 'authorization_revoked');

function mapManagedError(err: unknown): ManagedReadsReply | null {
  if (!(err instanceof Error) || err.constructor?.name !== 'ManagedError') return null;
  const code = (err as { code?: unknown }).code;
  if (typeof code !== 'string' || !MANAGED_ERROR_CODES.has(code as ManagedErrorCode)) return null;
  const status = code === 'not_found' ? 404
    : code === 'not_permitted' || code === 'builtin_read_only' ? 403
      : code === 'stale' || code === 'in_use' || code === 'name_taken' ? 409
        : code === 'failed' ? 500 : 400;
  return refuse(status, code);
}

function decodeSegment(raw: string): string | null {
  try { return decodeURIComponent(raw); } catch {
    // telemetry-exempt: malformed URL segment maps to a 400 invalid_id refusal.
    return null;
  }
}

function parseNonNegInt(raw: string | null): number | null {
  if (raw === null || !/^(0|[1-9][0-9]{0,7})$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

function isSecretFlagName(name: string): boolean {
  const stripped = name.replace(/^--?/, '');
  return isSecretKey(name) || isSecretKey(stripped) || SECRET_FLAG_NAME_RE.test(stripped) || isSecretEnvName(stripped);
}

function redactArgs(args: readonly string[] | undefined): string[] | undefined {
  if (!args) return undefined;
  const out: string[] = [];
  let redactNext = false;
  for (const arg of args) {
    if (redactNext) { out.push(arg ? REDACTED : arg); redactNext = false; continue; }
    const m = SECRET_FLAG_RE.exec(arg);
    if (m && isSecretFlagName(m[1])) {
      if (m[2] !== undefined) out.push(m[2] ? `${arg.slice(0, arg.indexOf('=') + 1)}${REDACTED}` : arg);
      else { out.push(arg); redactNext = true; }
      continue;
    }
    out.push(redactSecretValues(arg));
  }
  return out;
}

function redactUrl(url: string | undefined): string | undefined {
  if (!url) return url;
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) { parsed.username = REDACTED; parsed.password = ''; }
    for (const [k, v] of [...parsed.searchParams.entries()]) {
      if (v && (isSecretKey(k) || isSecretEnvName(k) || SECRET_FLAG_NAME_RE.test(k))) parsed.searchParams.set(k, REDACTED);
      else parsed.searchParams.set(k, redactSecretValues(v));
    }
    return redactSecretValues(parsed.toString());
  } catch {
    // telemetry-exempt: non-URL strings fall back to secret-value redaction.
    return redactSecretValues(url);
  }
}

function redactEnv(env: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!env) return env;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== 'string') out[k] = v;
    else if (v && (isSecretKey(k) || isSecretEnvName(k))) out[k] = REDACTED;
    else out[k] = redactSecretValues(v);
  }
  return out;
}

function redactMcpContent(c: ManagedMcpContent): ManagedMcpContent {
  return {
    ...c,
    ...(c.command !== undefined && { command: redactSecretValues(c.command) }),
    ...(c.args !== undefined && { args: redactArgs(c.args) }),
    ...(c.url !== undefined && { url: redactUrl(c.url) }),
    ...(c.env !== undefined && { env: redactEnv(c.env) }),
  };
}

function redactPartContent(content: ManagedPartContent): ManagedPartContent {
  if (content.kind === 'block') return { kind: 'block', content: redactSecretValues(content.content) };
  if (content.kind === 'mcp') return redactMcpContent(content);
  return {
    ...content,
    // Never pass unredacted binary/base64 skill payloads over this JSON read route.
    files: content.files.map((f) => ({ ...f, content: f.encoding === 'base64' ? REDACTED : redactSecretValues(f.content) })),
  };
}

function normalizePath(p: string): string {
  return path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
}

function mapConsumers(consumers: ManagedPartConsumer[], projects: Project[]): RemoteManagedPartConsumer[] {
  const byPath = new Map<string, Project>();
  for (const p of projects) byPath.set(normalizePath(p.path), p);
  const out: RemoteManagedPartConsumer[] = [];
  for (const c of consumers) {
    const project = byPath.get(normalizePath(c.projectPath));
    if (!project) continue;
    out.push({
      projectId: project.id,
      projectName: redactSecretValues(c.projectName),
      agentId: c.agentId,
      agentName: redactSecretValues(c.agentName),
      color: c.color,
      running: c.running,
    });
  }
  return out;
}

function sanitizePartSummary(part: ManagedPartSummary, projects: Project[]): RemoteManagedPartSummary {
  return {
    ...part,
    name: redactSecretValues(part.name),
    description: redactSecretValues(part.description),
    preview: redactSecretValues(part.preview),
    usedBy: mapConsumers(part.usedBy, projects),
    templates: part.templates.map((t) => ({ id: t.id, name: redactSecretValues(t.name) })),
    ...(part.project && {
      project: {
        projectId: part.project.projectId,
        ...(part.project.projectName !== undefined && { projectName: redactSecretValues(part.project.projectName) }),
      },
    }),
  };
}

function sanitizePart(part: ManagedPart, projects: Project[]): RemoteManagedPart {
  return { ...sanitizePartSummary(part, projects), content: redactPartContent(part.content) };
}

function sanitizeProjectParts(inv: ProjectPartsInventory): ProjectPartsInventory {
  return {
    ...inv,
    projectName: redactSecretValues(inv.projectName),
    items: inv.items.map((i) => ({
      ...i,
      name: redactSecretValues(i.name),
      ...(i.partName !== undefined && { partName: redactSecretValues(i.partName) }),
      ...(i.problem !== undefined && { problem: redactSecretValues(i.problem) }),
    })),
    gone: inv.gone.map((g) => ({ ...g, partName: redactSecretValues(g.partName) })),
    notes: inv.notes.map(redactSecretValues),
  };
}

function sanitizeProjectTemplates(inv: ProjectTemplatesInventory): RemoteProjectTemplatesInventory {
  const { projectPath: _omit, ...rest } = inv;
  return {
    ...rest,
    projectName: redactSecretValues(inv.projectName),
    items: inv.items.map((i) => ({
      ...i,
      name: redactSecretValues(i.name),
      ...(i.templateName !== undefined && { templateName: redactSecretValues(i.templateName) }),
      ...(i.problem !== undefined && { problem: redactSecretValues(i.problem) }),
    })),
    gone: inv.gone.map((g) => ({ ...g, templateName: redactSecretValues(g.templateName) })),
    notes: inv.notes.map(redactSecretValues),
  };
}

export function createAnnexManagedReadsHost(deps: AnnexManagedReadsDeps = getDefaultDeps()) {
  const maxBytes = deps.maxResponseBytes ?? MANAGED_READS_MAX_RESPONSE_BYTES;
  function cappedOk(body: unknown): ManagedReadsReply {
    if (Buffer.byteLength(JSON.stringify(body), 'utf8') > maxBytes) return refuse(413, 'response_too_large');
    return { status: 200, body };
  }

  async function findProject(projectIdRaw: string): Promise<{ project?: Project; error?: ManagedReadsReply }> {
    const projectId = decodeSegment(projectIdRaw);
    if (!projectId || !isValidParityId(projectId)) return { error: refuse(400, 'invalid_id') };
    const project = (await deps.listProjects()).find((p) => p.id === projectId);
    if (!project) return { error: refuse(404, 'project_not_found') };
    return { project };
  }

  async function listParts(params: URLSearchParams, authorized: () => boolean): Promise<ManagedReadsReply> {
    if (!authorized()) return revoked();
    for (const key of params.keys()) {
      if (!['kind', 'offset', 'limit'].includes(key) || params.getAll(key).length !== 1) return refuse(400, 'invalid_query');
    }
    const kind = params.get('kind');
    if (!isManagedPartKind(kind)) return refuse(400, 'invalid_query');
    const offset = params.has('offset') ? parseNonNegInt(params.get('offset')) : 0;
    const limit = params.has('limit') ? parseNonNegInt(params.get('limit')) : MANAGED_PARTS_MAX_LIMIT;
    if (offset === null || limit === null || limit < 1 || limit > MANAGED_PARTS_MAX_LIMIT) return refuse(400, 'invalid_query');
    try {
      const [service, projects] = await Promise.all([deps.getService(), deps.listProjects()]);
      const all = await service.listParts(kind as ManagedPartKind);
      if (!authorized()) return revoked();
      const total = all.length;
      const page = all.slice(offset, offset + limit).map((p) => sanitizePartSummary(p, projects));
      const next = offset + page.length < total ? offset + page.length : null;
      return cappedOk({ kind, parts: page, total, offset, next });
    } catch (err) {
      // telemetry-exempt: ManagedError maps to bounded HTTP status; unexpected errors rethrow to annex-server.
      return mapManagedError(err) ?? (() => { throw err; })();
    }
  }

  async function getPart(partIdRaw: string, authorized: () => boolean): Promise<ManagedReadsReply> {
    if (!authorized()) return revoked();
    const partId = decodeSegment(partIdRaw);
    if (!partId || !isValidManagedPartId(partId)) return refuse(400, 'invalid_id');
    try {
      const [service, projects] = await Promise.all([deps.getService(), deps.listProjects()]);
      const part = await service.getPart(partId);
      if (!authorized()) return revoked();
      return cappedOk({ part: sanitizePart(part, projects) });
    } catch (err) {
      // telemetry-exempt: ManagedError maps to bounded HTTP status; unexpected errors rethrow to annex-server.
      return mapManagedError(err) ?? (() => { throw err; })();
    }
  }

  async function consumers(partIdRaw: string, authorized: () => boolean): Promise<ManagedReadsReply> {
    if (!authorized()) return revoked();
    const partId = decodeSegment(partIdRaw);
    if (!partId || !isValidManagedPartId(partId)) return refuse(400, 'invalid_id');
    try {
      const [service, projects] = await Promise.all([deps.getService(), deps.listProjects()]);
      const list = await service.consumers(partId);
      if (!authorized()) return revoked();
      return cappedOk({ partId, consumers: mapConsumers(list, projects) });
    } catch (err) {
      // telemetry-exempt: ManagedError maps to bounded HTTP status; unexpected errors rethrow to annex-server.
      return mapManagedError(err) ?? (() => { throw err; })();
    }
  }

  async function modelEfforts(params: URLSearchParams, authorized: () => boolean): Promise<ManagedReadsReply> {
    if (!authorized()) return revoked();
    if ([...params.keys()].some((k) => k !== 'cli') || params.getAll('cli').length !== 1) return refuse(400, 'invalid_query');
    const cli = params.get('cli');
    if (!isValidManagedCliId(cli)) return refuse(400, 'invalid_query');
    const provider = await deps.getProvider(cli as OrchestratorId);
    if (!authorized()) return revoked();
    if (!provider) return cappedOk({ cli, efforts: {} });
    const list = deps.peekModelList(provider);
    const efforts: Record<string, string[]> = {};
    for (const m of list?.models ?? []) {
      if (m.efforts?.length) efforts[m.id] = [...m.efforts];
      if (m.isDefault) efforts.default = [...(m.efforts ?? [])];
    }
    return cappedOk({ cli, efforts });
  }

  async function projectGitExcludes(projectIdRaw: string, authorized: () => boolean): Promise<ManagedReadsReply> {
    if (!authorized()) return revoked();
    const found = await findProject(projectIdRaw);
    if (!authorized()) return revoked();
    if (found.error || !found.project) return found.error!;
    const excludes = await deps.managedRootExcludesInEffect(found.project.path);
    if (!authorized()) return revoked();
    return cappedOk({ projectId: found.project.id, excludes });
  }

  async function projectParts(projectIdRaw: string, authorized: () => boolean): Promise<ManagedReadsReply> {
    if (!authorized()) return revoked();
    const found = await findProject(projectIdRaw);
    if (!authorized()) return revoked();
    if (found.error || !found.project) return found.error!;
    try {
      const service = await deps.getService();
      const inventory = await deps.projectPartsInventory(service, found.project.path);
      if (!authorized()) return revoked();
      return cappedOk({ inventory: sanitizeProjectParts(inventory) });
    } catch (err) {
      // telemetry-exempt: ManagedError maps to bounded HTTP status; unexpected errors rethrow to annex-server.
      return mapManagedError(err) ?? (() => { throw err; })();
    }
  }

  async function projectTemplates(authorized: () => boolean): Promise<ManagedReadsReply> {
    if (!authorized()) return revoked();
    try {
      const service = await deps.getService();
      const list = await deps.allProjectTemplates(service);
      if (!authorized()) return revoked();
      return cappedOk({ projects: list.map(sanitizeProjectTemplates) });
    } catch (err) {
      // telemetry-exempt: ManagedError maps to bounded HTTP status; unexpected errors rethrow to annex-server.
      return mapManagedError(err) ?? (() => { throw err; })();
    }
  }

  return {
    listParts,
    getPart,
    consumers,
    modelEfforts,
    projectGitExcludes,
    projectParts,
    projectTemplates,
  };
}

export function createDefaultAnnexManagedReadsHost() {
  return createAnnexManagedReadsHost(getDefaultDeps());
}
