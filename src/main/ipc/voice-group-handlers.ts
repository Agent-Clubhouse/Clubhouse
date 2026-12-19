/**
 * IPC for experimental group voice calls (#5189), behind voiceGroupCalls.
 *
 * - Only media offers come from the renderer; which backend, where it
 *   connects and with which credential stay main's own (group-call-service).
 * - The window that starts a call owns it: only it can control the call, and
 *   only it is sent snapshots. Its page going away (closed, reloaded,
 *   navigated, or its renderer gone) ends the call for everyone.
 * - Answers carry a fixed code and fixed text, never a provider's error.
 * - Data ports (Azure Voice Live legs): prepare-media allocates one bound to
 *   this window before the offer is made; start or rejoin claims it with that
 *   offer; it closes when its leg pauses or ends, the call ends, or the page
 *   leaves. A port prepared for a rejoin and never claimed closes when the
 *   call ends (#5376). Its frames use the existing voice:data-port-* relay,
 *   which checks sender and window on every message. One data-channel leg per
 *   window: a window holds one data port at a time, so prepare-media refuses
 *   rather than replace a port this window already uses for another leg.
 */
import { BrowserWindow, ipcMain, type WebContents } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { AZURE_VOICE_LIVE_DATA_CHANNEL_LABEL, isVoiceMediaOffer, type VoiceMediaOffer } from '../../shared/voice';
import {
  GROUP_CALL_ERROR_CODES, GROUP_CALL_MAX_OFFERS, GROUP_CALL_MAX_PARTICIPANTS,
  type GroupCallCandidate, type GroupCallConsentRequest, type GroupCallErrorCode, type GroupCallHosts, type GroupCallMediaPrep, type GroupCallResult,
  type GroupCallSnapshot, type GroupCallStartedView,
} from '../../shared/voice-group';
import { appLog } from '../services/log-service';
import type { GroupCallCoordinator } from '../services/voice/group/group-call-coordinator';
import { installGroupRemoteTransport } from '../services/voice/group/group-remote-transport';
import { grantMicToken } from '../services/voice/mic-token';
import {
  claimVoiceDataPort, closeVoiceDataPort, createVoiceDataPort, hasActiveVoiceDataPort, type VoiceDataPortSender,
} from '../services/voice/voice-data-port';
import { arrayArg, booleanArg, objectArg, stringArg, withHostValidatedArgs } from './validation';

/**
 * The coordinator pulls in the agent system through the bridge, so it loads on first use. The
 * paired-call transport its remote legs use is installed at registration (startup), so the phone's
 * group routes, which load the service on their own, have it too.
 */
import { loadGroupService as groupService } from '../services/voice-loaders';

const ID_MAX = 128;

/** The window that owns the call (or is starting it), and whether its page has gone. */
let owner: { sender: WebContents; left: boolean; off: () => void } | null = null;
let unsubscribe: (() => void) | null = null;
/** The confirmation main listed, and the window it was listed for: only that window can start with it. */
let prepared: { consentId: string; senderId: number; upgradeOf?: string } | null = null;

/** Which window owns a live 1:1 call (voice-handlers registers it): only that window may turn it into a group call. */
let oneToOneOwner: (sessionId: string) => number | null = () => null;
export function setOneToOneOwnerLookup(lookup: (sessionId: string) => number | null): void {
  oneToOneOwner = lookup;
}

/**
 * The previous call's owner and snapshot listener go: its window is told
 * nothing of a later call. Run when a call ends and before a new one is made.
 */
function releaseOwner(): void {
  unsubscribe?.();
  unsubscribe = null;
  owner?.off();
  owner = null;
}
/** Data ports made by prepare-media and not yet claimed, by host. All belong to `portSender`. */
const preparedPorts = new Map<string, string>();
/** Which of the prepared ports were made during a call, for a rejoin: they close when that call ends (#5376). */
const rejoinPorts = new Set<string>();
let portSender: number | null = null;
/** Claimed data ports, by leg. */
const legPorts = new Map<string, string>();
/** A 1:1 call's data port, by its session id, from its hand-over until the Add that adopted it answers. */
const handedOverPorts = new Map<string, string>();

/**
 * The 1:1 call's window handed its session over to a group call: its data port
 * (Azure Voice Live) now belongs to the adopted leg, and closes with it.
 */
export function noteHandedOverDataPort(sessionId: string, portId: string): void {
  handedOverPorts.set(sessionId, portId);
}

function windowIdOf(sender: WebContents): number | null {
  try {
    const win = BrowserWindow.fromWebContents(sender);
    if (!win || win.isDestroyed()) return null;
    return typeof win.id === 'number' ? win.id : 0;
  } catch {
    // telemetry-exempt: a detached webContents cannot own a data port.
    return null;
  }
}

function portSenderOf(sender: WebContents, windowId: number): VoiceDataPortSender {
  return {
    senderId: sender.id,
    windowId,
    isDestroyed: () => sender.isDestroyed(),
    sendFrame: (payload) => { sender.send(IPC.VOICE.DATA_PORT_SEND, payload); },
    sendClose: (payload) => { sender.send(IPC.VOICE.DATA_PORT_CLOSE, payload); },
  };
}

/** Close the prepared ports, if they are this window's (any window's when none is named). */
function closePreparedPorts(reason: string, senderId?: number): void {
  if (senderId !== undefined && portSender !== senderId) return;
  for (const portId of preparedPorts.values()) closeVoiceDataPort(portId, reason);
  preparedPorts.clear();
  rejoinPorts.clear();
}

/** Take the port prepared for this host off the prepared list (claimed, or closed by the caller). */
function unprepare(hostId: string): void {
  const portId = preparedPorts.get(hostId);
  if (portId !== undefined) rejoinPorts.delete(portId);
  preparedPorts.delete(hostId);
}

/** The owner's call is over: its legs' ports go, and its own prepared ones. */
function closeAllPorts(reason: string, senderId: number): void {
  closePreparedPorts(reason, senderId);
  for (const portId of legPorts.values()) closeVoiceDataPort(portId, reason);
  legPorts.clear();
}

/**
 * A leg that paused or ended (or a call that ended) gives its data port up.
 * A call that ended also closes the ports prepared for a rejoin and never
 * claimed (#5376). A port prepared for the window's next call stays.
 */
function reapPorts(snapshot: GroupCallSnapshot): void {
  if (snapshot.state === 'ended') {
    for (const [hostId, portId] of [...preparedPorts]) {
      if (!rejoinPorts.has(portId)) continue;
      closeVoiceDataPort(portId, 'call_ended');
      unprepare(hostId);
    }
  }
  for (const [legId, portId] of [...legPorts]) {
    const status = snapshot.participants.find((p) => p.id === legId)?.status;
    if (snapshot.state === 'ended' || status === undefined || status === 'paused' || status === 'left' || status === 'ended') {
      closeVoiceDataPort(portId, 'session_ended');
      legPorts.delete(legId);
    }
  }
}

/**
 * Claim the prepared port an offer names, for this window and that exact
 * offer. True when the offer names none (a backend without a data channel;
 * one that needs it then fails closed on its own).
 */
function claimOfferPort(sender: WebContents, hostId: string, offer: VoiceMediaOffer): boolean {
  if (offer.dataPortId === undefined) return true;
  const windowId = windowIdOf(sender);
  const expected = preparedPorts.get(hostId);
  if (portSender !== sender.id || expected !== offer.dataPortId || windowId === null
    || !claimVoiceDataPort(offer.dataPortId, { senderId: sender.id, windowId }, offer.offerSdp)) {
    // The port prepared for this host is not used now. A port the offer merely names is never
    // touched: it may be another window's, and only its owner closes it.
    if (expected !== undefined && portSender === sender.id) closeVoiceDataPort(expected, 'invalid_claim');
    unprepare(hostId);
    return false;
  }
  unprepare(hostId);
  return true;
}

const BAD_PORT = { ok: false as const, code: 'bad_media' as const, message: 'The voice data channel was not valid for this window or call.' };
const ONE_DATA_PORT = { ok: false as const, code: 'bad_media' as const, message: 'Only one Azure Voice Live Dispatcher can be on a call from one window.' };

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
    closeAllPorts('page_left', sender.id);
    void Promise.resolve().then(groupService)
      .then((svc) => svc.groupCallCoordinator().endAll('stopped'))
      .catch((err: unknown) => {
        appLog('voice:group', 'warn', 'group call did not end cleanly when its window left', { meta: { kind: err instanceof Error ? err.name : typeof err } });
      });
  });
  owner = claimed;
  unsubscribe?.();
  let callId: string | null = null;
  const off = coordinator.onSnapshot((snapshot: GroupCallSnapshot) => {
    if (owner !== claimed) return;
    // This window's call only: a later call's snapshots never reach it.
    callId ??= snapshot.callId;
    if (snapshot.callId !== callId) return;
    reapPorts(snapshot);
    if (!claimed.left && !sender.isDestroyed()) sender.send(IPC.VOICE_GROUP.SNAPSHOT, snapshot);
    // Its last snapshot sent, the ended call lets its window go.
    if (snapshot.state === 'ended' && unsubscribe === off) releaseOwner();
  });
  unsubscribe = off;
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

/** The paired-call transport for remote legs: the one caller windows share, and the paired computers. */
async function productionRemoteTransport(): Promise<import('../services/voice/group/group-call-service').GroupRemoteTransport> {
  const remote = await import('./voice-remote-handlers');
  const annex = await import('../services/annex-client');
  const caller = await remote.sharedRemoteVoiceCaller();
  return {
    owner: remote.GROUP_REMOTE_OWNER,
    start: (owner, machine, offerSdp, resumeOf, group) => caller.start(owner, machine, offerSdp, resumeOf, group),
    stop: (owner, sessionId) => caller.stop(owner, sessionId),
    availability: (machine, capabilities) => caller.availability(machine, capabilities),
    onEvent: (listener) => caller.onEvent(listener),
    answerDelegation: (owner, sessionId, delegationId, proceed) => caller.answerGroupDelegation(owner, sessionId, delegationId, proceed),
    relay: (owner, sessionId, relay) => caller.relayToGroupLeg(owner, sessionId, relay),
    cue: (owner, sessionId, cue) => caller.cueGroupLeg(owner, sessionId, cue),
    computers: () => annex.getSatellites().map((sat) => ({
      machine: sat.fingerprint.toLowerCase(),
      label: sat.alias || sat.host || 'Paired computer',
      state: annex.remoteVoicePeerState(sat.fingerprint),
    })),
  };
}

export function registerVoiceGroupHandlers(): void {
  installGroupRemoteTransport(productionRemoteTransport);
  ipcMain.handle(IPC.VOICE_GROUP.HOSTS, withHostValidatedArgs(
    [],
    async (): Promise<GroupCallHosts> => (await groupService()).groupCallHosts(),
    IPC.VOICE_GROUP.HOSTS,
  ));
  ipcMain.handle(IPC.VOICE_GROUP.PREPARE_ADD, withHostValidatedArgs(
    [stringArg({ minLength: 1, maxLength: ID_MAX })],
    async (event, hostId): Promise<GroupCallResult<GroupCallConsentRequest>> => {
      const coordinator = (await groupService()).groupCallCoordinator();
      if (coordinator.active && !isOwner(event.sender)) return NOT_OWNER;
      try {
        const consent = coordinator.prepareAdd(hostId);
        // A 1:1 call becomes a group call only from the window that owns it.
        if (consent.upgradeOf !== undefined && oneToOneOwner(consent.upgradeOf) !== event.sender.id) {
          coordinator.cancelPrepared();
          return NOT_OWNER;
        }
        prepared = { consentId: consent.id, senderId: event.sender.id, ...(consent.upgradeOf !== undefined && { upgradeOf: consent.upgradeOf }) };
        return { ok: true, value: consent };
      } catch (err) {
        // telemetry-exempt: answered as a fixed code; unexpected errors are logged in fail().
        return fail(err);
      }
    },
    IPC.VOICE_GROUP.PREPARE_ADD,
  ));
  ipcMain.handle(IPC.VOICE_GROUP.ADD, withHostValidatedArgs(
    [stringArg({ minLength: 1, maxLength: ID_MAX }), offerArg(), stringArg({ minLength: 1, maxLength: ID_MAX, optional: true })],
    async (event, consentId, offer, relayToken): Promise<GroupCallResult<GroupCallStartedView>> => {
      const coordinator = (await groupService()).groupCallCoordinator();
      const upgrading = !coordinator.active;
      if (!upgrading && !isOwner(event.sender)) return NOT_OWNER;
      if (prepared?.consentId !== consentId || prepared.senderId !== event.sender.id) {
        return { ok: false, code: 'no_consent', message: 'Confirm where your audio goes before adding a Dispatcher.' };
      }
      const upgradeOf = prepared.upgradeOf;
      prepared = null;
      if (upgrading && (upgradeOf === undefined || oneToOneOwner(upgradeOf) !== event.sender.id)) {
        coordinator.cancelPrepared();
        closePreparedPorts('add_failed', event.sender.id);
        return NOT_OWNER;
      }
      // A new call from a 1:1 one: the previous call's window hears nothing of it.
      if (upgrading) releaseOwner();
      const hostId = coordinator.pendingAddHost();
      if (hostId === null || !claimOfferPort(event.sender, hostId, offer)) {
        coordinator.cancelPrepared();
        closePreparedPorts('add_failed', event.sender.id);
        return hostId === null ? { ok: false, code: 'no_consent', message: 'Confirm where your audio goes before adding a Dispatcher.' } : BAD_PORT;
      }
      closePreparedPorts('unused', event.sender.id);
      try {
        const started = await coordinator.add(consentId, offer, relayToken);
        // Snapshots go to this window only once the Add answered ok; an upgraded 1:1 call is this window's now.
        if (upgrading) claim(event.sender, coordinator);
        const added = started.legs.find((l) => l.hostId === hostId);
        const adopted = started.legs.find((l) => l.adopted);
        const adoptedPort = handedOverPorts.get(started.callId);
        handedOverPorts.delete(started.callId);
        if (adopted && adoptedPort !== undefined) legPorts.set(adopted.id, adoptedPort);
        if (offer.dataPortId !== undefined) {
          if (added && !added.failed) legPorts.set(added.id, offer.dataPortId);
          else closeVoiceDataPort(offer.dataPortId, 'start_failed');
        }
        const now = coordinator.snapshot();
        if (now) {
          reapPorts(now);
          if (upgrading && !event.sender.isDestroyed()) event.sender.send(IPC.VOICE_GROUP.SNAPSHOT, now);
        }
        return { ok: true, value: started };
      } catch (err) {
        // telemetry-exempt: answered as a fixed code; unexpected errors are logged in fail(). A refused Add changes nothing.
        if (offer.dataPortId !== undefined) closeVoiceDataPort(offer.dataPortId, 'start_failed');
        // A 1:1 session adopted and then lost while the Add finished: its port goes with it.
        for (const [sessionId, portId] of handedOverPorts) { closeVoiceDataPort(portId, 'session_ended'); handedOverPorts.delete(sessionId); }
        return fail(err);
      }
    },
    IPC.VOICE_GROUP.ADD,
  ));
  ipcMain.handle(IPC.VOICE_GROUP.LEG_MEDIA_LOST, withHostValidatedArgs(
    [stringArg({ minLength: 1, maxLength: ID_MAX })],
    (event, legId) => control(event.sender, (svc) => svc.groupCallCoordinator().legMediaLost(legId)),
    IPC.VOICE_GROUP.LEG_MEDIA_LOST,
  ));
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
      closePreparedPorts('cancelled', event.sender.id);
      coordinator.cancelPrepared();
    },
    IPC.VOICE_GROUP.CANCEL_PREPARED,
  ));
  ipcMain.handle(IPC.VOICE_GROUP.PREPARE_MEDIA, withHostValidatedArgs(
    [stringArg({ minLength: 1, maxLength: ID_MAX })],
    async (event, hostId): Promise<GroupCallResult<GroupCallMediaPrep>> => {
      const coordinator = (await groupService()).groupCallCoordinator();
      // Before a start: the window holding the confirmation. During a call: its owner, to rejoin.
      const allowed = coordinator.active ? isOwner(event.sender) : prepared?.senderId === event.sender.id;
      if (!allowed) return coordinator.active ? NOT_OWNER : { ok: false, code: 'no_consent', message: 'Confirm where your audio goes before the call starts.' };
      const needed = coordinator.dataChannelNeeded(hostId);
      if (needed === null) return { ok: false, code: 'unknown_host', message: 'That Dispatcher is not part of this call.' };
      grantMicToken(event.sender.id);
      if (!needed) return { ok: true, value: {} };
      const windowId = windowIdOf(event.sender);
      if (windowId === null) return { ok: false, code: 'failed', message: 'Voice requires an active Clubhouse window.' };
      // Ports from another window, or an earlier prepare for this host, go.
      if (portSender !== event.sender.id) closePreparedPorts('replaced');
      // A window holds one data port at a time: a new one would close a port this window still uses
      // for another leg, or prepared for another host (#5376). Refused, so that leg isn't broken.
      // Legs' ports count only while the call is active. Once it has ended they belong to a call that is
      // tearing down (up to its bound): they aren't in use, and the ended snapshot still closes every one.
      // A 1:1 call's handed-over port always counts: it is live while an Add takes it over.
      const inUse = [
        ...(coordinator.active ? legPorts.values() : []), ...handedOverPorts.values(),
        ...[...preparedPorts].filter(([h]) => h !== hostId).map(([, p]) => p),
      ];
      if (inUse.some((p) => hasActiveVoiceDataPort(p))) return ONE_DATA_PORT;
      const previous = preparedPorts.get(hostId);
      if (previous) { closeVoiceDataPort(previous, 'replaced'); unprepare(hostId); }
      const { portId } = createVoiceDataPort(portSenderOf(event.sender, windowId));
      portSender = event.sender.id;
      preparedPorts.set(hostId, portId);
      // Made during a call: for a rejoin, and closed if that call ends first.
      if (coordinator.active) rejoinPorts.add(portId);
      return { ok: true, value: { dataChannel: { portId, label: AZURE_VOICE_LIVE_DATA_CHANNEL_LABEL } } };
    },
    IPC.VOICE_GROUP.PREPARE_MEDIA,
  ));
  ipcMain.handle(IPC.VOICE_GROUP.START, withHostValidatedArgs(
    [stringArg({ minLength: 1, maxLength: ID_MAX }), offersArg(), stringArg({ minLength: 1, maxLength: ID_MAX, optional: true })],
    async (event, consentId, offers, relayToken): Promise<GroupCallResult<GroupCallStartedView>> => {
      const coordinator = (await groupService()).groupCallCoordinator();
      if (coordinator.active) return { ok: false, code: 'busy', message: 'A group call is already on.' };
      // Only this window's own confirmation starts a call. Another window's attempt leaves it untouched.
      if (prepared?.consentId !== consentId || prepared.senderId !== event.sender.id) {
        return { ok: false, code: 'no_consent', message: 'Confirm where your audio goes before the call starts.' };
      }
      // Used once: the coordinator takes it on start, whatever the outcome.
      prepared = null;
      const claimedPorts = new Map<string, string>();
      for (const [hostId, offer] of Object.entries(offers)) {
        if (!claimOfferPort(event.sender, hostId, offer)) {
          for (const portId of claimedPorts.values()) closeVoiceDataPort(portId, 'start_failed');
          closePreparedPorts('start_failed', event.sender.id);
          coordinator.cancelPrepared();
          return BAD_PORT;
        }
        if (offer.dataPortId !== undefined) claimedPorts.set(hostId, offer.dataPortId);
      }
      // Prepared ports no offer used are not needed.
      closePreparedPorts('unused', event.sender.id);
      // Ownership moves only once the call is admitted: a refused start (busy while the previous
      // call tears down) keeps the previous owner, and never sees that call's snapshot. Admission
      // happens before the start's first await, so a page that leaves mid-start ends what it started.
      const admission: { page: { left: boolean } | null } = { page: null };
      try {
        const started = await coordinator.start(consentId, offers, { onAdmitted: () => { admission.page = claim(event.sender, coordinator); }, relayToken });
        for (const leg of started.legs) {
          const portId = claimedPorts.get(leg.hostId);
          claimedPorts.delete(leg.hostId);
          if (portId === undefined) continue;
          if (leg.failed) closeVoiceDataPort(portId, 'start_failed');
          else legPorts.set(leg.id, portId);
        }
        if (admission.page?.left || event.sender.isDestroyed()) {
          await coordinator.endAll('stopped');
          closeAllPorts('page_left', event.sender.id);
          return { ok: false, code: 'not_active', message: 'The window that started the group call went away.' };
        }
        // A leg may have dropped while the call started: its port goes now.
        const now = coordinator.snapshot();
        if (now) reapPorts(now);
        return { ok: true, value: started };
      } catch (err) {
        // telemetry-exempt: answered as a fixed code; unexpected errors are logged in fail().
        for (const portId of claimedPorts.values()) closeVoiceDataPort(portId, 'start_failed');
        return fail(err);
      }
    },
    IPC.VOICE_GROUP.START,
  ));
  ipcMain.handle(IPC.VOICE_GROUP.REJOIN, withHostValidatedArgs(
    [stringArg({ minLength: 1, maxLength: ID_MAX }), offerArg()],
    async (event, legId, offer): Promise<GroupCallResult<string>> => {
      if (!isOwner(event.sender)) return NOT_OWNER;
      const coordinator = (await groupService()).groupCallCoordinator();
      const hostId = coordinator.hostOf(legId);
      if (hostId === null) return { ok: false, code: 'not_active', message: 'That Dispatcher is not in this call.' };
      if (!claimOfferPort(event.sender, hostId, offer)) return BAD_PORT;
      try {
        const answerSdp = await coordinator.rejoin(legId, offer);
        if (offer.dataPortId !== undefined) {
          const old = legPorts.get(legId);
          if (old && old !== offer.dataPortId) closeVoiceDataPort(old, 'replaced');
          legPorts.set(legId, offer.dataPortId);
          const now = coordinator.snapshot();
          if (now) reapPorts(now);
        }
        return { ok: true, value: answerSdp };
      } catch (err) {
        // telemetry-exempt: answered as a fixed code; unexpected errors are logged in fail().
        if (offer.dataPortId !== undefined) closeVoiceDataPort(offer.dataPortId, 'start_failed');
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
    [stringArg({ minLength: 1, maxLength: ID_MAX }), booleanArg({ optional: true })],
    (event, legId, keep) => control(event.sender, (svc) => svc.groupCallCoordinator().pickNext(legId, keep === true ? 'sticky' : 'turn')),
    IPC.VOICE_GROUP.PICK,
  ));
  ipcMain.handle(IPC.VOICE_GROUP.AUTO, withHostValidatedArgs(
    [],
    (event) => control(event.sender, (svc) => svc.groupCallCoordinator().autoNext()),
    IPC.VOICE_GROUP.AUTO,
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
  oneToOneOwner = () => null;
  owner?.off();
  owner = null;
  prepared = null;
  preparedPorts.clear();
  rejoinPorts.clear();
  legPorts.clear();
  handedOverPorts.clear();
  portSender = null;
  unsubscribe?.();
  unsubscribe = null;
}
