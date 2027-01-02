/**
 * App wiring for Framebriar feedback: one FeedbackService, started with the app. It stays
 * idle until the user connects an invitation in Settings, Feedback; the Feedback button
 * appears only once capture is allowed. After quit begins nothing can start it again.
 */

import * as path from 'path';
import { app, Menu, net, safeStorage } from 'electron';
import { IPC } from '../../../shared/ipc-channels';
import { appLog } from '../log-service';
import { broadcastToAllWindows } from '../../util/ipc-broadcast';
import type { FeedbackService } from './feedback-service';
import { buildSha } from '../../build-info';
import { recentBreadcrumbs } from '../breadcrumbs';
import { notifyFramebriarConnectionChanged, setFramebriarTelemetrySource } from '../../telemetry/destinations/framebriar-source';
import { errorText } from '../../../shared/error-text';

let service: FeedbackService | null = null;
let pending: Promise<FeedbackService> | null = null;
let quitting = false;

/** The app menu's Capture Feedback Screenshot item (#2101); see menu.ts. */
export const FEEDBACK_CAPTURE_MENU_ID = 'feedback-capture';

/** Grey out the shortcut's menu item while feedback can't capture (not set up, quitting). */
export function setFeedbackCaptureEnabled(enabled: boolean): void {
  const item = Menu.getApplicationMenu()?.getMenuItemById(FEEDBACK_CAPTURE_MENU_ID);
  if (item) item.enabled = enabled;
}

/** Feedback is always available until quit begins. */
export function isFeedbackEnabled(): boolean {
  return !quitting;
}

export async function getFeedbackService(): Promise<FeedbackService> {
  if (quitting) throw new Error('Clubhouse is quitting');
  if (service) return service;
  if (pending) return pending;
  const load = (async () => {
    const [{ FeedbackService }, { collectFeedbackDiagnostics, startFeedbackDiagnostics }] = await Promise.all([
      import(/* webpackChunkName: "feedback-service" */ './feedback-service'),
      import(/* webpackChunkName: "feedback-service" */ './feedback-diagnostics'),
    ]);
    if (quitting) throw new Error('Clubhouse is quitting');
    startFeedbackDiagnostics();
    const s = new FeedbackService({
      safeStorage,
      dataDir: path.join(app.getPath('userData'), 'framebriar'),
      appVersion: app.getVersion(),
      buildSha: buildSha(),
      breadcrumbs: recentBreadcrumbs,
      diagnostics: collectFeedbackDiagnostics,
      isOnline: () => net.isOnline(),
      log: (level, msg, meta) => appLog('core:feedback', level, msg, meta ? { meta } : undefined),
    });
    // The button, notices and Settings follow main's status in every window.
    s.onChange((status) => broadcastToAllWindows(IPC.FEEDBACK.STATUS_CHANGED, status));
    // Telemetry export to Framebriar follows Feedback's connection (spec §6.11).
    setFramebriarTelemetrySource(() => (service === s ? s.telemetryExport() : null));
    let wasConnected = false;
    s.onChange(() => {
      const now = s.telemetryConnected;
      if (now !== wasConnected) {
        wasConnected = now;
        notifyFramebriarConnectionChanged();
      }
    });
    // The capture shortcut works exactly when the Feedback button shows.
    s.onChange((status) => setFeedbackCaptureEnabled(status.canCapture));
    service = s;
    return s;
  })();
  pending = load;
  try {
    return await load;
  } finally {
    if (pending === load) pending = null;
  }
}

/** Returns the already-loaded service without triggering a chunk load, or null if unloaded or quitting. */
export function getLoadedFeedbackService(): FeedbackService | null {
  return quitting ? null : service;
}

/** Called after the main window exists (app ready: Linux safeStorage backends load late). */
export function startFeedback(): void {
  if (!isFeedbackEnabled()) return;
  void getFeedbackService().then(
    // telemetry-exempt: the service logs its own start failure; status shows it to the user.
    (s) => (service === s && !quitting ? s.start().catch(() => {}) : undefined),
    (err) => {
      if (!quitting) {
        appLog('core:feedback', 'error', 'Failed to load feedback service', {
          meta: { error: errorText(err) },
        });
      }
    },
  );
}

/** Stop the running service (one bounded flush; the outbox and enrollment stay on disk). */
async function stopService(): Promise<void> {
  const s = service;
  service = null;
  setFramebriarTelemetrySource(null);
  // Telemetry drops the Framebriar destination along with Feedback.
  if (s?.telemetryConnected) notifyFramebriarConnectionChanged();
  await s?.shutdown();
}

/** App quit: stop for good, so a late IPC call can't start a new service. */
export async function shutdownFeedback(): Promise<void> {
  quitting = true;
  setFeedbackCaptureEnabled(false);
  if (pending) await pending.catch(() => {});
  await stopService();
}

/** For tests. */
export function resetFeedbackService(): void {
  service = null;
  pending = null;
  quitting = false;
}
