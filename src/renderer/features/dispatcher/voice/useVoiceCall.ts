import { useEffect, useState } from 'react';
import { VOICE_DISPATCHER_FLAG } from '../../../../shared/voice';
import { isGraduatedFlagOn } from '../../../../shared/graduated-flags';
import { readAndFollow } from '../../../hooks/useRead';
import { browserCallMedia } from './call-media';
import type { VoiceCallDeps } from './voice-call';

/** The browser and preload pieces a call uses. */
export function browserVoiceDeps(audio: () => HTMLAudioElement | null): VoiceCallDeps {
  return {
    ...browserCallMedia(audio),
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
  useEffect(() => readAndFollow(
    window.clubhouse.voice.onFlagChanged,
    async () => isGraduatedFlagOn(await window.clubhouse.app.getExperimentalSettings(), VOICE_DISPATCHER_FLAG),
    setOn,
    () => setOn(false),
  ), []);
  return on;
}
