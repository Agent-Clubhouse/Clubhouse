/**
 * What waits on the person, on the voice call screen, under the Dispatcher's
 * avatar: this computer's whole Needs you queue (useNeedsAttentionHere, the
 * same hook the sidebar's Needs you reads), oldest first, one card at a time
 * with a count. Each card names the agent and its project and answers the
 * way that kind is answered everywhere else:
 *
 * - a chat agent's permission request: its PermissionCard, answered through
 *   that agent's useChatActions().respondPermission, as in its chat;
 * - a chat agent's question: its QuestionCard and answerQuestion;
 * - a Clubhouse permission request: Review opens the usual dialog
 *   (GrantRequestDialog); the Dispatcher's own show as PendingApprovals,
 *   with other computers' requests it may answer;
 * - a helper an orchestrator asked to dispose: Review opens the usual dialog
 *   (HelperDisposeRequestDialog);
 * - anything answered only in its own view (a terminal prompt, a helper start)
 *   says where.
 *
 * Only a person's click or tap (or a key pressed on a focused card) answers.
 * The cards never take focus by themselves, and nothing from the voice
 * session reaches this component: it reads the agent, chat and request
 * stores, never a transcript or a voice event. Answering doesn't touch the
 * call. It lives outside the voice folder on purpose, so no voice file imports
 * a path that answers anything; VoiceCallApprovals.test.tsx proves the
 * behaviour (voice events answer nothing, only a click does).
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Agent } from '../../../shared/types';
import { useAnswering } from '../../stores/chatStore';
import { usePendingPermissionStore } from '../../stores/pendingPermissionStore';
import { grantRequestsByAgent, useGrantRequestStore } from '../../stores/grantRequestStore';
import { useHelperDisposeRequestStore } from '../../stores/helperDisposeRequestStore';
import { Button } from '../../components/Button';
import { AgentAvatar } from '../agents/AgentAvatar';
import { QueuePermissionCard } from '../agents/QueuePermissionCard';
import { PermissionCard, QuestionCard, createQuestionDraft, type QuestionDraft } from '../agents/chat/ApprovalDock';
import { useChatActions, useChatState, type ChatActions } from '../agents/chat/useChatSession';
import { commandForRequest, diffsForRequest, planForRequest } from '../agents/chat/view-model';
import { isWaitingReason, needsAttentionKey, type NeedsAttentionItem } from '../../chrome/sidebar/treeModel';
import { useNeedsAttentionHere } from '../../chrome/sidebar/useNeedsAttention';
import { isDispatcherAgent, useDispatcherStore, visibleRequestAgentId } from './dispatcherStore';
import { PendingApprovals } from './PendingApprovals';

/** A stable key for a queue entry: host + agent + authoritative request id (or reason) (#5261). */
const keyOf = (item: NeedsAttentionItem) => needsAttentionKey(item);

export function VoiceCallApprovals() {
  const { items, projectNames } = useNeedsAttentionHere();
  // Errors and failed tools show in Needs you but ask nothing of the person.
  const queue = useMemo(() => items.filter((item) => isWaitingReason(item.reason)), [items]);
  // The card shown stays put as others arrive or go; when it goes, the oldest left shows.
  const [shownKey, setShownKey] = useState<string | null>(null);
  const index = Math.max(0, queue.findIndex((item) => keyOf(item) === shownKey));
  const shown = queue[index];
  useEffect(() => {
    if (shown && keyOf(shown) !== shownKey) setShownKey(keyOf(shown));
  }, [shown, shownKey]);
  if (!shown) return null;
  const step = (by: number) => setShownKey(keyOf(queue[(index + by + queue.length) % queue.length]));
  const project = isDispatcherAgent(shown.agent) ? 'Dispatcher' : projectNames[shown.agent.projectId];

  return (
    <div
      className="flex flex-col gap-2 rounded-xl border border-surface-1 bg-ctp-mantle px-3.5 py-3"
      data-testid="voice-call-approval"
      data-reason={shown.reason}
      data-agent-id={shown.agent.id}
      data-request-id={shown.requestId}
      data-chat-request-id={shown.chatRequestId}
      data-request-source={shown.requestSource}
    >
      <div className="flex items-center gap-2 min-w-0">
        <AgentAvatar agent={shown.agent} size="xs" />
        <span className="flex flex-col min-w-0">
          <span className="text-[13px] font-medium text-ctp-text truncate" data-testid="voice-call-approval-agent">{shown.agent.name}</span>
          {project && <span className="text-xs text-ctp-overlay1 truncate" data-testid="voice-call-approval-project">{project}</span>}
        </span>
        <span className="ml-auto flex items-center gap-1 flex-shrink-0">
          {/* Live, so a screen reader hears the count change as requests arrive or are answered. */}
          <span className="text-xs text-ctp-subtext0 tabular-nums" role="status" aria-live="polite" data-testid="voice-call-approval-count">
            {index + 1} of {queue.length}
          </span>
          {queue.length > 1 && (
            <>
              <Button kind="quiet" onClick={() => step(-1)} aria-label="Previous request" data-testid="voice-call-approval-previous">Previous</Button>
              <Button kind="quiet" onClick={() => step(1)} aria-label="Next request" data-testid="voice-call-approval-next">Next</Button>
            </>
          )}
        </span>
      </div>
      <Answer key={keyOf(shown)} item={shown} />
    </div>
  );
}

/** The existing answer for one kind of request, or where it is answered. */
function Answer({ item }: { item: NeedsAttentionItem }) {
  const { agent, reason, message } = item;
  const note = (text: string) => (
    <div className="flex flex-col gap-1 text-sm" data-testid="voice-call-approval-note">
      <span className="text-ctp-text break-words">{message}</span>
      <span className="text-xs text-ctp-subtext0">{text}</span>
    </div>
  );
  switch (reason) {
    case 'permission':
      if (item.requestSource === 'queue' && !item.chatRequestId && item.requestId) {
        return (
          <QueuePermission
            agent={agent}
            requestId={item.requestId}
            unlinkedChatContext={item.unlinkedQueueSource}
            fallback={note(`Answer it in ${agent.name}'s terminal.`)}
          />
        );
      }
      return (
        <ChatPermission
          agent={agent}
          requestId={item.requestId}
          chatRequestId={item.chatRequestId}
          fallback={note(`Answer it in ${agent.name}'s terminal.`)}
        />
      );
    case 'question':
      return <ChatQuestion agent={agent} fallback={note(`Answer it in ${agent.name}'s terminal.`)} />;
    case 'grant_request':
      return <GrantReview agent={agent} message={message} />;
    case 'dispose_request':
      return (
        <div className="flex items-center justify-between gap-3 text-sm">
          <span className="text-ctp-text break-words min-w-0">{message}</span>
          <Button onClick={() => useHelperDisposeRequestStore.getState().review(agent.id)} data-testid="voice-call-approval-review">Review</Button>
        </div>
      );
    case 'start_request':
      return note(`Approve or decline it in ${agent.name}'s Helpers card.`);
    default:
      return note(`Answer it in ${agent.name}'s terminal.`);
  }
}

/**
 * ChatView's check around an answer: it goes only to the session the card was
 * drawn for, while that request is still pending, and once (a second click
 * while the first is in flight does nothing). useChatActions' live stillWaiting
 * check stays the final guard.
 */
function useGuardedAnswer(
  agentId: string,
  sessionId: string | null | undefined,
  pending: readonly string[],
  kind: 'permission' | 'question',
  expectedRequestId?: string,
  expectedQueueRequestId?: string,
) {
  const actions = useChatActions(agentId);
  const locks = useRef(new Map<string, symbol>());
  const [locked, setLocked] = useState<ReadonlySet<string>>(() => new Set());
  const drawn = useRef({ agentId, sessionId, pending: new Set(pending), expectedRequestId, expectedQueueRequestId });
  drawn.current = { agentId, sessionId, pending: new Set(pending), expectedRequestId, expectedQueueRequestId };
  // A new agent or session starts clean.
  useEffect(() => { locks.current.clear(); setLocked(new Set()); }, [agentId, sessionId]);
  const answer = async (id: string, send: () => Promise<boolean>) => {
    const now = drawn.current;
    if (now.agentId !== agentId || now.sessionId !== sessionId
      || (expectedRequestId !== undefined && id !== expectedRequestId)
      || actions.isSessionCurrent?.(sessionId ?? null) === false
      || actions.isRequestCurrent?.(sessionId ?? null, id, kind) === false
      || !now.pending.has(id) || locks.current.has(id)) return false;
    if (expectedQueueRequestId !== undefined) {
      const queued = usePendingPermissionStore.getState().byRequestId[expectedQueueRequestId];
      if (!queued || queued.agentId !== agentId || (queued.chatRequestId && queued.chatRequestId !== id)) return false;
    }
    const token = Symbol();
    locks.current.set(id, token);
    setLocked(new Set(locks.current.keys()));
    let ok = false;
    try { ok = await send(); return ok; } finally {
      if (!ok && locks.current.get(id) === token) { locks.current.delete(id); setLocked(new Set(locks.current.keys())); }
    }
  };
  return {
    locked,
    respondPermission: ((id, ...response) => answer(id, () => actions.respondPermission(id, ...response))) as ChatActions['respondPermission'],
    answerQuestion: ((id, answers) => answer(id, () => actions.answerQuestion(id, answers))) as ChatActions['answerQuestion'],
  };
}

/** An unlinked queue-backed permission request, answered exclusively through pendingPermissionStore (#5261). */
function QueuePermission({
  agent,
  requestId,
  unlinkedChatContext,
  fallback,
}: {
  agent: Agent;
  requestId: string;
  unlinkedChatContext?: boolean;
  fallback: ReactNode;
}) {
  const entry = usePendingPermissionStore((s) => s.byRequestId[requestId]);
  if (!entry || entry.agentId !== agent.id) return fallback;
  return (
    <QueuePermissionCard
      key={requestId}
      agentId={agent.id}
      agentName={agent.name}
      requestId={requestId}
      unlinkedChatContext={unlinkedChatContext}
    />
  );
}

/** A chat agent's requested permission, matched by authoritative request identity (#5261). */
function ChatPermission({
  agent,
  requestId,
  chatRequestId,
  fallback,
}: {
  agent: Agent;
  requestId?: string;
  chatRequestId?: string;
  fallback: ReactNode;
}) {
  const state = useChatState(agent.id);
  // Match only an explicit chatRequestId (or [0] for status-only items that carry no requestId).
  // Never probe chat pendingPermissions with an unlinked queue UUID (#5261).
  const permission = chatRequestId
    ? state?.pendingPermissions.find((p) => p.requestId === chatRequestId)
    : !requestId
      ? state?.pendingPermissions[0]
      : undefined;
  const queueRequestId = requestId && permission && requestId !== permission.requestId ? requestId : undefined;
  const guarded = useGuardedAnswer(
    agent.id,
    state?.sessionId,
    state?.pendingPermissions.map((p) => p.requestId) ?? [],
    'permission',
    permission?.requestId,
    queueRequestId,
  );
  const busy = useAnswering(agent.id, permission?.requestId ?? '') || guarded.locked.has(permission?.requestId ?? '');
  if (!permission || !state) return fallback;
  return (
    <PermissionCard
      key={permission.requestId}
      autoFocus={false}
      compact
      request={permission}
      queueSize={chatRequestId ? 1 : state.pendingPermissions.length}
      agentName={agent.name}
      extras={state.capabilities?.permissionExtras}
      plan={planForRequest(state.items, permission)}
      diffs={diffsForRequest(state.items, permission)}
      command={commandForRequest(state.items, permission)}
      busy={busy}
      onRespond={guarded.respondPermission}
    />
  );
}

/** A chat agent's oldest question, answered as its chat answers it. */
function ChatQuestion({ agent, fallback }: { agent: Agent; fallback: ReactNode }) {
  const state = useChatState(agent.id);
  const question = state?.pendingQuestions[0];
  const guarded = useGuardedAnswer(agent.id, state?.sessionId, state?.pendingQuestions.map((q) => q.requestId) ?? [], 'question', question?.requestId);
  const busy = useAnswering(agent.id, question?.requestId ?? '') || guarded.locked.has(question?.requestId ?? '');
  // One draft per request, as ChatView keeps them: the next question in the queue never opens with this one's choices.
  const [drafts, setDrafts] = useState<Record<string, QuestionDraft>>({});
  if (!question) return fallback;
  const id = question.requestId;
  return (
    <QuestionCard
      key={id}
      autoFocus={false}
      request={question}
      busy={busy}
      onAnswer={guarded.answerQuestion}
      draft={drafts[id]}
      onDraftChange={(update) => setDrafts((previous) => ({
        ...previous, [id]: typeof update === 'function' ? update(previous[id] ?? createQuestionDraft()) : update,
      }))}
    />
  );
}

/** Clubhouse permission requests: the Dispatcher's own card, or Review for any other agent's. */
function GrantReview({ agent, message }: { agent: Agent; message: string }) {
  const dispatcher = useDispatcherStore((s) => s.state);
  const requests = useGrantRequestStore((s) => s.requests);
  if (isDispatcherAgent(agent)) return <PendingApprovals agentId={agent.id} />;
  // The same request Needs you opens for this row (ChromeSidebar selectNeedsYou).
  const asking = grantRequestsByAgent(requests, (id) => visibleRequestAgentId(id, dispatcher))[agent.id]?.[0];
  return (
    <div className="flex items-center justify-between gap-3 text-sm">
      <span className="text-ctp-text break-words min-w-0">{message}</span>
      {asking && <Button onClick={() => useGrantRequestStore.getState().review(asking.agentId)} data-testid="voice-call-approval-review">Review</Button>}
    </div>
  );
}
