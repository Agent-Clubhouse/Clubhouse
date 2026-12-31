import { agentFolderIdentity, agentFolderKind } from './agent-folder-review';
/** Disposing of helpers: what is checked first, and what happens to a deleted agent's helpers. */
import { lstatSync } from 'node:fs';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { errorText } from '../../shared/error-text';
import { DeleteResult, DurableAgentConfig, HelperCascadeResult, HelperDeleteChoice, HelperDisposeBlock, HelperDisposeChecks } from '../../shared/types';
import { getDurableConfig, peekDurableConfigs, peekDurableConfigsComplete } from './agent-config-queries';
import { cloneAgents, flushAgentConfig, readAgents, readAgentsEntry, writeAgents } from './agent-config-store';
import { isDurableCreationActive, stopDurableCreation } from './agent-durable-creation';
import { afterDeletion, helpersEnded, isLocalHelperOf, releaseForeignHelpersOf, releaseHelpersOf } from './agent-ending';
import { AgentNotFoundError, FolderInspectionRefusal } from './agent-errors';
import { ownsAgentBranch } from './agent-git';
import { branchesDisposedWith, hasWorkAtRisk, removeScratchWorktrees, workLostWith } from './agent-loss-checks';
import { cleanAgentScratch } from './agent-scratch-cleanup';
import { folderRemoval, isFolderLink, TRASHED, TrashFailedError, withFolderNote } from './agent-folder-removal';
import { assertAgentFolderRemovalReady, removeAgentWorktree, type AgentFolderWitness } from './agent-worktree-removal';
import { witnessWorktree } from './clubhouse-delivered-files';
import {
  assertDeleteReview, assertDeleteReviewRecords, hasDeleteReview, noteDeleteReviewEffect, noteDeleteReviewProgress, reviewedDeleteMessage,
} from './delete-review-guard';
import { dropGrantRequestsFor } from './grant-requests';
import { captureHelperUsage } from './helper-evals-capture';
import { captureHelperEval } from './helper-evals-store';
import { logFailure } from './log-failure';
import { forgetDelivery } from './managed-agents/delivery-records';

// Git and filesystem failures can contain host paths or arbitrary repository text.
function inspectionMessage(error: unknown, witness = false): string {
  if (error instanceof FolderInspectionRefusal) return error.message;
  return witness ? 'Clubhouse cannot read the folder to verify this helper’s files' : "Clubhouse couldn't check the helper folder or its Git history";
}

/**
 * Take deleted helpers' records out of agents.json, once `save` has kept them
 * elsewhere. Leaves alone every id that isn't a deleted helper here and every
 * record that changed while it was saved, and takes nothing from a list that
 * may be missing records. Returns the ids taken, when agents.json is written.
 */
export async function takeDisposedRows(
  projectPath: string, ids: ReadonlySet<string>, save: (rows: DurableAgentConfig[]) => Promise<void>,
): Promise<string[]> {
  if (!(await peekDurableConfigsComplete(projectPath)).complete) return [];
  const rows = cloneAgents((await readAgents(projectPath)).filter((agent) => ids.has(agent.id) && isDisposedAgent(agent)));
  if (!rows.length || !(await peekDurableConfigsComplete(projectPath)).complete) return [];
  await save(rows);
  const saved = new Map(rows.map((agent) => [agent.id, JSON.stringify(agent)]));
  const agents = await readAgents(projectPath);
  const kept = agents.filter((agent) => !saved.has(agent.id) || saved.get(agent.id) !== JSON.stringify(agent));
  if (kept.length === agents.length) return [];
  await writeAgents(projectPath, kept);
  await flushAgentConfig(projectPath);
  const left = new Set(kept.map((agent) => agent.id));
  return rows.map((agent) => agent.id).filter((id) => !left.has(id));
}

// --- Helpers (#2224) ---
//
// A helper is a durable agent whose `parentAgentId` names another durable
// agent, in the same project or, with `parentProjectPath` (#2511), in another
// one. Disposing a helper removes its worktree and branch but keeps its row
// and session history with `disposedAt` set. The functions here that take a
// parent's project only see helpers in that project; helper-index.ts finds
// them in every project.

/**
 * The helpers of an agent in sidebar order: direct ones, or every live helper
 * below it with `recursive`. Disposed ones only when asked (never recursive).
 */
export async function listHelpers(
  projectPath: string,
  agentId: string,
  options: { includeDisposed?: boolean; recursive?: boolean } = {},
): Promise<DurableAgentConfig[]> {
  const agents = [...await peekDurableConfigs(projectPath)];
  if (options.recursive) return liveDescendants(agents, agentId);
  return agents.filter((a) => isLocalHelperOf(a, agentId) && (options.includeDisposed || !isDisposedAgent(a)));
}

/**
 * Why a helper's creation stops it being disposed, or null. A creation running
 * in this process does not block: disposeAgent cancels it and lets it settle
 * first. One still marked 'creating' that this process is not running (another
 * Clubhouse instance owns it) blocks, since its worktree is not ours to touch.
 */
export function helperCreationBlock(agent: DurableAgentConfig): string | null {
  return agent.creation?.state === 'creating' && !isDurableCreationActive(agent.id)
    ? 'it is still being created in another Clubhouse window'
    : null;
}

/** Whether a person can delete this folder whole although it could not be checked: it is there to move. */
const canDeleteAll = (agent: DurableAgentConfig) => !agent.controllerHelper && !!agent.worktreePath
  && !!lstatSync(agent.worktreePath, { throwIfNoEntry: false });
const failed = (agent: DurableAgentConfig, checks: HelperDisposeChecks): HelperDisposeChecks =>
  canDeleteAll(agent) ? { ...checks, canDeleteAll: true } : checks;

/**
 * The delete status checks for an agent before its worktree and branch go:
 * uncommitted files, commits deleting the branch would destroy, and commits
 * not merged into the base branch. Fails closed: if any check can't run, or a
 * missing folder could not be removed, the result carries `error` and disposal
 * is blocked. `alsoDeleted`: the branches a cascade deletes.
 */
export async function getDisposeChecks(
  projectPath: string,
  agentId: string,
  options: { alsoDisposed?: string[]; alsoDeleted?: string[] } = {},
): Promise<HelperDisposeChecks> {
  const agentsById = new Map((await peekDurableConfigs(projectPath)).map((agent) => [agent.id, agent]));
  const agent = agentsById.get(agentId);
  if (!agent) return { dirty: 0, unpushed: 0, unmerged: null, error: 'agent not found' };
  const creating = helperCreationBlock(agent);
  if (creating) return { dirty: 0, unpushed: 0, unmerged: null, error: creating };
  if (isDisposedAgent(agent)) return { dirty: 0, unpushed: 0, unmerged: 0 };
  // A creation running here has made nothing anyone worked in; disposing cancels it.
  if (isDurableCreationActive(agentId)) return { dirty: 0, unpushed: 0, unmerged: 0 };
  try {
    // A parent in another project (#2511) has its branch in another repository.
    const parentBranch = agent.parentAgentId && !agent.parentProjectPath ? agentsById.get(agent.parentAgentId)?.branch : undefined;
    const checks = await workLostWith(projectPath, agent, parentBranch, options.alsoDisposed ?? []);
    if (checks.error) return failed(agent, checks);
    if (!agent.worktreePath || isFolderLink(agent.worktreePath) || await agentFolderKind(projectPath, agent) !== 'missing') return checks;
    // Removal can still refuse a missing folder. Say so now, before scratch cleanup or a sibling goes.
    try {
      await assertAgentFolderRemovalReady(projectPath, agent, options.alsoDeleted);
    } catch (err) {
      // telemetry-exempt: the failure blocks disposal and reaches the user in the result
      return { ...checks, error: hasDeleteReview() ? reviewedDeleteMessage(err) : errorText(err) };
    }
    return checks;
  } catch (error) {
    // telemetry-exempt: a failed check blocks disposal with a path-free reason.
    return failed(agent, { dirty: 0, unpushed: 0, unmerged: null, error: inspectionMessage(error) });
  }
}

/**
 * Remove a helper's worktree and branch and mark it disposed, keeping its row.
 * With `expectedParentId` (#2229), the helper must still belong to that parent
 * at both reads, otherwise this throws. At the first read nothing has been
 * removed yet. At the re-read after git ran, a helper released meanwhile is
 * not marked disposed: its `worktreePath` is cleared (the folder is gone), it
 * stays an ordinary agent, and the error carries `worktreeRemoved: true`.
 */
async function disposeAgent(projectPath: string, agentId: string, options: { expectedParentId?: string; admitted?: AgentFolderWitness | null } = {}): Promise<void> {
  await assertDeleteReview(projectPath, agentId);
  const checkParent = (row: DurableAgentConfig) => {
    if (options.expectedParentId !== undefined && row.parentAgentId !== options.expectedParentId) {
      throw new Error(`${row.name} is no longer a helper of this agent`);
    }
  };
  // A creation still running is cancelled and settled first (#2226): a
  // cancelled creation removes its partial worktree, owned branch and row, so
  // nothing is left to dispose. One that finished just before the cancel took
  // effect is disposed below like any other.
  await stopDurableCreation(projectPath, agentId);
  const { agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent || isDisposedAgent(agent)) return;
  checkParent(agent);
  const creating = helperCreationBlock(agent);
  if (creating) throw new Error(`${agent.name} can't be deleted because ${creating}`);
  await assertDeleteReview(projectPath, agentId);
  // First, so a branch checked out only in one of them can still be cleaned up.
  const scratch = await removeScratchWorktrees(projectPath, agent);
  if (agent.worktreePath) await removeAgentWorktree(projectPath, agent, options.admitted);

  // Re-read: the cache may have been replaced while git ran.
  const { agents, agentsById: current } = await readAgentsEntry(projectPath);
  const row = current.get(agentId);
  assertDeleteReviewRecords(projectPath, agents, { dispose: agentId });
  if (!row) return;
  // Check before changing the cached row, including when the helper was released.
  noteDeleteReviewEffect();
  if (options.expectedParentId !== undefined && row.parentAgentId !== options.expectedParentId) {
    // The folder is already gone; don't leave the row pointing at it.
    delete row.worktreePath;
    await writeAgents(projectPath, agents);
    throw Object.assign(
      new Error(`${row.name} stopped being a helper of this agent while it was disposed; its worktree folder was already removed`),
      { worktreeRemoved: true },
    );
  }
  row.disposedAt = new Date().toISOString();
  delete row.worktreePath;
  await writeAgents(projectPath, agents);
  noteDeleteReviewProgress('disposed');
  try {
    if (scratch) await cleanAgentScratch(scratch);
  } finally {
    // Disposal committed even if approval lapsed while removing temporary files.
    dropGrantRequestsFor(agentId);
    helpersEnded([agentId]);
    forgetDelivery(agentId);
    await afterDeletion(agentId);
  }
}

/**
 * The helper's folder as it is before its checks run, so removal can tell that
 * it is still that one. Throws when that can't be read: looking again later
 * could take a replacement for the folder that was checked.
 */
async function witnessForDispose(agent: DurableAgentConfig, projectPath: string): Promise<AgentFolderWitness | null | undefined> {
  // A creation still running is cancelled by the disposal itself; its folder isn't settled yet.
  if (!agent.worktreePath || agent.creation?.state === 'creating' || isFolderLink(agent.worktreePath)) return undefined;
  const kind = await agentFolderKind(projectPath, agent);
  if (kind === 'missing') return null;
  if (kind === 'git') return witnessWorktree(agent.worktreePath);
  const plainIdentity = agentFolderIdentity(agent.worktreePath);
  if (!plainIdentity) throw new Error('The agent folder could not be pinned for disposal.');
  return { plainIdentity };
}

/**
 * Dispose one helper after the delete status checks. With work at risk it
 * changes nothing and returns the checks, unless `force` is set. A check that
 * couldn't run (or a creation owned by another window) blocks even a forced
 * dispose (#2229): force overrides known work, never an unknown.
 */
export async function disposeHelper(
  projectPath: string,
  agentId: string,
  options: { force?: boolean; expectedParentId?: string } = {},
): Promise<DeleteResult & { checks?: HelperDisposeChecks; worktreeRemoved?: boolean }> {
  const { agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent) return { ok: false, message: 'Agent not found' };
  if (options.expectedParentId !== undefined && agent.parentAgentId !== options.expectedParentId) {
    return { ok: false, message: `${agent.name} is no longer a helper of this agent` };
  }
  if (isDisposedAgent(agent)) return { ok: true, message: 'Already deleted' };
  // A person who confirmed this helper has its folder moved whole, so it need not be readable.
  const confirmed = folderRemoval.getStore()?.person?.agentId === agentId && canDeleteAll(agent);
  let admitted: AgentFolderWitness | null | undefined;
  try {
    if (!confirmed) admitted = await witnessForDispose(agent, projectPath);
  } catch (err) {
    // telemetry-exempt: returned to the caller as a failed check
    const error = inspectionMessage(err, true);
    return { ok: false, message: `${agent.name} wasn't deleted (${error})`, checks: { dirty: 0, unpushed: 0, unmerged: null, error } };
  }
  const checks = await getDisposeChecks(projectPath, agentId);
  const unknown = !!checks.error && !(confirmed && options.force && checks.canDeleteAll);
  if (unknown || (!options.force && hasWorkAtRisk(checks))) {
    return {
      ok: false,
      message: checks.error ? `${agent.name} wasn't deleted (${checks.error})`
        : `${agent.name} has work that deleting would lose${checks.scratch || checks.nested ? `, including in ${[...(checks.nested ?? []), ...(checks.scratch ?? [])].map((entry) => entry.path).join(', ')}` : ''}`,
      checks,
    };
  }
  let folderNote: string | undefined;
  let notice: string | undefined;
  try {
    ({ note: folderNote, notice } = await withFolderNote(
      () => disposeAgent(projectPath, agentId, { expectedParentId: options.expectedParentId, admitted })));
  } catch (err) {
    // telemetry-exempt: returned to the caller as a failed result
    const worktreeRemoved = (err as { worktreeRemoved?: unknown } | null)?.worktreeRemoved === true;
    return { ok: false, message: hasDeleteReview() ? reviewedDeleteMessage(err) : errorText(err), checks, ...(worktreeRemoved ? { worktreeRemoved } : {}),
      ...(err instanceof TrashFailedError && { trashFailed: true as const }) };
  }
  const forced = options.force === true && hasWorkAtRisk(checks);
  captureHelperEval((store) => store.dispose(agentId, forced, checks));
  captureHelperUsage(agentId, { final: true });
  return { ok: true, message: folderNote ? `Deleted. ${folderNote}` : 'Deleted', checks, ...(folderNote && { folderNote }),
    ...(notice && { notice }) };
}

/** Every live helper below an agent, nearest first. */
function liveDescendants(agents: DurableAgentConfig[], agentId: string): DurableAgentConfig[] {
  const result: DurableAgentConfig[] = [];
  const seen = new Set<string>([agentId]);
  const queue = [agentId];
  while (queue.length > 0) {
    const parentId = queue.shift()!;
    for (const agent of agents) {
      if (!isLocalHelperOf(agent, parentId) || seen.has(agent.id)) continue;
      seen.add(agent.id);
      queue.push(agent.id);
      if (!isDisposedAgent(agent)) result.push(agent);
    }
  }
  return result;
}

/**
 * Settle an orchestrator's helpers before it is deleted, so none is orphaned.
 * Helpers in other projects (#2511) are settled with the rest.
 * - 'dispose' disposes every live helper below it, helpers of helpers too.
 *   It runs the delete status checks first, in every project, before
 *   anything is disposed; if any helper has uncommitted, unpushed or unmerged
 *   work it changes nothing and returns `blocked`, unless `force` is set.
 *   `force` never overrides a check that couldn't run or a helper still being
 *   created: those always block.
 * - 'keep' makes its direct helpers ordinary durable agents. Their own
 *   helpers stay attached to them.
 * `dryRun` runs the checks and reports what would happen without changing
 * anything. The caller stops running helpers first and deletes the
 * orchestrator after.
 */
export async function resolveHelpersForDelete(
  projectPath: string,
  agentId: string,
  choice: HelperDeleteChoice,
  options: { force?: boolean; dryRun?: boolean } = {},
): Promise<HelperCascadeResult> {
  const agents = [...await peekDurableConfigs(projectPath)];
  if (!agents.some((a) => a.id === agentId)) return { ok: false, message: 'Agent not found' };
  const { listHelpersEverywhere } = await import('./helper-index');

  if (choice === 'keep') {
    const released = await listHelpersEverywhere(projectPath, agentId);
    const ids = released.map(({ config }) => config.id);
    if (released.length === 0) return { ok: true, message: 'No helpers', helperIds: [] };
    if (options.dryRun) return { ok: true, message: `Would keep ${released.length} helper(s)`, helperIds: ids };
    const kept: string[] = [];
    // This is an explicit mutation. Verify first, then load the mutable entry
    // so its merge baseline still includes the helper links being removed.
    if (!await getDurableConfig(projectPath, agentId, { forLaunch: true })) throw new AgentNotFoundError();
    const current = await readAgents(projectPath);
    const remaining = releaseHelpersOf(current, agentId, kept);
    assertDeleteReviewRecords(projectPath, current, { remove: agentId, release: kept });
    noteDeleteReviewEffect();
    await writeAgents(projectPath, remaining);
    if (kept.length) noteDeleteReviewProgress('released');
    helpersEnded(kept);
    await releaseForeignHelpersOf(projectPath, agentId);
    return { ok: true, message: `Kept ${released.length} helper(s)`, helperIds: ids };
  }

  const helpers = await listHelpersEverywhere(projectPath, agentId, { recursive: true });
  if (helpers.length === 0) return { ok: true, message: 'No helpers', helperIds: [] };

  // Every branch this cascade removes, per project, so one helper's work kept
  // only on a sibling's branch is not counted as safe. Branch names are only
  // compared within a project: another repository's branch of the same name
  // keeps nothing safe.
  const disposedBranches = new Map<string, Set<string>>();
  const branchErrors = new Map<string, string>();
  for (const { projectPath: helperPath, config: helper } of helpers) {
    try {
      const names = disposedBranches.get(helperPath) ?? new Set<string>();
      for (const name of await branchesDisposedWith(helper, helperPath)) names.add(name);
      disposedBranches.set(helperPath, names);
    } catch (error) {
      // telemetry-exempt: blocks this helper below and reaches the user in the result
      branchErrors.set(helper.id, inspectionMessage(error));
    }
  }
  const admitted = new Map<string, AgentFolderWitness | null | undefined>();
  const checked = await Promise.all(helpers.map(async ({ projectPath: helperPath, config: helper }) => {
    let branchError = branchErrors.get(helper.id);
    try {
      admitted.set(helper.id, await witnessForDispose(helper, helperPath));
    } catch (error) {
      // telemetry-exempt: blocks this helper below and reaches the user in the result
      branchError = inspectionMessage(error, true);
    }
    return {
      helper,
      checks: branchError
        ? { dirty: 0, unpushed: 0, unmerged: null, error: branchError }
        : await getDisposeChecks(helperPath, helper.id, {
          alsoDisposed: [...(disposedBranches.get(helperPath) ?? [])],
          // Only a helper's own recorded branch is ever deleted.
          alsoDeleted: helpers.filter((other) => other.projectPath === helperPath && ownsAgentBranch(other.config))
            .map((other) => other.config.branch!),
        }),
    };
  }));
  const blocked: HelperDisposeBlock[] = checked
    .filter(({ checks }) => hasWorkAtRisk(checks))
    .map(({ helper, checks }) => ({ agentId: helper.id, name: helper.name, checks }));
  // `force` overrides work at risk only. A check that couldn't run, or a
  // creation still in flight, blocks even a forced dispose (#2228).
  const unchecked = blocked.filter(({ checks }) => !!checks.error);
  if (unchecked.length > 0 && options.force) {
    return {
      ok: false,
      message: unchecked.length === 1
        ? `${unchecked[0].name} couldn't be checked (${unchecked[0].checks.error}), so it can't be deleted, even with force`
        : `${unchecked.length} helpers couldn't be checked, so they can't be deleted, even with force`,
      blocked: unchecked,
    };
  }
  if (blocked.length > 0 && !options.force) {
    return {
      ok: false,
      message: blocked.length === 1
        ? `${blocked[0].name} has work that deleting would lose, or couldn't be checked`
        : `${blocked.length} helpers have work that deleting would lose, or couldn't be checked`,
      blocked,
    };
  }

  if (options.dryRun) {
    return { ok: true, message: `Would delete ${helpers.length} helper(s)`, helperIds: helpers.map(({ config }) => config.id) };
  }
  const checksById = new Map(checked.map(({ helper, checks }) => [helper.id, checks]));
  const disposed: string[] = [];
  const disposedAgents: NonNullable<HelperCascadeResult['disposedAgents']> = [];
  const failed: NonNullable<HelperCascadeResult['failed']> = [];
  const notes: string[] = [];
  for (const { projectPath: helperPath, config: helper } of helpers) {
    try {
      // In a scope of its own: what happens to its folder is not what happens to the orchestrator's.
      const { note } = await folderRemoval.run({}, () => withFolderNote(() => disposeAgent(helperPath, helper.id, { admitted: admitted.get(helper.id) })));
      if (note && note !== TRASHED) notes.push(`${helper.name}: ${note}`);
      const checks = checksById.get(helper.id) ?? { dirty: 0, unpushed: 0, unmerged: null };
      captureHelperEval((store) => store.dispose(helper.id, options.force === true && hasWorkAtRisk(checks), checks));
      captureHelperUsage(helper.id, { final: true });
      disposed.push(helper.id);
      disposedAgents.push({ projectPath: helperPath, agentId: helper.id });
    } catch (err) {
      // telemetry-exempt: logged and returned in `failed`; the delete flow reports it
      if (hasDeleteReview()) {
        failed.push({ agentId: helper.id, name: helper.name, reason: reviewedDeleteMessage(err) });
        break;
      }
      failed.push({ agentId: helper.id, name: helper.name, reason: errorText(err) });
      logFailure('core:agent-config', 'Failed to dispose a helper', err, { agentId: helper.id, parentId: agentId, helperProject: helperPath }, 'error');
    }
  }
  if (failed.length > 0) {
    return {
      ok: false,
      message: `Deleted ${disposed.length} of ${helpers.length} helpers`,
      helperIds: disposed,
      disposedAgents,
      failed,
      ...(notes.length > 0 && { folderNotes: notes.join(' ') }),
    };
  }
  return {
    ok: true, message: `Deleted ${helpers.length} helper(s)`, helperIds: disposed, disposedAgents,
    ...(notes.length > 0 && { folderNotes: notes.join(' ') }),
  };
}
