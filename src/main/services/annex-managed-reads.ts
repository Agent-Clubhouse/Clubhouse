/**
 * Host read handlers for read-only managed-library remote parity (#4662).
 *
 * Delegates to the same host services and validation rules as local IPC
 * handlers in src/main/ipc/managed-agents-handlers.ts while stripping local
 * filesystem paths, redacting secrets/credentials, bounding response sizes,
 * and loading managed-agents / provider services lazily via dynamic import.
 */
import * as path from 'path';
import { isDisposedAgent } from '../../shared/agent-helpers';
import type {
  ManagedConvertPreview,
  ManagedErrorCode,
  ManagedMcpContent,
  ManagedPart,
  ManagedPartConsumer,
  ManagedPartContent,
  ManagedPartKind,
  ManagedPartSummary,
  ManagedPersonaCopies,
  ManagedPlainPreview,
  ManagedPreview,
  ManagedRunningSnapshot,
  ManagedTemplateSettings,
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
  MANAGED_SETUP_MAX_PARTS,
  type RemoteManagedPart,
  type RemoteManagedPartConsumer,
  type RemoteManagedPartSummary,
  type RemoteManagedSetupInput,
  type RemoteProjectTemplatesInventory,
} from '../../shared/remote-managed-reads';
import type { DurableAgentConfig, OrchestratorId, Project } from '../../shared/types';
import type { OrchestratorProvider } from '../orchestrators/types';
import { isSecretKey, REDACTED, redactSecretValues } from '../telemetry/diag-redaction';
import { isSecretEnvName } from './asset-catalog/validation';
import type { previewManagedSetup } from './managed-agents/delivery';
import type { ManagedAgentsService } from './managed-agents/service';

export interface ManagedReadsReply { status: number; body: unknown }

const SECRET_FLAG_RE = /^--?([A-Za-z][\w-]*)(?:=(.*))?$/;
const SECRET_FLAG_NAME_RE = /^(?:pass|pwd|pat|cred|creds|key)$/i;
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;
const EMBEDDED_POSIX_PATH_RE = /(^|[\s('"`])((?:\/[A-Za-z0-9._@-]+){2,}\/?)/g;
const EMBEDDED_WIN_PATH_RE = /(^|[\s('"`])([A-Za-z]:\\(?:[^\s'"`),;:]+))/g;
const MANAGED_ERROR_CODES = new Set<ManagedErrorCode>([
  'not_found', 'stale', 'invalid', 'builtin_read_only', 'in_use', 'not_managed', 'not_permitted', 'name_taken', 'failed',
]);

export interface AnnexManagedReadsDeps {
  getService: () => Promise<ManagedAgentsService>;
  listProjects: () => Promise<Project[]>;
  getDurableConfig: (projectPath: string, agentId: string) => Promise<DurableAgentConfig | null>;
  getProvider: (id: OrchestratorId) => Promise<OrchestratorProvider | undefined>;
  resolveOrchestrator: (projectPath: string, orchestrator?: string) => Promise<OrchestratorProvider>;
  /** Cached-only model list read: never probes CLIs or writes helper-model-catalogs.json. */
  peekModelList: (provider: OrchestratorProvider) => { models: Array<{ id: string; isDefault?: boolean; efforts?: string[] }> } | null;
  previewManagedSetup: typeof previewManagedSetup;
  runningSnapshotFor: (projectPath: string, agentId: string) => Promise<ManagedRunningSnapshot | null>;
  previewPlain: (projectPath: string, agentId: string) => Promise<ManagedPlainPreview>;
  previewConvert: (projectPath: string, agentId: string) => Promise<ManagedConvertPreview>;
  managedRootExcludesInEffect: (projectPath: string) => Promise<string[]>;
  projectPartsInventory: (service: ManagedAgentsService, projectPath: string) => Promise<ProjectPartsInventory>;
  allProjectTemplates: (service: ManagedAgentsService) => Promise<ProjectTemplatesInventory[]>;
  checkTemplateSettings: (raw: unknown) => Promise<ManagedTemplateSettings>;
  maxResponseBytes?: number;
}

function getDefaultDeps(): AnnexManagedReadsDeps {
  return {
    getService: async () => (await import('./managed-agents')).managedAgents(),
    listProjects: async () => (await import('./project-store')).list(),
    getDurableConfig: async (projectPath, agentId) => (await import('./agent-config')).getDurableConfig(projectPath, agentId),
    getProvider: async (id) => (await import('../orchestrators')).getProvider(id),
    resolveOrchestrator: async (projectPath, orchestrator) => {
      const mod = await import('./agent-system');
      return orchestrator !== undefined ? mod.resolveOrchestrator(projectPath, orchestrator) : mod.resolveOrchestrator(projectPath);
    },
    peekModelList: (provider) => provider.peekModels?.() ?? null,
    previewManagedSetup: async (params) => (await import('./managed-agents/delivery')).previewManagedSetup(params),
    runningSnapshotFor: async (projectPath, agentId) => (await import('./managed-agents')).runningSnapshotFor(projectPath, agentId),
    previewPlain: async (projectPath, agentId) => (await import('./managed-agents')).previewPlain(projectPath, agentId),
    previewConvert: async (projectPath, agentId) => (await import('./managed-agents/agents')).previewConvert(projectPath, agentId),
    managedRootExcludesInEffect: async (projectPath) => (await import('./managed-agents/git-excludes')).managedRootExcludesInEffect(projectPath),
    projectPartsInventory: async (service, projectPath) => (await import('./managed-agents/project-parts')).projectPartsInventory(service, projectPath),
    allProjectTemplates: async (service) => (await import('./managed-agents/project-templates')).allProjectTemplates(service),
    checkTemplateSettings: async (raw) => (await import('./managed-agents/service')).checkTemplateSettings(raw),
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const refuse = (status: number, error: string): ManagedReadsReply => ({ status, body: { error } });
const revoked = (): ManagedReadsReply => refuse(403, 'authorization_revoked');

function mapManagedError(err: unknown): ManagedReadsReply | null {
  // By the property, not the class name: the packaged build renames classes (#5393).
  if (!(err instanceof Error) || (err as { isManagedError?: unknown }).isManagedError !== true) return null;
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

function sanitizeDisplayPath(value: string): string {
  const clean = redactSecretValues(value);
  if (!clean.startsWith('~') && (path.isAbsolute(clean) || WINDOWS_ABS_RE.test(clean))) {
    const base = path.posix.basename(clean.replace(/\\/g, '/').replace(/\/+$/, ''));
    return clean.endsWith('/') ? `.../${base}/` : `.../${base}`;
  }
  return clean;
}

function sanitizeEmbeddedPaths(text: string): string {
  const clean = redactSecretValues(text);
  const noPosix = clean.replace(EMBEDDED_POSIX_PATH_RE, (_m, lead: string, abs: string) => `${lead}${sanitizeDisplayPath(abs)}`);
  return noPosix.replace(EMBEDDED_WIN_PATH_RE, (_m, lead: string, abs: string) => `${lead}${sanitizeDisplayPath(abs)}`);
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

function sanitizePreview(preview: ManagedPreview): ManagedPreview {
  return {
    ...preview,
    instructions: redactSecretValues(preview.instructions),
    ...(preview.rawInstructions !== undefined && { rawInstructions: redactSecretValues(preview.rawInstructions) }),
    ...(preview.settings && { settings: preview.settings.map((r) => ({ ...r, value: redactSecretValues(r.value) })) }),
    ...(preview.running && {
      running: {
        ...preview.running,
        instructions: redactSecretValues(preview.running.instructions),
        rawInstructions: redactSecretValues(preview.running.rawInstructions),
        settings: preview.running.settings.map((r) => ({ ...r, value: redactSecretValues(r.value) })),
        changes: preview.running.changes.map(sanitizeEmbeddedPaths),
      },
    }),
    blocks: preview.blocks.map((b) => ({ ...b, name: redactSecretValues(b.name) })),
    skills: preview.skills.map((s) => ({
      ...s,
      name: redactSecretValues(s.name),
      ...(s.projectOwn !== undefined && { projectOwn: redactSecretValues(s.projectOwn) }),
    })),
    mcps: preview.mcps.map((m) => ({ ...m, name: redactSecretValues(m.name) })),
    ...(preview.grantedSkipped && { grantedSkipped: preview.grantedSkipped.map(sanitizeEmbeddedPaths) }),
    ...(preview.notRead && { notRead: preview.notRead.map(sanitizeDisplayPath) }),
    ...(preview.alsoRead && { alsoRead: preview.alsoRead.map(sanitizeDisplayPath) }),
  };
}

function sanitizePlainPreview(preview: ManagedPlainPreview): ManagedPlainPreview {
  return {
    ...preview,
    instructions: {
      ...preview.instructions,
      before: preview.instructions.before
        ? { copy: sanitizeDisplayPath(preview.instructions.before.copy), result: redactSecretValues(preview.instructions.before.result) }
        : null,
      ...(preview.instructions.note !== undefined && { note: sanitizeEmbeddedPaths(preview.instructions.note) }),
    },
    mcp: preview.mcp
      ? { ...preview.mcp, ...(preview.mcp.note !== undefined && { note: sanitizeEmbeddedPaths(preview.mcp.note) }) }
      : null,
  };
}

function sanitizeConvertPreview(preview: ManagedConvertPreview): ManagedConvertPreview {
  return { ...preview, blocks: preview.blocks.map(redactSecretValues), notes: preview.notes.map(sanitizeEmbeddedPaths) };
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

function parseSetupInput(raw: unknown): RemoteManagedSetupInput | null {
  if (!isRecord(raw)) return null;
  for (const key of Object.keys(raw)) {
    if (!['blocks', 'skills', 'mcps', 'templateId'].includes(key)) return null;
  }
  const deduped: { blocks: string[]; skills: string[]; mcps: string[] } = { blocks: [], skills: [], mcps: [] };
  for (const key of ['blocks', 'skills', 'mcps'] as const) {
    const list = raw[key];
    if (!Array.isArray(list) || list.length > MANAGED_SETUP_MAX_PARTS * 2) return null;
    if (list.some((x) => !isValidManagedPartId(x))) return null;
    deduped[key] = [...new Set(list as string[])];
  }
  if (deduped.blocks.length + deduped.skills.length + deduped.mcps.length > MANAGED_SETUP_MAX_PARTS) return null;
  if (raw.templateId !== undefined && !isValidManagedPartId(raw.templateId)) return null;
  return {
    ...deduped,
    ...(typeof raw.templateId === 'string' && { templateId: raw.templateId }),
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

  async function findAgent(projectIdRaw: string, agentIdRaw: string): Promise<{ project?: Project; agent?: DurableAgentConfig; error?: ManagedReadsReply }> {
    const agentId = decodeSegment(agentIdRaw);
    if (!agentId || !isValidParityId(agentId)) return { error: refuse(400, 'invalid_id') };
    const found = await findProject(projectIdRaw);
    if (found.error || !found.project) return { error: found.error };
    const agent = await deps.getDurableConfig(found.project.path, agentId);
    if (!agent || isDisposedAgent(agent)) return { error: refuse(404, 'agent_not_found') };
    return { project: found.project, agent };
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

  async function preview(projectIdRaw: string, agentIdRaw: string, body: unknown, authorized: () => boolean): Promise<ManagedReadsReply> {
    if (!authorized()) return revoked();
    let setup: RemoteManagedSetupInput | undefined;
    if (body !== undefined && (!isRecord(body) || Object.keys(body).some((k) => k !== 'setup'))) return refuse(400, 'invalid_body');
    if (isRecord(body) && body.setup !== undefined) {
      const parsed = parseSetupInput(body.setup);
      if (!parsed) return refuse(400, 'invalid_body');
      setup = parsed;
    }
    const found = await findAgent(projectIdRaw, agentIdRaw);
    if (!authorized()) return revoked();
    if (found.error || !found.project || !found.agent) return found.error!;
    try {
      let provider: OrchestratorProvider | undefined;
      try { provider = await deps.resolveOrchestrator(found.project.path, found.agent.orchestrator); } catch {
        // telemetry-exempt: unresolved provider falls back to undefined, matching local preview IPC.
        provider = undefined;
      }
      const service = await deps.getService();
      const rendered = await deps.previewManagedSetup({
        service,
        projectPath: found.project.path,
        agent: found.agent,
        provider,
        ...(setup && { setup: { version: 1 as const, ...setup } }),
      });
      let running: ManagedRunningSnapshot | null = null;
      if (!setup) {
        try { running = await deps.runningSnapshotFor(found.project.path, found.agent.id); } catch {
          // telemetry-exempt: missing running snapshot omits running field, matching local preview IPC.
          running = null;
        }
      }
      if (!authorized()) return revoked();
      return cappedOk({ preview: sanitizePreview(running ? { ...rendered, running } : rendered) });
    } catch (err) {
      // telemetry-exempt: ManagedError maps to bounded HTTP status; unexpected errors rethrow to annex-server.
      return mapManagedError(err) ?? (() => { throw err; })();
    }
  }

  async function previewDraft(projectIdRaw: string, body: unknown, authorized: () => boolean): Promise<ManagedReadsReply> {
    if (!authorized()) return revoked();
    if (!isRecord(body) || Object.keys(body).some((k) => !['name', 'setup', 'settings'].includes(k))) return refuse(400, 'invalid_body');
    if (typeof body.name !== 'string' || body.name.length === 0 || body.name.length > 200) return refuse(400, 'invalid_body');
    const setup = parseSetupInput(body.setup);
    if (!setup) return refuse(400, 'invalid_body');
    let settings: ManagedTemplateSettings;
    try {
      settings = await deps.checkTemplateSettings(body.settings);
    } catch (err) {
      // telemetry-exempt: invalid template settings return a bounded 400 refusal.
      return mapManagedError(err) ?? refuse(400, 'invalid_body');
    }
    if (settings.orchestrator && !(await deps.getProvider(settings.orchestrator))) return refuse(400, 'invalid_body');
    const found = await findProject(projectIdRaw);
    if (!authorized()) return revoked();
    if (found.error || !found.project) return found.error!;
    try {
      const agent: DurableAgentConfig = {
        id: 'new-agent',
        name: body.name.trim() || 'new-agent',
        color: 'gray',
        createdAt: new Date().toISOString(),
        ...(settings.orchestrator && { orchestrator: settings.orchestrator }),
        ...(settings.model && settings.model !== 'default' && { model: settings.model }),
        ...(settings.effort && { effort: settings.effort }),
        ...(settings.access && { access: settings.access }),
        ...(settings.freeAgentMode && { freeAgentMode: true }),
        ...(settings.orchestration && { orchestration: settings.orchestration }),
        ...(settings.helperTemplateId && { helperTemplateId: settings.helperTemplateId }),
      };
      let provider: OrchestratorProvider | undefined;
      try { provider = await deps.resolveOrchestrator(found.project.path, agent.orchestrator); } catch {
        // telemetry-exempt: unresolved provider falls back to undefined, matching local preview-draft IPC.
        provider = undefined;
      }
      const service = await deps.getService();
      const rendered = await deps.previewManagedSetup({
        service,
        projectPath: found.project.path,
        agent,
        provider,
        setup: { version: 1 as const, ...setup },
        projectOwnFrom: found.project.path,
      });
      if (!authorized()) return revoked();
      return cappedOk({ preview: sanitizePreview(rendered) });
    } catch (err) {
      // telemetry-exempt: ManagedError maps to bounded HTTP status; unexpected errors rethrow to annex-server.
      return mapManagedError(err) ?? (() => { throw err; })();
    }
  }

  async function previewUnmanage(projectIdRaw: string, agentIdRaw: string, authorized: () => boolean): Promise<ManagedReadsReply> {
    if (!authorized()) return revoked();
    const found = await findAgent(projectIdRaw, agentIdRaw);
    if (!authorized()) return revoked();
    if (found.error || !found.project || !found.agent) return found.error!;
    try {
      const rendered = await deps.previewPlain(found.project.path, found.agent.id);
      if (!authorized()) return revoked();
      return cappedOk({ preview: sanitizePlainPreview(rendered) });
    } catch (err) {
      // telemetry-exempt: ManagedError maps to bounded HTTP status; unexpected errors rethrow to annex-server.
      return mapManagedError(err) ?? (() => { throw err; })();
    }
  }

  async function previewConvertRead(projectIdRaw: string, agentIdRaw: string, authorized: () => boolean): Promise<ManagedReadsReply> {
    if (!authorized()) return revoked();
    const found = await findAgent(projectIdRaw, agentIdRaw);
    if (!authorized()) return revoked();
    if (found.error || !found.project || !found.agent) return found.error!;
    try {
      const rendered = await deps.previewConvert(found.project.path, found.agent.id);
      if (!authorized()) return revoked();
      return cappedOk({ preview: sanitizeConvertPreview(rendered) });
    } catch (err) {
      // telemetry-exempt: ManagedError maps to bounded HTTP status; unexpected errors rethrow to annex-server.
      return mapManagedError(err) ?? (() => { throw err; })();
    }
  }

  async function personaCopies(projectIdRaw: string, agentIdRaw: string, authorized: () => boolean): Promise<ManagedReadsReply> {
    if (!authorized()) return revoked();
    const found = await findAgent(projectIdRaw, agentIdRaw);
    if (!authorized()) return revoked();
    if (found.error || !found.project || !found.agent) return found.error!;
    try {
      const service = await deps.getService();
      const list = await service.personaCopies(found.project.path, found.agent.id);
      if (!authorized()) return revoked();
      const copies: ManagedPersonaCopies[] = list.map((c) => ({ ...c, blockName: redactSecretValues(c.blockName) }));
      return cappedOk({ copies });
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
    preview,
    previewDraft,
    previewUnmanage,
    previewConvert: previewConvertRead,
    personaCopies,
  };
}

export function createDefaultAnnexManagedReadsHost() {
  return createAnnexManagedReadsHost(getDefaultDeps());
}
