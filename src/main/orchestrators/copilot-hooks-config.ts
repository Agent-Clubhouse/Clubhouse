import { replaceFile } from '../util/atomic-file';
import { orIfMissing } from '../util/missing-file';
import { assertRemoteManagementAuthority } from '../services/remote-management-authority';
import { isCopilotHooksDocument, isCopilotClubhouseHookEntry, hasUnrecognizedCopilotCallback } from './copilot-hooks-document';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { appLog } from '../services/log-service';
import { keyedSerialQueue } from '../util/serial-queue';
import { errorText } from '../../shared/error-text';
import { assertWorkspaceConfigPath } from '../services/workspace-config-path';

/** Where a moved legacy permissions file goes. Not `.json`, so Copilot doesn't read it. */
export const LEGACY_PERMISSIONS_BACKUP_SUFFIX = '.clubhouse-permissions-backup';

/**
 * The exact document older Clubhouse builds wrote to Copilot's hook file
 * (#2866): one `permissions` key holding `allow` and `deny` string lists, and
 * nothing else. Copilot's hook format has no such key, so Copilot rejects it,
 * and no other tool writes this shape there.
 */
export function isLegacyClubhousePermissionsDocument(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== 'permissions') return false;
  const permissions = (value as { permissions: unknown }).permissions;
  if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)) return false;
  const lists = Object.entries(permissions);
  return lists.length > 0 && lists.every(([key, list]) =>
    (key === 'allow' || key === 'deny') && Array.isArray(list) && list.every((rule) => typeof rule === 'string'));
}

/** Pre-0.43 cleanup could remove the last hooks object but leave its version. */
function isLegacyVersionOnlyDocument(value: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === 1 && (value as Record<string, unknown>).version === 1;
}

const reading = keyedSerialQueue();

/** Serialize reads as well as recovery so no start observes a partial repair. */
export function readCopilotHooksConfig(cwd: string): Promise<Record<string, unknown> | null> {
  const file = path.join(cwd, '.github', 'hooks', 'hooks.json');
  const key = process.platform === 'win32' ? path.win32.resolve(file).toLowerCase() : path.resolve(file);
  return reading(key, () => readCopilotHooksConfigUnlocked(cwd, file));
}

/** Read the one hook document Clubhouse manages, without modifying ambiguous files. */
async function readCopilotHooksConfigUnlocked(cwd: string, file: string): Promise<Record<string, unknown> | null> {
  assertWorkspaceConfigPath(cwd, file);
  let contents: string;
  try {
    contents = await fsp.readFile(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw new Error(`Cannot read Copilot hooks at ${file}: ${errorText(err)}. Fix access and wake the agent again.`);
  }
  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch {
    throw new Error(`Invalid JSON in Copilot hooks at ${file}. Review and repair the file, then wake the agent again. Clubhouse did not modify it.`);
  }
  if (isLegacyClubhousePermissionsDocument(value)) return moveLegacyPermissionsAside(cwd, file, contents);
  if (isLegacyVersionOnlyDocument(value)) return repairLegacyVersionOnlyDocument(cwd, file, contents);
  if (!isCopilotHooksDocument(value) || hasUnrecognizedCopilotCallback(value)) {
    throw new Error(`Invalid, unsupported, or conflicting Copilot hooks at ${file}. Review and repair the file, then wake the agent again. Copilot hook documents require version 1 and a hooks object with valid event entries; Clubhouse allow/deny rules and unrecognized callback markers require manual review. Clubhouse did not modify it.`);
  }
  return value;
}

async function repairLegacyVersionOnlyDocument(cwd: string, file: string, contents: string): Promise<Record<string, unknown> | null> {
  const check = () => { assertRemoteManagementAuthority(); assertWorkspaceConfigPath(cwd, file); };
  check();
  try {
    const now = await orIfMissing(fsp.readFile(file, 'utf-8'), null);
    if (now !== contents) return readCopilotHooksConfigUnlocked(cwd, file);
    // The queue coordinates Clubhouse starts, not edits from external programs.
    await replaceFile(file, JSON.stringify({ version: 1, hooks: {} }, null, 2), undefined, {
      prepare: async () => check(),
      beforeWrite: check,
      check,
    });
  } catch (err) {
    throw new Error(`Cannot repair legacy version-only Copilot hooks at ${file}: ${errorText(err)}. Fix file access or replace it with {"version":1,"hooks":{}}, then wake the agent again.`);
  }
  appLog('core:orchestrator', 'warn', 'Repaired a version-only Copilot hook file left by pre-0.43 Clubhouse cleanup', { meta: { file } });
  return readCopilotHooksConfigUnlocked(cwd, file);
}

/**
 * Move the legacy file aside, rather than delete it, so its rules can still be
 * read. One move per file at a time: agents starting together in one folder
 * share it, and a later read sees what the first left.
 */
async function moveLegacyPermissionsAside(cwd: string, file: string, contents: string): Promise<Record<string, unknown> | null> {
  // Re-check under the lock: another start may have replaced it with a valid document.
  assertWorkspaceConfigPath(cwd, file);
  const now = await orIfMissing(fsp.readFile(file, 'utf-8'), null);
  if (now !== contents) return readCopilotHooksConfigUnlocked(cwd, file);
  let backup = `${file}${LEGACY_PERMISSIONS_BACKUP_SUFFIX}`;
  // Never replace an earlier backup, whose rules may differ.
  for (let n = 2; await fsp.lstat(backup).then(() => true, () => false); n++) backup = `${file}${LEGACY_PERMISSIONS_BACKUP_SUFFIX}-${n}`;
  assertWorkspaceConfigPath(cwd, file);
  assertWorkspaceConfigPath(cwd, backup);
  try {
    assertRemoteManagementAuthority();
    await fsp.rename(file, backup);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return readCopilotHooksConfigUnlocked(cwd, file);
    throw new Error(`Copilot hooks at ${file} hold only allow/deny rules written by an earlier Clubhouse, which Copilot rejects, and Clubhouse could not move them aside: ${errorText(err)}. Move or delete the file, then wake the agent again.`);
  }
  appLog('core:orchestrator', 'warn', 'Moved an invalid Copilot hook file written by an earlier Clubhouse aside', { meta: { file, backup } });
  return null;
}

/** Clubhouse terminal callbacks overlap the chat protocol's own callbacks. */
export async function assertNoCopilotTerminalHooksForChat(cwd: string): Promise<void> {
  const doc = await readCopilotHooksConfig(cwd);
  const hooks = doc?.hooks as Record<string, unknown[]> | undefined;
  const hasTerminalHooks = Object.values(hooks ?? {}).some((entries) => entries.some(isCopilotClubhouseHookEntry));
  if (hasTerminalHooks) {
    const file = path.join(cwd, '.github', 'hooks', 'hooks.json');
    throw new Error(`Copilot chat cannot start while Clubhouse terminal hooks remain in ${file}: callbacks could be duplicated. Stop the terminal agent and remove the Clubhouse hooks, then restart chat. Custom hooks were not modified.`);
  }
}
