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
import { CallPill } from '../voice/CallPill';
import type { LevelMeterDeps } from '../voice/useAudioLevel';
import { CALL_STATUS_TEXT } from '../voice/VoiceCallTimer';
import { pillShowing } from '../voice/VoiceCallPill';
import { localCallOn, useVoiceCallStore } from '../voice/voiceCallStore';
import { remoteCallName, remoteCallStatus } from './RemoteVoiceCallControls';
import { remotePillShowing, remoteVoiceCall, useRemoteVoiceCallStore } from './remoteVoiceCallStore';

interface Props {
  /** Return to the remote Dispatcher chat this call came from. */
  onReturn: (machine: string) => void;
  levelDeps?: LevelMeterDeps;
  reducedMotion?: boolean;
}

export function RemoteVoiceCallPill({ onReturn, levelDeps, reducedMotion }: Props) {
  const showing = useRemoteVoiceCallStore(remotePillShowing);
  const remoteEnded = useRemoteVoiceCallStore((s) => s.call.phase === 'idle' && s.screen === 'ended');
  const localLiveOrPill = useVoiceCallStore((s) => localCallOn(s) || pillShowing(s));
  // Show at most one pill: a live call (or an existing local pill) wins over an ended remote pill.
  if (!showing || (remoteEnded && localLiveOrPill)) return null;
  return <Pill onReturn={onReturn} levelDeps={levelDeps} reducedMotion={reducedMotion} />;
}

function Pill({ onReturn, levelDeps, reducedMotion }: Props) {
  const call = useRemoteVoiceCallStore((s) => s.call);
  const screen = useRemoteVoiceCallStore((s) => s.screen);
  const machine = useRemoteVoiceCallStore((s) => s.machine);
  const peer = useRemoteVoiceCallStore((s) => s.peer);
  const agent = useRemoteVoiceCallStore((s) => s.agent);
  const focusPill = useRemoteVoiceCallStore((s) => s.focusPill);

  const status = remoteCallStatus(call, screen === 'ended' && call.phase === 'idle');
  const name = peer ? remoteCallName(peer) : 'Dispatcher';

  return (
    <CallPill
      id="remote-voice-call-pill"
      buttonId="remote-voice-pill"
      machine={machine ?? ''}
      label={`Voice call with ${name}`}
      name={name}
      agent={agent}
      status={status}
      statusText={call.phase === 'reconnecting' ? 'Reconnecting' : CALL_STATUS_TEXT[status]}
      muted={call.muted}
      remote={call.remote}
      error={call.error}
      note={call.attention && <span className="text-xs text-ctp-text" data-testid="remote-voice-call-pill-waiting">Waiting on you</span>}
      hangUpLabel="End call"
      expandLabel="Return to call"
      focusPill={focusPill}
      onFocused={remoteVoiceCall.pillFocused}
      onSetMuted={remoteVoiceCall.setMuted}
      onHangUp={remoteVoiceCall.hangUp}
      onExpand={() => {
        remoteVoiceCall.show();
        if (machine) onReturn(machine);
      }}
      onClose={remoteVoiceCall.close}
      levelDeps={levelDeps}
      reducedMotion={reducedMotion}
    />
  );
}
