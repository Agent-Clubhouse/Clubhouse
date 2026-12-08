import { render, screen } from '@testing-library/react';
import { CosmicIndicator, indicatorLabel } from './CosmicIndicator';

const props = { state: 'idle' as const, muted: false, level: 0, reducedMotion: false, picture: null, fallbackColor: 'indigo' };

describe('CosmicIndicator', () => {
  it('names its state, mute and attention in text, so nothing depends on colour', () => {
    expect(indicatorLabel('listen', false)).toBe('Voice call: listening');
    expect(indicatorLabel('listen', true)).toBe('Voice call: microphone muted');
    // The Dispatcher still speaks while the mic is muted, and the mute is still named.
    expect(indicatorLabel('speak', true)).toBe('Voice call: speaking, microphone muted');
    expect(indicatorLabel('think', false, true)).toBe('Voice call: thinking. Something needs you in Clubhouse.');
    render(<CosmicIndicator {...props} state="speak" />);
    expect(screen.getByRole('status')).toHaveTextContent('Voice call: speaking');
    expect(screen.getByRole('group', { name: 'Voice call' })).toHaveAttribute('data-state', 'speak');
  });

  it('announces state, mute and attention changes, never level changes (caution 4)', () => {
    const { rerender } = render(<CosmicIndicator {...props} state="listen" level={0.1} />);
    const status = screen.getByRole('status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    const changes: MutationRecord[] = [];
    const observer = new MutationObserver((r) => changes.push(...r));
    observer.observe(status, { subtree: true, childList: true, characterData: true });
    for (const level of [0.2, 0.5, 0.9, 0.3]) rerender(<CosmicIndicator {...props} state="listen" level={level} inputLevel={level} outputLevel={level} />);
    changes.push(...observer.takeRecords());
    expect(changes).toHaveLength(0);
    rerender(<CosmicIndicator {...props} state="listen" level={0.3} muted />);
    changes.push(...observer.takeRecords());
    expect(changes.length).toBeGreaterThanOrEqual(1);
    expect(status).toHaveTextContent('Voice call: microphone muted');
    // A mute or attention change is announced at once, with whatever turn is current.
    rerender(<CosmicIndicator {...props} state="speak" level={0.3} muted />);
    rerender(<CosmicIndicator {...props} state="speak" level={0.3} muted approvalPending />);
    observer.disconnect();
    expect(status).toHaveTextContent('Voice call: speaking, microphone muted. Something needs you in Clubhouse.');
  });

  it.each(['idle', 'think', 'listen', 'speak'] as const)('shows the struck-through mic whenever muted (%s), at a 12 px minimum (caution 2)', (state) => {
    const { rerender } = render(<CosmicIndicator {...props} state={state} muted className="w-12" />);
    const icon = screen.getByTestId('cosmic-indicator-muted');
    expect(icon.querySelector('svg')).not.toBeNull();
    expect(icon.style.width).toBe('10%');
    expect(icon).toHaveClass('min-w-[12px]', 'min-h-[12px]');
    expect(icon).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByTestId('cosmic-indicator')).toHaveAttribute('data-muted', 'true');
    rerender(<CosmicIndicator {...props} state={state} muted={false} />);
    expect(screen.queryByTestId('cosmic-indicator-muted')).toBeNull();
  });

  it('fits responsively: full width at most, square, can shrink, never overflows (§5)', () => {
    render(<CosmicIndicator {...props} />);
    const box = screen.getByTestId('cosmic-indicator');
    for (const c of ['w-full', 'max-w-full', 'aspect-square', 'min-w-0', 'overflow-hidden']) expect(box.className).toContain(c);
    expect(box.querySelector('canvas')).toHaveClass('absolute', 'inset-0', 'w-full', 'h-full');
  });

  it('suspends animation offscreen or below minimum size, resizes on DPR changes, and disconnects on unmount', () => {
    let size = 128;
    let resize = () => {};
    let intersect = (_visible: boolean) => {};
    const resizeObserve = vi.fn();
    const intersectionObserve = vi.fn();
    const resizeDisconnect = vi.fn();
    const intersectionDisconnect = vi.fn();
    const queries: Array<{ query: string; listeners: Set<() => void> }> = [];
    const frames = new Set<number>();
    let frameId = 0;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, size, size));
    // Only scheduling is under test; frames are held instead of drawing.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      return this.isConnected ? { canvas: this } as CanvasRenderingContext2D : null;
    });
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    vi.stubGlobal('devicePixelRatio', 1);
    vi.stubGlobal('requestAnimationFrame', () => { frames.add(++frameId); return frameId; });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id); });
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resize = callback; }
      observe = resizeObserve;
      disconnect = resizeDisconnect;
    });
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
        intersect = (visible) => callback([{ isIntersecting: visible }]);
      }
      observe = intersectionObserve;
      disconnect = intersectionDisconnect;
    });
    vi.stubGlobal('matchMedia', (query: string) => {
      const listeners = new Set<() => void>();
      queries.push({ query, listeners });
      return {
        addEventListener: (_: string, listener: () => void) => listeners.add(listener),
        removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
      } as unknown as MediaQueryList;
    });
    let unmount = () => {};
    try {
      ({ unmount } = render(<CosmicIndicator {...props} />));
      const box = screen.getByTestId('cosmic-indicator');
      const canvas = box.querySelector('canvas')!;
      expect(resizeObserve).toHaveBeenCalledWith(box);
      expect(intersectionObserve).toHaveBeenCalledWith(box);
      expect(canvas.width).toBe(128);
      expect(frames.size).toBe(1);
      intersect(false);
      expect(frames.size).toBe(0);
      resize();
      expect(frames.size).toBe(0);
      intersect(true);
      expect(frames.size).toBe(1);
      size = 0;
      resize();
      expect(frames.size).toBe(0);
      size = 128;
      resize();
      expect(frames.size).toBe(1);
      vi.stubGlobal('devicePixelRatio', 2);
      for (const listener of [...queries[0].listeners]) listener();
      expect(canvas.width).toBe(256);
      expect(canvas.height).toBe(256);
      expect(queries[0].listeners.size).toBe(0);
      expect(queries[1].query).toBe('(resolution: 2dppx)');
      unmount();
      expect(frames.size).toBe(0);
      expect(resizeDisconnect).toHaveBeenCalledOnce();
      expect(intersectionDisconnect).toHaveBeenCalledOnce();
      expect(queries[1].listeners.size).toBe(0);
      resize();
      intersect(true);
      expect(frames.size).toBe(0);
    } finally {
      unmount();
      vi.unstubAllGlobals();
    }
  });

  it('renders without a 2D context, and never loads a remote picture', () => {
    const made: string[] = [];
    const setSrc = vi.spyOn(HTMLImageElement.prototype, 'src', 'set').mockImplementation((v: string) => { made.push(v); });
    try {
      const { rerender, unmount } = render(<CosmicIndicator {...props} picture="https://example.com/me.png" />);
      rerender(<CosmicIndicator {...props} picture="file:///Users/me/me.png" />);
      expect(made).toEqual([]);
      rerender(<CosmicIndicator {...props} picture="data:image/png;base64,iVBORw0KGgo=" />);
      expect(made).toEqual(['data:image/png;base64,iVBORw0KGgo=']);
      // The contract's { cacheKey, source } form (review LOW-5): the same local-only rule.
      rerender(<CosmicIndicator {...props} picture={{ cacheKey: 'sha:1', source: 'https://example.com/me.png' }} />);
      expect(made).toHaveLength(1);
      rerender(<CosmicIndicator {...props} picture={{ cacheKey: 'sha:2', source: 'data:image/png;base64,AAAA' }} />);
      expect(made).toEqual(['data:image/png;base64,iVBORw0KGgo=', 'data:image/png;base64,AAAA']);
      unmount();
    } finally {
      setSrc.mockRestore();
    }
  });
});
