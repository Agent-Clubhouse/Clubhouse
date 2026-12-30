import type { AgentArtifactAnchor, AgentArtifactMentionTarget, AgentArtifactMetadata } from './agent-artifact-types';
import { DEFAULT_DISPATCHER_NAME, dispatcherRoleDisplayName } from './dispatcher-name';

export interface SortableArtifact {
  artifactId: string;
  latestVersion: number;
  versionDetails?: ReadonlyArray<{ version: number; createdAt: number; bytes?: number }>;
  latest?: { createdAt: number; version?: number };
}

function recentTimestamp(artifact: SortableArtifact): number {
  let latest = 0;
  if (Array.isArray(artifact.versionDetails)) {
    for (const detail of artifact.versionDetails) {
      if (Number.isFinite(detail.createdAt) && detail.createdAt > latest) {
        latest = detail.createdAt;
      }
    }
  }
  if (artifact.latest && Number.isFinite(artifact.latest.createdAt) && artifact.latest.createdAt > latest) {
    latest = artifact.latest.createdAt;
  }
  return latest;
}

/**
 * Pure sort: most recently edited artifacts first (highest `createdAt` across
 * `versionDetails` or `latest.createdAt`), deterministic tie-break by
 * `latestVersion` descending then `artifactId` ascending.
 */
export function sortArtifactsByRecent<T extends SortableArtifact>(artifacts: readonly T[]): T[] {
  return [...artifacts].sort((a, b) => {
    const timeDiff = recentTimestamp(b) - recentTimestamp(a);
    if (timeDiff !== 0) return timeDiff;
    const versionDiff = b.latestVersion - a.latestVersion;
    if (versionDiff !== 0) return versionDiff;
    if (a.artifactId < b.artifactId) return -1;
    if (a.artifactId > b.artifactId) return 1;
    return 0;
  });
}

/** Pure numeric descending version sort (`[1, 2, 10]` -> `[10, 2, 1]`). */
export function sortVersionsNewestFirst(versions: readonly number[]): number[] {
  return [...versions].sort((a, b) => b - a);
}

/** Clean user-facing label for quick Dispatcher assignment, falling back to `"Assign to Dispatcher"`. */
export function assignToDispatcherLabel(name?: string | null): string {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  const display = dispatcherRoleDisplayName('chat', trimmed || DEFAULT_DISPATCHER_NAME);
  return `Assign to ${display}`;
}

/** Mention token for the configured Dispatcher, falling back to `"@Dispatcher"`. */
export function assignToDispatcherMention(name?: string | null): string {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  const display = dispatcherRoleDisplayName('chat', trimmed || DEFAULT_DISPATCHER_NAME);
  return `@${display}`;
}

function isAsciiAlphaNum(code: number): boolean {
  return (code >= 48 && code <= 57) // 0-9
    || (code >= 65 && code <= 90) // A-Z
    || (code >= 97 && code <= 122); // a-z
}

function isIdentifierChar(code: number): boolean {
  return isAsciiAlphaNum(code) || code === 95 || code >= 128; // _ or non-ASCII letter/digit
}

function isEmailPrefixChar(code: number): boolean {
  // Block @ immediately preceded by email local-part characters or another @
  return isIdentifierChar(code)
    || code === 46 // .
    || code === 45 // -
    || code === 43 // +
    || code === 37 // %
    || code === 64; // @
}

function hasCleanTrailingBoundary(lowerText: string, end: number): boolean {
  if (end >= lowerText.length) return true;
  const next = lowerText.charCodeAt(end);
  if (isIdentifierChar(next)) return false;
  // Reject domain/handle suffixes like `@Navi.com` or `@Navi-bot`, while allowing sentence punctuation `@Navi.` or `@Navi - check`.
  if ((next === 46 || next === 45) && end + 1 < lowerText.length && isIdentifierChar(lowerText.charCodeAt(end + 1))) {
    return false;
  }
  return true;
}

export type ArtifactMentionCandidate = Pick<AgentArtifactMentionTarget, 'agentId' | 'name'>;

export interface ParsedArtifactMentions {
  /** Unambiguously matched agent IDs, deduplicated in order of appearance. */
  agentIds: string[];
  /** Display names that matched two or more distinct targets and were NOT auto-picked. */
  ambiguousNames: string[];
}

/**
 * Strictly linear-time O(n * uniqueNames) case-insensitive `@<name>` mention parser.
 * Never uses superlinear regexes. Enforces clean token boundaries (rejecting emails
 * like `foo@Navi.com`), matches longest names first so prefixes do not shadow longer
 * names, treats duplicate normalized names across targets as ambiguous (never picking
 * the first match), and deduplicates returned IDs/names in order of appearance.
 */
export function parseArtifactMentionsDetailed(
  text: string,
  targets: readonly ArtifactMentionCandidate[],
): ParsedArtifactMentions {
  if (!text || targets.length === 0) return { agentIds: [], ambiguousNames: [] };

  const byLowerName = new Map<string, { displayName: string; agentIds: Set<string> }>();
  for (const target of targets) {
    if (!target || typeof target.agentId !== 'string' || !target.agentId || typeof target.name !== 'string') continue;
    const trimmed = target.name.trim();
    if (!trimmed) continue;
    const lowerName = trimmed.toLowerCase();
    const existing = byLowerName.get(lowerName);
    if (existing) {
      existing.agentIds.add(target.agentId);
    } else {
      byLowerName.set(lowerName, { displayName: trimmed, agentIds: new Set([target.agentId]) });
    }
  }
  if (byLowerName.size === 0) return { agentIds: [], ambiguousNames: [] };

  // Longest name first so `@Navi Pro` is never shadowed by `@Navi`.
  const candidates = [...byLowerName.entries()]
    .map(([lowerName, group]) => ({ lowerName, displayName: group.displayName, agentIds: [...group.agentIds] }))
    .sort((a, b) => b.lowerName.length - a.lowerName.length);

  const lowerText = text.toLowerCase();
  const seenIds = new Set<string>();
  const seenAmbiguous = new Set<string>();
  const agentIds: string[] = [];
  const ambiguousNames: string[] = [];

  for (let i = 0; i < lowerText.length; i++) {
    if (lowerText.charCodeAt(i) !== 64) continue; // '@'
    if (i > 0 && isEmailPrefixChar(lowerText.charCodeAt(i - 1))) continue;

    for (const candidate of candidates) {
      const start = i + 1;
      const end = start + candidate.lowerName.length;
      if (end > lowerText.length) continue;
      if (!lowerText.startsWith(candidate.lowerName, start)) continue;
      if (!hasCleanTrailingBoundary(lowerText, end)) continue;

      if (candidate.agentIds.length === 1) {
        const id = candidate.agentIds[0];
        if (!seenIds.has(id)) {
          seenIds.add(id);
          agentIds.push(id);
        }
      } else if (!seenAmbiguous.has(candidate.lowerName)) {
        seenAmbiguous.add(candidate.lowerName);
        ambiguousNames.push(candidate.displayName);
      }
      i = end - 1;
      break;
    }
  }

  return { agentIds, ambiguousNames };
}

/**
 * Strictly linear-time O(n * targets) case-insensitive `@<name>` mention parser.
 * Returns only unambiguously matched `agentId`s (duplicate names across targets are
 * never guessed; use `parseArtifactMentionsDetailed` to inspect `ambiguousNames`).
 */
export function parseArtifactMentions(
  text: string,
  targets: readonly ArtifactMentionCandidate[],
): string[] {
  return parseArtifactMentionsDetailed(text, targets).agentIds;
}

function stripControlAndBidiChars(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const isControl = code < 32 || (code >= 127 && code <= 159);
    const isBidi = (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
    out += (isControl || isBidi) ? ' ' : text[i];
  }
  return out;
}

function looksLikeRawCssSelector(text: string): boolean {
  if (!text) return false;
  if (text.includes(':nth-child(') || text.includes(':nth-of-type(')) return true;
  if (/^#[a-zA-Z_-][a-zA-Z0-9_\\-]*$/.test(text)) return true;
  if (/^\[[a-zA-Z_-][a-zA-Z0-9_-]*=(?:"[^"]*"|'[^']*'|[^\]]+)\]$/.test(text)) return true;
  if (/^[a-z][a-z0-9-]*(?:\s*>\s*[a-z][a-z0-9-]*)+$/i.test(text)) return true;
  return false;
}

/**
 * User-facing snippet for an artifact anchor.
 * NEVER returns raw CSS selectors (`#id`, `div:nth-child(...)`, `[data-testid=...]`),
 * returning only bounded clean quote text or empty string.
 */
export function anchorDisplaySummary(
  anchor?: Pick<AgentArtifactAnchor, 'selector' | 'textQuote'> | null,
  maxLength = 120,
): string {
  if (!anchor || typeof anchor.textQuote !== 'string') return '';
  const limit = Number.isSafeInteger(maxLength) && maxLength > 0 ? maxLength : 120;
  const cleaned = stripControlAndBidiChars(anchor.textQuote)
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (typeof anchor.selector === 'string' && anchor.selector.trim() && cleaned === anchor.selector.trim()) {
    return '';
  }
  if (looksLikeRawCssSelector(cleaned)) return '';
  if (cleaned.length <= limit) return cleaned;
  return limit <= 1 ? cleaned.slice(0, limit) : `${cleaned.slice(0, limit - 1)}…`;
}

export type ArtifactMetadataSortable = AgentArtifactMetadata;
