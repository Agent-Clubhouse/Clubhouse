/**
 * The window's voice call in the app shell (#5158): VoiceCallHost owns the
 * call above the routed views, and VoiceCallPill shows it small while the
 * full call screen doesn't. Expand opens the Dispatcher view, where the call
 * screen and its approval cards are.
 *
 * The pill gets only a count of what waits on the person in the Dispatcher
 * chat. That count is read here, outside the voice folder, from the same
 * stores the cards read; nothing here or in the pill answers anything
 * (voice-overlay-boundary.test.ts).
 */
import { useChatState } from '../agents/chat/useChatSession';
import { grantRequestsByAgent, useGrantRequestStore } from '../../stores/grantRequestStore';
import { useDispatcherAgentId, useDispatcherStore, visibleRequestAgentId } from './dispatcherStore';
import { openDispatcher } from './dispatcherNav';
import { VoiceCallHost } from './voice/VoiceCallHost';
import { VoiceCallPill } from './voice/VoiceCallPill';

/** Permission requests, questions and Clubhouse approvals waiting in this computer's Dispatcher chat. */
export function useDispatcherPendingCount(agentId: string | null): number {
  const chat = useChatState(agentId ?? '');
  const state = useDispatcherStore((s) => s.state);
  const grants = useGrantRequestStore((s) => s.requests);
  if (!agentId) return 0;
  const own = grantRequestsByAgent(grants, (id) => visibleRequestAgentId(id, state))[agentId] ?? [];
  return (chat?.pendingPermissions.length ?? 0) + (chat?.pendingQuestions.length ?? 0) + own.length;
}

export function VoiceCallShell() {
  const agentId = useDispatcherAgentId();
  const pending = useDispatcherPendingCount(agentId);
  return (
    <VoiceCallHost>
      <VoiceCallPill pending={pending} onExpand={() => openDispatcher({ local: true })} />
    </VoiceCallHost>
  );
}
