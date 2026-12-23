import { useState } from 'react';

/**
 * Removes what uninstalled plugins left in a project's settings, then runs
 * `after`. `cleaning` is the plugin being cleaned up. A failure isn't shown:
 * the plugin stays listed.
 */
export function useLeftoverCleanup(projectPath: string, after: () => void | Promise<void>) {
  const [cleaning, setCleaning] = useState<string | null>(null);
  const cleanUp = (pluginId: string) => window.clubhouse.plugin.cleanupProjectInjections(pluginId, projectPath);

  const clean = async (pluginId: string) => {
    setCleaning(pluginId);
    try {
      await cleanUp(pluginId);
      await after();
    } catch { /* telemetry-exempt: it stays in the list */ } finally {
      setCleaning(null);
    }
  };

  const cleanAll = async (pluginIds: readonly string[]) => {
    for (const id of pluginIds) {
      setCleaning(id);
      try {
        await cleanUp(id);
      } catch { /* telemetry-exempt: it stays in the list */ }
    }
    setCleaning(null);
    await after();
  };

  return { cleaning, clean, cleanAll };
}
