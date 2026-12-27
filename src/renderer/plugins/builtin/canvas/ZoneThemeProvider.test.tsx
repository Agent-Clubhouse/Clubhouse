import { act, render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { BUILTIN_THEMES, registerTheme, unregisterTheme } from '../../../themes';
import { ZoneThemeProvider } from './ZoneThemeProvider';

describe('zone chat colours', () => {
  it('tracks late registration, same-ID updates and removal independently of the outer theme', () => {
    const id = 'plugin:zone:rose';
    const light = BUILTIN_THEMES['catppuccin-latte'];
    const plugin = { ...light, id, colors: { ...light.colors, accent: '#be5e77', emphasis: undefined } };
    const { getByText, unmount } = render(
      <ZoneThemeProvider themeId="catppuccin-mocha">
        <span>Outside</span>
        <ZoneThemeProvider themeId={id}><strong>Inside</strong></ZoneThemeProvider>
      </ZoneThemeProvider>,
    );
    const emphasis = (label: string) => getByText(label).parentElement!.style.getPropertyValue('--ctp-emphasis');
    try {
      expect(emphasis('Inside')).toBe('203 166 247');
      act(() => registerTheme(plugin));
      expect(emphasis('Inside')).toBe('131 65 82');
      act(() => registerTheme({ ...plugin, colors: { ...plugin.colors, accent: '#000099', emphasis: 'invalid' } }));
      expect(emphasis('Inside')).toBe('0 0 134');
      expect(emphasis('Outside')).toBe('203 166 247');
      act(() => unregisterTheme(id));
      expect(emphasis('Inside')).toBe('203 166 247');
    } finally {
      unmount();
      unregisterTheme(id);
    }
  });
});
