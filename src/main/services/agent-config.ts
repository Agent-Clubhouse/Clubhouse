import { replaceFile, type CommitPrecondition } from '../util/atomic-file';
import { readStateFile, readStateFileWithBackup, writeStateFileWithBackup } from '../util/state-file-backup';
import { sameExactFileIdentity } from '../util/exact-file-identity';
import { captureIconCleanup } from './icon-cleanup';
import { assertRemoteManagementAuthority, captureRemoteManagementAuthority, remoteManagementPrecondition } from './remote-management-authority';
import { assertHandoffControlAuthority } from './handoff-control-authority';
import type { SettingsCommitPrecondition } from './settings-store';
import { validateExecutionPolicy, validateStoredExecutionPolicy } from '../../shared/execution-policy';
import { validateDurableAgentAutoRouting } from '../../shared/agent-auto-routing';
import { noteProviderSelection, withAgentActivity } from './agent-transition';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { app } from 'electron';
import { DurableAgentConfig, DurableConfigUpdates, OrchestratorId, SessionInfo, WorktreeStatus, DeleteResult, GitStatusFile, GitLogEntry, HelperCascadeResult, HelperDeleteChoice, HelperDisposeBlock, HelperDisposeChecks, HelperDisposeCommit, HelperDisposeLandedProof, ScratchWorktreeAtRisk, HelperHandoff, HelperHandoffHow, HELPER_HANDOFF_HOWS } from '../../shared/types';
import type { DurableAgentCreation, DurableCreationEvent, DurableCreationStage, DurableWorktreeOptions, StartDurableCreationParams } from '../../shared/types';
import { DURABLE_CONFIG_LOCK_CODES, type DurableConfigFailureStage, type DurableConfigPersistence, type DurableConfigUpdateFailure, type DurableConfigUpdateResult } from '../../shared/durable-config-result';
import { isDisposedAgent, isEffortValue, parentLinkError, parentLinkErrorIn } from '../../shared/agent-helpers';
import { appLog } from './log-service';
import { forgetAutoHelper } from './helper-auto-state';
import { accessForNewAgent, agentAccess, getPermissionMode } from './free-agent-settings';
import { accessForLegacyToggle, isAccessLevel, legacyFreeAgentMode, type AccessLevel } from '../../shared/agent-access';
import { tagError } from '../telemetry/types';
import { resolveOrchestrator, isAgentRunning } from './agent-system';
import type { HelperContextStatus, HelperRouting } from '../../shared/helper-routing';
import { auditChanges, type AuditKeyFormat } from './settings-audit';
import { contextWindowCheck } from './context-window';
import { pathExists } from './fs-utils';
import { CLUBHOUSE_LOCAL_PATTERNS, ensureLocalExcludes } from './local-excludes';
import { isInsideGitRepo } from './git-service';
import { stepUnderFlow } from '../telemetry/workspace';
import { persist } from '../telemetry/persist';
import { normalizeIdleSleep } from '../../shared/idle-sleep';
import { setAgentIdleSleep } from './chat-idle-settings';
import { assertAgentGitName, validateAgentGitName } from '../../shared/agent-name';
import { helperAccessRequest, helperRequestedAccessFor, type HelperRequestedAccess, type OrchestrationPolicyConfig } from '../../shared/orchestration-policy';
import { uncommittedPorcelain } from './clubhouse-owned-files';
import { assertSameWorktree, forgetDeliveredFiles, witnessWorktree, type WorktreeWitness } from './clubhouse-delivered-files';
import { agentScratchDir } from './agent-scratch';
import {
  MAX_SESSION_CONFIG_BYTES,
  SESSION_CONFIG_EXCLUDE_SPECS,
  SESSION_CONFIG_LIST_SPECS,
  SessionConfigRefusalError,
  filterSessionConfigSide,
  isSessionConfigPath,
  reconcileSessionConfigDiff,
} from './clubhouse-session-config';
import {
  getControllerHelperDir,
  getControllerHelperWorktreePath,
  getDispatcherHelpersPath,
  isDispatcherHelpersPath,
  isDispatcherPath,
} from './dispatcher/dispatcher-paths';
import { CLUBHOUSE_MCP_PART_ID, managedPluginSelections, type ManagedAgentSetup, type ManagedMigration, type ManagedMigrationFailure } from '../../shared/managed-agents-types';
import { noteManagedSettingsChanged } from './managed-agents/changed-notice';
import { forgetDelivery } from './managed-agents/delivery-records';
import { removeAgentChatMedia } from './agent-runtime/chat-media-retention';
import { removeAgentTranscripts } from './agent-runtime/chat-transcript';
import { legacyClubhouseModeEnabled } from './managed-agents/legacy-migration';
import { trackOperation } from './main-stall-monitor';
import { dropGrantRequestsFor } from './grant-requests';
import { AsyncLocalStorage } from 'node:async_hooks';
import { assertDeleteReview, hasDeleteReview, noteDeleteReviewEffect } from './delete-review-guard';
import { projectLoadedConnectionEndpointFieldsForDisplay } from './connection-endpoint-fields-display';
import type { DisplayReceipt } from './display-settings';
import { hasAsciiControl } from '../../shared/ascii-control';
import { providerDescriptor } from '../../shared/providers/descriptors';
import { patchRemovalAdmission, selectedPatchRemoval, PatchRemovalError, PatchRemovalProgress, removeOriginalPatchWorktree } from './delete-patch-removal';
import { patchRemovalEffects, runPatchBranchDeletion } from './delete-patch-native-effects';
import { capturePatchMembershipStorage } from './delete-patch-membership-storage';
import { readOnlyGit } from './read-only-repository-changes';
import type { OriginalPatchRemovalTarget } from './delete-patch-removal';
import { prepareLegacyPlainPatch, LegacyPlainPatchError, legacyPlainPatchRefusal } from './legacy-plain-patch';
import { captureLegacyPatchBase } from './legacy-patch-base';
import { captureLegacyIgnoredSource } from './legacy-ignored-source';
import { readDeletePatchReviewSource } from './delete-patch-generator';
import { createReadOnlyMetadataBudget, readReadOnlyPrimaryMetadata } from './read-only-agent-target-witness';
import { projectRegistryMutationState } from './project-store';
import { getBaseDirPath } from './base-dir';
import { agentRegistry } from './agent-registry';
import { AgentNotFoundError, ManagedAgentClubhouseFeaturesError } from './agent-errors';
import { watchWithBackstop, type BackstopWatch } from './watch-with-backstop';
export { AgentNotFoundError, ManagedAgentClubhouseFeaturesError };

interface DurableCreationGit {
  active?: boolean;
  assertCurrent(): Promise<void>;
  assertConsent(): void;
  assertFilesystem(recordsOnly?: boolean): void;
  operation: NonNullable<DurableAgentConfig['repositoryImportCreation']>;
  run(args: string[], cwd: string, signal?: AbortSignal): Promise<string>;
  preserveOnFailure: true;
}

const creationGit = new AsyncLocalStorage<DurableCreationGit>();

function currentCreationGit(): DurableCreationGit | undefined {
  const scope = creationGit.getStore();
  return scope?.active === false ? undefined : scope;
}

/** Main-private import composition: reuse creation, without admitting repository hooks/filters or PATH executables. */
export async function withDurableCreationGit<T>(git: DurableCreationGit, operation: () => Promise<T>): Promise<T> {
  const scope = { ...git, active: true };
  try { return await creationGit.run(scope, operation); }
  finally { scope.active = false; }
}

export function durableCreationPrecondition(): { prepare(): Promise<void>; check(): void } | undefined {
  const scope = currentCreationGit();
  return scope && {
    prepare: () => scope.assertCurrent(),
    check: () => { scope.assertConsent(); scope.assertFilesystem(); },
  };
}

function ensureCreationDirectory(dir: string): Promise<void> {
  assertAgentMutationAuthority();
  const scope = currentCreationGit();
  if (!scope) return ensureDir(dir);
  scope.assertConsent();
  scope.assertFilesystem();
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) fs.mkdirSync(dir);
  else if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Imported agent storage changed; existing content was preserved.');
  scope.assertFilesystem();
  return Promise.resolve();
}

async function creationInsideGitRepo(projectPath: string): Promise<boolean> {
  const git = currentCreationGit();
  if (!git) return isInsideGitRepo(projectPath);
  if ((await git.run(['rev-parse', '--is-inside-work-tree'], projectPath)).trim() !== 'true') {
    throw new Error('The imported project is no longer a verified Git checkout. No plain-folder fallback is permitted.');
  }
  return true;
}

/**
 * Non-blocking git command execution. Prevents UI freezes in large repos.
 * Always an argument list, never a shell string: names that reach git here
 * can come from another agent (#2221).
 */
function execGitFileAsync(args: string[], cwd: string, maxBuffer?: number, signal?: AbortSignal): Promise<string> {
  assertAgentMutationAuthority();
  const git = currentCreationGit();
  if (git) return git.run(args, cwd, signal);
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, encoding: 'utf-8', maxBuffer, ...(signal ? { signal } : {}) }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

async function ensureDir(dir: string): Promise<void> {
  assertAgentMutationAuthority();
  await fsp.mkdir(dir, { recursive: true });
}

function clubhouseDir(projectPath: string): string {
  return path.join(projectPath, '.clubhouse');
}

/** The folder every agent worktree lives in. */
function agentsDir(projectPath: string): string {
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

function agentsConfigPath(projectPath: string): string {
  return path.join(clubhouseDir(projectPath), 'agents.json');
}

function agentsBackupPath(projectPath: string): string {
  return path.join(clubhouseDir(projectPath), 'agents.json.bak');
}

const GITIGNORE_HEADER = '# Clubhouse agent manager';

// The same list is the project's local exclude (see local-excludes.ts).
const GITIGNORE_LINES = CLUBHOUSE_LOCAL_PATTERNS;

const GITIGNORE_BLOCK = [GITIGNORE_HEADER, ...GITIGNORE_LINES].join('\n');

function gitignoreAddition(content?: string): string | undefined {
  if (content === undefined) return `${GITIGNORE_BLOCK}\n`;
  const missing = GITIGNORE_LINES.filter((line) => !content.includes(line));
  if (missing.length === 0) return undefined;
  const parts: string[] = [];
  if (!content.includes(GITIGNORE_HEADER)) parts.push(GITIGNORE_HEADER);
  parts.push(...missing);
  return `\n${parts.join('\n')}\n`;
}

function ensureGuardedGitignore(projectPath: string, assertSafe: () => void): boolean {
  const gitignorePath = path.join(projectPath, '.gitignore');
  const limit = 1024 * 1024;
  const unsafe = () => new Error('The import .gitignore changed or is not a bounded, singly linked regular file. It was preserved; inspect it before updating ignore rules.');
  assertSafe();
  const before = fs.lstatSync(gitignorePath, { throwIfNoEntry: false, bigint: true });
  if (before && (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(limit))) throw unsafe();
  const flags = (before ? fs.constants.O_RDWR | fs.constants.O_APPEND : fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL)
    | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  // The final guard and fd acquisition/write have no asynchronous gap.
  assertSafe();
  const fd = fs.openSync(gitignorePath, flags, 0o644);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    const current = fs.lstatSync(gitignorePath, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.size > BigInt(limit) || current.isSymbolicLink()
      || !sameExactFileIdentity(current, opened)
      || (before && !sameExactFileIdentity(before, opened))) throw unsafe();
    let content: string | undefined;
    if (before) {
      const buffer = Buffer.alloc(limit + 1);
      let length = 0;
      while (length < buffer.length) {
        const read = fs.readSync(fd, buffer, length, buffer.length - length, length);
        if (!read) break;
        length += read;
      }
      if (length > limit || BigInt(length) !== opened.size) throw unsafe();
      content = buffer.subarray(0, length).toString('utf8');
      assertSafe();
      const latest = fs.lstatSync(gitignorePath, { bigint: true });
      const held = fs.fstatSync(fd, { bigint: true });
      if (!latest.isFile() || latest.isSymbolicLink() || latest.nlink !== 1n || !sameExactFileIdentity(latest, held)
        || !sameExactFileIdentity(held, opened) || held.size !== opened.size || held.mtimeNs !== opened.mtimeNs || held.ctimeNs !== opened.ctimeNs) throw unsafe();
    }
    const addition = gitignoreAddition(content);
    if (addition === undefined) return false;
    if (opened.size + BigInt(Buffer.byteLength(addition)) > BigInt(limit)) throw unsafe();
    fs.writeFileSync(fd, addition, 'utf8');
    return true;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Add Clubhouse's lines to the project's .gitignore. True when the file was written.
 * Only new-project registration calls this: it edits a tracked file, so agent creation
 * in an existing project must not (#3623); it uses `ensureLocalExcludes` instead.
 */
export async function ensureGitignore(projectPath: string, assertSafe?: () => void): Promise<boolean> {
  if (assertSafe) return ensureGuardedGitignore(projectPath, assertSafe);
  const gitignorePath = path.join(projectPath, '.gitignore');
  if (await pathExists(gitignorePath)) {
    const addition = gitignoreAddition(await fsp.readFile(gitignorePath, 'utf-8'));
    if (addition === undefined) return false;
    await fsp.appendFile(gitignorePath, addition);
  } else {
    await fsp.writeFile(gitignorePath, `${GITIGNORE_BLOCK}\n`);
  }
  return true;
}

// --- Write-back cache with dirty tracking and debounced flush ---

function assertAgentMutationAuthority(): void {
  assertHandoffControlAuthority();
  assertRemoteManagementAuthority();
}
const AGENT_PRESENCE = '\0presence';

interface AgentFieldWriter {
  revision: number; before: unknown; previous?: AgentFieldWriter; committed: boolean; retired: boolean;
}
interface PendingAgentPersistence {
  revision: number; precondition: SettingsCommitPrecondition; agentId: string; createdAt?: string;
  fields: Map<string, AgentFieldWriter>; refused?: Error; membershipConflict?: boolean;
}
interface AgentPersistenceMutation { precondition: SettingsCommitPrecondition; before: DurableAgentConfig; after: DurableAgentConfig }
interface AgentFieldOwnership { snapshot: Map<string, DurableAgentConfig>; fields: Map<string, Map<string, AgentFieldWriter>> }

interface CacheEntry {
  agents: DurableAgentConfig[];
  /** The records as last read from or written to disk, as text. Parse it ({@link baselineOf}) only when the records themselves are needed. */
  diskSnapshot: string;
  agentsById: Map<string, DurableAgentConfig>;
  dirty: boolean;
  /** Bumped on every mutation so a flush can tell whether it covered the latest state. */
  revision: number;
  flushTimer: ReturnType<typeof setTimeout> | null;
  /** `refused`: a change this attempt covers was refused or retired before its primary commit, so it will not be written. */
  pendingFlush: { promise: Promise<void>; creation: boolean; readonly refused?: boolean } | null;
  flushFailures: number;
  flushBarriers: number;
  /** Commit fences travel with accepted dirty revisions, including unscoped debounce/shutdown drains. */
  persistence?: PendingAgentPersistence[];
  /** Allocated only while commit/rollback receipts need per-field writer provenance. */
  fieldOwnership?: AgentFieldOwnership;
  /** Allocated on the first remote read, before its caller can mutate shared rows.
   * Updated for every accepted writer thereafter; contains no authority token. */
  acceptedSnapshot?: Map<string, DurableAgentConfig>;
  /** Filesystem identity of the project directory (see projectIdentity). */
  identity?: string;
  /** Loaded when neither agents.json nor its backup was there; until a write, its empty list proves nothing (#4350). */
  unfiled?: boolean;
  /** Loaded from a read that couldn't vouch for every row (rows dropped); cleared when a flush commits the primary. */
  partial?: boolean;
}

/** Track acceptance, including explicit same-value local saves. Retirement never infers ownership from values. */
function recordAgentFieldWriters(entry: CacheEntry, mutation?: AgentPersistenceMutation, written?: { agentId: string; fields: readonly string[] }, remote?: SettingsCommitPrecondition): void {
  if (!entry.fieldOwnership && !mutation && !remote) {
    if (entry.acceptedSnapshot) entry.acceptedSnapshot = new Map(cloneAgents(entry.agents).map(agent => [agent.id, agent]));
    return;
  }
  if (!entry.fieldOwnership) {
    const snapshot = entry.acceptedSnapshot ?? new Map(cloneAgents(entry.agents).map(agent => [agent.id, agent]));
    if (mutation) snapshot.set(mutation.before.id, structuredClone(mutation.before));
    entry.fieldOwnership = { snapshot, fields: new Map() };
  }
  const state = entry.fieldOwnership;
  const current = new Map(entry.agents.map(agent => [agent.id, agent]));
  for (const id of new Set([...state.snapshot.keys(), ...current.keys()])) {
    const before = state.snapshot.get(id), agent = current.get(id);
    const identityChanged = before?.createdAt !== agent?.createdAt || !!before !== !!agent;
    const names = new Set([...Object.keys(before ?? {}), ...Object.keys(agent ?? {}), ...(written?.agentId === id ? written.fields : [])]);
    const named = new Set(written?.agentId === id ? written.fields : []);
    let fields = state.fields.get(id);
    if (!fields) { fields = new Map(); state.fields.set(id, fields); }
    if (identityChanged) names.add(AGENT_PRESENCE);
    const ordinaryOwned = new Map<string, AgentFieldWriter>(), remoteOwned = new Map<string, AgentFieldWriter>();
    for (const name of names) {
      const key = name as keyof DurableAgentConfig;
      if (name !== AGENT_PRESENCE && !identityChanged && !named.has(name) && JSON.stringify(before?.[key]) === JSON.stringify(agent?.[key])) continue;
      const guarded = mutation?.after.id === id && (named.has(name)
        || JSON.stringify(mutation.before[key]) !== JSON.stringify(mutation.after[key]));
      const writer: AgentFieldWriter = { revision: entry.revision,
        before: structuredClone(name === AGENT_PRESENCE ? before && { agent: before, index: [...state.snapshot.keys()].indexOf(id) } : before?.[key]),
        previous: (guarded || remote) && !identityChanged ? fields.get(name) : undefined, committed: false, retired: false };
      fields.set(name, writer);
      if (guarded) ordinaryOwned.set(name, writer);
      if (remote) remoteOwned.set(name, writer);
    }
    const add = (precondition: SettingsCommitPrecondition, owned: Map<string, AgentFieldWriter>) => {
      if (owned.size || precondition === mutation?.precondition) (entry.persistence ??= []).push({ revision: entry.revision, precondition,
        agentId: id, createdAt: (agent ?? before)?.createdAt, fields: owned });
    };
    if (mutation?.after.id === id) add(mutation.precondition, ordinaryOwned);
    if (remote) add(remote, remoteOwned);
  }
  state.snapshot = new Map(cloneAgents(entry.agents).map(agent => [agent.id, agent]));
  if (entry.acceptedSnapshot) entry.acceptedSnapshot = state.snapshot;
}

/** Discard only fields whose last-writer receipt is still this refused operation's. */
function retireRefusedAgentChanges(projectPath: string, entry: CacheEntry): void {
  const refused = (entry.persistence ?? []).filter(row => row.refused), state = entry.fieldOwnership;
  if (!refused.length || !state) return;
  entry.persistence = entry.persistence!.filter(row => !row.refused);
  for (const row of refused) for (const writer of row.fields.values()) if (!writer.committed) writer.retired = true;
  let changed = false;
  for (const row of refused.reverse()) {
    let agent = entry.agentsById.get(row.agentId);
    const fields = state.fields.get(row.agentId);
    if (!fields || (agent && agent.createdAt !== row.createdAt)) continue;
    const presence = row.fields.get(AGENT_PRESENCE);
    if (presence && !presence.committed && fields.get(AGENT_PRESENCE) === presence) {
      const original = presence.before as { agent: DurableAgentConfig; index: number } | undefined;
      if (!original) {
        const locallyEdited = agent && [...Object.keys(agent)].some(name => fields.get(name) !== row.fields.get(name));
        if (locallyEdited) {
          // Never publish an unauthorized creation or discard another writer's
          // edits to it. Keep this conflict fenced until local disposal removes
          // the uncommitted record; unrelated records remain intact.
          row.membershipConflict = true;
          row.refused = new Error('Remote creation authority ended while another writer edited its uncommitted record. Its local edits remain pending; inspect the record locally before disposing it. No record was published.');
          entry.persistence!.push(row);
          continue;
        }
        entry.agents = entry.agents.filter(value => value !== agent);
        entry.agentsById.delete(row.agentId);
        changed = true;
        continue;
      }
      if (!agent) {
        agent = structuredClone(original.agent);
        entry.agents.splice(Math.min(original.index, entry.agents.length), 0, agent);
        entry.agentsById.set(agent.id, agent);
        changed = true;
      }
    }
    if (!agent) continue;
    let retiredFields = false;
    for (const [name, writer] of row.fields) {
      if (name === AGENT_PRESENCE) continue;
      if (writer.committed || fields.get(name) !== writer) continue;
      retiredFields = true;
      let value = writer.before, previous = writer.previous;
      // An overwritten, refused ancestor must not resurrect when its later guarded writer retires.
      while (previous?.retired) { value = previous.before; previous = previous.previous; }
      if (previous) fields.set(name, previous); else fields.delete(name);
      const key = name as keyof DurableAgentConfig;
      if (JSON.stringify(agent[key]) !== JSON.stringify(value)) changed = true;
      if (value === undefined) Reflect.deleteProperty(agent, name);
      else Reflect.set(agent, name, structuredClone(value));
    }
    if (retiredFields) {
      // Display receipts pin the cached object identity. Retiring a write must
      // invalidate that observation, while retaining every later writer's fields.
      const restored = cloneAgent(agent);
      entry.agents[entry.agents.indexOf(agent)] = restored;
      entry.agentsById.set(agent.id, restored);
      changed = true;
    }
  }
  state.snapshot = new Map(cloneAgents(entry.agents).map(agent => [agent.id, agent]));
  if (entry.acceptedSnapshot) entry.acceptedSnapshot = state.snapshot;
  if (!entry.persistence.length) delete entry.fieldOwnership;
  entry.dirty = JSON.stringify(entry.agents) !== entry.diskSnapshot;
  if (changed) { entry.revision++; notifyAgentConfigChanged(projectPath); }
}
/** Main-only explicit disposal. Already committed revisions have no pending rows and are untouched. */
export function retireUnpersistedAgentConfig(precondition: SettingsCommitPrecondition, reason = new Error('Agent config persistence authority retired')): void {
  for (const [projectPath, entry] of configCache) {
    for (const row of entry.persistence ?? []) if (row.precondition === precondition) {
      row.refused = reason;
      for (const writer of row.fields.values()) if (!writer.committed) writer.retired = true;
    }
    // An in-flight atomic write must first report whether it committed. Its own failure handler retires only pre-commit rows.
    if (!entry.pendingFlush) retireRefusedAgentChanges(projectPath, entry);
  }
}

/** The caller's own copy of the records last acknowledged on disk. */
function baselineOf(entry: Pick<CacheEntry, 'diskSnapshot'>): DurableAgentConfig[] {
  return JSON.parse(entry.diskSnapshot) as DurableAgentConfig[];
}

function buildAgentsById(agents: DurableAgentConfig[]): Map<string, DurableAgentConfig> {
  return new Map(agents.map((a) => [a.id, a]));
}

/** Populate cache if needed, then return both the agents array and the O(1) ID index. */
async function readAgentsEntry(projectPath: string): Promise<{ agents: DurableAgentConfig[]; agentsById: Map<string, DurableAgentConfig> }> {
  const agents = await readAgents(projectPath);
  return { agents, agentsById: configCache.get(projectPath)!.agentsById };
}

const configCache = new Map<string, CacheEntry>();
// A caller can still hold mutable rows after a watcher drops their clean entry.
// Keep the disk baseline separately until the next read/write, bounded even if
// projects are never read again. Evicted entries use the guarded cold read.
const MAX_DROPPED_BASELINES = 128;
const droppedBaselines = new Map<string, Pick<CacheEntry, 'diskSnapshot'>>();
// Cold writes await readAgentsFromDisk before installing or updating a cache entry.
// Track active per-project cold writes so an intervening write, watcher change, or
// cache drop/clear invalidates the stale caller list instead of overwriting edits.
const inFlightColdWrites = new Set<{ projectPath: string; invalidated: boolean }>();

function invalidateColdWrites(projectPath?: string): void {
  for (const op of inFlightColdWrites) {
    if (!projectPath || op.projectPath === projectPath) op.invalidated = true;
  }
}

/**
 * A project's agents.json watcher. It stays open across its own events and
 * cache clears (#2729): macOS can deliver events late or drop them when a
 * watcher in the process opens or closes, so reopening on every event made
 * later hand edits easy to miss. Its periodic check is the backstop for a lost event.
 */
interface ConfigWatch {
  /** A failed watcher is reopened by the next read, write or check. */
  watch: BackstopWatch;
  /** agents.json as last seen: inode, size and mtime, 'missing', or null before the first look. */
  signature: string | null;
  /** Content fingerprint of the app's most recent write to agents.json (#4781). */
  lastSelfWrite: { hash: string; bytes: number; diskSnapshot: string } | null;
}

const configWatchers = new Map<string, ConfigWatch>();

/** Why each project's folder couldn't be watched, as last logged. Every read tries again, so only a new reason is logged. */
const loggedWatchFailures = new Map<string, string>();

/**
 * How often a watched agents.json is checked for a change the watcher missed.
 * The watcher stays the fast path; this bounds how late a missed edit is seen.
 */
export const AGENTS_FILE_CHECK_INTERVAL_MS = 5_000;

// ---------------------------------------------------------------------------
// Cross-project durable ID ownership
// ---------------------------------------------------------------------------
//
// Durable agent IDs must be unique across every project loaded in this app
// run: the renderer agent store and main-process services (pty-manager,
// structured/headless sessions, ...) are keyed by agent ID alone. Two project
// directories can still hold the same ID — most commonly a `.clubhouse/`
// folder copied from one project into another. Without intervention the
// agent shows up under whichever project loaded last and both projects share
// one live session slot.
//
// The first project to load an ID owns it; a later project loading the same
// ID gets a freshly generated ID persisted through the normal revision-safe
// flush. Ownership is tracked by directory identity (not the path string), so
// the same project reached via a different spelling, a symlink or a re-added
// store entry never collides with itself. Claims outlive cache entries
// because the agents.json watcher clears the cache after every write.

/** agent ID → identity of the project directory that owns it. */
const agentIdOwners = new Map<string, string>();

/**
 * Stable identity for a project directory: device + inode when available,
 * otherwise the resolved path. Read as bigint because an NTFS file ID can pass
 * 2^53, where neighboring folders would round to one Number (#2628). Held only
 * in memory, so a change of format here needs no migration.
 */
async function projectIdentity(projectPath: string): Promise<string> {
  try {
    const stats = await fsp.stat(projectPath, { bigint: true });
    if (stats && stats.ino) return `ino:${stats.dev}:${stats.ino}`;
  } catch {
    // Fall through — directory may not exist yet (or stat is unavailable).
  }
  return `path:${path.resolve(projectPath)}`;
}

/**
 * A comparable key for a project directory (#2511): its identity (see
 * projectIdentity), with case folded on Windows where paths are not case
 * sensitive. Two paths with the same key are the same project.
 */
export async function projectKey(projectPath: string): Promise<string> {
  const identity = await projectIdentity(projectPath);
  return process.platform === 'win32' ? identity.toLowerCase() : identity;
}

/** Whether two paths name the same project directory (#2511). */
export async function isSameProject(a: string, b: string): Promise<boolean> {
  if (path.resolve(a) === path.resolve(b)) return true;
  const [ka, kb] = await Promise.all([projectKey(a), projectKey(b)]);
  return ka === kb;
}

function generateDurableId(): string {
  return `durable_${Date.now()}_${randomBytes(8).toString('hex')}`;
}

/** Record `identity` as the owner of exactly the given agent IDs. */
function syncAgentIdClaims(identity: string, agents: DurableAgentConfig[]): void {
  const ids = new Set(agents.map((a) => a.id));
  for (const [id, owner] of agentIdOwners) {
    if (owner === identity && !ids.has(id)) agentIdOwners.delete(id);
  }
  for (const id of ids) {
    if (!agentIdOwners.has(id)) agentIdOwners.set(id, identity);
  }
}

/** Give an agent copied under a new ID its own icon file, best-effort. */
async function copyAgentIconForNewId(icon: string, newId: string): Promise<string | undefined> {
  try {
    const iconsDir = await getAgentIconsDir();
    const newIcon = `${newId}${path.extname(icon) || '.png'}`;
    await fsp.copyFile(path.join(iconsDir, icon), path.join(iconsDir, newIcon));
    return newIcon;
  } catch {
    return undefined;
  }
}

/**
 * Regenerate IDs in `agents` that another project already owns. Synchronous
 * so the ownership check and the claim on the new IDs cannot interleave with
 * another project's load. Returns a new array (unchanged agents keep their
 * object identity) plus the reassignments, or null when nothing collided.
 */
function reassignForeignAgentIds(
  projectPath: string,
  identity: string,
  agents: DurableAgentConfig[],
): { agents: DurableAgentConfig[]; reassigned: Array<{ agent: DurableAgentConfig; oldId: string }> } | null {
  const isForeign = (id: string) => {
    const owner = agentIdOwners.get(id);
    return owner !== undefined && owner !== identity;
  };
  if (!agents.some((a) => isForeign(a.id))) return null;

  const taken = new Set(agents.map((a) => a.id));
  const reassigned: Array<{ agent: DurableAgentConfig; oldId: string }> = [];
  const result = agents.map((agent) => {
    if (!isForeign(agent.id)) return agent;
    let newId = generateDurableId();
    while (taken.has(newId) || agentIdOwners.has(newId)) newId = generateDurableId();
    taken.add(newId);
    agentIdOwners.set(newId, identity);
    const copy: DurableAgentConfig = { ...agent, id: newId };
    reassigned.push({ agent: copy, oldId: agent.id });
    return copy;
  });
  // Helpers (#2224) follow their parent to its new ID. A helper whose parent
  // is in another project (#2511) is not linked to anything here.
  const newIdFor = new Map(reassigned.map(({ agent, oldId }) => [oldId, agent.id]));
  for (let i = 0; i < result.length; i++) {
    if (result[i].parentProjectPath) continue;
    const parentId = result[i].parentAgentId;
    const newParentId = parentId ? newIdFor.get(parentId) : undefined;
    if (newParentId) result[i] = { ...result[i], parentAgentId: newParentId };
  }

  appLog('core:agent-config', 'warn', `Reassigned ${reassigned.length} durable agent ID(s) already used by another project`, {
    meta: {
      projectPath,
      reassigned: reassigned.map(({ agent, oldId }) => ({
        oldId, newId: agent.id, name: agent.name, ownerIdentity: agentIdOwners.get(oldId),
      })),
    },
  });
  return { agents: result, reassigned };
}

/**
 * Give reassigned agents their own icon files so deleting or replacing the
 * original agent's icon cannot strip the copy's. Mutates the agents in place;
 * returns whether any icon field changed.
 */
async function copyIconsForReassignedAgents(reassigned: Array<{ agent: DurableAgentConfig }>): Promise<boolean> {
  let changed = false;
  for (const { agent } of reassigned) {
    if (!agent.icon) continue;
    const newIcon = await copyAgentIconForNewId(agent.icon, agent.id);
    if (newIcon) {
      agent.icon = newIcon;
      changed = true;
    }
  }
  return changed;
}

/** How long to wait before flushing dirty cache entries to disk (ms) */
const FLUSH_DELAY_MS = 100;
// One timer per dirty entry, capped at one background attempt every 30s after
// repeated failures. Explicit/shutdown flushes bypass the backoff entirely.
const FLUSH_RETRY_DELAYS_MS = [250, 1_000, 5_000, 30_000];
const FLUSH_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'EIO', 'ENOSPC', 'EMFILE', 'ENFILE', 'ETIMEDOUT', 'EAGAIN']);

// Keep the initial retry diagnostics, then report each capped failure at most
// once every five minutes per entry and log site. Successful writes reset this.
const FLUSH_ERROR_LOG_INTERVAL_MS = 5 * 60_000;
const flushErrorLogs = new WeakMap<CacheEntry, Partial<Record<'write' | 'debounced', number>>>();
function shouldLogFlushError(entry: CacheEntry, site: 'write' | 'debounced'): boolean {
  if (entry.flushFailures < FLUSH_RETRY_DELAYS_MS.length - 1) return true;
  const times = flushErrorLogs.get(entry) ?? {};
  const now = Date.now();
  if (times[site] !== undefined && now - times[site]! < FLUSH_ERROR_LOG_INTERVAL_MS) return false;
  times[site] = now;
  flushErrorLogs.set(entry, times);
  return true;
}

// ---------------------------------------------------------------------------
// Agent config validation — catches ghost agents and corruption early
// ---------------------------------------------------------------------------

/** Pattern for auto-generated durable IDs: durable_<timestamp>_<random> */
const DURABLE_ID_PATTERN = /^durable_\d+_[a-z0-9]+$/;

interface ValidationIssue {
  agentId: string;
  issue: string;
  severity: 'warn' | 'error';
}

/**
 * Validate an array of agent configs and return any issues found.
 * Does NOT modify the configs — callers decide how to handle issues.
 */
export function validateAgentConfigs(agents: DurableAgentConfig[]): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const seenIds = new Map<string, number>();

  for (let i = 0; i < agents.length; i++) {
    const agent = agents[i];

    // Check for missing required fields
    if (!agent.id) {
      issues.push({ agentId: `index_${i}`, issue: 'Missing agent ID', severity: 'error' });
      continue;
    }

    if (!agent.name) {
      issues.push({ agentId: agent.id, issue: 'Missing agent name — will display as raw ID', severity: 'error' });
    } else if (agent.name === agent.id || DURABLE_ID_PATTERN.test(agent.name)) {
      // Name looks like a raw ID — likely a ghost agent
      issues.push({ agentId: agent.id, issue: `Agent name "${agent.name}" matches ID pattern — possible ghost agent`, severity: 'warn' });
    }

    if (!agent.color) {
      issues.push({ agentId: agent.id, issue: 'Missing agent color', severity: 'warn' });
    }

    // Check for duplicate IDs
    const prevIndex = seenIds.get(agent.id);
    if (prevIndex !== undefined) {
      issues.push({ agentId: agent.id, issue: `Duplicate agent ID at indices ${prevIndex} and ${i}`, severity: 'error' });
    } else {
      seenIds.set(agent.id, i);
    }

    // Check worktree path exists if specified
    if (agent.worktreePath && !agent.worktreePath.includes(path.sep)) {
      issues.push({ agentId: agent.id, issue: `Suspicious worktreePath: "${agent.worktreePath}"`, severity: 'warn' });
    }
  }

  return issues;
}

/**
 * Deduplicate agents by ID, keeping the first occurrence.
 * Returns deduplicated array and list of removed duplicates.
 */
function deduplicateAgents(agents: DurableAgentConfig[]): { agents: DurableAgentConfig[]; removed: DurableAgentConfig[] } {
  const seen = new Set<string>();
  const result: DurableAgentConfig[] = [];
  const removed: DurableAgentConfig[] = [];

  for (const agent of agents) {
    if (!agent.id || seen.has(agent.id)) {
      removed.push(agent);
    } else {
      seen.add(agent.id);
      result.push(agent);
    }
  }

  return { agents: result, removed };
}

/** A persisted record is usable only if it is an object with a non-empty string ID. */
function isAgentRecord(value: unknown): value is DurableAgentConfig {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && typeof (value as { id?: unknown }).id === 'string' && (value as { id: string }).id.length > 0;
}

function isMissingFileError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

const readTextFile = (file: string): Promise<string> => fsp.readFile(file, 'utf-8');

/**
 * Read a config file, returning null only when it does not exist. Any other
 * read failure (EACCES, EBUSY, EMFILE, ...) is transient from our point of view
 * and is rethrown so it never turns into a cached — and later persisted — empty
 * agent list while the file on disk is still intact.
 */
async function readConfigFileIfPresent(filePath: string, uncertain?: () => void): Promise<string | null> {
  if (!(await pathExists(filePath))) {
    if (uncertain) {
      try { await fsp.readFile(filePath, 'utf-8'); uncertain(); }
      catch (err) { if (!isMissingFileError(err)) uncertain(); } // telemetry-exempt: retained for the tip
    }
    return null;
  }
  const result = await readStateFile(filePath, { read: readTextFile, parse: raw => raw, isMissing: isMissingFileError });
  if (result.state === 'good') return result.value;
  if (result.state === 'missing') { uncertain?.(); return null; }
  const err = result.error;
  appLog('core:agent-config', 'error', 'Failed to read agent config file', {
    meta: { filePath, error: err instanceof Error ? err.message : String(err) },
  });
  throw err;
}

// Retain accepted read uncertainty for this process: the tip may still hold
// that snapshot after a watcher invalidates the cache and a healthy read wins.
// A later deliberate recovery does not erase uncertainty in an earlier snapshot.
const chatTipUncertainProjects = new Set<string>();
export function isChatTipAgentReadUncertain(): boolean { return chatTipUncertainProjects.size > 0; }

/** Records initialization just parsed from agents.json and checked, with the file's signature from before that read. */
interface VerifiedRecords { agents: DurableAgentConfig[]; signature: string }

/** `verified` saves reading and parsing the file again, as long as it hasn't changed since. */
async function readAgentsFromDisk(projectPath: string, verified?: VerifiedRecords): Promise<{ agents: DurableAgentConfig[]; uncertain: boolean; unfiled?: boolean }> {
  const configPath = agentsConfigPath(projectPath);
  const backupPath = agentsBackupPath(projectPath);

  appLog('core:agent-config', 'debug', 'Reading agent configs from disk', {
    meta: { configPath, backupPath },
  });

  let agents: DurableAgentConfig[] | null = null;
  let source: 'main' | 'empty' = 'empty';

  let droppedInvalid = false;
  let uncertain = chatTipUncertainProjects.has(projectPath);

  // This status belongs to the snapshot, and is committed only if it wins the cache race.
  let storageUncertain = false;
  const markUncertain = () => { uncertain = true; storageUncertain = true; };
  const known = verified && await agentsFileSignature(projectPath) === verified.signature ? verified.agents : null;
  const mainRaw = known ? '' : await readConfigFileIfPresent(configPath, markUncertain);
  if (mainRaw !== null) {
    try {
      const parsed: unknown = known ?? JSON.parse(mainRaw);
      if (Array.isArray(parsed)) {
        const valid = parsed.filter(isAgentRecord);
        if (valid.length > 0 || parsed.length === 0) {
          agents = valid;
          source = 'main';
          droppedInvalid = valid.length !== parsed.length;
          uncertain = droppedInvalid;
          if (droppedInvalid) {
            appLog('core:agent-config', 'warn', `Dropped ${parsed.length - valid.length} invalid record(s) from agents.json`, {
              meta: { configPath },
            });
          }
          appLog('core:agent-config', 'info', `Loaded ${agents.length} agent(s) from disk`, {
            meta: { configPath },
          });
        } else {
          // Non-empty but every record is invalid (e.g. `[null]`) — this is
          // corruption, not an intentionally empty list. Fall back to backup.
          persist.recovery('agents', 'primary_corrupt');
          appLog('core:agent-config', 'error', 'agents.json has no valid agent records — explicit recovery required', {
            meta: { configPath },
          });
        }
      }
    } catch (err) {
      persist.recovery('agents', 'primary_corrupt');
      appLog('core:agent-config', 'error', 'Failed to parse agents.json — explicit recovery required', {
        meta: { configPath, error: err instanceof Error ? err.message : String(err) },
      });
    }
  }

  // Missing or corrupt primary storage must not trigger automatic recovery
  if (!agents) {
    // Recovery must be an explicit user action. A mutable load is not consent
    // to replace a corrupt or unreadable primary with an older policy.
    const backupRaw = await readConfigFileIfPresent(backupPath, markUncertain);
    if (mainRaw !== null || backupRaw !== null || storageUncertain) {
      throw new Error('Cannot verify the saved execution policy. Open this agent’s Settings and choose Restore saved backup, or repair .clubhouse/agents.json.');
    }
  }

  if (!agents) {
    appLog('core:agent-config', 'info', 'No agent configs found on disk', { meta: { projectPath } });
    return { agents: [], uncertain, unfiled: true };
  }

  // Validate loaded configs
  const issues = validateAgentConfigs(agents);
  if (issues.length > 0) {
    appLog('core:agent-config', 'warn', `Agent config validation found ${issues.length} issue(s)`, {
      meta: { source, issues },
    });
  }

  // Deduplicate — remove agents with duplicate IDs
  const { agents: deduped, removed } = deduplicateAgents(agents);
  if (removed.length > 0) {
    appLog('core:agent-config', 'warn', `Removed ${removed.length} duplicate agent(s)`, {
      meta: {
        removedAgents: removed.map((a) => ({ id: a.id, name: a.name })),
      },
    });
  }
  const normalizedHelpers = normalizeHelperFields(deduped);
  if (normalizedHelpers > 0) {
    appLog('core:agent-config', 'warn', `Repaired helper fields on ${normalizedHelpers} agent(s)`, {
      meta: { projectPath },
    });
  }

  if (removed.length > 0 || droppedInvalid || normalizedHelpers > 0) {
    // Persist the cleaned list without clobbering a valid backup when the
    // current file had to be recovered from backup first, or when the current
    // file held invalid records (copying it into the backup would replace the
    // last known-good snapshot with a damaged one).
    if (droppedInvalid) {
      await writeAgentsToDiskSkippingBackup(projectPath, deduped);
    } else {
      await writeAgentsToDisk(projectPath, deduped);
    }
  }

  return { agents: deduped, uncertain };
}

const SHA_PATTERN = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/i;
/** Safe abbreviated or full commit SHA accepted for `hand_off`'s `landingCommit` (#5883). */
export const LANDING_COMMIT_PATTERN = /^[0-9a-f]{7,64}$/i;

/** A well-formed handoff record (#2229, #5883). */
function isHelperHandoff(value: unknown): value is HelperHandoff {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (!HELPER_HANDOFF_HOWS.includes(v.how as HelperHandoffHow)
    || typeof v.note !== 'string'
    || typeof v.at !== 'string' || !v.at) return false;
  if ('headSha' in v && v.headSha !== undefined && (typeof v.headSha !== 'string' || !SHA_PATTERN.test(v.headSha))) return false;
  if ('landingCommit' in v && v.landingCommit !== undefined && (typeof v.landingCommit !== 'string' || !LANDING_COMMIT_PATTERN.test(v.landingCommit))) return false;
  return true;
}

/**
 * Repair helper fields (#2224) in place: drop malformed values, self-parenting
 * and parent cycles, and release a live helper whose parent no longer exists
 * so it loads as an ordinary durable agent instead of an orphan. A disposed
 * helper keeps its link for history. Configs without the fields are untouched.
 * A helper whose parent is in another project (`parentProjectPath`, #2511) is
 * left linked: from this file alone a removed project and a deleted parent
 * look the same. Returns how many records changed.
 */
export function normalizeHelperFields(agents: DurableAgentConfig[]): number {
  const changed = new Set<string>();
  for (const agent of agents) {
    const record = agent as DurableAgentConfig & Record<string, unknown>;
    if ('parentAgentId' in record && (typeof record.parentAgentId !== 'string' || !record.parentAgentId)) {
      delete record.parentAgentId;
      changed.add(agent.id);
    }
    if ('disposable' in record && record.disposable !== true) {
      delete record.disposable;
      changed.add(agent.id);
    }
    if ('disposedAt' in record && (typeof record.disposedAt !== 'string' || !record.disposedAt)) {
      delete record.disposedAt;
      changed.add(agent.id);
    }
    if ('handoff' in record && !isHelperHandoff(record.handoff)) {
      delete record.handoff;
      changed.add(agent.id);
    }
    if ('pendingTask' in record && (typeof record.pendingTask !== 'string' || !record.pendingTask)) {
      delete record.pendingTask;
      changed.add(agent.id);
    }
    if ('requestedAccess' in record && !helperAccessRequest(record.requestedAccess)) {
      delete record.requestedAccess;
      changed.add(agent.id);
    }
    if ('parentProjectPath' in record
      && (typeof record.parentProjectPath !== 'string' || !record.parentProjectPath || !record.parentAgentId)) {
      delete record.parentProjectPath;
      changed.add(agent.id);
    }
  }
  // One index for every check: it holds the records themselves, so it sees each link as it's cleared.
  const byId = new Map(agents.map((a) => [a.id, a]));
  for (const agent of agents) {
    const parentId = agent.parentAgentId;
    if (!parentId) continue;
    if (agent.parentProjectPath) {
      if (parentId === agent.id) {
        clearHelperLink(agent);
        changed.add(agent.id);
      }
      continue;
    }
    const dangling = !byId.has(parentId);
    if (parentId === agent.id || (!dangling && parentLinkErrorIn(byId, agent.id, parentId))
      || (dangling && !isDisposedAgent(agent))) {
      clearHelperLink(agent);
      changed.add(agent.id);
    }
  }
  return changed.size;
}

async function writeAgentsToDisk(projectPath: string, agents: DurableAgentConfig[], options: { precondition?: SettingsCommitPrecondition; committed?(): void; snapshot?: string; text?: string } = {}): Promise<void> {
  await writeAgentsToDiskWithOptions(projectPath, agents, { ...options, skipBackup: false });
}

async function writeAgentsToDiskSkippingBackup(projectPath: string, agents: DurableAgentConfig[]): Promise<void> {
  await writeAgentsToDiskWithOptions(projectPath, agents, { skipBackup: true });
}

class AgentConfigBackupGuardError extends Error {
  readonly telemetryName = 'AgentConfigBackupGuardError';
  constructor(message = 'Primary agent records were committed, but backup refresh was refused after its authority retired.') { super(message); }
}

class ImportedBackupGuardError extends AgentConfigBackupGuardError {
  constructor() {
    super('Imported main agent records were committed, but backup storage changed or the creation scope ended, so backup refresh was refused. The committed main record and existing backup were preserved; inspect storage before any further imported writes.');
    this.name = 'ImportedBackupGuardError';
  }
}

/** A durable-config update refused for one field's value (#5335). Keeps the plain Error name, so messages read as before. */
export class DurableConfigValidationError extends Error {
  readonly telemetryName = 'DurableConfigValidationError';
  constructor(readonly field: string, message: string) { super(message); }
}

function validatingField(field: string, check: () => void): void {
  try { check(); } catch (error) {
    throw new DurableConfigValidationError(field, error instanceof Error ? error.message : String(error));
  }
}

/** Where a write failed, recorded by the write path itself. The first record wins. */
const failureStages = new WeakMap<object, DurableConfigFailureStage>();

function noteFailureStage(error: unknown, stage: DurableConfigFailureStage): unknown {
  if (error !== null && typeof error === 'object' && !failureStages.has(error)) failureStages.set(error, stage);
  return error;
}

/**
 * The typed failure for an error from the durable-config write path (#5335).
 * Only the write path's own signals count: a field refusal, a filesystem
 * error code, and the stage the write path recorded. Anything else is
 * `unclassified`, never a guess.
 */
export function durableConfigFailure(error: unknown): DurableConfigUpdateFailure {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof DurableConfigValidationError) return { ok: false, kind: 'validation', field: error.field, message };
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === 'string' && /^E[A-Z0-9]+$/.test(code)) {
    const stage = (error !== null && typeof error === 'object' && failureStages.get(error)) || 'unknown';
    return { ok: false, kind: 'operational', cause: DURABLE_CONFIG_LOCK_CODES.has(code) ? 'lock' : 'io', code, stage, message };
  }
  return { ok: false, kind: 'unclassified', message };
}

function agentsFileText(agents: DurableAgentConfig[]): string {
  return JSON.stringify(agents, null, 2);
}

async function writeAgentsToDiskWithOptions(
  projectPath: string,
  agents: DurableAgentConfig[],
  /** `snapshot` and `text`: `agents` as compact JSON and as the file's own text, when the caller already has them. */
  options: { skipBackup?: boolean; precondition?: SettingsCommitPrecondition; committed?(): void; snapshot?: string; text?: string },
): Promise<void> {
  const scope = currentCreationGit();
  const assertPrimaryStorage = async () => {
    if (scope?.active === false) throw new Error('Durable creation is no longer active');
    await scope?.assertCurrent();
    scope?.assertConsent();
    scope?.assertFilesystem();
    options.precondition?.check();
  };
  if (options.precondition) { await options.precondition.prepare(); options.precondition.check(); }
  const dir = clubhouseDir(projectPath);
  await ensureCreationDirectory(dir);
  ensureConfigWatcher(projectPath);

  const configPath = agentsConfigPath(projectPath);
  const backupPath = agentsBackupPath(projectPath);
  const skipBackup = options.skipBackup ?? false;

  let previousConfig: string | null = null;
  if (!skipBackup && await pathExists(configPath)) {
    const previous = await readStateFile(configPath, { read: readTextFile, parse: raw => raw });
    if (previous.state === 'good') previousConfig = previous.value;
    // Non-fatal — if the current config is unreadable, we still write the
    // new config and leave the backup untouched rather than clobbering it.
  }

  // Atomic write: write to temp file then rename — prevents partial/corrupt
  // files if the process crashes mid-write. We update the backup only after the
  // main file rename succeeds so a crash can never leave both files corrupt.
  const serialized = options.text ?? agentsFileText(agents);
  const selfWrite = {
    hash: hashAgentsFile(serialized),
    bytes: Buffer.byteLength(serialized, 'utf-8'),
    diskSnapshot: options.snapshot ?? JSON.stringify(agents),
  };
  const primaryPrecondition: CommitPrecondition = {
    prepare: assertPrimaryStorage,
    check: () => { assertAgentMutationAuthority(); options.precondition?.check(); },
  };
  await trackOperation('agents.json write', () => persist.timed('agents', async () => {
    await assertPrimaryStorage();
    // This store refreshes its backup AFTER the primary commits. Preserve it
    // here so failed primary writes and retired backup authority keep .bak intact.
    await writeStateFileWithBackup(configPath, serialized, {
      backupPath, backup: { kind: 'preserve' }, precondition: primaryPrecondition,
    });
    const watchedAfterWrite = configWatchers.get(projectPath);
    if (watchedAfterWrite) watchedAfterWrite.lastSelfWrite = selfWrite;
    options.committed?.();
  }));
  // The watcher reports this write, so the backstop check needn't report it again.
  const watched = configWatchers.get(projectPath);
  if (watched) void refreshAgentsFileSignature(watched, projectPath);

  if (!skipBackup && previousConfig !== null) {
    const assertBackupStorage = () => {
      try {
        if (scope?.active === false) throw new Error('Durable creation is no longer active');
        scope?.assertFilesystem(true);
        options.precondition?.check();
      }
      catch { throw options.precondition ? new AgentConfigBackupGuardError() : new ImportedBackupGuardError(); }
    };
    assertBackupStorage();
    try {
      await replaceFile(backupPath, previousConfig, undefined, {
        prepare: async () => { assertBackupStorage(); },
        check: () => { assertAgentMutationAuthority(); if (options.precondition) assertBackupStorage(); },
      });
    } catch (error) {
      if (error instanceof AgentConfigBackupGuardError) throw error;
      assertBackupStorage();
      // Non-fatal — best-effort backup refresh. The main file is already written.
    }
  }

  appLog('core:agent-config', 'info', `Wrote ${agents.length} agent(s) to disk`, {
    meta: { configPath, skippedBackup: skipBackup },
  });
}

function cloneAgents(agents: DurableAgentConfig[]): DurableAgentConfig[] {
  return JSON.parse(JSON.stringify(agents)) as DurableAgentConfig[];
}

function mergeExternalAgents(
  baseline: DurableAgentConfig[],
  local: DurableAgentConfig[],
  external: DurableAgentConfig[],
): DurableAgentConfig[] {
  const baselineById = new Map(baseline.map((agent) => [agent.id, agent]));
  const localById = new Map(local.map((agent) => [agent.id, agent]));
  const externalById = new Map(external.map((agent) => [agent.id, agent]));
  const ids = new Set([...baselineById.keys(), ...localById.keys(), ...externalById.keys()]);
  const merged = [...ids].flatMap((id) => {
    const baselineAgent = baselineById.get(id);
    const localAgent = localById.get(id);
    const externalAgent = externalById.get(id);
    // A baseline agent missing locally was deliberately deleted in the app.
    // Do not resurrect it merely because the same agent was edited on disk.
    if (!localAgent) return baselineAgent ? [] : externalAgent ? [externalAgent] : [];
    if (!externalAgent) return baselineAgent ? [] : [localAgent];
    if (!baselineAgent) return [externalAgent];

    const agent = { ...localAgent };
    const keys = new Set([...Object.keys(baselineAgent), ...Object.keys(localAgent), ...Object.keys(externalAgent)]);
    for (const key of keys) {
      const baselineValue = JSON.stringify(baselineAgent[key as keyof DurableAgentConfig]);
      const localValue = JSON.stringify(localAgent[key as keyof DurableAgentConfig]);
      const externalValue = JSON.stringify(externalAgent[key as keyof DurableAgentConfig]);
      if (externalValue !== baselineValue && localValue === baselineValue) {
        if (externalAgent[key as keyof DurableAgentConfig] === undefined) {
          delete (agent as Partial<DurableAgentConfig>)[key as keyof DurableAgentConfig];
        } else {
          Object.assign(agent, { [key]: externalAgent[key as keyof DurableAgentConfig] });
        }
      }
    }
    return [agent];
  });

  const baselineIds = baseline.map((agent) => agent.id).join('\0');
  const externalIds = external.map((agent) => agent.id).join('\0');
  if (baselineIds !== externalIds) {
    const order = new Map(external.map((agent, index) => [agent.id, index]));
    merged.sort((a, b) => (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.id) ?? Number.MAX_SAFE_INTEGER));
  } else {
    const order = new Map(local.map((agent, index) => [agent.id, index]));
    merged.sort((a, b) => (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.id) ?? Number.MAX_SAFE_INTEGER));
  }
  return merged;
}

function ensureConfigWatcher(projectPath: string): void {
  const previous = configWatchers.get(projectPath);
  if (previous) {
    // The check kept what it last saw, so a change in between is still found.
    const wasArmed = previous.watch.isArmed();
    if (!wasArmed && !previous.watch.arm()) return;
    loggedWatchFailures.delete(projectPath);
    if (!wasArmed && previous.signature === null) void refreshAgentsFileSignature(previous, projectPath);
    return;
  }
  const warnWatchFailed = (err: unknown): void => {
    const error = err instanceof Error ? err.message : String(err);
    if (loggedWatchFailures.get(projectPath) === error) return;
    loggedWatchFailures.set(projectPath, error);
    appLog('core:agent-config', 'warn', 'Failed to watch agents.json for external changes', { meta: { projectPath, error } });
  };
  // This project's entry, while it is still the one for this watch.
  const current = (): ConfigWatch | undefined => {
    const watched = configWatchers.get(projectPath);
    return watched?.watch === handle ? watched : undefined;
  };
  const handle: BackstopWatch = watchWithBackstop(clubhouseDir(projectPath), () => {
    onAgentsFileChanged(projectPath);
    const watched = current();
    if (watched) void refreshAgentsFileSignature(watched, projectPath);
  }, {
    intervalMs: AGENTS_FILE_CHECK_INTERVAL_MS,
    filter: (filename) => filename === 'agents.json',
    onBackstop: () => {
      const watched = current();
      return watched && checkAgentsFile(projectPath, watched);
    },
    onArmError: warnWatchFailed,
    onWatchError: (err) => {
      warnWatchFailed(err);
      if (current()) onConfigWatcherFailed(projectPath);
    },
  });
  // No folder to watch yet: the next read or write tries again.
  if (!handle.isArmed()) {
    handle.stop();
    return;
  }
  loggedWatchFailures.delete(projectPath);
  const watched: ConfigWatch = { watch: handle, signature: null, lastSelfWrite: null };
  configWatchers.set(projectPath, watched);
  void refreshAgentsFileSignature(watched, projectPath);
}

/**
 * A watcher that errored reports nothing more. Its check keeps running, so an
 * idle project still sees hand edits, and reopens the watcher; drop a clean
 * cache entry, so the next read loads the file again.
 */
function onConfigWatcherFailed(projectPath: string): void {
  const entry = configCache.get(projectPath);
  if (entry && !entry.dirty && !entry.pendingFlush) dropCacheEntry(projectPath, entry);
}

function hashAgentsFile(raw: Buffer | string): string {
  return createHash('sha256').update(raw).digest('hex');
}

/** Whether text just read from agents.json is byte for byte what the app wrote last, so it needs no parsing. */
function isOwnAgentsText(projectPath: string, entry: CacheEntry, text: string): boolean {
  const selfWrite = configWatchers.get(projectPath)?.lastSelfWrite;
  return !!selfWrite && selfWrite.diskSnapshot === entry.diskSnapshot && hashAgentsFile(text) === selfWrite.hash;
}

/** Whether agents.json on disk still matches the app's own most recent flush (#4781). */
function isOwnAgentsWrite(projectPath: string, entry: CacheEntry): boolean {
  const selfWrite = configWatchers.get(projectPath)?.lastSelfWrite;
  if (!selfWrite || selfWrite.diskSnapshot !== entry.diskSnapshot) return false;
  try {
    const configPath = agentsConfigPath(projectPath);
    const stats = fs.lstatSync(configPath);
    if (!stats.isFile() || stats.size !== selfWrite.bytes) return false;
    const raw = fs.readFileSync(configPath);
    return hashAgentsFile(raw) === selfWrite.hash;
  } catch {
    return false;
  }
}

/** An external change to agents.json: drop a clean cache entry and tell listeners. The watcher stays open. */
function onAgentsFileChanged(projectPath: string): void {
  const entry = configCache.get(projectPath);
  if (entry && !entry.dirty && !entry.pendingFlush) {
    if (isOwnAgentsWrite(projectPath, entry)) return;
    const watched = configWatchers.get(projectPath);
    if (watched) watched.lastSelfWrite = null;
    dropCacheEntry(projectPath, entry);
  }
  invalidateColdWrites(projectPath);
  notifyAgentConfigChanged(projectPath);
}

/** agents.json's inode, size and mtime; 'missing' if it isn't there; null if that can't be told. */
async function agentsFileSignature(projectPath: string): Promise<string | null> {
  try {
    const stats = await fsp.stat(agentsConfigPath(projectPath));
    if (!stats) return null;
    return `${stats.ino}:${stats.size}:${stats.mtimeMs}`;
  } catch (err) {
    return isMissingFileError(err) ? 'missing' : null;
  }
}

/** Looks at agents.json still in flight, so a test can wait for them rather than guess how long a stat takes. */
const agentsFileLookups = new Set<Promise<void>>();

function trackLookup(lookup: Promise<void>): Promise<void> {
  agentsFileLookups.add(lookup);
  void lookup.finally(() => agentsFileLookups.delete(lookup));
  return lookup;
}

/** Test hook: resolves once no look at a watched agents.json is in flight. */
export async function settleAgentsFileChecksForTests(): Promise<void> {
  while (agentsFileLookups.size > 0) await Promise.allSettled([...agentsFileLookups]);
}

function refreshAgentsFileSignature(watched: ConfigWatch, projectPath: string): Promise<void> {
  return trackLookup((async () => {
    const signature = await agentsFileSignature(projectPath);
    if (signature !== null && configWatchers.get(projectPath) === watched) watched.signature = signature;
  })());
}

/** The backstop: a change the watcher didn't report, found by looking at the file. */
function checkAgentsFile(projectPath: string, watched: ConfigWatch): Promise<void> {
  return trackLookup((async () => {
    const signature = await agentsFileSignature(projectPath);
    if (signature === null || configWatchers.get(projectPath) !== watched) return;
    const previous = watched.signature;
    watched.signature = signature;
    if (previous === null || previous === signature) return;
    appLog('core:agent-config', 'debug', 'agents.json changed without a watcher event', { meta: { projectPath } });
    onAgentsFileChanged(projectPath);
  })());
}

function closeConfigWatch(projectPath: string, watched: ConfigWatch): void {
  watched.watch.stop();
  if (configWatchers.get(projectPath) === watched) configWatchers.delete(projectPath);
}

/**
 * Persistence barrier: resolves only once disk reflects the latest in-memory
 * state. A mutation that lands while a write is in flight keeps the entry dirty,
 * so the loop writes again instead of returning after the older write.
 */
export type AgentConfigFlushFailureKind = 'io' | 'policy' | 'creation';

export interface AgentConfigFlushFailure {
  projectPath: string;
  kind: AgentConfigFlushFailureKind;
  error: unknown;
  /** Failed entry-drain attempts; successful writes do not reset the barrier's retry budget. */
  attempts: number;
}

export class AgentConfigFlushError extends Error {
  readonly errors: unknown[];

  constructor(readonly failures: AgentConfigFlushFailure[]) {
    super(`Agent config flush failed for ${failures.length} project(s): ${failures.map(({ kind }) => kind).join(', ')}`);
    this.name = 'AgentConfigFlushError';
    this.errors = failures.map(({ error }) => error);
  }
}

function flushFailureKind(error: unknown, creation: boolean): AgentConfigFlushFailureKind {
  if (creation) return 'creation';
  return FLUSH_RETRY_CODES.has((error as NodeJS.ErrnoException | undefined)?.code ?? '') ? 'io' : 'policy';
}

async function flushEntry(
  projectPath: string, entry: CacheEntry,
  onFailure?: (kind: AgentConfigFlushFailureKind) => void,
): Promise<void> {
  if (entry.flushTimer) {
    clearTimeout(entry.flushTimer);
    entry.flushTimer = null;
  }
  while (entry.pendingFlush || entry.dirty) {
    const pending = entry.pendingFlush;
    const attempt = pending ?? startFlush(projectPath, entry);
    const waitStart = pending ? Date.now() : undefined;
    // Refused before this caller arrived: the refused changes are already retired,
    // so wait out the cleanup and let this caller's own attempt judge what is left.
    const refusedEarlier = pending?.refused;
    try {
      await attempt.promise;
    } catch (error) {
      if (refusedEarlier) continue;
      // Classify the attempt being joined, not the barrier caller's authority.
      onFailure?.(flushFailureKind(error, attempt.creation));
      throw error;
    } finally {
      if (waitStart !== undefined) persist.barrierWait('agents', Date.now() - waitStart);
    }
  }
}

function startFlush(projectPath: string, entry: CacheEntry): NonNullable<CacheEntry['pendingFlush']> {
  const creationScope = currentCreationGit();
  let primaryCommitted = false;
  let refused = false;
  // The rows this attempt has to pass. Their owner can retire one while it runs,
  // which marks the row without going through `refuse`.
  let covered: PendingAgentPersistence[] = [...entry.persistence ?? []];
  const refuse = (row: PendingAgentPersistence, error: unknown): never => {
    if (!primaryCommitted) {
      refused = true;
      retireUnpersistedAgentConfig(row.precondition, error instanceof Error ? error : new Error('Agent config persistence refused'));
      retireRefusedAgentChanges(projectPath, entry);
    }
    throw error;
  };
  const checkGuard = (row: PendingAgentPersistence) => {
    try { if (row.refused) throw row.refused; row.precondition.check(); }
    catch (error) { return refuse(row, error); }
  };
  const flushPromise = (async () => {
    // A locally disposed conflicted creation no longer has anything to publish.
    if (entry.persistence?.some(row => row.membershipConflict)) retireRefusedAgentChanges(projectPath, entry);
    for (const row of [...entry.persistence ?? []]) checkGuard(row);
    // Share a queued flush with other mutations/barriers in this event-loop turn.
    // pendingFlush is installed before yielding; every waiter still awaits disk.
    await new Promise<void>((resolve) => setImmediate(resolve));
    // Callers mutate agents in place, so only this immutable revision is acknowledged.
    const revision = entry.revision;
    const rows = entry.agents;
    const snapshotText = JSON.stringify(rows);
    const fileText = agentsFileText(rows);
    const guards = (entry.persistence ?? []).filter(row => row.revision <= revision);
    covered = guards;
    const precondition: SettingsCommitPrecondition | undefined = guards.length ? {
      prepare: async () => { for (const row of guards) { try { if (row.refused) throw row.refused; await row.precondition.prepare(); } catch (error) { refuse(row, error); } } },
      check: () => { for (const row of guards) checkGuard(row); },
    } : undefined;
    if (precondition) { await precondition.prepare(); precondition.check(); }
    const saved = entry.diskSnapshot;
    let merged: DurableAgentConfig[] | null = null;
    let externalAgents: DurableAgentConfig[] | null = null;
    const currentRaw = await readConfigFileIfPresent(agentsConfigPath(projectPath));
    if (currentRaw !== null && !isOwnAgentsText(projectPath, entry, currentRaw)) {
      let currentAgents: DurableAgentConfig[];
      try {
        const parsed: unknown = JSON.parse(currentRaw);
        if (!Array.isArray(parsed)) throw new Error('not an array');
        currentAgents = parsed.filter(isAgentRecord);
      } catch {
        throw new Error('Cannot flush agents.json because it was externally changed to invalid JSON');
      }
      const currentSnapshot = JSON.stringify(currentAgents);
      if (currentSnapshot !== entry.diskSnapshot) {
        persist.recovery('agents', 'external_change_merged');
        appLog('core:agent-config', 'warn', 'Detected external agents.json change; merging instead of overwriting it', {
          meta: { projectPath },
        });
        externalAgents = currentAgents;
        merged = mergeExternalAgents(baselineOf({ diskSnapshot: saved }), JSON.parse(snapshotText) as DurableAgentConfig[], currentAgents);
      }
    }
    const written = merged ? JSON.stringify(merged) : snapshotText;
    let backupFailure: AgentConfigBackupGuardError | undefined;
    try {
      await writeAgentsToDisk(projectPath, merged ?? rows, { precondition, snapshot: written, ...(!merged && { text: fileText }), committed: () => {
        primaryCommitted = true;
        for (const row of guards) for (const writer of row.fields.values()) { writer.committed = true; writer.retired = false; }
      } });
    } catch (error) {
      if (!(error instanceof AgentConfigBackupGuardError)) throw error;
      backupFailure = error;
    }
    // These fences covered an observed primary commit; newer dirty revisions retain theirs.
    if (entry.persistence) entry.persistence = entry.persistence.filter(row => row.revision > revision);
    entry.diskSnapshot = written;
    if (primaryCommitted) delete entry.partial;
    // A concurrently retired newer revision was not in this committed snapshot. Retire only those remaining rows.
    retireRefusedAgentChanges(projectPath, entry);
    if (!entry.persistence?.length) delete entry.fieldOwnership;
    entry.flushFailures = 0;
    flushErrorLogs.delete(entry);
    if (entry.revision === revision) {
      if (merged) {
        entry.agents = merged;
        entry.agentsById = buildAgentsById(merged);
      }
      entry.dirty = false;
    } else if (externalAgents) {
      // A newer mutation landed mid-write. Fold the external edits we just
      // merged into it and stay dirty so the barrier writes the newer state.
      entry.agents = mergeExternalAgents(baselineOf({ diskSnapshot: saved }), entry.agents, externalAgents);
      entry.agentsById = buildAgentsById(entry.agents);
    }
    if (backupFailure) throw backupFailure;
  })()
    .catch((err) => {
      if (!primaryCommitted) retireRefusedAgentChanges(projectPath, entry);
      if (shouldLogFlushError(entry, 'write')) {
        appLog('core:agent-config', 'error', 'Failed to write agents.json', {
          meta: { projectPath, error: err instanceof Error ? err.message : String(err) },
        });
      }
      // A failed deferred write must not strand an acknowledged edit in memory.
      // Never turn a failed creation/policy guard into an unscoped background
      // write. Retired entries never retry; explicit/shutdown barriers bypass delay.
      if (!creationScope && FLUSH_RETRY_CODES.has((err as NodeJS.ErrnoException | undefined)?.code ?? '')
        && configCache.get(projectPath) === entry && entry.dirty) {
        const delay = FLUSH_RETRY_DELAYS_MS[entry.flushFailures];
        entry.flushFailures = Math.min(entry.flushFailures + 1, FLUSH_RETRY_DELAYS_MS.length - 1);
        scheduleFlush(projectPath, entry, delay);
      }
      throw err;
    })
    .finally(() => {
      if (entry.pendingFlush?.promise === flushPromise) {
        entry.pendingFlush = null;
      }
    });

  const attempt = { promise: flushPromise, creation: !!creationScope,
    get refused() { return refused || (!primaryCommitted && covered.some(row => !!row.refused)); } };
  entry.pendingFlush = attempt;
  return attempt;
}

function scheduleFlush(projectPath: string, entry: CacheEntry, delay = FLUSH_DELAY_MS): void {
  if (entry.flushBarriers > 0) return;
  if (entry.flushTimer) {
    clearTimeout(entry.flushTimer);
  }
  entry.flushTimer = setTimeout(() => {
    entry.flushTimer = null;
    void flushEntry(projectPath, entry).catch((err) => {
      if (shouldLogFlushError(entry, 'debounced')) {
        appLog('core:agent-config', 'error', 'Debounced agents.json flush failed', {
          meta: { projectPath, error: err instanceof Error ? err.message : String(err) },
        });
      }
    });
  }, delay);
}

function exposeAgents(entry: CacheEntry): DurableAgentConfig[] {
  if (captureRemoteManagementAuthority() && !entry.acceptedSnapshot) {
    entry.acceptedSnapshot = new Map(cloneAgents(entry.agents).map(agent => [agent.id, agent]));
  }
  return entry.agents;
}
async function readAgents(projectPath: string, verified?: VerifiedRecords): Promise<DurableAgentConfig[]> {
  let entry = configCache.get(projectPath);
  if (!entry) {
    const identity = await projectIdentity(projectPath);
    const disk = await readAgentsFromDisk(projectPath, verified);
    const diskAgents = disk.agents;
    // A concurrent read may have populated the cache while we were awaiting.
    const existing = configCache.get(projectPath);
    if (existing) return exposeAgents(existing);

    const reassignment = reassignForeignAgentIds(projectPath, identity, diskAgents);
    const agents = reassignment?.agents ?? diskAgents;
    entry = {
      agents,
      // What is on disk, so a reassignment is a pending local change that the
      // flush persists (and merges, if needed).
      diskSnapshot: JSON.stringify(diskAgents),
      agentsById: buildAgentsById(agents),
      dirty: false,
      revision: 0,
      flushTimer: null,
      pendingFlush: null,
      flushFailures: 0,
      flushBarriers: 0,
      identity,
      ...(disk.unfiled && { unfiled: true }),
      ...(disk.uncertain && { partial: true }),
    };
    configCache.set(projectPath, entry);
    droppedBaselines.delete(projectPath);
    if (disk.uncertain) chatTipUncertainProjects.add(projectPath);
    syncAgentIdClaims(identity, agents);
    ensureConfigWatcher(projectPath);
    appLog('core:agent-config', 'info', `Cache initialized with ${agents.length} agent(s)`, {
      meta: { projectPath },
    });
    // A creation left 'creating' by an earlier run was interrupted by a quit (#2226).
    scheduleCreationRecovery(projectPath, agents);
    if (reassignment) {
      // Mark dirty before awaiting so the agents.json watcher cannot drop the
      // reassignment from the cache before it is persisted.
      entry.revision++;
      entry.dirty = true;
      invalidateColdWrites(projectPath);
      scheduleFlush(projectPath, entry);
      if (await copyIconsForReassignedAgents(reassignment.reassigned)) {
        entry.revision++;
        entry.dirty = true;
        scheduleFlush(projectPath, entry);
      }
    }
  }
  return exposeAgents(entry);
}

async function writeAgents(projectPath: string, agents: DurableAgentConfig[], deferFlush = false, accepted?: () => void, persistence?: AgentPersistenceMutation, written?: { agentId: string; fields: readonly string[] }, writePrecondition?: AgentConfigWritePrecondition): Promise<void> {
  assertHandoffControlAuthority();
  writePrecondition?.check();
  const remote = remoteManagementPrecondition();
  let entry = configCache.get(projectPath);
  let baseline = droppedBaselines.get(projectPath);
  if (!entry && !baseline) {
    // A write may arrive before any read (or after explicit cache cleanup).
    // Reuse the normal reader's missing-file and corrupt/unreadable-file rules;
    // never infer saved state from the already-mutated caller-owned list.
    const coldWrite = { projectPath, invalidated: false };
    inFlightColdWrites.add(coldWrite);
    let disk: Awaited<ReturnType<typeof readAgentsFromDisk>>;
    try {
      disk = await readAgentsFromDisk(projectPath);
    } finally {
      inFlightColdWrites.delete(coldWrite);
    }
    baseline = { diskSnapshot: JSON.stringify(disk.agents) };
    // A reader/writer may have installed an entry while disk I/O was pending.
    entry = configCache.get(projectPath);
    assertAgentMutationAuthority();
    remote?.check();
    writePrecondition?.check();
    if (
      coldWrite.invalidated
      || droppedBaselines.has(projectPath)
      || (entry && (entry.revision > 0 || entry.dirty || entry.pendingFlush !== null || JSON.stringify(entry.agents) !== baseline.diskSnapshot))
    ) {
      throw new Error('Agent configuration changed while reloading disk baseline; retry the operation');
    }
  }
  if (!entry) {
    entry = {
      agents,
      diskSnapshot: baseline!.diskSnapshot,
      agentsById: buildAgentsById(agents),
      dirty: true,
      revision: 0,
      flushTimer: null,
      pendingFlush: null,
      flushFailures: 0,
      flushBarriers: 0,
    };
    configCache.set(projectPath, entry);
  } else {
    // Log when agent count decreases — this is the signal for data loss
    const prevCount = entry.agents.length;
    if (agents.length < prevCount) {
      const newIds = new Set(agents.map((a) => a.id));
      const removed = entry.agents.filter((a) => !newIds.has(a.id));
      appLog('core:agent-config', 'warn', `Agent count decreased: ${prevCount} → ${agents.length}`, {
        meta: {
          projectPath,
          removedAgents: removed.map((a) => ({ id: a.id, name: a.name })),
          caller: new Error().stack?.split('\n').slice(1, 4).map((l) => l.trim()),
        },
      });
    }
    entry.agents = agents;
    entry.agentsById = buildAgentsById(agents);
  }
  droppedBaselines.delete(projectPath);
  if (entry.identity) syncAgentIdClaims(entry.identity, agents);
  entry.revision++;
  entry.dirty = true;
  invalidateColdWrites(projectPath);
  recordAgentFieldWriters(entry, persistence, written, remote);
  try { accepted?.(); } catch { /* telemetry-exempt: a private observer cannot reinterpret accepted native cache state. */ }
  if (!deferFlush) scheduleFlush(projectPath, entry);
  notifyAgentConfigChanged(projectPath, writePrecondition?.origin);
  // The remote tool must keep its bounded scope until its own accepted revision
  // reaches disk. Shared/unscoped flushes retain every original row precondition.
  if (remote) await flushEntry(projectPath, entry).catch((error: unknown) => { throw noteFailureStage(error, 'flush'); });
}

/** Main-only cache-acceptance fence. Origins are opaque and never persisted or sent over IPC. */
export interface AgentConfigWritePrecondition {
  prepare?(): Promise<void>;
  check(): void;
  /** Runs once the change is made and won't be rolled back. The call can still reject after this. */
  committed?(): void;
  origin?: symbol;
}
/** Called after a native acceptance or a filesystem observation; opaque origins are optional. */
export type AgentConfigChangeListener = (projectPath: string, origin?: symbol) => void;
const agentConfigChangeListeners = new Set<AgentConfigChangeListener>();

/**
 * Listen for changes to a project's agents: every in-app write, and external
 * edits seen by the agents.json watcher. Listeners run synchronously and may
 * be called for writes that changed nothing they care about. Returns an
 * unsubscribe function.
 */
export function onAgentConfigChanged(listener: AgentConfigChangeListener): () => void {
  agentConfigChangeListeners.add(listener);
  return () => { agentConfigChangeListeners.delete(listener); };
}

/**
 * Bumped on every agent config change and every cache clear, so a cache built
 * on top of this one (helper-index.ts, #2511) can tell it is out of date.
 */
let configGeneration = 0;

/** The current agent config generation (see configGeneration). */
export function agentConfigGeneration(): number {
  return configGeneration;
}

function notifyAgentConfigChanged(projectPath: string, origin?: symbol): void {
  configGeneration++;
  for (const listener of agentConfigChangeListeners) {
    try {
      if (origin === undefined) listener(projectPath);
      else listener(projectPath, origin);
    } catch (err) {
      // telemetry-exempt: logged; a listener's failure must not fail the config write
      appLog('core:agent-config', 'warn', 'Agent config change listener failed', {
        meta: { projectPath, error: err instanceof Error ? err.message : String(err) },
      });
    }
  }
}

/** Flush any pending writes for a project path immediately */
export async function flushAgentConfig(projectPath: string): Promise<void> {
  const entry = configCache.get(projectPath);
  if (entry) {
    await flushEntry(projectPath, entry);
  }
}

/**
 * Flush all pending writes across all project paths. Drains until stable: a
 * project mutated (or first cached) while earlier flushes were in flight is
 * flushed too, so callers about to exit never lose an acknowledged change.
 */
export async function flushAllAgentConfigs(): Promise<void> {
  const dirtyEntries = [...configCache.entries()].filter(([, e]) => e.dirty);
  if (dirtyEntries.length > 0) {
    appLog('core:agent-config', 'info', `Flushing ${dirtyEntries.length} dirty cache(s) on shutdown`, {
      meta: { projects: dirtyEntries.map(([p, e]) => ({ path: p, agentCount: e.agents.length })) },
    });
  }
  const failures = new Map<CacheEntry, AgentConfigFlushFailure>();
  const retries = new Map<CacheEntry, number>();
  const held = new Map<CacheEntry, string>();
  const drain = async (projectPath: string, entry: CacheEntry): Promise<AgentConfigFlushFailure | undefined> => {
    for (;;) {
      const observed: { kind: AgentConfigFlushFailureKind } = { kind: 'policy' };
      try {
        await flushEntry(projectPath, entry, (failedKind) => { observed.kind = failedKind; });
        return;
      } catch (error) {
        let kind = observed.kind;
        const used = retries.get(entry) ?? 0;
        if (kind !== 'creation' && configCache.get(projectPath) !== entry) kind = 'policy';
        // Use the same retry bound as the capped backoff, but never wait for a
        // background timer while shutdown owns the drain. Refusals do not retry.
        if (kind === 'io' && used < FLUSH_RETRY_DELAYS_MS.length) {
          retries.set(entry, used + 1);
          continue;
        }
        return { projectPath, kind, error, attempts: used + 1 };
      }
    }
  };
  try {
    for (;;) {
      const batch = [...configCache.entries()].filter(([, entry]) =>
        !failures.has(entry) && (entry.dirty || entry.pendingFlush));
      if (batch.length === 0) break;
      for (const [projectPath, entry] of batch) {
        if (!held.has(entry)) { held.set(entry, projectPath); entry.flushBarriers++; }
      }
      // A refusal in one project must not cut short another project's flush.
      const results = await Promise.allSettled(batch.map(([projectPath, entry]) => drain(projectPath, entry)));
      results.forEach((result, index) => {
        const [projectPath, entry] = batch[index];
        const failure = result.status === 'fulfilled' ? result.value
          : { projectPath, kind: 'policy' as const, error: result.reason, attempts: (retries.get(entry) ?? 0) + 1 };
        if (failure) failures.set(entry, failure);
      });
    }
    if (failures.size > 0) {
      const failed = [...failures.values()];
      appLog('core:agent-config', 'error', 'Agent config shutdown flush incomplete', {
        meta: { failures: failed.map(({ kind, attempts }) => ({ kind, attempts })) },
      });
      throw new AgentConfigFlushError(failed);
    }
  } finally {
    for (const [entry, projectPath] of held) {
      entry.flushBarriers--;
      // A caller may recover from the barrier error without exiting. Resume
      // ordinary I/O backoff only after EVERY project has finished its drain.
      if (entry.flushBarriers === 0 && entry.dirty && !entry.pendingFlush
        && configCache.get(projectPath) === entry && failures.get(entry)?.kind === 'io') {
        scheduleFlush(projectPath, entry, FLUSH_RETRY_DELAYS_MS[entry.flushFailures]);
      }
    }
  }
}

/** Drop one project's cache entry and its pending flush timer. Its watcher stays open. */
function dropCacheEntry(projectPath: string, entry: CacheEntry): void {
  invalidateColdWrites(projectPath);
  if (!entry.dirty && !entry.pendingFlush) {
    droppedBaselines.delete(projectPath);
    droppedBaselines.set(projectPath, { diskSnapshot: entry.diskSnapshot });
    if (droppedBaselines.size > MAX_DROPPED_BASELINES) {
      droppedBaselines.delete(droppedBaselines.keys().next().value!);
    }
  }
  configGeneration++;
  if (entry.flushTimer) {
    clearTimeout(entry.flushTimer);
    entry.flushTimer = null;
  }
  configCache.delete(projectPath);
}

/**
 * Clear the in-memory cache (cancels pending timers without flushing) and close
 * the agents.json watchers. Useful for tests. The watcher's own events use
 * dropCacheEntry instead, so the watcher stays open (#2729).
 */
export function clearAgentConfigCache(projectPath?: string): void {
  invalidateColdWrites(projectPath);
  configGeneration++;
  const entries = projectPath ? [configCache.get(projectPath)].filter((entry): entry is CacheEntry => !!entry) : configCache.values();
  for (const entry of entries) {
    if (entry.flushTimer) {
      clearTimeout(entry.flushTimer);
      entry.flushTimer = null;
    }
  }
  if (projectPath) {
    droppedBaselines.delete(projectPath);
    loggedWatchFailures.delete(projectPath);
    configCache.delete(projectPath);
    const watched = configWatchers.get(projectPath);
    if (watched) closeConfigWatch(projectPath, watched);
  } else {
    droppedBaselines.clear();
    loggedWatchFailures.clear();
    configCache.clear();
    agentIdOwners.clear();
    creationRecoveries.clear();
    for (const [watchedProjectPath, watched] of configWatchers) {
      closeConfigWatch(watchedProjectPath, watched);
    }
  }
}

const projectInitializations = new Map<string, Promise<void>>();

/**
 * Healthy-record migrations belong to initialization, never to a passive read.
 * `turn` holds the work back; waiters are told to wait from the start.
 */
export function initializeDurableProject(projectPath: string, turn?: Promise<void>): Promise<void> {
  const existing = projectInitializations.get(projectPath);
  if (existing) return existing;
  const initialize = (async () => {
    if (turn) await turn;
    const pending = configCache.get(projectPath);
    // An already active project's local edits are authoritative until flush.
    // Initialization must not turn a passive waiter into a persistence barrier.
    if (pending?.dirty || pending?.pendingFlush) return;
    let verified: VerifiedRecords | undefined;
    if (!pending?.dirty && !pending?.pendingFlush) {
      const signature = await agentsFileSignature(projectPath);
      let raw: string;
      try { raw = await fsp.readFile(agentsConfigPath(projectPath), 'utf-8'); }
      catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
        try { await fsp.readFile(agentsBackupPath(projectPath), 'utf-8'); }
        catch (backupErr) { if ((backupErr as NodeJS.ErrnoException)?.code === 'ENOENT') return; throw backupErr; }
        throw new Error('Cannot verify the saved execution policy. Restore saved backup in agent Settings.');
      }
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed) || !parsed.every(isAgentRecord)) throw new Error('Cannot verify saved agent settings for initialization.');
      const policies = new Map<string, string>();
      for (const agent of parsed) {
        validateStoredExecutionPolicy(agent);
        const policy = JSON.stringify([agent.sandbox, agent.approvalPolicy, agent.access, agent.freeAgentMode]);
        if (policies.has(agent.id) && policies.get(agent.id) !== policy) throw new Error('Duplicate agent records disagree about access. Repair .clubhouse/agents.json before starting an agent.');
        policies.set(agent.id, policy);
      }
      if (signature && signature !== 'missing') verified = { agents: parsed, signature };
    }
    await readAgents(projectPath, verified);
    await creationRecoveries.get(projectPath);
    await flushAgentConfig(projectPath);
  })();
  projectInitializations.set(projectPath, initialize);
  void initialize.finally(() => { if (projectInitializations.get(projectPath) === initialize) projectInitializations.delete(projectPath); }).catch(() => {});
  return initialize;
}

/** How long the start-up pass waits on one project before it starts the next. */
const SLOW_PROJECT_MS = 2_000;

async function settledOrSlow(done: Promise<void>, projectPath: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([done, new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      appLog('core:agent-config', 'warn', 'A project is slow to initialize; starting the next one', { meta: { projectPath } });
      resolve();
    }, SLOW_PROJECT_MS);
  })]);
  clearTimeout(timer);
}

/**
 * App/project initialization stays available when one project's storage needs deliberate recovery.
 *
 * The window doesn't wait for this (#4460), so every project is registered
 * here at once: a read or a creation for one still waiting its turn waits too.
 * Turns keep the list order, which decides who keeps an agent ID that two
 * projects share. A slow project gives up its place and finishes on its own.
 */
export async function initializeDurableProjects(projects: readonly { path: string }[]): Promise<void> {
  let turn: Promise<void> | undefined;
  await Promise.all(projects.map((project) => {
    const done = initializeDurableProject(project.path, turn).catch((err: unknown) => {
      appLog('core:agent-config', 'warn', 'Agent settings need verification before initialization; showing available records without recovery', {
        meta: { projectPath: project.path, error: err instanceof Error ? err.message : String(err) },
      });
    });
    turn = (turn ?? Promise.resolve()).then(() => settledOrSlow(done, project.path));
    return done;
  }));
}

export async function listDurable(projectPath: string): Promise<DurableAgentConfig[]> {
  await projectInitializations.get(projectPath)?.catch(() => {});
  // Lists feed renderer, Annex and lifecycle discovery. Never recover or
  // rewrite storage before the launch path can verify its saved policy.
  const agents = [...await peekDurableConfigs(projectPath)];
  ensureConfigWatcher(projectPath); // Watching for changes is read-only; loading/repair is not.
  return agents;
}

/** listDurable, also saying whether an agent it doesn't list is really gone (#4350). */
export async function listDurableChecked(projectPath: string): Promise<{ agents: readonly DurableAgentConfig[]; source: DurableSource }> {
  await projectInitializations.get(projectPath)?.catch(() => {});
  const { agents, source } = await inspectDurableConfigs(projectPath);
  if (source === 'uncertain') chatTipUncertainProjects.add(projectPath);
  ensureConfigWatcher(projectPath);
  return { agents: [...agents], source };
}

/**
 * Passive recovery status: report an unverifiable primary, or a backup with
 * more records. Never load, repair or write. An unusable backup is not offered.
 */
export async function getBackupInfo(projectPath: string): Promise<{ backupAgents: DurableAgentConfig[]; currentCount: number; recoveryRequired?: boolean } | null> {
  // Records initialization is about to normalize aren't a reason to offer recovery (#4460).
  await projectInitializations.get(projectPath)?.catch(() => {});
  const cached = configCache.get(projectPath);
  if (cached?.dirty || cached?.pendingFlush) return null;
  const readSavedAgents = (file: string, label: 'saved' | 'backup') => readStateFile(file, {
    read: readTextFile,
    parse: (raw): DurableAgentConfig[] => {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed) || !parsed.every(isAgentRecord)) throw new Error(`Invalid ${label} agent records`);
      for (const agent of parsed) validateStoredExecutionPolicy(agent);
      if (new Set(parsed.map((a) => a.id)).size !== parsed.length) throw new Error(`Duplicate ${label} agent records`);
      return parsed;
    },
  });
  // Inspect both independently: even a healthy primary may have fewer records.
  const primary = await readSavedAgents(agentsConfigPath(projectPath), 'saved');
  const backup = await readSavedAgents(agentsBackupPath(projectPath), 'backup');
  const current = primary.state === 'good' ? primary.value : undefined;
  const primaryMissing = primary.state === 'missing';
  const backupAgents = backup.state === 'good' ? backup.value : [];
  const backupMissing = backup.state === 'missing';
  if (!current && !(primaryMissing && backupMissing)) return { backupAgents, currentCount: 0, recoveryRequired: true };
  if (current && backupAgents.length > current.length) return { backupAgents, currentCount: current.length };
  return null;
}

/**
 * Explicit user recovery: replace an unverifiable primary from a validated
 * backup, or merge missing backup records into a healthy primary. Keep .bak.
 */
export async function restoreFromBackup(projectPath: string): Promise<{ restoredCount: number; agents: DurableAgentConfig[] }> {
  const cached = configCache.get(projectPath);
  if (cached?.dirty || cached?.pendingFlush) throw new Error('Agent settings have unsaved changes. Wait for them to save before restoring the backup.');
  const info = await getBackupInfo(projectPath);
  if (info?.recoveryRequired) {
    if (!info.backupAgents.length) throw new Error('No valid backup is available. Repair .clubhouse/agents.json before starting an agent.');
    // This is the explicit, user-confirmed recovery action. Keep the backup
    // intact; passive reads and lifecycle writes never take this path.
    await writeAgentsToDiskSkippingBackup(projectPath, info.backupAgents);
    clearAgentConfigCache(projectPath);
    await initializeDurableProject(projectPath);
    notifyAgentConfigChanged(projectPath);
    return { restoredCount: info.backupAgents.length, agents: [...await peekDurableConfigs(projectPath)] };
  }
  const backupPath = agentsBackupPath(projectPath);
  if (!(await pathExists(backupPath))) {
    return { restoredCount: 0, agents: [...await peekDurableConfigs(projectPath)] };
  }

  const backup = await readStateFile<unknown>(backupPath, { read: readTextFile, parse: raw => JSON.parse(raw) });
  if (backup.state !== 'good') throw backup.error;
  const parsed = backup.value;
  const backupAgents = Array.isArray(parsed) ? parsed.filter(isAgentRecord) : [];
  if (backupAgents.length === 0) {
    return { restoredCount: 0, agents: await readAgents(projectPath) };
  }

  const currentAgents = await readAgents(projectPath);
  const currentIds = new Set(currentAgents.map((a) => a.id));

  // Merge: add agents from backup that are missing from current
  const missing = backupAgents.filter((a) => !currentIds.has(a.id));
  if (missing.length === 0) {
    return { restoredCount: 0, agents: currentAgents };
  }

  // A backup can predate an ID reassignment (or hold another project's ID).
  const entryIdentity = configCache.get(projectPath)?.identity ?? await projectIdentity(projectPath);
  const reassignment = reassignForeignAgentIds(projectPath, entryIdentity, missing);
  if (reassignment) await copyIconsForReassignedAgents(reassignment.reassigned);
  const merged = [...currentAgents, ...(reassignment?.agents ?? missing)];
  await writeAgents(projectPath, merged);
  // Flush immediately — don't risk losing the restore
  const entry = configCache.get(projectPath);
  if (entry) await flushEntry(projectPath, entry);

  appLog('core:agent-config', 'info', `Restored ${missing.length} agent(s) from backup`, {
    meta: { projectPath, restoredIds: merged.slice(currentAgents.length).map((a) => a.id) },
  });

  return { restoredCount: missing.length, agents: merged };
}

export async function getDurableConfig(projectPath: string, agentId: string, options?: { forLaunch: boolean }): Promise<DurableAgentConfig | null> {
  if (!options?.forLaunch) {
    const cached = configCache.get(projectPath);
    return cached ? cached.agentsById.get(agentId) ?? null : (await peekDurableConfigs(projectPath)).find((agent) => agent.id === agentId) ?? null;
  }
  try {
    const pending = configCache.get(projectPath);
    if (pending?.dirty || pending?.pendingFlush) {
      const agent = pending.agentsById.get(agentId) ?? null;
      if (agent) validateStoredExecutionPolicy(agent);
      return agent;
    }
    // Strict policy verification reads only the primary; never use passive fallback.
    const primary = await readStateFile<unknown>(agentsConfigPath(projectPath), { read: readTextFile, parse: raw => JSON.parse(raw) });
    if (primary.state !== 'good') throw primary.error;
    const parsed = primary.value;
    if (!Array.isArray(parsed) || !parsed.every(isAgentRecord)) throw new Error('Cannot read the saved agent records for launch');
    const matches = parsed.filter((record): record is DurableAgentConfig => isAgentRecord(record) && record.id === agentId);
    if (matches.length === 0) return null;
    if (matches.length !== 1) throw new Error('Cannot identify one saved agent record for launch');
    const verified = matches[0];
    validateStoredExecutionPolicy(verified);
    const cached = pending?.agentsById.get(agentId);
    if (cached && (cached.sandbox !== verified.sandbox || cached.approvalPolicy !== verified.approvalPolicy)) {
      throw new Error('Saved execution settings changed while preparing the launch. Reload the agent before starting it.');
    }
    return verified;
  } catch (err) {
    const detail = err instanceof SyntaxError ? 'The saved agent file is not valid JSON.' : err instanceof Error ? err.message : String(err);
    throw new Error(`Cannot verify the saved execution policy. Open this agent’s Settings and choose Restore saved backup, or repair .clubhouse/agents.json before starting it. ${detail}`);
  }
}

/** A detached, already-loaded snapshot for synchronous lifecycle effect fences. Never loads or writes. */
export function peekCachedDurableConfig(projectPath: string, agentId: string): Readonly<DurableAgentConfig> | null {
  const agent = configCache.get(projectPath)?.agentsById.get(agentId);
  return agent ? structuredClone(agent) : null;
}

/** L-only read ceiling, matching delete-patch-plan's cumulative 5,000-row inventory bound. Not a creation limit. */
export const CACHED_DURABLE_CONFIGS_MAX_AGENTS = 5_000;
export const CACHED_DURABLE_CONFIGS_MAX_BYTES = 4 * 1024 * 1024;
export type CachedDurableConfigsSnapshot = { state: 'unloaded'; current(): boolean }
  | { state: 'too_large' }
  | { state: 'loaded'; agents: readonly DurableAgentConfig[]; current(): boolean; sameEntry(): boolean };
function cachedInventoryFingerprint(entry: CacheEntry): string | null {
  if (entry.agents.length > CACHED_DURABLE_CONFIGS_MAX_AGENTS) return null;
  const bytes = JSON.stringify(entry.agents);
  if (Buffer.byteLength(bytes) > CACHED_DURABLE_CONFIGS_MAX_BYTES) return null;
  return createHash('sha256').update(bytes).digest('hex');
}
function cachedInventoryCurrent(projectPath: string, entry: CacheEntry | undefined, revision: number | undefined, generation: number, fingerprint?: string): () => boolean {
  let retired = false;
  return () => {
    if (retired) return false;
    const actual = configCache.get(projectPath);
    if (actual !== entry || configGeneration !== generation || actual && (actual.revision !== revision || cachedInventoryFingerprint(actual) !== fingerprint)) retired = true;
    return !retired;
  };
}
/** Main-private peek of one already-admitted registered projectPath. Never loads, recovers, watches, flushes or writes. */
export function peekCachedDurableConfigs(projectPath: string): CachedDurableConfigsSnapshot {
  if (typeof projectPath !== 'string' || !path.isAbsolute(projectPath) || projectPath.length > 4096 || projectPath.includes('\0')) throw new Error('Invalid registered cache scope');
  const entry = configCache.get(projectPath), generation = configGeneration;
  if (!entry) return { state: 'unloaded', current: cachedInventoryCurrent(projectPath, undefined, undefined, generation) };
  // Count and byte admission precede the detached deep copy. Refusal never returns partial rows.
  const fingerprint = cachedInventoryFingerprint(entry);
  if (fingerprint === null) return { state: 'too_large' };
  const identity = entry.identity;
  let entryRetired = false;
  const sameEntry = () => {
    if (entryRetired) return false;
    const actual = configCache.get(projectPath);
    if (!identity || actual !== entry || actual.identity !== identity) entryRetired = true;
    return !entryRetired;
  };
  return { state: 'loaded', agents: structuredClone(entry.agents), current: cachedInventoryCurrent(projectPath, entry, entry.revision, generation, fingerprint), sameEntry };
}

/**
 * Main-private L reservation/commit adapter. Never loads, adopts an existing flush or changes ordinary writer behavior.
 * Called only after retained-artifact admission; the returned writer still requires an observed, reviewed transition.
 */
export function commitPatchMembership(projectPath: string, originalRows: readonly DurableAgentConfig[], originalCurrent: () => void) {
  const entry = configCache.get(projectPath);
  if (!entry || !entry.identity || entry.dirty || entry.pendingFlush || entry.flushTimer || entry.flushBarriers
    || originalRows.length > CACHED_DURABLE_CONFIGS_MAX_AGENTS) throw new Error('patch_membership_pristine_cache_required');
  let expected = JSON.stringify(originalRows), revision = entry.revision, closed = false, retired = false, targetHeld = false, timeoutExpired = false;
  if (Buffer.byteLength(expected) > CACHED_DURABLE_CONFIGS_MAX_BYTES || JSON.stringify(entry.agents) !== expected) throw new Error('patch_membership_pristine_cache_required');
  let expectedAgents = entry.agents, originalRowsByPosition = [...entry.agents];
  const sameRows = () => entry.agents === expectedAgents && entry.agents.length === originalRowsByPosition.length
    && entry.agentsById.size === originalRowsByPosition.length && entry.agents.every((row, index) => row === originalRowsByPosition[index] && entry.agentsById.get(row.id) === row);
  if (!sameRows()) throw new Error('patch_membership_pristine_cache_required');
  const identity = entry.identity;
  let releaseWaiters!: () => void;
  // Existing watcher/flush behavior recognizes this as an in-flight owned write. Ordinary mutations remain visible
  // in entry.revision/dirty and are never overwritten; ordinary barriers join until this bounded reservation ends.
  const pending = { promise: new Promise<void>(resolve => { releaseWaiters = resolve; }), creation: false };
  entry.pendingFlush = pending; entry.flushBarriers++;
  const current = () => {
    if (closed || retired || configCache.get(projectPath) !== entry || entry.identity !== identity || entry.revision !== revision
      || entry.dirty || entry.pendingFlush !== pending || !sameRows() || JSON.stringify(entry.agents) !== expected) {
      retired = true; throw new Error('patch_membership_original_cache_changed');
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const release = () => {
    if (closed) return; closed = true; clearTimeout(timer);
    if (entry.pendingFlush === pending) entry.pendingFlush = null;
    entry.flushBarriers--; releaseWaiters();
    if (configCache.get(projectPath) === entry && entry.dirty && !entry.pendingFlush) scheduleFlush(projectPath, entry);
  };
  try {
    const writer = capturePatchMembershipStorage(projectPath, originalRows, originalCurrent, { current, release,
      accept(next) {
        current();
        const accepted = cloneAgents([...next]);
        expected = JSON.stringify(accepted);
        entry.agents = accepted; entry.agentsById = buildAgentsById(accepted);
        expectedAgents = accepted; originalRowsByPosition = [...accepted];
        entry.diskSnapshot = expected;
        entry.revision++; revision = entry.revision; entry.dirty = false; entry.flushFailures = 0;
        syncAgentIdClaims(identity, accepted);
        notifyAgentConfigChanged(projectPath);
        current(); // A synchronous ordinary listener may itself change the cache; never adopt that newer revision.
      },
    });
    // Fixed expiry blocks a later admission. Only an already admitted target
    // may finish with these original witnesses; its finally releases waiters.
    timer = setTimeout(() => { timeoutExpired = true; if (!targetHeld) writer.dispose(); }, 5 * 60_000); timer.unref?.();
    return { ...writer,
      holdTarget() {
        writer.current(); if (targetHeld || timeoutExpired) throw new Error('patch_membership_target_admission_expired'); targetHeld = true;
        let held = true;
        return () => { if (!held) return; held = false; targetHeld = false; if (timeoutExpired) writer.dispose(); };
      },
    };
  } catch (error) { release(); throw error; }
}

export interface AgentConnectionCacheDisplay {
  scope: 'host-session-cache';
  availability: 'loaded' | 'not-loaded' | 'not-in-loaded-index' | 'namespace-unconfirmed' | 'invalid' | 'changed';
  /** When the cache was inspected, not a load/spawn/disk verification time. */
  observedAt: number;
  fields?: ReturnType<typeof projectLoadedConnectionEndpointFieldsForDisplay>;
}
// Receipt tokens have no backreferences. Weak keys do not make a retired cache
// or raw agent record live merely because a selected display receipt survives.
const connectionDisplayCacheTokens = new WeakMap<CacheEntry, object>();
const connectionDisplayAgentTokens = new WeakMap<DurableAgentConfig, object>();
function connectionDisplayToken<T extends object>(tokens: WeakMap<T, object>, key: T): object {
  let token = tokens.get(key);
  if (!token) { token = {}; tokens.set(key, token); }
  return token;
}
function connectionDisplayFieldsSignature(fields: ReturnType<typeof projectLoadedConnectionEndpointFieldsForDisplay>): string {
  // Only the already bounded selected projection, never the raw config.
  return JSON.stringify(fields, (key, value) => key === 'inputs' ? undefined : value);
}
/** Separate factory retains primitives/tokens, not old CacheEntry/agent objects. */
function connectionCacheDisplayReceipt(projectPath: string, agentId: string, cacheToken: object, agentToken: object, namespace: string, signature: string): DisplayReceipt {
  return { current: () => {
    try {
      const entry = configCache.get(projectPath);
      if (!entry || connectionDisplayCacheTokens.get(entry) !== cacheToken || entry.identity !== namespace || agentIdOwners.get(agentId) !== namespace) return false;
      const agent = entry.agentsById.get(agentId);
      return !!agent && connectionDisplayAgentTokens.get(agent) === agentToken
        && connectionDisplayFieldsSignature(projectLoadedConnectionEndpointFieldsForDisplay(agentId, agent)) === signature;
    } catch { return false; }
  } };
}
/**
 * Selected relationship metadata from an ALREADY LOADED owner cache only.
 * No load/clone/disk/watcher/claim/provider/default/grant/flush calls. Caller
 * separately admits the exact related project and retains source/target/role/
 * run/auth/pin receipts. Namespace association here is host-memory evidence,
 * never authoritative registration, actual runtime or effective permission.
 * Optional expectedProjectNamespace comes only from an admitted held primary
 * root. Equality checks observed dev/ino tuples, not historical ABA. Caller
 * retains that primary receipt through final assembly; this getter adds no IO.
 */
export function readAgentConnectionCacheForDisplay(projectPath: string, agentId: string, options: { receipts: DisplayReceipt[]; expectedProjectNamespace?: string }): AgentConnectionCacheDisplay {
  const observedAt = Date.now();
  const unavailable = (availability: AgentConnectionCacheDisplay['availability']): AgentConnectionCacheDisplay => ({ scope: 'host-session-cache', availability, observedAt });
  if (typeof projectPath !== 'string' || !projectPath || projectPath.length > 4096 || !path.isAbsolute(projectPath) || projectPath.includes('\0')
    || typeof agentId !== 'string' || !agentId.trim() || agentId.length > 200 || hasAsciiControl(agentId) || !Array.isArray(options?.receipts)) return unavailable('invalid');
  // Private admission input from the held primary root, never a route value.
  // Equality joins observed namespace tuples only, not runtime/authority/ABA.
  const expectedNamespace = options.expectedProjectNamespace;
  if (expectedNamespace !== undefined && (typeof expectedNamespace !== 'string' || !expectedNamespace || expectedNamespace.length > 8192 || expectedNamespace.includes('\0'))) return unavailable('invalid');
  const entry = configCache.get(projectPath);
  if (!entry) return unavailable('not-loaded');
  const agent = entry.agentsById.get(agentId);
  if (!agent) return unavailable('not-in-loaded-index');
  const namespace = entry.identity;
  if (typeof namespace !== 'string' || !namespace || namespace.length > 8192 || agentIdOwners.get(agentId) !== namespace
    || expectedNamespace !== undefined && expectedNamespace !== namespace) return unavailable('namespace-unconfirmed');
  try {
    const fields = projectLoadedConnectionEndpointFieldsForDisplay(agentId, agent);
    if (fields.state !== 'ok') return unavailable('invalid');
    const receipt = connectionCacheDisplayReceipt(projectPath, agentId, connectionDisplayToken(connectionDisplayCacheTokens, entry), connectionDisplayToken(connectionDisplayAgentTokens, agent), namespace, connectionDisplayFieldsSignature(fields));
    options.receipts.push(receipt);
    if (!receipt.current()) return unavailable('changed');
    return { scope: 'host-session-cache', availability: 'loaded', observedAt, fields };
  } catch { return unavailable('invalid'); }
}

export interface DurableRegistrationLease {
  isCurrent(): boolean;
  close(): Promise<void>;
}

/** A registration lease with fresh, synchronous primary reads at effect boundaries; never loads the mutable cache. */
export async function readDurableRegistrationLease(
  projectPath: string, agentId: string, createdAt: string,
  /** Optional main-owned policy identity, checked in both primary bytes and pending local records. */
  matches?: (agent: Readonly<DurableAgentConfig>) => boolean,
): Promise<DurableRegistrationLease | null> {
  const file = agentsConfigPath(projectPath);
  let handle: fsp.FileHandle | undefined;
  const anchorPaths = [projectPath, clubhouseDir(projectPath)];
  let anchors: fs.BigIntStats[];
  const refused = (reason: string) => {
    appLog('core:agent-config', 'warn', 'Cannot verify durable registration for an effect', {
      meta: { projectPath, agentId, reason },
    });
  };
  const readFailure = (error: unknown): boolean => {
    if (error instanceof SyntaxError) { refused('invalid_primary_json'); return true; }
    if (error instanceof Error && 'code' in error && typeof error.code === 'string'
      && ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EIO', 'ELOOP', 'EMFILE', 'ENFILE',
        'EBUSY', 'ESTALE', 'EBADF', 'ENODEV', 'ENXIO', 'ETIMEDOUT', 'EAGAIN', 'EINVAL',
        'ENOTSUP', 'EISDIR', 'ENOMEM', 'ERR_FS_FILE_TOO_LARGE'].includes(error.code)) {
      refused(error.code); return true;
    }
    return false;
  };
  const sameFile = (a: fs.BigIntStats, b: fs.BigIntStats) => b.isFile()
    && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mode === b.mode
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
  const directoriesMatch = () => anchorPaths.every((member, index) => {
    const current = fs.statSync(member, { bigint: true });
    return current.isDirectory() && anchors[index].dev === current.dev && anchors[index].ino === current.ino;
  });
  const registrationMatches = (bytes: Buffer) => {
    const parsed: unknown = JSON.parse(bytes.toString('utf8'));
    if (!Array.isArray(parsed) || !parsed.every(isAgentRecord)
      || parsed.some((agent) => typeof agent.name !== 'string' || !agent.name
        || typeof agent.createdAt !== 'string' || !agent.createdAt
        || agent.worktreePath !== undefined && typeof agent.worktreePath !== 'string')
      || validateAgentConfigs(parsed).some((issue) => issue.severity === 'error')
      || normalizeHelperFields(parsed.map((agent) => ({ ...agent }))) > 0) {
      refused('invalid_primary_records'); return false;
    }
    const agent = parsed.find((record) => record.id === agentId);
    return !!agent && !isDisposedAgent(agent) && agent.createdAt === createdAt && matches?.(agent) !== false;
  };
  try {
    anchors = await Promise.all(anchorPaths.map((member) => fsp.stat(member, { bigint: true })));
    if (anchors.some((anchor) => !anchor.isDirectory())) { refused('registration_directory_missing'); return null; }
    handle = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const snapshot = await handle.stat({ bigint: true });
    if (!snapshot.isFile()) { refused('primary_not_file'); return null; }
    const bytes = await handle.readFile();
    // An unrelated local save may atomically replace the primary during these
    // awaits. The old inode's ctime/path identity then changes even though this
    // registration survives. This read is only preliminary: isCurrent below
    // opens the CURRENT primary and checks its bytes, stable metadata, directory
    // anchors and local cache synchronously before granting any lease.
    if (!directoriesMatch() || !registrationMatches(bytes)) {
      refused('registration_changed_while_reading'); return null;
    }
  } catch (error) {
    if (!readFailure(error)) throw error;
    return null;
  } finally {
    await handle?.close();
  }

  let active = true;
  let valid = true;
  // Local mutations can revoke registration before their deferred flush.
  // A cache miss grants nothing: the effect must still verify the current primary bytes.
  const cacheMatches = () => {
    const entry = configCache.get(projectPath);
    const current = entry?.agentsById.get(agentId);
    return !entry || !!current && !isDisposedAgent(current) && current.createdAt === createdAt && matches?.(current) !== false;
  };
  const isCurrent = () => {
    if (!active || !valid) return false;
    // Native libuv renames can finish between synchronous syscalls too. If one
    // replaced this inode, open the current primary once more and prove a fresh
    // stable snapshot. Never retry a registration/cache/directory refusal, and
    // never grant authority from the abandoned descriptor's bytes.
    for (let attempt = 0; attempt < 2; attempt++) {
      let fd: number | undefined;
      try {
        if (!cacheMatches()) { refused('local_registration_changed'); valid = false; return false; }
        if (!directoriesMatch()) { refused('registration_directory_changed'); valid = false; return false; }
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
        const snapshot = fs.fstatSync(fd, { bigint: true });
        if (!snapshot.isFile()) { refused('primary_not_file'); valid = false; return false; }
        const bytes = fs.readFileSync(fd);
        const descriptorStable = sameFile(snapshot, fs.fstatSync(fd, { bigint: true }));
        const primaryStable = sameFile(snapshot, fs.statSync(file, { bigint: true }));
        if (!descriptorStable || !primaryStable) {
          if (attempt === 0) continue;
          refused('primary_changed_during_registration_check');
          valid = false; return false;
        }
        valid = directoriesMatch() && registrationMatches(bytes);
        return valid;
      } catch (error) {
        if (!readFailure(error)) throw error;
        valid = false; return false;
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    }
    valid = false;
    return false;
  };
  if (!isCurrent()) return null;
  const unsubscribe = onAgentConfigChanged((changed) => {
    if (changed === projectPath && !cacheMatches()) valid = false;
  });
  return {
    isCurrent,
    async close() {
      if (!active) return;
      active = false;
      unsubscribe();
    },
  };
}

/**
 * A project's agents, for passive reads that must change nothing (#2653, #3686).
 * getDurableConfig and listDurable use this snapshot. Mutable loading is reserved
 * for verified lifecycle or explicit mutation paths. This returns loaded records,
 * or parses the primary (then backup) and keeps nothing; no recovery or writes.
 */
export async function peekDurableConfigs(projectPath: string): Promise<readonly DurableAgentConfig[]> {
  const entry = configCache.get(projectPath);
  if (entry) return entry.agents;
  const { primary, backup } = await readStateFileWithBackup<{ agents: DurableAgentConfig[]; droppedInvalid: boolean }>(agentsConfigPath(projectPath), {
    backupPath: agentsBackupPath(projectPath),
    primary: {
      read: async file => {
        const raw = await readConfigFileIfPresent(file);
        if (raw === null) throw Object.assign(new Error('Agent config file is missing'), { code: 'ENOENT' });
        return raw;
      },
      parse: raw => {
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) throw new Error('Invalid agent records');
        const valid = parsed.filter(isAgentRecord);
        if (!valid.length && parsed.length) throw new Error('No valid agent records');
        return { agents: valid, droppedInvalid: valid.length !== parsed.length };
      },
    },
  });
  for (const result of [primary, backup]) {
    if (!result) continue;
    if (result.state === 'good') {
      if (result.value.droppedInvalid || result === backup) chatTipUncertainProjects.add(projectPath);
      return result.value.agents;
    }
    if (result.state !== 'missing') chatTipUncertainProjects.add(projectPath);
  }
  return [];
}

/**
 * peekDurableConfigs, also saying whether the agents could be read, for a
 * change that must not act on a project it can't see (D99). Not readable: the
 * project folder is missing or can't be read (an unmounted drive), or
 * agents.json or its backup is there but can't be read or doesn't parse into
 * agents. A readable folder with neither file has no agents. Strict reads bypass
 * the cache and refuse invalid primary rows rather than filtering or recovering
 * them. Changes nothing.
 */
export async function peekDurableConfigsChecked(
  projectPath: string, options: { strict?: boolean } = {},
): Promise<{ agents: readonly DurableAgentConfig[]; readable: boolean }> {
  const { agents, readable } = await inspectDurableConfigs(projectPath, options);
  return { agents, readable };
}

/** Whether any loaded project's agents include this id. Synchronous: reads only what is loaded. */
export function isLoadedDurableAgentId(agentId: string): boolean {
  for (const entry of configCache.values()) {
    if (entry.agents.some((agent) => agent.id === agentId)) return true;
  }
  return false;
}

/**
 * peekDurableConfigsChecked for a caller that must see every agent: complete only
 * when the agents came from a cache loaded without dropping rows (or flushed since), a fully valid primary, or a readable folder
 * with no agents file. A primary with rows it dropped, or a fallback to the backup,
 * isn't complete. Changes nothing.
 */
export async function peekDurableConfigsComplete(projectPath: string): Promise<{ agents: readonly DurableAgentConfig[]; complete: boolean }> {
  // A cache loaded from a read that dropped rows lists only what survived, until a flush commits it.
  const cached = configCache.get(projectPath);
  if (cached?.partial) return { agents: cached.agents, complete: false };
  const { agents, readable, source } = await inspectDurableConfigs(projectPath);
  return { agents, complete: readable && (source === 'primary' || source === 'cache' || source === 'none') };
}

/**
 * Where a checked read's agents came from. 'cache' and 'primary' are complete:
 * an agent they don't list is gone. 'none' is a readable folder with no agents
 * file. 'uncertain' covers everything else, such as an unreadable folder, the
 * backup, or a primary with rows that can't be used.
 */
export type DurableSource = 'cache' | 'primary' | 'none' | 'uncertain';

async function inspectDurableConfigs(
  projectPath: string, options: { strict?: boolean } = {},
): Promise<{ agents: readonly DurableAgentConfig[]; readable: boolean; source: DurableSource }> {
  const entry = configCache.get(projectPath);
  if (entry && !options.strict) {
    return { agents: entry.agents, readable: true, source: entry.unfiled && entry.revision === 0 ? 'none' : 'cache' };
  }
  try {
    if (!(await fsp.stat(projectPath)).isDirectory()) return { agents: [], readable: false, source: 'uncertain' };
  } catch {
    // telemetry-exempt: the caller is told the project couldn't be read
    return { agents: [], readable: false, source: 'uncertain' };
  }
  let present = false;
  const primary = agentsConfigPath(projectPath);
  for (const file of [primary, agentsBackupPath(projectPath)]) {
    let raw: string;
    try {
      raw = await fsp.readFile(file, 'utf-8');
    } catch (err) {
      // telemetry-exempt: no file is no agents; any other error means it couldn't be read, which the caller is told
      const missing = options.strict ? (err as NodeJS.ErrnoException)?.code === 'ENOENT' : isMissingFileError(err);
      if (!missing) {
        if (options.strict) return { agents: [], readable: false, source: 'uncertain' };
        present = true;
      }
      continue;
    }
    present = true;
    if (options.strict && file !== primary) return { agents: [], readable: false, source: 'uncertain' };
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        if (options.strict) return { agents: [], readable: false, source: 'uncertain' };
        continue;
      }
      const valid = parsed.filter(isAgentRecord);
      if (options.strict && (valid.length !== parsed.length
        || valid.some((agent) => typeof agent.name !== 'string')
        || validateAgentConfigs(valid).some((issue) => issue.severity === 'error')
        || normalizeHelperFields(valid.map((agent) => ({ ...agent }))) > 0)) {
        return { agents: [], readable: false, source: 'uncertain' };
      }
      if (valid.length > 0 || parsed.length === 0) {
        return { agents: valid, readable: true, source: file === primary && valid.length === parsed.length ? 'primary' : 'uncertain' };
      }
    } catch {
      // telemetry-exempt: a file that doesn't parse; the caller is told it couldn't be read
      if (options.strict) return { agents: [], readable: false, source: 'uncertain' };
    }
  }
  return { agents: [], readable: !present, source: present ? 'uncertain' : 'none' };
}

/** What the catalog said about a saved context choice, checked before an update touches the agent. */
interface ContextWindowPreflight {
  /** The project's CLI, for an agent with none of its own. */
  projectCli?: string;
  /** A kept choice the update's model doesn't offer. */
  refused?: { value: string; message: string };
}

/**
 * Checks a context choice against the CLI and model the update ends with
 * (#2660). A catalog read can take seconds, so this runs before the update's
 * read-change-write and changes nothing: a refused choice leaves the whole
 * update unapplied. A new choice must be on offer. A new model keeps a choice
 * only while it's still offered; one it can't check stays, and launch decides.
 */
async function preflightContextWindow(projectPath: string, agentId: string, updates: DurableConfigUpdates): Promise<ContextWindowPreflight> {
  const agent = (await readAgentsEntry(projectPath)).agentsById.get(agentId);
  if (!agent) return {};
  const projectCli = updates.orchestrator !== undefined && !agent.orchestrator
    ? await resolveOrchestrator(projectPath).then((p) => p.id).catch((): undefined => undefined)
    : undefined;
  const cliChanged = updates.orchestrator !== undefined && updates.orchestrator !== (agent.orchestrator || projectCli);
  const named = updates.model && updates.model !== 'default' ? updates.model : undefined;
  const model = updates.model !== undefined ? named : cliChanged ? undefined : agent.model;
  const preflight: ContextWindowPreflight = { projectCli };
  const cli = updates.orchestrator ?? agent.orchestrator;
  if (updates.contextWindow) {
    const check = await contextWindowCheck(projectPath, cli, model, updates.contextWindow);
    if (check.state !== 'ok') throw new DurableConfigValidationError('contextWindow', check.message);
    return preflight;
  }
  // A new CLI clears the choice without asking; see updateDurableConfig.
  const kept = agent.contextWindow;
  if (updates.contextWindow === undefined && kept && !cliChanged && model !== agent.model) {
    const check = await contextWindowCheck(projectPath, cli, model, kept);
    if (check.state === 'refused') preflight.refused = { value: kept, message: check.message };
  }
  return preflight;
}

/** A launch found the saved context choice no longer offered (#2660): clear it and say why. */
export async function clearContextWindow(projectPath: string, agentId: string, notice: string): Promise<void> {
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent?.contextWindow) return;
  delete agent.contextWindow;
  agent.contextWindowNotice = notice;
  await writeAgents(projectPath, agents);
}

/**
 * What the audit keeps of an agent's settings (#2671). `bookkeeping` isn't a
 * setting, and a key missing here doesn't compile, so a new one is a decision.
 */
const AGENT_AUDIT_KEYS: Record<keyof DurableConfigUpdates, AuditKeyFormat | 'bookkeeping'> = {
  orchestrator: 'value',
  providerTransition: 'changed',
  providerMove: 'bookkeeping',
  autoRouting: 'changed',
  lastAutoSwitch: 'bookkeeping',
  model: 'value',
  contextWindow: 'value',
  freeAgentMode: 'value',
  access: 'value',
  sandbox: 'value',
  approvalPolicy: 'value',
  runtimeMode: 'value',
  idleSleep: 'value',
  effort: 'value',
  helperTemplateId: 'value',
  mission: 'value',
  sourceControlProvider: 'value',
  // These can hold commands, env or credentials, so never their values.
  quickAgentDefaults: 'changed',
  mcpIds: 'changed',
  mcpConfigs: 'changed',
  buildCommand: 'changed',
  testCommand: 'changed',
  lintCommand: 'changed',
  lastSessionId: 'bookkeeping',
  lastSleep: 'bookkeeping',
};

const AGENT_AUDIT_CATALOG: Readonly<Record<string, AuditKeyFormat>> = {
  ...Object.fromEntries(Object.entries(AGENT_AUDIT_KEYS).filter((e): e is [string, AuditKeyFormat] => e[1] !== 'bookkeeping')),
};

/** updateDurable's fields: a name or an emoji says nothing about behaviour, and a name is free text. */
const AGENT_IDENTITY_AUDIT_CATALOG: Readonly<Record<string, AuditKeyFormat>> = { name: 'changed', color: 'value', icon: 'changed', emoji: 'changed' };

function pickAudited(agent: DurableAgentConfig, catalog: Readonly<Record<string, AuditKeyFormat>>): Record<string, unknown> {
  const record = agent as unknown as Record<string, unknown>;
  return Object.fromEntries(Object.keys(catalog).map((key) => [key, record[key]]));
}

/** Main-only non-image identity patch for one guarded mixed settings acceptance. */
export interface DurableSettingsIdentityPatch { name?: string; color?: string; emoji?: string | null }

async function updateDurableConfigInner(
  projectPath: string,
  agentId: string,
  updates: DurableConfigUpdates,
  beforeCommit?: () => void | Promise<void>,
  precondition?: ManagedSetupCommitPrecondition,
  orchestration?: { config: OrchestrationPolicyConfig | undefined },
  onPersisted?: (snapshot: Readonly<DurableAgentConfig> | null) => void,
  identity?: DurableSettingsIdentityPatch,
  writePrecondition?: AgentConfigWritePrecondition,
): Promise<DurableConfigPersistence> {
  // Checked before anything changes, so a bad value never half-applies.
  // Each refusal names its field, for the typed result (#5335).
  validatingField('sandbox', () => validateExecutionPolicy({ sandbox: updates.sandbox }));
  validatingField('approvalPolicy', () => validateExecutionPolicy({ approvalPolicy: updates.approvalPolicy }));
  if (updates.autoRouting !== undefined && updates.autoRouting !== null) {
    validatingField('autoRouting', () => validateDurableAgentAutoRouting(updates.autoRouting));
  }
  if (identity !== undefined && (!precondition || !identity || Array.isArray(identity)
    || Object.keys(identity).some(key => !['name', 'color', 'emoji'].includes(key))
    || identity.name !== undefined && typeof identity.name !== 'string'
    || identity.color !== undefined && typeof identity.color !== 'string'
    || identity.emoji !== undefined && identity.emoji !== null && typeof identity.emoji !== 'string')) throw new DurableConfigValidationError('identity', 'Invalid guarded identity patch');
  if (onPersisted && (!beforeCommit || updates.orchestrator === undefined)) throw new Error('A persistence receipt requires a guided durable commit');
  if (updates.providerTransition !== undefined && !beforeCommit) throw new DurableConfigValidationError('providerTransition', 'providerTransition requires a guided commit');
  if (updates.effort !== undefined && updates.effort !== null && !isEffortValue(updates.effort)) {
    throw new DurableConfigValidationError('effort', 'effort must be an effort level such as low, medium or high');
  }
  if (updates.helperTemplateId !== undefined && updates.helperTemplateId !== null
    && (typeof updates.helperTemplateId !== 'string' || updates.helperTemplateId.length > 128)) {
    throw new DurableConfigValidationError('helperTemplateId', 'helperTemplateId must be a template id');
  }
  if ('lastSessionId' in updates) await getDurableConfig(projectPath, agentId, { forLaunch: true });
  const preflight = await preflightContextWindow(projectPath, agentId, updates);
  // Guarded template writes prepare before reading the mutable cache snapshot.
  if (precondition) {
    if (beforeCommit) await beforeCommit();
    await currentCreationGit()?.assertCurrent();
    await precondition.prepare();
  }
  const entry = await readAgentsEntry(projectPath);
  let agents = entry.agents;
  let agent = entry.agentsById.get(agentId);
  if (!agent) {
    if (precondition || orchestration) throw new AgentNotFoundError();
    return 'not_written';
  }
  if (!precondition) {
    if (beforeCommit) await beforeCommit();
    await currentCreationGit()?.assertCurrent();
  }
  precondition?.check(agent);
  if (writePrecondition) {
    if (writePrecondition.prepare) await writePrecondition.prepare();
    writePrecondition.check();
    agents = cloneAgents(agents);
    agent = agents.find(row => row.id === agentId)!;
    precondition?.check(agent);
  }
  if (updates.providerTransition !== undefined && updates.providerTransition !== null) {
    const marker = updates.providerTransition;
    if (!beforeCommit || marker.version !== 2 || !providerDescriptor(marker.provider)?.supportsReadOnlyManagedMcpArgs || marker.agentId !== agentId
      || marker.delivery !== 'read_only_managed' || marker.provider !== (updates.orchestrator ?? agent.orchestrator)
      || !/^[a-f0-9]{64}$/.test(marker.composition) || !/^[a-f0-9]{64}$/.test(marker.nativeFingerprint)) throw new DurableConfigValidationError('providerTransition', 'Invalid provider transition');
  }
  // Access/Context acknowledgements are durable save results (#4259), not cache acceptance.
  // Reuse the canonical flush and field-wise rollback path used for creation mutations.
  const persistedChoice = updates.access !== undefined || updates.contextWindow !== undefined;
  const importedBefore = currentCreationGit() || persistedChoice || (beforeCommit && updates.orchestrator !== undefined) ? cloneAgent(agent) : undefined;
  const persistenceBefore = precondition?.persistence ? cloneAgent(agent) : undefined;
  const rollbackProvider = beforeCommit && updates.orchestrator !== undefined ? structuredClone(agent) : undefined;
  const auditBefore = pickAudited(agent, AGENT_AUDIT_CATALOG);
  const identityAuditBefore = identity && pickAudited(agent, AGENT_IDENTITY_AUDIT_CATALOG);
  const writtenFields = new Set([...Object.keys(updates).filter(key => updates[key as keyof DurableConfigUpdates] !== undefined),
    ...Object.keys(identity ?? {}).filter(key => identity![key as keyof DurableSettingsIdentityPatch] !== undefined), ...(orchestration ? ['orchestration'] : [])]);
  // Same synchronous acceptance as the config axes, after the original-record check.
  if (identity?.name !== undefined) agent.name = identity.name;
  if (identity?.color !== undefined) agent.color = identity.color;
  if (identity?.emoji !== undefined) {
    if (identity.emoji === null || identity.emoji === '') delete agent.emoji;
    else { agent.emoji = identity.emoji; delete agent.icon; writtenFields.add('icon'); }
  }
  if (updates.quickAgentDefaults !== undefined) {
    agent.quickAgentDefaults = updates.quickAgentDefaults;
  }
  if (updates.orchestrator !== undefined) {
    // No CLI of its own means the project's, which is what its sessions came from.
    const previous = agent.orchestrator || preflight.projectCli;
    if (updates.orchestrator !== previous) {
      for (const key of ['lastSessionId', 'providerTransition', 'effort', 'routing']) writtenFields.add(key);
      if (updates.model === undefined) writtenFields.add('model');
      // The new CLI can't resume the old one's session or run its model (#2593).
      // Every setting path comes through here: full settings, the card, the phone.
      delete agent.lastSessionId;
      delete agent.providerTransition;
      if (updates.providerMove === undefined) {
        writtenFields.add('providerMove');
        delete agent.providerMove;
      }
      if (updates.model === undefined) delete agent.model;
      // A value only means something to the CLI it was chosen for.
      if (updates.contextWindow === undefined) {
        // A CLI change owns the cleared choice even if an older pending writer already cleared it.
        writtenFields.add('contextWindow'); writtenFields.add('contextWindowNotice');
      }
      if (agent.contextWindow && updates.contextWindow === undefined) {
        agent.contextWindowNotice = 'Cleared the saved context choice, because it was for another CLI.';
        delete agent.contextWindow;
      }
      delete agent.effort;
      delete agent.routing;
      // Older entries don't say whose they are; after this, nothing else can tell.
      if (previous) {
        for (const session of agent.sessionHistory ?? []) session.orchestrator ??= previous;
      }
    }
    agent.orchestrator = updates.orchestrator;
  }
  if (updates.providerTransition === null) {
    delete agent.providerTransition;
  } else if (updates.providerTransition !== undefined) {
    agent.providerTransition = structuredClone(updates.providerTransition);
  }
  if (updates.providerMove === null) {
    delete agent.providerMove;
  } else if (updates.providerMove !== undefined) {
    agent.providerMove = structuredClone(updates.providerMove);
  }
  if (updates.autoRouting === null) {
    delete agent.autoRouting;
  } else if (updates.autoRouting !== undefined) {
    agent.autoRouting = structuredClone(updates.autoRouting);
  }
  if (updates.lastAutoSwitch === null) {
    delete agent.lastAutoSwitch;
  } else if (updates.lastAutoSwitch !== undefined) {
    agent.lastAutoSwitch = structuredClone(updates.lastAutoSwitch);
  }
  if (updates.model !== undefined) {
    const modelBefore = agent.model;
    if (updates.model && updates.model !== 'default') {
      agent.model = updates.model;
    } else {
      delete agent.model;
    }
    // A level was checked against the old model (#2671).
    if (agent.model !== modelBefore) {
      writtenFields.add('effort'); writtenFields.add('routing');
      delete agent.effort;
      delete agent.routing;
    }
  }
  // After the CLI and model, which clear it: a level set with a new model is for that model.
  if (updates.effort === null) {
    delete agent.effort;
  } else if (updates.effort !== undefined) {
    agent.effort = updates.effort;
  }
  if (updates.helperTemplateId === null || updates.helperTemplateId === '') {
    delete agent.helperTemplateId;
  } else if (updates.helperTemplateId !== undefined) {
    agent.helperTemplateId = updates.helperTemplateId;
  }
  if (updates.contextWindow === null) {
    writtenFields.add('contextWindowNotice');
    delete agent.contextWindow;
    delete agent.contextWindowNotice;
  } else if (updates.contextWindow !== undefined) {
    writtenFields.add('contextWindowNotice');
    agent.contextWindow = updates.contextWindow;
    delete agent.contextWindowNotice;
  } else if (preflight.refused && agent.contextWindow === preflight.refused.value) {
    writtenFields.add('contextWindow'); writtenFields.add('contextWindowNotice');
    delete agent.contextWindow;
    agent.contextWindowNotice = preflight.refused.message;
  }
  // Access (#2761): the level is saved, and the legacy flag is written beside it.
  // A legacy on/off alone (an older phone) moves to the nearest level.
  if (updates.access !== undefined || updates.freeAgentMode !== undefined) {
    const current = agentAccess(agent, projectPath);
    const level = isAccessLevel(updates.access)
      ? updates.access
      : accessForLegacyToggle(current, updates.freeAgentMode === true, getPermissionMode(projectPath));
    // A legacy on/off that changes nothing leaves an agent saved before #2761 as it was,
    // so its setup fingerprint and its launch stay exactly as before.
    if (isAccessLevel(updates.access) || agent.access !== undefined || level !== current) {
      writtenFields.add('access'); writtenFields.add('freeAgentMode');
      agent.access = level;
      if (legacyFreeAgentMode(level)) agent.freeAgentMode = true;
      else delete agent.freeAgentMode;
      // A person editing a helper's Access makes it the canonical ceiling for future
      // wakes and Auto reroutes, replacing any stale start_helper requestedAccess (#5260).
      if (agent.parentAgentId) {
        writtenFields.add('requestedAccess');
        agent.requestedAccess = helperRequestedAccessFor(level);
      }
    }
  }
  for (const key of ['sandbox', 'approvalPolicy'] as const) {
    if (updates[key] === null) delete agent[key];
    else if (updates[key] !== undefined) Object.assign(agent, { [key]: updates[key] });
  }
  if (updates.lastSleep !== undefined) {
    if (updates.lastSleep) {
      agent.lastSleep = updates.lastSleep;
    } else {
      delete agent.lastSleep;
    }
  }
  // A quarantined session (#3240) is never the resume id again.
  if (updates.lastSessionId !== undefined && !(updates.lastSessionId && agent.quarantinedSessionIds?.includes(updates.lastSessionId))) {
    if (updates.lastSessionId) {
      agent.lastSessionId = updates.lastSessionId;
    } else {
      delete agent.lastSessionId;
    }
  }
  if (updates.mcpIds !== undefined) {
    if (updates.mcpIds && updates.mcpIds.length > 0) {
      agent.mcpIds = updates.mcpIds;
    } else {
      delete agent.mcpIds;
    }
  }
  if (updates.mcpConfigs !== undefined) {
    if (updates.mcpConfigs && Object.keys(updates.mcpConfigs).length > 0) {
      agent.mcpConfigs = updates.mcpConfigs;
    } else {
      delete agent.mcpConfigs;
    }
  }
  if (updates.runtimeMode !== undefined) {
    if (updates.runtimeMode === 'chat' || updates.runtimeMode === 'terminal') {
      agent.runtimeMode = updates.runtimeMode;
    } else {
      delete agent.runtimeMode;
    }
  }
  if (updates.idleSleep !== undefined) {
    const idleSleep = normalizeIdleSleep(updates.idleSleep);
    if (idleSleep === 'inherit') {
      delete agent.idleSleep;
    } else {
      agent.idleSleep = idleSleep;
    }
  }
  if (updates.mission !== undefined) {
    if (updates.mission) {
      agent.mission = updates.mission;
    } else {
      delete agent.mission;
    }
  }
  if (updates.buildCommand !== undefined) {
    if (updates.buildCommand) {
      agent.buildCommand = updates.buildCommand;
    } else {
      delete agent.buildCommand;
    }
  }
  if (updates.testCommand !== undefined) {
    if (updates.testCommand) {
      agent.testCommand = updates.testCommand;
    } else {
      delete agent.testCommand;
    }
  }
  if (updates.lintCommand !== undefined) {
    if (updates.lintCommand) {
      agent.lintCommand = updates.lintCommand;
    } else {
      delete agent.lintCommand;
    }
  }
  if (updates.sourceControlProvider !== undefined) {
    if (updates.sourceControlProvider) {
      agent.sourceControlProvider = updates.sourceControlProvider;
    } else {
      delete agent.sourceControlProvider;
    }
  }
  // The policy service has validated this patch. Commit it with the native
  // settings after the same fresh-record authorization check, in one mutation.
  if (orchestration) {
    if (orchestration.config && Object.keys(orchestration.config).length > 0) agent.orchestration = { ...orchestration.config };
    else delete agent.orchestration;
  }
  try {
    await writeCreationMutation(projectPath, agents, agent, importedBefore, false, precondition?.accepted, precondition?.persistence, persistenceBefore, [...writtenFields], writePrecondition);
    // Guided Save acknowledges durable persistence, not just the debounced cache.
    if (rollbackProvider) await flushAgentConfig(projectPath).catch((error: unknown) => { throw noteFailureStage(error, 'flush'); });
  } catch (err) {
    // writeCreationMutation already retires only this operation's field receipts.
    // A whole-record provider restore here would erase later accepted writers.
    if (persistedChoice) {
      notifyAgentConfigChanged(projectPath);
      if (agent.managed) noteManagedSettingsChanged();
    }
    throw err;
  }
  // The baseline is the exact last acknowledged disk snapshot, including any
  // accepted external merge. Never expose the mutable cache or acknowledge
  // before flush succeeds. Receipt observers cannot undo an acknowledged write.
  if (onPersisted && rollbackProvider) {
    let persisted: DurableAgentConfig | null = null;
    try {
      const saved = configCache.get(projectPath);
      persisted = (saved && baselineOf(saved).find((item) => item.id === agentId)) ?? null;
    } catch { /* telemetry-exempt: missing receipt evidence remains explicitly unverified. */ }
    try { onPersisted(persisted); }
    catch { /* telemetry-exempt: an observer failure must not turn durable success into a failed save. */ }
  }
  if (updates.orchestrator !== undefined) noteProviderSelection(agentId, updates.orchestrator);
  // A managed agent's setup-changed bar compares these with what its session started on.
  // Auto-sleep and the helper template apply at once, but Settings and Preview show them, so they refresh too.
  if (agent.managed && (updates.orchestrator !== undefined || updates.model !== undefined || updates.freeAgentMode !== undefined || updates.access !== undefined || updates.sandbox !== undefined || updates.approvalPolicy !== undefined
    || updates.effort !== undefined || updates.idleSleep !== undefined || updates.helperTemplateId !== undefined
    // The Setup card and the composer show what the next start uses (#2790).
    || updates.contextWindow !== undefined)) noteManagedSettingsChanged();
  await auditChanges('agent', 'agent', agentId, auditBefore, pickAudited(agent, AGENT_AUDIT_CATALOG), AGENT_AUDIT_CATALOG);
  if (identityAuditBefore) await auditChanges('agent', 'agent', agentId, identityAuditBefore, pickAudited(agent, AGENT_IDENTITY_AUDIT_CATALOG), AGENT_IDENTITY_AUDIT_CATALOG);
  // A running chat session picks the new timeout up now.
  if (updates.idleSleep !== undefined) setAgentIdleSleep(agentId, agent.idleSleep);
  // writeCreationMutation awaits the disk write exactly when it has a `before` record.
  return importedBefore ? 'flushed' : 'cached';
}

/** Persist the last CLI session ID for a durable agent */
export async function updateSessionId(projectPath: string, agentId: string, sessionId: string | null): Promise<void> {
  await getDurableConfig(projectPath, agentId, { forLaunch: true });
  await updateDurableConfig(projectPath, agentId, { lastSessionId: sessionId });
}

/** How many quarantined session ids an agent keeps. Older ones are long gone from its resume id. */
const MAX_QUARANTINED_SESSIONS = 20;

/**
 * Stop resuming a native session that fails every turn (#3240): it joins the
 * agent's quarantined ids, and stops being its resume id when it is one. The
 * session history entry stays, so it is still listed under Sessions. Returns
 * whether the resume id was cleared.
 */
export async function quarantineSession(projectPath: string, agentId: string, sessionId: string): Promise<boolean> {
  await getDurableConfig(projectPath, agentId, { forLaunch: true });
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent) return false;
  const kept = (agent.quarantinedSessionIds ?? []).filter((id) => id !== sessionId);
  agent.quarantinedSessionIds = [...kept, sessionId].slice(-MAX_QUARANTINED_SESSIONS);
  const cleared = agent.lastSessionId === sessionId;
  if (cleared) delete agent.lastSessionId;
  await writeAgents(projectPath, agents);
  return cleared;
}

/** True when the agent's native session was quarantined (#3240). */
export async function isSessionQuarantined(projectPath: string, agentId: string, sessionId: string): Promise<boolean> {
  const config = await getDurableConfig(projectPath, agentId);
  return config?.quarantinedSessionIds?.includes(sessionId) ?? false;
}

/** Maximum number of sessions to keep in history per agent */
const MAX_SESSION_HISTORY = 50;

/** Add or update a session entry in the agent's session history */
export async function addSessionEntry(projectPath: string, agentId: string, entry: SessionInfo, beforeCommit?: () => void): Promise<void> {
  await getDurableConfig(projectPath, agentId, { forLaunch: true });
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent) return;

  beforeCommit?.();

  if (!agent.sessionHistory) {
    agent.sessionHistory = [];
  }

  // Update existing entry or add new one
  const idx = agent.sessionHistory.findIndex((s) => s.sessionId === entry.sessionId);
  if (idx >= 0) {
    // Preserve existing friendly name if the new entry doesn't have one
    const existing = agent.sessionHistory[idx];
    agent.sessionHistory[idx] = {
      ...entry,
      friendlyName: entry.friendlyName || existing.friendlyName,
    };
  } else {
    agent.sessionHistory.push(entry);
  }

  // Trim to max size (keep most recent)
  if (agent.sessionHistory.length > MAX_SESSION_HISTORY) {
    agent.sessionHistory.sort((a, b) =>
      new Date(b.lastActiveAt).getTime() - new Date(a.lastActiveAt).getTime()
    );
    agent.sessionHistory = agent.sessionHistory.slice(0, MAX_SESSION_HISTORY);
  }

  // Preserve late history, but never restore an old provider's resume pointer
  // after a saved provider change, or a quarantined session's (#3240).
  const quarantined = agent.quarantinedSessionIds?.includes(entry.sessionId) ?? false;
  if (!quarantined && (!entry.orchestrator || !agent.orchestrator || entry.orchestrator === agent.orchestrator)) {
    agent.lastSessionId = entry.sessionId;
  }

  await writeAgents(projectPath, agents);
}

/**
 * Record that a session is active now: add it to the agent's session history
 * (started now) if it isn't there, otherwise move its lastActiveAt, keeping
 * when it started and its friendly name. Also sets lastSessionId. Chat runs
 * call this when the CLI reports its native session id and when the session
 * ends, so chat sessions reach the Sessions picker the way terminal runs do.
 */
export async function touchSessionEntry(projectPath: string, agentId: string, sessionId: string, orchestrator: OrchestratorId, at: string = new Date().toISOString()): Promise<void> {
  await getDurableConfig(projectPath, agentId, { forLaunch: true });
  const { agentsById } = await readAgentsEntry(projectPath);
  const existing = agentsById.get(agentId)?.sessionHistory?.find((s) => s.sessionId === sessionId);
  await addSessionEntry(projectPath, agentId, {
    sessionId,
    startedAt: existing?.startedAt ?? at,
    lastActiveAt: at,
    orchestrator,
    ...(existing?.friendlyName && { friendlyName: existing.friendlyName }),
  });
}

/** Set or clear the friendly name for a session */
export async function updateSessionName(projectPath: string, agentId: string, sessionId: string, friendlyName: string | null): Promise<void> {
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent?.sessionHistory) return;

  const session = agent.sessionHistory.find((s) => s.sessionId === sessionId);
  if (!session) return;

  if (friendlyName) {
    session.friendlyName = friendlyName;
  } else {
    delete session.friendlyName;
  }

  await writeAgents(projectPath, agents);
}

/**
 * Drop session history entries by id, and the resume id if it is one of them
 * (sessions the CLI's own store no longer has, #2156).
 */
export async function removeSessionEntries(projectPath: string, agentId: string, sessionIds: string[]): Promise<void> {
  if (!sessionIds.length) return;
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent) return;
  const drop = new Set(sessionIds);
  const before = agent.sessionHistory?.length ?? 0;
  if (agent.sessionHistory) agent.sessionHistory = agent.sessionHistory.filter((s) => !drop.has(s.sessionId));
  const clearedResume = !!agent.lastSessionId && drop.has(agent.lastSessionId);
  if (clearedResume) agent.lastSessionId = null;
  if ((agent.sessionHistory?.length ?? 0) === before && !clearedResume) return;
  await writeAgents(projectPath, agents);
}

/** Get session history for an agent */
export async function getSessionHistory(projectPath: string, agentId: string): Promise<SessionInfo[]> {
  const agent = await getDurableConfig(projectPath, agentId);
  if (!agent?.sessionHistory) return [];
  // Return sorted by most recently active first
  return [...agent.sessionHistory].sort((a, b) =>
    new Date(b.lastActiveAt).getTime() - new Date(a.lastActiveAt).getTime()
  );
}

// ---------------------------------------------------------------------------
// Durable creation (#2226)
//
// beginDurableCreation checks the request, reserves the folder and branch,
// writes the agent's record in a 'creating' state (flushed to disk before any
// git work) and starts the slow part at once: resolving the base commit,
// `git branch`, `git worktree add` (which can take a minute on a big repo) and
// the instruction/config injection. It returns once the record exists, with a
// `done` promise for the rest. createDurable awaits `done`; the asynchronous
// API (agent-creation.ts) returns the id straight away.
//
// Ownership: Clubhouse only ever deletes a folder it made itself (claimed with
// a non-recursive mkdir before `worktree add`, recorded as folderOwned), and a
// branch it created itself (recorded for good on the agent as branchOwned +
// branchStartSha, and deleted only while it still points at that commit and
// is not checked out). A creation interrupted by a quit is found on the
// next launch (once per project) and cleaned up, unless another live Clubhouse
// instance owns it.
// ---------------------------------------------------------------------------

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
const creationListeners = new Set<DurableCreationListener>();

/** Listen to the stages of asynchronous creations, and to interrupted ones found at launch. Returns the unsubscribe function. */
export function onDurableCreationEvent(listener: DurableCreationListener): () => void {
  creationListeners.add(listener);
  return () => { creationListeners.delete(listener); };
}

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
  for (const listener of creationListeners) {
    try {
      listener(event);
    } catch {
      // telemetry-exempt: one listener never breaks the others or the creation.
    }
  }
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
const activeCreations = new Map<string, ActiveCreation>();
/** Agent folders (resolved paths) claimed by creations in progress. */
const reservedFolders = new Set<string>();
/** Branches claimed by creations in progress, as `<resolved project>\0<branch>`. */
const reservedBranches = new Set<string>();

function branchKey(projectPath: string, branch: string): string {
  return `${path.resolve(projectPath)}\0${branch}`;
}

/** True while an agent's creation is still running in this process. */
export function isDurableCreationActive(agentId: string): boolean {
  return activeCreations.has(agentId);
}

/** What the worktree of a new agent will be. */
interface WorktreePlan {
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
function planControllerHelperWorktree(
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
function assertControllerHelperStore(projectPath: string, params: StartDurableCreationParams): void {
  if (params.controllerHelper && !isDispatcherHelpersPath(projectPath)) {
    throw tagError(new Error('Controller helpers must be stored in the dispatcher-helpers store.'), 'validation');
  }
  if (isDispatcherPath(projectPath) && params.parentAgentId) {
    throw tagError(new Error('Controller helpers cannot be stored in the Dispatcher folder; use the dispatcher-helpers store.'), 'validation');
  }
}

/** True when `dir` is strictly inside `<baseDir>/dispatcher-helpers/`. */
function isInsideDispatcherHelpersDir(dir: string): boolean {
  const root = path.resolve(getDispatcherHelpersPath());
  const target = path.resolve(dir);
  const rel = path.relative(root, target);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Validate the folder and branch (#2221 rules) and the branch-from of a new
 * agent's worktree. Throws (tagged `validation`) on the first bad one.
 */
function planDurableWorktree(projectPath: string, name: string, options: DurableWorktreeOptions): WorktreePlan {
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
  /**
   * Copy the project's legacy agent defaults (instructions, permissions, MCP
   * servers and commands) into the new worktree, as legacy-defaults.ts copies
   * them (#3245). Only when the person asked: the New agent page's "Copy this
   * project's legacy defaults". Without it nothing of them is written; a
   * managed agent never gets them (#3243).
   */
  copyLegacyDefaults?: boolean;
  /** MCP creation stays unconnected from its first record until bootstrap is approved. */
  connectToDispatcher?: false;
  /** Optional commit-time fence checked before initial record creation, during worktree setup, and at the final ready commit. */
  writePrecondition?: AgentConfigWritePrecondition;
}

/** The creation options a createDurable caller can set. */
export type DurableCreationCopyOptions = Pick<DurableCreationRunOptions, 'copyLegacyDefaults' | 'creationRequestId' | 'connectToDispatcher' | 'contextWindow' | 'writePrecondition'>;

export interface DurableCreationHandle {
  /** The new agent's record, in the 'creating' state. */
  config: DurableAgentConfig;
  /** Resolves with the ready config; rejects with the failure, or DurableCreationCancelledError. */
  done: Promise<DurableAgentConfig>;
}

function cloneAgent(agent: DurableAgentConfig): DurableAgentConfig {
  return JSON.parse(JSON.stringify(agent)) as DurableAgentConfig;
}

async function writeCreationMutation(
  projectPath: string, agents: DurableAgentConfig[], agent: DurableAgentConfig,
  before: DurableAgentConfig | undefined, deferFlush = false, accepted?: (snapshot: Readonly<DurableAgentConfig>) => void, persistence?: SettingsCommitPrecondition, persistenceBefore?: DurableAgentConfig, writtenFields?: readonly string[], writePrecondition?: AgentConfigWritePrecondition,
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

/** Apply `fn` to an agent's record and save it. Returns a copy of the result, or null when the record is gone. */
async function mutateAgentRecord(
  projectPath: string,
  agentId: string,
  fn: (agent: DurableAgentConfig) => void,
  { flush = false, writePrecondition }: { flush?: boolean; writePrecondition?: AgentConfigWritePrecondition } = {},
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
  const before = scope ? cloneAgent(agent) : undefined;
  fn(agent);
  await writeCreationMutation(
    projectPath,
    agents,
    agent,
    before,
    activeCreations.get(agentId)?.deferWritesUntilReady,
    undefined,
    undefined,
    undefined,
    undefined,
    writePrecondition,
  );
  if (flush) await flushAgentConfig(projectPath);
  return cloneAgent(agent);
}

async function removeAgentRecord(projectPath: string, agentId: string): Promise<void> {
  assertAgentMutationAuthority();
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  if (!agentsById.has(agentId)) return;
  const released: string[] = [];
  await writeAgents(projectPath, releaseHelpersOf(agents.filter((a) => a.id !== agentId), agentId, released));
  await flushAgentConfig(projectPath);
  helpersEnded([agentId, ...released]);
  forgetDelivery(agentId);
  try {
    await releaseForeignHelpersOf(projectPath, agentId);
  } catch (err) {
    // telemetry-exempt: secondary best-effort cleanup during creation rollback; logged so the original failure and terminal event are preserved.
    appLog('core:agent-config', 'warn', 'Failed to release cross-project helpers for removed agent', {
      meta: { projectPath, agentId, error: errorMessage(err) },
    });
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Whether deleting this agent may delete its branch: only a branch Clubhouse
 * created. Records from before #2226 have no `branchOwned`; their branch counts
 * as owned only when it is the default `<folder>/standby`.
 */
export function ownsAgentBranch(agent: Pick<DurableAgentConfig, 'branch' | 'branchOwned' | 'worktreePath'>): boolean {
  if (!agent.branch) return false;
  if (agent.branchOwned !== undefined) return agent.branchOwned;
  return !!agent.worktreePath && agent.branch === `${path.basename(agent.worktreePath)}/standby`;
}

/**
 * Delete an agent's branch if Clubhouse owns it (see ownsAgentBranch), and
 * only while it still points at its start commit or its tip is preserved in
 * its remote-tracking upstream, so work on it is never lost. The delete is
 * `git branch -D`, which refuses a branch that is checked out anywhere (a user may have checked out an agent's branch);
 * then the branch is kept. Records from before #2226 have no start commit and
 * use `git branch -d`, which also refuses unmerged work. A recorded start
 * commit that is not a full SHA is not trusted. Returns true when the branch
 * was deleted. Without an opt-in current fence this never throws; a retired
 * opt-in fence propagates so later membership writes cannot proceed.
 */
export async function deleteAgentBranch(
  projectPath: string,
  agent: Pick<DurableAgentConfig, 'id' | 'branch' | 'branchOwned' | 'branchStartSha' | 'worktreePath'>,
  report?: (outcome: NonNullable<DeleteResult['branch']>) => void,
  stillCurrent?: () => void,
  retainedReadOnlyTip = false,
): Promise<boolean> {
  if (retainedReadOnlyTip && !stillCurrent) throw new Error('patch_branch_original_authority_required');
  const branch = agent.branch;
  const keep = (why: string, error?: unknown) => {
    appLog('core:agent-config', error ? 'warn' : 'info', `Kept the agent branch: ${why}`, {
      meta: { agentId: agent.id, branch, ...(error ? { error: errorMessage(error) } : {}) },
    });
    report?.({ status: 'kept', reason: why });
    return false;
  };
  if (!branch) return false;
  if (!ownsAgentBranch(agent)) return keep('Clubhouse did not create it');
  if (agent.branchStartSha !== undefined && !SHA_PATTERN.test(agent.branchStartSha)) return keep('its recorded start commit is not a commit id');
  let guardFailure: unknown, guardFailed = false;
  const check = () => { try { stillCurrent?.(); } catch (error) { guardFailure = error; guardFailed = true; report?.({ status: 'kept', reason: 'original authority changed before branch deletion' }); throw error; } };
  try {
    if (agent.branchStartSha) {
      let tip = '';
      try {
        const args = ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`];
        tip = retainedReadOnlyTip
          ? new TextDecoder('utf-8', { fatal: true }).decode(await readOnlyGit(projectPath, ['--no-replace-objects', ...args], 1024)).trim()
          : (await execGitFileAsync(args, projectPath)).trim();
      } catch {
        if (retainedReadOnlyTip) check();
        if (stillCurrent) return keep('its recorded start commit could not be verified');
        // telemetry-exempt: a branch that no longer exists has nothing to delete.
        report?.({ status: 'removed' });
        return false;
      }
      if (retainedReadOnlyTip) check();
      if (tip.toLowerCase() !== agent.branchStartSha.toLowerCase()) {
        const read = async (args: string[]): Promise<string> => {
          try {
            return retainedReadOnlyTip
              ? new TextDecoder('utf-8', { fatal: true }).decode(await readOnlyGit(projectPath, ['--no-replace-objects', ...args], 1024)).trim()
              : (await execGitFileAsync(['--no-replace-objects', ...args], projectPath)).trim();
          } finally {
            check();
          }
        };
        try {
          if (!SHA_PATTERN.test(tip)) return keep('its branch tip is not a commit id');
          const upstream = await read(['rev-parse', '--symbolic-full-name', '--verify', '--quiet', '--end-of-options', `${branch}@{upstream}`]);
          // Local (including self) upstreams do not prove the work was pushed.
          if (!upstream.startsWith('refs/remotes/')) return keep('it has moved since the agent was created');
          const remoteTip = await read(['rev-parse', '--verify', '--quiet', `${upstream}^{commit}`]);
          if (!SHA_PATTERN.test(remoteTip)) return keep('its upstream commit could not be verified');
          await read(['merge-base', '--is-ancestor', tip, remoteTip]);
          // Do not delete a different tip from the one whose preservation we proved.
          if (await read(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]) !== tip) return keep('its branch tip changed before deletion');
        } catch (error) {
          if (guardFailed) throw guardFailure;
          // telemetry-exempt: no verified remote copy means the branch is kept.
          return keep('it has moved since the agent was created', error);
        }
      }
      check();
      if (stillCurrent) await runPatchBranchDeletion(projectPath, ['branch', '-D', '--', branch], check);
      else await execGitFileAsync(['branch', '-D', '--', branch], projectPath);
    } else {
      check();
      if (stillCurrent) await runPatchBranchDeletion(projectPath, ['branch', '-d', '--', branch], check);
      else await execGitFileAsync(['branch', '-d', '--', branch], projectPath);
    }
    report?.({ status: 'removed' });
    return true;
  } catch (err) {
    if (guardFailed) throw guardFailure;
    // telemetry-exempt: a kept branch is the safe outcome; logged for diagnosis.
    return keep('git refused (checked out, or unmerged)', err);
  }
}

/**
 * Remove what a creation made: the worktree registration and folder (only
 * when `ownsFolder`), and the branch (only when owned). Best effort; failures
 * are logged. Never runs a repository-wide prune.
 */
async function cleanupPartialWorktree(
  projectPath: string,
  part: Pick<DurableAgentConfig, 'id' | 'branch' | 'branchOwned' | 'branchStartSha'> & { wtPath?: string; ownsFolder: boolean },
): Promise<void> {
  const hasGit = await isInsideGitRepo(projectPath).catch(() => false);
  if (part.wtPath && part.ownsFolder) {
    const delivery = await witnessWorktree(part.wtPath).catch((): null => null);
    if (hasGit) {
      try {
        await execGitFileAsync(['worktree', 'remove', '--force', '--', part.wtPath], projectPath);
      } catch {
        // telemetry-exempt: usually not registered yet; the folder removal below covers it.
      }
    }
    try {
      assertAgentMutationAuthority();
      assertRemoteManagementAuthority();
    await fsp.rm(part.wtPath, { recursive: true, force: true });
    await forgetDeliveredFiles(delivery);
    } catch {
      // telemetry-exempt: best-effort cleanup; the creation's own failure is what gets reported.
    }
  }
  if (hasGit && part.branchOwned && part.branchStartSha && SHA_PATTERN.test(part.branchStartSha)) {
    await deleteAgentBranch(projectPath, { id: part.id, branch: part.branch, branchOwned: true, branchStartSha: part.branchStartSha });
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
  if (isControllerHelper) await fsp.mkdir(projectPath, { recursive: true, mode: 0o700 });
  await ensureCreationDirectory(clubhouseDir(projectPath));
  assertAgentMutationAuthority();
  // The Dispatcher's folder and controller-helper store are no repos, so they need no exclude (#2535, #4749). An imported checkout
  // got the managed .gitignore block when it was registered, and its Git runs under the importer's
  // pin, so it is left alone. Anywhere else the repository's own exclude file protects Clubhouse's
  // local files; agent creation never edits a tracked .gitignore (#3623).
  if (!isDispatcherPath(projectPath) && !isDispatcherHelpersPath(projectPath) && !currentCreationGit()) await ensureLocalExcludes(projectPath, assertAgentMutationAuthority);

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
    ...(plan?.scratchDir
      ? { worktreePath: plan.wtPath }
      : plan ? { branch: plan.branch, worktreePath: plan.wtPath, branchOwned: false } : {}),
    createdAt: startedAt,
    // A new agent never had the retired persona layer, so there is nothing to carry onto it (D62).
    personaLayerCarriedAt: startedAt,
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
    ...(params.scribeJudge ? { scribeJudge: true as const } : {}),
    ...(params.scribe && params.scribeTargets ? { scribeTargets: [...params.scribeTargets] } : {}),
    // Clubhouse Mode was retired (#2901). A new agent never used it, so the switch to managed
    // must not take it for one that did where the old setting is still on for the project (D59).
    ...(legacyClubhouseModeEnabled(projectPath) ? { clubhouseModeOverride: true } : {}),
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
    if (options.writePrecondition) {
      const preCheck: AgentConfigWritePrecondition = { check: () => options.writePrecondition!.check() };
      await writeAgents(projectPath, agents, false, undefined, undefined, undefined, preCheck);
    } else {
      await writeAgents(projectPath, agents);
    }
    // With a worktree to make, the record must be on disk before git starts,
    // so a quit mid-create is found on the next launch. Without one there is
    // nothing to clean up, so the usual debounced write is enough.
    if (plan) await flushAgentConfig(projectPath);
  } catch (err) {
    await removeAgentRecord(projectPath, id).catch(() => { /* telemetry-exempt: the original error is rethrown */ });
    release();
    throw err;
  }

  const snapshot = cloneAgent(config);
  // Started here, never left to the caller, so a reservation cannot leak.
  const done = runDurableCreation(projectPath, snapshot, plan, active, options).finally(release);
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
async function claimAgentFolder(wtPath: string, folder: string, mode?: number): Promise<true> {
  const scope = currentCreationGit();
  const parent = path.dirname(wtPath);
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
    } else await fsp.mkdir(wtPath, mode !== undefined ? { mode } : undefined);
  } catch (err) {
    // telemetry-exempt: rethrown below, typed for telemetry.
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw tagError(new Error(`The folder .clubhouse/agents/${folder} appeared while the agent was being created. Use another folder name.`), 'worktree_failed');
    }
    throw err;
  }
  return true;
}

async function runDurableCreation(
  projectPath: string,
  initial: DurableAgentConfig,
  plan: WorktreePlan | undefined,
  active: ActiveCreation,
  options: DurableCreationRunOptions,
): Promise<DurableAgentConfig> {
  const id = initial.id;
  const startMs = Date.parse(initial.createdAt) || Date.now();
  const { signal } = active.controller;
  const emit = (stage: DurableCreationStage, config?: DurableAgentConfig, reason?: string) => {
    if (options.emitEvents) emitCreationEvent(projectPath, id, stage, startMs, config, reason);
  };
  const checkCancelled = () => {
    assertAgentMutationAuthority();
    options.writePrecondition?.check();
    if (signal.aborted) throw new DurableCreationCancelledError();
  };
  /** Update the record; a missing record means it was removed mid-create. */
  const update = async (fn: (agent: DurableAgentConfig) => void, flush = false, writePrecondition?: AgentConfigWritePrecondition) => {
    const updated = await mutateAgentRecord(projectPath, id, fn, writePrecondition ? { flush, writePrecondition } : { flush });
    if (!updated) throw new DurableCreationCancelledError();
    return updated;
  };
  const reachStage = (stage: DurableCreationStage) => update((agent) => {
    if (agent.creation) agent.creation = { ...agent.creation, stage };
  });

  // Heartbeat, so another Clubhouse instance can tell this creation is alive.
  const heartbeat = setInterval(() => {
    void mutateAgentRecord(projectPath, id, (agent) => {
      if (agent.creation?.state === 'creating') agent.creation.heartbeatAt = new Date().toISOString();
    }, { flush: true }).catch(() => { /* telemetry-exempt: a missed beat only shortens the lease */ });
  }, CREATION_HEARTBEAT_MS);
  heartbeat.unref?.();

  let ownsFolder = false;
  let branchOwned = false;
  let branchStartSha: string | undefined;
  emit('config_created', cloneAgent(initial));

  try {
    if (plan) {
      checkCancelled();
      if (plan.scratchDir) {
        ownsFolder = await claimAgentFolder(plan.wtPath, plan.folder, 0o700);
        await update((agent) => { if (agent.creation) agent.creation.folderOwned = true; }, true);
      } else {
        const { wtPath, branch, branchFrom } = plan;
        const gitRoot = plan.gitRepoPath ?? projectPath;
        const hasGit = await creationInsideGitRepo(gitRoot);
        if (plan.gitRepoPath && !hasGit) {
          throw tagError(new Error('Target project is not a git repository, so a helper cannot get a worktree there.'), 'validation');
        }
        if (hasGit) {
          // Ensure repo has at least one commit (required for branching/worktrees)
          try {
            await execGitFileAsync(['rev-parse', 'HEAD'], gitRoot);
          } catch (error) {
            if (currentCreationGit()) throw error;
            // Empty repo with no commits — bootstrap with an initial commit
            // Include a .gitignore that is already there
            appLog('core:agent-config', 'info', 'Empty repository detected, creating initial commit for worktree support', {
              meta: { agentName: initial.name, projectPath: gitRoot },
            });
            try {
              const gitignorePath = path.join(gitRoot, '.gitignore');
              if (await pathExists(gitignorePath)) {
                await execGitFileAsync(['add', '--', '.gitignore'], gitRoot);
              }
              await execGitFileAsync(['commit', '--allow-empty', '-m', 'Clubhouse - Initial Commit'], gitRoot);
            } catch (commitErr) {
              appLog('core:agent-config', 'warn', 'Failed to create initial commit in empty repository', {
                meta: { agentName: initial.name, projectPath: gitRoot, error: errorMessage(commitErr) },
              });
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

          let createdFromCommit: string | undefined = sha;
          try {
            await execGitFileAsync(['branch', '--no-track', '--', branch, sha], gitRoot, undefined, signal);
            branchOwned = true;
            branchStartSha = sha;
          } catch (err) {
            checkCancelled();
            if (currentCreationGit()) throw err;
            if (plan.branchNamed || branchFrom !== undefined) {
              // Until there is an explicit adopt mode, a named or based branch must be new.
              throw tagError(new Error(`Could not create the branch "${branch}": ${errorMessage(err).trim()}. Choose a branch name that does not exist yet.`), 'validation');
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
          // Record ownership for good before the slow step, so cleanup after a quit (and any later delete) knows.
          await update((agent) => {
            agent.branchOwned = branchOwned;
            if (branchStartSha) agent.branchStartSha = branchStartSha;
            else delete agent.branchStartSha;
            if (createdFromCommit) agent.createdFromCommit = createdFromCommit;
            else delete agent.createdFromCommit;
          }, true);
          checkCancelled();

          ownsFolder = await claimAgentFolder(wtPath, plan.folder, plan.controllerHelperDir ? 0o700 : undefined);
          // Saved before the slow step, so recovery after a quit removes only a folder this creation made.
          await update((agent) => { if (agent.creation) agent.creation.folderOwned = true; }, true);
          checkCancelled();
          try {
            // Only spanned under an active agent create flow (Phase 4), never orphaned.
            await stepUnderFlow('clubhouse.git.worktree_add', () => trackOperation('git worktree add', () => execGitFileAsync(['worktree', 'add', '--', wtPath, branch], gitRoot, undefined, signal)));
          } catch (err) {
            checkCancelled();
            const errMsg = errorMessage(err);
            appLog('core:agent-config', 'error', 'Git worktree creation failed', {
              meta: { agentName: initial.name, branch, worktreePath: wtPath, error: errMsg },
            });
            throw tagError(new Error(
              `Failed to create git worktree for "${plan.folder}": ${errMsg}. ` +
              `The branch "${branch}" may already be checked out elsewhere, or the path may conflict with an existing worktree. ` +
              'Run `git worktree list` and `git worktree prune` to investigate.'
            ), 'worktree_failed');
          }
        } else {
          ownsFolder = await claimAgentFolder(wtPath, plan.folder);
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

    // The project's legacy defaults go in only when the person asked (#3245).
    // A value the CLI can't take is skipped; a failed copy is logged, never fatal.
    checkCancelled();
    if (initial.worktreePath && options.copyLegacyDefaults) {
      try {
        const { copyIntoNewAgent } = await import('./legacy-defaults');
        await copyIntoNewAgent(projectPath, cloneAgent(initial), async (fields) => { await update((agent) => { Object.assign(agent, fields); }); });
      } catch (err) {
        if (err instanceof DurableCreationCancelledError) throw err;
        appLog('core:agent-config', 'warn', 'Failed to copy the project\'s legacy defaults into the new agent', {
          meta: { agentName: initial.name, error: errorMessage(err) },
        });
      }
    }
    if (options.inject) {
      checkCancelled();
      try {
        await options.inject(cloneAgent(initial));
      } catch (err) {
        // telemetry-exempt: injection is best effort, like the project defaults above; logged. A required one fails the creation below.
        appLog('core:agent-config', 'warn', 'Failed to inject config into the new agent', {
          meta: { agentName: initial.name, error: errorMessage(err), required: options.injectRequired === true },
        });
        if (options.injectRequired) throw tagError(new Error(`Could not set up the new agent: ${errorMessage(err)}`), 'write_failed');
      }
    }
    checkCancelled();
    emit('config_injected', await reachStage('config_injected'));

    checkCancelled();
    // Flushed when a worktree was made, so a quit right after ready is not mistaken for an interrupted creation.
    const ready = await update((agent) => { delete agent.creation; }, !!plan, options.writePrecondition);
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
    if (plan) {
      await cleanupPartialWorktree(plan.gitRepoPath ?? projectPath, { id, wtPath: plan.wtPath, ownsFolder, branch: plan.branch, branchOwned, branchStartSha });
      if (plan.controllerHelperDir && plan.controllerHelperDir !== plan.wtPath && isInsideDispatcherHelpersDir(plan.controllerHelperDir)) {
        await fsp.rm(plan.controllerHelperDir, { recursive: true, force: true }).catch(() => { /* telemetry-exempt: best-effort cleanup */ });
      }
    }
    // A record that is removed is always announced, even for a creation that
    // sends no other stages: a window that saw it through a config change
    // must drop it (#3246).
    if (cancelled) {
      await removeAgentRecord(projectPath, id);
      appLog('core:agent-config', 'info', 'Agent creation cancelled and cleaned up', { meta: { agentId: id } });
      emitCreationEvent(projectPath, id, 'cancelled', startMs);
      throw new DurableCreationCancelledError();
    }
    const reason = errorMessage(err);
    if (options.keepFailedRecord) {
      const failed = await mutateAgentRecord(projectPath, id, (agent) => {
        // The worktree and any branch Clubhouse made are gone; a later delete must not touch anything.
        delete agent.worktreePath;
        delete agent.branch;
        delete agent.branchOwned;
        delete agent.branchStartSha;
        delete agent.createdFromCommit;
        const { owner: _owner, heartbeatAt: _beat, folderOwned: _folder, ...rest } = agent.creation ?? { startedAt: initial.createdAt, state: 'failed' as const };
        agent.creation = { ...rest, state: 'failed', stage: 'failed', reason };
      }, { flush: true });
      emit('failed', failed ?? undefined, reason);
    } else {
      await removeAgentRecord(projectPath, id);
      // No config: the record is gone.
      emitCreationEvent(projectPath, id, 'failed', startMs, undefined, reason);
    }
    throw err;
  } finally {
    clearInterval(heartbeat);
  }
}

/**
 * Stop a creation in progress and wait until it has cleaned up. Returns false
 * when the agent is not being created in this process.
 */
async function stopDurableCreation(projectPath: string, agentId: string): Promise<boolean> {
  const active = activeCreations.get(agentId);
  if (!active || path.resolve(active.projectPath) !== path.resolve(projectPath)) return false;
  assertRemoteManagementAuthority();
  active.controller.abort();
  await active.settled;
  return true;
}

/**
 * Cancel a creation in progress: stops git, removes the partial worktree and
 * any branch Clubhouse made, and removes the agent's record. If the creation
 * finished (ready or failed) just before the cancel took effect, the agent is
 * deleted the normal way instead. Resolves false when the agent is not being
 * created.
 */
export async function cancelDurableCreation(projectPath: string, agentId: string): Promise<boolean> {
  const active = activeCreations.get(agentId);
  if (!(await stopDurableCreation(projectPath, agentId))) return false;
  if ((await readAgentsEntry(active!.projectPath)).agentsById.has(agentId)) {
    await deleteDurable(active!.projectPath, agentId);
  }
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
function isCreationOwnedElsewhere(creation: DurableAgentCreation): boolean {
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

/**
 * Clean up creations a previous run of the app left in the 'creating' state
 * (it quit mid-create): remove the partial worktree and the branch if
 * Clubhouse made it, mark the agent failed and report a 'failed' event.
 * Creations running in this process, or in another live Clubhouse instance,
 * are left alone. Returns the ids it marked failed.
 */
export async function recoverInterruptedCreations(projectPath: string): Promise<string[]> {
  const agents = await readAgents(projectPath);
  const stale = agents.filter(isInterruptedCreation);
  const recovered: string[] = [];
  for (const agent of stale) {
    const { id, worktreePath, branch } = agent;
    if (agent.creation?.preserveOnInterruption) {
      const reason = 'Imported agent creation was interrupted. Its record, worktree and branch are preserved; inspect and reuse them before any explicit recovery. Creation is not automatically replayed.';
      const updated = await mutateAgentRecord(projectPath, id, (record) => {
        if (!isInterruptedCreation(record) || !record.creation) return;
        const { owner: _owner, heartbeatAt: _beat, ...rest } = record.creation;
        record.creation = { ...rest, state: 'failed', stage: 'failed', reason };
      }, { flush: true });
      if (updated?.creation?.state === 'failed') {
        recovered.push(id);
        emitCreationEvent(projectPath, id, 'failed', Date.parse(updated.createdAt) || Date.now(), updated, reason);
      }
      continue;
    }
    appLog('core:agent-config', 'warn', 'Cleaning up an agent creation interrupted by a quit', {
      meta: { projectPath, agentId: id, worktreePath, branch },
    });
    await cleanupPartialWorktree(projectPath, {
      id,
      wtPath: worktreePath,
      ownsFolder: agent.creation?.folderOwned === true && !!worktreePath && isOwnAgentFolder(projectPath, worktreePath),
      branch,
      branchOwned: agent.branchOwned === true,
      branchStartSha: agent.branchStartSha,
    });
    const updated = await mutateAgentRecord(projectPath, id, (record) => {
      if (!isInterruptedCreation(record) || !record.creation) return;
      delete record.worktreePath;
      delete record.branch;
      delete record.branchOwned;
      delete record.branchStartSha;
      delete record.createdFromCommit;
      const { owner: _owner, heartbeatAt: _beat, folderOwned: _folder, ...rest } = record.creation;
      record.creation = { ...rest, state: 'failed', stage: 'failed', reason: INTERRUPTED_CREATION_REASON };
    }, { flush: true });
    if (updated?.creation?.state === 'failed' && updated.creation.reason === INTERRUPTED_CREATION_REASON) {
      recovered.push(id);
      emitCreationEvent(projectPath, id, 'failed', Date.parse(updated.createdAt) || Date.now(), updated, INTERRUPTED_CREATION_REASON);
    }
  }
  return recovered;
}

/** Recovery of interrupted creations, run once per project per launch (not on every cache reload). */
const creationRecoveries = new Map<string, Promise<void>>();

function scheduleCreationRecovery(projectPath: string, agents: DurableAgentConfig[]): void {
  if (creationRecoveries.has(projectPath)) return;
  if (!agents.some((a) => a.creation?.state === 'creating')) {
    creationRecoveries.set(projectPath, Promise.resolve());
    return;
  }
  creationRecoveries.set(projectPath, recoverInterruptedCreations(projectPath).then((): void => undefined, (err: unknown): void => {
    appLog('core:agent-config', 'error', 'Failed to clean up an interrupted agent creation', {
      meta: { projectPath, error: errorMessage(err) },
    });
  }));
}

/** Refuse an operation that needs a finished agent while its creation runs. */
function creationInProgressResult(agentId: string): DeleteResult | null {
  return activeCreations.has(agentId)
    ? { ok: false, message: 'This agent is still being created. Cancel it, or wait until it is ready.' }
    : null;
}

export async function createDurable(
  projectPath: string,
  name: string,
  color: string,
  model?: string,
  useWorktree: boolean = true,
  orchestrator?: OrchestratorId,
  /** Access (#2761): a level, or the legacy Free Agent Mode on/off. Unset gives the Default access. */
  access?: boolean | AccessLevel,
  mcpIds?: string[],
  mcpConfigs?: Record<string, Record<string, string>>,
  worktreeOptions: DurableWorktreeOptions = {},
  /** `copyLegacyDefaults` when the person asked for the project's legacy defaults (#3245). */
  copyOptions: DurableCreationCopyOptions = {},
): Promise<DurableAgentConfig> {
  // The copy's preview reads the default folder and branch (legacy-defaults.ts), so it can't
  // promise what another folder, branch or base would hold: refuse the pair up front (#3245).
  if (copyOptions.copyLegacyDefaults && (worktreeOptions.folderName !== undefined || worktreeOptions.branchName !== undefined || worktreeOptions.branchFrom !== undefined)) {
    throw tagError(new Error(
      'Copying the project\'s legacy defaults can\'t be combined with a folder name, branch name or branch to start from. '
      + 'Create the agent first, then copy them from the project\'s settings.',
    ), 'validation');
  }
  const handle = await beginDurableCreation(projectPath, {
    ...worktreeOptions,
    ...(copyOptions.creationRequestId && { creationRequestId: copyOptions.creationRequestId }),
    name, color, model, useWorktree, orchestrator, mcpIds, mcpConfigs,
    ...(typeof access === 'boolean' ? { freeAgentMode: access } : access !== undefined ? { access } : {}),
  }, { keepFailedRecord: false, ...copyOptions, emitEvents: !!copyOptions.creationRequestId });
  // The caller gets the error, so a failed agent leaves no record behind.
  return handle.done;
}

/**
 * `beforeCommit` runs after the read, right before the new order is accepted
 * (the cache update in writeAgents happens synchronously after it); throwing
 * there leaves the order unchanged.
 */
export async function reorderDurable(projectPath: string, orderedIds: string[], beforeCommit?: () => void): Promise<DurableAgentConfig[]> {
  const agents = await readAgents(projectPath);
  const byId = new Map(agents.map((a) => [a.id, a]));
  const result: DurableAgentConfig[] = [];
  for (const id of orderedIds) {
    const agent = byId.get(id);
    if (agent) {
      result.push(agent);
      byId.delete(id);
    }
  }
  // Append any agents not in orderedIds (shouldn't happen, but safe)
  for (const agent of byId.values()) {
    result.push(agent);
  }
  beforeCommit?.();
  await writeAgents(projectPath, result);
  return result;
}

async function renameDurableGuardedInner(projectPath: string, agentId: string, newName: string): Promise<void> {
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent) return;
  agent.name = newName;
  await writeAgents(projectPath, agents, false, undefined, undefined, { agentId, fields: ['name'] });
}

async function updateDurableInner(
  projectPath: string,
  agentId: string,
  updates: { name?: string; color?: string; icon?: string | null; emoji?: string | null },
  writePrecondition?: AgentConfigWritePrecondition,
): Promise<void> {
  const entry = await readAgentsEntry(projectPath);
  if (writePrecondition?.prepare) await writePrecondition.prepare();
  writePrecondition?.check();
  const agents = writePrecondition ? cloneAgents(entry.agents) : entry.agents;
  const agent = writePrecondition ? agents.find(row => row.id === agentId) : entry.agentsById.get(agentId);
  if (!agent) return;
  const iconDirectory = path.join(app.getPath('home'), app.isPackaged ? '.clubhouse' : '.clubhouse-dev', 'agent-icons');
  const cleanupIcon = updates.icon !== undefined || updates.emoji !== undefined ? captureIconCleanup(iconDirectory, agentId, [
    { file: agentsConfigPath(projectPath), rows: value => Array.isArray(value) && value.every(isAgentRecord) ? value : undefined },
    { file: agentsBackupPath(projectPath), optional: true, rows: value => Array.isArray(value) && value.every(isAgentRecord) ? value : undefined },
  ], () => { const entry = configCache.get(projectPath); return !!entry && !entry.pendingFlush && !entry.dirty; }) : undefined;
  const auditBefore = pickAudited(agent, AGENT_IDENTITY_AUDIT_CATALOG);
  if (updates.name !== undefined) agent.name = updates.name;
  if (updates.color !== undefined) agent.color = updates.color;
  if (updates.icon !== undefined) {
    if (updates.icon === null || updates.icon === '') {
      delete agent.icon;
    } else {
      agent.icon = updates.icon;
    }
  }
  if (updates.emoji !== undefined) {
    if (updates.emoji === null || updates.emoji === '') {
      delete agent.emoji;
    } else {
      agent.emoji = updates.emoji;
      // Emoji and image icon are mutually exclusive — clear image when emoji is set
      delete agent.icon;
    }
  }
  await writeAgents(projectPath, agents, false, undefined, undefined, { agentId, fields: [...Object.keys(updates), ...(updates.emoji ? ['icon'] : [])] }, writePrecondition);
  writePrecondition?.committed?.();
  if (cleanupIcon) { await flushAgentConfig(projectPath); await cleanupIcon(); }
  await auditChanges('agent', 'agent', agentId, auditBefore, pickAudited(agent, AGENT_IDENTITY_AUDIT_CATALOG), AGENT_IDENTITY_AUDIT_CATALOG);
}

async function deleteDurableGuardedInner(projectPath: string, agentId: string, report?: (outcome: NonNullable<DeleteResult['branch']>) => void): Promise<void> {
  await assertDeleteReview(projectPath, agentId);
  const legacy = legacyPatchScope.getStore(); legacy?.check(projectPath, agentId);
  // Deleting an agent that is still being created stops the creation, which
  // cleans up after itself. If it finished just before the stop took effect,
  // the record is still there and is deleted below like any other (#2226).
  const admission = patchRemovalAdmission(); admission?.();
  if (admission && activeCreations.has(agentId)) throw new Error('patch_active_creation_not_supported');
  await stopDurableCreation(projectPath, agentId);
  const { agents: originalAgents, agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  legacy?.check(projectPath, agentId, agent ?? null);
  if (!agent) { if (admission) throw new PatchRemovalError({ state: 'already_absent', gone: true, effects: [] }); return; }

  if (agent.creation?.state === 'creating' && !activeCreations.has(agentId) && isCreationOwnedElsewhere(agent.creation)) {
    throw new Error(`${agent.name} can't be deleted because it is still being created in another Clubhouse window`);
  }

  await assertDeleteReview(projectPath, agentId);
  admission?.();
  const selected = selectedPatchRemoval(projectPath, agent);
  const progress = selected && new PatchRemovalProgress(selected);
  const membership = { projectPath, agentIds: [agentId, ...originalAgents.filter(row => isLocalHelperOf(row, agentId) && !isDisposedAgent(row)).map(row => row.id)].sort() };
  const branch = agent.worktreePath ? await removeAgentWorktree(projectPath, agent, progress) : undefined;
  const stillCurrent = progress?.stillCurrent(membership);

  // Re-read: the cache may have been replaced while git ran.
  const liveAgents = await readAgents(projectPath);
  legacy?.checkMembership(projectPath, agentId, liveAgents.find(row => row.id === agentId));
  stillCurrent?.(); progress?.checkRow(liveAgents.find(row => row.id === agentId));
  const agents = progress?.options.commitMembership ? cloneAgents(liveAgents) : liveAgents;
  if (progress && JSON.stringify([agentId, ...agents.filter(row => isLocalHelperOf(row, agentId) && !isDisposedAgent(row)).map(row => row.id)].sort()) !== JSON.stringify(membership.agentIds)) throw new Error('patch_local_membership_changed');
  const released: string[] = [];
  noteDeleteReviewEffect();
  const changed = releaseHelpersOf(agents.filter((a) => a.id !== agentId), agentId, released);
  if (progress?.options.commitMembership) await progress.options.commitMembership(progress.options.original, membership, liveAgents, changed);
  else await writeAgents(projectPath, changed);
  if (legacy) legacy.membership = true;
  progress?.acknowledged(membership); stillCurrent?.();
  dropGrantRequestsFor(agentId);
  helpersEnded([agentId, ...released]);
  forgetDelivery(agentId);
  if (!legacy) await releaseForeignHelpersOf(projectPath, agentId, progress);
  // Its chat can't be opened any more, so nothing can show its images (#2828)
  // or its conversations (#4485).
  assertRemoteManagementAuthority();
  await removeAgentChatMedia(agentId);
  await removeAgentTranscripts(agentId);
  stillCurrent?.(); progress?.finished();
  if (branch) report?.(branch);
}

/** Remove an agent's worktree, its branch and any leftover directory, and then what was recorded about its files. */
/**
 * `admitted` is the folder as the caller's checks saw it; without it, as it is
 * now. Nothing is removed once another folder has taken its place.
 */
async function removeAgentWorktree(
  projectPath: string, agent: DurableAgentConfig, progress?: PatchRemovalProgress, admitted?: WorktreeWitness | null,
): Promise<DeleteResult['branch']> {
  const witness = admitted !== undefined ? admitted : agent.worktreePath ? await witnessWorktree(agent.worktreePath) : null;
  try {
    return await removeAgentWorktreeFiles(projectPath, agent, witness, progress);
  } finally {
    // Only drops it when that worktree is really gone.
    await forgetDeliveredFiles(witness);
  }
}

async function removeAgentWorktreeFiles(
  projectPath: string, agent: DurableAgentConfig, witness: WorktreeWitness | null, progress?: PatchRemovalProgress,
): Promise<DeleteResult['branch']> {
  const worktreePath = agent.worktreePath;
  if (!worktreePath) return;
  const agentId = agent.id;
  // Non-project controller helpers use an isolated non-git scratch dir under `<baseDir>/dispatcher-helpers/<helperId>` (#4749).
  if (agent.controllerHelper && !agent.targetProjectPath && !agent.branch) {
    if (isInsideDispatcherHelpersDir(worktreePath) && await pathExists(worktreePath)) {
      await assertDeleteReview(projectPath, agentId);
      noteDeleteReviewEffect();
      assertRemoteManagementAuthority();
      await assertSameWorktree(witness, worktreePath, { goneIsFine: true });
      await fsp.rm(worktreePath, { recursive: true, force: true });
    }
    return;
  }
  const gitRoot = agent.controllerHelper && agent.targetProjectPath ? agent.targetProjectPath : projectPath;
  const legacy = legacyPatchScope.getStore(); legacy?.check(projectPath, agentId, agent);
  // Branch disposition must use the original fields, not a live row changed while removal awaited.
  const branchAgent = progress ? Object.freeze({ ...agent }) : agent;
  const hasGit = await isInsideGitRepo(gitRoot);
  await assertDeleteReview(projectPath, progress ? progress.options.original.agentId : agent.id);
  await assertSameWorktree(witness, worktreePath, { goneIsFine: true });
  if (progress) {
    const outcome = await removeOriginalPatchWorktree(progress.options, patchRemovalEffects(hasGit));
    progress.removed(outcome);
    if (outcome.state !== 'observed') throw new PatchRemovalError(outcome);
    if (hasGit && branchAgent.branch) await deleteAgentBranch(gitRoot, branchAgent, value => { progress.branch(value); }, () => {
      progress.options.current(); progress.options.beforeBranch?.(progress.options.original); progress.options.current();
    }, true);
    return progress.snapshot().branch;
  }
  if (hasGit) {
    if (!legacy) noteDeleteReviewEffect();
    try {
      if (legacy) await patchRemovalEffects(true).gitRemove!(legacy.original, () => legacy.beforeEffect(projectPath, agentId));
      else await stepUnderFlow('clubhouse.git.worktree_remove', () => execGitFileAsync(['worktree', 'remove', '--force', '--', worktreePath], gitRoot));
    } catch (err) {
      // A stale prepared export cannot be converted into recursive fallback removal.
      if (legacy) { legacy.observe(); if (!legacy.attempts) throw err; if (!legacy.removalObserved) legacy.beforeFallback(); }
      appLog('core:agent-config', 'warn', 'Git worktree removal failed, will clean up manually', {
        meta: {
          agentId, worktreePath,
          error: err instanceof Error ? err.message : String(err),
        },
      });
    }
    legacy?.observe();
  }

  // Remove the folder if it is still there. A failure (EBUSY on Windows)
  // throws before the branch goes, so a half-removed agent keeps its branch.
  if (await pathExists(worktreePath)) {
    await assertDeleteReview(projectPath, agentId);
    legacy?.beforeEffect(projectPath, agentId);
    noteDeleteReviewEffect();
    assertRemoteManagementAuthority();
    await assertSameWorktree(witness, worktreePath, { goneIsFine: true, folderOnly: true });
    await fsp.rm(worktreePath, { recursive: true, force: true });
    legacy?.observe();
  }
  if (legacy && !legacy.removalObserved) throw new LegacyPlainPatchError('legacy_patch_removal_not_observed');

  // Remove the enclosing `<baseDir>/dispatcher-helpers/<helperId>` directory for project-targeted controller helpers.
  if (agent.controllerHelper) {
    const enclosing = path.dirname(worktreePath);
    if (isInsideDispatcherHelpersDir(enclosing) && await pathExists(enclosing)) {
      // Only an empty folder goes: anything in it now was not part of the worktree just removed.
      await fsp.rmdir(enclosing).catch(() => { /* telemetry-exempt: it still holds something */ });
    }
  }

  // Delete the branch only if Clubhouse created it, it has not moved and it is
  // not checked out anywhere (#2226). Never throws; a kept branch is logged.
  if (hasGit && agent.branch) {
    let outcome: DeleteResult['branch'];
    if (legacy) await deleteAgentBranch(gitRoot, agent, (value) => { outcome = value; legacy.branch = value; }, () => legacy.check(projectPath, agentId, agent), true);
    else await deleteAgentBranch(gitRoot, agent, (value) => { outcome = value; });
    return outcome;
  }
}

function parseStatusLine(line: string): GitStatusFile {
  const xy = line.substring(0, 2);
  const filePath = line.substring(3);
  const staged = xy[0] !== ' ' && xy[0] !== '?';
  return { path: filePath, status: xy.trim(), staged };
}

function parseLogLine(line: string): GitLogEntry | null {
  // format: hash|shortHash|subject|author|date
  const parts = line.split('|');
  if (parts.length < 5) return null;
  return {
    hash: parts[0],
    shortHash: parts[1],
    subject: parts.slice(2, -2).join('|'), // subject may contain |
    author: parts[parts.length - 2],
    date: parts[parts.length - 1],
  };
}

export async function getWorktreeStatus(projectPath: string, agentId: string, alsoDeletedBranches: string[] = []): Promise<WorktreeStatus> {
  const agentsById = new Map((await peekDurableConfigs(projectPath)).map((agent) => [agent.id, agent]));
  const agent = agentsById.get(agentId);
  if (!agent) {
    return { isValid: false, branch: '', uncommittedFiles: [], unpushedCommits: [], hasRemote: false };
  }

  // Non-worktree agents have no worktree to inspect
  if (!agent.worktreePath) {
    return { isValid: false, branch: '', uncommittedFiles: [], unpushedCommits: [], hasRemote: false };
  }

  // Fails closed like the dispose checks (#2245): a check that can't run is
  // reported as such, never as a clean or already-removed worktree.
  const wt = agent.worktreePath;
  const branch = agent.branch || '';
  const [wtExists, wtGitExists] = await Promise.all([
    pathExists(wt),
    pathExists(path.join(wt, '.git')),
  ]);
  const nothing = { branch, uncommittedFiles: [] as GitStatusFile[], unpushedCommits: [] as GitLogEntry[], hasRemote: false };
  const couldNotCheck = (why: string, err: unknown): WorktreeStatus => {
    const error = errorText(err);
    appLog('core:agent-config', 'warn', 'Could not check worktree before delete', { meta: { agentId, error } });
    return { isValid: wtExists, ...nothing, ...(!wtExists && { worktreeMissing: true }), checkError: `${why}: ${error}` };
  };
  if (wtExists && !wtGitExists) {
    return couldNotCheck('its folder is not a git worktree', new Error(`${wt} has no .git`));
  }
  if (!wtExists) {
    try {
      // No worktree and no repository: nothing on disk to lose.
      if (!(await probeGitWorkTree(projectPath))) return { isValid: false, ...nothing };
    } catch (err) {
      return couldNotCheck("couldn't read the project's repository", err);
    }
  }
  // With the folder gone, the branch is checked from the project.
  const cwd = wtExists ? wt : projectPath;

  // Clubhouse's own config in the worktree is not the agent's work.
  const [statusResult, commitsResult] = await Promise.allSettled([
    wtExists ? uncommittedPorcelain(wt) : Promise.resolve([] as string[]),
    (async () => {
      const { refs, own } = await refsDeletedWith(agent, cwd, wtExists);
      if (refs.length === 0) return null;
      const { range, hasRemote } = await lostCommitsRange(refs, [...own, ...alsoDeletedBranches], cwd);
      const logOut = await execGitFileAsync(['log', '--format=%H|%h|%s|%an|%ai', ...range], cwd);
      const commits = logOut.trim().split('\n').filter(Boolean)
        .map(parseLogLine)
        .filter((e): e is GitLogEntry => e !== null);
      return { commits, hasRemote };
    })(),
  ]);
  if (statusResult.status === 'rejected') return couldNotCheck("couldn't read its uncommitted files", statusResult.reason);
  if (commitsResult.status === 'rejected') return couldNotCheck("couldn't list the commits deleting it would lose", commitsResult.reason);
  // The worktree folder and the branch are both gone already.
  if (!commitsResult.value) return { isValid: false, ...nothing };

  return {
    isValid: true,
    branch,
    uncommittedFiles: statusResult.value.map(parseStatusLine),
    unpushedCommits: commitsResult.value.commits,
    hasRemote: commitsResult.value.hasRemote,
    ...(!wtExists && { worktreeMissing: true }),
  };
}

/**
 * Takes credentials out of git or hook output before it reaches a dialog, a
 * phone or a log: userinfo in a URL, auth headers, token-shaped strings and
 * `password=`-style pairs.
 */
export function redactGitOutput(text: string): string {
  return text
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1***@')
    .replace(/\b(authorization:\s*(?:basic|bearer|token)\s+)\S+/gi, '$1***')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,})/g, '***')
    .replace(/\b(password|passwd|pwd|token|secret|api[_-]?key|access[_-]?key)(\s*[=:]\s*)\S+/gi, '$1$2***');
}

/** git's own explanation of a failed command (its stderr, else the error message), redacted. */
function gitFailureText(err: unknown): string {
  const stderr = (err as { stderr?: unknown } | null)?.stderr;
  const text = (typeof stderr === 'string' && stderr.trim()) || (err instanceof Error ? err.message : String(err));
  const redacted = redactGitOutput(text.trim());
  return redacted.length > 600 ? `${redacted.slice(0, 600)}…` : redacted;
}

/** What saveWorktreeBeforeDelete did, so a caller can say what happened. */
interface SavedBeforeDelete {
  committed: boolean;
  /** The branch was pushed; false only when there is no remote to push to. */
  pushed: boolean;
}

const SAVE_CONFLICT_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

function execGitLiteralAsync(args: string[], cwd: string, maxBuffer?: number): Promise<string> {
  assertAgentMutationAuthority();
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      { cwd, encoding: 'utf-8', maxBuffer, env: { ...process.env, GIT_LITERAL_PATHSPECS: '1' } },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });
}

function execGitBufferAsync(args: string[], cwd: string, maxBuffer = MAX_SESSION_CONFIG_BYTES + 1024, literal = false): Promise<Buffer> {
  assertAgentMutationAuthority();
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        encoding: 'buffer' as const,
        maxBuffer,
        ...(literal ? { env: { ...process.env, GIT_LITERAL_PATHSPECS: '1' } } : {}),
      },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
      },
    );
  });
}

function execGitStdinAsync(args: string[], cwd: string, input: string, maxBuffer = SAVE_MAX_BUFFER): Promise<string> {
  assertAgentMutationAuthority();
  return new Promise((resolve, reject) => {
    const child = execFile('git', args, { cwd, encoding: 'utf-8', maxBuffer }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
    child.stdin?.on('error', () => {
      // telemetry-exempt: git exit status is reported by execFile callback.
    });
    child.stdin?.end(input);
  });
}

interface PorcelainZEntry {
  x: string;
  y: string;
  statusCode: string;
  path: string;
  origPath?: string;
}

function parsePorcelainZEntries(raw: string): PorcelainZEntry[] {
  const parts = raw.split('\0');
  const out: PorcelainZEntry[] = [];
  for (let i = 0; i < parts.length; ) {
    const entry = parts[i++];
    if (!entry || entry.length < 4 || entry[2] !== ' ') continue;
    const x = entry[0];
    const y = entry[1];
    const statusCode = entry.slice(0, 2).trim();
    const filePath = entry.slice(3);
    const origPath = (x === 'R' || x === 'C' || y === 'R' || y === 'C') ? parts[i++] : undefined;
    out.push({ x, y, statusCode, path: filePath, ...(origPath ? { origPath } : {}) });
  }
  return out;
}

function withinWorktree(rootReal: string, targetReal: string): boolean {
  return targetReal === rootReal || targetReal.startsWith(rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep);
}

async function readWorktreeTreeBlob(wt: string, ref: string, rel: string): Promise<{ mode: string; oid: string; raw: Buffer } | null> {
  let raw: string;
  try {
    raw = await execGitLiteralAsync(['ls-tree', '-z', '-l', ref, '--', rel], wt, SAVE_MAX_BUFFER);
  } catch {
    // Missing ref (e.g. unborn HEAD) means absent; any other error fails closed.
    try {
      const verified = (await execGitFileAsync(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], wt)).trim();
      if (!/^[0-9a-f]{40,64}$/i.test(verified)) return null;
    } catch {
      // telemetry-exempt: missing revision (e.g. unborn HEAD) means no committed file at ref.
      return null;
    }
    throw new SessionConfigRefusalError('session_config_git_read_failed', rel);
  }
  const items = raw.split('\0').filter(Boolean);
  if (items.length === 0) return null;
  const match = /^(\d+) (blob|tree|commit) ([0-9a-f]{40,64})\s+(\d+|-)\t([\s\S]+)$/.exec(items[0]);
  if (!match || match[5] !== rel || match[2] !== 'blob' || (match[1] !== '100644' && match[1] !== '100755')) {
    throw new SessionConfigRefusalError('session_config_unsupported_mode', rel);
  }
  const size = Number(match[4]);
  if (!Number.isSafeInteger(size) || size > MAX_SESSION_CONFIG_BYTES) {
    throw new SessionConfigRefusalError('session_config_too_large', rel);
  }
  try {
    const bytes = await execGitBufferAsync(['cat-file', 'blob', match[3]], wt, MAX_SESSION_CONFIG_BYTES + 1024);
    return { mode: match[1], oid: match[3], raw: bytes };
  } catch {
    throw new SessionConfigRefusalError('session_config_git_read_failed', rel);
  }
}

async function readWorktreeIndexEntries(wt: string, rel: string): Promise<Array<{ mode: string; oid: string; stage: string }>> {
  let raw: string;
  try {
    raw = await execGitLiteralAsync(['ls-files', '--stage', '-z', '--', rel], wt, SAVE_MAX_BUFFER);
  } catch {
    throw new SessionConfigRefusalError('session_config_git_read_failed', rel);
  }
  const entries: Array<{ mode: string; oid: string; stage: string }> = [];
  for (const item of raw.split('\0').filter(Boolean)) {
    const match = /^(\d+) ([0-9a-f]{40,64}) (\d+)\t([\s\S]+)$/.exec(item);
    if (match && match[4] === rel) entries.push({ mode: match[1], oid: match[2], stage: match[3] });
  }
  return entries;
}

async function readWorktreeDiskSessionFile(wt: string, rel: string): Promise<{ mode: string; raw: Buffer } | null> {
  const full = path.join(wt, ...rel.split('/'));
  let stat: fs.Stats;
  try {
    stat = await fsp.lstat(full);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw new SessionConfigRefusalError('session_config_unreadable', rel);
  }
  if (stat.isSymbolicLink()) {
    throw new SessionConfigRefusalError('session_config_symlink', rel);
  }
  if (!stat.isFile()) {
    throw new SessionConfigRefusalError('session_config_unsupported_type', rel);
  }
  try {
    const [realRoot, realFull] = await Promise.all([fsp.realpath(wt), fsp.realpath(full)]);
    if (!withinWorktree(realRoot, realFull)) {
      throw new SessionConfigRefusalError('session_config_outside_worktree', rel);
    }
  } catch (err) {
    if (err instanceof SessionConfigRefusalError) throw err;
    throw new SessionConfigRefusalError('session_config_unreadable', rel);
  }
  if (stat.size > MAX_SESSION_CONFIG_BYTES) {
    throw new SessionConfigRefusalError('session_config_too_large', rel);
  }
  try {
    const raw = await fsp.readFile(full);
    const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
    const mode = stat.mode & 0o111 ? '100755' : '100644';
    return { mode, raw: bytes };
  } catch {
    throw new SessionConfigRefusalError('session_config_unreadable', rel);
  }
}

type SaveSessionConfigOp =
  | { kind: 'remove'; path: string }
  | { kind: 'restore-head'; path: string; mode: string; oid: string }
  | { kind: 'stage-sanitized'; path: string; mode: string; content: string };

/**
 * Inspect and classify every changed or staged session config file in `wt` BEFORE
 * any git object is written, index is modified, branch is created, or push runs.
 * Fails closed (`SessionConfigRefusalError`) on any malformed, over-bound,
 * binary, symlinked, conflicted, or unclassifiable session config file.
 */
async function planWorktreeSessionConfigSave(wt: string): Promise<{ ops: SaveSessionConfigOp[] }> {
  const [statusRaw, stagedListRaw] = await Promise.all([
    execGitFileAsync(['status', '--porcelain', '-z', '--untracked-files=all', '--ignore-submodules=none'], wt, SAVE_MAX_BUFFER),
    execGitFileAsync(['ls-files', '--stage', '-z', '--', ...SESSION_CONFIG_LIST_SPECS], wt, SAVE_MAX_BUFFER),
  ]);

  const statusEntries = parsePorcelainZEntries(statusRaw);
  const candidatePaths = new Set<string>();
  const statusByPath = new Map<string, PorcelainZEntry>();

  for (const entry of statusEntries) {
    statusByPath.set(entry.path, entry);
    if (isSessionConfigPath(entry.path)) candidatePaths.add(entry.path);
    if (entry.origPath && isSessionConfigPath(entry.origPath)) {
      candidatePaths.add(entry.origPath);
      if (!isSessionConfigPath(entry.path)) {
        // Guard against renaming a session config file to a non-session-config name.
        const destDisk = await readWorktreeDiskSessionFile(wt, entry.path);
        const destChecked = filterSessionConfigSide(entry.origPath, destDisk?.raw ?? null);
        if (destChecked.kind === 'refuse') {
          throw new SessionConfigRefusalError(destChecked.reason, entry.path);
        }
        if (destChecked.kind === 'omit' || destChecked.kind === 'replace') {
          throw new SessionConfigRefusalError('session_config_renamed', entry.path);
        }
      }
    }
  }

  for (const item of stagedListRaw.split('\0').filter(Boolean)) {
    const match = /^(\d+) ([0-9a-f]{40,64}) (\d+)\t([\s\S]+)$/.exec(item);
    if (match && isSessionConfigPath(match[4])) candidatePaths.add(match[4]);
  }

  const ops: SaveSessionConfigOp[] = [];
  for (const rel of candidatePaths) {
    const statusRow = statusByPath.get(rel);
    if (statusRow && SAVE_CONFLICT_CODES.has(statusRow.statusCode)) {
      throw new SessionConfigRefusalError('session_config_conflicted', rel);
    }

    const stagedEntries = await readWorktreeIndexEntries(wt, rel);
    if (stagedEntries.length > 1 || stagedEntries.some((e) => e.stage !== '0')) {
      throw new SessionConfigRefusalError('session_config_conflicted', rel);
    }

    const headEntry = await readWorktreeTreeBlob(wt, 'HEAD', rel);
    const headChecked = filterSessionConfigSide(rel, headEntry?.raw ?? null);
    if (headChecked.kind === 'refuse') {
      throw new SessionConfigRefusalError(headChecked.reason, rel);
    }

    if (stagedEntries.length === 1 && stagedEntries[0].oid !== headEntry?.oid) {
      if (stagedEntries[0].mode !== '100644' && stagedEntries[0].mode !== '100755') {
        throw new SessionConfigRefusalError('session_config_unsupported_mode', rel);
      }
      const sizeText = (await execGitFileAsync(['cat-file', '-s', stagedEntries[0].oid], wt)).trim();
      if (!/^\d+$/.test(sizeText) || Number(sizeText) > MAX_SESSION_CONFIG_BYTES) {
        throw new SessionConfigRefusalError('session_config_too_large', rel);
      }
      const stagedRaw = await execGitBufferAsync(['cat-file', 'blob', stagedEntries[0].oid], wt, MAX_SESSION_CONFIG_BYTES + 1024);
      const stagedChecked = filterSessionConfigSide(rel, stagedRaw);
      if (stagedChecked.kind === 'refuse') {
        throw new SessionConfigRefusalError(stagedChecked.reason, rel);
      }
    }

    const disk = await readWorktreeDiskSessionFile(wt, rel);
    const reconciled = reconcileSessionConfigDiff(rel, headEntry?.raw ?? null, disk?.raw ?? null);
    if (reconciled.kind === 'refuse') {
      throw new SessionConfigRefusalError(reconciled.reason, rel);
    }

    if (disk === null) {
      if (headEntry !== null || stagedEntries.length > 0) {
        ops.push({ kind: 'remove', path: rel });
      }
      continue;
    }

    if (!reconciled.changed) {
      if (headEntry !== null) {
        if (stagedEntries.length !== 1 || stagedEntries[0].oid !== headEntry.oid || stagedEntries[0].mode !== headEntry.mode) {
          ops.push({ kind: 'restore-head', path: rel, mode: headEntry.mode, oid: headEntry.oid });
        }
      } else if (stagedEntries.length > 0) {
        ops.push({ kind: 'remove', path: rel });
      }
      continue;
    }

    if (!reconciled.afterPresent) {
      ops.push({ kind: 'remove', path: rel });
      continue;
    }

    const mode = process.platform === 'win32' ? (headEntry?.mode ?? '100644') : disk.mode;
    ops.push({ kind: 'stage-sanitized', path: rel, mode, content: reconciled.modified });
  }

  return { ops };
}

/**
 * Verify every session config file in `ref`'s tree can be classified safely
 * (regular blob, within size limit, valid UTF-8, sanitizer does not refuse).
 */
async function assertTreeSessionConfigClassifiable(wt: string, ref: string): Promise<void> {
  let treeRaw = '';
  try {
    treeRaw = await execGitFileAsync(['ls-tree', '-r', '-z', '-l', '--full-tree', ref], wt, SAVE_MAX_BUFFER);
  } catch {
    // telemetry-exempt: missing/unborn ref has no tree entries to check.
    return;
  }
  for (const item of treeRaw.split('\0').filter(Boolean)) {
    const match = /^(\d+) (blob|tree|commit) ([0-9a-f]{40,64})\s+(\d+|-)\t([\s\S]+)$/.exec(item);
    if (!match || !isSessionConfigPath(match[5])) continue;
    const rel = match[5];
    if (match[2] !== 'blob' || (match[1] !== '100644' && match[1] !== '100755')) {
      throw new SessionConfigRefusalError('session_config_unsupported_mode', rel);
    }
    const size = Number(match[4]);
    if (!Number.isSafeInteger(size) || size > MAX_SESSION_CONFIG_BYTES) {
      throw new SessionConfigRefusalError('session_config_too_large', rel);
    }
    const bytes = await execGitBufferAsync(['cat-file', 'blob', match[3]], wt, MAX_SESSION_CONFIG_BYTES + 1024);
    const checked = filterSessionConfigSide(rel, bytes);
    if (checked.kind === 'refuse') {
      throw new SessionConfigRefusalError(checked.reason, rel);
    }
  }
}

/**
 * Before pushing to a remote, verify no unpushed commit reachable from `targetRef`
 * (every commit not already on `origin`, or all of `targetRef`'s history when
 * `origin` has no refs) contains Clubhouse-generated or unclassifiable session
 * config. Never rewrites history; fails closed so the push and delete stop cleanly.
 */
async function assertNoUnpushedSessionConfigCommits(
  wt: string,
  targetRef = 'HEAD',
): Promise<void> {
  if (!targetRef || targetRef.startsWith('-') || targetRef.includes(':')) {
    throw new SessionConfigRefusalError('session_config_git_read_failed');
  }
  let logRaw = '';
  try {
    logRaw = await execGitFileAsync(
      ['log', '-m', '--format=%x1e%H', '--name-only', '-z', targetRef, '--not', '--remotes=origin', '--', ...SESSION_CONFIG_LIST_SPECS],
      wt,
      SAVE_MAX_BUFFER,
    );
  } catch {
    // Missing ref (e.g. unborn HEAD) has no commits to push; any other git failure fails closed.
    try {
      const verified = (await execGitFileAsync(['rev-parse', '--verify', '--quiet', `${targetRef}^{commit}`], wt)).trim();
      if (!/^[0-9a-f]{40,64}$/i.test(verified)) return;
    } catch {
      // telemetry-exempt: unborn HEAD or nonexistent ref has no commits to push.
      return;
    }
    throw new SessionConfigRefusalError('session_config_git_read_failed');
  }
  if (!logRaw) return;
  const checkedPairs = new Set<string>();
  for (const record of logRaw.split('\x1e').filter(Boolean)) {
    const fields = record.split('\0').filter(Boolean);
    const commitSha = fields[0]?.trim();
    if (!commitSha || !/^[0-9a-f]{40,64}$/i.test(commitSha)) continue;
    for (const rel of fields.slice(1)) {
      const cleanRel = rel.replace(/^\n+/, '');
      if (!cleanRel || !isSessionConfigPath(cleanRel)) continue;
      const pairKey = `${commitSha}\0${cleanRel}`;
      if (checkedPairs.has(pairKey)) continue;
      checkedPairs.add(pairKey);
      const entry = await readWorktreeTreeBlob(wt, commitSha, cleanRel);
      if (!entry) continue;
      const checked = filterSessionConfigSide(cleanRel, entry.raw);
      if (checked.kind !== 'unchanged') {
        throw new SessionConfigRefusalError(
          checked.kind === 'refuse' ? checked.reason : 'session_config_in_unpushed_commit',
          cleanRel,
        );
      }
    }
  }
}

/**
 * Commits everything in the worktree and pushes it, before a delete that
 * removes the worktree (#4348). Throws, leaving the worktree alone, unless the
 * work is safe: Clubhouse-generated session config is filtered out before any
 * git object is created or staged, unclassifiable session config fails closed,
 * "nothing to commit" is read from the index, never from a failed commit, and
 * any post-commit residual must be strictly Clubhouse-owned session config.
 * A failed push throws too, so the caller keeps the agent.
 */
async function saveWorktreeBeforeDelete(
  wt: string,
  agent: DurableAgentConfig,
  options: { commitMessage: string; branch?: string },
): Promise<SavedBeforeDelete> {
  const stage = async (args: string[], failure: string): Promise<string> => {
    try {
      return await execGitFileAsync(args, wt, SAVE_MAX_BUFFER);
    } catch (err) {
      throw new Error(`${failure}: ${gitFailureText(err)}`);
    }
  };
  const stageLiteral = async (args: string[], failure: string): Promise<string> => {
    try {
      return await execGitLiteralAsync(args, wt, SAVE_MAX_BUFFER);
    } catch (err) {
      throw new Error(`${failure}: ${gitFailureText(err)}`);
    }
  };

  const branch = options.branch ?? agent.branch;
  const remoteOut = await stage(['remote'], "Couldn't list the worktree's remotes");
  const hasRemote = Boolean(remoteOut.trim());

  // Fail closed BEFORE creating any git object, modifying the index, or pushing.
  const plan = await planWorktreeSessionConfigSave(wt);
  if (hasRemote) {
    await assertNoUnpushedSessionConfigCommits(wt, 'HEAD');
  }

  await stage(['add', '-A', '--', '.', ...SESSION_CONFIG_EXCLUDE_SPECS], "Couldn't stage the agent's changes");
  for (const op of plan.ops) {
    if (op.kind === 'remove') {
      await stageLiteral(['update-index', '--force-remove', '--', op.path], "Couldn't stage the agent's changes");
    } else if (op.kind === 'restore-head') {
      await stage(['update-index', '--add', '--cacheinfo', `${op.mode},${op.oid},${op.path}`], "Couldn't stage the agent's changes");
    } else {
      let oid: string;
      try {
        oid = (await execGitStdinAsync(['hash-object', '-w', '--stdin'], wt, op.content)).trim();
      } catch (err) {
        throw new Error(`Couldn't stage the agent's changes: ${gitFailureText(err)}`);
      }
      await stage(['update-index', '--add', '--cacheinfo', `${op.mode},${oid},${op.path}`], "Couldn't stage the agent's changes");
    }
  }

  // --ignore-submodules=none: a diff/status.ignoreSubmodules setting must not hide a gitlink or a dirty submodule.
  const staged = await stage(['diff', '--cached', '--name-only', '-z', '--ignore-submodules=none'], "Couldn't read the agent's staged changes");
  const committed = staged.length > 0;

  // On a detached HEAD a commit would be on no branch and go with the worktree,
  // and so would earlier detached commits (a retry after one, say). Checked on
  // every save, before committing, whether or not this call commits.
  let onBranch = true;
  try {
    await execGitFileAsync(['symbolic-ref', '--quiet', 'HEAD'], wt);
  } catch {
    onBranch = false;
  }
  if (!onBranch) {
    if (committed) throw new Error('The worktree is not on a branch, so a commit of its changes would be lost with it. Check out a branch in it first');
    // The agent's own branch can be deleted with it, so it doesn't count.
    const doomed = ownsAgentBranch(agent) && agent.branch ? `refs/heads/${agent.branch}` : undefined;
    const holders = await stage(['for-each-ref', '--contains', 'HEAD', '--format=%(refname)', 'refs/heads', 'refs/remotes'],
      "Couldn't check which branches hold the worktree's commit");
    if (!holders.split('\n').map((ref) => ref.trim()).some((ref) => ref && ref !== doomed)) {
      throw new Error('The worktree is not on a branch and its current commit is on no other branch, so it would be lost with it. Check out a branch in it first');
    }
  }
  if (committed) await stage(['commit', '-m', options.commitMessage], "Couldn't commit the agent's changes");

  const left = await stage(['status', '--porcelain', '-z', '--untracked-files=all', '--ignore-submodules=none'], "Couldn't check the worktree after committing");
  if (left.length > 0) {
    const remaining = parsePorcelainZEntries(left);
    let uncommittedCount = 0;
    for (const entry of remaining) {
      if (!isSessionConfigPath(entry.path) || (entry.origPath && !isSessionConfigPath(entry.origPath))) {
        uncommittedCount++;
        continue;
      }
      if (SAVE_CONFLICT_CODES.has(entry.statusCode) || (entry.x !== ' ' && entry.x !== '?')) {
        uncommittedCount++;
        continue;
      }
      const newHead = await readWorktreeTreeBlob(wt, 'HEAD', entry.path);
      const newDisk = await readWorktreeDiskSessionFile(wt, entry.path);
      const verified = reconcileSessionConfigDiff(entry.path, newHead?.raw ?? null, newDisk?.raw ?? null);
      if (verified.kind === 'refuse') {
        throw new SessionConfigRefusalError(verified.reason, entry.path);
      }
      if (verified.changed) {
        uncommittedCount++;
      }
    }
    if (uncommittedCount > 0) {
      throw new Error(`${uncommittedCount === 1 ? '1 change was' : `${uncommittedCount} changes were`} still uncommitted after the commit`);
    }
  }

  if (!hasRemote) return { committed, pushed: false };
  // A branch read back from agents.json predates strict names; never let
  // one be read as an option or a src:dst refspec.
  if (!branch || branch.startsWith('-') || branch.includes(':')) {
    throw new Error(`The work is committed locally, but ${branch ? `the branch name "${branch}"` : 'the agent has no branch name that'} can't be pushed`);
  }
  try {
    await execGitFileAsync(['push', '-u', '--', 'origin', branch], wt);
  } catch (pushErr) {
    const isCleanupBranch = options.branch !== undefined;
    appLog('core:agent-config', 'warn', `Push failed during ${isCleanupBranch ? 'cleanup-branch deletion' : 'delete-commit-push'}; delete stopped`, {
      meta: {
        agentId: agent.id,
        ...(isCleanupBranch ? { cleanupBranch: branch } : { branch }),
        error: redactGitOutput(pushErr instanceof Error ? pushErr.message : String(pushErr)),
      },
    });
    throw new Error(`${committed ? `Committed to ${branch} locally, but the push failed` : `Pushing ${branch} failed`}: ${gitFailureText(pushErr)}`);
  }
  return { committed, pushed: true };
}

/** "Committed, pushed, and deleted" and its variants for what actually happened. */
function savedDeleteMessage(saved: SavedBeforeDelete, cleanupBranch?: string): string {
  if (cleanupBranch) {
    if (!saved.committed) return `Nothing new to commit; ${cleanupBranch} kept${saved.pushed ? ' and pushed' : ''}, agent deleted`;
    return `Saved to ${cleanupBranch}${saved.pushed ? '' : ' locally (no remote to push to)'} and deleted`;
  }
  if (!saved.committed) return saved.pushed ? 'Nothing to commit; pushed and deleted' : 'Nothing to commit; deleted';
  return saved.pushed ? 'Committed, pushed, and deleted' : 'Committed locally (no remote to push to) and deleted';
}

/** Room for a long file list from `git add`/`status`; execFile's default is 1 MB. */
const SAVE_MAX_BUFFER = 64 * 1024 * 1024;

/** A save failure as the delete result's message: git's reason, then what was kept. */
function saveRefusedMessage(reason: string, extra = ''): string {
  return `${reason.replace(/[.\s]+$/, '')}. Nothing was deleted; the agent and its worktree files are kept.${extra}`;
}

async function deleteCommitAndPushGuardedInner(projectPath: string, agentId: string): Promise<DeleteResult> {
  // Mid-create there is no finished worktree to save; deleting cancels the creation (#2226).
  if (isDurableCreationActive(agentId)) {
    await deleteDurable(projectPath, agentId);
    return { ok: true, message: 'Creation cancelled' };
  }
  const { agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent) return { ok: false, message: 'Agent not found' };

  const wt = agent.worktreePath;
  if (!wt) {
    await deleteDurable(projectPath, agentId);
    return { ok: true, message: 'Deleted (no worktree)' };
  }

  let saved: SavedBeforeDelete;
  try {
    saved = await saveWorktreeBeforeDelete(wt, agent, { commitMessage: 'Save work before deletion' });
  } catch (err: any) {
    appLog('core:agent-config', 'error', 'Failed to commit during agent deletion', {
      meta: { agentId, error: err.message },
    });
    return { ok: false, message: saveRefusedMessage(err.message || 'Failed to commit') };
  }

  await deleteDurable(projectPath, agentId);
  return { ok: true, message: savedDeleteMessage(saved) };
}

/**
 * The branch an agent's work is saved to before deletion: `<name>/cleanup`.
 * Names can be renamed freely after creation, so when that is not a valid
 * branch name this falls back to the standby branch's prefix, then the id.
 */
export function cleanupBranchFor(agent: Pick<DurableAgentConfig, 'id' | 'name' | 'branch'>): string {
  const standbyPrefix = agent.branch?.endsWith('/standby') ? agent.branch.slice(0, -'/standby'.length) : undefined;
  for (const prefix of [agent.name, standbyPrefix, agent.id]) {
    if (!prefix) continue;
    const candidate = `${prefix}/cleanup`;
    if (!validateAgentGitName(candidate, 'branch')) return candidate;
  }
  return 'clubhouse-agent/cleanup';
}

async function deleteWithCleanupBranchGuardedInner(projectPath: string, agentId: string): Promise<DeleteResult> {
  // Mid-create there is no finished worktree to save; deleting cancels the creation (#2226).
  if (isDurableCreationActive(agentId)) {
    await deleteDurable(projectPath, agentId);
    return { ok: true, message: 'Creation cancelled' };
  }
  const { agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent) return { ok: false, message: 'Agent not found' };

  const wt = agent.worktreePath;
  if (!wt) {
    await deleteDurable(projectPath, agentId);
    return { ok: true, message: 'Deleted (no worktree)' };
  }

  const cleanupBranch = cleanupBranchFor(agent);

  let onCleanupBranch = false;
  let saved: SavedBeforeDelete;
  try {
    // Preflight session config classification before creating or switching branches.
    await planWorktreeSessionConfigSave(wt);
    let existingCleanupBranch = false;
    try {
      const tip = (await execGitFileAsync(['rev-parse', '--verify', '--quiet', `refs/heads/${cleanupBranch}^{commit}`], wt)).trim();
      existingCleanupBranch = /^[0-9a-f]{40,64}$/i.test(tip);
    } catch {
      // telemetry-exempt: cleanup branch does not exist yet.
    }
    const preflightRemote = (await execGitFileAsync(['remote'], wt, SAVE_MAX_BUFFER)).trim();
    if (existingCleanupBranch) {
      await assertTreeSessionConfigClassifiable(wt, `refs/heads/${cleanupBranch}`);
      if (preflightRemote) {
        await assertNoUnpushedSessionConfigCommits(wt, `refs/heads/${cleanupBranch}`);
      }
    } else if (preflightRemote) {
      await assertNoUnpushedSessionConfigCommits(wt, 'HEAD');
    }

    // Create and checkout cleanup branch
    try {
      await execGitFileAsync(['checkout', '-b', cleanupBranch], wt);
    } catch {
      // Branch may exist, try just checking out
      try {
        await execGitFileAsync(['checkout', cleanupBranch], wt);
      } catch (err) {
        throw new Error(`Couldn't switch to ${cleanupBranch}: ${gitFailureText(err)}`);
      }
    }
    onCleanupBranch = true;

    saved = await saveWorktreeBeforeDelete(wt, agent, {
      commitMessage: 'Cleanup: save work before agent deletion',
      branch: cleanupBranch,
    });
  } catch (err: any) {
    appLog('core:agent-config', 'error', 'Failed to create cleanup branch during agent deletion', {
      meta: { agentId, error: err.message },
    });
    // Left on the cleanup branch: its files are intact there, and switching back could fail too.
    const where = onCleanupBranch ? ` The worktree is now on ${cleanupBranch}.` : '';
    return { ok: false, message: saveRefusedMessage(err.message || 'Failed to create cleanup branch', where) };
  }

  await deleteDurable(projectPath, agentId);
  return { ok: true, message: savedDeleteMessage(saved, cleanupBranch) };
}

interface LegacyPatchScope {
  original: Readonly<OriginalPatchRemovalTarget>;
  savePath: string; attempts: number; removalObserved: boolean; membership: boolean;
  branch?: DeleteResult['branch'];
  check(projectPath: string, agentId: string, row?: DurableAgentConfig | null): void;
  beforeEffect(projectPath: string, agentId: string): void;
  beforeFallback(): void;
  observe(): void;
  checkMembership(projectPath: string, agentId: string, row?: DurableAgentConfig): void;
}
const legacyPatchScope = new AsyncLocalStorage<LegacyPatchScope>();
function legacyRefuse(code: string): never { throw new LegacyPlainPatchError(code); }
function legacySaveContext(): void {
  if (hasDeleteReview()) legacyRefuse('legacy_patch_guarded_context_unsupported');
}
function legacyPatchFailure(error: unknown, scope?: LegacyPatchScope): DeleteResult {
  const refused = legacyPlainPatchRefusal(error);
  appLog('core:agent-config', 'info', 'Plain patch deletion refused', { meta: { reason: refused.code } });
  const disposition = scope?.membership ? 'The worktree was removed and its agent record changed; later cleanup did not finish.'
    : scope?.removalObserved ? 'Worktree removal was observed; agent membership cleanup remains pending.'
      : scope?.attempts ? 'Removal was attempted; the original worktree disposition is unknown.' : 'Nothing was stopped or deleted.';
  return { ok: false, message: `${refused.message} ${disposition} Any saved patch was kept.`, ...(scope?.branch && { branch: structuredClone(scope.branch) }) };
}
const legacyIdentity = (directory: string) => {
  const stat = fs.lstatSync(directory, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink()) return legacyRefuse('legacy_patch_original_directory_changed');
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
};
const legacyGitMarker = (file: string) => {
  const stat = fs.lstatSync(file, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isFile() && !stat.isDirectory()) return legacyRefuse('legacy_patch_git_identity_changed');
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${stat.isFile() ? `${stat.size}:${stat.mode}:${stat.mtimeNs}:${stat.ctimeNs}` : ''}`;
};

/** Main-private preflight for the local save-patch path. It grants no new producer authority. */
async function captureLegacySaveContext(projectPath: string, agentId: string, expected?: Readonly<DurableAgentConfig>, readOnly = false, originalWindowCurrent: () => void = () => {}) {
  legacySaveContext(); originalWindowCurrent();
  await assertDeleteReview(projectPath, agentId); originalWindowCurrent();
  if (process.platform === 'win32') legacyRefuse('legacy_patch_platform_unsupported');
  if (isDurableCreationActive(agentId)) legacyRefuse('legacy_patch_creation_in_progress');
  // A producer must not trigger mutable loading/recovery of unrelated rows.
  const cached = peekCachedDurableConfigs(projectPath), originalEntry = configCache.get(projectPath);
  if (cached.state !== 'loaded' || !originalEntry || !cached.current()) legacyRefuse('legacy_patch_loaded_cache_required');
  const registry = projectRegistryMutationState();
  if (registry.pending) legacyRefuse('legacy_patch_registration_changed');
  if (!cached.current()) legacyRefuse('legacy_patch_original_row_changed');
  const agent = originalEntry.agentsById.get(agentId);
  if (cached.agents.filter(row => row.id === agentId).length !== 1 || JSON.stringify(cached.agents.find(row => row.id === agentId)) !== JSON.stringify(agent)) legacyRefuse('legacy_patch_original_row_changed');
  if (expected && JSON.stringify(agent) !== JSON.stringify(expected)) legacyRefuse('legacy_patch_original_row_changed');
  if (!agent || isDisposedAgent(agent) || agent.creation?.state === 'creating' || !agent.worktreePath) legacyRefuse('legacy_patch_finished_worktree_required');
  const original = cloneAgent(agent!), root = original.worktreePath!;
  if (!path.isAbsolute(root) || !original.createdAt) legacyRefuse('legacy_patch_finished_worktree_required');
  const targetIdentity = legacyIdentity(root), targetMarkerPath = path.join(root, '.git'), targetMarker = legacyGitMarker(targetMarkerPath);
  const markerPath = path.join(projectPath, '.git'), markerIdentity = legacyGitMarker(markerPath);
  const parents = new Map<string, string>();
  for (let directory = path.dirname(root), depth = 0; ; directory = path.dirname(directory), depth++) {
    if (depth > 128) legacyRefuse('legacy_patch_namespace_limit'); parents.set(directory, legacyIdentity(directory));
    if (directory === path.dirname(directory)) break;
  }
  const parentsCurrent = () => { for (const [directory, identity] of parents) if (legacyIdentity(directory) !== identity) legacyRefuse('legacy_patch_original_directory_changed'); };
  const registration = agentRegistry.get(agentId);
  const runtimeIdentity = (value: typeof registration) => JSON.stringify(value && [value.projectPath, value.cwd, value.orchestrator, value.runtime, value.nonce]);
  const originalRuntimeIdentity = runtimeIdentity(registration);
  const runtimeCurrent = () => {
    if (isDurableCreationActive(agentId) || isAgentRunning(agentId) || agentRegistry.get(agentId) !== registration
      || runtimeIdentity(agentRegistry.get(agentId)) !== originalRuntimeIdentity) legacyRefuse('legacy_patch_stopped_original_required');
    for (const [id, registered] of agentRegistry.getAllRegistrations()) {
      if (!registered.cwd) continue;
      const relative = path.relative(root, registered.cwd);
      if ((!relative || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) && isAgentRunning(id)) legacyRefuse('legacy_patch_stopped_original_required');
    }
  };
  runtimeCurrent();
  if (readOnly) { if (originalEntry.dirty || originalEntry.pendingFlush || originalEntry.flushTimer) legacyRefuse('legacy_patch_loaded_cache_required'); }
  else await flushAgentConfig(projectPath);
  runtimeCurrent();
  if (!cached.current() || configCache.get(projectPath) !== originalEntry || JSON.stringify(originalEntry.agentsById.get(agentId)) !== JSON.stringify(original)) legacyRefuse('legacy_patch_original_row_changed');
  const currentRegistry = projectRegistryMutationState();
  if (currentRegistry.pending || currentRegistry.generation !== registry.generation) legacyRefuse('legacy_patch_registration_changed');
  const budget = createReadOnlyMetadataBudget(), observations: Array<{ current(): boolean }> = [];
  const registryRead = readReadOnlyPrimaryMetadata(getBaseDirPath(), 'projects.json', { budget }); observations.push(registryRead.receipt);
  const raw = registryRead.raw as { version?: unknown; projects?: unknown };
  const projects: unknown = Array.isArray(raw) ? raw : raw?.version === 1 ? raw.projects : undefined;
  if (!Array.isArray(projects) || projects.length > 31 || projects.some(row => !row || typeof row.id !== 'string' || typeof row.path !== 'string' || !path.isAbsolute(row.path))
    || new Set(projects.map(row => row.id)).size !== projects.length || new Set(projects.map(row => row.path)).size !== projects.length
    || projects.filter(row => row.path === projectPath).length !== 1) legacyRefuse('legacy_patch_registration_unavailable');
  for (const project of projects) {
    const relative = path.relative(root, fs.realpathSync(project.path));
    if (!relative || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) legacyRefuse('legacy_patch_source_contains_registered_project');
  }
  let count = 0; const ids = new Set<string>();
  for (const project of projects as Array<{ id: string; path: string }>) {
    const read = readReadOnlyPrimaryMetadata(project.path, '.clubhouse/agents.json', { budget }); observations.push(read.receipt);
    const rows = read.raw;
    if (!Array.isArray(rows) || !rows.every(isAgentRecord) || (count += rows.length) > 5_000) legacyRefuse('legacy_patch_inventory_unavailable');
    for (const row of rows) { if (ids.has(row.id)) legacyRefuse('legacy_patch_inventory_unavailable'); ids.add(row.id); }
    if (project.path === projectPath && JSON.stringify(rows) !== JSON.stringify(originalEntry.agents)) legacyRefuse('legacy_patch_original_row_changed');
    if (rows.some(row => row.parentAgentId === agentId && (row.parentProjectPath ?? project.path) === projectPath)) legacyRefuse('legacy_patch_helpers_not_represented');
  }
  let live = true, originalRemovalObserved = false;
  const current = () => {
    originalWindowCurrent(); runtimeCurrent(); const state = projectRegistryMutationState();
    parentsCurrent();
    if (legacyGitMarker(markerPath) !== markerIdentity) legacyRefuse('legacy_patch_git_identity_changed');
    if (!originalRemovalObserved && (legacyIdentity(root) !== targetIdentity || legacyGitMarker(targetMarkerPath) !== targetMarker)) legacyRefuse('legacy_patch_original_directory_changed');
    if (!live || state.pending || state.generation !== registry.generation || cached.state !== 'loaded' || !cached.current()
      || observations.some(receipt => !receipt.current())) legacyRefuse('legacy_patch_original_source_changed');
  };
  current();
  if (await fsp.realpath(root) !== path.resolve(root)) legacyRefuse('legacy_patch_original_directory_changed'); current();
  const pinnedBase = await captureLegacyPatchBase(root, original.branch, original.branchStartSha, current); current();
  const base = pinnedBase.base;
  const projectCommon = (await readOnlyGit(projectPath, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).toString().trim(); current();
  const targetCommon = (await readOnlyGit(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).toString().trim(); current();
  if (await fsp.realpath(projectCommon) !== await fsp.realpath(targetCommon)) legacyRefuse('legacy_patch_git_identity_changed'); current();
  current();
  return { projectPath, agentId, original, root, base, projectCommon, targetIdentity, projects: projects.map(project => project.path), parentsCurrent,
    current, beforeSource: () => { current(); if (!originalRemovalObserved) pinnedBase.current(); },
    observedRemoval: () => { originalRemovalObserved = true; }, retire: () => { live = false; } };
}

export async function captureLegacySavePreviewSource(projectPath: string, agentId: string, originalWindowCurrent: () => void = () => {}) {
  const context = await captureLegacySaveContext(projectPath, agentId, undefined, true, originalWindowCurrent);
  const ignored = await captureLegacyIgnoredSource(context.root, context.beforeSource);
  const source = await readDeletePatchReviewSource(context.root, context.beforeSource, ignored);
  context.beforeSource(); source.current();
  return { context, ignored, source };
}
type LegacySavePreviewSource = Awaited<ReturnType<typeof captureLegacySavePreviewSource>>;
const legacySavePreview = new AsyncLocalStorage<{ source: LegacySavePreviewSource; current(): void; admit(): void }>();
/** Only the local original-window preview handler creates this private scope. */
export function withLegacySavePreview<T>(source: LegacySavePreviewSource, current: () => void, operation: () => Promise<T>, admit: () => void = current) {
  current(); source.context.beforeSource(); source.source.current();
  return legacySavePreview.run({ source, current, admit }, operation);
}

/** Main-private preflight for local Save; preview data is main-owned, never renderer authority. */
export async function prepareLegacySaveAsPatch(projectPath: string, agentId: string, savePath: string, expected?: Readonly<DurableAgentConfig>) {
  legacySaveContext();
  const preview = legacySavePreview.getStore();
  const context = preview?.source.context ?? await captureLegacySaveContext(projectPath, agentId, expected);
  const { original, root, base, projectCommon, targetIdentity, projects, parentsCurrent } = context;
  if (context.projectPath !== projectPath || context.agentId !== agentId || expected && JSON.stringify(expected) !== JSON.stringify(original)) legacyRefuse('legacy_patch_original_row_changed');
  const current = () => { preview?.current(); context.beforeSource(); };
  current();
  const ignored = preview?.source.ignored ?? await captureLegacyIgnoredSource(root, current);
  if (!preview && ignored.summary.files + ignored.summary.folders > 0) legacyRefuse('legacy_patch_ignored_preview_required');
  if (preview) preview.source.source.current();
  let used = false;
  const prepared = await prepareLegacyPlainPatch(root, base, current, projects, ignored); current();
  if (await fsp.realpath(projectCommon) !== prepared.commonDir || original.branch !== prepared.branch) legacyRefuse('legacy_patch_git_identity_changed'); current();
  const saved = await prepared.save(savePath); current();
  const scope: LegacyPatchScope = {
    original: Object.freeze({ projectPath, agentId, createdAt: original.createdAt, path: root, branch: original.branch,
      head: prepared.head, registration: createHash('sha256').update(JSON.stringify([projectPath, original])).digest('hex') }),
    savePath, attempts: 0, removalObserved: false, membership: false,
    check(targetProject, targetAgent, row) {
      current(); parentsCurrent(); saved.assertSavedSync();
      if (targetProject !== projectPath || targetAgent !== agentId || row !== undefined && JSON.stringify(row) !== JSON.stringify(original)) legacyRefuse('legacy_patch_original_row_changed');
    },
    beforeEffect(targetProject, targetAgent) { scope.check(targetProject, targetAgent); if (scope.removalObserved) legacyRefuse('legacy_patch_effect_replay_refused'); saved.assertBeforeEffectSync(); if (!scope.attempts) preview?.admit(); if (legacyIdentity(root) !== targetIdentity) legacyRefuse('legacy_patch_original_directory_changed'); scope.attempts++; },
    beforeFallback() { scope.check(projectPath, agentId); saved.assertBeforeEffectSync(); if (legacyIdentity(root) !== targetIdentity) legacyRefuse('legacy_patch_original_directory_changed'); },
    observe() {
      parentsCurrent();
      try { if (legacyIdentity(root) !== targetIdentity) legacyRefuse('legacy_patch_original_directory_changed'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; scope.removalObserved = true; if (scope.attempts) context.observedRemoval(); }
      scope.check(projectPath, agentId);
    },
    checkMembership(targetProject, targetAgent, row) { scope.check(targetProject, targetAgent, row ?? null); if (!scope.removalObserved || !scope.attempts) legacyRefuse('legacy_patch_removal_not_observed'); },
  };
  return {
    current: () => { scope.check(projectPath, agentId); saved.assertBeforeEffectSync(); },
    failure: (error: unknown) => legacyPatchFailure(error, scope),
    async run<T>(operation: () => Promise<T>): Promise<T> {
      legacySaveContext();
      scope.check(projectPath, agentId); if (used) legacyRefuse('legacy_patch_preparation_already_used'); used = true;
      try { return await legacyPatchScope.run(scope, operation); }
      finally { context.retire(); }
    },
  };
}

async function deleteSaveAsPatchGuardedInner(projectPath: string, agentId: string, savePath: string): Promise<DeleteResult> {
  const originalScope = legacyPatchScope.getStore();
  try {
    legacySaveContext();
    if (!originalScope) {
      const prepared = await prepareLegacySaveAsPatch(projectPath, agentId, savePath);
      return await prepared.run(() => deleteSaveAsPatchGuardedInner(projectPath, agentId, savePath));
    }
    originalScope.check(projectPath, agentId);
    if (originalScope.savePath !== savePath) legacyRefuse('legacy_patch_destination_changed');
    let branch: DeleteResult['branch'];
    await deleteDurable(projectPath, agentId, value => { branch = value; });
    if (!originalScope.removalObserved || !originalScope.membership) legacyRefuse('legacy_patch_cleanup_unconfirmed');
    return { ok: true, message: `Patch saved to ${savePath}`, ...(branch && { branch }) };
  } catch (error) {
    return legacyPatchFailure(error, originalScope);
  }
}

async function deleteForceGuardedInner(projectPath: string, agentId: string): Promise<DeleteResult> {
  try {
    const agent = await getDurableConfig(projectPath, agentId);
    let branch: DeleteResult['branch'];
    await deleteDurable(projectPath, agentId, (value) => { branch = value; });
    return { ok: true, message: agent?.worktreePath ? 'Deleted the agent and its worktree' : 'Deleted the agent', ...(branch && { branch }) };
  } catch (err: any) {
    return { ok: false, message: err.message || 'Failed to force delete' };
  }
}

async function deleteUnregisterGuardedInner(projectPath: string, agentId: string): Promise<DeleteResult> {
  // "Remove from list" keeps the files, which a creation in progress cannot promise (#2226).
  const creating = creationInProgressResult(agentId);
  if (creating) return creating;
  const agents = await readAgents(projectPath);
  const creatingElsewhere = agents.find((a) => a.id === agentId);
  if (creatingElsewhere?.creation?.state === 'creating' && isCreationOwnedElsewhere(creatingElsewhere.creation)) {
    return { ok: false, message: 'The agent is still being created in another Clubhouse window' };
  }
  const filtered = agents.filter((a) => a.id !== agentId);
  const released: string[] = [];
  await assertDeleteReview(projectPath, agentId);
  noteDeleteReviewEffect();
  await writeAgents(projectPath, releaseHelpersOf(filtered, agentId, released));
  if (filtered.length < agents.length) dropGrantRequestsFor(agentId);
  helpersEnded([agentId, ...released]);
  forgetDelivery(agentId);
  await releaseForeignHelpersOf(projectPath, agentId);
  // Only when it was in this project: chat files are keyed by agent id alone (#2828, #4485).
  if (filtered.length < agents.length) {
    await removeAgentChatMedia(agentId);
    await removeAgentTranscripts(agentId);
  }
  const agent = agents.find((a) => a.id === agentId);
  return { ok: true, message: 'Removed from agents list (files left on disk)', ...(agent?.branch && { branch: { status: 'kept' as const, reason: 'worktree kept' } }) };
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
 * Release the live helpers of a deleted agent so none is left pointing at a
 * parent that no longer exists. Callers that want the helpers disposed do that
 * first through resolveHelpersForDelete; this is the safe fallback for every
 * other delete path (remote, plugins). Returns `agents` with copies where
 * something changed.
 */
function releaseHelpersOf(agents: DurableAgentConfig[], deletedId: string, released?: string[]): DurableAgentConfig[] {
  return releaseHelpers(agents, deletedId, (agent) => isLocalHelperOf(agent, deletedId), released);
}

/** A live helper of `parentId` whose parent is in the same project. */
function isLocalHelperOf(agent: DurableAgentConfig, parentId: string): boolean {
  return agent.parentAgentId === parentId && !agent.parentProjectPath;
}

/** `released` collects the ids let go, for {@link helpersEnded} once the result is written. */
function releaseHelpers(
  agents: DurableAgentConfig[],
  deletedId: string,
  isHelper: (agent: DurableAgentConfig) => boolean,
  released: string[] = [],
): DurableAgentConfig[] {
  const result = agents.map((agent) => {
    if (!isHelper(agent) || isDisposedAgent(agent)) return agent;
    released.push(agent.id);
    const copy = { ...agent };
    clearHelperLink(copy);
    return copy;
  });
  if (released.length > 0) {
    appLog('core:agent-config', 'info', `Kept ${released.length} helper(s) of a deleted agent as ordinary agents`, {
      meta: { deletedId, released },
    });
  }
  return released.length > 0 ? result : agents;
}

/**
 * The cross-project half of releaseHelpersOf (#2511): release the live direct
 * helpers of a deleted agent that live in other projects. Best-effort: a
 * project that can't be written is logged and left as it is.
 */
async function releaseForeignHelpersOf(projectPath: string, deletedId: string, progress?: PatchRemovalProgress): Promise<void> {
  const { listHelpersEverywhere } = await import('./helper-index');
  const homeKey = await projectKey(projectPath);
  const byProject = new Map<string, Set<string>>();
  for (const { projectPath: helperPath, config } of await listHelpersEverywhere(projectPath, deletedId)) {
    if (await projectKey(helperPath) === homeKey) continue;
    const ids = byProject.get(helperPath) ?? new Set<string>();
    ids.add(config.id);
    byProject.set(helperPath, ids);
  }
  for (const [helperPath, ids] of byProject) {
    try {
      const released: string[] = [];
      const membership = { projectPath: helperPath, agentIds: [...ids].sort() };
      const stillCurrent = progress?.stillCurrent(membership);
      const agents = await readAgents(helperPath);
      stillCurrent?.();
      if (progress && agents.some(agent => ids.has(agent.id) && (agent.parentAgentId !== deletedId || !agent.parentProjectPath || path.resolve(agent.parentProjectPath) !== path.resolve(projectPath)))) throw new Error('patch_foreign_membership_changed');
      const changed = releaseHelpers(progress?.options.commitMembership ? cloneAgents(agents) : agents, deletedId, (agent) => ids.has(agent.id), released);
      if (progress?.options.commitMembership) await progress.options.commitMembership(progress.options.original, membership, agents, changed);
      else await writeAgents(helperPath, changed);
      progress?.acknowledged(membership); stillCurrent?.();
      helpersEnded(released);
    } catch (err) {
      if (progress) throw err;
      // telemetry-exempt: logged; the helper stays linked to a parent that is gone and can be released by hand.
      appLog('core:agent-config', 'warn', 'Failed to release helpers in another project', {
        meta: { deletedId, helperProject: helperPath, error: errorText(err) },
      });
    }
  }
}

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
 * The agent's parent, or null for a top-level agent or a parent that no
 * longer exists. A parent in another project (#2511) is read from there.
 */
export async function getParentAgent(projectPath: string, agentId: string): Promise<DurableAgentConfig | null> {
  const agentsById = new Map((await peekDurableConfigs(projectPath)).map((agent) => [agent.id, agent]));
  const agent = agentsById.get(agentId);
  const parentId = agent?.parentAgentId;
  if (!parentId) return null;
  if (agent.parentProjectPath) {
    // A removed or moved project has no parent to read; don't load it.
    return await pathExists(agent.parentProjectPath) ? getDurableConfig(agent.parentProjectPath, parentId) : null;
  }
  return agentsById.get(parentId) ?? null;
}

/**
 * Make `agentId` a helper of `parentAgentId`, or a top-level agent when the
 * parent is null. Rejects self-parenting, unknown agents, cycles and disposed
 * agents on either side. `disposable` is set alongside when given; releasing
 * a helper always clears it.
 */
async function setParentAgentGuardedInner(
  projectPath: string,
  agentId: string,
  parentAgentId: string | null,
  options: { disposable?: boolean } = {},
): Promise<void> {
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent) throw new AgentNotFoundError();
  if (isDisposedAgent(agent)) throw new Error('A disposed agent cannot change parent');
  const releasing = parentAgentId === null && !!agent.parentAgentId;
  if (parentAgentId === null) {
    clearHelperLink(agent);
  } else {
    const error = parentLinkError(agents, agentId, parentAgentId);
    if (error) throw new Error(error);
    if (isDisposedAgent(agentsById.get(parentAgentId))) throw new Error('A disposed agent cannot be a parent');
    agent.parentAgentId = parentAgentId;
    delete agent.parentProjectPath;
    if (options.disposable !== undefined) {
      if (options.disposable) agent.disposable = true;
      else delete agent.disposable;
    }
  }
  await writeAgents(projectPath, agents);
  if (releasing) helpersEnded([agentId]);
}

/** Parameters for atomically reassigning a helper's managing orchestrator (#5888). */
export interface TransferHelperParentParams {
  expectedParentId: string;
  newParentId: string;
  /** The new manager's project path; stored as `parentProjectPath` only when it differs from the helper's project. */
  newParentProjectPath: string;
  /** Optional predicate run under `withAgentActivity` right before committing; return a refusal reason to abort. */
  guard?: (agent: Readonly<DurableAgentConfig>) => string | null;
}

/**
 * Atomically reassign a helper's managing orchestrator (`parentAgentId` and
 * `parentProjectPath`) without touching its worktree, branch, session or files
 * (#5888). Serialized under `withAgentActivity` so concurrent config edits,
 * wakes or disposals cannot interleave.
 */
async function transferHelperParentGuardedInner(
  projectPath: string,
  helperId: string,
  params: TransferHelperParentParams,
): Promise<DurableAgentConfig> {
  const { expectedParentId, newParentId, newParentProjectPath, guard } = params;
  const sameProject = await isSameProject(projectPath, newParentProjectPath);
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(helperId);
  if (!agent) throw new Error('Helper not found');
  if (isDisposedAgent(agent)) throw new Error('A disposed helper cannot be transferred');
  if (!agent.parentAgentId) throw new Error('Only helper agents can be transferred');
  if (agent.scribe === true) throw new Error('A Scribe helper cannot be transferred');
  if (agent.controllerHelper === true) throw new Error('A Dispatcher controller helper cannot be transferred');
  if (agent.parentAgentId !== expectedParentId) {
    throw new Error('Helper ownership changed while preparing the transfer');
  }
  if (agent.creation?.state === 'creating') {
    throw new Error('A helper that is still being created cannot be transferred');
  }
  if (agent.creation?.state === 'failed') {
    throw new Error('A helper that failed to create cannot be transferred');
  }
  if (newParentId === helperId) {
    throw new Error('A helper cannot be its own parent');
  }
  if (sameProject) {
    const error = parentLinkError(agents, helperId, newParentId);
    if (error) throw new Error(error);
    if (isDisposedAgent(agentsById.get(newParentId))) {
      throw new Error('A disposed agent cannot manage helpers');
    }
  }
  if (guard) {
    const refusal = guard(agent);
    if (refusal) throw new Error(refusal);
  }
  agent.parentAgentId = newParentId;
  if (sameProject) delete agent.parentProjectPath;
  else agent.parentProjectPath = newParentProjectPath;
  await writeAgents(projectPath, agents);
  return cloneAgent(agent);
}

/**
 * Record how a helper's parent took its work (#2229, #5883). Only a live helper
 * of `parentAgentId` can be handed off. Automatically captures the helper
 * worktree's current HEAD SHA when readable and stores an optional validated
 * `landingCommit` hint. The hand-off record alone is never disposal proof.
 * Returns the stored record. Never disposes.
 */
export async function setHelperHandoff(
  projectPath: string,
  helperId: string,
  parentAgentId: string,
  handoff: { how: HelperHandoffHow; note: string; landingCommit?: string },
): Promise<HelperHandoff> {
  if (!HELPER_HANDOFF_HOWS.includes(handoff.how)) throw new Error(`Unknown handoff: ${String(handoff.how)}`);
  let landingCommit: string | undefined;
  if (handoff.landingCommit !== undefined) {
    const trimmed = handoff.landingCommit.trim();
    if (!LANDING_COMMIT_PATTERN.test(trimmed)) {
      throw new Error('Invalid landingCommit: must be a 7-64 character hex commit SHA');
    }
    landingCommit = trimmed.toLowerCase();
  }
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const helper = agentsById.get(helperId);
  if (!helper || helper.parentAgentId !== parentAgentId) throw new Error('Not a helper of this agent');
  if (isDisposedAgent(helper)) throw new Error(`${helper.name} was already deleted`);
  let headSha: string | undefined;
  const wt = helper.worktreePath;
  if (wt && await pathExists(path.join(wt, '.git'))) {
    try {
      const sha = (await execGitFileAsync(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], wt)).trim();
      if (SHA_PATTERN.test(sha)) headSha = sha.toLowerCase();
    } catch {
      // telemetry-exempt: HEAD SHA capture at hand-off is advisory and must never fail hand_off
    }
  }
  const record: HelperHandoff = {
    how: handoff.how,
    note: handoff.note,
    at: new Date().toISOString(),
    ...(headSha ? { headSha } : {}),
    ...(landingCommit ? { landingCommit } : {}),
  };
  helper.handoff = record;
  await writeAgents(projectPath, agents);
  return record;
}

/**
 * Store an agent's own orchestration policy fields (#2228), or clear them all
 * with undefined. Callers go through services/orchestration-policy.ts, which
 * validates, keeps the tool gate in sync and handles helpers on turn-off.
 */
async function setOrchestrationConfigInner(
  projectPath: string,
  agentId: string,
  config: OrchestrationPolicyConfig | undefined,
  precondition?: ManagedSetupCommitPrecondition,
  settingsUpdates?: DurableConfigUpdates,
  identity?: DurableSettingsIdentityPatch,
): Promise<void> {
  if (identity && (!settingsUpdates || !precondition)) throw new Error('Guarded mixed settings required');
  if (settingsUpdates) {
    await updateDurableConfigInner(projectPath, agentId, settingsUpdates, undefined, precondition, { config }, undefined, identity);
    return;
  }
  const scope = currentCreationGit();
  // Authority preparation can let a watcher invalidate a clean cache. Read
  // the mutation snapshot afterward so its disk baseline still precedes it.
  if (scope) await scope.assertCurrent();
  if (precondition) await precondition.prepare();
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent) throw new AgentNotFoundError();
  precondition?.check(agent);
  scope?.assertConsent();
  scope?.assertFilesystem();
  const before = scope ? cloneAgent(agent) : undefined;
  const persistenceBefore = precondition?.persistence ? cloneAgent(agent) : undefined;
  if (config && Object.keys(config).length > 0) agent.orchestration = { ...config };
  else delete agent.orchestration;
  await writeCreationMutation(projectPath, agents, agent, before, false, precondition?.accepted, precondition?.persistence, persistenceBefore, ['orchestration']);
}

/**
 * Clubhouse-managed agents (#2819): set or clear what an agent is built from.
 * Written only by services/managed-agents. Clearing leaves the files the last
 * managed start wrote, now the person's to manage. A missing agent throws.
 */
export interface ManagedSetupCommitPrecondition {
  prepare(): Promise<void>;
  check(agent: DurableAgentConfig): void;
  /** Private detached receipt, before synchronous listeners; never authority or a persistence claim. */
  accepted?(snapshot: Readonly<DurableAgentConfig>): void;
  /** Retained until this accepted dirty revision reaches the atomic primary rename. */
  persistence?: SettingsCommitPrecondition;
}

async function setManagedSetupInner(projectPath: string, agentId: string, setup: ManagedAgentSetup | null, precondition?: ManagedSetupCommitPrecondition): Promise<void> {
  const scope = currentCreationGit();
  // Preparation may let the file watcher replace the cache. Read the current
  // mutation snapshot afterward, then check and mutate without yielding.
  if (scope) await scope.assertCurrent();
  if (precondition) await precondition.prepare();
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent) throw new AgentNotFoundError();
  precondition?.check(agent);
  scope?.assertConsent();
  scope?.assertFilesystem();
  const before = scope ? cloneAgent(agent) : undefined;
  const persistenceBefore = precondition?.persistence ? cloneAgent(agent) : undefined;
  const managedBefore = managedAuditFields(agent);
  if (setup) {
    if (setup.version !== 1 && setup.version !== 2) throw new Error('Managed setup version is unsupported.');
    if (agent.managed && agent.managed.version !== 1 && agent.managed.version !== 2) throw new Error('Saved managed setup version is unsupported.');
    if (agent.managed?.plugins?.length && setup.plugins === undefined) throw new Error('Explicitly preserve or clear managed plugin selections.');
    const plugins = managedPluginSelections(setup.plugins);
    // Switched once, by hand or on its own: never switched automatically again, even after Stop managing (D59).
    if (!agent.managed && !agent.switchedToManagedAt) agent.switchedToManagedAt = new Date().toISOString();
    // The Clubhouse MCP part is in every managed setup and can't be left out: the Clubhouse MCP always runs.
    const mcps = setup.mcps.includes(CLUBHOUSE_MCP_PART_ID) ? [...setup.mcps] : [CLUBHOUSE_MCP_PART_ID, ...setup.mcps];
    agent.managed = {
      version: plugins.length ? 2 : 1, blocks: [...setup.blocks], skills: [...setup.skills], mcps,
      ...(plugins.length ? { plugins } : {}),
      ...(setup.templateId ? { templateId: setup.templateId } : {}),
      // Bookkeeping for Details (D90, D91): what start_helper changed, and who saved it when.
      ...(setup.helperChanges ? { helperChanges: { added: [...setup.helperChanges.added], removed: [...setup.helperChanges.removed] } } : {}),
      ...(setup.updatedAt ? { updatedAt: setup.updatedAt } : {}),
      ...(setup.updatedBy ? { updatedBy: setup.updatedBy } : {}),
    };
    // A saved persona or Clubhouse features off stays in the record (saved legacy values are never deleted):
    // nothing reads them while the agent is managed, and Switch to plain finds them as they were.
    // Switched, by hand or on its own: an earlier automatic switch's failure no longer applies (D59).
    delete agent.managedMigrationFailure;
  } else {
    delete agent.managed;
  }
  await writeCreationMutation(projectPath, agents, agent, before, activeCreations.get(agentId)?.deferWritesUntilReady, precondition?.accepted, precondition?.persistence, persistenceBefore, ['managed', 'switchedToManagedAt', 'managedMigrationFailure']);
  await auditChanges('agent', 'agent', agentId, managedBefore, managedAuditFields(agent), MANAGED_AUDIT_CATALOG);
}

/**
 * The automatic switch to managed (D59): record that it happened, that it
 * failed, or that the person dismissed the notice. Bookkeeping, not a
 * setting: the switch itself is audited by setManagedSetup. Written only by
 * services/managed-agents. A missing agent is a no-op.
 */
async function setManagedMigrationInner(
  projectPath: string,
  agentId: string,
  change: { migrated: ManagedMigration } | { failed: ManagedMigrationFailure } | { dismissed: true } | { layerCarriedAt: string },
): Promise<void> {
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent) return;
  if ('layerCarriedAt' in change) {
    agent.personaLayerCarriedAt = change.layerCarriedAt;
  } else if ('migrated' in change) {
    agent.managedMigration = { ...change.migrated };
    delete agent.managedMigrationFailure;
  } else if ('failed' in change) {
    agent.managedMigrationFailure = { ...change.failed };
  } else {
    if (!agent.managedMigration || agent.managedMigration.dismissed) return;
    agent.managedMigration = { ...agent.managedMigration, dismissed: true };
  }
  await writeAgents(projectPath, agents);
}

/**
 * A managed setup in the settings audit (D13): whether the agent is managed
 * and the template it came from as values; the part lists only as changed.
 * Part ids say nothing secret, but a list isn't a value to keep.
 */
const MANAGED_AUDIT_CATALOG: Readonly<Record<string, AuditKeyFormat>> = {
  managed: 'value',
  'managed.templateId': 'value',
  'managed.blocks': 'changed',
  'managed.skills': 'changed',
  'managed.mcps': 'changed',
  // Managing an agent clears these two.
  clubhouseFeatures: 'value',
  persona: 'value',
};

function managedAuditFields(agent: DurableAgentConfig): Record<string, unknown> {
  return {
    managed: !!agent.managed,
    'managed.templateId': agent.managed?.templateId,
    'managed.blocks': agent.managed?.blocks,
    'managed.skills': agent.managed?.skills,
    'managed.mcps': agent.managed?.mcps,
    clubhouseFeatures: agent.clubhouseFeatures,
    persona: agent.persona,
  };
}

/**
 * Unmanaged agents (#2893): false turns off Clubhouse hooks (status,
 * permission prompts). The Clubhouse MCP always runs, so it stays on.
 */
async function setClubhouseFeaturesInner(projectPath: string, agentId: string, on: boolean, precondition?: ManagedSetupCommitPrecondition): Promise<void> {
  if (precondition) await precondition.prepare();
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent) throw new AgentNotFoundError();
  if (agent.managed) throw new ManagedAgentClubhouseFeaturesError();
  precondition?.check(agent);
  const before = { clubhouseFeatures: agent.clubhouseFeatures };
  if (on) delete agent.clubhouseFeatures;
  else agent.clubhouseFeatures = false;
  await writeAgents(projectPath, agents);
  precondition?.accepted?.(cloneAgent(agent));
  await auditChanges('agent', 'agent', agentId, before, { clubhouseFeatures: agent.clubhouseFeatures }, { clubhouseFeatures: 'value' });
}

/** Serialized precondition checked under withAgentActivity before setHelperStartFields writes (#5260). */
export interface HelperStartFieldsGuard {
  /** Require `agent.parentAgentId === parentAgentId` and not disposed; otherwise skip the mutation. */
  parentAgentId?: string;
  /** Require `agent.pendingTask ?? null` to equal this exact value before mutating. */
  expectedPendingTask?: string | null;
  /** Require an additional predicate against the live record under withAgentActivity. */
  match?: (agent: Readonly<DurableAgentConfig>) => boolean;
}

/** What start_helper keeps on a helper (#2227). null clears a field; undefined leaves it. */
export interface HelperStartFields {
  pendingTask?: string | null;
  requestedAccess?: HelperRequestedAccess | null;
  /** What became of a context choice at the start, recorded on the helper's `routing`. */
  routingContext?: HelperContextStatus;
  /**
   * Auto re-routing on wake: switches an Auto helper's CLI/model/effort and
   * saves the new routing decision while keeping its worktree, branch and identity.
   * When the CLI changes, clears the previous CLI's resume session id and context choice.
   */
  reroute?: {
    orchestrator: OrchestratorId;
    model: string | null;
    effort: string | null;
    routing: HelperRouting;
  };
  /** Optional serialized precondition checked under withAgentActivity before writing (#5260). */
  guard?: HelperStartFieldsGuard;
}

/**
 * Record or clear the start_helper fields of a helper (#2227): the task it
 * has yet to receive and the access start asked for. A person's explicit Access
 * edit in updateDurableConfig also keeps requestedAccess in sync (#5260). A
 * missing agent or failed guard is a no-op returning false.
 */
async function setHelperStartFieldsInner(projectPath: string, agentId: string, fields: HelperStartFields): Promise<boolean> {
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const existing = agentsById.get(agentId);
  if (!existing) return false;
  if (fields.guard) {
    if (fields.guard.parentAgentId !== undefined && (existing.parentAgentId !== fields.guard.parentAgentId || isDisposedAgent(existing))) {
      return false;
    }
    if (fields.guard.expectedPendingTask !== undefined && (existing.pendingTask ?? null) !== fields.guard.expectedPendingTask) {
      return false;
    }
    if (fields.guard.match && !fields.guard.match(existing)) {
      return false;
    }
  }
  const agent = fields.reroute ? cloneAgent(existing) : existing;
  const nextAgents = fields.reroute ? agents.map((entry) => (entry === existing ? agent : entry)) : agents;
  const before = `${agent.pendingTask ?? ''}\0${agent.requestedAccess ?? ''}\0${agent.routing?.context.status ?? ''}`;
  if (fields.pendingTask !== undefined) {
    if (fields.pendingTask) agent.pendingTask = fields.pendingTask;
    else delete agent.pendingTask;
  }
  if (fields.requestedAccess !== undefined) {
    if (fields.requestedAccess) agent.requestedAccess = fields.requestedAccess;
    else delete agent.requestedAccess;
  }
  let reroutedCli: OrchestratorId | undefined;
  if (fields.reroute) {
    const { orchestrator, model, effort, routing } = fields.reroute;
    const previous = agent.orchestrator;
    const cliChanged = orchestrator !== previous;
    if (cliChanged) {
      // The new CLI can't resume the old one's session or use its context choice (#2593).
      delete agent.lastSessionId;
      delete agent.providerTransition;
      if (agent.contextWindow) {
        agent.contextWindowNotice = 'Cleared the saved context choice, because it was for another CLI.';
        delete agent.contextWindow;
      }
      if (previous) {
        for (const session of agent.sessionHistory ?? []) session.orchestrator ??= previous;
      }
      agent.orchestrator = orchestrator;
      reroutedCli = orchestrator;
    }
    if (model && model !== 'default') agent.model = model;
    else delete agent.model;
    if (effort) agent.effort = effort;
    else delete agent.effort;
    agent.routing = structuredClone(routing);
  }
  if (fields.routingContext && agent.routing) agent.routing = { ...agent.routing, context: { status: fields.routingContext } };
  if (!fields.reroute && `${agent.pendingTask ?? ''}\0${agent.requestedAccess ?? ''}\0${agent.routing?.context.status ?? ''}` === before) return true;
  await writeAgents(projectPath, nextAgents);
  if (reroutedCli) noteProviderSelection(agentId, reroutedCli);
  return true;
}

/**
 * Rows no longer live helpers: disposed, deleted, removed from the list or
 * released to ordinary agents. Auto stops holding a provider for them (#2887).
 * Called once writeAgents has accepted the change into the config cache, which
 * every reader sees from then on; the disk flush is scheduled, not awaited, so a
 * crash before it can bring the row back on launch. That is safe here: the
 * reservation was in memory and is gone after a restart too. Only these changes
 * release: a row missing from a listing proves nothing.
 */
function helpersEnded(ids: readonly string[]): void {
  for (const id of ids) forgetAutoHelper(id);
}

/** A released helper is an ordinary agent: drop its link and every start_helper field. */
function clearHelperLink(agent: DurableAgentConfig): void {
  delete agent.parentAgentId;
  delete agent.parentProjectPath;
  delete agent.disposable;
  delete agent.handoff;
  delete agent.pendingTask;
  delete agent.requestedAccess;
  delete agent.effort;
  delete agent.routing;
}

/** A `git rev-list --count` result. Any failure throws, so a check never reads as zero. */
async function gitCount(args: string[], cwd: string): Promise<number> {
  const out = await execGitFileAsync(args, cwd);
  const n = Number.parseInt(out.trim(), 10);
  if (!Number.isFinite(n)) throw new Error(`git ${args.join(' ')} returned "${out.trim()}"`);
  return n;
}

/** Whether a local branch exists. Throws when git can't answer. */
async function localBranchExists(branch: string, cwd: string): Promise<boolean> {
  try {
    await execGitFileAsync(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], cwd);
    return true;
  } catch (err) {
    // show-ref exits 1 for a missing ref; anything else is a failure.
    if ((err as { code?: unknown } | null)?.code === 1) return false;
    throw err;
  }
}

/** The local base branch (main, then master), or null when neither exists. */
async function findLocalBase(cwd: string): Promise<string | null> {
  for (const candidate of ['main', 'master']) {
    if (await localBranchExists(candidate, cwd)) return `refs/heads/${candidate}`;
  }
  return null;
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

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The delete status checks for an agent before its worktree and branch go:
 * uncommitted files, commits deleting the branch would destroy, and commits
 * not merged into the base branch. Fails closed: if any check can't run, the
 * result carries `error` and disposal is blocked.
 */
export async function getDisposeChecks(
  projectPath: string,
  agentId: string,
  options: { alsoDisposed?: string[] } = {},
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
    const alsoDisposed = options.alsoDisposed ?? [];
    const checks = await runDisposeChecks(projectPath, agent, agentsById, alsoDisposed);
    return await addScratchChecks(checks, projectPath, agent, alsoDisposed);
  } catch (err) {
    // telemetry-exempt: the failure blocks disposal and reaches the user in the result
    return { dirty: 0, unpushed: 0, unmerged: null, error: `couldn't check, ${errorText(err)}` };
  }
}

/**
 * Whether `dir` is inside a git work tree. Only git's own "not a git
 * repository" answer means no; any other failure throws, so a check that
 * can't run never reads as "no repository, nothing to lose".
 */
async function probeGitWorkTree(dir: string): Promise<boolean> {
  try {
    return (await execGitFileAsync(['rev-parse', '--is-inside-work-tree'], dir)).trim() === 'true';
  } catch (err) {
    if (/not a git repository/i.test(errorText(err))) return false;
    throw err;
  }
}

/**
 * The local branches disposing an agent deletes or leaves without a
 * worktree: its recorded branch and the branch its worktree has checked out.
 * Throws when git can't answer.
 */
async function branchesDisposedWith(agent: DurableAgentConfig): Promise<string[]> {
  const names = agent.branch ? [agent.branch] : [];
  const wt = agent.worktreePath;
  if (wt && await pathExists(path.join(wt, '.git'))) {
    try {
      const head = (await execGitFileAsync(['symbolic-ref', '--quiet', 'HEAD'], wt)).trim();
      if (head.startsWith('refs/heads/')) names.push(head.slice('refs/heads/'.length));
    } catch (err) {
      // symbolic-ref exits 1 on a detached HEAD; anything else is a failure.
      if ((err as { code?: unknown } | null)?.code !== 1) throw err;
    }
  }
  return names;
}

/** Most unpushed commits listed in a helper dispose refusal (#5883). */
const MAX_LISTED_UNPUSHED_COMMITS = 10;

interface RemoteDefaultBranch {
  /** Full remote-tracking ref, e.g. `refs/remotes/origin/main`. */
  ref: string;
  /** Short display name, e.g. `origin/main`. */
  name: string;
  /** Resolved full commit SHA of `ref`. */
  sha: string;
}

/** Resolve a ref or SHA to a full commit SHA, or null when missing. Throws on git errors. */
async function resolveCommitSha(rev: string, cwd: string): Promise<string | null> {
  try {
    const sha = (await execGitFileAsync(['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], cwd)).trim();
    return SHA_PATTERN.test(sha) ? sha.toLowerCase() : null;
  } catch (err) {
    // telemetry-exempt: rev-parse --verify --quiet exits 1 for a missing ref/commit; real git failures rethrow.
    if ((err as { code?: unknown } | null)?.code === 1) return null;
    throw err;
  }
}

/** Resolve a commit to its tree SHA, failing closed to null on any git error. */
async function resolveTreeSha(commitSha: string, cwd: string): Promise<string | null> {
  try {
    const sha = (await execGitFileAsync(['rev-parse', '--verify', '--quiet', `${commitSha}^{tree}`], cwd)).trim();
    return SHA_PATTERN.test(sha) ? sha.toLowerCase() : null;
  } catch (err) {
    appLog('core:agent-config', 'warn', 'Could not resolve tree SHA for landing commit proof', {
      meta: { commitSha, error: errorText(err) },
    });
    return null;
  }
}

/** Abbreviate a full commit SHA for display, falling back to its 7-char prefix. */
async function abbreviateSha(commitSha: string, cwd: string): Promise<string> {
  try {
    const short = (await execGitFileAsync(['rev-parse', '--short', commitSha], cwd)).trim();
    return /^[0-9a-f]{4,64}$/i.test(short) ? short.toLowerCase() : commitSha.slice(0, 7);
  } catch {
    // telemetry-exempt: display-only abbreviation falls back to 7-char SHA prefix
    return commitSha.slice(0, 7);
  }
}

/** Resolve a symbolic ref target, or null when missing / not symbolic. Throws on git errors. */
async function trySymbolicRef(ref: string, cwd: string): Promise<string | null> {
  try {
    const target = (await execGitFileAsync(['symbolic-ref', '--quiet', ref], cwd)).trim();
    return target || null;
  } catch (err) {
    // telemetry-exempt: symbolic-ref --quiet exits 1 when missing or non-symbolic; real git errors rethrow.
    if ((err as { code?: unknown } | null)?.code === 1) return null;
    throw err;
  }
}

/**
 * Resolve the remote's default branch (e.g. `origin/main`) from local
 * remote-tracking refs without touching the network (#5883). Prefers `origin`,
 * or the sole configured remote when there is only one. Returns null when no
 * remote default branch can be unambiguously resolved (fail-closed).
 */
async function findRemoteDefaultBranch(cwd: string, remotes: string[]): Promise<RemoteDefaultBranch | null> {
  const remote = remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : null;
  if (!remote) return null;
  const symTarget = await trySymbolicRef(`refs/remotes/${remote}/HEAD`, cwd);
  if (symTarget && symTarget.startsWith('refs/remotes/')) {
    const sha = await resolveCommitSha(symTarget, cwd);
    if (sha) return { ref: symTarget, name: symTarget.slice('refs/remotes/'.length), sha };
  }
  for (const candidate of ['main', 'master']) {
    const ref = `refs/remotes/${remote}/${candidate}`;
    const sha = await resolveCommitSha(ref, cwd);
    if (sha) return { ref, name: `${remote}/${candidate}`, sha };
  }
  return null;
}

/** Whether `ancestorSha` is an ancestor of `descendantRef`. Throws on git errors. */
async function isAncestorCommit(ancestorSha: string, descendantRef: string, cwd: string): Promise<boolean> {
  try {
    await execGitFileAsync(['merge-base', '--is-ancestor', ancestorSha, descendantRef], cwd);
    return true;
  } catch (err) {
    // telemetry-exempt: merge-base --is-ancestor exits 1 when not an ancestor; real git errors rethrow.
    if ((err as { code?: unknown } | null)?.code === 1) return false;
    throw err;
  }
}

/**
 * Pick the landing commit to test landed content against (#5883).
 * Uses `recorded` only when it is a valid commit SHA that is an ancestor of
 * `remoteDefault.ref` (so proof still works if `main` moved on and edited the
 * same lines). Otherwise falls back to the tip of `remoteDefault`.
 */
async function resolveLandingCommit(
  recorded: string | undefined,
  remoteDefault: RemoteDefaultBranch,
  cwd: string,
): Promise<string> {
  if (recorded && LANDING_COMMIT_PATTERN.test(recorded)) {
    const sha = await resolveCommitSha(recorded, cwd);
    if (sha && await isAncestorCommit(sha, remoteDefault.ref, cwd)) {
      return sha;
    }
  }
  return remoteDefault.sha;
}

/**
 * Git-proven landed-content check (#5883): returns true ONLY when
 * `git merge-tree --write-tree <landingSha> <refSha>` exits 0 (clean merge,
 * no conflicts) AND its output tree SHA equals `<landingSha>^{tree}`.
 * Fails closed (returns false) on conflicts, unrelated histories, git versions
 * lacking `merge-tree --write-tree`, or any other git error.
 */
async function proveRefLandedInCommit(
  landingSha: string,
  landingTreeSha: string,
  refSha: string,
  cwd: string,
): Promise<boolean> {
  try {
    const out = await execGitFileAsync(['merge-tree', '--write-tree', landingSha, refSha], cwd);
    const firstLine = (out.trim().split(/\r?\n/)[0] ?? '').trim();
    return SHA_PATTERN.test(firstLine) && firstLine.toLowerCase() === landingTreeSha.toLowerCase();
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code !== 1) {
      appLog('core:agent-config', 'warn', 'Could not verify landed content with git merge-tree; treating commits as unpushed', {
        meta: { landingSha, refSha, error: errorText(err) },
      });
    } else {
      // telemetry-exempt: exit 1 from merge-tree is a merge conflict, failing closed as unpushed
    }
    return false;
  }
}

/**
 * Count commits on `targetRefs` that deleting them would lose, after excluding
 * older shared history that is BOTH an ancestor of `validStartSha` AND still
 * reachable from another surviving local or remote ref (#5883).
 */
async function countRemainingUnpushed(
  targetRefs: string[],
  hasRemote: boolean,
  excluded: string[],
  validStartSha: string | null,
  cwd: string,
): Promise<number> {
  const exclusions = [...new Set(excluded)].map((r) => `--exclude=${r}`);
  if (!hasRemote) {
    return gitCount(['rev-list', '--count', ...targetRefs, '--not', ...exclusions, '--branches'], cwd);
  }
  if (!validStartSha) {
    return gitCount(['rev-list', '--count', ...targetRefs, '--not', '--remotes'], cwd);
  }
  // Keep every unpushed commit that is EITHER not an ancestor of validStartSha
  // (Set A) OR not reachable from any surviving local/remote ref (Set B).
  // Exact cardinality via inclusion-exclusion: |A ∪ B| = |A| + |B| - |A ∩ B|.
  const notFromStart = await gitCount(['rev-list', '--count', ...targetRefs, '--not', '--remotes', validStartSha], cwd);
  const notOnSurviving = await gitCount(['rev-list', '--count', ...targetRefs, '--not', '--remotes', ...exclusions, '--branches'], cwd);
  if (notFromStart === 0) return notOnSurviving;
  if (notOnSurviving === 0) return notFromStart;
  const both = await gitCount(['rev-list', '--count', ...targetRefs, '--not', '--remotes', validStartSha, ...exclusions, '--branches'], cwd);
  return notFromStart + notOnSurviving - both;
}

/**
 * List up to `limit` unpushed commits causing a disposal refusal, labeled with
 * the ref/branch where each was found (#5883). Best-effort courtesy detail:
 * failures are logged and return whatever commits were collected without
 * weakening the blocking count.
 */
async function listRemainingUnpushedCommits(
  targets: Array<{ ref: string; label: string }>,
  hasRemote: boolean,
  excluded: string[],
  validStartSha: string | null,
  cwd: string,
  limit = MAX_LISTED_UNPUSHED_COMMITS,
): Promise<HelperDisposeCommit[]> {
  const result: HelperDisposeCommit[] = [];
  const seen = new Set<string>();
  const exclusions = [...new Set(excluded)].map((r) => `--exclude=${r}`);

  const appendFrom = async (ref: string, label: string, notArgs: string[]): Promise<void> => {
    if (result.length >= limit) return;
    const out = await execGitFileAsync(['log', `--max-count=${limit}`, '--format=%H%x1f%h%x1f%s', ref, '--not', ...notArgs, '--'], cwd);
    for (const line of out.split(/\r?\n/)) {
      if (!line) continue;
      const parts = line.split('\x1f');
      const fullSha = parts[0];
      const shortSha = parts[1];
      const subject = parts.slice(2).join('\x1f');
      if (!fullSha || !shortSha || seen.has(fullSha)) continue;
      seen.add(fullSha);
      result.push({ sha: shortSha, subject, ref: label });
      if (result.length >= limit) break;
    }
  };

  try {
    for (const target of targets) {
      if (result.length >= limit) break;
      if (!hasRemote) {
        await appendFrom(target.ref, target.label, [...exclusions, '--branches']);
      } else if (!validStartSha) {
        await appendFrom(target.ref, target.label, ['--remotes']);
      } else {
        await appendFrom(target.ref, target.label, ['--remotes', validStartSha]);
        await appendFrom(target.ref, target.label, ['--remotes', ...exclusions, '--branches']);
      }
    }
  } catch (err) {
    appLog('core:agent-config', 'warn', 'Could not list unpushed commit details for dispose check', {
      meta: { error: errorText(err) },
    });
  }
  return result;
}

/**
 * The refs deleting an agent destroys: the worktree's HEAD (while its folder
 * is there) and the agent's branch. `own` holds their short branch names;
 * `targets` deduplicates `HEAD` and `refs/heads/<branch>` when they point to
 * the same branch, carrying display labels for refusal commit reporting.
 * Throws when git can't answer.
 */
async function refsDeletedWith(
  agent: DurableAgentConfig,
  cwd: string,
  wtExists: boolean,
): Promise<{ refs: string[]; own: string[]; targets: Array<{ ref: string; label: string }> }> {
  const refs: string[] = [];
  const own: string[] = [];
  const targets: Array<{ ref: string; label: string }> = [];
  let branchExists = false;
  if (agent.branch && await localBranchExists(agent.branch, cwd)) {
    branchExists = true;
    refs.push(`refs/heads/${agent.branch}`);
    own.push(agent.branch);
  }
  let headBranch: string | undefined;
  if (wtExists) {
    refs.push('HEAD');
    try {
      const head = (await execGitFileAsync(['symbolic-ref', '--quiet', 'HEAD'], cwd)).trim();
      if (head.startsWith('refs/heads/')) {
        headBranch = head.slice('refs/heads/'.length);
        own.push(headBranch);
      }
    } catch (err) {
      // telemetry-exempt: symbolic-ref exits 1 on a detached HEAD; anything else is a failure.
      if ((err as { code?: unknown } | null)?.code !== 1) throw err;
    }
    targets.push({ ref: 'HEAD', label: headBranch ?? 'HEAD' });
  }
  if (branchExists && agent.branch && headBranch !== agent.branch) {
    targets.push({ ref: `refs/heads/${agent.branch}`, label: agent.branch });
  }
  return { refs, own, targets };
}

/**
 * The rev-list arguments selecting the commits on `refs` that deleting them
 * would destroy. With a remote, pushed work survives. Without one, work
 * survives only on a local branch that stays: not one named in `excluded`.
 * Throws when git can't answer.
 */
async function lostCommitsRange(
  refs: string[],
  excluded: string[],
  cwd: string,
): Promise<{ range: string[]; hasRemote: boolean; remotes: string[] }> {
  const rawRemotes = (await execGitFileAsync(['remote'], cwd)).trim();
  const remotes = rawRemotes ? rawRemotes.split(/\r?\n/).map((r) => r.trim()).filter(Boolean) : [];
  if (remotes.length > 0) {
    // A remote with no remote-tracking refs was never fetched; every commit
    // would read as unpushed, which says nothing useful.
    const tracking = (await execGitFileAsync(['for-each-ref', '--count=1', '--format=%(refname)', 'refs/remotes'], cwd)).trim();
    if (!tracking) throw new Error('its remote has never been fetched');
    return { range: [...refs, '--not', '--remotes'], hasRemote: true, remotes };
  }
  const exclusions = [...new Set(excluded)].map((r) => `--exclude=${r}`);
  return { range: [...refs, '--not', ...exclusions, '--branches'], hasRemote: false, remotes: [] };
}

/**
 * `alsoDisposed` names the branches of every other helper disposed in the
 * same cascade. Work that survives only on one of those branches is not safe.
 */
async function runDisposeChecks(
  projectPath: string,
  agent: DurableAgentConfig,
  agentsById: Map<string, DurableAgentConfig>,
  alsoDisposed: string[],
): Promise<HelperDisposeChecks> {
  // Non-project controller helpers run in a non-git scratch dir; no git work can be lost (#4749).
  if (agent.controllerHelper && !agent.targetProjectPath && !agent.branch) {
    return { dirty: 0, unpushed: 0, unmerged: 0 };
  }
  const gitRoot = agent.controllerHelper && agent.targetProjectPath ? agent.targetProjectPath : projectPath;
  const wt = agent.worktreePath;
  const wtExists = !!wt && await pathExists(wt);
  if (wtExists && !(await pathExists(path.join(wt, '.git')))) {
    throw new Error(`${wt} is not a git worktree`);
  }
  if (!wtExists && !(await probeGitWorkTree(gitRoot))) {
    // No worktree and no repository: nothing on disk to lose.
    return { dirty: 0, unpushed: 0, unmerged: 0 };
  }
  const cwd = wtExists ? wt : gitRoot;

  const { refs, own, targets } = await refsDeletedWith(agent, cwd, wtExists);
  // Without Clubhouse's own config (clubhouse-owned-files.ts); throws, and so blocks, if git fails.
  const dirty = wtExists ? (await uncommittedPorcelain(cwd)).length : 0;
  if (refs.length === 0) {
    // The worktree folder and the branch are both gone already.
    return { dirty: 0, unpushed: 0, unmerged: 0 };
  }

  const excluded = [...own, ...alsoDisposed];
  const { range, hasRemote, remotes } = await lostCommitsRange(refs, excluded, cwd);
  const rawUnpushed = await gitCount(['rev-list', '--count', ...range], cwd);

  // Resolve remote default branch once when a remote exists (used for both landed-content proof and unmerged count).
  const remoteDefault = hasRemote ? await findRemoteDefaultBranch(cwd, remotes) : null;

  let unpushed = rawUnpushed;
  let landedProof: HelperDisposeLandedProof | undefined;
  let unpushedCommits: HelperDisposeCommit[] = [];

  if (rawUnpushed > 0) {
    // Cause 2 (#5883): exclude older shared history from the helper's starting commit
    // ONLY when it is still reachable from at least one surviving local or remote ref.
    const recordedStart = agent.createdFromCommit ?? agent.branchStartSha;
    const validStartSha = hasRemote && recordedStart && SHA_PATTERN.test(recordedStart)
      ? await resolveCommitSha(recordedStart, cwd)
      : null;

    const afterStartFilter = hasRemote && validStartSha
      ? await countRemainingUnpushed(refs, hasRemote, excluded, validStartSha, cwd)
      : rawUnpushed;

    if (afterStartFilter === 0) {
      unpushed = 0;
    } else {
      // Cause 1 (#5883): prove unpushed refs are landed on the remote default branch via
      // `git merge-tree --write-tree <landingSha> <refSha>` === `<landingSha>^{tree}`.
      // Every distinct ref being deleted must pass; fail closed on any conflict, git error,
      // or missing remote default branch.
      let unlandedTargets = targets;
      if (hasRemote && remoteDefault) {
        const landingSha = await resolveLandingCommit(agent.handoff?.landingCommit, remoteDefault, cwd);
        const landingTreeSha = await resolveTreeSha(landingSha, cwd);
        if (landingTreeSha) {
          const remaining: Array<{ ref: string; label: string }> = [];
          for (const target of targets) {
            const refCount = targets.length === 1
              ? afterStartFilter
              : await countRemainingUnpushed([target.ref], hasRemote, excluded, validStartSha, cwd);
            if (refCount === 0) continue;
            const refSha = await resolveCommitSha(target.ref, cwd);
            const proved = refSha ? await proveRefLandedInCommit(landingSha, landingTreeSha, refSha, cwd) : false;
            if (!proved) remaining.push(target);
          }
          unlandedTargets = remaining;
          if (remaining.length === 0) {
            const shortCommit = await abbreviateSha(landingSha, cwd);
            landedProof = {
              commitCount: afterStartFilter,
              commit: landingSha,
              shortCommit,
              remoteDefaultBranch: remoteDefault.name,
            };
          }
        }
      }

      if (landedProof) {
        unpushed = 0;
      } else {
        unpushed = unlandedTargets.length === targets.length
          ? afterStartFilter
          : await countRemainingUnpushed(unlandedTargets.map((t) => t.ref), hasRemote, excluded, validStartSha, cwd);
        if (unpushed > 0) {
          unpushedCommits = await listRemainingUnpushedCommits(unlandedTargets, hasRemote, excluded, validStartSha, cwd);
        }
      }
    }
  }

  // Cause 3 (#5883): compare `unmerged` against the remote default branch when one exists,
  // falling back to local main/master, then to the parent's local branch (a parent in another
  // project, #2511, has its branch in another repository). Information only.
  const parentBranch = agent.parentAgentId && !agent.parentProjectPath ? agentsById.get(agent.parentAgentId)?.branch : undefined;
  let baseRef: string | null = remoteDefault ? remoteDefault.ref : null;
  let unmergedBase: string | undefined = remoteDefault ? remoteDefault.name : undefined;
  if (!baseRef) {
    const localBase = await findLocalBase(cwd);
    if (localBase) {
      baseRef = localBase;
      unmergedBase = localBase.replace(/^refs\/heads\//, '');
    } else if (parentBranch && await localBranchExists(parentBranch, cwd)) {
      baseRef = `refs/heads/${parentBranch}`;
      unmergedBase = parentBranch;
    }
  }
  const unmerged = baseRef ? await gitCount(['rev-list', '--count', ...refs, '--not', baseRef], cwd) : null;

  return {
    dirty,
    unpushed,
    unmerged,
    ...(unmergedBase ? { unmergedBase } : {}),
    ...(landedProof ? { landedProof } : {}),
    ...(unpushedCommits.length > 0 ? { unpushedCommits } : {}),
  };
}

// --- Temporary worktrees in the agent's scratch folder (#5269) ---

interface ScratchWorktree {
  path: string;
  /** The commit git records for it; used when its folder is gone. */
  head: string;
  branch?: string;
  locked: boolean;
}

/** realpath, also for a folder that is gone: its nearest existing parent is resolved. */
async function realPathAllowingMissing(target: string): Promise<string> {
  try {
    return await fsp.realpath(target);
  } catch (err) {
    const parent = path.dirname(target);
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || parent === target) throw err;
    return path.join(await realPathAllowingMissing(parent), path.basename(target));
  }
}

/** The repository an agent's worktrees belong to; null for a helper that has none. */
function agentGitRoot(projectPath: string, agent: DurableAgentConfig): string | null {
  if (agent.controllerHelper && !agent.targetProjectPath && !agent.branch) return null;
  return agent.controllerHelper && agent.targetProjectPath ? agent.targetProjectPath : projectPath;
}

/**
 * The repository's linked worktrees whose real path is inside the agent's
 * scratch folder. Nothing outside it is ever returned. Throws when git can't
 * answer.
 */
async function listScratchWorktrees(gitRoot: string, agentId: string): Promise<ScratchWorktree[]> {
  const dir = agentScratchDir(agentId);
  if (!dir || !(await pathExists(dir))) return [];
  // A link in place of the folder points somewhere else: nothing there is ours.
  if ((await fsp.lstat(dir)).isSymbolicLink() || !(await probeGitWorkTree(gitRoot))) return [];
  const scratchRoot = await fsp.realpath(dir);
  const found: ScratchWorktree[] = [];
  const listed = await execGitFileAsync(['worktree', 'list', '--porcelain'], gitRoot);
  for (const block of listed.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const field = (name: string) => lines.find((line) => line.startsWith(`${name} `))?.slice(name.length + 1);
    const listedPath = field('worktree');
    if (!listedPath) continue;
    const real = await realPathAllowingMissing(path.resolve(listedPath));
    const inside = path.relative(scratchRoot, real);
    if (!inside || inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) continue;
    found.push({
      path: real,
      head: field('HEAD') ?? '',
      branch: field('branch')?.replace(/^refs\/heads\//, ''),
      locked: lines.some((line) => line === 'locked' || line.startsWith('locked ')),
    });
  }
  return found;
}

/**
 * What removing a scratch worktree would lose: uncommitted files, and commits
 * on its HEAD that are neither pushed (when a remote exists) nor reachable
 * from a surviving local branch / local base branch (`main`/`master`).
 *
 * Deliberately does NOT apply the helper's `landedProof` or `createdFromCommit`
 * exemptions: temporary scratch worktrees may hold unrelated commits, so they
 * remain protected unless explicitly pushed or merged into a surviving base.
 * A local base branch is never treated as surviving if it is itself checked
 * out in this scratch worktree or in `doomed` (#5883).
 */
async function scratchWorkAtRisk(worktree: ScratchWorktree, gitRoot: string, doomed: string[]): Promise<ScratchWorktreeAtRisk> {
  const exists = await pathExists(worktree.path);
  if (exists && !(await pathExists(path.join(worktree.path, '.git')))) {
    throw new Error(`${worktree.path} is not a git worktree`);
  }
  const cwd = exists ? worktree.path : gitRoot;
  const dirty = exists ? (await uncommittedPorcelain(cwd)).length : 0;
  const ref = exists ? 'HEAD' : worktree.head;
  const excluded = [...(worktree.branch ? [worktree.branch] : []), ...doomed];
  const { range, hasRemote } = await lostCommitsRange([ref], excluded, cwd);
  // With a remote, commits merged into local main/master are also kept unless
  // that base branch itself is being deleted or checked out only in this worktree.
  // Without a remote, `range` already excludes all non-doomed `--branches`.
  const base = hasRemote ? await findLocalBase(cwd) : null;
  const baseShort = base ? base.replace(/^refs\/heads\//, '') : null;
  const survivingBase = base && baseShort && !excluded.includes(baseShort) ? base : null;
  const unpushed = await gitCount(['rev-list', '--count', ...range, ...(survivingBase ? [survivingBase] : [])], cwd);
  return { path: worktree.path, dirty, unpushed };
}

async function addScratchChecks(
  checks: HelperDisposeChecks,
  projectPath: string,
  agent: DurableAgentConfig,
  alsoDisposed: string[],
): Promise<HelperDisposeChecks> {
  const gitRoot = agentGitRoot(projectPath, agent);
  if (!gitRoot) return checks;
  const worktrees = await listScratchWorktrees(gitRoot, agent.id);
  if (worktrees.length === 0) return checks;
  const doomed = [...await branchesDisposedWith(agent), ...alsoDisposed];
  const scratch: ScratchWorktreeAtRisk[] = [];
  for (const worktree of worktrees) {
    const found = await scratchWorkAtRisk(worktree, gitRoot, doomed);
    if (found.dirty > 0 || found.unpushed > 0) scratch.push(found);
  }
  if (scratch.length === 0) return checks;
  return {
    ...checks,
    dirty: scratch.reduce((sum, entry) => sum + entry.dirty, checks.dirty),
    unpushed: scratch.reduce((sum, entry) => sum + entry.unpushed, checks.unpushed),
    scratch,
  };
}

/**
 * Remove the agent's scratch worktrees that lose nothing, checked again just
 * before each removal. One with work, locked, or that can't be checked or
 * removed stays and is logged. Never `--force`, never `worktree prune` (it
 * would reach worktrees elsewhere), never a branch.
 */
async function removeScratchWorktrees(projectPath: string, agent: DurableAgentConfig): Promise<void> {
  const gitRoot = agentGitRoot(projectPath, agent);
  const dir = agentScratchDir(agent.id);
  if (!gitRoot || !dir) return;
  const kept = (worktreePath: string, reason: string) => appLog('core:agent-config', 'warn', 'Kept a temporary worktree', {
    meta: { agentId: agent.id, worktreePath, reason },
  });
  let worktrees: ScratchWorktree[];
  let doomed: string[];
  try {
    worktrees = await listScratchWorktrees(gitRoot, agent.id);
    if (worktrees.length === 0) return;
    doomed = await branchesDisposedWith(agent);
  } catch (err) {
    // telemetry-exempt: logged; nothing is removed
    kept(dir, errorText(err));
    return;
  }
  for (const worktree of worktrees) {
    if (worktree.locked) { kept(worktree.path, 'locked'); continue; }
    try {
      const found = await scratchWorkAtRisk(worktree, gitRoot, doomed);
      if (found.dirty > 0 || found.unpushed > 0) { kept(worktree.path, 'has uncommitted or unpushed work'); continue; }
      await assertDeleteReview(projectPath, agent.id);
      assertRemoteManagementAuthority();
      noteDeleteReviewEffect();
      // git's own cleanliness check must see untracked files whatever the user's config says.
      await execGitFileAsync(['-c', 'status.showUntrackedFiles=normal', 'worktree', 'remove', '--', worktree.path], gitRoot);
    } catch (err) {
      // telemetry-exempt: logged; the worktree stays on disk
      kept(worktree.path, errorText(err));
    }
  }
  // Only an empty folder goes.
  await fsp.rmdir(dir).catch(() => { /* telemetry-exempt: it still holds something */ });
}

/** Disposal loses nothing only when the worktree is clean, all work is saved and every check ran. */
function hasWorkAtRisk(checks: HelperDisposeChecks): boolean {
  return checks.dirty > 0 || checks.unpushed > 0 || !!checks.error;
}

/**
 * Remove a helper's worktree and branch and mark it disposed, keeping its row.
 * With `expectedParentId` (#2229), the helper must still belong to that parent
 * at both reads, otherwise this throws. At the first read nothing has been
 * removed yet. At the re-read after git ran, a helper released meanwhile is
 * not marked disposed: its `worktreePath` is cleared (the folder is gone), it
 * stays an ordinary agent, and the error carries `worktreeRemoved: true`.
 */
async function disposeAgent(projectPath: string, agentId: string, options: { expectedParentId?: string; admitted?: WorktreeWitness | null } = {}): Promise<void> {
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
  const admission = patchRemovalAdmission(); admission?.();
  if (admission && activeCreations.has(agentId)) throw new Error('patch_active_creation_not_supported');
  await stopDurableCreation(projectPath, agentId);
  const { agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent || isDisposedAgent(agent)) return;
  checkParent(agent);
  const creating = helperCreationBlock(agent);
  if (creating) throw new Error(`${agent.name} can't be deleted because ${creating}`);
  await assertDeleteReview(projectPath, agentId);
  admission?.();
  const selected = selectedPatchRemoval(projectPath, agent);
  const progress = selected && new PatchRemovalProgress(selected);
  // First, so a branch checked out only in one of them can still be cleaned up.
  // A reviewed patch removal covers exactly its one worktree.
  if (!admission) await removeScratchWorktrees(projectPath, agent);
  if (agent.worktreePath) await removeAgentWorktree(projectPath, agent, progress, options.admitted);
  const membership = { projectPath, agentIds: [agentId] };
  const stillCurrent = progress?.stillCurrent(membership);

  // Re-read: the cache may have been replaced while git ran.
  const { agents: liveAgents, agentsById: current } = await readAgentsEntry(projectPath);
  stillCurrent?.(); progress?.checkRow(current.get(agentId));
  const agents = progress?.options.commitMembership ? cloneAgents(liveAgents) : liveAgents;
  const row = progress?.options.commitMembership ? agents.find(value => value.id === agentId) : current.get(agentId);
  if (!row) return;
  if (options.expectedParentId !== undefined && row.parentAgentId !== options.expectedParentId) {
    // The folder is already gone; don't leave the row pointing at it.
    delete row.worktreePath;
    if (progress?.options.commitMembership) await progress.options.commitMembership(progress.options.original, membership, liveAgents, agents);
    else await writeAgents(projectPath, agents);
    progress?.acknowledged(membership); stillCurrent?.();
    throw Object.assign(
      new Error(`${row.name} stopped being a helper of this agent while it was disposed; its worktree folder was already removed`),
      { worktreeRemoved: true },
    );
  }
  row.disposedAt = new Date().toISOString();
  delete row.worktreePath;
  noteDeleteReviewEffect();
  if (progress?.options.commitMembership) await progress.options.commitMembership(progress.options.original, membership, liveAgents, agents);
  else await writeAgents(projectPath, agents);
  progress?.acknowledged(membership); stillCurrent?.();
  dropGrantRequestsFor(agentId);
  helpersEnded([agentId]);
  // A disposed helper never starts again, and the next one gets a new id: free what its sessions kept.
  forgetDelivery(agentId);
  progress?.finished();
}

/**
 * The helper's folder as it is before its checks run, so removal can tell that
 * it is still that one. Throws when that can't be read: looking again later
 * could take a replacement for the folder that was checked.
 */
async function witnessForDispose(agent: DurableAgentConfig): Promise<WorktreeWitness | null | undefined> {
  // A creation still running is cancelled by the disposal itself; its folder isn't settled yet.
  if (!agent.worktreePath || agent.creation?.state === 'creating') return undefined;
  return witnessWorktree(agent.worktreePath);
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
  let admitted: WorktreeWitness | null | undefined;
  try {
    admitted = await witnessForDispose(agent);
  } catch (err) {
    // telemetry-exempt: returned to the caller as a failed check
    const error = `couldn't check, ${errorText(err)}`;
    return { ok: false, message: `${agent.name} wasn't deleted (${error})`, checks: { dirty: 0, unpushed: 0, unmerged: null, error } };
  }
  const checks = await getDisposeChecks(projectPath, agentId);
  if (checks.error || (!options.force && hasWorkAtRisk(checks))) {
    return {
      ok: false,
      message: checks.error ? `${agent.name} wasn't deleted (${checks.error})`
        : `${agent.name} has work that deleting would lose${checks.scratch ? `, including in ${checks.scratch.map((entry) => entry.path).join(', ')}` : ''}`,
      checks,
    };
  }
  try {
    try {
      const { captureHelperSnapshotBeforeDispose } = await import('./scribe/event-collector');
      await captureHelperSnapshotBeforeDispose(projectPath, agent, checks);
    } catch {
      // telemetry-exempt: snapshot module load or capture failure must never block helper disposal
    }
    await disposeAgent(projectPath, agentId, { expectedParentId: options.expectedParentId, admitted });
  } catch (err) {
    // telemetry-exempt: returned to the caller as a failed result
    const worktreeRemoved = (err as { worktreeRemoved?: unknown } | null)?.worktreeRemoved === true;
    return { ok: false, message: errorText(err), checks, ...(worktreeRemoved ? { worktreeRemoved } : {}) };
  }
  return { ok: true, message: 'Deleted', checks };
}

/** Main-private retained path. Its protected work checks and exact force choice precede runtime stops in the L coordinator.
 * Never substitutes the ordinary status reader (which may refresh the index) for the admitted original source witness. */
export async function disposeRetainedPatchHelper(
  originalInput: Readonly<OriginalPatchRemovalTarget>,
  parentInput: Readonly<{ agentId: string; projectPath?: string }>,
): Promise<void> {
  const original = Object.freeze({ ...originalInput }), parent = Object.freeze({ ...parentInput });
  const admission = patchRemovalAdmission();
  if (!admission || !hasDeleteReview() || !parent.agentId) throw new Error('patch_retained_disposal_requires_reviewed_admission');
  admission();
  await assertDeleteReview(original.projectPath, original.agentId); admission();
  const { agentsById } = await readAgentsEntry(original.projectPath); admission();
  const row = agentsById.get(original.agentId);
  if (!row || isDisposedAgent(row) || row.parentAgentId !== parent.agentId || row.parentProjectPath !== parent.projectPath) throw new Error('patch_retained_helper_parent_or_target_changed');
  const selected = selectedPatchRemoval(original.projectPath, row);
  if (!selected || (['projectPath', 'agentId', 'createdAt', 'path', 'branch', 'head', 'registration'] as const).some(key => selected.original[key] !== original[key])) throw new Error('patch_retained_helper_target_changed');
  selected.current(); admission();
  await disposeAgent(original.projectPath, original.agentId, { expectedParentId: parent.agentId });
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
    noteDeleteReviewEffect();
    await writeAgents(projectPath, releaseHelpersOf(current, agentId, kept));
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
      for (const name of await branchesDisposedWith(helper)) names.add(name);
      disposedBranches.set(helperPath, names);
    } catch (err) {
      // telemetry-exempt: blocks this helper below and reaches the user in the result
      branchErrors.set(helper.id, `couldn't check, ${errorText(err)}`);
    }
  }
  const admitted = new Map<string, WorktreeWitness | null | undefined>();
  const checked = await Promise.all(helpers.map(async ({ projectPath: helperPath, config: helper }) => {
    let branchError = branchErrors.get(helper.id);
    try {
      admitted.set(helper.id, await witnessForDispose(helper));
    } catch (err) {
      // telemetry-exempt: blocks this helper below and reaches the user in the result
      branchError = `couldn't check, ${errorText(err)}`;
    }
    return {
      helper,
      checks: branchError
        ? { dirty: 0, unpushed: 0, unmerged: null, error: branchError }
        : await getDisposeChecks(helperPath, helper.id, { alsoDisposed: [...(disposedBranches.get(helperPath) ?? [])] }),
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
  const disposed: string[] = [];
  const failed: NonNullable<HelperCascadeResult['failed']> = [];
  for (const { projectPath: helperPath, config: helper } of helpers) {
    try {
      await disposeAgent(helperPath, helper.id, { admitted: admitted.get(helper.id) });
      disposed.push(helper.id);
    } catch (err) {
      // telemetry-exempt: logged and returned in `failed`; the delete flow reports it
      failed.push({ agentId: helper.id, name: helper.name, reason: errorText(err) });
      appLog('core:agent-config', 'error', 'Failed to dispose a helper', {
        meta: { agentId: helper.id, parentId: agentId, helperProject: helperPath, error: errorText(err) },
      });
    }
  }
  if (failed.length > 0) {
    return {
      ok: false,
      message: `Deleted ${disposed.length} of ${helpers.length} helpers`,
      helperIds: disposed,
      failed,
    };
  }
  return { ok: true, message: `Deleted ${helpers.length} helper(s)`, helperIds: disposed };
}

// --- Agent icon storage ---

async function getAgentIconsDir(): Promise<string> {
  const dirName = app.isPackaged ? '.clubhouse' : '.clubhouse-dev';
  const dir = path.join(app.getPath('home'), dirName, 'agent-icons');
  assertRemoteManagementAuthority();
  await fsp.mkdir(dir, { recursive: true });
  return dir;
}

/** Save a cropped PNG data URL as the agent's icon. Returns the filename. */
export async function saveAgentIcon(projectPath: string, agentId: string, dataUrl: string): Promise<string> {
  const base64 = dataUrl.replace(/^data:image\/[\w+.-]+;base64,/, '');
  const filename = await writeAgentIconFile(agentId, Buffer.from(base64, 'base64'), 'png');
  await updateDurable(projectPath, agentId, { icon: filename, emoji: null });
  return filename;
}

/**
 * Stage a uniquely named image; `updateDurable` owns postcommit cleanup.
 * The name follows the content and upload, so a
 * window can tell a new image from the old without reading it.
 */
export async function writeAgentIconFile(agentId: string, bytes: Uint8Array, extension: string): Promise<string> {
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 12);
  const filename = `${agentId}.${hash}.${randomUUID()}.${extension}`;
  const destination = path.join(await getAgentIconsDir(), filename);
  assertRemoteManagementAuthority();
  await fsp.writeFile(destination, bytes, { flag: 'wx' });
  // Old images remain until the referencing metadata has committed.

  return filename;
}

const AGENT_ICON_MIME: Readonly<Record<string, string>> = {
  '.jpg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
};

/** Where an agent icon file is, or null for a name outside the icons folder. */
export async function agentIconFilePath(filename: string): Promise<string | null> {
  const iconsDir = await getAgentIconsDir();
  const filePath = path.resolve(iconsDir, filename);
  return filePath.startsWith(iconsDir + path.sep) ? filePath : null;
}

/** Read an agent icon file and return a data URL, or null if not found. */
export async function readAgentIconData(filename: string): Promise<string | null> {
  const filePath = await agentIconFilePath(filename);
  if (!filePath || !(await pathExists(filePath))) return null;
  const data = await fsp.readFile(filePath);
  const mime = AGENT_ICON_MIME[path.extname(filename).toLowerCase()] ?? 'image/png';
  return `data:${mime};base64,${data.toString('base64')}`;
}

/** Remove the icon file for an agent, except `keep` if given. */
export async function removeAgentIconFile(agentId: string, keep?: string): Promise<void> {
  const iconsDir = await getAgentIconsDir();
  try {
    const files = await fsp.readdir(iconsDir);
    for (const file of files) {
      if (file.startsWith(agentId + '.') && file !== keep) {
        assertRemoteManagementAuthority();
        await fsp.unlink(path.join(iconsDir, file));
      }
    }
  } catch {
    assertRemoteManagementAuthority();
    // icons dir may not exist yet
  }
}

/** Remove agent icon metadata and file. */
export async function removeAgentIcon(projectPath: string, agentId: string): Promise<void> {
  await updateDurable(projectPath, agentId, { icon: null });
}

export async function updateDurableConfig(projectPath: string, agentId: string, updates: DurableConfigUpdates, beforeCommit?: () => void | Promise<void>, precondition?: ManagedSetupCommitPrecondition, onPersisted?: (snapshot: Readonly<DurableAgentConfig> | null) => void, identity?: DurableSettingsIdentityPatch, writePrecondition?: AgentConfigWritePrecondition): Promise<void> {
  await updateDurableConfigPersisting(projectPath, agentId, updates, beforeCommit, precondition, onPersisted, identity, writePrecondition);
}

/** updateDurableConfig, resolving with how far the save got (#5335). */
function updateDurableConfigPersisting(...[projectPath, agentId, updates, beforeCommit, precondition, onPersisted, identity, writePrecondition]: Parameters<typeof updateDurableConfig>): Promise<DurableConfigPersistence> {
  if (!identity && Object.keys(updates).every((key) => key === 'lastSessionId' || key === 'lastSleep')) return updateDurableConfigInner(projectPath, agentId, updates, beforeCommit, precondition, undefined, onPersisted, undefined, writePrecondition);
  return withAgentActivity(agentId, () => updateDurableConfigInner(projectPath, agentId, updates, beforeCommit, precondition, undefined, onPersisted, identity, writePrecondition));
}

/**
 * `updateDurableConfig` for a caller that branches on the outcome (#5335):
 * it resolves with a typed result instead of throwing. Same write path and
 * the same checks, so it accepts and refuses exactly what that does.
 */
export async function updateDurableConfigResult(projectPath: string, agentId: string, updates: DurableConfigUpdates): Promise<DurableConfigUpdateResult> {
  try {
    return { ok: true, persistence: await updateDurableConfigPersisting(projectPath, agentId, updates) };
  } catch (error) {
    // telemetry-exempt: not swallowed; the failure goes back to the caller as the typed result.
    return durableConfigFailure(error);
  }
}

export async function updateDurable(projectPath: string, agentId: string, updates: { name?: string; color?: string; icon?: string | null; emoji?: string | null }, writePrecondition?: AgentConfigWritePrecondition): Promise<void> {
  return withAgentActivity(agentId, () => updateDurableInner(projectPath, agentId, updates, writePrecondition));
}

export async function setOrchestrationConfig(projectPath: string, agentId: string, config: OrchestrationPolicyConfig | undefined, precondition?: ManagedSetupCommitPrecondition, settingsUpdates?: DurableConfigUpdates, identity?: DurableSettingsIdentityPatch): Promise<void> {
  return withAgentActivity(agentId, () => setOrchestrationConfigInner(projectPath, agentId, config, precondition, settingsUpdates, identity));
}

export async function setManagedSetup(projectPath: string, agentId: string, setup: ManagedAgentSetup | null, precondition?: ManagedSetupCommitPrecondition): Promise<void> {
  return withAgentActivity(agentId, () => setManagedSetupInner(projectPath, agentId, setup, precondition));
}

export async function setManagedMigration(...args: Parameters<typeof setManagedMigrationInner>): Promise<void> {
  return withAgentActivity(args[1], () => setManagedMigrationInner(...args));
}

export async function setClubhouseFeatures(projectPath: string, agentId: string, on: boolean, precondition?: ManagedSetupCommitPrecondition): Promise<void> {
  return withAgentActivity(agentId, () => (precondition ? setClubhouseFeaturesInner(projectPath, agentId, on, precondition) : setClubhouseFeaturesInner(projectPath, agentId, on)));
}

export async function setHelperStartFields(projectPath: string, agentId: string, fields: HelperStartFields): Promise<boolean> {
  return withAgentActivity(agentId, () => setHelperStartFieldsInner(projectPath, agentId, fields));
}

export async function renameDurable(...args: Parameters<typeof renameDurableGuardedInner>): ReturnType<typeof renameDurableGuardedInner> {
  return withAgentActivity(args[1], () => renameDurableGuardedInner(...args));
}

export async function deleteDurable(...args: Parameters<typeof deleteDurableGuardedInner>): ReturnType<typeof deleteDurableGuardedInner> {
  return withAgentActivity(args[1], () => deleteDurableGuardedInner(...args));
}

export async function deleteCommitAndPush(...args: Parameters<typeof deleteCommitAndPushGuardedInner>): ReturnType<typeof deleteCommitAndPushGuardedInner> {
  return withAgentActivity(args[1], () => deleteCommitAndPushGuardedInner(...args));
}

export async function deleteWithCleanupBranch(...args: Parameters<typeof deleteWithCleanupBranchGuardedInner>): ReturnType<typeof deleteWithCleanupBranchGuardedInner> {
  return withAgentActivity(args[1], () => deleteWithCleanupBranchGuardedInner(...args));
}

export async function deleteSaveAsPatch(...args: Parameters<typeof deleteSaveAsPatchGuardedInner>): ReturnType<typeof deleteSaveAsPatchGuardedInner> {
  return withAgentActivity(args[1], () => deleteSaveAsPatchGuardedInner(...args));
}

export async function deleteForce(...args: Parameters<typeof deleteForceGuardedInner>): ReturnType<typeof deleteForceGuardedInner> {
  return withAgentActivity(args[1], () => deleteForceGuardedInner(...args));
}

export async function deleteUnregister(...args: Parameters<typeof deleteUnregisterGuardedInner>): ReturnType<typeof deleteUnregisterGuardedInner> {
  return withAgentActivity(args[1], () => deleteUnregisterGuardedInner(...args));
}

export async function setParentAgent(...args: Parameters<typeof setParentAgentGuardedInner>): ReturnType<typeof setParentAgentGuardedInner> {
  return withAgentActivity(args[1], () => setParentAgentGuardedInner(...args));
}

export async function transferHelperParent(...args: Parameters<typeof transferHelperParentGuardedInner>): ReturnType<typeof transferHelperParentGuardedInner> {
  return withAgentActivity(args[1], () => transferHelperParentGuardedInner(...args));
}
