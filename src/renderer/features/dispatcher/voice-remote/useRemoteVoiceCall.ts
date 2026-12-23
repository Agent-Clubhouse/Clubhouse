import { browserCallMedia } from '../voice/call-media';
import type { RemoteVoiceCallDeps } from './remote-voice-call';

/** The browser and preload pieces a remote call uses. The microphone gate is the local voice one. */
export function browserRemoteVoiceDeps(audio: () => HTMLAudioElement | null): RemoteVoiceCallDeps {
  return {
    ...browserCallMedia(audio),
    start: (machine, media, resumeOf) => window.clubhouse.voiceRemote.start(machine, media, resumeOf),
    stop: (sessionId) => window.clubhouse.voiceRemote.stop(sessionId),
    playbackDrained: (sessionId) => window.clubhouse.voiceRemote.playbackDrained?.(sessionId) ?? Promise.resolve(),
    restart: (sessionId, media) => window.clubhouse.voiceRemote.restart(sessionId, media),
    onEvent: (listener) => window.clubhouse.voiceRemote.onEvent(listener),
  };
}

