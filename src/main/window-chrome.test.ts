import { describe, it, expect } from 'vitest';
import { newChromeEnabled, titleBarOptions, usesTitleBarOverlay } from './window-chrome';

const colors = { mantle: '#111', text: '#eee' };

describe('window chrome', () => {
  it('keeps the traffic lights on macOS', () => {
    expect(usesTitleBarOverlay('darwin')).toBe(false);
    expect(titleBarOptions('darwin', colors)).toEqual({ titleBarStyle: 'hiddenInset' });
  });

  it.each(['win32', 'linux'] as const)('uses the overlay on %s', (platform) => {
    expect(usesTitleBarOverlay(platform)).toBe(true);
    expect(titleBarOptions(platform, colors)).toEqual({
      titleBarStyle: 'hidden', titleBarOverlay: { color: '#111', symbolColor: '#eee', height: 38 },
    });
  });

  // Over a saved false or an unreadable file: stable-mode-gates.test.ts, on the real settings.
  it('always opens the new layout (#3983)', () => {
    expect(newChromeEnabled()).toBe(true);
  });
});
