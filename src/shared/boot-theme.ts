/**
 * A built-in palette main hands a window so its first paint needn't trust a
 * cache written for a theme that has since been replaced (#2755). Passed like
 * the other launch values, as a command-line argument preload reads.
 */
const BOOT_THEME_ARG = '--theme-boot=';

export function bootThemeArg(vars: Record<string, string>): string {
  return BOOT_THEME_ARG + encodeURIComponent(JSON.stringify(vars));
}

export function parseBootThemeArg(argv: readonly string[]): Record<string, string> | null {
  const arg = argv.find((a) => a.startsWith(BOOT_THEME_ARG));
  if (!arg) return null;
  try {
    const vars: unknown = JSON.parse(decodeURIComponent(arg.slice(BOOT_THEME_ARG.length)));
    if (!vars || typeof vars !== 'object' || Array.isArray(vars)) return null;
    return Object.fromEntries(Object.entries(vars).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch {
    // telemetry-exempt: the window paints from its cache, as without the argument.
    return null;
  }
}

/** The theme resolved for the document being loaded, including reloads. */
export interface BootThemePalette {
  themeId: string;
  gradients: boolean;
  allowCache: boolean;
  vars: Record<string, string>;
}
