/** Clears badges when what they point at is opened, and keeps the Dock's count up to date. */
import { initDockBadgeSync, useBadgeStore } from './badgeStore';
import { useProjectStore } from './projectStore';
import { useUIStore } from './uiStore';

let sideEffectUnsubs: Array<() => void> = [];

export function initBadgeSideEffects(): void {
  // Tear down previous subscriptions (idempotency for HMR)
  for (const unsub of sideEffectUnsubs) unsub();
  sideEffectUnsubs = [];

  // Auto-clear on project switch
  let prevProjectId = useProjectStore.getState().activeProjectId;
  sideEffectUnsubs.push(useProjectStore.subscribe((state) => {
    const nextProjectId = state.activeProjectId;
    if (nextProjectId && nextProjectId !== prevProjectId) {
      useBadgeStore.getState().clearProjectBadges(nextProjectId);
    }
    prevProjectId = nextProjectId;
  }));

  // Auto-clear on explorer tab switch
  let prevTab = useUIStore.getState().explorerTab;
  sideEffectUnsubs.push(useUIStore.subscribe((state) => {
    const nextTab = state.explorerTab;
    if (nextTab !== prevTab) {
      const projectId = useProjectStore.getState().activeProjectId;

      // Clear explorer-tab badges when switching to that tab
      if (projectId && nextTab !== 'settings' && nextTab !== 'help' && !nextTab.startsWith('plugin:app:')) {
        useBadgeStore.getState().clearByTarget({ kind: 'explorer-tab', projectId, tabId: nextTab });
      }

      // Clear app-plugin badges when switching to that plugin
      if (nextTab.startsWith('plugin:app:')) {
        const pluginId = nextTab.replace('plugin:app:', '');
        useBadgeStore.getState().clearByTarget({ kind: 'app-plugin', pluginId });
      }
    }
    prevTab = nextTab;
  }));

  // Dock badge sync — recalculate when badges OR badge settings change
  sideEffectUnsubs.push(initDockBadgeSync());
}
