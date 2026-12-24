import { compatibilityReceipt } from './compatibility';
import { beginClubhouseDelivery, type ClubhouseDelivery } from '../clubhouse-owned-files';
import { delivered, failedDeliveries } from './delivery-records';
import { managedPluginSelections } from '../../../shared/managed-agents-types';
import { assertRemoteManagementAuthority } from '../remote-management-authority';
import { hasExecutionPolicy } from '../../../shared/execution-policy';
/**
 * Delivery for Clubhouse-managed agents (#2896). At each session start the
 * agent gets exactly its setup: its instruction blocks joined in order, its
 * skills copied into its own folder, and its MCP servers. Clubhouse adds no
 * instruction text of its own.
 *
 * Works for every CLI and both runtimes because it writes where each CLI
 * already reads (the provider's instructions file, skills folder and MCP
 * file) and hands the MCP servers to the existing launch merge points.
 */
import { constants as fsConstants } from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { sameExactFileIdentity, type ExactFileIdentity } from '../../util/exact-file-identity';
import { canonicalHash } from '../asset-catalog/canonical-hash';
import { replaceManagedWildcards } from '../../../shared/wildcard-replacer';
import { appLog } from '../log-service';
import { MAX_QUICK_RUN_CHANGES, type DurableAgentConfig, type McpServerDef, type QuickRunChanges } from '../../../shared/types';
import type { OrchestratorProvider } from '../../orchestrators/types';
import {
  CLUBHOUSE_MCP_PART_ID, GRANT_GATED_SKILL_IDS, type ManagedAgentSetup, type ManagedNativeInputPreflightReport, type ManagedPluginProjectionSummary,
  type ManagedPreview, type ManagedRunningSnapshot,
} from '../../../shared/managed-agents-types';
import { builtinPart, ManagedError, withClubhouseSetup, type ManagedAgentsService } from './service';
import { BUILTIN_BLOCK_IDS, withWorkingIdentity } from './builtins';
import { MANAGED_SKILLS_MANIFEST, skillsFolderOf } from '../../../shared/skills-folder';
import { ANTIGRAVITY_GLOBAL_MCP_PATH, ANTIGRAVITY_PATHS } from '../../../shared/providers/antigravity';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import {
  commitAntigravityInstructions, planAntigravityInstructions, removeAntigravityInstructionsBlock, type AntigravityInstructionsReceipt,
} from './antigravity-instructions';
import { isManagedStartRefused, ManagedStartRefused } from './start-refused';
import { blockingErrorMessage, materializeProjectionSummary } from './projection';
import { enforceNativeInputPreflight, inspectNativeInputs } from './native-preflight';
import { insideWithoutLinks, isWithin, trackedFiles } from './worktree-paths';
import { CLAUDE_CODE_ID, COPILOT_ID, copilotRepoInstructions, displayPath, forwardSlashes, insideDir, instructionsFileRel, isTrackedFile } from './delivery-files';
import {
  composeManagedText, grantedSkippedNote, managedSettingsRows, mcpServersOf, renderManagedInstructions, type Resolved, resolveSetup,
  wildcardContextFor,
} from './resolved-setup';
import { excludePatterns, localSettingsPath, parentInstructionFiles, readLocalSettings, removeManagedClaudeExcludes, writeClaudeExcludes } from './claude-excludes';

export { instructionsFileRel, rootFileCandidates, rootFileExcludes } from './delivery-files';
export { grantedSkippedNote, managedGrantedSkillIds, managedSettingsRows, mcpServersOf, renderManagedInstructions, setGrantedSkills } from './resolved-setup';
export { EXCLUDES_MANIFEST, isSameFolder, parentInstructionFiles, removeManagedClaudeExcludes } from './claude-excludes';
export type { ParentInstructionFile } from './claude-excludes';

/** Written beside the managed skills so a later start removes only what Clubhouse put there. */
export const SKILLS_MANIFEST = MANAGED_SKILLS_MANIFEST;

const MAX_MANIFEST_BYTES = 1024 * 1024;

interface PinnedAncestor {
  path: string;
  id: ExactFileIdentity;
}

export interface SkillsDeliveryRaceHooks {
  afterSkillFileOpen?: (target: string) => Promise<void>;
  beforeSkillDirRemove?: (target: string) => Promise<void>;
}

let skillsRaceHooksForTesting: SkillsDeliveryRaceHooks | null = null;

/** Test-only hook for deterministic race-injection verification of post-open/pre-write and pre-remove identity checks. */
export function _setSkillsDeliveryRaceHooksForTesting(hooks: SkillsDeliveryRaceHooks | null): void {
  skillsRaceHooksForTesting = hooks;
}

/**
 * Verify that `worktree` still matches `worktreeId`, every ancestor directory
 * from `worktree` down to `targetDir` is a non-symlink directory whose exact
 * identity matches any pinned ancestor entry (`root`, skill dir, parent), and
 * `realpath(targetDir)` remains contained within `realpath(worktree)`.
 */
async function assertAncestorChainIdentity(
  worktree: string,
  worktreeId: ExactFileIdentity,
  targetDir: string,
  pinnedAncestors: readonly PinnedAncestor[] = [],
  detail?: string,
): Promise<ExactFileIdentity> {
  let wtStat;
  try {
    wtStat = await fsp.lstat(worktree, { bigint: true });
  } catch {
    // telemetry-exempt: unreadable worktree fails closed
    throw skillsLinkRefused(detail);
  }
  if (wtStat.isSymbolicLink() || !wtStat.isDirectory() || !sameExactFileIdentity(wtStat, worktreeId)) {
    throw skillsLinkRefused(detail);
  }
  if (!isWithin(worktree, targetDir)) throw skillsLinkRefused(detail);
  const pinnedMap = new Map<string, ExactFileIdentity>();
  for (const pin of pinnedAncestors) {
    pinnedMap.set(path.resolve(pin.path), pin.id);
  }
  let cur = worktree;
  let lastStat = wtStat;
  for (const part of path.relative(worktree, targetDir).split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    let st;
    try {
      st = await fsp.lstat(cur, { bigint: true });
    } catch {
      // telemetry-exempt: unreadable ancestor directory fails closed
      throw skillsLinkRefused(detail);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw skillsLinkRefused(detail);
    const expected = pinnedMap.get(path.resolve(cur));
    if (expected && !sameExactFileIdentity(st, expected)) throw skillsLinkRefused(detail);
    lastStat = st;
  }
  try {
    const [realBase, realTarget] = await Promise.all([fsp.realpath(worktree), fsp.realpath(targetDir)]);
    if (!isWithin(realBase, realTarget)) throw skillsLinkRefused(detail);
  } catch (err) {
    if (isManagedStartRefused(err)) throw err;
    // telemetry-exempt: unresolvable realpath fails closed
    throw skillsLinkRefused(detail);
  }
  return { dev: lastStat.dev, ino: lastStat.ino };
}

/** A skills folder and the exact identities, of the worktree and of the folder itself, that everything done in it is checked against. */
interface SkillsRoot {
  path: string;
  /** Check every ancestor of `target` and `target` itself, and return its identity (assertAncestorChainIdentity). */
  verify(target: string, detail: string, pins?: readonly PinnedAncestor[]): Promise<ExactFileIdentity>;
}

/** Pin the skills folder `root` as it is now, reached from `worktree` without links. */
async function pinSkillsRoot(worktree: string, worktreeId: ExactFileIdentity, root: string, detail?: string): Promise<SkillsRoot> {
  const rootPin: PinnedAncestor = { path: root, id: await assertAncestorChainIdentity(worktree, worktreeId, root, [], detail) };
  return {
    path: root,
    verify: (target, what, pins = []) => assertAncestorChainIdentity(worktree, worktreeId, target, [rootPin, ...pins], what),
  };
}

/**
 * The skill folders a manifest lists. Only plain folder names: never the folder itself or
 * anything outside it, so a stray "." can't remove every skill (#3101).
 */
function listedSkills(manifest: { skills?: unknown } | null): string[] {
  const skills = manifest?.skills;
  if (!Array.isArray(skills)) return [];
  return skills.filter((x: unknown): x is string => typeof x === 'string' && !!x && x === path.basename(x) && x !== '.' && x !== '..');
}

/**
 * Read `SKILLS_MANIFEST` strictly without following symlinks (`O_NOFOLLOW`) and
 * verify its exact file identity before trusting any cleanup list (#6004).
 */
async function readManifestNoFollow(root: string): Promise<{ skills: string[]; identity: ExactFileIdentity | null }> {
  const manifestPath = path.join(root, SKILLS_MANIFEST);
  let lstat;
  try {
    lstat = await fsp.lstat(manifestPath, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { skills: [], identity: null };
    throw err;
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) throw skillsLinkRefused(SKILLS_MANIFEST);
  let handle: Awaited<ReturnType<typeof fsp.open>>;
  try {
    handle = await fsp.open(manifestPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || code === 'EISDIR') throw skillsLinkRefused(SKILLS_MANIFEST);
    if (code === 'ENOENT') return { skills: [], identity: null };
    throw err;
  }
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !sameExactFileIdentity(opened, lstat) || opened.size > BigInt(MAX_MANIFEST_BYTES)) {
      throw skillsLinkRefused(SKILLS_MANIFEST);
    }
    const text = await handle.readFile('utf-8');
    let skills: string[] = [];
    try {
      skills = listedSkills(JSON.parse(text));
    } catch { /* telemetry-exempt: corrupt/unparseable plain manifest treated as no previously listed skills */ }
    return { skills, identity: { dev: opened.dev, ino: opened.ino } };
  } finally {
    await handle.close();
  }
}

/** Delete a skill folder, after checking every ancestor's and its own exact identity again immediately before. */
async function removeSkillDir(root: SkillsRoot, dir: PinnedAncestor, detail: string): Promise<void> {
  await skillsRaceHooksForTesting?.beforeSkillDirRemove?.(dir.path);
  await root.verify(dir.path, detail, [dir]);
  assertRemoteManagementAuthority();
  await fsp.rm(dir.path, { recursive: true, force: true });
}

/** Remove a skill folder a manifest lists, if it is still there. False when a link or a file has taken its place: that is left alone. */
async function removeListedSkill(root: SkillsRoot, name: string): Promise<boolean> {
  await root.verify(root.path, name);
  const dir = insideDir(root.path, name);
  let st;
  try {
    st = await fsp.lstat(dir, { bigint: true });
  } catch (err) {
    // A former skill already deleted from disk inside the verified link-free skills root is safely absent (#6004).
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  await removeSkillDir(root, { path: dir, id: st }, name);
  return true;
}

/**
 * A folder Clubhouse didn't write is never deleted: it's moved to app data
 * first, so a managed skill with the same folder name can take its place.
 * Re-verifies exact parent & target directory identity across copy and remove
 * so a concurrent symlink replacement can never delete outside the worktree.
 */
async function moveAside(root: SkillsRoot, dir: string, backupRoot: string | undefined): Promise<void> {
  if (!backupRoot) throw new Error(`a folder Clubhouse didn't write is in the way: ${path.basename(dir)}`);
  const dirId = await root.verify(dir, path.basename(dir));
  const target = path.join(backupRoot, `${path.basename(dir)}-${Date.now()}-${randomBytes(4).toString('hex')}`);
  assertRemoteManagementAuthority();
  await fsp.mkdir(backupRoot, { recursive: true });
  assertRemoteManagementAuthority();
  await fsp.cp(dir, target, { recursive: true, verbatimSymlinks: true });
  await removeSkillDir(root, { path: dir, id: dirId }, path.basename(dir));
  appLog('core:managed', 'info', 'Moved a skill folder Clubhouse did not write out of the way', { meta: { folder: path.basename(dir) } });
}

interface OtherSkillFolders {
  tracked: string[];
  untracked: string[];
  /** Folders left in place because Clubhouse couldn't be sure moving them was safe. */
  kept: string[];
  /** Why `kept` isn't empty: the skills folder is a link, or git couldn't say what it tracks. */
  keptReason?: 'link' | 'git';
  gitErrorCode?: string;
}

/**
 * The folders in the managed skills directory that aren't the setup's skills.
 * The CLI would load them too, so delivery moves the untracked ones out
 * (D48). Folders git tracks can't move without dirtying the worktree, so
 * they stay and Preview lists them. Nothing moves when the skills folder is
 * reached through a link, or when git couldn't answer.
 */
async function otherSkillFolders(worktree: string, provider: OrchestratorProvider, current: string[]): Promise<OtherSkillFolders> {
  const conv = provider.conventions;
  const root = path.join(worktree, skillsFolderOf(conv));
  let names: string[] = [];
  try {
    names = (await fsp.readdir(root, { withFileTypes: true }))
      .filter((e) => !e.isSymbolicLink() && e.isDirectory() && !e.name.startsWith('.') && !current.includes(e.name))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
  } catch { /* telemetry-exempt: no skills folder yet, so nothing else is loaded from it */ }
  if (names.length === 0) return { tracked: [], untracked: [], kept: [] };
  if (!(await insideWithoutLinks(worktree, root))) return { tracked: [], untracked: [], kept: names, keptReason: 'link' };
  const rel = skillsFolderOf(conv);
  const listed = await trackedFiles(worktree, names.map((n) => `${rel}/${n}`));
  if (listed.ok === false) return { tracked: [], untracked: [], kept: names, keptReason: 'git', gitErrorCode: listed.code };
  // A submodule (gitlink) is listed as the folder itself, with no trailing slash.
  const tracked = names.filter((n) => listed.files.some((f) => f === `${rel}/${n}` || f.startsWith(`${rel}/${n}/`)));
  return { tracked, untracked: names.filter((n) => !tracked.includes(n)), kept: [] };
}

/**
 * Remove the skills Clubhouse delivered to a folder the CLI no longer reads
 * (Codex's `.codex/skills`, now `.agents/skills`): exactly the folders that
 * folder's managed-skills manifest lists, then the manifest. Anything else
 * there is left alone, and nothing is removed through a link.
 */
async function removePreviousManagedSkills(worktree: string, provider: OrchestratorProvider): Promise<void> {
  let wtStat;
  try {
    wtStat = await fsp.lstat(worktree, { bigint: true });
    if (wtStat.isSymbolicLink() || !wtStat.isDirectory()) return;
  } catch {
    // telemetry-exempt: worktree absent or unreadable; nothing removed
    return;
  }
  for (const rel of provider.conventions.previousSkillsRoots ?? []) {
    const folder = path.join(worktree, rel);
    if (!(await insideWithoutLinks(worktree, folder))) {
      let exists = false;
      try { await fsp.lstat(folder); exists = true; } catch { /* telemetry-exempt: previous skills root absent */ }
      if (exists) appLog('core:managed', 'warn', 'The previous skills folder is a link; its managed skills were left in place', { meta: { rel } });
      continue;
    }
    let root: SkillsRoot;
    try {
      root = await pinSkillsRoot(worktree, wtStat, folder);
    } catch {
      // telemetry-exempt: previous skills folder could not be verified as a safe directory
      continue;
    }
    let manifest: { skills: string[]; identity: ExactFileIdentity | null };
    try {
      manifest = await readManifestNoFollow(folder);
    } catch (err) {
      if (isManagedStartRefused(err)) {
        appLog('core:managed', 'warn', 'The previous skills manifest is a link or unsafe; its managed skills were left in place', { meta: { rel } });
        continue;
      }
      throw err;
    }
    if (!manifest.identity) continue;
    // One the project has since committed is the project's now; when git can't say, nothing goes.
    const tracked = await trackedSkillFolders(worktree, rel.replace(/\\/g, '/'));
    if (tracked.ok === false) {
      appLog('core:managed', 'warn', 'git could not list tracked skill folders; the previous folder\'s managed skills were left in place', { meta: { code: tracked.code } });
      continue;
    }
    for (const name of manifest.skills) {
      if (!tracked.names.has(name.toLowerCase())) await removeListedSkill(root, name);
    }
    await root.verify(folder, SKILLS_MANIFEST);
    const manifestPath = path.join(folder, SKILLS_MANIFEST);
    try {
      const st = await fsp.lstat(manifestPath, { bigint: true });
      if (st.isSymbolicLink() || !sameExactFileIdentity(st, manifest.identity)) continue;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    assertRemoteManagementAuthority();
    await fsp.rm(manifestPath, { force: true });
  }
}

/**
 * Exactly what Clubhouse wrote into skills folders, as anchored exclude
 * patterns: each delivered skill folder and the manifest, in the current
 * skills folder and any the provider used before (until that folder's
 * cleanup has removed its manifest). Read from each worktree's manifests,
 * since `.git/info/exclude` covers the main checkout and every worktree: a
 * whole-folder pattern would hide the person's own skills there (D73).
 */
export async function managedSkillExcludes(worktrees: string[], provider: OrchestratorProvider): Promise<string[]> {
  const roots = [skillsFolderOf(provider.conventions), ...(provider.conventions.previousSkillsRoots ?? [])];
  const out = new Set<string>();
  for (const worktree of new Set(worktrees)) {
    for (const rel of roots) {
      const root = path.join(worktree, rel);
      let names: string[];
      try {
        names = listedSkills(JSON.parse(await fsp.readFile(path.join(root, SKILLS_MANIFEST), 'utf-8')));
      } catch { continue; /* telemetry-exempt: Clubhouse wrote nothing here */ }
      out.add(`/${rel}/${SKILLS_MANIFEST}`);
      for (const name of names) {
        // No pattern characters, so a pattern can't reach past the skill.
        if (!/[*?[\]!#\\]/.test(name)) out.add(`/${rel}/${name}/`);
      }
    }
  }
  return [...out].sort();
}

/** The skill folders a previous delivery wrote here, from its manifest. */
async function deliveredBefore(root: string): Promise<string[]> {
  try {
    return listedSkills(JSON.parse(await fsp.readFile(path.join(root, SKILLS_MANIFEST), 'utf-8')));
  } catch { /* telemetry-exempt: first managed start, or the manifest was removed */ }
  return [];
}

type TrackedSkillFolders = { ok: true; names: Set<string> } | { ok: false; code: string };

/** The top-level folders git tracks in the skills folder `rel`, lowercased (file systems may ignore case). */
async function trackedSkillFolders(worktree: string, rel: string): Promise<TrackedSkillFolders> {
  const listed = await trackedFiles(worktree, [rel]);
  if (listed.ok === false) return listed;
  return { ok: true, names: new Set(listed.files.filter((f) => f.startsWith(`${rel}/`)).map((f) => f.slice(rel.length + 1).split('/')[0].toLowerCase())) };
}

/**
 * Built-in skills the project has its own copy of (D74): git tracks a folder
 * by that name in the agent's skills folder. Clubhouse leaves it in place and
 * doesn't deliver the built-in, so the CLI loads the project's. Names match
 * ignoring case, since macOS and Windows file systems do: a tracked `Build/`
 * is the project's `build` skill. When git can't say, a folder on disk that
 * Clubhouse didn't write counts as the project's too, so nothing tracked is
 * ever overwritten. Custom skills aren't checked: they replace the folder as
 * before (D48), except the copy of a retired built-in (D99), which takes the
 * built-in's place here too, so it delivers exactly what the built-in did.
 * Returns the setup's folder names that are the project's.
 */
async function projectOwnSkills(worktree: string, provider: OrchestratorProvider, skills: Resolved['skills'], previous: string[], tracked?: TrackedSkillFolders): Promise<Set<string>> {
  const builtins = skills.filter((s) => s.builtin || s.retiredCopy).map((s) => s.content.skillName);
  if (builtins.length === 0) return new Set();
  const rel = skillsFolderOf(provider.conventions);
  const known = tracked ?? await trackedSkillFolders(worktree, rel);
  if (known.ok === true) return new Set(builtins.filter((n) => known.names.has(n.toLowerCase())));
  appLog('core:managed', 'warn', 'git could not list tracked skill folders; built-in skills in the way were left in place', { meta: { code: known.code } });
  let onDisk: string[] = [];
  try {
    onDisk = (await fsp.readdir(path.join(worktree, rel), { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name.toLowerCase());
  } catch { /* telemetry-exempt: no skills folder, so nothing is in the way */ }
  const wrote = new Set(previous.map((n) => n.toLowerCase()));
  return new Set(builtins.filter((n) => onDisk.includes(n.toLowerCase()) && !wrote.has(n.toLowerCase())));
}

/** The note for a built-in skill the project's own copy replaces (D74). */
export function projectOwnSkillNote(folder: string): string {
  return `Using the project's own ${folder} skill`;
}

/**
 * Whether any existing prefix segment on the way from `base` to `target` is a
 * symlink or junction (or escapes `base` once resolved). Runs BEFORE `mkdir`
 * so Clubhouse never creates folders outside the worktree. Plain non-symlink
 * files at `target` are left for `mkdir` to report as a normal fs error.
 */
async function hasUnsafeLinkPrefix(base: string, target: string): Promise<boolean> {
  if (!isWithin(base, target)) return true;
  let realBase: string;
  try {
    realBase = await fsp.realpath(base);
  } catch {
    // telemetry-exempt: unreadable base fails closed
    return true;
  }
  const parts = path.relative(base, target).split(path.sep).filter(Boolean);
  let cur = base;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    let st;
    try {
      st = await fsp.lstat(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      // telemetry-exempt: unreadable segment fails closed
      return true;
    }
    if (st.isSymbolicLink()) return true;
    if (!st.isDirectory()) return false;
    try {
      const realCur = await fsp.realpath(cur);
      if (!isWithin(realBase, realCur)) return true;
    } catch {
      // telemetry-exempt: unresolvable segment fails closed
      return true;
    }
  }
  return false;
}

const skillsLinkRefused = (detail?: string) => new ManagedStartRefused(
  'skills_path_unsafe',
  `The skills folder${detail ? ` (${detail})` : ''} is a link or leads outside the agent's folder, so Clubhouse won't delete or write skills through it. Replace it with a plain folder.`,
);

/**
 * Write a single skill file using `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW`
 * and handle-based `writeFile` / `chmod`.
 *
 * Node.js `fs` does not expose kernel `openat2(RESOLVE_NO_SYMLINKS)` or
 * dirfd-relative `openat`/`unlinkat`, so a concurrent adversary racing between
 * consecutive user-space syscalls remains outside Node.js's syscall boundary.
 * Within that boundary, this defense enforces leaf `O_NOFOLLOW`, verifies
 * `handle.stat()` (plain regular file, `nlink === 1`), re-verifies every
 * ancestor directory identity from `worktree` through `root` and `dir` down to
 * `parent` plus `realpath(parent)` containment, and confirms `lstat(target)`
 * matches the opened file descriptor before writing any payload bytes or
 * changing mode bits (stopping symlinked manifests, static symlinks, and
 * mid-delivery ancestor swaps before payload bytes or mode changes).
 */
async function writeSkillFileNoFollow(root: SkillsRoot, dir: PinnedAncestor, relPath: string, data: Buffer | string, executable?: boolean): Promise<void> {
  await root.verify(dir.path, relPath, [dir]);
  const target = insideDir(dir.path, relPath);
  const parent = path.dirname(target);
  if (await hasUnsafeLinkPrefix(dir.path, parent)) throw skillsLinkRefused(relPath);
  assertRemoteManagementAuthority();
  await fsp.mkdir(parent, { recursive: true });
  const parentId = await root.verify(parent, relPath, [dir]);
  const mode = executable && process.platform !== 'win32' ? 0o755 : 0o644;
  assertRemoteManagementAuthority();
  let handle: Awaited<ReturnType<typeof fsp.open>>;
  try {
    handle = await fsp.open(
      target,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
      mode,
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || code === 'EEXIST') throw skillsLinkRefused(relPath);
    throw err;
  }
  try {
    if (skillsRaceHooksForTesting?.afterSkillFileOpen) {
      await skillsRaceHooksForTesting.afterSkillFileOpen(target);
    }
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink !== BigInt(1)) throw skillsLinkRefused(relPath);
    // Re-verify immediate parent and every ancestor up to root + worktree BEFORE writing any bytes or changing modes.
    await root.verify(parent, relPath, [dir, { path: parent, id: parentId }]);
    let targetStat;
    try {
      targetStat = await fsp.lstat(target, { bigint: true });
    } catch {
      // telemetry-exempt: opened target vanished or became unreadable before write; fail closed
      throw skillsLinkRefused(relPath);
    }
    if (targetStat.isSymbolicLink() || !targetStat.isFile() || !sameExactFileIdentity(targetStat, opened)) {
      throw skillsLinkRefused(relPath);
    }
    await handle.writeFile(data);
    if (executable && process.platform !== 'win32') {
      assertRemoteManagementAuthority();
      await handle.chmod(0o755);
    }
  } finally {
    await handle.close();
  }
}

/** Atomically write `SKILLS_MANIFEST` via an `O_NOFOLLOW` temp file after verifying exact ancestor and manifest identity. */
async function writeManifestAtomicNoFollow(root: SkillsRoot, expectedManifestId: ExactFileIdentity | null, skills: string[]): Promise<void> {
  await root.verify(root.path, SKILLS_MANIFEST);
  const manifestPath = path.join(root.path, SKILLS_MANIFEST);
  const assertManifestUnchanged = async () => {
    try {
      const st = await fsp.lstat(manifestPath, { bigint: true });
      if (st.isSymbolicLink() || !st.isFile()) throw skillsLinkRefused(SKILLS_MANIFEST);
      if (!expectedManifestId || !sameExactFileIdentity(st, expectedManifestId)) throw skillsLinkRefused(SKILLS_MANIFEST);
    } catch (err) {
      if (isManagedStartRefused(err)) throw err;
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        if (expectedManifestId) throw skillsLinkRefused(SKILLS_MANIFEST);
        return;
      }
      throw err;
    }
  };
  await assertManifestUnchanged();
  const tmp = path.join(root.path, `.${SKILLS_MANIFEST}.clubhouse-${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
  let handle: Awaited<ReturnType<typeof fsp.open>> | undefined;
  try {
    assertRemoteManagementAuthority();
    handle = await fsp.open(
      tmp,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
      0o644,
    );
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink !== BigInt(1)) throw skillsLinkRefused(SKILLS_MANIFEST);
    await root.verify(root.path, SKILLS_MANIFEST);
    const tmpStat = await fsp.lstat(tmp, { bigint: true });
    if (tmpStat.isSymbolicLink() || !tmpStat.isFile() || !sameExactFileIdentity(tmpStat, opened)) {
      throw skillsLinkRefused(SKILLS_MANIFEST);
    }
    await handle.writeFile(JSON.stringify({ skills }, null, 2), 'utf-8');
    await handle.close();
    handle = undefined;
    await root.verify(root.path, SKILLS_MANIFEST);
    await assertManifestUnchanged();
    assertRemoteManagementAuthority();
    await fsp.rename(tmp, manifestPath);
  } catch (err) {
    if (handle) await handle.close().catch(() => { /* telemetry-exempt: cleanup before rethrow */ });
    await fsp.rm(tmp, { force: true }).catch(() => { /* telemetry-exempt: temp cleanup before rethrow */ });
    throw err;
  }
}

/** Writes the setup's skills; returns the built-in skill folders left to the project's own copy (D74). */
async function writeSkills(worktree: string, provider: OrchestratorProvider, skills: Resolved['skills'], backupRoot?: string): Promise<string[]> {
  await removePreviousManagedSkills(worktree, provider);
  const rel = skillsFolderOf(provider.conventions);
  const folder = path.join(worktree, rel);
  let wtStat;
  try {
    wtStat = await fsp.lstat(worktree, { bigint: true });
  } catch {
    // telemetry-exempt: missing/unreadable worktree fails closed
    throw skillsLinkRefused(rel);
  }
  if (wtStat.isSymbolicLink() || !wtStat.isDirectory()) throw skillsLinkRefused(rel);

  // Uniformly gate mkdir, manifest reads, per-skill rm, writeFile, chmod, moveAside, and SKILLS_MANIFEST writes (#6004).
  if (await hasUnsafeLinkPrefix(worktree, folder)) throw skillsLinkRefused(rel);
  assertRemoteManagementAuthority();
  await fsp.mkdir(folder, { recursive: true });
  const root = await pinSkillsRoot(worktree, wtStat, folder, rel);

  // Read SKILLS_MANIFEST strictly with O_NOFOLLOW BEFORE trusting any cleanup list or deleting any skill (#6004).
  const manifest = await readManifestNoFollow(folder);
  const previous = manifest.skills;
  const tracked = await trackedSkillFolders(worktree, rel);
  // Never written, recorded or cleaned up: the folder is the project's (D74).
  const projectOwn = await projectOwnSkills(worktree, provider, skills, previous, tracked);
  const delivered = skills.filter((s) => !projectOwn.has(s.content.skillName));
  const current = delivered.map((s) => s.content.skillName);

  for (const name of previous) {
    if (current.includes(name) || projectOwn.has(name)) continue;
    // One Clubhouse wrote that the project has since committed is the project's now; when git can't say, it stays.
    if (tracked.ok === false || tracked.names.has(name.toLowerCase())) continue;
    if (!(await removeListedSkill(root, name))) throw skillsLinkRefused(name);
  }

  for (const skill of delivered) {
    await root.verify(folder, skill.content.skillName);
    const dir = insideDir(folder, skill.content.skillName);
    let existing: ExactFileIdentity | undefined;
    try {
      const st = await fsp.lstat(dir, { bigint: true });
      if (st.isSymbolicLink()) throw skillsLinkRefused(skill.content.skillName);
      if (!st.isDirectory()) {
        throw new ManagedStartRefused(
          'skills_path_unsafe',
          `Cannot deliver skill "${skill.content.skillName}" because a non-directory file already exists at that path. Remove or rename it, then wake the agent again.`,
        );
      }
      existing = st;
    } catch (err) {
      if (isManagedStartRefused(err)) throw err;
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      // telemetry-exempt: skill folder does not exist yet
    }
    if (existing && !previous.includes(skill.content.skillName)) {
      await moveAside(root, dir, backupRoot);
    } else if (existing) {
      // Replace the folder whole, so a file removed from the skill doesn't linger.
      await removeSkillDir(root, { path: dir, id: existing }, skill.content.skillName);
    }
    await root.verify(folder, skill.content.skillName);
    assertRemoteManagementAuthority();
    await fsp.mkdir(dir, { recursive: true });
    const dirPin: PinnedAncestor = { path: dir, id: await root.verify(dir, skill.content.skillName) };
    for (const file of skill.content.files) {
      const data = file.encoding === 'base64' ? Buffer.from(file.content, 'base64') : file.content;
      await writeSkillFileNoFollow(root, dirPin, file.path, data, file.executable);
    }
  }

  await writeManifestAtomicNoFollow(root, manifest.identity, current);

  // Exactly its skills: anything else here would load too, so it moves to app data (D48).
  if (backupRoot) {
    const other = await otherSkillFolders(worktree, provider, [...current, ...projectOwn]);
    if (other.keptReason === 'link') {
      appLog('core:managed', 'warn', 'The skills folder is a link; no skill folders were moved', { meta: { folders: other.kept.length } });
    } else if (other.keptReason === 'git') {
      appLog('core:managed', 'warn', 'git could not list tracked skill folders; none were moved', { meta: { code: other.gitErrorCode } });
    }
    for (const name of other.untracked) {
      await moveAside(root, insideDir(folder, name), backupRoot);
    }
  }
  return [...projectOwn];
}

// ── Instruction files the CLI reads besides Clubhouse's ────────────────

/** JSON-format CLIs read MCP from a file in the worktree. TOML (Codex) gets its servers as launch flags instead. */
async function writeMcpFile(worktree: string, provider: OrchestratorProvider, servers: Record<string, McpServerDef>, delivery: ClubhouseDelivery): Promise<void> {
  const conv = provider.conventions;
  if (conv.settingsFormat === 'toml') return;
  const file = path.join(worktree, conv.mcpConfigFile);
  // Before the folder is made, so that a removed worktree isn't made again.
  await delivery.verify();
  assertRemoteManagementAuthority();
  await fsp.mkdir(path.dirname(file), { recursive: true });
  // The live Clubhouse bridge is injected after this, into the same file.
  assertRemoteManagementAuthority();
  const content = JSON.stringify({ mcpServers: servers }, null, 2);
  await delivery.verify();
  await fsp.writeFile(file, content, 'utf-8');
  await delivery.record(forwardSlashes(conv.mcpConfigFile), content);
}

export interface DeliveryRecord {
  fingerprint: string;
  /** What the session started with, for Preview's "Running now" (D9). Set by a delivery, not by a fingerprint of the current setup. */
  snapshot?: Omit<ManagedRunningSnapshot, 'changes'>;
  /** Parts the setup lists that no longer exist, skipped this start. */
  missing?: number;
  deliveredAt: string;
  /** Skill ids actually written, excluding folders left to the project's own copy. */
  deliveredSkillIds?: string[];
  /** The effective provider actually used, including a project-default provider. */
  provider?: string;
  orchestrator?: string;
  parts: Record<string, { name: string; revision: number }>;
  order: string[];
  /** The launch settings the session started with, to name which one changed. */
  launch?: LaunchSettings;
  /** Antigravity (#3792): the instructions file was within its per-file limit. The aggregate rules budget isn't checked. */
  instructionsLimit?: AntigravityInstructionsReceipt;
  /** Canonical plugin projection receipt, including named inert exclusions/diagnostics (#6004). */
  pluginProjection?: ManagedPluginProjectionSummary;
  /** Native executable-input preflight report recorded for this launch/resume (#6004). */
  nativeInputPreflight?: ManagedNativeInputPreflightReport;
}

/** Settings only a start delivers: launch flags, or the chat session's options. */
interface LaunchSettings {
  /** Omitted on older receipts; null means this launch captured CLI default. */
  contextWindow?: string | null;
  sandbox?: string;
  approvalPolicy?: string;
  model: string | null;
  effort: string | null;
  access: string | null;
  freeAgentMode: boolean | null;
}

/**
 * A stable fingerprint of what a session gets only when it starts: parts,
 * revisions, order, the CLI and the launch settings. Orchestration is left
 * out: the gate and the helper tools read it live (#3197).
 */
export function setupFingerprint(agent: DurableAgentConfig, resolved: ResolvedSetupMetadata): DeliveryRecord {
  const parts: DeliveryRecord['parts'] = {};
  for (const p of [...resolved.blocks, ...resolved.skills, ...resolved.mcps]) parts[p.id] = { name: p.name, revision: p.revision };
  const order = [...resolved.blocks.map((b) => b.id), '|', ...resolved.skills.map((s) => s.id), '|', ...resolved.mcps.map((m) => m.id)];
  const launch: LaunchSettings = {
    ...(agent.sandbox && { sandbox: agent.sandbox }),
    ...(agent.approvalPolicy && { approvalPolicy: agent.approvalPolicy }),
    model: agent.model ?? null, effort: agent.effort ?? null,
    // Access (#2761). Ask first and unset start the same way.
    access: agent.access !== undefined && agent.access !== 'ask' ? agent.access : null,
    freeAgentMode: agent.freeAgentMode ?? null,
  };
  const pluginPlan = resolved.pluginPlan;
  // Preserve fingerprints for default-context launches captured before this field existed.
  const fingerprint = canonicalHash({
    parts,
    order,
    orchestrator: agent.orchestrator ?? null,
    ...launch,
    ...(agent.contextWindow && { contextWindow: agent.contextWindow }),
    ...(pluginPlan && { pluginPlan }),
  });
  launch.contextWindow = agent.contextWindow ?? null;
  return { fingerprint, deliveredAt: new Date().toISOString(), ...(agent.orchestrator && { orchestrator: agent.orchestrator }), parts, order, launch };
}

/** Current grant-gated skills, with evidence only for a current successful delivery. */
export function builtinSkillStatus(resolved: ResolvedSetupMetadata, record?: DeliveryRecord) {
  return resolved.skills.filter((skill) => GRANT_GATED_SKILL_IDS.includes(skill.id)).map((skill) => ({
    id: skill.id,
    name: skill.name,
    ...(record?.deliveredSkillIds?.includes(skill.id) && record.parts[skill.id]?.revision === skill.revision
      && { deliveredAt: record.deliveredAt }),
  }));
}

/**
 * Write a managed agent's setup into its folder before a session starts.
 * Missing parts are skipped and logged, never fatal: a running setup is
 * better than none, and the builder shows what's missing.
 */
export async function deliverManagedSetup(params: {
  service: ManagedAgentsService;
  projectPath: string;
  agent: DurableAgentConfig;
  provider: OrchestratorProvider;
  /** Where a skill folder Clubhouse didn't write is moved before a managed one replaces it. */
  backupRoot?: string;
}): Promise<DeliveryRecord | null> {
  const { service, projectPath, agent, provider } = params;
  if (!agent.managed || !agent.worktreePath) return null;
  const resolved = await resolveSetup(service, agent.managed, agent, { projectPath, provider });
  if (resolved.pluginProjection?.blocked) {
    const nonBudget = resolved.pluginProjection.reasons.filter((r) => r.code !== 'antigravity_instructions_too_large');
    if (nonBudget.length > 0) {
      throw new ManagedStartRefused('plugin_projection_blocked', blockingErrorMessage({ reasons: nonBudget }));
    }
  }
  const servers = mcpServersOf(resolved);
  if (resolved.missing.length > 0) {
    appLog('core:managed', 'warn', 'Managed setup lists parts that no longer exist; skipped', { meta: { agentId: agent.id, missing: resolved.missing.length } });
  }
  const dropped = [...new Set(resolved.mcps.flatMap((m) => m.droppedEnvValues))];
  if (dropped.length > 0) {
    // Names only, never values (D46).
    appLog('core:managed', 'warn', 'MCP parts were stored with env values Clubhouse no longer uses; set these in the environment', { meta: { agentId: agent.id, names: dropped } });
  }
  const instructions = await renderManagedInstructions(projectPath, agent, resolved, provider.id);
  const worktree = agent.worktreePath;
  const antigravity = providerDescriptor(provider.id)?.managedMcpMergeModel === 'shared_user_file';
  const hasPlugins = (agent.managed.plugins?.length ?? 0) > 0;
  const preflightOpts = {
    admittedMcpServers: servers,
    allowUntrackedAntigravityUserMcp: antigravity && !hasPlugins,
  };
  // ALL read-only admission checks run BEFORE any mutating isolation or file write, so ANY refusal
  // (Antigravity 24,001-byte overflow, unisolatable ambient input, or Antigravity MCP ownership conflict)
  // leaves the worktree and backup directory 100% untouched (#3792, #6004).
  const agyInstructions = antigravity ? await planAntigravityInstructions(worktree, instructions) : null;
  const preflightPreview = await inspectNativeInputs(worktree, provider.id, params.backupRoot, preflightOpts);
  if (preflightPreview.status === 'refused') {
    throw new ManagedStartRefused('native_input_unisolated', preflightPreview.refusalMessage ?? 'Unreviewed ambient native executable inputs could not be isolated.');
  }
  if (antigravity) await planAntigravityMcpMerge(worktree, servers);
  // Recorded before the first change to the folder: a start that can't record what it writes
  // changes nothing, and one that fails part way leaves these unverified.
  const writesMcpFile = !antigravity && provider.conventions.settingsFormat !== 'toml';
  const { mcpConfigFile } = provider.conventions;
  const delivery = await beginClubhouseDelivery(worktree, [
    ...(agyInstructions ? [] : [instructionsFileRel(provider)]),
    ...(writesMcpFile && mcpConfigFile ? [forwardSlashes(mcpConfigFile)] : []),
  ]);
  await delivery.verify();
  const nativeInputPreflight = preflightPreview.findings.length > 0
    ? await enforceNativeInputPreflight(worktree, provider.id, params.backupRoot, { ...preflightOpts, beforeRemove: () => delivery.verify() })
    : preflightPreview;
  // Antigravity's MCP file holds the person's servers too: the managed ones are merged in, never written over it.
  // The merge checks before it writes, so it runs before anything else is written.
  if (antigravity) {
    await delivery.verify();
    await mergeAntigravityMcp(worktree, servers);
  }
  let projectOwn: string[];
  try {
    await delivery.verify();
    if (agyInstructions) await commitAntigravityInstructions(agyInstructions);
    else {
      assertRemoteManagementAuthority();
      await provider.writeInstructions(worktree, instructions);
      // So the dispose checks don't count this as the agent's uncommitted work.
      await delivery.record(instructionsFileRel(provider), instructions);
    }
    projectOwn = await writeSkills(worktree, provider, resolved.skills, params.backupRoot);
    for (const skipped of resolved.grantedSkipped ?? []) {
      // Part names and a folder name only.
      appLog('core:managed', 'info', grantedSkippedNote(skipped), { meta: { agentId: agent.id, folder: skipped.folder } });
    }
    for (const folder of projectOwn) {
      // A built-in skill folder name, never project content.
      appLog('core:managed', 'info', `${projectOwnSkillNote(folder)}; its built-in isn't delivered`, { meta: { agentId: agent.id, folder } });
    }
    if (!antigravity) await writeMcpFile(worktree, provider, servers, delivery);
    if (providerDescriptor(provider.id)?.usesClaudeGitExcludes) await writeClaudeExcludes(worktree, provider);
    // Another CLI doesn't read them, so the entries Clubhouse added for Claude Code come out.
    else await removeManagedClaudeExcludes(worktree);
    // The servers Clubhouse merged into Antigravity's MCP file for an earlier start come out, by its receipt; the person's stay.
    if (!antigravity && await fsp.lstat(path.join(worktree, ANTIGRAVITY_PATHS.mcpConfig)).then(() => true, () => false)) {
      const { mergeAntigravityMcpServers } = await import('../../orchestrators/antigravity/mcp-config');
      await mergeAntigravityMcpServers(worktree, {}).catch((err: unknown) => {
        // telemetry-exempt: logged; this CLI's start goes ahead as it did before #3792.
        appLog('core:managed', 'warn', 'Could not take Clubhouse\'s servers out of the Antigravity MCP file', { meta: { agentId: agent.id, error: err instanceof Error ? err.message : String(err) } });
      });
    }
    // Another CLI that doesn't use AGENTS.md cleans up a stale untracked managed AGENTS.md (or strips any legacy Antigravity block from a tracked one). Codex replaces AGENTS.md whole.
    if (!providerDescriptor(provider.id)?.usesAgentsMdInstructions) {
      await removeAntigravityInstructionsBlock(worktree, (rel) => isTrackedFile(worktree, rel)).catch((err: unknown) => {
        // telemetry-exempt: logged; this CLI's start goes ahead as it did before #3792.
        appLog('core:managed', 'warn', 'Could not clean up AGENTS.md from an earlier Antigravity start', { meta: { agentId: agent.id, error: err instanceof Error ? err.message : String(err) } });
      });
    }
  } catch (err) {
    if (!antigravity || isManagedStartRefused(err)) throw err;
    // Part of the setup may be on disk: the start doesn't go ahead on it.
    throw new ManagedStartRefused('antigravity_delivery_incomplete',
      `The agent's setup couldn't be written in full (${err instanceof Error ? err.message : String(err)}), so it did not start. Wake it again.`, { cause: err });
  }
  const record = setupFingerprint(agent, resolved);
  const deliveredSkillFolders = new Set(resolved.skills.filter((sk) => !projectOwn.includes(sk.content.skillName)).map((sk) => sk.content.skillName));
  return {
    ...record,
    provider: provider.id,
    deliveredSkillIds: resolved.skills.filter((sk) => !projectOwn.includes(sk.content.skillName)).map((sk) => sk.id),
    snapshot: {
      deliveredAt: record.deliveredAt,
      instructions,
      rawInstructions: composeManagedText(resolved),
      skills: resolved.skills.map((sk) => sk.name),
      mcps: resolved.mcps.map((m) => m.name),
      settings: await managedSettingsRows(service, agent, provider, params.projectPath),
    },
    ...(resolved.missing.length > 0 && { missing: resolved.missing.length }),
    ...(agyInstructions && { instructionsLimit: agyInstructions.receipt }),
    ...(resolved.pluginProjection && { pluginProjection: materializeProjectionSummary(resolved.pluginProjection, deliveredSkillFolders) }),
    nativeInputPreflight,
  };
}

/**
 * Strictly read-only pre-flight validation of Antigravity MCP ownership and
 * mergeability (#6004). Runs BEFORE any mutating native-input isolation so an
 * `ambiguous_ownership`, `collision`, `unparsable`, or `unsafe_path` refusal
 * never modifies disk or isolates untracked ambient files.
 */
async function planAntigravityMcpMerge(worktree: string, servers: Record<string, McpServerDef>): Promise<void> {
  const { CLUBHOUSE_MCP_SERVER_NAME, planManagedServers } = await import('../../orchestrators/antigravity/mcp-config');
  const { committedOwnership, fail } = await import('../../orchestrators/antigravity/workspace-json');
  const MCP = ANTIGRAVITY_PATHS.mcpConfig;
  await refusingAntigravityMcp(async () => {
    if (CLUBHOUSE_MCP_SERVER_NAME in servers) return fail(MCP, 'collision', 'a managed server may not be named "clubhouse"');
    const realWorktree = await fsp.realpath(worktree);
    const parts = MCP.split('/');
    const file = path.join(realWorktree, ...parts);
    const gemini = path.join(os.homedir(), ANTIGRAVITY_GLOBAL_MCP_PATH.split('/')[0]);
    const realGemini = await fsp.realpath(gemini).catch(() => path.resolve(gemini));
    if (isWithin(realGemini, path.dirname(file))) {
      return fail(MCP, 'unsafe_path', 'the target is inside the Antigravity profile folder');
    }
    let cur = realWorktree;
    for (const part of parts.slice(0, -1)) {
      cur = path.join(cur, part);
      try {
        const st = await fsp.lstat(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          return fail(MCP, 'unsafe_path', `${path.relative(realWorktree, cur)} is a link or not a folder`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw err;
      }
    }
    let handle: Awaited<ReturnType<typeof fsp.open>>;
    try {
      handle = await fsp.open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return;
      if (code === 'ELOOP') return fail(MCP, 'unsafe_path', 'the file is a link');
      throw err;
    }
    let current: string;
    try {
      const st = await handle.stat();
      if (!st.isFile()) return fail(MCP, 'unsafe_path', 'the file is not a regular file');
      current = await handle.readFile('utf-8');
    } finally {
      await handle.close();
    }
    planManagedServers(current, await committedOwnership(file), servers);
  });
}

/** Run `work`, turning Antigravity's refusal of its MCP file into one that stops the start. */
async function refusingAntigravityMcp(work: () => Promise<void>): Promise<void> {
  const { AntigravityMcpConfigError } = await import('../../orchestrators/antigravity/mcp-config');
  try {
    await work();
  } catch (err) {
    if (!(err instanceof AntigravityMcpConfigError)) throw err;
    throw new ManagedStartRefused(`antigravity_mcp_${err.code}`, `${err.message} The agent did not start.`, { cause: err });
  }
}

/**
 * Merge the managed servers into Antigravity's MCP file (#3793 owns the
 * file). A refusal there stops the start, before anything else is written.
 */
async function mergeAntigravityMcp(worktree: string, servers: Record<string, McpServerDef>): Promise<void> {
  const { mergeAntigravityMcpServers } = await import('../../orchestrators/antigravity/mcp-config');
  await refusingAntigravityMcp(async () => { await mergeAntigravityMcpServers(worktree, servers); });
}

/** What a quick agent gets from a template (#2893, D25). */
export interface QuickManagedLaunch {
  templateId: string;
  /** The template's blocks, joined and filled in for this quick agent. Goes in the system prompt. */
  instructions: string;
  /** The template's MCP servers, for the launch flags. The Clubhouse bridge is separate, and always added. */
  servers: Record<string, McpServerDef>;
  /** Skills in the template. Not delivered: a quick agent's folder is the project's or another agent's. */
  skippedSkills: number;
  /** Parts the template lists that no longer exist. */
  missing: number;
  /** What this launch added to or left out of the template (#2928). Empty lists when it changed nothing. */
  changes: QuickRunChanges;
}

/**
 * A quick launch's setup: the template's, as a quick agent gets it (the
 * working Identity), with this launch's parts added and left out (#2928,
 * D102). Only parts a person could put in a setup themselves: library parts
 * that exist and aren't retired, never the Clubhouse MCP part left out, and
 * the result passes the checks a saved setup does. No skill is added (a quick
 * agent gets none) and no MCP server for a CLI that takes none at launch.
 * Leaving out a part the template no longer has is nothing to do. Throws
 * before anything starts. The template is only read.
 */
export async function quickRunSetup(
  service: ManagedAgentsService,
  working: Pick<ManagedAgentSetup, 'blocks' | 'skills' | 'mcps' | 'plugins'>,
  choice: { addParts?: string[]; removeParts?: string[] },
  opts: { mcpLaunchFlags?: boolean } = {},
): Promise<{ setup: { blocks: string[]; skills: string[]; mcps: string[] }; changes: QuickRunChanges }> {
  if (managedPluginSelections(working.plugins).length) throw new ManagedError('not_permitted', 'Managed plugins are unsupported for quick runs in Phase 1A. Choose a template without plugin selections.');
  const add = choice.addParts ?? [];
  const remove = choice.removeParts ?? [];
  if (add.length === 0 && remove.length === 0) return { setup: working, changes: { added: [], removed: [] } };
  if (add.length > MAX_QUICK_RUN_CHANGES || remove.length > MAX_QUICK_RUN_CHANGES) {
    throw new ManagedError('invalid', `A quick launch adds or leaves out at most ${MAX_QUICK_RUN_CHANGES} parts.`);
  }
  const live = await service.liveEntries();
  // Either Identity id names the one the quick agent gets.
  const asWorking = (id: string) => (id === BUILTIN_BLOCK_IDS.identity ? BUILTIN_BLOCK_IDS.identityHelper : id);
  const inTemplate = new Set([...working.blocks, ...working.skills, ...working.mcps]);
  if (remove.map(asWorking).includes(CLUBHOUSE_MCP_PART_ID)) throw new ManagedError('invalid', 'The Clubhouse MCP part stays in every setup.');
  // A part the template no longer has (deleted, or taken out since the form opened) is already left out.
  const drop = new Set(remove.map(asWorking).filter((id) => inTemplate.has(id)));
  const setup = {
    blocks: working.blocks.filter((id) => !drop.has(id)),
    skills: working.skills.filter((id) => !drop.has(id)),
    mcps: working.mcps.filter((id) => !drop.has(id)),
  };
  const added: string[] = [];
  for (const raw of add) {
    const id = asWorking(raw);
    const entry = live[id];
    // What a person can add to a setup: a part in the library, not one an app update retired.
    if (!entry || entry.owner.kind !== 'library' || builtinPart(id)?.retired) throw new ManagedError('not_found', 'A part to add isn\'t in the library.');
    if (entry.kind === 'skill') throw new ManagedError('invalid', 'A quick agent gets no skills, since it has no folder of its own.');
    if (entry.kind === 'mcp' && opts.mcpLaunchFlags === false) throw new ManagedError('invalid', 'This CLI reads MCP servers only from the folder\'s own MCP file, so a quick agent can\'t get one added.');
    const list = entry.kind === 'block' ? setup.blocks : entry.kind === 'mcp' ? setup.mcps : null;
    if (!list) throw new ManagedError('not_found', 'A part to add isn\'t in the library.');
    if (!list.includes(id)) list.push(id);
    if ((!inTemplate.has(id) || drop.has(id)) && !added.includes(id)) added.push(id);
  }
  // Left out and added back is no change either way.
  const changes = { added: added.filter((id) => !drop.has(id)), removed: [...drop].filter((id) => !added.includes(id)) };
  // The checks a saved setup passes (parts that exist), so a launch can't do what a save couldn't. Skills
  // aren't checked: a quick agent gets none, and the launch without changes doesn't check them either.
  const checked = await service.checkSetup({ ...setup, skills: [] });
  return { setup: { blocks: checked.blocks, skills: setup.skills, mcps: checked.mcps }, changes };
}

/**
 * Build a quick agent from a template. Nothing is written anywhere: a quick
 * agent runs in the project folder or a durable agent's worktree, whose
 * instruction, skill and MCP files belong to someone else. The instructions
 * reach it through the system prompt every CLI already takes, and the MCP
 * servers through the launch flags, for the CLIs that have them.
 */
export async function quickManagedLaunch(params: {
  service: ManagedAgentsService;
  projectPath: string;
  cwd: string;
  agentId: string;
  agentName: string;
  templateId: string;
  /** The branch checked out in `cwd`, when there is one. */
  branch?: string | null;
  /** This launch's part changes (#2928). */
  addParts?: string[];
  removeParts?: string[];
  /** The CLI takes MCP servers at launch. False: none can be added. */
  mcpLaunchFlags?: boolean;
}): Promise<QuickManagedLaunch> {
  // setupFromTemplate keeps only the parts that still exist, so what it dropped
  // is what's missing: the template's own list minus what came back.
  const template = await params.service.getTemplate(params.templateId);
  if (hasExecutionPolicy(template.settings)) {
    throw new Error('Independent execution settings in a template require a durable agent. Quick templates currently deliver parts only.');
  }
  if (managedPluginSelections(template.setup.plugins).length) throw new ManagedError('not_permitted', 'Managed plugins are unsupported for quick runs in Phase 1A. Choose a template without plugin selections.');
  const { setup: fromTemplate } = await params.service.setupFromTemplate(params.templateId);
  const { setup, changes } = await quickRunSetup(params.service, withWorkingIdentity(fromTemplate), params, { mcpLaunchFlags: params.mcpLaunchFlags });
  const resolved = await resolveSetup(params.service, { version: 1, ...setup });
  const partCount = (s: { blocks: string[]; skills: string[]; mcps: string[] }) => s.blocks.length + s.skills.length + s.mcps.length;
  const dropped = partCount(template.setup) - partCount(fromTemplate);
  const agent: DurableAgentConfig = {
    id: params.agentId, name: params.agentName, color: 'gray', createdAt: new Date().toISOString(),
    worktreePath: params.cwd, ...(params.branch && { branch: params.branch }),
  };
  const text = composeManagedText(resolved);
  const ctx = wildcardContextFor(params.projectPath, agent);
  const rel = path.relative(params.projectPath, params.cwd).replace(/\\/g, '/');
  ctx.agentPath = rel ? `${rel}/` : './';
  if (!params.branch) ctx.standbyBranch = 'the checked-out branch';
  return {
    templateId: params.templateId,
    instructions: replaceManagedWildcards(text, ctx),
    servers: mcpServersOf(resolved),
    skippedSkills: resolved.skills.length,
    missing: dropped + resolved.missing.length,
    changes,
  };
}

/** The exact result an agent gets at its next start, for the builder's Preview. */
export async function previewManagedSetup(params: {
  service: ManagedAgentsService;
  projectPath: string;
  agent: DurableAgentConfig;
  provider: OrchestratorProvider | undefined;
  setup?: ManagedAgentSetup;
  /**
   * An agent with no folder yet (a New agent draft): the checkout its worktree
   * will come from, so Preview can say which built-in skills the project's
   * own committed copy replaces.
   */
  projectOwnFrom?: string;
}): Promise<ManagedPreview> {
  const setup = params.setup ?? params.agent.managed;
  if (!setup) return { instructions: '', blocks: [], skills: [], mcps: [], missing: [] };
  // What it may do decides prepare-handoff (#3344), as at delivery.
  const resolved = await resolveSetup(params.service, setup, params.agent, { projectPath: params.projectPath, provider: params.provider });
  const rawInstructions = composeManagedText(resolved);
  // The same render delivery writes, so Preview matches the file byte for byte.
  const instructions = await renderManagedInstructions(params.projectPath, params.agent, resolved, params.provider?.id);
  const ctx = wildcardContextFor(params.projectPath, params.agent);
  const usage = new Map<string, number>();
  for (const b of resolved.blocks) {
    usage.set(b.id, b.pluginId ? 0 : (await params.service.consumers(b.id)).length);
  }
  let line = 1;
  let rawLine = 1;
  const blocks = resolved.blocks.map((b) => {
    const lines = replaceManagedWildcards(b.content, ctx).split('\n').length;
    const rawLines = b.content.split('\n').length;
    const entry = {
      id: b.id, name: b.name, builtin: b.builtin, usedBy: usage.get(b.id) ?? 0,
      startLine: line, endLine: line + lines - 1,
      rawStartLine: rawLine, rawEndLine: rawLine + rawLines - 1,
    };
    line += lines + 1;
    rawLine += rawLines + 1;
    return entry;
  });
  const conv = params.provider?.conventions;
  const folderRoot = conv ? skillsFolderOf(conv) : 'skills';
  const extra = await outsideTheSetup(params.projectPath, params.agent, params.provider, resolved.skills.map((s) => s.content.skillName));
  const worktree = params.agent.worktreePath;
  const projectOwn = worktree && params.provider
    ? await projectOwnSkills(worktree, params.provider, resolved.skills, await deliveredBefore(path.join(worktree, skillsFolderOf(params.provider.conventions))))
    // Clubhouse never delivers into the project's checkout, so nothing there is its own.
    : params.projectOwnFrom && params.provider
      ? await projectOwnSkills(params.projectOwnFrom, params.provider, resolved.skills, [])
      : new Set<string>();
  const antigravityBudget = providerDescriptor(params.provider?.id)?.managedMcpMergeModel === 'shared_user_file'
    ? resolved.pluginProjection?.antigravityBudget
    : undefined;
  const previewServers = mcpServersOf(resolved);
  const nativeInputPreflight = worktree && params.provider
    ? await inspectNativeInputs(worktree, params.provider.id, undefined, {
        admittedMcpServers: previewServers,
        allowUntrackedAntigravityUserMcp: providerDescriptor(params.provider.id)?.managedMcpMergeModel === 'shared_user_file' && !(setup.plugins?.length),
      })
    : undefined;
  return {
    ...extra,
    instructions,
    rawInstructions,
    settings: await managedSettingsRows(params.service, params.agent, params.provider, params.projectPath),
    blocks,
    skills: resolved.skills.map((s) => ({
      id: s.id, name: s.name, skillName: s.content.skillName, files: s.content.files.length, folder: `${folderRoot}/${s.content.skillName}`.replace(/\\/g, '/'),
      ...(projectOwn.has(s.content.skillName) && { projectOwn: projectOwnSkillNote(s.content.skillName) }),
    })),
    mcps: resolved.mcps.map((m) => ({ id: m.id, name: m.name, serverKey: m.content.serverKey, builtin: m.builtin, ...(m.droppedEnvValues.length > 0 && { droppedEnvValues: m.droppedEnvValues }) })),
    missing: resolved.missing,
    ...(resolved.grantedSkipped?.length && { grantedSkipped: resolved.grantedSkipped.map(grantedSkippedNote) }),
    compatibility: compatibilityReceipt({ desired: resolved.pluginProjection, materialized: delivered.get(params.agent.id)?.pluginProjection,
      running: params.service.isRunning?.(params.agent.id), deliveryFailed: failedDeliveries.has(params.agent.id) }),
    ...(resolved.pluginProjection && { pluginProjection: resolved.pluginProjection }),
    ...(antigravityBudget && { antigravityBudget }),
    ...(nativeInputPreflight && nativeInputPreflight.findings.length > 0 && { nativeInputPreflight }),
  };
}

/**
 * What the CLI reads besides the setup, for Preview: skill folders git tracks
 * (Clubhouse can't move them), parent CLAUDE.md files Claude Code is told
 * not to read, and other instruction files the CLI reads anyway.
 */
type OutsideTheSetup = Pick<ManagedPreview, 'repoSkills' | 'keptSkills' | 'keptSkillsReason' | 'notRead' | 'alsoRead' | 'cliName'>;

async function outsideTheSetup(projectPath: string, agent: DurableAgentConfig, provider: OrchestratorProvider | undefined, skillNames: string[]): Promise<OutsideTheSetup> {
  const worktree = agent.worktreePath;
  if (!worktree || !provider) return {};
  const conv = provider.conventions;
  const folderRoot = skillsFolderOf(conv);
  const { tracked, kept, keptReason } = await otherSkillFolders(worktree, provider, skillNames);
  const out: OutsideTheSetup = { cliName: provider.displayName };
  if (tracked.length > 0) out.repoSkills = tracked.map((n) => `${folderRoot}/${n}`);
  if (kept.length > 0 && keptReason) {
    out.keptSkills = kept.map((n) => `${folderRoot}/${n}`);
    out.keptSkillsReason = keptReason;
  }
  if (provider.id === CLAUDE_CODE_ID) {
    const files = await parentInstructionFiles(worktree);
    const settings = await readLocalSettings(localSettingsPath(worktree, provider));
    const { unmatched } = excludePatterns(files);
    const read = settings ? unmatched : files;
    const excluded = files.filter((f) => !read.includes(f));
    if (excluded.length > 0) out.notRead = excluded.map((f) => displayPath(projectPath, f.path, f.folder));
    if (read.length > 0) out.alsoRead = read.map((f) => displayPath(projectPath, f.path, f.folder));
  } else if (provider.id === COPILOT_ID) {
    const read = await copilotRepoInstructions(worktree, provider);
    if (read.length > 0) out.alsoRead = read;
  }
  return out;
}

export type { Resolved as ResolvedManagedSetup };
export { resolveSetup as resolveManagedSetup };

/** Metadata shape deliberately has no instruction/config/skill-file content. Never pass to delivery. */
export interface ResolvedSetupMetadata {
  blocks: Array<{ id: string; name: string; revision: number; builtin: boolean }>;
  skills: Array<{ id: string; name: string; revision: number; builtin: boolean }>;
  mcps: Array<{ id: string; name: string; revision: number; builtin: boolean }>;
  missing: string[];
  grantedSkipped?: Array<{ name: string; folder: string; keptName: string }>;
  /** Opaque canonical plugin projection digest when any plugin is enabled. */
  pluginPlan?: string;
}

/** Recorded index metadata only; payload integrity and provider loading are not verified. */
export async function resolveManagedSetupForDisplay(service: ManagedAgentsService, agent: DurableAgentConfig, grantedIds: readonly string[], options: { receipts?: import('../display-settings').DisplayReceipt[]; inputs?: import('../display-settings').DisplayInput[] } = {}): Promise<ResolvedSetupMetadata> {
  const setup = agent.managed;
  if (!setup || setup.version !== 1 || !Array.isArray(grantedIds) || grantedIds.length > GRANT_GATED_SKILL_IDS.length
    || !grantedIds.every((id) => GRANT_GATED_SKILL_IDS.includes(id))) throw new Error('Managed display evidence is unavailable.');
  if (![setup.blocks, setup.skills, setup.mcps].every((list) => Array.isArray(list) && list.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 2048))) throw new Error('Managed display setup is unreadable.');
  const base = withClubhouseSetup(setup), desiredSkills = base.skills.filter((id) => !GRANT_GATED_SKILL_IDS.includes(id)), granted = [...new Set(grantedIds)];
  if (base.blocks.length + desiredSkills.length + base.mcps.length + granted.length > 100) throw new Error('Managed display setup exceeds the part limit.');
  const reader = await service.openSetupMetadataForDisplay();
  const out: ResolvedSetupMetadata = { blocks: [], skills: [], mcps: [], missing: [] };
  const folders = new Map<string, string>();
  for (const id of base.blocks) { const head = await reader.head(id); if (!head || head.kind !== 'block') out.missing.push(id); else out.blocks.push(head); }
  for (const id of desiredSkills) { const head = await reader.head(id); if (!head || head.kind !== 'skill') out.missing.push(id); else { out.skills.push(head); folders.set(id, head.skillName!); } }
  for (const id of granted) {
    const head = await reader.head(id);
    if (!head || head.kind !== 'skill') { out.missing.push(id); continue; }
    const folder = head.skillName!, kept = out.skills.find((skill) => folders.get(skill.id)?.toLowerCase() === folder.toLowerCase());
    if (kept) (out.grantedSkipped ??= []).push({ name: head.name, folder, keptName: kept.name });
    else { out.skills.push({ ...head, builtin: true }); folders.set(id, folder); }
  }
  for (const id of base.mcps) { const head = await reader.head(id); if (!head || head.kind !== 'mcp') out.missing.push(id); else out.mcps.push(head); }
  if (!reader.receipt.current()) throw new Error('Managed display library metadata changed while reading.');
  options.receipts?.push(reader.receipt);
  options.inputs?.push({ field: 'Recorded library heads; revision payloads not verified', source: reader.source, observedAt: reader.observedAt });
  return out;
}
