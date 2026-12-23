/** Every native effect is mocked. No real worktree or branch is removed. */
import { beforeEach, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { noteDeleteReviewEffect } from './delete-review-guard';
import { removePatchWorktree, runPatchBranchDeletion } from './delete-patch-native-effects';
vi.mock('node:child_process', () => ({ execFile: vi.fn() }));
vi.mock('./delete-review-guard', () => ({ noteDeleteReviewEffect: vi.fn() }));
vi.mock('../telemetry/workspace', () => ({ stepUnderFlow: (_name: string, run: () => unknown) => run() }));
const target = { projectPath: '/original/project', path: '/original/worktree' }, branch = 'original/standby';
let calls: string[];
beforeEach(() => {
  calls = [];
  vi.mocked(noteDeleteReviewEffect).mockImplementation(() => { calls.push('note'); });
  vi.mocked(execFile).mockImplementation((_binary, _args, _options, callback) => { calls.push('spawn'); (callback as (error: null) => void)(null); return {} as never; });
});
it('fences immediately before spawning only the original Git removal with isolated environment', async () => {
  vi.stubEnv('GIT_DIR', '/unrelated'); vi.stubEnv('GIT_WORK_TREE', '/unrelated-worktree'); vi.stubEnv('GIT_CONFIG_COUNT', '5');
  try {
    await removePatchWorktree(target, () => { calls.push('fence'); });
    expect(calls).toEqual(['note', 'fence', 'spawn']);
    const [binary, args, options] = vi.mocked(execFile).mock.calls[0] as unknown as [string, string[], { cwd: string; env: NodeJS.ProcessEnv }];
    expect(binary).toBe('git'); expect(args.slice(-5)).toEqual(['worktree', 'remove', '--force', '--', target.path]);
    expect(options.cwd).toBe(target.projectPath); expect(options.env.GIT_DIR).toBeUndefined(); expect(options.env.GIT_WORK_TREE).toBeUndefined(); expect(options.env.GIT_CONFIG_COUNT).toBeUndefined();
    expect(options.env.GIT_NO_LAZY_FETCH).toBe('1'); expect(options.env.GIT_ALLOW_PROTOCOL).toBe('');
  } finally { vi.unstubAllEnvs(); }
});
it('a thrown final Git fence never dispatches a child process', async () => {
  await expect(removePatchWorktree(target, () => { throw new Error('retired original'); })).rejects.toThrow('retired original');
  expect(execFile).not.toHaveBeenCalled();
});
it('checks original branch authority inside the actual protected Git dispatch', async () => {
  await runPatchBranchDeletion(target.projectPath, ['branch', '-D', '--', branch], () => { calls.push('branch-fence'); });
  expect(calls).toEqual(['note', 'branch-fence', 'spawn']);
  expect(vi.mocked(execFile).mock.calls[0][1].slice(-4)).toEqual(['branch', '-D', '--', branch]);
});
it('a retired actual branch fence never dispatches a process', async () => {
  await expect(runPatchBranchDeletion(target.projectPath, ['branch', '-D', '--', branch], () => { throw new Error('branch authority retired'); })).rejects.toThrow('branch authority retired');
  expect(execFile).not.toHaveBeenCalled();
});
