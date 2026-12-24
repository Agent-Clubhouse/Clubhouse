import type { SettingsSubPage } from '../../shared/types';
import { useUIStore } from './uiStore';

/** Show one of the app's settings pages, opening Settings if it isn't already. */
export function openSettingsPage(page: SettingsSubPage): void {
  const ui = useUIStore.getState();
  ui.setSettingsContext('app');
  ui.setSettingsSubPage(page);
  if (ui.explorerTab !== 'settings') ui.toggleSettings();
}
