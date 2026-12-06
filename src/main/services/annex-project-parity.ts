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
import type { Project } from '../../shared/types';
import {
  parseProjectStateOp,
  type ProjectState,
  type ProjectStateOp,
} from '../../shared/project-state';
import { isValidParityId } from '../../shared/remote-agent-parity';
import { decodeParityId } from './annex-agent-parity';
import type { AppParityReply } from './annex-app-parity';
import { isInsideGitRepo } from './git-service';
import { assertAllowedPath } from './path-sandbox';
import { repoKeysFor } from './project-repo-keys';
import * as projectStateStore from './project-state-store';
import * as projectStore from './project-store';

export interface ConfinedClubhouseFilesResult {
  files: string[];
  truncated: boolean;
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
  broadcastSnapshotRefresh: () => void;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const MAX_PROJECT_IDS = 1000;
export const MAX_CLUBHOUSE_FILES = 10_000;
export const MAX_CLUBHOUSE_FILES_BYTES = 512 * 1024;
export const MAX_REPO_KEYS_BYTES = 256 * 1024;
export const MAX_PROJECTS_REPLY_BYTES = 512 * 1024;
export const MAX_PROJECT_STATE_REPLY_BYTES = 512 * 1024;
/** Covers 6x JSON \uXXXX escaping of MAX_PROJECT_IDS (1000) x 240-char parity IDs plus wrapper JSON. */
export const PROJECT_PARITY_WRITE_MAX_BYTES = 1600 * 1024;
const GIT_INIT_TIMEOUT_MS = 10_000;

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

  return {
    readRepoKeys,
    checkGit,
    gitInit,
    reorderProjects,
    listClubhouseFiles,
    applyProjectState,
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
    broadcastSnapshotRefresh,
  });
}
