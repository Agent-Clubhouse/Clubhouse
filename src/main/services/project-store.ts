import { replaceFile, type CommitPrecondition } from '../util/atomic-file';
import { readStateFile, readStateFileWithBackup, setAsideStateFile, writeStateFileWithBackup, type StateFileRead } from '../util/state-file-backup';
import { constants as fsConstants } from 'fs';
import { captureIconCleanup } from './icon-cleanup';
import { assertRemoteManagementAuthority, captureRemoteManagementAuthority } from './remote-management-authority';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as crypto from 'crypto';
import { randomUUID } from 'crypto';
import { retirementFileWitness } from './project-import/retirement-witness';
import type { ImportRetirementReview } from '../../shared/project-import';
import { Project } from '../../shared/types';
import { appLog } from './log-service';
import { getSettings as getBadgeSettings, saveSettings as saveBadgeSettings } from './badge-settings';
import { getSettings as getSoundSettings, saveSettings as saveSoundSettings } from './sound-service';
import { pathExists } from './fs-utils';
import { persist } from '../telemetry/persist';
import { publishAppEvent } from './app-event-bus';
import { getBaseDirPath } from './base-dir';
import { auditChanges, type AuditKeyFormat } from './settings-audit';
import { moveFinishedQuickAgents } from './finished-quick-agents-store';

const CURRENT_VERSION = 1;

interface ProjectStoreV1 {
  version: 1;
  projects: Project[];
  ordinaryProjectIds?: string[];
  repositoryImports?: RepositoryImportMembership[];
}

interface RepositoryImportMembership {
  destination: string;
  importId: string;
  agentId: string;
  retiredBy?: string;
}

async function getBaseDir(): Promise<string> {
  const dir = getBaseDirPath();
  assertRemoteManagementAuthority();
  await fsp.mkdir(dir, { recursive: true });
  return dir;
}

async function getStorePath(): Promise<string> {
  return path.join(await getBaseDir(), 'projects.json');
}

async function getBackupPath(): Promise<string> {
  return path.join(await getBaseDir(), 'projects.json.bak');
}

async function getQuarantinePath(): Promise<string> {
  const timestamp = Date.now();
  return path.join(await getBaseDir(), `projects.json.corrupt-${timestamp}`);
}

async function getIconsDir(): Promise<string> {
  const dir = path.join(await getBaseDir(), 'project-icons');
  assertRemoteManagementAuthority();
  await fsp.mkdir(dir, { recursive: true });
  return dir;
}

/** Deterministic short hash for a filesystem path, used to key preserved icons. */
function pathHash(dirPath: string): string {
  return crypto.createHash('sha256').update(dirPath).digest('hex').slice(0, 16);
}

/**
 * Copy a project's referenced icon to a unique path-based name so it can be
 * restored when the same directory is re-added as a project.
 */
async function preserveIcon(project: Project): Promise<string | undefined> {
  if (!project.icon || path.basename(project.icon) !== project.icon) return undefined;
  const iconsDir = await getIconsDir();
  const name = `_preserved_${pathHash(project.path)}.${randomUUID()}${path.extname(project.icon)}`;
  try {
    assertRemoteManagementAuthority();
    await fsp.copyFile(path.join(iconsDir, project.icon), path.join(iconsDir, name), fsConstants.COPYFILE_EXCL);
    return name;
  } catch {
    assertRemoteManagementAuthority();
    return undefined;
  }
}

/**
 * Stash user-configured project settings (displayName, color, orchestrator)
 * plus the old project ID to a JSON sidecar so they survive a remove → re-add
 * cycle at the same path. The old ID is needed to migrate ID-keyed overrides
 * in external settings files (badge-settings, sound-settings).
 */
async function preserveSettings(project: Project, icon?: string): Promise<void> {
  const settings: Record<string, string> = {};
  // Always save the project ID so we can migrate ID-keyed overrides on restore
  settings._previousId = project.id;
  settings._icon = icon ?? '';
  if (project.displayName) settings.displayName = project.displayName;
  if (project.color) settings.color = project.color;
  if (project.orchestrator) settings.orchestrator = project.orchestrator;

  const hash = pathHash(project.path);
  const filePath = path.join(await getBaseDir(), `_preserved_${hash}.json`);
  assertRemoteManagementAuthority();
  await fsp.writeFile(filePath, JSON.stringify(settings), 'utf-8');
}

interface PreservedSettings extends Partial<Pick<Project, 'displayName' | 'color' | 'orchestrator'>> {
  _previousId?: string;
  _icon?: string;
}

/**
 * Restore preserved settings for a project path. Returns partial project
 * fields plus their exact preserved-image association. Keep the stash until
 * later removal replaces it; a refused add must not consume earlier settings.
 */
async function restorePreservedSettings(project: Project): Promise<PreservedSettings> {
  const hash = pathHash(project.path);
  const filePath = path.join(await getBaseDir(), `_preserved_${hash}.json`);
  try {
    if (!await pathExists(filePath)) return {};
    const data = JSON.parse(await fsp.readFile(filePath, 'utf-8'));
    return data;
  } catch {
    return {};
  }
}

/**
 * Re-key project overrides in external settings files (badge-settings,
 * sound-settings) from the old project ID to the new one.
 */
async function migrateProjectOverrides(oldId: string, newId: string, opts: { keepExisting?: boolean } = {}): Promise<void> {
  try {
    // Badge settings — await the write so the next read sees the migrated state
    const badge = getBadgeSettings();
    if (badge.projectOverrides?.[oldId]) {
      if (!opts.keepExisting || !badge.projectOverrides[newId]) badge.projectOverrides[newId] = badge.projectOverrides[oldId];
      delete badge.projectOverrides[oldId];
      await saveBadgeSettings(badge);
    }
  } catch {
    // Non-critical — don't block add()
  }

  try {
    // Sound settings — await the write so the next read sees the migrated state
    const sound = getSoundSettings();
    if (sound.projectOverrides?.[oldId]) {
      if (!opts.keepExisting || !sound.projectOverrides[newId]) sound.projectOverrides[newId] = sound.projectOverrides[oldId];
      delete sound.projectOverrides[oldId];
      await saveSoundSettings(sound);
    }
  } catch {
    // Non-critical — don't block add()
  }
}

/**
 * Check for a preserved icon for the given project path and, if found,
 * copy it under the new project ID. A refused add keeps the original copy.
 */
async function restorePreservedIcon(project: Project, selected?: string): Promise<string | null> {
  if (selected === '') return null;
  const iconsDir = await getIconsDir();
  const hash = pathHash(project.path);
  try {
    const files = (await fsp.readdir(iconsDir)).filter(file => file.startsWith(`_preserved_${hash}.`));
    // New stashes name their exact copy. Legacy stashes restore only an
    // unambiguous single image; never guess between earlier saved images.
    const file = selected ?? (files.length === 1 ? files[0] : undefined);
    if (!file || path.basename(file) !== file || !files.includes(file)) return null;
    const newName = `${project.id}.${randomUUID()}${path.extname(file)}`;
    assertRemoteManagementAuthority();
    await fsp.copyFile(path.join(iconsDir, file), path.join(iconsDir, newName), fsConstants.COPYFILE_EXCL);
    return newName;
  } catch {
    assertRemoteManagementAuthority();
    return null;
  }
}

/** Thrown when a parsed registry does not have a shape we can safely accept. */
class InvalidStoreError extends Error { readonly telemetryName = 'InvalidStoreError'; }

/**
 * Import entries kept in projects.json. Every build, older ones included, refuses a registry
 * with more, so this never grows (#4523). Older finished imports move to the provenance file.
 */
const REPOSITORY_IMPORT_MAX = 32;
/** Finished imports' provenance, beside projects.json. Only this build reads it (#4523). */
const IMPORT_PROVENANCE_FILE = 'project-import-provenance.json';
const IMPORT_PROVENANCE_MAX = 4096;

function validImportMembership(entry: unknown): entry is RepositoryImportMembership {
  if (!entry || typeof entry !== 'object') return false;
  const value = entry as Record<string, unknown>;
  return typeof value.destination === 'string' && path.isAbsolute(value.destination) && value.destination.length <= 4096
    && typeof value.importId === 'string' && /^[a-f0-9-]{36}$/.test(value.importId)
    && typeof value.agentId === 'string' && value.agentId.length > 0 && value.agentId.length <= 200
    && (value.retiredBy === undefined || (typeof value.retiredBy === 'string' && /^[a-f0-9-]{36}$/.test(value.retiredBy)));
}

function isValidProject(entry: unknown): entry is Project {
  if (entry == null || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const p = entry as Record<string, unknown>;
  return typeof p.id === 'string' && p.id !== ''
    && typeof p.name === 'string'
    && typeof p.path === 'string' && p.path !== '';
}

interface MigrateResult {
  store: ProjectStoreV1;
  /** Number of malformed entries dropped from the projects array. */
  dropped: number;
  /** Records for a folder already in the list, folded into the first one (#3236). */
  merged: MergedDuplicate[];
}

interface MergedDuplicate {
  keptId: string;
  mergedId: string;
  path: string;
}

/** Whether this platform's filesystems usually compare names without case (APFS, HFS+, NTFS). Only a guess for one volume. */
const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';

/**
 * How the registry compares two stored paths without touching the disk: the
 * same absolute path, exactly. Case is never folded here: on a case-sensitive
 * volume /x/Foo and /x/foo are two folders (#3236).
 */
export function projectPathKey(dirPath: string): string {
  return path.resolve(dirPath);
}

/** The folder's real path, links resolved, or the plain absolute path when it can't be read. */
export async function canonicalProjectPath(dirPath: string): Promise<string> {
  try {
    return await fsp.realpath(dirPath);
  } catch {
    // telemetry-exempt: a missing or unreadable folder is compared by its plain path
    return path.resolve(dirPath);
  }
}

/** The folder's device and inode, or null when it can't be read (or the filesystem gives no inode). */
async function folderIdentity(dirPath: string): Promise<{ dev: bigint; ino: bigint } | null> {
  try {
    const s = await fsp.stat(dirPath, { bigint: true });
    return s.ino === 0n ? null : { dev: s.dev, ino: s.ino };
  } catch {
    // telemetry-exempt: an unreadable folder is compared by path
    return null;
  }
}

/**
 * The registered project for a folder (#3236): the same path, the same real
 * path (links resolved), or the same folder on disk (device and inode), which
 * covers another case on a volume that ignores case. Only when neither folder
 * can be read does it fall back to comparing without case, on platforms
 * whose volumes usually ignore it.
 */
async function findByCanonicalPath(projects: readonly Project[], dirPath: string): Promise<Project | undefined> {
  const plain = projectPathKey(dirPath);
  const exact = projects.find((p) => projectPathKey(p.path) === plain);
  if (exact) return exact;
  const real = await canonicalProjectPath(dirPath);
  const identity = await folderIdentity(dirPath);
  for (const p of projects) {
    if (await canonicalProjectPath(p.path) === real) return p;
    const other = await folderIdentity(p.path);
    if (identity && other) {
      if (identity.dev === other.dev && identity.ino === other.ino) return p;
    } else if (!identity && !other && CASE_INSENSITIVE_FS && projectPathKey(p.path).toLowerCase() === plain.toLowerCase()) {
      // Only when neither can be read: where case is ignored, a folder readable under one
      // spelling is readable under every other, so one readable and one not are two folders.
      return p;
    }
  }
  return undefined;
}

/** Fields a merged duplicate can fill in on the record that's kept, when the kept one has none. */
const MERGED_FIELDS = ['displayName', 'color', 'orchestrator'] as const;

/**
 * Fold records for the same folder into the first one (#3236). Agents live in
 * the folder, so both records already share them; the kept record takes any
 * name, color, orchestrator or picture only the other one had.
 */
function mergeDuplicates(projects: Project[]): { projects: Project[]; merged: MergedDuplicate[] } {
  const byKey = new Map<string, number>();
  const out: Project[] = [];
  const merged: MergedDuplicate[] = [];
  for (const p of projects) {
    const key = projectPathKey(p.path);
    const at = byKey.get(key);
    if (at === undefined) {
      byKey.set(key, out.length);
      out.push(p);
      continue;
    }
    const kept = { ...out[at] };
    for (const field of MERGED_FIELDS) {
      if (!kept[field] && p[field]) (kept as Record<string, unknown>)[field] = p[field];
    }
    if (!kept.icon && !kept.emoji) {
      if (p.icon) kept.icon = p.icon;
      else if (p.emoji) kept.emoji = p.emoji;
    }
    out[at] = kept;
    merged.push({ keptId: kept.id, mergedId: p.id, path: p.path });
  }
  return { projects: out, merged };
}

/**
 * Validate and normalise a parsed projects.json payload. Throws
 * InvalidStoreError for shapes we don't understand (e.g. `{}`, `null`, a
 * non-array `projects`) so the caller treats them like a corrupt file —
 * quarantine and fall back to the backup — rather than as a legitimate empty
 * registry. Malformed individual entries are dropped; valid ones are kept.
 */
function migrate(raw: unknown): MigrateResult {
  let entries: unknown[];

  if (Array.isArray(raw)) {
    // v0: bare array (pre-versioning)
    entries = raw;
  } else if (raw != null && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).projects)) {
    // v1, or a future version we don't fully understand — preserve its projects array
    entries = (raw as Record<string, unknown>).projects as unknown[];
  } else {
    throw new InvalidStoreError('Unrecognised project store shape');
  }

  const valid = entries.filter(isValidProject);
  const dropped = entries.length - valid.length;
  if (dropped > 0 && valid.length === 0) {
    // Every entry is malformed — don't let that become a "successful" empty registry.
    throw new InvalidStoreError(`All ${dropped} project entries are malformed`);
  }
  const { projects, merged } = mergeDuplicates(valid);
  const source = !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  if (source.ordinaryProjectIds !== undefined && (!Array.isArray(source.ordinaryProjectIds)
    || !source.ordinaryProjectIds.every((id) => typeof id === 'string'))) throw new InvalidStoreError('Invalid project registration membership');
  if (source.repositoryImports !== undefined && (!Array.isArray(source.repositoryImports) || source.repositoryImports.length > REPOSITORY_IMPORT_MAX
    || !source.repositoryImports.every(validImportMembership))) throw new InvalidStoreError('Invalid repository import membership');
  return {
    store: {
      version: CURRENT_VERSION, projects,
      ...(source.ordinaryProjectIds !== undefined && { ordinaryProjectIds: source.ordinaryProjectIds as string[] }),
      ...(source.repositoryImports !== undefined && { repositoryImports: source.repositoryImports as RepositoryImportMembership[] }),
    }, dropped, merged,
  };
}

/**
 * Snapshot fully valid projects.json bytes for rotation into projects.json.bak.
 * Keep the legacy policy of skipping unreadable or partially-malformed primary
 * bytes, without reading them again after validation.
 */
async function readRotatableStore(storePath: string): Promise<string | undefined> {
  const primary = await readStateFile(storePath, {
    parse: (text) => migrate(JSON.parse(text)).dropped === 0,
  });
  return primary.state === 'good' && primary.value ? primary.raw : undefined;
}

let lastLoggedProjects: string | null = null;

/**
 * list() runs many times a second under Annex and agent activity, and this
 * line carries the whole project list. It's only news when the list differs, and repeats of it used up the diag budget (#2662).
 */
function logLoadedIfChanged(storePath: string, store: ProjectStoreV1): void {
  const projects = store.projects.map((p) => ({ id: p.id, name: p.name }));
  const key = JSON.stringify(projects);
  if (key === lastLoggedProjects) return;
  lastLoggedProjects = key;
  appLog('core:project-store', 'info', `Loaded ${projects.length} project(s) from disk`, {
    meta: { storePath, projects },
  });
}

// Includes recovery/migration writes, not only user mutation entry points. A pending
// libuv write can finish without a JS callback between another service's checks.
let registryGeneration = 0;
let registryPending = 0;
export function projectRegistryMutationState(): { generation: number; pending: boolean } {
  return { generation: registryGeneration, pending: registryPending > 0 };
}
async function registryMutation<T>(run: () => Promise<T>): Promise<T> {
  registryGeneration++; registryPending++;
  try { return await run(); }
  finally { registryPending--; }
}

// Retained for the one-time chat tip: quarantine can make a failed read look
// like a fresh install on a subsequent list in the same process.
let chatTipProjectReadUncertain = false;
export function isChatTipProjectReadUncertain(): boolean { return chatTipProjectReadUncertain; }

/**
 * What else follows a merged duplicate to the record that's kept (#3236): its
 * badge and sound overrides and its finished quick agents. Logged, so a merge
 * is never silent. Writing the merged list is the caller's.
 */
async function settleMergedDuplicates(merged: readonly MergedDuplicate[], file: string): Promise<void> {
  appLog('core:project-store', 'warn', `Merged ${merged.length} duplicate project record(s) for a folder already registered`, {
    meta: { file, merged: merged.map((m) => ({ keptId: m.keptId, mergedId: m.mergedId })) },
  });
  for (const m of merged) {
    await migrateProjectOverrides(m.mergedId, m.keptId, { keepExisting: true });
    try {
      moveFinishedQuickAgents(m.mergedId, m.keptId);
    } catch (err) {
      // telemetry-exempt: logged; the merge stands, and the quick agents stay listed under the old id
      appLog('core:project-store', 'warn', 'Could not move finished quick agents to the kept project', {
        meta: { keptId: m.keptId, mergedId: m.mergedId, error: err instanceof Error ? err.message : String(err) },
      });
    }
  }
}

/**
 * The text of the last primary this process read or wrote. Only a read that
 * can't reach the file is answered from it (#4474).
 */
let lastGood: { storePath: string; text: string } | null = null;
let readFailureLogged = false;

type Primary =
  | { state: 'missing' }
  | { state: 'damaged'; error: unknown }
  | { state: 'loaded'; text: string; raw: unknown; result: MigrateResult };

function parsePrimary(text: string): { raw: unknown; result: MigrateResult } {
  const raw: unknown = JSON.parse(text);
  return { raw, result: migrate(raw) };
}

function primaryResult(primary: StateFileRead<ReturnType<typeof parsePrimary>>): Primary {
  if (primary.state === 'good') return { state: 'loaded', text: primary.raw, ...primary.value };
  if (primary.state === 'io-failed') {
    chatTipProjectReadUncertain = true;
    throw primary.error;
  }
  if (primary.state === 'missing') return { state: 'missing' };
  return { state: 'damaged', error: primary.error };
}

/**
 * Read and check projects.json. Changes nothing. A file that can't be read is
 * thrown, so it is never mistaken for one whose content is damaged (#4474).
 */
async function readPrimary(storePath: string): Promise<Primary> {
  return primaryResult(await readStateFile(storePath, { parse: parsePrimary }));
}

/** Whether a loaded primary has to be written back: duplicates folded, or an older format. */
function needsRewrite({ raw, result }: Extract<Primary, { state: 'loaded' }>): boolean {
  return result.merged.length > 0 || (raw as { version?: unknown }).version !== CURRENT_VERSION;
}

function acceptPrimary(storePath: string, { text, result }: Extract<Primary, { state: 'loaded' }>, remember = true): ProjectStoreV1 {
  const { store, dropped } = result;
  if (dropped > 0) {
    chatTipProjectReadUncertain = true;
    appLog('core:project-store', 'warn', `Dropped ${dropped} malformed project entr${dropped === 1 ? 'y' : 'ies'} from projects.json`, {
      meta: { storePath, dropped },
    });
  }
  if (remember) lastGood = { storePath, text };
  readFailureLogged = false;
  logLoadedIfChanged(storePath, store);
  return store;
}

/** Move a damaged primary aside, so no later write replaces it. Returns why it couldn't, if it couldn't. */
async function quarantine(storePath: string, error: unknown): Promise<{ error: unknown } | null> {
  appLog('core:project-store', 'error', 'Failed to parse or validate projects.json — quarantining and attempting recovery from backup', {
    meta: { storePath, error: error instanceof Error ? error.message : String(error) },
  });
  persist.recovery('projects', 'primary_corrupt');
  try {
    const quarantinePath = await registryMutation(async () => {
      const destination = await getQuarantinePath();
      return setAsideStateFile(storePath, {
        setAsidePath: (attempt) => attempt === 0 ? destination : `${destination}-${attempt}`,
      });
    });
    persist.recovery('projects', 'quarantined');
    appLog('core:project-store', 'info', 'Corrupt projects.json quarantined', {
      meta: { corrupted: storePath, quarantined: quarantinePath },
    });
    return null;
  } catch (quarantineErr) {
    appLog('core:project-store', 'error', 'Failed to quarantine corrupt projects.json', {
      meta: { storePath, error: quarantineErr instanceof Error ? quarantineErr.message : String(quarantineErr) },
    });
    return { error: quarantineErr };
  }
}

/**
 * The store, doing whatever it needs first: the format rewrite, the duplicate
 * merge, or quarantine and restore from the backup. Only call it from inside
 * the mutation queue, so none of that interleaves with a change (#4474).
 * `forChange` is set when the caller will write what it gets back.
 */
async function loadStore(forChange: boolean): Promise<ProjectStoreV1> {
  const storePath = await getStorePath();
  const backupPath = await getBackupPath();

  const files = await readStateFileWithBackup(storePath, {
    backupPath, primary: { parse: parsePrimary },
    // A temporarily unreadable primary must never promote an older backup (#4474).
    shouldFallback: (primary) => primary.state !== 'io-failed',
  });
  const primary = primaryResult(files.primary);
  if (primary.state === 'loaded') {
    const store = acceptPrimary(storePath, primary);
    if (needsRewrite(primary)) {
      try {
        const { merged } = primary.result;
        if (merged.length > 0) {
          await settleMergedDuplicates(merged, storePath);
        } else {
          appLog('core:project-store', 'info', 'Migrated project store from older format', {
            meta: { fromVersion: (primary.raw as Record<string, unknown>).version, toVersion: CURRENT_VERSION },
          });
        }
        await writeStore(store);
      } catch (writeErr) {
        // telemetry-exempt: logged; the parsed list is still served, and a later load rewrites it
        appLog('core:project-store', 'warn', 'Could not rewrite the project list', {
          meta: { storePath, error: writeErr instanceof Error ? writeErr.message : String(writeErr) },
        });
      }
    }
    return store;
  }

  const stuck = primary.state === 'damaged' ? await quarantine(storePath, primary.error) : null;
  // A change would be written over the damaged file that is still in place.
  if (stuck && forChange) {
    chatTipProjectReadUncertain = true;
    throw stuck.error;
  }

  // Main file missing or damaged — fall back to backup
  let store: ProjectStoreV1 | null = null;
  let uncertain = primary.state === 'damaged';
  const backup = files.backup!;
  if (backup.state === 'io-failed') {
    chatTipProjectReadUncertain = true;
    throw backup.error;
  }
  if (backup.state !== 'missing') {
    try {
      if (backup.state !== 'good') throw backup.error;
      const backupText = backup.raw;
      const recovered = backup.value.result;
      store = recovered.store;
      uncertain = recovered.dropped > 0;
      if (recovered.merged.length > 0) await settleMergedDuplicates(recovered.merged, backupPath);
      if (store.projects.length > 0) {
        persist.recovery('projects', 'restored_from_backup');
        appLog('core:project-store', 'warn', `Recovered ${store.projects.length} project(s) from backup`, {
          meta: {
            backupPath,
            projects: store.projects.map((p) => ({ id: p.id, name: p.name })),
          },
        });
        lastGood = { storePath, text: backupText };
        // Restore backup to main file so future reads succeed
        if (!stuck) await writeStore(store);
      }
    } catch (backupErr) {
      uncertain = true;
      if ((backupErr as NodeJS.ErrnoException).code !== 'ENOENT') {
        persist.recovery('projects', 'backup_corrupt');
        appLog('core:project-store', 'error', 'Backup projects.json.bak is also corrupt', {
          meta: { backupPath, error: backupErr instanceof Error ? backupErr.message : String(backupErr) },
        });
      }
    }
  }

  if (!store) {
    try {
      if ((await fsp.readdir(getBaseDirPath())).some((name) => name.startsWith('projects.json.corrupt-'))) uncertain = true;
    } catch (err) {
      // telemetry-exempt: retain uncertainty when quarantine evidence cannot be read.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') uncertain = true;
    }
    appLog('core:project-store', 'info', 'No project store found on disk, starting with empty list', {
      meta: { storePath, backupPath },
    });
    lastGood = null;
    chatTipProjectReadUncertain ||= uncertain;
    return { version: CURRENT_VERSION, projects: [] };
  }

  chatTipProjectReadUncertain ||= uncertain;
  return store;
}

async function writeStore(
  store: ProjectStoreV1,
  beforeCommit?: () => void,
  options?: { retirement?: boolean },
): Promise<void> {
  return registryMutation(() => writeStoreInner(store, beforeCommit, options));
}
async function writeStoreInner(
  store: ProjectStoreV1,
  beforeCommit?: () => void,
  options?: { retirement?: boolean },
): Promise<void> {
  const remote = captureRemoteManagementAuthority();
  const retirement = options?.retirement === true;
  const original = beforeCommit;
  if (remote) beforeCommit = () => { original?.(); remote(); };
  beforeCommit?.();
  const storePath = await getStorePath();
  const backupPath = await getBackupPath();

  // Back up existing projects.json before overwriting — the backup preserves
  // the last known-good state so that a crash mid-write or corrupt write
  // can be auto-recovered on the next read. Only a fully valid primary is
  // rotated, so invalid data can never clobber a healthy backup.
  const backupBody = await pathExists(storePath) ? await readRotatableStore(storePath) : undefined;
  const backupMode = backupBody === undefined ? undefined : (await fsp.stat(storePath)).mode & 0o777;
  if (backupBody !== undefined) beforeCommit?.();

  // Atomic write: write to temp file then rename — prevents partial/corrupt
  // files if the process crashes mid-write.
  await persist.timed('projects', async () => {
    const body = JSON.stringify(store, null, 2);
    beforeCommit?.();
    let staged: ReturnType<typeof retirementFileWitness> | undefined;
    const precondition: CommitPrecondition | undefined = beforeCommit || retirement ? {
      prepare: async () => {},
      staged: retirement ? (file) => {
        staged = retirementFileWitness(file, RETIREMENT_REGISTRY_MAX_BYTES);
        if (!staged.bytes.equals(Buffer.from(body, 'utf8'))) throw new Error('Retirement registry staging changed.');
      } : undefined,
      // Guarded callers retain their exact evidence through every native rename attempt.
      check: () => { staged?.check(); beforeCommit?.(); },
    } : undefined;
    await writeStateFileWithBackup(storePath, body, {
      backupPath,
      backup: backupBody === undefined ? { kind: 'preserve' } : { kind: 'body', body: backupBody },
      mode: retirement ? 0o600 : undefined,
      backupMode,
      precondition,
      // The backup contains the previous body, not the retirement candidate.
      // Keep authority checks on both publications; witness only the new primary.
      backupPrecondition: precondition ? { prepare: async () => {}, check: () => beforeCommit?.() } : undefined,
    });
    lastGood = { storePath, text: body };
    listed = null;
  });

  appLog('core:project-store', 'info', `Wrote ${store.projects.length} project(s) to disk`, {
    meta: { storePath, projectIds: store.projects.map((p) => p.id) },
  });
}

/**
 * What list() last made of projects.json, and which version of the file that
 * was. While the file is still that version, list() answers from here instead
 * of reading, migrating or rewriting it again (#4474), up to `until`.
 */
let listed: { storePath: string; version: string; projects: Project[]; until: number; generation: number } | null = null;

/**
 * How long a list whose rewrite failed is served before a read tries again.
 * Until the rewrite lands, strict reads of that file refuse it (#5615).
 */
const REWRITE_RETRY_MS = 30_000;

/** Tells one version of a file from another: a replace, an edit or a permission change. Null when stat can't. */
async function fileVersion(file: string): Promise<string | null> {
  try {
    const s = await fsp.stat(file, { bigint: true });
    if (typeof s?.mtimeNs !== 'bigint') return null;
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
  } catch {
    // telemetry-exempt: the read that follows reports a file that can't be reached
    return null;
  }
}

/** Keeps its own copy: callers are free to change what list() gave them. */
function rememberListed(storePath: string, version: string | null, projects: Project[], until = Infinity): void {
  if (version) listed = { storePath, version, projects: structuredClone(projects), until, generation: registryGeneration };
}

/** The projects as last read, for a caller that can't wait. Undefined before a read, or while the list is changing. */
export function peekListedProjects(): Project[] | undefined {
  if (!listed || registryPending || listed.generation !== registryGeneration || Date.now() >= listed.until
    || listed.storePath !== path.join(getBaseDirPath(), 'projects.json')) return;
  return structuredClone(listed.projects);
}

/** An already-read registration, usable for synchronous reads of exact live runtimes. */
export function peekListedProject(projectPath: string): Project | undefined {
  return peekListedProjects()?.find(candidate => candidate.path === projectPath);
}

/**
 * The projects, for a read. A file already parsed is answered from memory, and a
 * healthy one is answered at once; one that needs work waits its turn in the
 * mutation queue. When the file can't be read for the moment, the last good list
 * is served and nothing on disk changes (#4474).
 */
async function readProjects(): Promise<Project[]> {
  const file = path.join(getBaseDirPath(), 'projects.json');
  const version = await fileVersion(file);
  if (version && listed?.storePath === file && listed.version === version && Date.now() < listed.until) {
    assertRemoteManagementAuthority();
    return structuredClone(listed.projects);
  }
  const storePath = await getStorePath();
  try {
    const before = projectRegistryMutationState();
    const primary = await readPrimary(storePath);
    if (primary.state === 'loaded' && !needsRewrite(primary)) {
      // A read that a change overlapped may hold the older list; it must not become the last good one.
      const after = projectRegistryMutationState();
      const quiet = !before.pending && after.generation === before.generation;
      const { projects } = acceptPrimary(storePath, primary, quiet);
      if (quiet) rememberListed(storePath, version, projects);
      return projects;
    }
    const { projects } = await inRegistryQueue(() => loadStore(false));
    // A rewrite that failed leaves the same file behind. It isn't tried again on
    // every call, only after a wait or with the next change to the list or file.
    if (primary.state === 'loaded' && version && await fileVersion(storePath) === version) {
      rememberListed(storePath, version, projects, Date.now() + REWRITE_RETRY_MS);
    }
    return projects;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (!code) throw err;
    const last = lastGood?.storePath === storePath ? lastGood : null;
    if (!readFailureLogged) {
      readFailureLogged = true;
      appLog('core:project-store', 'warn', last ? 'Could not read the project list; serving the last good one' : 'Could not read the project list', {
        meta: { storePath, code },
      });
    }
    // telemetry-exempt: logged above, once until a read succeeds
    if (!last) throw err;
    return migrate(JSON.parse(last.text)).store.projects;
  }
}

type ProjectsChangeListener = () => void;
const projectsChangeListeners = new Set<ProjectsChangeListener>();

/**
 * Listen for changes to the project list: a project added, removed, renamed
 * or otherwise updated. Listeners run synchronously after the write and may
 * be called for changes they don't care about. Returns an unsubscribe function.
 */
export function onProjectsChanged(listener: ProjectsChangeListener): () => void {
  projectsChangeListeners.add(listener);
  return () => { projectsChangeListeners.delete(listener); };
}

function notifyProjectsChanged(): void {
  for (const listener of projectsChangeListeners) {
    try {
      listener();
    } catch (err) {
      // telemetry-exempt: logged; a listener's failure must not fail the project write
      appLog('core:project-store', 'warn', 'Project change listener failed', {
        meta: { error: err instanceof Error ? err.message : String(err) },
      });
    }
  }
}

let projectUpdateQueue: Promise<unknown> = Promise.resolve();

/** Run after every earlier change and repair of the registry has settled. */
function inRegistryQueue<T>(run: () => Promise<T>): Promise<T> {
  const next = projectUpdateQueue.then(run, run);
  projectUpdateQueue = next.then((): void => undefined, (): void => undefined);
  return next;
}

/**
 * Serialize project mutations behind a single in-process promise chain so
 * concurrent IPC operations cannot read the same stale snapshot and overwrite
 * one another.
 */
async function updateProjects(
  fn: (projects: Project[]) => Project[] | Promise<Project[]>,
  precondition?: () => void,
): Promise<Project[]> {
  const run = async (): Promise<Project[]> => {
    const state = await loadStore(true);
    const projects = state.projects;
    const updated = await fn(projects);
    // The same list back means nothing changed (an add of a folder already registered).
    if (updated === projects) return updated;
    const ordinary = new Set(state.ordinaryProjectIds ?? []);
    let imports: RepositoryImportMembership[] | undefined;
    for (const project of updated) {
      if (projects.some((p) => p.id === project.id)) continue;
      imports ??= allImportMemberships(state.repositoryImports, (await readImportProvenance()).entries);
      const canonical = projectPathKey(await canonicalProjectPath(project.path));
      if (!imports.some((entry) => !entry.retiredBy && projectPathKey(entry.destination) === canonical)) ordinary.add(project.id);
    }
    const nextState: ProjectStoreV1 = {
      ...state,
      projects: updated,
      ordinaryProjectIds: [...ordinary].filter((id) => updated.some((p) => p.id === id)),
    };
    if (precondition) {
      await writeStore(nextState, precondition);
    } else {
      await writeStore(nextState);
    }
    notifyProjectsChanged();
    return updated;
  };

  return registryMutation(() => inRegistryQueue(run));
}

export async function list(): Promise<Project[]> {
  return readProjects();
}

/** App-owned provenance, independent of the import operation ledger and repository files. */
export async function projectImportMembership(project: Project): Promise<'ordinary' | RepositoryImportMembership | undefined> {
  let parsed: MigrateResult;
  try {
    parsed = migrate(JSON.parse(await fsp.readFile(path.join(getBaseDirPath(), 'projects.json'), 'utf8')));
  } catch {
    throw new Error('Project registration membership is unavailable. Inspect app storage before creating an agent.');
  }
  if (parsed.dropped || parsed.merged.length || !parsed.store.projects.some((p) => p.id === project.id && p.path === project.path)) {
    throw new Error('Project registration membership changed. Resolve the registered project again before creating an agent.');
  }
  const canonical = projectPathKey(await canonicalProjectPath(project.path));
  const imported = allImportMemberships(parsed.store.repositoryImports, (await readImportProvenance()).entries)
    .find((entry) => projectPathKey(entry.destination) === canonical);
  if (imported && !imported.retiredBy) return imported;
  if (imported?.retiredBy && !parsed.store.ordinaryProjectIds?.includes(project.id)) {
    throw new Error('Retired import membership has no deliberate ordinary project identity. Inspect app storage.');
  }
  return parsed.store.ordinaryProjectIds?.includes(project.id) ? 'ordinary' : undefined;
}

/**
 * How the import ledger sees an import with registry provenance, or undefined when the ledger has
 * no receipt for it. Only a `finished` import may leave projects.json: a live import and one whose
 * retirement can still run or reconcile (`retirable`) stay, because retirement reads projects.json
 * alone.
 */
export type RepositoryImportOutcome = 'live' | 'retirable' | 'finished';

/** Finished imports' provenance. Missing is empty; unreadable is empty for readers, and never overwritten. */
async function readImportProvenance(): Promise<{ entries: RepositoryImportMembership[]; readable: boolean }> {
  let raw: string;
  try {
    raw = await fsp.readFile(path.join(getBaseDirPath(), IMPORT_PROVENANCE_FILE), 'utf8');
  } catch (error) {
    // telemetry-exempt: a missing file is empty provenance; any other failure is logged without its path.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { entries: [], readable: true };
    appLog('core:project-store', 'warn', 'Repository import provenance could not be read; finished imports in it are treated as unknown');
    return { entries: [], readable: false };
  }
  try {
    const value = JSON.parse(raw) as { version?: unknown; repositoryImports?: unknown };
    if (value && value.version === 1 && Array.isArray(value.repositoryImports) && value.repositoryImports.length <= IMPORT_PROVENANCE_MAX
      && value.repositoryImports.every(validImportMembership)) return { entries: value.repositoryImports, readable: true };
  } catch { /* telemetry-exempt: reported below as unreadable */ }
  appLog('core:project-store', 'warn', 'Repository import provenance is invalid; finished imports in it are treated as unknown');
  return { entries: [], readable: false };
}

async function writeImportProvenance(entries: RepositoryImportMembership[]): Promise<void> {
  const file = path.join(getBaseDirPath(), IMPORT_PROVENANCE_FILE);
  await replaceFile(file, JSON.stringify({ version: 1, repositoryImports: entries }, null, 2), 0o600);
}

/** projects.json's entries, then provenance entries it doesn't hold. A copy in both (a crash between the two writes) reads as projects.json's. */
function allImportMemberships(main: RepositoryImportMembership[] | undefined, moved: RepositoryImportMembership[]): RepositoryImportMembership[] {
  const entries = main ?? [];
  const ids = new Set(entries.map((entry) => entry.importId));
  const destinations = new Set(entries.map((entry) => projectPathKey(entry.destination)));
  return [...entries, ...moved.filter((entry) => !ids.has(entry.importId) && !destinations.has(projectPathKey(entry.destination)))];
}

/**
 * Reserve provenance before checkout effects, including partial destinations registered later
 * through Add project. projects.json keeps at most 32 import entries; when it is full, the oldest
 * retired, then finished, entries move to the provenance file first, then projects.json drops them.
 */
export async function reserveRepositoryImport(
  destination: string, importId: string, agentId: string,
  outcome: (importId: string) => RepositoryImportOutcome | undefined,
): Promise<void> {
  await registryMutation(() => {
    const run = async () => {
      const state = await loadStore(true);
      const entries = state.repositoryImports ?? [];
      const provenance = await readImportProvenance();
      const existing = allImportMemberships(entries, provenance.entries)
        .find((entry) => projectPathKey(entry.destination) === projectPathKey(destination));
      if (existing) {
        if (existing.retiredBy) throw new Error('This destination retains retired import history. Use a separate new location.');
        if (existing.importId === importId && existing.agentId === agentId) return;
        throw new Error('This destination already belongs to a repository import. Inspect its existing outcome.');
      }
      let kept = entries;
      const excess = entries.length + 1 - REPOSITORY_IMPORT_MAX;
      if (excess > 0) {
        // A retired entry moves once its ledger retirement completed ('finished'), or when the ledger
        // no longer has its receipt: the ledger removes only receipts whose retirement completed. While
        // the ledger's retirement is pending it stays, so reviewing it again can reconcile it. An unknown
        // entry that isn't retired stays, like a live one.
        const movable = (entry: RepositoryImportMembership) => {
          const known = outcome(entry.importId);
          return known === 'finished' || (entry.retiredBy !== undefined && known === undefined);
        };
        const move = [
          ...entries.filter((entry) => entry.retiredBy && movable(entry)),
          ...entries.filter((entry) => !entry.retiredBy && movable(entry)),
        ].slice(0, excess);
        const stored = provenance.entries.filter((entry) => !move.some((m) => m.importId === entry.importId));
        if (move.length < excess || !provenance.readable || stored.length + move.length > IMPORT_PROVENANCE_MAX) {
          throw new Error('Repository import membership is full. Wait for running imports to finish, or retire stopped imports in Repository imports. Existing import outcomes were preserved.');
        }
        // The provenance file first: a crash before projects.json is written leaves a copy in both, never none.
        assertRemoteManagementAuthority();
        await writeImportProvenance([...stored, ...move]);
        kept = entries.filter((entry) => !move.includes(entry));
      }
      await writeStore({ ...state, repositoryImports: [...kept, { destination, importId, agentId }] });
    };
    return inRegistryQueue(run);
  });
}

/** Strict primary-only read: recovery must never quarantine, migrate or guess provenance. */
const RETIREMENT_REGISTRY_MAX_BYTES = 16 * 1024 * 1024;
function retirementRegistry() {
  const witness = retirementFileWitness(path.join(getBaseDirPath(), 'projects.json'), RETIREMENT_REGISTRY_MAX_BYTES);
  const raw = JSON.parse(witness.bytes.toString('utf8'));
  const parsed = migrate(raw);
  if (!raw || Array.isArray(raw) || raw.version !== CURRENT_VERSION || parsed.dropped || parsed.merged.length
    || Object.keys(raw).some((key) => !['version', 'projects', 'ordinaryProjectIds', 'repositoryImports'].includes(key))
    || new Set(parsed.store.projects.map((p) => p.id)).size !== parsed.store.projects.length
    || new Set(parsed.store.repositoryImports?.map((entry) => projectPathKey(entry.destination))).size !== (parsed.store.repositoryImports?.length ?? 0)) {
    throw new Error('Project registry is ambiguous. No import provenance was changed.');
  }
  return { state: parsed.store, check: witness.check };
}

function retirementMembership(state: ProjectStoreV1, review: Pick<ImportRetirementReview, 'importId' | 'agentId' | 'destination'>) {
  const entries = state.repositoryImports?.filter((entry) => entry.importId === review.importId
    || projectPathKey(entry.destination) === projectPathKey(review.destination)) ?? [];
  if (entries.length !== 1 || entries[0].destination !== review.destination
    || entries[0].importId !== review.importId || entries[0].agentId !== review.agentId) {
    throw new Error('Exact import provenance changed. No project was adopted or detached.');
  }
  return entries[0];
}

export async function reviewRepositoryImportRetirement(scope: Pick<ImportRetirementReview, 'importId' | 'agentId' | 'destination'>) {
  await projectUpdateQueue;
  const { state } = retirementRegistry();
  const membership = retirementMembership(state, scope);
  const projects: Project[] = [];
  for (const project of state.projects) {
    if (projectPathKey(await canonicalProjectPath(project.path)) === projectPathKey(scope.destination)) projects.push(project);
  }
  if (projects.length > 1 || (projects[0] && projects[0].path !== scope.destination)) throw new Error('Project identity is ambiguous.');
  return { membership, project: projects[0] && { id: projects[0].id, path: projects[0].path } };
}

/** Journal intent before the one serialized registry change; a retry only reconciles that exact intent. */
export async function retireRepositoryImport(review: ImportRetirementReview, journal: () => Promise<() => void>, assertCurrent: () => void): Promise<void> {
  return registryMutation(() => {
    const run = async () => {
      const { state, check: assertRegistry } = retirementRegistry();
      const membership = retirementMembership(state, review);
      assertCurrent();
      if (membership.retiredBy) {
        if (membership.retiredBy !== review.id) throw new Error('Another retirement owns this provenance.');
        return;
      }
      const matches: Project[] = [];
      for (const project of state.projects) {
        if (projectPathKey(await canonicalProjectPath(project.path)) === projectPathKey(review.destination)) matches.push(project);
      }
      const project = matches[0] && { id: matches[0].id, path: matches[0].path };
      if (matches.length > 1 || JSON.stringify(project) !== JSON.stringify(review.project)) throw new Error('The reviewed independent project changed.');
      assertCurrent();
      const assertIntent = await journal();
      const beforeCommit = () => { assertRegistry(); assertIntent(); assertCurrent(); };
      beforeCommit();
      const ordinary = new Set(state.ordinaryProjectIds ?? []);
      if (project) ordinary.add(project.id);
      await writeStore({ ...state, ordinaryProjectIds: [...ordinary], repositoryImports: state.repositoryImports!.map((entry) =>
        entry === membership ? { ...entry, retiredBy: review.id } : entry) }, beforeCommit, { retirement: true });
      notifyProjectsChanged();
    };
    return inRegistryQueue(run);
  });
}

/**
 * The projects, for reads that must change nothing (#2653). list() can migrate
 * the store, quarantine a corrupt file and restore the backup; this only parses.
 */
export async function peekProjects(): Promise<Project[]> {
  // Not getStorePath: that creates the folder.
  for (const name of ['projects.json', 'projects.json.bak']) {
    try {
      const file = path.join(getBaseDirPath(), name);
      return migrate(JSON.parse(await fsp.readFile(file, 'utf-8'))).store.projects;
    } catch {
      // telemetry-exempt: a read that changes nothing; list() reports the corruption and recovers
    }
  }
  return [];
}

/**
 * peekProjects, also saying whether the list could be read (D99): not when
 * projects.json or its backup is there but neither reads and parses. With
 * neither file there are no projects. Strict reads refuse unknown or ambiguous
 * primary data instead of filtering, merging or recovering it. Changes nothing.
 */
export async function peekProjectsChecked(options: { strict?: boolean } = {}): Promise<{ projects: Project[]; readable: boolean }> {
  let present = false;
  for (const name of ['projects.json', 'projects.json.bak']) {
    let raw: string;
    try {
      raw = await fsp.readFile(path.join(getBaseDirPath(), name), 'utf-8');
    } catch (err) {
      // telemetry-exempt: no file is no projects; any other error means it couldn't be read, which the caller is told
      if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
        if (options.strict) return { projects: [], readable: false };
        present = true;
      }
      continue;
    }
    present = true;
    if (options.strict && name !== 'projects.json') return { projects: [], readable: false };
    try {
      const parsed: unknown = JSON.parse(raw);
      const result = migrate(parsed);
      if (options.strict) {
        if (result.dropped > 0 || result.merged.length > 0
          || (!Array.isArray(parsed) && (parsed as { version?: unknown }).version !== CURRENT_VERSION)
          || new Set(result.store.projects.map((project) => project.id)).size !== result.store.projects.length) {
          return { projects: [], readable: false };
        }
        const seen: Project[] = [];
        for (const project of result.store.projects) {
          if (seen.length > 0 && await findByCanonicalPath(seen, project.path)) return { projects: [], readable: false };
          seen.push(project);
        }
      }
      return { projects: result.store.projects, readable: true };
    } catch {
      // telemetry-exempt: a file that doesn't parse; the caller is told it couldn't be read
      if (options.strict) return { projects: [], readable: false };
    }
  }
  return { projects: [], readable: !present };
}

/** What {@link addProject} did: the project, and whether this call created it. */
export interface AddProjectResult {
  project: Project;
  /** False when the folder was already registered and its project is returned. */
  created: boolean;
}

/** The registered project for a folder, by canonical path (#3236), or undefined. */
export async function findByPath(dirPath: string): Promise<Project | undefined> {
  return findByCanonicalPath(await readProjects(), dirPath);
}

/**
 * Register a folder as a project, or return the project it already is (#3236).
 * The check and the write share the registry's queue, so two adds of one
 * folder at once make one project.
 */
export async function addProject(dirPath: string): Promise<AddProjectResult> {
  let result: AddProjectResult | undefined;
  await updateProjects(async (projects) => {
    const existing = await findByCanonicalPath(projects, dirPath);
    if (existing) {
      result = { project: existing, created: false };
      return projects;
    }
    const project = await newProject(dirPath);
    result = { project, created: true };
    return [...projects, project];
  });
  const { project, created } = result!;
  if (created) {
    publishAppEvent({ type: 'project.added', projectId: project.id, projectPath: project.path });
  } else {
    appLog('core:project-store', 'info', 'Folder is already a project; returning it', {
      meta: { projectId: project.id },
    });
  }
  return result!;
}

/** Register a folder as a project, or return the project it already is. */
export async function add(dirPath: string): Promise<Project> {
  return (await addProject(dirPath)).project;
}

async function newProject(dirPath: string): Promise<Project> {
  const name = path.basename(dirPath);
  const id = `proj_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const project: Project = { id, name, path: dirPath };

  // Restore preserved settings (displayName, color, orchestrator) from a previous session
  const restoredSettings = await restorePreservedSettings(project);
  if (restoredSettings.displayName) project.displayName = restoredSettings.displayName;
  if (restoredSettings.color) project.color = restoredSettings.color;
  if (restoredSettings.orchestrator) project.orchestrator = restoredSettings.orchestrator;

  // Migrate ID-keyed overrides in external settings files (badge, sound)
  if (restoredSettings._previousId) {
    await migrateProjectOverrides(restoredSettings._previousId, id);
  }

  // Restore a preserved icon from a previous session at this path
  const restoredIcon = await restorePreservedIcon(project, restoredSettings._icon);
  if (restoredIcon) {
    project.icon = restoredIcon;
  }
  return project;
}

function projectIconCleanup(id: string): (() => Promise<void>) | undefined {
  const rows = (value: unknown) => {
    const store = value as Partial<ProjectStoreV1> | null;
    return store?.version === 1 && Array.isArray(store.projects) && store.projects.every(isValidProject) ? store.projects : undefined;
  };
  return captureIconCleanup(path.join(getBaseDirPath(), 'project-icons'), id, [
    { file: path.join(getBaseDirPath(), 'projects.json'), rows },
    { file: path.join(getBaseDirPath(), 'projects.json.bak'), optional: true, rows },
  ], () => !projectRegistryMutationState().pending);
}

export async function remove(id: string): Promise<void> {
  let removed: Project | undefined;
  let cleanupIcon: (() => Promise<void>) | undefined;
  await updateProjects(async (projects: Project[]): Promise<Project[]> => {
    const removedProject = projects.find((p) => p.id === id);
    removed = removedProject;

    if (removedProject) {
      cleanupIcon = projectIconCleanup(id);
      const preserved = removedProject.icon ? await preserveIcon(removedProject) : undefined;
      await preserveSettings(removedProject, preserved);
    }

    return projects.filter((p) => p.id !== id);
  });
  await cleanupIcon?.();
  if (removed) publishAppEvent({ type: 'project.removed', projectId: removed.id, projectPath: removed.path });
}

/** What the audit keeps of a project's own settings (#2671). A name is free text. */
const PROJECT_AUDIT_CATALOG: Readonly<Record<string, AuditKeyFormat>> = { color: 'value', orchestrator: 'value', name: 'changed', displayName: 'changed', emoji: 'changed', icon: 'changed' };

export async function update(id: string, updates: Partial<Pick<Project, 'color' | 'icon' | 'emoji' | 'name' | 'displayName' | 'orchestrator'>>): Promise<Project[]> {
  let cleanupIcon: (() => Promise<void>) | undefined;
  let auditBefore: Project | undefined;
  let auditAfter: Project | undefined;
  const updated = await updateProjects((projects) => {
    return projects.map((p) => {
      if (p.id !== id) return p;
      auditBefore = p;
      if (updates.icon !== undefined || updates.emoji !== undefined) cleanupIcon = projectIconCleanup(id);

      const next = { ...p };

      if (updates.icon === '') {
        delete next.icon;
      } else if (updates.icon !== undefined) {
        next.icon = updates.icon;
      }

      if (updates.color !== undefined) {
        if (updates.color === '') {
          delete next.color;
        } else {
          next.color = updates.color;
        }
      }

      if (updates.name !== undefined && updates.name !== '') {
        next.name = updates.name;
      }

      if (updates.displayName !== undefined) {
        if (updates.displayName === '') {
          delete next.displayName;
        } else {
          next.displayName = updates.displayName;
        }
      }

      if (updates.orchestrator !== undefined) {
        next.orchestrator = updates.orchestrator;
      }

      if (updates.emoji !== undefined) {
        if (updates.emoji === '') {
          delete next.emoji;
        } else {
          next.emoji = updates.emoji;
          // Emoji and image icon are mutually exclusive — clear image when emoji is set
          if (next.emoji) {
            delete next.icon;
          }
        }
      }

      auditAfter = next;
      return next;
    });
  });
  await cleanupIcon?.();
  if (auditBefore && auditAfter) {
    await auditChanges('project', 'project', id, auditBefore as unknown as Record<string, unknown>, auditAfter as unknown as Record<string, unknown>, PROJECT_AUDIT_CATALOG);
  }
  return updated;
}

export async function setIcon(projectId: string, sourcePath: string): Promise<string> {
  const ext = path.extname(sourcePath).toLowerCase() || '.png';
  const filename = `${projectId}.${randomUUID()}${ext}`;
  const dest = path.join(await getIconsDir(), filename);
  assertRemoteManagementAuthority();
  await fsp.copyFile(sourcePath, dest, fsConstants.COPYFILE_EXCL);
  await update(projectId, { icon: filename, emoji: '' });
  return filename;
}

export async function removeIconFile(projectId: string, keep?: string): Promise<void> {
  const iconsDir = await getIconsDir();
  try {
    const files = await fsp.readdir(iconsDir);
    for (const file of files) {
      if (file.startsWith(projectId + '.') && file !== keep) {
        assertRemoteManagementAuthority();
        await fsp.unlink(path.join(iconsDir, file));
      }
    }
  } catch {
    assertRemoteManagementAuthority();
    // icons dir may not exist yet
  }
}

/** Where a project icon file is, or null for a name outside the icons folder. */
export async function iconFilePath(filename: string): Promise<string | null> {
  const iconsDir = await getIconsDir();
  const filePath = path.resolve(iconsDir, filename);
  return filePath.startsWith(iconsDir + path.sep) ? filePath : null;
}

export async function readIconData(filename: string): Promise<string | null> {
  const filePath = await iconFilePath(filename);
  if (!filePath || !await pathExists(filePath)) return null;

  const ext = path.extname(filename).toLowerCase();
  const mimeMap: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
  };
  const mime = mimeMap[ext] || 'image/png';
  const data = await fsp.readFile(filePath);
  return `data:${mime};base64,${data.toString('base64')}`;
}

/**
 * Stage an exclusively named image for `update` to record. Referenced old
 * images stay intact until the metadata commit and backup rotation finish.
 */
export async function writeIconFile(projectId: string, bytes: Uint8Array, extension: string): Promise<string> {
  const hash = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 12);
  const filename = `${projectId}.${hash}.${randomUUID()}.${extension}`;
  const iconsDir = await getIconsDir();
  assertRemoteManagementAuthority();
  await fsp.writeFile(path.join(iconsDir, filename), bytes, { flag: 'wx' });
  // Old images remain until the referencing metadata has committed.

  return filename;
}

/** Save a cropped PNG data URL as the project icon. Returns the filename. */
export async function saveCroppedIcon(projectId: string, dataUrl: string): Promise<string> {
  const base64 = dataUrl.replace(/^data:image\/\w+;base64,/, '');
  const filename = await writeIconFile(projectId, Buffer.from(base64, 'base64'), 'png');
  await update(projectId, { icon: filename, emoji: '' });
  return filename;
}

export async function reorder(orderedIds: string[], precondition?: () => void): Promise<Project[]> {
  const apply = (projects: Project[]) => {
    const byId = new Map(projects.map((p) => [p.id, p]));

    const result: Project[] = [];
    for (const id of orderedIds) {
      const p = byId.get(id);
      if (p) {
        result.push(p);
        byId.delete(id);
      }
    }
    // Append any projects not in orderedIds (defensive)
    for (const p of byId.values()) {
      result.push(p);
    }

    return result;
  };
  return precondition ? updateProjects(apply, precondition) : updateProjects(apply);
}
