import { useRef } from 'react';
import { Button } from '../../../components/Button';
import { browserVoiceDeps, useVoiceCall, useVoiceFlag } from './useVoiceCall';
import type { VoiceCallDeps } from './voice-call';

/**
 * Talk with the Dispatcher (experimental voice). Shown only while the voice
 * flag is on. While a microphone track is live, "Microphone on" shows beside
 * the button, and nothing else can turn it off.
 */
export function VoiceControls({ deps }: { deps?: () => VoiceCallDeps }) {
  const on = useVoiceFlag();
  if (!on) return null;
  return <VoiceCallControls deps={deps} />;
}

function VoiceCallControls({ deps }: { deps?: () => VoiceCallDeps }) {
  const audio = useRef<HTMLAudioElement | null>(null);
  const { state, start, stop } = useVoiceCall(deps ?? (() => browserVoiceDeps(() => audio.current)));
  const { phase, micLive, error } = state;
  return (
    <div className="flex flex-shrink-0 items-center gap-3 px-7 py-1.5 border-b border-surface-0" data-testid="voice-controls">
      {phase === 'idle' ? (
        <Button onClick={start} data-testid="voice-start">Talk to the Dispatcher</Button>
      ) : (
        <Button onClick={stop} data-testid="voice-stop">{phase === 'starting' ? 'Cancel' : 'Stop talking'}</Button>
      )}
      {phase === 'starting' && <span className="text-xs text-ctp-subtext0" role="status">Connecting</span>}
      {micLive && (
        <span className="flex items-center gap-1.5 text-xs text-ctp-text" role="status" data-testid="voice-mic-indicator">
          <span className="w-2 h-2 rounded-full bg-ctp-red" aria-hidden="true" />
          Microphone on
        </span>
      )}
      {error && phase === 'idle' && <span className="text-xs text-ctp-error" role="alert" data-testid="voice-error">{error}</span>}
      <audio ref={audio} autoPlay hidden data-testid="voice-audio" />
    </div>
  );
}
