import React from 'react';
import { act, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { CanvasWidgetComponentProps } from '../../../../shared/plugin-types';
import { TerminalCanvasWidget } from './TerminalCanvasWidget';

vi.mock('../../../features/terminal/ShellTerminal', () => ({ ShellTerminal: () => <div /> }));
vi.mock('../../../hooks/useRemoteProject', () => ({ useRemoteProject: () => ({ isRemote: false }) }));
afterEach(() => vi.restoreAllMocks());

it.each([false, true])('retains shells on unmount and cancels pending lookup (resolved first: %s)', async (resolvedFirst) => {
  let resolve!: (buffer: string) => void;
  const kill = vi.fn();
  const spawnShell = vi.fn();
  vi.spyOn(window.clubhouse.pty, 'kill').mockImplementation(kill);
  vi.spyOn(window.clubhouse.pty, 'spawnShell').mockImplementation(spawnShell);
  vi.spyOn(window.clubhouse.pty, 'getBuffer').mockImplementation(() => new Promise<string>((done) => { resolve = done; }));
  vi.spyOn(window.clubhouse.pty, 'onExit').mockReturnValue(vi.fn());
  const props = {
    widgetId: 'terminal', metadata: { cwd: '/project', projectId: 'project' },
    api: { context: { mode: 'app' }, projects: { list: () => [] } },
    onUpdateMetadata: vi.fn(), size: { width: 480, height: 360 },
  } as unknown as CanvasWidgetComponentProps;
  const view = render(<TerminalCanvasWidget {...props} />);
  if (resolvedFirst) await act(async () => { resolve('existing shell output'); });
  view.unmount();
  if (!resolvedFirst) await act(async () => { resolve(''); });
  expect(kill).not.toHaveBeenCalled();
  expect(spawnShell).not.toHaveBeenCalled();
});
