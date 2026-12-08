/**
 * Call another paired computer's Dispatcher (experimental voice). Shown only
 * while the voice flag is on; the view shows it only for a paired computer.
 *
 * The call screen is the local call's overlay (VoiceCallOverlay), fed by an
 * adapter with this call's state, the host's transcript and mode, and the
 * host Dispatcher's avatar and colour, named "<Name> · <Computer>".
 *
 * What waits on the person on the host shows in the screen's approval slot,
 * which the view fills (`approvals`). Nothing in this folder answers it: the
 * host's attention event only shows the slot and brings the screen back.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Agent } from '../../../../shared/types';
import type { RemoteVoicePeer } from '../../../../shared/voice-remote';
import { Button } from '../../../components/Button';
import { useVoiceFlag } from '../voice/useVoiceCall';
import { VoiceCallOverlay } from '../voice/VoiceCallOverlay';
import type { LevelMeterDeps } from '../voice/useAudioLevel';
import { VoiceDisclosure, browserVoiceDisclosure, type VoiceDisclosureStore } from '../voice/VoiceDisclosure';
import type { RemoteVoiceCallDeps, RemoteVoiceCallState, RemoteVoicePhase } from './remote-voice-call';
import { browserRemoteVoiceDeps, useRemoteVoiceCall } from './useRemoteVoiceCall';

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
  disclosure?: VoiceDisclosureStore;
  levelDeps?: LevelMeterDeps;
  reducedMotion?: boolean;
}

/** "Tael · Mac Mini". */
export function remoteCallName(peer: RemoteVoicePeer): string {
  return `${peer.name} · ${peer.computer}`;
}

export function RemoteVoiceCallControls(props: RemoteVoiceCallControlsProps) {
  const on = useVoiceFlag();
  if (!on) return null;
  return <Controls {...props} />;
}

type ScreenState = 'closed' | 'shown' | 'hidden' | 'ended';

function Controls({ machine, peer, agent, approvals, deps, disclosure, levelDeps, reducedMotion }: RemoteVoiceCallControlsProps) {
  const audio = useRef<HTMLAudioElement | null>(null);
  const { state, start, hangUp: hangUpCall } = useRemoteVoiceCall(machine, peer, deps ?? (() => browserRemoteVoiceDeps(() => audio.current)));
  const { phase, micLive, error, code, attention } = state;
  const store = useRef(disclosure ?? browserVoiceDisclosure()).current;
  const [asking, setAsking] = useState(false);
  const [disclosureError, setDisclosureError] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const [shown, setShown] = useState<ScreenState>('closed');
  const hungUp = useRef(false);
  const previous = useRef<RemoteVoicePhase>(phase);
  const showCall = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const was = previous.current;
    previous.current = phase;
    if (was === 'idle' && phase !== 'idle') {
      hungUp.current = false;
      setShown('shown');
    } else if (was !== 'idle' && phase === 'idle') {
      setShown((s) => ((s === 'shown' || s === 'hidden') && !hungUp.current ? 'ended' : 'closed'));
    }
  }, [phase]);
  // The host says something waits on the person: bring the screen back so its card shows.
  useEffect(() => { if (attention) setShown((s) => (s === 'hidden' ? 'shown' : s)); }, [attention]);
  // A refusal that needs the disclosure again opens it.
  useEffect(() => { if (code === 'disclosure' || code === 'disclosure_required') setAsking(true); }, [code]);

  const hangUp = () => { hungUp.current = true; hangUpCall(); };
  const hide = () => {
    setShown('hidden');
    requestAnimationFrame(() => showCall.current?.focus());
  };
  const begin = () => {
    setDisclosureError(null);
    Promise.resolve()
      .then(() => store.isAccepted())
      .catch(() => false)
      .then((accepted) => {
        if (!mounted.current) return;
        if (accepted) start();
        else setAsking(true);
      });
  };
  const accept = () => {
    setAsking(false);
    Promise.resolve()
      .then(() => store.accept())
      .then(
        () => { if (mounted.current) start(); },
        () => { if (mounted.current) setDisclosureError("Voice couldn't save your answer. Try again."); },
      );
  };

  const shownError = disclosureError ?? error;
  return (
    <div className="flex flex-shrink-0 items-center gap-3 px-7 py-1.5 border-b border-surface-0" data-testid="remote-voice-controls" data-machine={machine}>
      {phase === 'idle' ? (
        <Button onClick={begin} data-testid="remote-voice-call">Call {peer.name}</Button>
      ) : (
        <Button onClick={hangUp} data-testid="remote-voice-hang-up">{phase === 'starting' ? 'Cancel' : 'Hang up'}</Button>
      )}
      {phase === 'starting' && <span className="text-xs text-ctp-subtext0" role="status">Calling {peer.computer}</span>}
      {phase === 'reconnecting' && <span className="text-xs text-ctp-subtext0" role="status" data-testid="remote-voice-reconnecting">Reconnecting</span>}
      {phase !== 'idle' && shown === 'hidden' && (
        <Button ref={showCall} kind="quiet" onClick={() => setShown('shown')} data-testid="remote-voice-show-call">Show call</Button>
      )}
      {micLive && (
        <span className="flex items-center gap-1.5 text-xs text-ctp-text" role="status" data-testid="remote-voice-mic-indicator">
          <span className="w-2 h-2 rounded-full bg-ctp-red" aria-hidden="true" />
          Microphone on
        </span>
      )}
      {shownError && phase === 'idle' && shown === 'closed' && <span className="text-xs text-ctp-error" role="alert" data-testid="remote-voice-error">{shownError}</span>}
      <audio ref={audio} autoPlay hidden data-testid="remote-voice-audio" />
      <VoiceDisclosure open={asking} host={peer} onAccept={accept} onCancel={() => setAsking(false)} />
      {(shown === 'shown' || shown === 'ended') && (
        <RemoteVoiceCallScreen
          state={state}
          ended={shown === 'ended'}
          peer={peer}
          agent={agent}
          approvals={shown === 'shown' ? approvals?.({ attention: !!attention, showChat: hide }) : undefined}
          onHangUp={hangUp}
          onHide={hide}
          onClose={() => setShown('closed')}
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
  const status = ended ? 'ended'
    : state.phase === 'starting' || state.phase === 'reconnecting' ? 'connecting'
      : state.mode === 'standby' ? 'standby' : 'active';
  return (
    <VoiceCallOverlay
      status={status}
      agent={agent}
      name={remoteCallName(peer)}
      remote={state.remote}
      transcript={state.transcript}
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
