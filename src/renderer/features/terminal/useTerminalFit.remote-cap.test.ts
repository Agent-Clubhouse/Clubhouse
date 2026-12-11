import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RESIZE_DEBOUNCE_MS, useTerminalFit } from './useTerminalFit';
import { _resetSizeOwnersForTests } from './pty-size-owner';
import { REMOTE_PTY_MAX_SIZE } from '../../../shared/terminal-geometry';

vi.mock('./dpr-watch', () => ({ onDevicePixelRatioChange: () => () => {} }));

let resizeObservers: Array<() => void> = [];
vi.stubGlobal('ResizeObserver', class {
  constructor(cb: () => void) { resizeObservers.push(cb); }
  observe = vi.fn();
  disconnect = vi.fn();
  unobserve = vi.fn();
});
vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { cb(); return 1; });
vi.stubGlobal('cancelAnimationFrame', vi.fn());

/** A terminal whose container fits `fits` cells; `proposeDimensions` reports the same. */
function view(fits: { cols: number; rows: number }) {
  const term = {
    cols: 80,
    rows: 24,
    focus: vi.fn(),
    scrollToBottom: vi.fn(),
    resize: vi.fn(function (this: { cols: number; rows: number }, c: number, r: number) { this.cols = c; this.rows = r; }),
    buffer: { active: { viewportY: 0, baseY: 0 } },
  };
  const fitAddon = {
    fit: vi.fn(() => { term.cols = fits.cols; term.rows = fits.rows; }),
    proposeDimensions: vi.fn(() => ({ ...fits })),
  };
  const el = document.createElement('div');
  Object.defineProperty(el, 'clientWidth', { value: 4000, configurable: true });
  Object.defineProperty(el, 'clientHeight', { value: 3000, configurable: true });
  return { term, fitAddon, terminalRef: { current: term as never }, fitAddonRef: { current: fitAddon as never }, containerRef: { current: el } };
}

describe('useTerminalFit with a remote size limit (#4409)', () => {
  const send = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    _resetSizeOwnersForTests();
    resizeObservers = [];
    send.mockReset();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('shows and requests the capped size when the fit is beyond the limits', () => {
    const v = view({ cols: 1400, rows: 300 });
    const { result } = renderHook(() => useTerminalFit('remote||sat||a', v.terminalRef, v.fitAddonRef, v.containerRef, false, send, { maxSize: REMOTE_PTY_MAX_SIZE }));
    send.mockClear();
    result.current.refit('test');
    expect([v.term.cols, v.term.rows]).toEqual([1000, 250]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenLastCalledWith('remote||sat||a', 1000, 250);
  });

  it('requests the capped size after the resize debounce too', () => {
    const v = view({ cols: 600, rows: 600 });
    renderHook(() => useTerminalFit('remote||sat||a', v.terminalRef, v.fitAddonRef, v.containerRef, false, send, { maxSize: REMOTE_PTY_MAX_SIZE }));
    send.mockClear();
    resizeObservers[0]!();
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenLastCalledWith('remote||sat||a', 600, 416);
    expect([v.term.cols, v.term.rows]).toEqual([600, 416]);
  });

  it('leaves a fit within the limits as it is', () => {
    const v = view({ cols: 200, rows: 60 });
    const { result } = renderHook(() => useTerminalFit('remote||sat||a', v.terminalRef, v.fitAddonRef, v.containerRef, false, send, { maxSize: REMOTE_PTY_MAX_SIZE }));
    send.mockClear(); v.term.resize.mockClear();
    result.current.refit('test');
    expect(v.term.resize).not.toHaveBeenCalled();
    expect(send).toHaveBeenLastCalledWith('remote||sat||a', 200, 60);
  });

  it('caps what the owner proposes when the remote size is known, and leaves the view to follow it', () => {
    const v = view({ cols: 2000, rows: 1000 });
    const ptySizeRef = { current: { cols: 120, rows: 40 } };
    const { result } = renderHook(() => useTerminalFit('remote||sat||a', v.terminalRef, v.fitAddonRef, v.containerRef, false, send, { ptySizeRef, maxSize: REMOTE_PTY_MAX_SIZE }));
    send.mockClear(); v.term.resize.mockClear(); v.fitAddon.fit.mockClear();
    result.current.refit('test');
    expect(send).toHaveBeenLastCalledWith('remote||sat||a', 1000, 250);
    // Only the size the remote reports is shown; asking for one is not having it.
    expect(v.fitAddon.fit).not.toHaveBeenCalled();
    expect(v.term.resize).not.toHaveBeenCalled();
  });

  it('requests nothing, and resizes nothing, when there is no whole size', () => {
    const v = view({ cols: Number.NaN, rows: 24 });
    const { result } = renderHook(() => useTerminalFit('remote||sat||a', v.terminalRef, v.fitAddonRef, v.containerRef, false, send, { maxSize: REMOTE_PTY_MAX_SIZE }));
    send.mockClear(); v.term.resize.mockClear();
    result.current.refit('test');
    expect(send).not.toHaveBeenCalled();
    expect(v.term.resize).not.toHaveBeenCalled();
  });

  it('caps a view that does not drive the size without sending anything', () => {
    const owner = view({ cols: 100, rows: 30 });
    const other = view({ cols: 1400, rows: 300 });
    renderHook(() => useTerminalFit('remote||sat||a', owner.terminalRef, owner.fitAddonRef, owner.containerRef, false, send, { maxSize: REMOTE_PTY_MAX_SIZE }));
    renderHook(() => useTerminalFit('remote||sat||a', other.terminalRef, other.fitAddonRef, other.containerRef, false, send, { maxSize: REMOTE_PTY_MAX_SIZE }));
    send.mockClear();
    resizeObservers[1]!();
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS);
    expect(send).not.toHaveBeenCalled();
    expect([other.term.cols, other.term.rows]).toEqual([1000, 250]);
  });

  it('leaves a local terminal, with no limit, exactly as before', () => {
    const v = view({ cols: 1400, rows: 300 });
    const { result } = renderHook(() => useTerminalFit('local', v.terminalRef, v.fitAddonRef, v.containerRef, false, send));
    send.mockClear(); v.term.resize.mockClear();
    result.current.refit('test');
    expect([v.term.cols, v.term.rows]).toEqual([1400, 300]);
    expect(v.term.resize).not.toHaveBeenCalled();
    expect(send).toHaveBeenLastCalledWith('local', 1400, 300);
  });
});
