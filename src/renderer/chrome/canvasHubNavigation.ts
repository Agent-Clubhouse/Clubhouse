import { useUIStore } from '../stores/uiStore';
import { useProjectStore } from '../stores/projectStore';
import { useChromeStore } from './chromeStore';
import { requestCanvasSelection, cancelPendingCanvasHubSelection } from '../plugins/builtin/canvas/canvas-hub-selection';

/** Host stores stay in Chrome; the builtin only owns the hydration intent. */
export function requestCanvasHubSelection(projectId?: string, canvasId?: string, create = true): void {
  const route = projectId ? 'plugin:canvas' : 'plugin:app:canvas';
  const checkRoute = () => {
    const ui = useUIStore.getState();
    if (ui.explorerTab !== route || ui.activeHostId !== null || ui.dispatcherOpen
      || useChromeStore.getState().newAgent
      || useProjectStore.getState().activeProjectId !== (projectId ?? null)) cancelPendingCanvasHubSelection();
  };
  const unsubscribeUI = useUIStore.subscribe(checkRoute);
  const unsubscribeProject = useProjectStore.subscribe(checkRoute);
  const unsubscribeChrome = useChromeStore.subscribe(checkRoute);
  requestCanvasSelection(projectId, canvasId, () => { unsubscribeUI(); unsubscribeProject(); unsubscribeChrome(); }, create);
  checkRoute();
}
