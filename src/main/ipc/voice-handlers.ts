/**
 * IPC for experimental voice chat with the Dispatcher.
 *
 * - Key status: found or missing for OPENAI_API_KEY. No channel takes or
 *   returns a key.
 * - Start: the renderer sends its WebRTC offer SDP, the only thing taken from
 *   it. Where the session connects and with which key are main's own
 *   (voice-session-service). The answer is the SDP answer and session id, or
 *   a code and a scrubbed message.
 * - Stop, and the end of a session: the window that started a session hears
 *   when it ends, however it ends, and closing that window ends it.
 */
import { ipcMain, type WebContents } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import {
  VOICE_OFFER_MAX_CHARS, VOICE_START_ERROR_CODES,
  type VoiceStartErrorCode, type VoiceStartResult,
} from '../../shared/voice';
import { checkVoiceKeyAgain, getVoiceKeyStatus } from '../services/voice/voice-credentials';
import { appLog } from '../services/log-service';
import { stringArg, withHostSender, withHostValidatedArgs } from './validation';

/** The service pulls in the agent system, so it loads on first use. */
const voiceService = () => import('../services/voice/voice-session-service');

function failure(err: unknown): VoiceStartResult {
  const code = (err as { code?: unknown } | null)?.code;
  const name = err instanceof Error ? err.name : '';
  // LiveSessionError and VoiceServiceError messages are fixed text plus scrubbed detail; anything else is not passed on.
  if ((name === 'LiveSessionError' || name === 'VoiceServiceError') && (VOICE_START_ERROR_CODES as readonly unknown[]).includes(code)) {
    return { ok: false, code: code as VoiceStartErrorCode, message: (err as Error).message };
  }
  appLog('voice:bridge', 'warn', 'Voice start failed unexpectedly', { meta: { kind: name || typeof err } });
  return { ok: false, code: 'failed', message: "Voice couldn't start." };
}

/**
 * The window that started the current session (or is starting one), and the
 * session's id once it has one. Only that window can stop it.
 */
let owner: { senderId: number; sessionId: string | null } | null = null;

/** For tests: forget the owning window. */
export function _resetVoiceOwnerForTesting(): void {
  owner = null;
}

/** Tell the window that started a session when it ends, and end it if that window closes. */
async function follow(sender: WebContents, sessionId: string): Promise<void> {
  const service = await voiceService();
  const onDestroyed = (): void => { void service.stopVoiceSession('window_closed', sessionId); };
  const off = service.onVoiceSessionEnded((ended) => {
    if (ended.sessionId !== sessionId) return;
    if (owner?.sessionId === sessionId) owner = null;
    off();
    sender.removeListener('destroyed', onDestroyed);
    if (!sender.isDestroyed()) sender.send(IPC.VOICE.SESSION_ENDED, ended);
  });
  // The window can close while main was still starting the session.
  if (sender.isDestroyed()) onDestroyed();
  else sender.once('destroyed', onDestroyed);
}

export function registerVoiceHandlers(): void {
  ipcMain.handle(IPC.VOICE.GET_KEY_STATUS, withHostSender(
    () => getVoiceKeyStatus(),
    IPC.VOICE.GET_KEY_STATUS,
  ));
  ipcMain.handle(IPC.VOICE.CHECK_KEY_AGAIN, withHostSender(
    () => checkVoiceKeyAgain(),
    IPC.VOICE.CHECK_KEY_AGAIN,
  ));
  ipcMain.handle(IPC.VOICE.START_SESSION, withHostValidatedArgs(
    [stringArg({ minLength: 1, maxLength: VOICE_OFFER_MAX_CHARS })],
    async (event, offerSdp): Promise<VoiceStartResult> => {
      // One session at a time, so one owner: a second start is refused as busy by the service.
      const claim = owner ? null : { senderId: event.sender.id, sessionId: null as string | null };
      if (claim) owner = claim;
      try {
        const service = await voiceService();
        // The offer alone: no endpoint, dependency or credential comes from the renderer.
        const started = await service.startVoiceSession(offerSdp);
        if (claim && owner === claim) claim.sessionId = started.sessionId;
        await follow(event.sender, started.sessionId);
        return { ok: true, sessionId: started.sessionId, answerSdp: started.answerSdp };
      } catch (err) {
        if (claim && owner === claim) owner = null;
        // telemetry-exempt: answered to the renderer as a code and a scrubbed message; unexpected kinds are logged.
        return failure(err);
      }
    },
    IPC.VOICE.START_SESSION,
  ));
  // Only the window that started the session can stop it. With the session's
  // id, only that session stops; without one (Cancel while it starts) the
  // owner's session or start is ended.
  ipcMain.handle(IPC.VOICE.STOP_SESSION, withHostValidatedArgs(
    [stringArg({ maxLength: 200, optional: true })],
    async (event, sessionId): Promise<void> => {
      const current = owner;
      if (!current || current.senderId !== event.sender.id) return;
      if (sessionId !== undefined && current.sessionId !== null && sessionId !== current.sessionId) return;
      await (await voiceService()).stopVoiceSession('stopped', sessionId ?? current.sessionId ?? undefined);
    },
    IPC.VOICE.STOP_SESSION,
  ));
  ipcMain.handle(IPC.VOICE.GET_DISCLOSURE, withHostSender(
    async (): Promise<boolean> => (await import('../services/voice/disclosure')).isVoiceDisclosureAccepted(),
    IPC.VOICE.GET_DISCLOSURE,
  ));
  // Takes no argument: the renderer can only say it was accepted, for the text this build shows.
  ipcMain.handle(IPC.VOICE.ACCEPT_DISCLOSURE, withHostSender(
    async (): Promise<void> => { await (await import('../services/voice/disclosure')).acceptVoiceDisclosure(); },
    IPC.VOICE.ACCEPT_DISCLOSURE,
  ));
}
