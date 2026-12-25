/** The instructions files above an agent's folder that Claude Code must not read, listed in its local settings (D49). */
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { OrchestratorProvider } from '../../orchestrators/types';
import { appLog } from '../log-service';
import { assertRemoteManagementAuthority } from '../remote-management-authority';
import { forwardSlashes, insideDir } from './delivery-files';

/** In the worktree: the `claudeMdExcludes` entries Clubhouse added, so it replaces only those (D49). Git-excluded. */
export const EXCLUDES_MANIFEST = '.clubhouse-managed-excludes.json';

/** An absolute path as a picomatch pattern that matches only itself. */
function literalPattern(abs: string): string | null {
  const p = forwardSlashes(abs);
  if (!/[*?[\]{}()!+@]/.test(p)) return p;
  // A backslash escape means a path separator on Windows: leave such a file out rather than guess.
  if (process.platform === 'win32') return null;
  return p.replace(/[*?[\]{}()!+@]/g, '\\$&');
}

/**
 * Whether two paths are the same folder: compared after resolving links (a
 * path that can't be resolved is compared as written), and ignoring case on
 * Windows.
 */
export async function isSameFolder(a: string, b: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  const real = (p: string) => fsp.realpath(p).catch((): string => path.resolve(p));
  const [ra, rb] = await Promise.all([real(a), real(b)]);
  return platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

export interface ParentInstructionFile {
  /** Absolute path. */
  path: string;
  /** The same path with symlinks resolved, when it differs: the CLI may see either. */
  realPath?: string;
  /** A `.claude/rules` folder rather than a file. */
  folder: boolean;
}

/**
 * The instruction files above the agent's folder that Claude Code reads as
 * project memory: CLAUDE.md, CLAUDE.local.md, .claude/CLAUDE.md and
 * .claude/rules in every parent folder up to the root. The home folder's
 * .claude is the person's user memory and is left out (D49).
 */
export async function parentInstructionFiles(worktree: string): Promise<ParentInstructionFile[]> {
  const out: ParentInstructionFile[] = [];
  const home = os.homedir();
  let dir = path.dirname(path.resolve(worktree));
  for (;;) {
    const isHome = await isSameFolder(dir, home);
    const candidates: ParentInstructionFile[] = [
      { path: path.join(dir, 'CLAUDE.md'), folder: false },
      { path: path.join(dir, 'CLAUDE.local.md'), folder: false },
      ...(isHome ? [] : [
        { path: path.join(dir, '.claude', 'CLAUDE.md'), folder: false },
        { path: path.join(dir, '.claude', 'rules'), folder: true },
      ]),
    ];
    for (const c of candidates) {
      try {
        const st = await fsp.stat(c.path);
        if (!(c.folder ? st.isDirectory() : st.isFile())) continue;
        const real = await fsp.realpath(c.path).catch((): string => c.path);
        out.push(real !== c.path ? { ...c, realPath: real } : c);
      } catch { /* telemetry-exempt: not there, so not read */ }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return out;
}

export function excludePatterns(files: ParentInstructionFile[]): { patterns: string[]; unmatched: ParentInstructionFile[] } {
  const patterns: string[] = [];
  const unmatched: ParentInstructionFile[] = [];
  for (const f of files) {
    const each = [f.path, ...(f.realPath ? [f.realPath] : [])].map(literalPattern);
    if (each.some((p) => p === null)) { unmatched.push(f); continue; }
    for (const p of each as string[]) patterns.push(f.folder ? `${p}/**` : p);
  }
  return { patterns, unmatched };
}

export function localSettingsPath(worktree: string, provider: OrchestratorProvider): string {
  const conv = provider.conventions;
  return path.join(worktree, conv.configDir, conv.localSettingsFile || 'settings.local.json');
}

/** The local settings file as an object; null when it exists but isn't a JSON object Clubhouse can safely add to. */
export async function readLocalSettings(file: string): Promise<{ settings: Record<string, unknown>; exists: boolean } | null> {
  let raw: string;
  try {
    raw = await fsp.readFile(file, 'utf-8');
  } catch {
    // telemetry-exempt: no local settings yet
    return { settings: {}, exists: false };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const settings = parsed as Record<string, unknown>;
    if (settings.claudeMdExcludes !== undefined && (!Array.isArray(settings.claudeMdExcludes) || settings.claudeMdExcludes.some((x) => typeof x !== 'string'))) return null;
    return { settings, exists: true };
  } catch {
    // telemetry-exempt: the person's file doesn't parse; it is left alone and Preview says the files are read.
    return null;
  }
}

interface ExcludesManifest {
  /** The local settings file, relative to the worktree with forward slashes. */
  settingsFile: string;
  /** The `claudeMdExcludes` entries Clubhouse added. Entries the person added aren't listed. */
  entries: string[];
  /** Clubhouse created the settings file, so it may remove it once nothing else is in it. */
  createdFile?: boolean;
}

async function readExcludesManifest(worktree: string): Promise<ExcludesManifest | null> {
  try {
    const raw = JSON.parse(await fsp.readFile(path.join(worktree, EXCLUDES_MANIFEST), 'utf-8')) as Partial<ExcludesManifest> | null;
    if (!raw || typeof raw.settingsFile !== 'string' || !Array.isArray(raw.entries)) return null;
    insideDir(worktree, raw.settingsFile);
    return {
      settingsFile: raw.settingsFile,
      entries: raw.entries.filter((x: unknown): x is string => typeof x === 'string'),
      ...(raw.createdFile === true && { createdFile: true }),
    };
  } catch {
    // telemetry-exempt: no manifest yet (or one that doesn't parse), so Clubhouse owns no entries.
    return null;
  }
}

/**
 * Make Clubhouse's `claudeMdExcludes` entries in `settingsFile` exactly
 * `wanted`: the ones it added before (per the manifest) are removed, the
 * wanted ones added, and entries the person added are never touched (D49).
 * False when the settings file isn't a JSON object Clubhouse can safely change.
 */
async function replaceClubhouseExcludes(worktree: string, settingsFile: string, wanted: string[]): Promise<boolean> {
  const manifest = await readExcludesManifest(worktree);
  const owned = manifest && manifest.settingsFile === settingsFile ? manifest.entries : [];
  const file = insideDir(worktree, settingsFile);
  const current = await readLocalSettings(file);
  if (!current) return false;
  const before = (current.settings.claudeMdExcludes as string[] | undefined) ?? [];
  const theirs = before.filter((e) => !owned.includes(e));
  const added = [...new Set(wanted.filter((p) => !theirs.includes(p)))];
  const next = [...theirs, ...added];
  const createdFile = current.exists ? (owned.length > 0 && manifest?.createdFile === true) : added.length > 0;
  if (next.length !== before.length || next.some((e, i) => e !== before[i])) {
    const settings: Record<string, unknown> = { ...current.settings };
    if (next.length > 0) settings.claudeMdExcludes = next;
    else delete settings.claudeMdExcludes;
    if (Object.keys(settings).length === 0 && createdFile) {
      assertRemoteManagementAuthority();
      await fsp.rm(file, { force: true });
    } else {
      assertRemoteManagementAuthority();
      await fsp.mkdir(path.dirname(file), { recursive: true });
      assertRemoteManagementAuthority();
      await fsp.writeFile(file, JSON.stringify(settings, null, 2), 'utf-8');
    }
  }
  const manifestFile = path.join(worktree, EXCLUDES_MANIFEST);
  if (added.length > 0) {
    const record: ExcludesManifest = { settingsFile, entries: added, ...(createdFile && { createdFile: true }) };
    assertRemoteManagementAuthority();
    await fsp.writeFile(manifestFile, JSON.stringify(record, null, 2), 'utf-8');
  } else {
    assertRemoteManagementAuthority();
    await fsp.rm(manifestFile, { force: true });
  }
  return true;
}

/**
 * Remove the `claudeMdExcludes` entries Clubhouse added, and its manifest,
 * keeping the rest of the settings file. For unmanage, and for a start on a
 * CLI other than Claude Code.
 */
export async function removeManagedClaudeExcludes(worktree: string): Promise<void> {
  const manifest = await readExcludesManifest(worktree);
  if (!manifest) {
    assertRemoteManagementAuthority();
    await fsp.rm(path.join(worktree, EXCLUDES_MANIFEST), { force: true });
    return;
  }
  if (!(await replaceClubhouseExcludes(worktree, manifest.settingsFile, []))) {
    // The manifest stays, so a later managed start can still remove them.
    appLog('core:managed', 'warn', 'Local settings are not a JSON object; the CLAUDE.md excludes Clubhouse added were left in', { meta: { entries: manifest.entries.length } });
  }
}

/**
 * Claude Code reads CLAUDE.md files in parent folders, so the project's own
 * reaches an agent in `<project>/.clubhouse/agents/<name>`. Its
 * `claudeMdExcludes` setting turns them off (D49): the paths go into the
 * worktree's local settings, replacing the entries Clubhouse added at the
 * last start and keeping the person's. Returns the files still read.
 */
export async function writeClaudeExcludes(worktree: string, provider: OrchestratorProvider): Promise<ParentInstructionFile[]> {
  const files = await parentInstructionFiles(worktree);
  const { patterns, unmatched } = excludePatterns(files);
  const settingsFile = forwardSlashes(path.relative(worktree, localSettingsPath(worktree, provider)));
  const manifest = await readExcludesManifest(worktree);
  // Entries in another settings file from an earlier start come out first.
  if (manifest && manifest.settingsFile !== settingsFile) await removeManagedClaudeExcludes(worktree);
  if (!(await replaceClubhouseExcludes(worktree, settingsFile, patterns))) {
    appLog('core:managed', 'warn', 'Local settings are not a JSON object; parent CLAUDE.md files are not excluded', { meta: { files: files.length } });
    return files;
  }
  return unmatched;
}
