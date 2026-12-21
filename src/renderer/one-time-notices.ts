import type { AppNotice } from '../shared/one-time-notices';
import { useToastStore } from './stores/toastStore';
import { openActionsSettings } from './features/actions/useActions';
import { openAutoSettings } from './features/dispatcher/dispatcherNav';
import { rendererLog } from './plugins/renderer-logger';
import { pluginSystemReady } from './plugins/plugin-loader';

/** Subscribe before taking; a push racing hydration is rendered only once. */
export function initNoticeListener(): () => void {
  let active = true;
  const received = new Set<string>();
  let initialized = false;
  const early: AppNotice[] = [];
  const show = (notice: AppNotice) => {
    if (!active) return;
    if (!initialized) { early.push(notice); return; }
    if (!active || received.has(notice.id) || (notice.mainOnly && window.clubhouse.window.isPopout())) return;
    received.add(notice.id);
    const action = notice.action;
    useToastStore.getState().addToast(notice.text, notice.kind,
      action?.type === 'smart-routing' ? { label: 'Review Smart routing', onClick: openAutoSettings }
        : action?.type === 'action' && action.payload.exists ? {
          label: 'Open', onClick: () => openActionsSettings({ cardId: action.payload.actionId }),
        } : undefined);
  };
  const remove = window.clubhouse.app.onNotice(show);
  // Plugin migration eligibility is collected by main; retain the startup display boundary.
  void pluginSystemReady.then(async () => {
    if (!active) return;
    const pending = await window.clubhouse.app.takePendingNotices();
    initialized = true;
    for (const notice of [...early, ...pending]) show(notice);
  }).catch(error => {
    initialized = true;
    for (const notice of early) show(notice);
    rendererLog('core:process', 'warn', 'Could not read pending notices', { meta: { error: String(error) } });
  });
  return () => { active = false; remove(); };
}
