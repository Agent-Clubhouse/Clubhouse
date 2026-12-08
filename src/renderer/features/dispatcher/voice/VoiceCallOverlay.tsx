/**
 * The call screen over the Dispatcher view while a voice call is on: the
 * Dispatcher's avatar inside an activity ring in its own colour, the call's
 * state, a hang-up, the transcript of both sides, and, under the avatar, a
 * slot for anything waiting on the person (the Dispatcher view fills it with
 * its own approval cards).
 *
 * The ring follows how loud the Dispatcher's voice is (useAudioLevel), with
 * two faint audio rings outside it. With Reduce Motion nothing moves: the
 * ring changes weight while the Dispatcher speaks instead.
 *
 * Nothing in this file answers anything: the approvals slot is rendered as
 * given, and the voice session has no way into it.
 */
import { useEffect, useRef, type ReactNode } from 'react';
import type { Agent } from '../../../../shared/types';
import { getAgentColorHex } from '../../../../shared/name-generator';
import { agentInitials, initialsTextColor } from '../../../../shared/agent-avatar';
import { AgentAvatar } from '../../agents/AgentAvatar';
import { Button } from '../../../components/Button';
import { useAudioLevel, usePrefersReducedMotion, type LevelMeterDeps } from './useAudioLevel';
import type { TranscriptLine } from './voice-transcript';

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
  /** Why the call ended, when it didn't end by the person's own hang-up. */
  endedMessage?: string | null;
  onHangUp: () => void;
  /** Back to the chat; the call goes on. */
  onHide: () => void;
  /** After the call ended: dismiss the screen. */
  onClose: () => void;
  /** Tests only: the level meter's WebAudio and frame clock, and the Reduce Motion setting. */
  levelDeps?: LevelMeterDeps;
  reducedMotion?: boolean;
}

/** The ring grows at most this much at full level; the audio rings more. */
const RING_GROW = 0.12;
const WAVE_GROW = [0.3, 0.55];

export function VoiceCallOverlay({
  status, agent, name, remote, transcript, approvals, endedMessage, onHangUp, onHide, onClose, levelDeps, reducedMotion,
}: VoiceCallOverlayProps) {
  const systemReduce = usePrefersReducedMotion();
  const reduce = reducedMotion ?? systemReduce;
  const color = getAgentColorHex(agent?.color);
  const ring = useRef<HTMLDivElement>(null);
  const waves = useRef<Array<HTMLDivElement | null>>([]);
  const reduceRef = useRef(reduce);
  reduceRef.current = reduce;
  const live = status === 'active' || status === 'standby';

  // Drawn straight to the DOM each frame: React re-renders only when speaking starts or stops.
  const draw = (level: number) => {
    const still = reduceRef.current;
    if (ring.current) ring.current.style.transform = still ? '' : `scale(${1 + level * RING_GROW})`;
    waves.current.forEach((wave, i) => {
      if (!wave) return;
      wave.style.transform = still ? '' : `scale(${1 + level * WAVE_GROW[i]})`;
      wave.style.opacity = still ? '0' : String(Math.min(0.35, level * 0.6) / (i + 1));
    });
  };
  const speaking = useAudioLevel(live ? remote : null, draw, levelDeps) && live;
  // Turning Reduce Motion on puts the ring back at rest at once.
  useEffect(() => { draw(0); }, [reduce]);

  const region = useRef<HTMLDivElement>(null);
  useEffect(() => { region.current?.focus({ preventScroll: true }); }, []);

  const log = useRef<HTMLOListElement>(null);
  const lastLine = transcript[transcript.length - 1]?.id;
  useEffect(() => {
    const el = log.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lastLine]);

  // Reduce Motion: a static change of weight and strength while speaking, no movement.
  const ringWidth = reduce && speaking ? 4 : 2;
  const ringOpacity = status === 'standby' || status === 'connecting' || status === 'ended' ? 0.4 : reduce && !speaking ? 0.6 : 1;

  return (
    <div
      ref={region}
      tabIndex={-1}
      role="region"
      aria-label={`Voice call with ${name}`}
      className="absolute inset-0 z-20 flex flex-col bg-ctp-base focus:outline-none"
      data-testid="voice-call-overlay"
      data-status={status}
    >
      <div className="flex flex-shrink-0 items-center gap-2 px-7 py-2 border-b border-surface-0">
        <span className="text-sm text-ctp-text font-medium truncate">{name}</span>
        <span className="text-xs text-ctp-subtext0" role="status" data-testid="voice-call-status">{STATUS_TEXT[status]}</span>
        <div className="ml-auto flex items-center gap-2">
          {status === 'ended' ? (
            <Button onClick={onClose} data-testid="voice-call-close">Close</Button>
          ) : (
            <>
              <Button kind="quiet" onClick={onHide} data-testid="voice-call-hide">Show chat</Button>
              <Button kind="danger" onClick={onHangUp} data-testid="voice-call-hang-up">{status === 'connecting' ? 'Cancel' : 'Hang up'}</Button>
            </>
          )}
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto flex flex-col items-center gap-5 px-7 pt-10 pb-4">
        <div
          className="relative w-32 h-32 flex-shrink-0 flex items-center justify-center"
          data-testid="voice-call-ring"
          data-motion={reduce ? 'reduced' : 'full'}
          data-speaking={speaking ? 'true' : 'false'}
          data-ring-color={color}
          aria-hidden="true"
        >
          {!reduce && WAVE_GROW.map((_, i) => (
            <div
              key={i}
              ref={(el) => { waves.current[i] = el; }}
              className="absolute inset-0 rounded-full transition-transform duration-75 ease-linear"
              style={{ border: `1px solid ${color}`, opacity: 0 }}
              data-testid="voice-call-wave"
            />
          ))}
          <div
            ref={ring}
            className={`absolute inset-0 rounded-full ${reduce ? '' : 'transition-transform duration-75 ease-linear'}`}
            style={{ border: `${ringWidth}px solid ${color}`, opacity: ringOpacity }}
            data-testid="voice-call-ring-stroke"
          />
          {agent ? <AgentAvatar agent={agent} size="xl" /> : (
            <div className="w-24 h-24 rounded-full flex items-center justify-center text-3xl font-bold" style={{ backgroundColor: color, color: initialsTextColor(color) }}>
              {agentInitials(name)}
            </div>
          )}
        </div>

        {approvals && <div className="w-full max-w-md" data-testid="voice-call-approvals">{approvals}</div>}

        {status === 'ended' && endedMessage && (
          <p className="text-xs text-ctp-error text-center max-w-md" role="alert" data-testid="voice-call-ended-message">{endedMessage}</p>
        )}

        <section className="w-full max-w-xl flex-1 min-h-[6rem] flex flex-col" aria-label="Call transcript">
          {transcript.length === 0 && live && (
            <p className="text-xs text-ctp-overlay1 text-center">What you and {name} say shows here.</p>
          )}
          <ol
            ref={log}
            role="log"
            aria-live="polite"
            aria-relevant="additions"
            className="flex flex-col gap-2 overflow-y-auto text-sm"
            data-testid="voice-call-transcript"
          >
            {transcript.map((line) => (
              <li key={line.id} className="flex flex-col gap-0.5" data-speaker={line.speaker}>
                <span className="text-xs text-ctp-subtext0">{line.speaker === 'person' ? 'You' : name}</span>
                <span className="text-ctp-text whitespace-pre-wrap break-words">{line.text}</span>
              </li>
            ))}
          </ol>
        </section>
      </div>
    </div>
  );
}
