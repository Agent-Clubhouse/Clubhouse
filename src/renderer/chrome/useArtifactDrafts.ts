import { useSyncExternalStore } from 'react';
import { ipcErrorMessage } from '../utils/ipc-error';
import type { AgentArtifactAnchor, AgentArtifactApi, AgentArtifactDraft, AgentArtifactDraftBody } from '../../shared/agent-artifact-types';

/** `unclear`: a first save lost its answer and more than a guess would be needed to find it. */
export type ArtifactDraftState = 'unsaved' | 'saving' | 'saved' | 'failed' | 'conflict' | 'gone' | 'unclear';

export interface ArtifactDraftItem {
  /** Stable for the life of the editor, so a first save does not remount it. */
  key: string;
  id?: string;
  revision?: string;
  version: number;
  anchor: AgentArtifactAnchor;
  threadId?: string;
  body: AgentArtifactDraftBody;
  updatedAt: number;
  state: ArtifactDraftState;
  /** An earlier send may have arrived. */
  uncertain: boolean;
  /** Sent, with the agent's confirmation still to come. The host takes no edits until then. */
  awaiting?: boolean;
  /** The last send reached nobody new. */
  notSent?: boolean;
  /** Some recipients confirmed these very words. Sending again leaves them out. */
  partly?: boolean;
  /** Someone has, or may have, an earlier version, and these words are not known to have gone out since. */
  edited?: boolean;
  /** Who certainly didn't get what may have reached others. */
  missed?: readonly string[];
  /** The comment a new-comment draft was sent as. */
  sentAs?: string;
  removeFailed: boolean;
  saveHint?: string;
  /** Changes when the body is replaced from outside the editor. */
  epoch: number;
  /** Typed after the reviewed text was sent. Kept in memory to copy; never saved or sent by itself. */
  afterSend?: boolean;
}

/** What one review showed, detached from the draft that stays editable. */
export interface ReviewedArtifactDraft {
  id: string;
  revision: string;
  body: AgentArtifactDraftBody;
}

/** Typing is written once it pauses this long, not on every key. */
export const DRAFT_WRITE_PAUSE_MS = 250;
/** Typing that never pauses is still written this long after the first unwritten edit. */
export const DRAFT_WRITE_MAX_WAIT_MS = 2000;

/** Where an edit was made. The token or thread is only used to create the draft. */
export interface ArtifactDraftContext {
  view: string;
  version: number;
  anchor: AgentArtifactAnchor;
  threadId?: string;
  observationToken?: string;
}

interface Entry extends ArtifactDraftItem {
  view?: string;
  token?: string;
  savedBody?: string;
  theirs?: AgentArtifactDraft;
  /** A first save that failed, which may still have reached the host. */
  attempt?: Attempt;
  running?: Promise<void>;
  /** Set while the latest edit waits for typing to pause. */
  timer?: ReturnType<typeof setTimeout>;
  /** When the edits still waiting began, which bounds how long pauses can be put off. */
  burstSince?: number;
  removing?: boolean;
  touched: number;
}

/** Never show a path or host error, even when a save fails with a native exception. */
function draftFailureHint(error: unknown): string {
  switch (ipcErrorMessage(error)) {
    case 'agent-artifact:comment-budget': return 'The draft limit was reached. Shorten your note or finish another draft.';
    case 'agent-artifact:disk-budget': return 'Artifact storage is full. Free some space and retry.';
    case 'agent-artifact:private-storage': return 'Clubhouse can’t access draft storage. Check folder access and retry.';
    case 'agent-artifact:stale': return 'The artifact changed. Check Drafts before choosing the spot again.';
    case 'agent-artifact:comment': return 'Check the text and pick any mentions again.';
    default: return 'Clubhouse couldn’t verify the save. Retry before reviewing.';
  }
}

interface Attempt { written: string; known: ReadonlySet<string | undefined>; anchor: AgentArtifactAnchor; since: number }

const bodyOf = ({ text, picks, assignToDispatcher }: AgentArtifactDraftBody): AgentArtifactDraftBody =>
  ({ text, picks: picks.map(({ agentId, name, start }) => ({ agentId, name, start })), assignToDispatcher });
/** What the host says about the last send. */
const sendState = (row: AgentArtifactDraft) => ({ uncertain: !!row.deliveryUncertain, awaiting: !!row.awaiting, notSent: !!row.notSent,
  partly: !!row.partly, edited: !!row.edited, missed: row.sent?.missed, sentAs: row.threadId ? undefined : row.sent?.threadId });
/** Whether anything is known, or in doubt, about an earlier send. */
export const wasSent = ({ awaiting, uncertain, notSent, partly, edited }: Partial<Pick<ArtifactDraftItem, 'awaiting' | 'uncertain' | 'notSent' | 'partly' | 'edited'>>) =>
  !!(awaiting || uncertain || notSent || partly || edited);
const serialize = (body: AgentArtifactDraftBody) => JSON.stringify(bodyOf(body));

/** Take this before a preview. Null for a draft that was never saved. */
export function reviewedDraft({ id, revision, body }: ArtifactDraftItem): ReviewedArtifactDraft | null {
  return id && revision ? { id, revision, body: bodyOf(body) } : null;
}

/** New comments whose send is not settled, by the pin they were sent as. */
export function unsettledPins(drafts: readonly ArtifactDraftItem[]): ReadonlyMap<string, string> {
  return new Map(drafts.flatMap(item => item.sentAs && wasSent(item) ? [[item.sentAs, draftStatusLabel(item)] as const] : []));
}

export function draftStatusLabel({ state, uncertain, awaiting, notSent, partly, edited, missed, afterSend }: Pick<ArtifactDraftItem, 'state' | 'uncertain' | 'awaiting' | 'notSent' | 'partly' | 'edited' | 'missed' | 'afterSend'>): string {
  if (state === 'conflict') return 'Changed elsewhere';
  if (state === 'gone') return afterSend ? 'Not saved' : 'Removed elsewhere';
  if (state === 'failed') return 'Not saved';
  if (state === 'unclear') return 'Not confirmed, check Drafts';
  if (awaiting) return 'Waiting for confirmation';
  if (uncertain && !edited) return missed?.length ? 'Not sent to everyone' : 'Not confirmed';
  if (partly) return 'Not sent to everyone';
  if (notSent) return 'Not sent';
  if (uncertain || edited) return 'Edited, not sent';
  return state === 'saving' ? 'Saving' : 'Unsent';
}

/**
 * Unsent comments of one artifact. It outlives the panel, so text whose save
 * failed is kept in memory. Saved text lives only in the host: nothing here goes
 * to browser storage or logs. It never previews or sends. Once the host's data
 * is cleared, the store is retired: it forgets its text and does nothing more.
 */
export class ArtifactDraftStore {
  private entries = new Map<string, Entry>();
  private listeners = new Set<() => void>();
  private items: ArtifactDraftItem[] = [];
  /** Revisions removed or sent here, so a list read earlier cannot bring them back. */
  private dropped = new Set<string>();
  private clock = 0;
  /** Open editors by draft key. */
  private held = new Map<string, number>();
  private cleared = false;
  /** The view that last read the drafts. A send can outlive the view it started from. */
  private reader?: string;
  private sendCounts = new Map<string, number>();

  constructor(private readonly api: AgentArtifactApi, readonly scope?: string) {}

  get retired() { return this.cleared; }

  /** Forget everything. Answers still on their way change nothing that is shown. */
  retire() {
    this.cleared = true;
    for (const entry of this.entries.values()) this.cancel(entry);
    this.entries.clear();
    this.emit();
  }

  /** Marks a draft as open in an editor until the returned function is called. */
  hold(key: string): () => void {
    this.held.set(key, (this.held.get(key) ?? 0) + 1);
    return () => {
      const left = (this.held.get(key) ?? 1) - 1;
      if (left) { this.held.set(key, left); return; }
      this.held.delete(key);
      const entry = this.entries.get(key);
      if (!entry) return;
      // Removed elsewhere and nothing typed since: there is nothing left to keep.
      if (entry.state === 'gone' && serialize(entry.body) === entry.savedBody) this.discard(key);
      // Closing the editor does not wait for the pause.
      else if (entry.timer) void this.writeNow(entry);
    };
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  snapshot = () => this.items;

  get(key: string): ArtifactDraftItem | undefined {
    return this.entries.get(key);
  }

  private emit() {
    this.items = [...this.entries.values()].filter(entry => entry.id || entry.body.text.trim())
      .sort((a, b) => b.updatedAt - a.updatedAt).map(entry => ({ ...entry }));
    for (const listener of this.listeners) listener();
  }

  private find(id: string) {
    return [...this.entries.values()].find(entry => entry.id === id);
  }

  private accept(entry: Entry, draft: AgentArtifactDraft, savedBody: string) {
    // A list read can add the new draft before its first save answers. A copy typed in since is kept.
    for (const other of this.entries.values()) {
      if (other === entry || other.id !== draft.id || serialize(other.body) !== other.savedBody) continue;
      this.cancel(other);
      this.entries.delete(other.key);
    }
    Object.assign(entry, { id: draft.id, revision: draft.revision, anchor: draft.anchor, updatedAt: draft.updatedAt,
      ...sendState(draft), saveHint: undefined, savedBody, theirs: undefined, attempt: undefined, state: 'saved', touched: ++this.clock });
  }

  private replaceBody(entry: Entry, draft: AgentArtifactDraft) {
    if (serialize(entry.body) !== serialize(draft)) { entry.body = bodyOf(draft); entry.epoch++; }
    this.accept(entry, draft, serialize(draft));
  }

  /** False when the host could not be read. Never replaces text that is not saved yet. */
  async load(view: string): Promise<boolean> {
    const since = this.clock;
    let rows: AgentArtifactDraft[];
    try { rows = await this.api.drafts(view); }
    catch {
      // telemetry-exempt: draft content never reaches logs. Callers show the failure.
      return this.cleared;
    }
    if (this.cleared) return true;
    this.reader = view;
    const seen = new Set<string>();
    for (const row of rows) {
      seen.add(row.id);
      if (this.dropped.has(`${row.id}:${row.revision}`)) continue;
      const entry = this.find(row.id);
      if (!entry) {
        const key = `draft:${row.id}`;
        this.entries.set(key, { key, id: row.id, revision: row.revision, version: row.version, anchor: row.anchor, threadId: row.threadId,
          body: bodyOf(row), savedBody: serialize(row), updatedAt: row.updatedAt, state: 'saved', ...sendState(row),
          removeFailed: false, epoch: 0, touched: since });
        continue;
      }
      if (entry.running || entry.touched > since) continue;
      // The host still has it, so it was not removed by the send after all.
      entry.afterSend = undefined;
      const clean = serialize(entry.body) === entry.savedBody;
      if (entry.revision === row.revision) {
        Object.assign(entry, sendState(row));
        if (entry.state === 'gone' || entry.state === 'conflict') { entry.theirs = undefined; entry.state = clean ? 'saved' : 'failed'; }
      } else if (clean || serialize(entry.body) === serialize(row)) this.replaceBody(entry, row);
      else { entry.theirs = row; entry.state = 'conflict'; Object.assign(entry, sendState(row)); }
    }
    for (const entry of this.entries.values()) {
      if (!entry.id || seen.has(entry.id) || entry.running || entry.touched > since) continue;
      // Confirmed since the last read: the open editor starts again empty.
      if ((entry.awaiting || entry.uncertain) && serialize(entry.body) === entry.savedBody) {
        this.cancel(entry);
        this.sendCounts.set(entry.key, this.sends(entry.key) + 1);
        this.entries.delete(entry.key);
        continue;
      }
      // An open editor keeps its text, and another keystroke must not recreate the draft.
      if (!this.held.has(entry.key) && serialize(entry.body) === entry.savedBody) {
        this.cancel(entry);
        this.entries.delete(entry.key);
      } else entry.state = 'gone';
    }
    this.emit();
    return true;
  }

  /** Reads again after a send, through the newest view if the given one has been left. */
  reload(view: string): Promise<boolean> {
    return this.load(this.reader ?? view);
  }

  /** How many sends emptied this key, so an editor still showing sent text starts again. */
  sends(key: string): number {
    return this.sendCounts.get(key) ?? 0;
  }

  edit(key: string, body: AgentArtifactDraftBody, context: ArtifactDraftContext) {
    if (this.cleared) return;
    let entry = this.entries.get(key);
    const first = !entry;
    if (!entry) {
      if (!body.text.trim()) return;
      entry = { key, version: context.version, anchor: context.anchor, threadId: context.threadId, token: context.observationToken,
        body: bodyOf(body), updatedAt: Date.now(), state: 'unsaved', uncertain: false, removeFailed: false, epoch: 0, touched: 0 };
      this.entries.set(key, entry);
    }
    Object.assign(entry, { body: bodyOf(body), view: context.view, removeFailed: false, touched: ++this.clock });
    // The first words are written at once, while the chosen spot is still good.
    if (first) void this.pump(entry);
    else this.afterPause(entry);
    this.emit();
  }

  private cancel(entry: Entry) {
    clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.burstSince = undefined;
  }

  private afterPause(entry: Entry) {
    clearTimeout(entry.timer);
    const settled = entry.state === 'saved' || entry.state === 'saving';
    // Typed back to what is saved, with no write under way: there is nothing to write.
    if (settled && !entry.running && entry.id && serialize(entry.body) === entry.savedBody) {
      this.cancel(entry);
      entry.state = 'saved';
      return;
    }
    if (entry.state === 'saved') entry.state = 'saving';
    // Each edit restarts the pause, but never past the deadline of its burst.
    entry.burstSince ??= Date.now();
    const wait = Math.max(0, Math.min(DRAFT_WRITE_PAUSE_MS, entry.burstSince + DRAFT_WRITE_MAX_WAIT_MS - Date.now()));
    entry.timer = setTimeout(() => { entry.timer = undefined; void this.pump(entry); }, wait);
  }

  private writeNow(entry: Entry): Promise<void> {
    this.cancel(entry);
    return this.pump(entry);
  }

  /** One write at a time per draft. Edits made meanwhile are saved together by the next one. */
  private pump(entry: Entry): Promise<void> {
    if (entry.running) return entry.running;
    let done!: () => void;
    const running = entry.running = new Promise<void>(resolve => { done = resolve; });
    // Started at once, so a write that can go now reaches the host before a later request.
    void this.write(entry).finally(done);
    return running;
  }

  private async write(entry: Entry) {
    try {
      for (;;) {
        if (this.cleared || entry.removing || this.entries.get(entry.key) !== entry
          || entry.state === 'conflict' || entry.state === 'gone' || entry.state === 'unclear') { this.cancel(entry); return; }
        const body = entry.body, written = serialize(body);
        // An empty draft is never created, but an existing one can be emptied, so deleted words stay deleted.
        if (entry.id ? written === entry.savedBody : !body.text.trim()) {
          this.cancel(entry);
          entry.state = entry.id ? 'saved' : 'unsaved';
          return;
        }
        // Still being typed: the timer writes it, unless something needs it sooner.
        if (entry.timer) { if (entry.state === 'saved') entry.state = 'saving'; return; }
        // Never create again while an earlier attempt might have succeeded.
        if (!entry.id && entry.attempt) {
          if (!entry.view || !await this.recover(entry, entry.view)) { this.cancel(entry); entry.state = 'failed'; return; }
          if (this.cleared || entry.id) continue;
          if ((entry.state as ArtifactDraftState) === 'unclear') return;
        }
        const target = entry.id ? { id: entry.id, revision: entry.revision! }
          : entry.threadId ? { threadId: entry.threadId } : entry.token ? { observationToken: entry.token } : null;
        // This write takes everything typed so far, so a later edit starts a new burst.
        if (body === entry.body) this.cancel(entry);
        if (!entry.view || !target) { entry.state = 'failed'; return; }
        entry.state = 'saving';
        this.emit();
        const attempt: Attempt = { written, anchor: entry.anchor, since: Date.now(), known: new Set([...this.entries.values()].map(other => other.id)) };
        try { this.accept(entry, await this.api.saveDraft(entry.view, { ...body, ...target }), written); }
        catch (error) {
          // telemetry-exempt: the card uses fixed guidance and never logs the draft or the raw exception.
          entry.saveHint = draftFailureHint(error);
          if (entry.id) await this.diagnose(entry, entry.view, written);
          else { entry.attempt = attempt; entry.state = 'failed'; await this.recover(entry, entry.view); }
          if (entry.afterSend && (entry.state as ArtifactDraftState) === 'failed') entry.state = 'gone';
          // A failure is never retried by a timer. The next edit or Retry save does that.
          if ((entry.state as ArtifactDraftState) !== 'saved') { this.cancel(entry); return; }
        }
      }
    } finally {
      // Cleared in the same turn as the last check, so a later request starts a new write.
      entry.running = undefined;
      this.emit();
    }
  }

  /**
   * After a first save lost its answer: adopts the one new draft that is exactly
   * what was written. More than that is never guessed. False when the host could
   * not be read.
   */
  private async recover(entry: Entry, view: string): Promise<boolean> {
    const attempt = entry.attempt!;
    let rows: AgentArtifactDraft[];
    try { rows = await this.api.drafts(view); }
    catch {
      // telemetry-exempt: the draft already shows that it is not saved.
      return false;
    }
    const matches = rows.filter(row => !attempt.known.has(row.id) && row.updatedAt >= attempt.since && row.version === entry.version
      && serialize(row) === attempt.written && (entry.threadId ? row.threadId === entry.threadId
      : !row.threadId && row.anchor.selector === attempt.anchor.selector && row.anchor.textQuote === attempt.anchor.textQuote));
    const [row] = matches;
    if (!row) entry.attempt = undefined;
    else if (matches.length > 1 || row.deliveryUncertain || this.find(row.id)?.view) entry.state = 'unclear';
    else this.accept(entry, row, attempt.written);
    return true;
  }

  /** Tells apart a plain failure from a draft that changed or disappeared under this editor. */
  private async diagnose(entry: Entry, view: string, written?: string) {
    entry.state = 'failed';
    let rows: AgentArtifactDraft[];
    try { rows = await this.api.drafts(view); }
    catch {
      // telemetry-exempt: the draft already shows that it is not saved.
      return;
    }
    const row = rows.find(item => item.id === entry.id);
    if (!row) entry.state = 'gone';
    else if (row.revision !== entry.revision) {
      if (written !== undefined && serialize(row) === written) this.accept(entry, row, written);
      else { entry.theirs = row; entry.state = 'conflict'; }
    }
  }

  /** The draft, once exactly what is on screen is saved. Null otherwise. */
  async settle(key: string, view: string): Promise<ArtifactDraftItem | null> {
    const entry = this.entries.get(key);
    if (!entry) return null;
    entry.view = view;
    // Text typed while a write was under way is written too, before answering.
    do await this.writeNow(entry); while (entry.timer && entry.state === 'saving');
    return entry.state === 'saved' && entry.id && serialize(entry.body) === entry.savedBody ? entry : null;
  }

  /** Start whatever can be written now, without waiting for it. */
  saveNow(view: string) {
    for (const entry of this.entries.values()) if (entry.view === view) void this.writeNow(entry);
  }

  /** Writes the edits of a view that are still waiting for a pause. Retries nothing that failed. */
  flush(view: string) {
    for (const entry of this.entries.values()) if (entry.view === view && entry.timer) void this.writeNow(entry);
  }

  /** Flushes, then returns the writes under way through a view, or null. Never rejects. */
  pending(view: string): Promise<unknown> | null {
    this.flush(view);
    const running = [...this.entries.values()].flatMap(entry => entry.view === view && entry.running ? [entry.running] : []);
    return running.length ? Promise.all(running) : null;
  }

  async remove(key: string, view: string): Promise<boolean> {
    const entry = this.entries.get(key);
    if (!entry) return true;
    entry.removing = true;
    this.cancel(entry);
    await entry.running;
    if (this.cleared) return true;
    // A first save that may have landed is looked for, so it is removed too.
    if (!entry.id && entry.attempt && entry.state !== 'unclear' && !await this.recover(entry, view)) {
      entry.removing = false;
      entry.removeFailed = true;
      this.emit();
      return false;
    }
    if (this.cleared) return true;
    if (entry.id && entry.state !== 'gone') {
      try {
        await this.api.removeDraft(view, entry.id, entry.revision!);
        this.dropped.add(`${entry.id}:${entry.revision}`);
      } catch {
        // telemetry-exempt: shown on the draft, which is kept.
        entry.removing = false;
        await this.diagnose(entry, view);
        if (entry.state as ArtifactDraftState !== 'gone') {
          entry.removeFailed = entry.state === 'failed';
          if (entry.removeFailed && serialize(entry.body) === entry.savedBody) entry.state = 'saved';
          this.emit();
          return false;
        }
      }
    }
    this.discard(key);
    return true;
  }

  /**
   * "It arrived", from a card that can be a few seconds old: the draft is read again first and removed only if
   * nothing now says otherwise. True once it is gone.
   */
  async arrived(key: string, view: string): Promise<boolean> {
    const read = await this.load(view);
    const entry = this.entries.get(key);
    // Confirmed meanwhile, so the read already dropped it.
    if (!entry) return true;
    if (!read) { entry.removeFailed = true; this.emit(); return false; }
    const { state, uncertain, awaiting, missed, edited } = entry;
    if (state !== 'saved' || !uncertain || awaiting || missed?.length || edited) return false;
    return this.remove(key, view);
  }

  /** Forget this editor's copy only. */
  discard(key: string) {
    const entry = this.entries.get(key);
    if (entry) this.cancel(entry);
    this.entries.delete(key);
    this.emit();
  }

  /** A new spot for a comment that could not be saved against its first one. */
  place(key: string, view: string, observationToken: string, anchor: AgentArtifactAnchor) {
    const entry = this.entries.get(key);
    if (!entry || entry.id || entry.threadId) return;
    Object.assign(entry, { view, token: observationToken, anchor, touched: ++this.clock });
    void this.writeNow(entry);
    this.emit();
  }

  keepMine(key: string, view: string) {
    const entry = this.entries.get(key);
    if (!entry?.theirs) return;
    Object.assign(entry, { view, revision: entry.theirs.revision, savedBody: serialize(entry.theirs), theirs: undefined, state: 'unsaved', touched: ++this.clock });
    void this.writeNow(entry);
    this.emit();
  }

  useSaved(key: string) {
    const entry = this.entries.get(key);
    if (!entry?.theirs) return;
    this.cancel(entry);
    this.replaceBody(entry, entry.theirs);
    this.emit();
  }

  /**
   * The reviewed draft was delivered to everyone, so the host removed it. This copy
   * is forgotten only if it still holds exactly what was reviewed. Later text stays.
   */
  sent(key: string, reviewed: ReviewedArtifactDraft) {
    this.dropped.add(`${reviewed.id}:${reviewed.revision}`);
    const held = this.entries.get(key);
    // Another draft may sit under this key by now.
    const entry = held?.id === reviewed.id ? held : this.find(reviewed.id);
    if (entry && serialize(entry.body) !== serialize(reviewed.body)) this.keepLater(entry, reviewed);
    else if (entry || !held) {
      if (entry) this.dropped.add(`${entry.id}:${entry.revision}`);
      const gone = entry?.key ?? key;
      this.sendCounts.set(gone, this.sends(gone) + 1);
      this.discard(gone);
    }
  }

  private keepLater(entry: Entry, reviewed: ReviewedArtifactDraft) {
    this.cancel(entry);
    // `touched` keeps a list read during the send from undoing this.
    Object.assign(entry, { state: 'gone', afterSend: true, savedBody: serialize(reviewed.body), theirs: undefined,
      uncertain: false, awaiting: false, notSent: false, partly: false, edited: false, missed: undefined, removeFailed: false, touched: ++this.clock });
    this.emit();
  }

  markUncertain(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.uncertain = true;
    this.emit();
  }
}

const stores = new WeakMap<AgentArtifactApi, Map<string, ArtifactDraftStore>>();

/**
 * The store for one key, bound to the data scope that an open view reported.
 * Call it only with the answer to a current open: a new scope retires the old
 * store. One store is kept per key.
 */
export function artifactDraftStore(api: AgentArtifactApi, key: string, scope?: string): ArtifactDraftStore {
  let byKey = stores.get(api);
  if (!byKey) stores.set(api, byKey = new Map());
  const current = byKey.get(key);
  if (current && current.scope === scope) return current;
  current?.retire();
  const store = new ArtifactDraftStore(api, scope);
  byKey.set(key, store);
  return store;
}

const none: ArtifactDraftItem[] = [];
const idle = () => () => {};
const empty = () => none;

export function useArtifactDrafts(store: ArtifactDraftStore | null): ArtifactDraftItem[] {
  return useSyncExternalStore(store?.subscribe ?? idle, store?.snapshot ?? empty);
}
