/** Writing an agent's skills into its folder, and removing the ones an earlier start wrote, without ever following a link out of it. */
import { randomBytes } from 'crypto';
import { constants as fsConstants } from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { MANAGED_SKILLS_MANIFEST, skillsFolderOf } from '../../../shared/skills-folder';
import type { OrchestratorProvider } from '../../orchestrators/types';
import { type ExactFileIdentity, sameExactFileIdentity } from '../../util/exact-file-identity';
import { appLog } from '../log-service';
import { assertRemoteManagementAuthority } from '../remote-management-authority';
import { insideDir } from './delivery-files';
import type { Resolved } from './resolved-setup';
import { isManagedStartRefused, ManagedStartRefused } from './start-refused';
import { insideWithoutLinks, isWithin, trackedFiles } from './worktree-paths';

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
export async function otherSkillFolders(worktree: string, provider: OrchestratorProvider, current: string[]): Promise<OtherSkillFolders> {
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
export async function deliveredBefore(root: string): Promise<string[]> {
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
export async function projectOwnSkills(worktree: string, provider: OrchestratorProvider, skills: Resolved['skills'], previous: string[], tracked?: TrackedSkillFolders): Promise<Set<string>> {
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
async function writeManifestAtomicNoFollow(
  root: SkillsRoot, expectedManifestId: ExactFileIdentity | null, skills: string[], omitNewEmpty: boolean,
): Promise<void> {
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
  // An empty setup in a plain folder has no skill ownership to record. Keep the
  // checks above, including refusal if a manifest appeared during delivery.
  if (omitNewEmpty && !expectedManifestId && !skills.length) {
    assertRemoteManagementAuthority();
    return;
  }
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
export async function writeSkills(
  worktree: string, provider: OrchestratorProvider, skills: Resolved['skills'], backupRoot?: string,
  options: { plainFolder?: boolean } = {},
): Promise<string[]> {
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

  await writeManifestAtomicNoFollow(root, manifest.identity, current, options.plainFolder === true && skills.length === 0);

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
