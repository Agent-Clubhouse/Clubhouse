/**
 * The call screen over the Dispatcher view while a voice call is on: the
 * Dispatcher's avatar inside an activity ring in its own colour, the call's
 * state, a hang-up, the transcript of both sides, and, under the avatar, a
 * slot for anything waiting on the person (the Dispatcher view fills it with
 * its own approval cards).
 *
 * The avatar sits in the cosmic call indicator (#5173), which follows how
 * loud the Dispatcher's voice is (useAudioLevel) and slows to its Reduce
 * Motion cadence when asked.
 *
 * Nothing in this file answers anything: the approvals slot is rendered as
 * given, and the voice session has no way into it.
 */
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import type { Agent } from '../../../../shared/types';
import { getAgentColorHex } from '../../../../shared/name-generator';
import { Button } from '../../../components/Button';
import { CallControlButton } from './CallControlButton';
import { useCallScreenFocus } from './useCallScreenFocus';
import { MicIcon, MicOffIcon, PhoneHangUpIcon, PlusIcon } from '../../agents/chat/icons';
import { useAudioLevel, usePrefersReducedMotion, type LevelMeterDeps } from './useAudioLevel';
import type { TranscriptLine } from './voice-transcript';
import { TranscriptText } from './TranscriptText';
import { VoiceCallTimer } from './VoiceCallTimer';
import { CallIndicator } from './indicator/CallIndicator';

export type VoiceCallStatus = 'connecting' | 'active' | 'standby' | 'ended';

const STATUS_TEXT: Record<VoiceCallStatus, string> = {
  connecting: 'Connecting',
  active: 'On call',
  standby: 'Standby, listening for you',
  ended: 'Call ended',
};

export interface VoiceCallOverlayProps {
  status: VoiceCallStatus;
  /** The Dispatcher's agent record: its avatar and colour. */
  agent: Agent | null;
  name: string;
  /** The Dispatcher's voice, for the ring. */
  remote: MediaStream | null;
  transcript: TranscriptLine[];
  /** What waits on the person, rendered under the avatar as given. */
  approvals?: ReactNode;
  /** A microphone track is live. */
  micLive?: boolean;
  /** Connected, but the voice has not spoken yet: the screen says "Getting ready". */
  gettingReady?: boolean;
  /** The ready chime is on, and a way to turn it on or off. */
  chime?: boolean;
  onToggleChime?: () => void;
  /** The person muted the call (the track stays live, disabled). */
  muted?: boolean;
  /** Mute or unmute. Never touches anything but the microphone track. */
  onToggleMute?: () => void;
  /** Why the call ended, when it didn't end by the person's own hang-up. */
  endedMessage?: string | null;
  /** A live call's problem to say under the picture (a group call whose status stopped updating). */
  liveAlert?: string | null;
  /** Add another agent to this call (experimental group calls). No button without it. */
  onAdd?: () => void;
  /** The list and confirmation for adding one, shown in place of the picture and transcript. */
  addPanel?: ReactNode;
  onHangUp: () => void;
  /** Back to the chat; the call goes on. */
  onHide: () => void;
  /** After the call ended: dismiss the screen. */
  onClose: () => void;
  /** Tests only: the level meter's WebAudio and frame clock, and the Reduce Motion setting. */
  levelDeps?: LevelMeterDeps;
  reducedMotion?: boolean;
}

export function VoiceCallOverlay({
  status, agent, name, remote, transcript, approvals, gettingReady = false, chime = true, onToggleChime, micLive = false, muted = false, onToggleMute, endedMessage, liveAlert, onAdd, addPanel, onHangUp, onHide, onClose, levelDeps, reducedMotion,
}: VoiceCallOverlayProps) {
  const systemReduce = usePrefersReducedMotion();
  const reduce = reducedMotion ?? systemReduce;
  const color = getAgentColorHex(agent?.color);
  const live = status === 'active' || status === 'standby';

  // The voice's level goes to the indicator each frame through a ref: React re-renders only when speaking starts or stops.
  const level = useRef(0);
  const speaking = useAudioLevel(live ? remote : null, (l) => { level.current = l; }, levelDeps) && live;

  const { region, onKeyDown } = useCallScreenFocus();

  // The transcript follows its end, as lines arrive and as the last one grows, until the person scrolls up.
  const log = useRef<HTMLOListElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    const el = log.current;
    if (el && following.current) el.scrollTop = el.scrollHeight;
  }, [transcript, addPanel]);
  const onLogScroll = () => {
    const el = log.current;
    if (el) following.current = el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_SLACK_PX;
  };

  return (
    <div
      ref={region}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      role="region"
      aria-label={`Voice call with ${name}`}
      className="absolute inset-0 z-20 flex flex-col bg-ctp-base focus:outline-none"
      data-testid="voice-call-overlay"
      data-status={status}
    >
      <div className="flex flex-shrink-0 items-center gap-2 px-7 py-2 border-b border-surface-0">
        <span className="text-sm text-ctp-text font-medium truncate">{name}</span>
        <span className="text-xs text-ctp-subtext0 flex items-center gap-1.5" role="status" aria-busy={gettingReady} data-testid="voice-call-status">
          {gettingReady && live && (
            <span
              className={`w-1.5 h-1.5 rounded-full bg-ctp-subtext0 ${reduce ? '' : 'animate-pulse'}`}
              aria-hidden="true"
              data-testid="voice-call-getting-ready-dot"
            />
          )}
          {gettingReady && live ? 'Getting ready' : STATUS_TEXT[status]}
        </span>
        <VoiceCallTimer />
        {/* The bar's indicator is under this screen, so the screen shows its own while a microphone track is live. */}
        {micLive && (
          <span className="flex items-center gap-1.5 text-xs text-ctp-text" role="status" data-testid="voice-call-mic-indicator">
            <span className="w-2 h-2 rounded-full bg-ctp-red" aria-hidden="true" />
            {muted ? 'Microphone on, muted' : 'Microphone on'}
          </span>
        )}
        {status !== 'ended' && (
          <div className="ml-auto flex items-center gap-1">
            {onToggleChime && (
              <Button kind="quiet" onClick={onToggleChime} aria-pressed={chime} data-testid="voice-call-chime">
                {chime ? 'Ready sound on' : 'Ready sound off'}
              </Button>
            )}
            <Button kind="quiet" onClick={onHide} data-testid="voice-call-hide">Show chat</Button>
          </div>
        )}
      </div>

      <div className="flex-1 min-h-0 overflow-x-hidden overflow-y-auto flex flex-col items-center gap-4 pt-2 pb-4">
        {/* The cosmic v2 indicator stage: full pane width, transparent over the call pane, scaling cleanly with window height. */}
        {!addPanel && <div
          className="w-full h-[clamp(13rem,42vh,25rem)] flex-shrink-0 pointer-events-none select-none"
          data-testid="voice-call-ring"
          data-motion={reduce ? 'reduced' : 'full'}
          data-speaking={speaking ? 'true' : 'false'}
          data-ring-color={color}
          // The screen already announces the call's status and the mute; the indicator's own region would say it twice.
          aria-hidden="true"
        >
          <CallIndicator agent={agent} name={name} status={status} speaking={speaking} muted={muted && status !== 'ended'} reducedMotion={reduce} getLevel={() => level.current} />
        </div>}

        {status !== 'ended' && liveAlert && <p className="text-xs text-ctp-error text-center max-w-md px-7" role="alert" data-testid="voice-call-live-alert">{liveAlert}</p>}

        {approvals && <div className="w-full max-w-md px-7" data-testid="voice-call-approvals">{approvals}</div>}

        {status === 'ended' && endedMessage && (
          <p className="text-xs text-ctp-error text-center max-w-md px-7" role="alert" data-testid="voice-call-ended-message">{endedMessage}</p>
        )}

        {addPanel}

        {!addPanel && <section className="w-full max-w-xl px-7 flex-1 min-h-[6rem] overflow-hidden flex flex-col" aria-label="Call transcript">
          {transcript.length === 0 && live && (
            <p className="text-xs text-ctp-overlay1 text-center">What you and {name} say shows here.</p>
          )}
          <ol
            ref={log}
            onScroll={onLogScroll}
            role="log"
            aria-live="polite"
            aria-relevant="additions"
            className="flex-1 min-h-0 flex flex-col gap-2 overflow-y-auto text-sm"
            data-testid="voice-call-transcript"
          >
            {transcript.map((line) => (
              <li key={line.id} className="flex flex-col gap-0.5" data-speaker={line.speaker}>
                <span className="text-xs text-ctp-subtext0">{line.speaker === 'person' ? 'You' : name}</span>
                {line.speaker === 'person'
                  ? <span className="text-ctp-text whitespace-pre-wrap break-words">{line.text}</span>
                  : <TranscriptText text={line.text} />}
              </li>
            ))}
          </ol>
        </section>}
      </div>

      {/* Phone-style controls at the bottom, after everything above them in Tab order (the approval card comes first). */}
      <div className="flex flex-shrink-0 items-start justify-center gap-10 px-7 pt-4 pb-6 border-t border-surface-0" data-testid="voice-call-controls">
        {status === 'ended' ? (
          <Button onClick={onClose} data-testid="voice-call-close">Close</Button>
        ) : (
          <>
            {live && (
              <CallControlButton
                onClick={onToggleMute}
                aria-pressed={muted}
                tone={muted ? 'pressed' : 'plain'}
                icon={muted ? <MicOffIcon size={28} /> : <MicIcon size={28} />}
                label={muted ? 'Unmute' : 'Mute'}
                data-testid="voice-call-mute"
              />
            )}
            {live && onAdd && (
              <CallControlButton onClick={onAdd} aria-expanded={!!addPanel} icon={<PlusIcon size={28} />} label="Add" data-testid="voice-call-add" />
            )}
            <CallControlButton
              onClick={onHangUp}
              tone="end"
              icon={<PhoneHangUpIcon size={30} />}
              label={status === 'connecting' ? 'Cancel' : 'Hang up'}
              data-testid="voice-call-hang-up"
            />
          </>
        )}
      </div>
    </div>
  );
}

/** Within this of the end counts as at the end. */
const FOLLOW_SLACK_PX = 24;
