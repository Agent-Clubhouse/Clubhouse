import { openDispatcher } from './dispatcherNav';
import { useControllerAsks } from './controllerAsks';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { InspectorScribeDetail } from '../../../shared/dispatcher-inspector';
import { createChatViewState, useAnswering, type PendingQuestion } from '../../stores/chatStore';
import { usePendingPermissionStore, selectPendingForAgent } from '../../stores/pendingPermissionStore';
import { QueuePermissionCard } from '../agents/QueuePermissionCard';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { ChatStream } from '../agents/chat/ChatStream';
import { formatWhen } from '../agents/chat/MessageBlocks';
import { CHAT_TRANSCRIPT_TAIL, useChatActions, useChatLoading, useChatState, useChatTranscript, useEarlierHistory, type ChatActions } from '../agents/chat/useChatSession';
import { PermissionCard, QuestionCard } from '../agents/chat/ApprovalDock';
import { ApprovalAgentContext, InlineApprovalContext } from '../agents/chat/InlineApproval';
import { commandForRequest, diffsForRequest, planForRequest } from '../agents/chat/view-model';
import { useDispatcherStore } from './dispatcherStore';
import { useDispatcherHelpers } from './dispatcherHelpers';
import { helperStatusLine } from '../../../shared/helper-ownership';
import { activeRunSince, startedFreshNotice } from './work-conversation';
import { useDispatcherDebugHelpers, useDispatcherDebugScribes, useDispatcherDebugStore } from './dispatcherDebug';
import { formatExpiryCountdown, formatHelperStatus, formatModelBadge, formatScribeSpend, formatScribeStatus } from './debug-format';
import { requestErrorText } from './inspector/inspector-text';
import { useControllerWaiting } from '../../chrome/sidebar/useNeedsAttention';
import { DISPATCHER_CONTROLLER_NAME } from '../../../shared/dispatcher-name';

/**
 * The Dispatcher debug view's read-only chat of its controller (#3188): its
 * transcript and live events, with the existing approval view while it waits
 * for permission or an answer. It has no composer.
 *
 * It tells now from history (#3242): the header names the current native
 * conversation, when it started, whether it is active, and a fresh start;
 * each CLI run gets a boundary saying whether it is active or ended; and
 * errors carry their time, with those of an ended run marked as such.
 */
export function DispatcherWorkView({ agentId }: { agentId: string }) {
  const waiting = useControllerWaiting();
  useChatTranscript(agentId, CHAT_TRANSCRIPT_TAIL);
  const earlier = useEarlierHistory(agentId);
  const stored = useChatState(agentId);
  const loading = useChatLoading(agentId);
  const empty = useMemo(() => createChatViewState(agentId), [agentId]);
  const state = stored ?? empty;
  const activeSince = activeRunSince(stored);
  const runList = state.runs;
  const runs = useMemo(() => ({ list: runList, activeSince }), [runList, activeSince]);
  const fresh = startedFreshNotice(stored);
  const startedAt = state.runs[0]?.startedAt ?? state.sessionStartedAt;
  if (waiting) return <DispatcherHelperView agentId={agentId} />;
  return (
    <div className="h-full flex flex-col bg-ctp-base" data-testid="dispatcher-work-view" data-agent-id={agentId}>
      <div className="flex-shrink-0 px-7 py-2 flex flex-col gap-0.5 text-xs text-ctp-overlay1 border-b border-surface-0">
        <h2 className="font-medium text-ctp-subtext0">{DISPATCHER_CONTROLLER_NAME}</h2>
        <p data-testid="dispatcher-work-note">Debug view of the Dispatcher&rsquo;s controller. Read only.</p>
        {state.sessionId && (
          <p data-testid="dispatcher-work-conversation" data-active={activeSince !== null}>
            Session{' '}
            <span className="font-mono select-text text-ctp-subtext0" data-testid="dispatcher-work-native-id">{state.nativeSessionId ?? 'not reported yet'}</span>
            {startedAt !== null && <>, started {formatWhen(startedAt)}</>}
            , {activeSince !== null ? 'active' : 'ended'}.
          </p>
        )}
        {fresh && (
          <p data-testid="dispatcher-work-started-fresh">Started fresh {formatWhen(fresh.ts)}. Earlier sessions are not resumed.</p>
        )}
      </div>
      <div className="flex-1 min-h-0 flex flex-col">
        <ChatStream
          state={state}
          agentName={DISPATCHER_CONTROLLER_NAME}
          announce={false}
          emptyMessage={loading && !stored ? 'Loading' : 'Nothing here yet.'}
          runs={runs}
          onShowEarlier={earlier.partial ? earlier.loadAll : undefined}
        />
      </div>
    </div>
  );
}

function useProviderName(): (id: string | null) => string {
  const all = useOrchestratorStore((s) => s.allOrchestrators);
  return useCallback((id) => (id ? all.find((o) => o.id === id)?.displayName ?? id : ''), [all]);
}

/**
 * Read-only transcript and live event stream for one generic controller helper (#4757).
 * Strictly read-only: no composer, approvals or interactive controls.
 */
export function DispatcherHelperDebugView({ agentId }: { agentId: string }) {
  const helper = useDispatcherDebugHelpers().find((h) => h.agentId === agentId) ?? null;
  const providerName = useProviderName();
  useChatTranscript(agentId, CHAT_TRANSCRIPT_TAIL);
  const earlier = useEarlierHistory(agentId);
  const stored = useChatState(agentId);
  const loading = useChatLoading(agentId);
  const empty = useMemo(() => createChatViewState(agentId), [agentId]);
  const state = stored ?? empty;
  const activeSince = activeRunSince(stored);
  const runList = state.runs;
  const runs = useMemo(() => ({ list: runList, activeSince }), [runList, activeSince]);
  const fresh = startedFreshNotice(stored);
  const startedAt = state.runs[0]?.startedAt ?? state.sessionStartedAt;
  const title = helper?.name ?? agentId;
  const modelBadge = helper ? formatModelBadge(helper.provider, helper.model, helper.effort, providerName) : null;
  const metaParts = helper
    ? [
        'Helper',
        formatHelperStatus(helper.status),
        modelBadge,
        helper.targetProjectPath ?? null,
      ].filter((p): p is string => !!p)
    : ['Helper'];

  return (
    <div className="h-full flex flex-col bg-ctp-base" data-testid="dispatcher-helper-debug-view" data-agent-id={agentId}>
      <div className="flex-shrink-0 px-7 py-2 flex flex-col gap-0.5 text-xs text-ctp-overlay1 border-b border-surface-0">
        <h2 className="font-medium text-ctp-subtext0">{title}</h2>
        <p data-testid="dispatcher-helper-debug-note">Debug view of a Dispatcher controller helper. Read only.</p>
        <p data-testid="dispatcher-helper-debug-meta">{metaParts.join(', ')}</p>
        {state.sessionId && (
          <p data-testid="dispatcher-work-conversation" data-active={activeSince !== null}>
            Session{' '}
            <span className="font-mono select-text text-ctp-subtext0" data-testid="dispatcher-work-native-id">{state.nativeSessionId ?? 'not reported yet'}</span>
            {startedAt !== null && <>, started {formatWhen(startedAt)}</>}
            , {activeSince !== null ? 'active' : 'ended'}.
          </p>
        )}
        {fresh && (
          <p data-testid="dispatcher-work-started-fresh">Started fresh {formatWhen(fresh.ts)}. Earlier sessions are not resumed.</p>
        )}
      </div>
      <div className="flex-1 min-h-0 flex flex-col">
        <ChatStream
          state={state}
          agentName={title}
          announce={false}
          emptyMessage={loading && !stored ? 'Loading' : 'Nothing here yet.'}
          runs={runs}
          onShowEarlier={earlier.partial ? earlier.loadAll : undefined}
        />
      </div>
    </div>
  );
}

function ScribeTranscriptStream({ agentId, agentName }: { agentId: string; agentName: string }) {
  useChatTranscript(agentId, CHAT_TRANSCRIPT_TAIL);
  const earlier = useEarlierHistory(agentId);
  const stored = useChatState(agentId);
  const loading = useChatLoading(agentId);
  const empty = useMemo(() => createChatViewState(agentId), [agentId]);
  const state = stored ?? empty;
  const activeSince = activeRunSince(stored);
  const runList = state.runs;
  const runs = useMemo(() => ({ list: runList, activeSince }), [runList, activeSince]);
  const startedAt = state.runs[0]?.startedAt ?? state.sessionStartedAt;
  return (
    <div className="flex-1 min-h-0 flex flex-col" data-testid="scribe-debug-stream" data-agent-id={agentId}>
      {state.sessionId && (
        <div className="flex-shrink-0 px-7 py-1.5 text-xs text-ctp-overlay1 border-b border-surface-0">
          <p data-testid="dispatcher-work-conversation" data-active={activeSince !== null}>
            Session{' '}
            <span className="font-mono select-text text-ctp-subtext0" data-testid="dispatcher-work-native-id">{state.nativeSessionId ?? 'not reported yet'}</span>
            {startedAt !== null && <>, started {formatWhen(startedAt)}</>}
            , {activeSince !== null ? 'active' : 'ended'}.
          </p>
        </div>
      )}
      <div className="flex-1 min-h-0 flex flex-col">
        <ChatStream
          state={state}
          agentName={agentName}
          announce={false}
          emptyMessage={loading && !stored ? 'Loading' : 'Nothing here yet.'}
          runs={runs}
          onShowEarlier={earlier.partial ? earlier.loadAll : undefined}
        />
      </div>
    </div>
  );
}

/**
 * Read-only scribe debug panel and live pass transcript stream (#4757).
 * Shows active brief, cursor, working notes, raw event count, recent episodes and spend,
 * plus the active or latest pass helper's read-only stream. No composer, approvals or controls.
 */
export function DispatcherScribeDebugView({ scribeId, fallbackAgentId }: { scribeId: string; fallbackAgentId: string | null }) {
  const cached = useDispatcherDebugScribes().find((s) => s.scribeId === scribeId) ?? null;
  const providerName = useProviderName();
  const [detail, setDetail] = useState<InspectorScribeDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(true);
  const cachedUpdatedAt = cached?.updatedAt ?? 0;

  useEffect(() => {
    let live = true;
    setLoadingDetail(true);
    setDetailError(null);
    window.clubhouse.dispatcher.inspector.scribeDetail(scribeId).then(
      (result) => {
        if (!live) return;
        setDetail(result);
        setLoadingDetail(false);
      },
      (err: unknown) => {
        if (!live) return;
        setDetailError(requestErrorText(err));
        setLoadingDetail(false);
      },
    );
    return () => { live = false; };
  }, [scribeId, cachedUpdatedAt]);

  const scribe = detail?.scribe ?? cached;
  const streamAgentId = scribe?.latestHelperAgentId ?? fallbackAgentId;
  const title = scribe?.title ?? scribeId;
  const modelBadge = scribe ? formatModelBadge(scribe.provider, scribe.model, scribe.effort, providerName) : null;
  const expiryText = scribe ? formatExpiryCountdown(scribe.expiresAt) : null;
  const episodes = detail?.recentEpisodes ?? [];

  return (
    <div
      className="h-full flex flex-col bg-ctp-base"
      data-testid="dispatcher-scribe-debug-view"
      data-scribe-id={scribeId}
      data-agent-id={streamAgentId ?? undefined}
    >
      <div
        className="flex-shrink-0 max-h-[45%] overflow-y-auto px-7 py-2.5 flex flex-col gap-2 text-xs text-ctp-overlay1 border-b border-surface-0"
        data-testid="scribe-debug-panel"
      >
        <div className="flex flex-col gap-0.5">
          <h2 className="font-medium text-ctp-subtext0">{title}</h2>
          <p data-testid="dispatcher-scribe-debug-note">Debug view of a Dispatcher scribe. Read only.</p>
          {scribe && (
            <>
              <p data-testid="scribe-debug-meta">
                {[
                  'Scribe',
                  formatScribeStatus(scribe.status, scribe.running),
                  modelBadge,
                  expiryText,
                  scribe.lastPass > 0 ? `Pass ${scribe.lastPass}` : null,
                ].filter((p): p is string => !!p).join(', ')}
              </p>
              <p data-testid="scribe-debug-counts">
                {[
                  `Cursor ${scribe.cursor}`,
                  scribe.rawEventCount !== undefined ? `${scribe.rawEventCount} raw ${scribe.rawEventCount === 1 ? 'event' : 'events'}` : null,
                  scribe.episodeCount !== undefined ? `${scribe.episodeCount} ${scribe.episodeCount === 1 ? 'episode' : 'episodes'}` : null,
                  `${scribe.openFindingsCount} open ${scribe.openFindingsCount === 1 ? 'finding' : 'findings'}`,
                ].filter((p): p is string => !!p).join(', ')}
              </p>
              <p data-testid="scribe-debug-spend">Spend {formatScribeSpend(scribe.spend)}</p>
            </>
          )}
        </div>

        {detailError && (
          <p className="text-ctp-error" role="alert" data-testid="scribe-debug-error">{detailError}</p>
        )}

        {scribe && (
          <>
            <div data-testid="scribe-debug-brief">
              <p className="font-medium text-ctp-subtext0 mb-0.5">Active brief</p>
              <p className="whitespace-pre-wrap break-words text-ctp-text select-text">
                {scribe.brief ?? 'No brief recorded.'}
              </p>
              {scribe.goals.length > 0 && (
                <ul className="mt-1 list-disc pl-4 text-ctp-subtext0" data-testid="scribe-debug-goals">
                  {scribe.goals.map((goal, idx) => <li key={idx}>{goal}</li>)}
                </ul>
              )}
            </div>

            <div data-testid="scribe-debug-working-notes">
              <p className="font-medium text-ctp-subtext0 mb-0.5">Working notes</p>
              {scribe.workingNotes ? (
                <pre className="whitespace-pre-wrap break-words font-mono text-xs text-ctp-text bg-surface-0 rounded p-2 select-text">
                  {scribe.workingNotes}
                </pre>
              ) : (
                <p>No working notes yet.</p>
              )}
            </div>
          </>
        )}

        <div data-testid="scribe-debug-episodes">
          <p className="font-medium text-ctp-subtext0 mb-0.5">Recent episodes</p>
          {loadingDetail && episodes.length === 0 ? (
            <p role="status">Loading recent episodes</p>
          ) : episodes.length === 0 ? (
            <p>No episodes recorded yet.</p>
          ) : (
            <ul className="border-t border-surface-0">
              {episodes.map((ep) => (
                <li key={ep.id} className="border-b border-surface-0 py-1.5 flex flex-col gap-0.5" data-testid={`scribe-debug-episode-${ep.id}`}>
                  <p className="text-ctp-subtext0">
                    Pass {ep.pass}, {formatWhen(ep.ts)}, cursor {ep.cursorFrom} to {ep.cursorTo}
                    {ep.findingIds.length > 0 ? `, ${ep.findingIds.length} ${ep.findingIds.length === 1 ? 'finding' : 'findings'}` : ''}
                    {ep.openThreads.length > 0 ? `, ${ep.openThreads.length} open ${ep.openThreads.length === 1 ? 'thread' : 'threads'}` : ''}
                  </p>
                  <p className="text-ctp-text whitespace-pre-wrap break-words select-text">{ep.summary}</p>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {streamAgentId ? (
        <ScribeTranscriptStream agentId={streamAgentId} agentName={title} />
      ) : (
        <div className="flex-1 min-h-0 flex items-center justify-center text-xs text-ctp-overlay1" data-testid="scribe-debug-empty-stream">
          No scribe pass has run yet.
        </div>
      )}
    </div>
  );
}

/**
 * One of the Dispatcher's controller helpers, opened from the sidebar's
 * Helpers row (helper ownership): its state, task and transcript, and its
 * permission prompts, using the existing chat answer actions.
 * No composer: the Dispatcher is in charge of it.
 */
export function DispatcherHelperView({ agentId }: { agentId: string }) {
  const dispatcher = useDispatcherStore((s) => s.state);
  const controller = dispatcher?.agentId === agentId;
  const debug = useDispatcherDebugStore((s) => s.on);
  const helper = useDispatcherHelpers().find((h) => h.agentId === agentId) ?? null;
  useChatTranscript(agentId, CHAT_TRANSCRIPT_TAIL, !controller || debug);
  const earlier = useEarlierHistory(agentId);
  const stored = useChatState(agentId);
  const loading = useChatLoading(agentId);
  const actions = useChatActions(agentId);
  const empty = useMemo(() => createChatViewState(agentId), [agentId]);
  const state = stored ?? empty;
  const activeSince = activeRunSince(stored);
  const runList = state.runs;
  const runs = useMemo(() => ({ list: runList, activeSince }), [runList, activeSince]);
  const name = controller ? dispatcher?.config?.name || 'Dispatcher' : helper?.name ?? 'Helper';

  const controllerAsks = useControllerAsks();
  const pending = useMemo(() => controller ? state.pendingPermissions.filter((p) => controllerAsks.some((ask) => ask.permission?.chatRequestId === p.requestId || ask.permission?.requestId === p.requestId)) : state.pendingPermissions, [controller, state.pendingPermissions, controllerAsks]);
  const [controllerSelected, setControllerSelected] = useState(false);
  const [selectedQuestion, selectQuestion] = useState<string | null>(null);
  const [selectedRequest, selectRequest] = useState<string | null>(null);
  const [selectedQueueRequest, setSelectedQueueRequest] = useState<string | null>(null);
  const selectedPermissionTarget = usePendingPermissionStore((s) => s.selectedTarget);
  useEffect(() => {
    if (controller && !debug && controllerAsks.length === 0 && !loading) openDispatcher();
  }, [controller, debug, controllerAsks.length, loading]);
  const appliedTargetNonce = useRef<number | null>(null);
  const supersedePendingTarget = () => {
    const target = usePendingPermissionStore.getState().selectedTarget;
    if (target?.agentId === agentId) appliedTargetNonce.current = target.nonce;
  };
  const selectRequestManually = (requestId: string) => { supersedePendingTarget(); selectRequest(requestId); };
  const selectQueueManually = (requestId: string) => { supersedePendingTarget(); setSelectedQueueRequest(requestId); };
  const pendingQueueById = usePendingPermissionStore((s) => s.byRequestId);
  const unlinkedQueue = useMemo(
    () => selectPendingForAgent({ byRequestId: pendingQueueById }, agentId).filter((p) => !p.chatRequestId && (!controller || controllerAsks.some((ask) => ask.permission?.requestId === p.requestId))),
    [pendingQueueById, agentId, controller, controllerAsks],
  );
  const [answered, setAnswered] = useState<ReadonlySet<string>>(() => new Set());
  const answerLocks = useRef(new Map<string, symbol>());
  const currentSession = useRef({ agentId, sessionId: state.sessionId });
  currentSession.current = { agentId, sessionId: state.sessionId };
  const selectionSession = useRef({ agentId, sessionId: state.sessionId });
  const pendingIds = useRef(new Set<string>());
  pendingIds.current = new Set(pending.map((p) => p.requestId));

  useEffect(() => {
    if (selectionSession.current.agentId === agentId && selectionSession.current.sessionId === state.sessionId) return;
    const firstHydration = selectionSession.current.agentId === agentId
      && selectionSession.current.sessionId === null && state.sessionId !== null;
    selectionSession.current = { agentId, sessionId: state.sessionId };
    answerLocks.current.clear();
    setAnswered(new Set());
    selectRequest(null);
    selectQuestion(null);
    setControllerSelected(false);
    if (!firstHydration) setSelectedQueueRequest(null);
  }, [agentId, state.sessionId]);

  useEffect(() => {
    if (!selectedPermissionTarget || selectedPermissionTarget.agentId !== agentId) {
      if (!controller) return;
      setControllerSelected(false);
      selectQuestion(null);
      selectRequest(null);
      setSelectedQueueRequest(null);
      return;
    }
    if (appliedTargetNonce.current === selectedPermissionTarget.nonce) return;
    setControllerSelected(true);
    selectQuestion(null);
    selectRequest(null);
    setSelectedQueueRequest(null);
    if (selectedPermissionTarget.kind === 'question') {
      appliedTargetNonce.current = selectedPermissionTarget.nonce;
      selectQuestion(selectedPermissionTarget.requestId ?? selectedPermissionTarget.chatRequestId ?? null);
      return;
    }
    if (selectedPermissionTarget.chatRequestId) {
      if (pending.some((p) => p.requestId === selectedPermissionTarget.chatRequestId)) {
        appliedTargetNonce.current = selectedPermissionTarget.nonce;
        setSelectedQueueRequest(null);
        selectRequest(selectedPermissionTarget.chatRequestId);
      }
      return;
    }
    if (selectedPermissionTarget.source === 'queue' && selectedPermissionTarget.requestId
      && unlinkedQueue.some((p) => p.requestId === selectedPermissionTarget.requestId)) {
      // Queue-only / legacy entry without chatRequestId: route to QueuePermissionCard,
      // never probe chat pendingPermissions with a queue UUID (#5261).
      appliedTargetNonce.current = selectedPermissionTarget.nonce;
      setSelectedQueueRequest(selectedPermissionTarget.requestId);
    }
  }, [selectedPermissionTarget, agentId, pending, unlinkedQueue, controller]);

  useEffect(() => {
    const ids = new Set(pending.map((p) => p.requestId));
    for (const id of answerLocks.current.keys()) if (!ids.has(id)) answerLocks.current.delete(id);
    setAnswered((previous) => (previous.size && [...previous].some((id) => !ids.has(id))
      ? new Set([...previous].filter((id) => ids.has(id))) : previous));
  }, [pending]);

  useEffect(() => {
    if (controller && controllerSelected && !controllerAsks.some((ask) => ask.question?.requestId === selectedQuestion || ask.permission?.requestId === selectedQueueRequest || ask.permission?.chatRequestId === selectedRequest || ask.permission?.requestId === selectedRequest)) {
      setControllerSelected(false);
      selectQuestion(null);
      selectRequest(null);
      setSelectedQueueRequest(null);
    }
  }, [controller, controllerSelected, controllerAsks, selectedQuestion, selectedRequest, selectedQueueRequest]);

  const selectedQueueIndex = Math.max(0, unlinkedQueue.findIndex((p) => p.requestId === selectedQueueRequest));
  const activeQueuePermission = controller ? (controllerSelected ? unlinkedQueue.find((p) => p.requestId === selectedQueueRequest) : undefined) : unlinkedQueue[selectedQueueIndex];
  const selectedIndex = Math.max(0, pending.findIndex((p) => p.requestId === selectedRequest));
  const permission = controller ? (controllerSelected ? pending.find((p) => p.requestId === selectedRequest) : undefined) : pending[selectedIndex];
  const permissionBusy = useAnswering(agentId, permission?.requestId ?? '') || answered.has(permission?.requestId ?? '');

  const respondPermission: ChatActions['respondPermission'] = async (id, ...response) => {
    const current = currentSession.current;
    if ((controller && (useDispatcherStore.getState().state?.agentId !== agentId || !useDispatcherStore.getState().state?.workRunning)) || current.agentId !== agentId || current.sessionId !== state.sessionId
      || actions.isSessionCurrent?.(state.sessionId) === false
      || actions.isRequestCurrent?.(state.sessionId, id, 'permission') === false
      || !pendingIds.current.has(id) || answerLocks.current.has(id)) return false;
    const token = Symbol();
    answerLocks.current.set(id, token);
    setAnswered(new Set(answerLocks.current.keys()));
    let ok = false;
    try { ok = await actions.respondPermission(id, ...response); return ok; }
    finally {
      if (!ok && answerLocks.current.get(id) === token) {
        answerLocks.current.delete(id);
        setAnswered(new Set(answerLocks.current.keys()));
      }
    }
  };

  const inlineApproval = (requestId: string, busy: boolean, itemSessionId?: string) => {
    if (itemSessionId && itemSessionId !== state.sessionId) return null;
    const p = pending.find((r) => r.requestId === requestId);
    if (!p) return null;
    return (
      <PermissionCard
        autoFocus={false}
        busy={busy || answered.has(requestId)}
        key={p.requestId}
        request={p}
        queueSize={1}
        agentName={name}
        extras={state.capabilities?.permissionExtras}
        plan={planForRequest(state.items, p)}
        diffs={diffsForRequest(state.items, p)}
        command={commandForRequest(state.items, p)}
        onRespond={respondPermission}
      />
    );
  };

  return (
    <div className="h-full flex flex-col bg-ctp-base" data-testid="dispatcher-helper-view" data-agent-id={agentId}>
      <div className="flex-shrink-0 px-7 py-2 flex flex-col gap-0.5 text-xs text-ctp-overlay1 border-b border-surface-0">
        <h2 className="font-medium text-ctp-subtext0">{name}</h2>
        <p data-testid="dispatcher-helper-view-note">{controller ? 'You can answer the Dispatcher’s permission prompts and questions here.' : 'A helper the Dispatcher started. The Dispatcher is in charge of it; you can answer its permission prompts here.'}</p>
        {helper && <p data-testid="dispatcher-helper-view-status">{helperStatusLine(helper, Date.now())}</p>}
        {helper?.task && <p className="truncate" title={helper.task} data-testid="dispatcher-helper-view-task">{helper.task}</p>}
      </div>
      <div className="flex-1 min-h-0 flex flex-col">
        <ApprovalAgentContext.Provider value={agentId}>
        <InlineApprovalContext.Provider value={inlineApproval}>
        <ChatStream
          state={state}
          agentName={name}
          announce={false}
          emptyMessage={loading && !stored ? 'Loading' : 'Nothing here yet.'}
          runs={runs}
          onShowEarlier={earlier.partial ? earlier.loadAll : undefined}
        />
        </InlineApprovalContext.Provider>
        </ApprovalAgentContext.Provider>
      </div>
      {controller && <div className="px-7 py-2 flex flex-col gap-1.5" data-testid="controller-ask-list">
        {controllerAsks.map((ask) => <button type="button" key={ask.notificationIds[0]} className="text-left text-sm text-ctp-text hover:underline" onClick={() => usePendingPermissionStore.getState().selectTarget({ agentId, kind: ask.question ? 'question' : 'permission', source: ask.permission?.source ?? 'chat', requestId: ask.question?.requestId ?? ask.permission?.requestId, chatRequestId: ask.permission?.chatRequestId })}>
          {ask.question?.questions[0]?.prompt ?? ask.permission?.message ?? 'Review request'}
        </button>)}
      </div>}
      {controller && controllerAsks.flatMap((ask) => ask.question ? [ask.question] : []).filter((question) => controllerSelected && question.requestId === selectedQuestion).map((question) => <ControllerQuestion key={`${agentId}:${state.sessionId}:${question.requestId}`} agentId={agentId} sessionId={state.sessionId} question={question} />)}
      {(permission || activeQueuePermission) && (
        <div className="flex-shrink-0 px-7 py-2 border-t border-surface-0 flex flex-col gap-1.5" data-testid="dispatcher-helper-permission">
          {activeQueuePermission && (
            <>
              {unlinkedQueue.length > 1 && (
                <div className="flex flex-wrap items-center gap-2 text-[12px] text-ctp-subtext0" data-testid="dispatcher-helper-queue-permission-nav">
                  <span role="status">{unlinkedQueue.length} queue pending; showing {selectedQueueIndex + 1} of {unlinkedQueue.length}</span>
                  <button type="button" disabled={selectedQueueIndex === 0} onClick={() => selectQueueManually(unlinkedQueue[selectedQueueIndex - 1].requestId)}>Previous queue request</button>
                  <button type="button" disabled={selectedQueueIndex === unlinkedQueue.length - 1} onClick={() => selectQueueManually(unlinkedQueue[selectedQueueIndex + 1].requestId)}>Next queue request</button>
                </div>
              )}
              <QueuePermissionCard
                key={activeQueuePermission.requestId}
                agentId={agentId}
                agentName={name}
                requestId={activeQueuePermission.requestId}
                isCurrent={() => !controller || (useDispatcherStore.getState().state?.agentId === agentId && !!useDispatcherStore.getState().state?.workRunning)}
                unlinkedChatContext={pending.length > 0}
              />
            </>
          )}
          {permission && (
            <>
              {pending.length > 1 && (
                <div className="flex flex-wrap items-center gap-2 text-[12px] text-ctp-subtext0" data-testid="dispatcher-helper-permission-nav">
                  <span role="status">{pending.length} pending; showing {selectedIndex + 1} of {pending.length}</span>
                  <button type="button" disabled={selectedIndex === 0} onClick={() => selectRequestManually(pending[selectedIndex - 1].requestId)}>Previous request</button>
                  <button type="button" disabled={selectedIndex === pending.length - 1} onClick={() => selectRequestManually(pending[selectedIndex + 1].requestId)}>Next request</button>
                </div>
              )}
              <PermissionCard
                key={permission.requestId}
                request={permission}
                queueSize={1}
                agentName={name}
                extras={state.capabilities?.permissionExtras}
                plan={planForRequest(state.items, permission)}
                diffs={diffsForRequest(state.items, permission)}
                command={commandForRequest(state.items, permission)}
                busy={permissionBusy}
                onRespond={respondPermission}
                autoFocus={false}
              />
            </>
          )}
        </div>
      )}
    </div>
  );
}

function ControllerQuestion({ agentId, sessionId, question }: { agentId: string; sessionId: string | null; question: PendingQuestion }) {
  const actions = useChatActions(agentId);
  const busy = useAnswering(agentId, question.requestId);
  const locked = useRef(false);
  const answer: ChatActions['answerQuestion'] = async (id, answers) => {
    const dispatcher = useDispatcherStore.getState().state;
    if (locked.current || id !== question.requestId || dispatcher?.agentId !== agentId || !dispatcher.workRunning
      || actions.isSessionCurrent?.(sessionId) === false
      || actions.isRequestCurrent?.(sessionId, id, 'question') === false) return false;
    locked.current = true;
    let sent = false;
    try { sent = await actions.answerQuestion(id, answers); return sent; }
    finally { if (!sent) locked.current = false; }
  };
  return <QuestionCard request={question} autoFocus={false} busy={busy} onAnswer={answer} />;
}
