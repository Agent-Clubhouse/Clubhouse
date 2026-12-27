import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { request } from './request';
import { subscription } from './subscription';
import type { FeedbackCaptureResult, FeedbackHeldClearResult, FeedbackHeldReleaseResult, FeedbackSendInput, FeedbackSendResult, FeedbackStatus, RendererBreadcrumb } from '../shared/feedback-types';

/** Framebriar screenshot feedback. Tokens and the invitation never come back over this bridge. */
export const feedback = {
  feedback: {
    getStatus: request<[], FeedbackStatus>(IPC.FEEDBACK.GET_STATUS, 0),
    connect: request<[invitation: string], { connected: boolean; status: FeedbackStatus }>(IPC.FEEDBACK.CONNECT, 1),
    disconnect: request<[], { forgotten: boolean; revoked: boolean | null; status: FeedbackStatus }>(IPC.FEEDBACK.DISCONNECT, 0),
    /** Screenshot this window, then the other Clubhouse windows; returns a draft for the review dialog. */
    capture: request<[], FeedbackCaptureResult>(IPC.FEEDBACK.CAPTURE, 0),
    send: request<[input: FeedbackSendInput], FeedbackSendResult>(IPC.FEEDBACK.SEND, 1),
    cancel: request<[draftId: string], void>(IPC.FEEDBACK.CANCEL, 1),
    /** Queue held reports under the current enrollment. Pass the token the user confirmed. */
    releaseHeld: request<[releaseToken: string], FeedbackHeldReleaseResult>(IPC.FEEDBACK.RELEASE_HELD, 1),
    clearHeld: request<[clearToken: string], FeedbackHeldClearResult>(IPC.FEEDBACK.CLEAR_HELD, 1),
    /** Note a breadcrumb for feedback reports (#2303), whatever the logging and feedback settings are. */
    recordBreadcrumb: (crumb: RendererBreadcrumb) =>
      ipcRenderer.send(IPC.FEEDBACK.RECORD_BREADCRUMB, crumb),
    /** A draft captured with the keyboard shortcut (#2101), to open in the review dialog. */
    onCaptured: subscription<[draft: FeedbackCaptureResult]>(IPC.FEEDBACK.CAPTURED),
    /** null when Feedback stopped (its switch was turned off). */
    onStatusChanged: subscription<[status: FeedbackStatus | null]>(IPC.FEEDBACK.STATUS_CHANGED),
  },
};
