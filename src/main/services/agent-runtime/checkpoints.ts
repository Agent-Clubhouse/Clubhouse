/**
 * Clubhouse-owned git checkpoints (docs/structured-chat-research.md, "Changes
 * panel"). A checkpoint is a commit of the whole working tree, including
 * untracked files that aren't ignored, stored under a hidden ref
 * `refs/clubhouse/checkpoints/...`. It is built with a temporary index file
 * seeded from a copy of the user's index, so the user's index, HEAD, branch
 * and working tree are never touched. Untracked files over
 * MAX_UNTRACKED_BYTES are left out and noted in the commit message.
 *
 * Every function takes the repository root (`git rev-parse --show-toplevel`),
 * because git reports paths relative to it.
 *
 * Revert works the same for every provider: restore the files a turn changed
 * to their state at turn start. It first snapshots the current tree as a
 * backup, refuses files that changed again since the turn ended (unless
 * forced) and never touches a path whose current contents the backup can't
 * hold (large or ignored files, directories, anything behind a non-directory).
 * Files are written by `git checkout-index` from a temporary index, so
 * symlinks, file modes, LFS and other filters and line endings come back the
 * way git would check them out. If writing fails, the backup is restored.
 * Line endings follow checkout rules, not the bytes that were on disk: with
 * core.autocrlf=true a file stored with LF comes back with CRLF.
 *
 * A nested repository with no commits yet (an agent ran `git init` in a
 * subfolder) can't be added to a tree; it's left out and noted like a large
 * file instead of failing the whole checkpoint.
 *
 * The refs are ordinary refs: `git push --mirror` pushes refs/clubhouse/*
 * along with everything else. Plain `git push` and `git push --all` don't.
 */

import { execFile } from 'child_process';
import type { Stats } from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import type { ChangeStatus, ChangedFile, RevertResult } from '../../../shared/chat-checkpoints';
import { errorText } from '../../../shared/error-text';
import { keyedSerialQueue } from '../../util/serial-queue';
import { logFailure } from '../log-failure';
import { projectGitEnv } from '../project-git-env';
import { cleanInheritedEnv, cleanSpawnEnv } from '../../util/shell';
import {
  MAX_SESSION_CONFIG_BYTES,
  SESSION_CONFIG_EXCLUDE_SPECS,
  SESSION_CONFIG_LIST_SPECS,
  canonicalJsonText,
  isEmptySessionConfigSkeleton,
  isSessionConfigPath,
  sanitizeSessionConfig,
} from '../clubhouse-session-config';
export type { ChangeStatus, ChangedFile, RevertResult };

export const CHECKPOINT_REF_PREFIX = 'refs/clubhouse/checkpoints';
export const PENDING_REF_PREFIX = 'refs/clubhouse/pending';
/** Untracked files larger than this aren't checkpointed, so a revert never touches them. */
export const MAX_UNTRACKED_BYTES = 10 * 1024 * 1024;
/** Upper bound for one git command, so a hung process can't block a repository's queue forever. */
export const GIT_TIMEOUT_MS = 120_000;
/** Before any file's last change, and not 0, which git takes for "unknown". */
const LONG_AGO = new Date(1000);
const SKIPPED_PREFIX = 'Skipped-large: ';
const SKIPPED_REPO_PREFIX = 'Skipped-repo: ';

/** Identity for checkpoint commits, so they work without user git config. */
const COMMIT_ENV = {
  GIT_AUTHOR_NAME: 'Clubhouse',
  GIT_AUTHOR_EMAIL: 'checkpoints@clubhouse.invalid',
  GIT_COMMITTER_NAME: 'Clubhouse',
  GIT_COMMITTER_EMAIL: 'checkpoints@clubhouse.invalid',
};
/** Paths passed to these commands are file names, never patterns. */
const LITERAL = { GIT_LITERAL_PATHSPECS: '1' };
const MISSING_GIT_PATH_RE = /unknown revision|bad revision 'HEAD'|Needed a single revision|exists on disk, but not in|does not exist in|Not a valid object name HEAD/i;

type SanitizedIndexOp =
  | { kind: 'remove'; path: string }
  | { kind: 'replace-oid'; path: string; mode: string; oid: string }
  | { kind: 'replace-text'; path: string; mode: string; content: string };

/** The environment git runs in here, with `extra` on top. */
export function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = cleanInheritedEnv(projectGitEnv());
  // English messages: some failures are recognised by their text.
  return cleanSpawnEnv({ ...env, ...extra, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' });
}

function gitBuffer(cwd: string, args: string[], opts: GitOptions = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile('git', args, {
      cwd,
      env: gitEnv(opts.env),
      maxBuffer: 64 * 1024 * 1024,
      encoding: 'buffer',
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
    }, (err, stdout, stderr) => {
      if (err) reject(new Error(`git ${args[0]} failed: ${(stderr.toString('utf8') || err.message).trim()}`));
      else resolve(stdout);
    });
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}

/** Session config that can't be told apart into Clubhouse's part and the user's. */
export class SessionConfigRefusal extends Error {
  constructor(readonly file: string, reason: string) {
    super(`Refusing session config ${file}: ${reason}`);
  }
}

function decodeStrictUtf8(raw: Buffer, rel: string): string {
  if (raw.byteLength > MAX_SESSION_CONFIG_BYTES) {
    throw new SessionConfigRefusal(rel, 'exceeds size limit');
  }
  if (raw.includes(0)) {
    throw new SessionConfigRefusal(rel, 'binary content');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    throw new SessionConfigRefusal(rel, 'invalid UTF-8');
  }
}

async function headFileEntry(root: string, rel: string): Promise<{ mode: string; oid: string; text: string } | null> {
  let raw: string;
  try {
    raw = await git(root, ['ls-tree', '-z', '-l', 'HEAD', '--', rel], { env: LITERAL });
  } catch (err) {
    const message = errorText(err);
    if (MISSING_GIT_PATH_RE.test(message)) return null;
    throw err;
  }
  const entry = splitZ(raw)[0];
  if (!entry) return null;
  const match = /^(100644|100755) blob ([0-9a-f]{40,64})\s+(\d+)\t([\s\S]+)$/.exec(entry);
  if (!match) return null;
  if (Number(match[3]) > MAX_SESSION_CONFIG_BYTES) {
    throw new SessionConfigRefusal(rel, 'HEAD blob exceeds size limit');
  }
  const blob = await gitBuffer(root, ['cat-file', 'blob', match[2]]);
  const text = decodeStrictUtf8(blob, rel);
  return { mode: match[1], oid: match[2], text };
}

async function reconcileOmitWithHead(root: string, rel: string): Promise<SanitizedIndexOp> {
  const head = await headFileEntry(root, rel);
  if (!head) return { kind: 'remove', path: rel };
  const headFiltered = sanitizeSessionConfig(rel, head.text);
  if (headFiltered.kind === 'refuse') {
    throw new SessionConfigRefusal(rel, `HEAD ${headFiltered.reason}`);
  }
  if (headFiltered.kind === 'unchanged' && isEmptySessionConfigSkeleton(rel, head.text)) {
    return { kind: 'replace-oid', path: rel, mode: head.mode, oid: head.oid };
  }
  return { kind: 'remove', path: rel };
}

async function stageSessionConfigPaths(root: string, env: Record<string, string>): Promise<void> {
  const candidates = [...new Set(splitZ(await git(root, [
    'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...SESSION_CONFIG_LIST_SPECS,
  ], { env })))];
  const ops: SanitizedIndexOp[] = [];

  for (const rel of candidates) {
    if (!isSessionConfigPath(rel)) continue;
    const full = path.join(root, rel);
    const st = await lstatOrNull(full);
    if (!st) {
      ops.push({ kind: 'remove', path: rel });
      continue;
    }
    if (st.isSymbolicLink()) {
      const target = await fsp.readlink(full, 'utf-8');
      ops.push({ kind: 'replace-text', path: rel, mode: '120000', content: target });
      continue;
    }
    if (!st.isFile()) continue;
    if (st.size > MAX_SESSION_CONFIG_BYTES) {
      throw new SessionConfigRefusal(rel, 'exceeds session config size limit');
    }
    const raw = await fsp.readFile(full);
    const decoded = decodeStrictUtf8(raw, rel);
    const filtered = sanitizeSessionConfig(rel, decoded);
    if (filtered.kind === 'refuse') {
      throw new SessionConfigRefusal(rel, filtered.reason);
    }
    if (filtered.kind === 'omit') {
      ops.push(await reconcileOmitWithHead(root, rel));
      continue;
    }

    const head = await headFileEntry(root, rel);
    const mode = process.platform === 'win32'
      ? (head?.mode ?? '100644')
      : (st.mode & 0o111 ? '100755' : '100644');

    if (filtered.kind === 'unchanged') {
      if (head && head.text === decoded && head.mode === mode) {
        ops.push({ kind: 'replace-oid', path: rel, mode: head.mode, oid: head.oid });
      } else {
        ops.push({ kind: 'replace-text', path: rel, mode, content: decoded });
      }
      continue;
    }

    if (head && sanitizeSessionConfig(rel, head.text).kind === 'unchanged') {
      const headCanon = canonicalJsonText(head.text);
      const nextCanon = canonicalJsonText(filtered.content);
      if (head.text === filtered.content || (headCanon !== null && headCanon === nextCanon)) {
        ops.push({ kind: 'replace-oid', path: rel, mode: head.mode, oid: head.oid });
        continue;
      }
    }
    ops.push({ kind: 'replace-text', path: rel, mode, content: filtered.content });
  }

  await applySanitizedIndexOps(root, env, ops);
}

async function applySanitizedIndexOps(root: string, env: Record<string, string>, ops: SanitizedIndexOp[]): Promise<void> {
  for (const op of ops) {
    if (op.kind === 'remove') {
      await git(root, ['update-index', '--force-remove', '--', op.path], { env: { ...env, ...LITERAL } });
    } else if (op.kind === 'replace-oid') {
      await git(root, ['update-index', '--add', '--cacheinfo', `${op.mode},${op.oid},${op.path}`], { env });
    } else {
      const oid = (await git(root, ['hash-object', '-w', '--stdin'], { input: op.content })).trim();
      await git(root, ['update-index', '--add', '--cacheinfo', `${op.mode},${oid},${op.path}`], { env });
    }
  }
}

/**
 * Return a tree without Clubhouse-generated session config entries for any
 * historical checkpoint commit or tree. Fails closed on malformed/over-bound
 * session config, and preserves tracked empty skeletons in HEAD.
 */
async function sanitizeTree(root: string, commitOrTree: string): Promise<string> {
  const entries = splitZ(await git(root, ['ls-tree', '-r', '-z', '-l', '--full-tree', commitOrTree]));
  const ops: SanitizedIndexOp[] = [];
  for (const entry of entries) {
    const match = /^(100644|100755) blob ([0-9a-f]{40,64})\s+(\d+)\t([\s\S]+)$/.exec(entry);
    if (!match || !isSessionConfigPath(match[4])) continue;
    const rel = match[4];
    if (Number(match[3]) > MAX_SESSION_CONFIG_BYTES) {
      throw new SessionConfigRefusal(rel, 'exceeds size limit');
    }
    const raw = await gitBuffer(root, ['cat-file', 'blob', match[2]]);
    const decoded = decodeStrictUtf8(raw, rel);
    const filtered = sanitizeSessionConfig(rel, decoded);
    if (filtered.kind === 'refuse') {
      throw new SessionConfigRefusal(rel, filtered.reason);
    }
    if (filtered.kind === 'unchanged') continue;
    if (filtered.kind === 'omit') ops.push(await reconcileOmitWithHead(root, rel));
    else ops.push({ kind: 'replace-text', path: rel, mode: match[1], content: filtered.content });
  }
  if (!ops.length) return commitOrTree;

  return withTempIndex(async (env) => {
    await git(root, ['read-tree', commitOrTree], { env });
    await applySanitizedIndexOps(root, env, ops);
    return (await git(root, ['write-tree'], { env })).trim();
  });
}

/** Whether the file on disk is session config with nothing of the user's in it, which a snapshot leaves out. */
export async function isWhollyAppManagedOnDisk(root: string, rel: string): Promise<boolean> {
  if (!isSessionConfigPath(rel)) return false;
  const full = path.join(root, rel);
  const st = await lstatOrNull(full);
  if (!st || !st.isFile() || st.size > MAX_SESSION_CONFIG_BYTES) return false;
  try {
    const raw = await fsp.readFile(full);
    const decoded = decodeStrictUtf8(raw, rel);
    return sanitizeSessionConfig(rel, decoded).kind === 'omit';
  } catch {
    // telemetry-exempt: an unreadable or undecodable file is treated as not session config (expected probe fallback)
    return false;
  }
}

export interface GitOptions {
  env?: Record<string, string>;
  /** Written to stdin. */
  input?: string;
}

export async function git(cwd: string, args: string[], opts?: GitOptions): Promise<string> {
  return (await gitBuffer(cwd, args, opts)).toString('utf-8');
}

/** The entries of git's `-z` output. */
export function splitZ(raw: string): string[] {
  return raw.split('\0').filter(Boolean);
}

/** Run `work` against a temporary index of its own, so the user's is never touched. */
export async function withTempIndex<T>(work: (env: { GIT_INDEX_FILE: string }) => Promise<T>): Promise<T> {
  const indexFile = path.join(os.tmpdir(), `clubhouse-checkpoint-${randomUUID()}.index`);
  try {
    return await work({ GIT_INDEX_FILE: indexFile });
  } finally {
    await fsp.rm(indexFile, { force: true });
  }
}

/** Serialize git work per repository so checkpoints and reverts never interleave. */
const inRepo = keyedSerialQueue();

/** Top of the work tree containing `cwd`, or undefined outside one. */
export async function repoRoot(cwd: string): Promise<string | undefined> {
  try {
    return (await git(cwd, ['rev-parse', '--show-toplevel'])).trim() || undefined;
  } catch {
    // telemetry-exempt: git failing here means cwd is outside a work tree, which is the documented undefined result
    return undefined;
  }
}

export type CheckpointPhase = 'start' | 'end' | 'shared' | 'pre-revert' | 'post-revert';
const PHASE_ORDER: Record<CheckpointPhase, number> = { start: 0, end: 1, shared: 2, 'pre-revert': 3, 'post-revert': 4 };

function refSegment(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]/g, '_');
}

/** Ref names may not contain spaces, colons, etc.; Clubhouse ids are already safe but sanitize anyway. */
export function checkpointRef(agentId: string, sessionId: string, turnId: string, phase: CheckpointPhase): string {
  return `${CHECKPOINT_REF_PREFIX}/${refSegment(agentId)}/${refSegment(sessionId)}/${refSegment(turnId)}/${phase}`;
}

/** Holds the snapshot taken just before a prompt until the turn's id is known. */
export function pendingRef(agentId: string): string {
  return `${PENDING_REF_PREFIX}/${refSegment(agentId)}`;
}

async function lstatOrNull(file: string): Promise<Stats | null> {
  try {
    return await fsp.lstat(file);
  } catch {
    // telemetry-exempt: a missing or unreadable path is the documented null result
    return null;
  }
}

/** Seed a temporary index from a copy of the user's, so `add -A` only rehashes what changed or, with `rereadAll`, every tracked file. */
async function seedIndex(root: string, indexFile: string, rereadAll: boolean): Promise<void> {
  try {
    const userIndex = path.resolve(root, (await git(root, ['rev-parse', '--git-path', 'index'])).trim());
    const st = await fsp.stat(userIndex);
    await fsp.copyFile(userIndex, indexFile);
    // Keep the index's mtime: git re-hashes entries modified at or after it
    // ("racily clean"), and a fresh mtime would hide same-size edits made in
    // the same second as the user's last index write. A time before every
    // entry makes git re-hash them all.
    await fsp.utimes(indexFile, st.atime, rereadAll ? LONG_AGO : st.mtime);
    return;
  } catch (err) {
    // telemetry-exempt: no index yet (or an unusable one); fall back to HEAD
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      logFailure('core:checkpoints', 'Could not copy repository index; falling back to HEAD', err);
    }
  }
  await seedFromHead(root, indexFile);
}

async function seedFromHead(root: string, indexFile: string): Promise<void> {
  await fsp.rm(indexFile, { force: true });
  try {
    await git(root, ['read-tree', 'HEAD'], { env: { GIT_INDEX_FILE: indexFile } });
  } catch {
    // telemetry-exempt: unborn branch; start from an empty index
  }
}

/** Untracked, non-ignored files over the size cap (excluding session config paths, which enforce their own bound). */
async function largeUntracked(root: string, env: Record<string, string>): Promise<string[]> {
  const files = splitZ(await git(root, ['ls-files', '-z', '--others', '--exclude-standard'], { env }))
    .filter((f) => !isSessionConfigPath(f));
  const large: string[] = [];
  for (let i = 0; i < files.length; i += 64) {
    const batch = files.slice(i, i + 64);
    const stats = await Promise.all(batch.map((f) => lstatOrNull(path.join(root, f))));
    stats.forEach((st, j) => { if (st?.isFile() && st.size > MAX_UNTRACKED_BYTES) large.push(batch[j]); });
  }
  return large;
}

async function addOnce(root: string, env: Record<string, string>, excluded: string[], rereadAll: boolean): Promise<void> {
  const specs = [
    '.',
    ...SESSION_CONFIG_EXCLUDE_SPECS,
    ...excluded.map((p) => `:(exclude,literal)${p}`),
  ];
  // Git's file watcher would vouch for files without a look at them.
  const config = rereadAll ? ['-c', 'core.fsmonitor=false'] : [];
  await git(root, [...config, 'add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], { env, input: specs.join('\0') });
}

/** Nested repositories `git add` refused because they have no commit yet. */
function reposWithoutCommits(message: string): string[] {
  return [...message.matchAll(/'([^']+)' does not have a commit checked out/g)].map((m) => m[1].replace(/\/+$/, ''));
}

/** `git add -A`, leaving out large files, filtered session configs and any nested repository with no commits. Returns those repositories. */
async function addAll(root: string, env: Record<string, string>, excludedBase: string[], rereadAll: boolean): Promise<string[]> {
  const repos: string[] = [];
  for (;;) {
    try {
      await addOnce(root, env, [...excludedBase, ...repos], rereadAll);
      return repos;
    } catch (err) {
      const found = reposWithoutCommits(errorText(err)).filter((p) => !repos.includes(p));
      if (!found.length) throw err;
      repos.push(...found);
    }
  }
}

export interface CheckpointTreeWitness {
  tree: string;
  /** Untracked files over the size cap. */
  skipped: string[];
  /** Nested repositories with no commits. */
  repos: string[];
}

/** Tree of the current working tree (tracked + untracked, minus ignored, large untracked files and app-managed session config). */
function snapshotTree(root: string, rereadAll = false): Promise<CheckpointTreeWitness> {
  return withTempIndex(async (env) => {
    const add = async () => {
      const skipped = await largeUntracked(root, env);
      return { skipped, repos: await addAll(root, env, skipped, rereadAll) };
    };
    await seedIndex(root, env.GIT_INDEX_FILE, rereadAll);
    let left: Awaited<ReturnType<typeof add>>;
    try {
      left = await add();
    } catch {
      // telemetry-exempt: a copied index git can't use here (unusual extensions); start over from HEAD, and a second failure throws
      await seedFromHead(root, env.GIT_INDEX_FILE);
      left = await add();
    }
    await stageSessionConfigPaths(root, env);
    return { tree: (await git(root, ['write-tree'], { env })).trim(), ...left };
  });
}

/**
 * The tree a checkpoint would have now, with every tracked file read again.
 * Git may call a file unchanged although what it stored for it is not what it
 * would store today, for example after a filter was taken out of use.
 */
export function rereadTree(root: string): Promise<CheckpointTreeWitness> {
  return inRepo(root, () => snapshotTree(root, true));
}

/** Inspect a tree and associated refs in the same queue used by restore operations. */
export function inspectCheckpointTree<T>(root: string, inspect: (tree: CheckpointTreeWitness, changeBound: (from: string, to: string) => Promise<{ filesCount: number; resultBytesBound: number; maxPathLength: number }>) => Promise<T>): Promise<T> {
  return inRepo(root, async () => inspect(await snapshotTree(root), async (from, to) => {
    const cleanFrom = await sanitizeTree(root, from);
    const cleanTo = await sanitizeTree(root, to);
    const paths = [...new Set(await changedPaths(root, cleanFrom, cleanTo))];
    // RevertResult partitions these unique paths among three arrays. Include their
    // JSON escaping and UTF-8 bytes, plus keys, brackets and optional undoable.
    return { filesCount: paths.length, resultBytesBound: Buffer.byteLength(JSON.stringify(paths), 'utf8') + 128, maxPathLength: paths.reduce((longest, file) => Math.max(longest, file.length), 0) };
  }));
}

async function commitSnapshot(root: string, message: string, { tree, skipped, repos }: CheckpointTreeWitness): Promise<string> {
  let parentArgs: string[] = [];
  try {
    parentArgs = ['-p', (await git(root, ['rev-parse', '--verify', 'HEAD'])).trim()];
  } catch {
    // telemetry-exempt: no HEAD yet; the snapshot has no parent
  }
  const notes = [
    ...skipped.map((p) => SKIPPED_PREFIX + JSON.stringify(p)),
    ...repos.map((p) => SKIPPED_REPO_PREFIX + JSON.stringify(p)),
  ];
  const body = notes.length ? `\n\n${notes.join('\n')}\n` : '\n';
  return (await git(root, ['commit-tree', tree, ...parentArgs, '-F', '-'], { env: COMMIT_ENV, input: message + body })).trim();
}

/** Create a checkpoint commit of the working tree and point `ref` at it. Returns the commit sha. */
export function createCheckpoint(root: string, ref: string, message: string): Promise<string> {
  return inRepo(root, async () => {
    const commit = await commitSnapshot(root, message, await snapshotTree(root));
    await git(root, ['update-ref', ref, commit]);
    return commit;
  });
}

/** Point `ref` at an existing checkpoint commit. */
export function pointRef(root: string, ref: string, commit: string): Promise<void> {
  return inRepo(root, async () => { await git(root, ['update-ref', ref, commit]); });
}

export function deleteRef(root: string, ref: string): Promise<void> {
  return inRepo(root, async () => {
    try {
      await git(root, ['update-ref', '-d', ref]);
    } catch {
      // telemetry-exempt: ref already gone; deleting is idempotent
    }
  });
}

/** What a checkpoint left out: large untracked files and nested repositories with no commits. */
export async function readSkipped(root: string, commit: string): Promise<{ large: string[]; repos: string[] }> {
  const body = await git(root, ['show', '-s', '--format=%B', commit]);
  const out = { large: [] as string[], repos: [] as string[] };
  for (const line of body.split('\n')) {
    const list = line.startsWith(SKIPPED_PREFIX) ? out.large : line.startsWith(SKIPPED_REPO_PREFIX) ? out.repos : null;
    if (!list) continue;
    try {
      list.push(JSON.parse(line.slice(line.indexOf(': ') + 2)) as string);
    } catch {
      // telemetry-exempt: a commit-note line that isn't ours; ignore it
    }
  }
  return out;
}

/** Parse `git diff --numstat -z -M` output, which lists renames as "a\tb\t\0old\0new\0". */
function parseNumstat(raw: string, nameStatus: Map<string, ChangeStatus>): ChangedFile[] {
  const out: ChangedFile[] = [];
  const parts = raw.split('\0');
  let i = 0;
  while (i < parts.length) {
    const head = parts[i];
    if (!head) { i++; continue; }
    const [add, del, maybePath] = head.split('\t');
    const binary = add === '-' && del === '-';
    let filePath = maybePath;
    let oldPath: string | undefined;
    if (maybePath === '') {
      oldPath = parts[i + 1];
      filePath = parts[i + 2];
      i += 3;
    } else {
      i += 1;
    }
    out.push({
      path: filePath,
      ...(oldPath ? { oldPath } : {}),
      status: oldPath ? 'renamed' : nameStatus.get(filePath) ?? 'modified',
      additions: binary ? 0 : Number(add),
      deletions: binary ? 0 : Number(del),
      binary,
    });
  }
  return out;
}

function parseNameStatus(raw: string): Map<string, ChangeStatus> {
  const map = new Map<string, ChangeStatus>();
  const parts = raw.split('\0');
  for (let i = 0; i < parts.length;) {
    const code = parts[i];
    if (!code) { i++; continue; }
    if (code.startsWith('R') || code.startsWith('C')) {
      map.set(parts[i + 2], 'renamed');
      i += 3;
    } else {
      map.set(parts[i + 1], code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified');
      i += 2;
    }
  }
  return map;
}

/** Plain, machine-readable diff output whatever the user's diff config says. */
const DIFF_FLAGS = ['--no-ext-diff', '--no-textconv', '--no-color'];

/** Files changed between two checkpoints (or a checkpoint and the current working tree when `to` is omitted). */
export function diffFiles(root: string, from: string, to?: string): Promise<ChangedFile[]> {
  return inRepo(root, async () => {
    const cleanFrom = await sanitizeTree(root, from);
    const target = to ? await sanitizeTree(root, to) : (await snapshotTree(root)).tree;
    const [numstat, nameStatus] = await Promise.all([
      git(root, ['diff', ...DIFF_FLAGS, '--numstat', '-z', '-M', cleanFrom, target]),
      git(root, ['diff', ...DIFF_FLAGS, '--name-status', '-z', '-M', cleanFrom, target]),
    ]);
    return parseNumstat(numstat, parseNameStatus(nameStatus));
  });
}

/** Unified diff for one file between two checkpoints (or vs the working tree). */
export function diffPatch(root: string, from: string, to: string | undefined, filePath: string): Promise<string> {
  return inRepo(root, async () => {
    const cleanFrom = await sanitizeTree(root, from);
    const target = to ? await sanitizeTree(root, to) : (await snapshotTree(root)).tree;
    return git(root, ['diff', ...DIFF_FLAGS, '--src-prefix=a/', '--dst-prefix=b/', '-M', cleanFrom, target, '--', filePath], { env: LITERAL });
  });
}

/** Paths that differ between two commits, renames split into delete + add. */
async function changedPaths(root: string, from: string, to: string): Promise<string[]> {
  return [...new Set(splitZ(await git(root, ['diff', ...DIFF_FLAGS, '--name-only', '-z', '--no-renames', from, to])))];
}

/** Which of `paths` are files (or links) in `commit`. */
async function presentIn(root: string, commit: string, paths: string[]): Promise<Set<string>> {
  const present = new Set<string>();
  for (let i = 0; i < paths.length; i += 200) {
    const chunk = paths.slice(i, i + 200);
    const raw = await git(root, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', commit, '--', ...chunk], { env: LITERAL });
    for (const p of splitZ(raw)) present.add(p);
  }
  return present;
}

async function sameTree(root: string, a: string, b: string): Promise<boolean> {
  try {
    const [ta, tb] = await Promise.all([
      git(root, ['rev-parse', '--verify', '--quiet', `${a}^{tree}`]),
      git(root, ['rev-parse', '--verify', '--quiet', `${b}^{tree}`]),
    ]);
    return ta.trim() !== '' && ta.trim() === tb.trim();
  } catch {
    // telemetry-exempt: a missing tree is the documented not-the-same result
    return false;
  }
}

/**
 * Whether restoring `filePath` could destroy something the backup doesn't
 * hold: 'unsafe' for a leading component that isn't a real directory (git
 * would replace it, and deleting through it would follow a link) or a file
 * the backup left out (ignored or too large); 'dir' for a directory at the
 * path, which is only safe if the revert itself empties it.
 */
async function protection(root: string, filePath: string, inBackup: boolean): Promise<'ok' | 'dir' | 'unsafe'> {
  const parts = filePath.split('/');
  let dir = root;
  for (const part of parts.slice(0, -1)) {
    dir = path.join(dir, part);
    const st = await lstatOrNull(dir);
    if (!st) return 'ok';
    if (!st.isDirectory()) return 'unsafe';
  }
  const st = await lstatOrNull(path.join(root, filePath));
  if (!st) return 'ok';
  if (st.isDirectory()) return 'dir';
  if (inBackup) return 'ok';
  return (await isWhollyAppManagedOnDisk(root, filePath)) ? 'ok' : 'unsafe';
}

/** Everything under `dir` (relative to root), not following links; undefined past `limit` entries. */
async function filesUnder(root: string, dir: string, limit = 1000): Promise<string[] | undefined> {
  const out: string[] = [];
  const queue = [dir];
  while (queue.length) {
    const current = queue.shift() as string;
    for (const entry of await fsp.readdir(path.join(root, current), { withFileTypes: true })) {
      const rel = `${current}/${entry.name}`;
      if (entry.isDirectory()) queue.push(rel);
      else out.push(rel);
      if (out.length + queue.length > limit) return undefined;
    }
  }
  return out;
}

/** True when `filePath`, a parent of it or something under it is in `changed`. */
function overlaps(filePath: string, changed: Set<string>, changedDirs: Set<string>): boolean {
  if (changed.has(filePath) || changedDirs.has(filePath)) return true;
  for (let i = filePath.indexOf('/'); i !== -1; i = filePath.indexOf('/', i + 1)) {
    if (changed.has(filePath.slice(0, i))) return true;
  }
  return false;
}

function parentDirs(paths: Iterable<string>): Set<string> {
  const dirs = new Set<string>();
  for (const p of paths) {
    for (let i = p.indexOf('/'); i !== -1; i = p.indexOf('/', i + 1)) dirs.add(p.slice(0, i));
  }
  return dirs;
}

/** Delete one file or link, never following a link in its leading path, then prune emptied directories. */
async function removePath(root: string, filePath: string, beforeEffect: () => Promise<() => void>): Promise<void> {
  if ((await protection(root, filePath, true)) !== 'ok') throw new Error(`Refusing to delete ${filePath}: its path changed`);
  (await beforeEffect())();
  await fsp.rm(path.join(root, filePath), { force: true });
  let dir = path.dirname(filePath);
  while (dir && dir !== '.') {
    (await beforeEffect())();
    try {
      await fsp.rmdir(path.join(root, dir));
    } catch (err) {
      // telemetry-exempt: directory not empty (or gone) ends the upward prune; expected stop condition
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') {
        logFailure('core:checkpoints', 'Could not prune empty directory', err);
      }
      break;
    }
    dir = path.dirname(dir);
  }
}

/** Make `paths` in the working tree match `commit`: check out the ones it has, delete the rest. */
async function restorePaths(root: string, commit: string, paths: string[], present: Set<string>, beforeEffect: () => Promise<() => void>): Promise<void> {
  for (const p of paths) if (!present.has(p)) await removePath(root, p, beforeEffect);
  const write = paths.filter((p) => present.has(p));
  if (!write.length) return;
  await withTempIndex(async (env) => {
    await git(root, ['read-tree', commit], { env });
    (await beforeEffect())();
    await git(root, ['checkout-index', '-f', '-z', '--stdin'], { env, input: write.join('\0') });
  });
}

export interface RevertOptions {
  /** Revalidated inside the repository queue against the actual backup tree. */
  beforeApply?: (tree: CheckpointTreeWitness) => Promise<void>;
  /** Authority and quiet-worktree admission immediately before the first effect only. */
  beforeWrite?: () => Promise<void>;
  fence?: () => void;
  onEffect?: () => void;
  /** Successful undo cleanup, serialized with its restore. */
  deleteRefsOnSuccess?: string[];

  /** Also overwrite files that changed after `end`; the backup still holds them. */
  force?: boolean;
  /**
   * Refs to point at the backup taken before the revert and the tree after it,
   * so it can be undone. A later revert that starts from the previous one's
   * `after` keeps the original `before`, so one undo covers both.
   */
  backupRefs?: { before: string; after: string };
}

export interface RevertOutcome extends RevertResult {
  /** Backup of the working tree just before the revert. */
  before?: string;
  /** Working tree just after it. */
  after?: string;
}

/**
 * Restore the files changed between `start` and `end` to their `start` state.
 * Undoing a revert is the same operation with `start` = its backup and
 * `end` = the tree after it.
 */
export function revertChanges(root: string, start: string, end: string, opts: RevertOptions = {}): Promise<RevertOutcome> {
  return inRepo(root, async (): Promise<RevertOutcome> => {
    let admitted = false;
    const beforeEffect = async () => {
      if (!admitted) await opts.beforeWrite?.();
      return () => {
        if (!admitted) { opts.fence?.(); admitted = true; }
        opts.onEffect?.();
      };
    };
    // Once admitted, finish the operation or restore its backup, even if its
    // admission expires or authority changes while filesystem writes are running.
    const rollbackEffect = async () => () => { opts.onEffect?.(); };
    const cleanStart = await sanitizeTree(root, start);
    const cleanEnd = await sanitizeTree(root, end);
    const paths = await changedPaths(root, cleanStart, cleanEnd);
    if (!paths.length && !opts.beforeApply && !opts.deleteRefsOnSuccess?.length) return { reverted: [], conflicts: [], skipped: [] };

    // Compare the actual backup witness under the queue, even for an empty operation.
    // A local empty diff with beforeApply therefore creates an unreferenced
    // snapshot object so the queued quiet check sees the same admission point.
    // Object writes and the private temporary index do not mutate refs or user files.
    const snapshot = await snapshotTree(root);
    const before = await commitSnapshot(root, 'Clubhouse checkpoint: before revert', snapshot);
    await opts.beforeApply?.(snapshot);
    if (!paths.length && !opts.deleteRefsOnSuccess?.length) return { reverted: [], conflicts: [], skipped: [] };
    const changedSince = new Set(await changedPaths(root, cleanEnd, before));
    const changedSinceDirs = parentDirs(changedSince);
    const [inBefore, inStart] = await Promise.all([presentIn(root, before, paths), presentIn(root, cleanStart, paths)]);
    const apply: string[] = [];
    const conflicts: string[] = [];
    const skipped: string[] = [];
    const dirs: string[] = [];
    for (const p of paths) {
      const state = await protection(root, p, inBefore.has(p));
      if (state === 'unsafe') { skipped.push(p); continue; }
      if (overlaps(p, changedSince, changedSinceDirs) && !opts.force) { conflicts.push(p); continue; }
      if (state === 'dir') dirs.push(p);
      else apply.push(p);
    }
    // A directory where a file goes back is fine when the revert deletes everything in it.
    const deleted = new Set(apply.filter((p) => !inStart.has(p)));
    for (const dir of dirs) {
      const inside = await filesUnder(root, dir);
      if (inside?.every((f) => deleted.has(f))) apply.push(dir);
      else skipped.push(dir);
    }
    if (!apply.length) {
      if (!conflicts.length && !skipped.length) for (const ref of opts.deleteRefsOnSuccess ?? []) { (await beforeEffect())(); await git(root, ['update-ref', '-d', ref]); }
      return { reverted: [], conflicts, skipped };
    }

    if (opts.backupRefs && !(await sameTree(root, opts.backupRefs.after, before))) {
      (await beforeEffect())();
      await git(root, ['update-ref', opts.backupRefs.before, before]);
    }
    try {
      await restorePaths(root, cleanStart, apply, inStart, beforeEffect);
    } catch (err) {
      if (!admitted) throw err;
      const reason = errorText(err);
      try {
        await restorePaths(root, before, apply, inBefore, rollbackEffect);
      } catch (rollbackErr) {
        const rollback = errorText(rollbackErr);
        throw new Error(`Revert failed (${reason}) and so did restoring the backup (${rollback}). Your files are saved in checkpoint ${before}.`);
      }
      throw new Error(`Revert failed and nothing was changed: ${reason}`);
    }
    const after = await commitSnapshot(root, 'Clubhouse checkpoint: after revert', await snapshotTree(root));
    if (opts.backupRefs) { (await beforeEffect())(); await git(root, ['update-ref', opts.backupRefs.after, after]); }
    if (!conflicts.length && !skipped.length) for (const ref of opts.deleteRefsOnSuccess ?? []) { (await beforeEffect())(); await git(root, ['update-ref', '-d', ref]); }
    return { reverted: apply, conflicts, skipped, before, after };
  });
}

export interface CheckpointRefInfo {
  ref: string;
  commit: string;
  sessionId: string;
  turnId: string;
  phase: CheckpointPhase;
  createdAt: number;
}

/** All checkpoint refs for an agent, oldest first. */
export async function listCheckpointRefs(root: string, agentId: string): Promise<CheckpointRefInfo[]> {
  const prefix = `${CHECKPOINT_REF_PREFIX}/${refSegment(agentId)}/`;
  let raw: string;
  try {
    raw = await git(root, ['for-each-ref', '--sort=creatordate', '--format=%(refname)%09%(objectname)%09%(creatordate:unix)', prefix]);
  } catch {
    // telemetry-exempt: no readable refs means no checkpoints; an empty list is the answer
    return [];
  }
  const out: CheckpointRefInfo[] = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    const [ref, commit, unix] = line.split('\t');
    const rest = ref.slice(prefix.length).split('/');
    if (rest.length !== 3 || !(rest[2] in PHASE_ORDER)) continue;
    out.push({ ref, commit, sessionId: rest[0], turnId: rest[1], phase: rest[2] as CheckpointPhase, createdAt: Number(unix) * 1000 });
  }
  // Ref dates have one-second resolution; within a second keep git's order but order a turn's own refs by phase.
  return out
    .map((r, i) => ({ r, i }))
    .sort((x, y) => x.r.createdAt - y.r.createdAt || (x.r.turnId === y.r.turnId ? PHASE_ORDER[x.r.phase] - PHASE_ORDER[y.r.phase] : x.i - y.i))
    .map(({ r }) => r);
}

/** Delete an agent's oldest checkpoint refs beyond `keepTurns` turns. */
export async function pruneCheckpoints(root: string, agentId: string, keepTurns: number): Promise<number> {
  const refs = await listCheckpointRefs(root, agentId);
  const turns = [...new Set(refs.map((r) => `${r.sessionId}/${r.turnId}`))];
  const drop = new Set(turns.slice(0, Math.max(0, turns.length - keepTurns)));
  const doomed = refs.filter((r) => drop.has(`${r.sessionId}/${r.turnId}`));
  await inRepo(root, async () => {
    for (const r of doomed) await git(root, ['update-ref', '-d', r.ref]);
  });
  return doomed.length;
}
