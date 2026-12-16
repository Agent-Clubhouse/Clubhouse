import { useEffect, useRef, useState } from 'react';
import type { ChatPendingAsksSnapshot, ChatQuestionAnswers, PermissionResponseExtras } from '../../../shared/chat';
import { usePendingPermissionStore } from '../../stores/pendingPermissionStore';
import { PermissionCard, QuestionCard } from '../agents/chat/ApprovalDock';
import { commandForRequest, diffsForRequest, planForRequest } from '../agents/chat/view-model';
import { answerControllerAsk, useControllerAsks, useControllerSnapshot } from './controllerAsks';
import { useDispatcherStore } from './dispatcherStore';
import { openDispatcher } from './dispatcherNav';
import { useDispatcherDebugStore } from './dispatcherDebug';

export function ControllerAskView({ agentId }: { agentId: string }) {
  const snapshot = useControllerSnapshot(agentId);
  const asks = useControllerAsks();
  const name = useDispatcherStore((s) => s.state?.config?.name || 'Dispatcher');
  const debug = useDispatcherDebugStore((s) => s.on);
  const target = usePendingPermissionStore((s) => s.selectedTarget);
  const consumed = useRef<number | null>(null);
  const [selected, select] = useState<{ sessionId: string; kind: 'permission' | 'question'; id: string } | null>(null);
  useEffect(() => {
    if (!target || target.agentId !== agentId) { select(null); return; }
    if (!snapshot || consumed.current === target.nonce) return;
    consumed.current = target.nonce;
    select({ sessionId: snapshot.sessionId, kind: target.kind ?? 'permission', id: target.chatRequestId ?? target.requestId ?? '' });
  }, [target, agentId, snapshot?.sessionId]);
  const present = selected !== null && snapshot !== undefined && snapshot.sessionId === selected.sessionId
    && (selected.kind === 'question' ? snapshot.questions : snapshot.permissions).some((ask) => ask.requestId === selected.id);
  useEffect(() => { if (selected && !present) select(null); }, [selected, present]);
  useEffect(() => { if (!debug && !asks.length) openDispatcher(); }, [debug, asks.length]);
  return <div className="h-full flex flex-col bg-ctp-base" data-testid="dispatcher-helper-view" data-agent-id={agentId}>
    <div className="px-7 py-2 text-xs text-ctp-overlay1">
      <h2 className="font-medium text-ctp-subtext0">{name}</h2>
      <p data-testid="dispatcher-helper-view-note">You can answer the Dispatcher’s permission prompts and questions here.</p>
    </div>
    <div className="px-7 py-2 flex flex-col gap-1.5" data-testid="controller-ask-list">
      {asks.map((ask) => <button type="button" key={ask.notificationIds[0]} className="text-left text-sm text-ctp-text hover:underline" onClick={() => usePendingPermissionStore.getState().selectTarget({ agentId, kind: ask.question ? 'question' : 'permission', source: 'chat', requestId: ask.question?.requestId ?? ask.permission?.requestId, chatRequestId: ask.permission?.chatRequestId })}>
        {ask.question?.questions[0]?.prompt ?? ask.permission?.message ?? 'Review request'}
      </button>)}
    </div>
    {present && snapshot && selected && <div className="px-7 py-2" data-testid="dispatcher-helper-permission">
      <ControllerAskCard key={`${snapshot.sessionId}:${selected.kind}:${selected.id}`} agentId={agentId} snapshot={snapshot} kind={selected.kind} requestId={selected.id} name={name} />
    </div>}
  </div>;
}

/** The exact selected host card, shared by the controller view and call screen. */
export function ControllerAskCard({ agentId, snapshot, kind, requestId, name }: { agentId: string; snapshot: ChatPendingAsksSnapshot; kind: 'permission' | 'question'; requestId: string; name: string }) {
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const send = async (id: string, answer: string | ChatQuestionAnswers, extras?: PermissionResponseExtras) => {
    if (locked.current || id !== requestId) return false;
    locked.current = true;
    setBusy(true);
    const sent = await answerControllerAsk(agentId, snapshot.sessionId, kind, id, answer, extras);
    if (!sent) { locked.current = false; setBusy(false); }
    return sent;
  };
  if (kind === 'question') {
    const question = snapshot.questions.find((ask) => ask.requestId === requestId);
    return question ? <QuestionCard request={question} busy={busy} autoFocus={false} onAnswer={send} /> : null;
  }
  const permission = snapshot.permissions.find((ask) => ask.requestId === requestId);
  return permission ? <PermissionCard request={permission} queueSize={1} agentName={name} busy={busy} autoFocus={false} onRespond={send} plan={planForRequest([], permission)} diffs={diffsForRequest([], permission)} command={commandForRequest([], permission)} /> : null;
}
