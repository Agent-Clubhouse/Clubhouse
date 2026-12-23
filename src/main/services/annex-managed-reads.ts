/**
 * Host read handlers for read-only managed-library remote parity (#4662).
 *
 * Delegates to the same host services and validation rules as local IPC
 * handlers in src/main/ipc/managed-agents-handlers.ts while stripping local
 * filesystem paths, redacting secrets/credentials, bounding response sizes,
 * and loading managed-agents / provider services lazily via dynamic import.
 */
import { redactArgs, redactEnv, sanitizeDisplayPath, sanitizeEmbeddedPaths } from './annex-config-format';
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
import { answerWith, refuse, whileAuthorized, type ParityAccess } from './annex-parity-access';
import { bodyFields, cappedOk, idFrom, invalidBody, invalidQuery, queryValues } from './annex-parity-input';
import type { ParityReply } from './annex-parity-routes';

export type ManagedReadsReply = ParityReply;

const SECRET_FLAG_NAME_RE = /^(?:pass|pwd|pat|cred|creds|key)$/i;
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

function managedRefusal(err: unknown): ParityReply | undefined {
  // By the property, not the class name: the packaged build renames classes (#5393).
  if (!(err instanceof Error) || (err as { isManagedError?: unknown }).isManagedError !== true) return undefined;
  const code = (err as { code?: unknown }).code;
  if (typeof code !== 'string' || !MANAGED_ERROR_CODES.has(code as ManagedErrorCode)) return undefined;
  const status = code === 'not_found' ? 404
    : code === 'not_permitted' || code === 'builtin_read_only' ? 403
      : code === 'stale' || code === 'in_use' || code === 'name_taken' ? 409
        : code === 'failed' ? 500 : 400;
  return refuse(status, code);
}

function countFrom(raw: string | undefined, otherwise: number): number {
  if (raw === undefined) return otherwise;
  return /^(0|[1-9][0-9]{0,7})$/.test(raw) ? Number(raw) : invalidQuery();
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

function setupFrom(raw: unknown): RemoteManagedSetupInput {
  const { templateId, ...lists } = bodyFields(raw, ['blocks', 'skills', 'mcps', 'templateId']);
  const ids = (list: unknown): string[] => {
    if (!Array.isArray(list) || list.length > MANAGED_SETUP_MAX_PARTS * 2 || !list.every(isValidManagedPartId)) return invalidBody();
    return [...new Set(list as string[])];
  };
  const setup = { blocks: ids(lists.blocks), skills: ids(lists.skills), mcps: ids(lists.mcps) };
  if (setup.blocks.length + setup.skills.length + setup.mcps.length > MANAGED_SETUP_MAX_PARTS) return invalidBody();
  if (templateId === undefined) return setup;
  return isValidManagedPartId(templateId) ? { ...setup, templateId: templateId as string } : invalidBody();
}

type Step = ParityAccess['step'];

export function createAnnexManagedReadsHost(deps: AnnexManagedReadsDeps = getDefaultDeps()) {
  const maxBytes = deps.maxResponseBytes ?? MANAGED_READS_MAX_RESPONSE_BYTES;

  /** Answers with what `run` reads, or with the managed library's own refusal. */
  const read = (authorized: () => boolean, run: (step: Step) => Promise<unknown>): Promise<ParityReply> =>
    whileAuthorized(authorized, ({ step }) => step(async () => cappedOk(await run(step), maxBytes), managedRefusal));

  async function findProject(step: Step, projectIdRaw: string): Promise<Project> {
    const projectId = idFrom(projectIdRaw);
    const project = (await step(() => deps.listProjects())).find((p) => p.id === projectId);
    return project ?? answerWith(refuse(404, 'project_not_found'));
  }

  async function findAgent(step: Step, projectIdRaw: string, agentIdRaw: string): Promise<{ projectPath: string; agent: DurableAgentConfig }> {
    const agentId = idFrom(agentIdRaw);
    const { path: projectPath } = await findProject(step, projectIdRaw);
    const agent = await step(() => deps.getDurableConfig(projectPath, agentId));
    if (!agent || isDisposedAgent(agent)) return answerWith(refuse(404, 'agent_not_found'));
    return { projectPath, agent };
  }

  const libraryAndProjects = (step: Step) => step(() => Promise.all([deps.getService(), deps.listProjects()]));

  const listParts = (params: URLSearchParams, authorized: () => boolean) => read(authorized, async (step) => {
    const { kind, ...page } = queryValues(params, ['kind', 'offset', 'limit']);
    if (!isManagedPartKind(kind)) return invalidQuery();
    const offset = countFrom(page.offset, 0);
    const limit = countFrom(page.limit, MANAGED_PARTS_MAX_LIMIT);
    if (limit < 1 || limit > MANAGED_PARTS_MAX_LIMIT) return invalidQuery();
    const [service, projects] = await libraryAndProjects(step);
    const all = await step(() => service.listParts(kind as ManagedPartKind));
    const parts = all.slice(offset, offset + limit).map((p) => sanitizePartSummary(p, projects));
    const next = offset + parts.length < all.length ? offset + parts.length : null;
    return { kind, parts, total: all.length, offset, next };
  });

  const getPart = (partIdRaw: string, authorized: () => boolean) => read(authorized, async (step) => {
    const partId = idFrom(partIdRaw, isValidManagedPartId);
    const [service, projects] = await libraryAndProjects(step);
    return { part: sanitizePart(await step(() => service.getPart(partId)), projects) };
  });

  const consumers = (partIdRaw: string, authorized: () => boolean) => read(authorized, async (step) => {
    const partId = idFrom(partIdRaw, isValidManagedPartId);
    const [service, projects] = await libraryAndProjects(step);
    return { partId, consumers: mapConsumers(await step(() => service.consumers(partId)), projects) };
  });

  const modelEfforts = (params: URLSearchParams, authorized: () => boolean) => read(authorized, async (step) => {
    const { cli } = queryValues(params, ['cli']);
    if (!isValidManagedCliId(cli)) return invalidQuery();
    const provider = await step(() => deps.getProvider(cli as OrchestratorId));
    const efforts: Record<string, string[]> = {};
    for (const m of (provider && deps.peekModelList(provider))?.models ?? []) {
      if (m.efforts?.length) efforts[m.id] = [...m.efforts];
      if (m.isDefault) efforts.default = [...(m.efforts ?? [])];
    }
    return { cli, efforts };
  });

  const projectGitExcludes = (projectIdRaw: string, authorized: () => boolean) => read(authorized, async (step) => {
    const project = await findProject(step, projectIdRaw);
    return { projectId: project.id, excludes: await step(() => deps.managedRootExcludesInEffect(project.path)) };
  });

  const projectParts = (projectIdRaw: string, authorized: () => boolean) => read(authorized, async (step) => {
    const project = await findProject(step, projectIdRaw);
    const service = await step(() => deps.getService());
    return { inventory: sanitizeProjectParts(await step(() => deps.projectPartsInventory(service, project.path))) };
  });

  const projectTemplates = (authorized: () => boolean) => read(authorized, async (step) => {
    const service = await step(() => deps.getService());
    return { projects: (await step(() => deps.allProjectTemplates(service))).map(sanitizeProjectTemplates) };
  });

  /** An agent's setup as its CLI would get it. Its provider is left out when it can't be found, as in this computer's own preview. */
  async function rendered(step: Step, projectPath: string, agent: DurableAgentConfig, setup: RemoteManagedSetupInput | undefined, projectOwnFrom?: string): Promise<ManagedPreview> {
    const provider = await step(async () => {
      try { return await deps.resolveOrchestrator(projectPath, agent.orchestrator); } catch {
        // telemetry-exempt: unresolved provider falls back to undefined, matching local preview IPC.
        return undefined;
      }
    });
    const service = await step(() => deps.getService());
    return step(() => deps.previewManagedSetup({
      service, projectPath, agent, provider,
      ...(setup && { setup: { version: 1 as const, ...setup } }),
      ...(projectOwnFrom !== undefined && { projectOwnFrom }),
    }));
  }

  const preview = (projectIdRaw: string, agentIdRaw: string, body: unknown, authorized: () => boolean) => read(authorized, async (step) => {
    const given = body === undefined ? undefined : bodyFields(body, ['setup']).setup;
    const setup = given === undefined ? undefined : setupFrom(given);
    const { projectPath, agent } = await findAgent(step, projectIdRaw, agentIdRaw);
    const result = await rendered(step, projectPath, agent, setup);
    const running = setup ? null : await step(async () => {
      try { return await deps.runningSnapshotFor(projectPath, agent.id); } catch {
        // telemetry-exempt: missing running snapshot omits running field, matching local preview IPC.
        return null;
      }
    });
    return { preview: sanitizePreview(running ? { ...result, running } : result) };
  });

  const previewDraft = (projectIdRaw: string, body: unknown, authorized: () => boolean) => read(authorized, async (step) => {
    const { name, ...draft } = bodyFields(body, ['name', 'setup', 'settings']);
    if (typeof name !== 'string' || name.length === 0 || name.length > 200) return invalidBody();
    const setup = setupFrom(draft.setup);
    const settings = await step(() => deps.checkTemplateSettings(draft.settings), (err) => managedRefusal(err) ?? refuse(400, 'invalid_body'));
    if (settings.orchestrator && !(await step(() => deps.getProvider(settings.orchestrator)))) return invalidBody();
    const project = await findProject(step, projectIdRaw);
    const agent: DurableAgentConfig = {
      id: 'new-agent',
      name: name.trim() || 'new-agent',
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
    return { preview: sanitizePreview(await rendered(step, project.path, agent, setup, project.path)) };
  });

  const previewUnmanage = (projectIdRaw: string, agentIdRaw: string, authorized: () => boolean) => read(authorized, async (step) => {
    const { projectPath, agent } = await findAgent(step, projectIdRaw, agentIdRaw);
    return { preview: sanitizePlainPreview(await step(() => deps.previewPlain(projectPath, agent.id))) };
  });

  const previewConvertRead = (projectIdRaw: string, agentIdRaw: string, authorized: () => boolean) => read(authorized, async (step) => {
    const { projectPath, agent } = await findAgent(step, projectIdRaw, agentIdRaw);
    return { preview: sanitizeConvertPreview(await step(() => deps.previewConvert(projectPath, agent.id))) };
  });

  const personaCopies = (projectIdRaw: string, agentIdRaw: string, authorized: () => boolean) => read(authorized, async (step) => {
    const { projectPath, agent } = await findAgent(step, projectIdRaw, agentIdRaw);
    const service = await step(() => deps.getService());
    const list = await step(() => service.personaCopies(projectPath, agent.id));
    return { copies: list.map((c): ManagedPersonaCopies => ({ ...c, blockName: redactSecretValues(c.blockName) })) };
  });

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
