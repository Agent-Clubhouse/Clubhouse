/**
 * The saved agents of each project (`.clubhouse/agents.json`): read once and kept in memory, checked against
 * the file, repaired from its backup, and written back a moment after a change. What an agent can do, and
 * how one is created, changed or removed, is in `agent-config.ts`, which is also where to import this from.
 * The file itself is in `agents-file.ts`; what is kept, watched and saved is in `agent-config-cache.ts`,
 * `agent-config-watch.ts` and `agent-config-flush.ts`.
 */
import { captureRemoteManagementAuthority, remoteManagementPrecondition } from './remote-management-authority';
import { assertHandoffControlAuthority } from './handoff-control-authority';
import { validateStoredExecutionPolicy } from '../../shared/execution-policy';
import * as fsp from 'fs/promises';
import { DurableAgentConfig } from '../../shared/types';
import { appLog } from './log-service';
import { logFailure } from './log-failure';
import { persist } from '../telemetry/persist';
import { assertAgentMutationAuthority } from './agent-git';
import { projectIdentity, reassignForeignAgentIds, syncAgentIdClaims, copyIconsForReassignedAgents, agentIdOwners } from './agent-ids';
import {
  agentsBackupPath, agentsConfigPath, agentsFileSignature, deduplicateAgents, isAgentRecord, normalizeHelperFields, readConfigFileIfPresent,
  validateAgentConfigs,
} from './agents-file';
import { noteFailureStage } from './agent-config-failures';
import {
  type AgentPersistenceMutation, buildAgentsById, bumpConfigGeneration, type CacheEntry, cancelFlushTimer, cloneAgents, configCache, droppedBaselines,
  inFlightColdWrites, invalidateColdWrites, newCacheEntry, notifyAgentConfigChanged, recordAgentFieldWriters,
} from './agent-config-cache';
import { closeConfigWatch, configWatchers, ensureConfigWatcher, loggedWatchFailures } from './agent-config-watch';
import { afterDeletes, isDeleteRunning, waitForRecoveryOrDelete } from './delete-in-progress';
import { flushAgentConfig, flushEntry, scheduleFlush, writeAgentsToDisk } from './agent-config-flush';

export { AGENTS_FILE_CHECK_INTERVAL_MS, ensureConfigWatcher, settleAgentsFileChecksForTests } from './agent-config-watch';
export { AgentConfigFlushError, flushAgentConfig, flushAllAgentConfigs, writeAgentsToDisk } from './agent-config-flush';
export type { AgentConfigFlushFailure, AgentConfigFlushFailureKind } from './agent-config-flush';
export { AgentConfigBackupGuardError, agentsBackupPath, agentsConfigPath, clearHelperLink, isAgentRecord, normalizeHelperFields, readConfigFileIfPresent, readTextFile, validateAgentConfigs } from './agents-file';
export { DurableConfigValidationError, durableConfigFailure, noteFailureStage, validatingField } from './agent-config-failures';
export { agentConfigGeneration, baselineOf, cloneAgent, cloneAgents, configCache, configGeneration, notifyAgentConfigChanged, onAgentConfigChanged, retireRefusedAgentChanges, retireUnpersistedAgentConfig } from './agent-config-cache';
export type { AgentConfigChangeListener, CacheEntry, PendingAgentPersistence } from './agent-config-cache';

/** Populate cache if needed, then return both the agents array and the O(1) ID index. */
export async function readAgentsEntry(projectPath: string): Promise<{ agents: DurableAgentConfig[]; agentsById: Map<string, DurableAgentConfig> }> {
  const agents = await readAgents(projectPath);
  return { agents, agentsById: configCache.get(projectPath)!.agentsById };
}

// Retain accepted read uncertainty for this process: the tip may still hold
// that snapshot after a watcher invalidates the cache and a healthy read wins.
// A later deliberate recovery does not erase uncertainty in an earlier snapshot.
export const chatTipUncertainProjects = new Set<string>();
export function isChatTipAgentReadUncertain(): boolean { return chatTipUncertainProjects.size > 0; }

/** Records initialization just parsed from agents.json and checked, with the file's signature from before that read. */
interface VerifiedRecords { agents: DurableAgentConfig[]; signature: string }

/** `held`: repairs not saved, because a delete is running. `asSaved` is the records as agents.json still holds them. */
type DiskRead = { agents: DurableAgentConfig[]; uncertain: boolean; unfiled?: boolean; held?: { skipBackup: boolean; asSaved: string } };

/** `verified` saves reading and parsing the file again, as long as it hasn't changed since. */
async function readAgentsFromDisk(projectPath: string, verified?: VerifiedRecords): Promise<DiskRead> {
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
      // telemetry-exempt: logged via logFailure and recorded as persist.recovery; explicit recovery follows.
      persist.recovery('agents', 'primary_corrupt');
      logFailure('core:agent-config', 'Failed to parse agents.json — explicit recovery required', err, { configPath }, 'error');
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

  // Taken now: the repairs below change records in place.
  const asSaved = isDeleteRunning() ? JSON.stringify(agents) : undefined;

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
    if (asSaved !== undefined) return { agents: deduped, uncertain, held: { skipBackup: droppedInvalid, asSaved } };
    // Persist the cleaned list without clobbering a valid backup when the
    // current file had to be recovered from backup first, or when the current
    // file held invalid records (copying it into the backup would replace the
    // last known-good snapshot with a damaged one).
    await writeAgentsToDisk(projectPath, deduped, { skipBackup: droppedInvalid });
  }

  return { agents: deduped, uncertain };
}

/** Save the repairs a load held back, unless a later write already has or the cache entry was replaced (#6823). */
function saveHeldRepair(projectPath: string, expectedEntry: CacheEntry, iconsCopied: boolean): void {
  const entry = configCache.get(projectPath);
  // A write made while icons were still being copied saved the repairs, but not the new icon names.
  // Never flush a different reloaded cache entry (which could write an empty unfiled list to disk).
  if (!entry || entry !== expectedEntry || !(entry.heldRepair || iconsCopied)) return;
  entry.revision++;
  entry.dirty = true;
  invalidateColdWrites(projectPath);
  scheduleFlush(projectPath, entry);
}

function exposeAgents(entry: CacheEntry): DurableAgentConfig[] {
  if (captureRemoteManagementAuthority() && !entry.acceptedSnapshot) {
    entry.acceptedSnapshot = new Map(cloneAgents(entry.agents).map(agent => [agent.id, agent]));
  }
  return entry.agents;
}
export async function readAgents(projectPath: string, verified?: VerifiedRecords): Promise<DurableAgentConfig[]> {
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
      // The snapshot is what is on disk, so a reassignment is a pending local
      // change that the flush persists (and merges, if needed).
      ...newCacheEntry(agents, disk.held?.asSaved ?? JSON.stringify(diskAgents), false),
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
    // A new ID for a record copied from another project is a repair too.
    const held = disk.held ?? (reassignment && isDeleteRunning() ? { skipBackup: false } : undefined);
    if (held) {
      const renamed = reassignment && new Map(reassignment.reassigned.map(({ agent, oldId }) => [oldId, agent.id]));
      entry.heldRepair = { skipBackup: held.skipBackup, ...(renamed && { renamed }) };
      const iconsCopied = !!reassignment && await copyIconsForReassignedAgents(reassignment.reassigned);
      afterDeletes(() => saveHeldRepair(projectPath, entry, iconsCopied));
    } else if (reassignment) {
      // Mark dirty before awaiting so the agents.json watcher cannot drop the
      // reassignment from the cache before it is persisted.
      entry.revision++;
      entry.dirty = true;
      invalidateColdWrites(projectPath);
      scheduleFlush(projectPath, entry);
      if (await copyIconsForReassignedAgents(reassignment.reassigned) && configCache.get(projectPath) === entry) {
        if (isDeleteRunning()) {
          afterDeletes(() => saveHeldRepair(projectPath, entry, true));
        } else {
          entry.revision++;
          entry.dirty = true;
          scheduleFlush(projectPath, entry);
        }
      }
    }
  }
  return exposeAgents(entry);
}

export async function writeAgents(projectPath: string, agents: DurableAgentConfig[], deferFlush = false, accepted?: () => void, persistence?: AgentPersistenceMutation, written?: { agentId: string; fields: readonly string[] }, writePrecondition?: AgentConfigWritePrecondition): Promise<void> {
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
    const read = JSON.stringify(disk.agents);
    baseline = { diskSnapshot: disk.held?.asSaved ?? read, heldRepair: disk.held && { skipBackup: disk.held.skipBackup } };
    // A reader/writer may have installed an entry while disk I/O was pending.
    entry = configCache.get(projectPath);
    assertAgentMutationAuthority();
    remote?.check();
    writePrecondition?.check();
    if (
      coldWrite.invalidated
      || droppedBaselines.has(projectPath)
      || (entry && (entry.revision > 0 || entry.dirty || entry.pendingFlush !== null || JSON.stringify(entry.agents) !== read))
    ) {
      throw new Error('Agent configuration changed while reloading disk baseline; retry the operation');
    }
  }
  if (!entry) {
    entry = newCacheEntry(agents, baseline!.diskSnapshot, true);
    // This write saves any held repairs along with the change.
    entry.heldRepair = baseline!.heldRepair;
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
          // Archiving can remove a thousand at once.
          removedAgents: removed.slice(0, 50).map((a) => ({ id: a.id, name: a.name })),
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

interface ProjectCreationRecovery {
  finished: boolean;
  started?: Promise<void>;
  targets?: WeakMap<DurableAgentConfig, Promise<void>>;
}

/** Recovery of interrupted creations, scheduled once per project per launch. */
const creationRecoveries = new Map<string, ProjectCreationRecovery>();

/** Settle recovery of the named record before deleting it. The project-wide pass may be held by this delete. */
export async function settleCreationRecovery(projectPath: string, agent: DurableAgentConfig): Promise<void> {
  const recovery = creationRecoveries.get(projectPath);
  if (!recovery || recovery.finished) return;
  // Even a started project-wide pass can pause for this delete.
  const targets = recovery.targets ??= new WeakMap<DurableAgentConfig, Promise<void>>();
  const settled = targets.get(agent) ?? runCreationRecovery(projectPath, agent);
  targets.set(agent, settled);
  await settled;
}

type RecoverCreations = (projectPath: string, target?: DurableAgentConfig) => Promise<unknown>;
let recoverCreations: RecoverCreations = () => Promise.reject(new Error('Creation recovery is not registered'));
/** `agent-config.ts` creates agents, so it says how to recover a creation that was interrupted. */
export function setCreationRecovery(recover: RecoverCreations): void {
  recoverCreations = recover;
}

async function runCreationRecovery(projectPath: string, target?: DurableAgentConfig): Promise<void> {
  try {
    await recoverCreations(projectPath, target);
  } catch (err) {
    // telemetry-exempt: logged via logFailure; background creation recovery is best-effort and retried on next load.
    logFailure('core:agent-config', 'Failed to clean up an interrupted agent creation', err, { projectPath }, 'error');
  }
}

function scheduleCreationRecovery(projectPath: string, agents: DurableAgentConfig[]): void {
  if (creationRecoveries.has(projectPath)) return;
  const recovery: ProjectCreationRecovery = { finished: !agents.some((a) => a.creation?.state === 'creating') };
  creationRecoveries.set(projectPath, recovery);
  if (recovery.finished) return;
  const start = () => {
    if (creationRecoveries.get(projectPath) !== recovery) return;
    recovery.started = runCreationRecovery(projectPath).finally(() => {
      recovery.finished = true;
      delete recovery.targets;
    });
  };
  // The delete only covers its named agents. Run the whole-project pass after the last delete (#6825).
  if (isDeleteRunning()) afterDeletes(start);
  else start();
}

/**
 * Clear the in-memory cache (cancels pending timers without flushing) and close
 * the agents.json watchers. Useful for tests. The watcher's own events use
 * dropCacheEntry instead, so the watcher stays open (#2729).
 */
export function clearAgentConfigCache(projectPath?: string): void {
  invalidateColdWrites(projectPath);
  bumpConfigGeneration();
  const entries = projectPath ? [configCache.get(projectPath)].filter((entry): entry is CacheEntry => !!entry) : configCache.values();
  for (const entry of entries) cancelFlushTimer(entry);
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

export const projectInitializations = new Map<string, Promise<void>>();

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
    const verified = signature && signature !== 'missing' ? { agents: parsed, signature } : undefined;
    await readAgents(projectPath, verified);
    const recovery = creationRecoveries.get(projectPath)?.started;
    if (recovery) await waitForRecoveryOrDelete(recovery);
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
      logFailure('core:agent-config', 'Agent settings need verification before initialization; showing available records without recovery', err, { projectPath: project.path });
    });
    turn = (turn ?? Promise.resolve()).then(() => settledOrSlow(done, project.path));
    return done;
  }));
}
