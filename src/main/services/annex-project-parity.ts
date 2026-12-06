/**
 * Host handlers for remote project parity (#4675): repo-keys, git check/init,
 * project reorder, confined .clubhouse file listing, and project state apply.
 *
 * Every handler delegates to the same host services and validation as the
 * local IPC handlers in src/main/ipc/project-handlers.ts, with deliberate
 * remote hardening differences:
 * - `check-git` and `git-init` additionally enforce `assertAllowedPath` on the
 *   registered project path (local IPC handlers do not call `assertAllowedPath`).
 * - `clubhouse-files` (`listClubhouseFilesConfined`) skips symlinks, sorts
 *   entries deterministically, enforces entry-count and UTF-8 byte caps with a
 *   `truncated` flag, and fails closed on unexpected read errors instead of
 *   swallowing them to `[]` as local `project:list-clubhouse-files` does.
 */
import { execFile } from 'child_process';
import * as fsp from 'fs/promises';
import * as path from 'path';
import type { LaunchWrapperConfig, McpCatalogEntry, Project } from '../../shared/types';
import type { ImportRetirementReview, ImportStatus, ImportUserResult } from '../../shared/project-import';
import {
  parseProjectLinksOp,
  type ProjectLinksOp,
  type ProjectLinksView,
} from '../../shared/project-links';
import {
  parseProjectStateOp,
  type ProjectState,
  type ProjectStateOp,
} from '../../shared/project-state';
import { isLaunchCatalog, isLaunchCatalogIds } from '../../shared/remote-agent-launch-catalog';
import { isValidParityId } from '../../shared/remote-agent-parity';
import { decodeParityId } from './annex-agent-parity';
import type { AppParityReply } from './annex-app-parity';
import {
  writeDefaultMcps as writeDefaultMcpsService,
  writeLaunchWrapper as writeLaunchWrapperService,
  writeMcpCatalog as writeMcpCatalogService,
} from './agent-settings-service';
import { isInsideGitRepo } from './git-service';
import { assertAllowedPath } from './path-sandbox';
import { ImportError } from './project-import/types';
import {
  retireProjectImportForUser,
  reviewProjectImportRetirementForUser,
} from './project-import/user-operations';
import { changeProjectLinksFromController } from './project-links-store';
import { repoKeysFor } from './project-repo-keys';
import { resetProjectDirectory } from './project-reset';
import * as projectStateStore from './project-state-store';
import * as projectStore from './project-store';

export interface ConfinedClubhouseFilesResult {
  files: string[];
  truncated: boolean;
}

export interface ImportRetireCommitHooks {
  precondition?: () => void;
  onCommitted?: () => void;
}

export interface AnnexProjectParityDeps {
  listProjects: () => Promise<Project[]>;
  reorderProjects: (orderedIds: string[], precondition?: () => void) => Promise<Project[]>;
  repoKeysFor: (projects: ReadonlyArray<{ id: string; path: string }>) => Promise<Record<string, string>>;
  isInsideGitRepo: (dirPath: string) => Promise<boolean>;
  gitInit: (dirPath: string) => Promise<boolean>;
  assertAllowedPath: (dirPath: string) => Promise<void>;
  listClubhouseFiles: (projectPath: string) => Promise<string[] | ConfinedClubhouseFilesResult>;
  isProjectStateReady: () => boolean;
  applyProjectStateChange: (op: ProjectStateOp) => boolean;
  getProjectState: () => ProjectState;
  writeLaunchWrapper: (
    projectPath: string,
    wrapper: LaunchWrapperConfig | undefined,
    precondition?: () => void,
    options?: { clearCatalogSnapshot?: boolean },
  ) => Promise<void>;
  writeMcpCatalog: (
    projectPath: string,
    catalog: McpCatalogEntry[],
    precondition?: () => void,
  ) => Promise<void>;
  writeDefaultMcps: (
    projectPath: string,
    mcpIds: string[],
    precondition?: () => void,
  ) => Promise<void>;
  applyProjectLinks: (
    op: ProjectLinksOp,
    current: () => boolean,
  ) => Promise<{ view: ProjectLinksView; committed: boolean }>;
  clubhouseDirExists: (projectPath: string) => Promise<boolean>;
  resetProject: (
    projectPath: string,
    precondition?: () => void,
    onDeleteStarted?: () => void,
  ) => Promise<void>;
  reviewImportRetirement: (
    agentId: string,
    importId: string,
    destination: string,
  ) => Promise<ImportUserResult<ImportRetirementReview>>;
  retireImport: (
    reviewId: string,
    hooks?: ImportRetireCommitHooks,
  ) => Promise<ImportUserResult<ImportStatus>>;
  broadcastSnapshotRefresh: () => void;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const MAX_PROJECT_IDS = 1000;
export const MAX_CLUBHOUSE_FILES = 10_000;
export const MAX_CLUBHOUSE_FILES_BYTES = 512 * 1024;
export const MAX_REPO_KEYS_BYTES = 256 * 1024;
export const MAX_PROJECTS_REPLY_BYTES = 512 * 1024;
export const MAX_PROJECT_STATE_REPLY_BYTES = 512 * 1024;
export const MAX_PROJECT_LINKS_REPLY_BYTES = 512 * 1024;
export const MAX_LAUNCH_WRAPPER_BYTES = 256 * 1024;
export const MAX_MCP_CATALOG_BYTES = 256 * 1024;
export const MAX_DEFAULT_MCPS_BYTES = 256 * 1024;
export const MAX_IMPORT_RETIRE_REPLY_BYTES = 128 * 1024;
export const MAX_LAUNCH_WRAPPER_ENV_ENTRIES = 256;
export const MAX_LAUNCH_WRAPPER_ENV_KEY_LENGTH = 256;
export const MAX_LAUNCH_WRAPPER_TEXT_LENGTH = 65_536;
export const MAX_RESET_CONFIRM_NAME_LENGTH = 256;
/** Covers 6x JSON \uXXXX escaping of 256 KiB write payloads and MAX_PROJECT_IDS (1000) x 240-char parity IDs plus wrapper JSON. */
export const PROJECT_PARITY_WRITE_MAX_BYTES = 1600 * 1024;
const GIT_INIT_TIMEOUT_MS = 10_000;

const LAUNCH_WRAPPER_KEYS = new Set([
  'binary',
  'separator',
  'orchestratorMap',
  'env',
  'refreshCommandId',
  'contributingPluginId',
]);
const ORCHESTRATOR_MAPPING_KEYS = new Set(['subcommand']);
const PROJECT_LINKS_OP_KEYS: Record<ProjectLinksOp['type'], ReadonlySet<string>> = {
  link: new Set(['type', 'a', 'b']),
  keepSeparate: new Set(['type', 'a', 'b']),
  unlink: new Set(['type', 'a']),
  split: new Set(['type', 'a']),
};

const PROJECT_STATE_OP_KEYS: Record<ProjectStateOp['type'], ReadonlySet<string>> = {
  setPinned: new Set(['type', 'projectId', 'pinned']),
  setInactive: new Set(['type', 'projectId', 'inactive', 'at']),
  markActivity: new Set(['type', 'projectId', 'at']),
  seedActivity: new Set(['type', 'projectIds', 'at']),
  setIdleDays: new Set(['type', 'days']),
  forget: new Set(['type', 'projectIds']),
};

class RevokedBeforeCommitError extends Error {
  constructor() {
    super('authorization_revoked');
  }
}

const refuse = (status: number, error: string): AppParityReply => ({ status, body: { error } });
const revoked = (): AppParityReply => refuse(403, 'authorization_revoked');
const committedAfterRevoke = (): AppParityReply => ({
  status: 409,
  body: { error: 'authorization_revoked_after_commit', committed: true },
});

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOnlyBodyKeys(body: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(body).every((k) => allowed.has(k) && !FORBIDDEN_KEYS.has(k));
}

function isBoundedText(value: unknown, max = MAX_LAUNCH_WRAPPER_TEXT_LENGTH): value is string {
  return typeof value === 'string' && value.length <= max && !value.includes('\0');
}

function parseLaunchWrapperPayload(raw: unknown): LaunchWrapperConfig | null | 'invalid' {
  if (raw === null) return null;
  if (!isPlainRecord(raw) || !hasOnlyBodyKeys(raw, LAUNCH_WRAPPER_KEYS)) return 'invalid';
  if (!isBoundedText(raw.binary) || raw.binary.length === 0) return 'invalid';
  if (!isBoundedText(raw.separator)) return 'invalid';
  if (!isPlainRecord(raw.orchestratorMap)) return 'invalid';
  const mapEntries = Object.entries(raw.orchestratorMap);
  if (mapEntries.length > 100) return 'invalid';
  const orchestratorMap: Record<string, { subcommand: string }> = {};
  for (const [key, mapping] of mapEntries) {
    if (
      FORBIDDEN_KEYS.has(key)
      || key.length === 0
      || key.length > 1024
      || key.includes('\0')
      || !isPlainRecord(mapping)
      || !hasOnlyBodyKeys(mapping, ORCHESTRATOR_MAPPING_KEYS)
      || !isBoundedText(mapping.subcommand)
    ) {
      return 'invalid';
    }
    orchestratorMap[key] = { subcommand: mapping.subcommand };
  }
  let env: Record<string, string> | undefined;
  if (raw.env !== undefined) {
    if (!isPlainRecord(raw.env)) return 'invalid';
    const envEntries = Object.entries(raw.env);
    if (envEntries.length > MAX_LAUNCH_WRAPPER_ENV_ENTRIES) return 'invalid';
    env = {};
    for (const [key, value] of envEntries) {
      if (
        FORBIDDEN_KEYS.has(key)
        || key.length === 0
        || key.length > MAX_LAUNCH_WRAPPER_ENV_KEY_LENGTH
        || key.includes('\0')
        || key.includes('=')
        || !isBoundedText(value)
      ) {
        return 'invalid';
      }
      env[key] = value;
    }
  }
  let refreshCommandId: string | undefined;
  if (raw.refreshCommandId !== undefined) {
    if (!isBoundedText(raw.refreshCommandId)) return 'invalid';
    refreshCommandId = raw.refreshCommandId;
  }
  let contributingPluginId: string | undefined;
  if (raw.contributingPluginId !== undefined) {
    if (!isBoundedText(raw.contributingPluginId)) return 'invalid';
    contributingPluginId = raw.contributingPluginId;
  }
  const normalized: LaunchWrapperConfig = {
    binary: raw.binary,
    separator: raw.separator,
    orchestratorMap,
    ...(env !== undefined ? { env } : {}),
    ...(refreshCommandId !== undefined ? { refreshCommandId } : {}),
    ...(contributingPluginId !== undefined ? { contributingPluginId } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(normalized), 'utf8') > MAX_LAUNCH_WRAPPER_BYTES) {
    return 'invalid';
  }
  return normalized;
}

function parseMcpCatalogPayload(raw: unknown): McpCatalogEntry[] | 'invalid' {
  if (!isLaunchCatalog(raw)) return 'invalid';
  const normalized: McpCatalogEntry[] = [];
  for (const entry of raw) {
    if (!isPlainRecord(entry) || Object.keys(entry).some((k) => FORBIDDEN_KEYS.has(k))) return 'invalid';
    let args: McpCatalogEntry['args'];
    if (entry.args !== undefined) {
      args = [];
      for (const arg of entry.args) {
        if (!isPlainRecord(arg) || Object.keys(arg).some((k) => FORBIDDEN_KEYS.has(k))) return 'invalid';
        args.push({
          name: arg.name,
          required: arg.required,
          ...(arg.description !== undefined ? { description: arg.description } : {}),
        });
      }
    }
    normalized.push({
      id: entry.id,
      name: entry.name,
      description: entry.description,
      ...(args !== undefined ? { args } : {}),
    });
  }
  if (Buffer.byteLength(JSON.stringify(normalized), 'utf8') > MAX_MCP_CATALOG_BYTES) {
    return 'invalid';
  }
  return normalized;
}

function capProjectLinksView(view: ProjectLinksView): { view: ProjectLinksView; truncated: boolean } {
  if (Buffer.byteLength(JSON.stringify(view), 'utf8') <= MAX_PROJECT_LINKS_REPLY_BYTES) {
    return { view, truncated: false };
  }
  const links: string[][] = [];
  const keptSeparate: string[] = [];
  const inactive: string[][] = [];
  let bytes = Buffer.byteLength(JSON.stringify({
    revision: view.revision,
    links: [],
    keptSeparate: [],
    ...(view.inactive ? { inactive: [] } : {}),
  }), 'utf8');
  for (const group of view.links) {
    const entryBytes = Buffer.byteLength(JSON.stringify(group), 'utf8') + 1;
    if (bytes + entryBytes > MAX_PROJECT_LINKS_REPLY_BYTES) break;
    links.push(group);
    bytes += entryBytes;
  }
  for (const pair of view.keptSeparate) {
    const entryBytes = Buffer.byteLength(JSON.stringify(pair), 'utf8') + 1;
    if (bytes + entryBytes > MAX_PROJECT_LINKS_REPLY_BYTES) break;
    keptSeparate.push(pair);
    bytes += entryBytes;
  }
  if (view.inactive) {
    for (const group of view.inactive) {
      const entryBytes = Buffer.byteLength(JSON.stringify(group), 'utf8') + 1;
      if (bytes + entryBytes > MAX_PROJECT_LINKS_REPLY_BYTES) break;
      inactive.push(group);
      bytes += entryBytes;
    }
  }
  return {
    view: {
      revision: view.revision,
      links,
      keptSeparate,
      ...(view.inactive ? { inactive } : {}),
    },
    truncated: true,
  };
}

function runGitInit(dirPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile('git', ['init'], { cwd: dirPath, timeout: GIT_INIT_TIMEOUT_MS, windowsHide: true }, (err) => {
      resolve(!err);
    });
  });
}

function capRepoKeys(raw: Record<string, string>): { repoKeys: Record<string, string>; truncated: boolean } {
  const repoKeys: Record<string, string> = {};
  let count = 0;
  let bytes = 2; // {}
  let truncated = false;
  for (const [key, value] of Object.entries(raw)) {
    if (FORBIDDEN_KEYS.has(key) || typeof value !== 'string') continue;
    const entryBytes = Buffer.byteLength(JSON.stringify(key), 'utf8') + Buffer.byteLength(JSON.stringify(value), 'utf8') + 2;
    if (count >= MAX_PROJECT_IDS || bytes + entryBytes > MAX_REPO_KEYS_BYTES) {
      truncated = true;
      break;
    }
    repoKeys[key] = value;
    count += 1;
    bytes += entryBytes;
  }
  return { repoKeys, truncated };
}

function capProjectsReply(raw: Project[]): { projects: Project[]; truncated: boolean } {
  const projects: Project[] = [];
  let bytes = 2; // []
  let truncated = false;
  for (const project of raw) {
    const entryBytes = Buffer.byteLength(JSON.stringify(project), 'utf8') + 1;
    if (projects.length >= MAX_PROJECT_IDS || bytes + entryBytes > MAX_PROJECTS_REPLY_BYTES) {
      truncated = true;
      break;
    }
    projects.push(project);
    bytes += entryBytes;
  }
  return { projects, truncated };
}

function capClubhouseFiles(raw: string[]): { files: string[]; truncated: boolean } {
  const files: string[] = [];
  let bytes = 2; // []
  let truncated = false;
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1;
    if (files.length >= MAX_CLUBHOUSE_FILES || bytes + entryBytes > MAX_CLUBHOUSE_FILES_BYTES) {
      truncated = true;
      break;
    }
    files.push(entry);
    bytes += entryBytes;
  }
  return { files, truncated };
}

function capProjectState(state: ProjectState): { state: ProjectState; truncated: boolean } {
  if (Buffer.byteLength(JSON.stringify(state), 'utf8') <= MAX_PROJECT_STATE_REPLY_BYTES) {
    return { state, truncated: false };
  }
  const pinnedProjectIds: string[] = [];
  const inactiveProjectIds: string[] = [];
  const projectActivity: Record<string, number> = {};
  let bytes = Buffer.byteLength(JSON.stringify({
    pinnedProjectIds: [],
    inactiveProjectIds: [],
    projectActivity: {},
    idleDays: state.idleDays,
  }), 'utf8');
  for (const id of state.pinnedProjectIds) {
    const entryBytes = Buffer.byteLength(JSON.stringify(id), 'utf8') + 1;
    if (pinnedProjectIds.length >= MAX_PROJECT_IDS || bytes + entryBytes > MAX_PROJECT_STATE_REPLY_BYTES) break;
    pinnedProjectIds.push(id);
    bytes += entryBytes;
  }
  for (const id of state.inactiveProjectIds) {
    const entryBytes = Buffer.byteLength(JSON.stringify(id), 'utf8') + 1;
    if (inactiveProjectIds.length >= MAX_PROJECT_IDS || bytes + entryBytes > MAX_PROJECT_STATE_REPLY_BYTES) break;
    inactiveProjectIds.push(id);
    bytes += entryBytes;
  }
  for (const [id, at] of Object.entries(state.projectActivity)) {
    if (FORBIDDEN_KEYS.has(id)) continue;
    const entryBytes = Buffer.byteLength(JSON.stringify(id), 'utf8') + Buffer.byteLength(String(at), 'utf8') + 2;
    if (Object.keys(projectActivity).length >= MAX_PROJECT_IDS || bytes + entryBytes > MAX_PROJECT_STATE_REPLY_BYTES) break;
    projectActivity[id] = at;
    bytes += entryBytes;
  }
  return {
    state: {
      pinnedProjectIds,
      inactiveProjectIds,
      projectActivity,
      idleDays: state.idleDays,
    },
    truncated: true,
  };
}

/** Recursively lists entries under `<projectPath>/.clubhouse` without following symlinks. */
export async function listClubhouseFilesConfined(
  projectPath: string,
  limits?: { maxFiles?: number; maxBytes?: number },
): Promise<ConfinedClubhouseFilesResult> {
  const maxFiles = limits?.maxFiles ?? MAX_CLUBHOUSE_FILES;
  const maxBytes = limits?.maxBytes ?? MAX_CLUBHOUSE_FILES_BYTES;
  const clubhouseDir = path.join(projectPath, '.clubhouse');
  let rootStat: Awaited<ReturnType<typeof fsp.lstat>>;
  try {
    rootStat = await fsp.lstat(clubhouseDir);
  } catch {
    // telemetry-exempt: missing .clubhouse directory is an expected empty result
    return { files: [], truncated: false };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return { files: [], truncated: false };

  const files: string[] = [];
  let bytes = 2; // []
  let truncated = false;
  const walk = async (dir: string, prefix: string): Promise<void> => {
    if (truncated) return;
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (truncated) break;
      if (entry.isSymbolicLink()) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const item = entry.isDirectory() ? `${rel}/` : rel;
      const entryBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1;
      if (files.length >= maxFiles || bytes + entryBytes > maxBytes) {
        truncated = true;
        break;
      }
      files.push(item);
      bytes += entryBytes;
      if (entry.isDirectory()) {
        await walk(path.join(dir, entry.name), rel);
      }
    }
  };
  await walk(clubhouseDir, '');
  return { files, truncated };
}

export function createAnnexProjectParityHost(deps: AnnexProjectParityDeps) {
  async function findProject(projectId: string): Promise<Project | null> {
    const projects = await deps.listProjects();
    return projects.find((p) => p.id === projectId) ?? null;
  }

  async function checkPathAllowed(projectPath: string, authorized: () => boolean): Promise<AppParityReply | null> {
    try {
      await deps.assertAllowedPath(projectPath);
    } catch {
      // telemetry-exempt: sandbox refusal maps to a closed 403 without leaking host paths
      if (!authorized()) return revoked();
      return refuse(403, 'path_not_allowed');
    }
    if (!authorized()) return revoked();
    return null;
  }

  async function readRepoKeys(authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    const projects = await deps.listProjects();
    if (!authorized()) return revoked();
    const rawRepoKeys = await deps.repoKeysFor(projects);
    if (!authorized()) return revoked();
    const { repoKeys, truncated } = capRepoKeys(rawRepoKeys);
    return { status: 200, body: truncated ? { repoKeys, truncated: true } : { repoKeys } };
  }

  async function checkGit(projectIdRaw: string, authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    const projectId = decodeParityId(projectIdRaw);
    if (!projectId) return refuse(400, 'invalid_id');
    const project = await findProject(projectId);
    if (!authorized()) return revoked();
    if (!project) return refuse(404, 'project_not_found');
    const pathRefusal = await checkPathAllowed(project.path, authorized);
    if (pathRefusal) return pathRefusal;
    const isGitRepo = await deps.isInsideGitRepo(project.path);
    if (!authorized()) return revoked();
    return { status: 200, body: { isGitRepo } };
  }

  async function gitInit(projectIdRaw: string, rawBody: unknown, authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    const projectId = decodeParityId(projectIdRaw);
    if (!projectId) return refuse(400, 'invalid_id');
    if (rawBody !== undefined && (!isPlainRecord(rawBody) || Object.keys(rawBody).length > 0)) {
      return refuse(400, 'invalid_body');
    }
    const project = await findProject(projectId);
    if (!authorized()) return revoked();
    if (!project) return refuse(404, 'project_not_found');
    const pathRefusal = await checkPathAllowed(project.path, authorized);
    if (pathRefusal) return pathRefusal;
    if (!authorized()) return revoked();
    const ok = await deps.gitInit(project.path);
    if (!authorized()) return ok ? committedAfterRevoke() : revoked();
    return { status: 200, body: { ok }, ...(ok ? { committed: true } : {}) };
  }

  async function reorderProjects(rawBody: unknown, authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || !hasOnlyBodyKeys(rawBody, new Set(['orderedIds']))) {
      return refuse(400, 'invalid_body');
    }
    if (!Array.isArray(rawBody.orderedIds) || rawBody.orderedIds.length > MAX_PROJECT_IDS) {
      return refuse(400, 'invalid_body');
    }
    const orderedIds: string[] = [];
    for (const id of rawBody.orderedIds) {
      if (typeof id !== 'string' || !isValidParityId(id)) return refuse(400, 'invalid_id');
      orderedIds.push(id);
    }
    if (!authorized()) return revoked();
    let projects: Project[];
    try {
      projects = await deps.reorderProjects(orderedIds, () => {
        if (!authorized()) throw new RevokedBeforeCommitError();
      });
    } catch (err) {
      if (err instanceof RevokedBeforeCommitError) return revoked();
      throw err;
    }
    deps.broadcastSnapshotRefresh();
    if (!authorized()) return committedAfterRevoke();
    const { projects: bounded, truncated } = capProjectsReply(projects);
    return { status: 200, body: truncated ? { projects: bounded, truncated: true } : { projects: bounded }, committed: true };
  }

  async function listClubhouseFiles(projectIdRaw: string, authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    const projectId = decodeParityId(projectIdRaw);
    if (!projectId) return refuse(400, 'invalid_id');
    const project = await findProject(projectId);
    if (!authorized()) return revoked();
    if (!project) return refuse(404, 'project_not_found');
    const pathRefusal = await checkPathAllowed(project.path, authorized);
    if (pathRefusal) return pathRefusal;
    const rawResult = await deps.listClubhouseFiles(project.path);
    if (!authorized()) return revoked();
    const rawFiles = Array.isArray(rawResult) ? rawResult : rawResult.files;
    const walkerTruncated = !Array.isArray(rawResult) && rawResult.truncated === true;
    const { files, truncated: capTruncated } = capClubhouseFiles(rawFiles);
    const truncated = walkerTruncated || capTruncated;
    return { status: 200, body: truncated ? { files, truncated: true } : { files } };
  }

  async function applyProjectState(rawBody: unknown, authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || !hasOnlyBodyKeys(rawBody, new Set(['op']))) {
      return refuse(400, 'invalid_body');
    }
    if (!isPlainRecord(rawBody.op) || typeof rawBody.op.type !== 'string') {
      return refuse(400, 'invalid_body');
    }
    const allowedOpKeys = Object.prototype.hasOwnProperty.call(PROJECT_STATE_OP_KEYS, rawBody.op.type)
      ? PROJECT_STATE_OP_KEYS[rawBody.op.type as ProjectStateOp['type']]
      : undefined;
    if (!allowedOpKeys || !hasOnlyBodyKeys(rawBody.op, allowedOpKeys)) {
      return refuse(400, 'invalid_body');
    }
    const op = parseProjectStateOp(rawBody.op);
    if (!op) return refuse(400, 'invalid_body');
    if ('projectId' in op && !isValidParityId(op.projectId)) return refuse(400, 'invalid_id');
    if ('projectIds' in op) {
      if (op.projectIds.length > MAX_PROJECT_IDS) return refuse(400, 'invalid_body');
      if (op.projectIds.some((id) => !isValidParityId(id))) return refuse(400, 'invalid_id');
    }
    if (!deps.isProjectStateReady()) return refuse(409, 'project_state_not_ready');
    if (!authorized()) return revoked();
    const changed = deps.applyProjectStateChange(op);
    deps.broadcastSnapshotRefresh();
    if (!authorized()) return changed ? committedAfterRevoke() : revoked();
    const { state, truncated } = capProjectState(deps.getProjectState());
    return { status: 200, body: truncated ? { state, truncated: true } : { state }, ...(changed ? { committed: true } : {}) };
  }

  async function writeLaunchWrapper(
    projectIdRaw: string,
    rawBody: unknown,
    authorized: () => boolean,
  ): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    const projectId = decodeParityId(projectIdRaw);
    if (!projectId) return refuse(400, 'invalid_id');
    if (
      !isPlainRecord(rawBody)
      || !hasOnlyBodyKeys(rawBody, new Set(['wrapper']))
      || !Object.prototype.hasOwnProperty.call(rawBody, 'wrapper')
    ) {
      return refuse(400, 'invalid_body');
    }
    const parsed = parseLaunchWrapperPayload(rawBody.wrapper);
    if (parsed === 'invalid') return refuse(400, 'invalid_body');
    const project = await findProject(projectId);
    if (!authorized()) return revoked();
    if (!project) return refuse(404, 'project_not_found');
    const pathRefusal = await checkPathAllowed(project.path, authorized);
    if (pathRefusal) return pathRefusal;
    if (!authorized()) return revoked();
    const precondition = () => {
      if (!authorized()) throw new RevokedBeforeCommitError();
    };
    try {
      if (parsed === null) {
        await deps.writeLaunchWrapper(project.path, undefined, precondition, { clearCatalogSnapshot: true });
      } else {
        await deps.writeLaunchWrapper(project.path, parsed, precondition);
      }
    } catch (err) {
      if (err instanceof RevokedBeforeCommitError) return revoked();
      throw err;
    }
    deps.broadcastSnapshotRefresh();
    if (!authorized()) return committedAfterRevoke();
    if (parsed === null) {
      return { status: 200, body: { ok: true, configured: false }, committed: true };
    }
    const envNames = parsed.env ? Object.keys(parsed.env).sort() : [];
    return {
      status: 200,
      body: {
        ok: true,
        configured: true,
        binary: parsed.binary,
        separator: parsed.separator,
        envNames,
        hasEnv: envNames.length > 0,
      },
      committed: true,
    };
  }

  async function writeMcpCatalog(
    projectIdRaw: string,
    rawBody: unknown,
    authorized: () => boolean,
  ): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    const projectId = decodeParityId(projectIdRaw);
    if (!projectId) return refuse(400, 'invalid_id');
    if (
      !isPlainRecord(rawBody)
      || !hasOnlyBodyKeys(rawBody, new Set(['catalog']))
      || !Object.prototype.hasOwnProperty.call(rawBody, 'catalog')
    ) {
      return refuse(400, 'invalid_body');
    }
    const catalog = parseMcpCatalogPayload(rawBody.catalog);
    if (catalog === 'invalid') return refuse(400, 'invalid_body');
    const project = await findProject(projectId);
    if (!authorized()) return revoked();
    if (!project) return refuse(404, 'project_not_found');
    const pathRefusal = await checkPathAllowed(project.path, authorized);
    if (pathRefusal) return pathRefusal;
    if (!authorized()) return revoked();
    try {
      await deps.writeMcpCatalog(project.path, catalog, () => {
        if (!authorized()) throw new RevokedBeforeCommitError();
      });
    } catch (err) {
      if (err instanceof RevokedBeforeCommitError) return revoked();
      throw err;
    }
    deps.broadcastSnapshotRefresh();
    if (!authorized()) return committedAfterRevoke();
    return { status: 200, body: { ok: true, count: catalog.length }, committed: true };
  }

  async function writeDefaultMcps(
    projectIdRaw: string,
    rawBody: unknown,
    authorized: () => boolean,
  ): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    const projectId = decodeParityId(projectIdRaw);
    if (!projectId) return refuse(400, 'invalid_id');
    if (
      !isPlainRecord(rawBody)
      || !hasOnlyBodyKeys(rawBody, new Set(['mcpIds']))
      || !Object.prototype.hasOwnProperty.call(rawBody, 'mcpIds')
    ) {
      return refuse(400, 'invalid_body');
    }
    if (!isLaunchCatalogIds(rawBody.mcpIds)) return refuse(400, 'invalid_body');
    const mcpIds = rawBody.mcpIds.slice();
    if (Buffer.byteLength(JSON.stringify(mcpIds), 'utf8') > MAX_DEFAULT_MCPS_BYTES) {
      return refuse(400, 'invalid_body');
    }
    const project = await findProject(projectId);
    if (!authorized()) return revoked();
    if (!project) return refuse(404, 'project_not_found');
    const pathRefusal = await checkPathAllowed(project.path, authorized);
    if (pathRefusal) return pathRefusal;
    if (!authorized()) return revoked();
    try {
      await deps.writeDefaultMcps(project.path, mcpIds, () => {
        if (!authorized()) throw new RevokedBeforeCommitError();
      });
    } catch (err) {
      if (err instanceof RevokedBeforeCommitError) return revoked();
      throw err;
    }
    deps.broadcastSnapshotRefresh();
    if (!authorized()) return committedAfterRevoke();
    return { status: 200, body: { ok: true, mcpIds }, committed: true };
  }

  async function applyProjectLinks(rawBody: unknown, authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || !hasOnlyBodyKeys(rawBody, new Set(['op']))) {
      return refuse(400, 'invalid_body');
    }
    if (!isPlainRecord(rawBody.op) || typeof rawBody.op.type !== 'string') {
      return refuse(400, 'invalid_body');
    }
    const allowedOpKeys = Object.prototype.hasOwnProperty.call(PROJECT_LINKS_OP_KEYS, rawBody.op.type)
      ? PROJECT_LINKS_OP_KEYS[rawBody.op.type as ProjectLinksOp['type']]
      : undefined;
    if (!allowedOpKeys || !hasOnlyBodyKeys(rawBody.op, allowedOpKeys)) {
      return refuse(400, 'invalid_body');
    }
    let op: ProjectLinksOp;
    try {
      op = parseProjectLinksOp(rawBody.op);
    } catch {
      // telemetry-exempt: invalid op maps to closed 400 without exposing raw input.
      return refuse(400, 'invalid_body');
    }
    if (!authorized()) return revoked();
    let result: { view: ProjectLinksView; committed: boolean };
    try {
      result = await deps.applyProjectLinks(op, () => authorized());
    } catch (err) {
      if (err instanceof RevokedBeforeCommitError) return revoked();
      const message = err instanceof Error ? err.message : '';
      if (message === 'Project link pairing changed.') return revoked();
      if (!authorized()) return revoked();
      if (message === 'Annex identity is not ready for project links.') return refuse(409, 'project_links_not_ready');
      if (message.includes('isn’t paired now') || message.includes("isn't paired now")) return refuse(409, 'peer_not_paired');
      if (message === 'Too many project link records.') return refuse(409, 'project_links_limit_reached');
      if (message.startsWith('Invalid project') || message.startsWith('Invalid remote project') || message === 'A project cannot link to itself.') {
        return refuse(400, 'invalid_body');
      }
      if (message.startsWith('Only a paired controller')) return refuse(403, 'peer_role_not_allowed');
      throw err;
    }
    deps.broadcastSnapshotRefresh();
    if (!authorized()) return result.committed ? committedAfterRevoke() : revoked();
    const { view, truncated } = capProjectLinksView(result.view);
    return {
      status: 200,
      body: truncated ? { view, truncated: true } : { view },
      ...(result.committed ? { committed: true } : {}),
    };
  }

  async function resetProject(
    projectIdRaw: string,
    rawBody: unknown,
    authorized: () => boolean,
  ): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    const projectId = decodeParityId(projectIdRaw);
    if (!projectId) return refuse(400, 'invalid_id');
    if (
      !isPlainRecord(rawBody)
      || !hasOnlyBodyKeys(rawBody, new Set(['confirmName']))
      || typeof rawBody.confirmName !== 'string'
      || rawBody.confirmName.length === 0
      || rawBody.confirmName.length > MAX_RESET_CONFIRM_NAME_LENGTH
      || rawBody.confirmName.includes('\0')
    ) {
      return refuse(400, 'invalid_body');
    }
    const project = await findProject(projectId);
    if (!authorized()) return revoked();
    if (!project) return refuse(404, 'project_not_found');
    const expectedName = project.displayName || project.name;
    if (rawBody.confirmName !== expectedName) {
      return refuse(400, 'confirmation_required');
    }
    const pathRefusal = await checkPathAllowed(project.path, authorized);
    if (pathRefusal) return pathRefusal;
    const exists = await deps.clubhouseDirExists(project.path);
    if (!authorized()) return revoked();
    if (!exists) {
      return { status: 200, body: { ok: true } };
    }
    let deleteStarted = false;
    try {
      await deps.resetProject(
        project.path,
        () => {
          if (!authorized()) throw new RevokedBeforeCommitError();
        },
        () => {
          deleteStarted = true;
        },
      );
    } catch (err) {
      if (err instanceof RevokedBeforeCommitError) return revoked();
      if (!authorized()) {
        if (deleteStarted) {
          deps.broadcastSnapshotRefresh();
          return committedAfterRevoke();
        }
        return revoked();
      }
      // telemetry-exempt: matches local project:reset-project returning false on rm failure without exposing host paths.
      return { status: 200, body: { ok: false } };
    }
    deps.broadcastSnapshotRefresh();
    if (!authorized()) return committedAfterRevoke();
    return { status: 200, body: { ok: true }, committed: true };
  }

  async function reviewImportRetirement(rawBody: unknown, authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    if (
      !isPlainRecord(rawBody)
      || !hasOnlyBodyKeys(rawBody, new Set(['agentId', 'importId', 'destination']))
      || typeof rawBody.agentId !== 'string' || rawBody.agentId.length === 0 || rawBody.agentId.length > 200
      || typeof rawBody.importId !== 'string' || rawBody.importId.length === 0 || rawBody.importId.length > 200
      || typeof rawBody.destination !== 'string' || rawBody.destination.length === 0 || rawBody.destination.length > 4096
    ) {
      return refuse(400, 'invalid_body');
    }
    const result = await deps.reviewImportRetirement(rawBody.agentId, rawBody.importId, rawBody.destination);
    if (!authorized()) return revoked();
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_IMPORT_RETIRE_REPLY_BYTES) {
      return refuse(500, 'response_too_large');
    }
    return { status: 200, body: result };
  }

  async function retireImport(rawBody: unknown, authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    if (
      !isPlainRecord(rawBody)
      || !hasOnlyBodyKeys(rawBody, new Set(['reviewId']))
      || typeof rawBody.reviewId !== 'string' || rawBody.reviewId.length === 0 || rawBody.reviewId.length > 200
    ) {
      return refuse(400, 'invalid_body');
    }
    let committed = false;
    const result = await deps.retireImport(rawBody.reviewId, {
      precondition: () => {
        if (!authorized()) {
          throw new ImportError('authorization_revoked', 'This device is no longer authorized.');
        }
      },
      onCommitted: () => {
        committed = true;
      },
    });
    if (committed) deps.broadcastSnapshotRefresh();
    if (!authorized()) return committed ? committedAfterRevoke() : revoked();
    if (!committed && result.ok === false && result.reason === 'authorization_revoked') {
      return revoked();
    }
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_IMPORT_RETIRE_REPLY_BYTES) {
      return refuse(500, 'response_too_large');
    }
    return {
      status: 200,
      body: result,
      ...(committed ? { committed: true } : {}),
    };
  }

  return {
    readRepoKeys,
    checkGit,
    gitInit,
    reorderProjects,
    listClubhouseFiles,
    applyProjectState,
    writeLaunchWrapper,
    writeMcpCatalog,
    writeDefaultMcps,
    applyProjectLinks,
    resetProject,
    reviewImportRetirement,
    retireImport,
  };
}

/** Builds the default host wired with lazy service wrappers (never eager references). */
export function createDefaultAnnexProjectParityHost(broadcastSnapshotRefresh: () => void) {
  return createAnnexProjectParityHost({
    listProjects: () => projectStore.list(),
    reorderProjects: (orderedIds, precondition) =>
      (precondition ? projectStore.reorder(orderedIds, precondition) : projectStore.reorder(orderedIds)),
    repoKeysFor: (projects) => repoKeysFor(projects),
    isInsideGitRepo: (dirPath) => isInsideGitRepo(dirPath),
    gitInit: (dirPath) => runGitInit(dirPath),
    assertAllowedPath: (dirPath) => assertAllowedPath(dirPath),
    listClubhouseFiles: (projectPath) => listClubhouseFilesConfined(projectPath),
    isProjectStateReady: () => projectStateStore.isProjectStateReady(),
    applyProjectStateChange: (op) => projectStateStore.applyProjectStateChange(op),
    getProjectState: () => projectStateStore.getProjectState(),
    writeLaunchWrapper: (projectPath, wrapper, precondition, options) => {
      if (options) return writeLaunchWrapperService(projectPath, wrapper, precondition, options);
      if (precondition) return writeLaunchWrapperService(projectPath, wrapper, precondition);
      return writeLaunchWrapperService(projectPath, wrapper);
    },
    writeMcpCatalog: (projectPath, catalog, precondition) =>
      (precondition ? writeMcpCatalogService(projectPath, catalog, precondition) : writeMcpCatalogService(projectPath, catalog)),
    writeDefaultMcps: (projectPath, mcpIds, precondition) =>
      (precondition ? writeDefaultMcpsService(projectPath, mcpIds, precondition) : writeDefaultMcpsService(projectPath, mcpIds)),
    applyProjectLinks: (op, current) => changeProjectLinksFromController(op, current),
    clubhouseDirExists: async (projectPath) => {
      try {
        await fsp.lstat(path.join(projectPath, '.clubhouse'));
        return true;
      } catch {
        // telemetry-exempt: missing .clubhouse directory is an expected no-op reset.
        return false;
      }
    },
    resetProject: (projectPath, precondition, onDeleteStarted) => {
      if (onDeleteStarted) return resetProjectDirectory(projectPath, precondition, onDeleteStarted);
      if (precondition) return resetProjectDirectory(projectPath, precondition);
      return resetProjectDirectory(projectPath);
    },
    reviewImportRetirement: (agentId, importId, destination) =>
      reviewProjectImportRetirementForUser(agentId, importId, destination),
    retireImport: (reviewId, hooks) =>
      (hooks ? retireProjectImportForUser(reviewId, hooks) : retireProjectImportForUser(reviewId)),
    broadcastSnapshotRefresh,
  });
}
