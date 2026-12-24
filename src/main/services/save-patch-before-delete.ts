/**
 * "Save as patch, then delete": writes what is in an agent's worktree to one
 * patch file and proves that the file gives it all back. Nothing here deletes.
 *
 * The worktree is snapshotted the way checkpoints do it
 * (agent-runtime/checkpoints.ts), so a file's contents, mode or link are what
 * git would commit. A checkpoint may leave things out. Here the worktree is
 * about to go, so anything left out that isn't Clubhouse's own refuses the
 * save. Ignored files are never in the patch; the dialog lists them first.
 */
import { spawn } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import { createReadStream, lstatSync, type BigIntStats } from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { LEGACY_IGNORED_LIST_LIMITS as IGNORED_LIMITS, LEGACY_IGNORED_LIST_REFUSAL, type LegacyIgnoredSummary } from '../../shared/legacy-patch-export';
import { renameWithRetry, syncRecoveryDirectory, tempPrefix } from '../util/atomic-file';
import { isMissingFileError, orIfMissing } from '../util/missing-file';
import {
  GIT_TIMEOUT_MS,
  MAX_UNTRACKED_BYTES,
  SessionConfigRefusal,
  git as checkpointGit,
  gitEnv,
  inspectCheckpointTree,
  isWhollyAppManagedOnDisk,
  splitZ,
  withTempIndex,
  type GitOptions,
} from './agent-runtime/checkpoints';
import { isSessionConfigPath } from './clubhouse-session-config';
import { appLog } from './log-service';
import { isWithin } from './managed-agents/worktree-paths';
import { readOnlyRepositoryRoot } from './read-only-repository-changes';
import { gitFailureText } from './save-worktree-before-delete';

/** What the person reads for each refusal they can do something about. */
const REASONS: Record<string, string> = {
  creation_in_progress: 'Wait for agent creation to finish before exporting.',
  reviewed_delete: 'This reviewed deletion cannot use the local legacy plain-export path.',
  finished_worktree_required: 'A finished worktree is required for a recoverable plain patch.',
  not_stopped: 'Stop the original agent and any running agents in its worktree before exporting.',
  has_helpers: 'This plain patch cannot represent the agent’s helpers; handle them separately.',
  destination_inside_source: 'Choose a destination outside the registered projects, original worktree and Git metadata.',
  other_branch: 'The worktree is on a different branch from the agent’s own, so a patch can’t be saved. Switch it back to the agent’s branch first.',
  no_changes: 'There are no working-file changes to export.',
  git_failed: 'Repository evidence could not be read; export was refused.',
  ignored_list: LEGACY_IGNORED_LIST_REFUSAL,
  worktree_changed: 'The worktree changed after it was checked. Look at the changes again before deleting.',
};
const OTHER_REASON = 'The complete working-file contents could not be independently verified and saved as a plain patch.';

/** Why nothing was deleted: a code for the log and a reason for the person. */
export class SavePatchError extends Error {
  constructor(readonly code: string, readonly reason = REASONS[code] ?? OTHER_REASON) {
    super(code);
  }
}

export function savePatchRefusal(error: unknown): { code: string; message: string } {
  return error instanceof SavePatchError ? { code: error.code, message: error.reason } : { code: 'export_or_save_failed', message: OTHER_REASON };
}

function gitFailed(error: unknown): SavePatchError {
  appLog('core:agent-config', 'warn', 'Git failed while saving a patch', { meta: { error: gitFailureText(error) } });
  return new SavePatchError('git_failed');
}

/** Runs git on the objects as they are, without `refs/replace`. A failure refuses the save. */
async function git(root: string, args: string[], options: GitOptions = {}): Promise<string> {
  try {
    return await checkpointGit(root, args, { ...options, env: { ...options.env, GIT_NO_REPLACE_OBJECTS: '1' } });
  } catch (error) {
    throw gitFailed(error);
  }
}

/** The checked out commit and branch (`HEAD` when on no branch). */
export async function worktreeHead(root: string): Promise<{ commit: string; ref: string }> {
  const [commit, ref] = (await git(root, ['rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD'])).trim().split('\n');
  return { commit, ref };
}

/** The real path of the git folder that every worktree of a repository shares. */
export async function sharedGitDir(dir: string): Promise<string> {
  return fsp.realpath((await git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim());
}

/**
 * The commit the patch applies to: where the agent's branch started or, for an
 * agent from before that was recorded, where it left the main branch.
 */
export async function patchBase(root: string, branch: string | undefined, recorded: string | undefined): Promise<string> {
  const unprovable = new SavePatchError('base_unprovable');
  if (recorded) {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(recorded)) throw unprovable;
    await git(root, ['merge-base', '--is-ancestor', recorded, 'HEAD']).catch(() => { throw unprovable; });
    return recorded;
  }
  if (!branch) throw unprovable;
  const trunks = new Map((await git(root, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/main', 'refs/heads/master']))
    .split('\n').map((row) => row.split(' ') as [string, string]));
  const trunk = trunks.get('refs/heads/main') ?? trunks.get('refs/heads/master');
  if (!trunk) throw unprovable;
  const bases = (await git(root, ['merge-base', '--all', 'HEAD', trunk])).trim().split('\n');
  if (bases.length !== 1) throw unprovable;
  return bases[0];
}

/** A path as shown to the person: readable Unicode stays, but nothing that could reorder or split the text. */
const visible = (name: string) => JSON.stringify(name).slice(1, -1)
  .replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** Ignored files worth naming: those at the top, and those that look like settings or keys. */
const notable = (name: string) => !name.includes('/')
  || /^(?:\.env.*|.*\.(?:pem|key|p12|sqlite)|id_.*|.*\.local\..*|(?:config|secrets)\..*|credentials.*)$/is.test(name.slice(name.lastIndexOf('/') + 1));

export interface IgnoredFiles {
  summary: LegacyIgnoredSummary;
  /** Changes when an ignored file or folder comes, goes or (files only) is written to. */
  digest: string;
}

/** What the patch won't hold because git ignores it. A wholly ignored folder counts once and isn't read. */
export async function listIgnored(root: string): Promise<IgnoredFiles> {
  const entries = splitZ(await git(root, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']));
  if (entries.length > IGNORED_LIMITS.entries) throw new SavePatchError('ignored_list');
  const summary: LegacyIgnoredSummary = { files: 0, folders: 0, namedFiles: [], moreNamedFiles: 0, folderNames: [], moreFolders: 0, otherFiles: 0 };
  const digest = createHash('sha256');
  for (const entry of entries) {
    if (entry.endsWith('/')) {
      digest.update(`${entry}\0`);
      summary.folders++;
      if (summary.folderNames.length < IGNORED_LIMITS.folders) summary.folderNames.push(visible(entry));
      else summary.moreFolders++;
      continue;
    }
    const stat = await fsp.lstat(path.join(root, entry), { bigint: true });
    digest.update(`${entry}\0${stat.size}:${stat.mtimeNs}\0`);
    summary.files++;
    if (stat.size > BigInt(IGNORED_LIMITS.namedFileBytes) || !notable(entry)) summary.otherFiles++;
    else if (summary.namedFiles.length < IGNORED_LIMITS.namedFiles) summary.namedFiles.push(visible(entry));
    else summary.moreNamedFiles++;
  }
  return { summary, digest: digest.digest('hex') };
}

function incomplete(file: string, why: (name: string) => string): SavePatchError {
  return new SavePatchError('would_be_incomplete', why(`“${visible(file)}”`));
}
const isOwnRepository = (name: string) => `${name} is a git repository of its own, so the patch can't hold its files. Move it out of the worktree first.`;

type TreeFiles = ReadonlyMap<string, { mode: string; oid: string }>;

async function treeFiles(root: string, tree: string): Promise<TreeFiles> {
  const rows = splitZ(await git(root, ['ls-tree', '-r', '-z', '--full-tree', tree]));
  return new Map(rows.map((row) => {
    const [, mode, oid, file] = /^(\d+) \w+ ([0-9a-f]+)\t([\s\S]+)$/.exec(row)!;
    return [file, { mode, oid }];
  }));
}

/**
 * The tree of everything in the worktree that git doesn't ignore. Refuses,
 * naming the first file, when the tree lacks something that isn't Clubhouse's.
 */
export async function snapshotWorktree(root: string, base: string): Promise<string> {
  // Without a .git of its own, git would answer for a repository around the folder.
  if (await readOnlyRepositoryRoot(root) !== await fsp.realpath(root)) throw new SavePatchError('worktree_replaced');
  let snapshot;
  try {
    snapshot = await inspectCheckpointTree(root, async (taken) => taken);
  } catch (error) {
    if (error instanceof SessionConfigRefusal) {
      throw incomplete(error.file, (name) =>
        `Clubhouse can't tell its own entries in ${name} from yours, because the file or its last committed version is damaged or too large. Fix it or move it out of the worktree first.`);
    }
    throw gitFailed(error);
  }
  const { tree, skipped, repos } = snapshot;
  if (skipped.length > 0) {
    throw incomplete(skipped[0], (name) =>
      `${name} is over ${MAX_UNTRACKED_BYTES / 1024 ** 2} MB and not in git, so the patch can't hold it. Commit it or move it out of the worktree first.`);
  }
  if (repos.length > 0) throw incomplete(repos[0], isOwnRepository);

  const saved = await treeFiles(root, tree);
  for (const [file, { mode }] of saved) {
    // For a repository inside this one the tree names only a commit. A submodule that isn't checked out has nothing to lose.
    if (mode === '160000' && (await orIfMissing(fsp.readdir(path.join(root, file)), [])).length > 0) throw incomplete(file, isOwnRepository);
  }
  await assertNothingLeftOut(root, saved);
  await assertContentsHeld(root, base, tree, saved);
  return tree;
}

/** Every file git tracks or could add is in the snapshot, or isn't on disk. */
async function assertNothingLeftOut(root: string, saved: TreeFiles): Promise<void> {
  const typeOnDisk = async (file: string): Promise<'none' | 'folder' | 'file'> => {
    // git's bytes for this name weren't UTF-8, so it can't be looked up.
    if (file.includes('\ufffd')) return 'file';
    try {
      return (await fsp.lstat(path.join(root, file))).isDirectory() ? 'folder' : 'file';
    } catch (error) {
      if (isMissingFileError(error)) return 'none';
      throw error;
    }
  };
  const leftOut = (file: string) => incomplete(file, (name) => `The patch would leave out ${name}.`);

  for (const row of splitZ(await git(root, ['ls-files', '-v', '-z']))) {
    const tag = row[0], file = row.slice(2);
    // Git doesn't look at files marked skip-worktree (S) or assume-unchanged (lower case). A sparse checkout marks the files it leaves off the disk.
    if (tag !== tag.toUpperCase() || (tag === 'S' && await typeOnDisk(file) !== 'none')) {
      throw incomplete(file, (name) => `Git is set to overlook changes to ${name} (assume-unchanged or skip-worktree), so the patch could miss them. Clear that setting first.`);
    }
    if (saved.has(file)) continue;
    // A link that replaced one of its folders is in the snapshot itself, and files in a folder that replaced it are listed on their own.
    const parts = file.split('/');
    if (parts.some((_, depth) => depth > 0 && saved.has(parts.slice(0, depth).join('/')))) continue;
    if (await typeOnDisk(file) === 'file' && !await isWhollyAppManagedOnDisk(root, file)) throw leftOut(file);
  }
  for (const entry of splitZ(await git(root, ['ls-files', '--others', '--exclude-standard', '-z']))) {
    const file = entry.replace(/\/$/, '');
    if (saved.has(file) || await typeOnDisk(file) === 'none' || await isWhollyAppManagedOnDisk(root, file)) continue;
    throw leftOut(file);
  }
}

/** The filter that the `.gitattributes` on disk name for each file or, given an index, those in that index. */
async function filtersFor(root: string, files: string[], index?: { GIT_INDEX_FILE: string }): Promise<Map<string, string>> {
  const args = ['check-attr', ...(index ? ['--cached'] : []), '-z', '--stdin', 'filter'];
  const rows = (await git(root, args, { input: files.join('\0'), env: index })).split('\0');
  const filters = new Map<string, string>();
  // Three entries for each file: its name, "filter" and the filter's name.
  for (let i = 0; i + 2 < rows.length; i += 3) {
    if (rows[i + 2] !== 'unspecified' && rows[i + 2] !== 'unset') filters.set(rows[i], rows[i + 2]);
  }
  return filters;
}

/** The filters with a command that changes what git stores. Git stores a file as it is when its filter is only named. */
async function configuredFilters(root: string): Promise<Set<string>> {
  const settings = splitZ(await git(root, ['config', '--list', '-z']));
  return new Set(settings.flatMap((setting) => /^filter\.([^\n]*)\.(?:clean|process)\n./.exec(setting)?.[1] ?? []));
}

/** The git ids that a file's bytes on disk, or a Git LFS reference to them, would have, and a digest of the bytes. */
async function idsOnDisk(full: string, algorithm: 'sha1' | 'sha256'): Promise<{ blob: string; lfsReference: string; digest: string }> {
  const { size } = await fsp.lstat(full);
  const blob = createHash(algorithm).update(`blob ${size}\0`);
  const content = createHash('sha256');
  for await (const chunk of createReadStream(full)) {
    blob.update(chunk);
    content.update(chunk);
  }
  const digest = content.digest('hex');
  const reference = `version https://git-lfs.github.com/spec/v1\noid sha256:${digest}\nsize ${size}\n`;
  return { blob: blob.digest('hex'), lfsReference: createHash(algorithm).update(`blob ${reference.length}\0${reference}`).digest('hex'), digest };
}

/** A digest of what a checkout of `tree` would put on disk for `file`, after its filter. */
function checkoutDigest(root: string, tree: string, file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['cat-file', '--filters', `${tree}:${file}`], {
      cwd: root, env: gitEnv({ GIT_NO_REPLACE_OBJECTS: '1' }), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: GIT_TIMEOUT_MS,
    });
    const digest = createHash('sha256');
    child.stdout.on('data', (chunk: Buffer) => digest.update(chunk));
    child.once('error', (error) => reject(gitFailed(error)));
    // Not left to 'close': after a timeout the filter's own process may keep the output open.
    child.once('exit', (code) => { if (code !== 0) reject(gitFailed(new Error(`git cat-file ended with ${code}`))); });
    child.once('close', () => resolve(digest.digest('hex')));
  });
}

/**
 * A filter can keep a file's contents elsewhere and give git a reference (Git
 * LFS) or drop some of them (a notebook's outputs). Then git may even call a
 * file unchanged that isn't, so every file with a filter is read, changed or
 * not. A file git stores differently is fine only if the base has it already
 * and checking it out gives the bytes on disk.
 *
 * Line endings are git's to convert, so they don't count. `ident` drops only
 * the id git itself writes, and `working-tree-encoding` keeps the text or fails.
 */
async function assertContentsHeld(root: string, base: string, tree: string, saved: TreeFiles): Promise<void> {
  // Session config is stored from its text, without a filter, and lacks Clubhouse's own entries on purpose.
  const files = [...saved.keys()].filter((file) => saved.get(file)!.mode.startsWith('100') && !isSessionConfigPath(file));
  const configured = await configuredFilters(root);
  const filters = await filtersFor(root, files);
  // A filter taken out of .gitattributes may have changed a file that git still calls unchanged.
  const earlierFilters = new Map<string, string>();
  for (const commit of [base, 'HEAD']) {
    await withTempIndex(async (env) => {
      await git(root, ['read-tree', commit], { env });
      for (const [file, filter] of await filtersFor(root, files, env)) earlierFilters.set(file, filter);
    });
  }
  const inBase = new Set([...(await treeFiles(root, base)).values()].map(({ oid }) => oid));
  for (const file of files) {
    const filter = filters.get(file) ?? earlierFilters.get(file);
    if (filter === undefined) continue;
    if (file.includes('\ufffd')) throw incomplete(file, (name) => `The name of ${name} isn't UTF-8, so the patch could miss a change to it.`);
    const { oid } = saved.get(file)!;
    // A sparse checkout leaves files off the disk.
    const disk = await orIfMissing(idsOnDisk(path.join(root, file), oid.length === 64 ? 'sha256' : 'sha1'), null);
    if (!disk || disk.blob === oid) continue;
    if (!filters.has(file) || !configured.has(filter)) {
      if ((await git(root, ['hash-object', '--', file])).trim() === oid) continue;
    } else if (inBase.has(oid)) {
      // An unchanged LFS file is known by its reference, without LFS having to fetch it.
      if (disk.lfsReference === oid) continue;
      const checkedOut = await checkoutDigest(root, tree, file).catch(() => {
        throw incomplete(file, (name) => `Git's “${visible(filter)}” filter failed for ${name}, so the patch could miss a change to it. Make sure the filter works, then try again.`);
      });
      if (checkedOut === disk.digest) continue;
    }
    throw incomplete(file, (name) => `Git's “${visible(filter)}” filter changes ${name} before git stores it, so the patch would not hold the file as it is on disk. `
      + 'Save a copy elsewhere and discard the change here, or use Commit & push if what the filter stores is enough.');
  }
}

/** Writes the difference between two trees to an open file. Plumbing, so the person's diff settings don't shape it. */
function writeDiff(root: string, base: string, tree: string, fd: number): Promise<void> {
  const args = ['diff-tree', '-r', '-p', '-M', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=none', base, tree];
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd: root, env: gitEnv({ GIT_NO_REPLACE_OBJECTS: '1' }), stdio: ['ignore', fd, 'ignore'], windowsHide: true });
    child.once('error', (error) => reject(gitFailed(error)));
    child.once('close', (code) => (code === 0 ? resolve() : reject(gitFailed(new Error(`git diff-tree ended with ${code}`)))));
  });
}

/** The tree that applying `patch` to `base` gives. */
function treeFromPatch(root: string, base: string, patch: string): Promise<string> {
  return withTempIndex(async (env) => {
    await git(root, ['read-tree', base], { env });
    // The person's apply settings must not repair or overlook whitespace.
    await git(root, ['apply', '--cached', '--whitespace=nowarn', '--no-ignore-whitespace', patch], { env });
    return (await git(root, ['write-tree'], { env })).trim();
  });
}

const stamp = (stat: BigIntStats) => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;

/**
 * Writes the patch from `base` to `tree`, flushes it and checks that applying
 * it to `base` gives `tree` again. Only then does it take the chosen name, so
 * a failure leaves what was there. `outside` are folders it must not be in,
 * besides the worktree and its git folders. Returns a check that the file is
 * still the proven one.
 */
export async function writeProvenPatch(root: string, base: string, tree: string, destination: string, outside: readonly string[]): Promise<() => void> {
  if ((await git(root, ['rev-parse', '--verify', `${base}^{tree}`])).trim() === tree) throw new SavePatchError('no_changes');
  if (!path.isAbsolute(destination) || destination.includes('\0')) throw new SavePatchError('destination_unsupported');
  const parent = await fsp.realpath(path.dirname(destination));
  const file = path.join(parent, path.basename(destination));
  const gitDirs = (await git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--absolute-git-dir'])).trim().split('\n');
  for (const dir of [root, ...outside, ...gitDirs]) {
    if (isWithin(await orIfMissing(fsp.realpath(dir), path.resolve(dir)), file)) throw new SavePatchError('destination_inside_source');
  }
  const replaced = await orIfMissing(fsp.lstat(file), null);
  if (replaced && !replaced.isFile()) throw new SavePatchError('destination_unsupported');

  const staged = `${tempPrefix(file)}${randomUUID()}`;
  let written: string;
  try {
    const handle = await fsp.open(staged, 'ax+', 0o600);
    try {
      await handle.writeFile(`# Clubhouse patch: apply to ${base}\n# Scope: working-file contents are preserved; commit history and staging are not preserved\n`);
      await writeDiff(root, base, tree, handle.fd);
      await handle.sync();
    } finally {
      await handle.close();
    }
    // Before the proof, so that a change after it is noticed. Not from the open handle: Windows may set the time again on closing it.
    written = stamp(await fsp.lstat(staged, { bigint: true }));
    if (await treeFromPatch(root, base, staged) !== tree) throw new SavePatchError('proof_failed');
    await renameWithRetry(staged, file);
  } finally {
    await fsp.rm(staged, { force: true });
  }
  syncRecoveryDirectory(parent);
  const assertSaved = () => {
    if (stamp(lstatSync(file, { bigint: true })) !== written) throw new SavePatchError('patch_changed');
  };
  assertSaved();
  return assertSaved;
}
