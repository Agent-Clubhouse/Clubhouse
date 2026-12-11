import { useDispatcherAgentId } from '../dispatcherStore';
import { useRemoteVoiceCallStore } from '../voice-remote/remoteVoiceCallStore';
import { localCallOn, useVoiceAvailable, useVoiceCallStore, voiceCall } from './voiceCallStore';

/** A phone receiver, on the chat icons' 24px grid. */
function PhoneIcon() {
  return (
    <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="flex-shrink-0">
      <path d="M5 4h3.5l1.5 4-2 1.5a11 11 0 0 0 6.5 6.5l1.5-2 4 1.5V19a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z" />
    </svg>
  );
}

/**
 * The call button in the Dispatcher chat's composer, beside Send (#5161).
 * Shown only when voice is available for this chat: the voice flag is on,
 * this window owns calls (VoiceCallHost), and the chat is this computer's own
 * Dispatcher chat. Another computer's Dispatcher, or a popout, gets none.
 *
 * Idle, it starts a call (the disclosure first, the first time). During a
 * call it brings the call screen back. A native button: Tab reaches it, and
 * Enter or Space presses it.
 */
export function VoiceCallButton({ agentId }: { agentId: string }) {
  const available = useVoiceAvailable();
  const dispatcherAgentId = useDispatcherAgentId();
  const phase = useVoiceCallStore((s) => s.call.phase);
  const on = useVoiceCallStore(localCallOn);
  const remoteLive = useRemoteVoiceCallStore((s) => s.call.phase !== 'idle');
  if (!available || !agentId || agentId !== dispatcherAgentId) return null;
  const idle = !on;
  const busyElsewhere = idle && remoteLive;
  const label = idle ? 'Start voice call' : 'Show voice call';
  return (
    <button
      type="button"
      onClick={idle ? voiceCall.begin : voiceCall.show}
      disabled={busyElsewhere}
      aria-label={label}
      title={busyElsewhere ? 'Another call is in progress' : label}
      className={`w-[30px] h-[30px] rounded-lg grid place-items-center disabled:opacity-40 disabled:cursor-not-allowed ${idle ? 'text-ctp-subtext1 hover:text-ctp-text hover:bg-surface-0' : 'bg-surface-1 text-ctp-text'}`}
      data-testid="voice-call-button"
      data-phase={phase}
    >
      <PhoneIcon />
    </button>
  );
}
