import { type RemoteVoiceCallDeps } from './remote-voice-call';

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

