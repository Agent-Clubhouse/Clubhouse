import { execFile } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, type Hash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { DurableAgentConfig, WorktreeStatus } from '../../shared/types';
import { FolderInspectionRefusal } from './agent-errors';
import { agentFolderIdentity, agentFolderKind, plainFolderReviewMessage, reviewPlainAgentFolder, WORKTREE_CHANGED, type LinkedWorktreeWitness } from './agent-folder-review';
import { withoutClubhouseOwnedChanges } from './clubhouse-owned-files';
import { projectGitEnv } from './project-git-env';
import { readOnlyWorktreeFile } from './read-only-worktree-file';

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => execFile('git', args, { cwd, env: projectGitEnv(), maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => error ? reject(error) : resolve(stdout)));
}

// Native errors and folder contents can carry private paths, so neither leaves these checks.
const PLAIN_FOLDER_UNVERIFIED = 'The agent folder could not be verified, or changed during the check. Review it again or choose Leave files.';
const WORKTREE_UNVERIFIED = 'The agent worktree could not be verified. Check its folder and Git state, then review it again.';

const submittingCheckout = new AsyncLocalStorage<{ project: string; agentId: string; evidence: string; mismatch: boolean }>();

/** Match the identity seen by the asynchronous approval to the one held for submission. */
export async function checkDeleteReviewCheckout(
  project: string, agentId: string, witness: LinkedWorktreeWitness, check: () => Promise<void>,
): Promise<void> {
  const submission = { project, agentId, evidence: witness.evidence, mismatch: false };
  await submittingCheckout.run(submission, check);
  if (submission.mismatch) throw new FolderInspectionRefusal(WORKTREE_CHANGED);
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

async function addGitEvidence(hash: Hash, cwd: string): Promise<void> {
  hash.update(await git(cwd, ['rev-parse', 'HEAD']));
  const index = await git(cwd, ['ls-files', '-v', '-z']);
  hash.update(index);
  const entries = (await git(cwd, ['status', '--porcelain', '-z', '--untracked-files=all'])).split('\0');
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
    hash.update(await git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD', '--', file.path, ...(file.original ? [file.original] : [])]));
    hash.update(await git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--cached', '--binary', '--', file.path, ...(file.original ? [file.original] : [])]));
    const absolute = path.join(cwd, file.path);
    try {
      const stat = await fs.lstat(absolute);
      hash.update(String(stat.mode));
      hash.update(stat.isSymbolicLink() ? await fs.readlink(absolute) : stat.isFile() ? await fs.readFile(absolute) : String(stat.mtimeMs));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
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
  const observe = (witness?: LinkedWorktreeWitness) => {
    if (submission && submission.agentId === config.id && (submission.project === project || project === undefined)) {
      submission.mismatch ||= submission.evidence !== witness?.evidence;
    }
  };
  if (!config.worktreePath || !work?.isValid || work.worktreeMissing || work.checkError || work.folderIsLink) {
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
    await addGitEvidence(hash, cwd);
    witness?.assertCurrent();
    observe(witness);
  } catch {
    // telemetry-exempt: the fixed refusal blocks the delete and reaches the reviewer.
    throw new FolderInspectionRefusal(WORKTREE_UNVERIFIED);
  }
  return hash.digest('hex');
}
