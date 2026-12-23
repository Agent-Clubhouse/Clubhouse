import { useEffect, useRef, type ReactNode } from 'react';
import { useAnnexClientStore } from '../../../stores/annexClientStore';
import { useVoiceFlag } from '../voice/useVoiceCall';
import { VoiceDisclosure } from '../voice/VoiceDisclosure';
import { browserRemoteVoiceDeps } from './useRemoteVoiceCall';
import { attachRemoteVoiceHost, remoteVoiceCall, useRemoteVoiceCallStore } from './remoteVoiceCallStore';

/**
 * The window's remote voice call owner, mounted once in the app shell above
 * the routed views (#5259). The active RemoteVoiceCall, its audio element,
 * disclosure modal, window unload teardown, flag-off teardown, and unpair
 * teardown all live here so navigating away never ends a remote call.
 * `children` is what shows while the call screen doesn't: the remote call pill.
 */
export function RemoteVoiceCallHost({ children }: { children?: ReactNode }) {
  const on = useVoiceFlag();
  const audio = useRef<HTMLAudioElement | null>(null);

  const activeMachine = useRemoteVoiceCallStore((s) => s.machine);
  const phase = useRemoteVoiceCallStore((s) => s.call.phase);
  const asking = useRemoteVoiceCallStore((s) => s.asking);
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
    const detach = attachRemoteVoiceHost(() => browserRemoteVoiceDeps(() => audio.current ?? el));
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
      <VoiceDisclosure
        open={!!asking}
        host={asking?.peer}
        onAccept={remoteVoiceCall.accept}
        onCancel={remoteVoiceCall.cancelDisclosure}
      />
      {on && children}
    </>
  );
}
