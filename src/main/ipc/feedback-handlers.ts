/**
 * IPC for Framebriar screenshot feedback (src/main/services/framebriar). Once quit begins,
 * status reports a stopped service and every action is refused. The renderer is not a trust boundary: only Clubhouse's own
 * windows may call (not webview-hosted plugin pages), notes and scene are untrusted text
 * (the SDK also redacts and bounds them), and capture is only ever Clubhouse's own
 * windows' contents (the caller first, then the other app windows), never the desktop.
 */
import { BrowserWindow, ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { FEEDBACK_MAX_PNG_BYTES, type FeedbackSendInput, type RendererBreadcrumb } from '../../shared/feedback-types';
import { getFeedbackService, isFeedbackEnabled } from '../services/framebriar';
import { stoppedFeedbackStatus } from '../services/framebriar/feedback-service';
import { recordRendererBreadcrumb } from '../services/breadcrumbs';
import { appLog } from '../services/log-service';
import { recordFeedbackRefused } from '../telemetry/feedback-telemetry';
import { objectArg, stringArg, withHostSender, withHostValidatedArgs, withHostValidatedListener } from './validation';
import { findMainWindow, listPopoutWindows } from './window-handlers';
import type { CaptureSource } from '../services/framebriar/feedback-service';

const MAX_NOTES = 4000;
/** Base64 length of the largest PNG feedback sends (4 chars per 3 bytes, padded). */
const MAX_ANNOTATED_BASE64 = Math.ceil(FEEDBACK_MAX_PNG_BYTES / 3) * 4;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const DRAFT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHOT_ID = /^s\d{1,2}$/;
/** The SDK's tokens are opaque, so only their size is checked here. */
const MAX_HELD_TOKEN = 128;

/**
 * Every Clubhouse window worth a screenshot (#2100): `first` (the window feedback started
 * from), then the main window and pop-outs. Hidden, minimized and closed windows are left out.
 */
export function captureSources(first: BrowserWindow | null): CaptureSource[] {
  const main = findMainWindow();
  const windows: Array<{ window: BrowserWindow; label: string }> = [
    ...(main ? [{ window: main, label: 'Main window' }] : []),
    ...listPopoutWindows(),
  ].filter((w) => !w.window.isDestroyed() && w.window.isVisible() && !w.window.isMinimized());
  if (first && !first.isDestroyed()) {
    const i = windows.findIndex((w) => w.window === first);
    const [entry] = i >= 0 ? windows.splice(i, 1) : [{ window: first, label: 'This window' }];
    windows.unshift(entry);
  }
  return windows.map(({ window, label }) => ({ label, grab: async () => (await window.webContents.capturePage()).toPNG() }));
}

/**
 * The keyboard shortcut (#2101): capture right away, from whichever Clubhouse window has
 * focus, then hand the draft to the main window's review dialog. Runs in main from the
 * menu accelerator, so no renderer sees a keydown first and hover states stay on screen.
 */
export async function captureFromShortcut(from?: BrowserWindow | null): Promise<void> {
  if (!isFeedbackEnabled()) return;
  const service = getFeedbackService();
  if (!(await service.currentStatus()).canCapture) {
    appLog('core:feedback', 'info', 'Feedback shortcut ignored: feedback is not set up');
    recordFeedbackRefused('not-configured');
    return;
  }
  const main = findMainWindow();
  if (!main || main.isDestroyed()) {
    // The review dialog lives in the main window (macOS keeps running with only a pop-out).
    appLog('core:feedback', 'info', 'Feedback shortcut ignored: no main window to review in');
    recordFeedbackRefused('no-main-window');
    return;
  }
  const draft = await service.captureDraft(captureSources(from ?? BrowserWindow.getFocusedWindow()), 'shortcut');
  if (main.isMinimized()) main.restore();
  main.focus();
  main.webContents.send(IPC.FEEDBACK.CAPTURED, draft);
}

/** The calling application window; webviews and other senders are refused. */
function callerWindow(event: Electron.IpcMainInvokeEvent): BrowserWindow {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) {
    appLog('core:feedback', 'warn', 'Rejected feedback request: caller is not an application window');
    recordFeedbackRefused('unauthorized-caller');
    throw new Error('Feedback request rejected: unauthorized caller');
  }
  return win;
}

function requireEnabled(event: Electron.IpcMainInvokeEvent): BrowserWindow {
  const win = callerWindow(event);
  if (!isFeedbackEnabled()) throw new Error('Clubhouse is quitting');
  return win;
}

export function validateSendInput(value: FeedbackSendInput, argName: string): void {
  const allowed = new Set(['draftId', 'notes', 'includeScreenshot', 'includeCorrelation', 'includeDiagnostics', 'scene', 'annotatedPng', 'shotId', 'noEdits']);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(`${argName}.${key} is not a recognized field`);
  }
  if (typeof value.notes !== 'string' || value.notes.length > MAX_NOTES) throw new Error(`${argName}.notes must be a string of at most ${MAX_NOTES} characters`);
  if (typeof value.includeScreenshot !== 'boolean') throw new Error(`${argName}.includeScreenshot must be a boolean`);
  if (value.includeCorrelation !== undefined && typeof value.includeCorrelation !== 'boolean') throw new Error(`${argName}.includeCorrelation must be a boolean`);
  if (value.includeDiagnostics !== undefined && typeof value.includeDiagnostics !== 'boolean') throw new Error(`${argName}.includeDiagnostics must be a boolean`);
  if (typeof value.draftId !== 'string' || !DRAFT_ID.test(value.draftId)) throw new Error(`${argName}.draftId is invalid`);
  if (value.scene !== undefined && (typeof value.scene !== 'string' || value.scene.length > 40)) throw new Error(`${argName}.scene is invalid`);
  if (value.shotId !== undefined && (typeof value.shotId !== 'string' || !SHOT_ID.test(value.shotId))) throw new Error(`${argName}.shotId is invalid`);
  if (value.noEdits !== undefined && (value.noEdits !== true || value.includeScreenshot)) throw new Error(`${argName}.noEdits is only for a send that leaves the image out`);
  // Shape only here; the service decodes it and enforces the byte cap and dimensions. With the
  // image left out, bad bytes can't stop the note: withoutUnusableFlattened removes them.
  if (value.annotatedPng !== undefined && typeof value.annotatedPng !== 'string') throw new Error(`${argName}.annotatedPng must be base64 PNG data of at most ${FEEDBACK_MAX_PNG_BYTES} bytes`);
  if (value.annotatedPng !== undefined && value.includeScreenshot && (value.annotatedPng.length > MAX_ANNOTATED_BASE64 || !BASE64.test(value.annotatedPng))) {
    throw new Error(`${argName}.annotatedPng must be base64 PNG data of at most ${FEEDBACK_MAX_PNG_BYTES} bytes`);
  }
}

/**
 * Oversized or malformed flattened bytes on a Send that leaves the image out never reach the
 * service, so it doesn't decode or hash them. The Send then has neither bytes nor a flag, so the
 * note goes and the capture drops. Call after validateSendInput.
 */
export function withoutUnusableFlattened(input: FeedbackSendInput): FeedbackSendInput {
  if (input.includeScreenshot || input.annotatedPng === undefined) return input;
  const tooLarge = input.annotatedPng.length > MAX_ANNOTATED_BASE64;
  if (!tooLarge && BASE64.test(input.annotatedPng)) return input;
  appLog('core:feedback', 'warn', 'Feedback flattened image dropped on a Send without it', { meta: { reason: tooLarge ? 'too-large' : 'not-base64', length: input.annotatedPng.length } });
  const { annotatedPng: _annotatedPng, noEdits: _noEdits, ...rest } = input;
  return rest;
}

export function registerFeedbackHandlers(): void {
  ipcMain.handle(IPC.FEEDBACK.GET_STATUS, withHostSender(async (event) => {
    callerWindow(event as Electron.IpcMainInvokeEvent);
    if (!isFeedbackEnabled()) return stoppedFeedbackStatus();
    return getFeedbackService().currentStatus();
  }, IPC.FEEDBACK.GET_STATUS));

  ipcMain.handle(IPC.FEEDBACK.CONNECT, withHostValidatedArgs([stringArg({ maxLength: 256 })], async (event, invitation) => {
    requireEnabled(event as Electron.IpcMainInvokeEvent);
    return getFeedbackService().connect(invitation);
  }, IPC.FEEDBACK.CONNECT));

  ipcMain.handle(IPC.FEEDBACK.DISCONNECT, withHostSender(async (event) => {
    requireEnabled(event as Electron.IpcMainInvokeEvent);
    return getFeedbackService().disconnect();
  }, IPC.FEEDBACK.DISCONNECT));

  // Captures the window that asked, at the moment it asks (before its review dialog draws).
  ipcMain.handle(IPC.FEEDBACK.CAPTURE, withHostSender(async (event) => {
    const win = requireEnabled(event as Electron.IpcMainInvokeEvent);
    return getFeedbackService().captureDraft(captureSources(win));
  }, IPC.FEEDBACK.CAPTURE));

  ipcMain.handle(IPC.FEEDBACK.SEND, withHostValidatedArgs([objectArg<FeedbackSendInput>({ validate: validateSendInput })], async (event, input) => {
    requireEnabled(event as Electron.IpcMainInvokeEvent);
    return getFeedbackService().send(withoutUnusableFlattened(input));
  }, IPC.FEEDBACK.SEND));

  ipcMain.handle(IPC.FEEDBACK.RELEASE_HELD, withHostValidatedArgs([stringArg({ maxLength: MAX_HELD_TOKEN })], async (event, releaseToken) => {
    requireEnabled(event as Electron.IpcMainInvokeEvent);
    return getFeedbackService().releaseHeldReports(releaseToken);
  }, IPC.FEEDBACK.RELEASE_HELD));

  ipcMain.handle(IPC.FEEDBACK.CLEAR_HELD, withHostValidatedArgs([stringArg({ maxLength: MAX_HELD_TOKEN })], async (event, clearToken) => {
    requireEnabled(event as Electron.IpcMainInvokeEvent);
    return getFeedbackService().clearHeldReports(clearToken);
  }, IPC.FEEDBACK.CLEAR_HELD));

  // Breadcrumbs (#2303) are noted whether or not feedback is set up or logging is on,
  // so a report sent later has them. App windows only; main checks the code.
  ipcMain.on(IPC.FEEDBACK.RECORD_BREADCRUMB, withHostValidatedListener([objectArg<RendererBreadcrumb>()], (event, crumb) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) recordRendererBreadcrumb(crumb);
  }, IPC.FEEDBACK.RECORD_BREADCRUMB));

  ipcMain.handle(IPC.FEEDBACK.CANCEL, withHostValidatedArgs([stringArg({ maxLength: 64 })], (event, draftId) => {
    callerWindow(event as Electron.IpcMainInvokeEvent);
    if (isFeedbackEnabled()) getFeedbackService().cancel(draftId);
  }, IPC.FEEDBACK.CANCEL));
}
