/**
 * Creating an agent: claiming its folder and branch, making the worktree, and saving how far it got, so that
 * a creation can be cancelled, or cleaned up when Clubhouse closed before it was done. Import these from
 * `agent-config.ts`.
 *
 * beginDurableCreation (#2226) checks the request, reserves the folder and branch,
 * writes the agent's record in a 'creating' state (flushed to disk before any
 * git work) and starts the slow part at once: resolving the base commit,
 * `git branch`, `git worktree add` (which can take a minute on a big repo) and
 * the instruction/config injection. It returns once the record exists, with a
 * `done` promise for the rest. createDurable awaits `done`; the asynchronous
 * API (agent-creation.ts) returns the id straight away.
 *
 * Ownership: Clubhouse only ever deletes a folder it made itself (claimed with
 * a non-recursive mkdir before `worktree add`, recorded as folderOwned), and a
 * branch it created itself (recorded for good on the agent as branchOwned +
 * branchStartSha, and deleted only while it still points at that commit and
 * is not checked out). A creation interrupted by a quit is found on the
 * next launch (once per project) and cleaned up, unless another live Clubhouse
 * instance owns it.
 */
import { orIfMissing } from '../util/missing-file';
import { sameExactFileIdentity } from '../util/exact-file-identity';
import { assertRemoteManagementAuthority } from './remote-management-authority';
import { assertHandoffControlAuthority, handoffControlPrecondition } from './handoff-control-authority';
import type { SettingsCommitPrecondition } from './settings-store';
import { validateStoredExecutionPolicy } from '../../shared/execution-policy';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { DurableAgentConfig, DeleteResult } from '../../shared/types';
import type { DurableAgentCreation, DurableCreationEvent, DurableCreationStage, StartDurableCreationParams } from '../../shared/types';
import { type DurableConfigFailureStage } from '../../shared/durable-config-result';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { appLog } from './log-service';
import { logFailure } from './log-failure';
import { accessForNewAgent } from './free-agent-settings';
import { legacyFreeAgentMode } from '../../shared/agent-access';
import { tagError } from '../telemetry/types';
import { contextWindowCheck } from './context-window';
import { pathExists } from './fs-utils';
import { ensureLocalExcludes } from './local-excludes';
import { gitCreationFailureDetail, probeGitRepo } from './git-repo';
import { getBaseDirPath } from './base-dir';
import { agentFolderIdentity, pinAgentStorage, removeEmptyAgentFolder } from './agent-folder-review';
import { stepUnderFlow } from '../telemetry/workspace';
import { validateAgentGitName } from '../../shared/agent-name';
import { SHA_PATTERN } from './agent-loss-checks';
import { isDispatcherHelpersPath, isDispatcherPath } from './dispatcher/dispatcher-paths';
import { forgetDelivery } from './managed-agents/delivery-records';
import { trackOperation } from './main-stall-monitor';
import { errorText } from '../../shared/error-text';
import { currentCreationGit, ensureCreationDirectory, assertAgentMutationAuthority, withDurableCreationGit, execGitFileAsync, creationInsideGitRepo } from './agent-git';
import { agentIdOwners, isSameProject, generateDurableId } from './agent-ids';
import { clubhouseDir, isInsideDispatcherHelpersDir, resolveAgentWorktreePath, agentsDir, type WorktreePlan, assertControllerHelperStore, planControllerHelperWorktree, planDurableWorktree } from './agent-worktree-plan';
import { listenerSet } from '../util/listener-set';
import {
  AgentConfigBackupGuardError, type AgentConfigWritePrecondition, type CacheEntry, cloneAgent, configCache, flushAgentConfig,
  noteFailureStage, type PendingAgentPersistence, projectInitializations, readAgents, readAgentsEntry, retireRefusedAgentChanges,
  writeAgents,
} from './agent-config-store';
import { peekDurableConfigs } from './agent-config-queries';
import { afterDeletion, helpersEnded, releaseForeignHelpersOf, releaseHelpersOf } from './agent-ending';
import { tryBeginRecoveryEffect, waitForDeletes, withRecoveryEffect } from './delete-in-progress';
import { deleteAgentBranch } from './agent-worktree-removal';
import { captureCreatedCheckout, captureCreationBranch, pinCreationRepository, removeCreatedCheckout } from './agent-durable-creation-cleanup';

/** Thrown by a creation's `done` when it was cancelled; the agent's record and partial worktree are gone. */
export class DurableCreationCancelledError extends Error {
  constructor() {
    super('Agent creation was cancelled.');
    this.name = 'DurableCreationCancelledError';
  }
}

/** Identifies this Clubhouse process in the creations it owns. */
const INSTANCE_ID = randomUUID();

/** How often a running creation refreshes its heartbeat. */
const CREATION_HEARTBEAT_MS = 30_000;

/** A creation whose owner has not beaten for this long is treated as interrupted. */
const CREATION_LEASE_MS = 2 * 60_000;

export type DurableCreationListener = (event: DurableCreationEvent) => void;

const creationListeners = listenerSet<Parameters<DurableCreationListener>>();

/** Listen to the stages of asynchronous creations, and to interrupted ones found at launch. Returns the unsubscribe function. */
export const onDurableCreationEvent = creationListeners.on;

function emitCreationEvent(
  projectPath: string,
  agentId: string,
  stage: DurableCreationStage,
  startMs: number,
  config?: DurableAgentConfig,
  reason?: string,
): void {
  const event: DurableCreationEvent = {
    projectPath,
    agentId,
    stage,
    at: new Date().toISOString(),
    elapsedMs: Math.max(0, Date.now() - startMs),
    ...(reason !== undefined ? { reason } : {}),
    ...(config ? { config } : {}),
  };
  creationListeners.emit(event);
}

interface ActiveCreation {
  /** The project path the creation was started with (the cache key). */
  projectPath: string;
  controller: AbortController;
  /** Settles once the creation has finished, including its cleanup. */
  settled: Promise<void>;
  /** Post-worktree setup/stage mutations share the mandatory ready barrier. */
  deferWritesUntilReady?: boolean;
}

/** Creations in progress in this process, by agent id. */
export const activeCreations = new Map<string, ActiveCreation>();

/** Agent folders (resolved paths) claimed by creations in progress. */
const reservedFolders = new Set<string>();

export function reservedAgentFolders(projectPath: string): string[] {
  const root = path.resolve(agentsDir(projectPath));
  return [...reservedFolders].filter(folder => path.dirname(folder) === root);
}

/** Branches claimed by creations in progress, as `<resolved project>\0<branch>`. */
const reservedBranches = new Set<string>();

function branchKey(projectPath: string, branch: string): string {
  return `${path.resolve(projectPath)}\0${branch}`;
}

/** True while an agent's creation is still running in this process. */
export function isDurableCreationActive(agentId: string): boolean {
  return activeCreations.has(agentId);
}

export interface DurableCreationRunOptions {
  creationRequestId?: string;
  /** Main-only creation setting, validated before any creation write and saved in the first record. */
  contextWindow?: string;
  /** Send the stages to onDurableCreationEvent listeners (the asynchronous API does). */
  emitEvents?: boolean;
  /**
   * Keep a failed agent's record, marked failed with the reason, instead of
   * removing it. The asynchronous API keeps it so the failure stays visible;
   * createDurable removes it because its caller gets the error instead.
   */
  keepFailedRecord?: boolean;
  /** Extra injection into the new worktree after the project defaults (e.g. a managed helper's setup). Failures are logged, not fatal, unless `injectRequired`. */
  inject?: (config: DurableAgentConfig) => Promise<void>;
  /** An inject failure fails the creation: the agent can't work without it (a managed helper's setup, #2899). */
  injectRequired?: boolean;
  /** MCP creation stays unconnected from its first record until bootstrap is approved. */
  connectToDispatcher?: false;
  /** Optional commit-time fence checked before initial record creation, during worktree setup, and at the final ready commit. */
  writePrecondition?: AgentConfigWritePrecondition;
}

/** The creation options a createDurable caller can set. */
export type DurableCreationCopyOptions = Pick<DurableCreationRunOptions, 'creationRequestId' | 'connectToDispatcher' | 'contextWindow' | 'writePrecondition'>;

export interface DurableCreationHandle {
  /** The new agent's record, in the 'creating' state. */
  config: DurableAgentConfig;
  /** Resolves with the ready config; rejects with the failure, or DurableCreationCancelledError. */
  done: Promise<DurableAgentConfig>;
}

interface CreationMutationOptions {
  deferFlush?: boolean; accepted?: (snapshot: Readonly<DurableAgentConfig>) => void; persistence?: SettingsCommitPrecondition;
  persistenceBefore?: DurableAgentConfig; writtenFields?: readonly string[]; writePrecondition?: AgentConfigWritePrecondition;
}

export async function writeCreationMutation(
  projectPath: string, agents: DurableAgentConfig[], agent: DurableAgentConfig,
  before: DurableAgentConfig | undefined,
  { deferFlush, accepted, persistence, persistenceBefore, writtenFields, writePrecondition }: CreationMutationOptions,
): Promise<void> {
  const attempted = before && cloneAgent(agent);
  // Ordinary eager saves need ownership receipts too. This identity adds no authority;
  // a caller's real precondition is retained unchanged, including explicit retirement.
  const boundary = persistence ?? (before ? { prepare: async () => {}, check: () => {} } : undefined);
  const boundaryBefore = persistenceBefore ?? before;
  const initialEntry = configCache.get(projectPath), initialRevision = initialEntry?.revision;
  let ownedEntry: CacheEntry | undefined, owned: PendingAgentPersistence | undefined;
  const acceptedWrite = () => {
    const entry = configCache.get(projectPath);
    if (before && entry && boundary) {
      ownedEntry = entry;
      owned = [...entry.persistence ?? []].reverse().find(row => row.precondition === boundary
        && row.agentId === agent.id && row.revision === entry.revision);
    }
    accepted?.(cloneAgent(agent));
  };
  let stage: DurableConfigFailureStage = 'before_cache';
  try {
    currentCreationGit()?.assertConsent();
    currentCreationGit()?.assertFilesystem();
    await writeAgents(projectPath, agents, deferFlush, before || accepted ? acceptedWrite : undefined,
      boundary && boundaryBefore ? { precondition: boundary, before: boundaryBefore, after: cloneAgent(agent) } : undefined,
      writtenFields ? { agentId: agent.id, fields: writtenFields } : undefined, writePrecondition);
    stage = 'flush';
    if (before) await flushAgentConfig(projectPath);
    writePrecondition?.committed?.();
  } catch (error) {
    // writeAgents tags its own post-acceptance flush failures first.
    noteFailureStage(error, stage);
    if (error instanceof AgentConfigBackupGuardError) writePrecondition?.committed?.();
    if (before && attempted && !(error instanceof AgentConfigBackupGuardError)) {
      if (owned && ownedEntry && configCache.get(projectPath) === ownedEntry) {
        // Retire only this write. The existing receipt chain preserves newer same-value
        // writes and skips refused ancestors when overlapping failed writes retire.
        owned.refused = error instanceof Error ? error : new Error('Agent config persistence failed');
        for (const writer of owned.fields.values()) if (!writer.committed) writer.retired = true;
        if (!ownedEntry.pendingFlush) retireRefusedAgentChanges(projectPath, ownedEntry);
      } else if (initialEntry && configCache.get(projectPath) === initialEntry && initialEntry.revision === initialRevision) {
        // Rejected before cache acceptance: the unchanged cache generation proves
        // no later accepted writer can be overwritten. Values are not ownership.
        for (const key of new Set([...Object.keys(before), ...Object.keys(attempted)])) {
          const field = key as keyof DurableAgentConfig;
          if (before[field] === undefined) Reflect.deleteProperty(agent, key);
          else Reflect.set(agent, key, before[field]);
        }
      }
    }
    throw error;
  }
}

export async function finishImportedCreation(projectPath: string, agentId: string): Promise<void> {
  const scope = currentCreationGit();
  if (!scope) return;
  await mutateAgentRecord(projectPath, agentId, (agent) => {
    const operation = agent.repositoryImportCreation;
    if (!operation || agent.creation || operation.state !== 'creating' || operation.importId !== scope.operation.importId
      || operation.requestId !== scope.operation.requestId || operation.key !== scope.operation.key) {
      throw new Error('Imported agent creation association changed or is not ready to complete.');
    }
    operation.state = 'completed';
  }, { flush: true });
}

export async function preserveImportedCreationFailure(projectPath: string, agentId: string): Promise<DurableAgentConfig | null> {
  const scope = currentCreationGit();
  if (!scope) return null;
  scope.assertFilesystem(true);
  return withDurableCreationGit({
    ...scope, assertCurrent: async () => scope.assertFilesystem(true), assertConsent: () => scope.assertFilesystem(true),
    assertFilesystem: () => scope.assertFilesystem(true),
  }, () => mutateAgentRecord(projectPath, agentId, (agent) => {
    if (agent.repositoryImportCreation) agent.repositoryImportCreation.state = 'failed';
    const { owner: _owner, heartbeatAt: _beat, ...rest } = agent.creation ?? { startedAt: agent.createdAt, state: 'failed' as const };
    agent.creation = {
      ...rest, state: 'failed', stage: 'failed', preserveOnInterruption: true,
      reason: 'Imported agent creation did not finish. Its record, partial worktree and branch are preserved for inspection; do not replay creation.',
    };
  }, { flush: true }));
}

/** Apply `fn` to an agent's record and save it. Returning false skips the write. */
async function mutateAgentRecord(
  projectPath: string,
  agentId: string,
  fn: (agent: DurableAgentConfig) => void | false,
  { flush = false, writePrecondition, persistence }: Pick<CreationMutationOptions, 'writePrecondition' | 'persistence'> & { flush?: boolean } = {},
): Promise<DurableAgentConfig | null> {
  const scope = currentCreationGit();
  // Import preparation can invalidate a clean cache; load the mutation snapshot afterward.
  if (scope) await scope.assertCurrent();
  assertAgentMutationAuthority();
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent) return null;
  scope?.assertConsent();
  scope?.assertFilesystem();
  assertAgentMutationAuthority();
  if (persistence) persistence.check();
  const before = scope || persistence || writePrecondition ? cloneAgent(agent) : undefined;
  if (fn(agent) === false) return null;
  await writeCreationMutation(projectPath, agents, agent, before, { deferFlush: activeCreations.get(agentId)?.deferWritesUntilReady, writePrecondition, persistence });
  if (flush) await flushAgentConfig(projectPath);
  return cloneAgent(agent);
}

async function removeAgentRecord(projectPath: string, agentId: string, check?: () => void): Promise<void> {
  assertAgentMutationAuthority();
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  check?.();
  if (!agentsById.has(agentId)) return;
  const released: string[] = [];
  await writeAgents(projectPath, releaseHelpersOf(agents.filter((a) => a.id !== agentId), agentId, released), false,
    undefined, undefined, undefined, check && { check });
  await flushAgentConfig(projectPath);
  helpersEnded([agentId, ...released]);
  forgetDelivery(agentId);
  try {
    await releaseForeignHelpersOf(projectPath, agentId);
  } catch (err) {
    // telemetry-exempt: secondary best-effort cleanup during creation rollback; logged so the original failure and terminal event are preserved.
    logFailure('core:agent-config', 'Failed to release cross-project helpers for removed agent', err, { projectPath, agentId });
  }
  await afterDeletion(agentId);
}

const recoveryPaused = new Error('Waiting for agent deletes before creation recovery.');

async function removeRecoveryBranch(
  projectPath: string,
  branch: Parameters<typeof deleteAgentBranch>[1],
  stillCurrent: () => void,
  branchDeleted?: () => void,
): Promise<boolean> {
  for (;;) {
    let finish: (() => void) | undefined;
    try {
      const removed = await deleteAgentBranch(projectPath, branch, undefined, stillCurrent, undefined, () => {
        finish = tryBeginRecoveryEffect();
        if (!finish) throw recoveryPaused;
      });
      if (removed) branchDeleted?.();
      return removed;
    } catch (error) {
      // telemetry-exempt: a delete can defer admission. Retry with fresh Git evidence once it ends.
      if (error !== recoveryPaused) throw error;
    } finally {
      finish?.();
    }
    await waitForDeletes();
    stillCurrent();
  }
}

/** Remove a claimed empty folder or an unchanged checkout proved by the live creation. */
async function cleanupPartialWorktree(
  projectPath: string,
  part: Pick<DurableAgentConfig, 'id' | 'branch' | 'branchOwned' | 'branchStartSha'> & {
    wtPath?: string; ownsFolder: boolean; folderIdentity?: string;
    checkout?: ReturnType<typeof captureCreatedCheckout> | null;
    checkBranch?: () => void;
    branchDeleted?: () => void;
  },
  stillCurrent: () => void,
  backgroundRecovery = false,
): Promise<boolean> {
  const authorize = () => {
    assertAgentMutationAuthority();
    stillCurrent();
  };
  try {
    if (!part.ownsFolder && !part.branchOwned) return true;
    authorize();
    let checkRemoved: (() => void) | undefined;
    if (part.checkout === null) return false;
    if (part.checkout) {
      checkRemoved = await removeCreatedCheckout(part.checkout, authorize);
      checkRemoved();
    } else if (part.wtPath && part.ownsFolder) {
      const folder = part.wtPath;
      const remove = () => {
        const current = agentFolderIdentity(folder);
        if (current && current !== part.folderIdentity) return false;
        removeEmptyAgentFolder(folder, () => {
          authorize();
          if (agentFolderIdentity(folder) !== current) throw new Error('Claimed folder changed.');
        });
        return true;
      };
      if (!(backgroundRecovery ? await withRecoveryEffect(remove) : remove())) return false;
    }
    if (part.branchOwned) {
      if (!part.branchStartSha || !SHA_PATTERN.test(part.branchStartSha)) return false;
      if (!checkRemoved) {
        const probe = await probeGitRepo(projectPath, false, true);
        if (!('inside' in probe) || !probe.inside) return false;
      }
      authorize();
      const branch = { id: part.id, branch: part.branch, branchOwned: true, branchStartSha: part.branchStartSha };
      const checkBranch = checkRemoved ?? (() => { authorize(); part.checkBranch?.(); });
      const removed = backgroundRecovery
        ? await removeRecoveryBranch(projectPath, branch, checkBranch, part.branchDeleted)
        : await deleteAgentBranch(projectPath, branch, undefined, checkBranch);
      if (!backgroundRecovery && removed) part.branchDeleted?.();
      authorize();
      if (!removed) return false;
    }
    return true;
  } catch {
    // telemetry-exempt: logged via appLog; the partial creation is preserved for review and reported as not cleaned.
    appLog('core:agent-config', 'warn', 'Partial agent creation was preserved for review', { meta: { agentId: part.id } });
    return false;
  }
}

/** True when `wtPath` is exactly an agent folder of this project, so cleanup may delete it. */
function isOwnAgentFolder(projectPath: string, wtPath: string): boolean {
  try {
    if (isDispatcherHelpersPath(projectPath)) return isInsideDispatcherHelpersDir(wtPath);
    return path.resolve(resolveAgentWorktreePath(projectPath, path.basename(wtPath))) === path.resolve(wtPath);
  } catch {
    // telemetry-exempt: an invalid folder is simply not ours to delete.
    return false;
  }
}

/** A folder name close to `folder` that no agent and no creation in progress uses. */
function suggestFolderName(projectPath: string, folder: string, agents: DurableAgentConfig[]): string {
  const used = new Set(agents.map((a) => a.worktreePath && path.resolve(a.worktreePath)).filter(Boolean));
  for (let n = 2; n < 100; n++) {
    const candidate = `${folder}-${n}`;
    if (validateAgentGitName(candidate, 'folder')) break;
    const resolved = path.resolve(agentsDir(projectPath), candidate);
    if (!used.has(resolved) && !reservedFolders.has(resolved)) return candidate;
  }
  return `${folder.slice(0, 50)}-${Date.now().toString(36).slice(-6)}`;
}

/**
 * Why a creation would be refused up front, or null: a missing or disposed
 * parent, or a folder or branch another agent (or creation) already has.
 * The parent is looked up in `parentAgents`: the target project's agents, or
 * the parent project's for a helper in another project (#2511).
 * Synchronous, so a caller can check and reserve with no await between.
 */
function creationProblem(
  projectPath: string,
  plan: WorktreePlan | undefined,
  agents: DurableAgentConfig[],
  folderOnDisk: boolean,
  parentAgentId: string | undefined,
  parentAgents: DurableAgentConfig[] = agents,
  repoAgents: readonly DurableAgentConfig[] = [],
): Error | null {
  if (parentAgentId !== undefined) {
    const parent = parentAgents.find((a) => a.id === parentAgentId);
    if (!parent) return tagError(new Error('Parent agent not found'), 'validation');
    if (isDisposedAgent(parent)) return tagError(new Error('A disposed agent cannot be a parent'), 'validation');
  }
  if (!plan) return null;
  const target = path.resolve(plan.wtPath);
  const where = plan.controllerHelperDir ? plan.wtPath : `.clubhouse/agents/${plan.folder}`;
  const usedByAgent = agents.some((a) => a.worktreePath && path.resolve(a.worktreePath) === target);
  let problem: string | null = null;
  if (reservedFolders.has(target)) problem = `Another agent is being created in ${where}.`;
  else if (usedByAgent) problem = `Another agent already uses ${where}.`;
  else if (folderOnDisk) problem = `The folder ${where} is left over from a removed agent. Delete it, or`;
  if (problem) {
    if (plan.controllerHelperDir) return tagError(new Error(problem.replace(/, or$/, '.')), 'validation');
    const suggestion = suggestFolderName(projectPath, plan.folder, agents);
    return tagError(new Error(problem.endsWith(', or')
      ? `${problem} use another folder name such as "${suggestion}".`
      : `${problem} Use another folder name such as "${suggestion}".`), 'validation');
  }
  if (plan.scratchDir || !plan.branch) return null;
  const gitRoot = plan.gitRepoPath ?? projectPath;
  const key = branchKey(gitRoot, plan.branch);
  const branchTakenInStore = plan.gitRepoPath
    ? agents.some((a) => a.branch === plan.branch && !!a.worktreePath && !!a.targetProjectPath && path.resolve(a.targetProjectPath) === path.resolve(plan.gitRepoPath!))
    : agents.some((a) => a.branch === plan.branch && !!a.worktreePath);
  const branchTakenInRepo = repoAgents.some((a) => a.branch === plan.branch && !!a.worktreePath);
  if (reservedBranches.has(key) || branchTakenInStore || branchTakenInRepo) {
    return tagError(new Error(`Another agent already uses the branch "${plan.branch}". Choose another branch name.`), 'validation');
  }
  return null;
}

/**
 * The project a new agent's parent lives in, when that is not `projectPath`
 * (#2511), or undefined for a same-project parent or none. A path that names
 * the target project counts as the same project.
 */
async function foreignParentProject(projectPath: string, params: StartDurableCreationParams): Promise<string | undefined> {
  const parentProjectPath = params.parentProjectPath;
  if (params.parentAgentId === undefined || !parentProjectPath) return undefined;
  return await isSameProject(parentProjectPath, projectPath) ? undefined : parentProjectPath;
}

/**
 * Run a creation's up-front checks without creating anything: the name,
 * folder, branch and base rules, and whether the parent,
 * folder or branch is free right now. Throws (tagged `validation`) with the
 * message the creation itself would refuse with. A later creation checks
 * everything again.
 */
export async function checkDurableCreation(projectPath: string, params: StartDurableCreationParams): Promise<void> {
  assertControllerHelperStore(projectPath, params);
  const isControllerHelper = params.controllerHelper === true || isDispatcherHelpersPath(projectPath);
  const plan = isControllerHelper
    ? planControllerHelperWorktree('check_placeholder', params.name, params)
    : params.useWorktree !== false ? planDurableWorktree(projectPath, params.name, params) : undefined;
  const folderOnDisk = plan && !isControllerHelper ? await pathExists(plan.wtPath) : false;
  const agents = await readAgents(projectPath);
  const parentProject = await foreignParentProject(projectPath, params);
  const parentAgents = parentProject ? await readAgents(parentProject) : agents;
  const repoAgents = plan?.gitRepoPath ? await peekDurableConfigs(plan.gitRepoPath).catch((): DurableAgentConfig[] => []) : [];
  const problem = creationProblem(projectPath, plan, agents, folderOnDisk, params.parentAgentId, parentAgents, repoAgents);
  if (problem) throw problem;
}

/**
 * Check a new agent's request, reserve its folder and branch, write its record
 * in the 'creating' state, and start the git work. Resolves once the record
 * exists. Throws (tagged `validation`) for a bad name, folder, branch or base,
 * or a folder or branch already in use.
 */
export async function beginDurableCreation(
  projectPath: string,
  params: StartDurableCreationParams,
  options: DurableCreationRunOptions = {},
): Promise<DurableCreationHandle> {
  assertControllerHelperStore(projectPath, params);
  // A project still being initialized has its saved records verified first
  // (#4460): a write from here would make initialization skip that.
  const initializing = projectInitializations.get(projectPath);
  if (initializing) await initializing.catch(() => {});
  const { name, color, model, effort, routing, orchestrator, mcpIds, mcpConfigs } = params;
  const contextWindow = options.contextWindow;
  if (contextWindow !== undefined) {
    assertHandoffControlAuthority();
    if (typeof contextWindow !== 'string' || !contextWindow) throw tagError(new Error('Context must be a choice offered by the selected CLI and model.'), 'validation');
    const checked = await contextWindowCheck(projectPath, orchestrator, model && model !== 'default' ? model : undefined, contextWindow, { refresh: true });
    if (checked.state !== 'ok') throw tagError(new Error(`Context choice was not confirmed. ${checked.message}`), 'validation');
  }
  const isControllerHelper = params.controllerHelper === true || isDispatcherHelpersPath(projectPath);
  let id = generateDurableId();
  while (agentIdOwners.has(id)) id = generateDurableId();
  const useWorktree = params.useWorktree !== false;
  // The folder and branch come from the request; refuse bad ones before anything touches disk.
  const plan = isControllerHelper
    ? planControllerHelperWorktree(id, name, params)
    : useWorktree ? planDurableWorktree(projectPath, name, params) : undefined;
  const parentProject = await foreignParentProject(projectPath, params);
  const parentAgents = parentProject ? await readAgents(parentProject) : undefined;
  const repoAgents = plan?.gitRepoPath ? await peekDurableConfigs(plan.gitRepoPath).catch((): DurableAgentConfig[] => []) : [];

  await currentCreationGit()?.assertCurrent();
  assertAgentMutationAuthority();
  const storage = !currentCreationGit() && (plan || isControllerHelper)
    ? isControllerHelper
      ? pinAgentStorage(getBaseDirPath(), () => fs.mkdirSync(getBaseDirPath(), { recursive: true, mode: 0o700 }))
      : pinAgentStorage(projectPath)
    : undefined;
  const targetStorage = plan?.gitRepoPath && storage ? pinAgentStorage(plan.gitRepoPath) : undefined;
  const checkStorage = () => {
    storage?.read(clubhouseDir(projectPath));
    if (plan) storage?.read(path.dirname(plan.wtPath));
    if (plan?.gitRepoPath) targetStorage?.read(path.resolve(plan.gitRepoPath));
  };
  checkStorage();
  if (isControllerHelper) await fsp.mkdir(storage?.resolve(projectPath) ?? projectPath, { recursive: true, mode: 0o700 });
  checkStorage();
  await ensureCreationDirectory(storage?.resolve(clubhouseDir(projectPath)) ?? clubhouseDir(projectPath));
  checkStorage();
  assertAgentMutationAuthority();
  // The Dispatcher's folder and controller-helper store are no repos, so they need no exclude (#2535, #4749). An imported checkout
  // got the managed .gitignore block when it was registered, and its Git runs under the importer's
  // pin, so it is left alone. Anywhere else the repository's own exclude file protects Clubhouse's
  // local files; agent creation never edits a tracked .gitignore (#3623).
  if (!isDispatcherPath(projectPath) && !isDispatcherHelpersPath(projectPath) && !currentCreationGit()) {
    await ensureLocalExcludes(storage?.canonical ?? projectPath, () => {
      assertAgentMutationAuthority();
      checkStorage();
    });
  }

  // Access (#2761): the caller's level, else the app's Default access.
  const access = accessForNewAgent(params, projectPath);
  if (params.sandbox !== undefined || params.approvalPolicy !== undefined) {
    validateStoredExecutionPolicy({ sandbox: params.sandbox, approvalPolicy: params.approvalPolicy });
  }
  const folderOnDisk = plan ? await pathExists(plan.wtPath) : false;
  const agents = await readAgents(projectPath);
  await currentCreationGit()?.assertCurrent();

  // From here until the record is in the cache there is no await, so two
  // creations in this process cannot both claim the same folder or branch.
  assertAgentMutationAuthority();
  const parentAgentId = params.parentAgentId;
  const problem = creationProblem(projectPath, plan, agents, folderOnDisk, parentAgentId, parentAgents ?? agents, repoAgents);
  if (problem) throw problem;
  // `agents` is the cache's own list: a refusal after the push below would
  // leave the record in it (though not in agentsById), and a later write would
  // save it. Check here, with nothing reserved or pushed yet and no await
  // between this check and the record's acceptance in writeAgents.
  options.writePrecondition?.check();
  checkStorage();
  let folderKey: string | undefined;
  let branchReservation: string | undefined;
  if (plan) {
    const target = path.resolve(plan.wtPath);
    reservedFolders.add(target);
    folderKey = target;
    if (!plan.scratchDir && plan.branch) {
      const key = branchKey(plan.gitRepoPath ?? projectPath, plan.branch);
      reservedBranches.add(key);
      branchReservation = key;
    }
  }

  const startedAt = new Date().toISOString();
  const config: DurableAgentConfig = {
    id,
    ...(currentCreationGit() && { repositoryImportCreation: { ...currentCreationGit()!.operation } }),
    name,
    color,
    ...(plan && { worktreePath: plan.wtPath }),
    createdAt: startedAt,
    ...(options.connectToDispatcher === false && { orchestration: { connectToDispatcher: false } }),
    ...(model && model !== 'default' ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(contextWindow !== undefined && { contextWindow }),
    ...(routing ? { routing } : {}),
    ...(orchestrator ? { orchestrator } : {}),
    access,
    ...(legacyFreeAgentMode(access) ? { freeAgentMode: true } : {}),
    ...(params.sandbox ? { sandbox: params.sandbox } : {}),
    ...(params.approvalPolicy ? { approvalPolicy: params.approvalPolicy } : {}),
    ...(mcpIds && mcpIds.length > 0 ? { mcpIds } : {}),
    ...(mcpConfigs && Object.keys(mcpConfigs).length > 0 ? { mcpConfigs } : {}),
    // Helpers (#2224): a new agent can start life as a helper of another.
    ...(parentAgentId !== undefined ? { parentAgentId } : {}),
    ...(parentAgentId !== undefined && parentProject ? { parentProjectPath: parentProject } : {}),
    ...(parentAgentId !== undefined && params.disposable ? { disposable: true } : {}),
    ...(isControllerHelper ? { controllerHelper: true as const } : {}),
    ...(isControllerHelper && params.targetProjectPath ? { targetProjectPath: params.targetProjectPath } : {}),
    ...(params.scribe ? { scribe: true as const } : {}),
    ...(params.scribe && params.scribeRun ? { scribeRun: structuredClone(params.scribeRun) } : {}),
    creation: {
      ...(params.creationRequestId && { requestId: params.creationRequestId }),
      state: 'creating',
      startedAt,
      stage: 'config_created',
      owner: { pid: process.pid, instanceId: INSTANCE_ID },
      heartbeatAt: startedAt,
      ...(currentCreationGit()?.preserveOnFailure && { preserveOnInterruption: true }),
    },
  };

  let markSettled!: () => void;
  const active: ActiveCreation = {
    projectPath,
    controller: new AbortController(),
    settled: new Promise<void>((resolve) => { markSettled = resolve; }),
  };
  const release = () => {
    activeCreations.delete(id);
    if (folderKey) reservedFolders.delete(folderKey);
    if (branchReservation) reservedBranches.delete(branchReservation);
    markSettled();
  };
  activeCreations.set(id, active);
  agents.push(config);
  try {
    const { writePrecondition } = options;
    await writeAgents(projectPath, agents, false, undefined, undefined, undefined, (writePrecondition || storage) && {
      check: () => {
        writePrecondition?.check();
        checkStorage();
      },
    });
    // With a worktree to make, the record must be on disk before git starts,
    // so a quit mid-create is found on the next launch. Without one there is
    // nothing to clean up, so the usual debounced write is enough.
    if (plan) await flushAgentConfig(projectPath);
  } catch (err) {
    try {
      checkStorage();
      await removeAgentRecord(projectPath, id);
    } catch { /* telemetry-exempt: the original error is rethrown */ }
    release();
    throw err;
  }

  const snapshot = cloneAgent(config);
  // Started here, never left to the caller, so a reservation cannot leak.
  const done = runDurableCreation(projectPath, snapshot, plan, active, options,
    !!plan?.gitRepoPath || agents.some(agent => !agent.disposedAt && !!(agent.branchStartSha || agent.createdFromCommit)),
    storage, targetStorage, checkStorage).finally(release);
  // A caller that only wants the id need not handle `done`; failures are logged and reported as events.
  done.catch(() => { /* telemetry-exempt: reported by the creation itself */ });
  return { config: snapshot, done };
}

/**
 * Claim a new agent's folder with a non-recursive mkdir, which fails if the
 * folder exists: that is atomic across processes, so a folder another process
 * made is never ours (and never cleaned up). `git worktree add` accepts the
 * empty folder. Returns true, or throws when the folder is taken.
 */
async function claimAgentFolder(
  wtPath: string, folder: string, mode: number | undefined,
  storage: ReturnType<typeof pinAgentStorage> | undefined, check: () => void, claimed?: () => void,
): Promise<true> {
  const scope = currentCreationGit();
  const physical = storage?.resolve(wtPath) ?? wtPath;
  const parent = path.dirname(physical);
  check();
  if (mode !== undefined) {
    assertAgentMutationAuthority();
    await fsp.mkdir(parent, { recursive: true, mode });
  } else {
    await ensureCreationDirectory(parent);
  }
  assertAgentMutationAuthority();
  const identity = scope ? fs.lstatSync(parent, { bigint: true }) : undefined;
  if (scope) await scope.assertCurrent();
  assertAgentMutationAuthority();
  try {
    if (scope) {
      scope.assertConsent();
      scope.assertFilesystem();
      const current = fs.lstatSync(parent, { bigint: true });
      if (!current.isDirectory() || current.isSymbolicLink() || !sameExactFileIdentity(current, identity)
        || fs.realpathSync.native(parent) !== path.resolve(parent)) throw new Error('Imported worktree parent changed; no folder was created.');
      fs.mkdirSync(wtPath);
    } else {
      check();
      if (claimed) {
        // Capture the directory claim before yielding to other app operations.
        fs.mkdirSync(physical, mode !== undefined ? { mode } : undefined);
        claimed();
      } else {
        await fsp.mkdir(physical, mode !== undefined ? { mode } : undefined);
      }
    }
  } catch (err) {
    // telemetry-exempt: rethrown below, typed for telemetry.
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw tagError(new Error(`The folder .clubhouse/agents/${folder} appeared while the agent was being created. Use another folder name.`), 'worktree_failed');
    }
    throw err;
  }
  return true;
}

function gitLookupMissing(error: unknown): boolean {
  const failure = error as { code?: unknown; stderr?: unknown };
  return failure.code === 1 && !failure.stderr;
}

/** Only bootstrap a symbolic branch whose files-backend ref is demonstrably absent. */
async function bootstrapUnbornHead(gitRoot: string, signal: AbortSignal, checkCancelled: () => void): Promise<void> {
  const run = (args: string[]) => execGitFileAsync(args, gitRoot, undefined, signal);
  const symbolicHead = ['symbolic-ref', '--quiet', '--no-recurse', 'HEAD'];
  const ref = (await run(symbolicHead)).trim();
  if (!ref.startsWith('refs/heads/')) throw new Error('HEAD is not an unborn branch.');
  await run(['check-ref-format', ref]);

  const backend = await run(['config', '--get', 'extensions.refStorage']).catch(error => {
    if (!gitLookupMissing(error)) throw error;
    return 'files';
  });
  if (backend.trim() !== 'files') throw new Error('The Git ref storage format could not be verified.');
  const common = (await run(['rev-parse', '--git-common-dir'])).trimEnd();
  if (!common || /[\r\n]/.test(common)) throw new Error('Git did not identify its ref directory.');
  const commonDir = path.resolve(gitRoot, common);

  // Older show-ref --verify conflates missing and broken loose refs. Walk
  // the files backend without following links, including a dangling leaf.
  const looseRefAbsent = async () => {
    if (!(await fsp.stat(commonDir)).isDirectory()) throw new Error('Git ref storage is unavailable.');
    let current = commonDir;
    const segments = ref.split('/');
    for (const name of segments.slice(0, -1)) {
      current = path.join(current, name);
      const stat = await orIfMissing(fsp.lstat(current), undefined);
      if (!stat) return;
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Git ref storage is unavailable.');
    }
    if (await orIfMissing(fsp.lstat(path.join(current, segments[segments.length - 1])), undefined)) throw new Error('The HEAD ref exists.');
  };
  const assertUnborn = async () => {
    const packed = path.join(commonDir, 'packed-refs');
    const packedStat = await orIfMissing(fsp.lstat(packed), undefined);
    if (packedStat) {
      if (!packedStat.isFile() || packedStat.isSymbolicLink()) throw new Error('Git packed refs could not be verified.');
      await fsp.access(packed, fs.constants.R_OK);
    }
    // Enumerating all refs distinguishes an empty list (exit 1, no diagnostic)
    // from a Git lookup failure and includes refs stored only in packed-refs.
    const refs = await run(['show-ref']).then(output => {
      if (!output.trim() || output.trimEnd().split(/\r?\n/).some(line => !/^[0-9a-f]{40}(?:[0-9a-f]{24})? refs\/[^ ]+$/.test(line))) {
        throw new Error('Git returned an unrecognized ref listing.');
      }
      return output;
    }).catch(error => {
      if (!gitLookupMissing(error)) throw error;
      return '';
    });
    if (refs.split(/\r?\n/).some(line => line.endsWith(` ${ref}`))) throw new Error('The HEAD ref exists.');
    if ((await run(symbolicHead)).trim() !== ref) throw new Error('HEAD changed during initialization.');
    await looseRefAbsent();
  };

  const gitignore = await orIfMissing(fsp.lstat(path.join(gitRoot, '.gitignore')), undefined);
  if (gitignore && !gitignore.isFile() && !gitignore.isSymbolicLink()) throw new Error('The Git ignore path is not a file.');
  const prefix = gitignore ? (await run(['rev-parse', '--show-prefix'])).replace(/\r?\n$/, '') : '';
  const readIndex = () => run(['ls-files', '--stage', '--full-name', '-z', '--', ':/']);
  await assertUnborn();
  if (await readIndex()) throw new Error('The index already has staged files.');
  if (gitignore) {
    checkCancelled();
    await run(['add', '--', '.gitignore']);
    await assertUnborn();
    const staged = await readIndex();
    const [entry, ending, unexpected] = staged.split('\0');
    const separator = entry.indexOf('\t');
    if (separator < 0 || ending !== '' || unexpected !== undefined
      || !/^(?:100644|100755|120000) [0-9a-f]+ 0$/.test(entry.slice(0, separator))
      || entry.slice(separator + 1) !== prefix + '.gitignore') throw new Error('The index changed during initialization.');
  }
  checkCancelled();
  await run(['commit', '--allow-empty', '-m', 'Clubhouse - Initial Commit']);
}

async function runDurableCreation(
  projectPath: string,
  initial: DurableAgentConfig,
  plan: WorktreePlan | undefined,
  active: ActiveCreation,
  options: DurableCreationRunOptions,
  expectGit: boolean,
  storage: ReturnType<typeof pinAgentStorage> | undefined,
  targetStorage: ReturnType<typeof pinAgentStorage> | undefined,
  checkStorage: () => void,
): Promise<DurableAgentConfig> {
  const id = initial.id;
  const startMs = Date.parse(initial.createdAt) || Date.now();
  const { signal } = active.controller;
  const creationRecord = configCache.get(projectPath)?.agentsById.get(id);
  const handoff = handoffControlPrecondition();
  const sameRecord = () => {
    const record = configCache.get(projectPath)?.agentsById.get(id);
    if (!record || record !== creationRecord || record.createdAt !== initial.createdAt || activeCreations.get(id) !== active) {
      throw new Error('The original creation record changed.');
    }
    return record;
  };
  // Retracting or failing our own record does not need the forward-progress
  // writePrecondition: a creation it refused must still be able to settle.
  const checkRecordWrite = () => {
    assertAgentMutationAuthority();
    handoff?.check();
    storage?.read(clubhouseDir(projectPath));
    sameRecord();
  };
  const emit = (stage: DurableCreationStage, config?: DurableAgentConfig, reason?: string) => {
    if (options.emitEvents) emitCreationEvent(projectPath, id, stage, startMs, config, reason);
  };
  const checkCancelled = () => {
    assertAgentMutationAuthority();
    options.writePrecondition?.check();
    if (signal.aborted) throw new DurableCreationCancelledError();
    checkStorage();
    if (ownsFolder && plan) storage?.read(plan.wtPath);
  };
  /** Update the record; a missing record means it was removed mid-create. */
  const update = async (fn: (agent: DurableAgentConfig) => void, flush = false) => {
    const updated = await mutateAgentRecord(projectPath, id, fn, { flush });
    if (!updated) throw new DurableCreationCancelledError();
    return updated;
  };
  const reachStage = (stage: DurableCreationStage) => update((agent) => {
    if (agent.creation) agent.creation = { ...agent.creation, stage };
  });

  // Heartbeat, so another Clubhouse instance can tell this creation is alive.
  const heartbeat = setInterval(() => {
    try { checkStorage(); } catch { /* telemetry-exempt: expected stale-root skip */ return; } // A stale root cannot receive a heartbeat.
    void mutateAgentRecord(projectPath, id, (agent) => {
      if (agent.creation?.state === 'creating') agent.creation.heartbeatAt = new Date().toISOString();
    }, { flush: true }).catch(() => { /* telemetry-exempt: a missed beat only shortens the lease */ });
  }, CREATION_HEARTBEAT_MS);
  heartbeat.unref?.();

  let ownsFolder = false;
  let folderIdentity: string | undefined;
  let injectionConfig = initial;
  const recordFolderClaim = async () => {
    checkStorage();
    if (plan) storage?.read(plan.wtPath);
    const current = currentCreationGit() || !plan ? undefined : agentFolderIdentity(plan.wtPath);
    folderIdentity ??= current;
    if (!currentCreationGit() && (!folderIdentity || current !== folderIdentity)) throw new Error('The claimed agent folder could not be verified.');
    await update((agent) => {
      if (agent.creation) {
        agent.creation.folderOwned = true;
        if (folderIdentity) agent.creation.folderIdentity = folderIdentity;
      }
    }, true);
  };
  let branchOwned = false;
  let branchStartSha: string | undefined;
  let createdFromCommit: string | undefined;
  let repository: ReturnType<typeof pinCreationRepository>;
  let originalBranch: ReturnType<typeof captureCreationBranch> | undefined;
  let checkout: ReturnType<typeof captureCreatedCheckout> | null | undefined;
  const checkCreationRecord = () => {
    checkRecordWrite();
    const record = sameRecord();
    if (record.creation?.state !== 'creating' || record.creation.owner?.instanceId !== INSTANCE_ID
      || record.worktreePath !== initial.worktreePath) throw new Error('The creation changed before cleanup.');
    if (checkout && (record.creation.folderOwned !== true || record.creation.folderIdentity !== folderIdentity
      || record.branch !== plan?.branch || record.branchOwned !== branchOwned
      || record.branchStartSha !== branchStartSha || record.createdFromCommit !== createdFromCommit)) {
      throw new Error('The claimed checkout changed before cleanup.');
    }
  };
  const checkCleanup = () => { checkCreationRecord(); checkStorage(); repository?.check(); };
  // Removing folders or branches additionally needs the creation's own precondition.
  const authorizeRemoval = () => { options.writePrecondition?.check(); checkCleanup(); };
  emit('config_created', cloneAgent(initial));

  try {
    if (plan) {
      checkCancelled();
      if (plan.scratchDir) {
        ownsFolder = await claimAgentFolder(plan.wtPath, plan.folder, 0o700, storage, checkCancelled);
        await recordFolderClaim();
      } else {
        const { wtPath, branch, branchFrom } = plan;
        const gitRoot = targetStorage?.canonical ?? plan.gitRepoPath ?? storage?.canonical ?? projectPath;
        const hasGit = await creationInsideGitRepo(gitRoot, expectGit, signal);
        checkCancelled();
        if (plan.gitRepoPath && !hasGit) {
          throw tagError(new Error('Target project is not a git repository, so a helper cannot get a worktree there.'), 'validation');
        }
        if (hasGit) {
          // Ensure repo has at least one commit (required for branching/worktrees)
          try {
            await execGitFileAsync(currentCreationGit() ? ['rev-parse', 'HEAD'] : ['rev-parse', '--verify', '--quiet', 'HEAD'], gitRoot, undefined, signal);
          } catch (error) {
            if (currentCreationGit()) throw error;
            checkCancelled();
            const fail = (cause: unknown) => {
              const reason = gitCreationFailureDetail(cause) ?? 'Git could not verify HEAD or initialize an unborn branch.';
              appLog('core:agent-config', 'warn', 'Agent creation could not establish a base commit', { meta: { reason } });
              return tagError(new Error(`${reason} Check the checkout and try again.`), 'worktree_failed');
            };
            if (!gitLookupMissing(error)) {
              throw fail(error);
            }
            try {
              await bootstrapUnbornHead(gitRoot, signal, checkCancelled);
            } catch (cause) {
              checkCancelled();
              throw fail(gitCreationFailureDetail(cause) ? cause : error);
            }
          }
          checkCancelled();

          // Resolve the base to a commit first, so the branch starts exactly there.
          const base = branchFrom ?? 'HEAD';
          let sha = '';
          try {
            sha = (await execGitFileAsync(['rev-parse', '--verify', '--quiet', `${base}^{commit}`], gitRoot, undefined, signal)).trim();
          } catch {
            // telemetry-exempt: an unresolvable base is reported just below, typed for telemetry.
            checkCancelled();
          }
          if (!/^[0-9a-f]{40,64}$/i.test(sha)) {
            throw tagError(new Error(branchFrom !== undefined
              ? `Could not find "${branchFrom}" in the local repository. Fetch the branch or commit from the remote, then start again.`
              : 'Could not find the current commit to start the branch from.'), branchFrom !== undefined ? 'validation' : 'worktree_failed');
          }

          checkCancelled();
          const repositoryStorage = targetStorage ?? storage;
          repository = repositoryStorage && pinCreationRepository(gitRoot, repositoryStorage);
          createdFromCommit = sha;
          try {
            await execGitFileAsync(['branch', '--no-track', '--', branch, sha], gitRoot, undefined, signal);
            branchOwned = true;
            branchStartSha = sha;
          } catch (err) {
            checkCancelled();
            if (currentCreationGit()) throw err;
            if (plan.branchNamed || branchFrom !== undefined) {
              // Until there is an explicit adopt mode, a named or based branch must be new.
              throw tagError(new Error(`Could not create the branch "${branch}": ${gitCreationFailureDetail(err) ?? 'Git refused the branch request'}. Check the repository and choose an available branch name.`), 'validation');
            }
            // The default <folder>/standby branch may already exist; the worktree reuses it, but it is not ours to delete.
            // Record the existing branch's tip as the starting commit for dispose checks (#5883).
            try {
              const existingTip = (await execGitFileAsync(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], gitRoot, undefined, signal)).trim();
              createdFromCommit = SHA_PATTERN.test(existingTip) ? existingTip : undefined;
            } catch {
              // telemetry-exempt: best-effort starting commit record for reused branch; never blocks creation
              checkCancelled();
              createdFromCommit = undefined;
            }
          }
          try {
            if (repository && createdFromCommit && SHA_PATTERN.test(createdFromCommit)) {
              originalBranch = captureCreationBranch(repository, branch, createdFromCommit);
            }
          } catch {
            // telemetry-exempt: missing branch evidence refuses rollback of a completed checkout.
          }
          // Record ownership for good before the slow step, so cleanup after a quit (and any later delete) knows.
          const branchConfig = await update((agent) => {
            agent.branch = branch;
            agent.branchOwned = branchOwned;
            if (branchStartSha) agent.branchStartSha = branchStartSha;
            else delete agent.branchStartSha;
            if (createdFromCommit) agent.createdFromCommit = createdFromCommit;
            else delete agent.createdFromCommit;
          }, true);
          injectionConfig = { ...initial, branch: branchConfig.branch, branchOwned: branchConfig.branchOwned };
          checkCancelled();

          ownsFolder = await claimAgentFolder(wtPath, plan.folder, plan.controllerHelperDir ? 0o700 : undefined, storage, checkCancelled,
            repository && (() => {
              ownsFolder = true;
              folderIdentity = agentFolderIdentity(wtPath);
              if (!folderIdentity) throw new Error('The claimed agent folder could not be verified.');
            }));
          // Saved before the slow step, so recovery after a quit removes only a folder this creation made.
          await recordFolderClaim();
          checkCancelled();
          try {
            storage?.read(wtPath);
            // Only spanned under an active agent create flow (Phase 4), never orphaned.
            await stepUnderFlow('clubhouse.git.worktree_add', () => trackOperation('git worktree add', () => execGitFileAsync(['worktree', 'add', '--', storage?.resolve(wtPath) ?? wtPath, branch], gitRoot, undefined, signal)));
          } catch (err) {
            checkCancelled();
            const detail = gitCreationFailureDetail(err);
            const errMsg = detail ?? 'Git refused to add the worktree.';
            appLog('core:agent-config', 'error', 'Git worktree creation failed', {
              meta: { agentId: id, reason: errMsg },
            });
            throw tagError(new Error(
              `Failed to create git worktree for "${plan.folder}": ${errMsg}` +
              // Guesses only when Git's answer named no reason.
              (detail ? '' : ` The branch "${branch}" may already be checked out elsewhere, or the path may conflict with an existing worktree. Run \`git worktree list\` to investigate.`)
            ), 'worktree_failed');
          }
          try {
            if (repository || storage?.read(wtPath)) {
              // A completed Git checkout needs positive evidence. An empty or
              // missing folder after a failed proof is not a second cleanup path.
              checkout = null;
              checkCleanup();
              if (repository && folderIdentity && originalBranch) {
                checkout = captureCreatedCheckout(repository, storage?.resolve(wtPath) ?? wtPath, folderIdentity, originalBranch);
              }
            }
          } catch {
            // telemetry-exempt: missing checkout evidence is reported if rollback is needed.
            checkout = null;
          }
        } else {
          if (plan.branchNamed || branchFrom !== undefined) throw new Error('Branch options require a Git checkout.');
          checkCancelled();
          ownsFolder = await claimAgentFolder(wtPath, plan.folder, undefined, storage, checkCancelled);
          await recordFolderClaim();
        }
      }
      checkCancelled();
      // These four crash-safety barriers remain distinct: creating record,
      // branch ownership, folder ownership, then ready. Only setup/stage writes
      // after the worktree exists may share ready; explicit flushes and unrelated
      // mutations can still persist them earlier.
      active.deferWritesUntilReady = true;
      emit('worktree_added', await reachStage('worktree_added'));
    }

    if (options.inject) {
      checkCancelled();
      try {
        await options.inject(cloneAgent(injectionConfig));
      } catch (err) {
        // telemetry-exempt: injection is best effort, like the project defaults above; logged. A required one fails the creation below.
        appLog('core:agent-config', 'warn', 'Failed to inject config into the new agent', {
          meta: { agentName: initial.name, error: errorText(err), required: options.injectRequired === true },
        });
        if (options.injectRequired) throw tagError(new Error(`Could not set up the new agent: ${errorText(err)}`), 'write_failed');
      }
    }
    checkCancelled();
    emit('config_injected', await reachStage('config_injected'));

    checkCancelled();
    // Own the ready mutation through persistence. If admission or the primary
    // write fails, cleanup needs the original creating record, including its
    // folder claim. Keep the ordinary debounced path for unguarded, folderless agents.
    // Import approval can invalidate a clean cache. Keep the import's existing
    // scope and flush semantics. Only local folder claims pin this cache object.
    const ready = await mutateAgentRecord(projectPath, id, agent => { delete agent.creation; }, currentCreationGit()
      ? { flush: !!plan, writePrecondition: options.writePrecondition }
      : {
        writePrecondition: options.writePrecondition,
        persistence: plan ? { prepare: async () => checkRecordWrite(), check: checkRecordWrite } : undefined,
      });
    if (!ready) throw new DurableCreationCancelledError();
    emit('ready', ready);
    return ready;
  } catch (err) {
    const cancelled = signal.aborted || err instanceof DurableCreationCancelledError;
    if (currentCreationGit()?.preserveOnFailure) {
      const reason = 'Imported agent creation did not finish. Its record, partial worktree and branch are preserved for inspection. Do not repeat creation or delete user-modified content as recovery.';
      const failed = await preserveImportedCreationFailure(projectPath, id);
      emit('failed', failed ?? undefined, reason);
      throw err;
    }
    let cleaned = true;
    if (plan) {
      const checkBranch = originalBranch?.check ?? (repository && branchOwned ? () => {
        throw new Error('The original branch could not be verified.');
      } : undefined);
      cleaned = await cleanupPartialWorktree(targetStorage?.canonical ?? plan.gitRepoPath ?? storage?.canonical ?? projectPath, {
        id, wtPath: plan.wtPath, ownsFolder, folderIdentity, branch: plan.branch, branchOwned, branchStartSha, checkout,
        checkBranch, branchDeleted: repository?.acceptBranchDeletion,
      }, authorizeRemoval);
      try {
        checkCleanup();
      } catch {
        // telemetry-exempt: the retained record carries the cleanup failure.
        cleaned = false;
      }
      if (cleaned && plan.controllerHelperDir && plan.controllerHelperDir !== plan.wtPath && isInsideDispatcherHelpersDir(plan.controllerHelperDir)) {
        try {
          removeEmptyAgentFolder(plan.controllerHelperDir, authorizeRemoval);
        } catch {
          // telemetry-exempt: best-effort empty-folder cleanup; cleaned=false keeps the retained record as the failure signal.
          cleaned = false;
        }
      }
    }
    const markPending = (agent: DurableAgentConfig, reason: string) => {
      markCreationFailed(agent, reason, true);
      if (agent.creation && ownsFolder) {
        agent.creation.folderOwned = true;
        if (folderIdentity) agent.creation.folderIdentity = folderIdentity;
      }
      if (branchOwned && plan) {
        agent.branch = plan.branch;
        agent.branchOwned = true;
        agent.branchStartSha = branchStartSha;
      }
    };
    const recordStoreTrusted = () => {
      try {
        storage?.read(clubhouseDir(projectPath));
        return true;
      } catch {
        // telemetry-exempt: the caller reports a fixed recovery message.
        return false;
      }
    };
    const saveFailure = async (reason: string, pending: boolean) => {
      try {
        // A moved checkout or target repo can prevent cleanup while the record
        // store is still safe. Carry its own fence through primary persistence.
        checkCreationRecord();
        return await mutateAgentRecord(projectPath, id, agent => {
          checkCreationRecord();
          if (pending) markPending(agent, reason);
          else markCreationFailed(agent, reason);
        }, {
          persistence: { prepare: async () => checkRecordWrite(), check: checkRecordWrite },
        });
      } catch {
        // telemetry-exempt: the terminal event and rejection use a fixed recovery message.
        // Replacement or unavailable storage must not receive a failure write.
        // Settle the window's creation row, leaving the saved record for reopening.
        const recovery = 'Could not save the failed creation state. Restore access to the original project and restart Clubhouse to review the interrupted creation.';
        const record = configCache.get(projectPath)?.agentsById.get(id);
        if (record?.creation && record.createdAt === initial.createdAt
          && (record === creationRecord || record.creation.owner?.instanceId === INSTANCE_ID)) {
          const failed = cloneAgent(record);
          markPending(failed, recovery);
          emitCreationEvent(projectPath, id, 'failed', startMs, failed, recovery);
        }
        if (!recordStoreTrusted()) {
          throw new Error('Agent storage changed during creation. Restore the original folder and reopen the project to review the interrupted creation.');
        }
        if (!cancelled) {
          try {
            assertAgentMutationAuthority();
            handoff?.check();
          } catch {
            // telemetry-exempt: revoked authority wrote nothing; report the original failure.
            throw err;
          }
        }
        throw new Error(recovery);
      }
    };
    // Someone else removed the record from the original store. There is nothing
    // to save, and cleanup could not verify its claim without it.
    const cache = configCache.get(projectPath);
    if (recordStoreTrusted() && cache && !cache.agentsById.has(id)) {
      if (cancelled) {
        emitCreationEvent(projectPath, id, 'cancelled', startMs);
        throw new DurableCreationCancelledError();
      }
      emitCreationEvent(projectPath, id, 'failed', startMs, undefined, errorText(err));
      throw err;
    }
    if (!cleaned) {
      const reason = `${cancelled ? 'Agent creation was cancelled.' : 'Agent creation failed.'} Cleanup was incomplete. The agent record was kept so you can review its folder and branch.`;
      const failed = await saveFailure(reason, true);
      if (failed) emitCreationEvent(projectPath, id, 'failed', startMs, failed, reason);
      throw new Error(reason);
    }
    // A record that is removed is always announced, even for a creation that
    // sends no other stages: a window that saw it through a config change
    // must drop it (#3246).
    if (cancelled) {
      await removeAgentRecord(projectPath, id, checkCreationRecord);
      appLog('core:agent-config', 'info', 'Agent creation cancelled and cleaned up', { meta: { agentId: id } });
      emitCreationEvent(projectPath, id, 'cancelled', startMs);
      throw new DurableCreationCancelledError();
    }
    const reason = errorText(err);
    if (options.keepFailedRecord) {
      const failed = await saveFailure(reason, false);
      emit('failed', failed ?? undefined, reason);
    } else {
      await removeAgentRecord(projectPath, id, checkCreationRecord);
      // No config: the record is gone.
      emitCreationEvent(projectPath, id, 'failed', startMs, undefined, reason);
    }
    throw err;
  } finally {
    clearInterval(heartbeat);
  }
}

/** The worktree and any branch Clubhouse made are gone; a later delete must not touch anything. */
function markCreationFailed(agent: DurableAgentConfig, reason: string, preserve = false): void {
  if (preserve && agent.creation) {
    const { owner: _owner, heartbeatAt: _beat, ...rest } = agent.creation;
    agent.creation = { ...rest, state: 'failed', stage: 'failed', reason, cleanupPending: true };
    return;
  }
  delete agent.worktreePath;
  delete agent.branch;
  delete agent.branchOwned;
  delete agent.branchStartSha;
  delete agent.createdFromCommit;
  const { owner: _owner, heartbeatAt: _beat, folderOwned: _folder, folderIdentity: _identity, ...rest } = agent.creation ?? { startedAt: agent.createdAt, state: 'failed' as const };
  agent.creation = { ...rest, state: 'failed', stage: 'failed', reason };
}

/**
 * Stop a creation in progress and wait until it has cleaned up. Returns false
 * when the agent is not being created in this process.
 */
export async function stopDurableCreation(projectPath: string, agentId: string): Promise<boolean> {
  const active = activeCreations.get(agentId);
  if (!active || path.resolve(active.projectPath) !== path.resolve(projectPath)) return false;
  assertRemoteManagementAuthority();
  active.controller.abort();
  await active.settled;
  return true;
}

export const INTERRUPTED_CREATION_REASON = 'Creation was interrupted because Clubhouse closed before the worktree was ready.';

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // telemetry-exempt: EPERM means the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** True when another live Clubhouse instance is running this creation, so it must be left alone. */
export function isCreationOwnedElsewhere(creation: DurableAgentCreation): boolean {
  const owner = creation.owner;
  if (!owner || owner.instanceId === INSTANCE_ID) return false;
  // This process is not running it (it is not in activeCreations), whatever instance id it carries.
  if (owner.pid === process.pid || !isPidAlive(owner.pid)) return false;
  const beat = Date.parse(creation.heartbeatAt ?? creation.startedAt);
  return Number.isFinite(beat) && Date.now() - beat < CREATION_LEASE_MS;
}

function isInterruptedCreation(agent: DurableAgentConfig): boolean {
  return agent.creation?.state === 'creating' && !activeCreations.has(agent.id) && !isCreationOwnedElsewhere(agent.creation);
}

// A delete can settle a record between the background branch removal and its save.
const removedRecoveryBranches = new WeakMap<DurableAgentConfig, string>();
const runningProjectRecoveries = new Map<string, Promise<string[]>>();

/**
 * Clean up creations a previous run of the app left in the 'creating' state
 * (it quit mid-create): remove the partial worktree and branch where ownership
 * can be verified, mark the agent failed and report a 'failed' event.
 * Creations running in this process, or in another live Clubhouse instance,
 * are left alone. When a delete needs to settle a specific record, the pass
 * is limited to that record's current cache object. Returns the ids it marked failed.
 */
export function recoverInterruptedCreations(projectPath: string, target?: DurableAgentConfig): Promise<string[]> {
  if (target !== undefined) return recoverCreationRecords(projectPath, target);
  const existing = runningProjectRecoveries.get(projectPath);
  if (existing) return existing;

  // Publish the pass before its cold read can schedule recovery for the same project.
  const pass = Promise.resolve().then(() => recoverCreationRecords(projectPath)).finally(() => {
    runningProjectRecoveries.delete(projectPath);
  });
  runningProjectRecoveries.set(projectPath, pass);
  return pass;
}

async function recoverCreationRecords(projectPath: string, target?: DurableAgentConfig): Promise<string[]> {
  const agents = await readAgents(projectPath);
  const stale = agents.filter((agent) => (target === undefined || agent === target) && isInterruptedCreation(agent));
  const recovered: string[] = [];
  for (const agent of stale) {
    const { id, worktreePath, branch } = agent;
    const assertStillInterrupted = (record: DurableAgentConfig | undefined) => {
      if (record !== agent || !isInterruptedCreation(record)) throw new Error('The interrupted creation changed.');
    };
    const writeFailure = (mark: (record: DurableAgentConfig, creation: DurableAgentCreation) => void) => {
      let destination: DurableAgentConfig | undefined;
      const check = () => {
        if (configCache.get(projectPath)?.agentsById.get(id) !== destination) throw new Error('The interrupted creation changed.');
      };
      const save = () => mutateAgentRecord(projectPath, id, (record) => {
        if (target) assertStillInterrupted(record);
        if (record.createdAt !== agent.createdAt || !isInterruptedCreation(record) || !record.creation) return false;
        destination = record;
        mark(record, record.creation);
      }, { flush: true, writePrecondition: { check } });
      // Hold admission through disk publication. The guarded write retires its own edit if publication fails.
      return target ? save() : withRecoveryEffect(save);
    };
    if (agent.creation?.preserveOnInterruption) {
      const reason = 'Imported agent creation was interrupted. Its record, worktree and branch are preserved; inspect and reuse them before any explicit recovery. Creation is not automatically replayed.';
      const updated = await writeFailure((record, creation) => {
        const { owner: _owner, heartbeatAt: _beat, ...rest } = creation;
        record.creation = { ...rest, state: 'failed', stage: 'failed', reason };
      });
      if (updated?.creation?.state === 'failed') {
        recovered.push(id);
        emitCreationEvent(projectPath, id, 'failed', Date.parse(updated.createdAt) || Date.now(), updated, reason);
      }
      continue;
    }
    const folderOwned = agent.creation?.folderOwned === true;
    const branchOwned = agent.branchOwned === true;
    // After a restart, the saved target path may name a different repository with the same branch and tip.
    const preserveTarget = agent.controllerHelper && !!agent.targetProjectPath && (folderOwned || branchOwned);
    appLog('core:agent-config', 'warn', preserveTarget
      ? 'Preserving an interrupted controller helper for review'
      : 'Cleaning up an agent creation interrupted by a quit', {
      meta: { projectPath, agentId: id, worktreePath, branch },
    });
    const ownsFolder = folderOwned && !!worktreePath && isOwnAgentFolder(projectPath, worktreePath);
    const branchClaim = JSON.stringify([branch, agent.branchStartSha]);
    const cleaned = !preserveTarget && (!folderOwned || ownsFolder) && await cleanupPartialWorktree(projectPath, {
      id,
      wtPath: worktreePath,
      ownsFolder,
      folderIdentity: agent.creation?.folderIdentity,
      branch,
      branchOwned: branchOwned && removedRecoveryBranches.get(agent) !== branchClaim,
      branchStartSha: agent.branchStartSha,
      branchDeleted: () => { removedRecoveryBranches.set(agent, branchClaim); },
    }, () => assertStillInterrupted(configCache.get(projectPath)?.agentsById.get(id)), target === undefined);
    const reason = cleaned ? INTERRUPTED_CREATION_REASON
      : 'Agent creation was interrupted. Cleanup was incomplete. Review the retained folder and branch before trying again.';
    const updated = await writeFailure((record) => { markCreationFailed(record, reason, !cleaned); });
    if (updated?.creation?.state === 'failed' && updated.creation.reason === reason) {
      recovered.push(id);
      emitCreationEvent(projectPath, id, 'failed', Date.parse(updated.createdAt) || Date.now(), updated, reason);
    }
  }
  return recovered;
}

/** Refuse an operation that needs a finished agent while its creation runs. */
export function creationInProgressResult(agentId: string): DeleteResult | null {
  return activeCreations.has(agentId)
    ? { ok: false, message: 'This agent is still being created. Cancel it, or wait until it is ready.' }
    : null;
}
