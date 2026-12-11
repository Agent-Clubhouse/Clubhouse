import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { RemoteVoicePeer } from '../../../../shared/voice-remote';
import { RemoteVoiceCall, type RemoteVoiceCallDeps, type RemoteVoiceCallState } from './remote-voice-call';

/** The browser and preload pieces a remote call uses. The microphone gate is the local voice one. */
export function browserRemoteVoiceDeps(audio: () => HTMLAudioElement | null): RemoteVoiceCallDeps {
  return {
    prepare: () => window.clubhouse.voice.prepare(),
    micStatus: () => window.clubhouse.voice.micStatus(),
    getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
    createPeer: () => new RTCPeerConnection(),
    playRemote: (stream) => {
      const el = audio();
      if (!el) return;
      el.srcObject = stream;
      // telemetry-exempt: a refused play leaves the call silent, which the person hears.
      if (stream) void Promise.resolve(el.play()).catch((): void => undefined);
    },
    start: (machine, media, resumeOf) => window.clubhouse.voiceRemote.start(machine, media, resumeOf),
    stop: (sessionId) => window.clubhouse.voiceRemote.stop(sessionId),
    playbackDrained: (sessionId) => window.clubhouse.voiceRemote.playbackDrained?.(sessionId) ?? Promise.resolve(),
    restart: (sessionId, media) => window.clubhouse.voiceRemote.restart(sessionId, media),
    onEvent: (listener) => window.clubhouse.voiceRemote.onEvent(listener),
  };
}

/**
 * A call to one paired computer that lives as long as the component.
 * Unmounting it, or the window going away, hangs up and stops the microphone.
 */
export function useRemoteVoiceCall(machine: string, who: RemoteVoicePeer, deps: () => RemoteVoiceCallDeps): { state: RemoteVoiceCallState; start: () => void; hangUp: () => void } {
  const whoRef = useRef(who);
  whoRef.current = who;
  const ref = useRef<RemoteVoiceCall | null>(null);
  if (!ref.current) ref.current = new RemoteVoiceCall(machine, () => whoRef.current, deps());
  const call = ref.current;
  const state = useSyncExternalStore(call.subscribe, call.getState);

  useEffect(() => {
    const onLeave = () => call.hangUp();
    window.addEventListener('pagehide', onLeave);
    window.addEventListener('beforeunload', onLeave);
    return () => {
      window.removeEventListener('pagehide', onLeave);
      window.removeEventListener('beforeunload', onLeave);
      call.dispose();
    };
  }, [call]);

  return { state, start: () => { void call.start(); }, hangUp: () => call.hangUp() };
}
