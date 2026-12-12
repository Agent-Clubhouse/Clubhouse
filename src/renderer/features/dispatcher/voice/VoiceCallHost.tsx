import { useEffect, useRef, type ReactNode } from 'react';
import { browserVoiceDeps, useVoiceFlag } from './useVoiceCall';
import type { VoiceCallDeps } from './voice-call';
import { VoiceDisclosure, browserVoiceDisclosure, type VoiceDisclosureStore } from './VoiceDisclosure';
import { attachVoiceCall, localCallOn, useVoiceCallStore, voiceCall } from './voiceCallStore';
import { useAgentStore } from '../../../stores/agentStore';
import { useDispatcherAgentId } from '../dispatcherStore';

interface Props {
  /** Tests only: the call's browser and preload pieces, and where the disclosure answer is kept. */
  deps?: () => VoiceCallDeps;
  disclosure?: VoiceDisclosureStore;
  /** What shows while the call screen doesn't: the call pill. */
  children?: ReactNode;
}

/**
 * The window's voice call owner, mounted once in the app shell, above the
 * routed views (#5158): the call, the audio element that plays the
 * Dispatcher's voice and the disclosure live here, so opening another view
 * never ends a call. Unmounting it, or the window going away, does.
 *
 * Voice follows its flag and the Dispatcher chat's lifecycle: turning voice
 * off or stopping the chat ends a call and says why, even on another view.
 */
export function VoiceCallHost({ deps, disclosure, children }: Props) {
  const on = useVoiceFlag();
  const chatId = useDispatcherAgentId();
  const dispatcherRunning = useAgentStore((s) => !!chatId && s.agents[chatId]?.status === 'running');
  // A group call is on even when this computer's own leg has no media.
  const callOn = useVoiceCallStore(localCallOn);
  const audio = useRef<HTMLAudioElement | null>(null);
  const depsRef = useRef(deps);
  const disclosureRef = useRef(disclosure);

  useEffect(() => { voiceCall.setFlag(on); }, [on]);
  useEffect(() => {
    if (on === false) voiceCall.turnedOff();
  }, [on]);

  useEffect(() => {
    // The element itself, too: on unmount its ref is cleared before this cleanup runs, and the ending call still stops it.
    const el = audio.current;
    const detach = attachVoiceCall(
      depsRef.current?.() ?? browserVoiceDeps(() => audio.current ?? el),
      disclosureRef.current ?? browserVoiceDisclosure(),
    );
    const onLeave = () => voiceCall.hangUp();
    window.addEventListener('pagehide', onLeave);
    window.addEventListener('beforeunload', onLeave);
    return () => {
      window.removeEventListener('pagehide', onLeave);
      window.removeEventListener('beforeunload', onLeave);
      detach();
      voiceCall.setFlag(null);
    };
  }, []);

  useEffect(() => {
    if (!dispatcherRunning && callOn) voiceCall.dispatcherStopped();
  }, [dispatcherRunning, callOn]);

  const asking = useVoiceCallStore((s) => s.asking);
  const disclosurePrompt = useVoiceCallStore((s) => s.disclosurePrompt);
  return (
    <>
      <audio ref={audio} autoPlay hidden data-testid="voice-audio" />
      <VoiceDisclosure open={asking} prompt={disclosurePrompt} onAccept={voiceCall.accept} onCancel={voiceCall.cancelDisclosure} />
      {on && children}
    </>
  );
}
