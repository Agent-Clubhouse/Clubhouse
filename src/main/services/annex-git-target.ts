import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { GitWorktreeEntry } from '../../shared/types';
import { isValidRemoteWorktreeId } from '../../shared/remote-worktree';
import * as gitService from './git-service';

export interface GitTargetSelection {
  agentId?: unknown;
  expectedWorktreePath?: unknown;
  worktreeId?: unknown;
}

export class GitTargetError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

export interface ConfinedWorktree {
  worktreeId: string;
  realPath: string;
  displayPath: string;
  label: string;
  branch: string;
  isBare: boolean;
  isMain: boolean;
}

export interface WorktreeConfinementDeps {
  listWorktrees?: (dirPath: string) => Promise<GitWorktreeEntry[]>;
  findGitCommonDir?: (dirPath: string) => Promise<string | null>;
  probeRepoTopLevel?: typeof gitService.probeRepoTopLevel;
  homeDir?: () => string;
  carryPrefix?: boolean;
  requireExistingPrefix?: boolean;
  maxEntries?: number;
}

export interface GitScope {
  /** Canonical path of the selected project folder (or `<worktree>/<prefix>` for a subfolder project's worktree). */
  cwdReal: string;
  /** Canonical path of `git rev-parse --show-toplevel`. */
  topReal: string;
  /** POSIX path relative to `topReal`: `''` at repository root or `'sub'` without a trailing slash. */
  prefix: string;
}

interface GitTargetRefusal {
  ok: false;
  status: number;
  error: string;
}

const refused = (status: number, error: string): GitTargetRefusal => ({ ok: false, status, error });

export type ConfinedWorktreesResult = GitTargetRefusal | {
  ok: true;
  commonDirReal: string;
  projectTopReal: string;
  prefix: string;
  entries: ConfinedWorktree[];
};

const orNull = (): null => null;
export const realPathOf = (target: string): Promise<string | null> => realpath(target).catch(orNull);
export const statOf = (target: string) => lstat(target).catch(orNull);
/** Whether a path isn't there, as for a deleted file. Any other failure refuses the target. */
export const isMissing = (err: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '');

export const within = (root: string, target: string) =>
  target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

const hasInvalidPrefixSegment = (prefix: string): boolean =>
  prefix.includes('\0')
  || prefix.includes('\\')
  || prefix.startsWith('/')
  || prefix.endsWith('/')
  || prefix.split('/').some((s) => !s || s === '.' || s === '..' || s.toLowerCase() === '.git');

/** Verify no existing segment of `prefix` under `topReal` is a symlink or non-directory. */
export async function verifyPrefixChain(topReal: string, prefixSegments: string[]): Promise<boolean> {
  let probe = topReal;
  for (const seg of prefixSegments) {
    probe = path.join(probe, seg);
    try {
      const st = await lstat(probe);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    } catch (err) {
      // telemetry-exempt: a missing folder is fine, anything else refuses the target.
      return isMissing(err);
    }
  }
  return true;
}

/** The repository a folder is in: its real path, the repository's top folder, and the way from one to the other. */
export async function findGitScope(folder: string, probeTopLevel = gitService.probeRepoTopLevel): Promise<GitScope | GitTargetRefusal> {
  const cwdReal = await realPathOf(path.resolve(folder));
  if (!cwdReal || !(await statOf(cwdReal))?.isDirectory()) return refused(403, 'path_traversal');

  const topProbe = await probeTopLevel(cwdReal);
  if ('notRepo' in topProbe) return refused(409, 'not_git_repo');
  if ('error' in topProbe) return refused(500, 'git_scope_failed');

  const topReal = await realPathOf(topProbe.top);
  if (!topReal || !within(topReal, cwdReal)) return refused(403, 'path_traversal');
  const prefix = path.relative(topReal, cwdReal).split(path.sep).join('/').replace(/\/+$/, '');
  return prefix && hasInvalidPrefixSegment(prefix) ? refused(403, 'path_traversal') : { cwdReal, topReal, prefix };
}

function normalizeSlash(input: string): string {
  return input.replace(/\\/g, '/').replace(/\/+$/, '');
}

export function isWindowsAbsolute(input: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(input);
}

/**
 * Replaces a directory root prefix at a path boundary (supporting both `/` and `\`
 * spellings and Windows case-insensitivity). Returns null when the path does not
 * start with the given root.
 */
export function replacePathPrefix(filePath: string, root: string | undefined, replacement: string): string | null {
  if (!root) return null;
  const normRoot = normalizeSlash(root);
  if (!normRoot || normRoot === '/') return null;
  const normFile = filePath.replace(/\\/g, '/');
  const caseInsensitive = isWindowsAbsolute(normRoot) || isWindowsAbsolute(normFile);
  const cmpFile = caseInsensitive ? normFile.toLowerCase() : normFile;
  const cmpRoot = caseInsensitive ? normRoot.toLowerCase() : normRoot;
  if (cmpFile === cmpRoot) return replacement;
  if (cmpFile.startsWith(`${cmpRoot}/`)) {
    return `${replacement}${normFile.slice(normRoot.length)}`;
  }
  return null;
}

/**
 * Redact the host's home directory prefix to `~` for display over Annex (#4669).
 * Boundary-safe across POSIX and Windows path spellings so sibling directories
 * like `/Users/alice2` are never falsely shortened.
 */
export function redactHomePath(rawPath: string, homeDir: string = os.homedir()): string {
  return replacePathPrefix(rawPath, homeDir, '~') ?? rawPath;
}

/**
 * Deterministic opaque worktree selector key scoped to the repository's canonical
 * common git dir and the worktree's canonical realpath (#4669).
 */
export function computeWorktreeId(commonDirReal: string, worktreeReal: string): string {
  const norm = (p: string) => {
    const slash = normalizeSlash(p);
    return process.platform === 'win32' ? slash.toLowerCase() : slash;
  };
  const digest = createHash('sha256')
    .update('clubhouse:worktree:v1\0')
    .update(norm(commonDirReal))
    .update('\0')
    .update(norm(worktreeReal))
    .digest('hex')
    .slice(0, 24);
  return `wt_${digest}`;
}

/**
 * List a registered project's git worktrees from `git worktree list --porcelain`,
 * resolved via realpath and confined to the registered project's repository
 * (matching `--git-common-dir` and `--show-toplevel`, non-bare, existing directory).
 */
export async function listConfinedWorktrees(
  projectPath: string,
  deps: WorktreeConfinementDeps = {},
): Promise<ConfinedWorktreesResult> {
  const findCommonDir = deps.findGitCommonDir ?? gitService.findGitCommonDir;
  const probeTopLevel = deps.probeRepoTopLevel ?? gitService.probeRepoTopLevel;
  const listTrees = deps.listWorktrees ?? gitService.listWorktrees;
  const homeDir = (deps.homeDir ?? os.homedir)();

  const scope = await findGitScope(projectPath, probeTopLevel);
  if ('error' in scope) return scope;
  const { cwdReal: projectReal, topReal: projectTopReal, prefix } = scope;

  const projectCommonDir = await findCommonDir(projectReal);
  if (!projectCommonDir) return refused(409, 'not_git_repo');

  const rawEntries = await listTrees(projectReal);
  const seen = new Set<string>();
  const entries: ConfinedWorktree[] = [];

  for (const entry of rawEntries) {
    if (deps.maxEntries !== undefined && entries.length >= deps.maxEntries) break;
    if (entry.isBare) continue;
    const entryReal = await realPathOf(entry.path);
    if (!entryReal || seen.has(entryReal)) continue;
    const entryStat = await statOf(entryReal);
    if (!entryStat?.isDirectory()) continue;

    // Every listed worktree must belong to the registered project's repository
    // and resolve to its own top-level worktree root.
    const entryCommonDir = await findCommonDir(entryReal);
    if (!entryCommonDir || entryCommonDir !== projectCommonDir) continue;

    const entryTop = await probeTopLevel(entryReal);
    if (!('top' in entryTop)) continue;
    const entryTopReal = await realPathOf(entryTop.top);
    if (!entryTopReal || entryTopReal !== entryReal) continue;

    seen.add(entryReal);
    entries.push({
      worktreeId: computeWorktreeId(projectCommonDir, entryReal),
      realPath: entryReal,
      displayPath: redactHomePath(entry.path, homeDir),
      label: entry.label,
      branch: entry.branch,
      isBare: false,
      isMain: entryReal === projectTopReal,
    });
  }

  return {
    ok: true,
    commonDirReal: projectCommonDir,
    projectTopReal,
    prefix,
    entries,
  };
}

/**
 * Resolve one opaque `worktreeId` to its confined host directory for `projectPath` (#4669).
 * Re-verifies realpath and common git dir immediately before returning to guard against swaps.
 */
export async function resolveConfinedWorktreeById(
  projectPath: string,
  worktreeId: unknown,
  deps: WorktreeConfinementDeps = {},
): Promise<string> {
  if (!isValidRemoteWorktreeId(worktreeId)) {
    throw new GitTargetError(400, 'invalid_worktree_id');
  }
  const listed = await listConfinedWorktrees(projectPath, deps);
  if ('error' in listed) {
    throw new GitTargetError(listed.status, listed.error);
  }
  const match = listed.entries.find((e) => e.worktreeId === worktreeId);
  if (!match) {
    throw new GitTargetError(404, 'worktree_not_found');
  }

  // Re-verify confinement after listing so a path swap during discovery is rejected.
  const findCommonDir = deps.findGitCommonDir ?? gitService.findGitCommonDir;
  const finalReal = await realPathOf(match.realPath);
  const finalCommon = finalReal ? await findCommonDir(finalReal) : null;
  if (!finalReal || finalReal !== match.realPath || finalCommon !== listed.commonDirReal) {
    throw new GitTargetError(409, 'git_worktree_unavailable');
  }

  if (listed.prefix) {
    const segments = listed.prefix.split('/');
    if (!await verifyPrefixChain(finalReal, segments)) {
      throw new GitTargetError(403, 'path_traversal');
    }
    if (deps.carryPrefix) {
      const carried = path.join(finalReal, ...segments);
      if (!within(finalReal, carried)) {
        throw new GitTargetError(403, 'path_traversal');
      }
      if (deps.requireExistingPrefix) {
        const carriedStat = await statOf(carried);
        if (!carriedStat || carriedStat.isSymbolicLink() || !carriedStat.isDirectory()) {
          throw new GitTargetError(409, 'git_worktree_unavailable');
        }
      }
      return carried;
    }
  }

  return finalReal;
}

/** Resolve only host-owned registrations or a confined worktree id. Never takes a raw path as authority. */
export async function resolveGitTarget(
  projectPath: string,
  selection: GitTargetSelection,
  agents: () => Promise<Array<{ id: string; worktreePath?: string | null }>>,
  worktrees: () => Promise<Array<{ path: string }>>,
  worktreeDeps?: WorktreeConfinementDeps,
): Promise<string> {
  if (selection.worktreeId !== undefined) {
    if (selection.agentId !== undefined || selection.expectedWorktreePath !== undefined) {
      throw new GitTargetError(400, 'git_target_conflict');
    }
    return resolveConfinedWorktreeById(projectPath, selection.worktreeId, worktreeDeps);
  }
  if (selection.agentId === undefined && selection.expectedWorktreePath === undefined) return projectPath;
  if (typeof selection.agentId !== 'string' || !selection.agentId || typeof selection.expectedWorktreePath !== 'string' || !selection.expectedWorktreePath) {
    throw new GitTargetError(400, 'git_target_required');
  }
  const agent = (await agents()).find((a) => a.id === selection.agentId);
  if (!agent) throw new GitTargetError(404, 'agent_not_found');
  const cwd = agent.worktreePath || projectPath;
  // Compare the registration itself too: a moved registration must not pass via a path alias.
  if (cwd !== selection.expectedWorktreePath) throw new GitTargetError(409, 'git_target_changed');
  try {
    const canonical = await realpath(cwd);
    const registered = await worktrees();
    for (const entry of registered) {
      if (await realPathOf(entry.path) === canonical) {
        const current = (await agents()).find((a) => a.id === selection.agentId);
        if (!current || (current.worktreePath || projectPath) !== cwd) throw new GitTargetError(409, 'git_target_changed');
        return cwd;
      }
    }
  } catch (err) { if (err instanceof GitTargetError) throw err; /* Missing directory/registration is not evidence of the project root. */ }
  throw new GitTargetError(409, 'git_worktree_unavailable');
}
