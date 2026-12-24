/**
 * Built-in plugins a fresh install turns on at app level. Shared so the host's
 * folder settings list (main) follows the same enablement as the local settings page (renderer).
 */
export const DEFAULT_PLUGIN_IDS: readonly string[] = ['terminal', 'files', 'git', 'browser', 'canvas', 'group-project', 'sticky-note'];

/**
 * The stored list of the plugins above that were turned off for the whole app. The list of enabled plugins can't say
 * it: one missing there may be new in this version. A plugin in neither list is on.
 */
export const DISABLED_BUILTINS_KEY = 'app-disabled-builtins';
