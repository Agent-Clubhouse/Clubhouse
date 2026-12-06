/**
 * Cursor-safe oldest-first FIFO segment retention for `<baseDir>/scribe/` (#4754).
 *
 * Follows the `local-retention.ts` pattern:
 * - Protected segments (actively written segments + raw segments holding any
 *   event at or after an active scribe's unread cursor) count toward the total
 *   size budget but are NEVER evicted.
 * - Unprotected segments are evicted oldest-first until total size is <= cap.
 * - Every deletion passes `assertSafeScribeDeletePath()` so files outside
 *   `<baseDir>/scribe/raw/` or `<baseDir>/scribe/episodes/`, symlinks, stray
 *   files, and `findings/` can never be deleted.
 */

import * as fsp from 'fs/promises';
import * as path from 'path';
import {
  assertSafeScribeDeletePath,
  EPISODE_SEGMENT_NAME_RE,
  RAW_SEGMENT_NAME_RE,
  validateScribeId,
  verifyExistingContainedDir,
} from './scribe-paths';

export type ScribeRetentionTier = 'raw' | 'episodes';

export interface ScribeSegmentInfo {
  readonly tier: ScribeRetentionTier;
  readonly scribeId: string;
  readonly fileName: string;
  readonly filePath: string;
  readonly timestampMs: number;
  readonly segmentSeq: number;
  readonly mtimeMs: number;
  readonly size: number;
  /** Highest raw event sequence number present in this segment (null if empty/episode/unknown). */
  readonly maxEventSeq: number | null;
  /** True if raw segment lines could not be parsed cleanly to determine maxEventSeq (fail-safe protect when active). */
  readonly hasUnknownSeq: boolean;
}

export interface ScribePruneOptions {
  readonly root: string;
  readonly tier: ScribeRetentionTier;
  readonly maxTotalBytes: number;
  /** Active segment paths currently being written; never deleted. */
  readonly protectPaths?: readonly string[];
  /**
   * Active scribe cursors (`scribeId -> cursor`). For `'raw'` tier only:
   * any segment belonging to an active scribe whose `maxEventSeq >= cursor`
   * (or `hasUnknownSeq`) is protected and never evicted.
   */
  readonly activeCursors?: ReadonlyMap<string, number>;
  /** Optional cached maxEventSeq lookup by resolved segment path to avoid re-reading disk. */
  readonly knownMaxSeq?: ReadonlyMap<string, { maxEventSeq: number | null; hasUnknownSeq: boolean }>;
}

export interface ScribePruneResult {
  deleted: string[];
  remainingBytes: number;
  protectedBytes: number;
}

const SEGMENT_PARSE_RE = /^(?:events|episodes)-(\d+)-(\d+)\.jsonl$/;

export function formatSegmentName(tier: ScribeRetentionTier, timestampMs: number, segmentSeq: number): string {
  const prefix = tier === 'raw' ? 'events' : 'episodes';
  const tsPart = String(Math.max(0, Math.trunc(timestampMs))).padStart(16, '0');
  const seqPart = String(Math.max(1, Math.trunc(segmentSeq))).padStart(6, '0');
  return `${prefix}-${tsPart}-${seqPart}.jsonl`;
}

export function parseSegmentName(fileName: string): { timestampMs: number; segmentSeq: number } | null {
  const m = SEGMENT_PARSE_RE.exec(fileName);
  if (!m) return null;
  const timestampMs = Number(m[1]);
  const segmentSeq = Number(m[2]);
  if (!Number.isFinite(timestampMs) || !Number.isFinite(segmentSeq)) return null;
  return { timestampMs, segmentSeq };
}

/**
 * Reads a raw JSONL segment to determine its highest event sequence number.
 * Gracefully tolerates an incomplete trailing line from a crash mid-write.
 */
export async function inspectRawSegmentMaxSeq(
  filePath: string,
): Promise<{ maxEventSeq: number | null; hasUnknownSeq: boolean }> {
  let content: string;
  try {
    content = await fsp.readFile(filePath, 'utf8');
  } catch {
    // telemetry-exempt: unreadable segment fails safe by marking unknown seq so active cursors stay protected
    return { maxEventSeq: null, hasUnknownSeq: true };
  }
  const lines = content.split('\n');
  let maxSeq: number | null = null;
  let parsedAny = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as {
        kind?: string;
        event?: { seq?: unknown };
        lastDroppedSeq?: unknown;
      };
      parsedAny = true;
      const candidate = parsed.kind === 'event'
        ? parsed.event?.seq
        : parsed.kind === 'backpressure_truncation'
          ? parsed.lastDroppedSeq
          : undefined;
      if (typeof candidate === 'number' && Number.isFinite(candidate)) {
        maxSeq = maxSeq === null ? candidate : Math.max(maxSeq, candidate);
      }
    } catch {
      // telemetry-exempt: tolerate torn trailing crash line; fail safe on mid-file corruption
      const isTrailing = i === lines.length - 1 || lines.slice(i + 1).every((l) => !l.trim());
      if (!isTrailing) {
        return { maxEventSeq: maxSeq, hasUnknownSeq: true };
      }
    }
  }
  if (!parsedAny && content.trim().length > 0) {
    return { maxEventSeq: null, hasUnknownSeq: true };
  }
  return { maxEventSeq: maxSeq, hasUnknownSeq: false };
}

/**
 * Lists all valid managed segments under `<root>/<tier>/<scribeId>/`, sorted oldest-first.
 * Skips symlinks, non-directories, and stray files without throwing.
 */
export async function listTierSegments(
  root: string,
  tier: ScribeRetentionTier,
  opts: {
    scribeId?: string;
    inspectRawSeq?: boolean;
    knownMaxSeq?: ReadonlyMap<string, { maxEventSeq: number | null; hasUnknownSeq: boolean }>;
  } = {},
): Promise<ScribeSegmentInfo[]> {
  const tierDir = path.join(root, tier);
  try {
    const verified = await verifyExistingContainedDir(root, tierDir);
    if (!verified) return [];
  } catch {
    // telemetry-exempt: missing or unsafe tier directory yields empty listing without throwing
    return [];
  }

  let scribeEntries: import('fs').Dirent[];
  try {
    scribeEntries = await fsp.readdir(tierDir, { withFileTypes: true });
  } catch {
    // telemetry-exempt: unreadable tier directory yields empty listing
    return [];
  }

  const nameRe = tier === 'raw' ? RAW_SEGMENT_NAME_RE : EPISODE_SEGMENT_NAME_RE;
  const segments: ScribeSegmentInfo[] = [];

  for (const dirEntry of scribeEntries) {
    if (!dirEntry.isDirectory() || dirEntry.isSymbolicLink()) continue;
    if (opts.scribeId !== undefined && dirEntry.name !== opts.scribeId) continue;
    try {
      validateScribeId(dirEntry.name, 'scribeId');
    } catch {
      // telemetry-exempt: skip non-scribe subdirectories safely
      continue;
    }

    const scribeDir = path.join(tierDir, dirEntry.name);
    try {
      const verifiedSub = await verifyExistingContainedDir(root, scribeDir);
      if (!verifiedSub) continue;
    } catch {
      // telemetry-exempt: skip symlinked or uncontained subdirectories safely
      continue;
    }

    let files: import('fs').Dirent[];
    try {
      files = await fsp.readdir(scribeDir, { withFileTypes: true });
    } catch {
      // telemetry-exempt: skip unreadable scribe subdirectory
      continue;
    }

    for (const fileEntry of files) {
      if (!fileEntry.isFile() || fileEntry.isSymbolicLink()) continue;
      if (!nameRe.test(fileEntry.name)) continue;
      const parsedName = parseSegmentName(fileEntry.name);
      if (!parsedName) continue;

      const filePath = path.join(scribeDir, fileEntry.name);
      try {
        const stat = await fsp.lstat(filePath);
        if (!stat.isFile() || stat.isSymbolicLink()) continue;

        let maxEventSeq: number | null = null;
        let hasUnknownSeq = false;
        if (tier === 'raw' && opts.inspectRawSeq) {
          const resolved = path.resolve(filePath);
          const cached = opts.knownMaxSeq?.get(resolved);
          if (cached) {
            maxEventSeq = cached.maxEventSeq;
            hasUnknownSeq = cached.hasUnknownSeq;
          } else {
            const inspected = await inspectRawSegmentMaxSeq(filePath);
            maxEventSeq = inspected.maxEventSeq;
            hasUnknownSeq = inspected.hasUnknownSeq;
          }
        }

        segments.push({
          tier,
          scribeId: dirEntry.name,
          fileName: fileEntry.name,
          filePath,
          timestampMs: parsedName.timestampMs,
          segmentSeq: parsedName.segmentSeq,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          maxEventSeq,
          hasUnknownSeq,
        });
      } catch {
        // telemetry-exempt: segment gone or unreadable during scan; skip cleanly
      }
    }
  }

  // Deterministic oldest-first ordering (handles same-millisecond writes on fast filesystems).
  segments.sort((a, b) =>
    (a.timestampMs - b.timestampMs)
    || (a.segmentSeq - b.segmentSeq)
    || (a.mtimeMs - b.mtimeMs)
    || a.filePath.localeCompare(b.filePath));

  return segments;
}

/**
 * Determines whether a raw segment must be protected from FIFO eviction
 * because it holds events at or after an active scribe's unread cursor.
 */
export function isSegmentCursorProtected(
  seg: Pick<ScribeSegmentInfo, 'tier' | 'scribeId' | 'maxEventSeq' | 'hasUnknownSeq'>,
  activeCursors?: ReadonlyMap<string, number>,
): boolean {
  if (seg.tier !== 'raw' || !activeCursors) return false;
  const cursor = activeCursors.get(seg.scribeId);
  if (cursor === undefined) return false;
  if (seg.hasUnknownSeq) return true;
  if (seg.maxEventSeq === null) return false;
  return seg.maxEventSeq >= cursor;
}

/**
 * Prunes `<root>/<tier>/` oldest-first down to `maxTotalBytes` (local-retention.ts pattern).
 * Protected files count toward the total byte sum but are NEVER evicted.
 * Never throws.
 */
export async function pruneScribeTier(opts: ScribePruneOptions): Promise<ScribePruneResult> {
  const deleted: string[] = [];
  if (opts.maxTotalBytes <= 0) {
    const existing = await listTierSegments(opts.root, opts.tier);
    const total = existing.reduce((sum, s) => sum + s.size, 0);
    return { deleted, remainingBytes: total, protectedBytes: 0 };
  }

  const protectSet = new Set((opts.protectPaths ?? []).map((p) => path.resolve(p)));
  const segments = await listTierSegments(opts.root, opts.tier, {
    inspectRawSeq: opts.tier === 'raw',
    knownMaxSeq: opts.knownMaxSeq,
  });

  let totalBytes = segments.reduce((sum, s) => sum + s.size, 0);
  let protectedBytes = 0;

  const isProtected = (seg: ScribeSegmentInfo): boolean =>
    protectSet.has(path.resolve(seg.filePath))
    || isSegmentCursorProtected(seg, opts.activeCursors);

  for (const seg of segments) {
    if (isProtected(seg)) protectedBytes += seg.size;
  }

  for (const seg of segments) {
    if (totalBytes <= opts.maxTotalBytes) break;
    if (isProtected(seg)) continue;
    try {
      await assertSafeScribeDeletePath(opts.root, seg.filePath, opts.tier);
      await fsp.unlink(seg.filePath);
      deleted.push(seg.filePath);
      totalBytes -= seg.size;
    } catch {
      // telemetry-exempt: containment failure, race, or already gone; leave file intact and continue pruning
    }
  }

  return {
    deleted,
    remainingBytes: Math.max(0, totalBytes),
    protectedBytes,
  };
}
