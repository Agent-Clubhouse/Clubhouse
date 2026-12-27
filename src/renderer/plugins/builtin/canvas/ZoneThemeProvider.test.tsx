import { act, fireEvent, render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { BUILTIN_THEMES, registerTheme, unregisterTheme } from '../../../themes';
import { ZoneThemeProvider } from './ZoneThemeProvider';

describe('zone chat colours', () => {
  it('tracks late registration, same-ID updates and removal independently of the outer theme', () => {
    const id = 'plugin:zone:rose';
    const light = BUILTIN_THEMES['catppuccin-latte'];
    const plugin = { ...light, id, colors: { ...light.colors, accent: '#be5e77', emphasis: undefined } };
    const { getByText, getByRole, unmount } = render(
      <ZoneThemeProvider themeId="catppuccin-mocha">
        <span>Outside</span>
        <ZoneThemeProvider themeId={id}>
          <strong>Inside</strong>
          <textarea aria-label="Reply" />
        </ZoneThemeProvider>
      </ZoneThemeProvider>,
    );
    const draft = getByRole('textbox');
    const zone = getByText('Inside').parentElement!;
    const check = (override: string) => {
      expect(getByRole('textbox')).toBe(draft);
      expect(draft).toHaveFocus();
      expect(draft).toHaveValue('Unsent reply');
      expect(getByText('Inside').parentElement).toBe(zone);
      expect(zone.style.getPropertyValue('--ctp-emphasis')).toBe(override);
      expect(getByText('Outside').parentElement!.style.getPropertyValue('--ctp-emphasis')).toBe('203 166 247');
    };
    try {
      draft.focus();
      fireEvent.change(draft, { target: { value: 'Unsent reply' } });
      check(''); // Inherit from the outer theme until the pack is available.
      act(() => registerTheme(plugin));
      check('131 65 82');
      act(() => registerTheme({ ...plugin, colors: { ...plugin.colors, accent: '#000099', emphasis: 'invalid' } }));
      check('0 0 134');
      act(() => unregisterTheme(id));
      check('');
      expect(zone.style.length).toBe(0);
    } finally {
      unmount();
      unregisterTheme(id);
    }
  });
});
