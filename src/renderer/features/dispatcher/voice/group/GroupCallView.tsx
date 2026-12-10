/**
 * A group call in progress (#5189): each Dispatcher with its name, voice and
 * where it stands, one transcript with every line attributed, and the call's
 * controls. Presentational: the snapshot comes from main's coordinator, and
 * every control is a callback.
 *
 * Approvals are not here. They stay on the host-backed cards (`approvals`),
 * answered only by a tap.
 */
import type { ReactNode } from 'react';
import { Button } from '../../../../components/Button';
import type { GroupCallSnapshot, GroupParticipantStatus, GroupParticipantView } from '../../../../../shared/voice-group';
import { CallIndicator } from '../indicator/CallIndicator';

const STATUS_TEXT: Record<GroupParticipantStatus, string> = {
  connecting: 'Connecting',
  listening: 'Listening to you',
  waiting: 'Waiting',
  speaking: 'Speaking',
  muted: 'Muted',
  paused: 'Connection lost',
  left: 'Left the call',
  ended: 'Left the call',
};

const END_TEXT: Record<NonNullable<GroupCallSnapshot['endReason']>, string> = {
  stopped: 'Call ended.',
  cap: 'The call reached its time limit.',
  backend: 'The voice providers ended the call.',
  turned_off: 'Group voice calls were turned off.',
  failed: 'The call could not connect.',
  idle: 'The call ended after a quiet spell.',
};

export interface GroupCallViewProps {
  snapshot: GroupCallSnapshot;
  onPick: (id: string) => void;
  onMute: (id: string, muted: boolean) => void;
  onEndLeg: (id: string) => void;
  onRejoin: (id: string) => void;
  onInterrupt: () => void;
  onEndAll: () => void;
  approvals?: ReactNode;
  reducedMotion?: boolean;
  /** A participant's voice level, 0..1, read per frame. */
  getLevel?: (id: string) => number;
}

function clock(s: number): string {
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

function Participant({ p, addressed, props }: { p: GroupParticipantView; addressed: boolean; props: GroupCallViewProps }) {
  const live = p.status !== 'paused' && p.status !== 'ended' && p.status !== 'connecting';
  const muted = p.status === 'muted';
  return (
    <li className="flex flex-col items-center gap-2 w-56" data-testid="group-call-participant" data-status={p.status}>
      <CallIndicator
        agent={null}
        name={p.label}
        status={p.status === 'connecting' ? 'connecting' : p.status === 'ended' || p.status === 'paused' ? 'ended' : 'active'}
        speaking={p.status === 'speaking'}
        muted={muted}
        reducedMotion={props.reducedMotion ?? false}
        getLevel={() => props.getLevel?.(p.id) ?? 0}
        className={`w-40 h-40 pointer-events-none select-none ${muted || !live ? 'opacity-50' : ''}`}
      />
      <span className="text-sm text-ctp-text font-medium">{p.label}</span>
      <span className="text-xs text-ctp-subtext0">{p.providerLabel}, voice {p.voiceLabel}</span>
      <span className="text-xs text-ctp-subtext1" role="status">
        {STATUS_TEXT[p.status]}{p.queued > 0 ? `, ${p.queued} ${p.queued === 1 ? 'reply' : 'replies'} waiting` : ''}
      </span>
      <div className="flex flex-wrap justify-center gap-1">
        {live && !addressed && !muted && <Button kind="ghost" onClick={() => props.onPick(p.id)}>{p.queued > 0 ? 'Let speak' : 'Talk to'}</Button>}
        {live && <Button kind="quiet" onClick={() => props.onMute(p.id, !muted)}>{muted ? 'Unmute' : 'Mute'}</Button>}
        {p.status === 'paused' && <Button kind="ghost" onClick={() => props.onRejoin(p.id)}>Reconnect</Button>}
        {p.status !== 'ended' && <Button kind="danger" onClick={() => props.onEndLeg(p.id)}>End</Button>}
      </div>
    </li>
  );
}

export function GroupCallView(props: GroupCallViewProps) {
  const { snapshot } = props;
  const active = snapshot.state === 'active';
  return (
    <div className="flex flex-col h-full bg-ctp-base" data-testid="group-call" aria-label="Group call">
      <div className="flex items-center gap-2 px-7 py-2 border-b border-surface-0">
        <span className="text-sm text-ctp-text font-medium">Group call</span>
        <span className="text-xs text-ctp-subtext0" role="timer">{active ? `${clock(snapshot.remainingS)} left` : END_TEXT[snapshot.endReason ?? 'stopped']}</span>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto flex flex-col items-center gap-4 py-4">
        <ul className="flex justify-center gap-10">
          {snapshot.participants.map((p) => (
            <Participant key={p.id} p={p} addressed={snapshot.addressedId === p.id} props={props} />
          ))}
        </ul>
        {props.approvals && <div className="w-full max-w-md px-7" data-testid="group-call-approvals">{props.approvals}</div>}
        <section className="w-full max-w-xl px-7 flex flex-col" aria-label="Call transcript">
          {snapshot.transcript.length === 0
            ? <p className="text-xs text-ctp-overlay1 text-center">What is said shows here during the call, and is not kept.</p>
            : (
              <ol className="flex flex-col gap-2 text-sm" aria-live="polite">
                {snapshot.transcript.map((line) => (
                  <li key={line.id} className="flex flex-col gap-0.5" data-final={line.final}>
                    <span className="text-xs text-ctp-subtext0">{line.speaker}</span>
                    <span className={`whitespace-pre-wrap break-words ${line.final ? 'text-ctp-text' : 'text-ctp-subtext1'}`}>{line.text}</span>
                  </li>
                ))}
              </ol>
            )}
        </section>
      </div>
      {active && (
        <div className="flex justify-center gap-3 px-7 pt-3 pb-5 border-t border-surface-0">
          <Button kind="ghost" disabled={snapshot.audibleId === null} onClick={props.onInterrupt}>Interrupt</Button>
          <Button kind="danger-solid" onClick={props.onEndAll} data-testid="group-call-end-all">End call for everyone</Button>
        </div>
      )}
    </div>
  );
}
