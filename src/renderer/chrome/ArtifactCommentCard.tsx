import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import {
  AGENT_ARTIFACT_AWAITING_RECEIPT, AGENT_ARTIFACT_COMMENT_CAPS, type AgentArtifactAnchor, type AgentArtifactCommentOptions, type AgentArtifactConfirmation,
  type AgentArtifactDeliveryOutcome, type AgentArtifactDraftBody, type AgentArtifactMentionTarget, type AgentArtifactPin, type AgentArtifactRect,
} from '../../shared/agent-artifact-types';
import { anchorDisplaySummary, assignToDispatcherLabel, parseArtifactMentionsDetailed } from '../../shared/agent-artifact-ordering';
import { panelButton, panelField } from './agentPanelStyles';
import { wasSent, type ArtifactDraftState } from './useArtifactDrafts';

interface Size { width: number; height: number }
const EDGE = 8;
const GAP = 6;

/** The frame is drawn top-left object-cover, so anchors scale by the larger ratio. */
export function frameScale(container: Size, frame: Size | null): number {
  if (!frame?.width || !frame.height || !container.width || !container.height) return 1;
  return Math.max(container.width / frame.width, container.height / frame.height);
}

/** Below the element when it fits, else above it, else over it. Always inside the viewport. */
export function cardPosition(rect: AgentArtifactRect | undefined, container: Size, card: Size, scale: number): { left: number; top: number } {
  if (!rect) return { left: EDGE, top: EDGE };
  const clamp = (value: number, limit: number) => Math.round(Math.max(EDGE, Math.min(value, limit - EDGE)));
  const above = rect.y * scale - GAP - card.height;
  const below = (rect.y + rect.height) * scale + GAP;
  const top = below + card.height + EDGE > container.height && above >= EDGE ? above : below;
  return { left: clamp(rect.x * scale, container.width - card.width), top: clamp(top, container.height - card.height) };
}

function useSizes(...refs: RefObject<HTMLElement | null>[]): Size[] {
  const [sizes, setSizes] = useState<Size[]>(() => refs.map(() => ({ width: 0, height: 0 })));
  const elements = useRef(refs); elements.current = refs;
  useLayoutEffect(() => {
    const measure = () => setSizes(previous => {
      const next = elements.current.map(ref => {
        const box = ref.current?.getBoundingClientRect();
        return { width: box?.width ?? 0, height: box?.height ?? 0 };
      });
      return next.every((size, i) => size.width === previous[i].width && size.height === previous[i].height) ? previous : next;
    });
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    for (const ref of elements.current) if (ref.current) observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return sizes;
}

/** A mention picked from the list, tied to its place in the text so a deleted name is not still notified. */
export interface PickedMention { agentId: string; name: string; start: number }

/** Shift or drop picks after an edit that left the caret at `caret`. */
export function movePicks(picks: readonly PickedMention[], before: string, after: string, caret: number): PickedMention[] {
  let tail = after.length - caret;
  if (tail > before.length || before.slice(before.length - tail) !== after.slice(caret)) {
    tail = 0;
    while (tail < Math.min(before.length, after.length) && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  }
  const oldEnd = before.length - tail;
  const limit = Math.min(oldEnd, after.length - tail);
  let start = 0;
  while (start < limit && before[start] === after[start]) start++;
  return picks.flatMap(pick => {
    const end = pick.start + pick.name.length + 1;
    if (end <= start) return [pick];
    return pick.start >= oldEnd ? [{ ...pick, start: pick.start + after.length - before.length }] : [];
  });
}

/** Picks still written in full. Two trailing characters are enough for the shared parser's boundary rule. */
export function livePicks(picks: readonly PickedMention[], text: string): PickedMention[] {
  return picks.filter(pick => parseArtifactMentionsDetailed(text.slice(pick.start, pick.start + pick.name.length + 3), [pick]).agentIds.length > 0);
}

/** The picks to keep with a draft: only names still written in full, within the host's limit. */
export function draftPicks(picks: readonly PickedMention[], text: string): PickedMention[] {
  const live = livePicks(picks, text).filter(pick => text.slice(pick.start, pick.start + pick.name.length + 1) === `@${pick.name}`);
  const limit = AGENT_ARTIFACT_COMMENT_CAPS.mentionsPerMessage;
  return (live.length > limit ? live.filter((pick, i) => live.findIndex(other => other.agentId === pick.agentId) === i) : live).slice(0, limit);
}

/** The `@…` being typed at the caret, if any. */
export function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const start = text.lastIndexOf('@', caret - 1);
  if (caret < 1 || start < 0 || caret - start > 65 || (start > 0 && !/[\s([{"',;:]/.test(text[start - 1]))) return null;
  const query = text.slice(start + 1, caret);
  return /[\r\n]/.test(query) ? null : { start, query: query.toLowerCase() };
}

function matchTargets(targets: readonly AgentArtifactMentionTarget[], query: string): AgentArtifactMentionTarget[] {
  return targets.filter(({ name }) => {
    const lower = name.toLowerCase();
    return lower.startsWith(query) || (!!query.trim() && lower.includes(` ${query}`));
  }).slice(0, 20);
}

const shortName = (name: string) => name.length > 60 ? `${name.slice(0, 59)}…` : name;
const targetName = (target: AgentArtifactMentionTarget) => target.projectName ? `${target.name} (${target.projectName})` : target.name;

/** One plain sentence for each target that did not certainly get the message. Reasons and IDs are never shown. */
export function deliveryNotice(deliveries: readonly AgentArtifactDeliveryOutcome[] | undefined): string {
  // A draft that waits for its confirmation says so itself.
  const issues = (deliveries ?? []).filter(item => item.status !== 'delivered' && item.status !== 'woken_and_delivered' && item.reason !== AGENT_ARTIFACT_AWAITING_RECEIPT);
  if (!issues.length) return '';
  const lines = issues.slice(0, 4).map(({ agentId, name, status }) => {
    const who = !name.trim() || name === agentId ? 'One agent' : shortName(name);
    switch (status) {
      case 'waiting': return `${who} is waiting for an answer in its terminal and didn’t get it.`;
      case 'ambiguous': return `More than one agent is named ${who}. Pick one from the @ list.`;
      case 'unconfirmed': return `Couldn’t confirm that ${who} got it.`;
      case 'refused': return `${who} can’t receive it.`;
      default: return `${who} couldn’t be reached.`;
    }
  });
  if (issues.length > lines.length) lines.push(`${issues.length - lines.length} more had problems.`);
  return `Comment saved. ${lines.join(' ')}`;
}

/** Who the reviewed text goes to, following the host's routing rules. Says so when that is not known. */
export function recipientLine(text: string, targets: readonly AgentArtifactMentionTarget[] | null, mentions: readonly string[], toDispatcher: boolean): string {
  if (!targets) return /@\S/.test(text) ? 'Couldn’t load the agent list, so the recipients aren’t known.' : 'To this artifact’s agent';
  const parsed = parseArtifactMentionsDetailed(text, targets);
  const chosen = targets.filter(target => mentions.includes(target.agentId) || (toDispatcher && target.kind === 'dispatcher'));
  const settled = new Set(chosen.map(target => target.name.trim().toLowerCase()));
  const unclear = parsed.ambiguousNames.filter(name => !settled.has(name.toLowerCase()));
  const names = targets.filter(target => chosen.includes(target) || parsed.agentIds.includes(target.agentId)).map(targetName);
  const to = names.length ? `To ${names.join(', ')}` : unclear.length ? 'To nobody yet' : 'To this artifact’s agent';
  return unclear.length ? `${to}. Not sent to ${unclear.map(name => `@${name}`).join(', ')}: more than one agent has that name.` : to;
}

const primary = 'px-2 py-1 rounded bg-ctp-accent text-ctp-on-accent hover:opacity-90 disabled:opacity-50 focus-ring';

/** Saved-draft controls for the composer. Absent for a card that keeps its text only while open. */
export interface ArtifactDraftEditor {
  /** A new key starts the composer again from `body`. */
  key: string;
  body?: AgentArtifactDraftBody;
  /** Title of a card opened from the drafts list, with no live spot or thread. */
  heading?: string;
  reply?: boolean;
  loading?: boolean;
  status?: ArtifactDraftState;
  saveHint?: string;
  uncertain?: boolean;
  awaiting?: boolean;
  notSent?: boolean;
  /** Some recipients confirmed these words. */
  partly?: boolean;
  /** Someone has, or may have, an earlier version of these words. */
  edited?: boolean;
  /** Who certainly didn't get what may have reached others. */
  missed?: readonly string[];
  removeFailed?: boolean;
  /** Why this draft cannot be reviewed now. */
  blocked?: string;
  onChange(body: AgentArtifactDraftBody): void;
  onRemove?(): void;
  /** "It arrived": removes the draft only if that still holds once it is read again. */
  onArrived?(): void;
  onRetry?(): void;
  onKeepMine?(): void;
  onUseSaved?(): void;
  /** Choose a new spot for a new comment that was never saved. */
  onPlace?(): void;
}

/** Stays at the card's bottom edge when long warnings or large text make the card itself scroll. */
const cardActions = 'sticky bottom-0 bg-ctp-base';
const actionRow = 'flex flex-wrap items-center justify-end gap-1.5';

const awaitingText = 'Sent or queued. Waiting for the agent to confirm it got this. The draft goes away once it does.';
const uncertainText = 'Not confirmed: it may have arrived. Check the agent’s chat first. Sending again could repeat it there.';
const editedText = 'An earlier version may have arrived. Check the agent’s chat first. Changes since then weren’t sent.';
const notSentText = 'Not sent. Your draft is kept.';
const partlyText = 'Not sent to everyone: some recipients got it. Sending again leaves them out.';
const othersEarlierText = ' Others may have an earlier version.';
const removeSentText = 'Removing the draft doesn’t cancel the message. If it’s queued, the agent can still get it.';

/** Whether what is on screen is known to be what may have arrived. Text still being saved is not. */
const sameAsSent = (editor: ArtifactDraftEditor) => !editor.edited && editor.status === 'saved';
/** One click may only speak for everyone when nobody is known to have missed it. */
const mayHaveArrived = (editor: ArtifactDraftEditor) => editor.uncertain && !editor.awaiting && !editor.missed?.length && sameAsSent(editor);
/** Names who didn't get it, as far as the agent list still knows them. */
function missedNames(missed: readonly string[], targets: readonly AgentArtifactMentionTarget[] | null): string {
  const names = missed.flatMap(agentId => targets?.filter(target => target.agentId === agentId && target.name.trim()).map(target => shortName(targetName(target))) ?? []);
  if (names.length < missed.length || names.length > 3) return missed.length === 1 ? 'One recipient' : `${missed.length} recipients`;
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
}

function lastSendText(editor: ArtifactDraftEditor, targets: readonly AgentArtifactMentionTarget[] | null): string {
  const without = editor.missed?.length ? `${missedNames(editor.missed, targets)} didn’t get this.` : '';
  if (editor.awaiting) return without ? `${without} Waiting for the others to confirm. The draft stays.` : awaitingText;
  if (editor.uncertain && sameAsSent(editor)) return without ? `${without} It may have reached the others: check their chats first. Sending again could repeat it there.` : uncertainText;
  if (editor.partly && editor.status === 'saved') return partlyText + (editor.edited ? othersEarlierText : '');
  return editor.uncertain || editor.edited || editor.partly ? editedText : notSentText;
}

function DraftRecovery({ editor, busy }: { editor: ArtifactDraftEditor; busy: boolean }) {
  const action = (label: string, run?: () => void) => run && <button type="button" className={panelButton} disabled={busy} onClick={run}>{label}</button>;
  if (editor.status !== 'failed' && editor.status !== 'conflict') return null;
  return <div className="flex flex-wrap gap-1.5">
    {editor.status === 'failed' && action('Retry save', editor.onRetry)}
    {editor.status === 'failed' && action('Choose spot again', editor.onPlace)}
    {editor.status === 'conflict' && action('Keep my text', editor.onKeepMine)}
    {editor.status === 'conflict' && action('Use saved text', editor.onUseSaved)}
  </div>;
}

function DraftStatus({ editor, targets, removing }: { editor: ArtifactDraftEditor; targets: readonly AgentArtifactMentionTarget[] | null; removing: boolean }) {
  const message = editor.removeFailed ? 'Couldn’t remove this draft.'
    : editor.status === 'failed' ? `Draft not saved. ${editor.saveHint ?? 'Retry before reviewing.'} Copy your text before quitting.`
      : editor.status === 'conflict' ? 'This draft changed elsewhere.'
        : editor.status === 'gone' ? 'This draft was removed or sent elsewhere.'
          : editor.status === 'unclear' ? 'Couldn’t confirm the save. Check Drafts: it may already be there.'
          : editor.status === 'saving' ? 'Saving draft…' : editor.status === 'saved' && !wasSent(editor) ? 'Not sent yet' : '';
  const problem = editor.removeFailed || ['failed', 'conflict', 'gone', 'unclear'].includes(editor.status ?? '');
  // Keep routine save progress out of the announcement stream while typing.
  return <>
    <div aria-live="polite" className="space-y-1">
      {removing && (editor.awaiting || editor.uncertain) ? <p className="break-words text-ctp-warning">{removeSentText}</p>
        : wasSent(editor) && <p className={`break-words ${editor.awaiting && !editor.missed?.length ? 'text-ctp-subtext0' : 'text-ctp-warning'}`}>{lastSendText(editor, targets)}</p>}
      {editor.blocked && <p className="break-words text-ctp-warning">{editor.blocked}</p>}
      {problem && message && <p className="break-words text-ctp-warning">{message}</p>}
    </div>
    {!problem && message && <p className="break-words text-ctp-subtext0">{message}</p>}
  </>;
}

function Composer({ reply, targets: loaded, dispatcherName, busy, hidden, editor, footer, onReview, onCancel }: {
  reply: boolean; targets: readonly AgentArtifactMentionTarget[] | null; dispatcherName?: string; busy: boolean; hidden: boolean;
  editor?: ArtifactDraftEditor; footer: HTMLElement | null;
  onReview(text: string, options: AgentArtifactCommentOptions | undefined, recipients: string): void; onCancel(): void;
}) {
  const [text, setText] = useState(editor?.body?.text ?? '');
  const [picks, setPicks] = useState<PickedMention[]>(() => [...editor?.body?.picks ?? []]);
  const [caret, setCaret] = useState(0);
  const [dismissed, setDismissed] = useState(-1);
  const [highlighted, setHighlighted] = useState(0);
  const [assign, setAssign] = useState(editor?.body?.assignToDispatcher ?? false);
  const [removing, setRemoving] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  // A reopened draft continues at its end.
  const nextCaret = useRef<number | null>(text ? text.length : null);
  const listId = useId();
  const targets = loaded ?? [];
  const dispatcher = targets.find(target => target.kind === 'dispatcher');
  const label = reply ? 'Reply text' : 'Comment text';
  const disabled = busy || !!editor?.loading;
  const awaiting = !!editor?.awaiting;

  const typing = mentionQuery(text, caret);
  const matches = typing && typing.start !== dismissed && !picks.some(pick => pick.start === typing.start) ? matchTargets(targets, typing.query) : [];
  const current = Math.min(highlighted, matches.length - 1);
  const tooMany = new Set(livePicks(picks, text).map(pick => pick.agentId)).size > AGENT_ARTIFACT_COMMENT_CAPS.mentionsPerMessage;
  const stuck = !!editor && (['failed', 'conflict', 'gone', 'unclear'].includes(editor.status ?? '') || !!editor.blocked);

  // Also returns focus here when a review is cancelled or refused.
  useEffect(() => { if (!hidden && !editor?.loading) field.current?.focus({ preventScroll: true }); }, [hidden, editor?.loading]);
  useLayoutEffect(() => {
    if (nextCaret.current === null) return;
    field.current?.setSelectionRange(nextCaret.current, nextCaret.current);
    nextCaret.current = null;
  }, [text]);

  const save = (value: string, mentions: readonly PickedMention[], toDispatcher: boolean) => {
    setRemoving(false);
    editor?.onChange({ text: value, picks: draftPicks(mentions, value), assignToDispatcher: toDispatcher });
  };
  const edit = (value: string, position: number) => {
    const moved = movePicks(picks, text, value, position);
    setPicks(moved);
    setText(value); setCaret(position); setHighlighted(0);
    if (mentionQuery(value, position)?.start !== dismissed) setDismissed(-1);
    save(value, moved, assign);
  };
  const insert = (target: AgentArtifactMentionTarget) => {
    if (!typing) return;
    const name = target.name.trim();
    const value = `${text.slice(0, typing.start)}@${name} ${text.slice(caret)}`;
    const position = typing.start + name.length + 2;
    const next = [...movePicks(picks, text, value, position), { agentId: target.agentId, name, start: typing.start }];
    setPicks(next);
    setText(value); setCaret(position); setHighlighted(0);
    nextCaret.current = position;
    field.current?.focus({ preventScroll: true });
    save(value, next, assign);
  };
  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!matches.length || event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown') setHighlighted((current + 1) % matches.length);
    else if (event.key === 'ArrowUp') setHighlighted((current + matches.length - 1) % matches.length);
    else if (event.key === 'Enter' && !event.shiftKey) insert(matches[current]);
    else if (event.key === 'Escape') setDismissed(typing!.start);
    else return;
    event.preventDefault(); event.stopPropagation();
  };
  const review = () => {
    const mentions = [...new Set(livePicks(picks, text).map(pick => pick.agentId))];
    const toDispatcher = assign && !!dispatcher;
    onReview(text, mentions.length || toDispatcher
      ? { ...(mentions.length ? { mentions } : {}), ...(toDispatcher ? { assignToDispatcher: true } : {}) } : undefined,
    recipientLine(text, loaded, mentions, toDispatcher));
  };

  return <div hidden={hidden} className="space-y-1.5">
    <textarea ref={field} aria-label={label} aria-autocomplete="list" aria-controls={matches.length ? listId : undefined}
      aria-activedescendant={matches.length ? `${listId}-${current}` : undefined}
      placeholder={reply ? 'Reply…' : 'Add a comment…'} rows={reply ? 2 : 3} maxLength={2000} disabled={disabled} readOnly={awaiting} value={text}
      className={`${panelField} block w-full resize-none`} onKeyDown={keyDown}
      onChange={event => edit(event.target.value, event.target.selectionStart)}
      onSelect={event => setCaret(event.currentTarget.selectionStart)} />
    {matches.length > 0 && <div id={listId} role="listbox" aria-label="Mention an agent" className="max-h-32 overflow-auto rounded border border-surface-1 bg-ctp-mantle p-0.5">
      {matches.map((target, i) => <div key={target.agentId} id={`${listId}-${i}`} role="option" aria-selected={i === current}
        ref={i === current ? element => { element?.scrollIntoView?.({ block: 'nearest' }); } : undefined}
        className="flex items-baseline gap-2 rounded px-1.5 py-1 cursor-pointer hover:bg-surface-0 aria-selected:bg-surface-0"
        onMouseDown={event => event.preventDefault()} onClick={() => insert(target)}>
        <span className="truncate">{target.name}</span>
        <span className="ml-auto shrink-0 max-w-[50%] truncate text-ctp-subtext0">{target.kind === 'dispatcher' ? 'Dispatcher' : target.projectName}</span>
      </div>)}
    </div>}
    {/* A saved choice stays visible, so it can be cleared, even when there is no Dispatcher to name. */}
    {(dispatcher || (editor && assign)) && <label className="flex items-center gap-1.5 min-w-0">
      <input type="checkbox" className="accent-ctp-accent" checked={assign} disabled={disabled || awaiting}
        onChange={event => { setAssign(event.target.checked); save(text, picks, event.target.checked); }} />
      <span className="truncate">{assignToDispatcherLabel(dispatcher?.name || dispatcherName)}</span>
    </label>}
    {footer && !hidden && createPortal(<div className="space-y-1">
      <div className="space-y-1">
        {editor && <DraftStatus editor={editor} targets={loaded} removing={removing} />}
        {tooMany && <p className="text-ctp-warning">Mention up to {AGENT_ARTIFACT_COMMENT_CAPS.mentionsPerMessage} agents.</p>}
      </div>
      <div className={`${cardActions} space-y-1`}>
        {editor && !removing && <DraftRecovery editor={editor} busy={busy} />}
        <div className={actionRow}>
          {removing && editor?.onRemove ? <>
            <button type="button" className={panelButton + ' mr-auto'} disabled={busy} onClick={() => setRemoving(false)}>Keep draft</button>
            <button type="button" className={panelButton + ' text-ctp-error'} disabled={disabled || editor.status === 'conflict'}
              onClick={() => { setRemoving(false); editor.onRemove?.(); }}>Confirm removal</button>
          </> : <>
            {editor?.onRemove && <button type="button" className={panelButton + ' mr-auto'} disabled={disabled || editor.status === 'conflict'} onClick={() => setRemoving(true)}>Remove draft</button>}
            {!editor && <button type="button" className={panelButton} disabled={busy} onClick={onCancel}>Cancel</button>}
            {editor?.onRemove && mayHaveArrived(editor) && <button type="button" className={panelButton} disabled={disabled || stuck}
              title="Remove the draft: the agent has it" onClick={() => (editor.onArrived ?? editor.onRemove)?.()}>It arrived</button>}
            {!awaiting && <button type="button" className={primary} disabled={disabled || stuck || tooMany || !text.trim()} onClick={review}>
              {editor && wasSent(editor) ? 'Send again' : <>Review &amp; send</>}</button>}
          </>}
        </div>
      </div>
    </div>, footer)}
  </div>;
}

function Message({ name, agent, createdAt, children }: { name: string; agent?: boolean; createdAt?: number; children: ReactNode }) {
  return <li className={`rounded px-2 py-1.5 ${agent ? 'bg-surface-0' : ''}`}>
    <div className="flex items-baseline gap-1.5">
      <span className="truncate font-medium">{name}</span>
      {agent && <span className="shrink-0 rounded border border-surface-1 px-1 text-ctp-subtext0">Agent</span>}
      {createdAt !== undefined && <time className="ml-auto shrink-0 text-ctp-subtext0" dateTime={new Date(createdAt).toISOString()}>
        {new Date(createdAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</time>}
    </div>
    <p className="whitespace-pre-wrap break-words">{children}</p>
  </li>;
}
// Main stores the literal "User" when a reply carries no author name.
const personName = (name?: string) => !name || name === 'User' ? 'You' : name;

function Thread({ pin }: { pin: AgentArtifactPin }) {
  const list = useRef<HTMLUListElement>(null);
  const replies = [...pin.replies ?? []].sort((a, b) => a.createdAt - b.createdAt);
  useLayoutEffect(() => { if (list.current) list.current.scrollTop = list.current.scrollHeight; }, [replies.length]);
  return <ul ref={list} aria-label="Comment thread" className="max-h-56 space-y-1 overflow-auto">
    <Message name={personName(pin.authorName)} createdAt={pin.createdAt}>{pin.comment}</Message>
    {replies.map(reply => <Message key={reply.id} agent={reply.authorKind === 'agent'} createdAt={reply.createdAt}
      name={reply.authorKind === 'agent' ? reply.authorName : personName(reply.authorName)}>{reply.body}</Message>)}
  </ul>;
}

export interface ArtifactCommentCardProps {
  /** Absent when reviewing saved data changes, which have no element. */
  anchor?: AgentArtifactAnchor;
  pin?: AgentArtifactPin;
  frame: Size | null;
  /** Null while loading or when the list could not be read. */
  targets: readonly AgentArtifactMentionTarget[] | null;
  dispatcherName?: string;
  preview: AgentArtifactConfirmation | null;
  busy: boolean;
  notice?: string;
  /** Changes after a reply is sent, to start an empty draft. */
  draft?: number;
  editor?: ArtifactDraftEditor;
  onReview(text: string, options: AgentArtifactCommentOptions | undefined): void;
  onConfirm(): void;
  onBack(): void;
  onClose(): void;
}

/** Host-owned card floating over the frozen artifact. Page text is only ever shown as plain text. */
export function ArtifactCommentCard({ anchor, pin, frame, targets, dispatcherName, preview, busy, notice, draft, editor, onReview, onConfirm, onBack, onClose }: ArtifactCommentCardProps) {
  const layer = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const review = useRef<HTMLDivElement>(null);
  const [footer, setFooter] = useState<HTMLDivElement | null>(null);
  const [container, size] = useSizes(layer, card);
  const [reviewed, setReviewed] = useState({ text: '', recipients: '' });
  const [fullPicture, setFullPicture] = useState(false);
  const changes = preview?.kind === 'send-changes';
  const title = changes ? 'Send changes' : pin ? `Comment · v${pin.version}` : editor?.heading ?? 'New comment';
  const excerpt = anchorDisplaySummary(anchor, 80);
  const full = (pin?.replies?.length ?? 0) >= AGENT_ARTIFACT_COMMENT_CAPS.repliesPerThread;
  // A full thread still shows text already written for it, so it can be copied or removed.
  const composer = !changes && (!full || !!editor?.body?.text);
  const recipients = preview?.draftRecipients
    ? (preview.draftRecipients.length ? `To ${preview.draftRecipients.join(', ')}` : 'To nobody') : reviewed.recipients;
  // Move focus to the card, not to Confirm, so a held Enter cannot send.
  useEffect(() => { if (preview) card.current?.focus({ preventScroll: true }); }, [preview]);
  // Keep the focused reply or the start of its review in view after a long thread.
  // Scroll this card only. focus() deliberately leaves the surrounding panel alone.
  const replying = !!pin || !!editor?.reply;
  useLayoutEffect(() => {
    const region = body.current;
    if (!region || changes) return;
    const start = preview ? review.current : replying && region.querySelector('textarea');
    if (start) region.scrollTop = start.offsetTop;
  }, [preview, changes, replying, editor?.key, editor?.loading, footer, container.height, container.width]);
  return <div ref={layer} data-artifact-overlay className="absolute inset-0 pointer-events-none">
    <div ref={card} role="dialog" aria-label={title} tabIndex={-1} style={cardPosition(anchor?.rect, container, size, frameScale(container, frame))}
      className="absolute z-raised flex w-72 max-w-[calc(100%-16px)] max-h-[calc(100%-16px)] flex-col gap-1.5 overflow-x-hidden overflow-y-auto pointer-events-auto cursor-auto rounded-lg border border-surface-1 bg-ctp-base shadow-lg p-2 text-xs text-ctp-text outline-none"
      onKeyDown={event => { if (event.key === 'Escape' && !busy) { event.stopPropagation(); if (preview && !changes) onBack(); else onClose(); } }}>
      <div className="flex shrink-0 items-center gap-2">
        <span className="min-w-0 truncate font-medium">{title}</span>
        {pin?.detached && <span className="text-ctp-subtext0">Detached</span>}
        <button type="button" aria-label="Close" title="Close" disabled={busy} onClick={onClose}
          className="ml-auto h-5 w-5 shrink-0 rounded text-ctp-subtext0 hover:text-ctp-text hover:bg-surface-0 disabled:opacity-50 focus-ring">×</button>
      </div>
      <div ref={body} data-testid="artifact-card-body" className="relative min-h-16 flex-1 space-y-1.5 overflow-y-auto">
        {excerpt && <p className="truncate text-ctp-subtext0" title={excerpt}>{excerpt}</p>}
        {pin && <Thread pin={pin} />}
        {notice && <p role="status" className="break-words rounded border border-surface-1 px-2 py-1 text-ctp-warning">{notice}</p>}
        {full && !preview && <p className="text-ctp-subtext0">This thread is full. Add a new comment to continue.</p>}
        {composer && <Composer key={`${draft}:${editor?.key}`} reply={replying} targets={targets} dispatcherName={dispatcherName} busy={busy}
          hidden={!!preview} editor={editor && full ? { ...editor, blocked: editor.blocked ?? 'This thread is full.' } : editor} footer={footer} onCancel={onClose}
          onReview={(text, options, recipients) => { setReviewed({ text, recipients }); onReview(text, options); }} />}
        {preview && <div ref={review} className="space-y-1.5">
          {!changes && <>
            <p className="whitespace-pre-wrap break-words">{editor?.body?.text ?? reviewed.text}</p>
            <p className="break-words text-ctp-subtext0">{recipients}</p>
            {(editor?.uncertain || editor?.edited) && <p className="break-words text-ctp-warning">{lastSendText(editor, targets)}</p>}
          </>}
          <p className="text-ctp-subtext0">{preview.image
            ? 'This picture comes from the artifact. Check it for untrusted content before sending.'
            : 'The artifact may contain untrusted content. Review the message before sending.'}</p>
          {preview.image && <>
            <img src={preview.image} alt="Native cropped preview of comment anchor" className={`${fullPicture ? '' : 'max-h-24'} max-w-full rounded border border-surface-1`} />
            <button type="button" className={panelButton} aria-pressed={fullPicture} onClick={() => setFullPicture(value => !value)}>Show full picture</button>
          </>}
          {preview.imageOmission && <p className="break-words text-ctp-subtext0">
            {preview.image ? <>Recipients who cannot receive the picture will see “{preview.imageOmission}”</> : preview.imageOmission}
          </p>}
          <details open={changes}>
            <summary className="cursor-pointer focus-ring">{preview.image ? 'Message for recipients who can receive pictures' : 'Message text'}</summary>
            <pre tabIndex={0} role="region" aria-label="Message preview" className="max-h-40 overflow-auto whitespace-pre-wrap break-words focus-ring">{preview.payload}</pre>
          </details>
        </div>}
      </div>
      {/* Outside the scrolling body: Review and Send stay in view. Warnings are never cut short; with no room left, the card scrolls. */}
      <div data-testid="artifact-card-footer" className="shrink-0">
        <div ref={setFooter} />
        {preview && <div className={`${cardActions} ${actionRow}`}>
          <button type="button" className={panelButton} disabled={busy} onClick={changes ? onClose : onBack}>Cancel</button>
          <button type="button" className={primary} disabled={busy} onClick={onConfirm}>Confirm &amp; Send</button>
        </div>}
      </div>
    </div>
  </div>;
}

/** Pins of the shown frame. A detached pin's place is only meaningful on the version it was made on. */
export function ArtifactPinMarkers({ pins, unsettled, version, frame, activeId, disabled, onOpen }: {
  pins: readonly AgentArtifactPin[]; unsettled?: ReadonlyMap<string, string>; version?: number; frame: Size; activeId: string | null; disabled: boolean; onOpen(id: string): void;
}) {
  const layer = useRef<HTMLDivElement>(null);
  const [container] = useSizes(layer);
  const scale = frameScale(container, frame);
  return <div ref={layer} data-artifact-overlay className="absolute inset-0 pointer-events-none">
    {pins.map((pin, i) => {
      const { x, y } = pin.anchor.rect;
      if ((pin.detached && pin.version !== version) || x >= frame.width || y >= frame.height) return null;
      const state = unsettled?.get(pin.id);
      return <button key={pin.id} type="button" aria-label={`Open comment ${i + 1}${state ? `: ${state}` : ''}`} aria-pressed={pin.id === activeId}
        title={`${state ? `${state}: ` : ''}${pin.comment.slice(0, 120)}`}
        disabled={disabled} onClick={() => onOpen(pin.id)}
        style={{ left: Math.max(2, Math.min(x * scale, container.width - 22)), top: Math.max(2, Math.min(y * scale, container.height - 22)) }}
        className={`absolute flex h-5 min-w-5 items-center justify-center rounded-full border ${state ? 'border-dashed border-ctp-warning' : 'border-surface-2'} bg-ctp-base px-1 text-xs tabular-nums text-ctp-text shadow pointer-events-auto cursor-pointer hover:bg-surface-0 aria-pressed:bg-surface-1 focus-ring`}>{i + 1}</button>;
    })}
  </div>;
}
