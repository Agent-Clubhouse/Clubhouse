import type { Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import { localWindowsPtyOptions } from '../terminal/windows-pty';
import { onDevicePixelRatioChange } from '../terminal/dpr-watch';
import { useXtermHost, useXtermAppearance } from '../terminal/useXtermHost';

interface Props {
  agentId: string;
  worktreePath: string;
}

export function UtilityTerminal({ agentId, worktreePath }: Props) {
  const ptyId = `utility_${agentId}`;

  const attachTerminal = (term: Terminal, fitAddon: FitAddon) => {
    requestAnimationFrame(() => {
      fitAddon.fit();
      window.clubhouse.pty.resize(ptyId, term.cols, term.rows);
    });

    // Kill any leftover PTY from a previous mount, then spawn fresh
    window.clubhouse.pty.kill(ptyId).catch(() => {}).then(() => {
      window.clubhouse.pty.spawnShell(ptyId, worktreePath);
    });

    const inputDisposable = term.onData((data) => {
      window.clubhouse.pty.write(ptyId, data);
    });
    // Legacy mouse reports arrive as a binary string — send byte-for-byte.
    const binaryDisposable = term.onBinary((data) => {
      window.clubhouse.pty.writeBinary(ptyId, data);
    });

    // Batch PTY data writes using rAF to avoid line-wrap glitches during
    // rapid output.  Matches the batching strategy in ShellTerminal.
    let batchedData = '';
    let flushScheduled = false;
    let flushId = 0;

    const removeDataListener = window.clubhouse.pty.onData(
      (id: string, data: string) => {
        if (id === ptyId) {
          batchedData += data;
          if (!flushScheduled) {
            flushScheduled = true;
            flushId = requestAnimationFrame(() => {
              const batch = batchedData;
              batchedData = '';
              flushScheduled = false;
              term.write(batch);
            });
          }
        }
      }
    );

    const refit = () => {
      requestAnimationFrame(() => {
        if (fitAddonRef.current) {
          fitAddonRef.current.fit();
          if (terminalRef.current) {
            window.clubhouse.pty.resize(
              ptyId,
              terminalRef.current.cols,
              terminalRef.current.rows
            );
          }
        }
      });
    };
    const resizeObserver = new ResizeObserver(refit);
    resizeObserver.observe(containerRef.current!);
    // Cell size changes with the device pixel ratio (#2326).
    const removeDprListener = onDevicePixelRatioChange(refit);

    return () => {
      if (flushScheduled) cancelAnimationFrame(flushId);
      inputDisposable.dispose();
      binaryDisposable.dispose();
      removeDataListener();
      resizeObserver.disconnect();
      removeDprListener();
      window.clubhouse.pty.kill(ptyId);
    };
  };
  const host = useXtermHost({ terminalOptions: localWindowsPtyOptions, onAttach: attachTerminal }, [ptyId, worktreePath]);
  const { containerRef, xtermHostRef, terminalRef, fitAddonRef } = host;

  useXtermAppearance(host);

  return (
    <div
      ref={containerRef}
      className="w-full h-full overflow-hidden"
      style={{ padding: '8px' }}
    >
      <div ref={xtermHostRef} className="w-full h-full" />
    </div>
  );
}
