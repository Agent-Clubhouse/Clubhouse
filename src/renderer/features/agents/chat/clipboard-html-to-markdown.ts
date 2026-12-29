/**
 * Safe, dependency-free clipboard HTML -> Markdown converter for the chat composer.
 *
 * Security invariants:
 * - Parses strictly inside an inert detached `<template>` element; never touches
 *   the live DOM or returns raw HTML for insertion.
 * - Enforces hard bounds on raw HTML length, DOM node count, and DOM depth.
 * - Drops executable, embedded, remote-fetching, and metadata subtrees.
 * - Restricts link destinations strictly to `http:`, `https:`, and `mailto:`.
 * - Preserves plain-text, unformatted HTML, and syntax-highlighted editor/terminal
 *   pastes verbatim without escaping existing Markdown or code syntax.
 */

export const MAX_CLIPBOARD_HTML_CHARS = 256 * 1024;
export const MAX_CLIPBOARD_DOM_NODES = 10_000;
export const MAX_CLIPBOARD_DOM_DEPTH = 64;

const IGNORED_TAGS = new Set([
  'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'IFRAME', 'OBJECT', 'EMBED',
  'SVG', 'HEAD', 'META', 'LINK', 'TITLE', 'BASE', 'XML', 'APPLET',
  'AUDIO', 'VIDEO', 'CANVAS',
]);

const HEADING_LEVELS: Readonly<Record<string, number>> = {
  H1: 1, H2: 2, H3: 3, H4: 4, H5: 5, H6: 6,
};

const BLOCK_CONTAINERS = new Set([
  'DIV', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'MAIN', 'ASIDE', 'NAV',
  'FIGURE', 'FIGCAPTION', 'ADDRESS', 'CENTER', 'DETAILS', 'SUMMARY', 'FORM',
  'FIELDSET', 'DL', 'DT', 'DD',
]);

const PARAGRAPH_BLOCKS = new Set(['P']);

const PLAIN_TEXT_BLOCKS = new Set([
  'P', 'DIV', 'LI', 'UL', 'OL', 'PRE', 'BLOCKQUOTE',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TR',
]);

const ALLOWED_LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

const MONOSPACE_FONT_PATTERN = /\b(?:monospace|ui-monospace|menlo|consolas|sf[ \t]?mono|jetbrains[ \t]?mono|fira[ \t]?code|cascadia(?:[ \t]+(?:code|mono))?|monaco|courier(?:[ \t]+new)?|source[ \t]?code[ \t]?pro|ubuntu[ \t]?mono|roboto[ \t]?mono|inconsolata|hack|dejavu[ \t]?sans[ \t]?mono|liberation[ \t]?mono)\b/i;

const RICH_STRUCTURAL_TAGS = new Set([
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'UL', 'OL', 'LI',
  'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TH', 'TD',
  'BLOCKQUOTE', 'HR',
  'CODE', 'KBD', 'SAMP',
]);

const START_FRAGMENT_RE = /<!--\s{0,8}StartFragment\s{0,8}-->/i;
const END_FRAGMENT_RE = /<!--\s{0,8}EndFragment\s{0,8}-->/i;
// eslint-disable-next-line no-control-regex -- Reject ASCII control characters in clipboard hrefs to block whitespace/control-char obfuscated schemes.
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

function isAsciiSpaceOrTab(ch: string): boolean {
  return ch === ' ' || ch === '\t';
}

function isUnicodeWhitespace(ch: string): boolean {
  return /\s/.test(ch);
}

function trimStartChar(str: string, target: string): string {
  let start = 0;
  while (start < str.length && str[start] === target) start += 1;
  return start === 0 ? str : str.slice(start);
}

function trimEndChar(str: string, target: string): string {
  let end = str.length;
  while (end > 0 && str[end - 1] === target) end -= 1;
  return end === str.length ? str : str.slice(0, end);
}

function trimBoundaryChar(str: string, target: string): string {
  let start = 0;
  let end = str.length;
  while (start < end && str[start] === target) start += 1;
  while (end > start && str[end - 1] === target) end -= 1;
  return start === 0 && end === str.length ? str : str.slice(start, end);
}

function splitBoundaryWhitespace(
  str: string,
  isSpace: (ch: string) => boolean,
): { leading: string; core: string; trailing: string } {
  const len = str.length;
  let start = 0;
  while (start < len && isSpace(str[start])) start += 1;
  if (start === len) return { leading: str, core: '', trailing: '' };
  let end = len;
  while (end > start && isSpace(str[end - 1])) end -= 1;
  return {
    leading: start === 0 ? '' : str.slice(0, start),
    core: start === 0 && end === len ? str : str.slice(start, end),
    trailing: end === len ? '' : str.slice(end),
  };
}

class BudgetExceededError extends Error {
  constructor() {
    super('Clipboard HTML traversal budget exceeded');
  }
}

interface TraversalBudget {
  nodes: number;
}

interface InlineStyleState {
  bold: boolean;
  italic: boolean;
  strike: boolean;
}

interface ConversionState {
  budget: TraversalBudget;
  hasSemanticFormatting: boolean;
}

type InlineToken =
  | { kind: 'text'; text: string; bold: boolean; italic: boolean; strike: boolean }
  | { kind: 'code'; code: string; bold: boolean; italic: boolean; strike: boolean }
  | { kind: 'link'; href: string; tokens: InlineToken[]; bold: boolean; italic: boolean; strike: boolean }
  | { kind: 'break' };

interface RenderedBlock {
  text: string;
  /** `paragraph` blocks separate with a blank line (`\n\n`); `line` blocks (`<div>`) separate with `\n`. */
  spacing: 'paragraph' | 'line' | 'blank';
  /** True when `text` is a fenced code block whose interior whitespace must remain untouched. */
  preformatted?: boolean;
}

function consumeNode(budget: TraversalBudget, depth: number): void {
  if (depth > MAX_CLIPBOARD_DOM_DEPTH) throw new BudgetExceededError();
  budget.nodes += 1;
  if (budget.nodes > MAX_CLIPBOARD_DOM_NODES) throw new BudgetExceededError();
}

function extractHtmlFragment(html: string): string {
  const startMatch = START_FRAGMENT_RE.exec(html);
  if (!startMatch) return html;
  const startIndex = startMatch.index + startMatch[0].length;
  const rest = html.slice(startIndex);
  const endMatch = END_FRAGMENT_RE.exec(rest);
  if (!endMatch) return html;
  return rest.slice(0, endMatch.index);
}

function parseStyleDeclarations(rawStyle: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!rawStyle) return map;
  for (const part of rawStyle.split(';')) {
    const colon = part.indexOf(':');
    if (colon <= 0) continue;
    const name = part.slice(0, colon).trim().toLowerCase();
    if (!name) continue;
    let value = part.slice(colon + 1).trim();
    if (value.toLowerCase().endsWith('!important')) {
      value = value.slice(0, -'!important'.length).trim();
    }
    if (value) map.set(name, value);
  }
  return map;
}

function parseFontWeight(value: string): boolean | null {
  const lower = value.toLowerCase();
  if (lower === 'bold' || lower === 'bolder') return true;
  if (lower === 'normal' || lower === 'lighter') return false;
  if (/^\d+(?:\.\d+)?$/.test(lower)) {
    const numeric = Number.parseFloat(lower);
    if (Number.isFinite(numeric) && numeric > 0) return numeric >= 600;
  }
  return null;
}

function parseFontStyle(value: string): boolean | null {
  const lower = value.toLowerCase();
  if (lower === 'italic' || lower.startsWith('oblique')) return true;
  if (lower === 'normal') return false;
  return null;
}

function parseLineThrough(value: string): boolean | null {
  const lower = value.toLowerCase();
  if (lower === 'none') return false;
  const tokens = lower.split(/\s+/);
  if (tokens.includes('line-through')) return true;
  return null;
}

function computeElementStyle(
  el: Element,
  parent: InlineStyleState,
  ignoreHeadingWeight = false,
): InlineStyleState {
  const tag = el.tagName.toUpperCase();
  let { bold, italic, strike } = parent;

  if (tag === 'B' || tag === 'STRONG') bold = true;
  if (tag === 'I' || tag === 'EM') italic = true;
  if (tag === 'S' || tag === 'DEL' || tag === 'STRIKE') strike = true;

  const decls = parseStyleDeclarations(el.getAttribute('style'));
  const fw = decls.get('font-weight');
  if (fw !== undefined && !ignoreHeadingWeight) {
    const parsed = parseFontWeight(fw);
    if (parsed !== null) bold = parsed;
  }
  const fs = decls.get('font-style');
  if (fs !== undefined) {
    const parsed = parseFontStyle(fs);
    if (parsed !== null) italic = parsed;
  }
  const td = decls.get(['text', 'decoration', 'line'].join('-')) ?? decls.get(['text', 'decoration'].join('-'));
  if (td !== undefined) {
    const parsed = parseLineThrough(td);
    if (parsed !== null) strike = parsed;
  }

  return { bold, italic, strike };
}

/**
 * Validates and normalizes an HTML `href` attribute for Markdown link emission.
 * Allows strictly `http:`, `https:`, and `mailto:` destinations without control chars.
 */
export function sanitizeClipboardHref(rawHref: string | null | undefined): string | null {
  if (!rawHref) return null;
  const trimmed = rawHref.trim();
  if (!trimmed) return null;
  if (CONTROL_CHAR_RE.test(trimmed)) return null;
  if (trimmed.startsWith('//')) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    // telemetry-exempt: invalid or relative clipboard hrefs fail URL parsing and intentionally drop the link destination.
    return null;
  }

  if (!ALLOWED_LINK_PROTOCOLS.has(parsed.protocol)) return null;
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    if (!/^https?:\/\//i.test(trimmed) || !parsed.hostname) return null;
  }
  if (parsed.protocol === 'mailto:') {
    const recipient = trimmed.slice('mailto:'.length).trim();
    if (!recipient) return null;
  }

  return trimmed
    .replace(/\s/g, (ch) => encodeURIComponent(ch))
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/</g, '%3C')
    .replace(/>/g, '%3E');
}

function decodeBasicEntities(text: string): string {
  return text.replace(/&(?:amp|lt|gt|quot|#39|apos|nbsp);/gi, (entity) => {
    switch (entity.toLowerCase()) {
      case '&amp;': return '&';
      case '&lt;': return '<';
      case '&gt;': return '>';
      case '&quot;': return '"';
      case '&#39;':
      case '&apos;': return '\'';
      case '&nbsp;': return ' ';
      default: return entity;
    }
  });
}

/**
 * Linear-time, DOM-free fallback for oversize or pathological HTML when `text/plain` is empty.
 * Never allocates a `<template>` or uses backtracking regexes.
 */
function boundedFallbackPlainText(html: string): string {
  const slice = html.slice(0, MAX_CLIPBOARD_HTML_CHARS);
  const lowerSlice = slice.toLowerCase();
  const limit = slice.length;
  let out = '';
  let i = 0;
  while (i < limit) {
    const ch = slice[i];
    if (ch === '<') {
      const close = slice.indexOf('>', i + 1);
      if (close === -1) break;
      const rawTag = slice.slice(i + 1, close).trim();
      const lowerTag = rawTag.toLowerCase();
      if (lowerTag.startsWith('script') || lowerTag.startsWith('style') || lowerTag.startsWith('noscript')) {
        const name = lowerTag.startsWith('script') ? 'script' : lowerTag.startsWith('style') ? 'style' : 'noscript';
        const endMarker = `</${name}`;
        const endIdx = lowerSlice.indexOf(endMarker, close + 1);
        if (endIdx === -1) break;
        const endClose = slice.indexOf('>', endIdx);
        i = endClose === -1 ? limit : endClose + 1;
        continue;
      }
      if (/^(?:br\b|\/?(?:p|div|li|tr|h[1-6]|pre|blockquote)\b)/i.test(rawTag)) {
        if (out && !out.endsWith('\n')) out += '\n';
      }
      i = close + 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return decodeBasicEntities(out)
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function normalizeInlineText(raw: string): string {
  return raw.replace(/\u00A0/g, ' ').replace(/[ \t\r\n\f]+/g, ' ');
}

function isEmptyWordOp(el: Element): boolean {
  if (el.tagName.toUpperCase() !== 'O:P') return false;
  return (el.textContent ?? '').replace(/[\u00A0\s]+/g, '') === '';
}

function extractCodeLanguage(el: Element): string {
  const candidates: string[] = [];
  const checkAttrs = (target: Element) => {
    const dataLang = target.getAttribute('data-language') ?? target.getAttribute('data-lang') ?? target.getAttribute('data-code-lang');
    if (dataLang) candidates.push(dataLang.trim());
    const className = target.getAttribute('class') ?? '';
    const match = /\b(?:language|lang)-([a-z0-9_+#.-]+)\b/i.exec(className);
    if (match) candidates.push(match[1]);
  };
  checkAttrs(el);
  if (el.tagName.toUpperCase() === 'PRE') {
    for (const child of el.children) {
      if (child.tagName.toUpperCase() === 'CODE') {
        checkAttrs(child);
        break;
      }
    }
  }
  for (const lang of candidates) {
    if (/^[a-z0-9_+#.-]+$/i.test(lang)) return lang.toLowerCase();
  }
  return '';
}

function longestBacktickRun(text: string): number {
  let max = 0;
  let current = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '`') {
      current += 1;
      if (current > max) max = current;
    } else {
      current = 0;
    }
  }
  return max;
}

function formatInlineCode(rawCode: string): string {
  const code = rawCode.replace(/\r\n?/g, '\n').replace(/\n/g, ' ');
  if (!code) return '';
  const delim = '`'.repeat(longestBacktickRun(code) + 1);
  const needsPad = code.startsWith('`')
    || code.endsWith('`')
    || (code.startsWith(' ') && code.endsWith(' ') && code.trim().length > 0);
  return needsPad ? `${delim} ${code} ${delim}` : `${delim}${code}${delim}`;
}

function wrapStyleMarkers(
  core: string,
  style: InlineStyleState,
  state: ConversionState,
): string {
  if (!core) return '';
  let result = core;
  if (style.bold && style.italic) {
    result = `***${result}***`;
    state.hasSemanticFormatting = true;
  } else if (style.bold) {
    result = `**${result}**`;
    state.hasSemanticFormatting = true;
  } else if (style.italic) {
    result = `*${result}*`;
    state.hasSemanticFormatting = true;
  }
  if (style.strike) {
    result = `~~${result}~~`;
    state.hasSemanticFormatting = true;
  }
  return result;
}

function mergeAdjacentTextTokens(tokens: InlineToken[]): InlineToken[] {
  const merged: InlineToken[] = [];
  for (const token of tokens) {
    const prev = merged[merged.length - 1];
    if (
      token.kind === 'text'
      && prev
      && prev.kind === 'text'
      && prev.bold === token.bold
      && prev.italic === token.italic
      && prev.strike === token.strike
    ) {
      prev.text = (prev.text + token.text).replace(/ {2,}/g, ' ');
    } else if (token.kind === 'text') {
      merged.push({ ...token });
    } else {
      merged.push(token);
    }
  }
  return merged;
}

function escapeLinkLabelBrackets(text: string): string {
  return text.replace(/\[/g, '\\[').replace(/\]/g, '\\]');
}

function serializeInlineTokens(
  tokens: InlineToken[],
  state: ConversionState,
  inLinkLabel = false,
): string {
  const merged = mergeAdjacentTextTokens(tokens);
  let out = '';

  for (const token of merged) {
    if (token.kind === 'break') {
      out = trimEndChar(out, ' ') + '\n';
      continue;
    }
    if (token.kind === 'code') {
      const formatted = formatInlineCode(token.code);
      if (formatted) {
        state.hasSemanticFormatting = true;
        out += wrapStyleMarkers(formatted, token, state);
      }
      continue;
    }
    if (token.kind === 'link') {
      const innerRaw = serializeInlineTokens(token.tokens, state, true);
      const parts = splitBoundaryWhitespace(innerRaw, isAsciiSpaceOrTab);
      const leading = out.endsWith(' ') || out.endsWith('\n') ? '' : parts.leading;
      const { core, trailing } = parts;
      if (!core) continue;
      const isPlainSameUrl = core === token.href;
      const rendered = isPlainSameUrl
        ? token.href
        : `[${core}](${token.href})`;
      if (!isPlainSameUrl) state.hasSemanticFormatting = true;
      out += leading + wrapStyleMarkers(rendered, token, state) + trailing;
      continue;
    }

    // Text token
    let text = token.text;
    if (out.endsWith('\n') || out.endsWith(' ')) {
      text = trimStartChar(text, ' ');
    }
    if (!text) continue;
    const content = inLinkLabel ? escapeLinkLabelBrackets(text) : text;
    if (!token.bold && !token.italic && !token.strike) {
      out += content;
      continue;
    }
    const { leading, core, trailing } = splitBoundaryWhitespace(content, isUnicodeWhitespace);
    if (!core) {
      out += leading;
      continue;
    }
    out += leading + wrapStyleMarkers(core, token, state) + trailing;
  }

  return out
    .split('\n')
    .map((line) => trimBoundaryChar(line, ' '))
    .join('\n');
}

function readRawPreText(node: Node, budget: TraversalBudget, depth: number): string {
  consumeNode(budget, depth);
  if (node.nodeType === Node.TEXT_NODE) {
    return (node.textContent ?? '').replace(/\r\n?/g, '\n');
  }
  if (!(node instanceof Element)) {
    let out = '';
    for (const child of node.childNodes) {
      out += readRawPreText(child, budget, depth + 1);
    }
    return out;
  }
  const tag = node.tagName.toUpperCase();
  if (IGNORED_TAGS.has(tag) || tag === 'IMG') return '';
  if (tag === 'BR') return '\n';
  let out = '';
  for (const child of node.childNodes) {
    const childTag = child instanceof Element ? child.tagName.toUpperCase() : '';
    const isLineBlock = childTag === 'DIV' || childTag === 'P';
    if (isLineBlock && out && !out.endsWith('\n')) out += '\n';
    out += readRawPreText(child, budget, depth + 1);
    if (isLineBlock && !out.endsWith('\n')) out += '\n';
  }
  return out;
}

function collectInlineTokens(
  node: Node,
  style: InlineStyleState,
  state: ConversionState,
  depth: number,
  out: InlineToken[],
): void {
  consumeNode(state.budget, depth);
  if (node.nodeType === Node.COMMENT_NODE) return;
  if (node.nodeType === Node.TEXT_NODE) {
    const normalized = normalizeInlineText(node.textContent ?? '');
    if (normalized) {
      out.push({ kind: 'text', text: normalized, ...style });
    }
    return;
  }
  if (!(node instanceof Element)) {
    for (const child of node.childNodes) {
      collectInlineTokens(child, style, state, depth + 1, out);
    }
    return;
  }

  const tag = node.tagName.toUpperCase();
  if (IGNORED_TAGS.has(tag) || tag === 'IMG' || isEmptyWordOp(node)) return;
  if (tag === 'BR') {
    out.push({ kind: 'break' });
    return;
  }
  if (tag === 'CODE' || tag === 'KBD' || tag === 'SAMP') {
    const code = readRawPreText(node, state.budget, depth + 1);
    if (code) out.push({ kind: 'code', code, ...style });
    return;
  }
  const nextStyle = computeElementStyle(node, style);
  if (tag === 'A') {
    const safeHref = sanitizeClipboardHref(node.getAttribute('href'));
    if (safeHref) {
      const linkInner: InlineToken[] = [];
      const outerStyle: InlineStyleState = {
        bold: style.bold && nextStyle.bold,
        italic: style.italic && nextStyle.italic,
        strike: style.strike && nextStyle.strike,
      };
      const innerStartStyle: InlineStyleState = {
        bold: nextStyle.bold && !outerStyle.bold,
        italic: nextStyle.italic && !outerStyle.italic,
        strike: nextStyle.strike && !outerStyle.strike,
      };
      for (const child of node.childNodes) {
        collectInlineTokens(child, innerStartStyle, state, depth + 1, linkInner);
      }
      out.push({ kind: 'link', href: safeHref, tokens: linkInner, ...outerStyle });
      return;
    }
    // Unsafe or missing href: drop link destination and emit only clean label text.
    for (const child of node.childNodes) {
      collectInlineTokens(child, nextStyle, state, depth + 1, out);
    }
    return;
  }

  for (const child of node.childNodes) {
    collectInlineTokens(child, nextStyle, state, depth + 1, out);
  }
}

function isBlockElement(node: Node): node is Element {
  if (!(node instanceof Element)) return false;
  const tag = node.tagName.toUpperCase();
  return Boolean(
    HEADING_LEVELS[tag]
    || PARAGRAPH_BLOCKS.has(tag)
    || BLOCK_CONTAINERS.has(tag)
    || tag === 'UL'
    || tag === 'OL'
    || tag === 'LI'
    || tag === 'PRE'
    || tag === 'BLOCKQUOTE'
    || tag === 'TABLE'
    || tag === 'THEAD'
    || tag === 'TBODY'
    || tag === 'TFOOT'
    || tag === 'TR'
    || tag === 'TD'
    || tag === 'TH'
    || tag === 'HR',
  );
}

function hasAnyBlockChild(el: Element): boolean {
  for (const child of el.childNodes) {
    if (isBlockElement(child)) return true;
  }
  return false;
}

function joinRenderedBlocks(blocks: RenderedBlock[]): string {
  let out = '';
  let prevSpacing: 'paragraph' | 'line' | 'blank' | null = null;
  let pendingBlank = false;

  for (const block of blocks) {
    if (block.spacing === 'blank') {
      if (out) pendingBlank = true;
      continue;
    }
    if (!block.text) continue;
    if (!out) {
      out = block.text;
    } else if (pendingBlank || prevSpacing === 'paragraph' || block.spacing === 'paragraph') {
      out += '\n\n' + block.text;
    } else {
      out += '\n' + block.text;
    }
    prevSpacing = block.spacing;
    pendingBlank = false;
  }
  return out;
}

function renderListElement(
  listEl: Element,
  listDepth: number,
  style: InlineStyleState,
  state: ConversionState,
  domDepth: number,
): string[] {
  const ordered = listEl.tagName.toUpperCase() === 'OL';
  const startRaw = ordered ? Number.parseInt(listEl.getAttribute('start') ?? '1', 10) : 1;
  let index = Number.isFinite(startRaw) ? startRaw : 1;
  const indent = '  '.repeat(listDepth);
  const lines: string[] = [];
  const nextStyle = computeElementStyle(listEl, style);

  for (const child of listEl.childNodes) {
    if (!(child instanceof Element)) continue;
    consumeNode(state.budget, domDepth + 1);
    const childTag = child.tagName.toUpperCase();
    if (IGNORED_TAGS.has(childTag) || childTag === 'IMG') continue;

    // Apple Notes / Cocoa WebKit quirk: nested <ul>/<ol> directly inside <ul>/<ol>
    if (childTag === 'UL' || childTag === 'OL') {
      lines.push(...renderListElement(child, listDepth + 1, nextStyle, state, domDepth + 1));
      continue;
    }

    if (childTag !== 'LI') continue;

    const itemStyle = computeElementStyle(child, nextStyle);
    const itemTextParts: string[] = [];
    const nestedLines: string[] = [];
    let inlineBuffer: InlineToken[] = [];

    const flushInline = () => {
      if (!inlineBuffer.length) return;
      const rendered = trimBoundaryChar(serializeInlineTokens(inlineBuffer, state), '\n');
      inlineBuffer = [];
      if (rendered) itemTextParts.push(rendered);
    };

    for (const liChild of child.childNodes) {
      const liChildTag = liChild instanceof Element ? liChild.tagName.toUpperCase() : '';
      if (liChild instanceof Element && (liChildTag === 'UL' || liChildTag === 'OL')) {
        flushInline();
        nestedLines.push(...renderListElement(liChild, listDepth + 1, itemStyle, state, domDepth + 2));
      } else if (liChild instanceof Element && (PARAGRAPH_BLOCKS.has(liChildTag) || BLOCK_CONTAINERS.has(liChildTag))) {
        flushInline();
        const subBlocks = renderChildrenAsBlocks(liChild, computeElementStyle(liChild, itemStyle), state, domDepth + 2);
        const joined = joinRenderedBlocks(subBlocks);
        if (joined) itemTextParts.push(joined);
      } else if (liChild instanceof Element && (liChildTag === 'PRE' || liChildTag === 'BLOCKQUOTE')) {
        flushInline();
        const subBlocks = renderElementBlocks(liChild, itemStyle, state, domDepth + 2);
        const joined = joinRenderedBlocks(subBlocks);
        if (joined) itemTextParts.push(joined);
      } else {
        collectInlineTokens(liChild, itemStyle, state, domDepth + 2, inlineBuffer);
      }
    }
    flushInline();

    const body = itemTextParts.join('\n').trim();
    if (!body && !nestedLines.length) continue;

    const marker = ordered ? `${index}. ` : '- ';
    if (ordered) index += 1;

    if (body) {
      const bodyLines = body.split('\n');
      lines.push(`${indent}${marker}${bodyLines[0]}`);
      for (let i = 1; i < bodyLines.length; i += 1) {
        lines.push(bodyLines[i] ? `${indent}  ${bodyLines[i]}` : '');
      }
    }
    lines.push(...nestedLines);
    state.hasSemanticFormatting = true;
  }

  return lines;
}

function hasNestedTable(tableEl: Element, budget: TraversalBudget, depth: number): boolean {
  for (const child of tableEl.children) {
    consumeNode(budget, depth);
    if (child.tagName.toUpperCase() === 'TABLE') return true;
    if (hasNestedTable(child, budget, depth + 1)) return true;
  }
  return false;
}

function collectTableRows(
  tableEl: Element,
  budget: TraversalBudget,
  depth: number,
): { rows: Element[]; hasThead: boolean; hasHeaderCell: boolean } {
  const rows: Element[] = [];
  let hasThead = false;
  let hasHeaderCell = false;

  const visitSection = (container: Element, sectionDepth: number) => {
    for (const child of container.children) {
      consumeNode(budget, sectionDepth);
      const tag = child.tagName.toUpperCase();
      if (tag === 'TR') {
        rows.push(child);
        for (const cell of child.children) {
          if (cell.tagName.toUpperCase() === 'TH') hasHeaderCell = true;
        }
      } else if (tag === 'THEAD' || tag === 'TBODY' || tag === 'TFOOT') {
        if (tag === 'THEAD') hasThead = true;
        visitSection(child, sectionDepth + 1);
      }
    }
  };

  visitSection(tableEl, depth);
  return { rows, hasThead, hasHeaderCell };
}

function renderTableCell(
  cellEl: Element,
  style: InlineStyleState,
  state: ConversionState,
  depth: number,
): string {
  const cellStyle = computeElementStyle(cellEl, style, cellEl.tagName.toUpperCase() === 'TH');
  const blocks = renderChildrenAsBlocks(cellEl, cellStyle, state, depth + 1);
  const raw = joinRenderedBlocks(blocks);
  return raw
    .replace(/\n+/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim()
    .replace(/\|/g, '\\|');
}

function renderTableElement(
  tableEl: Element,
  style: InlineStyleState,
  state: ConversionState,
  depth: number,
): RenderedBlock[] {
  const nested = hasNestedTable(tableEl, state.budget, depth + 1);
  if (nested) {
    return renderChildrenAsBlocks(tableEl, style, state, depth + 1);
  }

  const { rows, hasThead, hasHeaderCell } = collectTableRows(tableEl, state.budget, depth + 1);
  const matrix: string[][] = [];
  let maxCols = 0;

  for (const row of rows) {
    const cells: string[] = [];
    for (const child of row.children) {
      const cellTag = child.tagName.toUpperCase();
      if (cellTag !== 'TH' && cellTag !== 'TD') continue;
      consumeNode(state.budget, depth + 2);
      cells.push(renderTableCell(child, style, state, depth + 2));
    }
    if (cells.length > 0) {
      if (cells.length > maxCols) maxCols = cells.length;
      matrix.push(cells);
    }
  }

  if (matrix.length === 0 || maxCols === 0) return [];

  // Single-column layout tables without <th> or <thead> degrade cleanly to readable lines.
  if (maxCols === 1 && !hasHeaderCell && !hasThead) {
    const lines = matrix.map((row) => row[0]).filter((line) => line.length > 0);
    if (!lines.length) return [];
    return [{ text: lines.join('\n'), spacing: 'paragraph' }];
  }

  const padRow = (row: string[]): string[] => {
    if (row.length >= maxCols) return row;
    return [...row, ...Array<string>(maxCols - row.length).fill('')];
  };

  const formatRow = (cells: string[]): string => `| ${padRow(cells).join(' | ')} |`;
  const header = formatRow(matrix[0]);
  const separator = `| ${Array<string>(maxCols).fill('---').join(' | ')} |`;
  const body = matrix.slice(1).map(formatRow);

  state.hasSemanticFormatting = true;
  return [{ text: [header, separator, ...body].join('\n'), spacing: 'paragraph' }];
}

function isSpacerBlock(el: Element): boolean {
  let hasBr = false;
  for (const child of el.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      if ((child.textContent ?? '').replace(/[\u00A0\s]+/g, '') !== '') return false;
    } else if (child instanceof Element) {
      if (child.tagName.toUpperCase() === 'BR') hasBr = true;
      else if (isEmptyWordOp(child)) continue;
      else return false;
    }
  }
  return hasBr;
}

function renderElementBlocks(
  el: Element,
  style: InlineStyleState,
  state: ConversionState,
  depth: number,
): RenderedBlock[] {
  consumeNode(state.budget, depth);
  const tag = el.tagName.toUpperCase();
  if (IGNORED_TAGS.has(tag) || tag === 'IMG' || isEmptyWordOp(el)) return [];

  if (tag === 'HR') {
    state.hasSemanticFormatting = true;
    return [{ text: '---', spacing: 'paragraph' }];
  }

  const headingLevel = HEADING_LEVELS[tag];
  if (headingLevel) {
    const headingStyle = computeElementStyle(el, style, true);
    const tokens: InlineToken[] = [];
    for (const child of el.childNodes) {
      collectInlineTokens(child, headingStyle, state, depth + 1, tokens);
    }
    const content = serializeInlineTokens(tokens, state).replace(/\n+/g, ' ').trim();
    if (!content) return [];
    state.hasSemanticFormatting = true;
    return [{ text: `${'#'.repeat(headingLevel)} ${content}`, spacing: 'paragraph' }];
  }

  if (tag === 'PRE') {
    let raw = readRawPreText(el, state.budget, depth + 1);
    if (raw.endsWith('\n')) raw = raw.slice(0, -1);
    if (!raw.trim()) return [];
    const lang = extractCodeLanguage(el);
    const fence = '`'.repeat(Math.max(3, longestBacktickRun(raw) + 1));
    state.hasSemanticFormatting = true;
    return [{
      text: `${fence}${lang}\n${raw}\n${fence}`,
      spacing: 'paragraph',
      preformatted: true,
    }];
  }

  if (tag === 'BLOCKQUOTE') {
    const innerStyle = computeElementStyle(el, style);
    const innerBlocks = renderChildrenAsBlocks(el, innerStyle, state, depth + 1);
    const innerText = joinRenderedBlocks(innerBlocks);
    if (!innerText) return [];
    state.hasSemanticFormatting = true;
    const quoted = innerText
      .split('\n')
      .map((line) => (line ? `> ${line}` : '>'))
      .join('\n');
    return [{ text: quoted, spacing: 'paragraph' }];
  }

  if (tag === 'UL' || tag === 'OL') {
    const lines = renderListElement(el, 0, style, state, depth);
    if (!lines.length) return [];
    return [{ text: lines.join('\n'), spacing: 'paragraph' }];
  }

  if (tag === 'TABLE') {
    return renderTableElement(el, style, state, depth);
  }

  if (PARAGRAPH_BLOCKS.has(tag)) {
    if (isSpacerBlock(el)) return [{ text: '', spacing: 'blank' }];
    const nextStyle = computeElementStyle(el, style);
    if (hasAnyBlockChild(el)) {
      return renderChildrenAsBlocks(el, nextStyle, state, depth + 1);
    }
    const tokens: InlineToken[] = [];
    for (const child of el.childNodes) {
      collectInlineTokens(child, nextStyle, state, depth + 1, tokens);
    }
    const content = trimBoundaryChar(serializeInlineTokens(tokens, state), '\n');
    if (!content) return [];
    return [{ text: content, spacing: 'paragraph' }];
  }

  if (BLOCK_CONTAINERS.has(tag) || tag === 'TR' || tag === 'TD' || tag === 'TH' || tag === 'THEAD' || tag === 'TBODY' || tag === 'TFOOT') {
    if (isSpacerBlock(el)) return [{ text: '', spacing: 'blank' }];
    const nextStyle = computeElementStyle(el, style);
    if (hasAnyBlockChild(el)) {
      return renderChildrenAsBlocks(el, nextStyle, state, depth + 1);
    }
    const tokens: InlineToken[] = [];
    for (const child of el.childNodes) {
      collectInlineTokens(child, nextStyle, state, depth + 1, tokens);
    }
    const content = trimBoundaryChar(serializeInlineTokens(tokens, state), '\n');
    if (!content) return [];
    return [{ text: content, spacing: 'line' }];
  }

  // Wrapper inline element that contains block children (e.g. Google Docs `<b style="font-weight:normal"><p>...</p></b>`)
  const nextStyle = computeElementStyle(el, style);
  if (hasAnyBlockChild(el)) {
    return renderChildrenAsBlocks(el, nextStyle, state, depth + 1);
  }

  const tokens: InlineToken[] = [];
  collectInlineTokens(el, style, state, depth, tokens);
  const content = trimBoundaryChar(serializeInlineTokens(tokens, state), '\n');
  if (!content) return [];
  return [{ text: content, spacing: 'line' }];
}

function renderChildrenAsBlocks(
  container: Node,
  style: InlineStyleState,
  state: ConversionState,
  depth: number,
): RenderedBlock[] {
  const blocks: RenderedBlock[] = [];
  let inlineBuffer: InlineToken[] = [];

  const flushInline = () => {
    if (!inlineBuffer.length) return;
    const content = trimBoundaryChar(serializeInlineTokens(inlineBuffer, state), '\n');
    inlineBuffer = [];
    if (content) blocks.push({ text: content, spacing: 'line' });
  };

  for (const child of container.childNodes) {
    if (child instanceof Element) {
      const childTag = child.tagName.toUpperCase();
      if (IGNORED_TAGS.has(childTag) || childTag === 'IMG' || isEmptyWordOp(child)) {
        continue;
      }
      if (isBlockElement(child) || hasAnyBlockChild(child)) {
        flushInline();
        blocks.push(...renderElementBlocks(child, style, state, depth));
        continue;
      }
    }
    collectInlineTokens(child, style, state, depth, inlineBuffer);
  }
  flushInline();
  return blocks;
}

/**
 * Detects syntax-highlighted code editor / terminal clipboard HTML (VS Code,
 * JetBrains, Xcode, Terminal, iTerm2) so it falls back to `plainText` verbatim
 * rather than converting syntax-highlight keyword styles into `**const**`.
 */
function isSyntaxHighlightedCodeHtml(root: DocumentFragment, budget: TraversalBudget): boolean {
  let hasText = false;
  let allTextInMonospace = true;
  let hasCodeStylingCue = false;

  const inspect = (node: Node, inMonospace: boolean, inPre: boolean, depth: number): boolean => {
    consumeNode(budget, depth);
    if (node.nodeType === Node.TEXT_NODE) {
      if ((node.textContent ?? '').trim().length > 0) {
        hasText = true;
        if (!inMonospace) allTextInMonospace = false;
      }
      return true;
    }
    if (!(node instanceof Element)) {
      for (const child of node.childNodes) {
        if (!inspect(child, inMonospace, inPre, depth + 1)) return false;
      }
      return true;
    }

    const tag = node.tagName.toUpperCase();
    if (IGNORED_TAGS.has(tag) || tag === 'IMG') return true;
    if (RICH_STRUCTURAL_TAGS.has(tag)) return false;
    if (tag === 'A' && sanitizeClipboardHref(node.getAttribute('href'))) return false;
    if (tag === 'PRE' && extractCodeLanguage(node)) return false;
    if ((tag === 'B' || tag === 'STRONG' || tag === 'I' || tag === 'EM' || tag === 'S' || tag === 'DEL' || tag === 'STRIKE') && !(inMonospace && inPre)) {
      return false;
    }

    const decls = parseStyleDeclarations(node.getAttribute('style'));
    const fontFamily = decls.get('font-family') ?? '';
    const whiteSpace = (decls.get('white-space') ?? '').toLowerCase();
    const nextMonospace = inMonospace || MONOSPACE_FONT_PATTERN.test(fontFamily);
    const nextPre = inPre || tag === 'PRE' || whiteSpace.startsWith('pre');

    if (nextMonospace) {
      if (
        decls.has('color')
        || decls.has('background-color')
        || whiteSpace.startsWith('pre')
      ) {
        hasCodeStylingCue = true;
      }
    }

    for (const child of node.childNodes) {
      if (!inspect(child, nextMonospace, nextPre, depth + 1)) return false;
    }
    return true;
  };

  if (!inspect(root, false, false, 0)) return false;
  return hasText && allTextInMonospace && hasCodeStylingCue;
}

/**
 * Extracts bounded plain text from inert detached HTML without Markdown formatting.
 * Used for paste-as-plain-text HTML-only clipboards and backward-compatible `clipboardHtmlText`.
 */
export function clipboardHtmlToPlainText(html: string): string {
  if (!html) return '';
  if (html.length > MAX_CLIPBOARD_HTML_CHARS) {
    return boundedFallbackPlainText(html);
  }
  const fragment = extractHtmlFragment(html);
  const template = document.createElement('template');
  template.innerHTML = fragment;

  const budget: TraversalBudget = { nodes: 0 };
  let result = '';
  let structuralBreak = false;

  const read = (node: Node, depth: number): void => {
    consumeNode(budget, depth);
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? '';
      result += text;
      if (text) structuralBreak = false;
      return;
    }
    if (node instanceof Element) {
      const tag = node.tagName.toUpperCase();
      if (IGNORED_TAGS.has(tag) || tag === 'IMG') return;
      if (tag === 'BR') {
        result += '\n';
        structuralBreak = false;
        return;
      }
    }
    for (const child of node.childNodes) {
      const block = child instanceof Element && PLAIN_TEXT_BLOCKS.has(child.tagName.toUpperCase());
      if (block && result && !result.endsWith('\n')) result += '\n';
      read(child, depth + 1);
      if (block && !result.endsWith('\n')) {
        result += '\n';
        structuralBreak = true;
      }
    }
  };

  try {
    read(template.content, 0);
  } catch (err) {
    if (err instanceof BudgetExceededError) {
      return boundedFallbackPlainText(fragment);
    }
    throw err;
  }

  return structuralBreak ? result.slice(0, -1) : result;
}

/**
 * Converts clipboard `text/html` into clean Markdown using an inert `<template>`.
 * Returns `null` when conversion should fall back to `plainText` verbatim
 * (oversize input, DOM traversal cap exceeded, syntax-highlighted code editor HTML,
 * or zero semantic formatting added).
 */
export function clipboardHtmlToMarkdown(html: string, plainText = ''): string | null {
  if (!html) return null;
  if (html.length > MAX_CLIPBOARD_HTML_CHARS) return null;

  const fragment = extractHtmlFragment(html);
  const template = document.createElement('template');
  template.innerHTML = fragment;

  const state: ConversionState = {
    budget: { nodes: 0 },
    hasSemanticFormatting: false,
  };

  try {
    if (plainText.length > 0 && isSyntaxHighlightedCodeHtml(template.content, state.budget)) {
      return null;
    }
    const blocks = renderChildrenAsBlocks(
      template.content,
      { bold: false, italic: false, strike: false },
      state,
      0,
    );
    const markdown = joinRenderedBlocks(blocks);
    if (!markdown) return null;
    if (!state.hasSemanticFormatting && plainText.length > 0) return null;
    return markdown;
  } catch (err) {
    if (err instanceof BudgetExceededError) return null;
    throw err;
  }
}

export interface ClipboardPasteInput {
  html?: string | null;
  plainText?: string | null;
  asPlainText?: boolean;
}

/**
 * Resolves clipboard data into the plain string inserted into the chat composer.
 */
export function clipboardPasteText({ html, plainText, asPlainText = false }: ClipboardPasteInput): string {
  const plain = plainText ?? '';
  const rich = html ?? '';

  if (asPlainText) {
    if (plain.length > 0) return plain;
    if (rich.length > 0) return clipboardHtmlToPlainText(rich);
    return '';
  }

  if (!rich) return plain;
  if (rich.length > MAX_CLIPBOARD_HTML_CHARS) {
    return plain.length > 0 ? plain : boundedFallbackPlainText(rich);
  }

  const converted = clipboardHtmlToMarkdown(rich, plain);
  if (converted !== null) return converted;
  if (plain.length > 0) return plain;
  return clipboardHtmlToPlainText(rich);
}
