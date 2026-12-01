import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('child_process', () => ({ execFile: vi.fn() }));
import { execFile } from 'child_process';
import { push, pull, pushUpstream, openPullRequest } from './git-service';
import { gitEffectFence } from './annex-git-fence';

describe('Git final effect fence (#4001)', () => {
  let effects: string[], onRead: () => void;
  beforeEach(() => {
    effects = []; onRead = () => {};
    vi.mocked(execFile).mockImplementation(((file: string, args: string[], _opts: unknown, cb: (e: null, out: string, err: string) => void) => {
      if (args[0] === 'push' || args[0] === 'pull') effects.push(args[0]);
      const out = args.includes('--is-inside-work-tree') ? 'true' : args.includes('--abbrev-ref') ? 'agent' : args[0] === 'remote' && args[1] === 'get-url' ? 'https://github.com/o/r.git' : args[0] === 'remote' || args[0] === 'config' ? 'origin' : '';
      queueMicrotask(() => { onRead(); cb(null, out, ''); });
      return {};
    }) as never);
  });
  for (const scope of ['root', 'agent']) {
    for (const operation of ['push', 'pull', 'upstream', 'open'] as const) {
      it.each(['revoked', 'pairing', 'expired', 'moved', 'closed'])(`${scope} ${operation} refuses %s during final service reads without effects`, async (change) => {
        let allowed = true;
        const original = { projectPath: '/repo', cwd: scope === 'root' ? '/repo' : '/repo/agent' };
        let target: typeof original | null = original;
        const fence = gitEffectFence(original, () => allowed, async () => target);
        onRead = () => {
          if (change === 'moved') target = { ...original, cwd: '/moved' };
          else if (change === 'closed') target = null;
          else allowed = false;
        };
        const open = vi.fn(async () => { effects.push('open'); });
        const pending = operation === 'push' ? push(original.cwd, fence) : operation === 'pull' ? pull(original.cwd, fence)
          : operation === 'upstream' ? pushUpstream(original.cwd, fence) : openPullRequest(original.cwd, 'https://github.com/o/r/compare/main...agent', open, fence);
        await expect(pending).rejects.toThrow(/git_(authorization|target)_changed/);
        expect(effects).toEqual([]);
        expect(open).not.toHaveBeenCalled();
      });
    }
  }
  it('checks synchronous authority again after the final target lookup yields', async () => {
    let allowed = true;
    const original = { projectPath: '/repo', cwd: '/repo' };
    const fence = gitEffectFence(original, () => allowed, async () => { allowed = false; return original; });
    await expect(fence()).rejects.toThrow('git_authorization_changed');
  });
});
