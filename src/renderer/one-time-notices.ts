import type { AppNotice } from '../shared/one-time-notices';
import { useToastStore } from './stores/toastStore';
import { openActionsSettings } from './features/actions/useActions';
import { openAutoSettings } from './features/dispatcher/dispatcherNav';
import { rendererLog } from './plugins/renderer-logger';

/** Subscribe before taking; a push racing hydration is rendered only once. */
export function initNoticeListener(): () => void {
  let active = true;
  const received = new Set<string>();
  const show = (notice: AppNotice) => {
    if (!active || received.has(notice.id) || (notice.mainOnly && window.clubhouse.window.isPopout())) return;
    received.add(notice.id);
    const action = notice.action;
    useToastStore.getState().addToast(notice.text, notice.kind,
      action?.type === 'smart-routing' ? { label: 'Review Smart routing', onClick: openAutoSettings }
        : action?.type === 'action' && action.payload.exists ? {
          label: 'Open', onClick: () => openActionsSettings({ cardId: action.payload.actionId }),
        } : undefined, undefined, notice.sticky);
  };
  const remove = window.clubhouse.app.onNotice(show);
  void window.clubhouse.app.takePendingNotices().then(pending => {
    for (const notice of pending) show(notice);
  }).catch(error => {
    rendererLog('core:process', 'warn', 'Could not read pending notices', { meta: { error: String(error) } });
  });
  return () => { active = false; remove(); };
}
