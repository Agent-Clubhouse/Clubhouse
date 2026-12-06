import React from 'react';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { PtyBufferSnapshot } from '../../../../shared/pty-snapshot';

interface MockTerm {
  writes: string[];
  cols: number;
  rows: number;
  dispose: ReturnType<typeof vi.fn>;
  resize: ReturnType<typeof vi.fn>;
  write: ReturnType<typeof vi.fn>;
  open: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
}

const createdTerms: MockTerm[] = [];
const HOST_FITTED_SIZE = { cols: 88, rows: 24 };
const SPAWN_DEFAULT_SIZE = { cols: 120, rows: 30 };

vi.mock('@xterm/xterm', () => {
  class Terminal {
    writes: string[] = [];
    loadAddon = vi.fn();
    open = vi.fn();
    write = vi.fn((data: string, callback?: () => void) => {
      if (data) this.writes.push(data);
      callback?.();
    });
    resize = vi.fn((cols: number, rows: number) => {
      this.cols = cols;
      this.rows = rows;
    });
    focus = vi.fn();
    dispose = vi.fn();
    onData = vi.fn().mockReturnValue({ dispose: vi.fn() });
    onBinary = vi.fn().mockReturnValue({ dispose: vi.fn() });
    onScroll = vi.fn().mockReturnValue({ dispose: vi.fn() });
    scrollToBottom = vi.fn();
    buffer = {
      active: { viewportY: 0, baseY: 0 },
      onBufferChange: vi.fn().mockReturnValue({ dispose: vi.fn() }),
    };
    attachCustomKeyEventHandler = vi.fn();
    options: Record<string, unknown> = {};
    cols = 80;
    rows = 24;
    constructor() {
      createdTerms.push(this);
    }
  }
  return { Terminal };
});

vi.mock('@xterm/addon-fit', () => {
  class FitAddon {
    fit = vi.fn(() => {
      const term = createdTerms[createdTerms.length - 1];
      if (term) {
        term.cols = HOST_FITTED_SIZE.cols;
        term.rows = HOST_FITTED_SIZE.rows;
      }
    });
    proposeDimensions = vi.fn(() => ({ ...HOST_FITTED_SIZE }));
  }
  return { FitAddon };
});

vi.mock('../../../features/terminal/clipboard', () => ({
  attachClipboardHandlers: () => () => {},
}));

import { MainPanel } from './main';
import { terminalState, makeSessionId } from './state';
import { ShellTerminal } from '../../../features/terminal/ShellTerminal';
import { createMockAPI } from '../../testing';
import { useAnnexClientStore } from '../../../stores/annexClientStore';

async function flushFrames(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('Terminal restart behavioral regression', () => {
  let widthSpy: ReturnType<typeof vi.spyOn>;
  let heightSpy: ReturnType<typeof vi.spyOn>;
  let rafSpy: ReturnType<typeof vi.spyOn>;
  let cancelRafSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    terminalState.reset();
    createdTerms.length = 0;
    widthSpy = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(701);
    heightSpy = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(520);
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe = vi.fn();
        disconnect = vi.fn();
      },
    );
  });

  afterEach(() => {
    widthSpy.mockRestore();
    heightSpy.mockRestore();
    rafSpy.mockRestore();
    cancelRafSpy.mockRestore();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(['live', 'post-exit'] as const)(
    'remounts ShellTerminal, drops old scrollback, detaches old listeners, and sends fitted host size on %s restart when spawn resolves in one batch',
    async (mode) => {
      type DataCb = (id: string, data: string, seq?: number) => void;
      type ExitCb = (id: string, code: number) => void;
      type ResizeCb = (id: string, cols: number, rows: number) => void;

      const dataListeners = new Set<DataCb>();
      const exitListeners = new Set<ExitCb>();
      const resizeListeners = new Set<ResizeCb>();
      const panelExitListeners = new Set<(code: number) => void>();

      let generation = 0;
      let snapshot: PtyBufferSnapshot = { data: '', seq: 0, sizes: [] };
      const resizes: Array<{ sessionId: string; cols: number; rows: number }> = [];

      const io = {
        write: vi.fn(),
        resize: vi.fn((sessionId: string, cols: number, rows: number) => {
          resizes.push({ sessionId, cols, rows });
          for (const cb of [...resizeListeners]) cb(sessionId, cols, rows);
        }),
        getBuffer: vi.fn(async () => snapshot.data),
        getBufferSnapshot: vi.fn(async () => snapshot),
        onData: vi.fn((cb: DataCb) => {
          dataListeners.add(cb);
          return () => {
            dataListeners.delete(cb);
          };
        }),
        onExit: vi.fn((cb: ExitCb) => {
          exitListeners.add(cb);
          return () => {
            exitListeners.delete(cb);
          };
        }),
        onResized: vi.fn((cb: ResizeCb) => {
          resizeListeners.add(cb);
          return () => {
            resizeListeners.delete(cb);
          };
        }),
      };

      const api = createMockAPI({
        terminal: {
          spawn: vi.fn(async (sid: string) => {
            generation += 1;
            if (generation === 1) {
              const oldText = 'OLD_SESSION_SCROLLBACK_LINE\r\n';
              snapshot = {
                data: oldText,
                seq: 200,
                sizes: [{ offset: 0, ...SPAWN_DEFAULT_SIZE }],
              };
            } else {
              const newText = 'NEW_SHELL_PROMPT$ ';
              snapshot = {
                data: newText,
                seq: newText.length,
                sizes: [{ offset: 0, ...SPAWN_DEFAULT_SIZE }],
              };
            }
            // Mirrors pty-manager spawnShell(): broadcasts SPAWN_COLS x SPAWN_ROWS immediately.
            for (const cb of [...resizeListeners]) cb(sid, SPAWN_DEFAULT_SIZE.cols, SPAWN_DEFAULT_SIZE.rows);
          }),
          write: vi.fn(),
          resize: vi.fn(),
          kill: vi.fn(async () => {
            snapshot = { data: '', seq: 0, sizes: [] };
          }),
          getBuffer: vi.fn(async () => snapshot.data),
          isBusy: vi.fn(async () => false),
          onData: () => ({ dispose: () => {} }),
          onExit: vi.fn((_sid: string, cb: (code: number) => void) => {
            panelExitListeners.add(cb);
            return {
              dispose: () => {
                panelExitListeners.delete(cb);
              },
            };
          }),
          ShellTerminal: ({ sessionId, focused }: { sessionId: string; focused?: boolean }) =>
            React.createElement(ShellTerminal, { sessionId, focused, io }),
        },
        context: {
          mode: 'project',
          projectId: 'proj-1',
          projectPath: '/project',
        },
      });

      render(<MainPanel api={api} />);
      await waitFor(() => expect(screen.getByTestId('terminal-status')).toHaveTextContent('Running'));
      await flushFrames();

      expect(createdTerms).toHaveLength(1);
      const firstTerm = createdTerms[0];
      expect(firstTerm.writes.join('')).toContain('OLD_SESSION_SCROLLBACK_LINE');
      expect(resizes).toEqual([
        { sessionId: 'terminal:proj-1:project', ...HOST_FITTED_SIZE },
      ]);
      expect(firstTerm.cols).toBe(HOST_FITTED_SIZE.cols);
      expect(firstTerm.rows).toBe(HOST_FITTED_SIZE.rows);

      if (mode === 'post-exit') {
        act(() => {
          for (const cb of panelExitListeners) cb(0);
          for (const cb of exitListeners) cb('terminal:proj-1:project', 0);
        });
        expect(screen.getByTestId('terminal-status')).toHaveTextContent('Exited (0)');
      }

      resizes.length = 0;
      const listenersBeforeRestart = {
        data: dataListeners.size,
        exit: exitListeners.size,
        resize: resizeListeners.size,
      };
      expect(listenersBeforeRestart).toEqual({ data: 1, exit: 1, resize: 1 });

      // Trigger restart; both kill() and spawn() resolve immediately in the same batch.
      fireEvent.click(screen.getByTestId('terminal-restart-btn'));
      await waitFor(() => expect(api.terminal.spawn).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.getByTestId('terminal-status')).toHaveTextContent('Running'));
      await flushFrames();

      // Old ShellTerminal must have unmounted and disposed its xterm + detached listeners.
      expect(firstTerm.dispose).toHaveBeenCalledTimes(1);
      expect(createdTerms).toHaveLength(2);
      expect(dataListeners.size).toBe(1);
      expect(exitListeners.size).toBe(1);
      expect(resizeListeners.size).toBe(1);

      const secondTerm = createdTerms[1];
      expect(secondTerm).not.toBe(firstTerm);

      // New terminal replays only the new buffer — never old scrollback.
      expect(secondTerm.writes.join('')).toContain('NEW_SHELL_PROMPT$ ');
      expect(secondTerm.writes.join('')).not.toContain('OLD_SESSION_SCROLLBACK_LINE');

      // New live output with a seq lower than the previous session's appliedSeq (200) is rendered.
      act(() => {
        for (const cb of dataListeners) cb('terminal:proj-1:project', 'FRESH_AFTER_RESTART\r\n', 40);
      });
      await flushFrames();
      expect(secondTerm.writes.join('')).toContain('FRESH_AFTER_RESTART');

      // First resize sent to the new PTY is the fitted host size, not 120x30.
      expect(resizes[0]).toEqual({
        sessionId: 'terminal:proj-1:project',
        ...HOST_FITTED_SIZE,
      });
      expect(resizes.some((r) => r.cols === SPAWN_DEFAULT_SIZE.cols && r.rows === SPAWN_DEFAULT_SIZE.rows)).toBe(false);
      expect(secondTerm.cols).toBe(HOST_FITTED_SIZE.cols);
      expect(secondTerm.rows).toBe(HOST_FITTED_SIZE.rows);
    },
  );

  it('remounts ShellTerminal and drops stale scrollback on a remote-target restart', async () => {
    const remoteProjectId = 'remote||sat-1||proj-1';
    const expectedSessionId = makeSessionId(remoteProjectId, 'project');
    const prevSatellites = useAnnexClientStore.getState().satellites;
    useAnnexClientStore.setState({
      satellites: [{ id: 'sat-1', state: 'connected', connectionGeneration: 1 }] as never,
    });

    try {
      type DataCb = (id: string, data: string, seq?: number) => void;
      type ExitCb = (id: string, code: number) => void;
      const dataListeners = new Set<DataCb>();
      const exitListeners = new Set<ExitCb>();
      let buffer = '';
      let spawnCount = 0;
      const resizes: Array<{ sessionId: string; cols: number; rows: number }> = [];

      const io = {
        write: vi.fn(),
        resize: vi.fn((sessionId: string, cols: number, rows: number) => {
          resizes.push({ sessionId, cols, rows });
        }),
        getBuffer: vi.fn(async () => buffer),
        onData: vi.fn((cb: DataCb) => {
          dataListeners.add(cb);
          return () => {
            dataListeners.delete(cb);
          };
        }),
        onExit: vi.fn((cb: ExitCb) => {
          exitListeners.add(cb);
          return () => {
            exitListeners.delete(cb);
          };
        }),
      };

      const api = createMockAPI({
        terminal: {
          spawn: vi.fn(async () => {
            spawnCount += 1;
            buffer = spawnCount === 1 ? 'REMOTE_OLD_BUFFER\r\n' : 'REMOTE_NEW_PROMPT$ ';
          }),
          write: vi.fn(),
          resize: vi.fn(),
          kill: vi.fn(async () => {
            buffer = '';
          }),
          getBuffer: vi.fn(async () => buffer),
          isBusy: vi.fn(async () => false),
          onData: () => ({ dispose: () => {} }),
          onExit: vi.fn(() => ({ dispose: () => {} })),
          ShellTerminal: ({ sessionId, focused }: { sessionId: string; focused?: boolean }) =>
            React.createElement(ShellTerminal, { sessionId, focused, io }),
        },
        context: {
          mode: 'project',
          projectId: remoteProjectId,
          projectPath: '__remote__',
        },
      });

      render(<MainPanel api={api} />);
      await waitFor(() => expect(screen.getByTestId('terminal-status')).toHaveTextContent('Running'));
      await flushFrames();

      expect(createdTerms).toHaveLength(1);
      const firstTerm = createdTerms[0];
      expect(firstTerm.writes.join('')).toContain('REMOTE_OLD_BUFFER');
      expect(resizes).toEqual([{ sessionId: expectedSessionId, ...HOST_FITTED_SIZE }]);

      resizes.length = 0;
      fireEvent.click(screen.getByTestId('terminal-restart-btn'));
      await waitFor(() => expect(api.terminal.spawn).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.getByTestId('terminal-status')).toHaveTextContent('Running'));
      await flushFrames();

      expect(firstTerm.dispose).toHaveBeenCalledTimes(1);
      expect(createdTerms).toHaveLength(2);
      expect(dataListeners.size).toBe(1);
      expect(exitListeners.size).toBe(1);

      const secondTerm = createdTerms[1];
      expect(secondTerm.writes.join('')).toContain('REMOTE_NEW_PROMPT$ ');
      expect(secondTerm.writes.join('')).not.toContain('REMOTE_OLD_BUFFER');
      expect(resizes[0]).toEqual({ sessionId: expectedSessionId, ...HOST_FITTED_SIZE });
    } finally {
      useAnnexClientStore.setState({ satellites: prevSatellites });
    }
  });

  it('ignores a stale local first-spawn resolution after switching targets', async () => {
    const resolvers = new Map<string, () => void>();
    const api = createMockAPI({
      terminal: {
        spawn: vi.fn((sid: string) => new Promise<void>((resolve) => {
          resolvers.set(sid, resolve);
        })),
        write: vi.fn(),
        resize: vi.fn(),
        kill: vi.fn(async () => {}),
        getBuffer: vi.fn(async () => ''),
        isBusy: vi.fn(async () => false),
        onData: () => ({ dispose: () => {} }),
        onExit: vi.fn(() => ({ dispose: () => {} })),
        ShellTerminal: ({ sessionId }: { sessionId: string }) =>
          React.createElement('div', { 'data-testid': 'shell-terminal' }, sessionId),
      },
      context: {
        mode: 'project',
        projectId: 'proj-1',
        projectPath: '/project',
      },
    });

    const targetA = { sessionId: makeSessionId('proj-1', 'project'), label: 'Project', cwd: '/project', kind: 'project' as const };
    const targetB = { sessionId: makeSessionId('proj-1', 'agent', 'agent-1'), label: 'Agent 1', cwd: '/wt/a1', kind: 'agent' as const };
    terminalState.setActiveTarget(targetA);

    render(<MainPanel api={api} />);
    await waitFor(() => expect(resolvers.has(targetA.sessionId)).toBe(true));

    // Switch to target B while target A's first spawn is still in flight.
    act(() => {
      terminalState.setActiveTarget(targetB);
    });
    await waitFor(() => expect(resolvers.has(targetB.sessionId)).toBe(true));
    expect(screen.getByTestId('terminal-status')).toHaveTextContent('Starting');

    // Resolving target A's stale spawn must not flip target B to Running or mount B's terminal.
    await act(async () => {
      resolvers.get(targetA.sessionId)!();
    });
    expect(screen.getByTestId('terminal-status')).toHaveTextContent('Starting');
    expect(screen.queryByTestId('shell-terminal')).not.toBeInTheDocument();

    // Resolving target B's own spawn brings target B to Running.
    await act(async () => {
      resolvers.get(targetB.sessionId)!();
    });
    expect(screen.getByTestId('terminal-status')).toHaveTextContent('Running');
    expect(screen.getByTestId('shell-terminal')).toHaveTextContent(targetB.sessionId);
  });
});
