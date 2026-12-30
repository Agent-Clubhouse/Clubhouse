import { Markdown } from './ChatMarkdown';
import { useEffect, useRef, useState } from 'react';
import type {
  AgentMessageItem,
  ErrorItem,
  NoticeItem,
  PlanDocumentItem,
  QuestionItem,
  ThoughtItem,
  TurnEndItem,
} from '../../../stores/chatStore';
import { stripTaskMarker, type ChatCapabilities } from '../../../../shared/chat';
import { AlertIcon, BrainIcon, ChevronDown, ChevronRight, MicIcon, PlanIcon, QuestionIcon } from './icons';
import { formatCost, formatDuration, formatTokens } from './view-model';
import { rendererLog } from '../../../plugins/renderer-logger';
import { formatAgo } from '../states/format';
import { ActionSummaryCard } from '../../actions/ActionSummaryCard';
import { VoiceCallCard } from './VoiceCallCard';
import { VOICE_CALL_CARD_CODE } from '../../../../shared/chat/events';

export { Markdown };

/** How long "Copied" shows after a copy. */
const COPIED_MS = 1500;

/** Copies text it builds only when clicked, so a big group costs nothing until then. */
export function CopyButton({ text, label }: { text: () => string; label: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const copy = () => {
    void navigator.clipboard.writeText(text()).then(() => {
      setCopied(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), COPIED_MS);
    }).catch((err: unknown) => {
      rendererLog('app:chat', 'warn', 'Copying chat content failed', { meta: { error: String(err) } });
    });
  };
  return (
    <button type="button" onClick={copy} aria-label={label} className="flex-shrink-0 h-6 px-1.5 text-[11.5px] text-ctp-secondary-text hover:text-ctp-text rounded" data-testid="chat-copy">
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

/**
 * `preformatted`: a slash command's own laid-out output, shown as is (#2179).
 * `name`: set on the message that starts a run from this agent.
 */
export function AgentMessage({ item, preformatted = false, name }: { item: AgentMessageItem; preformatted?: boolean; name?: string }) {
  if (!item.text && !item.streaming) return null;
  return (
    <div className="text-[13.5px] leading-relaxed text-ctp-text" data-testid="chat-agent-message">
      {name && <div className="text-[12px] font-medium text-ctp-subtext1 mb-0.5" data-testid="chat-agent-name">{name}</div>}
      {preformatted
        ? <pre className="font-mono text-[12px] leading-[1.6] text-ctp-text whitespace-pre overflow-x-auto m-0" data-testid="chat-command-output">{item.text}</pre>
        : <Markdown text={stripTaskMarker(item.text)} streaming={item.streaming} />}
      {item.streaming && <span className="inline-block w-1.5 h-3.5 bg-ctp-accent/70 animate-pulse align-text-bottom" aria-label="Streaming" />}
    </div>
  );
}

export function ThoughtRow({ item }: { item: ThoughtItem }) {
  const [open, setOpen] = useState(false);
  const label = item.streaming
    ? 'Thinking…'
    : item.durationMs !== undefined ? `Thought for ${formatDuration(item.durationMs)}` : 'Thought';
  return (
    <div className="flex flex-col" data-testid="chat-thought">
      <button
        type="button"
        className="flex items-center gap-2 h-6 text-[12.5px] italic text-ctp-overlay0 hover:text-ctp-subtext0 text-left group/chat-thought"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
      >
        <BrainIcon className="text-ctp-mauve" />
        <span className="text-ctp-muted-text group-hover/chat-thought:text-ctp-subtext0">{label}</span>
        {item.text && (open ? <ChevronDown /> : <ChevronRight />)}
      </button>
      {open && item.text && (
        <div className="ml-[7px] pl-3 border-l border-surface-1 text-[12.5px] text-ctp-subtext0 whitespace-pre-wrap wrap-anywhere py-1">
          {item.text}
        </div>
      )}
    </div>
  );
}

function planState(item: PlanDocumentItem): { label: string; tone: string } {
  if (item.decision === 'approved') return { label: 'Approved', tone: 'text-ctp-success' };
  if (item.decision === 'rejected') return { label: 'Not approved', tone: 'text-ctp-subtext0' };
  return { label: item.status === 'ready' ? 'Ready for review' : 'Writing…', tone: 'text-ctp-subtext0' };
}

export function PlanDocumentCard({ item, error }: { item: PlanDocumentItem; error?: string }) {
  const state = planState(item);
  return (
    <div className="border border-surface-1 rounded-lg bg-ctp-mantle" data-testid="chat-plan-document" data-decision={item.decision ?? 'pending'}>
      <div className="flex items-center gap-2 h-9 px-3 border-b border-surface-0 text-[12.5px]">
        <PlanIcon className="text-ctp-overlay1" />
        <span className="font-semibold text-ctp-text">Plan</span>
        <span className={state.tone}>{state.label}</span>
      </div>
      <div className="px-4 py-3 text-[13px] text-ctp-text">
        <Markdown text={item.markdown} streaming={item.status === 'streaming'} />
      </div>
      {/* e.g. the feedback sent with "Not approved": the ExitPlanMode call it rode on is hidden. */}
      {error && <div className="px-4 py-2 border-t border-surface-0 text-[12px] text-ctp-error break-words" data-testid="chat-tool-error">{error}</div>}
    </div>
  );
}

export function NoticeRow({ item, onRestart }: { item: NoticeItem; onRestart?: () => void }) {
  if (item.code === 'action_changed' && item.actionSummary) return <ActionSummaryCard summary={item.actionSummary} />;
  if (item.code === VOICE_CALL_CARD_CODE && item.voiceCall) return <VoiceCallCard card={item.voiceCall} />;
  if (item.running) {
    // In progress (a context compaction): the tool rows' spinner, then the notice it settles into.
    return (
      <div className="flex items-center gap-2 text-[12px] text-ctp-secondary-text" role="status" data-testid="chat-notice" data-code={item.code} data-running="true">
        <span className="inline-block w-2.5 h-2.5 mx-px rounded-full border-[1.5px] border-surface-1 border-t-ctp-success animate-spin" aria-hidden="true" />
        <span className="min-w-0 wrap-anywhere">{item.message}</span>
      </div>
    );
  }
  return (
    <div
      className={`flex items-center gap-2 text-[12px] ${item.level === 'warn' ? 'text-ctp-warning' : 'text-ctp-overlay1'}`}
      data-testid="chat-notice"
      data-code={item.code}
    >
      {SPOKEN_NOTICE_CODES.has(item.code) ? <MicIcon size={13} /> : <AlertIcon size={13} />}
      <span className={`min-w-0 wrap-anywhere ${item.level === 'warn' ? '' : 'text-ctp-secondary-text'}`}>{item.message}</span>
      {onRestart && <button type="button" onClick={onRestart} className={`shrink-0 underline underline-offset-2 hover:text-ctp-text ${item.level === 'warn' ? '' : 'text-ctp-secondary-text'}`}>Restart</button>}
    </div>
  );
}

/** Voice talk written into the Dispatcher chat: what was said, not a problem. */
const SPOKEN_NOTICE_CODES: ReadonlySet<string> = new Set(['voice_reply', 'voice_heard']);

const ERROR_HINTS: Partial<Record<string, string>> = {
  auth_required: 'Sign in from the Terminal view, then send your message again.',
  account_issue: 'Check your account or billing with the provider; signing in again won\'t fix this.',
  rate_limited: 'The provider rate-limited this session.',
  hook_denied: 'A hook configured for this provider declined the request. Check your or your organization\'s hook settings.',
  service_unavailable: 'The provider is down or unreachable. Try again in a moment.',
  model_not_found: 'The chosen model isn\'t available. Pick another model in settings.',
  context_overflow: 'The session no longer fits in the context window.',
  max_tokens: 'The reply hit the output token limit.',
};

/** "14:05", or "Nov 8, 14:05" when it isn't today. */
export function formatWhen(at: number, now: number = Date.now()): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date(now).toDateString() ? time : `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}, ${time}`;
}

/**
 * `timing` (the Dispatcher controller view, #3242): when the error happened, and
 * whether it belongs to a run that has ended. An ended run's error is history,
 * not a current failure, so it isn't announced as an alert.
 */
export function ErrorRow({ item, timing }: { item: ErrorItem; timing?: { activeSince: number | null } }) {
  const hint = ERROR_HINTS[item.code];
  const earlier = !!timing && (timing.activeSince === null || item.ts < timing.activeSince);
  return (
    <div
      className={`flex items-start gap-2 text-[12.5px] ${earlier ? 'text-ctp-subtext0' : 'text-ctp-error'}`}
      role={earlier ? undefined : 'alert'}
      data-testid="chat-error"
      data-code={item.code}
      data-earlier={timing ? earlier : undefined}
    >
      <AlertIcon size={14} className="mt-0.5" />
      <div className="flex flex-col gap-0.5 min-w-0">
        <span className="break-words">{item.message}</span>
        {(hint || item.willRetry) && (
          <span className="text-ctp-subtext0">{item.willRetry ? 'Retrying…' : hint}</span>
        )}
        {timing && (
          <span className="text-[11.5px] text-ctp-secondary-text" data-testid="chat-error-time">
            {formatWhen(item.ts)}, {formatAgo(item.ts)}{earlier ? '. From a run that has ended.' : ''}
          </span>
        )}
      </div>
    </div>
  );
}

const STOP_LABELS: Partial<Record<TurnEndItem['stopReason'], string>> = {
  cancelled: 'Stopped',
  max_tokens: 'Stopped at the output limit',
  max_turns: 'Stopped at the turn limit',
  // Providers use this end for different reasons (a model refusal, Antigravity's is undocumented), so it names no cause.
  refusal: 'Refused by the provider',
  timeout: 'Timed out',
  error: 'Turn failed',
};

export function TurnFooter({ item, turnNumber, capabilities }: { item: TurnEndItem; turnNumber: number; capabilities: ChatCapabilities | null }) {
  const usageMode = capabilities?.usage ?? 'none';
  const parts: string[] = [`Turn ${turnNumber}`];
  if (item.durationMs !== undefined) parts.push(formatDuration(item.durationMs));
  if (usageMode !== 'none' && usageMode !== 'context' && item.usage) {
    const { input, cachedInput, output } = item.usage;
    const tokenParts: string[] = [];
    if (input !== undefined) tokenParts.push(`${formatTokens(input)} in${cachedInput ? ` (${formatTokens(cachedInput)} cached)` : ''}`);
    if (output !== undefined) tokenParts.push(`${formatTokens(output)} out`);
    if (tokenParts.length) parts.push(tokenParts.join(' · '));
  }
  if (usageMode === 'cost' && item.costUsd !== undefined) parts.push(formatCost(item.costUsd, item.costIsEstimate));
  const stop = STOP_LABELS[item.stopReason];
  const failed = item.stopReason === 'error' || item.stopReason === 'refusal' || item.stopReason === 'timeout';
  return (
    <div
      className="turn-footer flex flex-wrap gap-x-3.5 gap-y-1 items-center pt-1 border-t border-dashed border-surface-0 text-[11.5px] text-ctp-muted-text tabular-nums"
      data-testid="chat-turn-footer"
      data-stop-reason={item.stopReason}
    >
      {stop && <span className={failed ? 'turn-error text-ctp-error' : 'turn-stop text-ctp-subtext0'}>{stop}</span>}
      {parts.map((p) => <span key={p}>{p}</span>)}
    </div>
  );
}

/** The answer text for one question: option labels for choices, the text itself otherwise. */
function answerText(item: QuestionItem, questionId: string): string | null {
  const answer = item.answers?.[questionId];
  if (answer === undefined) return null;
  const q = item.questions.find((x) => x.id === questionId);
  const label = (id: string) => q?.options?.find((o) => o.id === id)?.label ?? id;
  return Array.isArray(answer) ? answer.map(label).join(', ') : label(answer);
}

/**
 * A question the agent asked, as one line per question: "Asked" while it
 * waits (the card in the composer dock takes the answer), then "Answered".
 */
export function QuestionRow({ item, error }: { item: QuestionItem; error?: string }) {
  // Cancelled, or expired with its turn: either way nobody answered it.
  const unanswered = !!item.cancelled || (!item.answers && !!item.expired);
  const state = item.cancelled ? 'cancelled' : item.answers ? 'answered' : item.expired ? 'expired' : 'asked';
  return (
    <div className="flex flex-col gap-0.5" data-testid="chat-question-row" data-state={state}>
      {item.questions.map((q) => {
        const answer = answerText(item, q.id);
        return (
          <div key={q.id} className="flex flex-col text-[12.5px] min-w-0">
            <div className="flex items-baseline gap-2 min-w-0">
              <QuestionIcon size={13} className="text-ctp-overlay1 self-center" />
              <span className="font-medium text-ctp-subtext1 flex-shrink-0">Asked</span>
              <span className="text-ctp-subtext0 min-w-0 break-words">{q.prompt}</span>
              {state === 'asked' && <span className="ml-auto text-[11.5px] text-ctp-warning whitespace-nowrap">waiting for your answer</span>}
            </div>
            {unanswered ? (
              <div className="pl-[21px] text-[12px] text-ctp-muted-text">Not answered</div>
            ) : answer !== null && (
              <div className="pl-[21px] flex items-baseline gap-2 min-w-0">
                <span className="font-medium text-ctp-subtext1 flex-shrink-0">Answered</span>
                <span className="text-ctp-text min-w-0 break-words">{answer}</span>
              </div>
            )}
          </div>
        );
      })}
      {error && <div className="pl-[21px] text-[12px] text-ctp-error break-words" data-testid="chat-tool-error">{error}</div>}
    </div>
  );
}
