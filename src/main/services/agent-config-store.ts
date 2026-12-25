/**
 * The saved agents of each project (`.clubhouse/agents.json`): read once and kept in memory, checked against
 * the file, repaired from its backup, and written back a moment after a change. What an agent can do, and
 * how one is created, changed or removed, is in `agent-config.ts`, which is also where to import this from.
 */
import { replaceFile, type CommitPrecondition } from '../util/atomic-file';
import { readStateFile, writeStateFileWithBackup } from '../util/state-file-backup';
import { captureRemoteManagementAuthority, remoteManagementPrecondition } from './remote-management-authority';
import { assertHandoffControlAuthority } from './handoff-control-authority';
import type { SettingsCommitPrecondition } from './settings-store';
import { validateStoredExecutionPolicy } from '../../shared/execution-policy';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import { DurableAgentConfig } from '../../shared/types';
import { appLog } from './log-service';
import { logFailure } from './log-failure';
import { pathExists } from './fs-utils';
import { persist } from '../telemetry/persist';
import { trackOperation } from './main-stall-monitor';
import { watchWithBackstop, type BackstopWatch } from './watch-with-backstop';
import { currentCreationGit, ensureCreationDirectory, assertAgentMutationAuthority } from './agent-git';
import { projectIdentity, reassignForeignAgentIds, syncAgentIdClaims, copyIconsForReassignedAgents, agentIdOwners } from './agent-ids';
import { clubhouseDir } from './agent-worktree-plan';
import {
  AgentConfigBackupGuardError, agentsBackupPath, agentsConfigPath, agentsFileSignature, agentsFileText, deduplicateAgents, hashAgentsFile,
  ImportedBackupGuardError, isAgentRecord, mergeExternalAgents, normalizeHelperFields, readConfigFileIfPresent, readTextFile, validateAgentConfigs,
} from './agents-file';
import { noteFailureStage } from './agent-config-failures';
import {
  type AgentPersistenceMutation, baselineOf, buildAgentsById, bumpConfigGeneration, type CacheEntry, cancelFlushTimer, cloneAgents, configCache,
  dropCacheEntry, droppedBaselines, inFlightColdWrites, invalidateColdWrites, newCacheEntry, notifyAgentConfigChanged, type PendingAgentPersistence,
  recordAgentFieldWriters, retireRefusedAgentChanges, retireUnpersistedAgentConfig,
} from './agent-config-cache';

export { AgentConfigBackupGuardError, agentsBackupPath, agentsConfigPath, clearHelperLink, isAgentRecord, normalizeHelperFields, readConfigFileIfPresent, readTextFile, validateAgentConfigs } from './agents-file';
export { DurableConfigValidationError, durableConfigFailure, noteFailureStage, validatingField } from './agent-config-failures';
export { agentConfigGeneration, baselineOf, cloneAgent, cloneAgents, configCache, configGeneration, notifyAgentConfigChanged, onAgentConfigChanged, retireRefusedAgentChanges, retireUnpersistedAgentConfig } from './agent-config-cache';
export type { AgentConfigChangeListener, CacheEntry, PendingAgentPersistence } from './agent-config-cache';

/** Populate cache if needed, then return both the agents array and the O(1) ID index. */
export async function readAgentsEntry(projectPath: string): Promise<{ agents: DurableAgentConfig[]; agentsById: Map<string, DurableAgentConfig> }> {
  const agents = await readAgents(projectPath);
  return { agents, agentsById: configCache.get(projectPath)!.agentsById };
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

// Retain accepted read uncertainty for this process: the tip may still hold
// that snapshot after a watcher invalidates the cache and a healthy read wins.
// A later deliberate recovery does not erase uncertainty in an earlier snapshot.
export const chatTipUncertainProjects = new Set<string>();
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
    await writeAgentsToDisk(projectPath, deduped, { skipBackup: droppedInvalid });
  }

  return { agents: deduped, uncertain };
}

export async function writeAgentsToDisk(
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

export function ensureConfigWatcher(projectPath: string): void {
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
  cancelFlushTimer(entry);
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
        logFailure('core:agent-config', 'Failed to write agents.json', err, { projectPath }, 'error');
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
  cancelFlushTimer(entry);
  entry.flushTimer = setTimeout(() => {
    entry.flushTimer = null;
    void flushEntry(projectPath, entry).catch((err) => {
      if (shouldLogFlushError(entry, 'debounced')) {
        logFailure('core:agent-config', 'Debounced agents.json flush failed', err, { projectPath }, 'error');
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
      ...newCacheEntry(agents, JSON.stringify(diskAgents), false),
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
    entry = newCacheEntry(agents, baseline!.diskSnapshot, true);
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

/** Recovery of interrupted creations, run once per project per launch (not on every cache reload). */
const creationRecoveries = new Map<string, Promise<void>>();

let recoverCreations: (projectPath: string) => Promise<unknown> = () => Promise.reject(new Error('Creation recovery is not registered'));
/** `agent-config.ts` creates agents, so it says how to recover a creation that was interrupted. */
export function setCreationRecovery(recover: (projectPath: string) => Promise<unknown>): void {
  recoverCreations = recover;
}

function scheduleCreationRecovery(projectPath: string, agents: DurableAgentConfig[]): void {
  if (creationRecoveries.has(projectPath)) return;
  if (!agents.some((a) => a.creation?.state === 'creating')) {
    creationRecoveries.set(projectPath, Promise.resolve());
    return;
  }
  creationRecoveries.set(projectPath, recoverCreations(projectPath).then((): void => undefined, (err: unknown): void => {
    logFailure('core:agent-config', 'Failed to clean up an interrupted agent creation', err, { projectPath }, 'error');
  }));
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
      logFailure('core:agent-config', 'Agent settings need verification before initialization; showing available records without recovery', err, { projectPath: project.path });
    });
    turn = (turn ?? Promise.resolve()).then(() => settledOrSlow(done, project.path));
    return done;
  }));
}
