/** Writing changed agents back to `agents.json`: a moment after a change, again after a failure, and at once when a caller needs them saved. */
import { DurableAgentConfig } from '../../shared/types';
import { persist } from '../telemetry/persist';
import { type CommitPrecondition, replaceFile } from '../util/atomic-file';
import { readStateFile, writeStateFileWithBackup } from '../util/state-file-backup';
import {
  baselineOf, buildAgentsById, type CacheEntry, cancelFlushTimer, configCache, type PendingAgentPersistence, retireRefusedAgentChanges,
  retireUnpersistedAgentConfig,
} from './agent-config-cache';
import { configWatchers, ensureConfigWatcher, isOwnAgentsText, refreshAgentsFileSignature } from './agent-config-watch';
import { assertAgentMutationAuthority, currentCreationGit, ensureCreationDirectory } from './agent-git';
import { clubhouseDir } from './agent-worktree-plan';
import {
  AgentConfigBackupGuardError, agentsBackupPath, agentsConfigPath, agentsFileText, deduplicateAgents, hashAgentsFile, ImportedBackupGuardError,
  isAgentRecord, mergeExternalAgents, normalizeHelperFields, readConfigFileIfPresent, readTextFile,
} from './agents-file';
import { pathExists } from './fs-utils';
import { logFailure } from './log-failure';
import { appLog } from './log-service';
import { trackOperation } from './main-stall-monitor';
import type { SettingsCommitPrecondition } from './settings-store';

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

/**
 * Persistence barrier: resolves only once disk reflects the latest in-memory
 * state. A mutation that lands while a write is in flight keeps the entry dirty,
 * so the loop writes again instead of returning after the older write.
 */
export async function flushEntry(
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

/** A held repair left the file as it was: take its records as the load did, deduplicated, remapped and normalized (#6823). */
function asLoaded(rows: DurableAgentConfig[], held: CacheEntry['heldRepair']): DurableAgentConfig[] {
  if (!held) return rows;
  const mapped = deduplicateAgents(rows).agents.map((row) => {
    const id = held.renamed?.get(row.id);
    const parentAgentId = !row.parentProjectPath && row.parentAgentId ? held.renamed?.get(row.parentAgentId) : undefined;
    return {
      ...row,
      ...(id && { id }),
      ...(parentAgentId && { parentAgentId }),
    };
  });
  normalizeHelperFields(mapped);
  return mapped;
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
    catch (error) {
      // telemetry-exempt: refuse() retires unpersisted changes and unconditionally rethrows error (`never`)
      return refuse(row, error);
    }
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
      prepare: async () => {
        for (const row of guards) {
          try { if (row.refused) throw row.refused; await row.precondition.prepare(); }
          catch (error) {
            // telemetry-exempt: refuse() retires unpersisted changes and unconditionally rethrows error (`never`)
            refuse(row, error);
          }
        }
      },
      check: () => { for (const row of guards) checkGuard(row); },
    } : undefined;
    if (precondition) { await precondition.prepare(); precondition.check(); }
    const saved = entry.diskSnapshot;
    const held = entry.heldRepair;
    const baseline = () => asLoaded(baselineOf({ diskSnapshot: saved }), held);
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
        externalAgents = asLoaded(currentAgents, held);
        merged = mergeExternalAgents(baseline(), JSON.parse(snapshotText) as DurableAgentConfig[], externalAgents);
      }
    }
    const written = merged ? JSON.stringify(merged) : snapshotText;
    let backupFailure: AgentConfigBackupGuardError | undefined;
    try {
      await writeAgentsToDisk(projectPath, merged ?? rows, { precondition, snapshot: written, ...(!merged && { text: fileText }), skipBackup: entry.heldRepair?.skipBackup, committed: () => {
        primaryCommitted = true;
        delete entry.heldRepair;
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
      entry.agents = mergeExternalAgents(baseline(), entry.agents, externalAgents);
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

export function scheduleFlush(projectPath: string, entry: CacheEntry, delay = FLUSH_DELAY_MS): void {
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
        // telemetry-exempt: bounded I/O retries continue; terminal failures return to flushAllAgentConfigs which logs and throws AgentConfigFlushError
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
