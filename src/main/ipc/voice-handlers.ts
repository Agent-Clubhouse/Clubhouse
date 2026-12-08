/**
 * IPC for experimental voice chat with the Dispatcher.
 *
 * - Key status: found or missing, and the variable's name. No channel takes
 *   or returns a key.
 * - Start: the renderer sends its media offer ({ transport: 'webrtc',
 *   offerSdp }), the only thing taken from it. Which backend, where it
 *   connects and with which key are main's own (voice-session-service). The
 *   answer is the SDP answer and session id, or a code and a scrubbed message.
 * - The call's words: the window that started a session is sent the latest
 *   turns, redacted, as they are heard, for its call screen.
 * - Stop, and the end of a session: the window that started a session hears
 *   when it ends, however it ends. Its page going away (the window closing,
 *   reloading or navigating, or its renderer dying) ends it.
 */
import { ipcMain, systemPreferences, type WebContents } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import {
  VOICE_SAMPLE_ERROR_CODES, VOICE_START_ERROR_CODES, isVoiceChoiceUpdate, isVoiceMediaOffer,
  type VoiceChoiceUpdate, type VoiceMediaOffer, type VoiceMicStatus, type VoicePrepareResult, type VoiceSampleErrorCode, type VoiceSampleResult,
  type VoiceSettingsState, type VoiceStartErrorCode, type VoiceStartResult, type VoiceUsageToday,
} from '../../shared/voice';
import { checkVoiceKeyAgain, getVoiceKeyStatus, isVoiceEnabled } from '../services/voice/voice-credentials';
import { recheckAnnexVoice } from '../services/annex-voice-lifecycle';
import { grantMicToken, lastMicDecision, revokeMicToken } from '../services/voice/mic-token';
import { watchLiveTranscript } from '../services/voice/voice-call-log';
import { appLog } from '../services/log-service';
import { objectArg, stringArg, withHostSender, withHostValidatedArgs } from './validation';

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
  tokenWatch.clear();
}

/** Windows whose page is watched so their microphone token goes when the page does. */
const tokenWatch = new Set<number>();

/**
 * A window's microphone token goes when its page goes: closed, reloaded,
 * navigated to another document or its renderer gone. A new page must call
 * voice:prepare again. One watch per page.
 */
function revokeTokenOnLeave(sender: WebContents): void {
  const id = sender.id;
  if (tokenWatch.has(id)) return;
  tokenWatch.add(id);
  watchPageLeave(sender, () => {
    tokenWatch.delete(id);
    revokeMicToken(id);
  });
}

/**
 * Calls onLeave once when the page in this window goes away while the
 * webContents stays: it closes, reloads, navigates to another document or its
 * renderer dies. A same-document navigation (a route or hash change) keeps
 * the page. Returns a function that stops watching.
 */
function watchPageLeave(sender: WebContents, onLeave: () => void): () => void {
  let done = false;
  const leave = (): void => {
    if (done) return;
    done = true;
    off();
    onLeave();
  };
  // Electron passes a details object first; older builds passed (url, isInPlace, isMainFrame) after the event.
  const onNavigate = (details: unknown, _url?: unknown, legacyInPlace?: unknown, legacyMainFrame?: unknown): void => {
    const d = (details ?? {}) as { isMainFrame?: unknown; isSameDocument?: unknown };
    const mainFrame = typeof d.isMainFrame === 'boolean' ? d.isMainFrame : legacyMainFrame === true;
    const sameDocument = typeof d.isSameDocument === 'boolean' ? d.isSameDocument : legacyInPlace === true;
    if (mainFrame && !sameDocument) leave();
  };
  function off(): void {
    sender.removeListener('destroyed', leave);
    sender.removeListener('render-process-gone', leave);
    sender.removeListener('did-start-navigation', onNavigate);
  }
  if (sender.isDestroyed()) {
    leave();
    return () => undefined;
  }
  sender.once('destroyed', leave);
  sender.once('render-process-gone', leave);
  sender.on('did-start-navigation', onNavigate);
  return () => { done = true; off(); };
}

/**
 * Tell the window that started a session when it ends, and end it if that
 * window's page goes away: closed, reloaded or navigated. A reload keeps the
 * same webContents, so 'destroyed' alone would leave the session and its
 * owner behind the new page.
 */
async function follow(sender: WebContents, sessionId: string): Promise<void> {
  const service = await voiceService();
  let offLeave: () => void = () => undefined;
  // Active and standby, for this session only, to this window only, and nothing once it has ended.
  const offMode = service.onVoiceSessionMode((changed) => {
    if (changed.sessionId !== sessionId || sender.isDestroyed()) return;
    sender.send(IPC.VOICE.MODE_CHANGED, { sessionId: changed.sessionId, mode: changed.mode });
  });
  // The words, to this window only. Sent on the next turn, like the end below, and so ahead of it.
  let pageGone = false;
  const offEnding = service.onVoiceSessionEnding((ending) => {
    if (ending.sessionId !== sessionId || pageGone || sender.isDestroyed()) return;
    sender.send(IPC.VOICE.SESSION_ENDING, { sessionId: ending.sessionId });
  });
  const offWords = watchLiveTranscript(sessionId, (turns) => {
    setImmediate(() => { if (!pageGone && !sender.isDestroyed()) sender.send(IPC.VOICE.TRANSCRIPT_CHANGED, { sessionId, turns }); });
  });
  const off = service.onVoiceSessionEnded((ended) => {
    if (ended.sessionId !== sessionId) return;
    if (owner?.sessionId === sessionId) owner = null;
    off();
    offMode();
    offEnding();
    offWords();
    offLeave();
    // Sent on the next turn: an end can come from inside a navigation event of this same window.
    setImmediate(() => { if (!sender.isDestroyed()) sender.send(IPC.VOICE.SESSION_ENDED, ended); });
  });
  // The page can already be gone if it left while main was still starting the session.
  offLeave = watchPageLeave(sender, () => {
    pageGone = true;
    offMode();
    offEnding();
    offWords();
    if (owner?.sessionId === sessionId) owner = null;
    void service.stopVoiceSession('window_closed', sessionId);
  });
}

function platformName(platform: string = process.platform): VoiceMicStatus['platform'] {
  return platform === 'darwin' || platform === 'win32' || platform === 'linux' ? platform : 'other';
}

const SYSTEM_MIC_STATES: ReadonlyArray<VoiceMicStatus['system']> = ['granted', 'denied', 'restricted', 'not-determined'];

/**
 * The operating system's microphone access for Clubhouse. Only macOS and
 * Windows have one to report (Electron's getMediaAccessStatus); on Linux
 * Clubhouse's own permission handler is the only gate, so this is 'unknown'.
 */
export function systemMicAccess(platform: string = process.platform): VoiceMicStatus['system'] {
  if (platform !== 'darwin' && platform !== 'win32') return 'unknown';
  try {
    const status = systemPreferences.getMediaAccessStatus('microphone') as VoiceMicStatus['system'];
    return SYSTEM_MIC_STATES.includes(status) ? status : 'unknown';
  } catch {
    // telemetry-exempt: an unreadable status only makes the refusal message general.
    return 'unknown';
  }
}

export function registerVoiceHandlers(): void {
  ipcMain.handle(IPC.VOICE.GET_KEY_STATUS, withHostSender(
    () => getVoiceKeyStatus(),
    IPC.VOICE.GET_KEY_STATUS,
  ));
  ipcMain.handle(IPC.VOICE.CHECK_KEY_AGAIN, withHostSender(
    async () => {
      const status = await checkVoiceKeyAgain();
      // Paired-device calls are checked against the key as it is now.
      await recheckAnnexVoice().catch((): void => undefined);
      return status;
    },
    IPC.VOICE.CHECK_KEY_AGAIN,
  ));
  ipcMain.handle(IPC.VOICE.START_SESSION, withHostValidatedArgs(
    [objectArg<VoiceMediaOffer>({
      validate: (value, argName) => {
        if (!isVoiceMediaOffer(value)) throw new Error(`${argName} must be a WebRTC media offer`);
      },
    })],
    async (event, offer): Promise<VoiceStartResult> => {
      // A fresh object with the two known fields: nothing else the renderer sent rides along.
      const media: VoiceMediaOffer = { transport: offer.transport, offerSdp: offer.offerSdp };
      // One session at a time, so one owner: a second start is refused as busy by the service.
      const claim = owner ? null : { senderId: event.sender.id, sessionId: null as string | null };
      if (claim) owner = claim;
      // A page that leaves while its session starts cancels the start; nothing is left to stop it.
      let pageLeft = false;
      const offLeave: () => void = claim
        ? watchPageLeave(event.sender, () => {
          pageLeft = true;
          if (owner === claim) owner = null;
          void voiceService().then((s) => s.stopVoiceSession('window_closed'));
        })
        : (): void => undefined;
      try {
        const service = await voiceService();
        // The offer alone: no endpoint, dependency or credential comes from the renderer.
        const started = await service.startVoiceSession(media);
        offLeave();
        if (pageLeft) {
          // It finished starting anyway: end it, since no page owns it.
          await service.stopVoiceSession('window_closed', started.sessionId);
          return { ok: false, code: 'cancelled', message: 'Voice was stopped while it started.' };
        }
        if (claim && owner === claim) claim.sessionId = started.sessionId;
        await follow(event.sender, started.sessionId);
        return { ok: true, sessionId: started.sessionId, answerSdp: started.answerSdp };
      } catch (err) {
        offLeave();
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
  // Only the window that started the session can report its goodbye audio drained.
  ipcMain.handle(IPC.VOICE.PLAYBACK_DRAINED, withHostValidatedArgs(
    [stringArg({ maxLength: 200 })],
    async (event, sessionId): Promise<void> => {
      const current = owner;
      if (!current || current.senderId !== event.sender.id || current.sessionId !== sessionId) return;
      (await voiceService()).notifyVoicePlaybackDrained(sessionId);
    },
    IPC.VOICE.PLAYBACK_DRAINED,
  ));
  // The only way a window gets to ask for the microphone: voice on, its
  // disclosure accepted, then one audio-only request within 30 s (app-permissions.ts).
  // SECURITY: voice:prepare must never be broker-eligible. When plugin
  // isolation lands, no plugin, webview or brokered caller may reach this
  // channel: it is what lets a window ask for the microphone. Only the app
  // window itself (withHostSender) may call it.
  ipcMain.handle(IPC.VOICE.PREPARE, withHostSender(
    async (event): Promise<VoicePrepareResult> => {
      if (!isVoiceEnabled()) return { ok: false, code: 'off', message: 'Voice is turned off in Experimental settings.' };
      const { isVoiceDisclosureAccepted } = await import('../services/voice/disclosure');
      if (!isVoiceDisclosureAccepted()) return { ok: false, code: 'disclosure', message: 'Read and accept how voice works before starting it.' };
      grantMicToken(event.sender.id);
      revokeTokenOnLeave(event.sender);
      return { ok: true };
    },
    IPC.VOICE.PREPARE,
  ));
  ipcMain.handle(IPC.VOICE.MIC_STATUS, withHostSender(
    (event): VoiceMicStatus => ({
      clubhouse: lastMicDecision(event.sender.id),
      system: systemMicAccess(),
      platform: platformName(),
    }),
    IPC.VOICE.MIC_STATUS,
  ));
  ipcMain.handle(IPC.VOICE.GET_USAGE, withHostSender(
    async (): Promise<VoiceUsageToday> => (await voiceService()).getVoiceUsageToday(),
    IPC.VOICE.GET_USAGE,
  ));
  ipcMain.handle(IPC.VOICE.GET_DISCLOSURE, withHostSender(
    async (): Promise<boolean> => (await import('../services/voice/disclosure')).isVoiceDisclosureAccepted(),
    IPC.VOICE.GET_DISCLOSURE,
  ));
  // Takes no argument: the renderer can only say it was accepted, for the text this build shows.
  ipcMain.handle(IPC.VOICE.ACCEPT_DISCLOSURE, withHostSender(
    async (): Promise<void> => {
      // With Voice off nothing is written: the disclosure is accepted once Voice is on.
      if (!isVoiceEnabled()) return;
      await (await import('../services/voice/disclosure')).acceptVoiceDisclosure();
    },
    IPC.VOICE.ACCEPT_DISCLOSURE,
  ));
  ipcMain.handle(IPC.VOICE.GET_SETTINGS, withHostSender(
    async (): Promise<VoiceSettingsState> => (await voiceBackends()).voiceSettingsState(),
    IPC.VOICE.GET_SETTINGS,
  ));
  // Ids only: main checks the provider is available and the voice is one it offers before saving.
  ipcMain.handle(IPC.VOICE.SAVE_CHOICE, withHostValidatedArgs(
    [objectArg<VoiceChoiceUpdate>({
      validate: (value, argName) => {
        if (!isVoiceChoiceUpdate(value)) throw new Error(`${argName} must be a voice choice`);
      },
    })],
    async (_event, update): Promise<VoiceSettingsState> => (await voiceBackends()).saveVoiceSettingsChoice(
      update.voice === undefined ? { provider: update.provider } : { provider: update.provider, voice: update.voice },
    ),
    IPC.VOICE.SAVE_CHOICE,
  ));
  // Test this voice. Billed to the provider's key, so the renderer calls it only from a click; main allows one at a
  // time, never during a call, and ends it within VOICE_SAMPLE_MAX_MS. Ends early if its page goes away.
  ipcMain.handle(IPC.VOICE.PLAY_SAMPLE, withHostValidatedArgs(
    [objectArg<VoiceMediaOffer>({
      validate: (value, argName) => {
        if (!isVoiceMediaOffer(value)) throw new Error(`${argName} must be a WebRTC media offer`);
      },
    })],
    async (event, offer): Promise<VoiceSampleResult> => {
      const preview = await voicePreview();
      let offLeave: () => void = () => undefined;
      let ended = false;
      try {
        const started = await preview.playVoiceSample({ transport: offer.transport, offerSdp: offer.offerSdp }, () => {
          // However it ends (its timer, a stop, the page leaving), the watch and the owner go.
          ended = true;
          offLeave();
          if (sampleOwner?.senderId === event.sender.id) sampleOwner = null;
        });
        if (!ended) {
          sampleOwner = { senderId: event.sender.id, sampleId: started.sampleId };
          offLeave = watchPageLeave(event.sender, () => { void preview.stopVoiceSample(started.sampleId); });
        }
        return { ok: true, ...started };
      } catch (err) {
        // telemetry-exempt: answered to the renderer as a code and a scrubbed message; unexpected kinds are logged.
        return sampleFailure(err);
      }
    },
    IPC.VOICE.PLAY_SAMPLE,
  ));
  ipcMain.handle(IPC.VOICE.STOP_SAMPLE, withHostValidatedArgs(
    [stringArg({ maxLength: 200 })],
    async (event, sampleId): Promise<void> => {
      if (!sampleOwner || sampleOwner.senderId !== event.sender.id || sampleOwner.sampleId !== sampleId) return;
      sampleOwner = null;
      await (await voicePreview()).stopVoiceSample(sampleId);
    },
    IPC.VOICE.STOP_SAMPLE,
  ));
}

const voiceBackends = () => import('../services/voice/voice-backends');
const voicePreview = () => import('../services/voice/voice-preview');

/** The window that started the current sample: only it can stop it early. */
let sampleOwner: { senderId: number; sampleId: string } | null = null;

function sampleFailure(err: unknown): VoiceSampleResult {
  const code = (err as { code?: unknown } | null)?.code;
  const name = err instanceof Error ? err.name : '';
  if (name === 'VoiceSampleError' || (name === 'LiveSessionError' && (code === 'off' || code === 'no_key' || code === 'bad_offer'))) {
    if ((VOICE_SAMPLE_ERROR_CODES as readonly unknown[]).includes(code)) {
      return { ok: false, code: code as VoiceSampleErrorCode, message: (err as Error).message };
    }
  }
  appLog('voice:bridge', 'warn', 'Voice sample failed', { meta: { kind: name || typeof err } });
  return { ok: false, code: 'failed', message: "The sample couldn't play." };
}
