/**
 * The shell session shared by the Terminal project tab and the Terminal canvas
 * card: its status, the spawn / attach / exit / restart lifecycle, and the pane
 * body that mounts the terminal.
 *
 * Each host says how to reach its shell (local PTY, plugin API or a satellite),
 * what makes a late reply stale and how to report a failure. The chrome around
 * the pane stays with the host.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';

export type ShellStatus = 'starting' | 'running' | 'exited';

export function shellStatusLabel(status: ShellStatus, exitCode: number | null): string {
  if (status === 'starting') return 'Starting';
  if (status === 'running') return 'Running';
  return `Exited${exitCode !== null ? ` (${exitCode})` : ''}`;
}

/** Text color of a written status. */
export function shellStatusTextClass(status: ShellStatus): string {
  return status === 'exited' ? 'text-ctp-red' : 'text-ctp-overlay1';
}

/** Fill or outline of a status dot; only a non-zero exit reads as an error. */
export function shellStatusDotClass(status: ShellStatus, exitCode: number | null): string {
  if (status === 'running') return 'bg-ctp-success';
  if (status === 'exited') return exitCode ? 'bg-ctp-error' : 'border border-ctp-overlay0';
  return 'border border-ctp-info';
}

const alwaysCurrent = (): boolean => true;

export interface ShellStartOptions {
  /** Starts, or reattaches to, the shell. */
  run: () => Promise<void>;
  /** False once the reply belongs to a target or connection no longer shown. */
  isCurrent?: () => boolean;
  /** A current start succeeded. */
  onStarted?: () => void;
  /** Told of every failure, stale ones included. */
  onError: (error: unknown) => void;
}

export interface ShellAttachOptions {
  getBuffer: () => Promise<string>;
  isCurrent: () => boolean;
  /** The shell was still alive and is shown again. */
  onAlive: () => void;
  /** There is no output to reattach to; the host starts a shell. */
  onMissing: () => void;
}

export interface ShellRestartOptions {
  sessionId: string;
  kill: () => Promise<void>;
  start: () => Promise<void>;
  isCurrent?: () => boolean;
  /** Without it a failure rejects the returned promise. */
  onError?: (error: unknown) => void;
}

/** State and lifecycle of the shell(s) one mounted view shows. Every function returned is stable. */
export function useShellSession() {
  const [status, setStatus] = useState<ShellStatus>('starting');
  const [exitCode, setExitCode] = useState<number | null>(null);
  /** Bumped per successful start, to remount the terminal and replay the new shell. */
  const [generation, setGeneration] = useState(0);
  /** Sessions this view has already started or reattached to. */
  const startedRef = useRef(new Set<string>());

  const remember = useCallback((sessionId: string) => { startedRef.current.add(sessionId); }, []);
  const forget = useCallback((sessionId: string) => { startedRef.current.delete(sessionId); }, []);

  /** Shows a remembered session as running again, without asking for it. */
  const resume = useCallback((sessionId: string): boolean => {
    if (!startedRef.current.has(sessionId)) return false;
    setStatus('running');
    return true;
  }, []);

  const markStarting = useCallback(() => setStatus('starting'), []);

  const markExited = useCallback((code: number) => {
    setStatus('exited');
    setExitCode(code);
  }, []);

  const start = useCallback(async ({ run, isCurrent = alwaysCurrent, onStarted, onError }: ShellStartOptions) => {
    setStatus('starting');
    setExitCode(null);
    try {
      await run();
      if (isCurrent()) {
        onStarted?.();
        setGeneration((previous) => previous + 1);
        setStatus('running');
      }
    } catch (error) {
      onError(error);
      if (isCurrent()) setStatus('exited');
    }
  }, []);

  const attach = useCallback(({ getBuffer, isCurrent, onAlive, onMissing }: ShellAttachOptions) => {
    void getBuffer().then((buffer) => {
      if (!isCurrent()) return;
      if (buffer && buffer.length > 0) {
        setStatus('running');
        onAlive();
      } else {
        onMissing();
      }
    });
  }, []);

  const restart = useCallback(async ({ sessionId, kill, start: startAgain, isCurrent = alwaysCurrent, onError }: ShellRestartOptions) => {
    startedRef.current.delete(sessionId);
    try {
      await kill();
      if (isCurrent()) await startAgain();
    } catch (error) {
      if (!onError) throw error;
      onError(error);
    }
  }, []);

  return { status, exitCode, generation, remember, forget, resume, markStarting, markExited, start, attach, restart };
}

/**
 * Subscribes to the shell's exit. `subscribe` returns its unsubscribe, or
 * nothing when there is no shell yet; a new `subscribe` identity resubscribes.
 */
export function useShellExit(
  subscribe: (onExit: (exitCode: number) => void) => (() => void) | undefined,
  markExited: (exitCode: number) => void,
): void {
  useEffect(() => subscribe(markExited), [subscribe, markExited]);
}

interface TerminalSessionPaneProps<P extends object> {
  status: ShellStatus;
  /** The terminal surface: `ShellTerminal`, or the plugin API's. */
  Terminal: React.ComponentType<P>;
  terminalProps: P;
  /** A new key remounts the terminal, replaying its buffer. */
  replayKey: React.Key;
}

/** The pane body: the terminal, or a placeholder until its shell has started. */
export function TerminalSessionPane<P extends object>({ status, Terminal, terminalProps, replayKey }: TerminalSessionPaneProps<P>) {
  return (
    <div className="flex-1 min-h-0">
      {status !== 'starting' ? (
        React.createElement(Terminal, { ...terminalProps, key: replayKey })
      ) : (
        <div className="flex items-center justify-center h-full text-ctp-overlay1 text-xs">
          Starting terminal
        </div>
      )}
    </div>
  );
}
