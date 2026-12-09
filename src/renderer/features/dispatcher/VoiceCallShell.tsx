/**
 * The window's voice calls in the app shell (#5158, #5259): VoiceCallHost and
 * RemoteVoiceCallHost own the local and remote calls above the routed views,
 * and VoiceCallPill / RemoteVoiceCallPill show an active call small while its
 * full call screen isn't up. Expand/Return opens the Dispatcher view (local or
 * remote) where the call screen and its approval cards live.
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
import { RemoteVoiceCallHost } from './voice-remote/RemoteVoiceCallHost';
import { RemoteVoiceCallPill } from './voice-remote/RemoteVoiceCallPill';

function CallPill() {
  const pending = useNeedsAttentionHere().items.filter((item) => isWaitingReason(item.reason)).length;
  return <VoiceCallPill pending={pending} onExpand={() => openDispatcher({ local: true })} />;
}

export function VoiceCallShell() {
  return (
    <>
      <VoiceCallHost>
        <CallPill />
      </VoiceCallHost>
      <RemoteVoiceCallHost>
        <RemoteVoiceCallPill onReturn={(machine) => openDispatcher({ remoteMachine: machine })} />
      </RemoteVoiceCallHost>
    </>
  );
}
