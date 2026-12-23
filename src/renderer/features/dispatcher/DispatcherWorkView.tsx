import { ControllerAskView } from './ControllerAskView';
import { useDispatcherStore } from './dispatcherStore';
import { useControllerWaiting } from '../../chrome/sidebar/useNeedsAttention';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { InspectorScribeDetail } from '../../../shared/dispatcher-inspector';
import { createChatViewState, useAnswering } from '../../stores/chatStore';
import { QueuePermissionCard } from '../agents/QueuePermissionCard';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { ChatStream } from '../agents/chat/ChatStream';
import { formatWhen } from '../agents/chat/MessageBlocks';
import { CHAT_TRANSCRIPT_TAIL, useChatActions, useChatLoading, useChatState, useChatTranscript, useEarlierHistory } from '../agents/chat/useChatSession';
import { PendingSteps, usePendingAnswers } from '../agents/chat/usePendingAnswers';
import { PermissionCard } from '../agents/chat/ApprovalDock';
import { ApprovalAgentContext, InlineApprovalContext } from '../agents/chat/InlineApproval';
import { commandForRequest, diffsForRequest, planForRequest } from '../agents/chat/view-model';
import { useDispatcherHelpers } from './dispatcherHelpers';
import { helperStatusLine } from '../../../shared/helper-ownership';
import { activeRunSince, startedFreshNotice } from './work-conversation';
import { useDispatcherDebugHelpers, useDispatcherDebugScribes } from './dispatcherDebug';
import { formatExpiryCountdown, formatHelperStatus, formatModelBadge, formatScribeSpend, formatScribeStatus } from './debug-format';
import { requestErrorText } from './inspector/inspector-text';
import { DISPATCHER_CONTROLLER_NAME } from '../../../shared/dispatcher-name';

/** An agent's transcript and live events, as these read-only views show them. */
function useTranscript(agentId: string) {
  useChatTranscript(agentId, CHAT_TRANSCRIPT_TAIL);
  const earlier = useEarlierHistory(agentId);
  const stored = useChatState(agentId);
  const loading = useChatLoading(agentId);
  const empty = useMemo(() => createChatViewState(agentId), [agentId]);
  const state = stored ?? empty;
  const activeSince = activeRunSince(stored);
  const runList = state.runs;
  const runs = useMemo(() => ({ list: runList, activeSince }), [runList, activeSince]);
  return { state, stored, earlier, loading, activeSince, runs };
}
type Transcript = ReturnType<typeof useTranscript>;

function TranscriptStream({ chat, agentName }: { chat: Transcript; agentName: string }) {
  return (
    <ChatStream
      state={chat.state}
      agentName={agentName}
      announce={false}
      emptyMessage={chat.loading && !chat.stored ? 'Loading' : 'Nothing here yet.'}
      runs={chat.runs}
      onShowEarlier={chat.earlier.partial ? chat.earlier.loadAll : undefined}
    />
  );
}

/** The current native session, when it started and whether it is active. */
function SessionLine({ chat: { state, activeSince } }: { chat: Transcript }) {
  const startedAt = state.runs[0]?.startedAt ?? state.sessionStartedAt;
  if (!state.sessionId) return null;
  return (
    <p data-testid="dispatcher-work-conversation" data-active={activeSince !== null}>
      Session{' '}
      <span className="font-mono select-text text-ctp-subtext0" data-testid="dispatcher-work-native-id">{state.nativeSessionId ?? 'not reported yet'}</span>
      {startedAt !== null && <>, started {formatWhen(startedAt)}</>}
      , {activeSince !== null ? 'active' : 'ended'}.
    </p>
  );
}

function StartedFreshLine({ chat }: { chat: Transcript }) {
  const fresh = startedFreshNotice(chat.stored);
  return fresh && <p data-testid="dispatcher-work-started-fresh">Started fresh {formatWhen(fresh.ts)}. Earlier sessions are not resumed.</p>;
}

/**
 * The Dispatcher debug view's read-only chat of its controller (#3188): its
 * transcript and live events. Pending asks open the existing approval cards.
 * The debug transcript has no composer.
 *
 * It tells now from history (#3242): the header names the current native
 * conversation, when it started, whether it is active, and a fresh start;
 * each CLI run gets a boundary saying whether it is active or ended; and
 * errors carry their time, with those of an ended run marked as such.
 */
export function DispatcherWorkView({ agentId }: { agentId: string }) {
  const waiting = useControllerWaiting();
  const chat = useTranscript(agentId);
  if (waiting) return <ControllerAskView agentId={agentId} />;
  return (
    <div className="h-full flex flex-col bg-ctp-base" data-testid="dispatcher-work-view" data-agent-id={agentId}>
      <div className="flex-shrink-0 px-7 py-2 flex flex-col gap-0.5 text-xs text-ctp-overlay1 border-b border-surface-0">
        <h2 className="font-medium text-ctp-subtext0">{DISPATCHER_CONTROLLER_NAME}</h2>
        <p data-testid="dispatcher-work-note">Debug view of the Dispatcher&rsquo;s controller. Read only.</p>
        <SessionLine chat={chat} />
        <StartedFreshLine chat={chat} />
      </div>
      <div className="flex-1 min-h-0 flex flex-col">
        <TranscriptStream chat={chat} agentName={DISPATCHER_CONTROLLER_NAME} />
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
  const chat = useTranscript(agentId);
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
        <SessionLine chat={chat} />
        <StartedFreshLine chat={chat} />
      </div>
      <div className="flex-1 min-h-0 flex flex-col">
        <TranscriptStream chat={chat} agentName={title} />
      </div>
    </div>
  );
}

function ScribeTranscriptStream({ agentId, agentName }: { agentId: string; agentName: string }) {
  const chat = useTranscript(agentId);
  return (
    <div className="flex-1 min-h-0 flex flex-col" data-testid="scribe-debug-stream" data-agent-id={agentId}>
      {chat.state.sessionId && (
        <div className="flex-shrink-0 px-7 py-1.5 text-xs text-ctp-overlay1 border-b border-surface-0">
          <SessionLine chat={chat} />
        </div>
      )}
      <div className="flex-1 min-h-0 flex flex-col">
        <TranscriptStream chat={chat} agentName={agentName} />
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
 * permission prompt, which only a person answers here with a click. Nothing
 * answers it automatically. No composer: the Dispatcher is in charge of it.
 */
export function DispatcherHelperView({ agentId }: { agentId: string }) {
  const controller = useDispatcherStore((s) => s.state?.agentId === agentId);
  return controller ? <ControllerAskView agentId={agentId} /> : <DispatcherHelperAgentView agentId={agentId} />;
}

function DispatcherHelperAgentView({ agentId }: { agentId: string }) {
  const helper = useDispatcherHelpers().find((h) => h.agentId === agentId) ?? null;
  const actions = useChatActions(agentId);
  const chat = useTranscript(agentId);
  const { state } = chat;
  const name = helper?.name ?? agentId;

  const pending = state.pendingPermissions;
  const waiting = useMemo(() => pending.map((p) => p.requestId), [pending]);
  const { unlinkedQueue, queueIndex, selectQueue, requestIndex, selectRequest, answered, respondPermission } =
    usePendingAnswers({ agentId, sessionId: state.sessionId, waiting, actions });
  const activeQueuePermission = unlinkedQueue[queueIndex];
  const permission = pending[requestIndex];
  const permissionBusy = useAnswering(agentId, permission?.requestId ?? '') || answered.has(permission?.requestId ?? '');

  const permissionCard = (request: (typeof pending)[number], busy: boolean) => (
    <PermissionCard
      key={request.requestId}
      autoFocus={false}
      busy={busy}
      request={request}
      queueSize={1}
      agentName={name}
      extras={state.capabilities?.permissionExtras}
      plan={planForRequest(state.items, request)}
      diffs={diffsForRequest(state.items, request)}
      command={commandForRequest(state.items, request)}
      onRespond={respondPermission}
    />
  );

  const inlineApproval = (requestId: string, busy: boolean, itemSessionId?: string) => {
    if (itemSessionId && itemSessionId !== state.sessionId) return null;
    const p = pending.find((r) => r.requestId === requestId);
    if (!p) return null;
    return permissionCard(p, busy || answered.has(requestId));
  };

  return (
    <div className="h-full flex flex-col bg-ctp-base" data-testid="dispatcher-helper-view" data-agent-id={agentId}>
      <div className="flex-shrink-0 px-7 py-2 flex flex-col gap-0.5 text-xs text-ctp-overlay1 border-b border-surface-0">
        <h2 className="font-medium text-ctp-subtext0">{name}</h2>
        <p data-testid="dispatcher-helper-view-note">A helper the Dispatcher started. The Dispatcher is in charge of it; you can answer its permission prompts here.</p>
        {helper && <p data-testid="dispatcher-helper-view-status">{helperStatusLine(helper, Date.now())}</p>}
        {helper?.task && <p className="truncate" title={helper.task} data-testid="dispatcher-helper-view-task">{helper.task}</p>}
      </div>
      <div className="flex-1 min-h-0 flex flex-col">
        <ApprovalAgentContext.Provider value={agentId}>
        <InlineApprovalContext.Provider value={inlineApproval}>
        <TranscriptStream chat={chat} agentName={name} />
        </InlineApprovalContext.Provider>
        </ApprovalAgentContext.Provider>
      </div>
      {(permission || activeQueuePermission) && (
        <div className="flex-shrink-0 px-7 py-2 border-t border-surface-0 flex flex-col gap-1.5" data-testid="dispatcher-helper-permission">
          {activeQueuePermission && (
            <>
              {unlinkedQueue.length > 1 && (
                <div className="flex flex-wrap items-center gap-2 text-[12px] text-ctp-subtext0" data-testid="dispatcher-helper-queue-permission-nav">
                  <PendingSteps kind="queue " ids={unlinkedQueue.map((p) => p.requestId)} index={queueIndex} onSelect={selectQueue} />
                </div>
              )}
              <QueuePermissionCard
                key={activeQueuePermission.requestId}
                agentId={agentId}
                agentName={name}
                requestId={activeQueuePermission.requestId}
                unlinkedChatContext={pending.length > 0}
              />
            </>
          )}
          {permission && (
            <>
              {pending.length > 1 && (
                <div className="flex flex-wrap items-center gap-2 text-[12px] text-ctp-subtext0" data-testid="dispatcher-helper-permission-nav">
                  <PendingSteps ids={waiting} index={requestIndex} onSelect={selectRequest} />
                </div>
              )}
              {permissionCard(permission, permissionBusy)}
            </>
          )}
        </div>
      )}
    </div>
  );
}
