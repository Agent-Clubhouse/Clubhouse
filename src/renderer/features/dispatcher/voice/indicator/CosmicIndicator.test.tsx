import { render, screen } from '@testing-library/react';
import { CosmicIndicator, indicatorLabel } from './CosmicIndicator';

const props = { state: 'idle' as const, muted: false, level: 0, reducedMotion: false, picture: null, fallbackColor: 'indigo' };

describe('CosmicIndicator', () => {
  it('names its state in text, so no state depends on colour', () => {
    expect(indicatorLabel('listen', false)).toBe('Voice call: listening');
    expect(indicatorLabel('listen', true)).toBe('Voice call: muted');
    // Speaking ignores the local mic mute.
    expect(indicatorLabel('speak', true)).toBe('Voice call: speaking');
    expect(indicatorLabel('think', false, true)).toBe('Voice call: thinking. Something needs you in Clubhouse.');
    render(<CosmicIndicator {...props} state="speak" />);
    expect(screen.getByRole('img', { name: 'Voice call: speaking' })).toHaveAttribute('data-state', 'speak');
  });

  it('fits responsively: full width at most, square, can shrink, never overflows (§5)', () => {
    render(<CosmicIndicator {...props} />);
    const box = screen.getByTestId('cosmic-indicator');
    for (const c of ['w-full', 'max-w-full', 'aspect-square', 'min-w-0', 'overflow-hidden']) expect(box.className).toContain(c);
    expect(box.querySelector('canvas')).toHaveClass('absolute', 'inset-0', 'w-full', 'h-full');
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
      unmount();
    } finally {
      setSrc.mockRestore();
    }
  });
});
