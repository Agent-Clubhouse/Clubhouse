import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button } from '../../../components/Button';
import { useAgentStore } from '../../../stores/agentStore';
import { useChatStore } from '../../../stores/chatStore';
import { CHAT_TRANSCRIPT_TAIL, useChatTranscript } from '../../agents/chat/useChatSession';
import { dispatcherAgentDisplayName, useDispatcherAgentId, useDispatcherStore } from '../dispatcherStore';
import { VoiceCallOverlay, type VoiceCallOverlayProps } from './VoiceCallOverlay';
import type { LevelMeterDeps } from './useAudioLevel';
import { voiceTranscript } from './voice-transcript';
import { browserVoiceDeps, useVoiceCall, useVoiceFlag } from './useVoiceCall';
import type { VoiceCallDeps, VoicePhase } from './voice-call';
import { isVoiceUsageToday, type VoiceUsageToday } from '../../../../shared/voice';
import { VoiceDisclosure, browserVoiceDisclosure, type VoiceDisclosureStore } from './VoiceDisclosure';

interface Props {
  deps?: () => VoiceCallDeps;
  /** Where the disclosure answer is kept; main's, unless a test gives one. */
  disclosure?: VoiceDisclosureStore;
  /** The Dispatcher chat is in its own window: what is said shows there. */
  poppedOut?: boolean;
  /**
   * What waits on the person, shown under the avatar on the call screen. The
   * Dispatcher view gives its own approval cards; nothing in voice answers
   * them. `showChat` hides the call screen (the call goes on).
   */
  approvals?: (showChat: () => void) => ReactNode;
  /** Told when the call screen comes up or goes, so the view can make what is behind it inert. Keep it stable. */
  onScreenChange?: (up: boolean) => void;
  /** Tests only: the call screen's level meter and Reduce Motion. */
  levelDeps?: LevelMeterDeps;
  reducedMotion?: boolean;
}

/**
 * Talk with the Dispatcher (experimental voice). Shown only while the voice
 * flag is on, and it follows the flag as it is saved: turning it off ends a
 * call and says so. While a microphone track is live, "Microphone on" shows
 * beside the button, and nothing else can turn it off.
 */
export function VoiceControls({ deps, poppedOut = false, disclosure, ...screen }: Props) {
  const on = useVoiceFlag();
  const [turnedOff, setTurnedOff] = useState(false);
  const wasOn = useRef(false);
  useEffect(() => {
    if (on) { wasOn.current = true; setTurnedOff(false); }
    else if (on === false && wasOn.current) { wasOn.current = false; setTurnedOff(true); }
  }, [on]);
  if (on) return <VoiceCallControls deps={deps} poppedOut={poppedOut} disclosure={disclosure} screen={screen} />;
  if (!turnedOff) return null;
  return (
    <div className="flex flex-shrink-0 items-center gap-3 px-7 py-1.5 border-b border-surface-0" data-testid="voice-controls">
      <span className="text-xs text-ctp-subtext0" role="status" data-testid="voice-turned-off">Voice was turned off.</span>
    </div>
  );
}

/** Minutes for the usage line: none at all is "0 min", any use under a minute is "<1 min". */
export function usageMinutes(minutes: number): string {
  if (minutes > 0 && minutes < 0.5) return '<1 min';
  return `${Math.round(minutes)} min`;
}

/** Read today's use again this often while a call is live. */
const USAGE_REFRESH_MS = 30_000;

/**
 * Today's voice minutes and estimated cost, from main: read when the controls
 * show, when a call starts or ends, and every 30 s while one is live. For
 * display only; null until read, or if it can't be.
 */
function useVoiceUsage(phase: VoicePhase): VoiceUsageToday | null {
  const [usage, setUsage] = useState<VoiceUsageToday | null>(null);
  useEffect(() => {
    let live = true;
    const read = () => {
      Promise.resolve()
        .then(() => window.clubhouse.voice.getUsage())
        .then((u) => { if (live) setUsage(isVoiceUsageToday(u) ? u : null); })
        // telemetry-exempt: the estimate is display only; without it the line is hidden.
        .catch(() => { if (live) setUsage(null); });
    };
    if (phase === 'starting') return () => { live = false; };
    read();
    const timer = phase === 'live' ? setInterval(read, USAGE_REFRESH_MS) : null;
    return () => { live = false; if (timer) clearInterval(timer); };
  }, [phase]);
  return usage;
}

type ScreenProps = Pick<Props, 'approvals' | 'onScreenChange' | 'levelDeps' | 'reducedMotion'>;

/**
 * Whether the call screen shows: from the start of a call until the person
 * hides it, hangs up, or closes it after the call ended some other way.
 */
type ScreenState = 'closed' | 'shown' | 'hidden' | 'ended';

function VoiceCallControls({ deps, poppedOut, disclosure, screen }: { deps?: () => VoiceCallDeps; poppedOut: boolean; disclosure?: VoiceDisclosureStore; screen: ScreenProps }) {
  const audio = useRef<HTMLAudioElement | null>(null);
  const { state, start, stop: stopCall, setMuted } = useVoiceCall(deps ?? (() => browserVoiceDeps(() => audio.current)));
  const { phase, micLive, muted, error, mode, remote } = state;

  const [shown, setShown] = useState<ScreenState>('closed');
  const [callSince, setCallSince] = useState(0);
  const hungUp = useRef(false);
  const previous = useRef<VoicePhase>(phase);
  const showCall = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const was = previous.current;
    previous.current = phase;
    if (was === 'idle' && phase !== 'idle') {
      hungUp.current = false;
      // Transcript notes from this call on; a little slack for main's clock and the start itself.
      setCallSince(Date.now() - 1_000);
      setShown('shown');
    } else if (was !== 'idle' && phase === 'idle') {
      // Ended by the person: the screen goes. Ended any other way while it showed: it says so until closed.
      setShown((s) => (s === 'shown' && !hungUp.current ? 'ended' : 'closed'));
    }
  }, [phase]);
  const stop = () => { hungUp.current = true; stopCall(); };
  // While the call screen is up, everything behind it is inert (the view's chat, this bar): Tab stays on the screen.
  const screenUp = shown === 'shown' || shown === 'ended';
  const onScreenChange = screen.onScreenChange;
  useEffect(() => {
    onScreenChange?.(screenUp);
  }, [screenUp, onScreenChange]);
  // Going away with the screen up: what was behind it comes back.
  useEffect(() => () => onScreenChange?.(false), [onScreenChange]);
  const hide = () => {
    setShown('hidden');
    requestAnimationFrame(() => showCall.current?.focus());
  };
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

  const usage = useVoiceUsage(phase);
  const shownError = disclosureError ?? error;
  return (
    <div className="flex flex-shrink-0 items-center gap-3 px-7 py-1.5 border-b border-surface-0" data-testid="voice-controls">
      {/* Under the call screen the bar can't be reached: the screen has its own hang-up and microphone indicator. */}
      <div className="contents" inert={screenUp} data-testid="voice-bar">
      {poppedOut && <span className="text-xs text-ctp-subtext0" data-testid="voice-popout-note">What you say shows in the Dispatcher&apos;s own window.</span>}
      {phase === 'idle' ? (
        <Button onClick={begin} data-testid="voice-start">Talk to the Dispatcher</Button>
      ) : (
        <Button onClick={stop} data-testid="voice-stop">{phase === 'starting' ? 'Cancel' : 'Stop talking'}</Button>
      )}
      {phase === 'starting' && <span className="text-xs text-ctp-subtext0" role="status">Connecting</span>}
      {phase !== 'idle' && shown === 'hidden' && (
        <Button ref={showCall} kind="quiet" onClick={() => setShown('shown')} data-testid="voice-show-call">Show call</Button>
      )}
      {micLive && (
        <span className="flex items-center gap-1.5 text-xs text-ctp-text" role="status" data-testid="voice-mic-indicator">
          <span className="w-2 h-2 rounded-full bg-ctp-red" aria-hidden="true" />
          {muted ? 'Microphone on, muted' : 'Microphone on'}
        </span>
      )}
      {/* Muted with the call screen hidden: unmuting doesn't need the screen back. */}
      {micLive && muted && shown === 'hidden' && (
        <Button kind="quiet" onClick={() => setMuted(false)} data-testid="voice-unmute">Unmute</Button>
      )}
      {shownError && phase === 'idle' && <span className="text-xs text-ctp-error" role="alert" data-testid="voice-error">{shownError}</span>}
      {usage && (
        <span className="ml-auto text-xs text-ctp-subtext0 tabular-nums" data-testid="voice-usage">
          Today: {usageMinutes(usage.minutes)}, about ${usage.dollars.toFixed(2)}
        </span>
      )}
      </div>
      <audio ref={audio} autoPlay hidden data-testid="voice-audio" />
      <VoiceDisclosure open={asking} onAccept={accept} onCancel={() => setAsking(false)} />
      {(shown === 'shown' || shown === 'ended') && (
        <CallScreen
          status={shown === 'ended' ? 'ended' : phase === 'starting' ? 'connecting' : mode === 'standby' ? 'standby' : 'active'}
          remote={remote}
          micLive={micLive}
          muted={muted}
          onToggleMute={() => setMuted(!muted)}
          since={callSince}
          endedMessage={shown === 'ended' ? shownError : null}
          approvals={shown === 'shown' ? screen.approvals?.(hide) : undefined}
          onHangUp={stop}
          onHide={hide}
          onClose={() => setShown('closed')}
          levelDeps={screen.levelDeps}
          reducedMotion={screen.reducedMotion}
        />
      )}
    </div>
  );
}

type CallScreenProps = Omit<VoiceCallOverlayProps, 'agent' | 'name' | 'transcript'> & { since: number };

/** The call screen for this computer's Dispatcher: its avatar and colour, and this call's transcript from its chat. */
function CallScreen(props: CallScreenProps) {
  const agentId = useDispatcherAgentId();
  return agentId ? <DispatcherCallScreen agentId={agentId} {...props} /> : <VoiceCallOverlay agent={null} name="Dispatcher" transcript={[]} {...props} />;
}

function DispatcherCallScreen({ agentId, since, ...props }: CallScreenProps & { agentId: string }) {
  const agent = useAgentStore((s) => s.agents[agentId]) ?? null;
  const dispatcher = useDispatcherStore((s) => s.state);
  // The same part of the chat the chat view reads, so showing the call never reloads it.
  useChatTranscript(agentId, CHAT_TRANSCRIPT_TAIL);
  const items = useChatStore((s) => s.agents[agentId]?.items);
  const transcript = useMemo(() => voiceTranscript(items, since), [items, since]);
  const name = agent ? dispatcherAgentDisplayName(agent.id, agent.name, dispatcher) : dispatcher?.config?.name || 'Dispatcher';
  return <VoiceCallOverlay agent={agent} name={name} transcript={transcript} {...props} />;
}
