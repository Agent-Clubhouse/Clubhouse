import { isRemoteProjectId } from '../stores/remoteProjectStore';
import { useProjectStore } from '../stores/projectStore';

/** The path a plugin gets for a project on a paired computer. */
export const REMOTE_PROJECT_PATH = '__remote__';

/** The project that is open, with the path its plugins start with. */
export interface OpenProject {
  activeProjectId?: string;
  activeProjectPath?: string;
}

/** The open project, for starting a plugin in it as a project switch does. */
export function openProjectForPlugins(
  { activeProjectId, projects }: Pick<ReturnType<typeof useProjectStore.getState>, 'activeProjectId' | 'projects'> = useProjectStore.getState(),
): OpenProject {
  if (!activeProjectId) return {};
  return {
    activeProjectId,
    activeProjectPath: isRemoteProjectId(activeProjectId) ? REMOTE_PROJECT_PATH : projects.find((p) => p.id === activeProjectId)?.path,
  };
}
