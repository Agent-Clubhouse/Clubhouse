/**
 * What waits on the person, on the voice call screen, under the Dispatcher's
 * avatar. These are the Dispatcher chat's own cards and actions, the same the
 * chat pins above its composer: its permission request (PermissionCard,
 * answered through useChatActions().respondPermission) and its Clubhouse
 * approvals (PendingApprovals, whose Review opens the usual dialog).
 *
 * Only a person's click or tap (or a key pressed on the focused card) answers
 * them. The cards never take focus by themselves, and nothing from the voice
 * session reaches this component: it reads the chat store and the grant
 * store, never a transcript or a voice event. Answering doesn't touch the
 * call, which goes on.
 *
 * It lives outside the voice folder on purpose: no voice file imports a path
 * that answers anything (voice-overlay-boundary.test.ts).
 */
import { useAnswering } from '../../stores/chatStore';
import { useAgentStore } from '../../stores/agentStore';
import { Button } from '../../components/Button';
import { PermissionCard } from '../agents/chat/ApprovalDock';
import { useChatActions, useChatState } from '../agents/chat/useChatSession';
import { commandForRequest, diffsForRequest, planForRequest } from '../agents/chat/view-model';
import { PendingApprovals } from './PendingApprovals';

export function VoiceCallApprovals({ agentId, onShowChat }: { agentId: string; onShowChat: () => void }) {
  const state = useChatState(agentId);
  const actions = useChatActions(agentId);
  const name = useAgentStore((s) => s.agents[agentId]?.name) ?? 'The Dispatcher';
  const permissions = state?.pendingPermissions ?? [];
  const permission = permissions[0];
  const busy = useAnswering(agentId, permission?.requestId ?? '');
  const questions = state?.pendingQuestions.length ?? 0;

  return (
    <div className="flex flex-col gap-2" data-testid="voice-call-approval-list">
      {permission && state && (
        <PermissionCard
          key={permission.requestId}
          autoFocus={false}
          compact
          request={permission}
          queueSize={permissions.length}
          agentName={name}
          extras={state.capabilities?.permissionExtras}
          plan={planForRequest(state.items, permission)}
          diffs={diffsForRequest(state.items, permission)}
          command={commandForRequest(state.items, permission)}
          busy={busy}
          onRespond={actions.respondPermission}
        />
      )}
      {questions > 0 && (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-surface-0 px-3 py-2 text-sm" data-testid="voice-call-question">
          <span>{name} asked you a question. Answer it in the chat.</span>
          <Button onClick={onShowChat}>Show chat</Button>
        </div>
      )}
      <PendingApprovals agentId={agentId} />
    </div>
  );
}
