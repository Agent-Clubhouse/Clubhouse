/** The themes a plugin pack brings. */
import type { PluginThemeDeclaration } from '../../shared/plugin-types';
import type { HljsColors, TerminalColors, ThemeColors, ThemeDefinition, ThemeFonts, ThemeGradients } from '../../shared/types';
import { registerTheme, unregisterTheme } from '../themes';

/** Build a namespaced theme ID for a plugin-contributed theme. */
function packThemeId(pluginId: string, themeId: string): string {
  return `plugin:${pluginId}:${themeId}`;
}

/** Convert a plugin theme declaration to a ThemeDefinition and register it. */
export function registerPackThemes(pluginId: string, themes: PluginThemeDeclaration[]): void {
  for (const decl of themes) {
    const def: ThemeDefinition = {
      id: packThemeId(pluginId, decl.id),
      name: decl.name,
      type: decl.type,
      colors: decl.colors as ThemeColors,
      hljs: decl.hljs as HljsColors,
      terminal: decl.terminal as TerminalColors,
      ...(decl.fonts ? { fonts: decl.fonts as ThemeFonts } : {}),
      ...(decl.gradients ? { gradients: decl.gradients as ThemeGradients } : {}),
    };
    registerTheme(def);
  }
}

/** Unregister all themes contributed by a plugin. */
export function unregisterPackThemes(pluginId: string, themes: PluginThemeDeclaration[]): void {
  for (const decl of themes) {
    unregisterTheme(packThemeId(pluginId, decl.id));
  }
}
