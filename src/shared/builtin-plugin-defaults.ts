/**
 * Built-in plugins a fresh install turns on at app level. Shared so the host's
 * folder settings list (main) follows the same enablement as the local settings page (renderer).
 */
export const BASE_DEFAULT_PLUGIN_IDS: readonly string[] = ['terminal', 'files', 'git', 'browser', 'review', 'canvas', 'group-project', 'sticky-note'];

/** The default set, with Goobers when its experimental flag is on. */
export function defaultEnabledPluginIds(goobersFlag: boolean): string[] {
  return goobersFlag ? [...BASE_DEFAULT_PLUGIN_IDS, 'goobers'] : [...BASE_DEFAULT_PLUGIN_IDS];
}
