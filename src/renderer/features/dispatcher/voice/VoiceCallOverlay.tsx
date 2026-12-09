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
import { useEffect, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import type { Agent } from '../../../../shared/types';
import { getAgentColorHex } from '../../../../shared/name-generator';
import { Button } from '../../../components/Button';
import { MicIcon, MicOffIcon, PhoneHangUpIcon } from '../../agents/chat/icons';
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
  onHangUp: () => void;
  /** Back to the chat; the call goes on. */
  onHide: () => void;
  /** After the call ended: dismiss the screen. */
  onClose: () => void;
  /** Tests only: the level meter's WebAudio and frame clock, and the Reduce Motion setting. */
  levelDeps?: LevelMeterDeps;
  reducedMotion?: boolean;
}

/** What Tab can reach, as the app's Modal counts it: enabled controls and tab stops, outside anything inert. */
const TABBABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';

function tabbables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(TABBABLE)].filter((el) => !el.closest('[inert]'));
}

export function VoiceCallOverlay({
  status, agent, name, remote, transcript, approvals, gettingReady = false, chime = true, onToggleChime, micLive = false, muted = false, onToggleMute, endedMessage, onHangUp, onHide, onClose, levelDeps, reducedMotion,
}: VoiceCallOverlayProps) {
  const systemReduce = usePrefersReducedMotion();
  const reduce = reducedMotion ?? systemReduce;
  const color = getAgentColorHex(agent?.color);
  const live = status === 'active' || status === 'standby';

  // The voice's level goes to the indicator each frame through a ref: React re-renders only when speaking starts or stops.
  const level = useRef(0);
  const speaking = useAudioLevel(live ? remote : null, (l) => { level.current = l; }, levelDeps) && live;

  const region = useRef<HTMLDivElement>(null);
  useEffect(() => { region.current?.focus({ preventScroll: true }); }, []);

  // When the focused control goes away under the person (an approval answered by
  // its click, so its card unmounts), focus comes back to the screen instead of
  // dropping to the page behind it, so Tab still starts on the screen. Focus
  // that moved somewhere else on purpose (a dialog over the screen) is left alone.
  useEffect(() => {
    const root = region.current;
    if (!root || typeof MutationObserver !== 'function') return undefined;
    let inside = root.contains(document.activeElement);
    const onIn = () => { inside = true; };
    const onOut = (e: FocusEvent) => {
      const to = e.relatedTarget as Node | null;
      if (to) { if (!root.contains(to)) inside = false; return; }
      // Focus went nowhere: a click outside leaves it there, but a control removed from the screen doesn't.
      const from = e.target as Node;
      queueMicrotask(() => { if (from.isConnected) inside = false; });
    };
    root.addEventListener('focusin', onIn);
    root.addEventListener('focusout', onOut);
    const observer = new MutationObserver(() => {
      const active = document.activeElement;
      if (inside && (!active || active === document.body || !active.isConnected)) root.focus({ preventScroll: true });
    });
    observer.observe(root, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      root.removeEventListener('focusin', onIn);
      root.removeEventListener('focusout', onOut);
    };
  }, []);

  // Tab and Shift-Tab stay on the call screen while it is up: past the last control
  // back to the first, and before the first round to the last. A dialog over it
  // (portaled outside, such as an approval's review) keeps its own focus.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const root = region.current;
    if (e.key !== 'Tab' || e.defaultPrevented || !root) return;
    const all = tabbables(root);
    if (all.length === 0) { e.preventDefault(); root.focus(); return; }
    const first = all[0];
    const last = all[all.length - 1];
    const active = document.activeElement;
    // The screen itself (focused when it opens) counts as before the first control.
    if (e.shiftKey && (active === first || active === root)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && (active === last || active === root)) { e.preventDefault(); first.focus(); }
  };

  // The transcript follows its end, as lines arrive and as the last one grows, until the person scrolls up.
  const log = useRef<HTMLOListElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    const el = log.current;
    if (el && following.current) el.scrollTop = el.scrollHeight;
  }, [transcript]);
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
        <div
          className="w-full h-[clamp(13rem,42vh,25rem)] flex-shrink-0 pointer-events-none select-none"
          data-testid="voice-call-ring"
          data-motion={reduce ? 'reduced' : 'full'}
          data-speaking={speaking ? 'true' : 'false'}
          data-ring-color={color}
          // The screen already announces the call's status and the mute; the indicator's own region would say it twice.
          aria-hidden="true"
        >
          <CallIndicator agent={agent} name={name} status={status} speaking={speaking} muted={muted && status !== 'ended'} reducedMotion={reduce} getLevel={() => level.current} />
        </div>

        {approvals && <div className="w-full max-w-md px-7" data-testid="voice-call-approvals">{approvals}</div>}

        {status === 'ended' && endedMessage && (
          <p className="text-xs text-ctp-error text-center max-w-md px-7" role="alert" data-testid="voice-call-ended-message">{endedMessage}</p>
        )}

        <section className="w-full max-w-xl px-7 flex-1 min-h-[6rem] overflow-hidden flex flex-col" aria-label="Call transcript">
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
        </section>
      </div>

      {/* Phone-style controls at the bottom, after everything above them in Tab order (the approval card comes first). */}
      <div className="flex flex-shrink-0 items-start justify-center gap-10 px-7 pt-4 pb-6 border-t border-surface-0" data-testid="voice-call-controls">
        {status === 'ended' ? (
          <Button onClick={onClose} data-testid="voice-call-close">Close</Button>
        ) : (
          <>
            {live && (
              <button
                type="button"
                onClick={onToggleMute}
                aria-pressed={muted}
                className="group flex flex-col items-center gap-2 focus:outline-none"
                data-testid="voice-call-mute"
              >
                <span
                  className={`${CALL_BUTTON} ${muted ? 'bg-ctp-text text-ctp-base border-ctp-text' : 'bg-surface-0 text-ctp-text border-surface-1 group-hover:bg-surface-1'}`}
                  aria-hidden="true"
                >
                  {muted ? <MicOffIcon size={28} /> : <MicIcon size={28} />}
                </span>
                <span className="text-xs text-ctp-subtext1">{muted ? 'Unmute' : 'Mute'}</span>
              </button>
            )}
            <button
              type="button"
              onClick={onHangUp}
              className="group flex flex-col items-center gap-2 focus:outline-none"
              data-testid="voice-call-hang-up"
            >
              <span className={`${CALL_BUTTON} bg-ctp-red text-white border-ctp-red group-hover:bg-ctp-red/90`} aria-hidden="true">
                <PhoneHangUpIcon size={30} />
              </span>
              <span className="text-xs text-ctp-subtext1">{status === 'connecting' ? 'Cancel' : 'Hang up'}</span>
            </button>
          </>
        )}
      </div>
    </div>
  );
}

/** Within this of the end counts as at the end. */
const FOLLOW_SLACK_PX = 24;

/**
 * A round call button: 64px, a 1px border, no shadow. Keyboard focus draws a
 * 2px accent outline 3px outside the circle.
 */
const CALL_BUTTON = 'w-16 h-16 rounded-full border flex items-center justify-center transition-colors group-focus-visible:outline group-focus-visible:outline-2 group-focus-visible:outline-offset-[3px] group-focus-visible:outline-ctp-accent';
