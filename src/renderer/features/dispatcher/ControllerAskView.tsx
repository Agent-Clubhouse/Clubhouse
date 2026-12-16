import { useEffect, useRef, useState } from 'react';
import type { ChatPendingAsksSnapshot, ChatQuestionAnswers, PermissionResponseExtras } from '../../../shared/chat';
import { usePendingPermissionStore } from '../../stores/pendingPermissionStore';
import { PermissionCard, QuestionCard } from '../agents/chat/ApprovalDock';
import { PlanDocumentCard } from '../agents/chat/MessageBlocks';
import { foldChatEvents, type ChatItem, type PlanDocumentItem } from '../../stores/chatStore';
import { CHAT_TRANSCRIPT_TAIL } from '../agents/chat/useChatSession';
import { commandForRequest, diffsForRequest, planForRequest } from '../agents/chat/view-model';
import { answerControllerAsk, currentControllerSnapshot, useControllerAsks, useControllerSnapshot } from './controllerAsks';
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
  const [selected, select] = useState<{ sessionId: string; runId: string; kind: 'permission' | 'question'; id: string } | null>(null);
  useEffect(() => {
    if (!target || target.agentId !== agentId) { select(null); return; }
    if (!snapshot || consumed.current === target.nonce) return;
    consumed.current = target.nonce;
    if (target.runId && target.runId !== snapshot.runId) { select(null); return; }
    select({ runId: snapshot.runId, sessionId: snapshot.sessionId, kind: target.kind ?? 'permission', id: target.chatRequestId ?? target.requestId ?? '' });
  }, [target, agentId, snapshot?.sessionId, snapshot?.runId]);
  const present = selected !== null && snapshot !== undefined && snapshot.sessionId === selected.sessionId && snapshot.runId === selected.runId
    && (selected.kind === 'question' ? snapshot.questions : snapshot.permissions).some((ask) => ask.requestId === selected.id);
  useEffect(() => { if (selected && !present) select(null); }, [selected, present]);
  const card = useRef<HTMLDivElement>(null);
  useEffect(() => { if (present) card.current?.scrollIntoView?.({ block: 'start' }); }, [present, selected]);
  useEffect(() => { if (!debug && !asks.length) openDispatcher(); }, [debug, asks.length]);
  return <div className="h-full flex flex-col bg-ctp-base" data-testid="dispatcher-helper-view" data-agent-id={agentId}>
    <div className="px-7 py-2 text-xs text-ctp-overlay1">
      <h2 className="font-medium text-ctp-subtext0">{name}</h2>
      <p data-testid="dispatcher-helper-view-note">You can answer the Dispatcher’s permission prompts and questions here.</p>
    </div>
    <div className="flex-1 min-h-0 overflow-y-auto" data-testid="controller-ask-scroll">
    <div className="px-7 py-2 flex flex-col gap-1.5" data-testid="controller-ask-list">
      {asks.map((ask) => <button type="button" key={`${snapshot?.runId}:${ask.notificationIds[0]}`} className="text-left text-sm text-ctp-text hover:underline line-clamp-2 flex-shrink-0" onClick={() => usePendingPermissionStore.getState().selectTarget({ agentId, runId: snapshot?.runId, kind: ask.question ? 'question' : 'permission', source: 'chat', requestId: ask.question?.requestId ?? ask.permission?.requestId, chatRequestId: ask.permission?.chatRequestId })}>
        {ask.question?.questions[0]?.prompt ?? ask.permission?.message ?? 'Review request'}
      </button>)}
    </div>
    {present && snapshot && selected && <div ref={card} className="px-7 py-2" data-testid="dispatcher-helper-permission">
      <ControllerAskCard key={`${snapshot.runId}:${snapshot.sessionId}:${selected.kind}:${selected.id}`} agentId={agentId} snapshot={snapshot} kind={selected.kind} requestId={selected.id} name={name} />
    </div>}
    </div>
  </div>;
}

type ControllerPermission = ChatPendingAsksSnapshot['permissions'][number];

/** How long a details read may take before the card offers to try again. */
const DETAILS_TIMEOUT_MS = 10_000;

const PLAN_TOOLS = new Set(['ExitPlanMode', 'exit_plan_mode']);

/** The plan a request carries itself, linked to a tool call or not. */
function requestPlan(sessionId: string, permission: ControllerPermission): PlanDocumentItem | undefined {
  if (!permission.toolName || !PLAN_TOOLS.has(permission.toolName)) return undefined;
  const plan = (permission.rawInput as { plan?: unknown } | null | undefined)?.plan;
  if (typeof plan !== 'string' || !plan.trim()) return undefined;
  return { kind: 'plan_document', id: `plan:${permission.requestId}`, sessionId, seq: 0, ts: permission.ts, planId: permission.requestId, markdown: plan, status: 'ready' };
}

/** Presence, including an explicit empty file, rather than a guess about usefulness. */
function fileProposal(content: ControllerPermission['content']): boolean {
  return !!content?.some((part) => part.type === 'diff' && typeof part.path === 'string' && part.path.length > 0
    && [part.oldText, part.newText, part.unifiedDiff].some((text) => typeof text === 'string'));
}
function commandInput(input: unknown): boolean {
  const command = (input as { command?: unknown } | null)?.command;
  return typeof command === 'string' || (Array.isArray(command) && command.length > 0 && command.every((part) => typeof part === 'string'));
}

function hasToolInput(input: unknown): boolean {
  if (input == null) return false;
  if (typeof input === 'string') return input.length > 0;
  return typeof input !== 'object' || Object.keys(input).length > 0;
}

/** Where a command or edit applies, or why. These alone don't say what it does. */
const SCOPE_FIELDS = new Set(['cwd', 'dir', 'directory', 'folder', 'root', 'workdir', 'workingdir', 'workingdirectory', 'path', 'filepath', 'absolutepath', 'targetfile', 'notebookpath', 'uri', 'description', 'reason', 'title', 'timeout', 'timeoutms']);
function hasActionInput(input: unknown): boolean {
  return hasToolInput(input) && (typeof input !== 'object' || Object.keys(input as object).some((key) => !SCOPE_FIELDS.has(key.replace(/[^a-z]/gi, '').toLowerCase())));
}

function usePermissionContext(agentId: string, snapshot: ChatPendingAsksSnapshot, permission: ControllerPermission | undefined) {
  const [attempt, retry] = useState(0);
  const { runId, sessionId } = snapshot;
  const requestId = permission?.requestId;
  const toolCallId = permission?.toolCallId;
  const key = `${runId}:${sessionId}:${requestId}:${toolCallId}:${permission?.toolCallReported}:${attempt}`;
  const ownPlan = permission && requestPlan(sessionId, permission);
  // Read even an inline proposal: an earlier call may carry additional scope.
  const needed = !!permission && ((!!toolCallId && permission.toolCallReported !== false) || attempt > 0);
  const [details, setDetails] = useState<{ key: string; status: 'ready' | 'loading' | 'failed'; items: ChatItem[]; opened: boolean; unavailable: boolean }>({ key: '', status: 'loading', items: [], opened: false, unavailable: false });
  useEffect(() => {
    if (!needed || !requestId) return;
    let settled = false;
    const settle = (status: 'ready' | 'failed', items: ChatItem[] = [], opened = false, unavailable = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const current = currentControllerSnapshot(agentId);
      if (current && current.runId === runId && current.sessionId === sessionId && current.permissions.some((p) => p.requestId === requestId)) setDetails({ key, status, items, opened, unavailable });
    };
    const timer = setTimeout(() => settle('failed'), DETAILS_TIMEOUT_MS);
    setDetails({ key, status: 'loading', items: [], opened: false, unavailable: false });
    void window.clubhouse.chat.readTranscript(agentId, CHAT_TRANSCRIPT_TAIL, sessionId).then((events) => {
      // The tail can include an earlier resumed run; use the latest start when present.
      let start = 0;
      for (let i = 0; i < events.length; i++) if (events[i].sessionId === sessionId && events[i].type === 'session_started') start = i;
      const own = events.slice(start).filter((event) => event.sessionId === sessionId);
      // An update alone folds into a placeholder, so the call counts only when its start was read.
      const opened = own.some((event) => event.type === 'tool_call' && event.data.toolCallId === toolCallId);
      let unavailable = false;
      for (const event of own) if ((event.type === 'tool_call' || event.type === 'tool_call_update') && event.data.toolCallId === toolCallId && (event.type === 'tool_call' || event.data.content !== undefined || event.data.contentUnavailable !== undefined)) unavailable = !!event.data.contentUnavailable;
      settle('ready', foldChatEvents(undefined, agentId, own).items, opened, unavailable);
    }).catch(() => settle('failed'));
    return () => { settled = true; clearTimeout(timer); };
  }, [agentId, key, needed, requestId, runId, sessionId, toolCallId]);
  const status = !needed ? 'ready' : details.key === key ? details.status : 'loading';
  const items = needed && details.key === key && status === 'ready' ? details.items : [];
  const plan = ownPlan ?? (permission && planForRequest(items, permission));
  const diffs = permission ? diffsForRequest(items, permission) : [];
  const call = items.find((item) => item.kind === 'tool_call' && item.toolCallId === toolCallId);
  const callInput = call?.kind === 'tool_call' ? call.rawInput : undefined;
  const command = permission && commandForRequest(items, permission);
  const kind = permission?.toolKind ?? (call?.kind === 'tool_call' ? call.toolKind : undefined);
  const isCommand = permission?.toolName === 'commandExecution' || permission?.toolName === 'Bash' || kind === 'execute';
  const isFileChange = permission?.toolName === 'fileChange' || kind === 'edit';
  // Codex approval parameters are routing/scope metadata, not the tool's arguments.
  const codex = ['commandExecution', 'fileChange', 'permissions'].includes(permission?.toolName ?? '');
  const showsInput = isCommand || isFileChange ? hasActionInput : hasToolInput;
  const ownInput = !codex && showsInput(permission?.rawInput);
  const toolInput = !codex && showsInput(callInput);
  const ownProposal = commandInput(permission?.rawInput) || fileProposal(permission?.content) || !!ownPlan || ownInput
    || !!permission?.content?.some((part) => part.type === 'terminal' && typeof part.command === 'string')
    || (!isCommand && !isFileChange && !!permission?.content?.length)
    || (permission?.toolName === 'permissions' && hasToolInput((permission.rawInput as { network?: unknown; fileSystem?: unknown } | undefined)?.network ?? (permission.rawInput as { fileSystem?: unknown } | undefined)?.fileSystem));
  const proposal = isCommand || isFileChange
    ? ownProposal || command !== undefined || fileProposal(diffs) || toolInput : true;
  const missingCall = !!toolCallId && status === 'ready' && !details.opened && permission?.toolCallReported !== false;
  const missingDetails = missingCall && (permission?.toolCallReported === true || !ownProposal || (permission?.toolCallReported === 'update' && !call));
  const unavailable = !!permission?.contentUnavailable || (needed && details.key === key && details.unavailable);
  const complete = status === 'ready' && proposal && !unavailable && !missingDetails;
  const input = call?.kind === 'tool_call' ? { request: permission?.rawInput, tool: { title: call.title, rawInput: call.rawInput, content: call.content, locations: call.locations } } : permission?.rawInput;
  const fullInput = permission?.locations?.length ? { input, locations: permission.locations } : input;
  const noMoreDetails = (!toolCallId || permission?.toolCallReported === false) && permission?.rawInput === undefined && !permission?.content?.length && !permission?.locations?.length && !permission?.description && !call && !plan;
  return { status, items, plan, diffs, input: fullInput, complete, unavailable, noMoreDetails, missingDetails, retry: () => retry((value) => value + 1) };
}

/** Everything the request says, for what the card has no preview of. */
function FullRequest({ input, open }: { input: unknown; open: boolean }) {
  const text = JSON.stringify(input, null, 2);
  if (text === undefined) return null;
  return <details open={open} className="text-xs text-ctp-subtext0" data-testid="controller-ask-full-request">
    <summary className="cursor-pointer">Full request</summary>
    <pre className="mt-1 max-h-60 overflow-auto rounded-md bg-ctp-crust px-2.5 py-2 font-mono text-ctp-subtext1 whitespace-pre-wrap break-words">{text}</pre>
  </details>;
}

/** The exact selected host card, shared by the controller view and call screen. */
export function ControllerAskCard({ agentId, snapshot, kind, requestId, name }: { agentId: string; snapshot: ChatPendingAsksSnapshot; kind: 'permission' | 'question'; requestId: string; name: string }) {
  const permission = kind === 'permission' ? snapshot.permissions.find((ask) => ask.requestId === requestId) : undefined;
  const context = usePermissionContext(agentId, snapshot, permission);
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const send = async (id: string, answer: string | ChatQuestionAnswers, extras?: PermissionResponseExtras) => {
    if (locked.current || id !== requestId) return false;
    if (kind === 'permission' && !context.complete && permission?.options.find((option) => option.optionId === answer)?.kind.startsWith('allow_')) return false;
    locked.current = true;
    setBusy(true);
    const sent = await answerControllerAsk(agentId, snapshot.sessionId, snapshot.runId, kind, id, answer, extras);
    if (!sent) { locked.current = false; setBusy(false); }
    return sent;
  };
  if (kind === 'question') {
    const question = snapshot.questions.find((ask) => ask.requestId === requestId);
    return question ? <QuestionCard request={question} busy={busy} autoFocus={false} onAnswer={send} /> : null;
  }
  if (!permission) return null;
  const command = commandForRequest(context.items, permission);
  return <div className="flex flex-col gap-2">
    {!context.complete && context.status === 'loading' && <p className="text-xs text-ctp-subtext0" role="status">Loading request details…</p>}
    {!context.complete && (context.status === 'failed' || !context.unavailable) && context.status !== 'loading' && <div className="text-xs text-ctp-subtext0" role="status">
      <p>{context.status === 'failed' ? 'Couldn’t load the request details.' : context.missingDetails ? 'No matching call in recent history. Earlier details may be missing.' : 'Couldn’t find the details of this request.'} You can allow it once they load, or deny it now.</p>
      <button type="button" className="text-ctp-text underline" onClick={context.retry}>Try again</button>
    </div>}
    {context.plan && <PlanDocumentCard item={context.plan} />}
    <FullRequest input={context.input} open={true} />
    {context.complete && context.noMoreDetails && <p className="text-xs text-ctp-subtext0">The CLI gave no more details.</p>}
    <PermissionCard request={{ ...permission, contentUnavailable: context.unavailable }} queueSize={1} agentName={name} busy={busy} allowDisabled={!context.complete} autoFocus={false} onRespond={send} plan={context.plan} diffs={context.diffs} command={command} />
  </div>;
}
