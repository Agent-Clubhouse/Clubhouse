/** Starting a plugin where it runs: in the app, in the open project, or in both. */
import { getBuiltinPlugins } from './builtin';
import type { OpenProject } from './open-project';
import { activatePlugin } from './plugin-activation';
import { inOpenProject, isStillOpen, runsInApp, runsInProjects } from './plugin-starts';
import { deactivatePlugin } from './plugin-stop';
import { usePluginStore } from './plugin-store';

/**
 * Returns IDs of built-in plugins eligible for project-level activation.
 * Includes ALL project/dual-scoped builtins — the app-first gate in
 * handleProjectSwitch() controls actual activation via appEnabled.
 */
export function getBuiltinProjectPluginIds(): string[] {
  return getBuiltinPlugins()
    .filter(({ manifest }) => runsInProjects(manifest))
    .map(({ manifest }) => manifest.id);
}

/** Runs `start` for the app and for each of `projects` (id and path), as the plugin's scope allows. A plugin that is off there doesn't start. */
export async function startInScope(
  pluginId: string,
  projects: Iterable<[string, string | undefined]>,
  start: (projectId?: string, projectPath?: string) => Promise<void>,
): Promise<void> {
  const manifest = usePluginStore.getState().plugins[pluginId]?.manifest;
  if (!manifest) return;
  if (runsInApp(manifest)) await start();
  if (!runsInProjects(manifest)) return;
  for (const [projectId, projectPath] of projects) {
    if (isStillOpen(projectId)) await start(projectId, projectPath);
  }
}

/**
 * Starts a plugin that was just turned on or approved, app-wide and in the open
 * project, where it is on. Other projects start it when they are opened.
 */
export function startPlugin(pluginId: string, open?: OpenProject): Promise<void> {
  return startInScope(pluginId, inOpenProject(open), (projectId, projectPath) => activatePlugin(pluginId, projectId, projectPath));
}

export async function handleProjectSwitch(
  oldProjectId: string | null,
  newProjectId: string,
  newProjectPath: string,
): Promise<void> {
  const store = usePluginStore.getState();

  // Deactivate project-scoped and dual-scoped plugins for the old project
  if (oldProjectId) {
    const oldEnabled = store.projectEnabled[oldProjectId] || [];
    for (const pluginId of oldEnabled) {
      const entry = store.plugins[pluginId];
      if (entry && runsInProjects(entry.manifest)) await deactivatePlugin(pluginId, oldProjectId);
    }
  }

  // Activate project-scoped and dual-scoped plugins for the new project.
  // One that is off in the app doesn't start (app-first gate).
  const newEnabled = store.projectEnabled[newProjectId] || [];
  for (const pluginId of newEnabled) {
    const entry = store.plugins[pluginId];
    if (entry && runsInProjects(entry.manifest)) await activatePlugin(pluginId, newProjectId, newProjectPath);
  }
}
