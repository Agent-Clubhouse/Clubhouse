import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { baseProps, cosmicIndicatorContract } from '../../../../../../test/cosmic-indicator-contract';
import { CosmicIndicatorV2, indicatorLabel } from './CosmicIndicatorV2';

describe('CosmicIndicatorV2 component', () => {
  cosmicIndicatorContract(CosmicIndicatorV2, indicatorLabel);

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
