/**
 * Main-process store for plugin-contributed themes.
 *
 * The theme registry lives in the renderer process, so plugin-contributed
 * themes registered there are invisible to MCP tools running in main.
 * This store receives synced theme summaries from the renderer via IPC
 * so the assistant's `list_themes` tool can surface them.
 *
 * This is the first instance of a general pattern: the renderer pushes
 * plugin contributions to main so MCP tools can enumerate them.
 */

export interface PluginThemeSummary {
  id: string;
  name: string;
  type: 'dark' | 'light';
}

let pluginThemes: PluginThemeSummary[] = [];

/** Replace the full set of plugin-contributed themes. Called from IPC handler. */
export function syncPluginThemes(themes: PluginThemeSummary[]): void {
  pluginThemes = themes;
}

/** Get the current list of plugin-contributed theme summaries. */
export function getPluginThemes(): PluginThemeSummary[] {
  return pluginThemes;
}

/** Reset store state — useful for testing. */
export function _reset(): void {
  pluginThemes = [];
}
