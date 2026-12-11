/**
 * This window's group call (#5189): adding an agent to the call that is on,
 * and, once it is a group call, each leg's media, routing, notices and
 * controls. The call screen reads this store and calls its actions.
 *
 * The window still has one call (voiceCallStore): its screen, timer, pill,
 * mute and hang up go on when it becomes a group call, and this store takes
 * them over until the group call ends.
 *
 * Nothing here approves anything.
 */
import { create } from 'zustand';
import { watchPlaybackDrain, type PlaybackDrainWatch } from '../useAudioLevel';
import { hostedVoiceCall, localCallOn, useVoiceCallStore, voiceCall } from '../voiceCallStore';
import {
  GROUP_CALL_SNAPSHOT_STALE_MS, GROUP_LOCAL_HOST_ID,
  type GroupCallConsentRequest, type GroupCallHosts, type GroupCallResult, type GroupCallSnapshot,
  type GroupParticipantStatus, type GroupParticipantView,
} from '../../../../../shared/voice-group';
import { GroupLegSetupError, openGroupLegMedia, type GroupLegMedia } from './group-leg-media';
import { groupMediaRoutes } from './group-media-route';
import { createStrayAudioCounter, type StrayAudioCounter } from './group-stray-audio';
import { rendererLog } from '../../../../plugins/renderer-logger';
import {
  ADD_CALL_LOST, ADD_SETUP_FAILED, ADD_UNSAFE_ENDED, CANDIDATES_FAILED, GROUP_ENDED_WORDS, couldNotJoinWords, joinedWords, leftWords, lostWords, refusalWords, stillOnWords,
} from './group-words';

/** How long a "joined" or "left" notice stays. */
export const GROUP_NOTICE_MS = 6_000;

export type GroupAddState =
  | { step: 'closed' }
  /** Who can join; null while it is read. */
  | { step: 'list'; hosts: GroupCallHosts | null; error: string | null }
  /**
   * Where the audio would go, before any of it does. `sent`: main has the add.
   * `cancelling`: the person backed out after that, so its answer is awaited.
   */
  | { step: 'confirm'; consent: GroupCallConsentRequest; hostId: string; busy: boolean; sent?: boolean; cancelling?: boolean };

export interface GroupNotice {
  id: number;
  text: string;
}

export interface GroupCallState {
  add: GroupAddState;
  /** The group call, once the call is one. */
  snapshot: GroupCallSnapshot | null;
  /** No snapshot for a while: what is shown may be out of date. */
  stale: boolean;
  notices: GroupNotice[];
  /** Each participant's voice, for its indicator. */
  streams: Record<string, MediaStream>;
  /** Legs added after the person had cancelled: being ended, never announced, and not shown. */
  dropped: string[];
}

const CLOSED: GroupAddState = { step: 'closed' };
const INITIAL: GroupCallState = { add: CLOSED, snapshot: null, stale: false, notices: [], streams: {}, dropped: [] };

export const useGroupCallStore = create<GroupCallState>(() => ({ ...INITIAL }));

interface Call {
  callId: string;
  /** This computer's leg while it still runs on the window's own call; null once it is gone. */
  adoptedId: string | null;
  media: Map<string, GroupLegMedia>;
  statuses: Map<string, GroupParticipantStatus>;
  /** Participants who have been connected: only they can "leave". */
  joined: Set<string>;
  /** Main's notices already shown. */
  said: Set<string>;
  staleTimer: ReturnType<typeof setTimeout> | null;
  drain: { legId: string; stream: MediaStream; watch: PlaybackDrainWatch; heard: string } | null;
  /** Voices heard arriving from a leg that wasn't played (#5640), counted for diagnostics only. */
  stray: StrayAudioCounter;
  off: () => void;
}

let call: Call | null = null;
/** Bumped whenever an add is abandoned, so a late answer is dropped. */
let attempt = 0;
/** The attempt whose confirmation finish() left with main: it was still being set up, and nothing cancelled it. */
let stranded = 0;
let noticeId = 0;
const noticeTimers = new Set<ReturnType<typeof setTimeout>>();

const bridge = () => window.clubhouse.voiceGroup;
const set = useGroupCallStore.setState;
const get = useGroupCallStore.getState;

function say(text: string): void {
  const id = ++noticeId;
  set((s) => ({ notices: [...s.notices, { id, text }] }));
  const timer = setTimeout(() => {
    noticeTimers.delete(timer);
    set((s) => ({ notices: s.notices.filter((n) => n.id !== id) }));
  }, GROUP_NOTICE_MS);
  noticeTimers.add(timer);
}

async function openAdd(error: string | null = null): Promise<void> {
  const mine = ++attempt;
  set({ add: { step: 'list', hosts: null, error } });
  try {
    const hosts = await bridge().hosts();
    if (mine !== attempt) return;
    // Who is on the call already is never offered again.
    const here = new Set(get().snapshot?.participants.filter(present).map((p) => p.hostId) ?? [GROUP_LOCAL_HOST_ID]);
    set({
      add: {
        step: 'list',
        error,
        hosts: {
          eligible: hosts.eligible.filter((c) => !here.has(c.hostId)),
          unavailable: hosts.unavailable.filter((h) => !here.has(h.hostId) && h.reason !== 'already_in_call'),
        },
      },
    });
  } catch {
    // telemetry-exempt: the person is told in the panel.
    if (mine === attempt) set({ add: { step: 'list', hosts: { eligible: [], unavailable: [] }, error: CANDIDATES_FAILED } });
  }
}

/** Still part of the call (connected, connecting or inside the grace after a drop). */
export function present(p: GroupParticipantView): boolean {
  return p.status !== 'ended' && p.status !== 'left';
}

async function pick(hostId: string): Promise<void> {
  const mine = ++attempt;
  const result = await answer(() => bridge().prepareAdd(hostId));
  if (mine !== attempt) {
    // Backed out meanwhile. A newer pick keeps its own confirmation in main.
    if (result.ok && get().add.step === 'closed') cancelPrepared();
    return;
  }
  if (result.ok === false) { void openAdd(refusalWords(result.code, result.message)); return; }
  set({ add: { step: 'confirm', consent: result.value, hostId, busy: false } });
}

/** A call into main that never rejects: a thrown one is a plain failure. */
async function answer<T>(run: () => Promise<GroupCallResult<T>>): Promise<GroupCallResult<T>> {
  try {
    return await run();
  } catch {
    // telemetry-exempt: answered to the person as the fixed 'failed' words.
    return { ok: false, code: 'failed', message: '' };
  }
}

function cancelPrepared(): void {
  void Promise.resolve(bridge().cancelPrepared()).catch((): void => undefined);
}

function cancelAdd(): void {
  const add = get().add;
  if (add.step === 'closed') return;
  // Main has the add and it can't be taken back (contract §9h): wait for the answer, then end only the new one.
  // The call ending is different: it ends whatever main makes.
  if (add.step === 'confirm' && add.sent && localCallOn(useVoiceCallStore.getState())) {
    set({ add: { ...add, cancelling: true } });
    return;
  }
  attempt++;
  if (add.step === 'confirm') cancelPrepared();
  set({ add: CLOSED });
}

/** The person confirmed: only now is a microphone opened for the new participant. */
async function confirmAdd(): Promise<void> {
  const add = get().add;
  const own = hostedVoiceCall();
  if (add.step !== 'confirm' || add.busy || !own || (!call && !own.liveSessionId)) return;
  const mine = ++attempt;
  const { consent, hostId } = add;
  const name = consent.participants.find((p) => p.hostId === hostId)?.label ?? 'They';
  set({ add: { ...add, busy: true } });

  /** Stopped waiting: the call ended, or the person backed out before anything was sent. */
  const abandoned = () => mine !== attempt;
  /**
   * Have main forget this confirmation. An abandoned add does so only if nothing has yet, and nothing
   * has happened since: cancelAdd cancels as it abandons, and a later cancel would wipe a newer one.
   */
  const dropPrepared = () => { if (!abandoned() || (stranded === mine && attempt === mine + 1)) cancelPrepared(); };
  let media: GroupLegMedia | null = null;
  let latest: GroupCallSnapshot | null = null;
  let offEarly: (() => void) | null = null;
  const giveUp = (error: string | null) => {
    offEarly?.();
    media?.close();
    own.notJoiningGroup();
    if (!abandoned() && error !== null) void openAdd(error);
  };

  const prep = await answer(() => bridge().prepareMedia(hostId));
  if (abandoned()) { dropPrepared(); return; }
  if (prep.ok === false) { dropPrepared(); giveUp(refusalWords(prep.code, prep.message)); return; }
  let legId: string | null = null;
  try {
    media = await openGroupLegMedia(prep.value, {
      onStream: () => { if (legId) streamArrived(legId); },
      onLost: () => { if (legId) lost(legId); },
    });
  } catch (err) {
    // telemetry-exempt: nothing was sent; the person is told in the panel.
    dropPrepared();
    giveUp(ADD_SETUP_FAILED[err instanceof GroupLegSetupError ? err.failure : 'connection']);
    return;
  }
  if (abandoned()) { media.close(); dropPrepared(); return; }

  const starting = call === null;
  if (starting) {
    own.joiningGroup();
    // Snapshots can arrive before the answer: keep the latest to apply once the legs are known.
    offEarly = bridge().onSnapshot((snapshot) => { latest = snapshot; });
  }
  const offer = media.offer;
  set({ add: { ...add, busy: true, sent: true } });
  // The relay token goes back only with a confirmation that showed its line (GroupCallConfirm): that is the consent.
  const relayToken = consent.relay?.token;
  const started = await answer(() => (relayToken === undefined ? bridge().add(consent.id, offer) : bridge().add(consent.id, offer, relayToken)));
  if (abandoned() || (starting && !own.liveSessionId)) {
    offEarly?.();
    media.close();
    own.notJoiningGroup();
    // Hung up while joining: end what main may have made.
    if (started.ok) void Promise.resolve(bridge().endAll()).catch((): void => undefined);
    return;
  }
  const now = get().add;
  const cancelled = now.step === 'confirm' && !!now.cancelling;
  if (started.ok === false) {
    if (starting && started.code === 'not_active') {
      // That 1:1 call is gone. Main may already have taken it over, and then no ended event comes: end it here.
      offEarly?.();
      media.close();
      set({ add: CLOSED });
      own.notJoiningGroup(); // An end that did arrive keeps its own words.
      if (own.liveSessionId) own.stop(ADD_CALL_LOST);
      return;
    }
    giveUp(cancelled ? null : refusalWords(started.code, started.message));
    if (cancelled) set({ add: CLOSED });
    return;
  }

  const leg = started.value.legs.find((l) => l.hostId === hostId);
  if (starting) {
    offEarly?.();
    const adopted = started.value.legs.find((l) => l.adopted);
    if (!adopted) {
      // Which session is this window's call is unknown: nothing may keep the microphone. End it all.
      media.close();
      void Promise.resolve(bridge().endAll()).catch((): void => undefined);
      own.notJoiningGroup();
      set({ add: CLOSED });
      own.stop(ADD_UNSAFE_ENDED);
      return;
    }
    enter(started.value.callId, adopted.id);
  }
  if (!call) { media.close(); return; }
  set({ add: CLOSED });
  if (cancelled) {
    // The call stays a group; only the one the person backed out of goes.
    media.close();
    if (leg) {
      set((s) => ({ dropped: [...s.dropped, leg.id] }));
      if (!leg.failed) void endDropped(leg.id, name);
    }
  } else if (!leg || leg.failed || !leg.answerSdp) {
    media.close();
    say(couldNotJoinWords(name));
    if (leg) call.statuses.set(leg.id, 'ended');
  } else {
    legId = leg.id;
    call.media.set(leg.id, media);
    try {
      await media.answer(leg.answerSdp);
    } catch {
      // telemetry-exempt: main is told the leg's connection failed, and it leaves the call.
      media.close();
      lost(leg.id);
    }
  }
  const snapshot = latest ?? await Promise.resolve(bridge().getSnapshot()).catch((): null => null);
  // A newer one may have been applied while this was read.
  if (snapshot) apply(snapshot);
  route();
}

/**
 * End a leg the person backed out of: asked twice, then reported as a lost
 * connection, which ends it too. If main takes neither, it is shown again so
 * it can be removed by hand.
 */
async function endDropped(legId: string, name: string): Promise<void> {
  const c = call;
  for (const run of [() => bridge().endLeg(legId), () => bridge().endLeg(legId), () => bridge().legMediaLost(legId)]) {
    if (call !== c) return;
    if ((await answer(run)).ok) return;
  }
  const still = get().snapshot?.participants.find((p) => p.id === legId && present(p));
  if (call !== c || !c || !still) return;
  // Shown again as it is now: what it was while hidden is not news, so no "joined" follows the "still on" below.
  c.statuses.set(legId, still.status);
  if (connected(still.status)) c.joined.add(legId);
  set((s) => ({ dropped: s.dropped.filter((id) => id !== legId) }));
  say(stillOnWords(name));
}

/** This window saw a leg's connection fail. */
function lost(legId: string): void {
  if (call) void Promise.resolve(bridge().legMediaLost(legId)).catch((): void => undefined);
}

/** The call is a group call now. */
function enter(callId: string, adoptedId: string): void {
  const current: Call = {
    callId, adoptedId, media: new Map(), statuses: new Map(), joined: new Set(), said: new Set(), staleTimer: null, drain: null, stray: createStrayAudioCounter(), off: () => undefined,
  };
  // This computer's Dispatcher was on the call already: it doesn't "join".
  current.statuses.set(adoptedId, 'listening');
  current.joined.add(adoptedId);
  call = current;
  voiceCall.enterGroup({
    hangUp: () => finish(null, true),
    setMuted: () => route(),
    stop: (message) => finish(message, true),
    dispose: () => finish(null, true),
  });
  hostedVoiceCall()?.joinedGroup(() => lost(adoptedId));
  current.off = bridge().onSnapshot(apply);
  heardFrom(current);
}

/** A snapshot arrived: it is stale again only after another quiet spell. */
function heardFrom(c: Call): void {
  if (c.staleTimer !== null) clearTimeout(c.staleTimer);
  c.staleTimer = setTimeout(() => { if (call === c) set({ stale: true }); }, GROUP_CALL_SNAPSHOT_STALE_MS);
  if (get().stale) set({ stale: false });
}

const connected = (status: GroupParticipantStatus) => status === 'listening' || status === 'waiting' || status === 'speaking' || status === 'muted';

/** Main's latest picture of the call. */
function apply(snapshot: GroupCallSnapshot): void {
  const c = call;
  if (!c || snapshot.callId !== c.callId) return;
  if (snapshot.state === 'ended') {
    finish(GROUP_ENDED_WORDS[snapshot.endReason ?? 'stopped'], false);
    return;
  }
  // An older one never replaces a newer one.
  if (snapshot.seq < (get().snapshot?.seq ?? 0)) return;
  heardFrom(c);
  for (const p of snapshot.participants) note(c, p);
  // Main's own notices, for what the statuses didn't already say.
  for (const n of snapshot.notices) {
    if (c.said.has(n.id)) continue;
    c.said.add(n.id);
    // Hand-off notices (#5640) are for the phone's chip today; the desktop shows who speaks from the statuses.
    if (n.kind === 'handoff') continue;
    if (!get().dropped.includes(n.participantId) && !snapshot.participants.some((p) => p.id === n.participantId)) say(n.kind === 'joined' ? joinedWords(n.label) : leftWords(n.label));
  }
  set({ snapshot });
  route();
}

/** What changed for one participant: say so, and let a departed one's media go. */
function note(c: Call, p: GroupParticipantView): void {
  if (get().dropped.includes(p.id)) return;
  const was = c.statuses.get(p.id);
  c.statuses.set(p.id, p.status);
  if (connected(p.status)) {
    if (!c.joined.has(p.id)) say(joinedWords(p.label));
    c.joined.add(p.id);
    return;
  }
  if (p.status === 'connecting') return;
  release(c, p.id);
  if (p.status === 'paused' || was === 'ended' || was === 'left') return;
  if (!c.joined.delete(p.id)) say(couldNotJoinWords(p.label));
  else say(was === 'paused' ? lostWords(p.label) : leftWords(p.label));
}

/** Let one leg's media go. */
function release(c: Call, legId: string): void {
  if (c.adoptedId === legId) {
    c.adoptedId = null;
    hostedVoiceCall()?.leaveGroup();
  }
  c.media.get(legId)?.close();
  c.media.delete(legId);
}

function streamOf(c: Call, legId: string): MediaStream | null {
  if (c.adoptedId === legId) return hostedVoiceCall()?.getState().remote ?? null;
  return c.media.get(legId)?.stream() ?? null;
}

function streamArrived(legId: string): void {
  if (call?.media.has(legId)) route();
}

/** Send the microphone and play voices as the floor says, and report a voice that finished playing. */
function route(): void {
  const c = call;
  const snapshot = get().snapshot;
  if (!c || !snapshot) return;
  const routes = groupMediaRoutes(snapshot, useVoiceCallStore.getState().call.muted);
  const streams: Record<string, MediaStream> = {};
  for (const p of snapshot.participants) {
    const r = routes[p.id];
    if (c.adoptedId === p.id) hostedVoiceCall()?.setGroupRoute(r.sendMic, r.play);
    else c.media.get(p.id)?.setRoute(r);
    const stream = streamOf(c, p.id);
    if (stream) streams[p.id] = stream;
    c.stray.update(p.id, stream, r.play);
  }
  for (const legId of c.media.keys()) if (!routes[legId]) c.stray.remove(legId);
  // A leg held here that the snapshot doesn't list is sent nothing and not heard.
  const silent = { sendMic: false, play: false };
  for (const [legId, media] of c.media) if (!routes[legId]) media.setRoute(silent);
  if (c.adoptedId && !routes[c.adoptedId]) hostedVoiceCall()?.setGroupRoute(false, false);
  const before = get().streams;
  if (Object.keys(streams).length !== Object.keys(before).length || Object.entries(streams).some(([id, s]) => before[id] !== s)) {
    set({ streams });
  }
  watchDrain(c, snapshot);
}

function watchDrain(c: Call, snapshot: GroupCallSnapshot): void {
  const legId = snapshot.audibleId;
  const stream = legId ? streamOf(c, legId) : null;
  const heard = snapshot.transcript.filter((line) => line.participantId === legId).map((line) => line.text).join('\n');
  if (c.drain && c.drain.legId === legId && c.drain.stream === stream) {
    if (heard !== c.drain.heard) c.drain.watch.noteOutputActivity();
    c.drain.heard = heard;
    return;
  }
  c.drain?.watch.stop();
  c.drain = null;
  if (!legId || !stream) return;
  const watch = watchPlaybackDrain(stream, () => {
    void Promise.resolve(bridge().playbackDrained(legId)).catch((): void => undefined);
  });
  c.drain = { legId, stream, watch, heard };
}

/** The group call is over: every leg's media goes, and the window's call ends. */
function finish(message: string | null, tellMain: boolean): void {
  const c = call;
  if (!c) return;
  call = null;
  const add = get().add;
  stranded = add.step === 'confirm' && add.busy && !add.sent ? attempt : 0;
  attempt++;
  stopWatching(c);
  // Diagnostics only: how often a voice arrived that the floor hadn't given the turn (never played). A count, nothing else.
  rendererLog('voice:group', 'info', 'group call ended: stray audio', { meta: { drops: c.stray.drops() } });
  if (tellMain) void Promise.resolve(bridge().endAll()).catch((): void => undefined);
  for (const media of c.media.values()) media.close();
  // Whatever the legs said, the window's own call lets its microphone go (nothing to do if it already has).
  hostedVoiceCall()?.leaveGroup();
  set({ ...INITIAL });
  voiceCall.groupEnded(message);
}

/** A control main can refuse: say why. */
async function control(run: () => Promise<GroupCallResult<unknown>>): Promise<void> {
  const result = await answer(run);
  if (result.ok === false && call) say(refusalWords(result.code, result.message));
}

function stopWatching(c: Call): void {
  c.off();
  c.drain?.watch.stop();
  c.stray.stop();
  if (c.staleTimer !== null) clearTimeout(c.staleTimer);
  for (const timer of noticeTimers) clearTimeout(timer);
  noticeTimers.clear();
}

export const groupCall = {
  /** The Add control: opens the list, and pressed again closes it, as Cancel does. */
  toggleAdd: () => (get().add.step === 'closed' ? openAdd() : Promise.resolve(cancelAdd())),
  pick,
  confirmAdd,
  cancelAdd,
  talkTo: (legId: string) => control(() => bridge().pick(legId)),
  /** "Keep asking" (#5640 Q7): that participant answers every exchange until a new pick or auto. */
  keepAsking: (legId: string) => control(() => bridge().pick(legId, true)),
  /** Back to auto: who answers follows names and topics again. */
  auto: () => control(() => bridge().auto()),
  mute: (legId: string, muted: boolean) => control(() => bridge().mute(legId, muted)),
  remove: (legId: string) => control(() => bridge().endLeg(legId)),
  interrupt: () => control(() => bridge().interrupt()),
};

// The call ended while the list or the confirmation was up: neither outlives it.
useVoiceCallStore.subscribe((s) => { if (!localCallOn(s) && get().add.step !== 'closed') cancelAdd(); });

/** Tests only: forget the window's group call. */
export function resetGroupCallStoreForTests(): void {
  const c = call;
  call = null;
  attempt++;
  if (c) stopWatching(c);
  set({ ...INITIAL });
}
