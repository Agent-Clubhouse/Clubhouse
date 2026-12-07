import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { VOICE_DISPATCHER_FLAG } from '../../../../shared/voice';
import { VoiceCall, type VoiceCallDeps, type VoiceCallState } from './voice-call';

/** The browser and preload pieces a call uses. */
export function browserVoiceDeps(audio: () => HTMLAudioElement | null): VoiceCallDeps {
  return {
    getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
    createPeer: () => new RTCPeerConnection(),
    playRemote: (stream) => {
      const el = audio();
      if (!el) return;
      el.srcObject = stream;
      // telemetry-exempt: autoplay is allowed in the app; a refused play leaves the call silent, which the person hears.
      if (stream) void Promise.resolve(el.play()).catch((): void => undefined);
    },
    startSession: (offerSdp) => window.clubhouse.voice.startSession(offerSdp),
    stopSession: () => window.clubhouse.voice.stopSession(),
    onSessionEnded: (listener) => window.clubhouse.voice.onSessionEnded(listener),
  };
}

/**
 * A voice call that lives as long as the component. Unmounting it, or the
 * window going away, ends the call and stops the microphone.
 */
export function useVoiceCall(deps: () => VoiceCallDeps): { state: VoiceCallState; start: () => void; stop: () => void } {
  const ref = useRef<VoiceCall | null>(null);
  if (!ref.current) ref.current = new VoiceCall(deps());
  const call = ref.current;
  const state = useSyncExternalStore(call.subscribe, call.getState);

  useEffect(() => {
    const onLeave = () => call.stop();
    window.addEventListener('pagehide', onLeave);
    window.addEventListener('beforeunload', onLeave);
    return () => {
      window.removeEventListener('pagehide', onLeave);
      window.removeEventListener('beforeunload', onLeave);
      call.dispose();
    };
  }, [call]);

  return { state, start: () => { void call.start(); }, stop: () => call.stop() };
}

/** The voice flag as saved, read when the view mounts. Null until read; a failed read is off. */
export function useVoiceFlag(): boolean | null {
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(() => window.clubhouse.app.getExperimentalSettings())
      .then((s) => { if (live) setOn(s?.[VOICE_DISPATCHER_FLAG] === true); })
      .catch(() => { if (live) setOn(false); });
    return () => { live = false; };
  }, []);
  return on;
}
