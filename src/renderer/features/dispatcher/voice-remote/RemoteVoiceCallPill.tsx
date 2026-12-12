import { BottomRightUtility } from '../../../components/BottomRightUtility';
/**
 * The floating pill for an active remote voice call (#5259), shown in the
 * bottom-right whenever a remote call is live (or ended with an error) and
 * its full call screen isn't currently mounted or visible.
 *
 * Matches VoiceCallPill's visual treatment: compact cosmic indicator,
 * "<Name> · <Computer>", status, Mute, End (hang up), and Return (expand back to
 * the remote Dispatcher chat it came from). Something waiting on the person
 * there shows as words, with no ring on the avatar (#5678).
 */
import { useEffect, useRef } from 'react';
import { getAgentColorHex } from '../../../../shared/name-generator';
import { useAudioLevel, usePrefersReducedMotion, type LevelMeterDeps } from '../voice/useAudioLevel';
import { CALL_STATUS_TEXT } from '../voice/VoiceCallTimer';
import { pillShowing } from '../voice/VoiceCallPill';
import { localCallOn, useVoiceCallStore } from '../voice/voiceCallStore';
import { CallIndicator, type CallIndicatorStatus } from '../voice/indicator/CallIndicator';
import { remoteCallName } from './RemoteVoiceCallControls';
import { remotePillShowing, remoteVoiceCall, useRemoteVoiceCallStore } from './remoteVoiceCallStore';

interface Props {
  /** Return to the remote Dispatcher chat this call came from. */
  onReturn: (machine: string) => void;
  levelDeps?: LevelMeterDeps;
  reducedMotion?: boolean;
}

const icon = (d: string) => (
  <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);
const HANG_UP = 'M3 14c5-4.5 13-4.5 18 0l-2.5 3-3.5-1.5v-2.5a10 10 0 0 0-6 0v2.5L5.5 17z';
const MIC = 'M9 6a3 3 0 0 1 6 0v5a3 3 0 0 1-6 0zM5 11a7 7 0 0 0 14 0M12 18v3';
const MIC_OFF = 'M15 10V6a3 3 0 0 0-5.7-1.3M9 9v2a3 3 0 0 0 5 2.2M5 11a7 7 0 0 0 11 5.7M19 11a7 7 0 0 1-.6 2.8M12 18v3M4 4l16 16';
const EXPAND = 'M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7';
const CLOSE = 'M6 6l12 12M18 6L6 18';

const button = 'w-8 h-8 flex-shrink-0 rounded-full grid place-items-center focus:outline-none focus-visible:ring-2 focus-visible:ring-ctp-accent';

export function RemoteVoiceCallPill({ onReturn, levelDeps, reducedMotion }: Props) {
  const showing = useRemoteVoiceCallStore(remotePillShowing);
  const remoteEnded = useRemoteVoiceCallStore((s) => s.call.phase === 'idle' && s.screen === 'ended');
  const localLiveOrPill = useVoiceCallStore((s) => localCallOn(s) || pillShowing(s));
  // Show at most one pill: a live call (or an existing local pill) wins over an ended remote pill.
  if (!showing || (remoteEnded && localLiveOrPill)) return null;
  return <BottomRightUtility callId="remote"><Pill onReturn={onReturn} levelDeps={levelDeps} reducedMotion={reducedMotion} /></BottomRightUtility>;
}

function Pill({ onReturn, levelDeps, reducedMotion }: Props) {
  const call = useRemoteVoiceCallStore((s) => s.call);
  const screen = useRemoteVoiceCallStore((s) => s.screen);
  const machine = useRemoteVoiceCallStore((s) => s.machine);
  const peer = useRemoteVoiceCallStore((s) => s.peer);
  const agent = useRemoteVoiceCallStore((s) => s.agent);
  const focusPill = useRemoteVoiceCallStore((s) => s.focusPill);

  const ended = screen === 'ended' && call.phase === 'idle';
  const status: CallIndicatorStatus = ended ? 'ended'
    : call.phase === 'starting' || call.phase === 'reconnecting' ? 'connecting'
      : call.mode === 'standby' ? 'standby' : 'active';
  const name = peer ? remoteCallName(peer) : 'Dispatcher';
  const color = getAgentColorHex(agent?.color);

  const systemReduce = usePrefersReducedMotion();
  const reduce = reducedMotion ?? systemReduce;
  const live = status === 'active' || status === 'standby';
  const level = useRef(0);
  const speaking = useAudioLevel(live ? call.remote : null, (l) => { level.current = l; }, levelDeps) && live;

  const expand = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!focusPill) return;
    (expand.current ?? close.current)?.focus();
    remoteVoiceCall.pillFocused();
  }, [focusPill]);

  return (
    <div
      role="region"
      aria-label={`Voice call with ${name}`}
      className="flex items-center gap-2.5 pl-2 pr-2 py-2 rounded-full border border-surface-1 bg-ctp-mantle shadow-md max-w-[min(420px,calc(100vw-2rem))]"
      data-testid="remote-voice-call-pill"
      data-machine={machine ?? ''}
      data-status={status}
    >
      <div
        className="w-14 h-14 flex-shrink-0"
        data-testid="remote-voice-call-pill-ring"
        data-motion={reduce ? 'reduced' : 'full'}
        data-speaking={speaking ? 'true' : 'false'}
        data-ring-color={color}
        aria-hidden="true"
      >
        <CallIndicator agent={agent} name={name} status={status} speaking={speaking} muted={call.muted && !ended} reducedMotion={reduce} getLevel={() => level.current} />
      </div>

      <div className="min-w-0 flex flex-col">
        <span className="text-xs text-ctp-text font-medium truncate">{name}</span>
        <span className="flex items-center gap-1.5 text-xs text-ctp-subtext0 whitespace-nowrap">
          <span role="status" data-testid="remote-voice-call-pill-status">
            {call.phase === 'reconnecting' ? 'Reconnecting' : CALL_STATUS_TEXT[status]}
          </span>
          {call.muted && !ended && <span data-testid="remote-voice-call-pill-muted">Muted</span>}
        </span>
        {ended && call.error && (
          <span className="text-xs text-ctp-error truncate" role="alert" data-testid="remote-voice-call-pill-ended-message">
            {call.error}
          </span>
        )}
        {/* Something there waits on the person (#5678): said in words, as the local pill's "N waiting", not as a ring. */}
        {!ended && call.attention && (
          <span className="text-xs text-ctp-text" data-testid="remote-voice-call-pill-waiting">Waiting on you</span>
        )}
      </div>

      {ended ? (
        <button ref={close} type="button" onClick={remoteVoiceCall.close} aria-label="Close" title="Close" className={`${button} text-ctp-subtext1 hover:bg-surface-0`} data-testid="remote-voice-pill-close">
          {icon(CLOSE)}
        </button>
      ) : (
        <span className="flex items-center gap-1 flex-shrink-0">
          <button
            type="button"
            onClick={() => remoteVoiceCall.setMuted(!call.muted)}
            aria-label="Mute"
            aria-pressed={call.muted}
            title={call.muted ? 'Unmute' : 'Mute'}
            className={`${button} ${call.muted ? 'bg-surface-1 text-ctp-text' : 'text-ctp-subtext1 hover:bg-surface-0'}`}
            data-testid="remote-voice-pill-mute"
          >
            {icon(call.muted ? MIC_OFF : MIC)}
          </button>
          <button
            type="button"
            onClick={remoteVoiceCall.hangUp}
            aria-label={status === 'connecting' ? 'Cancel call' : 'End call'}
            title={status === 'connecting' ? 'Cancel call' : 'End call'}
            className={`${button} bg-ctp-red text-ctp-base hover:opacity-90`}
            data-testid="remote-voice-pill-hang-up"
          >
            {icon(HANG_UP)}
          </button>
          <button
            ref={expand}
            type="button"
            onClick={() => {
              remoteVoiceCall.show();
              if (machine) onReturn(machine);
            }}
            aria-label="Return to call"
            title="Return to call"
            className={`${button} text-ctp-subtext1 hover:bg-surface-0`}
            data-testid="remote-voice-pill-expand"
          >
            {icon(EXPAND)}
          </button>
        </span>
      )}
    </div>
  );
}
