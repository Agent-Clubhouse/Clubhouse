import { editedPlanInput } from '../../../../shared/chat/permission-input';
/**
 * Shared request actions for the pinned card and transcript. Every button is
 * one of the provider's options; requests wait for the user without a timeout.
 */

import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type Dispatch, type SetStateAction } from 'react';
import type { ChatCapabilities, ChatQuestion, ChatQuestionAnswers, PermissionOption, PermissionResponseExtras, ToolCallContent } from '../../../../shared/chat';
import type { PendingPermission, PendingQuestion, PlanDocumentItem } from '../../../stores/chatStore';
import { PlanIcon, QuestionIcon, ShieldIcon } from './icons';
import { ApprovalDiffPreview } from './ToolBlocks';
import { shortName } from './view-model';
import { isAnsweringKey, isRepeatClick, swallowHeldKey } from '../../../utils/repeat-click';

const ALLOW_KINDS = new Set<PermissionOption['kind']>(['allow_once', 'allow_session', 'allow_always']);
const REJECT_KINDS = new Set<PermissionOption['kind']>(['reject_once', 'reject_always', 'cancel_turn']);

/** Enter picks the first one-time allow (or any allow); Esc the first one-time reject (or any reject). */
export function defaultOptions(options: PermissionOption[]): { primary?: PermissionOption; reject?: PermissionOption } {
  const primary = options.find((o) => o.kind === 'allow_once') ?? options.find((o) => ALLOW_KINDS.has(o.kind));
  const reject = options.find((o) => o.kind === 'reject_once') ?? options.find((o) => REJECT_KINDS.has(o.kind));
  return { primary, reject };
}

/** Keys typed into a text field or a focused control's own Enter/Space stay with that element. */
function ownsKey(e: KeyboardEvent<HTMLElement>): boolean {
  const t = e.target as HTMLElement;
  if (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA') return true;
  return t !== e.currentTarget && t.tagName === 'BUTTON' && (e.key === 'Enter' || e.key === ' ');
}

/** 1-9 as an option index, or -1. */
function digitIndex(key: string, count: number): number {
  const n = Number(key);
  return Number.isInteger(n) && n >= 1 && n <= count ? n - 1 : -1;
}

export { editedPlanInput } from '../../../../shared/chat/permission-input';

function Key({ children }: { children: string }) {
  return <span className="ml-auto text-[11px] leading-none opacity-70 border border-current rounded px-1 py-0.5">{children}</span>;
}

interface PermissionCardProps {
  request: PendingPermission;
  /** Set when the request approves a plan document. */
  plan?: PlanDocumentItem;
  queueSize: number;
  agentName: string;
  /** What the driver can carry with an answer; absent means option ids only. */
  extras?: ChatCapabilities['permissionExtras'];
  /** Resolves false when the answer didn't go through; the card unlocks so the user can retry. */
  onRespond: (requestId: string, optionId: string, extras?: PermissionResponseExtras) => Promise<boolean>;
  /** An answer is already in flight, possibly from another view of this agent. */
  busy?: boolean;
  /** Required request details are still loading or unavailable; rejecting remains available. */
  allowDisabled?: boolean;
  /** Linked file changes, shown beside text unless the request supplies its own diff. */
  diffs?: DiffContent[];
  /** The command the request would run (commandForRequest), shown beside request text. */
  command?: string;
  compact?: boolean;
  autoFocus?: boolean;
}

type DiffContent = Extract<ToolCallContent, { type: 'diff' }>;

export function PermissionCard({ request, plan, queueSize, agentName, extras, onRespond, busy, allowDisabled = false, diffs, command, compact, autoFocus = true }: PermissionCardProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [answeredHere, setAnswered] = useState(false);
  const answered = answeredHere || !!busy;
  const blockedAllow = allowDisabled || !!request.contentUnavailable;
  const [feedback, setFeedback] = useState('');
  const [editing, setEditing] = useState(false);
  const [planText, setPlanText] = useState(plan?.markdown ?? '');
  const { primary, reject } = useMemo(() => defaultOptions(request.options), [request.options]);
  const canFeedback = !!extras?.denyMessage && !!reject;
  const canEditPlan = !!extras?.updatedInput && !!plan;
  const planEdited = canEditPlan && planText.trim() !== '' && planText !== plan!.markdown;
  // A cleared editor can't be approved: it would silently approve the original plan.
  const planEmpty = canEditPlan && editing && planText.trim() === '';
  // With unsent text in the card, shortcuts on the card would throw it away, so they pause.
  const dirty = (canFeedback && feedback.trim() !== '') || planEdited;
  const editor = useRef<HTMLTextAreaElement>(null);
  const hasContent = !!request.content?.length;
  // Text can accompany a command or file change; keep those proposals visible too.
  const previewDiffs = useMemo<DiffContent[]>(() => {
    const own = request.content?.filter((c): c is DiffContent => c.type === 'diff') ?? [];
    return own.length ? own : plan ? [] : diffs ?? [];
  }, [request.content, plan, diffs]);
  const previewTexts = useMemo(() => [...new Set([
    ...(request.content?.flatMap((c) => c.type === 'text' ? [c.text] : c.type === 'terminal' && c.command ? [c.command] : []) ?? []),
    ...(command !== undefined ? [command] : []),
  ])], [request.content, command]);
  // Claude often sends the same sentence as title and description: say it once.
  const description = request.description && request.description.trim() !== request.title.trim() ? request.description : undefined;

  useEffect(() => {
    if (editing) editor.current?.focus();
  }, [editing]);

  useEffect(() => {
    setAnswered(false);
    if (autoFocus) ref.current?.focus({ preventScroll: true });
  }, [request.requestId, autoFocus]);

  /** Extras for this option: the feedback with a rejection, the edited plan with an approval. */
  const extrasFor = (opt: PermissionOption): PermissionResponseExtras | undefined => {
    if (canFeedback && REJECT_KINDS.has(opt.kind) && feedback.trim()) return { message: feedback.trim() };
    if (planEdited && ALLOW_KINDS.has(opt.kind)) return { updatedInput: editedPlanInput(request.rawInput, planText) };
    return undefined;
  };

  const choose = (opt: PermissionOption | undefined) => {
    if (!opt || ('truncated' in request && ALLOW_KINDS.has(opt.kind)) || answered) return;
    if ((planEmpty || blockedAllow) && ALLOW_KINDS.has(opt.kind)) return;
    setAnswered(true);
    const sent = extrasFor(opt);
    void (sent ? onRespond(request.requestId, opt.optionId, sent) : onRespond(request.requestId, opt.optionId)).then((ok) => {
      if (!ok) {
        setAnswered(false);
        ref.current?.focus();
      }
    });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (ownsKey(e) || dirty) return;
    // A held key repeats: it answers once, and never the request that takes this card's place.
    if (e.repeat && isAnsweringKey(e.key)) { e.preventDefault(); return; }
    if (e.key === 'Enter') { e.preventDefault(); choose(primary); return; }
    if (e.key === 'Escape') { e.preventDefault(); choose(reject); return; }
    const i = digitIndex(e.key, request.options.length);
    if (i >= 0) {
      e.preventDefault();
      choose(request.options[i]);
    }
  };

  const Ico = plan ? PlanIcon : ShieldIcon;
  const heading = (
    <div className="flex items-center gap-2.5 font-semibold text-[13.5px] text-ctp-text min-w-0">
      <Ico className={plan ? 'text-ctp-accent' : 'text-ctp-warning'} />
      <span className="break-words min-w-0">{request.title}</span>
      {queueSize > 1 && <span className="ml-auto text-[11.5px] font-normal text-ctp-overlay1 whitespace-nowrap">1 of {queueSize}</span>}
    </div>
  );
  // Paths read best in monospace; the prose reasons Claude and Codex send don't. A request with a preview lists paths.
  const details = description && <div className={`text-[12.5px] text-ctp-subtext0 pl-6 break-words ${hasContent ? 'font-mono' : ''}`} data-testid="chat-permission-description">{description}</div>;
  const preview = ((!compact && previewDiffs.length > 0) || previewTexts.length > 0) && (
    <div className="pl-6 flex flex-col gap-1.5" data-testid="chat-permission-preview">
      {!compact && <ApprovalDiffPreview diffs={previewDiffs} />}
      {previewTexts.map((text, i) => (
        <pre key={i} className={`${compact ? 'max-h-16' : 'max-h-40'} overflow-auto rounded-md bg-ctp-crust px-2.5 py-2 font-mono text-[11.5px] text-ctp-subtext1 whitespace-pre-wrap break-words`} data-testid="chat-permission-text">{text}</pre>
      ))}
    </div>
  );
  // `full` is for the pinned card's extra options: what an always-allow grants must be readable, so its label and scope wrap.
  const optionButton = (opt: PermissionOption, i: number, full = false) => {
    const isPrimary = opt === primary;
    return (
      <button
        key={opt.optionId}
        type="button"
        disabled={answered || ((planEmpty || blockedAllow || 'truncated' in request) && ALLOW_KINDS.has(opt.kind))}
        onClick={(e) => { if (!isRepeatClick(e)) choose(opt); }}
        onKeyDown={swallowHeldKey}
        className={`flex items-center gap-2.5 ${full ? 'min-h-[30px] py-1' : 'h-[30px]'} px-2 rounded-md text-[12.5px] text-left disabled:opacity-50 min-w-0 ${isPrimary ? 'bg-surface-0 text-ctp-text ring-1 ring-surface-1' : 'text-ctp-subtext1 hover:bg-surface-0/60'}`}
        data-option-kind={opt.kind}
      >
        <span className="w-[18px] h-[18px] rounded bg-ctp-crust grid place-items-center text-[11px] text-ctp-overlay1 flex-shrink-0">{i + 1}</span>
        <span className={full ? 'break-words' : 'truncate'}>{opt.label}</span>
        {opt.scope && <span className={`font-mono text-[11px] text-ctp-overlay1 ${full ? 'break-all' : 'truncate'}`}>{opt.scope}</span>}
        {!dirty && isPrimary && <Key>⏎</Key>}
        {!dirty && opt === reject && <Key>Esc</Key>}
      </button>
    );
  };
  const optionButtons = (
    <div className={compact ? "flex flex-wrap gap-1" : "flex flex-col gap-0.5 pl-5"}>
      {request.options.map((opt, i) => optionButton(opt, i))}
    </div>
  );
  // The pinned card's two defaults share a row of their own at the bottom; anything else the provider offers is above it.
  const indexOf = (opt: PermissionOption) => request.options.indexOf(opt);
  const bottomOptions = [primary, reject].filter((o): o is PermissionOption => !!o);
  const extraOptions = request.options.filter((o) => !bottomOptions.includes(o));
  const planNotes = canEditPlan && (planEdited || planEmpty) && (
    <>
      {planEdited && <span>Approving sends your edited plan.</span>}
      {planEmpty && (
        <>
          <span className="text-ctp-warning" role="status">The plan is empty, so it can't be approved.</span>
          <button type="button" onClick={() => setPlanText(plan!.markdown)} className="h-6 px-2 rounded-md bg-surface-0 text-ctp-subtext1">
            Restore original
          </button>
        </>
      )}
    </>
  );
  const planEditor = canEditPlan && (
    <div className="pl-5 flex flex-col gap-1.5">
      {editing ? (
        <textarea
          ref={editor}
          value={planText}
          disabled={answered}
          onChange={(e) => setPlanText(e.target.value)}
          rows={Math.min(14, Math.max(4, planText.split('\n').length + 1))}
          aria-label="Edit the plan"
          className="w-full resize-y rounded-md border border-surface-1 bg-ctp-crust px-2.5 py-2 font-mono text-xs text-ctp-text focus-ring-dim"
        />
      ) : null}
      <div className="flex items-center gap-2 text-xs text-ctp-overlay1">
        <button
          type="button"
          disabled={answered}
          onClick={() => setEditing((v) => !v)}
          aria-expanded={editing}
          className="h-6 px-2 rounded-md bg-surface-0 text-ctp-subtext1 disabled:opacity-50"
        >
          {editing ? 'Hide plan editor' : 'Edit plan'}
        </button>
        {!compact && planNotes}
      </div>
    </div>
  );
  const feedbackInput = canFeedback && (
    <input
      type="text"
      value={feedback}
      disabled={answered}
      onChange={(e) => setFeedback(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && feedback.trim()) { e.preventDefault(); choose(reject); }
      }}
      placeholder={plan ? `${reject!.label}, and tell ${agentName} what to change…` : `${reject!.label}, and tell ${agentName} what to do instead…`}
      aria-label={`${reject!.label} with a message`}
      className="ml-5 min-w-0 h-[30px] rounded-md border border-dashed border-surface-1 bg-transparent px-2.5 text-[12.5px] text-ctp-text placeholder:text-ctp-overlay0 focus:border-solid focus-ring-dim disabled:opacity-50"
      data-testid="chat-permission-feedback"
    />
  );
  const pausedNote = dirty && (
    <div className="pl-5 text-[11.5px] text-ctp-overlay1" data-testid="chat-permission-shortcuts-paused">
      Keyboard shortcuts are paused while you have unsent text. Choose an option to answer.
    </div>
  );
  const rootProps = {
    ref,
    tabIndex: 0,
    onKeyDown,
    role: 'group',
    'aria-label': 'Permission request',
    'data-testid': 'chat-permission',
    'data-request-id': request.requestId,
  } as const;
  const rootClass = 'rounded-xl border border-surface-1 bg-ctp-mantle px-3.5 py-3 flex flex-col gap-2 focus:outline-none focus-visible:ring-1 focus-visible:ring-ctp-accent/60';

  if (!compact) {
    return (
      <div {...rootProps} className={rootClass}>
        {heading}
        {details}
        {request.contentUnavailable && <p className="text-xs text-ctp-subtext0" role="status">Part of this request can’t be shown. You can deny it here.</p>}
        {preview}
        {optionButtons}
        {planEditor}
        {feedbackInput}
        {pausedNote}
      </div>
    );
  }
  // The pinned card (#3606): the request scrolls above its answers, which sit at the bottom of the card and so
  // stay in one place, above the composer, whatever the request's length or the width of the pane. The footer is a
  // constant height: the message field (when the provider takes one) and the Allow and Decline row, plus notes while
  // there are any. Every other option the provider offers is in full at the end of the body, directly above the
  // footer, so what an "always allow" grants is always readable by scrolling, and it never moves Allow.
  const notes = planNotes && <div className="pl-5 flex flex-wrap items-center gap-2 text-xs text-ctp-overlay1" data-testid="chat-permission-notes">{planNotes}</div>;
  return (
    <div {...rootProps} className={`${rootClass.replace('gap-2', 'gap-1.5')} min-h-0`}>
      <div className="min-h-[48px] max-h-[calc(min(40vh,320px)-6rem)] flex flex-col gap-2 overflow-y-auto" data-testid="chat-permission-body">
        {heading}
        {details}
        {request.contentUnavailable && <p className="text-xs text-ctp-subtext0" role="status">Part of this request can’t be shown. You can deny it here.</p>}
        {preview}
        {planEditor}
        {extraOptions.length > 0 && (
          <div className="flex flex-wrap gap-1" data-testid="chat-permission-extra-options">
            {extraOptions.map((opt) => optionButton(opt, indexOf(opt), true))}
          </div>
        )}
      </div>
      <div className="flex-shrink-0 flex flex-col gap-1.5" data-testid="chat-permission-actions">
        {notes}
        {pausedNote}
        {feedbackInput}
        <div className="flex flex-wrap gap-1" data-testid="chat-permission-primary-actions">
          {bottomOptions.map((opt) => optionButton(opt, indexOf(opt)))}
        </div>
      </div>
    </div>
  );
}

export interface QuestionDraft {
  answers: ChatQuestionAnswers;
  free: Record<string, string>;
  current: number;
  expanded: ReadonlySet<string>;
}
export const createQuestionDraft = (): QuestionDraft => ({ answers: {}, free: {}, current: 0, expanded: new Set() });

interface QuestionCardProps {
  draft?: QuestionDraft;
  onDraftChange?: Dispatch<SetStateAction<QuestionDraft>>;
  request: PendingQuestion;
  /** Resolves false when the answer didn't go through; the card unlocks so the user can retry. */
  onAnswer: (requestId: string, answers: ChatQuestionAnswers) => Promise<boolean>;
  /** An answer is already in flight, possibly from another view of this agent. */
  busy?: boolean;
  autoFocus?: boolean;
}

function isSimpleChoice(q: ChatQuestion): boolean {
  return !q.multiSelect && !q.allowFreeText && (q.options?.length ?? 0) > 0;
}

/** Descriptions longer than this start clamped to two lines, with a toggle. */
const LONG_DESCRIPTION = 120;

/** What a question is answered with, as the user would read it; null when unanswered. */
function answerSummary(q: ChatQuestion, answer: string | string[] | undefined, freeText: string | undefined): string | null {
  const label = (id: string) => q.options?.find((o) => o.id === id)?.label ?? id;
  if (Array.isArray(answer) && answer.length > 0) return answer.map(label).join(', ');
  if (typeof answer === 'string') return label(answer);
  return freeText?.trim() || null;
}

export function QuestionCard({ request, onAnswer, busy, autoFocus = true, draft, onDraftChange }: QuestionCardProps) {
  const [localDraft, setLocalDraft] = useState(createQuestionDraft);
  const { answers, free, current, expanded } = draft ?? localDraft;
  const setDraft = onDraftChange ?? setLocalDraft;
  const setAnswers = (value: SetStateAction<ChatQuestionAnswers>) => setDraft(prev => ({ ...prev, answers: typeof value === 'function' ? value(prev.answers) : value }));
  const setFree = (value: SetStateAction<Record<string, string>>) => setDraft(prev => ({ ...prev, free: typeof value === 'function' ? value(prev.free) : value }));
  const setCurrent = (value: SetStateAction<number>) => setDraft(prev => ({ ...prev, current: typeof value === 'function' ? value(prev.current) : value }));
  const setExpanded = (value: SetStateAction<ReadonlySet<string>>) => setDraft(prev => ({ ...prev, expanded: typeof value === 'function' ? value(prev.expanded) : value }));
  const [sentHere, setSent] = useState(false);
  // With several questions only one is open at a time, so a long request can't outgrow the pane.
  const sent = sentHere || !!busy;
  const ref = useRef<HTMLDivElement>(null);
  const openRef = useRef<HTMLDivElement>(null);
  const count = request.questions.length;
  const stepped = count > 1;
  const single = count === 1 && isSimpleChoice(request.questions[0]);
  const active = request.questions[Math.min(current, count - 1)];

  useEffect(() => {
    // Focus the card so number keys work at once; free text is a Tab away. No scroll: the dock owns that.
    if (autoFocus) ref.current?.focus({ preventScroll: true });
  }, [request.requestId, autoFocus]);

  const stepsTaken = useRef(false);
  useEffect(() => {
    if (!stepsTaken.current) { stepsTaken.current = true; return; }
    // The clicked option or row unmounts as the open question changes: keep keys on the card.
    if (ref.current && !ref.current.contains(document.activeElement)) ref.current.focus({ preventScroll: true });
    openRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [current]);

  const submit = (override?: ChatQuestionAnswers) => {
    if (sent) return;
    const merged: ChatQuestionAnswers = { ...answers, ...override };
    for (const q of request.questions) {
      const text = free[q.id]?.trim();
      if (text && merged[q.id] === undefined) merged[q.id] = text;
    }
    setSent(true);
    void onAnswer(request.requestId, merged).then((ok) => { if (!ok) setSent(false); });
  };

  const answered = (q: ChatQuestion, from: ChatQuestionAnswers) => {
    const a = from[q.id];
    return (Array.isArray(a) ? a.length > 0 : a !== undefined) || !!free[q.id]?.trim();
  };
  const complete = request.questions.every((q) => answered(q, answers));

  const toggle = (q: ChatQuestion, optionId: string) => {
    if (single) { submit({ [q.id]: optionId }); return; }
    if (q.multiSelect) {
      setAnswers((prev) => {
        const cur = Array.isArray(prev[q.id]) ? (prev[q.id] as string[]) : [];
        const next = cur.includes(optionId) ? cur.filter((x) => x !== optionId) : [...cur, optionId];
        return { ...prev, [q.id]: next };
      });
      return;
    }
    const next = { ...answers, [q.id]: optionId };
    setAnswers(next);
    // A single choice settles its question: move on to the next unanswered one.
    const at = request.questions.indexOf(q);
    const later = request.questions.findIndex((x, i) => i > at && !answered(x, next));
    setCurrent(later >= 0 ? later : Math.min(at + 1, count - 1));
  };

  const toggleDescription = (key: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };

  // 1-9 pick an option of the open question; Enter sends once every question is answered.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (sent || ownsKey(e)) return;
    if (e.repeat && isAnsweringKey(e.key)) { e.preventDefault(); return; }
    if (e.key === 'Enter' && !single) {
      if (complete) { e.preventDefault(); submit(); }
      return;
    }
    const i = active?.options ? digitIndex(e.key, active.options.length) : -1;
    if (i >= 0) {
      e.preventDefault();
      toggle(active, active.options![i].id);
    }
  };

  const renderQuestion = (q: ChatQuestion) => {
    const picked = answers[q.id];
    return (
      <div key={q.id} className="flex flex-col gap-2" data-testid="chat-question-current">
        <div className="flex items-center gap-2.5 font-semibold text-[13.5px] text-ctp-text">
          <QuestionIcon className="text-ctp-accent" />
          <span className="break-words min-w-0">{q.header ? `${q.header}: ` : ''}{q.prompt}</span>
        </div>
        {q.options && q.options.length > 0 && (
          <div className="flex flex-col gap-0.5 pl-5">
            {q.options.map((o, i) => {
              const on = Array.isArray(picked) ? picked.includes(o.id) : picked === o.id;
              const key = `${q.id}\u0000${o.id}`;
              const long = (o.description?.length ?? 0) > LONG_DESCRIPTION;
              const open = expanded.has(key);
              return (
                <div key={o.id} className="flex flex-col">
                  <button
                    type="button"
                    disabled={sent}
                    onClick={(e) => { if (!isRepeatClick(e)) toggle(q, o.id); }}
                    onKeyDown={swallowHeldKey}
                    aria-pressed={on}
                    className={`flex items-center gap-2.5 min-h-[30px] px-2 rounded-md text-[12.5px] text-left disabled:opacity-50 ${on ? 'bg-surface-0 text-ctp-text ring-1 ring-surface-1' : 'text-ctp-subtext1 hover:bg-surface-0/60'}`}
                  >
                    <span className="w-[18px] h-[18px] rounded bg-ctp-crust grid place-items-center text-[11px] text-ctp-overlay1 flex-shrink-0">{i + 1}</span>
                    <span className="flex flex-col min-w-0">
                      <span className="break-words">{o.label}</span>
                      {o.description && (
                        <span className={`text-[11.5px] text-ctp-overlay1 break-words ${long && !open ? 'line-clamp-2' : ''}`} data-testid="chat-question-description">
                          {o.description}
                        </span>
                      )}
                    </span>
                  </button>
                  {long && (
                    <button
                      type="button"
                      onClick={() => toggleDescription(key)}
                      aria-expanded={open}
                      className="self-start ml-[36px] text-[11.5px] text-ctp-overlay1 hover:text-ctp-text"
                    >
                      {open ? 'Show less' : 'Show more'}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {q.allowFreeText && (
          <input
            type="text"
            disabled={sent}
            value={free[q.id] ?? ''}
            onChange={(e) => setFree((f) => ({ ...f, [q.id]: e.target.value }))}
            onKeyDown={(e) => { if (e.key === 'Enter' && complete) { e.preventDefault(); submit(); } }}
            placeholder={q.options?.length ? 'Or type an answer…' : 'Type an answer…'}
            aria-label={`Answer: ${shortName(q.prompt)}`}
            className="ml-5 min-w-0 h-[30px] rounded-md border border-surface-1 bg-transparent px-2.5 text-[12.5px] text-ctp-text placeholder:text-ctp-overlay0 focus-ring-dim"
          />
        )}
      </div>
    );
  };

  return (
    <div
      ref={ref}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className="min-w-0 min-h-0 flex flex-col rounded-xl border border-surface-1 bg-ctp-mantle focus:outline-none"
      data-testid="chat-question"
      role="group"
      aria-label="Question"
    >
      {/* The questions scroll; the send row below them stays in view. */}
      <div className={`min-h-0 overflow-y-auto flex flex-col gap-3 px-3.5 pt-3 ${single ? 'pb-3' : 'pb-1'}`} data-testid="chat-question-body">
        {request.routedTo && (
          <p className="text-xs text-ctp-subtext0" data-testid="chat-question-routed">
            Sent to {request.routedTo.name} to answer. You can answer here instead.
          </p>
        )}
        {stepped ? (
          <div className="flex flex-col gap-1">
            {request.questions.map((q, i) => {
              if (q === active) return <div key={q.id} ref={openRef} className="py-1.5">{renderQuestion(q)}</div>;
              const summary = answerSummary(q, answers[q.id], free[q.id]);
              return (
                <button
                  key={q.id}
                  type="button"
                  onClick={() => setCurrent(i)}
                  className="flex items-center gap-2.5 min-h-[28px] px-2 -mx-2 rounded-md text-[12.5px] text-left text-ctp-subtext1 hover:bg-surface-0/60"
                  data-testid="chat-question-collapsed"
                >
                  <span className="w-[18px] text-center text-[11px] text-ctp-overlay1 flex-shrink-0">{i + 1}</span>
                  <span className="flex-1 min-w-0 truncate">{q.header ? `${q.header}: ` : ''}{q.prompt}</span>
                  <span className={`max-w-[40%] truncate flex-shrink-0 ${summary ? 'text-ctp-text' : 'text-ctp-overlay0'}`}>{summary ?? 'Not answered'}</span>
                </button>
              );
            })}
          </div>
        ) : (
          active && renderQuestion(active)
        )}
      </div>
      {!single && (
        <div className="flex-shrink-0 flex items-center gap-1.5 px-3.5 pt-2 pb-3">
          {stepped && (
            <>
              <button
                type="button"
                disabled={current === 0}
                onClick={() => setCurrent((i) => Math.max(i - 1, 0))}
                className="h-7 px-2 rounded-md text-xs text-ctp-subtext0 hover:text-ctp-text hover:bg-surface-0/60 disabled:opacity-40 disabled:hover:bg-transparent"
              >
                Previous
              </button>
              <span className="text-xs text-ctp-overlay1 tabular-nums" data-testid="chat-question-step">{current + 1} of {count}</span>
              <button
                type="button"
                disabled={current >= count - 1}
                onClick={() => setCurrent((i) => Math.min(i + 1, count - 1))}
                className="h-7 px-2 rounded-md text-xs text-ctp-subtext0 hover:text-ctp-text hover:bg-surface-0/60 disabled:opacity-40 disabled:hover:bg-transparent"
              >
                Next
              </button>
            </>
          )}
          <button
            type="button"
            disabled={!complete || sent}
            onClick={(e) => { if (!isRepeatClick(e)) submit(); }}
            onKeyDown={swallowHeldKey}
            className="ml-auto h-7 px-3 rounded-md bg-ctp-accent text-ctp-on-accent text-xs font-medium disabled:opacity-40"
          >
            Send answer
          </button>
        </div>
      )}
    </div>
  );
}
