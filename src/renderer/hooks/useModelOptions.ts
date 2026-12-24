import { useProjectStore } from '../stores/projectStore';
import { useReadFor } from './useRead';

const LOADING_OPTIONS = [{ id: 'default', label: 'Default' }];

interface ModelOptionsResult {
  options: Array<{ id: string; label: string }>;
  loading: boolean;
}

/**
 * Fetches model options from the orchestrator provider for `projectPath`, or the
 * active project when none is given.
 * Options belong to the path and orchestrator they were read for, so a change
 * shows the placeholder and `loading` in the same render: there is no render
 * where stale or placeholder options look loaded (#2375).
 */
export function useModelOptions(orchestrator?: string, projectPath?: string): ModelOptionsResult {
  // Only the path, so a change to the project list doesn't re-render the caller (#4352).
  const path = useProjectStore((s) => projectPath ?? s.projects.find((p) => p.id === s.activeProjectId)?.path);
  // An error keeps the placeholder.
  const options = useReadFor(!!path, [path, orchestrator], async () => {
    const result = await window.clubhouse.agent.getModelOptions(path!, orchestrator);
    return Array.isArray(result) && result.length > 0 ? result : LOADING_OPTIONS;
  }, LOADING_OPTIONS);
  return { options: options ?? LOADING_OPTIONS, loading: !!path && !options };
}
