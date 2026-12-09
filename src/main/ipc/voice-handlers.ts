/**
 * IPC for experimental voice chat with the Dispatcher.
 *
 * - Key status: found or missing, and the variable's name. No channel takes
 *   or returns a key or token.
 * - Start: the renderer sends its media offer ({ transport: 'webrtc',
 *   offerSdp, dataPortId? }), the only thing taken from it. Which backend,
 *   where it connects and with which credential are main's own
 *   (voice-session-service). The answer is the SDP answer and session id,
 *   or a code and a scrubbed message.
 * - Per-call data port (Azure Voice Live): allocated during voice:prepare
 *   BEFORE createOffer, bound to sender, BrowserWindow, media offer and
 *   session id, checked on every frame, and torn down on call end or page leave.
 * - The call's words: the window that started a session is sent the latest
 *   turns, redacted, as they are heard, for its call screen.
 * - Stop, and the end of a session: the window that started a session hears
 *   when it ends, however it ends. Its page going away (the window closing,
 *   reloading or navigating, or its renderer dying) ends it.
 */
import { BrowserWindow, ipcMain, systemPreferences, type WebContents } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import {
  AZURE_VOICE_LIVE_DATA_CHANNEL_LABEL,
  VOICE_DATA_PORT_MAX_FRAME_BYTES,
  VOICE_SAMPLE_ERROR_CODES,
  VOICE_START_ERROR_CODES,
  isVoiceAzureConfigUpdate,
  isVoiceChoiceUpdate,
  isVoiceDataPortId,
  isVoiceDisclosureBinding,
  isVoiceMediaOffer,
  type VoiceAzureConfigUpdate,
  type VoiceChoiceUpdate,
  type VoiceDisclosureBinding,
  type VoiceDisclosurePrompt,
  type VoiceMediaOffer,
  type VoiceMicStatus,
  type VoicePrepareResult,
  type VoiceSampleErrorCode,
  type VoiceSampleResult,
  type VoiceSettingsState,
  type VoiceStartErrorCode,
  type VoiceStartResult,
  type VoiceUsageToday,
} from '../../shared/voice';
import {
  isAzureVoiceResourceUpdate,
  type AzureVoiceResourceList,
  type AzureVoiceResourceUpdate,
} from '../../shared/voice-azure-resource';
import { checkVoiceKeyAgain, getVoiceKeyStatus, isVoiceAzureEnabled, isVoiceEnabled } from '../services/voice/voice-credentials';
import { recheckAnnexVoice } from '../services/annex-voice-lifecycle';
import { grantMicToken, lastMicDecision, revokeMicToken } from '../services/voice/mic-token';
import { watchLiveTranscript } from '../services/voice/voice-call-log';
import {
  ackVoiceDataPortOutbound,
  bindVoiceDataPortSession,
  claimVoiceDataPort,
  closeVoiceDataPort,
  closeVoiceDataPortFromRenderer,
  closeVoiceDataPortsForSender,
  createVoiceDataPort,
  markVoiceDataPortSessionEnded,
  notifyVoiceDataPortOpen,
  relayVoiceDataPortFrame,
  type VoiceDataPortCaller,
  type VoiceDataPortSender,
} from '../services/voice/voice-data-port';
import type { VoiceDisclosureContext } from '../services/voice/disclosure';
import { appLog } from '../services/log-service';
import { objectArg, stringArg, withHostSender, withHostValidatedArgs } from './validation';

/** The service pulls in the agent system, so it loads on first use. */
const voiceService = () => import('../services/voice/voice-session-service');
const voiceBackends = () => import('../services/voice/voice-backends');
const voicePreview = () => import('../services/voice/voice-preview');
const voiceDisclosure = () => import('../services/voice/disclosure');

function azureEnabled(): boolean {
  return typeof isVoiceAzureEnabled === 'function' && isVoiceAzureEnabled();
}

function windowIdOf(sender: WebContents): number | null {
  try {
    const win = BrowserWindow.fromWebContents(sender);
    if (!win || win.isDestroyed()) return null;
    return typeof win.id === 'number' ? win.id : 0;
  } catch {
    // telemetry-exempt: detached webContents cannot own a voice call or data port.
    return null;
  }
}

function makePortSender(sender: WebContents, windowId: number): VoiceDataPortSender {
  return {
    senderId: sender.id,
    windowId,
    isDestroyed: () => sender.isDestroyed(),
    sendFrame: (payload) => { sender.send(IPC.VOICE.DATA_PORT_SEND, payload); },
    sendClose: (payload) => { sender.send(IPC.VOICE.DATA_PORT_CLOSE, payload); },
  };
}

function callerOf(sender: WebContents): VoiceDataPortCaller | null {
  const windowId = windowIdOf(sender);
  if (windowId === null) return null;
  const sessionId = owner && owner.senderId === sender.id && owner.sessionId !== null ? owner.sessionId : undefined;
  return { senderId: sender.id, windowId, ...(sessionId !== undefined ? { sessionId } : {}) };
}

function failure(err: unknown): VoiceStartResult {
  const code = (err as { code?: unknown } | null)?.code;
  const name = err instanceof Error ? err.name : '';
  // LiveSessionError, VoiceServiceError and AzureVoiceLiveError messages are fixed text plus scrubbed detail.
  if (name === 'LiveSessionError' || name === 'VoiceServiceError' || name === 'AzureVoiceLiveError') {
    if ((VOICE_START_ERROR_CODES as readonly unknown[]).includes(code)) {
      return { ok: false, code: code as VoiceStartErrorCode, message: (err as Error).message };
    }
    if (name === 'AzureVoiceLiveError') {
      return { ok: false, code: 'failed', message: (err as Error).message };
    }
  }
  appLog('voice:bridge', 'warn', 'Voice start failed unexpectedly', { meta: { kind: name || typeof err } });
  return { ok: false, code: 'failed', message: "Voice couldn't start." };
}

/**
 * The window that started the current session (or is starting one), and the
 * session's id once it has one. Only that window can stop it.
 */
let owner: { senderId: number; sessionId: string | null; dataPortId: string | null } | null = null;

/** Frozen consent context captured at voice:prepare, keyed by senderId, revalidated at voice:start-session. */
const preparedConsent = new Map<number, { context: VoiceDisclosureContext; windowId: number }>();

/** For tests: forget the owning window, prepared consents, and data ports. */
export function _resetVoiceOwnerForTesting(): void {
  owner = null;
  tokenWatch.clear();
  preparedConsent.clear();
}

/** Windows whose page is watched so their microphone token and data port go when the page does. */
const tokenWatch = new Set<number>();

/**
 * A window's microphone token and prepared data port go when its page goes:
 * closed, reloaded, navigated to another document or its renderer gone.
 * A new page must call voice:prepare again. One watch per page.
 */
function revokeTokenOnLeave(sender: WebContents): void {
  const id = sender.id;
  if (tokenWatch.has(id)) return;
  tokenWatch.add(id);
  watchPageLeave(sender, () => {
    tokenWatch.delete(id);
    revokeMicToken(id);
    preparedConsent.delete(id);
    // Do not preempt an active/starting session's data port here: follow() / START_SESSION's
    // leave handler stops the session first (recording 'window_closed' and flushing words), then closes its port.
    const livePortId = owner?.senderId === id ? owner.dataPortId : null;
    closeVoiceDataPortsForSender(id, 'page_left', livePortId);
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
async function follow(sender: WebContents, sessionId: string, dataPortId: string | null): Promise<void> {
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
    // Mark the port ended first so backend teardown never races DATA_PORT_CLOSE ahead of SESSION_ENDED.
    if (dataPortId) markVoiceDataPortSessionEnded(dataPortId);
    off();
    offMode();
    offEnding();
    offWords();
    offLeave();
    // Sent on the next turn: an end can come from inside a navigation event of this same window.
    // Close the port after SESSION_ENDED is dispatched so the renderer always receives the real end reason.
    setImmediate(() => {
      if (!sender.isDestroyed()) sender.send(IPC.VOICE.SESSION_ENDED, ended);
      if (dataPortId) closeVoiceDataPort(dataPortId, 'session_ended');
    });
  });
  // The page can already be gone if it left while main was still starting the session.
  offLeave = watchPageLeave(sender, () => {
    pageGone = true;
    offMode();
    offEnding();
    offWords();
    if (owner?.sessionId === sessionId) owner = null;
    // Stop the session first so 'window_closed' is recorded and final words flush, then close the port.
    void service.stopVoiceSession('window_closed', sessionId).finally(() => {
      if (dataPortId) closeVoiceDataPort(dataPortId, 'session_ended');
    });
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

async function resolveCurrentContext(): Promise<{ context?: VoiceDisclosureContext; requiresDataChannel: boolean }> {
  if (!azureEnabled()) {
    return { context: undefined, requiresDataChannel: false };
  }
  const backends = await voiceBackends();
  const selected = backends.selectedVoiceBackend();
  return {
    context: backends.disclosureContextForBackend(selected.info),
    requiresDataChannel: selected.info.requiresDataChannel === true,
  };
}

export function registerVoiceHandlers(): void {
  ipcMain.handle(IPC.VOICE.GET_KEY_STATUS, withHostSender(
    () => getVoiceKeyStatus(),
    IPC.VOICE.GET_KEY_STATUS,
  ));
  ipcMain.handle(IPC.VOICE.CHECK_KEY_AGAIN, withHostSender(
    async () => {
      if (azureEnabled()) {
        const backends = await voiceBackends();
        if (backends.selectedVoiceBackend().info.keySource.source === 'entra') {
          await backends.checkAzureVoiceSignInAgain();
        }
      }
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
      const dataPortId = offer.dataPortId ?? null;
      const prepared = preparedConsent.get(event.sender.id);
      preparedConsent.delete(event.sender.id);
      if (prepared) {
        const current = await resolveCurrentContext();
        const disc = await voiceDisclosure();
        const same = current.context && typeof disc.sameVoiceDisclosureContext === 'function'
          ? disc.sameVoiceDisclosureContext(current.context, prepared.context)
          : !current.context;
        if (!same) {
          if (dataPortId) closeVoiceDataPort(dataPortId, 'consent_changed');
          return { ok: false, code: 'disclosure', message: 'Voice provider or disclosure changed while starting. Please start again.' };
        }
      }
      if (dataPortId) {
        const caller = callerOf(event.sender);
        if (!caller || !claimVoiceDataPort(dataPortId, caller, offer.offerSdp)) {
          closeVoiceDataPort(dataPortId, 'invalid_claim');
          return { ok: false, code: 'bad_offer', message: 'The voice data channel was not valid for this window or call.' };
        }
      }
      // A fresh object with only the known fields: nothing else the renderer sent rides along.
      const media: VoiceMediaOffer = dataPortId
        ? { transport: offer.transport, offerSdp: offer.offerSdp, dataPortId }
        : { transport: offer.transport, offerSdp: offer.offerSdp };
      // One session at a time, so one owner: a second start is refused as busy by the service.
      const claim = owner ? null : { senderId: event.sender.id, sessionId: null as string | null, dataPortId };
      if (claim) owner = claim;
      // A page that leaves while its session starts cancels the start; nothing is left to stop it.
      let pageLeft = false;
      const offLeave: () => void = claim
        ? watchPageLeave(event.sender, () => {
          pageLeft = true;
          if (owner === claim) owner = null;
          void voiceService()
            .then((s) => s.stopVoiceSession('window_closed'))
            .finally(() => { if (dataPortId) closeVoiceDataPort(dataPortId, 'session_ended'); });
        })
        : (): void => undefined;
      try {
        const service = await voiceService();
        // The offer alone: no endpoint, dependency or credential comes from the renderer.
        const started = await service.startVoiceSession(media);
        offLeave();
        if (pageLeft) {
          // It finished starting anyway: end it first (recording window_closed), then close its port.
          try {
            await service.stopVoiceSession('window_closed', started.sessionId);
          } finally {
            if (dataPortId) closeVoiceDataPort(dataPortId, 'session_ended');
          }
          return { ok: false, code: 'cancelled', message: 'Voice was stopped while it started.' };
        }
        if (dataPortId) bindVoiceDataPortSession(dataPortId, started.sessionId);
        if (claim && owner === claim) claim.sessionId = started.sessionId;
        await follow(event.sender, started.sessionId, dataPortId);
        return { ok: true, sessionId: started.sessionId, answerSdp: started.answerSdp };
      } catch (err) {
        offLeave();
        if (dataPortId) closeVoiceDataPort(dataPortId, 'start_failed');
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
      const portId = current.dataPortId;
      // Stop the session first so 'stopped' is recorded and final words flush, then close the port.
      try {
        await (await voiceService()).stopVoiceSession('stopped', sessionId ?? current.sessionId ?? undefined);
        // Let final TRANSCRIPT_CHANGED frames queued via setImmediate in follow() dispatch before STOP_SESSION resolves.
        await new Promise<void>((resolve) => setImmediate(resolve));
      } finally {
        if (portId) closeVoiceDataPort(portId, 'session_ended');
      }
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
  // When Azure is selected, also allocates a per-call data port BEFORE createOffer.
  // SECURITY: voice:prepare must never be broker-eligible. Only the app window itself (withHostSender) may call it.
  ipcMain.handle(IPC.VOICE.PREPARE, withHostSender(
    async (event): Promise<VoicePrepareResult> => {
      if (!isVoiceEnabled()) return { ok: false, code: 'off', message: 'Voice is turned off in Experimental settings.' };
      const { context, requiresDataChannel } = await resolveCurrentContext();
      if (context && !context.intendedHost) {
        return { ok: false, code: 'off', message: 'Set your Azure resource endpoint in Dispatcher settings > Voice before starting Azure Voice Live.' };
      }
      const { isVoiceDisclosureAccepted } = await voiceDisclosure();
      if (!isVoiceDisclosureAccepted(context)) {
        return { ok: false, code: 'disclosure', message: 'Read and accept how voice works before starting it.' };
      }
      const windowId = windowIdOf(event.sender);
      if (context && windowId !== null) {
        preparedConsent.set(event.sender.id, { context, windowId });
      }
      grantMicToken(event.sender.id);
      revokeTokenOnLeave(event.sender);
      if (requiresDataChannel) {
        if (windowId === null) {
          return { ok: false, code: 'off', message: 'Voice requires an active Clubhouse window.' };
        }
        const { portId } = createVoiceDataPort(makePortSender(event.sender, windowId));
        return { ok: true, dataChannel: { portId, label: AZURE_VOICE_LIVE_DATA_CHANNEL_LABEL } };
      }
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
    async (_event, rawProvider?: unknown): Promise<boolean> => {
      const disc = await voiceDisclosure();
      // Paired-device (caller) path explicitly checks GPT-Live v2 consent regardless of the local provider.
      if (rawProvider === 'gpt-live') {
        return disc.isVoiceDisclosureAccepted();
      }
      const { context } = await resolveCurrentContext();
      return disc.isVoiceDisclosureAccepted(context);
    },
    IPC.VOICE.GET_DISCLOSURE,
  ));
  ipcMain.handle(IPC.VOICE.GET_DISCLOSURE_PROMPT, withHostSender(
    async (): Promise<VoiceDisclosurePrompt> => {
      const { context } = await resolveCurrentContext();
      return (await voiceDisclosure()).issueVoiceDisclosurePrompt(context);
    },
    IPC.VOICE.GET_DISCLOSURE_PROMPT,
  ));
  // Accepts optional consent binding { provider, version, noticeHash, intendedHost, session },
  // or `'gpt-live'` for the paired-device (caller) path (which always uses GPT-Live v2 consent).
  // No-op when Voice is turned off (#5222). Non-GPT-Live local providers REQUIRE a valid matching binding;
  // unbound or stale/mismatched acceptances are refused and write nothing.
  ipcMain.handle(IPC.VOICE.ACCEPT_DISCLOSURE, withHostSender(
    async (_event, rawBinding?: unknown): Promise<void> => {
      // With Voice off nothing is written: the disclosure is accepted once Voice is on.
      if (!isVoiceEnabled()) return;
      const disc = await voiceDisclosure();
      // Paired-device caller explicitly records GPT-Live v2 consent only (never touches Azure consent).
      if (rawBinding === 'gpt-live') {
        await disc.acceptVoiceDisclosure();
        return;
      }
      const { context } = await resolveCurrentContext();
      if (context && context.provider !== 'gpt-live' && rawBinding === undefined) {
        throw new Error('Voice disclosure binding is required for this provider.');
      }
      if (rawBinding !== undefined) {
        if (!isVoiceDisclosureBinding(rawBinding)) {
          throw new Error('Voice disclosure binding was invalid.');
        }
        const binding: VoiceDisclosureBinding = {
          provider: rawBinding.provider,
          version: rawBinding.version,
          noticeHash: rawBinding.noticeHash,
          intendedHost: rawBinding.intendedHost,
          session: rawBinding.session,
        };
        const ok = await disc.acceptVoiceDisclosure(context, binding);
        if (!ok) {
          throw new Error('Voice provider or disclosure changed. Please review and accept again.');
        }
        return;
      }
      await disc.acceptVoiceDisclosure(context);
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
    async (_event, update): Promise<VoiceSettingsState> => {
      preparedConsent.clear();
      return (await voiceBackends()).saveVoiceSettingsChoice(
        update.voice === undefined ? { provider: update.provider } : { provider: update.provider, voice: update.voice },
      );
    },
    IPC.VOICE.SAVE_CHOICE,
  ));
  // Non-secret Azure Foundry resource endpoint only; refused (writes nothing) unless both flags are on.
  ipcMain.handle(IPC.VOICE.SAVE_AZURE_CONFIG, withHostValidatedArgs(
    [objectArg<VoiceAzureConfigUpdate>({
      validate: (value, argName) => {
        if (!isVoiceAzureConfigUpdate(value)) throw new Error(`${argName} must be an Azure voice config`);
      },
    })],
    async (_event, update): Promise<VoiceSettingsState> => {
      preparedConsent.clear();
      return (await voiceBackends()).saveAzureVoiceSettingsConfig({ endpoint: update.endpoint });
    },
    IPC.VOICE.SAVE_AZURE_CONFIG,
  ));
  // Read-only discovery with the person's Azure CLI sign-in, on their click.
  ipcMain.handle(IPC.VOICE.LIST_AZURE_RESOURCES, withHostValidatedArgs(
    [objectArg<{ refresh: boolean }>({
      validate: (value, argName) => {
        const v = value as Record<string, unknown>;
        if (!value || typeof value !== 'object' || Object.keys(v).length !== 1 || typeof v.refresh !== 'boolean') {
          throw new Error(`${argName} must say whether to refresh`);
        }
      },
    })],
    async (_event, request): Promise<AzureVoiceResourceList> =>
      (await voiceBackends()).listAzureVoiceResourceChoices(request.refresh),
    IPC.VOICE.LIST_AZURE_RESOURCES,
  ));
  // A resource ID only: main checks it with Azure and derives the tenant and endpoint itself.
  ipcMain.handle(IPC.VOICE.SELECT_AZURE_RESOURCE, withHostValidatedArgs(
    [objectArg<AzureVoiceResourceUpdate>({
      validate: (value, argName) => {
        if (!isAzureVoiceResourceUpdate(value)) throw new Error(`${argName} must be an Azure resource ID`);
      },
    })],
    async (_event, update): Promise<VoiceSettingsState> => {
      const next = await (await voiceBackends()).selectAzureVoiceResource({ resourceId: update.resourceId });
      preparedConsent.clear();
      return next;
    },
    IPC.VOICE.SELECT_AZURE_RESOURCE,
  ));
  // Per-call data-port IPC: sender, window and session checked on every message.
  ipcMain.handle(IPC.VOICE.DATA_PORT_OPEN, withHostValidatedArgs(
    [objectArg<{ portId: string }>({
      validate: (value, argName) => {
        const v = value as Record<string, unknown>;
        if (!value || typeof value !== 'object' || Object.keys(v).length !== 1 || !isVoiceDataPortId(v.portId)) {
          throw new Error(`${argName} must identify a voice data port`);
        }
      },
    })],
    (event, payload): boolean => {
      const caller = callerOf(event.sender);
      return caller ? notifyVoiceDataPortOpen(payload.portId, caller) : false;
    },
    IPC.VOICE.DATA_PORT_OPEN,
  ));
  ipcMain.handle(IPC.VOICE.DATA_PORT_FRAME, withHostValidatedArgs(
    [objectArg<{ portId: string; seq: number; frame: string }>({
      validate: (value, argName) => {
        const v = value as Record<string, unknown>;
        if (
          !value || typeof value !== 'object'
          || Object.keys(v).length !== 3
          || !isVoiceDataPortId(v.portId)
          || typeof v.seq !== 'number' || !Number.isInteger(v.seq) || v.seq < 0
          || typeof v.frame !== 'string' || v.frame.length > VOICE_DATA_PORT_MAX_FRAME_BYTES
        ) {
          throw new Error(`${argName} must be a bounded voice data-port frame`);
        }
      },
    })],
    (event, payload): boolean => {
      const caller = callerOf(event.sender);
      return caller ? relayVoiceDataPortFrame(payload.portId, caller, payload.seq, payload.frame) : false;
    },
    IPC.VOICE.DATA_PORT_FRAME,
  ));
  ipcMain.handle(IPC.VOICE.DATA_PORT_ACK, withHostValidatedArgs(
    [objectArg<{ portId: string; seq: number }>({
      validate: (value, argName) => {
        const v = value as Record<string, unknown>;
        if (
          !value || typeof value !== 'object'
          || Object.keys(v).length !== 2
          || !isVoiceDataPortId(v.portId)
          || typeof v.seq !== 'number' || !Number.isInteger(v.seq) || v.seq < 0
        ) {
          throw new Error(`${argName} must be a voice data-port ack`);
        }
      },
    })],
    (event, payload): boolean => {
      const caller = callerOf(event.sender);
      return caller ? ackVoiceDataPortOutbound(payload.portId, caller, payload.seq) : false;
    },
    IPC.VOICE.DATA_PORT_ACK,
  ));
  ipcMain.handle(IPC.VOICE.DATA_PORT_CLOSE, withHostValidatedArgs(
    [objectArg<{ portId: string }>({
      validate: (value, argName) => {
        const v = value as Record<string, unknown>;
        if (!value || typeof value !== 'object' || Object.keys(v).length !== 1 || !isVoiceDataPortId(v.portId)) {
          throw new Error(`${argName} must identify a voice data port`);
        }
      },
    })],
    (event, payload): boolean => {
      const caller = callerOf(event.sender);
      return caller ? closeVoiceDataPortFromRenderer(payload.portId, caller) : false;
    },
    IPC.VOICE.DATA_PORT_CLOSE,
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

/** The window that started the current sample: only it can stop it early. */
let sampleOwner: { senderId: number; sampleId: string } | null = null;

function sampleFailure(err: unknown): VoiceSampleResult {
  const code = (err as { code?: unknown } | null)?.code;
  const name = err instanceof Error ? err.name : '';
  if (
    name === 'VoiceSampleError'
    || ((name === 'LiveSessionError' || name === 'AzureVoiceLiveError') && (code === 'off' || code === 'no_key' || code === 'bad_offer'))
  ) {
    if ((VOICE_SAMPLE_ERROR_CODES as readonly unknown[]).includes(code)) {
      return { ok: false, code: code as VoiceSampleErrorCode, message: (err as Error).message };
    }
  }
  if (name === 'AzureVoiceLiveError' && code === 'not_supported') {
    return { ok: false, code: 'failed', message: (err as Error).message };
  }
  appLog('voice:bridge', 'warn', 'Voice sample failed', { meta: { kind: name || typeof err } });
  return { ok: false, code: 'failed', message: "The sample couldn't play." };
}
