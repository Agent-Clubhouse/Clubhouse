/**
 * The window's one remote voice call with another paired computer's Dispatcher,
 * owned above the routed views (#5259) — matching local `voiceCallStore`.
 *
 * The app shell mounts RemoteVoiceCallHost, which attaches the host here for
 * the window's lifetime; views only observe this store and call its actions.
 * Navigating away from a remote Dispatcher or follower view unmounts only the
 * view slot, never the call: the floating pill stays up with Return and End.
 * Only Hang up, the host ending/revoking the session, unpairing the host,
 * turning voice off, or the window going away ends the call.
 */
import { create } from 'zustand';
import type { Agent } from '../../../../shared/types';
import type { RemoteVoicePeer } from '../../../../shared/voice-remote';
import { localCallOn, setOtherVoiceCallActiveCheck, useVoiceCallStore, type CallScreen } from '../voice/voiceCallStore';
import { IDLE_REMOTE_CALL, RemoteVoiceCall, type RemoteVoiceCallDeps, type RemoteVoiceCallState, type RemoteVoicePhase } from './remote-voice-call';

export interface RemoteCallTarget {
  /** Host fingerprint (normalized lowercase). */
  machine: string;
  peer: RemoteVoicePeer;
  agent: Agent | null;
}

export interface RemoteVoiceCallShellState {
  call: RemoteVoiceCallState;
  machine: string | null;
  peer: RemoteVoicePeer | null;
  agent: Agent | null;
  screen: CallScreen;
  connectedAt: number | null;
  endedAt: number | null;
  /** The disclosure is open before starting a remote call. */
  asking: RemoteCallTarget | null;
  disclosureError: string | null;
  flag: boolean | null;
  /** A host owns remote calls in this window (the main window's app shell). */
  hosted: boolean;
  /** Mounted view slots per normalized lowercase machine id. */
  views: Record<string, number>;
  /** Move focus to the pill when it next shows (after Show chat). */
  focusPill: boolean;
}

const INITIAL: RemoteVoiceCallShellState = {
  call: IDLE_REMOTE_CALL,
  machine: null,
  peer: null,
  agent: null,
  screen: 'closed',
  connectedAt: null,
  endedAt: null,
  asking: null,
  disclosureError: null,
  flag: null,
  hosted: false,
  views: {},
  focusPill: false,
};

export const useRemoteVoiceCallStore = create<RemoteVoiceCallShellState>(() => ({ ...INITIAL }));

setOtherVoiceCallActiveCheck(() => useRemoteVoiceCallStore.getState().call.phase !== 'idle');

interface ActiveCall {
  call: RemoteVoiceCall;
  machine: string;
  off: () => void;
}

/** The host's call pieces, one set per call. Null without a host. */
let hostDeps: (() => RemoteVoiceCallDeps) | null = null;
let active: ActiveCall | null = null;
let pendingBegin: RemoteCallTarget | null = null;
let hungUp = false;

function disposeActive(): void {
  if (!active) return;
  const cur = active;
  active = null;
  hungUp = true;
  cur.call.dispose();
  cur.off();
  hungUp = false;
}

function startActive(target: RemoteCallTarget): void {
  if (!hostDeps) return;
  if (localCallOn(useVoiceCallStore.getState())) return;
  if (useRemoteVoiceCallStore.getState().call.phase !== 'idle') return;

  disposeActive();
  const { machine, peer } = target;
  const call = new RemoteVoiceCall(machine, () => peer, hostDeps());
  let previous: RemoteVoicePhase = call.getState().phase;

  const off = call.subscribe(() => {
    const state = call.getState();
    const was = previous;
    previous = state.phase;
    const prevStore = useRemoteVoiceCallStore.getState();
    const patch: Partial<RemoteVoiceCallShellState> = { call: state };

    if (was === 'idle' && state.phase !== 'idle') {
      hungUp = false;
      Object.assign(patch, {
        ...target,
        connectedAt: null,
        endedAt: null,
        screen: 'shown',
        disclosureError: null,
      });
    }
    if (state.phase === 'live' && was !== 'live') {
      patch.connectedAt = Date.now();
    }
    if (state.attention && state.attention !== prevStore.call.attention && prevStore.screen === 'hidden') {
      patch.screen = 'shown';
    }
    if (state.code === 'disclosure' || state.code === 'disclosure_required') {
      patch.asking = target;
    }
    if (was !== 'idle' && state.phase === 'idle') {
      patch.endedAt = Date.now();
      patch.screen = !hungUp && prevStore.screen !== 'closed' ? 'ended' : 'closed';
      if (active?.call === call) {
        active.off();
        active = null;
      }
    }
    useRemoteVoiceCallStore.setState(patch);
  });

  active = { call, machine, off };
  void call.start();
}

/**
 * Attach the app-level remote voice host (one per window).
 * Returns detach, which ends any live remote call (telling the host and stopping the mic).
 */
export function attachRemoteVoiceHost(depsFactory: () => RemoteVoiceCallDeps): () => void {
  disposeActive();
  hostDeps = depsFactory;
  useRemoteVoiceCallStore.setState({ hosted: true });
  return () => {
    if (hostDeps !== depsFactory) return;
    disposeActive();
    pendingBegin = null;
    hostDeps = null;
    const { flag, views } = useRemoteVoiceCallStore.getState();
    useRemoteVoiceCallStore.setState({ ...INITIAL, flag, views });
  };
}

export const remoteVoiceCall = {
  /**
   * Start a remote call: disclosure first if unaccepted, then mic + WebRTC offer.
   * A paired call always checks and records the GPT-Live consent, whatever provider is selected here.
   */
  begin(to: RemoteCallTarget): void {
    const host = hostDeps;
    if (!host) return;
    // Enforce one live call at a time across local and remote calls.
    if (localCallOn(useVoiceCallStore.getState())) return;
    if (useRemoteVoiceCallStore.getState().call.phase !== 'idle') return;

    const target: RemoteCallTarget = { ...to, machine: to.machine.toLowerCase() };
    pendingBegin = target;
    useRemoteVoiceCallStore.setState({ disclosureError: null });

    Promise.resolve()
      .then(() => window.clubhouse.voice.isDisclosureAccepted('gpt-live'))
      .catch(() => false)
      .then((accepted) => {
        if (hostDeps !== host || pendingBegin !== target) return;
        if (accepted) {
          pendingBegin = null;
          startActive(target);
        } else {
          useRemoteVoiceCallStore.setState({ asking: target });
        }
      });
  },

  accept(): void {
    const host = hostDeps;
    const target = pendingBegin ?? useRemoteVoiceCallStore.getState().asking;
    useRemoteVoiceCallStore.setState({ asking: null });
    if (!host || !target) return;
    Promise.resolve()
      .then(() => window.clubhouse.voice.acceptDisclosure('gpt-live'))
      .then(
        () => {
          if (hostDeps !== host) return;
          pendingBegin = null;
          startActive(target);
        },
        () => {
          if (hostDeps !== host) return;
          useRemoteVoiceCallStore.setState({
            ...target,
            disclosureError: "Voice couldn't save your answer. Try again.",
          });
        },
      );
  },

  cancelDisclosure(): void {
    pendingBegin = null;
    useRemoteVoiceCallStore.setState({ asking: null });
  },

  /** The person's Hang up (or Cancel while starting): tells the host and stops the mic. */
  hangUp(): void {
    if (!active) return;
    hungUp = true;
    active.call.hangUp();
  },

  /** Mute or unmute the live call's microphone. */
  setMuted(muted: boolean): void {
    active?.call.setMuted(muted);
  },

  /** Voice flag turned off while a remote call is active: hang up and stop the mic. */
  turnedOff(): void {
    pendingBegin = null;
    useRemoteVoiceCallStore.setState({ asking: null });
    remoteVoiceCall.hangUp();
  },

  /** Host was unpaired while a remote call is active: hang up and stop the mic. */
  unpaired(machine?: string): void {
    if (machine && active?.machine !== machine.toLowerCase()) return;
    remoteVoiceCall.hangUp();
  },

  hide(): void {
    useRemoteVoiceCallStore.setState((s) => (s.screen === 'shown' ? { screen: 'hidden', focusPill: true } : {}));
  },

  show(): void {
    useRemoteVoiceCallStore.setState((s) => (s.call.phase !== 'idle' ? { screen: 'shown', focusPill: false } : {}));
  },

  close(): void {
    useRemoteVoiceCallStore.setState((s) => (s.screen === 'ended' ? { screen: 'closed' } : {}));
  },

  pillFocused(): void {
    useRemoteVoiceCallStore.setState({ focusPill: false });
  },

  /** Register a view slot for `machine` (unmounting it never ends the call). */
  attachView(machine: string): () => void {
    const key = machine.toLowerCase();
    useRemoteVoiceCallStore.setState((s) => ({
      views: { ...s.views, [key]: (s.views[key] ?? 0) + 1 },
    }));
    return () => {
      useRemoteVoiceCallStore.setState((s) => {
        const next = Math.max(0, (s.views[key] ?? 1) - 1);
        if (next === 0) {
          const rest = { ...s.views };
          delete rest[key];
          return { views: rest };
        }
        return { views: { ...s.views, [key]: next } };
      });
    };
  },

  setFlag(flag: boolean | null): void {
    useRemoteVoiceCallStore.setState({ flag });
  },
};

/** The remote call screen is currently visible in a mounted view for its machine. */
export function remoteCallScreenShowing(s: RemoteVoiceCallShellState): boolean {
  if (!s.machine) return false;
  return (s.views[s.machine] ?? 0) > 0 && (s.screen === 'shown' || s.screen === 'ended');
}

/** The remote call pill shows whenever a remote call is active (or ended with an error) and its full screen isn't up. */
export function remotePillShowing(s: RemoteVoiceCallShellState): boolean {
  return !remoteCallScreenShowing(s) && (s.call.phase !== 'idle' || s.screen === 'ended');
}

/** Tests only: dispose any active remote call and reset the store. */
export function resetRemoteVoiceCallStoreForTests(): void {
  disposeActive();
  pendingBegin = null;
  hostDeps = null;
  useRemoteVoiceCallStore.setState({ ...INITIAL });
}
