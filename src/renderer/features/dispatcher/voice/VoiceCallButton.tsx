import { useDispatcherAgentId } from '../dispatcherStore';
import { useRemoteVoiceCallStore } from '../voice-remote/remoteVoiceCallStore';
import { CallButton } from './CallButton';
import { localCallOn, useVoiceAvailable, useVoiceCallStore, voiceCall } from './voiceCallStore';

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
  return <CallButton idle={idle} busyElsewhere={idle && remoteLive} phase={phase} onClick={idle ? voiceCall.begin : voiceCall.show} />;
}
