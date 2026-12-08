import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CosmicIndicatorV2, indicatorLabel } from './CosmicIndicatorV2';

const baseProps = {
  state: 'idle' as const,
  muted: false,
  level: 0,
  reducedMotion: false,
  picture: null,
  fallbackColor: 'cyan',
};

describe('CosmicIndicatorV2 component', () => {
  it('announces state, mute, and attention only (never levels)', () => {
    expect(indicatorLabel('listen', false)).toBe('Voice call: listening');
    expect(indicatorLabel('listen', true)).toBe('Voice call: microphone muted');
    expect(indicatorLabel('speak', true)).toBe('Voice call: speaking, microphone muted');

    const { rerender } = render(<CosmicIndicatorV2 {...baseProps} state="listen" level={0.1} />);
    const status = screen.getByRole('status');
    expect(status).toHaveAttribute('aria-live', 'polite');

    const changes: MutationRecord[] = [];
    const observer = new MutationObserver((records) => changes.push(...records));
    observer.observe(status, { subtree: true, childList: true, characterData: true });
    for (const level of [0.2, 0.6, 0.95, 0.15]) {
      rerender(<CosmicIndicatorV2 {...baseProps} state="listen" level={level} inputLevel={level} outputLevel={level} />);
    }
    changes.push(...observer.takeRecords());
    expect(changes).toHaveLength(0);

    rerender(<CosmicIndicatorV2 {...baseProps} state="speak" level={0.5} muted approvalPending />);
    changes.push(...observer.takeRecords());
    observer.disconnect();
    expect(changes.length).toBeGreaterThanOrEqual(1);
    expect(status).toHaveTextContent('Voice call: speaking, microphone muted. Something needs you in Clubhouse.');
  });

  it.each(['idle', 'think', 'listen', 'speak'] as const)(
    'shows the struck-through mic badge (>= 12 px) whenever muted (%s)',
    (state) => {
      const { rerender } = render(<CosmicIndicatorV2 {...baseProps} state={state} muted />);
      const badge = screen.getByTestId('cosmic-indicator-muted');
      expect(badge).toHaveClass('min-w-[12px]', 'min-h-[12px]');
      expect(badge).toHaveAttribute('aria-hidden', 'true');
      expect(badge.querySelector('svg')).not.toBeNull();
      expect(screen.getByTestId('cosmic-indicator')).toHaveAttribute('data-muted', 'true');

      rerender(<CosmicIndicatorV2 {...baseProps} state={state} muted={false} />);
      expect(screen.queryByTestId('cosmic-indicator-muted')).toBeNull();
    },
  );

  it('pauses offscreen or below minimum size, resizes on DPR changes, and disconnects all observers on unmount', () => {
    let width = 800;
    let height = 320;
    let triggerResize = () => {};
    let triggerIntersect = (_visible: boolean) => {};
    const resizeDisconnect = vi.fn();
    const intersectionDisconnect = vi.fn();
    const mutationDisconnect = vi.fn();
    const queries: Array<{ query: string; listeners: Set<() => void> }> = [];
    const frames = new Set<number>();
    let frameId = 0;

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, width, height));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      return this.isConnected ? ({ canvas: this } as CanvasRenderingContext2D) : null;
    });
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    vi.stubGlobal('devicePixelRatio', 1);
    vi.stubGlobal('requestAnimationFrame', () => {
      frames.add(++frameId);
      return frameId;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      frames.delete(id);
    });
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: () => void) { triggerResize = cb; }
        observe = vi.fn();
        disconnect = resizeDisconnect;
      },
    );
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
          triggerIntersect = (v) => cb([{ isIntersecting: v }]);
        }
        observe = vi.fn();
        disconnect = intersectionDisconnect;
      },
    );
    vi.stubGlobal(
      'MutationObserver',
      class {
        observe = vi.fn();
        disconnect = mutationDisconnect;
      },
    );
    vi.stubGlobal('matchMedia', (query: string) => {
      const listeners = new Set<() => void>();
      queries.push({ query, listeners });
      return {
        addEventListener: (_: string, l: () => void) => listeners.add(l),
        removeEventListener: (_: string, l: () => void) => listeners.delete(l),
      } as unknown as MediaQueryList;
    });

    let unmount = () => {};
    try {
      ({ unmount } = render(<CosmicIndicatorV2 {...baseProps} />));
      const box = screen.getByTestId('cosmic-indicator');
      const canvas = box.querySelector('canvas')!;
      expect(canvas.width).toBe(800);
      expect(canvas.height).toBe(320);
      expect(frames.size).toBe(1);

      // Offscreen pauses frames.
      triggerIntersect(false);
      expect(frames.size).toBe(0);
      triggerIntersect(true);
      expect(frames.size).toBe(1);

      // Below MIN_INDICATOR_SIZE pauses frames.
      width = 32;
      height = 32;
      triggerResize();
      expect(frames.size).toBe(0);

      // Restoring size + changing DPR to 2 resizes backing store cleanly.
      width = 800;
      height = 320;
      triggerResize();
      expect(frames.size).toBe(1);
      vi.stubGlobal('devicePixelRatio', 2);
      for (const l of [...queries[0].listeners]) l();
      expect(canvas.width).toBe(1600);
      expect(canvas.height).toBe(640);
      expect(queries[1].query).toBe('(resolution: 2dppx)');

      // Unmount releases rAF, ResizeObserver, IntersectionObserver, MutationObserver, and DPR query.
      unmount();
      expect(frames.size).toBe(0);
      expect(resizeDisconnect).toHaveBeenCalledOnce();
      expect(intersectionDisconnect).toHaveBeenCalledOnce();
      expect(mutationDisconnect).toHaveBeenCalledOnce();
      expect(queries[1].listeners.size).toBe(0);
    } finally {
      unmount();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it('never loads remote or file:// pictures; only local data:/blob: URLs are read', () => {
    const loaded: string[] = [];
    const setSrc = vi.spyOn(HTMLImageElement.prototype, 'src', 'set').mockImplementation((v: string) => {
      loaded.push(v);
    });
    try {
      const { rerender, unmount } = render(<CosmicIndicatorV2 {...baseProps} picture="https://example.com/a.png" />);
      rerender(<CosmicIndicatorV2 {...baseProps} picture="file:///etc/passwd" />);
      rerender(<CosmicIndicatorV2 {...baseProps} picture="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" />);
      expect(loaded).toEqual([]);

      rerender(<CosmicIndicatorV2 {...baseProps} picture="data:image/png;base64,iVBORw0KGgo=" />);
      expect(loaded).toEqual(['data:image/png;base64,iVBORw0KGgo=']);

      rerender(<CosmicIndicatorV2 {...baseProps} picture={{ cacheKey: 'k1', source: 'https://example.com/b.png' }} />);
      expect(loaded).toHaveLength(1);

      rerender(<CosmicIndicatorV2 {...baseProps} picture={{ cacheKey: 'k2', source: 'data:image/png;base64,AAAA' }} />);
      expect(loaded).toEqual(['data:image/png;base64,iVBORw0KGgo=', 'data:image/png;base64,AAAA']);
      unmount();
    } finally {
      setSrc.mockRestore();
    }
  });

  it('retains an already-loaded local avatar image across contrast/theme changes without reloading', () => {
    const loaded: string[] = [];
    const setSrc = vi.spyOn(HTMLImageElement.prototype, 'src', 'set').mockImplementation(function (this: HTMLImageElement, v: string) {
      loaded.push(v);
      this.onload?.(new Event('load'));
    });
    try {
      const pic = 'data:image/png;base64,iVBORw0KGgo=';
      const { rerender, unmount } = render(<CosmicIndicatorV2 {...baseProps} picture={pic} highContrast={false} />);
      expect(loaded).toEqual([pic]);
      // Switching contrast/theme must reuse the loaded Image without clearing and reloading src.
      rerender(<CosmicIndicatorV2 {...baseProps} picture={pic} highContrast />);
      expect(loaded).toEqual([pic]);
      unmount();
    } finally {
      setSrc.mockRestore();
    }
  });
});
