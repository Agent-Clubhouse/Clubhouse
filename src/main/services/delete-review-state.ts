import { execFile } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, type Hash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { DurableAgentConfig, WorktreeStatus } from '../../shared/types';
import { FolderInspectionRefusal } from './agent-errors';
import { agentFolderIdentity, agentFolderKind, plainFolderReviewMessage, reviewPlainAgentFolder, WORKTREE_CHANGED, type LinkedWorktreeWitness } from './agent-folder-review';
import { readDeliveredFiles } from './clubhouse-delivered-files';
import { withoutClubhouseOwnedChanges } from './clubhouse-owned-files';
import { captureForcedRemovalFiles, type ForcedRemovalFiles } from './forced-removal-files';
import { projectGitEnv } from './project-git-env';
import { readOnlyWorktreeFile } from './read-only-worktree-file';

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => execFile('git', args, { cwd, env: projectGitEnv(), maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => error ? reject(error) : resolve(stdout)));
}

// Native errors and folder contents can carry private paths, so neither leaves these checks.
const PLAIN_FOLDER_UNVERIFIED = 'The agent folder could not be verified, or changed during the check. Review it again or choose Leave files.';
const WORKTREE_UNVERIFIED = 'The agent worktree could not be verified. Check its folder and Git state, then review it again.';

interface Submission {
  project: string;
  agentId: string;
  evidence: string;
  forced: boolean;
  mismatch: boolean;
  /** Set by the approval's fingerprint of a forced removal, once it has read the whole checkout. */
  files?: ForcedRemovalFiles;
}
const submittingCheckout = new AsyncLocalStorage<Submission>();

/**
 * Match the identity seen by the asynchronous approval to the one held for submission. A forced removal also
 * gets the files that approval read, for the caller to assert with no wait before it submits to Git.
 */
export async function checkDeleteReviewCheckout(
  project: string, agentId: string, witness: LinkedWorktreeWitness, forced: boolean, check: () => Promise<void>,
): Promise<ForcedRemovalFiles | undefined> {
  const submission: Submission = { project, agentId, evidence: witness.evidence, forced, mismatch: false };
  await submittingCheckout.run(submission, check);
  if (submission.mismatch || (forced && !submission.files)) throw new FolderInspectionRefusal(WORKTREE_CHANGED);
  return submission.files;
}

function statFacts(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs].join(':');
}

/** Pin a clean plain folder without Git: an enclosing repository says nothing about it. */
async function plainFolderEvidence(folder: string): Promise<string> {
  try {
    const identity = agentFolderIdentity(folder);
    const review = await reviewPlainAgentFolder(folder);
    const { root, storage } = review;
    if (!identity || !root || !storage || plainFolderReviewMessage(review)
      // Two names that decode alike cannot be told apart, so their contents were not all inspected.
      || new Set(review.entries.map((entry) => entry.name)).size !== review.entries.length) throw new FolderInspectionRefusal(PLAIN_FOLDER_UNVERIFIED);
    const physical = storage.resolve(folder);
    const until = Date.now() + 4000;
    const entries: (string | undefined)[][] = [];
    // Code-unit order: locale comparison treats some distinct names as equal.
    for (const entry of [...review.entries].sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (Date.now() > until) throw new FolderInspectionRefusal(PLAIN_FOLDER_UNVERIFIED);
      let content: string | undefined;
      if (entry.kind === 'generated') {
        const file = await readOnlyWorktreeFile(physical, entry.name, undefined, { strictMissing: true });
        if (file.state !== 'ok') throw new FolderInspectionRefusal(PLAIN_FOLDER_UNVERIFIED);
        content = createHash('sha256').update(file.bytes).digest('hex');
      }
      // The walk is over, so anything that moved since it looked is a change.
      const facts = statFacts(await fs.lstat(path.join(physical, entry.name), { bigint: true }));
      if (facts !== statFacts(entry.stat)) throw new FolderInspectionRefusal(PLAIN_FOLDER_UNVERIFIED);
      entries.push([entry.name, entry.kind, facts, content]);
    }
    const current = storage.read(folder);
    if (!current || statFacts(current) !== statFacts(root) || agentFolderIdentity(folder) !== identity) throw new FolderInspectionRefusal(PLAIN_FOLDER_UNVERIFIED);
    return JSON.stringify({ identity, root: statFacts(root), entries });
  } catch {
    // telemetry-exempt: the fixed refusal blocks the delete and reaches the reviewer.
    throw new FolderInspectionRefusal(PLAIN_FOLDER_UNVERIFIED);
  }
}

// The fingerprint must not rewrite the index: a forced removal holds it from before this is read.
// `diff` refreshes it even without optional locks, so that is turned off as well.
const readGit = (cwd: string, args: string[]) => git(cwd, ['--no-optional-locks', '-c', 'diff.autoRefreshIndex=false', ...args]);

/**
 * Every name a forced removal takes, ignored files aside: tracked files, staged deletions, Clubhouse's own
 * deliveries (which Git may ignore) and the roots of untracked folders, empty ones included, to walk whole.
 */
async function removalNames(cwd: string): Promise<string[]> {
  const lists = await Promise.all([
    readGit(cwd, ['ls-files', '-z']),
    readGit(cwd, ['diff-index', '--cached', '--name-only', '--no-renames', '-z', 'HEAD', '--']),
    readGit(cwd, ['ls-files', '-z', '--others', '--exclude-standard', '--directory']),
  ]);
  const names = [...lists.flatMap(list => list.split('\0')), ...(await readDeliveredFiles(cwd)).keys()];
  return [...new Set(names.filter(Boolean).map(name => name.replace(/\/$/, '')))].sort();
}

async function captureRemovalFiles(cwd: string, indexPath: string): Promise<ForcedRemovalFiles> {
  const names = await removalNames(cwd);
  const files = await captureForcedRemovalFiles(cwd, indexPath, names);
  // A folder made after the first listing, before its parent was pinned, shows up only in a second one.
  if (JSON.stringify(await removalNames(cwd)) !== JSON.stringify(names)) throw new FolderInspectionRefusal(WORKTREE_CHANGED);
  return files;
}

async function addGitEvidence(hash: Hash, cwd: string, files?: ForcedRemovalFiles): Promise<void> {
  hash.update(await readGit(cwd, ['rev-parse', 'HEAD']));
  const index = await readGit(cwd, ['ls-files', '-v', '-z']);
  hash.update(index);
  const entries = (await readGit(cwd, ['status', '--porcelain', '-z', '--untracked-files=all'])).split('\0');
  const changed: { path: string; status: string; original?: string }[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    const status = entry.slice(0, 2);
    changed.push({ path: entry.slice(3), status: status.trim(), ...(/[RC]/.test(status) && { original: entries[++i] }) });
  }
  // Git status can hide these files entirely. Pin both their flags and actual contents.
  for (const entry of index.split('\0')) {
    const flag = entry[0];
    if (flag && (flag.toUpperCase() === 'S' || flag !== flag.toUpperCase())) {
      const filePath = entry.slice(2);
      if (!changed.some((file) => file.path === filePath)) changed.push({ path: filePath, status: `index ${flag}` });
    }
  }
  for (const file of await withoutClubhouseOwnedChanges(cwd, changed)) {
    hash.update(JSON.stringify(file));
    hash.update(await readGit(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD', '--', file.path, ...(file.original ? [file.original] : [])]));
    hash.update(await readGit(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--cached', '--binary', '--', file.path, ...(file.original ? [file.original] : [])]));
    const absolute = path.join(cwd, file.path);
    try {
      const stat = await fs.lstat(absolute);
      hash.update(String(stat.mode));
      const content = stat.isSymbolicLink() ? await fs.readlink(absolute) : stat.isFile() ? await fs.readFile(absolute) : undefined;
      if (content !== undefined) files?.sampled(file.path, content);
      hash.update(content ?? String(stat.mtimeMs));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      files?.sampled(file.path, null);
      hash.update('missing');
    }
  }
}

/** Hash Git-visible edits and index-flagged paths. Ignored files and nested untracked repositories are not inventoried. Plain folders are walked instead. */
export async function deleteReviewFingerprint(config: DurableAgentConfig, work?: WorktreeStatus, project?: string): Promise<string> {
  const hash = createHash('sha256').update(JSON.stringify({
    id: config.id, name: config.name, createdAt: config.createdAt, worktreePath: config.worktreePath,
    branch: config.branch, branchOwned: config.branchOwned, branchStartSha: config.branchStartSha,
    disposedAt: config.disposedAt, parentAgentId: config.parentAgentId,
    parentProjectPath: config.parentProjectPath, creation: config.creation, work,
  }));
  const submission = submittingCheckout.getStore();
  const submitted = submission && submission.agentId === config.id && (submission.project === project || project === undefined)
    ? submission : undefined;
  const observe = (witness?: LinkedWorktreeWitness) => {
    if (submitted) submitted.mismatch ||= submitted.evidence !== witness?.evidence;
  };
  if (!config.worktreePath || !work?.isValid || work.worktreeMissing || work.checkError) {
    observe();
    return hash.digest('hex');
  }
  const cwd = config.worktreePath;
  if (work.plainFolder) {
    observe();
    return hash.update(await plainFolderEvidence(cwd)).digest('hex');
  }
  try {
    let witness: LinkedWorktreeWitness | undefined;
    if (project !== undefined) {
      const kind = await agentFolderKind(project, config, 'inspect-linked', value => { witness = value; });
      if (kind !== 'git' || !witness) throw new FolderInspectionRefusal(WORKTREE_UNVERIFIED);
      witness.assertCurrent();
      hash.update(witness.evidence);
    }
    // Held before anything is hashed, and only for the checkout held for submission.
    const files = submitted?.forced && witness && witness.evidence === submitted.evidence
      ? await captureRemovalFiles(cwd, witness.indexPath) : undefined;
    await addGitEvidence(hash, cwd, files);
    witness?.assertCurrent();
    observe(witness);
    if (files) submitted!.files = files;
  } catch {
    // telemetry-exempt: the fixed refusal blocks the delete and reaches the reviewer.
    throw new FolderInspectionRefusal(WORKTREE_UNVERIFIED);
  }
  return hash.digest('hex');
}
