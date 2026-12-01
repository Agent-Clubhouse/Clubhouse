import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
vi.mock('../chat/ToolBlocks', () => ({ DiffCard: () => null }));
vi.mock('../details/ChangesCard', () => ({ totals: () => ({ added: 0, removed: 0 }) }));
import { conflictFixture } from '../../../../../test/fixtures/4001/conflict';
import * as gitService from '../../../../main/services/git-service';
import { resolveGitTarget } from '../../../../main/services/annex-git-target';
import { createGitOps } from '../../../plugins/builtin/git/remote-git';
import { ChangesReview } from './ChangesReview';
import { FileViewer, clearFileCache } from '../../../plugins/builtin/files/FileViewer';
import { fileState } from '../../../plugins/builtin/files/state';
import { createMockAPI } from '../../../plugins/testing';
import { useRemoteProjectStore } from '../../../stores/remoteProjectStore';
import { useAgentStore } from '../../../stores/agentStore';
import { useChromeStore } from '../../../chrome/chromeStore';
import * as projects from '../../../../main/services/project-store';
import { projectFileOperation } from '../../../../main/services/annex-project-files';
vi.mock('../../../../main/services/project-store', () => ({ list: vi.fn() }));
const editor = vi.hoisted(() => ({ saved: false, draft: '' }));
vi.mock('../../../plugins/builtin/files/MonacoEditor', () => ({
  MonacoEditor: ({ value, onSave, onDirtyChange }: { value: string; onSave: (s: string) => Promise<boolean>; onDirtyChange: (v: boolean) => void }) => <div>
    <textarea data-testid="fixture-editor" defaultValue={value} onChange={(e) => { editor.draft = e.target.value; onDirtyChange(true); }} />
    <button onClick={async () => { editor.saved = await onSave(editor.draft); }}>Save fixture file</button>
  </div>,
  disposeModel: () => {}, disposeCleanModels: () => {}, updateSavedContent: () => {}, getModelContent: () => editor.draft,
}));
vi.mock('../chat/rich/FileChips', () => ({ PreviewBody: () => null }));
vi.mock('../../../plugins/builtin/files/MarkdownPreview', () => ({ MarkdownPreview: () => null }));

describe('#4001 + #4023 combined conflict flow evidence', () => {
  it('saves through the selected remote FileViewer and real host file operation before staging and merge commit', async () => {
    const f = await conflictFixture(true);
    const operations: string[] = [];
    const fileRequests: unknown[] = [];
    vi.mocked(projects.list).mockResolvedValue([{ id: 'fixture-project', name: 'Fixture', path: f.root }]);
    window.clubhouse.annexClient.fileOperation = vi.fn(async (host, project, p) => {
      expect([host, project]).toEqual(['fixture-host', 'fixture-project']);
      expect(p).toMatchObject({ agentId: 'selected', root: f.selected });
      fileRequests.push({ host, project, op: p.op, root: p.root, agentId: p.agentId, path: p.path });
      const current = async () => {
        expect(p.root).toBe(f.selected); expect(p.agentId).toBe('selected');
        expect((await gitService.listWorktrees(f.root)).some((w) => w.path === f.selected)).toBe(true);
      };
      return projectFileOperation(f.selected, p, current, 'fixture-host');
    });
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
      useAgentStore.setState({ activeAgentId: agentId });
      useRemoteProjectStore.setState({ remoteAgents: { [agentId]: { id: agentId, projectId, worktreePath: f.selected, name: 'Fixture', kind: 'durable' } as never } });
      useChromeStore.setState({ projectScopeId: null });
      fileState.reset(); clearFileCache(); editor.saved = false;
      const api = createMockAPI({ context: { mode: 'project', projectId, projectPath: f.root } });
      const fileView = render(<FileViewer api={api} />);
      act(() => { fileState.openTab('conflict.txt', { preview: true }); });
      const input = await screen.findByTestId('fixture-editor');
      expect((input as HTMLTextAreaElement).value).toContain('<<<<<<< HEAD');
      fireEvent.change(input, { target: { value: f.resolved } });
      fireEvent.click(screen.getByRole('button', { name: 'Save fixture file' }));
      await waitFor(() => expect(editor.saved).toBe(true));
      expect(await readFile(join(f.selected, 'conflict.txt'), 'utf8')).toBe(f.resolved);
      expect(fileRequests).toContainEqual(expect.objectContaining({ op: 'write', host: 'fixture-host', project: 'fixture-project', root: f.selected, agentId: 'selected', path: 'conflict.txt' }));
      fileView.unmount();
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
      process.stdout.write(JSON.stringify({ source: 'fa7c5d3e449f08692a28960cfe81268619cd5fda', flow: 'combined', conflict: 'UU', operations, rootUnchanged: true, selectedIndexResolved: true, mergeParents: 2, remoteSave: true, fileRequests, selectedMergeParents: f.git(f.selected, 'show', '-s', '--format=%P', 'HEAD').split(' '), rootHead: f.rootParent, resolvedIndexContent: f.git(f.selected, 'show', ':conflict.txt') }) + '\n');
    } finally { await f.close(); }
  });
});
