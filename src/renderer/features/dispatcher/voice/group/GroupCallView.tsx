/**
 * A group call in progress (#5189), as the call screen: each Dispatcher with
 * its picture, name, voice and where it stands, who joined or left, one
 * transcript with every line attributed, and the same round controls as a 1:1
 * call. Presentational: the snapshot comes from main's coordinator, and every
 * control is a callback.
 *
 * Approvals are not here. They stay on the host-backed cards (`approvals`),
 * answered only by a tap.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Agent } from '../../../../../shared/types';
import { Button } from '../../../../components/Button';
import { PopupMenu, type MenuEntry } from '../../../../components/PopupMenu';
import { MicIcon, MicOffIcon, PhoneHangUpIcon, PlusIcon } from '../../../agents/chat/icons';
import { CallControlButton } from '../CallControlButton';
import { CallIndicator } from '../indicator/CallIndicator';
import { useAudioLevel, usePrefersReducedMotion, type LevelMeterDeps } from '../useAudioLevel';
import { useCallScreenFocus } from '../useCallScreenFocus';
import { VoiceCallTimer } from '../VoiceCallTimer';
import type { GroupParticipantView, GroupCallSnapshot } from '../../../../../shared/voice-group';
import { ANSWERS_EACH_TIME, ANSWERS_NEXT, BACK_TO_AUTO, CALL_NOT_UPDATING, HEAR_EACH_OTHER, KEEP_ASKING, STATUS_WORDS } from './group-words';

export interface GroupCallViewProps {
  snapshot: GroupCallSnapshot;
  /** No snapshot for a while: what is shown may be out of date. */
  stale?: boolean;
  /** Who joined or left, newest last. */
  notices?: ReadonlyArray<{ id: number; text: string }>;
  /** The person muted their own microphone. */
  muted: boolean;
  onToggleMute: () => void;
  onHangUp: () => void;
  /** Back to the chat; the call goes on. */
  onHide: () => void;
  onTalkTo: (id: string) => void;
  /** "Keep asking" (#5640 Q7), from a participant's context menu. No menu without it. */
  onKeepAsking?: (id: string) => void;
  /** Ends "Keep asking": who answers follows names and topics again. */
  onAuto?: () => void;
  onMute: (id: string, muted: boolean) => void;
  onRemove: (id: string) => void;
  onInterrupt: () => void;
  /** Add an agent, while the call has room. No button without it. */
  onAdd?: () => void;
  /** The list and confirmation for adding one, shown in place of the participants and transcript. */
  addPanel?: ReactNode;
  approvals?: ReactNode;
  /** This computer's Dispatcher, for its picture. */
  primaryAgent?: Agent | null;
  /** Each participant's agent by participant id, for its picture (#5639). Absent: only the primary's shows. */
  participantAgents?: Readonly<Record<string, Agent | null>>;
  /** Each participant's voice, for its picture. */
  streams?: Readonly<Record<string, MediaStream>>;
  reducedMotion?: boolean;
  levelDeps?: LevelMeterDeps;
}

function Participant({ p, reducedMotion, props }: { p: GroupParticipantView; reducedMotion: boolean; props: GroupCallViewProps }) {
  const live = p.status === 'listening' || p.status === 'waiting' || p.status === 'speaking' || p.status === 'muted';
  const muted = p.status === 'muted';
  const next = props.snapshot.addressedId === p.id && (p.status === 'listening' || p.status === 'waiting');
  const kept = props.snapshot.pinnedId === p.id;
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const row = useRef<HTMLLIElement>(null);
  // Back to auto removes the control that was used (the button, or More once the menu has nothing left):
  // focus then goes to this participant, not the page.
  const refocus = useRef(false);
  const backToAuto = (): void => { refocus.current = true; props.onAuto?.(); };
  useEffect(() => {
    if (!refocus.current || kept) return;
    refocus.current = false;
    const active = document.activeElement;
    if (!active || active === document.body) row.current?.focus();
  }, [kept]);
  const menuItems: MenuEntry[] = [
    ...(props.onKeepAsking && live && !muted && !kept ? [{ id: 'keep', label: `${KEEP_ASKING} ${p.label}`, onSelect: () => props.onKeepAsking?.(p.id) }] : []),
    ...(props.onAuto && props.snapshot.pinnedId !== undefined ? [{ id: 'auto', label: BACK_TO_AUTO, onSelect: backToAuto }] : []),
  ];
  const level = useRef(0);
  useAudioLevel(props.streams?.[p.id] ?? null, (l) => { level.current = l; }, props.levelDeps);
  // Removing this computer's own Dispatcher ends the call, so it is asked about first.
  const [confirming, setConfirming] = useState(false);
  return (
    <li
      ref={row}
      tabIndex={-1}
      className="flex flex-col items-center gap-1.5 min-w-0 rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-ctp-accent"
      data-testid="group-call-participant"
      data-status={p.status}
      onContextMenu={(e) => {
        if (!menuItems.length) return;
        e.preventDefault();
        // From the keyboard (the menu key, Shift+F10) there is no pointer: open it at the participant.
        const box = e.currentTarget.getBoundingClientRect();
        setMenu(e.clientX === 0 && e.clientY === 0 ? { x: box.left + box.width / 2, y: box.top + box.height / 2 } : { x: e.clientX, y: e.clientY });
      }}
    >
      {/* The status is said in words below; the picture's own region would say it twice.
          As in a 1:1 call, the stage scales with the window: each takes its column's width and a share of the height. */}
      <div
        className={`w-full h-[clamp(10rem,34vh,22rem)] pointer-events-none select-none ${muted || !live ? 'opacity-50' : ''}`}
        aria-hidden="true"
        data-testid="group-call-avatar"
      >
        <CallIndicator
          agent={props.participantAgents?.[p.id] ?? (p.primary ? props.primaryAgent ?? null : null)}
          name={p.label}
          status={p.status === 'connecting' ? 'connecting' : live ? 'active' : 'ended'}
          speaking={p.status === 'speaking'}
          muted={muted}
          reducedMotion={reducedMotion}
          getLevel={() => level.current}
        />
      </div>
      <span className="text-sm text-ctp-text font-medium text-center break-words">{p.label}</span>
      <span className="text-xs text-ctp-subtext0 text-center">{p.providerLabel}, voice {p.voiceLabel}</span>
      <span className="text-xs text-ctp-subtext1" role="status">
        {STATUS_WORDS[p.status]}{kept ? `, ${ANSWERS_EACH_TIME}` : next ? `, ${ANSWERS_NEXT}` : ''}{p.queued > 0 ? `, ${p.queued} ${p.queued === 1 ? 'reply' : 'replies'} waiting` : ''}
      </span>
      {confirming ? (
        <div className="flex flex-col items-center gap-1" data-testid="group-call-remove-confirm">
          <span className="text-xs text-ctp-text text-center">Removing {p.label} ends the call for everyone.</span>
          <div className="flex gap-1">
            <Button kind="quiet" onClick={() => setConfirming(false)}>Keep</Button>
            <Button kind="danger" onClick={props.onHangUp}>End call</Button>
          </div>
        </div>
      ) : (
        // One row under the name where it fits; on a narrow window the buttons wrap rather than clip.
        <div className="flex flex-wrap items-center justify-center gap-1" data-testid="group-call-participant-controls">
          {kept && props.onAuto ? (
            <Button kind="ghost" onClick={backToAuto}>{BACK_TO_AUTO}</Button>
          ) : live && !muted && props.snapshot.addressedId !== p.id && (
            <Button kind="ghost" onClick={() => props.onTalkTo(p.id)}>{p.queued > 0 ? 'Let speak' : 'Answer next'}</Button>
          )}
          {live && <Button kind="quiet" aria-label={`${muted ? 'Unmute' : 'Mute'} ${p.label}`} onClick={() => props.onMute(p.id, !muted)}>{muted ? 'Unmute' : 'Mute'}</Button>}
          <Button kind="danger" aria-label={`Remove ${p.label}`} onClick={() => (p.primary ? setConfirming(true) : props.onRemove(p.id))}>Remove</Button>
          {menuItems.length > 0 && (
            // The same menu as a right-click, for touch and screen readers.
            <Button
              kind="quiet"
              aria-label={`More options for ${p.label}`}
              aria-haspopup="menu"
              aria-expanded={menu !== null}
              onClick={(e) => {
                const box = e.currentTarget.getBoundingClientRect();
                setMenu({ x: box.left, y: box.bottom });
              }}
            >
              More
            </Button>
          )}
        </div>
      )}
      {menu && (
        <PopupMenu items={menuItems} position={menu} label={`${p.label} options`} testId="group-call-participant-menu" onClose={() => setMenu(null)} />
      )}
    </li>
  );
}

export function GroupCallView(props: GroupCallViewProps) {
  const { snapshot, muted, addPanel, notices = [] } = props;
  const systemReduce = usePrefersReducedMotion();
  const reduce = props.reducedMotion ?? systemReduce;
  const { region, onKeyDown } = useCallScreenFocus();
  const shown = snapshot.participants.filter((p) => p.status !== 'ended' && p.status !== 'left');
  const log = useRef<HTMLOListElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    const el = log.current;
    if (el && following.current) el.scrollTop = el.scrollHeight;
  }, [snapshot.transcript, addPanel]);

  return (
    <div
      ref={region}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      role="region"
      aria-label={snapshot.relay ? `Group call, ${HEAR_EACH_OTHER.toLowerCase()}` : 'Group call'}
      className="absolute inset-0 z-20 flex flex-col bg-ctp-base focus:outline-none"
      data-testid="group-call"
    >
      <div className="flex flex-shrink-0 items-center gap-2 px-7 py-2 border-b border-surface-0">
        <span className="text-sm text-ctp-text font-medium" data-testid="group-call-title">
          Group call{snapshot.relay ? ` · ${HEAR_EACH_OTHER}` : ''}
        </span>
        <VoiceCallTimer />
        <span className="flex items-center gap-1.5 text-xs text-ctp-text" role="status" data-testid="voice-call-mic-indicator">
          <span className="w-2 h-2 rounded-full bg-ctp-red" aria-hidden="true" />
          {muted ? 'Microphone on, muted' : 'Microphone on'}
        </span>
        <div className="ml-auto flex items-center gap-1">
          <Button kind="quiet" onClick={props.onHide} data-testid="voice-call-hide">Show chat</Button>
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-x-hidden overflow-y-auto flex flex-col items-center gap-3 py-4">
        {!addPanel && (
          <ul className="w-full max-w-5xl px-7 grid grid-cols-[repeat(auto-fit,minmax(20rem,1fr))] gap-x-8 gap-y-6">
            {shown.map((p) => <Participant key={p.id} p={p} reducedMotion={reduce} props={props} />)}
          </ul>
        )}
        <div role="log" aria-label="Who joined or left" className="flex flex-col items-center gap-0.5" data-testid="group-call-notices">
          {notices.map((n) => <span key={n.id} className="text-xs text-ctp-subtext1 text-center px-7">{n.text}</span>)}
        </div>
        {props.stale && <p className="text-xs text-ctp-error" role="alert">{CALL_NOT_UPDATING}</p>}
        {!addPanel && snapshot.audibleId !== null && <Button kind="ghost" onClick={props.onInterrupt}>Interrupt</Button>}
        {props.approvals && <div className="w-full max-w-md px-7" data-testid="voice-call-approvals">{props.approvals}</div>}
        {addPanel}
        {!addPanel && (
          <section className="w-full max-w-xl px-7 flex-1 min-h-[6rem] overflow-hidden flex flex-col" aria-label="Call transcript">
            {snapshot.transcript.length === 0 && <p className="text-xs text-ctp-overlay1 text-center">What is said shows here.</p>}
            <ol
              ref={log}
              onScroll={() => {
                const el = log.current;
                if (el) following.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
              }}
              className="flex-1 min-h-0 flex flex-col gap-2 overflow-y-auto text-sm"
              aria-live="polite"
              aria-relevant="additions"
            >
              {snapshot.transcript.map((line) => (
                <li key={line.id} className="flex flex-col gap-0.5" data-final={line.final}>
                  <span className="text-xs text-ctp-subtext0">{line.speaker}</span>
                  <span className={`whitespace-pre-wrap break-words ${line.final ? 'text-ctp-text' : 'text-ctp-subtext1'}`}>{line.text}</span>
                </li>
              ))}
            </ol>
          </section>
        )}
      </div>

      <div className="flex flex-shrink-0 items-start justify-center gap-10 px-7 pt-4 pb-6 border-t border-surface-0" data-testid="voice-call-controls">
        <CallControlButton
          onClick={props.onToggleMute}
          aria-pressed={muted}
          tone={muted ? 'pressed' : 'plain'}
          icon={muted ? <MicOffIcon size={28} /> : <MicIcon size={28} />}
          label={muted ? 'Unmute' : 'Mute'}
          data-testid="voice-call-mute"
        />
        {props.onAdd && <CallControlButton onClick={props.onAdd} aria-expanded={!!addPanel} icon={<PlusIcon size={28} />} label="Add" data-testid="voice-call-add" />}
        <CallControlButton onClick={props.onHangUp} tone="end" icon={<PhoneHangUpIcon size={30} />} label="Hang up" data-testid="group-call-end-all" />
      </div>
    </div>
  );
}
