/**
 * The window's one voice call with the Dispatcher, owned above the routed
 * views (#5158). The app shell mounts VoiceCallHost, which attaches the call
 * here for the window's lifetime; the Dispatcher view, the composer's call
 * button and the call pill only read this store and call its actions.
 * Opening another view never ends a call: only Hang up, main's notice that the
 * session ended, a failed connection, the Dispatcher stopping, voice being turned off, or the window
 * going away does.
 */
import { create } from 'zustand';
import type { VoiceDisclosureBinding, VoiceDisclosurePrompt } from '../../../../shared/voice';
import { VoiceCall, type VoiceCallDeps, type VoiceCallState } from './voice-call';
import type { VoiceDisclosureStore } from './VoiceDisclosure';
import { playReadyChime, readyChimeEnabled, setReadyChimeEnabled } from './ready-chime';

/** A live call counts as ready after this long even if the voice has said nothing (a quiet greeting, a backend without one). */
export const READY_FALLBACK_MS = 6_000;

/**
 * Whether the call screen shows: from the start of a call until the person
 * hides it, hangs up, or closes it after the call ended some other way.
 */
export type CallScreen = 'closed' | 'shown' | 'hidden' | 'ended';

export const IDLE_CALL: VoiceCallState = { phase: 'idle', micLive: false, muted: false, error: null, mode: 'active', remote: null, heard: [] };

export interface VoiceCallShellState {
  call: VoiceCallState;
  screen: CallScreen;
  /** This call's transcript starts here (ms); 0 before any call. */
  since: number;
  /** When the call connected, for its timer; null until it does. */
  connectedAt: number | null;
  /** When it ended, so the timer stops there; null while it goes on. */
  endedAt: number | null;
  /** The disclosure is open, before the first call. */
  asking: boolean;
  /** The provider-aware v3 disclosure prompt currently shown in the modal. */
  disclosurePrompt: VoiceDisclosurePrompt | null;
  disclosureError: string | null;
  /** The voice flag as saved, as the host reads it; null until read. */
  flag: boolean | null;
  /** A host owns a call in this window (the main window's app shell). */
  hosted: boolean;
  /** Call screen slots showing in this window: the Dispatcher view's. */
  views: number;
  /** Move focus to the pill when it next shows (after Show chat). */
  focusPill: boolean;
  /** The call is connected and the voice has spoken (or the fallback passed): the person can talk. False while "getting ready". */
  ready: boolean;
  /** Play the ready chime (remembered on this computer). */
  chime: boolean;
  /** This call became a group call (#5189): it is on until the group call ends, whatever one leg does. */
  grouped: boolean;
}

const INITIAL: VoiceCallShellState = {
  call: IDLE_CALL, screen: 'closed', since: 0, connectedAt: null, endedAt: null,
  asking: false, disclosurePrompt: null, disclosureError: null, flag: null, hosted: false, views: 0, focusPill: false, ready: false, chime: true, grouped: false,
};

export const useVoiceCallStore = create<VoiceCallShellState>(() => ({ ...INITIAL }));

const TURNED_OFF = 'Voice ended because it or the Dispatcher was turned off.';
const DISPATCHER_STOPPED = 'Voice ended because the Dispatcher stopped.';

interface Owner {
  call: VoiceCall;
  disclosure: VoiceDisclosureStore;
  off: () => void;
}

let owner: Owner | null = null;
let readyTimer: ReturnType<typeof setTimeout> | null = null;

function clearReadyTimer(): void {
  if (readyTimer !== null) clearTimeout(readyTimer);
  readyTimer = null;
}

/** The call is ready: said once per call, with the chime when it is on and the call isn't muted. */
function markReady(): void {
  clearReadyTimer();
  const s = useVoiceCallStore.getState();
  if (s.ready || s.call.phase !== 'live') return;
  useVoiceCallStore.setState({ ready: true });
  if (s.chime && !s.call.muted) playReadyChime();
}
/** The person ended this call: no "ended" screen afterwards. */
let hungUp = false;

/** What a group call does when the window's call controls are pressed (group/groupCallStore.ts). */
export interface GroupCallHooks {
  hangUp(): void;
  setMuted(muted: boolean): void;
  /** End the call for everyone and say why: the Dispatcher stopped, or voice was turned off. */
  stop(message: string): void;
  /** The window's call is going away (the shell unmounting). */
  dispose(): void;
}
let group: GroupCallHooks | null = null;

/** Whether the window's call is on: its own session, or the group call it became. */
export function localCallOn(s: VoiceCallShellState): boolean {
  return s.call.phase !== 'idle' || s.grouped;
}
/** Optional external guard (e.g. an active remote voice call) enforcing one live call at a time. */
let otherCallActive: () => boolean = () => false;

/** Register a check for another call owner (such as remote voice) so only one call runs at once. */
export function setOtherVoiceCallActiveCheck(check: () => boolean): void {
  otherCallActive = check;
}

/**
 * The host's call: one per window. Returns the detach, which ends a call in
 * progress (the window or the shell is going away).
 */
export function attachVoiceCall(deps: VoiceCallDeps, disclosure: VoiceDisclosureStore, now: () => number = Date.now): () => void {
  if (owner) detach(owner);
  const call = new VoiceCall(deps);
  let previous = call.getState().phase;
  const off = call.subscribe(() => {
    const state = call.getState();
    const was = previous;
    previous = state.phase;
    // In a group call the person's mute is the group's: it holds when this leg's media is gone.
    const grouped = useVoiceCallStore.getState().grouped;
    const patch: Partial<VoiceCallShellState> = { call: grouped ? { ...state, muted: useVoiceCallStore.getState().call.muted } : state };
    if (was === 'idle' && state.phase !== 'idle') {
      hungUp = false;
      // Transcript lines from this call on; a little slack for main's clock and the start itself.
      Object.assign(patch, { since: now() - 1_000, connectedAt: null, endedAt: null, screen: 'shown' });
    }
    if (state.phase === 'live' && was !== 'live') {
      patch.connectedAt = now();
      patch.ready = false;
      clearReadyTimer();
      readyTimer = setTimeout(markReady, READY_FALLBACK_MS);
    }
    // One leg of a group call going away doesn't end the call.
    if (was !== 'idle' && state.phase === 'idle' && !grouped) {
      clearReadyTimer();
      patch.ready = false;
      patch.endedAt = now();
      // Ended by the person: the screen goes. Ended any other way while it showed: it says so until closed.
      const screen = useVoiceCallStore.getState().screen;
      patch.screen = !hungUp && screen !== 'closed' ? 'ended' : 'closed';
    }
    useVoiceCallStore.setState(patch);
    // The voice's first words mean it is up and listening.
    if (state.phase === 'live' && state.heard.some((turn) => turn.speaker === 'voice')) markReady();
  });
  const mine: Owner = { call, disclosure, off };
  owner = mine;
  useVoiceCallStore.setState({ hosted: true, call: call.getState(), chime: readyChimeEnabled() });
  return () => { if (owner === mine) detach(mine); };
}

function detach(o: Owner): void {
  hungUp = true;
  group?.dispose();
  group = null;
  o.call.dispose();
  o.off();
  owner = null;
  hungUp = false;
  clearReadyTimer();
  const { flag, views, chime } = useVoiceCallStore.getState();
  useVoiceCallStore.setState({ ...INITIAL, flag, views, chime });
}

const current = (o: Owner | null): o is Owner => !!o && owner === o;

/** The window's own call, for a group call to take its session and media. Null without a host. */
export function hostedVoiceCall(): VoiceCall | null {
  return owner?.call ?? null;
}

/** Actions for the button, the call screen and the pill. Each does nothing without a host. */
export const voiceCall = {
  /** Start a call: the disclosure first if it hasn't been accepted, then the microphone. */
  begin(): void {
    const o = owner;
    if (!o || localCallOn(useVoiceCallStore.getState()) || otherCallActive()) return;
    useVoiceCallStore.setState({ disclosureError: null });
    if (typeof o.disclosure.getPrompt === 'function') {
      Promise.resolve()
        .then(() => o.disclosure.getPrompt!())
        .then((prompt) => {
          if (!current(o)) return;
          if (prompt.needsConfig || !prompt.intendedHost) {
            useVoiceCallStore.setState({
              asking: false,
              disclosurePrompt: null,
              disclosureError: 'Set your Azure resource endpoint in Dispatcher settings > Voice before starting voice.',
            });
            return;
          }
          if (prompt.accepted) void o.call.start();
          else useVoiceCallStore.setState({ asking: true, disclosurePrompt: prompt });
        })
        .catch(() => {
          if (!current(o)) return;
          // Never fall back to showing a default provider's notice when the prompt could not load.
          useVoiceCallStore.setState({
            asking: false,
            disclosurePrompt: null,
            disclosureError: "Voice couldn't load the disclosure for this provider. Try again.",
          });
        });
      return;
    }
    Promise.resolve()
      .then(() => o.disclosure.isAccepted())
      .catch(() => false)
      .then((accepted) => {
        if (!current(o)) return;
        if (accepted) void o.call.start();
        else useVoiceCallStore.setState({ asking: true, disclosurePrompt: null });
      });
  },
  accept(): void {
    const o = owner;
    const shown = useVoiceCallStore.getState().disclosurePrompt;
    useVoiceCallStore.setState({ asking: false, disclosurePrompt: null });
    if (!o) return;
    const binding: VoiceDisclosureBinding | undefined = shown
      ? {
        provider: shown.provider,
        version: shown.version,
        noticeHash: shown.noticeHash,
        intendedHost: shown.intendedHost,
        session: shown.session,
      }
      : undefined;
    Promise.resolve()
      .then(() => (binding ? o.disclosure.accept(binding) : o.disclosure.accept()))
      .then(
        () => { if (current(o)) void o.call.start(); },
        () => { if (current(o)) useVoiceCallStore.setState({ disclosureError: "Voice couldn't save your answer. Try again." }); },
      );
  },
  cancelDisclosure(): void {
    useVoiceCallStore.setState({ asking: false, disclosurePrompt: null });
  },
  /** The person's Hang up (or Cancel while connecting). */
  hangUp(): void {
    if (!owner) return;
    hungUp = true;
    if (group) { group.hangUp(); return; }
    owner.call.stop();
  },
  setMuted(muted: boolean): void {
    owner?.call.setMuted(muted);
    if (!group) return;
    useVoiceCallStore.setState((s) => ({ call: { ...s.call, muted } }));
    group.setMuted(muted);
  },
  /** The call became a group call: the call controls act on it from now on. */
  enterGroup(hooks: GroupCallHooks): void {
    if (!owner) return;
    group = hooks;
    clearReadyTimer();
    useVoiceCallStore.setState({ grouped: true, ready: true });
  },
  /** The group call ended: as any call ends. `message` says why when the person didn't hang up. */
  groupEnded(message: string | null, now: number = Date.now()): void {
    if (!group) return;
    group = null;
    const s = useVoiceCallStore.getState();
    const screen = !hungUp && s.screen !== 'closed' ? 'ended' : 'closed';
    hungUp = false;
    useVoiceCallStore.setState({ grouped: false, ready: false, endedAt: now, screen, call: { ...IDLE_CALL, error: message } });
  },
  /** Voice was turned off while a call was on: end it and say so. */
  turnedOff(): void {
    if (!owner) return;
    // Main ends a group call too; whichever gets there first, the other finds nothing to end.
    if (group) { group.stop(TURNED_OFF); return; }
    if (owner.call.getState().phase === 'idle') return;
    owner.call.stop(TURNED_OFF);
  },
  /** The Dispatcher chat stopped outside a settings save: end the call and say why. */
  dispatcherStopped(): void {
    if (!owner) return;
    if (group) { group.stop(DISPATCHER_STOPPED); return; }
    if (owner.call.getState().phase === 'idle') return;
    owner.call.stop(DISPATCHER_STOPPED);
  },
  /** Back to the chat; the call goes on, in the pill. */
  hide(): void {
    useVoiceCallStore.setState((s) => (s.screen === 'shown' ? { screen: 'hidden', focusPill: true } : {}));
  },
  /** The full call screen again. */
  show(): void {
    useVoiceCallStore.setState((s) => (localCallOn(s) ? { screen: 'shown', focusPill: false } : {}));
  },
  /** After a call ended some other way: dismiss what says so. */
  close(): void {
    useVoiceCallStore.setState((s) => (s.screen === 'ended' ? { screen: 'closed' } : {}));
  },
  pillFocused(): void {
    useVoiceCallStore.setState({ focusPill: false });
  },
  /** A call screen slot mounted in this window; returns its unmount. */
  attachView(): () => void {
    useVoiceCallStore.setState((s) => ({ views: s.views + 1 }));
    return () => useVoiceCallStore.setState((s) => ({ views: Math.max(0, s.views - 1) }));
  },
  /** The ready chime on or off, remembered. */
  setChime(chime: boolean): void {
    setReadyChimeEnabled(chime);
    useVoiceCallStore.setState({ chime });
  },
  setFlag(flag: boolean | null): void {
    useVoiceCallStore.setState({ flag });
  },
};

/** Whether this window can start a voice call: voice on, and a host owns calls here. */
export function useVoiceAvailable(): boolean {
  return useVoiceCallStore((s) => s.hosted && s.flag === true);
}

/** The call screen shows over a Dispatcher view in this window. */
export function callScreenShowing(s: VoiceCallShellState): boolean {
  return s.views > 0 && (s.screen === 'shown' || s.screen === 'ended');
}

/** Tests only: forget the window's call. */
export function resetVoiceCallStoreForTests(): void {
  if (owner) detach(owner);
  group = null;
  clearReadyTimer();
  useVoiceCallStore.setState({ ...INITIAL });
}
