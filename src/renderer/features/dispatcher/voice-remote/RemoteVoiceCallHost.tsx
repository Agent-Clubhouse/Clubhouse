import { useEffect, useRef, type ReactNode } from 'react';
import { useAnnexClientStore } from '../../../stores/annexClientStore';
import { useVoiceFlag } from '../voice/useVoiceCall';
import { VoiceDisclosure, browserPairedVoiceDisclosure, type VoiceDisclosureStore } from '../voice/VoiceDisclosure';
import type { RemoteVoiceCallDeps } from './remote-voice-call';
import { browserRemoteVoiceDeps } from './useRemoteVoiceCall';
import { attachRemoteVoiceHost, remoteVoiceCall, useRemoteVoiceCallStore } from './remoteVoiceCallStore';

interface Props {
  /** Tests only: browser/preload deps and disclosure store. */
  deps?: () => RemoteVoiceCallDeps;
  disclosure?: VoiceDisclosureStore;
  /** Internal: standalone fallback wrapper used only when no app-level host is mounted. */
  fallback?: boolean;
  /** What shows while the call screen doesn't: the remote call pill. */
  children?: ReactNode;
}

/**
 * The window's remote voice call owner, mounted once in the app shell above
 * the routed views (#5259). The active RemoteVoiceCall, its audio element,
 * disclosure modal, window unload teardown, flag-off teardown, and unpair
 * teardown all live here so navigating away never ends a remote call.
 */
export function RemoteVoiceCallHost({ deps, disclosure, fallback = false, children }: Props) {
  const on = useVoiceFlag();
  const audio = useRef<HTMLAudioElement | null>(null);
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const disclosureRef = useRef(disclosure);
  disclosureRef.current = disclosure;

  const activeMachine = useRemoteVoiceCallStore((s) => s.machine);
  const phase = useRemoteVoiceCallStore((s) => s.call.phase);
  const asking = useRemoteVoiceCallStore((s) => s.asking);
  const appHosted = useRemoteVoiceCallStore((s) => s.appHosted);
  const satellites = useAnnexClientStore((s) => s.satellites);

  useEffect(() => { remoteVoiceCall.setFlag(on); }, [on]);
  useEffect(() => {
    if (on === false) remoteVoiceCall.turnedOff();
  }, [on]);

  // Unpairing the host computer immediately hangs up and stops the microphone.
  useEffect(() => {
    if (phase === 'idle' || !activeMachine) return;
    const sat = satellites.find((s) => s.fingerprint.toLowerCase() === activeMachine);
    if (!sat || sat.needsPairing) remoteVoiceCall.unpaired(activeMachine);
  }, [satellites, phase, activeMachine]);

  useEffect(() => {
    const el = audio.current;
    const detach = attachRemoteVoiceHost(
      () => depsRef.current?.() ?? browserRemoteVoiceDeps(() => audio.current ?? el),
      disclosureRef.current ?? browserPairedVoiceDisclosure(),
      Date.now,
      { fallback },
    );
    const onLeave = () => remoteVoiceCall.hangUp();
    window.addEventListener('pagehide', onLeave);
    window.addEventListener('beforeunload', onLeave);
    return () => {
      window.removeEventListener('pagehide', onLeave);
      window.removeEventListener('beforeunload', onLeave);
      detach();
      remoteVoiceCall.setFlag(null);
    };
  }, []);

  return (
    <>
      <audio ref={audio} autoPlay hidden data-testid="remote-voice-audio" />
      {(!fallback || !appHosted) && (
        <VoiceDisclosure
          open={!!asking}
          host={asking?.peer}
          onAccept={remoteVoiceCall.accept}
          onCancel={remoteVoiceCall.cancelDisclosure}
        />
      )}
      {on && children}
    </>
  );
}
