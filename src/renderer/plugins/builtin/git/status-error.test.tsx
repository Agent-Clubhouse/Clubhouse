import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { GitCanvasWidget } from './GitCanvasWidget';
import { createMockAPI } from '../../testing';
import type { GitInfo } from '../../../../shared/types';

const clean: GitInfo = { hasGit: true, branch: 'main', branches: ['main'], status: [], log: [], remote: 'origin', ahead: 0, behind: 0, stashCount: 0, hasConflicts: false };
const api = () => createMockAPI({
  context: { mode: 'project', projectId: 'p4457', projectPath: '/status-error' },
  projects: { list: () => [{ id: 'p4457', name: 'Project', path: '/status-error' }], getActive: () => null },
});
afterEach(() => { cleanup(); });

describe('unavailable Git status', () => {
  it('shows the failed read and retries without claiming a clean tree', async () => {
    const read = vi.spyOn(window.clubhouse.git, 'info').mockResolvedValue(clean);
    read.mockResolvedValueOnce({ ...clean, branch: '', statusError: 'too_large' });
    render(<GitCanvasWidget widgetId="w" api={api()} metadata={{ projectId: 'p4457' }} onUpdateMetadata={vi.fn()} size={{ width: 800, height: 600 }} />);
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't read git status");
    expect(screen.queryByText('Working tree clean')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry git status' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(screen.getByText('Working tree clean')).toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(2);
  });
});
