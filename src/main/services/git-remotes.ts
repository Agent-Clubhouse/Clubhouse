/** Pushing and pulling. */
import type { GitOp } from '../../shared/telemetry/attributes';
import { GitOpResult } from '../../shared/types';
import { validateBranchName, validateRemoteName } from './git-arguments';
import { unknownBranch } from './git-changes';
import { gitOp, refused, runResultDetailed, tryGitExec } from './git-exec';

const noRemote = () => refused('No remote configured', 'no_remote');
const detachedHead = (verb: string) => refused(`HEAD is detached. Check out a branch to ${verb} it.`);

/**
 * Push, pull and push-upstream run as long as a transfer needs, up to this
 * (#4459). A slow link or a large branch takes longer than a local command.
 */
const NETWORK_OP_TIMEOUT_MS = 10 * 60_000;

/** Push or pull the branch with its upstream remote, else origin, else the only remote (#4459). */
function transfer(dirPath: string, op: 'push' | 'pull', verb: string, beforeEffect?: () => Promise<void>): Promise<GitOpResult> {
  return gitOp(op, async () => {
    const branch = (await tryGitExec(['rev-parse', '--abbrev-ref', 'HEAD'], dirPath, op)) ?? '';
    if (!branch) return unknownBranch();
    if (branch === 'HEAD') return detachedHead(verb);
    validateBranchName(branch);
    const remote = await resolvePushRemote(dirPath, branch, op);
    if (!remote) return noRemote();
    await beforeEffect?.();
    return runResultDetailed([op, '--', remote, branch], dirPath, NETWORK_OP_TIMEOUT_MS, op);
  });
}

export async function push(dirPath: string, beforeEffect?: () => Promise<void>): Promise<GitOpResult> {
  return transfer(dirPath, 'push', 'push', beforeEffect);
}

export async function pull(dirPath: string, beforeEffect?: () => Promise<void>): Promise<GitOpResult> {
  return transfer(dirPath, 'pull', 'pull into', beforeEffect);
}

/**
 * Push HEAD and set its upstream, so a new agent branch can be pushed and a
 * pull request opened (#2032). It pushes to the same remote the review's
 * pull request status reads (resolvePushRemote).
 */
export async function pushUpstream(dirPath: string, beforeEffect?: () => Promise<void>): Promise<GitOpResult> {
  return gitOp('push', async () => {
    const branch = (await tryGitExec(['rev-parse', '--abbrev-ref', 'HEAD'], dirPath, 'push')) ?? '';
    if (!branch || branch === 'HEAD') return detachedHead('push');
    validateBranchName(branch);
    const remote = await resolvePushRemote(dirPath, branch);
    if (!remote) return noRemote();
    await beforeEffect?.();
    return runResultDetailed(['push', '--set-upstream', '--', remote, 'HEAD'], dirPath, NETWORK_OP_TIMEOUT_MS, 'push');
  });
}

/**
 * The remote a branch pushes to: its upstream's remote when set, else
 * origin, else the only remote. Null when there's none, or several and none
 * of them is origin.
 */
export async function resolvePushRemote(dirPath: string, branch?: string, op: GitOp = 'pr_info', coalesceReads = false): Promise<string | null> {
  return chooseRemote(dirPath, (await tryGitExec(['remote'], dirPath, op, false, coalesceReads)) ?? '', branch, op, coalesceReads);
}

/** resolvePushRemote's choice among `git remote`'s output, already read. */
export async function chooseRemote(dirPath: string, remoteOutput: string, branch: string | undefined, op: GitOp, coalesceReads = false): Promise<string | null> {
  const remotes = remoteOutput.split('\n').map((r) => r.trim()).filter(Boolean);
  if (remotes.length === 0) return null;
  // A listed upstream and the fallback must agree when there's only one remote.
  let pick = remotes.length === 1 ? remotes[0] : undefined;
  if (!pick && branch && branch !== 'HEAD' && !branch.startsWith('-')) {
    const upstream = await tryGitExec(['config', '--get', `branch.${branch}.remote`], dirPath, op, false, coalesceReads);
    if (upstream && remotes.includes(upstream)) pick = upstream;
  }
  if (!pick && remotes.includes('origin')) pick = 'origin';
  if (!pick) return null;
  validateRemoteName(pick);
  return pick;
}
