/**
 * Host handlers for remote project parity (#4675): repo-keys, git check/init,
 * project reorder, confined .clubhouse file listing, and project state apply.
 *
 * Every handler delegates to the same host services and validation as the
 * local IPC handlers in src/main/ipc/project-handlers.ts.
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
import { decodeParityId, type AgentParityReply } from './annex-agent-parity';
import { isInsideGitRepo } from './git-service';
import { assertAllowedPath } from './path-sandbox';
import { repoKeysFor } from './project-repo-keys';
import * as projectStateStore from './project-state-store';
import * as projectStore from './project-store';

export interface AnnexProjectParityDeps {
  listProjects: () => Promise<Project[]>;
  reorderProjects: (orderedIds: string[]) => Promise<Project[]>;
  repoKeysFor: (projects: ReadonlyArray<{ id: string; path: string }>) => Promise<Record<string, string>>;
  isInsideGitRepo: (dirPath: string) => Promise<boolean>;
  gitInit: (dirPath: string) => Promise<boolean>;
  assertAllowedPath: (dirPath: string) => Promise<void>;
  listClubhouseFiles: (projectPath: string) => Promise<string[]>;
  isProjectStateReady: () => boolean;
  applyProjectStateChange: (op: ProjectStateOp, source?: { clientId: string; seq: number }) => boolean;
  getProjectState: () => ProjectState;
  broadcastSnapshotRefresh: () => void;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_PROJECT_IDS = 1000;
const MAX_CLUBHOUSE_FILES = 10_000;
const GIT_INIT_TIMEOUT_MS = 10_000;

const refuse = (status: number, error: string): AgentParityReply => ({ status, body: { error } });
const revoked = (): AgentParityReply => refuse(403, 'authorization_revoked');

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

/** Recursively lists entries under `<projectPath>/.clubhouse` without following symlinks. */
export async function listClubhouseFilesConfined(projectPath: string): Promise<string[]> {
  const clubhouseDir = path.join(projectPath, '.clubhouse');
  let rootStat: Awaited<ReturnType<typeof fsp.lstat>>;
  try {
    rootStat = await fsp.lstat(clubhouseDir);
  } catch {
    return [];
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];

  const results: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    if (results.length >= MAX_CLUBHOUSE_FILES) return;
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= MAX_CLUBHOUSE_FILES) break;
      if (entry.isSymbolicLink()) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        results.push(`${rel}/`);
        await walk(path.join(dir, entry.name), rel);
      } else {
        results.push(rel);
      }
    }
  };
  await walk(clubhouseDir, '');
  return results;
}

export function createAnnexProjectParityHost(deps: AnnexProjectParityDeps) {
  async function findProject(projectId: string): Promise<Project | null> {
    const projects = await deps.listProjects();
    return projects.find((p) => p.id === projectId) ?? null;
  }

  async function readRepoKeys(authorized: () => boolean): Promise<AgentParityReply> {
    if (!authorized()) return revoked();
    const projects = await deps.listProjects();
    if (!authorized()) return revoked();
    const repoKeys = await deps.repoKeysFor(projects);
    if (!authorized()) return revoked();
    return { status: 200, body: { repoKeys } };
  }

  async function checkGit(projectIdRaw: string, authorized: () => boolean): Promise<AgentParityReply> {
    if (!authorized()) return revoked();
    const projectId = decodeParityId(projectIdRaw);
    if (!projectId) return refuse(400, 'invalid_id');
    const project = await findProject(projectId);
    if (!authorized()) return revoked();
    if (!project) return refuse(404, 'project_not_found');
    await deps.assertAllowedPath(project.path);
    if (!authorized()) return revoked();
    const isGitRepo = await deps.isInsideGitRepo(project.path);
    if (!authorized()) return revoked();
    return { status: 200, body: { isGitRepo } };
  }

  async function gitInit(projectIdRaw: string, rawBody: unknown, authorized: () => boolean): Promise<AgentParityReply> {
    if (!authorized()) return revoked();
    const projectId = decodeParityId(projectIdRaw);
    if (!projectId) return refuse(400, 'invalid_id');
    if (rawBody !== undefined && (!isPlainRecord(rawBody) || Object.keys(rawBody).length > 0)) {
      return refuse(400, 'invalid_body');
    }
    const project = await findProject(projectId);
    if (!authorized()) return revoked();
    if (!project) return refuse(404, 'project_not_found');
    await deps.assertAllowedPath(project.path);
    if (!authorized()) return revoked();
    const ok = await deps.gitInit(project.path);
    if (!authorized()) return revoked();
    return { status: 200, body: { ok } };
  }

  async function reorderProjects(rawBody: unknown, authorized: () => boolean): Promise<AgentParityReply> {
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
    const projects = await deps.reorderProjects(orderedIds);
    deps.broadcastSnapshotRefresh();
    if (!authorized()) return revoked();
    return { status: 200, body: { projects } };
  }

  async function listClubhouseFiles(projectIdRaw: string, authorized: () => boolean): Promise<AgentParityReply> {
    if (!authorized()) return revoked();
    const projectId = decodeParityId(projectIdRaw);
    if (!projectId) return refuse(400, 'invalid_id');
    const project = await findProject(projectId);
    if (!authorized()) return revoked();
    if (!project) return refuse(404, 'project_not_found');
    await deps.assertAllowedPath(project.path);
    if (!authorized()) return revoked();
    const files = await deps.listClubhouseFiles(project.path);
    if (!authorized()) return revoked();
    return { status: 200, body: { files } };
  }

  async function applyProjectState(rawBody: unknown, authorized: () => boolean): Promise<AgentParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || !hasOnlyBodyKeys(rawBody, new Set(['op', 'clientId', 'seq']))) {
      return refuse(400, 'invalid_body');
    }
    const op = parseProjectStateOp(rawBody.op);
    if (!op) return refuse(400, 'invalid_body');
    if ('projectId' in op && !isValidParityId(op.projectId)) return refuse(400, 'invalid_id');
    if ('projectIds' in op) {
      if (op.projectIds.length > MAX_PROJECT_IDS) return refuse(400, 'invalid_body');
      if (op.projectIds.some((id) => !isValidParityId(id))) return refuse(400, 'invalid_id');
    }
    // Validate optional wire fields if supplied, but never forward a remote source
    // into the host's local window ack table so a remote cannot collide with or evict
    // a local window's clientId.
    if (rawBody.clientId !== undefined || rawBody.seq !== undefined) {
      if (
        typeof rawBody.clientId !== 'string'
        || rawBody.clientId.length === 0
        || rawBody.clientId.length > 128
        || typeof rawBody.seq !== 'number'
        || !Number.isSafeInteger(rawBody.seq)
        || rawBody.seq < 1
      ) {
        return refuse(400, 'invalid_body');
      }
    }
    if (!deps.isProjectStateReady()) return refuse(409, 'project_state_not_ready');
    if (!authorized()) return revoked();
    deps.applyProjectStateChange(op);
    deps.broadcastSnapshotRefresh();
    if (!authorized()) return revoked();
    return { status: 200, body: { state: deps.getProjectState() } };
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
    reorderProjects: (orderedIds) => projectStore.reorder(orderedIds),
    repoKeysFor: (projects) => repoKeysFor(projects),
    isInsideGitRepo: (dirPath) => isInsideGitRepo(dirPath),
    gitInit: (dirPath) => runGitInit(dirPath),
    assertAllowedPath: (dirPath) => assertAllowedPath(dirPath),
    listClubhouseFiles: (projectPath) => listClubhouseFilesConfined(projectPath),
    isProjectStateReady: () => projectStateStore.isProjectStateReady(),
    applyProjectStateChange: (op, source) => projectStateStore.applyProjectStateChange(op, source),
    getProjectState: () => projectStateStore.getProjectState(),
    broadcastSnapshotRefresh,
  });
}
