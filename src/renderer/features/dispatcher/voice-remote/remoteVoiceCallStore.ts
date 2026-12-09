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
import type { VoiceDisclosureStore } from '../voice/VoiceDisclosure';
import { setOtherVoiceCallActiveCheck, useVoiceCallStore, type CallScreen } from '../voice/voiceCallStore';
import { RemoteVoiceCall, type RemoteVoiceCallDeps, type RemoteVoiceCallState, type RemoteVoicePhase } from './remote-voice-call';

export const IDLE_REMOTE_CALL: RemoteVoiceCallState = {
  phase: 'idle',
  micLive: false,
  muted: false,
  error: null,
  code: null,
  mode: 'active',
  remote: null,
  transcript: [],
  attention: null,
};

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
  /** A host owns remote calls in this window (app shell or standalone fallback). */
  hosted: boolean;
  /** An app-level (non-fallback) host owns remote calls in this window. */
  appHosted: boolean;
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
  appHosted: false,
  views: {},
  focusPill: false,
};

export const useRemoteVoiceCallStore = create<RemoteVoiceCallShellState>(() => ({ ...INITIAL }));

setOtherVoiceCallActiveCheck(() => useRemoteVoiceCallStore.getState().call.phase !== 'idle');

interface HostOwner {
  depsFactory: () => RemoteVoiceCallDeps;
  disclosure: VoiceDisclosureStore;
  now: () => number;
  fallback: boolean;
}

interface ActiveCall {
  call: RemoteVoiceCall;
  machine: string;
  peer: RemoteVoicePeer;
  off: () => void;
}

let hostOwner: HostOwner | null = null;
let active: ActiveCall | null = null;
let pendingBegin: { target: RemoteCallTarget; deps?: () => RemoteVoiceCallDeps; disclosure?: VoiceDisclosureStore } | null = null;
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

function startActive(target: RemoteCallTarget, depsOverride?: () => RemoteVoiceCallDeps): void {
  const h = hostOwner;
  if (!h) return;
  if (useVoiceCallStore.getState().call.phase !== 'idle') return;
  if (useRemoteVoiceCallStore.getState().call.phase !== 'idle') return;

  disposeActive();
  const machine = target.machine.toLowerCase();
  const currentPeer = target.peer;
  const deps = depsOverride ? depsOverride() : h.depsFactory();
  const call = new RemoteVoiceCall(machine, () => currentPeer, deps);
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
        machine,
        peer: currentPeer,
        agent: target.agent,
        connectedAt: null,
        endedAt: null,
        screen: 'shown',
        disclosureError: null,
      });
    }
    if (state.phase === 'live' && was !== 'live') {
      patch.connectedAt = h.now();
    }
    if (state.attention && state.attention !== prevStore.call.attention && prevStore.screen === 'hidden') {
      patch.screen = 'shown';
    }
    if (state.code === 'disclosure' || state.code === 'disclosure_required') {
      patch.asking = { machine, peer: currentPeer, agent: target.agent };
    }
    if (was !== 'idle' && state.phase === 'idle') {
      patch.endedAt = h.now();
      patch.screen = !hungUp && prevStore.screen !== 'closed' ? 'ended' : 'closed';
      if (active?.call === call) {
        active.off();
        active = null;
      }
    }
    useRemoteVoiceCallStore.setState(patch);
  });

  active = { call, machine, peer: currentPeer, off };
  void call.start();
}

/**
 * Attach the app-level remote voice host (one per window).
 * Returns detach, which ends any live remote call (telling the host and stopping the mic).
 */
export function attachRemoteVoiceHost(
  depsFactory: () => RemoteVoiceCallDeps,
  disclosure: VoiceDisclosureStore,
  now: () => number = Date.now,
  opts: { fallback?: boolean } = {},
): () => void {
  const fallback = !!opts.fallback;
  // A standalone fallback host never steals ownership from an already-attached app host.
  if (fallback && hostOwner && !hostOwner.fallback) {
    return () => undefined;
  }
  if (hostOwner) {
    // If an app host replaces a fallback host, keep any active call untouched; otherwise reset.
    if (fallback || !hostOwner.fallback) disposeActive();
    hostOwner = null;
  }
  const mine: HostOwner = { depsFactory, disclosure, now, fallback };
  hostOwner = mine;
  useRemoteVoiceCallStore.setState({ hosted: true, appHosted: !fallback });
  return () => {
    if (hostOwner !== mine) return;
    disposeActive();
    pendingBegin = null;
    hostOwner = null;
    const { flag, views } = useRemoteVoiceCallStore.getState();
    useRemoteVoiceCallStore.setState({ ...INITIAL, flag, views });
  };
}

export interface RemoteBeginOptions {
  machine: string;
  peer: RemoteVoicePeer;
  agent: Agent | null;
  deps?: () => RemoteVoiceCallDeps;
  disclosure?: VoiceDisclosureStore;
}

export const remoteVoiceCall = {
  /** Start a remote call: disclosure first if unaccepted, then mic + WebRTC offer. */
  begin(opts: RemoteBeginOptions): void {
    const h = hostOwner;
    if (!h) return;
    // Enforce one live call at a time across local and remote calls.
    if (useVoiceCallStore.getState().call.phase !== 'idle') return;
    if (useRemoteVoiceCallStore.getState().call.phase !== 'idle') return;

    const target: RemoteCallTarget = {
      machine: opts.machine.toLowerCase(),
      peer: opts.peer,
      agent: opts.agent,
    };
    const store = opts.disclosure ?? h.disclosure;
    pendingBegin = { target, deps: opts.deps, disclosure: store };
    useRemoteVoiceCallStore.setState({ disclosureError: null });

    Promise.resolve()
      .then(() => store.isAccepted())
      .catch(() => false)
      .then((accepted) => {
        if (hostOwner !== h || pendingBegin?.target !== target) return;
        if (accepted) {
          pendingBegin = null;
          startActive(target, opts.deps);
        } else {
          useRemoteVoiceCallStore.setState({ asking: target });
        }
      });
  },

  accept(): void {
    const h = hostOwner;
    const pending = pendingBegin;
    const asking = useRemoteVoiceCallStore.getState().asking;
    useRemoteVoiceCallStore.setState({ asking: null });
    if (!h) return;
    const target = pending?.target ?? asking;
    const store = pending?.disclosure ?? h.disclosure;
    if (!target) return;
    Promise.resolve()
      .then(() => store.accept())
      .then(
        () => {
          if (hostOwner !== h) return;
          pendingBegin = null;
          startActive(target, pending?.deps);
        },
        () => {
          if (hostOwner !== h) return;
          useRemoteVoiceCallStore.setState({
            machine: target.machine,
            peer: target.peer,
            agent: target.agent,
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
    if (!active) return;
    hungUp = true;
    active.call.hangUp();
  },

  /** Host was unpaired while a remote call is active: hang up and stop the mic. */
  unpaired(machine?: string): void {
    if (!active) return;
    if (machine && active.machine !== machine.toLowerCase()) return;
    hungUp = true;
    active.call.hangUp();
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
  hostOwner = null;
  useRemoteVoiceCallStore.setState({ ...INITIAL });
}
