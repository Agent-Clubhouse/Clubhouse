import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
vi.mock('../chat/ToolBlocks', () => ({ DiffCard: () => null }));
vi.mock('../details/ChangesCard', () => ({ totals: () => ({ added: 0, removed: 0 }) }));
import { conflictFixture } from '../../../../../test/fixtures/4001/conflict';
import * as gitService from '../../../../main/services/git-service';
import { resolveGitTarget } from '../../../../main/services/annex-git-target';
import { createGitOps } from '../../../plugins/builtin/git/remote-git';
import { ChangesReview } from './ChangesReview';

describe('#4001 standalone conflict flow evidence', () => {
  it('uses normal Git/Changes operations for a selected registered worktree; file save is explicitly substituted', async () => {
    const f = await conflictFixture();
    const operations: string[] = [];
    try {
      window.clubhouse.annexClient.gitOperation = vi.fn(async (host, project, p) => {
        expect([host, project]).toEqual(['fixture-host', 'fixture-project']);
        const cwd = await resolveGitTarget(f.root, p, async () => [{ id: 'selected', worktreePath: f.selected }], () => gitService.listWorktrees(f.root));
        expect(cwd).toBe(f.selected); operations.push(p.operation);
        switch (p.operation) {
          case 'info': return gitService.getGitInfo(cwd);
          case 'diff': return gitService.getFileDiff(cwd, p.file as string, p.staged as boolean);
          case 'stage': return gitService.stage(cwd, p.path as string);
          case 'unstage': return gitService.unstage(cwd, p.path as string);
          case 'commit': return gitService.commit(cwd, p.message as string);
          case 'branch-log': return [];
          case 'pull-request-info': return { available: false, hasRemote: false };
          default: throw Error(`Unexpected operation: ${p.operation}`);
        }
      });
      const projectId = 'remote||fixture-host||fixture-project', agentId = 'remote||fixture-host||selected';
      const git = createGitOps(f.selected, projectId, agentId);
      const before = await git.info();
      expect(before.hasConflicts).toBe(true);
      expect(before.status).toContainEqual(expect.objectContaining({ path: 'conflict.txt', status: 'UU' }));
      expect((await git.diff('conflict.txt', false)).modified).toContain('<<<<<<< HEAD');
      const view = render(<ChangesReview agentName="Fixture" cwd={f.selected} projectId={projectId} agentId={agentId} branch={null} onChanged={() => {}} />);
      await screen.findByRole('checkbox', { name: 'Unstage conflict.txt' });
      fireEvent.change(screen.getByRole('textbox', { name: 'Commit message' }), { target: { value: 'must refuse unmerged index' } });
      fireEvent.click(screen.getByTestId('review-commit'));
      await screen.findByTestId('review-error');
      expect(f.git(f.selected, 'rev-parse', 'HEAD')).toBe(f.selectedParent);
      // Exact 006785739 has no remote Files.writeFile. This fixture write is NOT remote save acceptance.
      await writeFile(join(f.selected, 'conflict.txt'), f.resolved);
      // Use the normal Git operation entry point to stage the explicitly selected file.
      expect(await git.stage('conflict.txt')).toMatchObject({ ok: true });
      view.rerender(<ChangesReview agentName="Fixture" cwd={f.selected} projectId={projectId} agentId={agentId} branch={null} onChanged={() => {}} refreshKey="resolved" />);
      await screen.findByRole('checkbox', { name: 'Unstage conflict.txt' });
      expect(f.git(f.selected, 'ls-files', '-u')).toBe('');
      expect(f.git(f.selected, 'show', ':conflict.txt')).toBe(f.resolved.trim());
      fireEvent.change(screen.getByRole('textbox', { name: 'Commit message' }), { target: { value: 'resolve fixture merge' } });
      fireEvent.click(screen.getByTestId('review-commit'));
      await waitFor(() => expect(f.git(f.selected, 'rev-parse', 'HEAD')).not.toBe(f.selectedParent));
      expect(f.git(f.selected, 'show', '-s', '--format=%P', 'HEAD').split(' ')).toEqual([f.selectedParent, f.rootParent]);
      expect(f.git(f.selected, 'status', '--porcelain')).toBe('');
      expect(await readFile(join(f.root, 'conflict.txt'), 'utf8')).toBe(f.rootContent);
      expect(f.git(f.root, 'rev-parse', 'HEAD')).toBe(f.rootParent);
      expect(f.git(f.root, 'status', '--porcelain')).toBe(f.rootStatus);
      expect(f.git(f.root, 'write-tree')).toBe(f.rootIndex);
      expect(f.git(f.root, 'remote')).toBe('');
      view.unmount();
      await act(async () => {});
      console.log(JSON.stringify({ source: '006785739', flow: 'standalone', conflict: 'UU', operations, rootUnchanged: true, selectedIndexResolved: true, mergeParents: 2, remoteSave: 'deferred to #4023' }));
    } finally { await f.close(); }
  });
});
