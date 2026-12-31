/**
 * File chips in chat (experimental rich chat content, #2350). Paths in agent
 * messages and tool output are matched in the shared text pass (before URLs),
 * and an inline code span that is just a path counts too. Each is only a
 * candidate until main confirms the file exists, wherever it is (#2478); then
 * it becomes a chip. One clearly meant as a file (an absolute, `~/` or `./`
 * path, or a code span with a folder in it, ending in an extension) that main can't show
 * becomes a muted chip that says why. A loose match in prose goes back to
 * plain text. Markdown outside chat uses this same pass, so the preview UI
 * stays in FileChips.tsx and connects through the contexts below.
 */

import { createContext, useContext } from 'react';
import type { ChatFileInfo, ChatFileUnavailable } from '../../../../../shared/chat';
import { findFilePaths, namesFileClearly, wholeFilePath, type FilePathMatch } from './file-paths';
import type { TextMatcher } from './text-enrich';

export const PATH_ATTR = 'data-chat-path';
export const LINE_ATTR = 'data-chat-line';
export const COL_ATTR = 'data-chat-col';
/** Set once main confirmed the file: its kind. */
export const FILE_ATTR = 'data-chat-file';
/** Set on a muted chip: why main can't show it. */
const UNAVAILABLE_ATTR = 'data-chat-file-unavailable';
const MUTED_CLASS = 'chat-file-chip-muted';

const UNAVAILABLE_TEXT: Record<Exclude<ChatFileUnavailable, 'folder'>, string> = {
  missing: 'File not found',
  'not-a-file': 'Not a regular file',
  unreadable: "Can't read this file",
};

// ── Candidates ────────────────────────────────────────────────────────────

function markCandidate(el: Element, m: FilePathMatch): void {
  el.setAttribute(PATH_ATTR, m.path);
  if (m.line !== undefined) el.setAttribute(LINE_ATTR, String(m.line));
  if (m.line !== undefined && m.col !== undefined) el.setAttribute(COL_ATTR, String(m.col));
}

/** The text-pass matcher: each path becomes a candidate span holding the text as written. */
export const fileMatcher: TextMatcher = (text) => findFilePaths(text).map((m) => ({
  start: m.start,
  end: m.end,
  make: (doc: Document) => {
    const span = doc.createElement('span');
    markCandidate(span, m);
    span.textContent = text.slice(m.start, m.end);
    return span;
  },
}));

/** Inline code spans (not code blocks) that hold just a path become candidates too. */
export function markCodePaths(root: Element): void {
  for (const code of Array.from(root.querySelectorAll('code'))) {
    // Not in code blocks, and not inside a link: the link already goes somewhere.
    if (code.closest('pre, a') || code.hasAttribute(PATH_ATTR) || code.children.length) continue;
    const match = wholeFilePath(code.textContent ?? '');
    if (match) markCandidate(code, match);
  }
}

// ── Confirming with main ──────────────────────────────────────────────────

const STAT_CACHE_MAX = 2000;
/** A path with no file is asked again after this long (the agent may be about to create it). */
const MISS_TTL_MS = 10_000;
const statCache = new Map<string, Promise<ChatFileInfo>>();

/** Ask main about paths not asked before (one request), cached per agent for the app session. */
function statPaths(agentId: string, paths: string[]): Map<string, Promise<ChatFileInfo>> {
  const out = new Map<string, Promise<ChatFileInfo>>();
  const fresh: string[] = [];
  for (const p of paths) {
    const hit = statCache.get(`${agentId}\0${p}`);
    if (hit) out.set(p, hit); else if (!fresh.includes(p)) fresh.push(p);
  }
  if (fresh.length) {
    const batch = window.clubhouse.chat.statPaths(agentId, fresh.slice(0, 200))
      // telemetry-exempt: an unconfirmed path stays plain text.
      .catch((): ChatFileInfo[] => []);
    fresh.forEach((p, i) => {
      const one = batch.then((infos) => infos[i] ?? { path: p, exists: false });
      void one.then((info) => {
        if (info.exists) return;
        const key = `${agentId}\0${p}`;
        setTimeout(() => { if (statCache.get(key) === one) statCache.delete(key); }, MISS_TTL_MS);
      });
      statCache.set(`${agentId}\0${p}`, one);
      out.set(p, one);
    });
    while (statCache.size > STAT_CACHE_MAX) statCache.delete(statCache.keys().next().value as string);
  }
  return out;
}

/** What main says about one path, through the same cache as the chips. */
export function statChatFile(agentId: string, path: string): Promise<ChatFileInfo> {
  return statPaths(agentId, [path]).get(path) ?? Promise.resolve({ path, exists: false });
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function demote(el: Element): void {
  if (el.tagName === 'SPAN') el.replaceWith(el.ownerDocument.createTextNode(el.textContent ?? ''));
  else { el.removeAttribute(PATH_ATTR); el.removeAttribute(LINE_ATTR); el.removeAttribute(COL_ATTR); }
  el.removeAttribute(UNAVAILABLE_ATTR);
  el.classList.remove(MUTED_CLASS);
  el.removeAttribute('title');
}

/** A path main can't show, kept visible with why. It stays a candidate: asked again later, it may be there. */
function mute(el: Element, reason: Exclude<ChatFileUnavailable, 'folder'>): void {
  el.setAttribute(UNAVAILABLE_ATTR, reason);
  el.classList.add(MUTED_CLASS);
  el.setAttribute('title', UNAVAILABLE_TEXT[reason]);
}

/**
 * Turn the candidates under `root` into chips once main confirms them. One
 * main can't show becomes a muted chip with its reason when it's clearly a
 * path, and plain text otherwise. Safe to call again on the same root.
 */
export async function hydrateFileChips(root: Element, agentId: string): Promise<void> {
  const candidates = Array.from(root.querySelectorAll(`[${PATH_ATTR}]:not([${FILE_ATTR}])`));
  if (!candidates.length) return;
  const answers = statPaths(agentId, candidates.map((el) => el.getAttribute(PATH_ATTR) ?? ''));
  await Promise.all(candidates.map(async (el) => {
    const info = await answers.get(el.getAttribute(PATH_ATTR) ?? '');
    if (!el.isConnected) return;
    if (!info?.exists || !info.kind) {
      const path = el.getAttribute(PATH_ATTR) ?? '';
      // A folder is no file to show, and a loose prose match may not be a path at all.
      if (info?.reason && info.reason !== 'folder' && namesFileClearly(path, el.tagName === 'CODE')) mute(el, info.reason);
      else demote(el);
      return;
    }
    el.removeAttribute(UNAVAILABLE_ATTR);
    el.classList.remove(MUTED_CLASS);
    el.setAttribute(FILE_ATTR, info.kind);
    el.classList.add('chat-file-chip');
    el.setAttribute('role', 'button');
    el.setAttribute('aria-haspopup', 'dialog');
    el.setAttribute('tabindex', '0');
    el.setAttribute('title', [info.name, info.size !== undefined ? formatSize(info.size) : null, info.tooLarge ? 'Too large to preview' : null].filter(Boolean).join(' · '));
  }));
}

/** For tests. */
export function clearFileChipCache(): void {
  statCache.clear();
}

export const FileChipContext = createContext<string | null>(null);
/** Opens a file's preview popover by a given element (media cards use it as their fallback). */
export const FilePreviewContext = createContext<((path: string, kind: string, anchor: Element) => void) | null>(null);

/** The agent whose file chips this transcript shows, or null when they're off. */
export function useFileChips(): string | null {
  return useContext(FileChipContext);
}

/** Opens the preview popover for a confirmed file, placed by `anchor`; null outside a FileChipProvider. */
export function useOpenFilePreview(): ((path: string, kind: string, anchor: Element) => void) | null {
  return useContext(FilePreviewContext);
}
