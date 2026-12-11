import { useEffect, useState } from 'react';
import { VOICE_DISPATCHER_FLAG } from '../../../../shared/voice';
import { isGraduatedFlagOn } from '../../../../shared/graduated-flags';
import type { VoiceCallDeps } from './voice-call';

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
      // Ending: stop playing before letting the stream go.
      if (!stream) el.pause();
      el.srcObject = stream;
      // telemetry-exempt: autoplay is allowed in the app; a refused play leaves the call silent, which the person hears.
      if (stream) void Promise.resolve(el.play()).catch((): void => undefined);
    },
    setRemoteMuted: (muted) => {
      const el = audio();
      if (el) el.muted = muted;
    },
    startSession: (media) => window.clubhouse.voice.startSession(media),
    stopSession: (sessionId) => window.clubhouse.voice.stopSession(sessionId),
    playbackDrained: (sessionId) => window.clubhouse.voice.playbackDrained?.(sessionId) ?? Promise.resolve(),
    onSessionEnded: (listener) => window.clubhouse.voice.onSessionEnded(listener),
    onSessionEnding: (listener) => window.clubhouse.voice.onSessionEnding?.(listener) ?? (() => undefined),
    // An older preload without the notice: the call shows as active throughout.
    onModeChanged: (listener) => window.clubhouse.voice.onModeChanged?.(listener) ?? (() => undefined),
    // Without it the call screen shows only what reaches the Dispatcher chat.
    onTranscriptChanged: (listener) => window.clubhouse.voice.onTranscriptChanged?.(listener) ?? (() => undefined),
    ...(typeof window.clubhouse.voice.dataPortOpen === 'function'
      ? {
        dataPort: {
          open: (portId) => window.clubhouse.voice.dataPortOpen(portId),
          sendFrame: (portId, seq, frame) => window.clubhouse.voice.dataPortFrame(portId, seq, frame),
          ack: (portId, seq) => window.clubhouse.voice.dataPortAck(portId, seq),
          close: (portId) => window.clubhouse.voice.dataPortClose(portId),
          onSend: (listener) => window.clubhouse.voice.onDataPortSend(listener),
          onClose: (listener) => window.clubhouse.voice.onDataPortClose(listener),
        },
      }
      : {}),
  };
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
      .then((s) => { if (live && !heard) setOn(isGraduatedFlagOn(s, VOICE_DISPATCHER_FLAG)); })
      .catch(() => { if (live && !heard) setOn(false); });
    return () => { live = false; off?.(); };
  }, []);
  return on;
}
