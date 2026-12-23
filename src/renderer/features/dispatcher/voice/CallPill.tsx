import { useEffect, useRef, type ReactNode } from 'react';
import type { Agent } from '../../../../shared/types';
import { getAgentColorHex } from '../../../../shared/name-generator';
import { useAudioLevel, usePrefersReducedMotion, type LevelMeterDeps } from './useAudioLevel';
import { CallIndicator, type CallIndicatorStatus } from './indicator/CallIndicator';

interface Props {
  /** Test id of the pill and its texts; the remote pill's buttons have their own. */
  id: string;
  buttonId?: string;
  machine?: string;
  /** The region's name for a screen reader. */
  label: string;
  name: string;
  /** Whose avatar it shows, when that isn't `name`: a group call shows the Dispatcher's. */
  avatarName?: string;
  agent: Agent | null;
  status: CallIndicatorStatus;
  statusText: string;
  timer?: ReactNode;
  muted: boolean;
  /** The voice, for the ring. */
  remote: MediaStream | null;
  /** Why the call ended, when the person didn't end it. */
  error: string | null;
  /** What waits on the person. */
  note?: ReactNode;
  hangUpLabel: string;
  expandLabel: string;
  focusPill: boolean;
  onFocused: () => void;
  onSetMuted: (muted: boolean) => void;
  onHangUp: () => void;
  onExpand: () => void;
  onClose: () => void;
  /** Tests only: the ring's WebAudio and frame clock, and the Reduce Motion setting. */
  levelDeps?: LevelMeterDeps;
  reducedMotion?: boolean;
}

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

/** The floating pill of a call, on this computer's Dispatcher or a paired computer's. */
export function CallPill({
  id, buttonId = id, machine, label, name, avatarName = name, agent, status, statusText, timer, muted, remote, error, note,
  hangUpLabel, expandLabel, focusPill, onFocused, onSetMuted, onHangUp, onExpand, onClose, levelDeps, reducedMotion,
}: Props) {
  const systemReduce = usePrefersReducedMotion();
  const reduce = reducedMotion ?? systemReduce;
  const live = status === 'active' || status === 'standby';
  // The voice's level goes to the indicator each frame through a ref.
  const level = useRef(0);
  const speaking = useAudioLevel(live ? remote : null, (l) => { level.current = l; }, levelDeps) && live;

  // After Show chat, focus lands here rather than nowhere.
  const expand = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!focusPill) return;
    (expand.current ?? close.current)?.focus();
    onFocused();
  }, [focusPill, onFocused]);

  const ended = status === 'ended';
  const color = getAgentColorHex(agent?.color);
  const hangUp = status === 'connecting' ? 'Cancel call' : hangUpLabel;

  return (
    <div
      role="region"
      aria-label={label}
      className="fixed bottom-4 right-4 z-30 flex items-center gap-2.5 pl-2 pr-2 py-2 rounded-full border border-surface-1 bg-ctp-mantle shadow-md max-w-[min(420px,calc(100vw-2rem))]"
      data-testid={id}
      data-machine={machine}
      data-status={status}
    >
      {/* The cosmic indicator (#5173), compact size: 56px, above its 48px minimum. */}
      <div
        className="w-14 h-14 flex-shrink-0"
        data-testid={`${id}-ring`}
        data-motion={reduce ? 'reduced' : 'full'}
        data-speaking={speaking ? 'true' : 'false'}
        data-ring-color={color}
        // The pill already announces the call's status and the mute; the indicator's own region would say it twice.
        aria-hidden="true"
      >
        <CallIndicator agent={agent} name={avatarName} status={status} speaking={speaking} muted={muted && !ended} reducedMotion={reduce} getLevel={() => level.current} />
      </div>

      <div className="min-w-0 flex flex-col">
        <span className="text-xs text-ctp-text font-medium truncate">{name}</span>
        <span className="flex items-center gap-1.5 text-xs text-ctp-subtext0 whitespace-nowrap">
          <span role="status" data-testid={`${id}-status`}>{statusText}</span>
          {timer}
          {muted && !ended && <span data-testid={`${id}-muted`}>Muted</span>}
        </span>
        {ended && error && <span className="text-xs text-ctp-error truncate" role="alert" data-testid={`${id}-ended-message`}>{error}</span>}
        {!ended && note}
      </div>

      {ended ? (
        <button ref={close} type="button" onClick={onClose} aria-label="Close" title="Close" className={`${button} text-ctp-subtext1 hover:bg-surface-0`} data-testid={`${buttonId}-close`}>
          {icon(CLOSE)}
        </button>
      ) : (
        <span className="flex items-center gap-1 flex-shrink-0">
          <button
            type="button"
            onClick={() => onSetMuted(!muted)}
            aria-label="Mute"
            aria-pressed={muted}
            title={muted ? 'Unmute' : 'Mute'}
            className={`${button} ${muted ? 'bg-surface-1 text-ctp-text' : 'text-ctp-subtext1 hover:bg-surface-0'}`}
            data-testid={`${buttonId}-mute`}
          >
            {icon(muted ? MIC_OFF : MIC)}
          </button>
          <button
            type="button"
            onClick={onHangUp}
            aria-label={hangUp}
            title={hangUp}
            className={`${button} bg-ctp-red text-ctp-base hover:opacity-90`}
            data-testid={`${buttonId}-hang-up`}
          >
            {icon(HANG_UP)}
          </button>
          <button
            ref={expand}
            type="button"
            onClick={onExpand}
            aria-label={expandLabel}
            title={expandLabel}
            className={`${button} text-ctp-subtext1 hover:bg-surface-0`}
            data-testid={`${buttonId}-expand`}
          >
            {icon(EXPAND)}
          </button>
        </span>
      )}
    </div>
  );
}
