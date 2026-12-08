/**
 * The call, small, in the bottom-right of the window (#5158): shown while a
 * call is on and its full screen isn't, so a person can open any view and
 * keep talking. The Dispatcher's avatar inside an activity ring in its own
 * colour, the call's status and time, mute, hang-up and expand.
 *
 * Pending approvals only show as a count ("1 approval"): nothing here answers
 * one. Expand brings back the call screen, where the cards are.
 *
 * With Reduce Motion the ring stays still and changes weight while the
 * Dispatcher speaks.
 */
import { useEffect, useRef } from 'react';
import { getAgentColorHex } from '../../../../shared/name-generator';
import { agentInitials, initialsTextColor } from '../../../../shared/agent-avatar';
import { AgentAvatar } from '../../agents/AgentAvatar';
import { useAgentStore } from '../../../stores/agentStore';
import { dispatcherAgentDisplayName, useDispatcherAgentId, useDispatcherStore } from '../dispatcherStore';
import { useAudioLevel, usePrefersReducedMotion, type LevelMeterDeps } from './useAudioLevel';
import { CALL_STATUS_TEXT, VoiceCallTimer, useVoiceCallStatus } from './VoiceCallTimer';
import { callScreenShowing, useVoiceCallStore, voiceCall, type VoiceCallShellState } from './voiceCallStore';

/** The pill shows while a call is on (or just ended some other way) and its full screen doesn't. */
export function pillShowing(s: VoiceCallShellState): boolean {
  return !callScreenShowing(s) && (s.call.phase !== 'idle' || s.screen === 'ended');
}

interface Props {
  /** Approvals and questions waiting on the person in the Dispatcher chat, counted outside voice. */
  pending: number;
  /** Bring the full call screen back: the host opens the Dispatcher view. */
  onExpand: () => void;
  /** Tests only: the ring's WebAudio and frame clock, and the Reduce Motion setting. */
  levelDeps?: LevelMeterDeps;
  reducedMotion?: boolean;
}

const RING_GROW = 0.18;

const icon = (d: string) => (
  <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);
const MIC = 'M9 6a3 3 0 0 1 6 0v5a3 3 0 0 1-6 0zM5 11a7 7 0 0 0 14 0M12 18v3';
const MIC_OFF = 'M15 10V6a3 3 0 0 0-5.7-1.3M9 9v2a3 3 0 0 0 5 2.2M5 11a7 7 0 0 0 11 5.7M19 11a7 7 0 0 1-.6 2.8M12 18v3M4 4l16 16';
const HANG_UP = 'M3 14c5-4.5 13-4.5 18 0l-2.5 3-3.5-1.5v-2.5a10 10 0 0 0-6 0v2.5L5.5 17z';
const EXPAND = 'M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7';
const CLOSE = 'M6 6l12 12M18 6L6 18';

const button = 'w-8 h-8 flex-shrink-0 rounded-full grid place-items-center focus:outline-none focus-visible:ring-2 focus-visible:ring-ctp-accent';

export function VoiceCallPill({ pending, onExpand, levelDeps, reducedMotion }: Props) {
  const showing = useVoiceCallStore(pillShowing);
  if (!showing) return null;
  return <Pill pending={pending} onExpand={onExpand} levelDeps={levelDeps} reducedMotion={reducedMotion} />;
}

function Pill({ pending, onExpand, levelDeps, reducedMotion }: Props) {
  const status = useVoiceCallStatus();
  const muted = useVoiceCallStore((s) => s.call.muted);
  const remote = useVoiceCallStore((s) => s.call.remote);
  const error = useVoiceCallStore((s) => s.call.error);
  const focusPill = useVoiceCallStore((s) => s.focusPill);
  const agentId = useDispatcherAgentId();
  const agent = useAgentStore((s) => (agentId ? s.agents[agentId] : undefined)) ?? null;
  const dispatcher = useDispatcherStore((s) => s.state);
  const name = agent ? dispatcherAgentDisplayName(agent.id, agent.name, dispatcher) : dispatcher?.config?.name || 'Dispatcher';
  const color = getAgentColorHex(agent?.color);

  const systemReduce = usePrefersReducedMotion();
  const reduce = reducedMotion ?? systemReduce;
  const reduceRef = useRef(reduce);
  reduceRef.current = reduce;
  const ring = useRef<HTMLDivElement>(null);
  const live = status === 'active' || status === 'standby';
  const speaking = useAudioLevel(live ? remote : null, (level) => {
    if (ring.current) ring.current.style.transform = reduceRef.current ? '' : `scale(${1 + level * RING_GROW})`;
  }, levelDeps) && live;
  useEffect(() => { if (ring.current && reduce) ring.current.style.transform = ''; }, [reduce]);

  // After Show chat, focus lands here rather than nowhere.
  const expand = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!focusPill) return;
    (expand.current ?? close.current)?.focus();
    voiceCall.pillFocused();
  }, [focusPill]);

  const ended = status === 'ended';
  const ringWidth = reduce && speaking ? 3 : 2;
  const ringOpacity = !live ? 0.4 : reduce && !speaking ? 0.6 : 1;

  return (
    <div
      role="region"
      aria-label={`Voice call with ${name}`}
      className="fixed bottom-4 right-4 z-30 flex items-center gap-2.5 pl-2 pr-2 py-2 rounded-full border border-surface-1 bg-ctp-mantle shadow-md max-w-[min(420px,calc(100vw-2rem))]"
      data-testid="voice-call-pill"
      data-status={status}
    >
      <div
        className="relative w-10 h-10 flex-shrink-0 grid place-items-center"
        data-testid="voice-call-pill-ring"
        data-motion={reduce ? 'reduced' : 'full'}
        data-speaking={speaking ? 'true' : 'false'}
        data-ring-color={color}
        aria-hidden="true"
      >
        <div
          ref={ring}
          className={`absolute inset-0 rounded-full ${reduce ? '' : 'transition-transform duration-75 ease-linear'}`}
          style={{ border: `${ringWidth}px solid ${color}`, opacity: ringOpacity }}
        />
        {agent ? <AgentAvatar agent={agent} size="sm" /> : (
          <div className="w-8 h-8 rounded-full grid place-items-center text-xs font-bold" style={{ backgroundColor: color, color: initialsTextColor(color) }}>
            {agentInitials(name)}
          </div>
        )}
      </div>

      <div className="min-w-0 flex flex-col">
        <span className="text-xs text-ctp-text font-medium truncate">{name}</span>
        <span className="flex items-center gap-1.5 text-xs text-ctp-subtext0 whitespace-nowrap">
          <span role="status" data-testid="voice-call-pill-status">{CALL_STATUS_TEXT[status]}</span>
          <VoiceCallTimer />
          {muted && !ended && <span data-testid="voice-call-pill-muted">Muted</span>}
        </span>
        {ended && error && <span className="text-xs text-ctp-error truncate" role="alert" data-testid="voice-call-pill-ended-message">{error}</span>}
        {!ended && pending > 0 && (
          <span className="text-xs text-ctp-text" data-testid="voice-call-pill-pending">
            {pending} {pending === 1 ? 'approval' : 'approvals'}
          </span>
        )}
      </div>

      {ended ? (
        <button ref={close} type="button" onClick={voiceCall.close} aria-label="Close" title="Close" className={`${button} text-ctp-subtext1 hover:bg-surface-0`} data-testid="voice-call-pill-close">
          {icon(CLOSE)}
        </button>
      ) : (
        <span className="flex items-center gap-1 flex-shrink-0">
          <button
            type="button"
            onClick={() => voiceCall.setMuted(!muted)}
            aria-label="Mute"
            aria-pressed={muted}
            title={muted ? 'Unmute' : 'Mute'}
            className={`${button} ${muted ? 'bg-surface-1 text-ctp-text' : 'text-ctp-subtext1 hover:bg-surface-0'}`}
            data-testid="voice-call-pill-mute"
          >
            {icon(muted ? MIC_OFF : MIC)}
          </button>
          <button
            type="button"
            onClick={voiceCall.hangUp}
            aria-label={status === 'connecting' ? 'Cancel call' : 'Hang up'}
            title={status === 'connecting' ? 'Cancel call' : 'Hang up'}
            className={`${button} bg-ctp-red text-ctp-base hover:opacity-90`}
            data-testid="voice-call-pill-hang-up"
          >
            {icon(HANG_UP)}
          </button>
          <button
            ref={expand}
            type="button"
            onClick={() => { voiceCall.show(); onExpand(); }}
            aria-label="Open call screen"
            title="Open call screen"
            className={`${button} text-ctp-subtext1 hover:bg-surface-0`}
            data-testid="voice-call-pill-expand"
          >
            {icon(EXPAND)}
          </button>
        </span>
      )}
    </div>
  );
}
