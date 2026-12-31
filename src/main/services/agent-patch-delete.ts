import { agentFolderKind } from './agent-folder-review';
/**
 * Saving an agent's work as a patch file before the agent is deleted. The patch is proven to hold everything
 * in the worktree, and that is checked again right before each removal; otherwise nothing is deleted.
 * Import these from `agent-config.ts`.
 */
import * as fsp from 'fs/promises';
import { DurableAgentConfig, DeleteResult } from '../../shared/types';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { appLog } from './log-service';
import { isAgentRunning } from './agent-running';
import { witnessWorktree } from './clubhouse-delivered-files';
import { AsyncLocalStorage } from 'node:async_hooks';
import { assertDeleteReview, hasDeleteReview } from './delete-review-guard';
import { SavePatchError, listIgnored, patchBase, savePatchRefusal, sharedGitDir, snapshotWorktree, worktreeHead, worktreeTree, writeProvenPatch } from './save-patch-before-delete';
import { isWithin } from './managed-agents/worktree-paths';
import { peekProjectsChecked } from './project-store';
import { scratchRoot } from './agent-scratch';
import { agentRegistry } from './agent-registry';
import { orIfMissing } from '../util/missing-file';
import { configCache, readAgentsEntry } from './agent-config-store';
import { type SavePatchScope, savePatchScope } from './agent-worktree-removal';
import { isDurableCreationActive } from './agent-durable-creation';

/** Saving a patch is for the person at this computer, not for a delete an agent asked for and someone reviewed. */
export function assertNotReviewed(): void {
  if (hasDeleteReview()) throw new SavePatchError('reviewed_delete');
}

export function savePatchFailure(error: unknown, scope?: SavePatchScope): DeleteResult {
  const refused = savePatchRefusal(error);
  appLog('core:agent-config', 'info', 'Plain patch deletion refused', { meta: { reason: refused.code } });
  if (scope?.removalAttempted && !scope.worktreeRemoved && scope.patchIntact()) {
    return {
      ok: false,
      message: `The patch at ${scope.savePath} is complete: it holds everything that was in the worktree when the removal started, except ignored files. The folder could not be moved to the Trash, or something new is at its path, so the agent was kept. `
        + 'Anything written there since then is not in the patch.',
    };
  }
  const disposition = scope?.recordRemoved ? 'The worktree was removed and its agent record changed; later cleanup did not finish.'
    : scope?.worktreeRemoved ? 'Worktree removal was observed; agent membership cleanup remains pending.'
      : scope?.removalAttempted ? 'Removal was attempted; the original worktree disposition is unknown.' : 'Nothing was stopped or deleted.';
  return { ok: false, message: `${refused.message} ${disposition} Any saved patch was kept.`, ...(scope?.branch && { branch: structuredClone(scope.branch) }) };
}

/** The folders of all registered projects. Refuses when one is in the worktree, because it would be deleted too. */
async function projectsOutside(root: string, projectPath: string): Promise<string[]> {
  const { projects, readable } = await peekProjectsChecked();
  if (!readable || !projects.some((project) => project.path === projectPath)) throw new SavePatchError('projects_unreadable');
  const realRoot = await fsp.realpath(root);
  for (const project of projects) {
    if (isWithin(realRoot, await orIfMissing(fsp.realpath(project.path), project.path))) throw new SavePatchError('project_in_worktree');
  }
  return projects.map((project) => project.path);
}

/** The agent and worktree a patch is saved from. Changes nothing; refuses an agent that can't be saved this way. */
async function captureSavePatchSource(projectPath: string, agentId: string, expected?: Readonly<DurableAgentConfig>, windowCurrent: () => void = () => {}) {
  assertNotReviewed();
  windowCurrent();
  await assertDeleteReview(projectPath, agentId);
  if (isDurableCreationActive(agentId)) throw new SavePatchError('creation_in_progress');
  const agent = (await readAgentsEntry(projectPath)).agentsById.get(agentId);
  if (!agent?.worktreePath || isDisposedAgent(agent) || agent.creation?.state === 'creating') throw new SavePatchError('finished_worktree_required');
  if (agent.creation?.cleanupPending || await agentFolderKind(projectPath, agent) !== 'git') throw new SavePatchError('finished_worktree_required');
  const root = agent.worktreePath, record = JSON.stringify(agent);
  let retired = false;
  const check = (row: DurableAgentConfig | null | undefined = configCache.get(projectPath)?.agentsById.get(agentId)) => {
    windowCurrent();
    if (retired || (row !== undefined && JSON.stringify(row) !== record)) throw new SavePatchError('agent_changed');
    const running = [...agentRegistry.getAllRegistrations()].some(([id, { cwd }]) => cwd && isWithin(root, cwd) && isAgentRunning(id));
    if (running || isAgentRunning(agentId) || isDurableCreationActive(agentId)) throw new SavePatchError('not_stopped');
  };
  if (expected) check(expected);
  check();
  const witness = await witnessWorktree(root);
  if (!witness?.identity) throw new SavePatchError('finished_worktree_required');
  const { listHelpersEverywhere } = await import('./helper-index');
  if ((await listHelpersEverywhere(projectPath, agentId)).length > 0) throw new SavePatchError('has_helpers');
  // A repository of its own at that path would go with all its commits.
  const gitRoot = agent.controllerHelper && agent.targetProjectPath ? agent.targetProjectPath : projectPath;
  if (await sharedGitDir(gitRoot) !== await sharedGitDir(root)) throw new SavePatchError('worktree_replaced');
  const head = await worktreeHead(root);
  if (head.ref !== (agent.branch ? `refs/heads/${agent.branch}` : 'HEAD')) throw new SavePatchError('other_branch');
  const base = await patchBase(root, agent.branch, agent.branchStartSha);
  const ignored = await listIgnored(root);
  check();
  return {
    projectPath, agentId, root, witness, base, ignored, check,
    /** Every later check refuses. */
    retire() { retired = true; },
    /** The worktree as a tree, when its commit, its ignored files and the projects around it are as captured. */
    async snapshot(): Promise<{ tree: string; projects: string[] }> {
      const projects = await projectsOutside(root, projectPath);
      if ((await worktreeHead(root)).commit !== head.commit || (await listIgnored(root)).digest !== ignored.digest) throw new SavePatchError('worktree_changed');
      return { tree: await snapshotWorktree(root, base), projects };
    },
  };
}

type SavePatchSource = Awaited<ReturnType<typeof captureSavePatchSource>>;

/** What the delete dialog shows before a patch is saved. Already refuses a worktree that no patch could hold. */
export async function captureSavePatchPreview(projectPath: string, agentId: string, windowCurrent?: () => void): Promise<SavePatchSource> {
  const source = await captureSavePatchSource(projectPath, agentId, undefined, windowCurrent);
  await source.snapshot();
  source.check();
  return source;
}

const savePatchPreview = new AsyncLocalStorage<{ source: SavePatchSource; current(): void; admit(): void }>();

/** Saves from what the dialog showed. Only the dialog's own window creates this scope; `admit` runs before the first removal. */
export function withSavePatchPreview<T>(source: SavePatchSource, current: () => void, operation: () => Promise<T>, admit: () => void = current): Promise<T> {
  current();
  source.check();
  return savePatchPreview.run({ source, current, admit }, operation);
}

/** Saves the patch and proves it. The delete itself only happens in `run`. */
export async function prepareSaveAsPatch(projectPath: string, agentId: string, savePath: string, expected?: Readonly<DurableAgentConfig>) {
  assertNotReviewed();
  const preview = savePatchPreview.getStore();
  const source = preview?.source ?? await captureSavePatchSource(projectPath, agentId, expected);
  const isSource = (project: string, agent: string) => source.projectPath === project && source.agentId === agent;
  if (!isSource(projectPath, agentId)) throw new SavePatchError('agent_changed');
  if (expected) source.check(expected);
  preview?.current();
  if (!preview && source.ignored.summary.files + source.ignored.summary.folders > 0) throw new SavePatchError('preview_required');
  const { tree, projects } = await source.snapshot();
  // Never put the sole saved copy in a directory disposal or the orphan sweep can reclaim.
  const assertSaved = await writeProvenPatch(source.root, source.base, tree, savePath, [...projects, scratchRoot()]);
  const scope: SavePatchScope = {
    savePath, witness: source.witness, removalAttempted: false, worktreeRemoved: false, recordRemoved: false,
    check(project, agent, row) {
      preview?.current();
      if (!isSource(project, agent)) throw new SavePatchError('agent_changed');
      source.check(row);
      assertSaved();
    },
    patchIntact() {
      try {
        assertSaved();
        return true;
      } catch {
        // telemetry-exempt: a patch that was changed or removed is an answer here; the delete's own failure is logged.
        return false;
      }
    },
    async beforeRemoval() {
      // A snapshot's own checks can take a while, so the files are looked at once more after them.
      if ((await source.snapshot()).tree !== tree || await worktreeTree(source.root) !== tree
        || (await listIgnored(source.root)).digest !== source.ignored.digest) throw new SavePatchError('worktree_changed');
      scope.check(projectPath, agentId);
      if (!scope.removalAttempted) preview?.admit();
    },
  };
  let used = false;
  return {
    current: () => scope.check(projectPath, agentId),
    failure: (error: unknown) => savePatchFailure(error, scope),
    async run<T>(operation: () => Promise<T>): Promise<T> {
      assertNotReviewed();
      scope.check(projectPath, agentId);
      if (used) throw new SavePatchError('patch_changed');
      used = true;
      return await savePatchScope.run(scope, operation);
    },
  };
}
