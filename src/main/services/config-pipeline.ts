import { assertRemoteManagementAuthority, outsideRemoteManagementCall } from './remote-management-authority';
import { isCopilotHooksDocument, isCopilotClubhouseHookEntry, hasUnrecognizedCopilotCallback } from '../orchestrators/copilot-hooks-document';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { ATTR } from '../../shared/telemetry/attributes';
import { OrchestratorProvider } from '../orchestrators/types';
import { appLog } from './log-service';
import { pathExists } from './fs-utils';
import { isAntigravityWorkspaceMcpPath, restoreAntigravityWorkspaceMcp } from '../orchestrators/antigravity/mcp-config';
import { isAntigravityHooksPath, removeAntigravityHooks } from '../orchestrators/antigravity/hooks';
import { scrubClubhouseNonce, scrubClubhouseNonceToml, stripClubhouseMcp, stripClubhouseMcpToml } from './clubhouse-mcp/injection';

/** Optional observer for a cleanup that needs manual repair; existing callers need no changes. */
export interface ConfigCleanupOptions {
  onRepairRequired?: (message: string) => void;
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
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') {
      appLog('core:config-pipeline', 'warn', 'Could not remove empty Codex config directory', {
        meta: { filePath: file, error: err instanceof Error ? err.message : String(err) },
      });
    }
  }
}

function reportCopilotRepair(file: string, detail: string, options?: ConfigCleanupOptions): void {
  const message = `Copilot hooks at ${file}: ${detail}. Review and repair the file, then wake the agent again.`;
  appLog('core:config-pipeline', 'warn', 'Copilot hooks require manual repair', { meta: { filePath: file, detail } });
  try { options?.onRepairRequired?.(message); }
  catch (err) {
    // A failed observer cannot authorize cleanup or change a skipped outcome.
    appLog('core:config-pipeline', 'warn', 'Copilot repair notice failed', { meta: { error: err instanceof Error ? err.message : String(err) } });
  }
}

async function cleanupCopilotHooksFile(file: string, options?: ConfigCleanupOptions): Promise<boolean> {
  let contents: string;
  try { contents = await fsp.readFile(file, 'utf-8'); }
  catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') reportCopilotRepair(file, 'could not read current contents; left unchanged', options);
    return false;
  }
  let current: unknown;
  try { current = JSON.parse(contents); }
  catch {
    // Preserve the current bytes even if a known-good snapshot exists.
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
    await fsp.writeFile(file, JSON.stringify({ ...current, hooks }, null, 2), 'utf-8');
    return true;
  } catch {
    // A write failure is not evidence of success or of unchanged bytes.
    reportCopilotRepair(file, 'cleanup write failed; inspect current contents', options);
    return false;
  }
}

interface FileSnapshot {
  originalContent: string | null; // null = file didn't exist before us
  refCount: number;
  /**
   * True once another owner has exited via restoreForAgent while other
   * references were still held, deferring its cleanup to the last reference.
   */
  restorePending?: boolean;
  restoreOptions?: ConfigCleanupOptions;
  preserveIfUnchanged?: boolean;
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
let mutexChain = Promise.resolve();
function withMutex<T>(fn: () => Promise<T>): Promise<T> {
  const result = mutexChain.then(fn, fn);
  mutexChain = result.then(() => {}, () => {});
  return result;
}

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
export function snapshotFile(agentId: string, filePath: string): Promise<void> {
  return withMutex(async () => {
    const absPath = await snapshotKey(filePath);

    if (!snapshots.has(absPath)) {
      let originalContent: string | null = null;
      try {
        originalContent = await fsp.readFile(absPath, 'utf-8');
      } catch {
        // File doesn't exist yet — we'll delete it on restore
      }
      snapshots.set(absPath, { originalContent, refCount: 0 });
      appLog('core:config-pipeline', 'info', `Snapshot saved`, {
        meta: { filePath: absPath, existed: originalContent !== null },
      });
    }

    const snapshot = snapshots.get(absPath)!;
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
        await restoreSnapshot(absPath, snapshot, options ?? snapshot.restoreOptions);
        await removeEmptyCodexHooksDirectory(absPath);
      } else {
        // Another agent still holds a reference; record that a writer exited so
        // the last reference still runs cleanup even if it never wrote.
        snapshot.restorePending = true;
        if (options && !snapshot.restoreOptions) snapshot.restoreOptions = options;
      }
    }
  }));
}

/**
 * Release snapshots acquired by an agent whose preparation failed or was
 * cancelled before any write occurred.
 *
 * Drops only this agent's reference without tainting the shared snapshot for
 * any other writer. If this agent was the sole owner (and no earlier writer
 * deferred cleanup via restoreForAgent), the snapshot is discarded without
 * touching the file on disk. If an earlier writer already exited and deferred
 * cleanup to the last reference, cleanup runs now so its changes are removed.
 */
export function releaseUnwrittenForAgent(agentId: string, options?: ConfigCleanupOptions): Promise<void> {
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
        if (snapshot.restorePending) {
          await restoreSnapshot(absPath, snapshot, options ?? snapshot.restoreOptions);
          await removeEmptyCodexHooksDirectory(absPath);
        }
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
      await restoreSnapshot(absPath, snapshot, options);
      await removeEmptyCodexHooksDirectory(absPath);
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
  if (!entry || typeof entry !== 'object') return false;
  const obj = entry as Record<string, unknown>;

  // Claude Code format: { hooks: [{ type: 'command', command: '...' }] }
  if (Array.isArray(obj.hooks)) {
    return obj.hooks.some((h: unknown) => {
      if (!h || typeof h !== 'object') return false;
      const cmd = (h as Record<string, unknown>).command;
      return typeof cmd === 'string' && isClubhouseCommand(cmd);
    });
  }

  // Copilot format: { type: 'command', bash: '...' }
  if (typeof obj.bash === 'string') {
    return isClubhouseCommand(obj.bash);
  }

  // Also check direct command field (flat format)
  if (typeof obj.command === 'string') {
    return isClubhouseCommand(obj.command);
  }

  return false;
}

function isClubhouseCommand(cmd: string): boolean {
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
    if (isCopilotHooksPath(absPath)) return cleanupCopilotHooksFile(absPath, options);
    if (isAntigravityHooksPath(absPath)) return restoreAntigravityHooksFile(absPath, options);
    if (!(await pathExists(absPath))) {
      await removeEmptyCodexHooksDirectory(absPath);
      return false;
    }

    let current: unknown;
    try {
      current = JSON.parse(await fsp.readFile(absPath, 'utf-8'));
    } catch {
      return false; // unreadable / not valid JSON — leave it untouched
    }
    if (!current || typeof current !== 'object' || Array.isArray(current)) return false;

    const settings = current as Record<string, unknown>;
    const hooks = settings.hooks;
    if (!hooks || typeof hooks !== 'object') return false;

    const hadClubhouse = Object.values(hooks as Record<string, unknown>).some(
      (entries) => Array.isArray(entries) && entries.some((e) => isClubhouseHookEntry(e)),
    );
    if (!hadClubhouse) return false;

    const cleaned = stripClubhouseHooks(settings);
    try {
      if (Object.keys(cleaned).length === 0) {
        assertRemoteManagementAuthority();
        await fsp.unlink(absPath);
        await removeEmptyCodexHooksDirectory(absPath);
        appLog('core:config-pipeline', 'info', 'Stripped Clubhouse hooks from stopped agent (deleted, no remaining settings)', {
          meta: { filePath: absPath },
        });
      } else {
        assertRemoteManagementAuthority();
        await fsp.writeFile(absPath, JSON.stringify(cleaned, null, 2), 'utf-8');
        appLog('core:config-pipeline', 'info', 'Stripped Clubhouse hooks from stopped agent', {
          meta: { filePath: absPath },
        });
      }
      return true;
    } catch (err) {
      appLog('core:config-pipeline', 'error', 'Failed to strip hooks from stopped agent config', {
        meta: { filePath: absPath, error: err instanceof Error ? err.message : String(err) },
      });
      return false;
    }
  });
}

/**
 * Old snapshots may hold injected bridge entries or stored MCP nonces.
 * Text that isn't a JSON object is returned as is.
 */
function cleanJsonSnapshotText(content: string): string {
  try {
    const parsed = JSON.parse(content);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return content;
    const before = JSON.stringify(parsed);
    const cleaned = scrubClubhouseNonce(stripClubhouseMcp(parsed));
    return before === JSON.stringify(cleaned) ? content : JSON.stringify(cleaned, null, 2);
  } catch {
    // telemetry-exempt: not JSON, so there is no entry to scrub; restore it as it was.
    return content;
  }
}

/** Check if a file path looks like a TOML config file. */
function isTomlFile(filePath: string): boolean {
  return filePath.endsWith('.toml');
}

async function restoreSnapshot(absPath: string, snapshot: FileSnapshot, options?: ConfigCleanupOptions): Promise<void> {
  if (snapshot.preserveIfUnchanged) {
    if (snapshot.originalContent === null) return;
    try {
      if (await fsp.readFile(absPath, 'utf-8') === snapshot.originalContent) return;
    } catch (err) {
      // telemetry-exempt: setup already reported its failure; cleanup only explains why it left user bytes untouched.
      appLog('core:config-pipeline', 'warn', 'Refused hook config cleanup skipped: current file could not be read', {
        meta: { filePath: absPath, error: err instanceof Error ? err.message : String(err) },
      });
      return;
    }
  }
  // Antigravity's workspace MCP file is cleaned from its current bytes only:
  // the bridge line comes out, everything else stays (#3794). Never the
  // generic re-serialize, unlink-on-corrupt or snapshot fallback.
  if (isAntigravityWorkspaceMcpPath(absPath)) {
    await restoreAntigravityMcpFile(absPath, options);
    return;
  }
  // Antigravity's hooks file: Clubhouse's `clubhouse-status` comes out by
  // receipt, everything else stays (#3795). Never the generic re-serialize.
  if (isAntigravityHooksPath(absPath)) {
    await restoreAntigravityHooksFile(absPath, options);
    return;
  }
  // Keep Copilot out of generic corrupt-file unlink/snapshot-fallback recovery.
  if (isCopilotHooksPath(absPath)) {
    await cleanupCopilotHooksFile(absPath, options);
    return;
  }
  try {
    if (snapshot.originalContent === null) {
      // File didn't exist before us — do a smart cleanup of the current file
      // instead of deleting it, since permissions or other settings may have
      // been written after the snapshot was taken.
      if (await pathExists(absPath)) {
        if (isTomlFile(absPath)) {
          await restoreTomlSnapshot(absPath, null);
        } else {
          await restoreJsonSnapshot(absPath, null);
        }
      }
    } else {
      // File existed before — read current state, strip our entries, and
      // preserve any settings added after snapshot.
      if (isTomlFile(absPath)) {
        await restoreTomlSnapshot(absPath, snapshot.originalContent);
      } else {
        await restoreJsonSnapshot(absPath, snapshot.originalContent);
      }
    }
  } catch (err) {
    appLog('core:config-pipeline', 'error', `Failed to restore`, {
      meta: { filePath: absPath, error: err instanceof Error ? err.message : String(err) },
      telemetry: { event: 'clubhouse.config.restore_failed', attrs: [ATTR.configFormat(isTomlFile(absPath) ? 'toml' : 'json')] },
    });
  }
}

async function restoreAntigravityHooksFile(absPath: string, options?: ConfigCleanupOptions): Promise<boolean> {
  let result: Awaited<ReturnType<typeof removeAntigravityHooks>>;
  try { result = await removeAntigravityHooks(path.dirname(path.dirname(absPath))); }
  catch (err) {
    // telemetry-exempt: becomes the repair notice and warning below; user bytes are left as they are.
    result = { repair: `cleanup failed (${err instanceof Error ? err.message : String(err)})` };
  }
  if (typeof result === 'string') {
    appLog('core:config-pipeline', 'info', 'Restored Antigravity hooks', { meta: { filePath: absPath, result } });
    return result !== 'clean';
  }
  const message = `Antigravity hooks at ${absPath}: ${result.repair}; left unchanged. Review the file and remove any "clubhouse-status" hook Clubhouse added.`;
  appLog('core:config-pipeline', 'warn', 'Antigravity hooks require manual repair', { meta: { filePath: absPath, detail: result.repair } });
  try { options?.onRepairRequired?.(message); }
  catch (err) {
    // telemetry-exempt: a failed observer cannot authorize cleanup or change a skipped outcome; logged.
    appLog('core:config-pipeline', 'warn', 'Antigravity repair notice failed', { meta: { error: err instanceof Error ? err.message : String(err) } });
  }
  return false;
}

async function restoreAntigravityMcpFile(absPath: string, options?: ConfigCleanupOptions): Promise<void> {
  let result: Awaited<ReturnType<typeof restoreAntigravityWorkspaceMcp>>;
  try { result = await restoreAntigravityWorkspaceMcp(absPath); }
  catch (err) {
    // telemetry-exempt: becomes the repair notice and warning below; user bytes are left as they are.
    result = { repair: `cleanup failed (${err instanceof Error ? err.message : String(err)})` };
  }
  if (typeof result === 'string') {
    appLog('core:config-pipeline', 'info', 'Restored Antigravity MCP config', { meta: { filePath: absPath, result } });
    return;
  }
  const message = `Antigravity MCP config at ${absPath}: ${result.repair}; left unchanged. Review the file and remove any "clubhouse" entry Clubhouse added.`;
  appLog('core:config-pipeline', 'warn', 'Antigravity MCP config requires manual repair', { meta: { filePath: absPath, detail: result.repair } });
  try { options?.onRepairRequired?.(message); }
  catch (err) {
    // telemetry-exempt: a failed observer cannot authorize cleanup or change a skipped outcome; logged.
    appLog('core:config-pipeline', 'warn', 'Antigravity repair notice failed', { meta: { error: err instanceof Error ? err.message : String(err) } });
  }
}

async function restoreJsonSnapshot(absPath: string, originalContent: string | null): Promise<void> {
  if (originalContent === null) {
    try {
      const current = JSON.parse(await fsp.readFile(absPath, 'utf-8'));
      const cleaned = scrubClubhouseNonce(stripClubhouseMcp(stripClubhouseHooks(current)));
      if (cleaned.mcpServers && typeof cleaned.mcpServers === 'object' && Object.keys(cleaned.mcpServers).length === 0) {
        delete cleaned.mcpServers;
      }
      if (Object.keys(cleaned).length === 0) {
        assertRemoteManagementAuthority();
        await fsp.unlink(absPath);
        appLog('core:config-pipeline', 'info', `Restored (deleted, no remaining settings)`, { meta: { filePath: absPath } });
      } else {
        assertRemoteManagementAuthority();
        await fsp.writeFile(absPath, JSON.stringify(cleaned, null, 2), 'utf-8');
        appLog('core:config-pipeline', 'info', `Restored (stripped Clubhouse hooks, preserved other settings)`, { meta: { filePath: absPath } });
      }
    } catch {
      assertRemoteManagementAuthority();
      await fsp.unlink(absPath);
      appLog('core:config-pipeline', 'info', `Restored (deleted, not valid JSON)`, { meta: { filePath: absPath } });
    }
  } else {
    try {
      const current = JSON.parse(await fsp.readFile(absPath, 'utf-8'));
      const cleaned = scrubClubhouseNonce(stripClubhouseMcp(stripClubhouseHooks(current)));
      assertRemoteManagementAuthority();
      await fsp.writeFile(absPath, JSON.stringify(cleaned, null, 2), 'utf-8');
      appLog('core:config-pipeline', 'info', `Restored (stripped Clubhouse hooks)`, { meta: { filePath: absPath } });
    } catch {
      assertRemoteManagementAuthority();
      await fsp.writeFile(absPath, cleanJsonSnapshotText(originalContent), 'utf-8');
      appLog('core:config-pipeline', 'info', `Restored original (current file corrupt)`, { meta: { filePath: absPath } });
    }
  }
}

async function restoreTomlSnapshot(absPath: string, originalContent: string | null): Promise<void> {
  if (originalContent === null) {
    // File didn't exist before — strip Clubhouse MCP entry, delete if empty
    try {
      const current = await fsp.readFile(absPath, 'utf-8');
      const cleaned = scrubClubhouseNonceToml(stripClubhouseMcpToml(current)).trim();
      if (cleaned.length === 0) {
        assertRemoteManagementAuthority();
        await fsp.unlink(absPath);
        appLog('core:config-pipeline', 'info', `Restored TOML (deleted, no remaining config)`, { meta: { filePath: absPath } });
      } else {
        assertRemoteManagementAuthority();
        await fsp.writeFile(absPath, cleaned + '\n', 'utf-8');
        appLog('core:config-pipeline', 'info', `Restored TOML (stripped Clubhouse MCP, preserved other config)`, { meta: { filePath: absPath } });
      }
    } catch {
      // File can't be read — try to delete
      try { assertRemoteManagementAuthority(); await fsp.unlink(absPath); } catch { /* already gone */ }
      appLog('core:config-pipeline', 'info', `Restored TOML (deleted, unreadable)`, { meta: { filePath: absPath } });
    }
  } else {
    // File existed before — strip Clubhouse MCP from current state
    try {
      const current = await fsp.readFile(absPath, 'utf-8');
      const cleaned = scrubClubhouseNonceToml(stripClubhouseMcpToml(current));
      assertRemoteManagementAuthority();
      await fsp.writeFile(absPath, cleaned, 'utf-8');
      appLog('core:config-pipeline', 'info', `Restored TOML (stripped Clubhouse MCP)`, { meta: { filePath: absPath } });
    } catch {
      assertRemoteManagementAuthority();
      await fsp.writeFile(absPath, scrubClubhouseNonceToml(originalContent), 'utf-8');
      appLog('core:config-pipeline', 'info', `Restored TOML original (current file unreadable)`, { meta: { filePath: absPath } });
    }
  }
}

/** For testing: reset all internal state */
export function _resetForTesting(): void {
  snapshots.clear();
  agentFiles.clear();
  mutexChain = Promise.resolve();
}
