/**
 * Native chat view for an agent running in the chat runtime
 * (docs/structured-chat-research.md, UI and Phase 1 "ChatView core").
 *
 * Renders purely from the agent's ChatViewState, which the chat store folds
 * from ChatEvent envelopes. Features a driver doesn't report in its
 * ChatCapabilities are hidden or disabled; nothing here checks provider ids.
 */

import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { isDispatcherAgent, useDispatcherStore } from '../../dispatcher/dispatcherStore';
import { DispatcherBehaviorChip } from '../../dispatcher/BehaviorChip';
import { PendingApprovals } from '../../dispatcher/PendingApprovals';
import { DISPATCHER_PROJECT_ID } from '../../../../shared/dispatcher-types';
import type { Agent } from '../../../../shared/types';
import type { PermissionLevel } from '../../../../shared/chat';
import { createChatViewState, useAnswering, useChatStore, type ChatItem, type ChatSessionView, type ChatViewState, type PendingPermission, type PendingQuestion, type QuestionItem } from '../../../stores/chatStore';
import { ChatHeader, runningToolTitle } from './ChatHeader';
import { ChatContextControl } from './ChatContextControl';
import { ChatAccessControl } from './ChatAccessControl';
import { ChatHistory } from './ChatHistory';
import { useRemoteChat } from './remote-chat';
import { ChatStream, type StreamJump } from './ChatStream';
import { AgentDetails } from '../details/LazyAgentDetails';
import { DetailsToggle } from '../details/DetailsToggle';
import { ChangesReview } from '../review/LazyChangesReview';
import { DOT_LABEL, StatusDot } from '../agent-status';
import { Button } from '../../../components/Button';
import { useAgentReview } from '../review/useAgentReview';
import { useAgentDetailsStore } from '../details/detailsStore';
import { ApprovalAgentContext, InlineApprovalContext, InlineQuestionContext } from './InlineApproval';
import { PermissionCard, QuestionCard, createQuestionDraft, type QuestionDraft } from './ApprovalDock';
import { XIcon } from './icons';
import { Composer, QueueList, TaskList, type ComposerContext, type ComposerLayout, type ComposerProps } from './Composer';
import { contextSummary, pendingContextChoice } from '../ContextWindowField';
import { useDurableConfig } from '../details/useDurableConfig';
import { openAgentSettingsOn } from '../agentSettingsPages';
import { useProjectStore } from '../../../stores/projectStore';
import { PendingSteps, usePendingAnswers } from './usePendingAnswers';
import { QueuePermissionCard } from '../QueuePermissionCard';
import { isRemoteProjectId, parseNamespacedId } from '../../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../../stores/annexClientStore';
import { useNarrow, useShortWindow } from '../pane/useNarrow';
import { CHAT_TRANSCRIPT_TAIL, useChatActions, useChatAttachments, useChatDraft, useChatDraftStore, useChatLoading, useChatSessionView, useChatState, useChatTranscript, useEarlierHistory, useStableCallback, type ChatActions, type PendingChatSend } from './useChatSession';
import { buildAgentMap, sameAgentMap, implementLevel, isRunningState, isSessionEnded, LEVEL_LABELS, needsManualPlanHandoff, requestPreview, type AgentMap, type SendAction } from './view-model';
import { HelperHeader } from '../helpers/HelperHeader';
import { SetupChangedBar } from '../../managed/SetupChangedBar';
import { groupChatDebugMarks, groupChatState, useGroupChatContext, type GroupChatDebugMark } from '../../dispatcher/group-chat';
import { useDispatcherDebug } from '../../dispatcher/dispatcherDebug';
import { DispatcherChatIntro } from '../../dispatcher/DispatcherIntro';
import { VoiceCallButton } from '../../dispatcher/voice/VoiceCallButton';
import { RemoteVoiceCallButton } from '../../dispatcher/voice-remote/RemoteVoiceCallButton';

/**
 * The pane's parts that read the session but not the transcript. They take the
 * session view and stable callbacks, so a streamed chunk re-renders the stream
 * and not them (#4463).
 */
const SessionHeader = memo(ChatHeader);
const SessionComposer = memo(Composer);
const SessionDetails = memo(AgentDetails);

type DraftComposerProps = Omit<ComposerProps, 'text' | 'onTextChange' | 'attachments' | 'onAttachmentsChange'> & {
  draftAgentId: string;
};

/** Isolates draft/attachment keystroke updates from ChatViewBody so typing doesn't re-render the chat pane. */
const DraftComposer = memo(function DraftComposer({ draftAgentId, ...rest }: DraftComposerProps) {
  const [draft, setDraft] = useChatDraft(draftAgentId);
  const [attachments, setAttachments] = useChatAttachments(draftAgentId);
  return (
    <SessionComposer
      {...rest}
      text={draft}
      onTextChange={setDraft}
      attachments={attachments}
      onAttachmentsChange={setAttachments}
    />
  );
});

function RestoreSavedSendButton({ agentId, pendingSend }: { agentId: string; pendingSend: boolean }) {
  const hasDraft = useChatDraftStore(
    (s) => !!s.drafts[agentId] || (s.attachments[agentId]?.length ?? 0) > 0,
  );
  return (
    <button
      type="button"
      className="ml-2 underline disabled:opacity-40"
      disabled={pendingSend || hasDraft}
      onClick={() => useChatDraftStore.getState().restoreSend(agentId)}
    >
      Restore saved message
    </button>
  );
}

/** Where a ChatView is shown; several can show the same agent at once. */
export type ChatViewContext = 'main' | 'popout' | 'canvas' | 'plugin';

export { CHAT_TRANSCRIPT_TAIL };

export interface ChatViewBodyProps {
  agent: Agent;
  state: ChatViewState;
  actions: ChatActions;
  loading?: boolean;
  onSwitchToTerminal?: () => void;
  switching?: boolean;
  context?: ChatViewContext;
  /** Set when earlier history wasn't loaded. */
  onShowEarlier?: () => void;
  onBrowseHistory?: () => void;
  /** The Dispatcher debug view (#3188): `state` isn't narrowed, and these mark what the chat would hide or clean. */
  debugMarks?: ReadonlyMap<string, GroupChatDebugMark>;
}

type PendingPrompt = { kind: 'permission'; request: PendingPermission } | { kind: 'question'; request: PendingQuestion };
const EMPTY_PENDING: PendingPrompt[] = [];
const EMPTY_WAITING: string[] = [];

function affectsAgentMap(item: ChatItem): boolean {
  return item.kind === 'turn_end' || item.kind === 'tool_call' || ('subagentId' in item && !!item.subagentId);
}

function canReuseAgentMap(
  prev: { items: readonly ChatItem[]; subagents: ChatViewState['subagents']; capabilities: ChatViewState['capabilities']; runState: ChatViewState['state'] },
  next: { items: readonly ChatItem[]; subagents: ChatViewState['subagents']; capabilities: ChatViewState['capabilities']; runState: ChatViewState['state'] },
): boolean {
  if (prev.subagents !== next.subagents || prev.capabilities !== next.capabilities || prev.runState !== next.runState) return false;
  const pn = prev.items.length;
  const nn = next.items.length;
  if (pn === nn) {
    if (nn === 0) return true;
    const lastIdx = nn - 1;
    if (prev.items[lastIdx] !== next.items[lastIdx]) {
      if (affectsAgentMap(prev.items[lastIdx]) || affectsAgentMap(next.items[lastIdx])) return false;
    }
    for (let i = lastIdx - 1; i >= 0; i--) {
      if (prev.items[i] !== next.items[i]) return false;
    }
    return true;
  }
  if (nn === pn + 1) {
    if (affectsAgentMap(next.items[pn])) return false;
    for (let i = pn - 1; i >= 0; i--) {
      if (prev.items[i] !== next.items[i]) return false;
    }
    return true;
  }
  return false;
}

/**
 * Unrecognized CLI messages, plus the "newer than tested" CLI note. That note
 * is only shown here, next to a real problem (drift or a fatal error), since
 * a CLI newer than the tested one is the normal case. One line (the names and
 * full text are in the tooltip), shorter on canvas cards, and dismissible
 * until a new kind of message turns up.
 */
function ProtocolDriftNote({ state, compact }: { state: ChatViewState; compact: boolean }) {
  const [dismissedKinds, setDismissedKinds] = useState<number | null>(null);
  const counts = state.protocolUnknown;
  const names = Object.keys(counts);
  const fatal = !!state.untestedCliNote && names.length === 0 && state.items.some((i) => i.kind === 'error' && i.fatal);
  const versionNote = state.untestedCliNote && (names.length > 0 || fatal) ? state.untestedCliNote : null;
  if (names.length === 0 && !versionNote) return null;
  if (dismissedKinds !== null && names.length <= dismissedKinds) return null;
  const total = names.reduce((n, k) => n + counts[k], 0);
  const messages = total === 1 ? 'message' : 'messages';
  const drift = names.length === 0 ? ''
    : compact ? `${total} unrecognized CLI ${messages}. `
    : `This CLI sent ${total} ${messages} Clubhouse doesn't recognize yet. The Terminal view shows everything. `;
  const text = `${drift}${versionNote ?? ''}`.trim();
  return (
    <div className="flex items-center gap-1.5 min-w-0 text-[12px] text-ctp-muted-text px-1" data-testid="chat-protocol-unknown">
      <span className="truncate min-w-0" title={[text, ...names].join('\n')}>{text}</span>
      <button
        type="button"
        className="flex-shrink-0 p-0.5 rounded text-ctp-overlay0 hover:text-ctp-text"
        aria-label="Dismiss"
        data-testid="chat-protocol-unknown-dismiss"
        onClick={() => setDismissedKinds(names.length)}
      >
        <XIcon size={10} />
      </button>
    </div>
  );
}

/** Shown after the CLI reports it needs a login: the CLI view runs its own login flow. */
function LoginBanner({ state, onSwitchToTerminal }: { state: ChatViewState; onSwitchToTerminal?: () => void }) {
  const last = state.items[state.items.length - 1];
  if (!last || last.kind !== 'error' || last.code !== 'auth_required') return null;
  return (
    <div className="flex items-center gap-2.5 flex-wrap text-[12.5px] text-ctp-subtext0 px-0.5" data-testid="chat-login-banner" role="status">
      <span>This CLI needs you to log in.</span>
      {onSwitchToTerminal && (
        <button
          type="button"
          onClick={onSwitchToTerminal}
          className="h-7 px-2.5 rounded-md bg-ctp-accent text-ctp-on-accent text-[12px] font-medium"
        >
          Switch to CLI to log in
        </button>
      )}
    </div>
  );
}

function PlanHandoff({ state, onImplement }: { state: ChatViewState; onImplement: (level: PermissionLevel) => void }) {
  const level = implementLevel(state.capabilities);
  if (!level || !needsManualPlanHandoff(state)) return null;
  return (
    <div className="flex items-center gap-2.5 flex-wrap text-[12.5px] text-ctp-subtext0 px-0.5" data-testid="chat-plan-handoff">
      <span>This agent doesn't ask for approval in plan mode.</span>
      <button
        type="button"
        onClick={() => onImplement(level)}
        className="h-7 px-2.5 rounded-md bg-ctp-accent text-ctp-on-accent text-[12px] font-medium"
      >
        Use {LEVEL_LABELS[level]} for this session and implement
      </button>
    </div>
  );
}

/**
 * The context the composer shows beside Model and Effort (#2790): what the
 * session reports, and a saved choice for the next start. Only a local durable
 * agent has a saved choice, and a way to change it.
 */
function useComposerContext(agent: Agent, state: ChatSessionView, view: ChatViewContext): ComposerContext | undefined {
  const local = agent.kind === 'durable' && !isRemoteProjectId(agent.projectId);
  const projectPath = useProjectStore((s) => (local ? s.projects.find((p) => p.id === agent.projectId)?.path : undefined));
  const { config } = useDurableConfig(projectPath, agent.id);
  const now = contextSummary(state.contextLimits, state.usage.context?.size);
  const pending = pendingContextChoice(config?.contextWindow, state.contextLimits);
  // A numeric report cannot establish whether a named tier is active or waiting.
  const next = config?.contextWindow && !/^\d+$/.test(config.contextWindow) ? null : pending;
  // The Settings page takes a context change while a managed agent runs, and only the main window shows it.
  const canOpen = view === 'main' && !!projectPath && !!config?.managed;
  // The same object while nothing changes, so the memoized composer keeps it.
  return useMemo(() => (!now && !next ? undefined
    : { now, next, ...(canOpen && { onOpen: () => openAgentSettingsOn(agent.id, 'settings') }) }), [now, next, canOpen, agent.id]);
}

/** Native selection/copy remains available even if IPC never settles. No message content is logged. */
function SavedSendContent({ send }: { send: PendingChatSend }) {
  return <details className="mt-1">
    <summary className="cursor-pointer">View saved message</summary>
    <pre className="max-h-32 overflow-auto whitespace-pre-wrap select-text" tabIndex={0}>{send.text}</pre>
    {send.attachments.length > 0 && <div className="select-text">Attachments: {send.attachments.map((a) => a.name).join(', ')}</div>}
  </details>;
}

/** No timeout unlock: an unacknowledged send may already have reached the agent. */
function SendPendingNote({ send }: { send: PendingChatSend }) {
  const { startedAt } = send;
  const [slow, setSlow] = useState(() => Date.now() - startedAt >= 10_000);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), Math.max(0, 10_000 - (Date.now() - startedAt)));
    return () => clearTimeout(timer);
  }, [startedAt]);
  return <div className="text-[12px] text-ctp-subtext0" data-testid="chat-send-pending">
    <span role="status">
    {slow ? 'Still waiting for send acknowledgement. Your message may have reached the agent. You can keep drafting.' : 'Sending… You can keep drafting.'}</span>
    <SavedSendContent send={send} />
  </div>;
}

export function ChatViewBody({ agent, state, actions, loading, onSwitchToTerminal, switching, context = 'main', onShowEarlier, onBrowseHistory, debugMarks }: ChatViewBodyProps) {
  // What the header, composer and details read: the same object across streamed chunks (#4463).
  const session = useChatSessionView(state);
  const running = isRunningState(state.state);
  // Only a queue the runtime holds can be edited; a CLI that queues natively (Claude) already has the message.
  const queueEditable = state.capabilities?.queue === 'client';
  // Only scan items for tie-breaking when multiple prompts are pending, so streamed chunks keep stable empty arrays.
  const hasMultiplePending = state.pendingPermissions.length + state.pendingQuestions.length > 1;
  const pendingItems = hasMultiplePending ? state.items : null;
  const pending = useMemo(() => {
    if (state.pendingPermissions.length === 0 && state.pendingQuestions.length === 0) return EMPTY_PENDING;
    const list: PendingPrompt[] = [
      ...state.pendingPermissions.map((request) => ({ kind: 'permission' as const, request })),
      ...state.pendingQuestions.map((request) => ({ kind: 'question' as const, request })),
    ];
    if (list.length <= 1) return list;
    const allItems = pendingItems ?? [];
    return list.sort((a, b) => {
      if (a.request.ts !== b.request.ts) return a.request.ts - b.request.ts;
      const order = (id: string) => allItems.findIndex((item) =>
        (item.kind === 'permission' ? item.request.requestId : item.kind === 'question' ? item.requestId : null) === id);
      return order(a.request.requestId) - order(b.request.requestId);
    });
  }, [state.pendingPermissions, state.pendingQuestions, pendingItems]);
  const waiting = useMemo(() => (pending.length === 0 ? EMPTY_WAITING : pending.map((p) => p.request.requestId)), [pending]);
  const { unlinkedQueue, queueIndex, selectQueue, requestIndex, selectRequest, answered, answer, respondPermission, currentSession } =
    usePendingAnswers({ agentId: agent.id, sessionId: state.sessionId, waiting, actions });
  const activeQueuePermission = unlinkedQueue[queueIndex];
  const selected = pending[requestIndex];
  const permission = selected?.kind === 'permission' ? selected.request : undefined;
  const question = selected?.kind === 'question' ? selected.request : undefined;
  const [questionDrafts, setQuestionDrafts] = useState<Record<string, QuestionDraft>>({});
  const questionKey = (id: string) => JSON.stringify([agent.id, state.sessionId, id]);
  const pinnedRef = useRef<HTMLDivElement>(null);
  const pinnedId = useId();
  const [questionFocus, setQuestionFocus] = useState<{ key: string; nonce: number } | null>(null);
  useEffect(() => { setQuestionFocus(null); }, [agent.id, state.sessionId]);
  useEffect(() => {
    const questionKeys = new Set(state.pendingQuestions.map(request => questionKey(request.requestId)));
    setQuestionDrafts(previous => Object.keys(previous).some(key => !questionKeys.has(key))
      ? Object.fromEntries(Object.entries(previous).filter(([key]) => questionKeys.has(key))) : previous);
  }, [pending, agent.id, state.sessionId]);
  const answerQuestion: ChatActions['answerQuestion'] = (id, answers) => answer('question', id, () => actions.answerQuestion(id, answers));
  const permissionBusy = useAnswering(agent.id, permission?.requestId ?? '') || answered.has(permission?.requestId ?? '');
  const questionBusy = useAnswering(agent.id, question?.requestId ?? '') || answered.has(question?.requestId ?? '');
  const ended = isSessionEnded(state);
  const composerContext = useComposerContext(agent, session, context);
  // The Dispatcher's composer has one Behavior chip in place of its pickers (#3045).
  const dispatcher = isDispatcherAgent(agent);
  const rootRef = useRef<HTMLDivElement>(null);
  const columnRef = useRef<HTMLDivElement>(null);
  // The composer fits the transcript column, which the details column narrows.
  const narrow = useNarrow(columnRef);
  // Below 640px of pane there's no room beside the transcript, so details hides.
  const paneNarrow = useNarrow(rootRef);
  // A popout near its 300px minimum height keeps the conversation, not the composer chrome.
  const short = useShortWindow() && context === 'popout';
  const composerLayout: ComposerLayout = short ? 'line' : narrow ? 'narrow' : 'wide';
  const uncertainDraft = useChatDraftStore((s) => s.uncertainDrafts[agent.id]);
  const pendingSend = useChatDraftStore((s) => s.pendingSends[agent.id]?.sessionId === state.sessionId ? s.pendingSends[agent.id] : undefined);
  useEffect(() => { useChatDraftStore.getState().retireSend(agent.id, state.sessionId); }, [agent.id, state.sessionId]);
  const failedSends = useChatDraftStore((s) => s.failedSends[agent.id]);
  const [jump, setJump] = useState<StreamJump | null>(null);
  // Sending from anywhere in the conversation goes back to the bottom to see the reply.
  const [latestRequest, setLatestRequest] = useState(0);
  const returnToLatest = () => setLatestRequest((n) => n + 1);
  const { items, subagents, capabilities } = state;
  const runState = state.state;
  // Skip rebuilding the agent map when only a non-subagent tail message/thought changed,
  // and keep the previous map identity while subagent work is unchanged (#4463).
  const agentMapCacheRef = useRef<{
    items: readonly ChatItem[];
    subagents: ChatViewState['subagents'];
    capabilities: ChatViewState['capabilities'];
    runState: ChatViewState['state'];
    map: AgentMap;
  } | null>(null);
  const agentMap = useMemo(() => {
    const nextInput = { items, subagents, capabilities, runState };
    const prev = agentMapCacheRef.current;
    if (prev && canReuseAgentMap(prev, nextInput)) {
      agentMapCacheRef.current = { ...nextInput, map: prev.map };
      return prev.map;
    }
    const built = buildAgentMap({ items, subagents, capabilities, state: runState });
    const kept = prev && sameAgentMap(prev.map, built) ? prev.map : built;
    agentMapCacheRef.current = { ...nextInput, map: kept };
    return kept;
  }, [items, subagents, capabilities, runState]);
  // The map exists only when the driver reports subagents and there are some.
  const hasAgentMap = agentMap.mode !== 'none' && agentMap.nodes.length > 0;
  // Details is offered in the main pane; popouts and canvas cards are too small for its column.
  const detailsAvailable = context === 'main';
  const detailsOpen = useAgentDetailsStore((s) => s.open) && detailsAvailable && !paneNarrow;
  const revealDetails = useAgentDetailsStore((s) => s.reveal);
  const openSubagent = useCallback((subagentId: string) => {
    revealDetails({ agentId: agent.id, card: 'subagents', subagentId });
  }, [revealDetails, agent.id]);
  // Changes review captures the selected host and worktree (#4001).
  const remote = useRemoteChat();
  // Local Dispatcher voice lives in the main window; remote Dispatcher chats (identified by
  // parsed remote projectId === DISPATCHER_PROJECT_ID without widening isDispatcherAgent)
  // show the same composer call button wherever opened when a host is mounted and the probe passes (#5255).
  const remoteDispatcher = !!remote && parseNamespacedId(agent.projectId)?.agentId === DISPATCHER_PROJECT_ID;
  const localVoiceCallActive = useDispatcherStore((s) => (dispatcher && !remote ? s.state?.voiceCallActive === true : false));
  const remoteDispatcherSatelliteId = remoteDispatcher
    ? (parseNamespacedId(agent.id)?.satelliteId ?? parseNamespacedId(agent.projectId)?.satelliteId ?? null)
    : null;
  const remoteVoiceCallActive = useAnnexClientStore((s) => {
    if (!remoteDispatcherSatelliteId) return false;
    const sat = s.satellites.find((entry) => entry.id === remoteDispatcherSatelliteId);
    return sat?.state === 'connected' && sat.snapshot?.dispatcher?.voiceCallActive === true;
  });
  const voiceCallLocked = localVoiceCallActive || remoteVoiceCallActive;
  const review = useAgentReview(agent, `${state.turnId ?? 'idle'}:${state.state ?? ''}`, detailsAvailable);
  const reviewing = detailsAvailable && review.active;
  const showInStream = useCallback((subagentId: string) => {
    setJumpMissed(null);
    setJump((j) => ({ subagentId, nonce: (j?.nonce ?? 0) + 1 }));
  }, []);
  // A jump whose target isn't loaded (the transcript was read from its tail) loads the
  // rest and tries again; one still not found is reported in the panel.
  const [jumpMissed, setJumpMissed] = useState<string | null>(null);
  const [retryJump, setRetryJump] = useState<StreamJump | null>(null);
  const showEarlierRef = useRef(onShowEarlier);
  showEarlierRef.current = onShowEarlier;
  const onJumpResult = useCallback((j: StreamJump, found: boolean) => {
    if (!found && showEarlierRef.current) {
      setRetryJump(j);
      showEarlierRef.current();
      return;
    }
    setJumpMissed(found ? null : j.subagentId);
  }, []);
  useEffect(() => {
    // The rest is loaded once nothing earlier is left to show.
    if (!retryJump || onShowEarlier) return;
    setRetryJump(null);
    setJump((j) => ({ ...retryJump, nonce: (j?.nonce ?? 0) + 1 }));
  }, [retryJump, onShowEarlier]);

  const onSend = (text: string, action: SendAction, blocks?: string[]) => {
    const drafts = useChatDraftStore.getState();
    const currentAttachments = drafts.attachments[agent.id] ?? [];
    const sent = { sessionId: state.sessionId, uncertain: true, startedAt: Date.now(), text, attachments: blocks ? currentAttachments.filter((a) => blocks.includes(a.id)) : [] };
    if (!drafts.beginSend(agent.id, sent)) return false;
    returnToLatest();
    let submitted = false;
    const send = (delivery: 'auto' | 'steer' | 'queued') => {
      submitted = true;
      return blocks ? actions.send(text, delivery, blocks) : actions.send(text, delivery);
    };
    void (async () => {
      let ok = false;
      try {
        let result;
        if (action === 'steer') result = await send('steer');
        else if (action === 'queue') result = await send('queued');
        else if (action === 'stop_and_send') {
          // Keep the runtime's queue-until-stopped semantics.
          const interrupted = await actions.interrupt();
          // Interrupt can outlive its session. Revalidate immediately before submission;
          // an old continuation must never send to the replacement runtime or replace its lock.
          const current = currentSession.current;
          const stillCurrent = current.agentId === agent.id && current.sessionId === sent.sessionId
            && useChatDraftStore.getState().pendingSends[agent.id] === sent
            && actions.isSessionCurrent?.(sent.sessionId) !== false;
          result = interrupted && stillCurrent ? await send('auto') : null;
        } else result = await send('auto');
        ok = result !== null;
      } catch {
        // A custom action can throw before returning a promise; let the composer finish clearing first.
        await Promise.resolve();
        // telemetry-exempt: normal actions report their error via a toast. Preserve drafts even if a caller rejects.
      } finally {
        useChatDraftStore.getState().finishSend(agent.id, sent, ok, submitted);
      }
    })();
    return true;
  };

  // The Dispatcher opens by introducing itself, with things to ask (#3048). Not while the transcript loads.
  // Kept stable across renders, so the memoized stream doesn't redraw for it.
  const sendRef = useRef(onSend);
  sendRef.current = onSend;
  const dispatcherIntro = useMemo(
    () => (dispatcher && !loading ? <DispatcherChatIntro name={agent.name} disabled={ended || voiceCallLocked} onPick={(text) => sendRef.current(text, 'send')} /> : undefined),
    [dispatcher, loading, agent.name, ended, voiceCallLocked],
  );

  const onImplement = (level: PermissionLevel) => {
    void (async () => {
      // Implementing in the old level would run the plan unapproved (or not at all).
      if (!state.sessionId || !(await actions.setLevel(level, state.sessionId))) return;
      if (actions.isSessionCurrent?.(state.sessionId) === false) return;
      returnToLatest();
      await actions.send('Implement the plan.', 'auto');
    })();
  };

  // Stable callbacks and elements for the memoized composer.
  const sendStable = useStableCallback(onSend);
  const onStop = useCallback(() => { void actions.interrupt(); }, [actions]);
  const onModelChange = useMemo(() => (actions.setModel ? (m: string, e?: string | null) => { void actions.setModel?.(m, e); } : undefined), [actions]);
  const onEffortChange = useMemo(() => (actions.setEffort ? (e: string | null) => { void actions.setEffort?.(e); } : undefined), [actions]);
  const onRemoveQueued = useMemo(
    () => (queueEditable && actions.removeQueued ? (ids: string[]) => { void actions.removeQueued?.(ids); } : undefined),
    [queueEditable, actions],
  );
  const controlsDisabled = ended || !!loading;
  const contextControl = useMemo(() => <ChatContextControl agent={agent} state={session} disabled={controlsDisabled} />, [agent, session, controlsDisabled]);
  const accessControl = useMemo(() => <ChatAccessControl agent={agent} state={session} actions={actions} disabled={controlsDisabled} />, [agent, session, actions, controlsDisabled]);
  const behaviorChip = useMemo(() => (dispatcher ? <DispatcherBehaviorChip compact={composerLayout === 'narrow'} /> : undefined), [dispatcher, composerLayout]);
  const callButton = useMemo(() => {
    if (remoteDispatcher) return <RemoteVoiceCallButton agent={agent} />;
    if (dispatcher && !remote && context === 'main') return <VoiceCallButton agentId={agent.id} />;
    return undefined;
  }, [remoteDispatcher, dispatcher, remote, context, agent]);
  const runningTool = state.state === 'running' ? runningToolTitle(items) : null;
  const detailsToggle = useMemo(() => <>
    {remote && <span className="h-7 px-2 text-xs text-ctp-secondary-text flex items-center" data-testid="chat-remote-machine">On {remote.machineName}</span>}
    {onBrowseHistory && <button type="button" onClick={onBrowseHistory} className="h-7 px-2 text-xs text-ctp-subtext0 hover:text-ctp-text">History</button>}
    {detailsAvailable && <DetailsToggle />}
  </>, [remote, onBrowseHistory, detailsAvailable]);
  const onReviewAll = review.cwd ? review.open : undefined;

  const permissionItems = state.pendingPermissions.length > 0 ? state.items : null;
  const permissionCard = useCallback((request: PendingPermission, busy: boolean, compact = false) => (
    <PermissionCard
      key={request.requestId}
      agentName={agent.name}
      extras={state.capabilities?.permissionExtras}
      request={request}
      busy={busy}
      {...requestPreview(permissionItems ?? [], request)}
      compact={compact}
      queueSize={1}
      onRespond={respondPermission}
    />
  ), [agent.name, state.capabilities?.permissionExtras, permissionItems, respondPermission]);
  let approval: ReactNode;
  if (permission) {
    approval = permissionCard(permission, permissionBusy, true);
  } else if (question) {
    const key = questionKey(question.requestId);
    approval = <QuestionCard key={key} request={question} busy={questionBusy} onAnswer={answerQuestion}
      draft={questionDrafts[key]} onDraftChange={update => setQuestionDrafts(previous => ({
        ...previous, [key]: typeof update === 'function' ? update(previous[key] ?? createQuestionDraft()) : update,
      }))} />;
  }
  const inlineApproval = useMemo(() => {
    if (state.pendingPermissions.length === 0) return null;
    return (requestId: string, busy: boolean, itemSessionId?: string) => {
      if (itemSessionId && itemSessionId !== state.sessionId) return null;
      const p = state.pendingPermissions.find((r) => r.requestId === requestId);
      return p ? permissionCard(p, busy || answered.has(requestId)) : null;
    };
  }, [state.pendingPermissions, state.sessionId, permissionCard, answered]);
  const inlineQuestion = useMemo(() => {
    if (state.pendingQuestions.length === 0) return null;
    return (item: QuestionItem) => item.sessionId === state.sessionId && state.pendingQuestions.some(request => request.requestId === item.requestId)
      ? <button type="button" aria-controls={pinnedId} className="self-start text-[12px] text-ctp-subtext0 hover:text-ctp-text" onClick={() => {
        if (currentSession.current.agentId !== agent.id || currentSession.current.sessionId !== state.sessionId) return;
        selectRequest(item.requestId);
        setQuestionFocus(previous => ({ key: JSON.stringify([agent.id, state.sessionId, item.requestId]), nonce: (previous?.nonce ?? 0) + 1 }));
      }}>Go to question</button> : null;
  }, [state.pendingQuestions, state.sessionId, pinnedId, currentSession, agent.id, selectRequest]);
  useEffect(() => {
    if (question && questionFocus?.key === questionKey(question.requestId)) {
      pinnedRef.current?.querySelector<HTMLElement>('[data-testid="chat-question"]')?.focus({ preventScroll: true });
      pinnedRef.current?.querySelector<HTMLElement>('[data-testid="chat-question-current"]')?.scrollIntoView?.({ block: 'nearest' });
      setQuestionFocus(null);
    }
  }, [questionFocus, question?.requestId, agent.id, state.sessionId]);
  const dock = (
      <>
        <PlanHandoff state={state} onImplement={onImplement} />
        <div className="flex-shrink-0">
        <DraftComposer
          draftAgentId={agent.id}
          agentName={agent.name}
          capabilities={state.capabilities}
          running={running}
          sending={!!pendingSend}
          disabled={ended || loading || voiceCallLocked}
          disabledReason={
            loading
              ? 'Loading the session…'
              : ended
                ? 'This session has ended. Wake the agent to continue.'
                : 'Voice call in progress — end the call to send messages here.'
          }
          model={state.model}
          modelUnknown={state.modelUnknown}
          effort={state.effort}
          effortIsDefault={state.effortIsDefault}
          effortReported={state.effortReported}
          models={state.models}
          efforts={state.efforts}
          commands={state.commands}
          attachmentAgentId={remote && !state.capabilities ? undefined : agent.id}
          attachmentSessionId={state.sessionId}
          onSend={sendStable}
          onStop={onStop}
          contextControl={contextControl}
          accessControl={accessControl}
          onModelChange={onModelChange}
          onEffortChange={onEffortChange}
          context={composerContext}
          layout={composerLayout}
          behaviorChip={behaviorChip}
          callButton={callButton}
        />
        </div>
      </>
    );

  return (
    <div ref={rootRef} className="flex flex-col h-full min-h-0 bg-ctp-base" data-testid="chat-view" data-agent-pane={agent.id} data-view-context={context} data-state={state.state ?? 'none'}>
      <SessionHeader
        agent={agent}
        state={session}
        runningTool={runningTool}
        showMenu={context === 'main'}
        onSwitchToTerminal={onSwitchToTerminal}
        switching={switching}
        detailsToggle={detailsToggle}
        review={detailsAvailable ? review.view : undefined}
      />
      {context === 'main' && <HelperHeader agent={agent} />}
      {reviewing && (permission || question) && (
        // The approval card lives in the chat dock; while reviewing, say it's waiting and offer the way back.
        <div className="h-9 flex-shrink-0 flex items-center gap-2 px-3.5 border-b border-surface-0 text-xs" role="status" data-testid="review-needs-you">
          <StatusDot dot="needs" />
          <span className="text-ctp-text">{DOT_LABEL.needs}</span>
          <span className="min-w-0 truncate text-ctp-secondary-text">{permission ? permission.title : 'has a question'}</span>
          <Button kind="primary" className="ml-auto" onClick={() => review.view?.onClose()} data-testid="review-back-to-chat">Back to chat</Button>
        </div>
      )}
      {reviewing && review.cwd && (
        <ChangesReview
          key={`${agent.id}:${review.cwd}`}
          agentName={agent.name}
          projectId={agent.projectId}
          agentId={agent.id}
          cwd={review.cwd}
          branch={review.branch}
          onChanged={review.reload}
          refreshKey={`${state.turnId ?? 'idle'}:${state.state ?? ''}:${state.workspaceRevision}`}
          onAskAgent={ended ? undefined : (text) => { returnToLatest(); void actions.send(text, running ? 'queued' : 'auto'); }}
        />
      )}
      {/* Hidden, not unmounted, while reviewing: the stream keeps its scroll and the draft its focus. */}
      <div className={`flex-1 min-h-0 flex ${reviewing ? 'hidden' : ''}`}>
        <div ref={columnRef} className="flex-1 min-w-0 min-h-0 flex flex-col">
          {/* Canvas cards stay quiet: the focused view announces replies, not every card on the board. */}
          <ApprovalAgentContext.Provider value={agent.id}>
          <InlineApprovalContext.Provider value={inlineApproval}>
          <InlineQuestionContext.Provider value={inlineQuestion}>
          <ChatStream
            state={state}
            agentName={agent.name}
            onOpenSubagent={hasAgentMap ? openSubagent : undefined}
            jump={jump}
            onJumpResult={onJumpResult}
            latestRequest={latestRequest}
            announce={context !== 'canvas'}
            onShowEarlier={onShowEarlier}
            debugMarks={debugMarks}
            emptyMessage={loading ? 'Loading the session…' : undefined}
            emptyState={dispatcherIntro}
          />
          </InlineQuestionContext.Provider>
          </InlineApprovalContext.Provider>
          </ApprovalAgentContext.Provider>
          {/* Only the approval scrolls inside its cap. Composer menus can still open upward. */}
          <div className={`flex-shrink-0 flex justify-center ${selected ? (permission ? 'max-h-[85%]' : 'max-h-[70%]') : ''} ${narrow || short ? 'px-2 pb-2' : 'px-7 pb-4'}`} data-testid="chat-dock">
            <div className="w-full max-w-[740px] min-h-0 flex flex-col gap-2">
              <ProtocolDriftNote state={state} compact={context === 'canvas' || narrow} />
              <LoginBanner state={state} onSwitchToTerminal={onSwitchToTerminal} />
              {(state.plan.length > 0 || state.queued.length > 0) && (
                <div className={`min-h-0 overflow-y-auto space-y-2 ${selected ? 'max-h-[20vh]' : ''}`} data-testid="chat-dock-lists">
                  {state.plan.length > 0 && <TaskList entries={state.plan} />}
                  {state.queued.length > 0 && (
                    <QueueList
                      queued={state.queued}
                      onRemove={onRemoveQueued}
                    />
                  )}
                </div>
              )}
              {/* Managed agents (#2896): the setup changed after this session started. Main pane only, like the helper header. */}
              {context === 'main' && <SetupChangedBar agent={agent} variant="dock" />}
              {dispatcher && <PendingApprovals agentId={agent.id} />}
              {activeQueuePermission && (
                <div className="flex flex-col gap-1" data-testid="chat-pinned-queue-approval">
                  {unlinkedQueue.length > 1 && (
                    <div className="flex flex-wrap items-center gap-2 py-0.5 text-[12px] text-ctp-subtext0">
                      <PendingSteps kind="queue " ids={unlinkedQueue.map((p) => p.requestId)} index={queueIndex} onSelect={selectQueue} />
                    </div>
                  )}
                  <QueuePermissionCard
                    key={activeQueuePermission.requestId}
                    agentId={agent.id}
                    agentName={agent.name}
                    requestId={activeQueuePermission.requestId}
                    unlinkedChatContext={state.pendingPermissions.length > 0}
                  />
                </div>
              )}
              {selected && (
                // A permission card keeps its answers at the bottom and scrolls its request inside itself, which is capped to the same height
                // as a question, plus the card's footer; the dock may take more of the column then, so the chat shrinks before the request text does (#3606).
                // A question scrolls here.
                <div ref={pinnedRef} id={pinnedId} className={`min-h-0 overflow-y-auto flex-shrink ${permission ? 'flex flex-col' : 'max-h-[min(40vh,320px)]'}`} data-testid="chat-pinned-approval">
                  <div className="flex-shrink-0 flex flex-wrap items-center gap-2 py-0.5 text-[12px] text-ctp-subtext0">
                    <PendingSteps ids={waiting} index={requestIndex} onSelect={selectRequest} />
                    <button type="button" className="ml-auto" onClick={() => {
                      const item = state.items.find((i) => (i.kind === 'permission' ? i.request.requestId : i.kind === 'question' ? i.requestId : null) === selected.request.requestId);
                      // Not in the loaded tail: jump to its row's id, which loads the rest first (onJumpResult).
                      const itemId = item?.id ?? (state.sessionId ? `${selected.kind}:${state.sessionId}:${selected.request.requestId}` : null);
                      if (itemId) setJump((j) => ({ subagentId: '', itemId, nonce: (j?.nonce ?? 0) + 1 }));
                    }}>Show in session</button>
                  </div>
                  {approval}
                </div>
              )}
              {uncertainDraft && <div role="status" className="text-[12px] text-ctp-subtext0" data-testid="chat-draft-unconfirmed">
                This draft came from a send with unconfirmed delivery. It may already have reached the agent.
              </div>}
              {pendingSend && <SendPendingNote key={`${agent.id}:${pendingSend.startedAt}`} send={pendingSend} />}
              {!!failedSends?.length && (
                <div role="status" className="text-[12px] text-ctp-subtext0" data-testid="chat-send-recovery">
                  <span>{failedSends.length} saved {failedSends.length === 1 ? 'message' : 'messages'}. {failedSends[0].uncertain ? 'Delivery unconfirmed; this message may have reached the agent. Restoring does not resend it.' : 'Message not sent.'} Clear the composer to restore a saved message.</span>
                  <SavedSendContent send={failedSends[0]} />
                  <RestoreSavedSendButton agentId={agent.id} pendingSend={!!pendingSend} />
                </div>
              )}
              {dock}
            </div>
          </div>
        </div>
        {detailsOpen && (
          <SessionDetails agent={agent} chat={session} agentMap={agentMap} onShowInStream={showInStream} missedSubagentId={jumpMissed} branch={review.branch} onReviewAll={onReviewAll} />
        )}
      </div>
    </div>
  );
}

export interface ChatViewProps {
  agent: Agent;
  onSwitchToTerminal?: () => void;
  switching?: boolean;
  context?: ChatViewContext;
}

/** ChatView bound to the chat store. */
export function ChatView({ agent, onSwitchToTerminal, switching, context = 'main' }: ChatViewProps) {
  const [historyOpen, setHistoryOpen] = useState(false);
  // Past sessions are read from this machine's transcripts: not for an agent on another desktop (#2390).
  const remote = useRemoteChat();
  useChatTranscript(agent.id, CHAT_TRANSCRIPT_TAIL);
  const earlier = useEarlierHistory(agent.id);
  const stored = useChatState(agent.id);
  const reading = useChatLoading(agent.id);
  const read = useChatStore((s) => !!s.loaded[agent.id]);
  // An agent whose transcript was let go still has its session: until it is read again, its chat isn't known to be empty.
  const loading = reading && (!stored || (!read && !stored.items.length));
  const actions = useChatActions(agent.id);
  const empty = useMemo(() => createChatViewState(agent.id), [agent.id]);
  const groupChat = useGroupChatContext(agent);
  const state = stored ?? empty;
  // The Dispatcher debug view (#3188): everything, with what the group chat would hide or clean marked.
  const debug = useDispatcherDebug() && !!groupChat;
  const shown = useMemo(() => (groupChat && !debug ? groupChatState(state, groupChat) : state), [state, groupChat, debug]);
  const debugMarks = useMemo(() => (groupChat && debug ? groupChatDebugMarks(state.items, groupChat) : undefined), [state.items, groupChat, debug]);
  // Stable, so the header's toolbar doesn't redraw for each streamed chunk.
  const openHistory = useCallback(() => setHistoryOpen(true), []);
  if (historyOpen) return <ChatHistory key={agent.id} agentId={agent.id} currentSessionId={stored?.sessionId ?? null} onClose={() => setHistoryOpen(false)} />;
  return (
    <ChatViewBody
      agent={agent}
      state={shown}
      debugMarks={debugMarks}
      actions={actions}
      loading={loading}
      onSwitchToTerminal={onSwitchToTerminal}
      switching={switching}
      context={context}
      onShowEarlier={earlier.partial ? earlier.loadAll : undefined}
      onBrowseHistory={remote ? undefined : openHistory}
    />
  );
}

export default ChatView;
