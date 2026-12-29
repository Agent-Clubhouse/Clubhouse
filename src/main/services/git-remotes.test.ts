import { describe, expect, it, vi } from 'vitest';
import { unknownBranch } from './git-changes';
import * as git from './git-exec';
import { chooseRemote, pull, push, pushUpstream, resolvePushRemote } from './git-remotes';

vi.mock(import('./git-exec'), async importOriginal => ({
  ...await importOriginal(),
  tryGitExec: vi.fn(),
  runResultDetailed: vi.fn(),
}));

const dir = '/work/project';
const branch = 'feature/new-tool';
const read = vi.mocked(git.tryGitExec);
const run = vi.mocked(git.runResultDetailed);
const branchArgs = ['rev-parse', '--abbrev-ref', 'HEAD'];
const remoteArgs = ['config', '--get', 'branch.feature/new-tool.remote'];

describe('remote resolution', () => {
  it('forwards the operation and coalescing to both reads and prefers a listed upstream over origin', async () => {
    read.mockResolvedValueOnce(' origin \r\n\n fork \n').mockResolvedValueOnce('fork');
    await expect(resolvePushRemote(dir, branch, 'open_pr', true)).resolves.toBe('fork');
    expect(read.mock.calls).toEqual([
      [['remote'], dir, 'open_pr', false, true],
      [remoteArgs, dir, 'open_pr', false, true],
    ]);
  });

  it('defaults to an independent PR read and stops if listing remotes fails', async () => {
    read.mockResolvedValueOnce(null);
    await expect(resolvePushRemote(dir, branch)).resolves.toBeNull();
    expect(read.mock.calls).toEqual([[['remote'], dir, 'pr_info', false, false]]);
  });

  it.each([undefined, '', 'HEAD', '-option'])('skips the upstream lookup for branch %j', async name => {
    await expect(chooseRemote(dir, 'fork\norigin', name, 'push')).resolves.toBe('origin');
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    ['fork\norigin', 'origin'],
    ['fork\nmirror', null],
  ])('falls back safely for %j when the upstream is stale', async (output, expected) => {
    read.mockResolvedValue('gone');
    await expect(chooseRemote(dir, output, branch, 'push')).resolves.toBe(expected);
    expect(read).toHaveBeenCalledExactlyOnceWith(remoteArgs, dir, 'push', false, false);
  });

  it('selects the only remote without looking up the branch upstream', async () => {
    read.mockResolvedValue('gone');
    await expect(chooseRemote(dir, ' \n fork \r\n\n', branch, 'push')).resolves.toBe('fork');
    expect(read).not.toHaveBeenCalled();
  });

  it('skips even a valid branch lookup when the remote list is blank', async () => {
    await expect(chooseRemote(dir, ' \n\t\n', branch, 'push')).resolves.toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it.each(['-option', 'bad name', 'nul\0byte'])('rejects an invalid selected remote %j', async name => {
    await expect(chooseRemote(dir, name, undefined, 'push')).rejects.toThrow('Invalid remote name');
    await expect(chooseRemote(dir, name, branch, 'push')).rejects.toThrow('Invalid remote name');
    expect(read).not.toHaveBeenCalled();
  });
});

describe.each([
  { name: 'push', transfer: push, op: 'push', verb: 'push', args: ['push', '--', 'fork', branch] },
  { name: 'pull', transfer: pull, op: 'pull', verb: 'pull into', args: ['pull', '--', 'fork', branch] },
  { name: 'pushUpstream', transfer: pushUpstream, op: 'push', verb: 'push', args: ['push', '--set-upstream', '--', 'fork', 'HEAD'] },
] as const)('$name', ({ transfer, name, op, verb, args }) => {
  const readOp = name === 'pushUpstream' ? 'pr_info' : op;
  const detached = { ok: false, message: `HEAD is detached. Check out a branch to ${verb} it.` };

  function withUpstream() {
    read.mockResolvedValueOnce(branch).mockResolvedValueOnce('origin\nfork').mockResolvedValueOnce('fork');
  }

  it('resolves the remote before the effect check, then runs the transfer with a ten-minute timeout', async () => {
    const gitOp = vi.spyOn(git, 'gitOp');
    withUpstream();
    const value = { ok: true, message: 'transferred' };
    run.mockResolvedValue({ value });
    const beforeEffect = vi.fn(async () => {
      expect(read.mock.calls).toEqual([
        [branchArgs, dir, op],
        [['remote'], dir, readOp, false, false],
        [remoteArgs, dir, readOp, false, false],
      ]);
      expect(run).not.toHaveBeenCalled();
    });

    await expect(transfer(dir, beforeEffect)).resolves.toEqual(value);
    expect(gitOp).toHaveBeenCalledExactlyOnceWith(op, expect.any(Function));
    expect(beforeEffect).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledExactlyOnceWith(args, dir, 600_000, op);
  });

  it('returns a network failure unchanged when no effect check was supplied', async () => {
    withUpstream();
    const value = { ok: false, message: 'connection timed out' };
    run.mockResolvedValue({ value });
    await expect(transfer(dir)).resolves.toEqual(value);
    expect(run).toHaveBeenCalledOnce();
  });

  it('propagates a failed check without starting the transfer', async () => {
    withUpstream();
    const error = new Error('permission withdrawn');
    await expect(transfer(dir, async () => { throw error; })).rejects.toBe(error);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([null, '', 'HEAD'])('refuses branch result %j before looking up remotes', async result => {
    read.mockResolvedValueOnce(result);
    const beforeEffect = vi.fn();
    const expected = result === 'HEAD' || name === 'pushUpstream' ? detached : unknownBranch().value;
    await expect(transfer(dir, beforeEffect)).resolves.toEqual(expected);
    expect(read.mock.calls).toEqual([[branchArgs, dir, op]]);
    expect(beforeEffect).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('rejects a branch that looks like an option before reading config', async () => {
    read.mockResolvedValueOnce('-force');
    const beforeEffect = vi.fn();
    await expect(transfer(dir, beforeEffect)).rejects.toThrow("Invalid branch name: must not start with '-'");
    expect(read).toHaveBeenCalledOnce();
    expect(beforeEffect).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('classifies a missing remote without checking or performing the effect', async () => {
    const refused = vi.spyOn(git, 'refused');
    read.mockResolvedValueOnce(branch).mockResolvedValueOnce('');
    const beforeEffect = vi.fn();
    await expect(transfer(dir, beforeEffect)).resolves.toEqual({ ok: false, message: 'No remote configured' });
    expect(refused).toHaveBeenCalledExactlyOnceWith('No remote configured', 'no_remote');
    expect(read).toHaveBeenCalledTimes(2);
    expect(beforeEffect).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });
});
