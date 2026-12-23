import { useEffect, useMemo, useRef, useState } from 'react';
import { selectPendingForAgent, usePendingPermissionStore } from '../../../stores/pendingPermissionStore';
import type { ChatActions } from './useChatSession';

/**
 * Which of an agent's waiting requests its view shows, and answering each one once.
 * `waiting` holds the request ids of this session in the order shown; it must be memoized.
 */
export function usePendingAnswers({ agentId, sessionId, waiting, actions }: {
  agentId: string;
  sessionId: string | null;
  waiting: readonly string[];
  actions: ChatActions;
}) {
  const [selectedRequest, selectRequest] = useState<string | null>(null);
  const [selectedQueueRequest, setSelectedQueueRequest] = useState<string | null>(null);
  const target = usePendingPermissionStore((s) => s.selectedTarget);
  const appliedTargetNonce = useRef<number | null>(null);
  const supersedePendingTarget = () => {
    const latest = usePendingPermissionStore.getState().selectedTarget;
    if (latest?.agentId === agentId) appliedTargetNonce.current = latest.nonce;
  };
  const pendingQueueById = usePendingPermissionStore((s) => s.byRequestId);
  const unlinkedQueue = useMemo(
    () => selectPendingForAgent({ byRequestId: pendingQueueById }, agentId).filter((p) => !p.chatRequestId),
    [pendingQueueById, agentId],
  );
  // An answer sent from another view of this agent disables the card here too.
  const [answered, setAnswered] = useState<ReadonlySet<string>>(() => new Set());
  const answerLocks = useRef(new Map<string, symbol>());
  const currentSession = useRef({ agentId, sessionId });
  currentSession.current = { agentId, sessionId };
  const selectionSession = useRef({ agentId, sessionId });

  useEffect(() => {
    const previous = selectionSession.current;
    if (previous.agentId === agentId && previous.sessionId === sessionId) return;
    const firstHydration = previous.agentId === agentId && previous.sessionId === null && sessionId !== null;
    selectionSession.current = { agentId, sessionId };
    answerLocks.current.clear();
    setAnswered(new Set());
    selectRequest(null);
    if (!firstHydration) setSelectedQueueRequest(null);
  }, [agentId, sessionId]);

  useEffect(() => {
    if (!target || target.agentId !== agentId || appliedTargetNonce.current === target.nonce) return;
    if (target.chatRequestId) {
      if (waiting.includes(target.chatRequestId)) {
        appliedTargetNonce.current = target.nonce;
        setSelectedQueueRequest(null);
        selectRequest(target.chatRequestId);
      }
      return;
    }
    if (target.source === 'queue' && target.requestId && unlinkedQueue.some((p) => p.requestId === target.requestId)) {
      // Queue-only / legacy entry without chatRequestId: route to QueuePermissionCard,
      // never probe chat pendingPermissions with a queue UUID (#5261).
      appliedTargetNonce.current = target.nonce;
      setSelectedQueueRequest(target.requestId);
    }
  }, [target, agentId, waiting, unlinkedQueue]);

  useEffect(() => {
    for (const id of answerLocks.current.keys()) if (!waiting.includes(id)) answerLocks.current.delete(id);
    setAnswered((previous) => ([...previous].some((id) => !waiting.includes(id))
      ? new Set([...previous].filter((id) => waiting.includes(id))) : previous));
  }, [waiting, agentId, sessionId]);

  // An answer goes to the request the user acted on, and only while it is still waiting. This check is as fresh as the
  // last render; the live-store check in useChatActions (stillWaiting) is the real guard, and a test covers it.
  const waitingNow = useRef(waiting);
  waitingNow.current = waiting;
  const answer = async (kind: 'permission' | 'question', id: string, send: () => Promise<boolean>) => {
    const current = currentSession.current;
    if (current.agentId !== agentId || current.sessionId !== sessionId
      || actions.isSessionCurrent?.(sessionId) === false
      || actions.isRequestCurrent?.(sessionId, id, kind) === false
      || !waitingNow.current.includes(id) || answerLocks.current.has(id)) return false;
    const token = Symbol();
    answerLocks.current.set(id, token);
    setAnswered(new Set(answerLocks.current.keys()));
    let ok = false;
    try { ok = await send(); return ok; }
    finally {
      if (!ok && answerLocks.current.get(id) === token) { answerLocks.current.delete(id); setAnswered(new Set(answerLocks.current.keys())); }
    }
  };
  const respondPermission: ChatActions['respondPermission'] = (id, ...response) => answer('permission', id, () => actions.respondPermission(id, ...response));

  return {
    unlinkedQueue,
    queueIndex: Math.max(0, unlinkedQueue.findIndex((p) => p.requestId === selectedQueueRequest)),
    selectQueue: (requestId: string) => { supersedePendingTarget(); setSelectedQueueRequest(requestId); },
    requestIndex: Math.max(0, waiting.indexOf(selectedRequest ?? '')),
    selectRequest: (requestId: string) => { supersedePendingTarget(); selectRequest(requestId); },
    answered,
    answer,
    respondPermission,
    currentSession,
  };
}

/** "2 pending; showing 1 of 2", with the buttons that move between them. */
export function PendingSteps({ kind = '', ids, index, onSelect }: { kind?: 'queue ' | ''; ids: readonly string[]; index: number; onSelect: (requestId: string) => void }) {
  return (
    <>
      <span role="status">{ids.length} {kind}pending{ids.length > 1 ? `; showing ${index + 1} of ${ids.length}` : ''}</span>
      {ids.length > 1 && <>
        <button type="button" disabled={index === 0} onClick={() => onSelect(ids[index - 1])}>Previous {kind}request</button>
        <button type="button" disabled={index === ids.length - 1} onClick={() => onSelect(ids[index + 1])}>Next {kind}request</button>
      </>}
    </>
  );
}
