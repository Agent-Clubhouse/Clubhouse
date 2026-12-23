/**
 * The call, small, in the bottom-right of the window (#5158): shown while a
 * call is on and its full screen isn't, so a person can open any view and
 * keep talking. The Dispatcher's avatar inside an activity ring in its own
 * colour, the call's status and time, mute, hang-up and expand.
 *
 * Waiting requests only show as a count ("1 waiting"): nothing here answers
 * one. Expand brings back the call screen, where the cards are. The avatar
 * has no ring for them (#5678): the call screen shows none, so the words
 * carry that state in both places.
 *
 * The avatar sits in the compact cosmic call indicator (#5173), which shows
 * the muted mic at this size too and slows to its Reduce Motion cadence.
 */
import { useAgentStore } from '../../../stores/agentStore';
import { dispatcherAgentDisplayName, useDispatcherAgentId, useDispatcherStore } from '../dispatcherStore';
import { CallPill } from './CallPill';
import type { LevelMeterDeps } from './useAudioLevel';
import { CALL_STATUS_TEXT, VoiceCallTimer, useVoiceCallStatus } from './VoiceCallTimer';
import { useRemoteVoiceCallStore } from '../voice-remote/remoteVoiceCallStore';
import { callScreenShowing, localCallOn, useVoiceCallStore, voiceCall, type VoiceCallShellState } from './voiceCallStore';

/** The pill shows while a call is on (or just ended some other way) and its full screen doesn't. */
export function pillShowing(s: VoiceCallShellState): boolean {
  return !callScreenShowing(s) && (localCallOn(s) || s.screen === 'ended');
}

interface Props {
  /** Requests waiting on the person in the call screen's queue, counted outside voice. */
  pending: number;
  /** Bring the full call screen back: the host opens the Dispatcher view. */
  onExpand: () => void;
  /** Tests only: the ring's WebAudio and frame clock, and the Reduce Motion setting. */
  levelDeps?: LevelMeterDeps;
  reducedMotion?: boolean;
}

export function VoiceCallPill({ pending, onExpand, levelDeps, reducedMotion }: Props) {
  const showing = useVoiceCallStore(pillShowing);
  const localEnded = useVoiceCallStore((s) => !localCallOn(s) && s.screen === 'ended');
  const remoteLive = useRemoteVoiceCallStore((s) => s.call.phase !== 'idle');
  // Show at most one pill: a live remote call always wins over an ended local pill.
  if (!showing || (localEnded && remoteLive)) return null;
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
  const grouped = useVoiceCallStore((s) => s.grouped);
  const dispatcherName = agent ? dispatcherAgentDisplayName(agent.id, agent.name, dispatcher) : dispatcher?.config?.name || 'Dispatcher';
  const name = grouped ? 'Group call' : dispatcherName;

  return (
    <CallPill
      id="voice-call-pill"
      label={grouped ? name : `Voice call with ${name}`}
      name={name}
      avatarName={dispatcherName}
      agent={agent}
      status={status}
      statusText={CALL_STATUS_TEXT[status]}
      timer={<VoiceCallTimer />}
      muted={muted}
      remote={remote}
      error={error}
      note={pending > 0 && <span className="text-xs text-ctp-text" data-testid="voice-call-pill-pending">{pending} waiting</span>}
      hangUpLabel="Hang up"
      expandLabel="Open call screen"
      focusPill={focusPill}
      onFocused={voiceCall.pillFocused}
      onSetMuted={voiceCall.setMuted}
      onHangUp={voiceCall.hangUp}
      onExpand={() => { voiceCall.show(); onExpand(); }}
      onClose={voiceCall.close}
      levelDeps={levelDeps}
      reducedMotion={reducedMotion}
    />
  );
}
