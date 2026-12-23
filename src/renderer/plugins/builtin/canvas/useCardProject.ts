import { useMemo } from 'react';
import type { CanvasWidgetComponentProps } from '../../../../shared/plugin-types';

/** The project a card shows: the one chosen on it or, on a project's own canvas, that project. */
export function useCardProject({ api, metadata }: Pick<CanvasWidgetComponentProps, 'api' | 'metadata'>) {
  const isAppMode = api.context.mode === 'app';
  const projects = useMemo(() => api.projects.list(), [api]);
  const projectId = (metadata.projectId as string) || (isAppMode ? undefined : api.context.projectId);
  const activeProject = useMemo(
    () => projectId ? projects.find((p) => p.id === projectId) : null,
    [projects, projectId],
  );
  return { isAppMode, projects, projectId, activeProject };
}
