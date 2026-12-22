import React from 'react';
import { act, render, renderHook, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  TerminalSessionPane,
  shellStatusDotClass,
  shellStatusLabel,
  shellStatusTextClass,
  useShellExit,
  useShellSession,
} from './TerminalSessionPane';

describe('shell status helpers', () => {
  it('labels each status, naming the exit code when there is one', () => {
    expect(shellStatusLabel('starting', null)).toBe('Starting');
    expect(shellStatusLabel('running', null)).toBe('Running');
    expect(shellStatusLabel('exited', null)).toBe('Exited');
    expect(shellStatusLabel('exited', 0)).toBe('Exited (0)');
    expect(shellStatusLabel('exited', 137)).toBe('Exited (137)');
  });

  it('colors the written status red only once exited', () => {
    expect(shellStatusTextClass('starting')).toBe('text-ctp-overlay1');
    expect(shellStatusTextClass('running')).toBe('text-ctp-overlay1');
    expect(shellStatusTextClass('exited')).toBe('text-ctp-red');
  });

  it('marks the dot as an error only for a non-zero exit', () => {
    expect(shellStatusDotClass('starting', null)).toBe('border border-ctp-info');
    expect(shellStatusDotClass('running', null)).toBe('bg-ctp-success');
    expect(shellStatusDotClass('exited', null)).toBe('border border-ctp-overlay0');
    expect(shellStatusDotClass('exited', 0)).toBe('border border-ctp-overlay0');
    expect(shellStatusDotClass('exited', 1)).toBe('bg-ctp-error');
  });
});

describe('useShellSession start', () => {
  it('runs a current start, remounting the terminal', async () => {
    const onStarted = vi.fn();
    const onError = vi.fn();
    const { result } = renderHook(() => useShellSession());

    await act(() => result.current.start({ run: async () => {}, onStarted, onError }));

    expect(result.current.status).toBe('running');
    expect(result.current.generation).toBe(1);
    expect(onStarted).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('ignores a stale success', async () => {
    const onStarted = vi.fn();
    const { result } = renderHook(() => useShellSession());

    await act(() => result.current.start({ run: async () => {}, isCurrent: () => false, onStarted, onError: vi.fn() }));

    expect(result.current.status).toBe('starting');
    expect(result.current.generation).toBe(0);
    expect(onStarted).not.toHaveBeenCalled();
  });

  it.each([
    { current: true, status: 'exited' },
    { current: false, status: 'starting' },
  ])('reports every failure, exiting only when current=$current', async ({ current, status }) => {
    const failure = new Error('no shell');
    const onError = vi.fn();
    const { result } = renderHook(() => useShellSession());

    await act(() => result.current.start({ run: () => Promise.reject(failure), isCurrent: () => current, onError }));

    expect(onError).toHaveBeenCalledWith(failure);
    expect(result.current.status).toBe(status);
  });

  it('clears the previous exit code', async () => {
    const { result } = renderHook(() => useShellSession());
    act(() => result.current.markExited(2));
    expect(result.current.exitCode).toBe(2);

    await act(() => result.current.start({ run: async () => {}, onError: vi.fn() }));

    expect(result.current.exitCode).toBeNull();
  });
});

describe('useShellSession attach and resume', () => {
  it('reattaches to a shell that still has output', async () => {
    const onAlive = vi.fn();
    const onMissing = vi.fn();
    const { result } = renderHook(() => useShellSession());

    await act(async () => result.current.attach({ getBuffer: async () => '$ ', isCurrent: () => true, onAlive, onMissing }));

    expect(result.current.status).toBe('running');
    expect(onAlive).toHaveBeenCalledTimes(1);
    expect(onMissing).not.toHaveBeenCalled();
  });

  it('asks the host to start when there is no output', async () => {
    const onAlive = vi.fn();
    const onMissing = vi.fn();
    const { result } = renderHook(() => useShellSession());

    await act(async () => result.current.attach({ getBuffer: async () => '', isCurrent: () => true, onAlive, onMissing }));

    expect(onMissing).toHaveBeenCalledTimes(1);
    expect(onAlive).not.toHaveBeenCalled();
  });

  it('drops a stale buffer reply', async () => {
    const onAlive = vi.fn();
    const onMissing = vi.fn();
    const { result } = renderHook(() => useShellSession());

    await act(async () => result.current.attach({ getBuffer: async () => '$ ', isCurrent: () => false, onAlive, onMissing }));

    expect(result.current.status).toBe('starting');
    expect(onAlive).not.toHaveBeenCalled();
    expect(onMissing).not.toHaveBeenCalled();
  });

  it('resumes only a remembered session', () => {
    const { result } = renderHook(() => useShellSession());
    let resumed = true;

    act(() => { resumed = result.current.resume('a'); });
    expect(resumed).toBe(false);
    act(() => {
      result.current.remember('a');
      resumed = result.current.resume('a');
    });
    expect(resumed).toBe(true);
    expect(result.current.status).toBe('running');

    act(() => {
      result.current.forget('a');
      resumed = result.current.resume('a');
    });
    expect(resumed).toBe(false);
  });
});

describe('useShellSession restart', () => {
  it('forgets the session, then kills before starting again', async () => {
    const calls: string[] = [];
    const { result } = renderHook(() => useShellSession());
    result.current.remember('a');

    await act(() => result.current.restart({
      sessionId: 'a',
      kill: async () => { calls.push('kill'); },
      start: async () => { calls.push('start'); },
    }));

    expect(calls).toEqual(['kill', 'start']);
    let resumed = true;
    act(() => { resumed = result.current.resume('a'); });
    expect(resumed).toBe(false);
  });

  it('does not start again when the kill reply is stale', async () => {
    const start = vi.fn(async () => {});
    const { result } = renderHook(() => useShellSession());

    await act(() => result.current.restart({ sessionId: 'a', kill: async () => {}, start, isCurrent: () => false }));

    expect(start).not.toHaveBeenCalled();
  });

  it('hands a refused kill to the host, or rejects without a handler', async () => {
    const failure = new Error('refused');
    const start = vi.fn(async () => {});
    const onError = vi.fn();
    const kill = (): Promise<void> => Promise.reject(failure);
    const { result } = renderHook(() => useShellSession());

    await act(() => result.current.restart({ sessionId: 'a', kill, start, onError }));
    expect(onError).toHaveBeenCalledWith(failure);
    await expect(result.current.restart({ sessionId: 'a', kill, start })).rejects.toBe(failure);
    expect(start).not.toHaveBeenCalled();
  });
});

describe('useShellExit', () => {
  it('records the exit and resubscribes only for a new subscriber', () => {
    let exit: (code: number) => void = () => {};
    const unsubscribe = vi.fn();
    const first = vi.fn((onExit: (code: number) => void) => { exit = onExit; return unsubscribe; });
    const second = vi.fn((): undefined => undefined);

    const { result, rerender, unmount } = renderHook(({ subscribe }) => {
      const session = useShellSession();
      useShellExit(subscribe, session.markExited);
      return session;
    }, { initialProps: { subscribe: first as (onExit: (code: number) => void) => (() => void) | undefined } });

    rerender({ subscribe: first });
    act(() => exit(3));
    expect(result.current.status).toBe('exited');
    expect(result.current.exitCode).toBe(3);
    expect(first).toHaveBeenCalledTimes(1);

    rerender({ subscribe: second });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    unmount();
  });
});

describe('TerminalSessionPane', () => {
  interface SurfaceProps { sessionId: string }

  it('shows a placeholder while starting', () => {
    const Surface = ({ sessionId }: SurfaceProps) => <div data-testid="surface">{sessionId}</div>;
    render(<TerminalSessionPane status="starting" Terminal={Surface} terminalProps={{ sessionId: 'a' }} replayKey={0} />);

    expect(screen.getByText('Starting terminal')).toBeInTheDocument();
    expect(screen.queryByTestId('surface')).not.toBeInTheDocument();
  });

  it.each(['running', 'exited'] as const)('mounts the terminal when %s, remounting on a new replay key', (status) => {
    const mounted = vi.fn();
    const Surface = ({ sessionId }: SurfaceProps) => {
      React.useEffect(() => { mounted(); }, []);
      return <div data-testid="surface">{sessionId}</div>;
    };
    const { rerender } = render(
      <TerminalSessionPane status={status} Terminal={Surface} terminalProps={{ sessionId: 'a' }} replayKey={0} />,
    );
    expect(screen.getByTestId('surface')).toHaveTextContent('a');

    rerender(<TerminalSessionPane status={status} Terminal={Surface} terminalProps={{ sessionId: 'a' }} replayKey={0} />);
    expect(mounted).toHaveBeenCalledTimes(1);
    rerender(<TerminalSessionPane status={status} Terminal={Surface} terminalProps={{ sessionId: 'a' }} replayKey={1} />);
    expect(mounted).toHaveBeenCalledTimes(2);
  });
});
