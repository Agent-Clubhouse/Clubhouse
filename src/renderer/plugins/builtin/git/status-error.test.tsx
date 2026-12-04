import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SidebarPanel, MainPanel } from './main';
import { GitCanvasWidget } from './GitCanvasWidget';
import { gitStateFor } from './state';
import { createMockAPI } from '../../testing';
import type { GitInfo } from '../../../../shared/types';

const state = gitStateFor(JSON.stringify(['p4457', undefined, '/status-error', undefined]));
const clean: GitInfo = { hasGit: true, branch: 'main', branches: ['main'], status: [], log: [], remote: 'origin', ahead: 0, behind: 0, stashCount: 0, hasConflicts: false };
const api = () => createMockAPI({
  context: { mode: 'project', projectId: 'p4457', projectPath: '/status-error' },
  projects: { list: () => [{ id: 'p4457', name: 'Project', path: '/status-error' }], getActive: () => null },
});
beforeEach(() => { state.reset(); vi.spyOn(window.clubhouse.git, 'log').mockResolvedValue([]); });
afterEach(() => { cleanup(); state.reset(); });

describe('unavailable Git status', () => {
  it.each(['panel', 'canvas', 'main'] as const)('shows the failed read and retries without claiming a clean tree (%s)', async view => {
    const failed: GitInfo = { ...clean, branch: '', statusError: 'too_large' };
    const read = vi.spyOn(window.clubhouse.git, 'info').mockResolvedValue(clean);
    if (view === 'main') state.setGitInfo(failed);
    else read.mockResolvedValueOnce(failed);
    if (view === 'canvas') render(<GitCanvasWidget widgetId="w" api={api()} metadata={{ projectId: 'p4457' }} onUpdateMetadata={vi.fn()} size={{ width: 800, height: 600 }} />);
    else if (view === 'panel') render(<SidebarPanel api={api()} />);
    else render(<MainPanel api={api()} />);
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't read git status");
    expect(screen.queryByText('Working tree clean')).not.toBeInTheDocument();
    if (view === 'panel') {
      expect(screen.getByTitle('Push')).toBeDisabled(); expect(screen.getByTitle('Pull')).toBeDisabled();
    }
    fireEvent.click(screen.getByRole('button', { name: 'Retry git status' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    if (view === 'canvas') expect(screen.getByText('Working tree clean')).toBeInTheDocument();
    if (view === 'panel') {
      expect(screen.getByTitle('Push')).toBeEnabled(); expect(screen.getByTitle('Pull')).toBeEnabled();
    }
    expect(read).toHaveBeenCalledTimes(view === 'main' ? 1 : 2);
  });
});
