import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { isQuestionStatus } from '../../../shared/chat-agent-status';
import type { PendingPermission, PendingQuestion } from '../../stores/chatStore';
import { createChatViewState, foldChatEvents, useChatStore } from '../../stores/chatStore';
import { usePendingPermissionStore } from '../../stores/pendingPermissionStore';
import { mergeQueueAndChatPermissions, type PendingPermissionAttention } from '../../chrome/sidebar/treeModel';
import { useDispatcherStore } from './dispatcherStore';

export type ControllerAsk = {
  permission?: PendingPermissionAttention;
  questionTool?: boolean;
  question?: PendingQuestion;
  /** Alternate representations of the same question wait, never answer targets. */
  notificationIds: string[];
};

export function controllerAsks(
  agentId: string | null | undefined,
  running: boolean,
  queue: readonly PendingPermissionAttention[],
  permissions: readonly PendingPermission[],
  questions: readonly PendingQuestion[],
): ControllerAsk[] {
  if (!agentId || !running) return [];
  const merged = [...new Map(mergeQueueAndChatPermissions(queue.filter((p) => p.agentId === agentId), { [agentId]: permissions })
    .map((p) => [p.chatRequestId ?? p.requestId, p])).values()];
  const questionTools = merged.filter((p) => isQuestionStatus({ state: 'needs_permission', toolName: p.toolName, message: p.message ?? '' }));
  const matches = (question: PendingQuestion) => merged.filter((p) => p.chatRequestId === question.requestId);
  const covered = new Set(questions.flatMap(matches));
  return [
    ...merged.filter((p) => !covered.has(p)).map((permission) => ({
      permission, questionTool: questionTools.includes(permission), notificationIds: [permission.chatRequestId ?? permission.requestId],
    })),
    ...questions.map((question) => ({ question, notificationIds: [question.requestId, ...matches(question).map((p) => p.chatRequestId ?? p.requestId)] })),
  ];
}

export function useControllerAsks(): ControllerAsk[] {
  const [agentId, running] = useDispatcherStore(useShallow((s) => [s.state?.agentId, !!s.state?.workRunning] as const));
  const queue = usePendingPermissionStore((s) => s.byRequestId);
  const [permissions, questions] = useChatStore(useShallow((s) => [agentId && s.live[agentId] === true ? s.agents[agentId]?.pendingPermissions : undefined, agentId && s.live[agentId] === true ? s.agents[agentId]?.pendingQuestions : undefined] as const));
  return useMemo(() => controllerAsks(agentId, running, Object.values(queue), permissions ?? [], questions ?? []), [agentId, running, queue, permissions, questions]);
}

/** Seed only live cards, once per attachment/session; never read history. */
export function initControllerAskSync(): () => void {
  let binding = '';
  let generation = 0;
  let runSession = '';
  let runStartSeq = 0;
  let disposed = false;
  let pending: { agentId: string; events: import('../../../shared/chat').ChatEvent[] } | null = null;
  const sync = () => {
    const state = useDispatcherStore.getState().state;
    const id = state?.workRunning ? state.agentId : null;
    const store = useChatStore.getState();
    if (!id) { binding = ''; generation++; pending = null; runSession = ''; runStartSeq = 0; return; }
    if (!window.clubhouse.chat.getPendingAsks) return;
    const cached = store.agents[id];
    const nextBinding = `${id}:${cached?.sessionId ?? ''}:${runStartSeq}`;
    if (binding === nextBinding) return;
    binding = nextBinding;
    const ticket = ++generation;
    const buffer = { agentId: id, events: [] as import('../../../shared/chat').ChatEvent[] };
    pending = buffer;
    // Cached asks from before attach/restart are not evidence of a current wait.
    if (cached) useChatStore.setState((s) => ({ agents: { ...s.agents, [id]: { ...cached, pendingPermissions: [], pendingQuestions: [] } } }));
    const read = window.clubhouse.chat.getPendingAsks?.(id);
    if (!read) { pending = null; return; }
    void read.then((snapshot) => {
      if (disposed || ticket !== generation) return;
      const current = useChatStore.getState().agents[id];
      pending = null;
      if (snapshot && runSession && (snapshot.sessionId !== runSession || (snapshot.sessionStartedSeq !== undefined && snapshot.sessionStartedSeq < runStartSeq))) return;
      if (!snapshot && !current) return;
      const runEvents = snapshot ? buffer.events.filter((event) => event.sessionId === snapshot.sessionId && event.seq > (snapshot.sessionStartedSeq ?? runStartSeq)) : [];
      const replayed = snapshot ? foldChatEvents({ ...createChatViewState(id), sessionId: snapshot.sessionId, pendingPermissions: snapshot.permissions, pendingQuestions: snapshot.questions }, id, runEvents) : undefined;
      runSession = snapshot?.sessionId ?? runSession;
      runStartSeq = snapshot?.sessionStartedSeq ?? runStartSeq;
      binding = `${id}:${snapshot?.sessionId ?? current?.sessionId ?? ''}:${runStartSeq}`;
      useChatStore.setState((s) => ({
        agents: { ...s.agents, [id]: { ...(current && current.sessionId === snapshot?.sessionId ? current : createChatViewState(id)), sessionId: snapshot?.sessionId ?? current?.sessionId ?? null, lastSeq: snapshot ? { ...current?.lastSeq, [snapshot.sessionId]: Math.max(current?.lastSeq[snapshot.sessionId] ?? 0, snapshot.sessionStartedSeq ?? 0) } : current?.lastSeq ?? {}, pendingPermissions: replayed?.pendingPermissions ?? [], pendingQuestions: replayed?.pendingQuestions ?? [] } },
        live: { ...s.live, [id]: !!snapshot && !runEvents.some((event) => event.type === 'session_ended') },
      }));
    }).catch(() => { if (ticket === generation) pending = null; });
  };
  const off = [window.clubhouse.chat.onEvent((event) => {
    const id = useDispatcherStore.getState().state?.agentId;
    if (id !== event.agentId) return;
    if (event.type === 'session_started') {
      const current = useChatStore.getState().agents[id];
      if (current?.sessionId !== event.sessionId || (runSession === event.sessionId && event.seq <= runStartSeq)) return;
      runSession = event.sessionId;
      runStartSeq = event.seq;
      binding = '';
      pending = null;
      sync();
      return;
    }
    if (pending?.agentId === event.agentId && (event.sessionId !== runSession || event.seq > runStartSeq)
      && ['permission_request', 'permission_resolved', 'question', 'question_resolved', 'turn_ended', 'session_ended'].includes(event.type)) pending.events.push(event);
  }), useDispatcherStore.subscribe((next, previous) => {
    if (next.state?.agentId !== previous.state?.agentId || next.state?.workRunning !== previous.state?.workRunning) sync();
  })];
  sync();
  return () => { disposed = true; generation++; off.forEach((unsubscribe) => unsubscribe()); };
}
