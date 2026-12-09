/**
 * IPC for experimental group voice calls (#5189), behind voiceGroupCalls.
 *
 * - Only media offers come from the renderer; which backend, where it
 *   connects and with which credential stay main's own (group-call-service).
 * - The window that starts a call owns it: only it can control the call, and
 *   only it is sent snapshots. Its page going away (closed, reloaded,
 *   navigated, or its renderer gone) ends the call for everyone.
 * - Answers carry a fixed code and fixed text, never a provider's error.
 */
import { ipcMain, type WebContents } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { isVoiceMediaOffer, type VoiceMediaOffer } from '../../shared/voice';
import {
  GROUP_CALL_ERROR_CODES, GROUP_CALL_MAX_OFFERS, GROUP_CALL_MAX_PARTICIPANTS,
  type GroupCallCandidate, type GroupCallConsentRequest, type GroupCallErrorCode, type GroupCallResult,
  type GroupCallSnapshot, type GroupCallStartedView,
} from '../../shared/voice-group';
import { appLog } from '../services/log-service';
import type { GroupCallCoordinator } from '../services/voice/group/group-call-coordinator';
import { arrayArg, booleanArg, objectArg, stringArg, withHostValidatedArgs } from './validation';

/** The coordinator pulls in the agent system through the bridge, so it loads on first use. */
const groupService = () => import('../services/voice/group/group-call-service');

const ID_MAX = 128;

/** The window that owns the call (or is starting it), and whether its page has gone. */
let owner: { sender: WebContents; left: boolean; off: () => void } | null = null;
let unsubscribe: (() => void) | null = null;
/** The confirmation main listed, and the window it was listed for: only that window can start with it. */
let prepared: { consentId: string; senderId: number } | null = null;

function fail(err: unknown): { ok: false; code: GroupCallErrorCode; message: string } {
  const code = (err as { code?: unknown } | null)?.code;
  if (err instanceof Error && err.name === 'GroupCallError' && (GROUP_CALL_ERROR_CODES as readonly unknown[]).includes(code)) {
    return { ok: false, code: code as GroupCallErrorCode, message: err.message };
  }
  appLog('voice:group', 'warn', 'group call request failed unexpectedly', { meta: { kind: err instanceof Error ? err.name : typeof err } });
  return { ok: false, code: 'failed', message: "The group call couldn't start." };
}

const NOT_OWNER = { ok: false as const, code: 'not_owner' as const, message: 'Another window owns this group call.' };

function isOwner(sender: WebContents): boolean {
  return owner !== null && !owner.left && owner.sender.id === sender.id;
}

/** Calls onLeave once when the page goes: closed, reloaded, navigated to another document or its renderer gone. */
function watchPageLeave(sender: WebContents, onLeave: () => void): () => void {
  let done = false;
  const leave = (): void => {
    if (done) return;
    done = true;
    off();
    onLeave();
  };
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

/** Make this window the owner, ending the call if its page goes. */
/**
 * Make this window the owner, ending the call if its page goes. Called only
 * once the coordinator has admitted the new call (the voice slot is held), so
 * a refused start never takes over a previous call or its snapshot.
 */
function claim(sender: WebContents, coordinator: Pick<GroupCallCoordinator, 'onSnapshot'>): { left: boolean } {
  owner?.off();
  const claimed = { sender, left: false, off: (): void => undefined };
  claimed.off = watchPageLeave(sender, () => {
    claimed.left = true;
    void groupService()
      .then((svc) => svc.groupCallCoordinator().endAll('stopped'))
      .catch((err: unknown) => {
        appLog('voice:group', 'warn', 'group call did not end cleanly when its window left', { meta: { kind: err instanceof Error ? err.name : typeof err } });
      });
  });
  owner = claimed;
  unsubscribe?.();
  unsubscribe = coordinator.onSnapshot((snapshot: GroupCallSnapshot) => {
    if (owner !== claimed || claimed.left || sender.isDestroyed()) return;
    sender.send(IPC.VOICE_GROUP.SNAPSHOT, snapshot);
  });
  return claimed;
}

function offersArg() {
  return objectArg<Record<string, VoiceMediaOffer>>({
    validate: (value, argName) => {
      const entries = Object.entries(value);
      if (entries.length === 0 || entries.length > GROUP_CALL_MAX_OFFERS) throw new Error(`${argName} must hold one offer per Dispatcher`);
      for (const [hostId, offer] of entries) {
        if (hostId.length === 0 || hostId.length > ID_MAX) throw new Error(`${argName} has an invalid host id`);
        if (!isVoiceMediaOffer(offer)) throw new Error(`${argName} must hold WebRTC media offers`);
      }
    },
  });
}

function offerArg() {
  return objectArg<VoiceMediaOffer>({
    validate: (value, argName) => {
      if (!isVoiceMediaOffer(value)) throw new Error(`${argName} must be a WebRTC media offer`);
    },
  });
}

/** Runs a control for the owning window only; anything it throws is answered as a code. */
async function control(sender: WebContents, run: (svc: Awaited<ReturnType<typeof groupService>>) => unknown): Promise<GroupCallResult<null>> {
  if (!isOwner(sender)) return NOT_OWNER;
  try {
    await run(await groupService());
    return { ok: true, value: null };
  } catch (err) {
    // telemetry-exempt: answered to the owning window as a fixed code; unexpected errors are logged in fail().
    return fail(err);
  }
}

export function registerVoiceGroupHandlers(): void {
  ipcMain.handle(IPC.VOICE_GROUP.CANDIDATES, withHostValidatedArgs(
    [],
    async (): Promise<GroupCallCandidate[]> => (await groupService()).groupCallCoordinator().candidates(),
    IPC.VOICE_GROUP.CANDIDATES,
  ));
  ipcMain.handle(IPC.VOICE_GROUP.PREPARE, withHostValidatedArgs(
    [arrayArg(stringArg({ minLength: 1, maxLength: ID_MAX }), { maxLength: GROUP_CALL_MAX_PARTICIPANTS + 1 })],
    async (event, hostIds): Promise<GroupCallResult<GroupCallConsentRequest>> => {
      const coordinator = (await groupService()).groupCallCoordinator();
      if (coordinator.active && !isOwner(event.sender)) return NOT_OWNER;
      try {
        const consent = coordinator.prepare(hostIds);
        prepared = { consentId: consent.id, senderId: event.sender.id };
        return { ok: true, value: consent };
      } catch (err) {
        // telemetry-exempt: answered as a fixed code; unexpected errors are logged in fail().
        return fail(err);
      }
    },
    IPC.VOICE_GROUP.PREPARE,
  ));
  ipcMain.handle(IPC.VOICE_GROUP.CANCEL_PREPARED, withHostValidatedArgs(
    [],
    async (event): Promise<void> => {
      const coordinator = (await groupService()).groupCallCoordinator();
      if (prepared?.senderId !== event.sender.id) return;
      prepared = null;
      coordinator.cancelPrepared();
    },
    IPC.VOICE_GROUP.CANCEL_PREPARED,
  ));
  ipcMain.handle(IPC.VOICE_GROUP.START, withHostValidatedArgs(
    [stringArg({ minLength: 1, maxLength: ID_MAX }), offersArg()],
    async (event, consentId, offers): Promise<GroupCallResult<GroupCallStartedView>> => {
      const coordinator = (await groupService()).groupCallCoordinator();
      if (coordinator.active) return { ok: false, code: 'busy', message: 'A group call is already on.' };
      // Only this window's own confirmation starts a call. Another window's attempt leaves it untouched.
      if (prepared?.consentId !== consentId || prepared.senderId !== event.sender.id) {
        return { ok: false, code: 'no_consent', message: 'Confirm where your audio goes before the call starts.' };
      }
      // Used once: the coordinator takes it on start, whatever the outcome.
      prepared = null;
      // Ownership moves only once the call is admitted: a refused start (busy while the previous
      // call tears down) keeps the previous owner, and never sees that call's snapshot. Admission
      // happens before the start's first await, so a page that leaves mid-start ends what it started.
      const admission: { page: { left: boolean } | null } = { page: null };
      try {
        const started = await coordinator.start(consentId, offers, { onAdmitted: () => { admission.page = claim(event.sender, coordinator); } });
        if (admission.page?.left || event.sender.isDestroyed()) {
          await coordinator.endAll('stopped');
          return { ok: false, code: 'not_active', message: 'The window that started the group call went away.' };
        }
        return { ok: true, value: started };
      } catch (err) {
        // telemetry-exempt: answered as a fixed code; unexpected errors are logged in fail().
        return fail(err);
      }
    },
    IPC.VOICE_GROUP.START,
  ));
  ipcMain.handle(IPC.VOICE_GROUP.REJOIN, withHostValidatedArgs(
    [stringArg({ minLength: 1, maxLength: ID_MAX }), offerArg()],
    async (event, legId, offer): Promise<GroupCallResult<string>> => {
      if (!isOwner(event.sender)) return NOT_OWNER;
      try {
        return { ok: true, value: await (await groupService()).groupCallCoordinator().rejoin(legId, offer) };
      } catch (err) {
        // telemetry-exempt: answered as a fixed code; unexpected errors are logged in fail().
        return fail(err);
      }
    },
    IPC.VOICE_GROUP.REJOIN,
  ));
  ipcMain.handle(IPC.VOICE_GROUP.PLAYBACK_DRAINED, withHostValidatedArgs(
    [stringArg({ minLength: 1, maxLength: ID_MAX })],
    (event, legId) => control(event.sender, (svc) => svc.groupCallCoordinator().playbackDrained(legId)),
    IPC.VOICE_GROUP.PLAYBACK_DRAINED,
  ));
  ipcMain.handle(IPC.VOICE_GROUP.INTERRUPT, withHostValidatedArgs(
    [],
    (event) => control(event.sender, (svc) => svc.groupCallCoordinator().interrupt()),
    IPC.VOICE_GROUP.INTERRUPT,
  ));
  ipcMain.handle(IPC.VOICE_GROUP.PICK, withHostValidatedArgs(
    [stringArg({ minLength: 1, maxLength: ID_MAX })],
    (event, legId) => control(event.sender, (svc) => svc.groupCallCoordinator().pickNext(legId)),
    IPC.VOICE_GROUP.PICK,
  ));
  ipcMain.handle(IPC.VOICE_GROUP.MUTE, withHostValidatedArgs(
    [stringArg({ minLength: 1, maxLength: ID_MAX }), booleanArg()],
    (event, legId, muted) => control(event.sender, (svc) => svc.groupCallCoordinator().setMuted(legId, muted)),
    IPC.VOICE_GROUP.MUTE,
  ));
  ipcMain.handle(IPC.VOICE_GROUP.END_LEG, withHostValidatedArgs(
    [stringArg({ minLength: 1, maxLength: ID_MAX })],
    (event, legId) => control(event.sender, (svc) => svc.groupCallCoordinator().endLeg(legId)),
    IPC.VOICE_GROUP.END_LEG,
  ));
  ipcMain.handle(IPC.VOICE_GROUP.END_ALL, withHostValidatedArgs(
    [],
    (event) => control(event.sender, (svc) => svc.groupCallCoordinator().endAll('stopped')),
    IPC.VOICE_GROUP.END_ALL,
  ));
  ipcMain.handle(IPC.VOICE_GROUP.GET_SNAPSHOT, withHostValidatedArgs(
    [],
    async (event): Promise<GroupCallSnapshot | null> => (isOwner(event.sender) ? (await groupService()).groupCallCoordinator().snapshot() : null),
    IPC.VOICE_GROUP.GET_SNAPSHOT,
  ));
}

/** Tests only. */
export function _resetVoiceGroupHandlersForTesting(): void {
  owner?.off();
  owner = null;
  prepared = null;
  unsubscribe?.();
  unsubscribe = null;
}
