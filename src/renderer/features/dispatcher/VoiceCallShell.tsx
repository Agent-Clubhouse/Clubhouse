/**
 * The window's voice call in the app shell (#5158): VoiceCallHost owns the
 * call above the routed views, and VoiceCallPill shows it small while the
 * full call screen doesn't. Expand opens the Dispatcher view, where the call
 * screen and its approval cards are.
 *
 * The pill gets only a count: this computer's Needs you queue, the same
 * useNeedsAttentionHere the call screen's cards (VoiceCallApprovals) read. It
 * is read here, outside the voice folder; nothing here or in the pill answers
 * anything: the pill's only buttons are Mute, Hang up and Expand (VoiceControls.test.tsx).
 */
import { useNeedsAttentionHere } from '../../chrome/sidebar/useNeedsAttention';
import { isWaitingReason } from '../../chrome/sidebar/treeModel';
import { openDispatcher } from './dispatcherNav';
import { VoiceCallHost } from './voice/VoiceCallHost';
import { VoiceCallPill } from './voice/VoiceCallPill';

function CallPill() {
  const pending = useNeedsAttentionHere().items.filter((item) => isWaitingReason(item.reason)).length;
  return <VoiceCallPill pending={pending} onExpand={() => openDispatcher({ local: true })} />;
}

export function VoiceCallShell() {
  return (
    <VoiceCallHost>
      <CallPill />
    </VoiceCallHost>
  );
}
