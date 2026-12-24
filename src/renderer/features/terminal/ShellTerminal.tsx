import { useRef, useState } from 'react';
import type { Terminal } from '@xterm/xterm';
import type { WindowsPtyInfo } from '../../../shared/windows-pty';
import { useRemoteTerminalDrop } from './useRemoteTerminalDrop';
import { DropHint, PtyTerminalFrame, RemoteDropStatus, usePtyTerminal, type TerminalIO } from './usePtyTerminal';
import { localWindowsPtyOptions } from './windows-pty';

export type { TerminalIO };

interface Props {
  sessionId: string;
  focused?: boolean;
  /** Another computer's PTY; this one's when absent. */
  io?: TerminalIO;
  /**
   * With `io`: xterm's `windowsPty` hint for the remote PTY, when its machine
   * is Windows (#2352).
   */
  remoteWindowsPty?: WindowsPtyInfo;
}

export function ShellTerminal({ sessionId, focused, io, remoteWindowsPty }: Props) {
  const pty: TerminalIO = io ?? window.clubhouse.pty;
  const ptyRef = useRef(pty);
  ptyRef.current = pty;
  const [dropRefusedFor, setDropRefusedFor] = useState<string | null>(null);
  const dropHost = io?.fileDropHost?.();
  const remoteDrop = useRemoteTerminalDrop(dropHost, sessionId, io, () => ptyRef.current === io && io?.fileDropHost?.() === dropHost);

  // Intercept Shift+Enter and Ctrl+Enter to insert a newline instead of
  // executing the command.  We write a literal newline (\n) to the PTY —
  // most shells (zsh, bash, fish) treat this as a line continuation when
  // the input is incomplete, and PSReadLine on Windows handles it natively.
  const onAttach = (term: Terminal): undefined => {
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type === 'keydown' && ev.key === 'Enter' && (ev.shiftKey || ev.ctrlKey)) {
        ptyRef.current.write(sessionId, '\n');
        return false; // prevent xterm from emitting \r
      }
      return true;
    });
    return undefined;
  };

  const terminal = usePtyTerminal({
    sessionId,
    surface: 'shell',
    io: pty,
    remote: !!io,
    identity: [sessionId],
    focused,
    windowsPty: io ? remoteWindowsPty : localWindowsPtyOptions().windowsPty,
    onAttach,
    dropFiles: io ? (files) => { if (dropHost) void remoteDrop.drop(files); else setDropRefusedFor(sessionId); } : undefined,
  });

  return (
    <PtyTerminalFrame terminal={terminal} testId="shell-terminal">
      {io && <RemoteDropStatus drop={remoteDrop} />}
      {io && dropRefusedFor === sessionId && (
        <div role="status" className="absolute bottom-2 left-1/2 -translate-x-1/2 px-4 py-2 rounded-lg bg-surface-0/90 text-ctp-subtext0 text-xs font-medium shadow-lg z-raised pointer-events-none">
          File drop is not supported on remote agents
        </div>
      )}
      {terminal.drop.isDragOver && <DropHint text={io ? dropHost ? 'Drop to upload on supported hosts' : 'File drop not supported on remote' : 'Drop to insert path'} />}
    </PtyTerminalFrame>
  );
}
