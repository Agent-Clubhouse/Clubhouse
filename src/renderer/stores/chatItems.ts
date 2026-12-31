/** Reading and changing a transcript's items while a batch of events is folded, without copying the list for each one. */
import type { ToolCallContent } from '../../shared/chat';
import type { ChatItem } from './chatViewState';

export function findItemIndex(items: ChatItem[], id: string): number {
  // A fold looks its own array up by id: a new item's id isn't there, which a search would find out only at the start.
  if (foldDraft && foldDraft.owned === items) {
    if (!foldDraft.index) foldDraft.index = new Map(items.map((item, i) => [item.id, i]));
    return foldDraft.index.get(id) ?? -1;
  }
  // Updates almost always target recent items, so search from the end.
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].id === id) return i;
  }
  return -1;
}

/**
 * While `foldChatEvents` replays a list of events, the items array it made
 * itself. Nothing outside the fold has seen that array yet, so each event
 * changes it in place instead of copying it: a replay is linear in its
 * events, not events x items (#4463). Outside a fold this is null and every
 * change copies, so a live state is never changed under a view that holds it.
 */
export let foldDraft: {
  owned: ChatItem[] | null;
  /** Item id to index in `owned`, built on first lookup. */
  index: Map<string, number> | null;
  /** Indices in `owned` of live items (isLiveItem), built on first use. */
  live: Set<number> | null;
  /** Only arrays created by appending in this fold, never an event or a previous page. */
  toolOutputs?: WeakSet<ToolCallContent[]>;
} | null = null;

/** Runs one fold with an items array of its own, and puts back the fold around it, if any. */
export function withFoldDraft(fold: () => void): void {
  const outer = foldDraft;
  foldDraft = { owned: null, index: null, live: null };
  try {
    fold();
  } finally {
    foldDraft = outer;
  }
}

/**
 * An item a later event can still change without naming it by id: a message
 * or thought still streaming, a question not yet settled, a message with a
 * send state, or a plan. The passes that settle these
 * (mapLiveItems) change nothing else.
 */
function isLiveItem(item: ChatItem): boolean {
  switch (item.kind) {
    case 'agent_message':
    case 'thought':
      return item.streaming;
    case 'question':
      return !item.answers && !item.cancelled && !item.expired;
    case 'user_message':
      return item.sendState !== undefined;
    case 'plan_document':
      return true;
    default:
      return false;
  }
}

function liveIndices(items: ChatItem[]): Set<number> {
  const draft = foldDraft!;
  if (!draft.live) {
    const live = new Set<number>();
    items.forEach((item, i) => { if (isLiveItem(item)) live.add(i); });
    draft.live = live;
  }
  return draft.live;
}

/** Note a write to the fold's own array, keeping its lookups current. */
function noteItem(items: ChatItem[], i: number): void {
  if (!foldDraft || foldDraft.owned !== items) return;
  foldDraft.index?.set(items[i].id, i);
  if (foldDraft.live) {
    if (isLiveItem(items[i])) foldDraft.live.add(i);
    else foldDraft.live.delete(i);
  }
}

/** `items` to change: itself when the running fold owns it, else a copy (which the fold then owns). */
export function writableItems(items: ChatItem[]): ChatItem[] {
  if (foldDraft && foldDraft.owned === items) return items;
  const copy = items.slice();
  if (foldDraft) { foldDraft.owned = copy; foldDraft.index = null; foldDraft.live = null; }
  return copy;
}

/** Copy the borrowed array on first append, then extend it for the rest of the replay. */
export function appendToolOutput(content: ToolCallContent[], chunk: ToolCallContent[]): ToolCallContent[] {
  if (foldDraft?.toolOutputs?.has(content)) {
    for (const block of chunk) content.push(block);
    return content;
  }
  const next = [...content, ...chunk];
  if (foldDraft) (foldDraft.toolOutputs ??= new WeakSet()).add(next);
  return next;
}

export function setItem(items: ChatItem[], i: number, item: ChatItem): ChatItem[] {
  const next = writableItems(items);
  next[i] = item;
  noteItem(next, i);
  return next;
}

export function appendItems(items: ChatItem[], ...added: ChatItem[]): ChatItem[] {
  const next = writableItems(items);
  for (const item of added) {
    next.push(item);
    noteItem(next, next.length - 1);
  }
  return next;
}

/**
 * `items` with `change` applied to each live item (isLiveItem): `change` must
 * return every other item unchanged. The same array when nothing changed. In a
 * fold that owns the array it visits only the live items and changes them in
 * place, so settling a turn doesn't cost a pass over the whole transcript.
 */
export function mapLiveItems(items: ChatItem[], change: (item: ChatItem) => ChatItem): ChatItem[] {
  const owned = !!foldDraft && foldDraft.owned === items;
  const visit = owned ? [...liveIndices(items)] : items.keys();
  let next: ChatItem[] | null = null;
  for (const i of visit) {
    const changed = change(items[i]);
    if (changed === items[i]) continue;
    next = setItem(next ?? items, i, changed);
  }
  return next ?? items;
}

/** Whether a live item matches `test`. */
export function someLiveItem(items: ChatItem[], test: (item: ChatItem) => boolean): boolean {
  if (foldDraft && foldDraft.owned === items) {
    for (const i of liveIndices(items)) if (test(items[i])) return true;
    return false;
  }
  return items.some(test);
}

/** Insert `item` or update the existing item with the same id via `update`. */
export function upsertItem<T extends ChatItem>(
  items: ChatItem[],
  id: string,
  create: () => T,
  update: (existing: T) => T,
): ChatItem[] {
  const idx = findItemIndex(items, id);
  if (idx === -1) return appendItems(items, create());
  return setItem(items, idx, update(items[idx] as T));
}
