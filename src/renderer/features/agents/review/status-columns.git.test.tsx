import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTestTempDir } from '../../../../../test/temp-dir';
vi.mock('../chat/ToolBlocks', () => ({ DiffCard: () => null }));
vi.mock('../details/ChangesCard', () => ({ totals: () => ({ added: 0, removed: 0 }) }));
import * as gitService from '../../../../main/services/git-service';
import { resolveGitTarget } from '../../../../main/services/annex-git-target';
import { ChangesReview } from './ChangesReview';

describe('first porcelain row retains columns and full path', () => {
  it('normal stage/unstage row actions affect conflict.txt, never its same-suffix sibling or root worktree', async ({ signal }) => {
    const rawTemp = await mkdtemp(join(tmpdir(), 'git-status-columns-'));
    let cleanupDir = rawTemp;
    let view: ReturnType<typeof render> | undefined;
    let closing = false;
    const pendingGitOps = new Set<Promise<unknown>>();
    const waiting = new Map<unknown, (request: { result: Promise<unknown> }) => void>();
    // The next request for an operation, wrapped so awaiting it does not also await the git work.
    // A test timeout releases a request that never arrives, so the cleanup below still runs.
    const nextRequest = (operation: string) => new Promise<{ result: Promise<unknown> }>(resolve => {
      waiting.set(operation, resolve);
      signal.addEventListener('abort', () => resolve({ result: Promise.resolve(`no ${operation} request`) }), { once: true });
    });
    const returned = new Map<unknown, () => void>();
    // The first info request made after `operation` has returned. The shared interval poll can
    // ask for info while a slow mutation is still running, and that read may show the old row.
    const nextInfoAfter = (operation: string) => new Promise<{ result: Promise<unknown> }>(resolve => {
      returned.set(operation, () => { waiting.set('info', resolve); });
      signal.addEventListener('abort', () => resolve({ result: Promise.resolve('no info request') }), { once: true });
    });
    // A row changes only after the real stage/unstage and then a fresh real info read. Wait for those
    // two calls themselves, so Testing Library's default wait covers only the render that follows.
    const clickAndSettle = async (checkbox: HTMLElement, operation: 'stage' | 'unstage') => {
      // An abort listener added after the abort never fires, so do not start waiting then.
      signal.throwIfAborted();
      const mutation = nextRequest(operation), freshInfo = nextInfoAfter(operation);
      await act(async () => {
        fireEvent.click(checkbox);
        expect(await (await mutation).result).toMatchObject({ ok: true });
      });
      const { result } = await freshInfo;
      // An abort resolves the waiter with a placeholder, which is not an info result.
      signal.throwIfAborted();
      await act(async () => { await result; });
    };
    try {
      const temp = await realpath(rawTemp);
      cleanupDir = temp;
      const root = join(temp, 'root'), selected = join(temp, 'selected');
      const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      const paths: Array<{ operation: string; path: unknown }> = [];
      git(temp, 'init', '-b', 'main', root);
      git(root, 'config', '--local', 'core.autocrlf', 'false');
      git(root, 'config', 'user.name', 'Status Fixture'); git(root, 'config', 'user.email', 'fixture@example.invalid');
      git(root, 'config', 'commit.gpgsign', 'false'); git(root, 'config', 'core.hooksPath', join(temp, 'no-hooks'));
      await writeFile(join(root, 'conflict.txt'), 'original full name\n');
      await writeFile(join(root, 'onflict.txt'), 'same suffix must stay unchanged\n');
      git(root, 'add', '.'); git(root, 'commit', '-m', 'fixture');
      git(root, 'worktree', 'add', '-b', 'selected', selected);
      await writeFile(join(selected, 'conflict.txt'), 'selected edit\n');
      await writeFile(join(root, 'conflict.txt'), 'root sentinel\n');
      const rootStatus = git(root, 'status', '--porcelain'), rootHead = git(root, 'rev-parse', 'HEAD'), rootIndex = git(root, 'write-tree');
      window.clubhouse.annexClient.gitOperation = vi.fn(async (host, project, p) => {
        if (closing) return undefined;
        const op = (async () => {
          expect([host, project]).toEqual(['fixture-host', 'fixture-project']);
          const cwd = await resolveGitTarget(root, p, async () => [{ id: 'selected', worktreePath: selected }], () => gitService.listWorktrees(root));
          expect(cwd).toBe(selected);
          if (p.operation === 'info') return gitService.getGitInfo(cwd);
          if (p.operation === 'branch-log') return [];
          if (p.operation === 'pull-request-info') return { available: false, hasRemote: false };
          if (p.operation === 'stage' || p.operation === 'unstage') {
            paths.push({ operation: p.operation, path: p.path });
            return gitService[p.operation](cwd, p.path as string);
          }
          throw Error(`Unexpected operation ${p.operation}`);
        })();
        pendingGitOps.add(op);
        waiting.get(p.operation)?.({ result: op });
        waiting.delete(p.operation);
        try {
          const value = await op;
          // Armed before the app sees the result, so its own re-read is not missed.
          returned.get(p.operation)?.();
          returned.delete(p.operation);
          return value;
        } finally { pendingGitOps.delete(op); }
      });
      const initial = await gitService.getGitInfo(selected);
      expect(initial.status).toEqual([{ path: 'conflict.txt', status: 'M', staged: false }]);
      // Scalar results retain their established trimming behavior.
      expect(initial.branch).toBe('selected'); expect(initial.branches).toContain('selected');
      view = render(<ChangesReview agentName="Fixture" cwd={selected} projectId="remote||fixture-host||fixture-project" agentId="remote||fixture-host||selected" branch={null} onChanged={() => {}} />);
      await clickAndSettle(await screen.findByRole('checkbox', { name: 'Stage conflict.txt' }), 'stage');
      await screen.findByRole('checkbox', { name: 'Unstage conflict.txt' });
      expect(git(selected, 'diff', '--cached', '--name-only')).toBe('conflict.txt');
      expect(git(selected, 'show', ':conflict.txt')).toBe('selected edit');
      expect(git(selected, 'show', ':onflict.txt')).toBe('same suffix must stay unchanged');
      await clickAndSettle(screen.getByRole('checkbox', { name: 'Unstage conflict.txt' }), 'unstage');
      await screen.findByRole('checkbox', { name: 'Stage conflict.txt' });
      expect(git(selected, 'diff', '--cached', '--name-only')).toBe('');
      expect((await gitService.getGitInfo(selected)).status).toEqual([{ path: 'conflict.txt', status: 'M', staged: false }]);
      expect(paths).toEqual([{ operation: 'stage', path: 'conflict.txt' }, { operation: 'unstage', path: 'conflict.txt' }]);
      expect(await readFile(join(selected, 'onflict.txt'), 'utf8')).toBe('same suffix must stay unchanged\n');
      expect(await readFile(join(root, 'conflict.txt'), 'utf8')).toBe('root sentinel\n');
      expect(git(root, 'status', '--porcelain')).toBe(rootStatus);
      expect(git(root, 'rev-parse', 'HEAD')).toBe(rootHead);
      expect(git(root, 'write-tree')).toBe(rootIndex);
      expect(git(root, 'remote')).toBe('');
      view.unmount(); view = undefined; await act(async () => {});
      process.stdout.write(JSON.stringify({ fixture: 'same-suffix status row', paths, rootUnchanged: true, scalarBranch: initial.branch, selectedIndexAfterUnstage: 'clean', siblingUnchanged: true }) + '\n');
    } finally {
      closing = true;
      if (view) {
        view.unmount();
        view = undefined;
        await act(async () => {});
      }
      while (pendingGitOps.size > 0) await Promise.allSettled([...pendingGitOps]);
      await removeTestTempDir(cleanupDir);
    }
  });
});
