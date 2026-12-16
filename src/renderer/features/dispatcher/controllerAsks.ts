import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { create } from 'zustand';
import type { ChatPendingAsksSnapshot, ChatQuestionAnswers, PermissionResponseExtras } from '../../../shared/chat';
import { useToastStore } from '../../stores/toastStore';
import { isQuestionStatus } from '../../../shared/chat-agent-status';
import type { PendingPermissionAttention } from '../../chrome/sidebar/treeModel';
import { useDispatcherStore } from './dispatcherStore';

export type ControllerAsk = {
  permission?: PendingPermissionAttention;
  questionTool?: boolean;
  question?: ChatPendingAsksSnapshot['questions'][number];
  /** Canonical native request identity, never an answer target inferred from display text. */
  notificationIds: string[];
};

function controllerAsks(agentId: string | null | undefined, snapshot: ChatPendingAsksSnapshot | undefined): ControllerAsk[] {
  if (!agentId || !snapshot) return [];
  const questions = new Set(snapshot.questions.map((q) => q.requestId));
  return [
    ...snapshot.permissions.filter((p) => !questions.has(p.requestId)).map((p) => ({
      permission: { agentId, requestId: p.requestId, chatRequestId: p.requestId, source: 'chat' as const, toolName: p.toolName ?? p.title, message: p.title, createdAt: p.ts },
      questionTool: isQuestionStatus({ state: 'needs_permission', toolName: p.toolName, message: p.title }),
      notificationIds: [p.requestId],
    })),
    ...snapshot.questions.map((question) => ({ question, notificationIds: [question.requestId] })),
  ];
}

export const useControllerAskStore = create<{ agentId: string | null; snapshot: ChatPendingAsksSnapshot | undefined }>(() => ({ agentId: null, snapshot: undefined }));

export function currentControllerSnapshot(agentId: string): ChatPendingAsksSnapshot | undefined {
  const state = useDispatcherStore.getState().state;
  const asks = useControllerAskStore.getState();
  return state?.workRunning && state.agentId === agentId && asks.agentId === agentId ? asks.snapshot : undefined;
}

export function useControllerSnapshot(agentId: string): ChatPendingAsksSnapshot | undefined {
  const running = useDispatcherStore((s) => s.state?.agentId === agentId && !!s.state.workRunning);
  return useControllerAskStore((s) => running && s.agentId === agentId ? s.snapshot : undefined);
}

export function useControllerAsks(): ControllerAsk[] {
  const [agentId, running] = useDispatcherStore(useShallow((s) => [s.state?.agentId, !!s.state?.workRunning] as const));
  const snapshot = useControllerAskStore((s) => s.agentId === agentId ? s.snapshot : undefined);
  return useMemo(() => controllerAsks(agentId, running ? snapshot : undefined), [agentId, running, snapshot]);
}

export function readControllerAsks(): ControllerAsk[] {
  const id = useDispatcherStore.getState().state?.agentId;
  const snapshot = id ? currentControllerSnapshot(id) : undefined;
  return controllerAsks(id, snapshot);
}

/** Snapshot-bound actions; neither controller asks nor their answers use chat history state. */
export async function answerControllerAsk(agentId: string, sessionId: string, kind: 'permission' | 'question', requestId: string, answer: string | ChatQuestionAnswers, extras?: PermissionResponseExtras): Promise<boolean> {
  const snapshot = currentControllerSnapshot(agentId);
  if (!snapshot || snapshot.sessionId !== sessionId || !(kind === 'permission' ? snapshot.permissions : snapshot.questions).some((p) => p.requestId === requestId)) return false;
  try {
    const result = kind === 'permission'
      ? await window.clubhouse.chat.respondPermission(agentId, requestId, answer as string, extras, sessionId)
      : await window.clubhouse.chat.answerQuestion(agentId, requestId, answer as ChatQuestionAnswers, sessionId);
    if (result && result.status === 'rejected') throw new Error(result.message);
    return true;
  } catch (error) {
    useToastStore.getState().addToast(error instanceof Error ? error.message : "Couldn't answer the request", 'error');
    return false;
  }
}

/** At most one host read and one queued refresh. Only a read begun after the latest event may apply. */
export function initControllerAskSync(): () => void {
  let agentId: string | null = null;
  let revision = 0;
  let inFlight = false;
  let queued = false;
  let disposed = false;
  const pump = () => {
    if (disposed || inFlight || !queued || !agentId) return;
    queued = false;
    inFlight = true;
    const id = agentId;
    const ticket = revision;
    void (async () => {
      try {
        let snapshot: ChatPendingAsksSnapshot | undefined;
        try { snapshot = await window.clubhouse.chat.getPendingAsks(id); }
        catch {
          if (disposed || ticket !== revision) return;
          try { snapshot = await window.clubhouse.chat.getPendingAsks(id); }
          catch { return; }
        }
        if (!disposed && ticket === revision && id === agentId) useControllerAskStore.setState({ agentId: id, snapshot });
      } finally { inFlight = false; pump(); }
    })();
  };
  const request = () => { revision++; queued = true; pump(); };
  const attach = () => {
    const state = useDispatcherStore.getState().state;
    agentId = state?.workRunning ? state.agentId : null;
    revision++;
    queued = !!agentId;
    useControllerAskStore.setState({ agentId, snapshot: undefined });
    pump();
  };
  const off = [window.clubhouse.chat.onEvent((event) => {
    if (agentId === event.agentId && ['session_started', 'session_ended', 'permission_request', 'permission_resolved', 'question', 'question_resolved', 'turn_ended'].includes(event.type)) request();
  }), useDispatcherStore.subscribe((next, previous) => {
    if (next.state?.agentId !== previous.state?.agentId || next.state?.workRunning !== previous.state?.workRunning) attach();
  })];
  attach();
  return () => { disposed = true; revision++; off.forEach((unsubscribe) => unsubscribe()); };
}
