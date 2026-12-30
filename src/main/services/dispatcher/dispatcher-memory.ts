import { replaceFile, type CommitPrecondition } from '../../util/atomic-file';
import { keyedSerialQueue } from '../../util/serial-queue';
/**
 * The Dispatcher's memory (#3038): plain markdown under
 * `~/.clubhouse/dispatcher/memory/`, so any provider can read and write it and
 * it survives a restart or a provider switch.
 *
 *   index.md           read before each task, capped at MEMORY_INDEX_CAP_BYTES
 *   agents/<agent>.md  the agent's own card, then the Dispatcher's notes
 *   timeline/          days, rolled into weeks, then months (dispatcher-memory-timeline.ts)
 *   topics/<topic>.md  one page per piece of work, confirmed or unconfirmed, with its source
 *
 * The retired `notes/` folder is kept outside memory, in `notes-archive/` next
 * to it (dispatcher-memory-migration.ts).
 *
 * Every helper takes the memory root, defaulting to the Dispatcher's, so tests
 * and later callers can point it anywhere. Nothing here knows about a provider.
 *
 * Everything that writes here runs through dispatcher-memory-gate, so Forget
 * everything never overlaps a save. A caller that reads memory and then writes
 * from it wraps both in one withMemoryWork.
 */
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { createHash, randomBytes } from 'crypto';
import { orIfMissing } from '../../util/missing-file';
import { withMemoryWork } from './dispatcher-memory-gate';
import { getDispatcherMemoryPath } from './dispatcher-paths';
import { isRecord } from '../../../shared/records';
import { copyFields, matching, openRecord, optional, text as textUpTo, type Checked } from '../../../shared/shapes';

/**
 * The most index.md may hold, in UTF-8 bytes (about 2,000 tokens). It is
 * enforced when Clubhouse writes the index and when read through its tools, since
 * the agent edits the file directly.
 */
export const MEMORY_INDEX_CAP_BYTES = 8 * 1024;

/** Appended where the index was cut, so the reader knows there is more. */
export const INDEX_CUT_NOTE = '\n\n_The index was cut at its size limit. The rest is in agents/, timeline/ and topics/._\n';

export interface MemoryPaths {
  root: string;
  index: string;
  agents: string;
  timeline: string;
  topics: string;
}

export function memoryPaths(root: string = getDispatcherMemoryPath()): MemoryPaths {
  return {
    root,
    index: path.join(root, 'index.md'),
    agents: path.join(root, 'agents'),
    timeline: path.join(root, 'timeline'),
    topics: path.join(root, 'topics'),
  };
}

/** What a new index says. It leads into the pages rather than repeating them. */
export const DEFAULT_INDEX = `Read this index before each task. Keep it short, since it is cut at ${MEMORY_INDEX_CAP_BYTES / 1024} KB, and point to pages instead of copying them.

- \`agents/\`: one page per agent. The agent writes its card at the top; you write your notes under it.
- \`timeline/\`: what happened, one file per day. Older days roll into weeks, and weeks into months, each keeping links to transcripts.
- \`topics/\`: one page per piece of work, marked confirmed or unconfirmed, with its source.
`;

/**
 * A file name for a page: lowercase letters, digits, dots, dashes and
 * underscores only, so it can't leave its folder and two names that differ
 * only in case share a page on any file system.
 */
export function memorySlug(name: string): string {
  let slug = name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  if (slug.length > 80) slug = slug.slice(0, 80).replace(/[-.]+$/, '');
  if (!slug) return 'untitled';
  // Names Windows reserves, with or without an extension.
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/.test(slug)) slug = `${slug}-page`;
  return slug;
}


/** A file's text, or null when it doesn't exist. */
export function readIfExists(file: string): Promise<string | null> {
  return orIfMissing(fsp.readFile(file, 'utf-8'), null);
}

/** Create the folders and a starting index. Leaves anything already there alone. */
export function ensureMemoryLayout(root?: string, precondition?: CommitPrecondition): Promise<MemoryPaths> {
  return withMemoryWork(() => ensureMemoryLayoutNow(root, precondition), { afterReset: 'run' });
}

async function ensureMemoryLayoutNow(root?: string, precondition?: CommitPrecondition): Promise<MemoryPaths> {
  const paths = memoryPaths(root);
  for (const dir of [paths.agents, paths.timeline, paths.topics]) {
    precondition?.check();
    await fsp.mkdir(dir, { recursive: true });
  }
  await withPageLock(paths.index, async () => {
    precondition?.check();
    if ((await readIfExists(paths.index)) === null) {
      await withMemoryWork(() => memoryWriteNow('index.md', DEFAULT_INDEX, 'layout', paths.root, {}, precondition));
    }
  });
  return paths;
}

// ── Index ──────────────────────────────────────────────────────────────────

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf-8');
}

/** The longest start of `text` that fits in `budget` bytes, never splitting a character. */
function fitBytes(text: string, budget: number): string {
  if (byteLength(text) <= budget) return text;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const size = byteLength(ch);
    if (used + size > budget) break;
    out += ch;
    used += size;
  }
  return out;
}

/**
 * The index cut to `cap` bytes at a line boundary, with a note saying where the
 * rest is. Text already under the cap comes back unchanged.
 */
export function capIndex(text: string, cap: number = MEMORY_INDEX_CAP_BYTES): string {
  if (byteLength(text) <= cap) return text;
  const budget = cap - byteLength(INDEX_CUT_NOTE);
  if (budget <= 0) return fitBytes(INDEX_CUT_NOTE, cap);
  const lines = text.split('\n');
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const size = byteLength(line) + (kept.length ? 1 : 0);
    if (used + size > budget) {
      // A single line longer than the whole budget is cut inside the line.
      if (kept.length === 0) kept.push(fitBytes(line, budget));
      break;
    }
    kept.push(line);
    used += size;
  }
  return `${kept.join('\n').trimEnd()}${INDEX_CUT_NOTE}`;
}

/** index.md as it is on disk, or '' when there is none. */
export async function readIndex(root?: string): Promise<string> {
  const text = await readIfExists(memoryPaths(root).index);
  if (text !== null) await recordMemoryRead('index.md', root);
  return text ?? '';
}

/** Replace index.md, cut to its cap. Returns what was written. */
export async function writeIndex(content: string, root?: string, cap: number = MEMORY_INDEX_CAP_BYTES): Promise<string> {
  const capped = capIndex(content, cap);
  await memoryWrite('index.md', capped, 'index', root);
  return capped;
}

/** Create/read a bounded index without modifying an existing oversized file. */
export async function loadIndex(root?: string, cap: number = MEMORY_INDEX_CAP_BYTES): Promise<string> {
  await ensureMemoryLayout(root);
  return capIndex(await readIndex(root), cap);
}

/**
 * Add or replace a `## <title>` section in the index with a list of lines.
 * Lines that don't fit under the cap are left out and counted instead, so the
 * index keeps pointing at everything it can. Running it again with the same
 * lines changes nothing.
 */
export function setIndexSection(
  title: string,
  lines: string[],
  overflow: (left: number) => string,
  root?: string,
  cap: number = MEMORY_INDEX_CAP_BYTES,
): Promise<string> {
  return withMemoryWork(() => setIndexSectionNow(title, lines, overflow, root, cap));
}

async function setIndexSectionNow(
  title: string,
  lines: string[],
  overflow: (left: number) => string,
  root?: string,
  cap: number = MEMORY_INDEX_CAP_BYTES,
): Promise<string> {
  await ensureMemoryLayout(root);
  const current = removeSection(await readIndex(root), title).trimEnd();
  const head = `${current}${current ? '\n\n' : ''}## ${title}\n\n`;
  const budget = cap - byteLength(head) - byteLength(INDEX_CUT_NOTE);
  const kept: string[] = [];
  let used = 0;
  for (let i = 0; i < lines.length; i++) {
    const remaining = lines.length - i - 1;
    const tail = remaining > 0 ? byteLength(`\n${overflow(remaining)}`) : 0;
    const size = byteLength(`${lines[i]}\n`);
    if (used + size + tail > budget) {
      kept.push(overflow(lines.length - i));
      break;
    }
    kept.push(lines[i]);
    used += size;
  }
  return writeIndex(`${head}${kept.join('\n')}\n`, root, cap);
}

/** `text` without its `## <title>` section (up to the next `## ` heading). */
function removeSection(text: string, title: string): string {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.trimEnd() === `## ${title}`);
  if (start < 0) return text;
  let end = start + 1;
  while (end < lines.length && !/^##? /.test(lines[end])) end++;
  return [...lines.slice(0, start), ...lines.slice(end)].join('\n');
}

// ── Agent pages ────────────────────────────────────────────────────────────

/** The agent writes this section (#3041). */
export const AGENT_CARD_HEADING = '## Card';
/** The Dispatcher writes this section. */
export const AGENT_NOTES_HEADING = '## Notes';

export interface AgentPage {
  card: string;
  notes: string;
}

export function agentPagePath(agent: string, root?: string): string {
  return path.join(memoryPaths(root).agents, `${memorySlug(agent)}.md`);
}

/**
 * Split a page into its two sections. Text before the card heading other than
 * the title is kept with the card, so a hand edit is never dropped.
 */
export function parseAgentPage(text: string): AgentPage {
  const lines = text.split('\n');
  const cardAt = lines.findIndex((l) => l.trimEnd() === AGENT_CARD_HEADING);
  const notesAt = lines.findIndex((l, i) => i > cardAt && l.trimEnd() === AGENT_NOTES_HEADING);
  const before = (cardAt < 0 ? lines.slice(0, notesAt < 0 ? lines.length : notesAt) : lines.slice(0, cardAt))
    .filter((l, i) => !(i === 0 && l.startsWith('# ')));
  const card = cardAt < 0 ? before : [...before, ...lines.slice(cardAt + 1, notesAt < 0 ? lines.length : notesAt)];
  const notes = notesAt < 0 ? [] : lines.slice(notesAt + 1);
  return { card: card.join('\n').trim(), notes: notes.join('\n').trim() };
}

/** A section's text can't open the other section: a heading line of ours gets one more `#`. */
function guardSection(text: string): string {
  return text
    .split('\n')
    .map((l) => (l.trimEnd() === AGENT_CARD_HEADING || l.trimEnd() === AGENT_NOTES_HEADING ? `#${l}` : l))
    .join('\n')
    .trim();
}

export function renderAgentPage(agent: string, page: AgentPage, title: string = agent): string {
  return `# ${title}\n\n${AGENT_CARD_HEADING}\n\n${guardSection(page.card)}\n\n${AGENT_NOTES_HEADING}\n\n${guardSection(page.notes)}\n`;
}

export async function readAgentPage(agent: string, root?: string): Promise<AgentPage | null> {
  const text = await readIfExists(agentPagePath(agent, root));
  return text === null ? null : parseAgentPage(text);
}

/** Pending writes per page file, so two writers in this process never interleave a read and a write. */
const withPageLock = keyedSerialQueue();

/** Hold the same lock as tool writes while retiring a source page. */
export function withMemoryPageLock<T>(page: string, root: string, fn: (file: string) => Promise<T>): Promise<T> {
  return withMemoryWork(async () => {
    const { resolveMemoryPage } = await import('./dispatcher-memory-reader');
    const file = await resolveMemoryPage(page, root, true);
    return withPageLock(`write:${file}`, () => fn(file));
  });
}

/** A page's existing title, so a write that doesn't set one keeps it (a peer's label, #3349). */
function pageHeading(text: string | null): string | undefined {
  const first = text?.split('\n', 1)[0];
  return first?.startsWith('# ') ? first.slice(2).trim() || undefined : undefined;
}

async function writeAgentSection(agent: string, section: keyof AgentPage, text: string, root?: string, reason: string = section === 'card' ? 'card' : 'notes', title?: string): Promise<AgentPage> {
  await ensureMemoryLayout(root);
  return withPageLock(agentPagePath(agent, root), async () => {
    const written = await memoryWrite(relativeMemoryPage(agentPagePath(agent, root), root), (previous) => {
      const current = previous === null ? { card: '', notes: '' } : parseAgentPage(previous);
      return renderAgentPage(agent, { ...current, [section]: text }, title ?? pageHeading(previous) ?? agent);
    }, reason, root);
    return parseAgentPage(written);
  });
}

/**
 * A Dispatcher on another computer (#3349): its page is keyed by its
 * machine-qualified address, hashed so the file name is short and safe on
 * every file system (a machine fingerprint has colons). The label and full
 * address are in the page.
 */
export function remoteDispatcherPageName(address: string): string {
  return `peer-${createHash('sha256').update(address.toLowerCase()).digest('hex').slice(0, 16)}`;
}

/** Write a remote Dispatcher's card from what its link says, titled by its label, keeping the notes. */
export function writeRemoteDispatcherCard(address: string, label: string, card: string, root?: string): Promise<AgentPage> {
  // Written from the link, not from memory, so one held by a reset is still right after it.
  return withMemoryWork(() => writeAgentSection(remoteDispatcherPageName(address), 'card', card, root, 'peer card', label), { afterReset: 'run' });
}

/** Replace the agent's card, keeping the Dispatcher's notes. */
export function writeAgentCard(agent: string, card: string, root?: string, reason: string = 'card'): Promise<AgentPage> {
  return withMemoryWork(() => writeAgentSection(agent, 'card', card, root, reason));
}

/** Replace the Dispatcher's notes on an agent, keeping the agent's card. */
export function writeAgentNotes(agent: string, notes: string, root?: string): Promise<AgentPage> {
  return withMemoryWork(() => writeAgentSection(agent, 'notes', notes, root));
}

/**
 * The card section of a page whose agent hasn't answered (#3041). Written when
 * Clubhouse first asks, so the page reads the same as the agent's Details card.
 */
export const AGENT_CARD_PLACEHOLDER = 'No description yet.';

/** The agent's own card, or null when the page is missing, empty or still the placeholder. */
export async function readAgentCard(agent: string, root?: string): Promise<string | null> {
  const page = await readAgentPage(agent, root);
  if (!page) return null;
  return page.card && page.card !== AGENT_CARD_PLACEHOLDER ? page.card : null;
}

/** Whether the agent has a page at all, card or not. */
export async function agentPageExists(agent: string, root?: string): Promise<boolean> {
  return (await readIfExists(agentPagePath(agent, root))) !== null;
}

/** Give the agent a page with the placeholder card, unless it has one. Never changes a page that exists. */
export function ensureAgentPage(agent: string, root?: string): Promise<void> {
  return withMemoryWork(() => ensureAgentPageNow(agent, root), { afterReset: 'run' });
}

async function ensureAgentPageNow(agent: string, root?: string): Promise<void> {
  await ensureMemoryLayout(root);
  const file = agentPagePath(agent, root);
  await withPageLock(file, async () => {
    if ((await readIfExists(file)) !== null) return;
    await memoryWrite(relativeMemoryPage(file, root), renderAgentPage(agent, { card: AGENT_CARD_PLACEHOLDER, notes: '' }), 'card placeholder', root);
  });
}

/**
 * Move an agent's page to a new name (a rename of the agent or its project),
 * keeping both sections. When a page already has the new name, the moved card
 * replaces its card and the two sets of notes are kept, the old page's last.
 */
export function moveAgentPage(from: string, to: string, root?: string): Promise<void> {
  return withMemoryWork(() => moveAgentPageNow(from, to, root), { afterReset: 'run' });
}

async function moveAgentPageNow(from: string, to: string, root?: string): Promise<void> {
  const fromFile = agentPagePath(from, root);
  const toFile = agentPagePath(to, root);
  if (fromFile === toFile) {
    // Same file, new title.
    await withPageLock(toFile, async () => {
      const page = await readAgentPage(from, root);
      if (page) await memoryWrite(relativeMemoryPage(toFile, root), renderAgentPage(to, page), 'card rename', root);
    });
    return;
  }
  // Both pages locked, always in the same order, so two moves can't wait on each other.
  const [first, second] = [fromFile, toFile].sort();
  await withPageLock(first, () => withPageLock(second, async () => {
    const moved = await readAgentPage(from, root);
    if (!moved) return;
    const existing = await readAgentPage(to, root);
    const notes = [existing?.notes, moved.notes].filter((n): n is string => !!n).join('\n\n');
    const card = moved.card && moved.card !== AGENT_CARD_PLACEHOLDER ? moved.card : existing?.card || moved.card;
    await memoryWrite(relativeMemoryPage(toFile, root), renderAgentPage(to, { card, notes }), 'card rename', root);
    await moveMemoryHistory(relativeMemoryPage(fromFile, root), relativeMemoryPage(toFile, root), root);
    await fsp.rm(fromFile, { force: true });
  }));
}

// ── Topics ─────────────────────────────────────────────────────────────────

export type TopicStatus = 'confirmed' | 'unconfirmed';

export interface TopicPage {
  status: TopicStatus;
  source: string;
  created?: string;
  updated?: string;
  /** Original header lines, including extensions and their order. */
  headerLines?: string[];
  body: string;
}

const TOPIC_KEYS = ['Status', 'Source', 'Created', 'Updated'] as const;

/** Header lines, a blank line, then the body exactly as given. */
export function renderTopicPage(page: TopicPage): string {
  const values: Record<string, string | undefined> = {
    Status: page.status, Source: page.source, Created: page.created, Updated: page.updated,
  };
  const headers = page.headerLines ?? [];
  const last = new Map<string, number>();
  const matches = headers.map((line, index) => {
    const match = /^([^:]+):[ \t]*(.*)$/.exec(line);
    if (match) last.set(match[1], index);
    return match;
  });
  const seen = new Set<string>();
  const lines = headers.flatMap((line, index) => {
    const match = matches[index];
    if (!match || !TOPIC_KEYS.includes(match[1] as typeof TOPIC_KEYS[number])) return [line];
    const key = match[1];
    seen.add(key);
    const value = values[key];
    if (value === undefined) return [];
    if (index !== last.get(key) || match[2] === value) return [line];
    return [`${key}: ${value.replace(/\s*\n\s*/g, ' ').trim()}`];
  });
  for (const key of TOPIC_KEYS) {
    if (!seen.has(key) && values[key] !== undefined) lines.push(`${key}: ${values[key]!.replace(/\s*\n\s*/g, ' ').trim()}`);
  }
  return `${lines.join('\n')}\n\n${page.body}`;
}

/** Legacy pages need no dates; unknown header lines survive a round trip. */
export function parseTopicPage(text: string): TopicPage | null {
  const at = text.indexOf('\n\n');
  if (at < 0) return null;
  const lines = text.slice(0, at).split('\n');
  const headers = new Map<string, string>();
  for (const line of lines) {
    const match = /^([^:]+):[ \t]*(.*)$/.exec(line);
    if (match) headers.set(match[1], match[2]);
  }
  const status = headers.get('Status');
  const source = headers.get('Source');
  if ((status !== 'confirmed' && status !== 'unconfirmed') || source === undefined) return null;
  const page: TopicPage = { status, source, body: text.slice(at + 2) };
  if (headers.has('Created')) page.created = headers.get('Created');
  if (headers.has('Updated')) page.updated = headers.get('Updated');
  if (text.slice(0, at) !== `Status: ${status}\nSource: ${source.trim()}`) page.headerLines = lines;
  return page;
}

/** Only zoned, real, nonfuture content dates override the file's timestamp. */
export function topicUpdatedAt(page: TopicPage | null, mtimeMs: number, nowMs: number = Date.now()): number {
  const value = page?.updated ?? '';
  const match = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  const updated = match ? Date.parse(value) : NaN;
  const day = match ? Date.parse(`${match[1]}T00:00:00Z`) : NaN;
  return Number.isFinite(updated) && updated <= nowMs && Number.isFinite(day)
    && new Date(day).toISOString().slice(0, 10) === match?.[1] ? updated : mtimeMs;
}

export const MAX_CONFLICT_NOTES = 5;
const CONFLICT_NOTE = /^Conflicting:[ \t]*(\d{4}-\d{2}-\d{2})(?=[ \t]|$)/;

export function hasConflictNotes(text: string): boolean {
  return text.split('\n').some((line) => CONFLICT_NOTE.test(line));
}

/** Explicit notes, not guessed contradictions: retain the newest five short entries. */
export function boundConflictNotes(text: string): string {
  const lines = text.split('\n');
  const notes = lines.flatMap((line, index) => {
    const match = CONFLICT_NOTE.exec(line);
    return match ? [{ index, date: match[1] }] : [];
  });
  notes.sort((a, b) => b.date.localeCompare(a.date) || b.index - a.index);
  const kept = new Set(notes.slice(0, MAX_CONFLICT_NOTES).map((note) => note.index));
  return lines.flatMap((line, index) => {
    if (!CONFLICT_NOTE.test(line)) return [line];
    return kept.has(index) ? [[...line].slice(0, 500).join('')] : [];
  }).join('\n');
}

// ── Access and versions ────────────────────────────────────────────────────

export const MAX_MEMORY_ACCESS_PAGES = 1_000;
export const MEMORY_HISTORY_VERSIONS = 5;
export const MEMORY_HISTORY_DAYS = 30;
export const MEMORY_HISTORY_DIR = 'history';
const DAY_MS = 86_400_000;

const isTimestamp = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const isFileStamp = openRecord({ mtimeMs: isTimestamp, hash: matching(/^[a-f0-9]{64}$/) });
type MemoryFileStamp = Checked<typeof isFileStamp>;

const MEMORY_ACCESS_FIELDS = {
  reads: isTimestamp,
  writes: isTimestamp,
  lastRead: optional(isTimestamp),
  lastWrite: optional(isTimestamp),
  lastAgentWrite: optional(isTimestamp),
  lastWriter: optional(textUpTo(100)),
  lastClubhouseWrite: optional(isFileStamp),
  observed: optional(isFileStamp),
};
const isMemoryAccess = openRecord(MEMORY_ACCESS_FIELDS);
export type MemoryAccess = Checked<typeof isMemoryAccess>;

export function memoryAccessPath(root: string = getDispatcherMemoryPath()): string {
  return path.join(path.dirname(root), 'memory-access.json');
}

export function relativeMemoryPage(file: string, root: string = getDispatcherMemoryPath()): string {
  return path.relative(root, file).split(path.sep).join('/');
}

function hashMemory(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export async function readMemoryAccess(root?: string): Promise<Record<string, MemoryAccess>> {
  const text = await readIfExists(memoryAccessPath(root));
  if (text === null) return {};
  return parseMemoryAccess(text);
}

/** The access record's pages from its file text. Throws on a record that isn't valid. */
export function parseMemoryAccess(text: string): Record<string, MemoryAccess> {
  const raw: unknown = JSON.parse(text);
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.pages)) throw new Error('Invalid memory access record.');
  const pages: Record<string, MemoryAccess> = {};
  for (const [page, value] of Object.entries(raw.pages)) {
    if (!isMemoryAccess(value)) throw new Error('Invalid memory access record.');
    pages[page] = copyFields(MEMORY_ACCESS_FIELDS, value);
  }
  return pages;
}

async function updateMemoryAccess(page: string, update: (entry: MemoryAccess) => MemoryAccess, root?: string, precondition?: CommitPrecondition): Promise<void> {
  const file = memoryAccessPath(root);
  await withPageLock(file, async () => {
    precondition?.check();
    const pages = await readMemoryAccess(root);
    pages[page] = update(pages[page] ?? { reads: 0, writes: 0 });
    const kept = Object.entries(pages).sort((a, b) => Math.max(b[1].lastRead ?? 0, b[1].lastWrite ?? 0)
      - Math.max(a[1].lastRead ?? 0, a[1].lastWrite ?? 0) || Number(b[0] === page) - Number(a[0] === page)).slice(0, MAX_MEMORY_ACCESS_PAGES);
    precondition?.check();
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await replaceFile(file, `${JSON.stringify({ version: 1, pages: Object.fromEntries(kept) })}\n`, undefined, precondition);
  });
}

export function recordMemoryRead(page: string, root?: string, now: number = Date.now()): Promise<void> {
  return withMemoryWork(() => recordMemoryReadNow(page, root, now));
}

async function recordMemoryReadNow(page: string, root: string | undefined, now: number): Promise<void> {
  // Snapshot evidence must not consume the bounded active-page access pool or
  // evict metadata used by upkeep. Readers pass confined canonical paths.
  if (page.replace(/\\/g, '/').toLowerCase().startsWith(`${MEMORY_HISTORY_DIR}/`)) return;
  await updateMemoryAccess(page, (entry) => ({ ...entry, lastRead: now, reads: Math.min(entry.reads + 1, Number.MAX_SAFE_INTEGER) }), root);
}

async function historyFiles(dir: string): Promise<string[]> {
  const entries = await orIfMissing(fsp.readdir(dir, { withFileTypes: true }), []);
  return entries.filter((e) => e.isFile() && /^\d{13}-[a-f0-9]+\.md$/.test(e.name)).map((e) => e.name).sort();
}

async function historyPath(page: string, root: string = getDispatcherMemoryPath()): Promise<string> {
  const { resolveMemoryPage } = await import('./dispatcher-memory-reader');
  return path.dirname(await resolveMemoryPage(`${MEMORY_HISTORY_DIR}/${page}/snapshot.md`, root, true));
}

async function prunePageHistory(dir: string, now: number, precondition?: CommitPrecondition): Promise<void> {
  const files = await historyFiles(dir);
  const recent = files.filter((name) => now - Number(name.slice(0, 13)) <= MEMORY_HISTORY_DAYS * DAY_MS);
  const kept = new Set(recent.slice(-MEMORY_HISTORY_VERSIONS));
  for (const name of files) {
    if (kept.has(name)) continue;
    precondition?.check();
    await fsp.rm(path.join(dir, name));
  }
}

async function rememberVersion(page: string, text: string, root: string, now: number, precondition?: CommitPrecondition): Promise<void> {
  if (page.startsWith(`${MEMORY_HISTORY_DIR}/`)) throw new Error('History cannot contain history.');
  precondition?.check();
  const dir = await historyPath(page, root);
  precondition?.check();
  const files = await historyFiles(dir);
  const last = files[files.length - 1];
  if (!last || await readIfExists(path.join(dir, last)) !== text) {
    const at = Math.max(Math.floor(now), last ? Number(last.slice(0, 13)) + 1 : 0);
    precondition?.check();
    await fsp.mkdir(dir, { recursive: true });
    await replaceFile(path.join(dir, `${String(at).padStart(13, '0')}-${randomBytes(8).toString('hex')}.md`), text, undefined, precondition);
  }
  precondition?.check();
  await prunePageHistory(dir, now, precondition);
}

export function pruneMemoryHistory(root: string = getDispatcherMemoryPath(), now: number = Date.now()): Promise<void> {
  return withMemoryWork(() => pruneMemoryHistoryNow(root, now));
}

async function pruneMemoryHistoryNow(root: string, now: number): Promise<void> {
  const { resolveMemoryPage } = await import('./dispatcher-memory-reader');
  await resolveMemoryPage(`${MEMORY_HISTORY_DIR}/snapshot.md`, root, true);
  const walk = async (dir: string): Promise<void> => {
    const entries = await orIfMissing(fsp.readdir(dir, { withFileTypes: true }), []);
    await prunePageHistory(dir, now);
    for (const entry of entries) if (entry.isDirectory()) await walk(path.join(dir, entry.name));
  };
  await walk(path.join(root, MEMORY_HISTORY_DIR));
}

export function moveMemoryHistory(from: string, to: string, root: string = getDispatcherMemoryPath()): Promise<void> {
  return withMemoryWork(() => moveMemoryHistoryNow(from, to, root));
}

async function moveMemoryHistoryNow(from: string, to: string, root: string): Promise<void> {
  const source = await historyPath(from, root);
  const target = await historyPath(to, root);
  if (source === target) return;
  const files = await historyFiles(source);
  if (files.length) await fsp.mkdir(target, { recursive: true });
  for (const file of files) await fsp.rename(path.join(source, file), path.join(target, file));
  const current = await readIfExists(path.join(root, to));
  if (current !== null) await rememberVersion(to, current, root, Date.now());
  else await prunePageHistory(target, Date.now());
}

function sameStamp(a: MemoryFileStamp | undefined, b: MemoryFileStamp): boolean {
  // Some file systems round mtimes. The digest also catches edits within one timestamp tick.
  return !!a && Math.abs(a.mtimeMs - b.mtimeMs) < 1 && a.hash === b.hash;
}

/** Observe direct edits without rewriting the page. Unobserved legacy bytes have no recoverable prior version. */
export function observeMemoryPage(page: string, root: string = getDispatcherMemoryPath(), now: number = Date.now()): Promise<void> {
  return withMemoryWork(() => observeMemoryPageNow(page, root, now));
}

async function observeMemoryPageNow(page: string, root: string, now: number): Promise<void> {
  const realRoot = await fsp.realpath(root);
  await withPageLock(`write:${path.join(realRoot, page)}`, async () => {
    const text = await readIfExists(path.join(root, page));
    if (text === null) return;
    const stat = await fsp.stat(path.join(root, page));
    const stamp = { mtimeMs: stat.mtimeMs, hash: hashMemory(text) };
    const entry = (await readMemoryAccess(root))[page];
    if (sameStamp(entry?.observed, stamp)) return;
    await rememberVersion(page, text, root, now);
    await updateMemoryAccess(page, (current) => ({
      ...current, observed: stamp,
      ...(!sameStamp(current.lastClubhouseWrite, stamp) && {
        lastWrite: stat.mtimeMs,
        lastAgentWrite: entry?.observed ? now : page.startsWith('topics/') ? topicUpdatedAt(parseTopicPage(text), stat.mtimeMs, now) : stat.mtimeMs,
        lastWriter: 'agent direct',
        writes: Math.min(current.writes + 1, Number.MAX_SAFE_INTEGER),
      }),
    }), root);
  });
}

export interface MemoryWriteOptions {
  /** Link repairs and archive moves are not changes to the facts. */
  preserveFreshness?: boolean;
  timestamps?: { atimeMs: number; mtimeMs: number };
}

/** All Clubhouse page writes: previous bytes, stamped topics, bounded metadata and a current snapshot. */
export function memoryWrite(
  page: string, content: string | ((previous: string | null) => string), reason: string, root: string = getDispatcherMemoryPath(), options: MemoryWriteOptions = {},
): Promise<string> {
  return withMemoryWork(() => memoryWriteNow(page, content, reason, root, options));
}

async function memoryWriteNow(
  page: string, content: string | ((previous: string | null) => string), reason: string, root: string, options: MemoryWriteOptions,
  precondition?: CommitPrecondition,
): Promise<string> {
  if (reason.length > 80) throw new Error('Memory write reason is too long.');
  const { resolveMemoryPage, MemoryReadError } = await import('./dispatcher-memory-reader');
  precondition?.check();
  await fsp.mkdir(root, { recursive: true });
  const file = await resolveMemoryPage(page, root, true);
  const relative = relativeMemoryPage(file, await fsp.realpath(root));
  const kind = relative.toLowerCase();
  if (kind.startsWith(`${MEMORY_HISTORY_DIR}/`)) throw new MemoryReadError('Memory history is read only.');
  if (reason === 'agent tool' && kind.startsWith('archive/')) throw new MemoryReadError('Archived memory is read only.');
  return withPageLock(`write:${file}`, async () => {
    precondition?.check();
    const previous = await readIfExists(file);
    const text = typeof content === 'function' ? content(previous) : content;
    if (reason === 'agent tool' && kind.startsWith('topics/') && !parseTopicPage(text)) {
      throw new MemoryReadError('Topic pages need Status and Source headers, then a blank line and the body.');
    }
    const stat = previous === null ? null : await fsp.stat(file);
    const now = Date.now();
    precondition?.check();
    const entry = (await readMemoryAccess(root))[relative];
    const previousStamp = stat && previous !== null ? { mtimeMs: stat.mtimeMs, hash: hashMemory(previous) } : undefined;
    const direct = previousStamp && !sameStamp(entry?.observed ?? entry?.lastClubhouseWrite, previousStamp);
    if (reason === 'agent tool' && kind.startsWith('agents/')) {
      const before = parseAgentPage(previous ?? '');
      const after = parseAgentPage(text);
      if (before.card !== after.card) throw new Error('Only the agent and the user may change its Card. Keep the card and edit only Notes.');
    }
    let next = kind === 'index.md' ? capIndex(text) : text;
    const topic = kind.startsWith('topics/') ? parseTopicPage(next) : null;
    if (topic && !options.preserveFreshness) {
      const before = previous === null ? null : parseTopicPage(previous);
      const headerLines = [...(topic.headerLines ?? before?.headerLines ?? [])];
      for (const line of before?.headerLines ?? []) {
        const key = /^([^:]+):/.exec(line)?.[1];
        if (key && TOPIC_KEYS.includes(key as typeof TOPIC_KEYS[number])) continue;
        if (!headerLines.includes(line) && (!key || !headerLines.some((header) => header.startsWith(`${key}:`)))) headerLines.push(line);
      }
      next = renderTopicPage({ ...topic, headerLines, created: before?.created ?? topic.created ?? new Date(now).toISOString(),
        updated: new Date(now).toISOString(), body: boundConflictNotes(topic.body) });
    } else if (kind.startsWith('agents/')) {
      const notes = /^## Notes[ \t]*$/m.exec(next);
      if (notes) {
        const start = notes.index + notes[0].length;
        next = next.slice(0, start) + boundConflictNotes(next.slice(start));
      }
    } else next = boundConflictNotes(next);
    if (previous !== null) await rememberVersion(relative, previous, root, now, precondition);
    if (next !== previous) {
      precondition?.check();
      await fsp.mkdir(path.dirname(file), { recursive: true });
      const timestamps = options.timestamps ?? (options.preserveFreshness && stat ? stat : undefined);
      await replaceFile(file, next, undefined, timestamps ? {
        prepare: precondition?.prepare ?? (async (): Promise<void> => undefined),
        check: precondition?.check ?? ((): void => undefined),
        beforeWrite: precondition?.beforeWrite,
        // Stamp only our staged page, so a later external edit keeps its own freshness.
        staged: (tmpPath): void => {
          fs.utimesSync(tmpPath, timestamps.atimeMs / 1000, timestamps.mtimeMs / 1000);
        },
      } : precondition);
    }
    precondition?.check();
    const written = await fsp.stat(file);
    const stamp = { mtimeMs: written.mtimeMs, hash: hashMemory(next) };
    await rememberVersion(relative, next, root, now + 1, precondition);
    await updateMemoryAccess(relative, (current) => ({
      ...current, lastWrite: now, lastWriter: reason === 'agent tool' ? reason : `clubhouse:${reason}`,
      lastClubhouseWrite: stamp, observed: stamp, writes: Math.min(current.writes + 1, Number.MAX_SAFE_INTEGER),
      ...(direct && previousStamp && { lastAgentWrite: entry?.observed ? now
        : relative.startsWith('topics/') ? topicUpdatedAt(parseTopicPage(previous!), previousStamp.mtimeMs, now) : previousStamp.mtimeMs }),
      ...(reason === 'agent tool' && { lastAgentWrite: now }),
    }), root, precondition);
    return next;
  });
}
