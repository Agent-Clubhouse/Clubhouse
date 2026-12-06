/**
 * Host write handlers for managed-library and template remote parity (#4662).
 *
 * Delegates to ManagedAgentsService with commit-time authorization
 * preconditions: revoking before commit aborts with 403 before disk mutation;
 * once a commit succeeds, in-memory/metadata follow-through always finishes and
 * post-commit revocation reports 409 committed.
 */
import * as path from 'path';
import { isDisposedAgent } from '../../shared/agent-helpers';
import type {
  ManagedErrorCode,
  ManagedPartConsumer,
  ManagedPartContent,
  ManagedPartSummary,
  ManagedSkillContent,
  ManagedMcpContent,
} from '../../shared/managed-agents-types';
import { isValidParityId } from '../../shared/remote-agent-parity';
import {
  isValidManagedPartId,
  type RemoteManagedPartConsumer,
  type RemoteManagedPartSummary,
} from '../../shared/remote-managed-reads';
import {
  MANAGED_WRITES_LIMITS,
  type RemoteCreateManagedPartInput,
  type RemoteDeleteManagedPartInput,
  type RemoteForkManagedPartInput,
  type RemoteRestorePartRevisionInput,
  type RemoteTemplateFromAgentInput,
  type RemoteUpdateManagedPartInput,
} from '../../shared/remote-managed-writes';
import type { DurableAgentConfig, Project } from '../../shared/types';
import { redactSecretValues } from '../telemetry/diag-redaction';
import type { AssetCatalogWritePrecondition } from './asset-catalog/store';
import type { ManagedAgentsService, ManagedPartWritePrecondition } from './managed-agents/service';
import type { SettingsCommitPrecondition } from './settings-store';

export interface ManagedWritesReply {
  status: number;
  body: unknown;
}

export const MANAGED_PARITY_COMMITTED_ERROR = 'managed_parity_committed_connection_changed';

const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;
const EMBEDDED_POSIX_PATH_RE = /(^|[\s('"`])((?:\/[A-Za-z0-9._@-]+){2,}\/?)/g;
const EMBEDDED_WIN_PATH_RE = /(^|[\s('"`])([A-Za-z]:\\(?:[^\s'"`),;:]+))/g;
const MAX_SKILL_FILES = 500;
const MAX_ERROR_MESSAGE_CHARS = 500;
const MANAGED_ERROR_CODES = new Set<ManagedErrorCode>([
  'not_found', 'stale', 'invalid', 'builtin_read_only', 'in_use', 'not_managed', 'not_permitted', 'name_taken', 'failed',
]);

export class ManagedParityRevokedError extends Error {
  constructor() {
    super('authorization_revoked');
    this.name = 'ManagedParityRevokedError';
  }
}

export interface AnnexManagedWritesDeps {
  getService: () => Promise<ManagedAgentsService>;
  listProjects: () => Promise<Project[]>;
  getDurableConfig: (projectPath: string, agentId: string) => Promise<DurableAgentConfig | null>;
  maxResponseBytes?: number;
}

function getDefaultDeps(): AnnexManagedWritesDeps {
  return {
    getService: async () => (await import('./managed-agents')).managedAgents(),
    listProjects: async () => (await import('./project-store')).list(),
    getDurableConfig: async (projectPath, agentId) => (await import('./agent-config')).getDurableConfig(projectPath, agentId),
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return !Object.keys(value).some((k) => PROTOTYPE_KEYS.has(k));
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(obj).every((k) => allowed.includes(k));
}

const refuse = (status: number, error: string, message?: string): ManagedWritesReply => ({
  status,
  body: message !== undefined ? { error, message } : { error },
});

const revoked = (): ManagedWritesReply => refuse(403, 'authorization_revoked');
const committedRevoked = (): ManagedWritesReply => ({
  status: 409,
  body: { error: MANAGED_PARITY_COMMITTED_ERROR, committed: true },
});

function sanitizeDisplayPath(value: string): string {
  const clean = redactSecretValues(value);
  if (!clean.startsWith('~') && (path.isAbsolute(clean) || WINDOWS_ABS_RE.test(clean))) {
    const base = path.posix.basename(clean.replace(/\\/g, '/').replace(/\/+$/, ''));
    return clean.endsWith('/') ? `.../${base}/` : `.../${base}`;
  }
  return clean;
}

export function sanitizeManagedErrorMessage(text: string): string {
  const clean = redactSecretValues(text);
  const noPosix = clean.replace(EMBEDDED_POSIX_PATH_RE, (_m, lead: string, abs: string) => `${lead}${sanitizeDisplayPath(abs)}`);
  const noPaths = noPosix.replace(EMBEDDED_WIN_PATH_RE, (_m, lead: string, abs: string) => `${lead}${sanitizeDisplayPath(abs)}`);
  return noPaths.length > MAX_ERROR_MESSAGE_CHARS ? `${noPaths.slice(0, MAX_ERROR_MESSAGE_CHARS - 3)}...` : noPaths;
}

export function mapManagedWriteError(err: unknown): ManagedWritesReply | null {
  if (!(err instanceof Error) || err.constructor?.name !== 'ManagedError') return null;
  const code = (err as { code?: unknown }).code;
  if (typeof code !== 'string' || !MANAGED_ERROR_CODES.has(code as ManagedErrorCode)) return null;
  const status = code === 'not_found' ? 404
    : code === 'not_permitted' || code === 'builtin_read_only' ? 403
      : code === 'stale' || code === 'in_use' || code === 'name_taken' ? 409
        : code === 'failed' ? 500 : 400;
  const message = err.message && err.message !== code ? sanitizeManagedErrorMessage(err.message) : undefined;
  return refuse(status, code, message);
}

function decodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    // telemetry-exempt: malformed URL segment maps to 400 invalid_id.
    return null;
  }
}

function normalizePath(p: string): string {
  return path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
}

export function mapConsumersForRemote(consumers: ManagedPartConsumer[], projects: Project[]): RemoteManagedPartConsumer[] {
  const byPath = new Map<string, Project>();
  for (const p of projects) byPath.set(normalizePath(p.path), p);
  const out: RemoteManagedPartConsumer[] = [];
  for (const c of consumers) {
    const project = byPath.get(normalizePath(c.projectPath));
    if (!project) continue;
    out.push({
      projectId: project.id,
      projectName: c.projectName,
      agentId: c.agentId,
      agentName: c.agentName,
      color: c.color,
      running: c.running,
    });
  }
  return out;
}

/** Keeps user-authored fields verbatim while mapping projectPath -> projectId so no host paths leak. */
export function mapPartSummaryForRemote(part: ManagedPartSummary, projects: Project[]): RemoteManagedPartSummary {
  return {
    ...part,
    usedBy: mapConsumersForRemote(part.usedBy, projects),
  };
}

export function createCommitTracker(authorized: () => boolean) {
  let committed = false;
  const assertPreCommit = (): void => {
    if (!committed && !authorized()) throw new ManagedParityRevokedError();
  };
  const markCommitted = (): void => {
    committed = true;
  };
  const catalog: AssetCatalogWritePrecondition = {
    check: assertPreCommit,
    committed: markCommitted,
  };
  const metadata: SettingsCommitPrecondition = {
    prepare: async () => { assertPreCommit(); },
    check: assertPreCommit,
    atomicCommitted: markCommitted,
  };
  return {
    isCommitted: () => committed,
    markCommitted,
    assertPreCommit,
    catalog,
    metadata,
    partPrecondition: (): ManagedPartWritePrecondition => ({ catalog, metadata }),
  };
}

function parsePartContent(raw: unknown): ManagedPartContent | null {
  if (!isPlainRecord(raw)) return null;
  if (raw.kind === 'block') {
    if (!hasOnlyKeys(raw, ['kind', 'content']) || typeof raw.content !== 'string') return null;
    return { kind: 'block', content: raw.content };
  }
  if (raw.kind === 'skill') {
    if (!hasOnlyKeys(raw, ['kind', 'skillName', 'files'])) return null;
    if (typeof raw.skillName !== 'string' || raw.skillName.length === 0 || raw.skillName.length > 128) return null;
    if (!Array.isArray(raw.files) || raw.files.length > MAX_SKILL_FILES) return null;
    const files: ManagedSkillContent['files'] = [];
    for (const item of raw.files) {
      if (!isPlainRecord(item) || !hasOnlyKeys(item, ['path', 'content', 'encoding', 'executable'])) return null;
      if (typeof item.path !== 'string' || item.path.length === 0 || item.path.length > 512) return null;
      if (typeof item.content !== 'string') return null;
      if (item.encoding !== undefined && item.encoding !== 'utf8' && item.encoding !== 'base64') return null;
      if (item.executable !== undefined && typeof item.executable !== 'boolean') return null;
      files.push({
        path: item.path,
        content: item.content,
        ...((item.encoding === 'utf8' || item.encoding === 'base64') && { encoding: item.encoding }),
        ...(typeof item.executable === 'boolean' && { executable: item.executable }),
      });
    }
    return { kind: 'skill', skillName: raw.skillName, files };
  }
  if (raw.kind === 'mcp') {
    if (!hasOnlyKeys(raw, ['kind', 'serverKey', 'transport', 'command', 'args', 'url', 'envVars', 'env'])) return null;
    if (typeof raw.serverKey !== 'string' || raw.serverKey.length === 0 || raw.serverKey.length > 128) return null;
    if (raw.transport !== 'stdio' && raw.transport !== 'http' && raw.transport !== 'sse') return null;
    if (raw.command !== undefined && (typeof raw.command !== 'string' || raw.command.length > 2048)) return null;
    if (raw.args !== undefined && (!Array.isArray(raw.args) || raw.args.length > 200 || raw.args.some((x) => typeof x !== 'string' || x.length > 4096))) return null;
    if (raw.url !== undefined && (typeof raw.url !== 'string' || raw.url.length > 4096)) return null;
    if (raw.envVars !== undefined && (!Array.isArray(raw.envVars) || raw.envVars.length > 200 || raw.envVars.some((x) => typeof x !== 'string' || x.length > 256))) return null;
    let env: Record<string, string> | undefined;
    if (raw.env !== undefined) {
      if (!isPlainRecord(raw.env)) return null;
      const entries = Object.entries(raw.env);
      if (entries.length > 200 || entries.some(([, v]) => typeof v !== 'string' || v.length > 4096)) return null;
      env = Object.fromEntries(entries) as Record<string, string>;
    }
    const mcp: ManagedMcpContent = {
      kind: 'mcp',
      serverKey: raw.serverKey,
      transport: raw.transport,
      ...(typeof raw.command === 'string' && { command: raw.command }),
      ...(Array.isArray(raw.args) && { args: [...(raw.args as string[])] }),
      ...(typeof raw.url === 'string' && { url: raw.url }),
      ...(Array.isArray(raw.envVars) && { envVars: [...(raw.envVars as string[])] }),
      ...(env !== undefined && { env }),
    };
    return mcp;
  }
  return null;
}

function parseCreatePartBody(raw: unknown): RemoteCreateManagedPartInput | null {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['name', 'description', 'content'])) return null;
  if (typeof raw.name !== 'string' || raw.name.length === 0 || raw.name.length > 200) return null;
  if (raw.description !== undefined && (typeof raw.description !== 'string' || raw.description.length > 2000)) return null;
  const content = parsePartContent(raw.content);
  if (!content) return null;
  return {
    name: raw.name,
    ...(typeof raw.description === 'string' && { description: raw.description }),
    content,
  };
}

function parseUpdatePartBody(raw: unknown): RemoteUpdateManagedPartInput | null {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['expectedRevision', 'expectedName', 'expectedDescription', 'name', 'description', 'content'])) return null;
  if (!Number.isSafeInteger(raw.expectedRevision) || (raw.expectedRevision as number) < 1) return null;
  if (raw.expectedName !== undefined && (typeof raw.expectedName !== 'string' || raw.expectedName.length > 200)) return null;
  if (raw.expectedDescription !== undefined && (typeof raw.expectedDescription !== 'string' || raw.expectedDescription.length > 2000)) return null;
  if (raw.name !== undefined && (typeof raw.name !== 'string' || raw.name.length > 200)) return null;
  if (raw.description !== undefined && (typeof raw.description !== 'string' || raw.description.length > 2000)) return null;
  let content: ManagedPartContent | undefined;
  if (raw.content !== undefined) {
    const parsed = parsePartContent(raw.content);
    if (!parsed) return null;
    content = parsed;
  }
  return {
    expectedRevision: raw.expectedRevision as number,
    ...(typeof raw.expectedName === 'string' && { expectedName: raw.expectedName }),
    ...(typeof raw.expectedDescription === 'string' && { expectedDescription: raw.expectedDescription }),
    ...(typeof raw.name === 'string' && { name: raw.name }),
    ...(typeof raw.description === 'string' && { description: raw.description }),
    ...(content !== undefined && { content }),
  };
}

function parseForkPartBody(raw: unknown): RemoteForkManagedPartInput | null {
  if (raw === undefined) return {};
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['agent', 'name'])) return null;
  let agent: { projectId: string; agentId: string } | undefined;
  if (raw.agent !== undefined) {
    if (!isPlainRecord(raw.agent) || !hasOnlyKeys(raw.agent, ['projectId', 'agentId'])) return null;
    if (!isValidParityId(raw.agent.projectId) || !isValidParityId(raw.agent.agentId)) return null;
    agent = { projectId: raw.agent.projectId, agentId: raw.agent.agentId };
  }
  if (raw.name !== undefined && (typeof raw.name !== 'string' || raw.name.length === 0 || raw.name.length > 200)) return null;
  return {
    ...(agent !== undefined && { agent }),
    ...(typeof raw.name === 'string' && { name: raw.name }),
  };
}

function parseDeletePartBody(raw: unknown): RemoteDeleteManagedPartInput | null {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['expectedRevision', 'mode'])) return null;
  if (!Number.isSafeInteger(raw.expectedRevision) || (raw.expectedRevision as number) < 1) return null;
  if (raw.mode !== 'copy' && raw.mode !== 'remove') return null;
  return { expectedRevision: raw.expectedRevision as number, mode: raw.mode };
}

function parseRestorePartRevisionBody(raw: unknown): RemoteRestorePartRevisionInput | null {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['revision', 'expectedRevision'])) return null;
  if (!Number.isSafeInteger(raw.revision) || (raw.revision as number) < 1) return null;
  if (!Number.isSafeInteger(raw.expectedRevision) || (raw.expectedRevision as number) < 1) return null;
  return { revision: raw.revision as number, expectedRevision: raw.expectedRevision as number };
}

function parseTemplateFromAgentBody(raw: unknown): RemoteTemplateFromAgentInput | null {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['name', 'description'])) return null;
  if (typeof raw.name !== 'string' || raw.name.length === 0 || raw.name.length > 200) return null;
  if (raw.description !== undefined && (typeof raw.description !== 'string' || raw.description.length > 2000)) return null;
  return {
    name: raw.name,
    ...(typeof raw.description === 'string' && { description: raw.description }),
  };
}

export function createAnnexManagedWritesHost(deps: AnnexManagedWritesDeps = getDefaultDeps()) {
  const maxBytes = deps.maxResponseBytes ?? MANAGED_WRITES_LIMITS.maxResponseBytes;

  function cappedOk(body: unknown): ManagedWritesReply {
    if (Buffer.byteLength(JSON.stringify(body), 'utf8') > maxBytes) return refuse(413, 'response_too_large');
    return { status: 200, body };
  }

  function handleWriteCatch(err: unknown, tracker: ReturnType<typeof createCommitTracker>, authorized: () => boolean): ManagedWritesReply {
    if (err instanceof ManagedParityRevokedError) return tracker.isCommitted() ? committedRevoked() : revoked();
    if (!authorized()) return tracker.isCommitted() ? committedRevoked() : revoked();
    const mapped = mapManagedWriteError(err);
    if (mapped) return mapped;
    throw err;
  }

  async function findProject(projectIdRaw: string): Promise<{ project?: Project; error?: ManagedWritesReply }> {
    const projectId = decodeSegment(projectIdRaw);
    if (!projectId || !isValidParityId(projectId)) return { error: refuse(400, 'invalid_id') };
    const project = (await deps.listProjects()).find((p) => p.id === projectId);
    if (!project) return { error: refuse(404, 'project_not_found') };
    return { project };
  }

  async function findAgent(projectIdRaw: string, agentIdRaw: string): Promise<{ project?: Project; agent?: DurableAgentConfig; error?: ManagedWritesReply }> {
    const agentId = decodeSegment(agentIdRaw);
    if (!agentId || !isValidParityId(agentId)) return { error: refuse(400, 'invalid_id') };
    const found = await findProject(projectIdRaw);
    if (found.error || !found.project) return { error: found.error };
    const agent = await deps.getDurableConfig(found.project.path, agentId);
    if (!agent || isDisposedAgent(agent)) return { error: refuse(404, 'agent_not_found') };
    return { project: found.project, agent };
  }

  async function createPart(body: unknown, authorized: () => boolean): Promise<ManagedWritesReply> {
    if (!authorized()) return revoked();
    const parsed = parseCreatePartBody(body);
    if (!parsed) return refuse(400, 'invalid_body');
    const tracker = createCommitTracker(authorized);
    try {
      const [service, projects] = await Promise.all([deps.getService(), deps.listProjects()]);
      const created = await service.createPart(parsed, undefined, tracker.partPrecondition());
      if (!authorized()) return committedRevoked();
      return cappedOk({ part: mapPartSummaryForRemote(created, projects) });
    } catch (err) {
      return handleWriteCatch(err, tracker, authorized);
    }
  }

  async function updatePart(partIdRaw: string, body: unknown, authorized: () => boolean): Promise<ManagedWritesReply> {
    if (!authorized()) return revoked();
    const partId = decodeSegment(partIdRaw);
    if (!partId || !isValidManagedPartId(partId)) return refuse(400, 'invalid_id');
    const parsed = parseUpdatePartBody(body);
    if (!parsed) return refuse(400, 'invalid_body');
    const tracker = createCommitTracker(authorized);
    try {
      const [service, projects] = await Promise.all([deps.getService(), deps.listProjects()]);
      const updated = await service.updatePart({ id: partId, ...parsed }, tracker.partPrecondition());
      if (!authorized()) return committedRevoked();
      return cappedOk({ part: mapPartSummaryForRemote(updated, projects) });
    } catch (err) {
      return handleWriteCatch(err, tracker, authorized);
    }
  }

  async function forkPart(partIdRaw: string, body: unknown, authorized: () => boolean): Promise<ManagedWritesReply> {
    if (!authorized()) return revoked();
    const partId = decodeSegment(partIdRaw);
    if (!partId || !isValidManagedPartId(partId)) return refuse(400, 'invalid_id');
    const parsed = parseForkPartBody(body);
    if (!parsed) return refuse(400, 'invalid_body');
    const tracker = createCommitTracker(authorized);
    try {
      let resolvedAgent: { projectPath: string; agentId: string } | undefined;
      if (parsed.agent) {
        const found = await findAgent(parsed.agent.projectId, parsed.agent.agentId);
        if (!authorized()) return revoked();
        if (found.error || !found.project || !found.agent) return found.error!;
        resolvedAgent = { projectPath: found.project.path, agentId: found.agent.id };
      }
      const [service, projects] = await Promise.all([deps.getService(), deps.listProjects()]);
      const forked = await service.forkPart(
        { id: partId, ...(resolvedAgent && { agent: resolvedAgent }), ...(parsed.name !== undefined && { name: parsed.name }) },
        tracker.partPrecondition(),
      );
      if (!authorized()) return committedRevoked();
      return cappedOk({ part: mapPartSummaryForRemote(forked, projects) });
    } catch (err) {
      return handleWriteCatch(err, tracker, authorized);
    }
  }

  async function deletePart(partIdRaw: string, body: unknown, authorized: () => boolean): Promise<ManagedWritesReply> {
    if (!authorized()) return revoked();
    const partId = decodeSegment(partIdRaw);
    if (!partId || !isValidManagedPartId(partId)) return refuse(400, 'invalid_id');
    const parsed = parseDeletePartBody(body);
    if (!parsed) return refuse(400, 'invalid_body');
    const tracker = createCommitTracker(authorized);
    try {
      const service = await deps.getService();
      await service.deletePart({ id: partId, expectedRevision: parsed.expectedRevision, mode: parsed.mode }, tracker.partPrecondition());
      if (!authorized()) return committedRevoked();
      return cappedOk({ deleted: true });
    } catch (err) {
      return handleWriteCatch(err, tracker, authorized);
    }
  }

  async function restorePartRevision(partIdRaw: string, body: unknown, authorized: () => boolean): Promise<ManagedWritesReply> {
    if (!authorized()) return revoked();
    const partId = decodeSegment(partIdRaw);
    if (!partId || !isValidManagedPartId(partId)) return refuse(400, 'invalid_id');
    const parsed = parseRestorePartRevisionBody(body);
    if (!parsed) return refuse(400, 'invalid_body');
    const tracker = createCommitTracker(authorized);
    try {
      const [service, projects] = await Promise.all([deps.getService(), deps.listProjects()]);
      const restored = await service.restorePartRevision(
        { id: partId, revision: parsed.revision, expectedRevision: parsed.expectedRevision },
        tracker.partPrecondition(),
      );
      if (!authorized()) return committedRevoked();
      return cappedOk({ part: mapPartSummaryForRemote(restored, projects) });
    } catch (err) {
      return handleWriteCatch(err, tracker, authorized);
    }
  }

  async function deleteTemplate(templateIdRaw: string, body: unknown, authorized: () => boolean): Promise<ManagedWritesReply> {
    if (!authorized()) return revoked();
    if (body !== undefined && (!isPlainRecord(body) || Object.keys(body).length > 0)) return refuse(400, 'invalid_body');
    const templateId = decodeSegment(templateIdRaw);
    if (!templateId || !isValidManagedPartId(templateId)) return refuse(400, 'invalid_id');
    const tracker = createCommitTracker(authorized);
    try {
      const service = await deps.getService();
      await service.deleteTemplate(templateId, tracker.metadata);
      if (!authorized()) return committedRevoked();
      return cappedOk({ deleted: true });
    } catch (err) {
      return handleWriteCatch(err, tracker, authorized);
    }
  }

  async function templateFromAgent(projectIdRaw: string, agentIdRaw: string, body: unknown, authorized: () => boolean): Promise<ManagedWritesReply> {
    if (!authorized()) return revoked();
    const parsed = parseTemplateFromAgentBody(body);
    if (!parsed) return refuse(400, 'invalid_body');
    const found = await findAgent(projectIdRaw, agentIdRaw);
    if (!authorized()) return revoked();
    if (found.error || !found.project || !found.agent) return found.error!;
    const tracker = createCommitTracker(authorized);
    try {
      const service = await deps.getService();
      const template = await service.templateFromAgent(found.project.path, found.agent.id, parsed.name, parsed.description ?? '', tracker.metadata);
      if (!authorized()) return committedRevoked();
      return cappedOk({ template });
    } catch (err) {
      return handleWriteCatch(err, tracker, authorized);
    }
  }

  return {
    createPart,
    updatePart,
    forkPart,
    deletePart,
    restorePartRevision,
    deleteTemplate,
    templateFromAgent,
  };
}

export function createDefaultAnnexManagedWritesHost() {
  return createAnnexManagedWritesHost(getDefaultDeps());
}
