/**
 * The Dispatcher inspector's reads (#3912), for Dispatcher debug only:
 *
 * - each role's instructions file for every CLI, with the saved and the
 *   running CLI marked, and each role's session start;
 * - the skills installed in each role's active CLI skills folder;
 * - the memory index and one page at a time, with the memory reader's naming
 *   rules and caps, without recording a read;
 * - the memory access record (#3219), most recent first.
 *
 * Read-only: nothing here writes, deletes or regenerates. Every read stays in
 * the Dispatcher's own folders, memory included: each path part below a
 * folder is checked with lstat and a link anywhere is refused; a file with
 * more than one hard link is refused; files are opened without following
 * links and checked by fstat to be the plain file lstat saw; and no file is
 * read past its cap, however it grows. Content never goes to logs or
 * telemetry: callers log codes and counts.
 *
 * The gate is main's own: assertDispatcherDebugOn reads the saved
 * experimental settings, where a build that isn't preview-eligible reads the
 * flag as off.
 */
import { constants, type BigIntStats } from 'fs';
import { sameExactFileIdentity, statTimeMilliseconds } from '../../util/exact-file-identity';
import * as fsp from 'fs/promises';
import * as path from 'path';
import type { DispatcherRole } from '../../../shared/dispatcher-behavior';
import type {
  InspectorControllerHelper, InspectorFile, InspectorFileError, InspectorHelpersAndScribes,
  InspectorHelperStatus, InspectorInstructionFile, InspectorInstructions, InspectorMemoryAccess,
  InspectorMemoryIndex, InspectorMemoryPage, InspectorMemoryPageEntry, InspectorRoleSession,
  InspectorScribeDetail, InspectorScribeEpisode, InspectorScribePassHelper, InspectorScribeSpend,
  InspectorScribeSummary, InspectorSessions, InspectorSkill, InspectorSkills,
} from '../../../shared/dispatcher-inspector';
import type { DurableAgentConfig } from '../../../shared/types';
import type { ScribeEpisode, ScribeRecord } from '../scribe/scribe-types';
import { MANAGED_SKILLS_MANIFEST, skillsFolderOf } from '../../../shared/skills-folder';
import { DISPATCHER_DEBUG_FLAG } from '../../../shared/types';
import type { OrchestratorProvider } from '../../orchestrators/types';
import { getSettings as getExperimentalSettings, savedSettingsUnreadable } from '../experimental-settings';
import {
  boundedMemoryText, listMemoryPages, MAX_MEMORY_PAGE_CHARS, MemoryReadError, resolveMemoryPage,
} from './dispatcher-memory-reader';
import { capIndex, memoryAccessPath, parseMemoryAccess, parseTopicPage } from './dispatcher-memory';

/** An instructions file's content at most. The built-in part is 16 KB; the rest is the person's text and the memory lookup. */
export const MAX_INSTRUCTIONS_BYTES = 256 * 1024;
/** A SKILL.md's content at most. */
export const MAX_SKILL_BYTES = 256 * 1024;
/** Skill folders listed per role at most. */
export const MAX_SKILLS_LISTED = 100;
/** The managed-skills manifest is a short list of names. */
const MAX_MANIFEST_BYTES = 64 * 1024;
/**
 * A memory page's bytes read at most: enough for the reader's 64,000-char cap
 * in any UTF-8 text. The rest of a longer page is never read.
 */
export const MAX_MEMORY_PAGE_BYTES = MAX_MEMORY_PAGE_CHARS * 4;
/** The access record holds at most 1,000 pages. */
export const MAX_ACCESS_RECORD_BYTES = 2 * 1024 * 1024;
/** Access entries returned at most. */
export const MAX_ACCESS_ENTRIES = 200;
/** Controller generic helpers listed at most. */
export const MAX_HELPERS_LISTED = 100;
/** Scribe pass helpers returned in scribe detail at most (newest first). */
export const MAX_PASS_HELPERS_LISTED = MAX_HELPERS_LISTED;
/** Disposed generic helpers stay in the debug listing while disposed within this window (30 minutes). */
export const RECENT_DISPOSED_HELPER_WINDOW_MS = 30 * 60_000;
/** Scribes listed at most. */
export const MAX_SCRIBES_LISTED = 100;
/** Recent episodes returned for a scribe debug panel at most. */
export const MAX_RECENT_EPISODES = 20;

const SAFE_SCRIBE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const ROLES: readonly DispatcherRole[] = ['work', 'chat'];

/** Why a request was refused. The code is all that leaves main. */
export type InspectorErrorCode = 'debug_off' | 'invalid_request' | 'missing' | 'no_agent' | InspectorFileError;

export class InspectorError extends Error {
  constructor(readonly code: InspectorErrorCode) {
    super(`dispatcher_inspector:${code}`);
  }
}

/** Snapshot of one controller helper from helper-index plus live registry state (#4757). */
export interface InspectorHelperSourceEntry {
  config: DurableAgentConfig;
  controllerHelper: true;
  running: boolean;
  runningProvider: string | null;
  startedAt: number | null;
}

/** Read-only scribe data source injected into InspectorContext (#4757). */
export interface InspectorScribeDataSource {
  listScribes: () => Promise<ScribeRecord[]>;
  getScribe: (scribeId: string) => Promise<ScribeRecord | null>;
  /** Fast in-memory open-findings count for polled list views (never scans JSONL). */
  getOpenFindingsCount?: (scribeId: string) => Promise<number>;
  /** Full counts (raw events, episodes, open findings) used on demand by `inspectScribeDetail`. */
  getCounts: (scribeId: string) => Promise<{ rawEventCount: number; episodeCount: number; openFindingsCount: number }>;
  readRecentEpisodes: (scribeId: string, limit: number) => Promise<ScribeEpisode[]>;
  isAgentRunning?: (agentId: string) => boolean;
  /** Active in-process Scribe pass-helper tracker (#4755, #4757). */
  isTrackedScribePassHelper?: (agentId: string) => boolean;
}

/** Where the Dispatcher's files are and which CLI each role uses. Injected so tests need no app. */
export interface InspectorContext {
  folders: Record<DispatcherRole, string>;
  /** The memory folder, inside the work folder. */
  memoryRoot: string;
  providers: readonly OrchestratorProvider[];
  /** A role's saved and running CLI and its session start. */
  session: (role: DispatcherRole) => InspectorRoleSession;
  /** Controller helpers (generic helpers and scribe pass helpers), read-only (#4757). */
  listControllerHelpers?: () => Promise<InspectorHelperSourceEntry[]>;
  /** Scribe store reads, read-only (#4757). */
  scribeData?: InspectorScribeDataSource;
  /** Clock for recency filtering; defaults to Date.now. */
  now?: () => number;
}

// ── Gate ───────────────────────────────────────────────────────────────────

/** Dispatcher debug as main reads it: preview-only, so off in a stable build, and off while the file can't be read. */
export function isDispatcherDebugOn(): boolean {
  return !savedSettingsUnreadable() && getExperimentalSettings()[DISPATCHER_DEBUG_FLAG] === true;
}

export function assertDispatcherDebugOn(): void {
  if (!isDispatcherDebugOn()) throw new InspectorError('debug_off');
}

// ── Confined file access ──────────────────────────────────────────────────

const FILE_ERRORS: readonly string[] = ['link', 'not_file', 'too_large', 'changed', 'hard_link', 'outside', 'unreadable'];

function fileErrorCode(err: unknown): InspectorFileError {
  if (err instanceof InspectorError && FILE_ERRORS.includes(err.code)) return err.code as InspectorFileError;
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === 'ELOOP' || code === 'EMLINK') return 'link';
  return 'unreadable';
}

/** Any failure as an InspectorError, keeping a request-level code. */
function asInspectorError(err: unknown): InspectorError {
  return err instanceof InspectorError ? err : new InspectorError(fileErrorCode(err));
}

function relativeInside(root: string, target: string): string[] | null {
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const parts = rel.split(path.sep);
  return parts.includes('..') ? null : parts;
}

/**
 * The path of `target` under `root`'s real path and its lstat, walking down
 * part by part. Null when a part is missing. Throws an InspectorError for a
 * link or a non-folder in the way, or a target outside `root`.
 */
async function confinedLstat(root: string, target: string): Promise<{ real: string; stat: BigIntStats } | null> {
  const parts = relativeInside(path.resolve(root), path.resolve(target));
  if (!parts) throw new InspectorError('outside');
  let realRoot: string;
  try { realRoot = await fsp.realpath(root); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  let current = realRoot;
  let stat: BigIntStats | undefined;
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    try { stat = await fsp.lstat(current, { bigint: true }); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR') return null;
      throw err;
    }
    if (stat.isSymbolicLink()) throw new InspectorError('link');
    if (i < parts.length - 1 && !stat.isDirectory()) throw new InspectorError('not_file');
  }
  return { real: current, stat: stat! };
}

/** Tests only: runs between the checks and the open, to change the file in that window. */
let beforeOpenHook: ((file: string) => Promise<void> | void) | null = null;
export function _setBeforeOpenHookForTesting(hook: typeof beforeOpenHook): void {
  beforeOpenHook = hook;
}

/** Up to `cap` bytes of a plain file, opened without following links and checked to be the single-link file lstat saw. */
async function readCapped(real: string, before: BigIntStats, cap: number): Promise<{ content: string; truncated: boolean }> {
  if (beforeOpenHook) await beforeOpenHook(real);
  // O_NOFOLLOW doesn't exist on Windows; the dev/ino check below still catches a swap there.
  const file = await fsp.open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await file.stat({ bigint: true });
    if (!opened.isFile() || !sameExactFileIdentity(opened, before)) throw new InspectorError('changed');
    if (opened.nlink > 1n) throw new InspectorError('hard_link');
    // Sized from the open file, so growth after the lstat is cut at the cap too.
    const want = Number(opened.size < BigInt(cap) ? opened.size : BigInt(cap));
    const buffer = Buffer.alloc(want);
    let read = 0;
    while (read < want) {
      const { bytesRead } = await file.read(buffer, read, want - read, read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    const truncated = opened.size > BigInt(cap);
    // A cut inside a character drops that character rather than showing a broken one.
    const content = new TextDecoder('utf-8').decode(buffer.subarray(0, read), { stream: truncated });
    return { content, truncated };
  } finally {
    await file.close();
  }
}

/** A plain single-link file inside `root`, or null when it isn't there. Throws InspectorErrors. */
async function readConfined(root: string, target: string, cap: number, withContent = true): Promise<{
  stat: BigIntStats; content?: string; truncated?: boolean;
} | null> {
  const found = await confinedLstat(root, target);
  if (!found) return null;
  if (!found.stat.isFile()) throw new InspectorError('not_file');
  if (found.stat.nlink > 1n) throw new InspectorError('hard_link');
  if (!withContent) return { stat: found.stat };
  return { stat: found.stat, ...await readCapped(found.real, found.stat, cap) };
}

/** A file inside `root`, with content unless `withContent` is false. Never throws: a refusal is in the result. */
async function inspectFile(root: string, target: string, cap: number, withContent = true): Promise<InspectorFile> {
  try {
    const read = await readConfined(root, target, cap, withContent);
    if (!read) return { path: target, exists: false };
    return {
      path: target, exists: true, size: Number(read.stat.size), mtimeMs: statTimeMilliseconds(read.stat.mtimeNs),
      ...(read.content !== undefined && { content: read.content }),
      ...(read.truncated && { truncated: true }),
    };
  } catch (err) {
    // telemetry-exempt: the refusal is returned as a code; callers log codes only
    const error = fileErrorCode(err);
    // Outside the folder nothing was looked at; any other refusal means something is there.
    return { path: target, exists: error !== 'outside', error };
  }
}

// ── Sessions and instructions ─────────────────────────────────────────────

function sessions(ctx: InspectorContext): InspectorSessions {
  return { work: ctx.session('work'), chat: ctx.session('chat') };
}

/** Every CLI's instructions file in each role's folder, marked by the saved and running CLI. */
export async function inspectInstructions(ctx: InspectorContext): Promise<InspectorInstructions> {
  const current = sessions(ctx);
  const files: InspectorInstructionFile[] = [];
  for (const role of ROLES) {
    const folder = ctx.folders[role];
    const { saved, running } = current[role];
    for (const provider of ctx.providers) {
      if (!provider.instructionsPathOf) continue;
      let file: InspectorFile;
      try { file = await inspectFile(folder, provider.instructionsPathOf(folder), MAX_INSTRUCTIONS_BYTES); } catch {
        // telemetry-exempt: a CLI that can't name its file is shown as unavailable; the rest still load
        file = { path: '', exists: false, error: 'unreadable' };
      }
      files.push({
        ...file, role, provider: provider.id,
        active: provider.id === (running ?? saved), saved: provider.id === saved, running: provider.id === running,
      });
    }
  }
  return { sessions: current, files };
}

// ── Skills ─────────────────────────────────────────────────────────────────

/** The skills folder of the CLI the role works from: the running one, else the saved one. */
function skillsRootFor(ctx: InspectorContext, role: DispatcherRole): string | null {
  const { saved, running } = ctx.session(role);
  const id = running ?? saved;
  const provider = id ? ctx.providers.find((p) => p.id === id) : undefined;
  if (!provider) return null;
  return path.join(ctx.folders[role], ...skillsFolderOf(provider.conventions).split('/'));
}

function plainName(name: unknown): name is string {
  return typeof name === 'string' && !!name && name.length <= 200 && name === path.basename(name)
    && !/[\\/:\0]/.test(name) && name !== '.' && name !== '..';
}

async function managedNames(folder: string, root: string): Promise<Set<string>> {
  const manifest = await inspectFile(folder, path.join(root, MANAGED_SKILLS_MANIFEST), MAX_MANIFEST_BYTES);
  if (!manifest.content || manifest.truncated) return new Set();
  try {
    const raw = JSON.parse(manifest.content);
    return new Set(Array.isArray(raw?.skills) ? raw.skills.filter(plainName) : []);
  } catch {
    // telemetry-exempt: a manifest that isn't JSON names no skills; the folders are still listed
    return new Set();
  }
}

/** One role's skills, without content. Throws an InspectorError when its folder can't be listed. */
async function roleSkills(ctx: InspectorContext, role: DispatcherRole): Promise<{ skills: InspectorSkill[]; truncated: boolean }> {
  const root = skillsRootFor(ctx, role);
  if (!root) return { skills: [], truncated: false };
  const folder = ctx.folders[role];
  const found = await confinedLstat(folder, root);
  if (!found) return { skills: [], truncated: false };
  if (!found.stat.isDirectory()) throw new InspectorError('not_file');
  const listed = await fsp.readdir(found.real, { withFileTypes: true });
  // readdir follows a link swapped in after the check: look again, and list nothing if it isn't the same folder.
  const after = await fsp.lstat(found.real, { bigint: true });
  if (after.isSymbolicLink() || !after.isDirectory() || !sameExactFileIdentity(after, found.stat)) {
    throw new InspectorError('changed');
  }
  const managed = await managedNames(folder, root);
  const entries = listed.filter((e) => e.isDirectory() && !e.isSymbolicLink() && plainName(e.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  const skills: InspectorSkill[] = [];
  for (const entry of entries.slice(0, MAX_SKILLS_LISTED)) {
    // Each entry is checked again from the folder down; a link or a swap drops it.
    const file = await inspectFile(folder, path.join(root, entry.name, 'SKILL.md'), MAX_SKILL_BYTES, false);
    if (!file.exists || file.error === 'link' || file.error === 'outside' || file.error === 'changed') continue;
    skills.push({
      role, name: entry.name, path: file.path, managed: managed.has(entry.name),
      ...(file.size !== undefined && { size: file.size }),
      ...(file.mtimeMs !== undefined && { mtimeMs: file.mtimeMs }),
      ...(file.error && { error: file.error }),
    });
  }
  return { skills, truncated: entries.length > MAX_SKILLS_LISTED };
}

/** The skills in each role's CLI skills folder, without content. One role's failure leaves the other listed. */
export async function inspectSkills(ctx: InspectorContext): Promise<InspectorSkills> {
  const skills: InspectorSkill[] = [];
  const errors: Partial<Record<DispatcherRole, InspectorFileError>> = {};
  let truncated = false;
  for (const role of ROLES) {
    try {
      const listed = await roleSkills(ctx, role);
      skills.push(...listed.skills);
      truncated ||= listed.truncated;
    } catch (err) {
      // telemetry-exempt: shown per role by code; the caller's log has the counts
      errors[role] = fileErrorCode(err);
    }
  }
  return { skills, ...(truncated && { truncated: true }), ...(Object.keys(errors).length > 0 && { errors }) };
}

/** One skill's SKILL.md, from the role's CLI skills folder. */
export async function inspectSkill(ctx: InspectorContext, role: DispatcherRole, name: string): Promise<InspectorFile> {
  if (!ROLES.includes(role) || !plainName(name)) throw new InspectorError('invalid_request');
  const root = skillsRootFor(ctx, role);
  if (!root) throw new InspectorError('no_agent');
  const file = await inspectFile(ctx.folders[role], path.join(root, name, 'SKILL.md'), MAX_SKILL_BYTES);
  if (!file.exists) throw new InspectorError('missing');
  return file;
}

// ── Memory ─────────────────────────────────────────────────────────────────

/** The memory reader's refusal as a code; its message names the page, so it isn't passed on. */
function readErrorCode(err: MemoryReadError): InspectorErrorCode {
  if (/no memory page/.test(err.message)) return 'missing';
  if (/links/.test(err.message)) return 'link';
  if (/is not a page/.test(err.message)) return 'not_file';
  return 'invalid_request';
}

/** The memory folder's real path, or null when there is none. Refuses a memory folder that is a link. */
async function memoryRealRoot(ctx: InspectorContext): Promise<string | null> {
  const found = await confinedLstat(ctx.folders.work, ctx.memoryRoot);
  if (!found) return null;
  if (!found.stat.isDirectory()) throw new InspectorError('not_file');
  return found.real;
}

/** index.md and the pages, with the memory reader's caps (8 KB index, 64,000 chars, 300 pages). Records no read. */
export async function inspectMemoryIndex(ctx: InspectorContext): Promise<InspectorMemoryIndex> {
  try {
    const root = await memoryRealRoot(ctx);
    if (!root) return { exists: false, indexExists: false, text: '', pages: [] };
    const listing = await listMemoryPages(root);
    const pages: InspectorMemoryPageEntry[] = [];
    for (const page of listing.pages) {
      try {
        const stat = await fsp.lstat(path.join(root, ...page.split('/')));
        pages.push(stat.isFile() ? { page, size: stat.size, mtimeMs: stat.mtimeMs } : { page });
      } catch {
        // telemetry-exempt: a page gone since the listing is shown without its size
        pages.push({ page });
      }
    }
    const index = await readConfined(root, path.join(root, 'index.md'), MAX_MEMORY_PAGE_BYTES);
    const shaped = index ? boundedMemoryText(capIndex(index.content ?? '')) : { text: '' };
    return {
      exists: true, indexExists: !!index, text: shaped.text, pages,
      ...(shaped.truncated && { truncated: true }),
      ...(listing.truncated && { pagesTruncated: true }),
    };
  } catch (err) {
    throw asInspectorError(err);
  }
}

/** One memory page, by the memory reader's naming rules and caps, with a topic's Created and Updated (#3218). Records no read. */
export async function inspectMemoryPage(ctx: InspectorContext, page: string): Promise<InspectorMemoryPage> {
  if (typeof page !== 'string' || !page.trim() || page.length > 500) throw new InspectorError('invalid_request');
  try {
    const root = await memoryRealRoot(ctx);
    if (!root) throw new InspectorError('missing');
    let target: string;
    try { target = await resolveMemoryPage(page, root); } catch (err) {
      throw err instanceof MemoryReadError ? new InspectorError(readErrorCode(err)) : err;
    }
    const read = await readConfined(root, target, MAX_MEMORY_PAGE_BYTES);
    if (!read) throw new InspectorError('missing');
    const name = path.relative(root, target).split(path.sep).join('/');
    const shaped = boundedMemoryText(read.content ?? '');
    const topic = name.startsWith('topics/') ? parseTopicPage(shaped.text) : null;
    return {
      page: name, text: shaped.text, size: Number(read.stat.size), mtimeMs: statTimeMilliseconds(read.stat.mtimeNs),
      ...((shaped.truncated || read.truncated) && { truncated: true }),
      ...(topic?.created !== undefined && { created: topic.created }),
      ...(topic?.updated !== undefined && { updated: topic.updated }),
    };
  } catch (err) {
    throw asInspectorError(err);
  }
}

/** The access record (#3219), most recent first, at most MAX_ACCESS_ENTRIES pages, with each role's session start. */
export async function inspectMemoryAccess(ctx: InspectorContext): Promise<InspectorMemoryAccess> {
  const current = sessions(ctx);
  const none: InspectorMemoryAccess = { sessions: current, entries: [], total: 0 };
  const file = await inspectFile(ctx.folders.work, memoryAccessPath(ctx.memoryRoot), MAX_ACCESS_RECORD_BYTES);
  if (!file.exists) return none;
  if (file.error) return { ...none, error: file.error };
  if (file.truncated) return { ...none, error: 'too_large' };
  let pages: ReturnType<typeof parseMemoryAccess>;
  try { pages = parseMemoryAccess(file.content ?? ''); } catch {
    // telemetry-exempt: shown as an invalid record; the caller logs the code
    return { ...none, error: 'invalid' };
  }
  const recent = (e: { lastRead?: number; lastWrite?: number }) => Math.max(e.lastRead ?? 0, e.lastWrite ?? 0);
  const all = Object.entries(pages).sort((a, b) => recent(b[1]) - recent(a[1]) || a[0].localeCompare(b[0]));
  const entries = all.slice(0, MAX_ACCESS_ENTRIES).map(([page, e]) => ({
    page, reads: e.reads, writes: e.writes,
    ...(e.lastRead !== undefined && { lastRead: e.lastRead }),
    ...(e.lastWrite !== undefined && { lastWrite: e.lastWrite }),
    ...(e.lastWriter !== undefined && { lastWriter: e.lastWriter }),
  }));
  return { sessions: current, entries, total: all.length, ...(all.length > MAX_ACCESS_ENTRIES && { truncated: true }) };
}

// ── Controller helpers & scribes (#4757) ──────────────────────────────────

function helperStatus(entry: InspectorHelperSourceEntry): InspectorHelperStatus {
  if (entry.running) return 'running';
  if (entry.config.disposedAt) return 'disposed';
  return 'sleeping';
}

function toControllerHelper(entry: InspectorHelperSourceEntry): InspectorControllerHelper {
  return {
    agentId: entry.config.id,
    name: entry.config.name,
    status: helperStatus(entry),
    provider: entry.runningProvider ?? entry.config.orchestrator ?? null,
    model: entry.config.model ?? null,
    effort: entry.config.effort ?? null,
    ...(entry.config.targetProjectPath && { targetProjectPath: entry.config.targetProjectPath }),
    createdAt: entry.config.createdAt,
    ...(entry.config.disposedAt && { disposedAt: entry.config.disposedAt }),
    startedAt: entry.startedAt,
  };
}

function emptyInspectorSpend(): InspectorScribeSpend {
  return {
    inputTokens: null,
    cachedInputTokens: null,
    cacheWriteTokens: null,
    outputTokens: null,
    reasoningTokens: null,
    turns: 0,
  };
}

function cloneSpend(spend: ScribeRecord['spend'] | undefined): InspectorScribeSpend {
  if (!spend) return emptyInspectorSpend();
  return {
    inputTokens: spend.inputTokens,
    cachedInputTokens: spend.cachedInputTokens,
    cacheWriteTokens: spend.cacheWriteTokens,
    outputTokens: spend.outputTokens,
    reasoningTokens: spend.reasoningTokens,
    turns: spend.turns,
  };
}

/** Extract pass number from `scribe-<scribeId>-p<N>`, or null when the name doesn't match. */
function parseScribePassNumber(helperName: string, scribeId: string): number | null {
  const prefix = `scribe-${scribeId}-p`;
  if (!helperName.startsWith(prefix)) return null;
  const suffix = helperName.slice(prefix.length);
  if (!/^\d+$/.test(suffix)) return null;
  const num = Number.parseInt(suffix, 10);
  return Number.isSafeInteger(num) ? num : null;
}

function toPassHelper(entry: InspectorHelperSourceEntry, pass: number | null): InspectorScribePassHelper {
  return {
    agentId: entry.config.id,
    name: entry.config.name,
    pass,
    status: helperStatus(entry),
    createdAt: entry.config.createdAt,
    ...(entry.config.disposedAt && { disposedAt: entry.config.disposedAt }),
    startedAt: entry.startedAt,
  };
}

function helperStatusRank(status: InspectorHelperStatus): number {
  if (status === 'running') return 0;
  if (status === 'sleeping') return 1;
  return 2;
}

function scribeStatusRank(scribe: InspectorScribeSummary): number {
  if (scribe.running) return 0;
  if (scribe.status === 'active') return 1;
  if (scribe.status === 'paused') return 2;
  return 3;
}

function timestampMs(iso: string | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function sortPassHelpers(list: InspectorScribePassHelper[]): InspectorScribePassHelper[] {
  return [...list].sort((a, b) =>
    helperStatusRank(a.status) - helperStatusRank(b.status)
    || (b.pass ?? -1) - (a.pass ?? -1)
    || timestampMs(b.createdAt) - timestampMs(a.createdAt)
    || a.agentId.localeCompare(b.agentId));
}

function buildScribeSummary(
  record: ScribeRecord,
  passEntries: InspectorHelperSourceEntry[],
  counts: { rawEventCount?: number; episodeCount?: number; openFindingsCount: number },
  isAgentRunning?: (agentId: string) => boolean,
  isTrackedScribePass?: (agentId: string) => boolean,
): { summary: InspectorScribeSummary; passHelpers: InspectorScribePassHelper[]; passHelpersTruncated: boolean } {
  const allPassHelpers = sortPassHelpers(
    passEntries.map((entry) => toPassHelper(entry, parseScribePassNumber(entry.config.name, record.id))),
  );
  const passHelpersTruncated = allPassHelpers.length > MAX_PASS_HELPERS_LISTED;
  const passHelpers = allPassHelpers.slice(0, MAX_PASS_HELPERS_LISTED);
  const runningPass = passHelpers.find((p) => p.status === 'running' || !!isTrackedScribePass?.(p.agentId)) ?? null;
  const boundRunning = record.helperAgentId
    ? (passHelpers.some((p) => p.agentId === record.helperAgentId && p.status === 'running')
      || !!isAgentRunning?.(record.helperAgentId)
      || !!isTrackedScribePass?.(record.helperAgentId))
    : false;
  const activeHelperAgentId = boundRunning && record.helperAgentId
    ? record.helperAgentId
    : runningPass?.agentId ?? null;
  const latestHelperAgentId = activeHelperAgentId
    ?? (record.helperAgentId || null)
    ?? passHelpers[0]?.agentId
    ?? null;
  const latestEntry = latestHelperAgentId
    ? passEntries.find((e) => e.config.id === latestHelperAgentId)
    : passEntries[0];

  const summary: InspectorScribeSummary = {
    scribeId: record.id,
    title: record.title?.trim() || record.id,
    status: record.status,
    running: activeHelperAgentId !== null,
    activeHelperAgentId,
    latestHelperAgentId,
    provider: record.provider ?? latestEntry?.runningProvider ?? latestEntry?.config.orchestrator ?? null,
    model: record.model ?? latestEntry?.config.model ?? null,
    effort: record.effort !== undefined ? record.effort : (latestEntry?.config.effort ?? null),
    expiresAt: record.expiresAt ?? null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    lastPass: record.lastPass,
    lastPassAt: record.lastPassAt ?? null,
    cursor: record.cursor,
    brief: record.brief ?? null,
    goals: record.goals ? [...record.goals] : [],
    workingNotes: record.workingNotes ?? null,
    ...(counts.rawEventCount !== undefined && { rawEventCount: counts.rawEventCount }),
    ...(counts.episodeCount !== undefined && { episodeCount: counts.episodeCount }),
    openFindingsCount: counts.openFindingsCount,
    spend: cloneSpend(record.spend),
  };
  return { summary, passHelpers, passHelpersTruncated };
}

function buildOrphanScribeSummary(
  entry: InspectorHelperSourceEntry,
  includeDetailCounts: boolean,
): { summary: InspectorScribeSummary; passHelpers: InspectorScribePassHelper[] } {
  const status = helperStatus(entry);
  const createdMs = timestampMs(entry.config.createdAt);
  const updatedMs = Math.max(createdMs, timestampMs(entry.config.disposedAt));
  const summary: InspectorScribeSummary = {
    scribeId: entry.config.id,
    title: entry.config.name,
    status: status === 'running' ? 'active' : status === 'disposed' ? 'stopped' : 'paused',
    running: status === 'running',
    activeHelperAgentId: status === 'running' ? entry.config.id : null,
    latestHelperAgentId: entry.config.id,
    provider: entry.runningProvider ?? entry.config.orchestrator ?? null,
    model: entry.config.model ?? null,
    effort: entry.config.effort ?? null,
    expiresAt: null,
    createdAt: createdMs,
    updatedAt: updatedMs,
    lastPass: 0,
    lastPassAt: null,
    cursor: 0,
    brief: null,
    goals: [],
    workingNotes: null,
    ...(includeDetailCounts && { rawEventCount: 0, episodeCount: 0 }),
    openFindingsCount: 0,
    spend: emptyInspectorSpend(),
  };
  return { summary, passHelpers: [toPassHelper(entry, null)] };
}

function isLiveOrRecentHelper(entry: InspectorHelperSourceEntry, nowMs: number): boolean {
  if (entry.running || !entry.config.disposedAt) return true;
  const disposedMs = timestampMs(entry.config.disposedAt);
  return disposedMs > 0 && nowMs - disposedMs <= RECENT_DISPOSED_HELPER_WINDOW_MS;
}

/** All live/recent controller generic helpers and scribes, read-only (#4757). */
export async function inspectHelpers(ctx: InspectorContext): Promise<InspectorHelpersAndScribes> {
  const nowMs = (ctx.now ?? Date.now)();
  const allEntries = (await ctx.listControllerHelpers?.()) ?? [];
  const controllerEntries = allEntries.filter((e) => e.controllerHelper === true);
  const records = (await ctx.scribeData?.listScribes()) ?? [];

  const boundHelperIds = new Set(records.map((r) => r.helperAgentId).filter((id): id is string => !!id));
  const scribeEntries: InspectorHelperSourceEntry[] = [];
  const genericEntries: InspectorHelperSourceEntry[] = [];

  for (const entry of controllerEntries) {
    if (
      entry.config.scribe === true
      || boundHelperIds.has(entry.config.id)
      || !!ctx.scribeData?.isTrackedScribePassHelper?.(entry.config.id)
    ) {
      scribeEntries.push(entry);
    } else if (isLiveOrRecentHelper(entry, nowMs)) {
      genericEntries.push(entry);
    }
  }

  const matchedScribeHelperIds = new Set<string>();
  const scribes: InspectorScribeSummary[] = [];

  for (const record of records) {
    const passEntries = scribeEntries.filter((entry) =>
      record.helperAgentId === entry.config.id || parseScribePassNumber(entry.config.name, record.id) !== null);
    for (const p of passEntries) matchedScribeHelperIds.add(p.config.id);
    // Polled listings never scan raw/episode JSONL files; only read fast in-memory open-findings count.
    const openFindingsCount = ctx.scribeData?.getOpenFindingsCount
      ? await ctx.scribeData.getOpenFindingsCount(record.id)
      : 0;
    const { summary } = buildScribeSummary(
      record,
      passEntries,
      { openFindingsCount },
      ctx.scribeData?.isAgentRunning,
      ctx.scribeData?.isTrackedScribePassHelper,
    );
    scribes.push(summary);
  }

  // Any live/recent scribe-marked controller helper not matched to a ScribeRecord is still shown so nothing is hidden.
  for (const entry of scribeEntries) {
    if (!matchedScribeHelperIds.has(entry.config.id) && isLiveOrRecentHelper(entry, nowMs)) {
      scribes.push(buildOrphanScribeSummary(entry, false).summary);
    }
  }

  const sortedHelpers = genericEntries
    .map(toControllerHelper)
    .sort((a, b) =>
      helperStatusRank(a.status) - helperStatusRank(b.status)
      || timestampMs(b.createdAt) - timestampMs(a.createdAt)
      || a.agentId.localeCompare(b.agentId));

  const sortedScribes = scribes.sort((a, b) =>
    scribeStatusRank(a) - scribeStatusRank(b)
    || b.updatedAt - a.updatedAt
    || a.scribeId.localeCompare(b.scribeId));

  return {
    helpers: sortedHelpers.slice(0, MAX_HELPERS_LISTED),
    scribes: sortedScribes.slice(0, MAX_SCRIBES_LISTED),
    ...(sortedHelpers.length > MAX_HELPERS_LISTED && { helpersTruncated: true }),
    ...(sortedScribes.length > MAX_SCRIBES_LISTED && { scribesTruncated: true }),
  };
}

function toInspectorEpisode(ep: ScribeEpisode): InspectorScribeEpisode {
  return {
    id: ep.id,
    pass: ep.pass,
    ts: ep.ts,
    cursorFrom: ep.cursorFrom,
    cursorTo: ep.cursorTo,
    summary: ep.summary,
    observedCounts: { ...ep.observedCounts },
    openThreads: [...ep.openThreads],
    findingIds: [...ep.findingIds],
    spend: cloneSpend(ep.spend),
  };
}

/** One scribe's read-only debug detail (brief, cursor, working notes, episodes, spend) (#4757). */
export async function inspectScribeDetail(ctx: InspectorContext, scribeId: string): Promise<InspectorScribeDetail> {
  if (typeof scribeId !== 'string' || !SAFE_SCRIBE_ID.test(scribeId)) {
    throw new InspectorError('invalid_request');
  }
  const allEntries = ((await ctx.listControllerHelpers?.()) ?? []).filter((e) => e.controllerHelper === true);
  const record = ctx.scribeData ? await ctx.scribeData.getScribe(scribeId) : null;

  if (record) {
    const passEntries = allEntries.filter((entry) =>
      record.helperAgentId === entry.config.id || parseScribePassNumber(entry.config.name, record.id) !== null);
    const counts = ctx.scribeData
      ? await ctx.scribeData.getCounts(record.id)
      : { rawEventCount: 0, episodeCount: 0, openFindingsCount: 0 };
    const { summary, passHelpers, passHelpersTruncated } = buildScribeSummary(
      record,
      passEntries,
      counts,
      ctx.scribeData?.isAgentRunning,
      ctx.scribeData?.isTrackedScribePassHelper,
    );
    const episodes = ctx.scribeData ? await ctx.scribeData.readRecentEpisodes(record.id, MAX_RECENT_EPISODES) : [];
    return {
      scribe: summary,
      recentEpisodes: episodes.map(toInspectorEpisode),
      passHelpers,
      ...(passHelpersTruncated && { passHelpersTruncated: true }),
    };
  }

  const orphan = allEntries.find((e) =>
    (e.config.scribe === true || !!ctx.scribeData?.isTrackedScribePassHelper?.(e.config.id))
    && e.config.id === scribeId);
  if (orphan) {
    const { summary, passHelpers } = buildOrphanScribeSummary(orphan, true);
    return { scribe: summary, recentEpisodes: [], passHelpers };
  }

  throw new InspectorError('missing');
}
