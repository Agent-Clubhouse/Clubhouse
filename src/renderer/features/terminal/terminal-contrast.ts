import type { ThemeDefinition } from '../../../shared/types';

/** xterm's `minimumContrastRatio` for a terminal drawn with a theme of this type. */
export function terminalContrastRatio(_type: ThemeDefinition['type'] | undefined): number {
  return 1;
}
