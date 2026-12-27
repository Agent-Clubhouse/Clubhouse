import { useCallback, useEffect, useRef, useMemo, useState } from 'react';
import type { Terminal } from '@xterm/xterm';
import { localWindowsPtyOptions } from '../terminal/windows-pty';
import { useAgentStore } from '../../stores/agentStore';
import { useAnnexClientStore, satellitePtyDataBus } from '../../stores/annexClientStore';
import { parseNamespacedId } from '../../stores/remoteProjectStore';
import { useRemoteTerminalDrop } from '../terminal/useRemoteTerminalDrop';
import { isTerminalAtBottom } from '../terminal/useTerminalFit';
import { DropHint, PtyTerminalFrame, RemoteDropStatus, usePtyTerminal, type TerminalIO } from '../terminal/usePtyTerminal';
import { attachInlineFrameGuard, detachInlineFrameGuard } from '../terminal/inline-frame';
import { windowsPtyForHost } from '../../../shared/annex-pty';
import { ptyResize } from '../../services/project-proxy';
import { rendererLog } from '../../plugins/renderer-logger';
import { textRole } from '../../components/typography';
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

/**
 * The PTY of an agent on another computer, through the Annex client. Input for
 * another agent, like a paste that ends after the view moved on, is dropped.
 */
function satellitePtyIO(agentId: string, satelliteId: string, remoteAgentId: string): TerminalIO {
  const annex = () => useAnnexClientStore.getState();
  return {
    write: (id, data) => { if (id === agentId) void annex().sendPtyInput(satelliteId, remoteAgentId, data); },
    writeBinary: (id, data) => { if (id === agentId) void annex().sendPtyBinary(satelliteId, remoteAgentId, data); },
    resize: ptyResize,
    getBuffer: () => annex().requestPtyBufferSnapshot(satelliteId, remoteAgentId).then((snapshot) => snapshot.data),
    // The controller's cache of the satellite's screen; queued live chunks are
    // trimmed against its seq like the local path (#2324).
    getBufferSnapshot: () => annex().requestPtyBufferSnapshot(satelliteId, remoteAgentId),
    onData: (callback) => satellitePtyDataBus.on((incomingSatId, incomingAgentId, data, seq) => {
      if (incomingSatId === satelliteId && incomingAgentId === remoteAgentId) callback(agentId, data, seq);
    }),
    // A remote agent's exit and resizes have no event here.
    onExit: () => () => {},
  };
}

export function AgentTerminal({ agentId, focused, zoneThemeId }: Props) {
  const remoteParts = useMemo(() => parseNamespacedId(agentId), [agentId]);
  const isRemote = remoteParts !== null;
  const io = useMemo(() => (remoteParts ? satellitePtyIO(agentId, remoteParts.satelliteId, remoteParts.agentId) : window.clubhouse.pty), [agentId, remoteParts]);
  const dropHost = useAnnexClientStore(s => remoteParts ? s.satellites.find(sat => sat.id === remoteParts.satelliteId)?.fingerprint : undefined);
  const remoteDrop = useRemoteTerminalDrop(dropHost, remoteParts?.agentId ?? agentId, agentId);
  // A remote PTY may be ConPTY on a Windows satellite (#2352).
  const remotePtyHost = useAnnexClientStore((s) => remoteParts
    ? s.satellites.find((sat) => sat.id === remoteParts.satelliteId)?.snapshot?.ptyHost
    : undefined);
  // An idle PTY sends nothing on reconnect: rebuild its replay without
  // requiring the user to navigate away and back.
  const remoteConnected = useAnnexClientStore((s) => remoteParts
    ? s.satellites.find((sat) => sat.id === remoteParts.satelliteId)?.state === 'connected'
    : false);

  const resuming = useAgentStore((s) => s.agents[agentId]?.resuming);
  const clearResuming = useAgentStore((s) => s.clearResuming);

  // Tracks the latest `focused` prop so long-lived effects (blur watchdog,
  // post-reflow refocus calls) can read it without re-running on every
  // focus-prop flip, which would otherwise tear down and rebuild the xterm
  // listeners and lose input mid-session.
  const focusedRef = useRef(!!focused);
  useEffect(() => { focusedRef.current = !!focused; }, [focused]);
  /** Several things below can drop focus from the helper textarea; the active pane takes it back. */
  const refocus = (term: Terminal) => { if (focusedRef.current) term.focus(); };

  // Debounce timer that detects when PTY output settles after a resume replay
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const attachTerminal = (term: Terminal) => {
    // Inline TUIs (Copilot, Claude Code) must not leave a stale frame copy
    // when the terminal narrows (#2359).
    attachInlineFrameGuard(term);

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
    const helperTextarea = containerRef.current!.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea');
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
    return () => {
      helperTextarea?.removeEventListener('blur', onHelperBlur);
      detachInlineFrameGuard(term);
    };
  };

  const terminal = usePtyTerminal({
    sessionId: agentId,
    surface: 'agent',
    io,
    remote: isRemote,
    identity: [agentId, remoteParts, remoteConnected],
    focused,
    zoneThemeId,
    terminalOptions: () => ({
      scrollback: 10_000,
      ...(isRemote ? {} : localWindowsPtyOptions()),
    }),
    windowsPty: isRemote ? windowsPtyForHost(remotePtyHost) : localWindowsPtyOptions().windowsPty,
    // Routes a remote agent's resize through the Annex client, not local IPC
    onResize: ptyResize,
    onAttach: attachTerminal,
    // Large writes (the buffer can approach the 2MB MAX_BUFFER_SIZE cap in
    // pty-manager) can stall the renderer long enough that focus is
    // dropped before the user sees a ready terminal.
    onReplayed: refocus,
    onReplayFailed: (err) => rendererLog(SCROLL_LOG_NS, 'error', `Buffer replay failed (${isRemote ? 'remote/annex' : 'local'})`, {
      meta: { agentId, error: err instanceof Error ? err.message : String(err) },
    }),
    onExit: () => rendererLog(SCROLL_LOG_NS, 'info', 'PTY exited, resetting terminal state', {
      meta: { agentId, isRemote: false },
    }),
    // Mutating xterm options re-renders internals, so typing doesn't silently
    // stop after a theme swap.
    onAppearanceApplied: refocus,
    reapplyFontKey: remoteConnected,
    onPasteImage: remoteParts
      ? (image) => { void useAnnexClientStore.getState().sendClipboardImage(remoteParts.satelliteId, remoteParts.agentId, image.base64, image.mimeType); }
      : undefined,
    // This computer's paths don't exist on a remote agent's, so it gets the files themselves.
    dropFiles: isRemote ? (files) => { void remoteDrop.drop(files); } : undefined,
  });
  const { containerRef, terminalRef, fitControlsRef } = terminal;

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
  }, [agentId, isRemote, remoteConnected, terminal.hostVersion]);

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

    const removeListener = window.clubhouse.pty.onData(
      (id: string, _data: string) => {
        if (id !== agentId) return;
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

  return (
    <PtyTerminalFrame terminal={terminal} testId="agent-terminal">
      {/* Approve/deny for hook-driven permission requests. Remote agents are
          owned by their satellite host, which runs its own queue. */}
      <DurablePermissionPrompt agentId={agentId} />
      {/* Scroll-to-bottom floating button */}
      {isScrolledUp && !resuming && (
        <Tooltip content="Scroll to bottom">
          <button
            data-testid="scroll-to-bottom"
            onClick={handleScrollToBottom}
            className={`absolute top-2 right-2 z-raised flex items-center gap-1 px-2 py-1 rounded-md
              bg-surface-0/90 hover:bg-surface-1 text-ctp-subtext0 hover:text-ctp-text
              ${textRole.compact} ${textRole.emphasis} shadow-lg backdrop-blur-sm transition-all duration-150
              border border-surface-1/50`}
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
          <span className={`${textRole.body} text-ctp-subtext0`}>Resuming session...</span>
        </div>
      )}
      {terminal.drop.isDragOver && <DropHint text={isRemote ? 'Drop to upload on supported hosts' : 'Drop to insert path'} />}
      {isRemote && <RemoteDropStatus drop={remoteDrop} />}
    </PtyTerminalFrame>
  );
}
