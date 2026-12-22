import * as fsp from 'fs/promises';
import { replaceFile } from '../../util/atomic-file';
import { readStateFileSync, setAsideStateFileSync } from '../../util/state-file-backup';
/**
 * The owner inbox: what Clubhouse holds for an agent that owns helpers.
 *
 * Whoever starts a helper is in charge of it. Questions, shoulder taps and
 * helper reports for an owner that is asleep wait here and go to it when it
 * wakes (owner-delivery). The helper questions an owner was sent and hasn't
 * answered yet are here too, so answer_helper_question still finds them after
 * the owner sleeps or Clubhouse restarts.
 *
 * Kept in `helper-owner-inbox.json` in the Clubhouse folder, written through
 * a temporary file after each change. A file that can't be read is left alone,
 * and nothing is saved until it has been read; a damaged one is set aside.
 * Nothing here deletes, sleeps or disposes an agent; it only remembers messages.
 */

import * as path from 'path';
import type { ChatQuestion, RoutedMessagePart } from '../../../shared/chat';
import { getBaseDirPath } from '../base-dir';
import { appLog } from '../log-service';

/** A helper question sent (or queued) to an owner and not answered by it yet. */
export interface RoutedQuestionRecord {
  /** The id the owner answers with (`hq_...`). */
  id: string;
  helperId: string;
  helperName: string;
  /** The agent that answers it now: the helper's owner, or the next one up. */
  ownerId: string;
  /** The helper runtime's own request id. */
  requestId: string;
  questions: ChatQuestion[];
  at: number;
}

export type InboxItemKind = 'question' | 'tap' | 'message';

/** A message waiting for its owner to wake. */
export interface InboxItem {
  id: string;
  ownerId: string;
  kind: InboxItemKind;
  /** The helper it is about, when there is one. */
  helperId?: string;
  helperName?: string;
  /** For a question: its routed id. */
  questionId?: string;
  text: string;
  routed?: RoutedMessagePart[];
  at: number;
}

interface InboxFile {
  version: 1;
  routed: RoutedQuestionRecord[];
  pending: InboxItem[];
  /** Owners the Dispatcher was already told about (for their current pending items). */
  reported: string[];
}

/** Routed questions older than this are forgotten: no helper session waits that long. */
export const ROUTED_QUESTION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** At most this many items wait per owner; the oldest taps go first beyond it. */
export const MAX_PENDING_PER_OWNER = 50;

interface Deps {
  file(): string;
  now(): number;
}

let deps: Deps | null = null;
let loaded = false;
const routed = new Map<string, RoutedQuestionRecord>();
let pending: InboxItem[] = [];
const reported = new Set<string>();
let saving: Promise<void> = Promise.resolve();
let saveQueued = false;
/** Bumped by the test reset, so a save queued before it does nothing. */
let generation = 0;

function inboxFile(): string {
  return deps?.file() ?? path.join(getBaseDirPath(), 'helper-owner-inbox.json');
}

export function inboxNow(): number {
  return deps?.now() ?? Date.now();
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function validRecord(r: unknown): r is RoutedQuestionRecord {
  const x = r as RoutedQuestionRecord;
  return !!x && typeof x.id === 'string' && typeof x.helperId === 'string' && typeof x.ownerId === 'string'
    && typeof x.requestId === 'string' && Array.isArray(x.questions) && typeof x.at === 'number';
}

function validItem(i: unknown): i is InboxItem {
  const x = i as InboxItem;
  return !!x && typeof x.id === 'string' && typeof x.ownerId === 'string' && typeof x.text === 'string'
    && (x.kind === 'question' || x.kind === 'tap' || x.kind === 'message') && typeof x.at === 'number';
}

function parseInbox(text: string): Partial<InboxFile> {
  const file = JSON.parse(text) as Partial<InboxFile> | null;
  if (!file || typeof file !== 'object' || Array.isArray(file)
    || [file.routed, file.pending, file.reported].some((list) => list !== undefined && !Array.isArray(list))) {
    throw new Error('Not a helper owner inbox');
  }
  return file;
}

/** Not marked loaded while the file can't be read or set aside, so nothing is saved over it. */
function load(): void {
  if (loaded) return;
  const file = inboxFile();
  const read = readStateFileSync(file, { parse: parseInbox });
  if (read.state === 'io-failed') {
    appLog('core:orchestration', 'warn', 'Could not read the helper owner inbox', { meta: { error: errorText(read.error) } });
    return;
  }
  if (read.state === 'corrupt') {
    appLog('core:orchestration', 'warn', 'The helper owner inbox is damaged; setting it aside', { meta: { error: errorText(read.error) } });
    try {
      setAsideStateFileSync(file, { setAsidePath: (attempt) => `${file}.corrupt-${Date.now()}-${attempt}` });
    } catch (err) {
      // telemetry-exempt: logged; the damaged file stays where it is and is not saved over
      appLog('core:orchestration', 'warn', 'Could not set aside the damaged helper owner inbox', { meta: { error: errorText(err) } });
      return;
    }
  }
  loaded = true;
  if (read.state !== 'good') return;
  const raw = read.value;
  const cutoff = inboxNow() - ROUTED_QUESTION_TTL_MS;
  // Anything added while the file couldn't be read is newer than what it holds, and still has to be saved.
  if (routed.size + pending.length + reported.size > 0) scheduleSave();
  for (const r of raw.routed ?? []) if (validRecord(r) && r.at >= cutoff && !routed.has(r.id)) routed.set(r.id, r);
  const added = pending;
  const saved = (raw.pending ?? []).filter(validItem).filter((s) => !added.some((i) => i.id === s.id
    || (i.kind === 'tap' && s.kind === 'tap' && !!i.helperId && i.helperId === s.helperId && i.ownerId === s.ownerId)));
  pending = [...saved, ...added];
  for (const id of raw.reported ?? []) if (typeof id === 'string') reported.add(id);
}

async function save(): Promise<void> {
  load();
  if (!loaded) return;
  const body: InboxFile = { version: 1, routed: [...routed.values()], pending, reported: [...reported] };
  const target = inboxFile();
  try {
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await replaceFile(target, `${JSON.stringify(body, null, 2)}\n`, undefined);
  } catch (err) {
    // telemetry-exempt: logged; the inbox stays in memory and is written with the next change
    appLog('core:orchestration', 'warn', 'Could not save the helper owner inbox', { meta: { error: errorText(err) } });
  }
}

function scheduleSave(): void {
  if (saveQueued) return;
  saveQueued = true;
  const queuedFor = generation;
  saving = saving.then(() => {
    // Reset since this was queued: the state it was to write is gone.
    if (queuedFor !== generation) return;
    saveQueued = false;
    return save();
  });
}

// ── Routed questions ────────────────────────────────────────────────────────

export function getRoutedQuestion(id: string): RoutedQuestionRecord | undefined {
  load();
  return routed.get(id);
}

export function listRoutedQuestions(): RoutedQuestionRecord[] {
  load();
  return [...routed.values()];
}

export function putRoutedQuestion(record: RoutedQuestionRecord): void {
  load();
  routed.set(record.id, { ...record });
  scheduleSave();
}

export function deleteRoutedQuestion(id: string): void {
  load();
  if (!routed.delete(id)) return;
  // A queued copy of an answered question has nothing left to ask.
  const before = pending.length;
  pending = pending.filter((i) => i.questionId !== id);
  if (before !== pending.length) clearReportedIfEmpty();
  scheduleSave();
}

// ── Pending items ───────────────────────────────────────────────────────────

export function enqueueForOwner(item: Omit<InboxItem, 'at'> & { at?: number }): InboxItem {
  load();
  const full: InboxItem = { ...item, at: item.at ?? inboxNow() };
  // One tap per helper waits at a time: a newer one says the same, more recently.
  if (full.kind === 'tap' && full.helperId) {
    pending = pending.filter((i) => !(i.kind === 'tap' && i.ownerId === full.ownerId && i.helperId === full.helperId));
  }
  pending.push(full);
  const mine = pending.filter((i) => i.ownerId === full.ownerId);
  if (mine.length > MAX_PENDING_PER_OWNER) {
    // Over the cap: drop the oldest taps first. Questions and reports are kept.
    const drop = new Set(mine.filter((i) => i.kind === 'tap').slice(0, mine.length - MAX_PENDING_PER_OWNER).map((i) => i.id));
    pending = pending.filter((i) => !drop.has(i.id));
  }
  scheduleSave();
  return full;
}

export function pendingForOwner(ownerId: string): InboxItem[] {
  load();
  return pending.filter((i) => i.ownerId === ownerId);
}

export function listPending(): InboxItem[] {
  load();
  return [...pending];
}

export function removePending(ids: Iterable<string>): void {
  load();
  const drop = new Set(ids);
  if (drop.size === 0) return;
  pending = pending.filter((i) => !drop.has(i.id));
  clearReportedIfEmpty();
  scheduleSave();
}

/** The Dispatcher was told this owner has items waiting. */
export function markReported(ownerId: string): void {
  load();
  if (reported.has(ownerId)) return;
  reported.add(ownerId);
  scheduleSave();
}

export function wasReported(ownerId: string): boolean {
  load();
  return reported.has(ownerId);
}

function clearReportedIfEmpty(): void {
  for (const ownerId of [...reported]) {
    if (!pending.some((i) => i.ownerId === ownerId)) reported.delete(ownerId);
  }
}

// ── Tests ───────────────────────────────────────────────────────────────────

/** Resolves once every queued save is written. */
export async function flushOwnerInbox(): Promise<void> {
  while (saveQueued) await saving;
  await saving;
}

/** Forget what is in memory, so the next read loads the file again (a restart). */
export function _reloadOwnerInboxForTesting(): void {
  // `saving` is kept, so a flush still waits for a write already under way.
  generation++;
  saveQueued = false;
  loaded = false;
  routed.clear();
  pending = [];
  reported.clear();
}

export function _setOwnerInboxDepsForTesting(next: Deps | null): void {
  deps = next;
  _reloadOwnerInboxForTesting();
}
