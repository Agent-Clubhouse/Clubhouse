import type { PluginContext, ThemeAPI, ThemeInfo, Disposable } from '../../shared/plugin-types';
import { activeThemePalette, useThemeStore } from '../stores/themeStore';

function buildThemeInfo(state = useThemeStore.getState()): ThemeInfo {
  const theme = activeThemePalette(state.theme, state.experimentalGradients);
  const info: ThemeInfo = {
    id: theme.id,
    name: theme.name,
    type: theme.type,
    colors: { ...theme.colors },
    hljs: { ...theme.hljs },
    terminal: { ...theme.terminal },
  };
  // Fonts and gradients are exposed unless the themeGradients setting is saved off
  if (state.experimentalGradients) {
    if (theme.fonts) info.fonts = { ...theme.fonts };
    if (theme.gradients) info.gradients = { ...theme.gradients };
  }
  return info;
}

export function createThemeAPI(ctx: PluginContext): ThemeAPI {
  return {
    getCurrent(): ThemeInfo {
      return buildThemeInfo();
    },
    onDidChange(callback: (theme: ThemeInfo) => void): Disposable {
      // Track the applied theme, not the selection: when the selected plugin theme is
      // unregistered the store keeps themeId and only swaps in the fallback theme.
      // The definition, not just its id: a pack update re-registers the same id
      // with new colours (#2123).
      // And the setting: turning it on or off changes what a theme exposes.
      let prev = useThemeStore.getState().theme;
      let prevGradients = useThemeStore.getState().experimentalGradients;
      const unsub = useThemeStore.subscribe((state) => {
        if (state.theme !== prev || state.experimentalGradients !== prevGradients) {
          prev = state.theme;
          prevGradients = state.experimentalGradients;
          callback(buildThemeInfo(state));
        }
      });
      const disposable = { dispose: unsub };
      ctx.subscriptions.push(disposable);
      return disposable;
    },
    getColor(token: string): string | null {
      // Support dotted notation: 'hljs.keyword', 'terminal.red', or plain 'accent'
      const part = (['hljs', 'terminal'] as const).find((name) => token.startsWith(`${name}.`));
      const colors = buildThemeInfo()[part ?? 'colors'] as Record<string, string>;
      return colors[part ? token.slice(part.length + 1) : token] ?? null;
    },
  };
}
