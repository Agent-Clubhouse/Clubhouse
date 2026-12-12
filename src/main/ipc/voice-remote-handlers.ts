/**
 * IPC for experimental voice calls to another paired computer's Dispatcher.
 *
 * - Start takes the computer, this window's media offer and, to pick a
 *   dropped call back up, the session it replaces. Only the offer SDP goes to
 *   the other computer. The answer is the SDP answer, a session id and when it
 *   expires, or a code: never a key.
 * - Each call belongs to the window that started it. Only that window can hang
 *   it up, restart or resume it, and only it hears the call's events. Its
 *   page going away (closed, reloaded, navigated, or its renderer gone) hangs
 *   up.
 */
import { ipcMain, type WebContents } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { isVoiceMediaOffer, type VoiceMediaOffer } from '../../shared/voice';
import type { RemoteVoiceAvailabilityResult, RemoteVoiceRestartResult, RemoteVoiceStartResult, RemoteVoiceEventNotice } from '../../shared/voice-remote';
import type { RemoteVoiceCaller, RemoteVoiceDeps } from '../services/annex-voice-remote';
import { loadRemoteVoice, loadVoiceDisclosure } from '../services/voice-loaders';
import { appLog } from '../services/log-service';
import { objectArg, stringArg, withHostValidatedArgs } from './validation';

let caller: RemoteVoiceCaller | null = null;
/** A page claim stays invalid after navigation, even if its window starts again. */
interface OwnerPage { sender: WebContents; left: boolean }
const owners = new Map<number, OwnerPage>();

function offerArg() {
  return objectArg<VoiceMediaOffer>({
    validate: (value, argName) => {
      if (!isVoiceMediaOffer(value)) throw new Error(`${argName} must be a WebRTC media offer`);
    },
  });
}

/** The app's own wiring: the paired-host request path, the flag and this computer's disclosure answer. */
async function productionDeps(): Promise<RemoteVoiceDeps> {
  const annex = await import('../services/annex-client');
  const { isVoiceEnabled } = await import('../services/voice/voice-credentials');
  const { isVoiceDisclosureAccepted } = await loadVoiceDisclosure();
  return {
    request: annex.requestRemoteVoice,
    peerState: annex.remoteVoicePeerState,
    isVoiceEnabled,
    isDisclosureAccepted: isVoiceDisclosureAccepted,
    supportsPut: false,
    sendFrame: annex.sendRemoteVoiceFrame,
    log: (level, msg, meta) => appLog('voice:remote', level, msg, { meta }),
  };
}

async function getCaller(): Promise<RemoteVoiceCaller> {
  if (caller) return caller;
  const { RemoteVoiceCaller } = await loadRemoteVoice();
  const deps = await productionDeps();
  if (caller) return caller;
  caller = new RemoteVoiceCaller(deps);
  wire(caller);
  (await import('../services/annex-client')).setRemoteVoiceFrameHandler((machine, type, payload) => { caller?.receive(machine, type, payload); });
  return caller;
}

function wire(c: RemoteVoiceCaller): void {
  c.onEvent((owner, machine, event) => {
    const page = owners.get(owner);
    if (!page || page.left || page.sender.isDestroyed()) return;
    const notice: RemoteVoiceEventNotice = { machine, event };
    page.sender.send(IPC.VOICE_REMOTE.EVENT, notice);
  });
}

/** Hang up everything a window owns once its page goes away. One watch per window. */
function watchOwner(sender: WebContents): OwnerPage {
  const id = sender.id;
  const current = owners.get(id);
  if (current) return current;
  const page: OwnerPage = { sender, left: false };
  owners.set(id, page);
  const leave = (): void => {
    if (page.left) return;
    page.left = true;
    sender.removeListener('destroyed', leave);
    sender.removeListener('render-process-gone', leave);
    sender.removeListener('did-start-navigation', onNavigate);
    owners.delete(id);
    void caller?.ownerGone(id);
  };
  const onNavigate = (details: unknown, _url?: unknown, legacyInPlace?: unknown, legacyMainFrame?: unknown): void => {
    const d = (details ?? {}) as { isMainFrame?: unknown; isSameDocument?: unknown };
    const mainFrame = typeof d.isMainFrame === 'boolean' ? d.isMainFrame : legacyMainFrame === true;
    const sameDocument = typeof d.isSameDocument === 'boolean' ? d.isSameDocument : legacyInPlace === true;
    if (mainFrame && !sameDocument) leave();
  };
  if (sender.isDestroyed()) { leave(); return page; }
  sender.once('destroyed', leave);
  sender.once('render-process-gone', leave);
  sender.on('did-start-navigation', onNavigate);
  return page;
}

/**
 * The one paired-call caller, for a group call's remote legs (#5189). The same
 * instance windows use, so the paired event stream reaches both. A group leg
 * is owned by GROUP_REMOTE_OWNER, which is never a window: no window hears its
 * events, and no window's page leaving hangs it up.
 */
export function sharedRemoteVoiceCaller(): Promise<RemoteVoiceCaller> {
  return getCaller();
}

/** The owner of a group call's remote legs: not a webContents id (those are positive). */
export const GROUP_REMOTE_OWNER = -1;

export function registerVoiceRemoteHandlers(injectedCaller?: RemoteVoiceCaller): void {
  if (injectedCaller) { caller = injectedCaller; wire(caller); }
  ipcMain.handle(IPC.VOICE_REMOTE.START, withHostValidatedArgs(
    [stringArg({ maxLength: 256 }), offerArg(), stringArg({ maxLength: 128, optional: true })],
    async (event, machine, offer, resumeOf): Promise<RemoteVoiceStartResult> => {
      const sender = event.sender;
      // Capture the starting page before the first await, including lazy setup.
      const page = watchOwner(sender);
      const c = await getCaller();
      if (page.left) return { ok: false, code: 'cancelled' };
      const result = await c.start(sender.id, machine, offer.offerSdp, resumeOf ?? undefined);
      // Its page left while the call started: nobody owns it, so hang it up.
      if (result.ok && (page.left || sender.isDestroyed())) {
        await c.abandon(sender.id, result.sessionId);
        return { ok: false, code: 'cancelled' };
      }
      return result;
    },
    IPC.VOICE_REMOTE.START,
  ));
  ipcMain.handle(IPC.VOICE_REMOTE.AVAILABILITY, withHostValidatedArgs(
    [stringArg({ maxLength: 256 })],
    async (_event, machine): Promise<RemoteVoiceAvailabilityResult> => (await getCaller()).availability(machine),
    IPC.VOICE_REMOTE.AVAILABILITY,
  ));
  ipcMain.handle(IPC.VOICE_REMOTE.STOP, withHostValidatedArgs(
    [stringArg({ maxLength: 128 })],
    async (event, sessionId): Promise<void> => {
      await (await getCaller()).stop(event.sender.id, sessionId);
    },
    IPC.VOICE_REMOTE.STOP,
  ));
  ipcMain.handle(IPC.VOICE_REMOTE.PLAYBACK_DRAINED, withHostValidatedArgs(
    [stringArg({ maxLength: 128 })],
    async (event, sessionId): Promise<void> => {
      (await getCaller()).playbackDrained(event.sender.id, sessionId);
    },
    IPC.VOICE_REMOTE.PLAYBACK_DRAINED,
  ));
  ipcMain.handle(IPC.VOICE_REMOTE.RESTART, withHostValidatedArgs(
    [stringArg({ maxLength: 128 }), offerArg()],
    async (event, sessionId, offer): Promise<RemoteVoiceRestartResult> => (await getCaller()).restart(event.sender.id, sessionId, offer.offerSdp),
    IPC.VOICE_REMOTE.RESTART,
  ));
}

/** For tests. */
export function _resetVoiceRemoteHandlersForTesting(): void {
  caller = null;
  owners.clear();
}
