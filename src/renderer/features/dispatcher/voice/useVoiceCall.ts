import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { VOICE_DISPATCHER_FLAG } from '../../../../shared/voice';
import { VoiceCall, type VoiceCallDeps, type VoiceCallState } from './voice-call';

/** The browser and preload pieces a call uses. */
export function browserVoiceDeps(audio: () => HTMLAudioElement | null): VoiceCallDeps {
  return {
    prepare: () => window.clubhouse.voice.prepare(),
    micStatus: () => window.clubhouse.voice.micStatus(),
    getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
    createPeer: () => new RTCPeerConnection(),
    playRemote: (stream) => {
      const el = audio();
      if (!el) return;
      el.srcObject = stream;
      // telemetry-exempt: autoplay is allowed in the app; a refused play leaves the call silent, which the person hears.
      if (stream) void Promise.resolve(el.play()).catch((): void => undefined);
    },
    startSession: (media) => window.clubhouse.voice.startSession(media),
    stopSession: (sessionId) => window.clubhouse.voice.stopSession(sessionId),
    onSessionEnded: (listener) => window.clubhouse.voice.onSessionEnded(listener),
    // An older preload without the notice: the call shows as active throughout.
    onModeChanged: (listener) => window.clubhouse.voice.onModeChanged?.(listener) ?? (() => undefined),
  };
}

/**
 * A voice call that lives as long as the component. Unmounting it, or the
 * window going away, ends the call and stops the microphone.
 */
export function useVoiceCall(deps: () => VoiceCallDeps): { state: VoiceCallState; start: () => void; stop: () => void; setMuted: (muted: boolean) => void } {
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

  return { state, start: () => { void call.start(); }, stop: () => call.stop(), setMuted: (muted) => call.setMuted(muted) };
}

/**
 * The voice flag as saved: read when the view mounts, then followed as it is
 * saved in any window. Null until read; a failed read is off.
 */
export function useVoiceFlag(): boolean | null {
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    // A save that lands after the first read wins over it.
    let heard = false;
    let off: (() => void) | undefined;
    try {
      off = window.clubhouse.voice.onFlagChanged((enabled) => { heard = true; if (live) setOn(enabled); });
    } catch {
      // telemetry-exempt: an older preload without the notice; the flag is read once below.
    }
    Promise.resolve()
      .then(() => window.clubhouse.app.getExperimentalSettings())
      .then((s) => { if (live && !heard) setOn(s?.[VOICE_DISPATCHER_FLAG] === true); })
      .catch(() => { if (live && !heard) setOn(false); });
    return () => { live = false; off?.(); };
  }, []);
  return on;
}
