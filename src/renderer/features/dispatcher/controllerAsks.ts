import { useMemo } from 'react';
import { isQuestionStatus } from '../../../shared/chat-agent-status';
import type { PendingPermission, PendingQuestion } from '../../stores/chatStore';
import { useChatStore } from '../../stores/chatStore';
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
  const unlinked = questionTools.filter((p) => !p.chatRequestId);
  const legacyMatch = questions.length === 1 && questionTools.length === 1 && unlinked.length === 1
    && !merged.some((p) => p.chatRequestId === questions[0].requestId);
  const matches = (question: PendingQuestion) => merged.filter((p) => p.chatRequestId
    ? p.chatRequestId === question.requestId
    : questionTools.includes(p) && legacyMatch);
  const covered = new Set(questions.flatMap(matches));
  return [
    ...merged.filter((p) => !covered.has(p)).map((permission) => ({
      permission, questionTool: questionTools.includes(permission), notificationIds: [permission.chatRequestId ?? permission.requestId],
    })),
    ...questions.map((question) => ({ question, notificationIds: [question.requestId, ...matches(question).map((p) => p.chatRequestId ?? p.requestId)] })),
  ];
}

export function useControllerAsks(): ControllerAsk[] {
  const state = useDispatcherStore((s) => s.state);
  const queue = usePendingPermissionStore((s) => s.byRequestId);
  const chat = useChatStore((s) => state?.agentId && s.live[state.agentId] === true ? s.agents[state.agentId] : undefined);
  return useMemo(() => controllerAsks(state?.agentId, !!state?.workRunning, Object.values(queue), chat?.pendingPermissions ?? [], chat?.pendingQuestions ?? []), [state?.agentId, state?.workRunning, queue, chat?.pendingPermissions, chat?.pendingQuestions]);
}

/** Read pending snapshots at attach/start even when nobody opens the debug transcript. */
export function initControllerAskSync(): () => void {
  let binding = '';
  let session = '';
  const sync = () => {
    const state = useDispatcherStore.getState().state;
    const id = state?.workRunning ? state.agentId : null;
    if (!id) { binding = ''; session = ''; return; }
    const current = useChatStore.getState();
    const nextSession = current.agents[id]?.sessionId ?? '';
    if (binding === id && (session === nextSession || current.loading[id])) return;
    binding = id;
    session = nextSession;
    void current.loadTranscript(id, undefined, 'scoped-remount');
  };
  const off = [useDispatcherStore.subscribe(sync), useChatStore.subscribe((next, previous) => {
    const id = useDispatcherStore.getState().state?.agentId;
    if (id && next.agents[id]?.sessionId !== previous.agents[id]?.sessionId) sync();
  })];
  sync();
  return () => off.forEach((unsubscribe) => unsubscribe());
}
