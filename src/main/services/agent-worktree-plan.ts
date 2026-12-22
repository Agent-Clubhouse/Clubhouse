/** Where a new agent's worktree goes and which branch it gets. */
import * as path from 'path';
import type { DurableWorktreeOptions, StartDurableCreationParams } from '../../shared/types';
import { tagError } from '../telemetry/types';
import { assertAgentGitName } from '../../shared/agent-name';
import {
  getControllerHelperDir,
  getControllerHelperWorktreePath,
  getDispatcherHelpersPath,
  isDispatcherHelpersPath,
  isDispatcherPath,
} from './dispatcher/dispatcher-paths';

export function clubhouseDir(projectPath: string): string {
  return path.join(projectPath, '.clubhouse');
}

/** The folder every agent worktree lives in. */
export function agentsDir(projectPath: string): string {
  return path.join(clubhouseDir(projectPath), 'agents');
}

/**
 * The worktree folder for an agent named `name`: `<project>/.clubhouse/agents/<name>`.
 * Throws when the name is not a valid agent folder name, or when the path
 * would land anywhere but directly inside `.clubhouse/agents/` (#2221).
 */
export function resolveAgentWorktreePath(projectPath: string, name: string): string {
  assertAgentGitName(name, 'folder');
  const root = path.resolve(agentsDir(projectPath));
  const target = path.resolve(root, name);
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel !== name) {
    throw new Error(`The agent's worktree must stay inside ${root}.`);
  }
  return path.join(agentsDir(projectPath), name);
}

/** What the worktree of a new agent will be. */
export interface WorktreePlan {
  folder: string;
  wtPath: string;
  branch: string;
  /** True when the caller named the branch; an existing branch is then refused. */
  branchNamed: boolean;
  branchFrom?: string;
  /** Target git repository for a project-targeted controller helper (#4749). */
  gitRepoPath?: string;
  /** Isolated non-git scratch dir for a non-project controller helper (#4749). */
  scratchDir?: boolean;
  /** Enclosing `<baseDir>/dispatcher-helpers/<helperId>` directory for controller helpers (#4749). */
  controllerHelperDir?: string;
}

/**
 * Why `ref` cannot be used as the place a new branch starts from, or null.
 * Looser than a branch name (tags, remote branches and commit ids are fine),
 * but never empty, option-like, or containing whitespace or control characters.
 * git resolves it to a commit before anything is created.
 */
export function branchFromProblem(ref: unknown): string | null {
  if (typeof ref !== 'string' || ref.length === 0) return 'Enter the branch or commit to start from.';
  if (ref.length > 256) return 'Keep the branch to start from to 256 characters or fewer.';
  if (ref.startsWith('-')) return 'The branch to start from cannot start with -.';
  // eslint-disable-next-line no-control-regex -- Starting Git refs must reject whitespace and ASCII control characters.
  if (/[\s\u0000-\u001f\u007f]/.test(ref)) return 'The branch to start from cannot contain spaces or control characters.';
  return null;
}

/** Plan the scratch dir or git worktree for a Dispatcher controller helper (#4749). */
export function planControllerHelperWorktree(
  helperId: string,
  name: string,
  params: StartDurableCreationParams,
): WorktreePlan {
  try {
    const controllerHelperDir = getControllerHelperDir(helperId);
    if (!params.targetProjectPath) {
      return {
        folder: helperId,
        wtPath: controllerHelperDir,
        branch: '',
        branchNamed: false,
        scratchDir: true,
        controllerHelperDir,
      };
    }
    const folder = params.folderName ?? name;
    assertAgentGitName(folder, 'folder');
    const wtPath = getControllerHelperWorktreePath(helperId);
    const branch = params.branchName ?? `${folder}/standby`;
    assertAgentGitName(branch, 'branch');
    if (params.branchFrom !== undefined) {
      const problem = branchFromProblem(params.branchFrom);
      if (problem) throw new Error(problem);
    }
    return {
      folder,
      wtPath,
      branch,
      branchNamed: params.branchName !== undefined,
      ...(params.branchFrom !== undefined ? { branchFrom: params.branchFrom } : {}),
      gitRepoPath: params.targetProjectPath,
      controllerHelperDir,
    };
  } catch (err) {
    throw tagError(err, 'validation');
  }
}

/** Enforce controller-helper storage isolation: records belong exclusively in `<baseDir>/dispatcher-helpers/`. */
export function assertControllerHelperStore(projectPath: string, params: StartDurableCreationParams): void {
  if (params.controllerHelper && !isDispatcherHelpersPath(projectPath)) {
    throw tagError(new Error('Controller helpers must be stored in the dispatcher-helpers store.'), 'validation');
  }
  if (isDispatcherPath(projectPath) && params.parentAgentId) {
    throw tagError(new Error('Controller helpers cannot be stored in the Dispatcher folder; use the dispatcher-helpers store.'), 'validation');
  }
}

/** True when `dir` is strictly inside `<baseDir>/dispatcher-helpers/`. */
export function isInsideDispatcherHelpersDir(dir: string): boolean {
  const root = path.resolve(getDispatcherHelpersPath());
  const target = path.resolve(dir);
  const rel = path.relative(root, target);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Validate the folder and branch (#2221 rules) and the branch-from of a new
 * agent's worktree. Throws (tagged `validation`) on the first bad one.
 */
export function planDurableWorktree(projectPath: string, name: string, options: DurableWorktreeOptions): WorktreePlan {
  try {
    const folder = options.folderName ?? name;
    const wtPath = resolveAgentWorktreePath(projectPath, folder);
    const branch = options.branchName ?? `${folder}/standby`;
    assertAgentGitName(branch, 'branch');
    if (options.branchFrom !== undefined) {
      const problem = branchFromProblem(options.branchFrom);
      if (problem) throw new Error(problem);
    }
    return {
      folder, wtPath, branch,
      branchNamed: options.branchName !== undefined,
      ...(options.branchFrom !== undefined ? { branchFrom: options.branchFrom } : {}),
    };
  } catch (err) {
    throw tagError(err, 'validation');
  }
}
