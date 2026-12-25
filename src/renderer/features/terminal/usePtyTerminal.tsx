/**
 * An xterm attached to a PTY: what the agent and shell terminals share.  It
 * replays the PTY's buffer, follows its live output and size, and sends it
 * input, pastes, drops and this view's size.  The PTY can be on this computer
 * or another one; `TerminalIO` says how to reach it.
 */
import { useCallback, useEffect, useRef, type DependencyList, type ReactNode } from 'react';
import type { ITerminalOptions, IWindowsPty, Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import { useClipboardSettingsStore } from '../../stores/clipboardSettingsStore';
import { writePtySnapshot, type PtyBufferSnapshot } from '../../../shared/pty-snapshot';
import { REMOTE_PTY_MAX_SIZE } from '../../../shared/terminal-geometry';
import { attachClipboardHandlers, type ClipboardImageData } from './clipboard';
import { beginErase, endErase, inlineFrameReplayHooks } from './inline-frame';
import { unseenPtySuffix, isAsciiBinary, writeAsync } from './pty-stream';
import { createTerminalRenderDiagnostics, type TerminalRenderDiagnostics } from './render-diagnostics';
import { useFileDrop } from './useFileDrop';
import type { useRemoteTerminalDrop } from './useRemoteTerminalDrop';
import { useTerminalFit, hasMeasurableSize, type PtySize, type TerminalFitControls } from './useTerminalFit';
import { useXtermHost, useXtermAppearance } from './useXtermHost';

/**
 * Abstraction over terminal I/O operations, allowing a terminal to work
 * with both local PTY (window.clubhouse.pty) and remote Annex terminals.
 */
export interface TerminalIO {
  /** First-party selected remote host; absent custom IO remains unable to receive local file paths. */
  fileDropHost?(): string | undefined;
  write(sessionId: string, data: string): void;
  /**
   * Write a binary string (one char per byte, from xterm `onBinary`) without
   * UTF-8 encoding it.  When absent, only pure-ASCII binary input is sent,
   * via `write`.
   */
  writeBinary?(sessionId: string, data: string): void;
  resize(sessionId: string, cols: number, rows: number): void;
  getBuffer(sessionId: string): Promise<string>;
  /**
   * Buffer plus the output seq it includes.  When provided, live `onData`
   * chunks carrying a seq are trimmed against it so output that landed in both
   * the snapshot and the live stream is written once.  When it also carries
   * `sizes`, each part is replayed at the PTY size it was written at.
   */
  getBufferSnapshot?(sessionId: string): Promise<PtyBufferSnapshot>;
  onData(callback: (id: string, data: string, seq?: number) => void): () => void;
  onExit(callback: (id: string, exitCode: number) => void): () => void;
  /** PTY size changes, sent after the output produced at the old size. */
  onResized?(callback: (id: string, cols: number, rows: number) => void): () => void;
}

export interface PtyTerminalOptions {
  sessionId: string;
  surface: 'agent' | 'shell';
  /**
   * Read on every call.  A new one moves the listeners to it without
   * replacing the terminal, which is expensive to rebuild: it replays the
   * entire buffer, resets scroll position, and causes a visible flash.
   */
  io: TerminalIO;
  /** The PTY is on another computer. */
  remote: boolean;
  /** A change to one of these replaces the terminal. */
  identity: DependencyList;
  focused?: boolean;
  zoneThemeId?: string;
  terminalOptions?: () => ITerminalOptions;
  /** xterm's `windowsPty` hint, when the PTY's machine is Windows (#2320, #2352). */
  windowsPty?: IWindowsPty;
  /** Sends this view's size; `io.resize` when absent. */
  onResize?: (sessionId: string, cols: number, rows: number) => void;
  /** The view's own wiring of a new terminal.  Its teardown runs before the terminal is disposed. */
  onAttach?: (term: Terminal) => (() => void) | undefined;
  /** The buffer is on screen, or couldn't be read. */
  onReplayed?: (term: Terminal) => void;
  onReplayFailed?: (err: unknown) => void;
  onExit?: () => void;
  /** Runs after a theme or font was applied to the live terminal. */
  onAppearanceApplied?: (term: Terminal) => void;
  /** A change applies the font again, for a terminal that was recreated. */
  reapplyFontKey?: unknown;
  /** Pasted images; without it only text is pasted. */
  onPasteImage?: (image: ClipboardImageData) => void;
  /** Takes dropped files; without it their paths are typed into the PTY. */
  dropFiles?: (files: File[]) => void;
}

/** What the attached terminal does with the PTY's events. */
interface PtyEvents {
  data: (data: string, seq: number | undefined) => void;
  resized: (size: PtySize) => void;
  exited: () => void;
}

export function usePtyTerminal({
  sessionId, surface, io, remote, identity, focused, zoneThemeId, terminalOptions, windowsPty,
  onResize, onAttach, onReplayed, onReplayFailed, onExit, onAppearanceApplied, reapplyFontKey, onPasteImage, dropFiles,
}: PtyTerminalOptions) {
  const ioRef = useRef(io);
  ioRef.current = io;
  const diagRef = useRef<TerminalRenderDiagnostics | null>(null);
  const eventsRef = useRef<PtyEvents | null>(null);
  // False while a mount replays the buffer snapshot: live output is queued,
  // and fit triggers must not resize the terminal mid-replay or send a size
  // before the replay is drawn.
  const readyRef = useRef(false);
  // The PTY size the written output was produced at, when known; a terminal
  // that doesn't own the PTY size renders at it (#2322).
  const ptySizeRef = useRef<PtySize | null>(null);
  // Set from useTerminalFit below; read by long-lived callbacks.
  const fitControlsRef = useRef<TerminalFitControls | null>(null);

  const clipboardCompat = useClipboardSettingsStore((s) => s.clipboardCompat);
  const loadClipboard = useClipboardSettingsStore((s) => s.loadSettings);
  useEffect(() => { loadClipboard(); }, [loadClipboard]);

  const write = useCallback((data: string) => ioRef.current.write(sessionId, data), [sessionId]);

  const attachTerminal = (term: Terminal, fitAddon: FitAddon) => {
    const detachView = onAttach?.(term);
    const diag = createTerminalRenderDiagnostics({ sessionId, surface, remote });
    diag.attach(term, fitAddon);
    diagRef.current = diag;
    readyRef.current = false;
    ptySizeRef.current = null;

    // Live output that arrives during the replay.
    const pendingData: Array<{ data: string; seq?: number }> = [];
    // Resizes that arrive before the snapshot response are already reflected
    // in it; later ones (while queued data drains) are kept here.
    let snapshotApplied = false;
    let resizedDuringReplay: PtySize | null = null;
    // Highest output seq written to the terminal.  -1 until the snapshot
    // arrives, so a failed snapshot fetch drops nothing.
    let appliedSeq = -1;
    const takeUnseen = (data: string, seq: number | undefined): string => {
      const fresh = unseenPtySuffix(data, seq, appliedSeq);
      if (seq !== undefined && seq > appliedSeq) appliedSeq = seq;
      return fresh;
    };

    // Replay buffered output, then fit and size the PTY.  The replay goes
    // first so the child's repaint for the new size lands on top of the
    // restored screen instead of being drawn before it (#2321).
    const drainAndFinish = async (failed: boolean) => {
      while (pendingData.length > 0) {
        let batch = '';
        for (const chunk of pendingData.splice(0)) {
          diag.replayChunk(chunk.data.length, chunk.seq, appliedSeq);
          batch += takeUnseen(chunk.data, chunk.seq);
        }
        if (batch) await writeAsync(term, batch).catch((): void => undefined); // telemetry-exempt: xterm drops writes past its buffer cap; the replay must still finish
      }
      if (terminalRef.current !== term) return;
      diag.endReplay(failed);
      if (resizedDuringReplay) ptySizeRef.current = resizedDuringReplay;
      readyRef.current = true;
      // The size owner fits and sizes the PTY; other views of this session stay
      // at the PTY size the replay left them at.  A hidden or zero-size
      // container is skipped (it would send 80x24 or 2x1, #2323) and is sized
      // by the ResizeObserver once it is laid out.
      fitControlsRef.current?.refit('mount');
      onReplayed?.(term);
    };
    const replaySource = remote ? 'remote' : 'local';
    const restore = async (snapshot: PtyBufferSnapshot) => {
      if (terminalRef.current !== term) return;
      // Resizes from here on happened after main built the snapshot.
      snapshotApplied = true;
      // Each part of the history is written at the PTY size it was drawn at,
      // leaving the terminal at the PTY's current size for queued live data.
      // Without recorded sizes (a satellite's serialized screen) the best
      // guess is this pane's own size, so fit first (the PTY is sized later).
      if (!snapshot.sizes?.length && hasMeasurableSize(containerRef.current)) fitAddon.fit();
      // A seq of -1 means the transport has none.
      diag.beginReplay(replaySource, snapshot.data.length, snapshot.seq >= 0 ? snapshot.seq : undefined);
      await writePtySnapshot(term, snapshot, inlineFrameReplayHooks(term));
      if (terminalRef.current !== term) return;
      diag.snapshotParsed();
      appliedSeq = snapshot.seq;
      const last = snapshot.sizes?.[snapshot.sizes.length - 1];
      if (last) ptySizeRef.current = { cols: last.cols, rows: last.rows };
      await drainAndFinish(false);
    };
    const replayFrame = requestAnimationFrame(() => {
      term.focus();
      const pty = ioRef.current;
      const snapshot: Promise<PtyBufferSnapshot> = pty.getBufferSnapshot
        ? pty.getBufferSnapshot(sessionId)
        : pty.getBuffer(sessionId).then((data) => ({ data, seq: -1 }));
      snapshot.then(restore).catch(async (err: unknown) => {
        onReplayFailed?.(err);
        if (terminalRef.current !== term) return;
        diag.beginReplay(replaySource, 0);
        await drainAndFinish(true);
      });
    });

    const inputDisposable = term.onData(write);

    // Legacy (X10/normal) mouse reports arrive via onBinary, not onData.  The
    // string is binary (one char per byte), so it is sent byte-for-byte rather
    // than UTF-8 encoded.
    const binaryDisposable = term.onBinary((data) => {
      const pty = ioRef.current;
      if (pty.writeBinary) pty.writeBinary(sessionId, data);
      else if (isAsciiBinary(data)) pty.write(sessionId, data);
    });

    // Batch PTY data writes using rAF to avoid line-wrap glitches and 100+ DOM
    // renders/sec.  Data arriving between frames is flushed once per paint.
    let batchedData = '';
    let flushScheduled = false;
    let flushId = 0;
    // While a PTY resize is being applied, live output is held back so the
    // inline-frame erase and the resize land exactly where the size changed.
    let resizing = false;
    let pendingPtySize: PtySize | null = null;

    const flushBatch = () => {
      flushScheduled = false;
      if (resizing) return;
      const batch = batchedData;
      batchedData = '';
      term.write(batch);
    };
    const scheduleFlush = () => {
      if (flushScheduled || resizing) return;
      flushScheduled = true;
      flushId = requestAnimationFrame(flushBatch);
    };

    /**
     * Adopt `pendingPtySize` once the output written so far is parsed.  When
     * narrowing over an inline TUI frame, erase it first (#2359).  Output
     * that arrives meanwhile waits in the batch.
     */
    const applyPtyResize = () => {
      resizing = true;
      term.write('', () => {
        const target = pendingPtySize!;
        const finish = () => {
          if (terminalRef.current !== term) return;
          ptySizeRef.current = target;
          fitControlsRef.current?.syncToPty();
          if (pendingPtySize !== target) {
            applyPtyResize();
            return;
          }
          resizing = false;
          if (batchedData) scheduleFlush();
        };
        const erase = beginErase(term, target.cols);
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

    eventsRef.current = {
      data: (data, seq) => {
        if (!readyRef.current) {
          pendingData.push({ data, seq });
          return;
        }
        diag.liveChunk(data.length, seq, appliedSeq);
        // Chunks merged in main before the snapshot was taken can still
        // arrive after it — trim anything the snapshot already contained.
        const fresh = takeUnseen(data, seq);
        if (!fresh) return;
        batchedData += fresh;
        scheduleFlush();
      },
      // The PTY was resized (by this or another view): output from here on is
      // at the new size.  Write what is batched first, then let a terminal
      // that doesn't drive the size adopt it.
      resized: (size) => {
        if (!readyRef.current) {
          if (snapshotApplied) resizedDuringReplay = size;
          return;
        }
        // ptySizeRef only changes inside applyPtyResize, so other fit triggers
        // can't resize ahead of the output (and erase) before this point.
        pendingPtySize = size;
        // Applied after the current one, at the same point in the output.
        if (resizing) return;
        if (flushScheduled) {
          cancelAnimationFrame(flushId);
          flushBatch();
        }
        applyPtyResize();
      },
      exited: () => {
        diag.ptyExited();
        onExit?.();
        term.write(
          '\x1b[?1049l' + // exit alternate screen buffer
          '\x1b[?25h' +   // show cursor
          '\x1b[0m'       // reset text attributes
        );
      },
    };

    return () => {
      cancelAnimationFrame(replayFrame);
      if (flushScheduled) cancelAnimationFrame(flushId);
      inputDisposable.dispose();
      binaryDisposable.dispose();
      eventsRef.current = null;
      detachView?.();
      diag.dispose();
      diagRef.current = null;
    };
  };
  const host = useXtermHost({ zoneThemeId, terminalOptions, onAttach: attachTerminal }, identity);
  const { containerRef, terminalRef, fitAddonRef } = host;

  // Separate from the terminal's creation, so an IO change (e.g. satellite
  // reconnect) only re-subscribes listeners.
  useEffect(() => {
    const removers = [
      io.onData((id, data, seq) => { if (id === sessionId) eventsRef.current?.data(data, seq); }),
      io.onResized?.((id, cols, rows) => { if (id === sessionId) eventsRef.current?.resized({ cols, rows }); }),
      io.onExit((id) => { if (id === sessionId) eventsRef.current?.exited(); }),
    ];
    return () => { for (const remove of removers) remove?.(); };
  }, [...identity, io]);

  // Set after creation too: a satellite's report can arrive or change while the
  // terminal stays mounted, and a session can move between computers.
  useEffect(() => {
    const term = terminalRef.current;
    if (!term) return;
    const hint = windowsPty ?? {};
    const current = term.options.windowsPty;
    if (hint.backend !== current?.backend || hint.buildNumber !== current?.buildNumber) term.options.windowsPty = hint;
  }, [...identity, host.hostVersion, windowsPty?.backend, windowsPty?.buildNumber]);

  // Focus-aware resize: ResizeObserver, visibilitychange, window focus, pane focus
  const resizeThroughIO = useCallback((id: string, cols: number, rows: number) => ioRef.current.resize(id, cols, rows), []);
  const onFitted = useCallback((trigger: string, cols: number, rows: number, sent: boolean) => {
    diagRef.current?.resize(trigger, cols, rows, sent);
  }, []);
  // A terminal on another computer requests no more than the remote size limits (#4409).
  fitControlsRef.current = useTerminalFit(
    sessionId, terminalRef, fitAddonRef, containerRef, focused, onResize ?? resizeThroughIO,
    { readyRef, ptySizeRef, onFitted, maxSize: remote ? REMOTE_PTY_MAX_SIZE : undefined },
  );

  // Attach clipboard handlers only when clipboard compatibility is enabled
  useEffect(() => {
    if (!clipboardCompat || !terminalRef.current || !containerRef.current) return;
    return attachClipboardHandlers(terminalRef.current, containerRef.current, write, onPasteImage);
  }, [clipboardCompat, host.hostVersion, ...identity]);

  useXtermAppearance(host, { onApplied: onAppearanceApplied, reapplyFontKey });

  const drop = useFileDrop(
    useCallback((data: string) => {
      write(data);
      terminalRef.current?.focus();
    }, [write]),
    dropFiles,
  );

  return { containerRef, xtermHostRef: host.xtermHostRef, terminalRef, fitControlsRef, drop, hostVersion: host.hostVersion };
}

/** The padded box the terminal is drawn in, which also takes dropped files. `children` lie over it. */
export function PtyTerminalFrame({ terminal: { containerRef, xtermHostRef, terminalRef, drop }, testId, children }: {
  terminal: ReturnType<typeof usePtyTerminal>;
  testId: string;
  children: ReactNode;
}) {
  return (
    <div
      className="relative w-full h-full"
      onDragOver={drop.handleDragOver}
      onDragLeave={drop.handleDragLeave}
      onDrop={drop.handleDrop}
    >
      <div
        ref={containerRef}
        data-testid={testId}
        className="w-full h-full overflow-hidden"
        style={{ padding: '8px' }}
        onMouseDown={() => terminalRef.current?.focus()}
      >
        <div ref={xtermHostRef} className="w-full h-full" />
      </div>
      {children}
    </div>
  );
}

/** What a drop would do, over the terminal while files are dragged on it. */
export function DropHint({ text }: { text: string }) {
  return (
    <div className="absolute inset-0 bg-ctp-crust/75 flex items-center justify-center pointer-events-none z-raised">
      <span className="text-ctp-text text-sm font-medium">{text}</span>
    </div>
  );
}

/** How the last upload of dropped files to another computer went. */
export function RemoteDropStatus({ drop }: { drop: ReturnType<typeof useRemoteTerminalDrop> }) {
  if (!drop.feedback) return null;
  return (
    <div role="status" className="absolute bottom-2 left-2 z-raised bg-surface-0/90 text-xs p-2">
      {drop.feedback}
      {drop.canCheck && <button type="button" disabled={drop.busy} onClick={() => void drop.checkStatus()} className="ml-2 underline">Check status</button>}
    </div>
  );
}
