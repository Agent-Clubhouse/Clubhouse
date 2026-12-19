import { useCallback, useEffect, useRef, useMemo, useState } from 'react';
import { Terminal, type IWindowsPty } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { localWindowsPtyOptions } from '../terminal/windows-pty';
import { useThemeStore } from '../../stores/themeStore';
import { getTheme } from '../../themes';
import { useClipboardSettingsStore } from '../../stores/clipboardSettingsStore';
import { useAgentStore } from '../../stores/agentStore';
import { useAnnexClientStore, satellitePtyDataBus } from '../../stores/annexClientStore';
import { isRemoteAgentId, parseNamespacedId } from '../../stores/remoteProjectStore';
import { attachClipboardHandlers, type ClipboardImageData } from '../terminal/clipboard';
import { useFileDrop } from '../terminal/useFileDrop';
import { useRemoteTerminalDrop } from '../terminal/useRemoteTerminalDrop';
import { useTerminalFit, isTerminalAtBottom, hasMeasurableSize, type PtySize, type TerminalFitControls } from '../terminal/useTerminalFit';
import { createTerminalRenderDiagnostics, type TerminalRenderDiagnostics } from '../terminal/render-diagnostics';
import { unseenPtySuffix, writeAsync } from '../terminal/pty-stream';
import { writePtySnapshot, type PtyBufferSnapshot } from '../../../shared/pty-snapshot';
import { attachInlineFrameGuard, beginErase, detachInlineFrameGuard, endErase, inlineFrameReplayHooks } from '../terminal/inline-frame';
import { windowsPtyForHost } from '../../../shared/annex-pty';
import { REMOTE_PTY_MAX_SIZE } from '../../../shared/terminal-geometry';
import { ptyResize } from '../../services/project-proxy';
import { rendererLog } from '../../plugins/renderer-logger';
import { Spinner } from '../../components/Spinner';
import { Tooltip } from '../../components/Tooltip';
import { DurablePermissionPrompt } from './DurablePermissionPrompt';

/** How long PTY output must be silent before we consider a resume "done". */
const RESUME_SETTLE_MS = 1500;

const SCROLL_LOG_NS = 'ui:terminal:scroll';

/**
 * Window event that requests the currently-focused AgentTerminal to re-focus
 * its xterm.  Dispatched by the `focus-active-terminal` keyboard shortcut —
 * the user's escape hatch for the "can scroll but can't type" wedge where
 * xterm's hidden helper textarea lost focus (see the blur watchdog below).
 */
export const FOCUS_ACTIVE_TERMINAL_EVENT = 'clubhouse:focus-active-terminal';

/**
 * Minimum previous viewport line required before a jump to line 0 is logged
 * as a suspicious snap-to-top.  Prevents noise when there is little content.
 */
const JUMP_MIN_LINES = 3;

interface Props {
  agentId: string;
  focused?: boolean;
  /** Zone theme ID — when set, terminal uses this theme's colors instead of global. */
  zoneThemeId?: string;
}

export function AgentTerminal({ agentId, focused, zoneThemeId }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  // xterm mounts into this unpadded child of the padded container: FitAddon
  // measures the xterm element's parent, so mounting directly into the padded
  // container counted the padding as terminal space and clipped the last row.
  const xtermHostRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const diagRef = useRef<TerminalRenderDiagnostics | null>(null);
  // False while a mount replays the buffer snapshot: fit triggers must not
  // resize the terminal mid-replay or send a size before the replay is drawn.
  const readyRef = useRef(false);
  // The PTY size the written output was produced at (local PTYs only); a
  // terminal that doesn't own the PTY size renders at it (#2322).
  const ptySizeRef = useRef<PtySize | null>(null);
  // Set from useTerminalFit below; read by long-lived callbacks.
  const fitControlsRef = useRef<TerminalFitControls | null>(null);
  const globalTerminalColors = useThemeStore((s) => s.theme.terminal);
  const hasGradientBg = useThemeStore((s) => s.experimentalGradients && !!s.theme.gradients?.background);
  const terminalColors = useMemo(() => {
    if (zoneThemeId) {
      const zoneTheme = getTheme(zoneThemeId);
      if (zoneTheme) return zoneTheme.terminal;
    }
    return globalTerminalColors;
  }, [zoneThemeId, globalTerminalColors]);
  const effectiveTerminalColors = useMemo(
    () => hasGradientBg && !zoneThemeId ? { ...terminalColors, background: 'transparent' } : terminalColors,
    [terminalColors, hasGradientBg, zoneThemeId],
  );
  const experimentalMonoFont = useThemeStore(
    (s) => s.experimentalGradients ? (s.theme.fonts?.mono ?? s.theme.fontOverride) : undefined,
  );
  const clipboardCompat = useClipboardSettingsStore((s) => s.clipboardCompat);
  const loadClipboard = useClipboardSettingsStore((s) => s.loadSettings);

  const isRemote = isRemoteAgentId(agentId);
  const remoteParts = useMemo(() => isRemote ? parseNamespacedId(agentId) : null, [agentId, isRemote]);
  const dropHost = useAnnexClientStore(s => remoteParts ? s.satellites.find(sat => sat.id === remoteParts.satelliteId)?.fingerprint : undefined);
  const remoteDrop = useRemoteTerminalDrop(dropHost, remoteParts?.agentId ?? agentId, agentId);
  const sendPtyInput = useAnnexClientStore((s) => s.sendPtyInput);
  const sendPtyBinary = useAnnexClientStore((s) => s.sendPtyBinary);
  const sendClipboardImage = useAnnexClientStore((s) => s.sendClipboardImage);
  const requestPtyBufferSnapshot = useAnnexClientStore((s) => s.requestPtyBufferSnapshot);
  // A remote PTY may be ConPTY on a Windows satellite (#2352).
  const remotePtyHost = useAnnexClientStore((s) => remoteParts
    ? s.satellites.find((sat) => sat.id === remoteParts.satelliteId)?.snapshot?.ptyHost
    : undefined);
  // An idle PTY sends nothing on reconnect: rebuild its replay without
  // requiring the user to navigate away and back.
  const remoteConnected = useAnnexClientStore((s) => remoteParts
    ? s.satellites.find((sat) => sat.id === remoteParts.satelliteId)?.state === 'connected'
    : false);

  // Refs for Zustand store methods — prevents terminal destruction/recreation
  // if the store ever returns a new function reference during state updates.
  const sendPtyInputRef = useRef(sendPtyInput);
  sendPtyInputRef.current = sendPtyInput;
  const sendPtyBinaryRef = useRef(sendPtyBinary);
  sendPtyBinaryRef.current = sendPtyBinary;
  const requestPtyBufferSnapshotRef = useRef(requestPtyBufferSnapshot);
  requestPtyBufferSnapshotRef.current = requestPtyBufferSnapshot;

  const resuming = useAgentStore((s) => s.agents[agentId]?.resuming);
  const clearResuming = useAgentStore((s) => s.clearResuming);

  // Tracks the latest `focused` prop so long-lived effects (blur watchdog,
  // post-reflow refocus calls) can read it without re-running on every
  // focus-prop flip, which would otherwise tear down and rebuild the xterm
  // listeners and lose input mid-session.
  const focusedRef = useRef(!!focused);
  useEffect(() => { focusedRef.current = !!focused; }, [focused]);

  // Debounce timer that detects when PTY output settles after a resume replay
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasReceivedDataRef = useRef(false);

  const finishResume = useCallback(() => {
    clearResuming(agentId);
    // Re-fit the terminal to fix rendering glitches from the replay burst.
    // Preserve scroll position — fit() triggers an xterm buffer reflow that
    // can jump the viewport to the top.
    fitControlsRef.current?.refit('resume-settle');
    // fit() reflow can blur xterm's helper textarea; re-focus if this
    // pane is still focused so the user can type immediately after
    // the resume overlay dismisses.
    requestAnimationFrame(() => {
      if (focusedRef.current) terminalRef.current?.focus();
    });
  }, [agentId, clearResuming]);

  useEffect(() => { loadClipboard(); }, [loadClipboard]);

  useEffect(() => {
    if (!containerRef.current || !xtermHostRef.current) return;

    const term = new Terminal({
      theme: effectiveTerminalColors,
      fontFamily: '"SF Mono", "Cascadia Code", "Fira Code", Menlo, monospace',
      fontSize: 13,
      lineHeight: 1.3,
      scrollback: 10_000,
      cursorBlink: true,
      cursorStyle: 'bar',
      allowProposedApi: true,
      allowTransparency: true,
      ...(isRemote ? {} : localWindowsPtyOptions()),
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(xtermHostRef.current);
    // Inline TUIs (Copilot, Claude Code) must not leave a stale frame copy
    // when the terminal narrows (#2359).
    attachInlineFrameGuard(term);
    const diag = createTerminalRenderDiagnostics({ sessionId: agentId, surface: 'agent', remote: isRemote });
    diag.attach(term, fitAddon);
    diagRef.current = diag;

    // Blur watchdog — the "can scroll but can't type" recovery path.
    //
    // xterm.js routes every keystroke through a hidden <textarea> element
    // (.xterm-helper-textarea).  That textarea must hold DOM focus for
    // typing to work.  Several things can blur it with no recovery:
    //   • theme / font option mutations (xterm re-renders internals)
    //   • fitAddon.fit() reflows
    //   • large buffer replays on re-attach
    //   • Copilot CLI / other Ink TUIs enable mouse-tracking CSI
    //     sequences that cause xterm to intercept mousedown as a mouse
    //     report, so clicking the terminal does NOT reliably refocus
    //     the helper textarea
    //
    // When the textarea blurs to nothing (relatedTarget === null) while
    // this pane is still the focused pane in the app and the window
    // still has OS focus, re-focus xterm on the next microtask so we
    // don't fight whatever triggered the blur.  Any legitimate focus
    // move (user tabs or clicks something else) has a non-null
    // relatedTarget and is left alone.
    const helperTextarea = containerRef.current.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea');
    const onHelperBlur = (ev: FocusEvent) => {
      if (ev.relatedTarget) return;
      if (!focusedRef.current) return;
      if (!document.hasFocus()) return;
      queueMicrotask(() => {
        if (terminalRef.current === term && focusedRef.current && document.hasFocus()) {
          term.focus();
        }
      });
    };
    helperTextarea?.addEventListener('blur', onHelperBlur);

    // Replay buffered output, then fit and size the PTY.  The replay goes
    // first so the child's repaint for the new size lands on top of the
    // restored screen instead of being drawn before it (#2321).
    readyRef.current = false;
    const drainPending = async () => {
      while (pendingData.length > 0) {
        const chunks = pendingData.splice(0);
        let batch = '';
        for (const chunk of chunks) {
          diag.replayChunk(chunk.data.length, chunk.seq, appliedSeq);
          batch += takeUnseen(chunk.data, chunk.seq);
        }
        if (batch) await writeAsync(term, batch).catch((): void => undefined); // telemetry-exempt: xterm drops writes past its buffer cap; the replay must still finish
      }
    };
    const finishReplay = () => {
      if (terminalRef.current !== term) return;
      bufferReplayed = true;
      readyRef.current = true;
      // The size owner fits and sizes the PTY; other views of this agent stay
      // at the PTY size the replay left them at.  A hidden or zero-size
      // container is skipped (it would send 80x24 or 2x1) and is sized by the
      // ResizeObserver once it is laid out.
      fitControlsRef.current?.refit('mount');
      // Large writes (buf can approach the 2MB MAX_BUFFER_SIZE cap in
      // pty-manager) can stall the renderer long enough that focus is
      // dropped before the user sees a ready terminal.  Re-focus if
      // this pane is still the focused one.
      if (focusedRef.current) term.focus();
    };
    const restore = async (snapshot: PtyBufferSnapshot) => {
      if (terminalRef.current !== term) return;
      // Resizes from here on happened after main built the snapshot.
      snapshotApplied = true;
      // Each part of the history is written at the PTY size it was drawn at,
      // leaving the terminal at the PTY's current size for queued live data.
      // Without recorded sizes (a satellite's serialized screen) the best
      // guess is this pane's own size, so fit first (the PTY is sized later).
      if (!snapshot.sizes?.length && hasMeasurableSize(containerRef.current)) fitAddon.fit();
      diag.beginReplay(isRemote ? 'remote' : 'local', snapshot.data.length, snapshot.seq >= 0 ? snapshot.seq : undefined);
      await writePtySnapshot(term, snapshot, inlineFrameReplayHooks(term));
      if (terminalRef.current !== term) return;
      diag.snapshotParsed();
      appliedSeq = snapshot.seq;
      const last = snapshot.sizes?.[snapshot.sizes.length - 1];
      if (last && !isRemote) ptySizeRef.current = { cols: last.cols, rows: last.rows };
      await drainPending();
      diag.endReplay();
      if (resizedDuringReplay) ptySizeRef.current = resizedDuringReplay;
      finishReplay();
    };
    const replayFailed = async (err: unknown, source: 'local' | 'remote/annex') => {
      rendererLog(SCROLL_LOG_NS, 'error', `Buffer replay failed (${source})`, {
        meta: { agentId, error: err instanceof Error ? err.message : String(err) },
      });
      if (terminalRef.current !== term) return;
      diag.beginReplay(source === 'local' ? 'local' : 'remote', 0);
      await drainPending();
      diag.endReplay(true);
      finishReplay();
    };

    const replayFrame = requestAnimationFrame(() => {
      term.focus();

      if (!isRemote) {
        // Replay buffered output so switching agents restores the terminal.
        // The snapshot reports the output seq it includes; live chunks queued
        // (or still in flight) for that range are trimmed so data that landed
        // in both the snapshot and the live stream is written only once.
        window.clubhouse.pty.getBufferSnapshot(agentId)
          .then(restore)
          .catch((err: unknown) => replayFailed(err, 'local'));
      } else if (remoteParts) {
        // Remote agents: replay the controller's cache of the satellite's
        // screen, trimming queued live chunks against its seq like the local
        // path (#2324).
        requestPtyBufferSnapshotRef.current(remoteParts.satelliteId, remoteParts.agentId)
          .then((snapshot) => restore(snapshot))
          .catch((err: unknown) => replayFailed(err, 'remote/annex'));
      }
    });

    terminalRef.current = term;
    fitAddonRef.current = fitAddon;

    // Forward user input to PTY (local or remote)
    const inputDisposable = term.onData((data) => {
      if (!isRemote) {
        window.clubhouse.pty.write(agentId, data);
      } else if (remoteParts) {
        sendPtyInputRef.current(remoteParts.satelliteId, remoteParts.agentId, data);
      }
    });

    // Legacy (X10/normal) mouse reports arrive via onBinary, not onData.  The
    // string is binary (one char per byte), so both paths send it over a
    // byte-preserving channel.
    const binaryDisposable = term.onBinary((data) => {
      if (!isRemote) {
        window.clubhouse.pty.writeBinary(agentId, data);
      } else if (remoteParts) {
        sendPtyBinaryRef.current(remoteParts.satelliteId, remoteParts.agentId, data);
      }
    });

    // Gate live PTY data until after the buffer snapshot has been replayed;
    // queue data arriving during fetch to avoid silent data loss.
    let bufferReplayed = false;
    // PTY.RESIZED events that arrive before the snapshot response are already
    // reflected in it; later ones (while queued data drains) are kept here.
    let snapshotApplied = false;
    let resizedDuringReplay: PtySize | null = null;
    const pendingData: Array<{ data: string; seq?: number }> = [];
    // Highest output seq written to the terminal.  -1 until
    // the snapshot arrives, so a failed snapshot fetch drops nothing.
    let appliedSeq = -1;
    const takeUnseen = (data: string, seq: number | undefined): string => {
      const fresh = unseenPtySuffix(data, seq, appliedSeq);
      if (seq !== undefined && seq > appliedSeq) appliedSeq = seq;
      return fresh;
    };
    /**
     * Adopt `ptySizeRef` once the output written so far is parsed.  When
     * narrowing over an inline TUI frame, erase it first (#2359).  Output
     * that arrives meanwhile waits in the batch.
     */
    const applyPtyResize = () => {
      resizing = true;
      term.write('', () => {
        const target = pendingPtySize;
        const finish = () => {
          if (terminalRef.current !== term) return;
          if (target) ptySizeRef.current = target;
          fitControlsRef.current?.syncToPty();
          if (resizeAgain) {
            resizeAgain = false;
            applyPtyResize();
            return;
          }
          resizing = false;
          if (batchedData && !flushScheduled) {
            flushScheduled = true;
            flushId = requestAnimationFrame(flushBatch);
          }
        };
        const erase = target ? beginErase(term, target.cols) : null;
        if (!erase) {
          finish();
          return;
        }
        term.write(erase, () => {
          endErase(term);
          finish();
        });
      });
    };

    let removeDataListener: () => void;
    let removeExitListener: () => void;
    let removeResizedListener: () => void = () => {};

    // Batch PTY data writes using rAF to avoid line-wrap glitches during
    // rapid streaming.  Matches the batching strategy in ShellTerminal.
    let batchedData = '';
    let flushScheduled = false;
    let flushId = 0;

    // While a PTY resize is being applied, live output is held back so the
    // inline-frame erase and the resize land exactly where the size changed.
    let resizing = false;
    let resizeAgain = false;
    let pendingPtySize: PtySize | null = null;

    const flushBatch = () => {
      flushScheduled = false;
      if (resizing) return;
      const batch = batchedData;
      batchedData = '';
      term.write(batch);
    };

    const enqueueWrite = (data: string) => {
      batchedData += data;
      if (!flushScheduled && !resizing) {
        flushScheduled = true;
        flushId = requestAnimationFrame(flushBatch);
      }
    };

    if (!isRemote) {
      // Local PTY: receive from local pty manager
      removeDataListener = window.clubhouse.pty.onData(
        (id: string, data: string, seq?: number) => {
          if (id !== agentId) return;
          if (bufferReplayed) {
            diag.liveChunk(data.length, seq, appliedSeq);
            // Chunks merged in main before the snapshot was taken can still
            // arrive after it — trim anything the snapshot already contained.
            const fresh = takeUnseen(data, seq);
            if (fresh) enqueueWrite(fresh);
          } else {
            pendingData.push({ data, seq });
          }
        }
      );

      // The PTY was resized (by this or another view): output from here on is
      // at the new size.  Write what is batched first, then let a terminal
      // that doesn't drive the size adopt it.
      removeResizedListener = window.clubhouse.pty.onResized?.((id: string, cols: number, rows: number) => {
        if (id !== agentId) return;
        if (!bufferReplayed) {
          if (snapshotApplied) resizedDuringReplay = { cols, rows };
          return;
        }
        // ptySizeRef only changes inside applyPtyResize, so other fit triggers
        // can't resize ahead of the output (and erase) before this point.
        pendingPtySize = { cols, rows };
        if (resizing) {
          // Applied after the current one, at the same point in the output.
          resizeAgain = true;
          return;
        }
        if (flushScheduled) {
          cancelAnimationFrame(flushId);
          flushBatch();
        }
        applyPtyResize();
      }) ?? (() => {});

      removeExitListener = window.clubhouse.pty.onExit(
        (id: string, _exitCode: number) => {
          if (id === agentId && terminalRef.current) {
            diag.ptyExited();
            rendererLog(SCROLL_LOG_NS, 'info', 'PTY exited, resetting terminal state', {
              meta: { agentId, isRemote: false },
            });
            terminalRef.current.write(
              '\x1b[?1049l' + // exit alternate screen buffer
              '\x1b[?25h' +   // show cursor
              '\x1b[0m'       // reset text attributes
            );
          }
        }
      );
    } else {
      // Remote PTY: receive from satellite via WS
      const satId = remoteParts?.satelliteId;
      const origAgentId = remoteParts?.agentId;
      removeDataListener = satellitePtyDataBus.on(
        (incomingSatId: string, incomingAgentId: string, data: string, seq?: number) => {
          if (incomingSatId !== satId || incomingAgentId !== origAgentId) return;
          if (bufferReplayed) {
            diag.liveChunk(data.length, seq, appliedSeq);
            const fresh = takeUnseen(data, seq);
            if (fresh) enqueueWrite(fresh);
          } else {
            pendingData.push({ data, seq });
          }
        }
      );
      removeExitListener = () => {}; // No local exit event for remote agents
    }

    return () => {
      cancelAnimationFrame(replayFrame);
      if (flushScheduled) cancelAnimationFrame(flushId);
      inputDisposable.dispose();
      binaryDisposable.dispose();
      removeDataListener();
      removeExitListener();
      removeResizedListener();
      ptySizeRef.current = null;
      helperTextarea?.removeEventListener('blur', onHelperBlur);
      detachInlineFrameGuard(term);
      diag.dispose();
      if (diagRef.current === diag) diagRef.current = null;
      term.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
    };
  }, [agentId, isRemote, remoteParts, remoteConnected]);

  // The satellite's pty backend can arrive or change (reconnect to an updated
  // satellite) while the terminal stays mounted, so it is applied here rather
  // than at creation.
  useEffect(() => {
    const term = terminalRef.current;
    if (!term || !isRemote) return;
    const windowsPty: IWindowsPty = windowsPtyForHost(remotePtyHost) ?? {};
    if (windowsPty.backend !== term.options.windowsPty?.backend
      || windowsPty.buildNumber !== term.options.windowsPty?.buildNumber) {
      term.options.windowsPty = windowsPty;
    }
  }, [isRemote, remotePtyHost, agentId, remoteParts, remoteConnected]);

  // Focus-aware resize: ResizeObserver, visibilitychange, window focus, pane focus
  // Pass ptyResize so remote agents route resize through the Annex client, not local IPC
  const onFitted = useCallback((trigger: string, cols: number, rows: number, sent: boolean) => {
    diagRef.current?.resize(trigger, cols, rows, sent);
  }, []);
  // A remote agent's terminal requests no more than the remote size limits (#4409); local ones fit as before.
  fitControlsRef.current = useTerminalFit(agentId, terminalRef, fitAddonRef, containerRef, focused, ptyResize, { readyRef, ptySizeRef, onFitted, maxSize: isRemote ? REMOTE_PTY_MAX_SIZE : undefined });

  // ── Scroll-to-bottom tracking ───────────────────────────────────
  // xterm 6 scrolls virtually: `.xterm-viewport` never scrolls (scrollTop
  // stays 0), so scroll state is read from the buffer via the public API.
  // Tracks whether the user is scrolled up so we can show a "scroll to
  // bottom" button, and logs a jump to the top for diagnosing snap-to-top
  // reports.
  const [isScrolledUp, setIsScrolledUp] = useState(false);
  const lastKnownViewportYRef = useRef<number>(0);

  useEffect(() => {
    const term = terminalRef.current;
    if (!term) return;
    lastKnownViewportYRef.current = 0;
    setIsScrolledUp(false);

    const logMeta = { agentId, isRemote };

    const onScroll = () => {
      const { viewportY, baseY } = term.buffer.active;
      const atBottom = isTerminalAtBottom(term);
      const lastKnown = lastKnownViewportYRef.current;

      if (viewportY === 0 && lastKnown >= JUMP_MIN_LINES && baseY > 0) {
        rendererLog(SCROLL_LOG_NS, 'info', 'Viewport jumped to top', {
          meta: { ...logMeta, viewportY, baseY, lastKnown },
        });
      }

      lastKnownViewportYRef.current = viewportY;
      setIsScrolledUp(!atBottom);
    };

    const scrollDisposable = term.onScroll(onScroll);
    // Switching to/from the alternate screen changes baseY without a scroll.
    const bufferDisposable = term.buffer.onBufferChange(onScroll);
    return () => {
      scrollDisposable.dispose();
      bufferDisposable.dispose();
    };
  }, [agentId, isRemote, remoteConnected]);

  const handleScrollToBottom = useCallback(() => {
    const term = terminalRef.current;
    if (!term) return;
    term.scrollToBottom();
    lastKnownViewportYRef.current = term.buffer.active.viewportY;
    setIsScrolledUp(false);
  }, []);

  // Resume settle detection: watch PTY data and clear resuming after silence
  useEffect(() => {
    if (!resuming) return;

    hasReceivedDataRef.current = false;

    const removeListener = window.clubhouse.pty.onData(
      (id: string, _data: string) => {
        if (id !== agentId) return;
        hasReceivedDataRef.current = true;

        // Reset the settle timer on each data chunk
        if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
        settleTimerRef.current = setTimeout(() => {
          finishResume();
        }, RESUME_SETTLE_MS);
      }
    );

    // Safety fallback: if no data arrives within 10s, clear the overlay anyway
    const fallbackTimer = setTimeout(() => {
      if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
      finishResume();
    }, 10_000);

    return () => {
      removeListener();
      clearTimeout(fallbackTimer);
      if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
    };
  }, [resuming, agentId, finishResume]);

  // Attach clipboard handlers only when clipboard compatibility is enabled
  useEffect(() => {
    if (!clipboardCompat || !terminalRef.current || !containerRef.current) return;
    const writeData = (data: string) => {
      if (!isRemote) {
        window.clubhouse.pty.write(agentId, data);
      } else if (remoteParts) {
        sendPtyInputRef.current(remoteParts.satelliteId, remoteParts.agentId, data);
      }
    };
    const handleImagePaste = (isRemote && remoteParts)
      ? (image: ClipboardImageData) => {
          sendClipboardImage(remoteParts.satelliteId, remoteParts.agentId, image.base64, image.mimeType);
        }
      : undefined;
    const cleanup = attachClipboardHandlers(terminalRef.current, containerRef.current, writeData, handleImagePaste);
    return cleanup;
  }, [clipboardCompat, agentId, isRemote, remoteParts, sendClipboardImage, remoteConnected]);

  // Live-update theme on existing terminal instances.  Mutating xterm
  // options re-renders internals and can drop focus from the helper
  // textarea; re-focus when this pane is the active one so typing
  // doesn't silently stop after a theme swap.
  useEffect(() => {
    if (terminalRef.current) {
      terminalRef.current.options.theme = effectiveTerminalColors;
      if (focusedRef.current) terminalRef.current.focus();
    }
  }, [effectiveTerminalColors]);

  useEffect(() => {
    if (!terminalRef.current || !experimentalMonoFont) return;
    terminalRef.current.options.fontFamily = experimentalMonoFont;
    if (focusedRef.current) terminalRef.current.focus();
  }, [experimentalMonoFont, remoteConnected]);

  // Keyboard shortcut escape hatch: when the user fires
  // `focus-active-terminal` (default Ctrl/Cmd+Shift+T), the dispatcher in
  // app-event-bridge.ts emits FOCUS_ACTIVE_TERMINAL_EVENT on window.  The
  // active (focused) AgentTerminal re-focuses its xterm.  Multiple
  // AgentTerminal instances mount at once (canvas cards, popouts); only the
  // one with `focused === true` should respond so we don't steal focus.
  useEffect(() => {
    if (!focused) return;
    const onFocusRequest = () => {
      terminalRef.current?.focus();
    };
    window.addEventListener(FOCUS_ACTIVE_TERMINAL_EVENT, onFocusRequest);
    return () => window.removeEventListener(FOCUS_ACTIVE_TERMINAL_EVENT, onFocusRequest);
  }, [focused]);

  const [remoteBanner, setRemoteBanner] = useState<string | null>(null);
  const bannerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showRemoteBanner = useCallback((msg: string) => {
    setRemoteBanner(msg);
    if (bannerTimerRef.current) clearTimeout(bannerTimerRef.current);
    bannerTimerRef.current = setTimeout(() => setRemoteBanner(null), 3000);
  }, []);

  const handleMouseDown = useCallback(() => {
    terminalRef.current?.focus();
  }, []);

  const { isDragOver, handleDragOver, handleDragLeave, handleDrop } = useFileDrop(
    useCallback((data: string) => {
      if (isRemote) {
        // Local file paths don't exist on the remote satellite
        showRemoteBanner('File drop is not supported on remote agents');
        return;
      }
      window.clubhouse.pty.write(agentId, data);
      terminalRef.current?.focus();
    }, [agentId, isRemote, showRemoteBanner]),
    isRemote ? (files => { void remoteDrop.drop(files); }) : undefined
  );

  return (
    <div
      className="relative w-full h-full"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div
        ref={containerRef}
        data-testid="agent-terminal"
        className="w-full h-full overflow-hidden"
        style={{ padding: '8px' }}
        onMouseDown={handleMouseDown}
      >
        <div ref={xtermHostRef} className="w-full h-full" />
      </div>
      {/* Approve/deny for hook-driven permission requests. Remote agents are
          owned by their satellite host, which runs its own queue. */}
      <DurablePermissionPrompt agentId={agentId} />
      {/* Scroll-to-bottom floating button */}
      {isScrolledUp && !resuming && (
        <Tooltip content="Scroll to bottom">
          <button
            data-testid="scroll-to-bottom"
            onClick={handleScrollToBottom}
            className="absolute top-2 right-2 z-raised flex items-center gap-1 px-2 py-1 rounded-md
              bg-surface-0/90 hover:bg-surface-1 text-ctp-subtext0 hover:text-ctp-text
              text-xs font-medium shadow-lg backdrop-blur-sm transition-all duration-150
              border border-surface-1/50"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="6 9 12 15 18 9" />
            </svg>
            Bottom
          </button>
        </Tooltip>
      )}
      {resuming && (
        <div
          data-testid="resume-overlay"
          className="absolute inset-0 flex flex-col items-center justify-center bg-ctp-base/90 z-raised"
        >
          <Spinner size="lg" className="mb-3" />
          <span className="text-sm text-ctp-subtext0">Resuming session...</span>
        </div>
      )}
      {isDragOver && (
        <div className="absolute inset-0 bg-ctp-crust/75 flex items-center justify-center pointer-events-none z-raised">
          <span className="text-ctp-text text-sm font-medium">
            {isRemote ? 'Drop to upload on supported hosts' : 'Drop to insert path'}
          </span>
        </div>
      )}
      {isRemote && remoteDrop.feedback && (
        <div role="status" className="absolute bottom-2 left-2 z-raised bg-surface-0/90 text-xs p-2">
          {remoteDrop.feedback}
          {remoteDrop.canCheck && <button type="button" disabled={remoteDrop.busy} onClick={() => void remoteDrop.checkStatus()} className="ml-2 underline">Check status</button>}
        </div>
      )}
      {remoteBanner && (
        <div
          data-testid="remote-banner"
          className="absolute bottom-2 left-1/2 -translate-x-1/2 px-4 py-2 rounded-lg bg-surface-0/90 text-ctp-subtext0 text-xs font-medium shadow-lg z-raised pointer-events-none"
        >
          {remoteBanner}
        </div>
      )}
    </div>
  );
}
