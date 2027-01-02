import { assertRemoteManagementAuthority, outsideRemoteManagementCall } from './remote-management-authority';
import { isCopilotHooksDocument, isCopilotClubhouseHookEntry, hasUnrecognizedCopilotCallback } from '../orchestrators/copilot-hooks-document';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { ATTR } from '../../shared/telemetry/attributes';
import { OrchestratorProvider } from '../orchestrators/types';
import { errorText } from '../../shared/error-text';
import { isRecord } from '../../shared/records';
import { logFailure } from './log-failure';
import { appLog } from './log-service';
import { replaceFile } from '../util/atomic-file';
import { orIfMissing } from '../util/missing-file';
import { pathExists } from './fs-utils';
import { isAntigravityWorkspaceMcpPath, restoreAntigravityWorkspaceMcp } from '../orchestrators/antigravity/mcp-config';
import { isAntigravityHooksPath, removeAntigravityHooks } from '../orchestrators/antigravity/hooks';
import { scrubClubhouseNonce, scrubClubhouseNonceToml, stripClubhouseMcp, stripClubhouseMcpToml } from './clubhouse-mcp/injection';
import { serialQueue } from '../util/serial-queue';
import { assertWorkspaceConfigPath, isCopilotWorkspaceMcpPath } from './workspace-config-path';

/** Optional observer for a cleanup that needs manual repair; existing callers need no changes. */
export interface ConfigCleanupOptions {
  onRepairRequired?: (message: string) => void;
  workspace?: string;
}

function isCopilotHooksPath(file: string): boolean {
  return file.endsWith(path.join('.github', 'hooks', 'hooks.json'));
}

/** Codex treats even an empty project config directory as needing trust. */
export async function removeEmptyCodexHooksDirectory(file: string): Promise<void> {
  if (!file.endsWith(path.join('.codex', 'hooks.json'))) return;
  try {
    // rmdir only removes an empty directory, preserving every user config file.
    assertRemoteManagementAuthority();
    await fsp.rmdir(path.dirname(file));
  } catch (err) {
    // telemetry-exempt: an absent or occupied directory is expected; unexpected failures are logged.
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') {
      logFailure('core:config-pipeline', 'Could not remove empty Codex config directory', err, { filePath: file });
    }
  }
}

/** Log a file left as it is for the person to repair, and tell the observer. */
function reportRepair(provider: string, warning: string, repair: { file: string; detail: string; message: string }, options?: ConfigCleanupOptions): void {
  appLog('core:config-pipeline', 'warn', warning, { meta: { filePath: repair.file, detail: repair.detail } });
  try { options?.onRepairRequired?.(repair.message); }
  catch (err) {
    // telemetry-exempt: a failed observer cannot authorize cleanup or change a skipped outcome; logged.
    logFailure('core:config-pipeline', `${provider} repair notice failed`, err);
  }
}

function reportCopilotRepair(file: string, detail: string, options?: ConfigCleanupOptions): void {
  const message = `Copilot hooks at ${file}: ${detail}. Review and repair the file, then wake the agent again.`;
  reportRepair('Copilot', 'Copilot hooks require manual repair', { file, detail, message }, options);
}

async function cleanupCopilotHooksFile(file: string, options?: ConfigCleanupOptions, checkPath?: () => void): Promise<boolean> {
  let contents: string;
  try { contents = await fsp.readFile(file, 'utf-8'); }
  catch (err) {
    // telemetry-exempt: report unreadable hooks without logging the user contents.
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') reportCopilotRepair(file, 'could not read current contents; left unchanged', options);
    return false;
  }
  let current: unknown;
  try { current = JSON.parse(contents); }
  catch {
    // telemetry-exempt: the repair notice reports invalid JSON without exposing contents.
    reportCopilotRepair(file, 'invalid JSON; left unchanged', options);
    return false;
  }
  if (!isCopilotHooksDocument(current) || hasUnrecognizedCopilotCallback(current)) {
    reportCopilotRepair(file, 'invalid, unsupported, or conflicting document; left unchanged', options);
    return false;
  }
  if (!Object.values(current.hooks).some((entries) => entries.some(isCopilotClubhouseHookEntry))) return false;
  const hooks: Record<string, unknown[]> = {};
  for (const [event, entries] of Object.entries(current.hooks)) {
    const kept = entries.filter((entry) => !isCopilotClubhouseHookEntry(entry));
    if (kept.length || entries.length === 0) hooks[event] = kept;
  }
  try {
    assertRemoteManagementAuthority();
    checkPath?.();
    await fsp.writeFile(file, JSON.stringify({ ...current, hooks }, null, 2), 'utf-8');
    return true;
  } catch (err) {
    // telemetry-exempt: the repair notice reports the unconfirmed cleanup.
    logFailure('core:config-pipeline', 'Failed to write Copilot hooks cleanup', err);
    reportCopilotRepair(file, 'cleanup write failed; inspect current contents', options);
    return false;
  }
}

interface FileSnapshot {
  originalContent: string | null; // null = file didn't exist before us, or see readFailed
  /** The file was there but could not be read, so cleanup must never delete it. */
  readFailed: boolean;
  refCount: number;
  preserveIfUnchanged?: boolean;
  workspace?: string;
}

/** Keyed by absolute file path */
const snapshots = new Map<string, FileSnapshot>();
/** agentId → set of file paths this agent references */
const agentFiles = new Map<string, Set<string>>();

/**
 * Simple promise-based mutex to serialize snapshot/restore operations.
 * Prevents concurrent agent exits from corrupting config files via
 * overlapping read-modify-write cycles on the shared snapshots Map.
 */
let withMutex = serialQueue();

/**
 * The snapshot key. Antigravity's workspace MCP file is keyed by its real
 * path, like its ownership receipt, so agents reaching one worktree through a
 * symlink alias share one refcount and the first to stop can't strip the
 * bridge line another still uses. Other files keep `path.resolve` as before.
 */
async function snapshotKey(filePath: string): Promise<string> {
  const absPath = path.resolve(filePath);
  if (!isAntigravityWorkspaceMcpPath(absPath) && !isAntigravityHooksPath(absPath)) return absPath;
  const worktree = path.dirname(path.dirname(absPath));
  try { return path.join(await fsp.realpath(worktree), path.relative(worktree, absPath)); }
  catch {
    // telemetry-exempt: an unresolvable worktree can't be written either; its merge refuses on its own.
    return absPath;
  }
}

/**
 * Snapshot a config file before the first agent writes to it.
 * refCount counts the agents referencing the file: one restore releases an
 * agent, however many times it took the snapshot (a replaced run, #4354).
 */
export function snapshotFile(agentId: string, filePath: string, workspace?: string): Promise<void> {
  // Copilot gets explicit MCP delivery. Its workspace JSONC belongs to the user.
  if (isCopilotWorkspaceMcpPath(filePath)) return Promise.resolve();
  return withMutex(async () => {
    if (workspace) assertWorkspaceConfigPath(workspace, filePath);
    const absPath = await snapshotKey(filePath);
    const checkedWorkspace = workspace && (absPath === path.resolve(filePath) ? workspace : await fsp.realpath(workspace));
    if (checkedWorkspace) assertWorkspaceConfigPath(checkedWorkspace, absPath);

    if (!snapshots.has(absPath)) {
      let originalContent: string | null = null;
      let readFailed = false;
      try {
        originalContent = await fsp.readFile(absPath, 'utf-8');
      } catch (err) {
        // telemetry-exempt: a file missing at snapshot time is expected; unreadable files are logged.
        // Only ENOENT means there is no file yet (restore may then delete ours).
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          readFailed = true;
          appLog('core:config-pipeline', 'warn', 'Snapshot read failed; cleanup will not delete this file', {
            meta: { filePath: absPath, error: errorText(err) },
          });
        }
      }
      snapshots.set(absPath, { originalContent, readFailed, refCount: 0 });
      appLog('core:config-pipeline', 'info', `Snapshot saved`, {
        meta: { filePath: absPath, existed: originalContent !== null || readFailed },
      });
    }

    const snapshot = snapshots.get(absPath)!;
    if (checkedWorkspace) snapshot.workspace = checkedWorkspace;
    let files = agentFiles.get(agentId);
    if (!files) {
      files = new Set();
      agentFiles.set(agentId, files);
    }
    if (!files.has(absPath)) snapshot.refCount++;
    files.add(absPath);
  });
}

/**
 * Restore config files for a single agent.
 * Decrements refCount; when it hits 0, restores the original file.
 */
export function restoreForAgent(agentId: string, options?: ConfigCleanupOptions): Promise<void> {
  return outsideRemoteManagementCall(() => withMutex(async () => {
    const files = agentFiles.get(agentId);
    if (!files) return;

    // Remove agent tracking first to prevent double-call with the same agentId
    agentFiles.delete(agentId);

    for (const absPath of files) {
      const snapshot = snapshots.get(absPath);
      if (!snapshot) continue;

      snapshot.refCount--;
      if (snapshot.refCount <= 0) {
        snapshots.delete(absPath);
        await restoreConfigFile(absPath, snapshot, options);
      }
    }
  }));
}

/**
 * Restore all snapshots immediately (for app quit).
 */
export function restoreAll(options?: ConfigCleanupOptions): Promise<void> {
  return outsideRemoteManagementCall(() => withMutex(async () => {
    for (const [absPath, snapshot] of snapshots) {
      await restoreConfigFile(absPath, snapshot, options);
    }
    snapshots.clear();
    agentFiles.clear();
  }));
}

/**
 * Check if a file path is already being tracked.
 */
export function hasSnapshot(filePath: string): boolean {
  return snapshots.has(path.resolve(filePath));
}

/** A refused hook setup must not turn its untouched snapshot into a cleanup write. */
export function preserveUnchangedSnapshot(filePath: string): Promise<void> {
  return withMutex(async () => {
    const snapshot = snapshots.get(await snapshotKey(filePath));
    if (snapshot) snapshot.preserveIfUnchanged = true;
  });
}

/**
 * Resolve the hooks config file path for a provider in a given project directory.
 * Returns null if the provider doesn't support hooks.
 */
export function getHooksConfigPath(provider: OrchestratorProvider, cwd: string): string | null {
  if (!provider.getCapabilities().hooks) return null;
  const { configDir, hooksFile, localSettingsFile } = provider.conventions;
  // hooksFile wins when the provider keeps hooks apart from its settings file.
  return path.join(cwd, configDir, hooksFile ?? localSettingsFile);
}

/**
 * Check if a hook entry was written by Clubhouse.
 * Require a nonce marker or the generated loopback callback command shape.
 */
export function isClubhouseHookEntry(entry: unknown): boolean {
  if (!isRecord(entry)) return false;
  // Claude Code format: { hooks: [{ type: 'command', command: '...' }] }
  if (Array.isArray(entry.hooks)) return entry.hooks.some((hook) => isRecord(hook) && isClubhouseCommand(hook.command));
  // Copilot format: { type: 'command', bash: '...' }, else a direct command field (flat format)
  return isClubhouseCommand(typeof entry.bash === 'string' ? entry.bash : entry.command);
}

function isClubhouseCommand(cmd: unknown): boolean {
  if (typeof cmd !== 'string') return false;
  if (cmd.includes('X-Clubhouse-Nonce') || cmd.includes('CLUBHOUSE_HOOK_NONCE')) return true;
  return /^(?:cat \| )?curl -s -X POST http:\/\/(?:127\.0\.0\.1|localhost):(?:\d+|\$\{CLUBHOUSE_HOOK_PORT\}|%CLUBHOUSE_HOOK_PORT%)\/hook\/(?:\$\{CLUBHOUSE_AGENT_ID\}|%CLUBHOUSE_AGENT_ID%)(?: \|\| true| \|\| \(exit \/b 0\))?$/.test(cmd);
}

/**
 * Strip Clubhouse hook entries from a parsed settings object.
 * Returns a new object with only user-authored hooks preserved.
 * If no hooks remain for an event key, that key is removed.
 * If no hook keys remain at all, the `hooks` property is removed.
 */
export function stripClubhouseHooks(settings: Record<string, unknown>): Record<string, unknown> {
  const hooks = settings.hooks;
  if (!hooks || typeof hooks !== 'object') return settings;

  const hooksObj = hooks as Record<string, unknown[]>;
  const cleaned: Record<string, unknown[]> = {};

  for (const [eventKey, entries] of Object.entries(hooksObj)) {
    if (!Array.isArray(entries)) continue;
    const userEntries = entries.flatMap((entry) => {
      if (!isClubhouseHookEntry(entry)) return [entry];
      const group = entry as Record<string, unknown>;
      if (!Array.isArray(group.hooks)) return [];
      const kept = group.hooks.filter((hook) => !isClubhouseHookEntry(hook));
      return kept.length ? [{ ...group, hooks: kept }] : [];
    });
    if (userEntries.length > 0) {
      cleaned[eventKey] = userEntries;
    }
  }

  const result = { ...settings };
  if (Object.keys(cleaned).length > 0) {
    result.hooks = cleaned;
  } else {
    delete result.hooks;
  }
  return result;
}

/**
 * Strip Clubhouse-injected hook entries from an on-disk JSON config file that
 * belongs to a *stopped* agent — one with no live snapshot in this process.
 *
 * The per-orchestrator hook-server disable path uses the snapshot/restore
 * pipeline for running agents, but stopped durable agents have no in-memory
 * snapshot: their hook file still sits on disk and keeps firing after the
 * toggle is turned off. This reconciles those files directly.
 *
 * Reads the current file, removes our hook entries (preserving user-authored
 * hooks and sibling settings such as Copilot's `version`), and writes it back.
 * If stripping collapses the file to an empty object, the file is deleted.
 * No-ops (returns false) when the file is missing, not valid JSON, or contains
 * no Clubhouse entries. Mutex-guarded so it serialises with snapshot/restore
 * on the same path. Returns true only when an entry was actually removed.
 */
export function stripClubhouseHooksFromFile(filePath: string, options?: ConfigCleanupOptions): Promise<boolean> {
  return withMutex(async () => {
    const absPath = path.resolve(filePath);
    const workspace = options?.workspace;
    const checkPath = workspace ? () => assertWorkspaceConfigPath(workspace, absPath) : undefined;
    checkPath?.();
    if (isCopilotHooksPath(absPath)) return cleanupCopilotHooksFile(absPath, options, checkPath);
    if (isAntigravityHooksPath(absPath)) return restoreAntigravityFile(absPath, options);
    if (!(await pathExists(absPath))) {
      checkPath?.();
      await removeEmptyCodexHooksDirectory(absPath);
      return false;
    }

    let current: unknown;
    try {
      current = JSON.parse(await fsp.readFile(absPath, 'utf-8'));
    } catch {
      // telemetry-exempt: inaccessible or invalid hooks are left untouched.
      return false; // unreadable / not valid JSON — leave it untouched
    }
    if (!isRecord(current) || !current.hooks || typeof current.hooks !== 'object') return false;
    if (!Object.values(current.hooks).some((entries) => Array.isArray(entries) && entries.some(isClubhouseHookEntry))) return false;

    const cleaned = stripClubhouseHooks(current);
    try {
      assertRemoteManagementAuthority();
      checkPath?.();
      if (Object.keys(cleaned).length === 0) {
        await fsp.unlink(absPath);
        checkPath?.();
        await removeEmptyCodexHooksDirectory(absPath);
        appLog('core:config-pipeline', 'info', 'Stripped Clubhouse hooks from stopped agent (deleted, no remaining settings)', {
          meta: { filePath: absPath },
        });
      } else {
        await fsp.writeFile(absPath, JSON.stringify(cleaned, null, 2), 'utf-8');
        appLog('core:config-pipeline', 'info', 'Stripped Clubhouse hooks from stopped agent', {
          meta: { filePath: absPath },
        });
      }
      return true;
    } catch (err) {
      // telemetry-exempt: the operation's failure is already recorded in the app log below.
      appLog('core:config-pipeline', 'error', 'Failed to strip hooks from stopped agent config', {
        meta: { filePath: absPath, error: errorText(err) },
      });
      return false;
    }
  });
}

/** Check if a file path looks like a TOML config file. */
function isTomlFile(filePath: string): boolean {
  return filePath.endsWith('.toml');
}

async function restoreConfigFile(absPath: string, snapshot: FileSnapshot, options?: ConfigCleanupOptions): Promise<void> {
  const { workspace } = snapshot;
  const checkPath = workspace ? () => assertWorkspaceConfigPath(workspace, absPath) : undefined;
  try {
    checkPath?.();
    await restoreSnapshot(absPath, snapshot, options, checkPath);
    checkPath?.();
    await removeEmptyCodexHooksDirectory(absPath);
  } catch (error) {
    // telemetry-exempt: the refusal is recorded without attempting cleanup on the unsafe path.
    logFailure('core:config-pipeline', 'Could not safely release workspace config', error, { filePath: absPath });
  }
}

async function restoreSnapshot(absPath: string, snapshot: FileSnapshot, options?: ConfigCleanupOptions, checkPath?: () => void): Promise<void> {
  if (snapshot.preserveIfUnchanged) {
    if (snapshot.originalContent === null) return;
    try {
      if (await fsp.readFile(absPath, 'utf-8') === snapshot.originalContent) return;
    } catch (err) {
      // telemetry-exempt: setup already reported its failure; cleanup only explains why it left user bytes untouched.
      appLog('core:config-pipeline', 'warn', 'Refused hook config cleanup skipped: current file could not be read', {
        meta: { filePath: absPath, error: errorText(err) },
      });
      return;
    }
  }
  // Antigravity's files are cleaned from their current bytes only: the bridge
  // line comes out of the workspace MCP file (#3794), and `clubhouse-status`
  // out of the hooks file by receipt (#3795). Everything else stays. Never the
  // generic re-serialize, unlink-on-corrupt or snapshot fallback.
  if (isAntigravityWorkspaceMcpPath(absPath) || isAntigravityHooksPath(absPath)) {
    await restoreAntigravityFile(absPath, options);
    return;
  }
  // Keep Copilot out of generic corrupt-file unlink/snapshot-fallback recovery.
  if (isCopilotHooksPath(absPath)) {
    await cleanupCopilotHooksFile(absPath, options, checkPath);
    return;
  }
  // Both restores work from the current bytes only. A read, write or delete
  // that fails lands here and nothing else is done to the file: never a delete
  // or a write-back of the snapshot (#6128).
  try {
    const existed = snapshot.originalContent !== null || snapshot.readFailed;
    // A file we created may hold settings written since, so it is cleaned, not just deleted.
    if (!existed && !(await pathExists(absPath))) return;
    if (isTomlFile(absPath)) {
      await restoreTomlSnapshot(absPath, existed, checkPath);
    } else {
      await restoreJsonSnapshot(absPath, existed, checkPath);
    }
  } catch (err) {
    // telemetry-exempt: the warning includes the restore-failure telemetry event.
    appLog('core:config-pipeline', 'warn', `Failed to restore`, {
      meta: { filePath: absPath, error: errorText(err) },
      telemetry: { event: 'clubhouse.config.restore_failed', attrs: [ATTR.configFormat(isTomlFile(absPath) ? 'toml' : 'json')] },
    });
  }
}

/** The current text, or null when the file is already gone. Other read errors throw. */
const readIfPresent = (absPath: string): Promise<string | null> => orIfMissing(fsp.readFile(absPath, 'utf-8'), null);

/** Atomic, and written to a symlink's target so a linked config stays linked. */
async function writeRestored(absPath: string, body: string, checkPath?: () => void): Promise<void> {
  if (checkPath) {
    const check = () => { assertRemoteManagementAuthority(); checkPath(); };
    check();
    await replaceFile(absPath, body, undefined, { prepare: async () => check(), check });
    return;
  }
  const target = await fsp.realpath(absPath);
  assertRemoteManagementAuthority();
  await replaceFile(target, body, undefined);
}

/**
 * Take what Clubhouse added out of Antigravity's hooks file or its workspace MCP
 * file, leaving everything else. Returns whether there was something to take out.
 */
async function restoreAntigravityFile(file: string, options?: ConfigCleanupOptions): Promise<boolean> {
  const hooks = isAntigravityHooksPath(file);
  const name = hooks ? 'Antigravity hooks' : 'Antigravity MCP config';
  let result: Awaited<ReturnType<typeof removeAntigravityHooks | typeof restoreAntigravityWorkspaceMcp>>;
  try { result = hooks ? await removeAntigravityHooks(path.dirname(path.dirname(file))) : await restoreAntigravityWorkspaceMcp(file); }
  catch (err) {
    // telemetry-exempt: becomes the repair notice and warning below; user bytes are left as they are.
    result = { repair: `cleanup failed (${errorText(err)})` };
  }
  if (typeof result === 'string') {
    appLog('core:config-pipeline', 'info', `Restored ${name}`, { meta: { filePath: file, result } });
    return result !== 'clean';
  }
  const message = `${name} at ${file}: ${result.repair}; left unchanged. Review the file and remove any ${hooks ? '"clubhouse-status" hook' : '"clubhouse" entry'} Clubhouse added.`;
  reportRepair('Antigravity', `${name} ${hooks ? 'require' : 'requires'} manual repair`, { file, detail: result.repair, message }, options);
  return false;
}

async function restoreJsonSnapshot(absPath: string, existed: boolean, checkPath?: () => void): Promise<void> {
  const text = await readIfPresent(absPath);
  if (text === null) return;
  let current: unknown;
  let parseError: string | undefined;
  try {
    current = JSON.parse(text);
  } catch (err) {
    // telemetry-exempt: reported by the warning below; only the error name, as its message quotes the file.
    parseError = err instanceof Error ? err.name : 'unknown';
  }
  if (!isRecord(current)) {
    appLog('core:config-pipeline', 'warn', 'Restore skipped: invalid JSON; left unchanged', {
      meta: { filePath: absPath, error: parseError ?? 'not a JSON object' },
    });
    return;
  }
  const cleaned = scrubClubhouseNonce(stripClubhouseMcp(stripClubhouseHooks(current)));
  if (!existed) {
    if (cleaned.mcpServers && typeof cleaned.mcpServers === 'object' && Object.keys(cleaned.mcpServers).length === 0) {
      delete cleaned.mcpServers;
    }
    if (Object.keys(cleaned).length === 0) {
      assertRemoteManagementAuthority();
      checkPath?.();
      await fsp.unlink(absPath);
      appLog('core:config-pipeline', 'info', `Restored (deleted, no remaining settings)`, { meta: { filePath: absPath } });
      return;
    }
  }
  await writeRestored(absPath, JSON.stringify(cleaned, null, 2), checkPath);
  appLog('core:config-pipeline', 'info', `Restored (stripped Clubhouse entries)`, { meta: { filePath: absPath } });
}

async function restoreTomlSnapshot(absPath: string, existed: boolean, checkPath?: () => void): Promise<void> {
  const current = await readIfPresent(absPath);
  if (current === null) return;
  let cleaned = scrubClubhouseNonceToml(stripClubhouseMcpToml(current));
  if (!existed) {
    cleaned = cleaned.trim();
    if (cleaned.length === 0) {
      assertRemoteManagementAuthority();
      checkPath?.();
      await fsp.unlink(absPath);
      appLog('core:config-pipeline', 'info', `Restored TOML (deleted, no remaining config)`, { meta: { filePath: absPath } });
      return;
    }
    cleaned += '\n';
  }
  await writeRestored(absPath, cleaned, checkPath);
  appLog('core:config-pipeline', 'info', `Restored TOML (stripped Clubhouse MCP)`, { meta: { filePath: absPath } });
}

/** For testing: reset all internal state */
export function _resetForTesting(): void {
  snapshots.clear();
  agentFiles.clear();
  withMutex = serialQueue();
}
