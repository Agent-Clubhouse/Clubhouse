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
export async function answerControllerAsk(agentId: string, sessionId: string, runId: string, kind: 'permission' | 'question', requestId: string, answer: string | ChatQuestionAnswers, extras?: PermissionResponseExtras): Promise<boolean> {
  const snapshot = currentControllerSnapshot(agentId);
  if (!snapshot || snapshot.sessionId !== sessionId || snapshot.runId !== runId || !(kind === 'permission' ? snapshot.permissions : snapshot.questions).some((p) => p.requestId === requestId)) return false;
  try {
    const result = kind === 'permission'
      ? await window.clubhouse.chat.respondPermission(agentId, requestId, answer as string, extras, sessionId, runId)
      : await window.clubhouse.chat.answerQuestion(agentId, requestId, answer as ChatQuestionAnswers, sessionId, runId);
    if (result && result.status === 'rejected') throw new Error(result.message);
    return true;
  } catch (error) { // telemetry-exempt: shown as a toast, and the request stays open to answer again
    useToastStore.getState().addToast(error instanceof Error ? error.message : "Couldn't answer the request", 'error');
    return false;
  }
}

/** Coalesce each active attachment; obsolete attachments cannot block or overwrite it. */
export function initControllerAskSync(): () => void {
  let agentId: string | null = null;
  let revision = 0;
  let attachment = 0;
  let inFlight = false;
  let queued = false;
  let immediateRetry = true;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryOrigin: number | undefined;
  let delayedAttempt = 0;
  const cancelSchedule = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    retryOrigin = undefined;
    delayedAttempt = 0;
  };
  const later = (ticket: number, lane: number): void => {
    const delays = [2_000, 10_000, 30_000];
    if (disposed || ticket !== revision || lane !== attachment || delayedAttempt === delays.length) return;
    retryOrigin ??= Date.now();
    const delay = Math.max(0, retryOrigin + delays[delayedAttempt++] - Date.now());
    timer = setTimeout(() => {
      timer = undefined;
      if (disposed || ticket !== revision || lane !== attachment) return;
      queued = true;
      immediateRetry = false;
      pump();
    }, delay);
  };
  const pump = (): void => {
    if (disposed || inFlight || !queued || !agentId) return;
    queued = false;
    inFlight = true;
    const id = agentId;
    const ticket = revision;
    const lane = attachment;
    const retry = immediateRetry;
    void (async () => {
      let failed = false;
      try {
        let snapshot: ChatPendingAsksSnapshot | undefined;
        try { snapshot = await window.clubhouse.chat.getPendingAsks(id); }
        catch { // telemetry-exempt: read again at once, then on a delay
          if (disposed || ticket !== revision || lane !== attachment) return;
          if (!retry) { failed = true; return; }
          try { snapshot = await window.clubhouse.chat.getPendingAsks(id); }
          catch { /* telemetry-exempt: read again on a delay */ failed = true; return; }
        }
        if (!disposed && ticket === revision && lane === attachment && id === agentId) {
          cancelSchedule();
          useControllerAskStore.setState({ agentId: id, snapshot });
        }
      } finally {
        if (lane === attachment) {
          inFlight = false;
          if (failed) later(ticket, lane);
          pump();
        }
      }
    })();
  };
  const request = () => { cancelSchedule(); revision++; queued = true; immediateRetry = true; pump(); };
  const attach = () => {
    cancelSchedule();
    const state = useDispatcherStore.getState().state;
    agentId = state?.workRunning ? state.agentId : null;
    attachment++;
    inFlight = false;
    revision++;
    queued = !!agentId;
    immediateRetry = true;
    useControllerAskStore.setState({ agentId, snapshot: undefined });
    pump();
  };
  const off = [window.clubhouse.chat.onEvent((event) => {
    if (agentId === event.agentId && ['session_started', 'session_ended', 'permission_request', 'permission_resolved', 'question', 'question_resolved', 'turn_ended'].includes(event.type)) request();
  }), useDispatcherStore.subscribe((next, previous) => {
    if (next.state?.agentId !== previous.state?.agentId || next.state?.workRunning !== previous.state?.workRunning) attach();
  })];
  attach();
  return () => { disposed = true; revision++; cancelSchedule(); off.forEach((unsubscribe) => unsubscribe()); };
}
