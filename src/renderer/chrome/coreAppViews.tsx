import type { ComponentType } from 'react';
import { lazyView } from '../components/lazy-view';
import { GROUP_PROJECTS_VIEW_ID } from './coreAppItems';

/** Group Projects loads the first time it opens (#4515). */
export const GroupProjectsPane = lazyView('Group Projects', async () => (await import('../features/group-projects/GroupProjectsPane')).GroupProjectsPane);

/** The main-pane views of the core app-row entries, by id. Consulted before any plugin's app view. */
const CORE_APP_VIEWS: Record<string, ComponentType> = {
  [GROUP_PROJECTS_VIEW_ID]: () => <GroupProjectsPane surface="main" />,
};

export function coreAppViewFor(id: string): ComponentType | null {
  return Object.prototype.hasOwnProperty.call(CORE_APP_VIEWS, id) ? CORE_APP_VIEWS[id] : null;
}
