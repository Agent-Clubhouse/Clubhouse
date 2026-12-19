/**
 * Host write handlers for managed-library and template remote parity (#4662).
 *
 * Delegates to ManagedAgentsService with commit-time authorization
 * preconditions: revoking before commit aborts with 403 before disk mutation;
 * once a commit succeeds, in-memory/metadata follow-through always finishes and
 * post-commit revocation reports 409 committed.
 */
import * as path from 'path';
import { isFixedGrant, isHelperControlRow, normalizeTemplateGrants, type TemplateGrant } from '../../shared/agent-grant-changes';
import type { GrantAction } from '../../shared/agent-grants';
import { isDisposedAgent } from '../../shared/agent-helpers';
import type {
  ManagedAgentSetup,
  ManagedErrorCode,
  ManagedPartConsumer,
  ManagedPartContent,
  ManagedPartSummary,
  ManagedSkillContent,
  ManagedMcpContent,
  ManagedPlainChoice,
  ManagedTemplate,
  ManagedTemplateSettings,
  ProjectPartChoice,
  ProjectPartReview,
  ProjectTemplateReview,
} from '../../shared/managed-agents-types';
import { IPC } from '../../shared/ipc-channels';
import { isValidParityId } from '../../shared/remote-agent-parity';
import {
  isValidManagedPartId,
  MANAGED_SETUP_MAX_PARTS,
  type RemoteManagedPartConsumer,
  type RemoteManagedPartSummary,
  type RemoteManagedSetupInput,
} from '../../shared/remote-managed-reads';
import {
  MANAGED_WRITES_LIMITS,
  type RemoteAddProjectPartInput,
  type RemoteAddProjectTemplateInput,
  type RemoteConvertManagedAgentInput,
  type RemoteCreatedManagedAgent,
  type RemoteCreateManagedAgentInput,
  type RemoteCreateManagedPartInput,
  type RemoteDeleteManagedPartInput,
  type RemoteForkManagedPartInput,
  type RemoteKeepProjectPartInput,
  type RemoteKeepProjectTemplateInput,
  type RemoteManagedTemplatePushTarget,
  type RemoteProjectTemplateReview,
  type RemoteRemovePersonaCopiesInput,
  type RemoteRestorePartRevisionInput,
  type RemoteReviewProjectPartInput,
  type RemoteReviewProjectTemplateInput,
  type RemoteTemplateFromAgentInput,
  type RemoteUpdateManagedPartInput,
  type RemoteUpdateProjectPartInput,
  type RemoteUpdateProjectTemplateInput,
} from '../../shared/remote-managed-writes';
import type { DurableAgentConfig, Project } from '../../shared/types';
import { redactSecretValues } from '../telemetry/diag-redaction';
import type { AgentConfigWritePrecondition, ManagedSetupCommitPrecondition } from './agent-config';
import { AgentNotFoundError, ManagedAgentClubhouseFeaturesError } from './agent-errors';
import type { AssetCatalogWritePrecondition } from './asset-catalog/store';
import type { CreateManagedAgentInput, ManagedAgentCommitHooks, PreparedManagedCreation } from './managed-agents/agents';
import type { UpdateProjectTemplateCommitPrecondition } from './managed-agents/project-templates';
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
  prepareManagedAgentCreation: (projectPath: string, input: CreateManagedAgentInput) => Promise<PreparedManagedCreation>;
  createManagedAgent: (
    projectPath: string,
    input: CreateManagedAgentInput,
    prepared: PreparedManagedCreation,
    commitHooks: ManagedAgentCommitHooks,
  ) => Promise<DurableAgentConfig>;
  withSwitchLock: <T>(agentId: string, fn: () => Promise<T>) => Promise<T>;
  convertToManaged: (
    projectPath: string,
    agentId: string,
    options: { keep: boolean; templateId?: string },
    commitHooks: ManagedAgentCommitHooks,
  ) => Promise<ManagedAgentSetup>;
  switchPlain: (
    projectPath: string,
    agentId: string,
    choice: ManagedPlainChoice,
    precondition: ManagedSetupCommitPrecondition,
  ) => Promise<void>;
  applyManagedSettings: (
    projectPath: string,
    agentId: string,
    settings: ManagedTemplateSettings,
    precondition: SettingsCommitPrecondition,
    agentPrecondition: ManagedSetupCommitPrecondition,
  ) => Promise<void>;
  setClubhouseFeatures: (
    projectPath: string,
    agentId: string,
    on: boolean,
    precondition: ManagedSetupCommitPrecondition,
  ) => Promise<void>;
  broadcastManagedChanged: () => Promise<void>;
  reviewProjectPart: (service: ManagedAgentsService, projectPath: string, key: string) => Promise<ProjectPartReview>;
  addProjectPart: (
    service: ManagedAgentsService,
    projectPath: string,
    key: string,
    hash: string,
    choice: ProjectPartChoice,
    precondition: ManagedPartWritePrecondition,
  ) => Promise<ManagedPartSummary>;
  updateProjectPart: (
    service: ManagedAgentsService,
    projectPath: string,
    partId: string,
    expectedRevision: number,
    hash: string,
    precondition: ManagedPartWritePrecondition,
  ) => Promise<ManagedPartSummary>;
  keepProjectPart: (
    service: ManagedAgentsService,
    projectPath: string,
    partId: string,
    hash: string,
    precondition: SettingsCommitPrecondition,
  ) => Promise<void>;
  reviewProjectTemplate: (service: ManagedAgentsService, projectPath: string, key: string, approvePermissions: boolean) => Promise<ProjectTemplateReview>;
  addProjectTemplate: (
    service: ManagedAgentsService,
    projectPath: string,
    key: string,
    hash: string,
    choice: { name: string; approvePermissions: boolean },
    precondition: SettingsCommitPrecondition,
  ) => Promise<ManagedTemplate>;
  updateProjectTemplate: (
    service: ManagedAgentsService,
    projectPath: string,
    templateId: string,
    hash: string,
    choice: { approvePermissions: boolean; targets: Array<{ projectPath: string; agentId: string }> },
    commitPrecondition: UpdateProjectTemplateCommitPrecondition,
  ) => Promise<{ failed: Array<{ agentId: string; message: string }> }>;
  keepProjectTemplate: (
    service: ManagedAgentsService,
    projectPath: string,
    templateId: string,
    hash: string,
    precondition: SettingsCommitPrecondition,
  ) => Promise<void>;
  maxResponseBytes?: number;
  now?: () => number;
}

function getDefaultDeps(): AnnexManagedWritesDeps {
  return {
    getService: async () => (await import('./managed-agents')).managedAgents(),
    listProjects: async () => (await import('./project-store')).list(),
    getDurableConfig: async (projectPath, agentId) => (await import('./agent-config')).getDurableConfig(projectPath, agentId),
    prepareManagedAgentCreation: async (projectPath, input) => (await import('./managed-agents/agents')).prepareManagedAgentCreation(projectPath, input),
    createManagedAgent: async (projectPath, input, prepared, commitHooks) => (
      (await import('./managed-agents/agents')).createManagedAgent(projectPath, input, undefined, prepared, commitHooks)
    ),
    withSwitchLock: async (agentId, fn) => (await import('./managed-agents/auto-migrate')).withSwitchLock(agentId, fn),
    convertToManaged: async (projectPath, agentId, options, commitHooks) => (
      (await import('./managed-agents/agents')).convertToManaged(projectPath, agentId, options, commitHooks)
    ),
    switchPlain: async (projectPath, agentId, choice, precondition) => (
      (await import('./managed-agents')).switchPlain(projectPath, agentId, choice, precondition)
    ),
    applyManagedSettings: async (projectPath, agentId, settings, precondition, agentPrecondition) => (
      (await import('./managed-agents/agents')).applyManagedSettings(projectPath, agentId, settings, precondition, agentPrecondition)
    ),
    setClubhouseFeatures: async (projectPath, agentId, on, precondition) => (
      (await import('./agent-config')).setClubhouseFeatures(projectPath, agentId, on, precondition)
    ),
    broadcastManagedChanged: async () => {
      (await import('../util/ipc-broadcast')).broadcastToAllWindows(IPC.MANAGED.CHANGED);
    },
    reviewProjectPart: async (service, projectPath, key) => (
      (await import('./managed-agents/project-parts')).reviewProjectPart(service, projectPath, key)
    ),
    addProjectPart: async (service, projectPath, key, hash, choice, precondition) => (
      (await import('./managed-agents/project-parts')).addProjectPart(service, projectPath, key, hash, choice, precondition)
    ),
    updateProjectPart: async (service, projectPath, partId, expectedRevision, hash, precondition) => (
      (await import('./managed-agents/project-parts')).updateProjectPart(service, projectPath, partId, expectedRevision, hash, precondition)
    ),
    keepProjectPart: async (service, projectPath, partId, hash, precondition) => (
      (await import('./managed-agents/project-parts')).keepProjectPart(service, projectPath, partId, hash, precondition)
    ),
    reviewProjectTemplate: async (service, projectPath, key, approvePermissions) => (
      (await import('./managed-agents/project-templates')).reviewProjectTemplate(service, projectPath, key, approvePermissions)
    ),
    addProjectTemplate: async (service, projectPath, key, hash, choice, precondition) => (
      (await import('./managed-agents/project-templates')).addProjectTemplate(service, projectPath, key, hash, choice, precondition)
    ),
    updateProjectTemplate: async (service, projectPath, templateId, hash, choice, commitPrecondition) => (
      (await import('./managed-agents/project-templates')).updateProjectTemplate(service, projectPath, templateId, hash, choice, undefined, commitPrecondition)
    ),
    keepProjectTemplate: async (service, projectPath, templateId, hash, precondition) => (
      (await import('./managed-agents/project-templates')).keepProjectTemplate(service, projectPath, templateId, hash, precondition)
    ),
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
  if (!(err instanceof Error)) return null;
  if ((err as { isManagedError?: unknown }).isManagedError === true) {
    const code = (err as { code?: unknown }).code;
    if (typeof code !== 'string' || !MANAGED_ERROR_CODES.has(code as ManagedErrorCode)) return null;
    const status = code === 'not_found' ? 404
      : code === 'not_permitted' || code === 'builtin_read_only' ? 403
        : code === 'stale' || code === 'in_use' || code === 'name_taken' ? 409
          : code === 'failed' ? 500 : 400;
    const message = err.message && err.message !== code ? sanitizeManagedErrorMessage(err.message) : undefined;
    return refuse(status, code, message);
  }
  const tagged = (err as { code?: unknown }).code;
  if (tagged === 'validation') {
    return refuse(400, 'invalid', err.message ? sanitizeManagedErrorMessage(err.message) : undefined);
  }
  return null;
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
  const setupPrecondition: ManagedSetupCommitPrecondition = {
    prepare: async () => { assertPreCommit(); },
    check: () => { assertPreCommit(); },
    accepted: markCommitted,
  };
  const writePrecondition: AgentConfigWritePrecondition = {
    check: assertPreCommit,
    committed: markCommitted,
  };
  const commitHooks: ManagedAgentCommitHooks = {
    assertBeforeWrite: assertPreCommit,
    writePrecondition,
    setupPrecondition,
    onCommitted: markCommitted,
  };
  return {
    isCommitted: () => committed,
    markCommitted,
    assertPreCommit,
    catalog,
    metadata,
    setupPrecondition,
    writePrecondition,
    commitHooks,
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

const SETTINGS_ALLOWED_KEYS = [
  'orchestrator', 'model', 'effort', 'contextWindow', 'sandbox', 'approvalPolicy',
  'access', 'freeAgentMode', 'orchestration', 'idleSleep', 'helperTemplateId', 'grants',
] as const;

function parseSetupInput(raw: unknown): RemoteManagedSetupInput | null {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['blocks', 'skills', 'mcps', 'templateId'])) return null;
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

const MAX_CREATION_REQUEST_CACHE = 64;
const CREATION_REQUEST_TTL_MS = 10 * 60 * 1000;

function isDroppedQuietlyGrant(g: unknown, forPush: boolean): boolean {
  if (!isPlainRecord(g) || !hasOnlyKeys(g, ['action', 'target', 'mode'])) return false;
  const e = g as { action?: GrantAction; target?: TemplateGrant['target']; mode?: unknown };
  if (e.mode !== 'allow' && e.mode !== 'ask' && e.mode !== 'off' && !(forPush && e.mode === null)) return false;
  return !!e.action && !!e.target && typeof e.target === 'object' && !Array.isArray(e.target)
    && (isFixedGrant(e as TemplateGrant) || isHelperControlRow(e as TemplateGrant));
}

function isValidTemplateGrantEntry(g: unknown, forPush: boolean): boolean {
  if (!isPlainRecord(g) || !hasOnlyKeys(g, ['action', 'target', 'mode'])) return false;
  return normalizeTemplateGrants([g], forPush)?.length === 1 || isDroppedQuietlyGrant(g, forPush);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((k) => record[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(',')}}`;
}

function creationRequestBodyFingerprint(parsed: RemoteCreateManagedAgentInput): string {
  return canonicalJson({
    name: parsed.name,
    color: parsed.color,
    templateId: parsed.templateId ?? null,
    setup: parsed.setup ?? null,
    settings: parsed.settings ?? null,
  });
}

function parseManagedSettingsShape(raw: unknown, allowNullModel: boolean): ManagedTemplateSettings | null {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, SETTINGS_ALLOWED_KEYS)) return null;
  if (raw.orchestrator !== undefined && (typeof raw.orchestrator !== 'string' || raw.orchestrator.length === 0 || raw.orchestrator.length > 64)) return null;
  if (raw.model !== undefined) {
    const validModel = typeof raw.model === 'string' && raw.model.length <= 200;
    if (!validModel && !(allowNullModel && raw.model === null)) return null;
  }
  if (raw.effort !== undefined && raw.effort !== null && (typeof raw.effort !== 'string' || raw.effort.length === 0 || raw.effort.length > 64)) return null;
  if (raw.contextWindow !== undefined && raw.contextWindow !== null && (typeof raw.contextWindow !== 'string' || raw.contextWindow.length === 0 || raw.contextWindow.length > 512)) return null;
  if (raw.sandbox !== undefined && raw.sandbox !== null && (typeof raw.sandbox !== 'string' || raw.sandbox.length === 0 || raw.sandbox.length > 64)) return null;
  if (raw.approvalPolicy !== undefined && raw.approvalPolicy !== null && (typeof raw.approvalPolicy !== 'string' || raw.approvalPolicy.length === 0 || raw.approvalPolicy.length > 64)) return null;
  if (raw.access !== undefined && (typeof raw.access !== 'string' || raw.access.length === 0 || raw.access.length > 64)) return null;
  if (raw.freeAgentMode !== undefined && typeof raw.freeAgentMode !== 'boolean') return null;
  if (raw.orchestration !== undefined && !isPlainRecord(raw.orchestration)) return null;
  if (raw.idleSleep !== undefined && raw.idleSleep !== null && raw.idleSleep !== 'never' && (typeof raw.idleSleep !== 'number' || !Number.isFinite(raw.idleSleep))) return null;
  if (raw.helperTemplateId !== undefined && raw.helperTemplateId !== null && (typeof raw.helperTemplateId !== 'string' || raw.helperTemplateId.length > 128)) return null;
  if (raw.grants !== undefined) {
    if (!Array.isArray(raw.grants) || raw.grants.length > 200) return null;
    if (!raw.grants.every((g) => isValidTemplateGrantEntry(g, allowNullModel))) return null;
  }
  return raw as ManagedTemplateSettings;
}

function parseCreateAgentBody(raw: unknown): RemoteCreateManagedAgentInput | null {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['name', 'color', 'templateId', 'setup', 'settings', 'creationRequestId'])) return null;
  if (typeof raw.name !== 'string' || raw.name.length === 0 || raw.name.length > 200) return null;
  if (typeof raw.color !== 'string' || raw.color.length === 0 || raw.color.length > 64) return null;
  if (raw.templateId !== undefined && !isValidManagedPartId(raw.templateId)) return null;
  if (raw.creationRequestId !== undefined && (typeof raw.creationRequestId !== 'string' || raw.creationRequestId.length === 0 || raw.creationRequestId.length > 128)) return null;
  let setup: RemoteManagedSetupInput | undefined;
  if (raw.setup !== undefined) {
    const parsed = parseSetupInput(raw.setup);
    if (!parsed) return null;
    setup = parsed;
  }
  let settings: ManagedTemplateSettings | undefined;
  if (raw.settings !== undefined) {
    const parsedSettings = parseManagedSettingsShape(raw.settings, false);
    if (!parsedSettings) return null;
    settings = parsedSettings;
  }
  return {
    name: raw.name,
    color: raw.color,
    ...(typeof raw.templateId === 'string' && { templateId: raw.templateId }),
    ...(typeof raw.creationRequestId === 'string' && { creationRequestId: raw.creationRequestId }),
    ...(setup !== undefined && { setup }),
    ...(settings !== undefined && { settings }),
  };
}

function parseConvertAgentBody(raw: unknown): RemoteConvertManagedAgentInput | null {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['keep', 'templateId'])) return null;
  if (typeof raw.keep !== 'boolean') return null;
  if (raw.templateId !== undefined && !isValidManagedPartId(raw.templateId)) return null;
  return {
    keep: raw.keep,
    ...(typeof raw.templateId === 'string' && { templateId: raw.templateId }),
  };
}

function parseUnmanageBody(raw: unknown): ManagedPlainChoice | null {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['token', 'restoreInstructions', 'restoreMcp'])) return null;
  if (typeof raw.token !== 'string' || raw.token.length === 0 || raw.token.length > 128) return null;
  if (raw.restoreInstructions !== undefined && typeof raw.restoreInstructions !== 'boolean') return null;
  if (raw.restoreMcp !== undefined && typeof raw.restoreMcp !== 'boolean') return null;
  return {
    token: raw.token,
    ...(typeof raw.restoreInstructions === 'boolean' && { restoreInstructions: raw.restoreInstructions }),
    ...(typeof raw.restoreMcp === 'boolean' && { restoreMcp: raw.restoreMcp }),
  };
}

function parseRemovePersonaCopiesBody(raw: unknown): RemoteRemovePersonaCopiesInput | null {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['id', 'expectedRevision', 'expectedRemoved'])) return null;
  if (!isValidManagedPartId(raw.id)) return null;
  if (!Number.isSafeInteger(raw.expectedRevision) || (raw.expectedRevision as number) < 1) return null;
  if (!Number.isSafeInteger(raw.expectedRemoved) || (raw.expectedRemoved as number) < 1) return null;
  return {
    id: raw.id,
    expectedRevision: raw.expectedRevision as number,
    expectedRemoved: raw.expectedRemoved as number,
  };
}

function isRepoKey(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 160;
}

function isRepoHash(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

function parseReviewProjectPartBody(raw: unknown): RemoteReviewProjectPartInput | null {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['key']) || !isRepoKey(raw.key)) return null;
  return { key: raw.key };
}

function parseAddProjectPartBody(raw: unknown): RemoteAddProjectPartInput | null {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['key', 'hash', 'choice'])) return null;
  if (!isRepoKey(raw.key) || !isRepoHash(raw.hash) || !isPlainRecord(raw.choice)) return null;
  if (raw.choice.mode === 'copy' && hasOnlyKeys(raw.choice, ['mode', 'name']) && typeof raw.choice.name === 'string' && raw.choice.name.length <= 200) {
    return { key: raw.key, hash: raw.hash, choice: { mode: 'copy', name: raw.choice.name } };
  }
  if (raw.choice.mode === 'reuse' && hasOnlyKeys(raw.choice, ['mode', 'partId']) && isValidManagedPartId(raw.choice.partId)) {
    return { key: raw.key, hash: raw.hash, choice: { mode: 'reuse', partId: raw.choice.partId } };
  }
  return null;
}

function parseUpdateProjectPartBody(raw: unknown): RemoteUpdateProjectPartInput | null {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['expectedRevision', 'hash'])) return null;
  if (!Number.isSafeInteger(raw.expectedRevision) || (raw.expectedRevision as number) < 0) return null;
  if (!isRepoHash(raw.hash)) return null;
  return { expectedRevision: raw.expectedRevision as number, hash: raw.hash };
}

function parseKeepHashBody(raw: unknown): RemoteKeepProjectPartInput | RemoteKeepProjectTemplateInput | null {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['hash']) || !isRepoHash(raw.hash)) return null;
  return { hash: raw.hash };
}

function parseReviewProjectTemplateBody(raw: unknown): RemoteReviewProjectTemplateInput | null {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['key', 'approvePermissions'])) return null;
  if (!isRepoKey(raw.key) || typeof raw.approvePermissions !== 'boolean') return null;
  return { key: raw.key, approvePermissions: raw.approvePermissions };
}

function parseAddProjectTemplateBody(raw: unknown): RemoteAddProjectTemplateInput | null {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['key', 'hash', 'choice'])) return null;
  if (!isRepoKey(raw.key) || !isRepoHash(raw.hash) || !isPlainRecord(raw.choice)) return null;
  if (!hasOnlyKeys(raw.choice, ['name', 'approvePermissions'])) return null;
  if (typeof raw.choice.name !== 'string' || raw.choice.name.length > 200 || typeof raw.choice.approvePermissions !== 'boolean') return null;
  return {
    key: raw.key,
    hash: raw.hash,
    choice: { name: raw.choice.name, approvePermissions: raw.choice.approvePermissions },
  };
}

function parseUpdateProjectTemplateBody(raw: unknown): RemoteUpdateProjectTemplateInput | null {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ['hash', 'choice'])) return null;
  if (!isRepoHash(raw.hash) || !isPlainRecord(raw.choice)) return null;
  if (!hasOnlyKeys(raw.choice, ['approvePermissions', 'targets'])) return null;
  if (typeof raw.choice.approvePermissions !== 'boolean' || !Array.isArray(raw.choice.targets) || raw.choice.targets.length > 500) return null;
  const targets: Array<{ projectId: string; agentId: string }> = [];
  for (const t of raw.choice.targets) {
    if (!isPlainRecord(t) || !hasOnlyKeys(t, ['projectId', 'agentId'])) return null;
    if (!isValidParityId(t.projectId) || !isValidParityId(t.agentId)) return null;
    targets.push({ projectId: t.projectId, agentId: t.agentId });
  }
  return { hash: raw.hash, choice: { approvePermissions: raw.choice.approvePermissions, targets } };
}

function mapTemplateReviewForRemote(review: ProjectTemplateReview, projects: Project[]): RemoteProjectTemplateReview {
  if (!review.push) {
    const { push: _omit, ...rest } = review;
    return rest;
  }
  const byPath = new Map<string, Project>();
  for (const p of projects) byPath.set(normalizePath(p.path), p);
  const targets: RemoteManagedTemplatePushTarget[] = [];
  for (const t of review.push.targets) {
    const project = byPath.get(normalizePath(t.projectPath));
    if (!project) continue;
    const { projectPath: _omitPath, ...rest } = t;
    targets.push({ ...rest, projectId: project.id });
  }
  return {
    ...review,
    push: { changes: review.push.changes, targets },
  };
}

export function createAnnexManagedWritesHost(overrides: Partial<AnnexManagedWritesDeps> = {}) {
  const deps: AnnexManagedWritesDeps = { ...getDefaultDeps(), ...overrides };
  const maxBytes = deps.maxResponseBytes ?? MANAGED_WRITES_LIMITS.maxResponseBytes;
  const now = deps.now ?? Date.now;
  interface CreationRequestEntry {
    promise: Promise<RemoteCreatedManagedAgent>;
    committed: () => boolean;
    bodyFingerprint: string;
    createdAtMs: number;
  }
  const creationRequests = new Map<string, CreationRequestEntry>();

  function pruneExpiredCreationRequests(currentMs: number): void {
    for (const [key, entry] of creationRequests) {
      if (currentMs - entry.createdAtMs >= CREATION_REQUEST_TTL_MS) {
        creationRequests.delete(key);
      }
    }
  }

  function rememberCreationRequest(key: string, entry: CreationRequestEntry): void {
    pruneExpiredCreationRequests(entry.createdAtMs);
    creationRequests.set(key, entry);
    while (creationRequests.size > MAX_CREATION_REQUEST_CACHE) {
      const oldest = creationRequests.keys().next().value;
      if (oldest === undefined) break;
      creationRequests.delete(oldest);
    }
  }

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

  async function createAgent(
    projectIdRaw: string,
    body: unknown,
    authorized: () => boolean,
    peerFingerprint?: string,
  ): Promise<ManagedWritesReply> {
    if (!authorized()) return revoked();
    const parsed = parseCreateAgentBody(body);
    if (!parsed) return refuse(400, 'invalid_body');
    const found = await findProject(projectIdRaw);
    if (!authorized()) return revoked();
    if (found.error || !found.project) return found.error!;
    const currentMs = now();
    const requestKey = parsed.creationRequestId
      ? `${peerFingerprint ?? ''}\0${found.project.id}\0${parsed.creationRequestId}`
      : null;
    const bodyFingerprint = requestKey ? creationRequestBodyFingerprint(parsed) : '';
    if (requestKey) {
      pruneExpiredCreationRequests(currentMs);
      const existing = creationRequests.get(requestKey);
      if (existing) {
        if (existing.bodyFingerprint !== bodyFingerprint) {
          return refuse(409, 'creation_request_conflict');
        }
        try {
          const remoteAgent = await existing.promise;
          if (!authorized()) return existing.committed() ? committedRevoked() : revoked();
          return cappedOk({ agent: remoteAgent });
        } catch (err) {
          if (err instanceof ManagedParityRevokedError || !authorized()) {
            return existing.committed() ? committedRevoked() : revoked();
          }
          const mapped = mapManagedWriteError(err);
          if (mapped) return mapped;
          throw err;
        }
      }
    }
    const input: CreateManagedAgentInput = { ...parsed };
    const tracker = createCommitTracker(authorized);
    const run = (async (): Promise<RemoteCreatedManagedAgent> => {
      const prepared = await deps.prepareManagedAgentCreation(found.project!.path, input);
      if (!authorized()) throw new ManagedParityRevokedError();
      const created = await deps.createManagedAgent(found.project!.path, input, prepared, tracker.commitHooks);
      const { worktreePath: _omitWorktree, ...remoteAgent } = created;
      return remoteAgent;
    })();
    if (requestKey) {
      rememberCreationRequest(requestKey, {
        promise: run,
        committed: tracker.isCommitted,
        bodyFingerprint,
        createdAtMs: currentMs,
      });
    }
    try {
      const remoteAgent = await run;
      if (!authorized()) return committedRevoked();
      return cappedOk({ agent: remoteAgent });
    } catch (err) {
      if (requestKey) creationRequests.delete(requestKey);
      return handleWriteCatch(err, tracker, authorized);
    }
  }

  async function convertAgent(projectIdRaw: string, agentIdRaw: string, body: unknown, authorized: () => boolean): Promise<ManagedWritesReply> {
    if (!authorized()) return revoked();
    const parsed = parseConvertAgentBody(body);
    if (!parsed) return refuse(400, 'invalid_body');
    const found = await findAgent(projectIdRaw, agentIdRaw);
    if (!authorized()) return revoked();
    if (found.error || !found.project || !found.agent) return found.error!;
    const tracker = createCommitTracker(authorized);
    try {
      const setup = await deps.withSwitchLock(found.agent.id, () =>
        deps.convertToManaged(
          found.project!.path,
          found.agent!.id,
          { keep: parsed.keep, ...(parsed.templateId !== undefined && { templateId: parsed.templateId }) },
          tracker.commitHooks,
        ),
      );
      if (!authorized()) return committedRevoked();
      return cappedOk({ setup });
    } catch (err) {
      return handleWriteCatch(err, tracker, authorized);
    }
  }

  async function unmanageAgent(projectIdRaw: string, agentIdRaw: string, body: unknown, authorized: () => boolean): Promise<ManagedWritesReply> {
    if (!authorized()) return revoked();
    const parsed = parseUnmanageBody(body);
    if (!parsed) return refuse(400, 'invalid_body');
    const found = await findAgent(projectIdRaw, agentIdRaw);
    if (!authorized()) return revoked();
    if (found.error || !found.project || !found.agent) return found.error!;
    const tracker = createCommitTracker(authorized);
    try {
      await deps.switchPlain(found.project.path, found.agent.id, parsed, tracker.setupPrecondition);
      if (!authorized()) return committedRevoked();
      return cappedOk({ unmanaged: true });
    } catch (err) {
      return handleWriteCatch(err, tracker, authorized);
    }
  }

  async function applySettings(projectIdRaw: string, agentIdRaw: string, body: unknown, authorized: () => boolean): Promise<ManagedWritesReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(body) || !hasOnlyKeys(body, ['settings'])) {
      return refuse(400, 'invalid_body');
    }
    const settings = parseManagedSettingsShape(body.settings, true);
    if (!settings) return refuse(400, 'invalid_body');
    // View removals require the full template operation's original read and explicit null row.
    if (settings.grants?.some(g => g.action === 'connection.read' && g.mode === null)) return refuse(400, 'invalid_body', 'Update Clubhouse on the other computer to change who can view connections.');
    const found = await findAgent(projectIdRaw, agentIdRaw);
    if (!authorized()) return revoked();
    if (found.error || !found.project || !found.agent) return found.error!;
    const tracker = createCommitTracker(authorized);
    try {
      await deps.applyManagedSettings(found.project.path, found.agent.id, settings, tracker.metadata, tracker.setupPrecondition);
      if (!authorized()) return committedRevoked();
      return cappedOk({ applied: true });
    } catch (err) {
      return handleWriteCatch(err, tracker, authorized);
    }
  }

  async function setClubhouseFeatures(projectIdRaw: string, agentIdRaw: string, body: unknown, authorized: () => boolean): Promise<ManagedWritesReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(body) || !hasOnlyKeys(body, ['on']) || typeof body.on !== 'boolean') {
      return refuse(400, 'invalid_body');
    }
    const found = await findAgent(projectIdRaw, agentIdRaw);
    if (!authorized()) return revoked();
    if (found.error || !found.project || !found.agent) return found.error!;
    const tracker = createCommitTracker(authorized);
    try {
      await deps.setClubhouseFeatures(found.project.path, found.agent.id, body.on, tracker.setupPrecondition);
      // Always finish in-memory/window follow-through once committed, matching local IPC.
      await deps.broadcastManagedChanged();
      if (!authorized()) return committedRevoked();
      return cappedOk({ on: body.on });
    } catch (err) {
      if (err instanceof ManagedParityRevokedError || !authorized()) {
        return tracker.isCommitted() ? committedRevoked() : revoked();
      }
      if (err instanceof AgentNotFoundError) return refuse(404, 'agent_not_found');
      if (err instanceof ManagedAgentClubhouseFeaturesError) {
        return refuse(400, 'invalid', sanitizeManagedErrorMessage(err.message));
      }
      return handleWriteCatch(err, tracker, authorized);
    }
  }

  async function removePersonaCopies(projectIdRaw: string, agentIdRaw: string, body: unknown, authorized: () => boolean): Promise<ManagedWritesReply> {
    if (!authorized()) return revoked();
    const parsed = parseRemovePersonaCopiesBody(body);
    if (!parsed) return refuse(400, 'invalid_body');
    const found = await findAgent(projectIdRaw, agentIdRaw);
    if (!authorized()) return revoked();
    if (found.error || !found.project || !found.agent) return found.error!;
    const tracker = createCommitTracker(authorized);
    try {
      const service = await deps.getService();
      const removal = await service.removePersonaCopies(
        { projectPath: found.project.path, agentId: found.agent.id, ...parsed },
        tracker.partPrecondition(),
      );
      if (!authorized()) return committedRevoked();
      return cappedOk({ removal });
    } catch (err) {
      return handleWriteCatch(err, tracker, authorized);
    }
  }

  async function reviewProjectPart(projectIdRaw: string, body: unknown, authorized: () => boolean): Promise<ManagedWritesReply> {
    if (!authorized()) return revoked();
    const parsed = parseReviewProjectPartBody(body);
    if (!parsed) return refuse(400, 'invalid_body');
    const found = await findProject(projectIdRaw);
    if (!authorized()) return revoked();
    if (found.error || !found.project) return found.error!;
    try {
      const service = await deps.getService();
      const review = await deps.reviewProjectPart(service, found.project.path, parsed.key);
      if (!authorized()) return revoked();
      return cappedOk({ review });
    } catch (err) {
      if (!authorized()) return revoked();
      return mapManagedWriteError(err) ?? (() => { throw err; })();
    }
  }

  async function addProjectPart(projectIdRaw: string, body: unknown, authorized: () => boolean): Promise<ManagedWritesReply> {
    if (!authorized()) return revoked();
    const parsed = parseAddProjectPartBody(body);
    if (!parsed) return refuse(400, 'invalid_body');
    const found = await findProject(projectIdRaw);
    if (!authorized()) return revoked();
    if (found.error || !found.project) return found.error!;
    const tracker = createCommitTracker(authorized);
    try {
      const [service, projects] = await Promise.all([deps.getService(), deps.listProjects()]);
      const created = await deps.addProjectPart(service, found.project.path, parsed.key, parsed.hash, parsed.choice, tracker.partPrecondition());
      if (!authorized()) return committedRevoked();
      return cappedOk({ part: mapPartSummaryForRemote(created, projects) });
    } catch (err) {
      return handleWriteCatch(err, tracker, authorized);
    }
  }

  async function updateProjectPart(projectIdRaw: string, partIdRaw: string, body: unknown, authorized: () => boolean): Promise<ManagedWritesReply> {
    if (!authorized()) return revoked();
    const partId = decodeSegment(partIdRaw);
    if (!partId || !isValidManagedPartId(partId)) return refuse(400, 'invalid_id');
    const parsed = parseUpdateProjectPartBody(body);
    if (!parsed) return refuse(400, 'invalid_body');
    const found = await findProject(projectIdRaw);
    if (!authorized()) return revoked();
    if (found.error || !found.project) return found.error!;
    const tracker = createCommitTracker(authorized);
    try {
      const [service, projects] = await Promise.all([deps.getService(), deps.listProjects()]);
      const updated = await deps.updateProjectPart(service, found.project.path, partId, parsed.expectedRevision, parsed.hash, tracker.partPrecondition());
      if (!authorized()) return committedRevoked();
      return cappedOk({ part: mapPartSummaryForRemote(updated, projects) });
    } catch (err) {
      return handleWriteCatch(err, tracker, authorized);
    }
  }

  async function keepProjectPart(projectIdRaw: string, partIdRaw: string, body: unknown, authorized: () => boolean): Promise<ManagedWritesReply> {
    if (!authorized()) return revoked();
    const partId = decodeSegment(partIdRaw);
    if (!partId || !isValidManagedPartId(partId)) return refuse(400, 'invalid_id');
    const parsed = parseKeepHashBody(body);
    if (!parsed) return refuse(400, 'invalid_body');
    const found = await findProject(projectIdRaw);
    if (!authorized()) return revoked();
    if (found.error || !found.project) return found.error!;
    const tracker = createCommitTracker(authorized);
    try {
      const service = await deps.getService();
      await deps.keepProjectPart(service, found.project.path, partId, parsed.hash, tracker.metadata);
      if (!authorized()) return committedRevoked();
      return cappedOk({ kept: true });
    } catch (err) {
      return handleWriteCatch(err, tracker, authorized);
    }
  }

  async function reviewProjectTemplate(projectIdRaw: string, body: unknown, authorized: () => boolean): Promise<ManagedWritesReply> {
    if (!authorized()) return revoked();
    const parsed = parseReviewProjectTemplateBody(body);
    if (!parsed) return refuse(400, 'invalid_body');
    const found = await findProject(projectIdRaw);
    if (!authorized()) return revoked();
    if (found.error || !found.project) return found.error!;
    try {
      const [service, projects] = await Promise.all([deps.getService(), deps.listProjects()]);
      const review = await deps.reviewProjectTemplate(service, found.project.path, parsed.key, parsed.approvePermissions);
      if (!authorized()) return revoked();
      return cappedOk({ review: mapTemplateReviewForRemote(review, projects) });
    } catch (err) {
      if (!authorized()) return revoked();
      return mapManagedWriteError(err) ?? (() => { throw err; })();
    }
  }

  async function addProjectTemplate(projectIdRaw: string, body: unknown, authorized: () => boolean): Promise<ManagedWritesReply> {
    if (!authorized()) return revoked();
    const parsed = parseAddProjectTemplateBody(body);
    if (!parsed) return refuse(400, 'invalid_body');
    const found = await findProject(projectIdRaw);
    if (!authorized()) return revoked();
    if (found.error || !found.project) return found.error!;
    const tracker = createCommitTracker(authorized);
    try {
      const service = await deps.getService();
      const template = await deps.addProjectTemplate(service, found.project.path, parsed.key, parsed.hash, parsed.choice, tracker.metadata);
      if (!authorized()) return committedRevoked();
      return cappedOk({ template });
    } catch (err) {
      return handleWriteCatch(err, tracker, authorized);
    }
  }

  async function updateProjectTemplate(projectIdRaw: string, templateIdRaw: string, body: unknown, authorized: () => boolean): Promise<ManagedWritesReply> {
    if (!authorized()) return revoked();
    const templateId = decodeSegment(templateIdRaw);
    if (!templateId || !isValidManagedPartId(templateId)) return refuse(400, 'invalid_id');
    const parsed = parseUpdateProjectTemplateBody(body);
    if (!parsed) return refuse(400, 'invalid_body');
    const found = await findProject(projectIdRaw);
    if (!authorized()) return revoked();
    if (found.error || !found.project) return found.error!;
    const projects = await deps.listProjects();
    if (!authorized()) return revoked();
    const byId = new Map(projects.map((p) => [p.id, p]));
    const resolvedTargets: Array<{ projectPath: string; agentId: string }> = [];
    for (const t of parsed.choice.targets) {
      const targetProj = byId.get(t.projectId);
      if (!targetProj) return refuse(404, 'project_not_found');
      resolvedTargets.push({ projectPath: targetProj.path, agentId: t.agentId });
    }
    const tracker = createCommitTracker(authorized);
    try {
      const service = await deps.getService();
      const outcome = await deps.updateProjectTemplate(
        service,
        found.project.path,
        templateId,
        parsed.hash,
        { approvePermissions: parsed.choice.approvePermissions, targets: resolvedTargets },
        { setupPrecondition: tracker.setupPrecondition, templatePrecondition: tracker.metadata },
      );
      if (!authorized()) return committedRevoked();
      return cappedOk({
        failed: outcome.failed.map((f) => ({ agentId: f.agentId, message: sanitizeManagedErrorMessage(f.message) })),
      });
    } catch (err) {
      return handleWriteCatch(err, tracker, authorized);
    }
  }

  async function keepProjectTemplate(projectIdRaw: string, templateIdRaw: string, body: unknown, authorized: () => boolean): Promise<ManagedWritesReply> {
    if (!authorized()) return revoked();
    const templateId = decodeSegment(templateIdRaw);
    if (!templateId || !isValidManagedPartId(templateId)) return refuse(400, 'invalid_id');
    const parsed = parseKeepHashBody(body);
    if (!parsed) return refuse(400, 'invalid_body');
    const found = await findProject(projectIdRaw);
    if (!authorized()) return revoked();
    if (found.error || !found.project) return found.error!;
    const tracker = createCommitTracker(authorized);
    try {
      const service = await deps.getService();
      await deps.keepProjectTemplate(service, found.project.path, templateId, parsed.hash, tracker.metadata);
      if (!authorized()) return committedRevoked();
      return cappedOk({ kept: true });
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
    createAgent,
    convertAgent,
    unmanageAgent,
    applySettings,
    setClubhouseFeatures,
    removePersonaCopies,
    reviewProjectPart,
    addProjectPart,
    updateProjectPart,
    keepProjectPart,
    reviewProjectTemplate,
    addProjectTemplate,
    updateProjectTemplate,
    keepProjectTemplate,
  };
}

export function createDefaultAnnexManagedWritesHost() {
  return createAnnexManagedWritesHost(getDefaultDeps());
}
