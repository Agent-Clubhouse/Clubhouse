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
  uncertain: boolean;
  removeFailed: boolean;
  saveHint?: string;
  /** Changes when the body is replaced from outside the editor. */
  epoch: number;
}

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
const serialize = (body: AgentArtifactDraftBody) => JSON.stringify(bodyOf(body));

export function draftStatusLabel({ state, uncertain }: Pick<ArtifactDraftItem, 'state' | 'uncertain'>): string {
  if (state === 'conflict') return 'Changed elsewhere';
  if (state === 'gone') return 'Removed elsewhere';
  if (state === 'failed') return 'Not saved';
  if (state === 'unclear') return 'Not confirmed, check Drafts';
  if (uncertain) return 'Check before sending';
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

  constructor(private readonly api: AgentArtifactApi, readonly scope?: string) {}

  get retired() { return this.cleared; }

  /** Forget everything. Answers still on their way change nothing that is shown. */
  retire() {
    this.cleared = true;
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
      // Removed elsewhere and nothing typed since: there is nothing left to keep.
      const entry = this.entries.get(key);
      if (entry?.state === 'gone' && serialize(entry.body) === entry.savedBody) this.discard(key);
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
    // A list read can add the new draft before its first save answers.
    for (const other of this.entries.values()) if (other !== entry && other.id === draft.id) this.entries.delete(other.key);
    Object.assign(entry, { id: draft.id, revision: draft.revision, anchor: draft.anchor, updatedAt: draft.updatedAt,
      uncertain: !!draft.deliveryUncertain, saveHint: undefined, savedBody, theirs: undefined, attempt: undefined, state: 'saved', touched: ++this.clock });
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
    const seen = new Set<string>();
    for (const row of rows) {
      seen.add(row.id);
      if (this.dropped.has(`${row.id}:${row.revision}`)) continue;
      const entry = this.find(row.id);
      if (!entry) {
        const key = `draft:${row.id}`;
        this.entries.set(key, { key, id: row.id, revision: row.revision, version: row.version, anchor: row.anchor, threadId: row.threadId,
          body: bodyOf(row), savedBody: serialize(row), updatedAt: row.updatedAt, state: 'saved', uncertain: !!row.deliveryUncertain,
          removeFailed: false, epoch: 0, touched: since });
        continue;
      }
      if (entry.running || entry.touched > since) continue;
      const clean = serialize(entry.body) === entry.savedBody;
      if (entry.revision === row.revision) {
        entry.uncertain = !!row.deliveryUncertain;
        if (entry.state === 'gone' || entry.state === 'conflict') { entry.theirs = undefined; entry.state = clean ? 'saved' : 'failed'; }
      } else if (clean || serialize(entry.body) === serialize(row)) this.replaceBody(entry, row);
      else { entry.theirs = row; entry.state = 'conflict'; entry.uncertain = !!row.deliveryUncertain; }
    }
    for (const entry of this.entries.values()) {
      if (!entry.id || seen.has(entry.id) || entry.running || entry.touched > since) continue;
      // An open editor keeps its text, and another keystroke must not recreate the draft.
      if (!this.held.has(entry.key) && serialize(entry.body) === entry.savedBody) this.entries.delete(entry.key);
      else entry.state = 'gone';
    }
    this.emit();
    return true;
  }

  edit(key: string, body: AgentArtifactDraftBody, context: ArtifactDraftContext) {
    if (this.cleared) return;
    let entry = this.entries.get(key);
    if (!entry) {
      if (!body.text.trim()) return;
      entry = { key, version: context.version, anchor: context.anchor, threadId: context.threadId, token: context.observationToken,
        body: bodyOf(body), updatedAt: Date.now(), state: 'unsaved', uncertain: false, removeFailed: false, epoch: 0, touched: 0 };
      this.entries.set(key, entry);
    }
    Object.assign(entry, { body: bodyOf(body), view: context.view, removeFailed: false, touched: ++this.clock });
    void this.pump(entry);
    this.emit();
  }

  /** One write at a time per draft. Edits made meanwhile are saved together by the next one. */
  private pump(entry: Entry): Promise<void> {
    if (entry.running) return entry.running;
    let done!: () => void;
    const running = entry.running = new Promise<void>(resolve => { done = resolve; });
    // Started at once, so a write that can go now reaches the host before a later request.
    void this.write(entry).finally(() => { entry.running = undefined; this.emit(); done(); });
    return running;
  }

  private async write(entry: Entry) {
    for (;;) {
      if (this.cleared || entry.removing || entry.state === 'conflict' || entry.state === 'gone' || entry.state === 'unclear') return;
      const body = entry.body, written = serialize(body);
      // An empty draft is never created, but an existing one can be emptied, so deleted words stay deleted.
      if (entry.id ? written === entry.savedBody : !body.text.trim()) { entry.state = entry.id ? 'saved' : 'unsaved'; return; }
      // Never create again while an earlier attempt might have succeeded.
      if (!entry.id && entry.attempt) {
        if (!entry.view || !await this.recover(entry, entry.view)) { entry.state = 'failed'; return; }
        if (this.cleared || entry.id) continue;
        if ((entry.state as ArtifactDraftState) === 'unclear') return;
      }
      const target = entry.id ? { id: entry.id, revision: entry.revision! }
        : entry.threadId ? { threadId: entry.threadId } : entry.token ? { observationToken: entry.token } : null;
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
        if ((entry.state as ArtifactDraftState) !== 'saved') return;
      }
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
    await this.pump(entry);
    return entry.state === 'saved' && entry.id && serialize(entry.body) === entry.savedBody ? entry : null;
  }

  /** Start whatever can be written now, without waiting for it. */
  saveNow(view: string) {
    for (const entry of this.entries.values()) if (entry.view === view) void this.pump(entry);
  }

  /** Writes still under way through a view, or null. Never rejects and starts no new attempt. */
  pending(view: string): Promise<unknown> | null {
    const running = [...this.entries.values()].flatMap(entry => entry.view === view && entry.running ? [entry.running] : []);
    return running.length ? Promise.all(running) : null;
  }

  async remove(key: string, view: string): Promise<boolean> {
    const entry = this.entries.get(key);
    if (!entry) return true;
    entry.removing = true;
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

  /** Forget this editor's copy only. */
  discard(key: string) {
    this.entries.delete(key);
    this.emit();
  }

  /** A new spot for a comment that could not be saved against its first one. */
  place(key: string, view: string, observationToken: string, anchor: AgentArtifactAnchor) {
    const entry = this.entries.get(key);
    if (!entry || entry.id || entry.threadId) return;
    Object.assign(entry, { view, token: observationToken, anchor, touched: ++this.clock });
    void this.pump(entry);
    this.emit();
  }

  keepMine(key: string, view: string) {
    const entry = this.entries.get(key);
    if (!entry?.theirs) return;
    Object.assign(entry, { view, revision: entry.theirs.revision, savedBody: serialize(entry.theirs), theirs: undefined, state: 'unsaved', touched: ++this.clock });
    void this.pump(entry);
    this.emit();
  }

  useSaved(key: string) {
    const entry = this.entries.get(key);
    if (!entry?.theirs) return;
    this.replaceBody(entry, entry.theirs);
    this.emit();
  }

  /** The exact reviewed revision was delivered to everyone, so the host removed it. */
  sent(key: string) {
    const entry = this.entries.get(key);
    if (entry?.id) this.dropped.add(`${entry.id}:${entry.revision}`);
    this.discard(key);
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
