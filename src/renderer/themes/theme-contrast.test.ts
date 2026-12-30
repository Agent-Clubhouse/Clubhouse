import { describe, expect, it } from 'vitest';
import { contrastRatio, gradientBackdrops, mixColors } from '../../shared/theme-colors';
import { THEME_PAIRS } from '../../shared/theme-pairs';
import { BUILTIN_THEMES } from './index';
import { TURN_FOOTER_CONTRAST_FLOOR, turnFooterColor } from './theme-contrast';

describe('turnFooterColor', () => {
  const white = '#ffffff';
  const colors = {
    base: white, mantle: white, crust: white, surface0: white, surface1: white, surface2: white,
    subtext1: '#707070', text: '#000000',
  };
  const lowest = (color: string, bgs: readonly string[]) => Math.min(...bgs.map((bg) => contrastRatio(color, bg)));

  it('leaves a colour that already reads alone', () => {
    expect(turnFooterColor(colors, '#555555')).toBeUndefined();
  });

  it('starts at subtext1 when that is enough', () => {
    expect(turnFooterColor(colors, '#999999')).toBe('#707070');
  });

  it.each(['base', 'mantle', 'crust', 'stop'] as const)(
    'steps toward text only as far as the darkest backdrop (%s) needs', (role) => {
      const dark = '#dddddd';
      const changed = role === 'stop' ? colors : { ...colors, [role]: dark };
      const result = turnFooterColor(changed, '#999999', role === 'stop' ? [dark] : [])!;
      expect(contrastRatio(result, dark)).toBeGreaterThanOrEqual(TURN_FOOTER_CONTRAST_FLOOR);
      const step = Array.from({ length: 256 }, (_, i) => mixColors(colors.subtext1, colors.text, i / 255)).indexOf(result);
      expect(step).toBeGreaterThan(0);
      expect(contrastRatio(mixColors(colors.subtext1, colors.text, (step - 1) / 255), dark)).toBeLessThan(TURN_FOOTER_CONTRAST_FLOOR);
    },
  );

  it.each(['surface0', 'surface1', 'surface2'] as const)('ignores %s, which never sits behind the footer', (role) => {
    // Either colour would fail on this surface if it counted.
    const changed = { ...colors, [role]: '#555555' };
    expect(turnFooterColor(changed, '#555555')).toBeUndefined();
    expect(turnFooterColor(changed, '#999999')).toBe('#707070');
  });

  it('stops at text when no shade reaches the floor', () => {
    const changed = { ...colors, crust: '#333333' };
    expect(turnFooterColor(changed, '#999999')).toBe('#000000');
  });

  it.each(['#ff8080', '#80a0ff'])('steps a failing label from its own colour %s, not from subtext1', (role) => {
    const dark = '#dddddd';
    const changed = { ...colors, crust: dark };
    const result = turnFooterColor(changed, role, [], role)!;
    const shades = Array.from({ length: 256 }, (_, i) => mixColors(role, colors.text, i / 255));
    const step = shades.indexOf(result);
    expect(step).toBeGreaterThan(0);
    expect(lowest(result, [white, dark])).toBeGreaterThanOrEqual(TURN_FOOTER_CONTRAST_FLOOR);
    expect(lowest(shades[step - 1], [white, dark])).toBeLessThan(TURN_FOOTER_CONTRAST_FLOOR);
  });

  it('leaves a label colour that already reads alone', () => {
    expect(turnFooterColor(colors, '#b00000', [], '#b00000')).toBeUndefined();
  });

  const originals = THEME_PAIRS.flatMap((pair) => [pair.light, pair.dark])
    .filter((reference) => !reference.standIn && !reference.palette);

  it.each([false, true])('reads behind the footer on every original paired side (gradients=%s)', (gradientsOn) => {
    expect(new Set(originals.map(({ id }) => BUILTIN_THEMES[id].type))).toEqual(new Set(['light', 'dark']));
    for (const { id } of originals) {
      const { colors: palette, gradients } = BUILTIN_THEMES[id];
      const stops = gradientsOn ? gradientBackdrops(gradients?.background, palette.base) : [];
      const bgs = [palette.base, palette.mantle, palette.crust, ...stops];
      const footer = turnFooterColor(palette, palette.overlay0, stops) ?? palette.overlay0;
      expect(lowest(footer, bgs), id).toBeGreaterThanOrEqual(TURN_FOOTER_CONTRAST_FLOOR);
      for (const role of [palette.subtext0, palette.error]) {
        const label = turnFooterColor(palette, role, stops, role) ?? role;
        expect(lowest(label, bgs), `${id} ${role}`).toBeGreaterThanOrEqual(TURN_FOOTER_CONTRAST_FLOOR);
      }
    }
  });
});
