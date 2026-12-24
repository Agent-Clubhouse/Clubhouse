import { useRemoteChat } from './remote-chat';
import { PromptMarkdown } from './PromptMarkdown';
import { memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { renderMarkdownSafe } from '../../../utils/safe-markdown';
import { isRemoteAgentId, isRemoteProjectId } from '../../../stores/remoteProjectStore';
import { useSafeMarkdownLinks } from '../../../utils/safe-markdown-links';
import type {
  AgentMessageItem,
  ErrorItem,
  NoticeItem,
  PlanDocumentItem,
  QuestionItem,
  ThoughtItem,
  TurnEndItem,
  UserMessageItem,
} from '../../../stores/chatStore';
import { messageDisplay, sentPartName, stripTaskMarker, type ChatCapabilities, type MessageSender, type RoutedMessagePart } from '../../../../shared/chat';
import type { Agent } from '../../../../shared/types';
import { useAgentStore } from '../../../stores/agentStore';
import { findChatSenderAgent, useDispatcherStore } from '../../dispatcher/dispatcherStore';
import { AgentAvatar } from '../AgentAvatar';
import { useOpenState } from './transcript-expansion';
import { createBlockSplitter } from './streaming-blocks';
import { tagLeadIns } from './lead-ins';
import { MessageAttachments } from './MessageAttachments';
import { enrichMarkdownLinks, useRichLinks, useTokenHandlers } from './rich/RichLinks';
import { useRichChatContent } from './rich/rich-flag';
import { handleRemoteImageClick, hydrateLocalImages, mediaTargetOf, renderChatMarkdown } from './rich/markdown-images';
import { ChatMediaContext, ImageLightbox } from './rich/ChatImages';
import { fileMatcher, hydrateFileChips, markCodePaths, useFileChips } from './rich/FileChips';
import { useMediaCards } from './rich/MediaCards';
import { AlertIcon, BrainIcon, ChevronDown, ChevronRight, MicIcon, PlanIcon, QuestionIcon } from './icons';
import { formatCost, formatDuration, formatTokens } from './view-model';
import { rendererLog } from '../../../plugins/renderer-logger';
import { formatAgo } from '../states/format';
import { ActionSummaryCard } from '../../actions/ActionSummaryCard';
import { VoiceCallCard } from './VoiceCallCard';
import { VOICE_CALL_CARD_CODE } from '../../../../shared/chat/events';

/** Markdown re-renders at most this often while a message streams. */
const STREAMING_RENDER_MS = 80;

// Rich chat content (#2350): web images wait for a click and local ones go through main (#2422); off, the HTML is as before.
const renderHtml = (text: string, rich: boolean): string => (rich ? renderChatMarkdown(text) : renderMarkdownSafe(text));

/**
 * One top-level block of a streaming message (#4512). Memoized on its own
 * source, so a block that is complete keeps its DOM while later ones arrive.
 */
const MarkdownBlock = memo(function MarkdownBlock({ source, rich, links, repo }: { source: string; rich: boolean; links: boolean; repo: string | null }) {
  // The object is kept too: React may write the HTML again for a new one.
  const markup = useMemo(() => ({ __html: renderHtml(source, rich) }), [source, rich]);
  const el = useRef<HTMLDivElement>(null);
  const enriched = useRef<typeof markup | null>(null);
  useLayoutEffect(() => {
    if (!el.current) return;
    // Same HTML, new context (the repo resolved): start again from React's markup.
    if (links && enriched.current === markup) el.current.innerHTML = markup.__html;
    if (rich) tagLeadIns(el.current);
    if (!links) return;
    enrichMarkdownLinks(el.current, repo);
    enriched.current = markup;
  }, [markup, rich, links, repo]);
  return <div ref={el} className="chat-markdown-block" dangerouslySetInnerHTML={markup} />;
});

export function Markdown({ text, streaming = false, className = '' }: { text: string; streaming?: boolean; className?: string }) {
  const [shown, setShown] = useState(text);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef(text);
  latest.current = text;

  useEffect(() => {
    if (!streaming) {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      setShown(text);
      return;
    }
    if (timer.current) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      setShown(latest.current);
    }, STREAMING_RENDER_MS);
  }, [text, streaming]);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const rich = useRichChatContent();
  // While streaming, each block renders on its own; the finished message renders whole, so links defined in another block resolve.
  const [splitBlocks] = useState(createBlockSplitter);
  const blocks = useMemo(() => (streaming ? splitBlocks(shown) : null), [streaming, shown, splitBlocks]);
  const html = useMemo(() => (streaming ? '' : renderHtml(shown, rich)), [streaming, shown, rich]);
  const mediaAgent = useContext(ChatMediaContext);
  const [viewing, setViewing] = useState<{ mediaRef: string; mimeType: string } | null>(null);
  // Rich links (#2351) rework the rendered, sanitized DOM; off, the element is exactly as before.
  const richLinks = useRichLinks();
  const richHandlers = useTokenHandlers(richLinks);
  const fileAgent = useFileChips();
  // Keep host provenance even when rich content is off and its contexts are null.
  const remote = !!useRemoteChat() || isRemoteAgentId(richLinks?.agentId || mediaAgent || fileAgent || '');
  const onClick = useSafeMarkdownLinks(!remote && !isRemoteProjectId(richLinks?.projectId || ''));
  // Returned audio and video become inline cards (#2425), placed once their chips are confirmed.
  const mediaCards = useMediaCards(fileAgent);
  const { scan: scanMedia } = mediaCards;
  const el = useRef<HTMLDivElement>(null);
  const enriched = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!el.current) return;
    const root = el.current;
    if (streaming) {
      // Each block enriches its own links. Chips, cards and local images wait for the message to finish.
      scanMedia(root);
      return;
    }
    // Same HTML, new context (the repo resolved): start again from React's markup.
    if (richLinks && enriched.current === html) root.innerHTML = html;
    if (rich) tagLeadIns(root);
    if (richLinks) {
      enrichMarkdownLinks(root, richLinks.repo, fileAgent ? [fileMatcher] : []);
      if (fileAgent) {
        markCodePaths(root);
        void hydrateFileChips(root, fileAgent).then(() => { if (root.isConnected) scanMedia(root, true); });
      }
      enriched.current = html;
    }
    // The rebuilt DOM has no card hosts yet: drop the old cards (pausing them).
    scanMedia(root);
    // Local images load as they near the viewport. A remote chat imports on its host through its namespaced id (#4668).
    const localImageAgent = mediaAgent && (isRemoteAgentId(mediaAgent) || !remote) ? mediaAgent : null;
    if (rich) return hydrateLocalImages(root, localImageAgent);
    return undefined;
  }, [html, rich, richLinks, fileAgent, streaming, mediaAgent, remote, scanMedia]);
  // The key gives the finished message its own element, so React never mixes block children with HTML it set.
  const bodyKey = blocks ? 'blocks' : 'whole';
  const body = blocks
    ? { children: blocks.map((source, i) => <MarkdownBlock key={i} source={source} rich={rich} links={!!richLinks} repo={richLinks?.repo ?? null} />) }
    : { dangerouslySetInnerHTML: { __html: html } };
  if (rich || richLinks) {
    const linkClick = richHandlers.onClick ?? onClick;
    const onRichClick = (e: React.MouseEvent<HTMLDivElement>) => {
      const media = mediaAgent ? mediaTargetOf(e) : null;
      if (media) { e.preventDefault(); setViewing(media); return; }
      if (!handleRemoteImageClick(e)) linkClick(e);
    };
    return (
      <>
        <div key={bodyKey} ref={el} className={`chat-markdown ${className}`} {...richHandlers} onClick={onRichClick} {...body} />
        {viewing && mediaAgent && <ImageLightbox agentId={mediaAgent} target={{ kind: 'stored', ...viewing }} onClose={() => setViewing(null)} />}
        {mediaCards.portals}
      </>
    );
  }
  return <div key={bodyKey} className={`chat-markdown ${className}`} onClick={onClick} {...body} />;
}

/** Source labels beside a sender. `mcp`, `system` and `group_project` messages say who sent them by name instead. */
const SOURCE_LABELS: Partial<Record<UserMessageItem['source'], string>> = {
  mission: 'Task',
  shoulder_tap: 'Urgent message',
  annex: 'From another device',
  voice: 'Spoken',
};

/** A message from another agent starts folded to a short preview, under its sender and above "Show more", unless it's a single short line (#2664, #3614). */
export const LONG_MESSAGE_CHARS = 120;

export function isLongMessage(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > LONG_MESSAGE_CHARS || trimmed.includes('\n');
}

/** The start of a long message, which the folded bubble shows three lines of. */
function previewOf(text: string): string {
  return Array.from(text.trim()).slice(0, LONG_MESSAGE_CHARS * 2).join('');
}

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
    <button type="button" onClick={copy} aria-label={label} className="flex-shrink-0 h-6 px-1.5 text-[11.5px] text-ctp-overlay1 hover:text-ctp-text rounded" data-testid="chat-copy">
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

function metaLabels(item: UserMessageItem): string[] {
  const label = SOURCE_LABELS[item.source];
  const sendLabel = item.sendState === 'not_delivered' ? 'Not delivered'
    : item.sendState === 'delivery_unknown' ? (item.sendDurable === false ? 'Delivery unknown (record not saved)' : 'Delivery unknown') : null;
  return [label, item.delivery === 'steer' ? 'Steered into the running turn' : null, sendLabel].filter((l): l is string => !!l);
}

/**
 * The sender's agent record: by id, or for an old message that only has a
 * name, by a name just one agent has. Its name, color and picture stay current
 * after a rename. Absent for an agent that is gone or in a project not loaded.
 * Either Dispatcher agent shows as the Dispatcher (its chat agent).
 */
function useSenderAgent(sender: MessageSender | undefined): Agent | undefined {
  const dispatcher = useDispatcherStore((s) => s.state);
  return useAgentStore((s) => findChatSenderAgent(sender, s.agents, dispatcher));
}

/** One message from another agent or from Clubhouse, on the left. */
function SentPart({ part, item, expansionKey }: { part: RoutedMessagePart; item: UserMessageItem; expansionKey?: string }) {
  const { sender } = part;
  const agent = useSenderAgent(sender);
  const name = sentPartName(part, item.source, agent);
  const [open, toggle] = useOpenState(!isLongMessage(part.text), expansionKey);
  const collapsible = isLongMessage(part.text);
  const labels = metaLabels(item);
  // An agent that is gone keeps its name and initials, on the default color.
  const avatarAgent = agent ?? (sender && { id: sender.agentId ?? sender.name, name: sender.name, kind: 'durable', color: '' } as Agent);
  return (
    <div className="max-w-full min-w-0 flex items-start gap-2" data-testid="chat-sent-part" data-sender={name}>
      {avatarAgent && <div className="flex-shrink-0 mt-px" data-testid="chat-sent-avatar"><AgentAvatar agent={avatarAgent} size="2xs" /></div>}
      <div className="min-w-0 max-w-full flex flex-col items-start gap-1">
        <div className="min-h-[18px] flex flex-wrap items-baseline gap-x-1.5 text-[12px]">
          <span className="font-medium text-ctp-subtext1 wrap-anywhere" data-testid="chat-sent-name">{name}</span>
          {labels.length > 0 && <span className="text-[11px] text-ctp-overlay0">· {labels.join(' · ')}</span>}
        </div>
        {part.text && (
          <div className="max-w-full min-w-0 border border-surface-1 text-ctp-text rounded-xl rounded-tl px-3 py-2 text-[13px] wrap-anywhere" data-testid={open ? 'chat-sent-body' : 'chat-sent-preview'}>
            {!open ? <span className="line-clamp-3 whitespace-pre-wrap">{previewOf(part.text)}</span>
              : sender ? <Markdown text={part.text} /> : <span className="whitespace-pre-wrap">{part.text}</span>}
          </div>
        )}
        {collapsible && (
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="h-6 text-[12px] text-ctp-overlay1 hover:text-ctp-text rounded focus-visible:outline focus-visible:outline-1 focus-visible:outline-ctp-accent"
              onClick={toggle}
              aria-expanded={open}
              aria-label={`${open ? 'Show less' : 'Show more'} of the message from ${name}`}
              data-testid="chat-sent-toggle"
            >
              {open ? 'Show less' : 'Show more'}
            </button>
            {open && <CopyButton text={() => part.text} label={`Copy message from ${name}`} />}
          </div>
        )}
      </div>
    </div>
  );
}

export function UserMessage({ item, expansionKey }: { item: UserMessageItem; expansionKey?: string }) {
  const display = messageDisplay(item);
  if (display.from === 'others') {
    return (
      <div className="mr-auto max-w-[82%] min-w-0 flex flex-col items-start gap-2" data-testid="chat-user-message" data-source={item.source} data-delivery={item.delivery} data-send-state={item.sendState} data-send-durable={item.sendDurable === false ? 'false' : undefined} data-from="others">
        {display.parts.map((part, i) => (
          <SentPart key={i} part={part} item={item} expansionKey={expansionKey && `${expansionKey}:sent:${i}`} />
        ))}
        <MessageAttachments content={item.content} align="start" />
      </div>
    );
  }
  return (
    <div className="ml-auto max-w-[82%] min-w-0 flex flex-col items-end gap-1" data-testid="chat-user-message" data-source={item.source} data-delivery={item.delivery} data-send-state={item.sendState} data-send-durable={item.sendDurable === false ? 'false' : undefined} data-from="you">
      <span className="text-[11px] text-ctp-overlay0" data-testid="chat-you-label">{['You', ...metaLabels(item)].join(' · ')}</span>
      <MessageAttachments content={item.content} align="end" />
      {display.text && (
        <div className="max-w-full bg-surface-0 text-ctp-text rounded-xl rounded-br px-3 py-2 text-[13px] wrap-anywhere" data-testid="chat-you-body">
          <PromptMarkdown text={display.text} />
        </div>
      )}
    </div>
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
        className="flex items-center gap-2 h-6 text-[12.5px] italic text-ctp-overlay0 hover:text-ctp-subtext0 text-left"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
      >
        <BrainIcon className="text-ctp-mauve" />
        <span>{label}</span>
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
      <div className="px-4 py-3 text-[13px]">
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
      <div className="flex items-center gap-2 text-[12px] text-ctp-overlay1" role="status" data-testid="chat-notice" data-code={item.code} data-running="true">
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
      <span className="min-w-0 wrap-anywhere">{item.message}</span>
      {onRestart && <button type="button" onClick={onRestart} className="shrink-0 underline underline-offset-2 hover:text-ctp-text">Restart</button>}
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
          <span className="text-[11.5px] text-ctp-overlay1" data-testid="chat-error-time">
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
      className="flex flex-wrap gap-x-3.5 gap-y-1 items-center pt-1 border-t border-dashed border-surface-0 text-[11.5px] text-ctp-overlay0 tabular-nums"
      data-testid="chat-turn-footer"
      data-stop-reason={item.stopReason}
    >
      {stop && <span className={failed ? 'text-ctp-error' : 'text-ctp-subtext0'}>{stop}</span>}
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
              <div className="pl-[21px] text-[12px] text-ctp-overlay0">Not answered</div>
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
