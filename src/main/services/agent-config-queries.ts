/**
 * Looking up saved agents: lists, one agent, what is known without reading the disk, and the backup's list,
 * which can be restored. Apart from that restore, nothing here changes them. A read says when it can't vouch
 * for every record, so that nothing is decided from a partial list. Import these from `agent-config.ts`.
 */
import { readStateFile, readStateFileWithBackup } from '../util/state-file-backup';
import { validateStoredExecutionPolicy } from '../../shared/execution-policy';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { createHash } from 'crypto';
import { DurableAgentConfig } from '../../shared/types';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { appLog } from './log-service';
import { pathExists } from './fs-utils';
import { projectIdentity, reassignForeignAgentIds, copyIconsForReassignedAgents } from './agent-ids';
import { clubhouseDir } from './agent-worktree-plan';
import { isMissingFileError } from '../util/missing-file';
import {
  agentsBackupPath, agentsConfigPath, type CacheEntry, chatTipUncertainProjects, clearAgentConfigCache, configCache, configGeneration,
  ensureConfigWatcher, flushAgentConfig, initializeDurableProject, isAgentRecord, normalizeHelperFields, notifyAgentConfigChanged,
  onAgentConfigChanged, projectInitializations, readAgents, readConfigFileIfPresent, readTextFile, validateAgentConfigs, writeAgents,
  writeAgentsToDisk,
} from './agent-config-store';

import { readOnlyWorktreeFile } from './read-only-worktree-file';
import { errorText } from '../../shared/error-text';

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
    await writeAgentsToDisk(projectPath, info.backupAgents, { skipBackup: true });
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
  await flushAgentConfig(projectPath);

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
    const detail = err instanceof SyntaxError ? 'The saved agent file is not valid JSON.' : errorText(err);
    throw new Error(`Cannot verify the saved execution policy. Open this agent’s Settings and choose Restore saved backup, or repair .clubhouse/agents.json before starting it. ${detail}`);
  }
}

export { peekCachedDurableConfig } from './agent-config-cache';

/** A read ceiling, not a creation limit. */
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
  projectPath: string, options: { strict?: boolean; confined?: boolean } = {},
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
  projectPath: string, options: { strict?: boolean; confined?: boolean } = {},
): Promise<{ agents: readonly DurableAgentConfig[]; readable: boolean; source: DurableSource }> {
  const entry = configCache.get(projectPath);
  if (entry && !options.strict && !options.confined) {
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
      if (options.confined) {
        const relative = path.relative(projectPath, file).split(path.sep).join('/');
        const read = await readOnlyWorktreeFile(projectPath, relative, CACHED_DURABLE_CONFIGS_MAX_BYTES, { strictMissing: true });
        if (read.state === 'missing') continue;
        if (read.state !== 'ok') return { agents: [], readable: false, source: 'uncertain' };
        raw = read.bytes.toString('utf8');
      } else {
        raw = await fsp.readFile(file, 'utf-8');
      }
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
      if (options.confined && parsed.length > CACHED_DURABLE_CONFIGS_MAX_AGENTS) return { agents: [], readable: false, source: 'uncertain' };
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
