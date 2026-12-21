import type { ComponentType } from 'react';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IndicatorProps, IndicatorState } from '../src/renderer/features/dispatcher/voice/indicator/indicator-state';

// Register in each version's existing suite so file-based CI partitioning is unchanged.
export const baseProps = {
  state: 'idle' as const,
  muted: false,
  level: 0,
  reducedMotion: false,
  picture: null as string | null,
  fallbackColor: 'cyan',
};

function installLifecycleMocks() {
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
  return {
    frames, queries, resizeDisconnect, intersectionDisconnect, mutationDisconnect,
    resize(w: number, h: number) { width = w; height = h; triggerResize(); },
    intersect(visible: boolean) { triggerIntersect(visible); },
  };
}

export function cosmicIndicatorContract(
  Indicator: ComponentType<IndicatorProps>,
  indicatorLabel: (state: IndicatorState, muted: boolean) => string,
) {
  it('announces state, mute, and attention only (never levels)', () => {
    expect(indicatorLabel('listen', false)).toBe('Voice call: listening');
    expect(indicatorLabel('listen', true)).toBe('Voice call: microphone muted');
    expect(indicatorLabel('speak', true)).toBe('Voice call: speaking, microphone muted');

    const { rerender } = render(<Indicator {...baseProps} state="listen" level={0.1} />);
    const status = screen.getByRole('status');
    expect(status).toHaveAttribute('aria-live', 'polite');

    const changes: MutationRecord[] = [];
    const observer = new MutationObserver((records) => changes.push(...records));
    observer.observe(status, { subtree: true, childList: true, characterData: true });
    for (const level of [0.2, 0.6, 0.95, 0.15]) {
      rerender(<Indicator {...baseProps} state="listen" level={level} inputLevel={level} outputLevel={level} />);
    }
    changes.push(...observer.takeRecords());
    expect(changes).toHaveLength(0);

    rerender(<Indicator {...baseProps} state="speak" level={0.5} muted approvalPending />);
    changes.push(...observer.takeRecords());
    observer.disconnect();
    expect(changes.length).toBeGreaterThanOrEqual(1);
    expect(status).toHaveTextContent('Voice call: speaking, microphone muted. Something needs you in Clubhouse.');
  });

  it.each(['idle', 'think', 'listen', 'speak'] as const)(
    'shows the struck-through mic badge (>= 12 px) whenever muted (%s)',
    (state) => {
      const { rerender } = render(<Indicator {...baseProps} state={state} muted />);
      const badge = screen.getByTestId('cosmic-indicator-muted');
      expect(badge).toHaveClass('min-w-[12px]', 'min-h-[12px]');
      expect(badge).toHaveAttribute('aria-hidden', 'true');
      expect(badge.querySelector('svg')).not.toBeNull();
      expect(screen.getByTestId('cosmic-indicator')).toHaveAttribute('data-muted', 'true');

      rerender(<Indicator {...baseProps} state={state} muted={false} />);
      expect(screen.queryByTestId('cosmic-indicator-muted')).toBeNull();
    },
  );

  describe('lifecycle', () => {
    let lifecycle: ReturnType<typeof installLifecycleMocks>;
    beforeEach(() => { lifecycle = installLifecycleMocks(); });

    it('pauses offscreen or below minimum size, resizes on DPR changes, and disconnects all observers on unmount', () => {
      const { frames, queries, resizeDisconnect, intersectionDisconnect, mutationDisconnect } = lifecycle;
      let unmount = () => {};
      try {
        ({ unmount } = render(<Indicator {...baseProps} />));
        const box = screen.getByTestId('cosmic-indicator');
        const canvas = box.querySelector('canvas')!;
        expect(canvas.width).toBe(800);
        expect(canvas.height).toBe(320);
        expect(frames.size).toBe(1);

        // Offscreen pauses frames.
        lifecycle.intersect(false);
        expect(frames.size).toBe(0);
        lifecycle.intersect(true);
        expect(frames.size).toBe(1);

        // Below MIN_INDICATOR_SIZE pauses frames.
        lifecycle.resize(32, 32);
        expect(frames.size).toBe(0);

        // Restoring size + changing DPR to 2 resizes backing store cleanly.
        lifecycle.resize(800, 320);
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
  });
}
