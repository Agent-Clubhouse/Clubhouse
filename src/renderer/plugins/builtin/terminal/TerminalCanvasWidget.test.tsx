import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { TerminalCanvasWidget } from './TerminalCanvasWidget';
import { createMockAPI } from '../../testing';
import { useToastStore } from '../../../stores/toastStore';

vi.mock('../../../features/terminal/ShellTerminal', () => ({ ShellTerminal: () => <div data-testid="shell" /> }));

const projectId = 'remote||sat||project';

function setup(spawn = vi.fn().mockResolvedValue(undefined)) {
  const api = createMockAPI();
  api.context = { ...api.context, mode: 'project', projectId };
  api.projects.list = () => [{ id: projectId, name: 'Remote', path: '/remote' }];
  api.annex.ptySpawnShell = spawn;
  api.annex.ptyGetBuffer = vi.fn().mockResolvedValue('');
  render(<TerminalCanvasWidget widgetId="test" api={api} metadata={{ projectId, cwd: '/remote' }} onUpdateMetadata={vi.fn()} size={{ width: 500, height: 400 }} />);
  return spawn;
}

describe('remote terminal canvas spawn', () => {
  beforeEach(() => useToastStore.setState({ toasts: [] }));

  it('starts the shell on the selected computer', async () => {
    const spawn = setup();
    await waitFor(() => expect(screen.getByTestId('canvas-terminal-status')).toHaveTextContent('Running'));
    expect(spawn).toHaveBeenCalledWith('sat', 'canvas-widget-terminal:test', 'project', undefined);
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('shows a failed shell request and does not report running', async () => {
    setup(vi.fn().mockRejectedValue(new Error('Computer disconnected')));
    await waitFor(() => expect(screen.getByTestId('canvas-terminal-status')).toHaveTextContent('Exited'));
    expect(useToastStore.getState().toasts[0]?.message).toContain('Could not open terminal: Computer disconnected');
    expect(screen.getByTestId('canvas-terminal-status')).not.toHaveTextContent('Running');
  });
});
