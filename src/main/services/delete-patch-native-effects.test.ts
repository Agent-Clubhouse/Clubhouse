/** Every native effect is mocked. No real worktree or folder is removed. */
import { beforeEach, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { assertDeleteReview, noteDeleteReviewEffect } from './delete-review-guard';
import { patchRemovalEffects } from './delete-patch-native-effects';
import type { OriginalPatchRemovalTarget } from './delete-patch-removal';
vi.mock('node:child_process', () => ({ execFile: vi.fn() }));
vi.mock('node:fs/promises', () => ({ lstat: vi.fn(), rm: vi.fn() }));
vi.mock('./delete-review-guard', () => ({ assertDeleteReview: vi.fn(), noteDeleteReviewEffect: vi.fn() }));
vi.mock('../telemetry/workspace', () => ({ stepUnderFlow: (_name: string, run: () => unknown) => run() }));
const target: OriginalPatchRemovalTarget = { projectPath: '/original/project', agentId: 'original-agent', createdAt: 'original', path: '/original/worktree', branch: 'original/standby', head: 'a'.repeat(40), registration: 'b'.repeat(64) };
let calls: string[];
beforeEach(() => {
  calls = [];
  vi.mocked(noteDeleteReviewEffect).mockImplementation(() => { calls.push('note'); });
  vi.mocked(execFile).mockImplementation((_binary, _args, _options, callback) => { calls.push('spawn'); (callback as (error: null) => void)(null); return {} as never; });
  vi.mocked(fs.rm).mockImplementation(async () => { calls.push('rm'); });
});
it('fences immediately before spawning only the original Git removal with isolated environment', async () => {
  vi.stubEnv('GIT_DIR', '/unrelated'); vi.stubEnv('GIT_WORK_TREE', '/unrelated-worktree'); vi.stubEnv('GIT_CONFIG_COUNT', '5');
  try {
    await patchRemovalEffects(true).gitRemove!(target, () => { calls.push('fence'); });
    expect(calls).toEqual(['note', 'fence', 'spawn']);
    const [binary, args, options] = vi.mocked(execFile).mock.calls[0] as unknown as [string, string[], { cwd: string; env: NodeJS.ProcessEnv }];
    expect(binary).toBe('git'); expect(args.slice(-5)).toEqual(['worktree', 'remove', '--force', '--', target.path]);
    expect(options.cwd).toBe(target.projectPath); expect(options.env.GIT_DIR).toBeUndefined(); expect(options.env.GIT_WORK_TREE).toBeUndefined(); expect(options.env.GIT_CONFIG_COUNT).toBeUndefined();
    expect(options.env.GIT_NO_LAZY_FETCH).toBe('1'); expect(options.env.GIT_ALLOW_PROTOCOL).toBe('');
  } finally { vi.unstubAllEnvs(); }
});
it('a thrown final Git fence never dispatches a child process', async () => {
  await expect(patchRemovalEffects(true).gitRemove!(target, () => { throw new Error('retired original'); })).rejects.toThrow('retired original');
  expect(execFile).not.toHaveBeenCalled();
});
it('fences after the final awaited review immediately before only the original fallback rm', async () => {
  vi.mocked(assertDeleteReview).mockImplementation(async (project, agent) => { expect([project, agent]).toEqual([target.projectPath, target.agentId]); calls.push('review'); });
  await patchRemovalEffects(false).removeFolder(target, () => { calls.push('fence'); });
  expect(calls).toEqual(['review', 'note', 'fence', 'rm']);
  expect(fs.rm).toHaveBeenCalledExactlyOnceWith(target.path, { recursive: true, force: true });
});
it('a final fallback retirement refuses rm after its deferred review', async () => {
  await expect(patchRemovalEffects(false).removeFolder(target, () => { throw new Error('original changed'); })).rejects.toThrow('original changed');
  expect(fs.rm).not.toHaveBeenCalled();
});
it('distinguishes actual absence from unreadable observation and never treats an IO failure as gone', async () => {
  vi.mocked(fs.lstat).mockRejectedValueOnce(Object.assign(new Error('absent'), { code: 'ENOENT' }));
  expect(await patchRemovalEffects(false).exists(target)).toBe(false);
  vi.mocked(fs.lstat).mockRejectedValueOnce(Object.assign(new Error('unreadable'), { code: 'EACCES' }));
  await expect(patchRemovalEffects(false).exists(target)).rejects.toMatchObject({ code: 'EACCES' });
});
it('checks original branch authority inside the actual protected Git dispatch', async () => {
  const { runPatchBranchDeletion } = await import('./delete-patch-native-effects');
  await runPatchBranchDeletion(target.projectPath, ['branch', '-D', '--', target.branch!], () => { calls.push('branch-fence'); });
  expect(calls).toEqual(['note', 'branch-fence', 'spawn']);
  expect(vi.mocked(execFile).mock.calls[0][1].slice(-4)).toEqual(['branch', '-D', '--', target.branch]);
});
it('a retired actual branch fence never dispatches a process', async () => {
  const { runPatchBranchDeletion } = await import('./delete-patch-native-effects');
  await expect(runPatchBranchDeletion(target.projectPath, ['branch', '-D', '--', target.branch!], () => { throw new Error('branch authority retired'); })).rejects.toThrow('branch authority retired');
  expect(execFile).not.toHaveBeenCalled();
});
