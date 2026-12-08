import { render, screen } from '@testing-library/react';
import { CosmicIndicator, indicatorLabel } from './CosmicIndicator';

const props = { state: 'idle' as const, muted: false, level: 0, reducedMotion: false, picture: null, fallbackColor: 'indigo' };

describe('CosmicIndicator', () => {
  it('names its state for assistive tech, and says muted while listening muted', () => {
    expect(indicatorLabel('listen', false)).toBe('Voice call: listening');
    expect(indicatorLabel('listen', true)).toBe('Voice call: muted');
    expect(indicatorLabel('speak', true)).toBe('Voice call: speaking');
    render(<CosmicIndicator {...props} state="speak" />);
    expect(screen.getByRole('img', { name: 'Voice call: speaking' })).toHaveAttribute('data-state', 'speak');
  });

  it('fills its box without overflowing it (B3)', () => {
    render(<CosmicIndicator {...props} />);
    const box = screen.getByTestId('cosmic-indicator');
    expect(box.className).toContain('overflow-hidden');
    expect(box.className).toContain('min-w-0');
    expect(box.querySelector('canvas')).toHaveClass('absolute', 'inset-0', 'w-full', 'h-full');
  });

  it('renders without a 2D context, and never loads a remote picture', () => {
    const made: string[] = [];
    const setSrc = vi.spyOn(HTMLImageElement.prototype, 'src', 'set').mockImplementation((v: string) => { made.push(v); });
    try {
      const { rerender } = render(<CosmicIndicator {...props} picture="https://example.com/me.png" />);
      rerender(<CosmicIndicator {...props} picture="file:///Users/me/me.png" />);
      expect(made).toEqual([]);
      rerender(<CosmicIndicator {...props} picture="data:image/png;base64,iVBORw0KGgo=" />);
      expect(made).toEqual(['data:image/png;base64,iVBORw0KGgo=']);
    } finally {
      setSrc.mockRestore();
    }
  });
});
