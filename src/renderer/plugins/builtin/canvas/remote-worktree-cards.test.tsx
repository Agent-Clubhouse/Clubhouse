import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { createMockAPI } from '../../testing';
import { useToastStore } from '../../../stores/toastStore';
import type { CanvasWidgetMetadata } from '../../../../shared/plugin-types';
import type { RemoteWorktreeEntry } from '../../../../shared/remote-worktree';
import { TerminalCanvasWidget } from '../terminal/TerminalCanvasWidget';
import { FileViewerCanvasWidget } from '../files/FileViewerCanvasWidget';
import { listRemoteWorktreesResult, openableWorktrees } from './remote-worktrees';

const shellIo = vi.hoisted(() => ({ current: undefined as { writeBinary?(sessionId: string, data: string): void } | undefined }));
vi.mock('../../../features/terminal/ShellTerminal', () => ({ ShellTerminal: ({ io }: { io?: typeof shellIo.current }) => { shellIo.current = io; return <div data-testid="shell" />; } }));
vi.mock('./ReadOnlyMonacoEditor', () => ({ ReadOnlyMonacoEditor: ({ value }: { value: string }) => <div data-testid="editor">{value}</div> }));
vi.mock('./ResizableSidebar', () => ({ ResizableSidebar: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));

const projectId = 'remote||sat||project';
const entries: RemoteWorktreeEntry[] = [
  { path: '/host/repo', label: 'repo', branch: 'main', isBare: false },
  { path: '/real/wt', label: 'wt', branch: 'agent-branch', isBare: false, agentId: 'owner', agentRoot: '/host/wt' },
  { path: '/host/loose', label: 'loose', branch: 'loose-branch', isBare: false },
];

function mockApi() {
  const api = createMockAPI();
  api.context = { ...api.context, mode: 'project', projectId };
  api.projects.list = () => [{ id: projectId, name: 'Remote', path: '/host/repo' }];
  api.annex.ptySpawnShell = vi.fn().mockResolvedValue(undefined);
  api.annex.ptyGetBuffer = vi.fn().mockResolvedValue('');
  api.annex.fileTree = vi.fn().mockResolvedValue([]);
  return api;
}

describe('canvas cards of a remote project’s worktrees (#4669)', () => {
  const gitOperation = vi.fn();
  const fileOperation = vi.fn();
  beforeEach(() => {
    useToastStore.setState({ toasts: [] });
    gitOperation.mockReset().mockResolvedValue(entries);
    fileOperation.mockReset().mockImplementation(async (_sat, _project, request) => {
      if (request.op === 'tree') return [];
      if (request.op === 'read') return { session: 's', data: btoa(request.root ? 'from worktree' : 'from root'), offset: 0, length: request.root ? 13 : 9, total: request.root ? 13 : 9, eof: true, version: 'v' };
      return { supported: false };
    });
    window.clubhouse.annexClient.gitOperation = gitOperation as never;
    window.clubhouse.annexClient.fileOperation = fileOperation as never;
  });

  it('can open only a worktree an agent owns and preserves truncated from bounded replies', async () => {
    expect(openableWorktrees(entries).map((w) => w.agentId)).toEqual(['owner']);
    gitOperation.mockResolvedValueOnce({ entries, truncated: true });
    await expect(listRemoteWorktreesResult('sat', 'project')).resolves.toEqual({ entries, truncated: true });
  });

  const terminal = (cwd: string) => {
    const api = mockApi();
    render(<TerminalCanvasWidget widgetId="t" api={api} metadata={{ projectId, cwd }} onUpdateMetadata={vi.fn()} size={{ width: 500, height: 400 }} />);
    return api.annex.ptySpawnShell as ReturnType<typeof vi.fn>;
  };

  it.each(['/host/wt', '/real/wt'])('opens a host card’s worktree terminal as its owner (%s)', async (cwd) => {
    const spawn = terminal(cwd);
    await waitFor(() => expect(spawn).toHaveBeenCalledWith('sat', 'canvas-widget-terminal:t', 'project', 'owner'));
    expect(gitOperation).toHaveBeenCalledWith('sat', 'project', { operation: 'list-worktrees' });
  });

  it('refuses a worktree terminal it can’t place rather than opening the project root', async () => {
    const spawn = terminal('/host/loose');
    await waitFor(() => expect(useToastStore.getState().toasts[0]?.message).toContain('open that worktree'));
    expect(spawn).not.toHaveBeenCalled();
  });

  it('opens an unowned host worktree terminal via opaque worktreeId when the host provides one (#4669)', async () => {
    const looseId = `wt_${'d'.repeat(24)}`;
    gitOperation.mockResolvedValue([
      { path: '~/repo', displayPath: '~/repo', label: 'repo', branch: 'main', isBare: false, isMain: true, worktreeId: `wt_${'e'.repeat(24)}` },
      { path: '/host/loose', displayPath: '~/loose', label: 'loose', branch: 'loose-branch', isBare: false, isMain: false, worktreeId: looseId },
    ]);
    const spawn = terminal('/host/loose');
    await waitFor(() => expect(spawn).toHaveBeenCalledWith('sat', 'canvas-widget-terminal:t', 'project', undefined, looseId));
  });

  it('lists unowned host worktrees in the remote TerminalCanvasWidget picker keyed by worktreeId (#4669)', async () => {
    const looseId = `wt_${'f'.repeat(24)}`;
    gitOperation.mockResolvedValue({
      entries: [
        { path: '~/repo', displayPath: '~/repo', label: 'repo', branch: 'main', isBare: false, isMain: true, worktreeId: `wt_${'0'.repeat(24)}` },
        { path: '~/loose', displayPath: '~/loose', label: 'loose', branch: 'loose-branch', isBare: false, isMain: false, worktreeId: looseId },
      ],
      truncated: false,
    });
    const update = vi.fn();
    render(<TerminalCanvasWidget widgetId="t2" api={mockApi()} metadata={{ projectId }} onUpdateMetadata={update} size={{ width: 500, height: 400 }} />);
    fireEvent.click(await screen.findByText('loose'));
    expect(update).toHaveBeenCalledWith({ cwd: '__remote__', shellAgentId: null, worktreeId: looseId });
  });

  it('sends a remote card’s binary input to the host unconverted', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    window.clubhouse.annexClient.ptyInputBinary = send as never;
    const spawn = terminal('/host/wt');
    await waitFor(() => expect(spawn).toHaveBeenCalled());
    await screen.findByTestId('shell');
    const report = `\x1b[M ${String.fromCharCode(0xe8)}!`;
    shellIo.current!.writeBinary!('canvas-widget-terminal:t', report);
    expect(send).toHaveBeenCalledWith('sat', 'canvas-widget-terminal:t', report);
  });

  const viewer = (metadata: CanvasWidgetMetadata, onUpdateMetadata = vi.fn()) => {
    render(<FileViewerCanvasWidget widgetId="f" api={mockApi()} metadata={metadata} onUpdateMetadata={onUpdateMetadata} size={{ width: 500, height: 400 }} />);
    return onUpdateMetadata;
  };
  const reads = () => fileOperation.mock.calls.map((c) => c[2]).filter((r) => r.op === 'read');

  it('offers the host’s root and agent worktrees', async () => {
    const update = viewer({ projectId });
    const select = await screen.findByRole('combobox', { name: 'Switch worktree root' });
    expect(Array.from(select.querySelectorAll('option'), (o) => o.textContent)).toEqual(['/ (main) [main]', 'wt [agent-branch]']);
    fireEvent.change(select, { target: { value: '/host/wt' } });
    expect(update).toHaveBeenCalledWith({ rootPath: '/host/wt', filePath: null });
  });

  it('reads a worktree file on the host through the owning agent', async () => {
    viewer({ projectId, rootPath: '/host/wt', filePath: 'a.ts' });
    expect(await screen.findByTestId('editor')).toHaveTextContent('from worktree');
    expect(reads()).toEqual([expect.objectContaining({ path: 'a.ts', root: '/host/wt', agentId: 'owner' })]);
  });

  it.each([['an unowned worktree', async () => entries], ['a host that can’t list', async () => { throw new Error('HTTP 404'); }]])('reads nothing for %s', async (_label, list) => {
    gitOperation.mockImplementation(list);
    viewer({ projectId, rootPath: '/host/loose', filePath: 'a.ts' });
    expect(await screen.findByRole('alert')).toHaveTextContent('open that worktree');
    expect(fileOperation).not.toHaveBeenCalled();
  });
});
