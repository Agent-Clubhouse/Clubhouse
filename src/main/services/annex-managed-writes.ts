/**
 * Host write handlers for managed-library and template remote parity (#4662).
 *
 * Delegates to ManagedAgentsService with commit-time authorization
 * preconditions: revoking before commit aborts with 403 before disk mutation;
 * once a commit succeeds, in-memory/metadata follow-through always finishes and
 * post-commit revocation reports 409 committed.
 */
import { sanitizeDisplayPath } from './annex-config-format';
import * as path from 'path';
import { isFixedGrant, isHelperControlRow, normalizeTemplateGrants, type TemplateGrant } from '../../shared/agent-grant-changes';
import type { GrantAction } from '../../shared/agent-grants';
import { isDisposedAgent } from '../../shared/agent-helpers';
import type {
  ManagedErrorCode,
  ManagedPartContent,
  ManagedPartSummary,
  ManagedPlainChoice,
  ManagedTemplateSettings,
  ProjectPartChoice,
  ProjectTemplateReview,
} from '../../shared/managed-agents-types';
import { IPC } from '../../shared/ipc-channels';
import { isValidParityId } from '../../shared/remote-agent-parity';
import {
  isValidManagedPartId,
  MANAGED_SETUP_MAX_PARTS,
  type RemoteManagedPartSummary,
  type RemoteManagedSetupInput,
} from '../../shared/remote-managed-reads';
import {
  MANAGED_WRITES_LIMITS,
  type RemoteCreatedManagedAgent,
  type RemoteCreateManagedAgentInput,
  type RemoteProjectTemplateReview,
} from '../../shared/remote-managed-writes';
import { canonical } from '../../shared/canonical';
import { isPlainRecord, isRecord } from '../../shared/records';
import type { DurableAgentConfig, Project } from '../../shared/types';
import { redactSecretValues } from '../telemetry/diag-redaction';
import type { AgentConfigWritePrecondition, ManagedSetupCommitPrecondition } from './agent-config';
import { AgentNotFoundError, ManagedAgentClubhouseFeaturesError } from './agent-errors';
import type { AssetCatalogWritePrecondition } from './asset-catalog/store';
import type { CreateManagedAgentInput, ManagedAgentCommitHooks, PreparedManagedCreation } from './managed-agents/agents';
import type { UpdateProjectTemplateCommitPrecondition } from './managed-agents/project-templates';
import type { ManagedAgentsService, ManagedPartWritePrecondition } from './managed-agents/service';
import type { SettingsCommitPrecondition } from './settings-store';
import { answerWith, refuse, revoked, whileAuthorized, type ParityAccess } from './annex-parity-access';
import { bodyFields, cappedOk, emptyBody, idFrom, invalidBody, isSafeName } from './annex-parity-input';
import type { ParityReply } from './annex-parity-routes';

export type ManagedWritesReply = ParityReply;

export const MANAGED_PARITY_COMMITTED_ERROR = 'managed_parity_committed_connection_changed';

const EMBEDDED_POSIX_PATH_RE = /(^|[\s('"`])((?:\/[A-Za-z0-9._@-]+){2,}\/?)/g;
const EMBEDDED_WIN_PATH_RE = /(^|[\s('"`])([A-Za-z]:\\(?:[^\s'"`),;:]+))/g;
const MAX_SKILL_FILES = 500;
const MAX_ERROR_MESSAGE_CHARS = 500;
const MANAGED_ERROR_STATUS: Record<ManagedErrorCode, number> = {
  not_found: 404, stale: 409, invalid: 400, builtin_read_only: 403, in_use: 409, not_managed: 400, not_permitted: 403, name_taken: 409, failed: 500,
};

/** Services know this error by its name, and let it through. */
class ManagedParityRevokedError extends Error {
  constructor() {
    super('authorization_revoked');
    this.name = 'ManagedParityRevokedError';
  }
}

type Agents = typeof import('./managed-agents/agents');
type ProjectParts = typeof import('./managed-agents/project-parts');
type ProjectTemplates = typeof import('./managed-agents/project-templates');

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
  convertToManaged: Agents['convertToManaged'];
  switchPlain: (projectPath: string, agentId: string, choice: ManagedPlainChoice, precondition: ManagedSetupCommitPrecondition) => Promise<void>;
  applyManagedSettings: Agents['applyManagedSettings'];
  setClubhouseFeatures: (projectPath: string, agentId: string, on: boolean, precondition: ManagedSetupCommitPrecondition) => Promise<void>;
  broadcastManagedChanged: () => Promise<void>;
  reviewProjectPart: ProjectParts['reviewProjectPart'];
  addProjectPart: ProjectParts['addProjectPart'];
  updateProjectPart: ProjectParts['updateProjectPart'];
  keepProjectPart: ProjectParts['keepProjectPart'];
  reviewProjectTemplate: ProjectTemplates['reviewProjectTemplate'];
  addProjectTemplate: ProjectTemplates['addProjectTemplate'];
  updateProjectTemplate: (
    service: ManagedAgentsService,
    projectPath: string,
    templateId: string,
    hash: string,
    choice: { approvePermissions: boolean; targets: Array<{ projectPath: string; agentId: string }> },
    commitPrecondition: UpdateProjectTemplateCommitPrecondition,
  ) => Promise<{ failed: Array<{ agentId: string; message: string }> }>;
  keepProjectTemplate: ProjectTemplates['keepProjectTemplate'];
  maxResponseBytes?: number;
  now?: () => number;
}

function getDefaultDeps(): AnnexManagedWritesDeps {
  const agents = () => import('./managed-agents/agents');
  const projectParts = () => import('./managed-agents/project-parts');
  const projectTemplates = () => import('./managed-agents/project-templates');
  return {
    getService: async () => (await import('./managed-agents')).managedAgents(),
    listProjects: async () => (await import('./project-store')).list(),
    getDurableConfig: async (projectPath, agentId) => (await import('./agent-config')).getDurableConfig(projectPath, agentId),
    prepareManagedAgentCreation: async (projectPath, input) => (await agents()).prepareManagedAgentCreation(projectPath, input),
    createManagedAgent: async (projectPath, input, prepared, commitHooks) => (await agents()).createManagedAgent(projectPath, input, undefined, prepared, commitHooks),
    withSwitchLock: async (agentId, fn) => (await import('./managed-agents/auto-migrate')).withSwitchLock(agentId, fn),
    convertToManaged: async (...args) => (await agents()).convertToManaged(...args),
    switchPlain: async (...args) => (await import('./managed-agents')).switchPlain(...args),
    applyManagedSettings: async (...args) => (await agents()).applyManagedSettings(...args),
    setClubhouseFeatures: async (...args) => (await import('./agent-config')).setClubhouseFeatures(...args),
    broadcastManagedChanged: async () => (await import('../util/ipc-broadcast')).broadcastToAllWindows(IPC.MANAGED.CHANGED),
    reviewProjectPart: async (...args) => (await projectParts()).reviewProjectPart(...args),
    addProjectPart: async (...args) => (await projectParts()).addProjectPart(...args),
    updateProjectPart: async (...args) => (await projectParts()).updateProjectPart(...args),
    keepProjectPart: async (...args) => (await projectParts()).keepProjectPart(...args),
    reviewProjectTemplate: async (...args) => (await projectTemplates()).reviewProjectTemplate(...args),
    addProjectTemplate: async (...args) => (await projectTemplates()).addProjectTemplate(...args),
    updateProjectTemplate: async (service, projectPath, templateId, hash, choice, commitPrecondition) => (
      (await projectTemplates()).updateProjectTemplate(service, projectPath, templateId, hash, choice, undefined, commitPrecondition)
    ),
    keepProjectTemplate: async (...args) => (await projectTemplates()).keepProjectTemplate(...args),
  };
}

const COMMITTED_CHANGED: ParityReply = { status: 409, body: { error: MANAGED_PARITY_COMMITTED_ERROR, committed: true } };

export function sanitizeManagedErrorMessage(text: string): string {
  const clean = redactSecretValues(text);
  const noPosix = clean.replace(EMBEDDED_POSIX_PATH_RE, (_m, lead: string, abs: string) => `${lead}${sanitizeDisplayPath(abs)}`);
  const noPaths = noPosix.replace(EMBEDDED_WIN_PATH_RE, (_m, lead: string, abs: string) => `${lead}${sanitizeDisplayPath(abs)}`);
  return noPaths.length > MAX_ERROR_MESSAGE_CHARS ? `${noPaths.slice(0, MAX_ERROR_MESSAGE_CHARS - 3)}...` : noPaths;
}

export function mapManagedWriteError(err: unknown): ParityReply | null {
  if (!(err instanceof Error)) return null;
  const { code, isManagedError } = err as { code?: unknown; isManagedError?: unknown };
  const said = err.message ? sanitizeManagedErrorMessage(err.message) : undefined;
  if (isManagedError !== true) return code === 'validation' ? refuse(400, 'invalid', said) : null;
  const status = new Map<unknown, number>(Object.entries(MANAGED_ERROR_STATUS)).get(code);
  return status ? refuse(status, code as ManagedErrorCode, err.message === code ? undefined : said) : null;
}

function normalizePath(p: string): string {
  return path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
}

/** These entries with the id of their project instead of its folder. One whose project isn't here is left out. */
function byProjectId<Entry extends { projectPath: string }, Shown>(entries: Entry[], projects: Project[], show: (entry: Omit<Entry, 'projectPath'>, projectId: string) => Shown): Shown[] {
  const idByPath = new Map(projects.map((p) => [normalizePath(p.path), p.id] as const));
  return entries.flatMap(({ projectPath, ...entry }) => {
    const projectId = idByPath.get(normalizePath(projectPath));
    return projectId ? [show(entry, projectId)] : [];
  });
}

/** Keeps user-authored fields verbatim while mapping projectPath -> projectId so no host paths leak. */
const partForRemote = (part: ManagedPartSummary, projects: Project[]): RemoteManagedPartSummary => ({
  ...part,
  usedBy: byProjectId(part.usedBy, projects, ({ projectName, agentId, agentName, color, running }, projectId) => ({ projectId, projectName, agentId, agentName, color, running })),
});

function templateReviewForRemote({ push, ...review }: ProjectTemplateReview, projects: Project[]): RemoteProjectTemplateReview {
  return { ...review, ...(push && { push: { changes: push.changes, targets: byProjectId(push.targets, projects, (target, projectId) => ({ ...target, projectId })) } }) };
}

/** What services check right before they save, and tell when they have. Once something is saved, the rest goes on. */
function createCommitTracker(authorized: () => boolean) {
  let committed = false;
  const check = (): void => {
    if (!committed && !authorized()) throw new ManagedParityRevokedError();
  };
  const prepare = async (): Promise<void> => check();
  const made = (): void => { committed = true; };
  const metadata: SettingsCommitPrecondition = { prepare, check, atomicCommitted: made };
  const setup: ManagedSetupCommitPrecondition = { prepare, check, accepted: made };
  const catalog: AssetCatalogWritePrecondition & AgentConfigWritePrecondition = { check, committed: made };
  const part: ManagedPartWritePrecondition = { catalog, metadata };
  const agent: ManagedAgentCommitHooks = { assertBeforeWrite: check, writePrecondition: catalog, setupPrecondition: setup, onCommitted: made };
  return { isCommitted: () => committed, check, metadata, setup, part, agent };
}
type CommitTracker = ReturnType<typeof createCommitTracker>;

/** Reads one value of a body, or ends the route with `invalid_body`. */
type Read<T> = (value: unknown) => T;

const text = (maxLength = Infinity, minLength = 0): Read<string> => (value) => (
  typeof value === 'string' && value.length >= minLength && value.length <= maxLength ? value : invalidBody()
);
const whole = (min: number): Read<number> => (value) => (Number.isSafeInteger(value) && (value as number) >= min ? value as number : invalidBody());
const oneOf = <T extends string>(...allowed: T[]): Read<T> => (value) => (allowed.includes(value as T) ? value as T : invalidBody());
const flag: Read<boolean> = (value) => (typeof value === 'boolean' ? value : invalidBody());
const nullOr = <T>(read: Read<T>): Read<T | null> => (value) => (value === null ? null : read(value));
const listOf = <T>(maxCount: number, read: Read<T>): Read<T[]> => (value) => (Array.isArray(value) && value.length <= maxCount ? value.map((item) => read(item)) : invalidBody());
const partId: Read<string> = (value) => (isValidManagedPartId(value) ? value : invalidBody());
const parityId: Read<string> = (value) => (isValidParityId(value) ? value : invalidBody());
const record: Read<Record<string, unknown>> = (value) => (isPlainRecord(value) && Object.keys(value).every(isSafeName) ? value : invalidBody());

const NAME = text(200, 1);
const ANY_NAME = text(200);
const DESCRIPTION = text(2000);
const REVISION = whole(1);
const REPO_KEY = text(160, 1);
const REPO_HASH = text(128, 1);

/** The fields of a body, each read by its rule. One in `optional` may be missing, and is left out then. */
function fieldsFrom<Needed extends object, Optional extends object = object>(
  raw: unknown,
  needed: { [Name in keyof Needed]: Read<Needed[Name]> },
  optional = {} as { [Name in keyof Optional]: Read<Optional[Name]> },
): Needed & Partial<Optional> {
  const rules: Record<string, Read<unknown>> = { ...needed, ...optional };
  const body = bodyFields(raw, Object.keys(rules));
  return Object.fromEntries(Object.entries(rules).flatMap(([name, read]) => (
    body[name] === undefined && name in optional ? [] : [[name, read(body[name])]]
  ))) as Needed & Partial<Optional>;
}

const envFrom: Read<Record<string, string>> = (raw) => {
  const entries = Object.entries(record(raw));
  return entries.length <= 200 ? Object.fromEntries(entries.map(([name, value]) => [name, text(4096)(value)])) : invalidBody();
};

function partContentFrom(raw: unknown): ManagedPartContent {
  switch (isPlainRecord(raw) && raw.kind) {
    case 'block': return fieldsFrom(raw, { kind: oneOf('block'), content: text() });
    case 'skill': return fieldsFrom(raw, {
      kind: oneOf('skill'),
      skillName: text(128, 1),
      files: listOf(MAX_SKILL_FILES, (file) => fieldsFrom(file, { path: text(512, 1), content: text() }, { encoding: oneOf('utf8', 'base64'), executable: flag })),
    });
    case 'mcp': return fieldsFrom(raw, { kind: oneOf('mcp'), serverKey: text(128, 1), transport: oneOf('stdio', 'http', 'sse') }, {
      command: text(2048), args: listOf(200, text(4096)), url: text(4096), envVars: listOf(200, text(256)), env: envFrom,
    });
    default: return invalidBody();
  }
}

function setupFrom(raw: unknown): RemoteManagedSetupInput {
  const ids: Read<string[]> = (value) => [...new Set(listOf(MANAGED_SETUP_MAX_PARTS * 2, partId)(value))];
  const setup = fieldsFrom(raw, { blocks: ids, skills: ids, mcps: ids }, { templateId: partId });
  return setup.blocks.length + setup.skills.length + setup.mcps.length <= MANAGED_SETUP_MAX_PARTS ? setup : invalidBody();
}

/** A grant a template can hold, or one that is dropped from it quietly. */
const grantFrom = (forPush: boolean): Read<unknown> => (raw) => {
  const grant = bodyFields(raw, ['action', 'target', 'mode']) as { action?: GrantAction; target?: TemplateGrant['target']; mode?: unknown };
  if (normalizeTemplateGrants([grant], forPush)?.length === 1) return grant;
  const { action, target, mode } = grant;
  const isMode = ['allow', 'ask', 'off'].includes(mode as string) || (forPush && mode === null);
  return isMode && action && isRecord(target) && (isFixedGrant({ action, target }) || isHelperControlRow({ action, target })) ? grant : invalidBody();
};

/** Settings as they were sent. A push may also take the model back out. */
function settingsFrom(raw: unknown, forPush: boolean): ManagedTemplateSettings {
  const short = text(64, 1);
  return fieldsFrom<object, Record<string, unknown>>(raw, {}, {
    orchestrator: short,
    model: forPush ? nullOr(text(200)) : text(200),
    effort: nullOr(short),
    contextWindow: nullOr(text(512, 1)),
    sandbox: nullOr(short),
    approvalPolicy: nullOr(short),
    access: short,
    freeAgentMode: flag,
    orchestration: record,
    idleSleep: (value) => (value === null || value === 'never' || Number.isFinite(value) ? value : invalidBody()),
    helperTemplateId: nullOr(text(128)),
    grants: listOf(200, grantFrom(forPush)),
  }) as ManagedTemplateSettings;
}

const newAgentFrom = (raw: unknown): RemoteCreateManagedAgentInput => fieldsFrom(raw, { name: NAME, color: text(64, 1) }, {
  templateId: partId, creationRequestId: text(128, 1), setup: setupFrom, settings: (settings) => settingsFrom(settings, false),
});

const projectPartChoiceFrom: Read<ProjectPartChoice> = (raw) => (
  isPlainRecord(raw) && raw.mode === 'reuse' ? fieldsFrom(raw, { mode: oneOf('reuse'), partId }) : fieldsFrom(raw, { mode: oneOf('copy'), name: ANY_NAME })
);

const MAX_CREATION_REQUEST_CACHE = 64;
const CREATION_REQUEST_TTL_MS = 10 * 60 * 1000;

interface CreationRequest {
  agent: Promise<RemoteCreatedManagedAgent>;
  tracker: CommitTracker;
  /** What was asked for, without the id of the request. */
  asked: string;
  createdAtMs: number;
}

type Authorized = () => boolean;
type Step = ParityAccess['step'];
type Refusal = (error: unknown) => ParityReply | null;

export function createAnnexManagedWritesHost(overrides: Partial<AnnexManagedWritesDeps> = {}) {
  const deps: AnnexManagedWritesDeps = { ...getDefaultDeps(), ...overrides };
  const maxBytes = deps.maxResponseBytes ?? MANAGED_WRITES_LIMITS.maxResponseBytes;
  const now = deps.now ?? Date.now;
  const creationRequests = new Map<string, CreationRequest>();

  function rememberCreation(key: string, request: CreationRequest): void {
    creationRequests.set(key, request);
    for (const oldest of creationRequests.keys()) {
      if (creationRequests.size <= MAX_CREATION_REQUEST_CACHE) break;
      creationRequests.delete(oldest);
    }
  }

  /** Answers a caller while they may ask. `isMade`, for a change, says whether any of it is saved. */
  const answering = (authorized: Authorized, make: (step: Step) => Promise<object>, isMade?: () => boolean, refusal: Refusal = mapManagedWriteError): Promise<ParityReply> => (
    whileAuthorized(authorized, async ({ step }) => {
      const ended = (succeeded: boolean): ParityReply | undefined => (isMade && (succeeded || isMade()) ? COMMITTED_CHANGED : undefined);
      const refused = (error: unknown): ParityReply | undefined => (error instanceof ManagedParityRevokedError ? ended(false) ?? revoked() : refusal(error) ?? undefined);
      return cappedOk(await step(() => make(step), refused, ended), maxBytes);
    })
  );

  const changing = (authorized: Authorized, make: (tracker: CommitTracker, step: Step) => Promise<object>, refusal?: Refusal): Promise<ParityReply> => {
    const tracker = createCommitTracker(authorized);
    return answering(authorized, (step) => make(tracker, step), tracker.isCommitted, refusal);
  };

  const projectIn = (projects: Project[], projectId: string): Project => projects.find((p) => p.id === projectId) ?? answerWith(refuse(404, 'project_not_found'));

  /** The folder of a project here. */
  async function folderOf(step: Step, projectIdRaw: string): Promise<string> {
    const projectId = idFrom(projectIdRaw);
    return projectIn(await step(() => deps.listProjects()), projectId).path;
  }

  /** An agent here, as services name it: by the folder of its project and its id. */
  async function agentAt(step: Step, projectIdRaw: string, agentIdRaw: string): Promise<[projectPath: string, agentId: string]> {
    const agentId = idFrom(agentIdRaw);
    const projectPath = await folderOf(step, projectIdRaw);
    const agent = await step(() => deps.getDurableConfig(projectPath, agentId));
    return agent && !isDisposedAgent(agent) ? [projectPath, agent.id] : answerWith(refuse(404, 'agent_not_found'));
  }

  /** Saves a library part, and answers with it as it is then. */
  const savingPart = async (save: (service: ManagedAgentsService) => Promise<ManagedPartSummary>): Promise<{ part: RemoteManagedPartSummary }> => {
    const [service, projects] = await Promise.all([deps.getService(), deps.listProjects()]);
    return { part: partForRemote(await save(service), projects) };
  };

  function createAgent(projectIdRaw: string, body: unknown, authorized: Authorized, peerFingerprint?: string): Promise<ParityReply> {
    let tracker = createCommitTracker(authorized);
    return answering(authorized, async (step) => {
      const input = newAgentFrom(body);
      const projectId = idFrom(projectIdRaw);
      const projectPath = await folderOf(step, projectIdRaw);
      const { creationRequestId, ...asked } = input;
      const key = creationRequestId && `${peerFingerprint ?? ''}\0${projectId}\0${creationRequestId}`;
      const createdAtMs = now();
      for (const [old, request] of creationRequests) if (createdAtMs - request.createdAtMs >= CREATION_REQUEST_TTL_MS) creationRequests.delete(old);
      const existing = key && creationRequests.get(key);
      if (existing) {
        if (existing.asked !== canonical(asked)) return answerWith(refuse(409, 'creation_request_conflict'));
        tracker = existing.tracker;
        return { agent: await existing.agent };
      }
      const create = async (): Promise<RemoteCreatedManagedAgent> => {
        const prepared = await deps.prepareManagedAgentCreation(projectPath, input);
        tracker.check();
        const { worktreePath: _omitWorktree, ...agent } = await deps.createManagedAgent(projectPath, input, prepared, tracker.agent);
        return agent;
      };
      const agent = create();
      if (key) rememberCreation(key, { agent, tracker, asked: canonical(asked), createdAtMs });
      try {
        return { agent: await agent };
      } catch (error) {
        if (key) creationRequests.delete(key);
        throw error;
      }
    }, () => tracker.isCommitted());
  }

  return {
    createPart: (body: unknown, authorized: Authorized) => changing(authorized, async (at) => {
      const input = fieldsFrom(body, { name: NAME, content: partContentFrom }, { description: DESCRIPTION });
      return savingPart((service) => service.createPart(input, undefined, at.part));
    }),
    updatePart: (partIdRaw: string, body: unknown, authorized: Authorized) => changing(authorized, async (at) => {
      const id = idFrom(partIdRaw, isValidManagedPartId);
      const input = fieldsFrom(body, { expectedRevision: REVISION }, {
        expectedName: ANY_NAME, expectedDescription: DESCRIPTION, name: ANY_NAME, description: DESCRIPTION, content: partContentFrom,
      });
      return savingPart((service) => service.updatePart({ id, ...input }, at.part));
    }),
    forkPart: (partIdRaw: string, body: unknown, authorized: Authorized) => changing(authorized, async (at, step) => {
      const id = idFrom(partIdRaw, isValidManagedPartId);
      const { agent: asked, ...input } = fieldsFrom(body === undefined ? {} : body, {}, { agent: (agent) => fieldsFrom(agent, { projectId: parityId, agentId: parityId }), name: NAME });
      const [projectPath, agentId] = asked ? await agentAt(step, asked.projectId, asked.agentId) : [];
      return savingPart((service) => service.forkPart({ id, ...(asked && { agent: { projectPath, agentId } }), ...input }, at.part));
    }),
    deletePart: (partIdRaw: string, body: unknown, authorized: Authorized) => changing(authorized, async (at) => {
      const id = idFrom(partIdRaw, isValidManagedPartId);
      const input = fieldsFrom(body, { expectedRevision: REVISION, mode: oneOf('copy', 'remove') });
      await (await deps.getService()).deletePart({ id, ...input }, at.part);
      return { deleted: true };
    }),
    restorePartRevision: (partIdRaw: string, body: unknown, authorized: Authorized) => changing(authorized, async (at) => {
      const id = idFrom(partIdRaw, isValidManagedPartId);
      const input = fieldsFrom(body, { revision: REVISION, expectedRevision: REVISION });
      return savingPart((service) => service.restorePartRevision({ id, ...input }, at.part));
    }),
    deleteTemplate: (templateIdRaw: string, body: unknown, authorized: Authorized) => changing(authorized, async (at) => {
      emptyBody(body);
      const id = idFrom(templateIdRaw, isValidManagedPartId);
      await (await deps.getService()).deleteTemplate(id, at.metadata);
      return { deleted: true };
    }),
    templateFromAgent: (projectIdRaw: string, agentIdRaw: string, body: unknown, authorized: Authorized) => changing(authorized, async (at, step) => {
      const { name, description = '' } = fieldsFrom(body, { name: NAME }, { description: DESCRIPTION });
      const agent = await agentAt(step, projectIdRaw, agentIdRaw);
      return { template: await (await deps.getService()).templateFromAgent(...agent, name, description, at.metadata) };
    }),

    createAgent,
    convertAgent: (projectIdRaw: string, agentIdRaw: string, body: unknown, authorized: Authorized) => changing(authorized, async (at, step) => {
      const options = fieldsFrom(body, { keep: flag }, { templateId: partId });
      const agent = await agentAt(step, projectIdRaw, agentIdRaw);
      return { setup: await deps.withSwitchLock(agent[1], () => deps.convertToManaged(...agent, options, at.agent)) };
    }),
    unmanageAgent: (projectIdRaw: string, agentIdRaw: string, body: unknown, authorized: Authorized) => changing(authorized, async (at, step) => {
      const choice = fieldsFrom(body, { token: text(128, 1) }, { restoreInstructions: flag, restoreMcp: flag });
      await deps.switchPlain(...await agentAt(step, projectIdRaw, agentIdRaw), choice, at.setup);
      return { unmanaged: true };
    }),
    applySettings: (projectIdRaw: string, agentIdRaw: string, body: unknown, authorized: Authorized) => changing(authorized, async (at, step) => {
      const { settings } = fieldsFrom(body, { settings: (raw) => settingsFrom(raw, true) });
      // View removals require the full template operation's original read and explicit null row.
      if (settings.grants?.some((g) => g.action === 'connection.read' && g.mode === null)) {
        return answerWith(refuse(400, 'invalid_body', 'Update Clubhouse on the other computer to change who can view connections.'));
      }
      await deps.applyManagedSettings(...await agentAt(step, projectIdRaw, agentIdRaw), settings, at.metadata, at.setup);
      return { applied: true };
    }),
    setClubhouseFeatures: (projectIdRaw: string, agentIdRaw: string, body: unknown, authorized: Authorized) => changing(authorized, async (at, step) => {
      const { on } = fieldsFrom(body, { on: flag });
      await deps.setClubhouseFeatures(...await agentAt(step, projectIdRaw, agentIdRaw), on, at.setup);
      // Always finish in-memory/window follow-through once committed, matching local IPC.
      await deps.broadcastManagedChanged();
      return { on };
    }, (error) => {
      if (error instanceof AgentNotFoundError) return refuse(404, 'agent_not_found');
      return error instanceof ManagedAgentClubhouseFeaturesError ? refuse(400, 'invalid', sanitizeManagedErrorMessage(error.message)) : mapManagedWriteError(error);
    }),
    removePersonaCopies: (projectIdRaw: string, agentIdRaw: string, body: unknown, authorized: Authorized) => changing(authorized, async (at, step) => {
      const input = fieldsFrom(body, { id: partId, expectedRevision: REVISION, expectedRemoved: whole(1) });
      const [projectPath, agentId] = await agentAt(step, projectIdRaw, agentIdRaw);
      return { removal: await (await deps.getService()).removePersonaCopies({ projectPath, agentId, ...input }, at.part) };
    }),

    reviewProjectPart: (projectIdRaw: string, body: unknown, authorized: Authorized) => answering(authorized, async (step) => {
      const { key } = fieldsFrom(body, { key: REPO_KEY });
      const projectPath = await folderOf(step, projectIdRaw);
      return { review: await deps.reviewProjectPart(await deps.getService(), projectPath, key) };
    }),
    addProjectPart: (projectIdRaw: string, body: unknown, authorized: Authorized) => changing(authorized, async (at, step) => {
      const { key, hash, choice } = fieldsFrom(body, { key: REPO_KEY, hash: REPO_HASH, choice: projectPartChoiceFrom });
      const projectPath = await folderOf(step, projectIdRaw);
      return savingPart((service) => deps.addProjectPart(service, projectPath, key, hash, choice, at.part));
    }),
    updateProjectPart: (projectIdRaw: string, partIdRaw: string, body: unknown, authorized: Authorized) => changing(authorized, async (at, step) => {
      const id = idFrom(partIdRaw, isValidManagedPartId);
      const { expectedRevision, hash } = fieldsFrom(body, { expectedRevision: whole(0), hash: REPO_HASH });
      const projectPath = await folderOf(step, projectIdRaw);
      return savingPart((service) => deps.updateProjectPart(service, projectPath, id, expectedRevision, hash, at.part));
    }),
    keepProjectPart: (projectIdRaw: string, partIdRaw: string, body: unknown, authorized: Authorized) => changing(authorized, async (at, step) => {
      const id = idFrom(partIdRaw, isValidManagedPartId);
      const { hash } = fieldsFrom(body, { hash: REPO_HASH });
      const projectPath = await folderOf(step, projectIdRaw);
      await deps.keepProjectPart(await deps.getService(), projectPath, id, hash, at.metadata);
      return { kept: true };
    }),
    reviewProjectTemplate: (projectIdRaw: string, body: unknown, authorized: Authorized) => answering(authorized, async (step) => {
      const { key, approvePermissions } = fieldsFrom(body, { key: REPO_KEY, approvePermissions: flag });
      const projectPath = await folderOf(step, projectIdRaw);
      const [service, projects] = await Promise.all([deps.getService(), deps.listProjects()]);
      return { review: templateReviewForRemote(await deps.reviewProjectTemplate(service, projectPath, key, approvePermissions), projects) };
    }),
    addProjectTemplate: (projectIdRaw: string, body: unknown, authorized: Authorized) => changing(authorized, async (at, step) => {
      const { key, hash, choice } = fieldsFrom(body, {
        key: REPO_KEY, hash: REPO_HASH, choice: (raw) => fieldsFrom(raw, { name: ANY_NAME, approvePermissions: flag }),
      });
      const projectPath = await folderOf(step, projectIdRaw);
      return { template: await deps.addProjectTemplate(await deps.getService(), projectPath, key, hash, choice, at.metadata) };
    }),
    updateProjectTemplate: (projectIdRaw: string, templateIdRaw: string, body: unknown, authorized: Authorized) => changing(authorized, async (at, step) => {
      const templateId = idFrom(templateIdRaw, isValidManagedPartId);
      const target = (raw: unknown) => fieldsFrom(raw, { projectId: parityId, agentId: parityId });
      const { hash, choice } = fieldsFrom(body, {
        hash: REPO_HASH, choice: (raw) => fieldsFrom(raw, { approvePermissions: flag, targets: listOf(500, target) }),
      });
      const projectId = idFrom(projectIdRaw);
      const projects = await step(() => deps.listProjects());
      const { path: projectPath } = projectIn(projects, projectId);
      const targets = choice.targets.map(({ projectId: id, agentId }) => ({ projectPath: projectIn(projects, id).path, agentId }));
      const { failed } = await deps.updateProjectTemplate(
        await deps.getService(), projectPath, templateId, hash, { ...choice, targets }, { setupPrecondition: at.setup, templatePrecondition: at.metadata },
      );
      return { failed: failed.map(({ agentId, message }) => ({ agentId, message: sanitizeManagedErrorMessage(message) })) };
    }),
    keepProjectTemplate: (projectIdRaw: string, templateIdRaw: string, body: unknown, authorized: Authorized) => changing(authorized, async (at, step) => {
      const templateId = idFrom(templateIdRaw, isValidManagedPartId);
      const { hash } = fieldsFrom(body, { hash: REPO_HASH });
      const projectPath = await folderOf(step, projectIdRaw);
      await deps.keepProjectTemplate(await deps.getService(), projectPath, templateId, hash, at.metadata);
      return { kept: true };
    }),
  };
}

export const createDefaultAnnexManagedWritesHost = () => createAnnexManagedWritesHost();
