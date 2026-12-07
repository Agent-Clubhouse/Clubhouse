/**
 * Internal renderer-side gate for isolated community plugin execution (#4939 step 4).
 *
 * DORMANT IN PRODUCTION:
 * - `PLUGIN_ISOLATION_ENABLED_BY_DEFAULT` is `false`.
 * - There is NO user-visible setting, experimental flag, or settings-file change.
 * - Enabled only when main passed the unpackaged dev/E2E launch argument
 *   (`window.clubhouse.plugin.isolationEnabled === true`), or via the
 *   test-only override helper in Vitest.
 */
export const PLUGIN_ISOLATION_ENABLED_BY_DEFAULT = false;

let testOverride: boolean | null = null;

export function isPluginIsolationEnabled(): boolean {
  if (testOverride !== null) return testOverride;
  if (PLUGIN_ISOLATION_ENABLED_BY_DEFAULT) return true;
  if (typeof window === 'undefined') return false;
  const pluginBridge = (window as unknown as {
    clubhouse?: { plugin?: { isolationEnabled?: boolean } };
  }).clubhouse?.plugin;
  return pluginBridge?.isolationEnabled === true;
}

/** @internal — Vitest-only override for exercising isolated mode without main argv. */
export function _setPluginIsolationEnabledForTests(enabled: boolean | null): void {
  testOverride = enabled;
}
