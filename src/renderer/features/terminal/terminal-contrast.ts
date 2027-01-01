import type { ThemeDefinition } from '../../../shared/types';

/**
 * xterm's `minimumContrastRatio` for a terminal drawn with a theme of this type.
 *
 * Programs use white both as text and as the text on their colored blocks, so no
 * single palette value reads in both places on a light theme (#6843). xterm
 * instead adjusts each cell against its own background and never lowers a
 * cell's contrast. At 3, white stays over 2.3:1 on the gradient stops too,
 * which are a little darker than the terminal background it measures against.
 * Dark themes are drawn as their palettes say.
 */
export function terminalContrastRatio(type: ThemeDefinition['type'] | undefined): number {
  return type === 'light' ? 3 : 1;
}
