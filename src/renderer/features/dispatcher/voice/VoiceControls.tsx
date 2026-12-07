import { useEffect, useRef, useState } from 'react';
import { Button } from '../../../components/Button';
import { browserVoiceDeps, useVoiceCall, useVoiceFlag } from './useVoiceCall';
import type { VoiceCallDeps } from './voice-call';
import { VoiceDisclosure, browserVoiceDisclosure, type VoiceDisclosureStore } from './VoiceDisclosure';

interface Props {
  deps?: () => VoiceCallDeps;
  /** Where the disclosure answer is kept; main's, unless a test gives one. */
  disclosure?: VoiceDisclosureStore;
  /** The Dispatcher chat is in its own window: what is said shows there. */
  poppedOut?: boolean;
}

/**
 * Talk with the Dispatcher (experimental voice). Shown only while the voice
 * flag is on, and it follows the flag as it is saved: turning it off ends a
 * call and says so. While a microphone track is live, "Microphone on" shows
 * beside the button, and nothing else can turn it off.
 */
export function VoiceControls({ deps, poppedOut = false, disclosure }: Props) {
  const on = useVoiceFlag();
  const [turnedOff, setTurnedOff] = useState(false);
  const wasOn = useRef(false);
  useEffect(() => {
    if (on) { wasOn.current = true; setTurnedOff(false); }
    else if (on === false && wasOn.current) { wasOn.current = false; setTurnedOff(true); }
  }, [on]);
  if (on) return <VoiceCallControls deps={deps} poppedOut={poppedOut} disclosure={disclosure} />;
  if (!turnedOff) return null;
  return (
    <div className="flex flex-shrink-0 items-center gap-3 px-7 py-1.5 border-b border-surface-0" data-testid="voice-controls">
      <span className="text-xs text-ctp-subtext0" role="status" data-testid="voice-turned-off">Voice was turned off.</span>
    </div>
  );
}

function VoiceCallControls({ deps, poppedOut, disclosure }: { deps?: () => VoiceCallDeps; poppedOut: boolean; disclosure?: VoiceDisclosureStore }) {
  const audio = useRef<HTMLAudioElement | null>(null);
  const { state, start, stop } = useVoiceCall(deps ?? (() => browserVoiceDeps(() => audio.current)));
  const { phase, micLive, error } = state;
  const store = useRef(disclosure ?? browserVoiceDisclosure()).current;
  const [asking, setAsking] = useState(false);
  const [disclosureError, setDisclosureError] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  // The microphone is asked for only once the disclosure is accepted.
  const begin = () => {
    setDisclosureError(null);
    Promise.resolve()
      .then(() => store.isAccepted())
      .catch(() => false)
      .then((accepted) => {
        if (!mounted.current) return;
        if (accepted) start();
        else setAsking(true);
      });
  };
  const accept = () => {
    setAsking(false);
    Promise.resolve()
      .then(() => store.accept())
      .then(
        () => { if (mounted.current) start(); },
        () => { if (mounted.current) setDisclosureError("Voice couldn't save your answer. Try again."); },
      );
  };

  const shownError = disclosureError ?? error;
  return (
    <div className="flex flex-shrink-0 items-center gap-3 px-7 py-1.5 border-b border-surface-0" data-testid="voice-controls">
      {poppedOut && <span className="text-xs text-ctp-subtext0" data-testid="voice-popout-note">What you say shows in the Dispatcher&apos;s own window.</span>}
      {phase === 'idle' ? (
        <Button onClick={begin} data-testid="voice-start">Talk to the Dispatcher</Button>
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
      {shownError && phase === 'idle' && <span className="text-xs text-ctp-error" role="alert" data-testid="voice-error">{shownError}</span>}
      <audio ref={audio} autoPlay hidden data-testid="voice-audio" />
      <VoiceDisclosure open={asking} onAccept={accept} onCancel={() => setAsking(false)} />
    </div>
  );
}
