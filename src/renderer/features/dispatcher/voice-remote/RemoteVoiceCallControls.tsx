/**
 * Call another paired computer's Dispatcher (experimental voice). Shown only
 * while the voice flag is on; the view shows it only for a paired computer.
 *
 * The call itself is owned at app level by RemoteVoiceCallHost /
 * remoteVoiceCallStore (#5259), so navigating away from this view keeps the
 * call live in the floating pill rather than hanging up. This component is a
 * viewer and control surface for that store.
 *
 * What waits on the person on the host shows in the screen's approval slot,
 * which the view fills (`approvals`). Nothing in this folder answers it: the
 * host's attention event only shows the slot and brings the screen back.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Agent } from '../../../../shared/types';
import { VOICE_DISCLOSURE_VERSION } from '../../../../shared/voice';
import { remoteVoiceWhyNot, type RemoteVoiceAvailabilityResult, type RemoteVoicePeer } from '../../../../shared/voice-remote';
import { Button } from '../../../components/Button';
import { useVoiceFlag } from '../voice/useVoiceCall';
import { localCallOn, useVoiceCallStore } from '../voice/voiceCallStore';
import { VoiceCallOverlay, type VoiceCallStatus } from '../voice/VoiceCallOverlay';
import type { LevelMeterDeps } from '../voice/useAudioLevel';
import type { VoiceDisclosureStore } from '../voice/VoiceDisclosure';
import { IDLE_REMOTE_CALL, type RemoteVoiceCallDeps, type RemoteVoiceCallState, type RemoteVoicePhase } from './remote-voice-call';
import { RemoteVoiceCallHost } from './RemoteVoiceCallHost';
import { remoteVoiceCall, useRemoteVoiceCallStore } from './remoteVoiceCallStore';

export interface RemoteVoiceCallControlsProps {
  /** The host's fingerprint. */
  machine: string;
  peer: RemoteVoicePeer;
  /** The host Dispatcher's agent record, for its avatar and colour. */
  agent: Agent | null;
  /**
   * The host's waiting approvals, for the call screen. `attention` is true
   * once the host said one waits; `showChat` hides the screen.
   */
  approvals?: (args: { attention: boolean; showChat: () => void }) => ReactNode;
  deps?: () => RemoteVoiceCallDeps;
  /** Reads the host's catalog availability; main's, unless a test gives one. */
  readAvailability?: (machine: string) => Promise<RemoteVoiceAvailabilityResult>;
  disclosure?: VoiceDisclosureStore;
  levelDeps?: LevelMeterDeps;
  reducedMotion?: boolean;
}

/** "Tael · Mac Mini". */
export function remoteCallName(peer: RemoteVoicePeer): string {
  return `${peer.name} · ${peer.computer}`;
}

/** The call's status, as the call screen and the pill show it. */
export function remoteCallStatus(call: RemoteVoiceCallState, ended: boolean): VoiceCallStatus {
  if (ended) return 'ended';
  if (call.phase === 'starting' || call.phase === 'reconnecting') return 'connecting';
  return call.mode === 'standby' ? 'standby' : 'active';
}

export function RemoteVoiceCallControls(props: RemoteVoiceCallControlsProps) {
  const on = useVoiceFlag();
  // Capture once on mount: if an app-level RemoteVoiceCallHost is already mounted
  // (VoiceCallShell), this view only observes it; otherwise mount a local host wrapper.
  const needsLocalHost = useRef(!useRemoteVoiceCallStore.getState().hosted);
  if (!on) return null;
  if (needsLocalHost.current) {
    return (
      <RemoteVoiceCallHost fallback deps={props.deps} disclosure={props.disclosure}>
        <Controls {...props} />
      </RemoteVoiceCallHost>
    );
  }
  return <Controls {...props} />;
}

/**
 * Why the host's Dispatcher can't take a call now, as the host's catalog says,
 * read fresh when the controls show, when the window regains focus and after
 * each call. Never inferred here and never kept beyond the next read: an
 * unreadable catalog says nothing, and a start is checked on the host anyway.
 */
function useWhyNot(machine: string, peer: RemoteVoicePeer, phase: RemoteVoicePhase, read: (machine: string) => Promise<RemoteVoiceAvailabilityResult>): string[] {
  const [lines, setLines] = useState<string[]>([]);
  const peerRef = useRef(peer);
  peerRef.current = peer;
  useEffect(() => {
    if (phase !== 'idle') return;
    let live = true;
    const refresh = () => {
      Promise.resolve()
        .then(() => read(machine))
        .then((result) => { if (live) setLines(result?.ok === true ? remoteVoiceWhyNot(result.availability, peerRef.current, VOICE_DISCLOSURE_VERSION) : []); })
        // telemetry-exempt: availability is advisory; without it the call button stays and the host decides.
        .catch(() => { if (live) setLines([]); });
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => { live = false; window.removeEventListener('focus', refresh); };
  }, [machine, phase, read]);
  return lines;
}

const mainAvailability = (machine: string) => window.clubhouse.voiceRemote.availability(machine);

function Controls({ machine, peer, agent, approvals, deps, readAvailability, disclosure, levelDeps, reducedMotion }: RemoteVoiceCallControlsProps) {
  const normMachine = machine.toLowerCase();
  const activeMachine = useRemoteVoiceCallStore((s) => s.machine);
  const storeCall = useRemoteVoiceCallStore((s) => s.call);
  const storeScreen = useRemoteVoiceCallStore((s) => s.screen);
  const disclosureError = useRemoteVoiceCallStore((s) => s.disclosureError);
  const localLive = useVoiceCallStore(localCallOn);

  const isThisMachine = activeMachine === normMachine;
  const otherRemoteLive = storeCall.phase !== 'idle' && !isThisMachine;
  const anotherCallLive = localLive || otherRemoteLive;
  const state = isThisMachine ? storeCall : IDLE_REMOTE_CALL;
  const shown = isThisMachine ? storeScreen : 'closed';
  const { phase, micLive, muted, error, attention } = state;

  const whyNot = useWhyNot(normMachine, peer, phase, readAvailability ?? mainAvailability);
  const showCall = useRef<HTMLButtonElement>(null);

  // Register this view slot so the floating pill knows when the full call screen is mounted.
  // Unmounting this view NEVER ends the call.
  useEffect(() => remoteVoiceCall.attachView(normMachine), [normMachine]);

  const hide = () => {
    remoteVoiceCall.hide();
    requestAnimationFrame(() => showCall.current?.focus());
  };

  const begin = () => {
    remoteVoiceCall.begin({ machine: normMachine, peer, agent, deps, disclosure });
  };

  const shownError = isThisMachine ? (disclosureError ?? error) : null;
  return (
    <div className="flex flex-shrink-0 items-center gap-3 px-7 py-1.5 border-b border-surface-0" data-testid="remote-voice-controls" data-machine={normMachine}>
      {phase === 'idle' ? (
        <Button
          onClick={begin}
          disabled={whyNot.length > 0 || anotherCallLive}
          title={anotherCallLive ? 'Another call is in progress' : undefined}
          data-testid="remote-voice-call"
        >
          Call {peer.name}
        </Button>
      ) : (
        <Button onClick={remoteVoiceCall.hangUp} data-testid="remote-voice-hang-up">{phase === 'starting' ? 'Cancel' : 'Hang up'}</Button>
      )}
      {phase === 'idle' && whyNot.length > 0 && (
        <span className="flex flex-col text-xs text-ctp-subtext0" role="status" data-testid="remote-voice-why-not">
          {whyNot.map((line) => <span key={line}>{line}</span>)}
        </span>
      )}
      {phase === 'starting' && <span className="text-xs text-ctp-subtext0" role="status">Calling {peer.computer}</span>}
      {phase === 'reconnecting' && <span className="text-xs text-ctp-subtext0" role="status" data-testid="remote-voice-reconnecting">Reconnecting</span>}
      {phase !== 'idle' && shown === 'hidden' && (
        <Button ref={showCall} kind="quiet" onClick={remoteVoiceCall.show} data-testid="remote-voice-show-call">Show call</Button>
      )}
      {micLive && (
        <span className="flex items-center gap-1.5 text-xs text-ctp-text" role="status" data-testid="remote-voice-mic-indicator">
          <span className="w-2 h-2 rounded-full bg-ctp-red" aria-hidden="true" />
          {muted ? 'Microphone on, muted' : 'Microphone on'}
        </span>
      )}
      {shownError && phase === 'idle' && shown === 'closed' && <span className="text-xs text-ctp-error" role="alert" data-testid="remote-voice-error">{shownError}</span>}
      {(shown === 'shown' || shown === 'ended') && (
        <RemoteVoiceCallScreen
          state={state}
          ended={shown === 'ended'}
          peer={peer}
          agent={agent}
          approvals={shown === 'shown' ? approvals?.({ attention: !!attention, showChat: hide }) : undefined}
          onHangUp={remoteVoiceCall.hangUp}
          onHide={hide}
          onClose={remoteVoiceCall.close}
          levelDeps={levelDeps}
          reducedMotion={reducedMotion}
        />
      )}
    </div>
  );
}

/** The adapter: this call's state, as the local call screen takes it. */
export function RemoteVoiceCallScreen({ state, ended, peer, agent, approvals, onHangUp, onHide, onClose, levelDeps, reducedMotion }: {
  state: RemoteVoiceCallState;
  ended: boolean;
  peer: RemoteVoicePeer;
  agent: Agent | null;
  approvals?: ReactNode;
  onHangUp: () => void;
  onHide: () => void;
  onClose: () => void;
  levelDeps?: LevelMeterDeps;
  reducedMotion?: boolean;
}) {
  return (
    <VoiceCallOverlay
      status={remoteCallStatus(state, ended)}
      agent={agent}
      name={remoteCallName(peer)}
      remote={state.remote}
      transcript={state.transcript}
      micLive={state.micLive}
      muted={state.muted}
      onToggleMute={() => remoteVoiceCall.setMuted(!state.muted)}
      approvals={approvals}
      endedMessage={ended ? state.error : null}
      onHangUp={onHangUp}
      onHide={onHide}
      onClose={onClose}
      levelDeps={levelDeps}
      reducedMotion={reducedMotion}
    />
  );
}
