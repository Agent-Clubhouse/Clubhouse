#!/usr/bin/env node
// Nightly Linux V8 coverage merge and summary helper (#4530).
// Merges per-shard Istanbul JSON coverage maps (`coverage-final.json`) with
// canonical `@vitest/istanbul-lib-coverage`, normalizes file locations to
// repository-relative POSIX paths, computes exact weighted global and
// per-directory metrics, fails loudly on missing/failed/inconsistent shards,
// and writes a Markdown summary (four global metrics + ten least-covered dirs).

import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCoverageMap, createCoverageSummary } from '@vitest/istanbul-lib-coverage';

export const DEFAULT_EXPECTED_SHARDS = 2;
export const DEFAULT_BOTTOM_DIRS = 10;
export const MAX_COVERAGE_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_META_FILE_BYTES = 64 * 1024;
export const COVERAGE_SCOPE_LABEL = 'src/**/*.{ts,tsx} (excluding tests, QA, .d.ts, mocks, fixtures, test-utils)';

const SHARD_DIR_PATTERN = /^coverage-([a-z0-9._-]+)-(\d+)$/i;

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {string} value */
function hasControlChar(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** @param {unknown} value */
function isNonNegativeInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/** @param {unknown} loc */
function isValidPosition(loc) {
  return isPlainObject(loc)
    && typeof loc.line === 'number' && Number.isFinite(loc.line)
    && (loc.column === null || loc.column === undefined || (typeof loc.column === 'number' && Number.isFinite(loc.column)));
}

/** @param {unknown} range */
function isValidRange(range) {
  return isPlainObject(range) && isValidPosition(range.start) && isValidPosition(range.end);
}

/** @param {string} value */
function normalizePosixRoot(value) {
  let normalized = value.trim().replaceAll('\\', '/');
  if (normalized.startsWith('file://')) {
    normalized = normalized.slice('file://'.length);
    if (/^\/[A-Za-z]:\//.test(normalized)) {
      normalized = normalized.slice(1);
    }
  }
  while (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  if (/^[A-Za-z]:\//.test(normalized)) {
    normalized = `${normalized[0].toUpperCase()}${normalized.slice(1)}`;
  }
  return normalized;
}

/**
 * Normalizes a raw coverage file path (absolute runner path, file URL, Windows
 * separators, or repo-relative path) into a canonical POSIX repo-relative path
 * under `src/`. Rejects traversal, control characters, and out-of-repo paths.
 * @param {string} rawPath
 * @param {string} [repoRoot]
 * @returns {string}
 */
export function normalizeCoveragePath(rawPath, repoRoot = process.cwd()) {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw new Error('Coverage entry path must be a non-empty string');
  }
  if (hasControlChar(rawPath)) {
    throw new Error('Coverage entry path contains control characters');
  }

  let candidate = rawPath.trim().replaceAll('\\', '/');
  if (candidate.startsWith('file://')) {
    candidate = candidate.slice('file://'.length);
    if (/^\/[A-Za-z]:\//.test(candidate)) {
      candidate = candidate.slice(1);
    }
  }

  const isDriveAbsolute = /^[A-Za-z]:\//.test(candidate);
  if (isDriveAbsolute) {
    candidate = `${candidate[0].toUpperCase()}${candidate.slice(1)}`;
  }

  const isAbsolute = candidate.startsWith('/') || isDriveAbsolute;
  if (isAbsolute) {
    const normalizedRoot = normalizePosixRoot(repoRoot);
    if (!normalizedRoot) {
      throw new Error(`Absolute coverage path cannot be resolved without repoRoot: ${rawPath}`);
    }
    const prefix = normalizedRoot === '/' ? '/' : `${normalizedRoot}/`;
    if (!candidate.startsWith(prefix)) {
      throw new Error(`Coverage path is outside repo root (${normalizedRoot}): ${rawPath}`);
    }
    candidate = candidate.slice(prefix.length);
  } else {
    while (candidate.startsWith('./')) {
      candidate = candidate.slice(2);
    }
  }

  const segments = candidate.split('/');
  if (segments.length === 0 || segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`Invalid or traversal coverage path: ${rawPath}`);
  }
  if (segments[0] !== 'src') {
    throw new Error(`Coverage path outside measured src/ scope: ${candidate}`);
  }

  return segments.join('/');
}

/**
 * Parses a downloaded coverage shard directory name (`coverage-<os>-<shard>`).
 * Returns null if the directory name does not match the coverage shard format.
 * @param {string} dirName
 */
export function parseShardArtifactDirName(dirName) {
  const match = SHARD_DIR_PATTERN.exec(dirName);
  if (!match) return null;
  const [, rawOs, rawShard] = match;
  const shard = Number.parseInt(rawShard, 10);
  if (!Number.isInteger(shard) || shard < 1) return null;
  return {
    os: rawOs.toLowerCase(),
    shard,
    artifactName: dirName,
  };
}

/**
 * Validates and normalizes one Istanbul `FileCoverageData` entry from
 * `coverage-final.json`.
 * @param {string} rawKey
 * @param {unknown} rawEntry
 * @param {string} repoRoot
 */
function validateAndNormalizeFileEntry(rawKey, rawEntry, repoRoot) {
  if (!isPlainObject(rawEntry)) {
    throw new Error(`Coverage entry for "${rawKey}" must be an object`);
  }
  if (typeof rawEntry.path !== 'string') {
    throw new Error(`Coverage entry for "${rawKey}" is missing a string path`);
  }

  const normalizedKey = normalizeCoveragePath(rawKey, repoRoot);
  const normalizedPath = normalizeCoveragePath(rawEntry.path, repoRoot);
  if (normalizedKey !== normalizedPath) {
    throw new Error(`Coverage key (${normalizedKey}) does not match entry.path (${normalizedPath})`);
  }

  for (const field of ['statementMap', 'fnMap', 'branchMap', 's', 'f', 'b']) {
    if (!isPlainObject(rawEntry[field])) {
      throw new Error(`Coverage entry for "${normalizedPath}" is missing object field "${field}"`);
    }
  }

  const statementMap = /** @type {Record<string, unknown>} */ (rawEntry.statementMap);
  const fnMap = /** @type {Record<string, unknown>} */ (rawEntry.fnMap);
  const branchMap = /** @type {Record<string, unknown>} */ (rawEntry.branchMap);
  const s = /** @type {Record<string, unknown>} */ (rawEntry.s);
  const f = /** @type {Record<string, unknown>} */ (rawEntry.f);
  const b = /** @type {Record<string, unknown>} */ (rawEntry.b);

  for (const [id, count] of Object.entries(s)) {
    if (!isNonNegativeInt(count)) {
      throw new Error(`Invalid statement hit count for "${normalizedPath}"#${id}`);
    }
    if (!isValidRange(statementMap[id])) {
      throw new Error(`Missing or invalid statementMap range for "${normalizedPath}"#${id}`);
    }
  }

  for (const [id, count] of Object.entries(f)) {
    if (!isNonNegativeInt(count)) {
      throw new Error(`Invalid function hit count for "${normalizedPath}"#${id}`);
    }
    const fnEntry = fnMap[id];
    if (!isPlainObject(fnEntry) || !isValidRange(fnEntry.loc)) {
      throw new Error(`Missing or invalid fnMap entry for "${normalizedPath}"#${id}`);
    }
  }

  for (const [id, counts] of Object.entries(b)) {
    if (!Array.isArray(counts) || counts.some((count) => !isNonNegativeInt(count))) {
      throw new Error(`Invalid branch hit counts for "${normalizedPath}"#${id}`);
    }
    const branchEntry = branchMap[id];
    if (
      !isPlainObject(branchEntry)
      || !Array.isArray(branchEntry.locations)
      || branchEntry.locations.length === 0
      || !isValidRange(branchEntry.locations[0])
    ) {
      throw new Error(`Missing or invalid branchMap entry for "${normalizedPath}"#${id}`);
    }
  }

  /** @type {Record<string, unknown>} */
  const normalized = {
    path: normalizedPath,
    statementMap,
    fnMap,
    branchMap,
    s,
    f,
    b,
  };
  if (rawEntry.all === true) {
    normalized.all = true;
  }
  if (isPlainObject(rawEntry.bT)) {
    normalized.bT = rawEntry.bT;
  }
  return { canonicalPath: normalizedPath, entry: normalized };
}

/**
 * Reads a bounded UTF-8 JSON file with pre-read size enforcement.
 * @param {string} filePath
 * @param {number} maxBytes
 * @param {string} label
 */
function readBoundedJson(filePath, maxBytes, label) {
  if (!existsSync(filePath)) {
    throw new Error(`Missing ${label}: ${path.basename(filePath)}`);
  }
  const stat = statSync(filePath);
  if (!stat.isFile()) {
    throw new Error(`${label} is not a regular file: ${path.basename(filePath)}`);
  }
  if (stat.size === 0) {
    throw new Error(`Empty ${label} (0 bytes): ${path.basename(filePath)}`);
  }
  if (stat.size > maxBytes) {
    throw new Error(`${label} exceeds size cap (${stat.size} > ${maxBytes} bytes): ${path.basename(filePath)}`);
  }
  const raw = readFileSync(filePath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Malformed JSON in ${label}: ${message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`${label} must contain a JSON object`);
  }
  return { parsed, bytes: stat.size };
}

/**
 * Converts a `@vitest/istanbul-lib-coverage` Totals object into a safe metric
 * structure where `total === 0` yields `pct: null` (never misleading `100%`).
 * @param {{ total: number, covered: number, skipped: number, pct: number | 'Unknown' }} raw
 */
function toMetric(raw) {
  const total = raw.total;
  const covered = raw.covered;
  const skipped = raw.skipped;
  const pct = total > 0 && typeof raw.pct === 'number' ? raw.pct : null;
  return { covered, total, skipped, pct };
}

/**
 * Exact rational comparison of `aCovered / aTotal` vs `bCovered / bTotal`
 * without floating-point rounding drift. Zero-denominator ratios sort after
 * defined ratios (treated as `1/1`) so real uncovered work ranks first.
 * @param {{ covered: number, total: number }} a
 * @param {{ covered: number, total: number }} b
 */
function compareRatioAsc(a, b) {
  const aCov = a.total > 0 ? a.covered : 1;
  const aTot = a.total > 0 ? a.total : 1;
  const bCov = b.total > 0 ? b.covered : 1;
  const bTot = b.total > 0 ? b.total : 1;
  const lhs = aCov * bTot;
  const rhs = bCov * aTot;
  if (lhs !== rhs) return lhs < rhs ? -1 : 1;
  return 0;
}

/**
 * Merges coverage shard artifacts from `artifactsDir` using canonical
 * `@vitest/istanbul-lib-coverage`, validating shard completeness, metadata
 * consistency, file paths, and denominators.
 * @param {{
 *   artifactsDir: string,
 *   repoRoot?: string,
 *   expectedShards?: number,
 *   expectedSha?: string,
 *   bottomDirs?: number,
 *   maxCoverageFileBytes?: number,
 * }} options
 */
export function mergeCoverageArtifacts(options) {
  const artifactsDir = options.artifactsDir;
  const repoRoot = options.repoRoot ?? process.cwd();
  const expectedShards = options.expectedShards ?? DEFAULT_EXPECTED_SHARDS;
  const expectedSha = options.expectedSha?.trim() || null;
  const bottomDirs = options.bottomDirs ?? DEFAULT_BOTTOM_DIRS;
  const maxCoverageFileBytes = options.maxCoverageFileBytes ?? MAX_COVERAGE_FILE_BYTES;

  /** @type {string[]} */
  const errors = [];
  /** @type {Array<{
   *   shard: number | null,
   *   artifactName: string,
   *   os: string | null,
   *   sha: string | null,
   *   unitOutcome: string | null,
   *   fileCount: number,
   *   coverageBytes: number,
   *   status: 'ok' | 'missing' | 'failed' | 'invalid',
   *   error: string | null,
   * }>} */
  const shards = [];

  if (!Number.isInteger(expectedShards) || expectedShards < 1) {
    throw new Error(`expectedShards must be a positive integer, got ${expectedShards}`);
  }
  if (!Number.isInteger(bottomDirs) || bottomDirs < 1) {
    throw new Error(`bottomDirs must be a positive integer, got ${bottomDirs}`);
  }

  const mergedMap = createCoverageMap({});
  /** @type {Map<number, string>} */
  const seenShards = new Map();
  /** @type {string | null} */
  let observedSha = expectedSha;
  /** @type {string | null} */
  let observedOs = null;

  if (!existsSync(artifactsDir) || !statSync(artifactsDir).isDirectory()) {
    errors.push(`Coverage artifacts directory not found: ${artifactsDir}`);
  } else {
    const entries = readdirSync(artifactsDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const dirent of entries) {
      if (!dirent.isDirectory()) {
        errors.push(`Unexpected non-directory entry in coverage artifacts dir: ${dirent.name}`);
        continue;
      }

      const parsedDir = parseShardArtifactDirName(dirent.name);
      if (!parsedDir) {
        errors.push(`Unrecognized coverage shard artifact directory: ${dirent.name}`);
        shards.push({
          shard: null,
          artifactName: dirent.name,
          os: null,
          sha: null,
          unitOutcome: null,
          fileCount: 0,
          coverageBytes: 0,
          status: 'invalid',
          error: `Unrecognized shard directory name: ${dirent.name}`,
        });
        continue;
      }

      const shardDirPath = path.join(artifactsDir, dirent.name);
      const shardRecord = {
        shard: parsedDir.shard,
        artifactName: dirent.name,
        os: parsedDir.os,
        sha: /** @type {string | null} */ (null),
        unitOutcome: /** @type {string | null} */ (null),
        fileCount: 0,
        coverageBytes: 0,
        status: /** @type {'ok' | 'missing' | 'failed' | 'invalid'} */ ('ok'),
        error: /** @type {string | null} */ (null),
      };

      if (parsedDir.shard > expectedShards) {
        shardRecord.status = 'invalid';
        shardRecord.error = `Shard index ${parsedDir.shard} exceeds expectedShards (${expectedShards})`;
        errors.push(`${dirent.name}: ${shardRecord.error}`);
        shards.push(shardRecord);
        continue;
      }

      if (seenShards.has(parsedDir.shard)) {
        shardRecord.status = 'invalid';
        shardRecord.error = `Duplicate shard ${parsedDir.shard} (already provided by ${seenShards.get(parsedDir.shard)})`;
        errors.push(`${dirent.name}: ${shardRecord.error}`);
        shards.push(shardRecord);
        continue;
      }
      seenShards.set(parsedDir.shard, dirent.name);

      // 1. Validate shard metadata.
      /** @type {Record<string, unknown> | null} */
      let meta = null;
      try {
        const metaResult = readBoundedJson(path.join(shardDirPath, 'shard-meta.json'), MAX_META_FILE_BYTES, 'shard metadata');
        meta = metaResult.parsed;
      } catch (error) {
        shardRecord.status = 'invalid';
        shardRecord.error = error instanceof Error ? error.message : String(error);
        errors.push(`${dirent.name}: ${shardRecord.error}`);
        shards.push(shardRecord);
        continue;
      }

      const metaShard = meta.shard;
      const metaTotal = meta.totalShards;
      const metaOutcome = typeof meta.unitOutcome === 'string' ? meta.unitOutcome : null;
      const metaSha = typeof meta.sha === 'string' && meta.sha.trim().length > 0 ? meta.sha.trim() : null;
      const metaOs = typeof meta.os === 'string' && meta.os.trim().length > 0 ? meta.os.trim().toLowerCase() : null;

      shardRecord.unitOutcome = metaOutcome;
      shardRecord.sha = metaSha;

      /** @type {string[]} */
      const metaIssues = [];
      if (metaShard !== parsedDir.shard) {
        metaIssues.push(`shard-meta.json shard (${String(metaShard)}) disagrees with artifact name (${parsedDir.shard})`);
      }
      if (metaTotal !== expectedShards) {
        metaIssues.push(`shard-meta.json totalShards (${String(metaTotal)}) disagrees with expectedShards (${expectedShards})`);
      }
      if (!metaOs) {
        metaIssues.push('shard-meta.json is missing os');
      } else if (metaOs !== parsedDir.os) {
        metaIssues.push(`shard-meta.json os (${metaOs}) disagrees with artifact name (${parsedDir.os})`);
      } else if (observedOs === null) {
        observedOs = metaOs;
      } else if (observedOs !== metaOs) {
        metaIssues.push(`shard-meta.json os (${metaOs}) disagrees with earlier shard os (${observedOs})`);
      }

      if (!metaSha) {
        metaIssues.push('shard-meta.json is missing sha');
      } else if (observedSha === null) {
        observedSha = metaSha;
      } else if (observedSha !== metaSha) {
        metaIssues.push(`shard-meta.json sha (${metaSha}) disagrees with expected sha (${observedSha})`);
      }

      if (metaOutcome !== 'success') {
        shardRecord.status = 'failed';
        shardRecord.error = `Unit shard ${parsedDir.shard}/${expectedShards} did not succeed (unitOutcome=${String(metaOutcome)})`;
        errors.push(`${dirent.name}: ${shardRecord.error}`);
        for (const issue of metaIssues) {
          errors.push(`${dirent.name}: ${issue}`);
        }
        shards.push(shardRecord);
        continue;
      }

      if (metaIssues.length > 0) {
        shardRecord.status = 'invalid';
        shardRecord.error = metaIssues.join('; ');
        for (const issue of metaIssues) {
          errors.push(`${dirent.name}: ${issue}`);
        }
        shards.push(shardRecord);
        continue;
      }

      // 2. Validate and normalize coverage-final.json into a per-shard CoverageMap.
      try {
        const covPath = path.join(shardDirPath, 'coverage-final.json');
        const { parsed: rawCoverage, bytes } = readBoundedJson(covPath, maxCoverageFileBytes, 'coverage-final.json');
        shardRecord.coverageBytes = bytes;

        const rawEntries = Object.entries(rawCoverage);
        if (rawEntries.length === 0) {
          throw new Error('coverage-final.json contains 0 file entries');
        }

        const shardMap = createCoverageMap({});
        /** @type {Set<string>} */
        const seenPathsInShard = new Set();

        for (const [rawKey, rawEntry] of rawEntries) {
          const { canonicalPath, entry } = validateAndNormalizeFileEntry(rawKey, rawEntry, repoRoot);
          if (seenPathsInShard.has(canonicalPath)) {
            throw new Error(`Duplicate canonical file path within shard ${parsedDir.shard}: ${canonicalPath}`);
          }
          seenPathsInShard.add(canonicalPath);
          shardMap.addFileCoverage(entry);
        }

        shardRecord.fileCount = seenPathsInShard.size;
        mergedMap.merge(shardMap);
      } catch (error) {
        shardRecord.status = 'invalid';
        shardRecord.error = error instanceof Error ? error.message : String(error);
        errors.push(`${dirent.name}: ${shardRecord.error}`);
      }

      shards.push(shardRecord);
    }
  }

  for (let i = 1; i <= expectedShards; i += 1) {
    if (!seenShards.has(i)) {
      const artifactName = `coverage-${observedOs ?? 'ubuntu-latest'}-${i}`;
      const message = `Missing expected coverage shard ${i}/${expectedShards} (${artifactName})`;
      errors.push(message);
      shards.push({
        shard: i,
        artifactName,
        os: observedOs,
        sha: null,
        unitOutcome: null,
        fileCount: 0,
        coverageBytes: 0,
        status: 'missing',
        error: message,
      });
    }
  }

  shards.sort((a, b) => {
    if (a.shard !== null && b.shard !== null && a.shard !== b.shard) return a.shard - b.shard;
    return a.artifactName.localeCompare(b.artifactName);
  });

  const mergedFiles = mergedMap.files().sort((a, b) => a.localeCompare(b));
  const globalSummary = mergedMap.getCoverageSummary();
  const totals = {
    lines: toMetric(globalSummary.lines),
    statements: toMetric(globalSummary.statements),
    branches: toMetric(globalSummary.branches),
    functions: toMetric(globalSummary.functions),
  };

  if (errors.length === 0 && totals.lines.total === 0 && totals.statements.total === 0) {
    errors.push('Merged coverage contains 0 coverable lines and 0 coverable statements');
  }

  /** @type {Map<string, { dir: string, summary: ReturnType<typeof createCoverageSummary>, fileCount: number, untestedFiles: number }>} */
  const dirBuckets = new Map();
  let untestedFileCount = 0;

  for (const relPath of mergedFiles) {
    const fc = mergedMap.fileCoverageFor(relPath);
    const fileSummary = fc.toSummary();
    const isUntested = (fileSummary.lines.total > 0 || fileSummary.statements.total > 0)
      && fileSummary.lines.covered === 0
      && fileSummary.statements.covered === 0;
    if (isUntested) {
      untestedFileCount += 1;
    }

    const dir = path.posix.dirname(relPath);
    let bucket = dirBuckets.get(dir);
    if (!bucket) {
      bucket = {
        dir,
        summary: createCoverageSummary(),
        fileCount: 0,
        untestedFiles: 0,
      };
      dirBuckets.set(dir, bucket);
    }
    bucket.summary.merge(fileSummary);
    bucket.fileCount += 1;
    if (isUntested) {
      bucket.untestedFiles += 1;
    }
  }

  let skippedZeroDenominatorDirs = 0;
  const rankableDirs = [];
  for (const bucket of dirBuckets.values()) {
    const lines = toMetric(bucket.summary.lines);
    const statements = toMetric(bucket.summary.statements);
    const branches = toMetric(bucket.summary.branches);
    const functions = toMetric(bucket.summary.functions);
    if (lines.total === 0 && statements.total === 0) {
      skippedZeroDenominatorDirs += 1;
      continue;
    }
    rankableDirs.push({
      dir: bucket.dir,
      fileCount: bucket.fileCount,
      untestedFiles: bucket.untestedFiles,
      uncoveredLines: lines.total - lines.covered,
      lines,
      statements,
      branches,
      functions,
    });
  }

  rankableDirs.sort((a, b) => {
    const primaryA = a.lines.total > 0 ? a.lines : a.statements;
    const primaryB = b.lines.total > 0 ? b.lines : b.statements;
    const primaryCmp = compareRatioAsc(primaryA, primaryB);
    if (primaryCmp !== 0) return primaryCmp;
    if (a.uncoveredLines !== b.uncoveredLines) return b.uncoveredLines - a.uncoveredLines;
    const stmtCmp = compareRatioAsc(a.statements, b.statements);
    if (stmtCmp !== 0) return stmtCmp;
    const branchCmp = compareRatioAsc(a.branches, b.branches);
    if (branchCmp !== 0) return branchCmp;
    return a.dir.localeCompare(b.dir);
  });

  const ok = errors.length === 0;
  return {
    ok,
    status: ok ? 'complete' : 'incomplete',
    scope: COVERAGE_SCOPE_LABEL,
    expectedShards,
    os: observedOs ?? 'ubuntu-latest',
    sha: observedSha,
    errors,
    shards,
    fileCount: mergedFiles.length,
    untestedFileCount,
    directoryCount: rankableDirs.length,
    skippedZeroDenominatorDirs,
    totals,
    leastCoveredDirs: rankableDirs.slice(0, bottomDirs),
  };
}

/** @param {string} value */
function escapeMarkdownCell(value) {
  return String(value)
    .replaceAll('\r', ' ')
    .replaceAll('\n', ' ')
    .replaceAll('|', '\\|')
    .replaceAll('`', '\\`')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/** @param {{ covered: number, total: number, pct: number | null }} metric */
function formatPct(metric) {
  return metric.pct === null ? 'N/A' : `${metric.pct.toFixed(2)}%`;
}

/** @param {{ covered: number, total: number, pct: number | null }} metric */
function formatMetricPair(metric) {
  return `${metric.covered}/${metric.total} (${formatPct(metric)})`;
}

/**
 * Formats a `mergeCoverageArtifacts` report into Markdown for `$GITHUB_STEP_SUMMARY`.
 * @param {ReturnType<typeof mergeCoverageArtifacts>} report
 */
export function formatMarkdownSummary(report) {
  const lines = [];
  lines.push('## Nightly Linux V8 Coverage Summary');
  lines.push('');

  const okShards = report.shards.filter((s) => s.status === 'ok').length;
  lines.push(`- **Status:** ${report.ok ? `Complete (${okShards}/${report.expectedShards} shards merged)` : `FAILED / INCOMPLETE (${okShards}/${report.expectedShards} shards valid)`}`);
  lines.push(`- **Scope:** \`${escapeMarkdownCell(report.scope)}\``);
  lines.push(`- **OS / Commit:** \`${escapeMarkdownCell(report.os)}\` / \`${escapeMarkdownCell(report.sha ?? 'unknown')}\``);
  lines.push(`- **Measured files:** ${report.fileCount} (${report.untestedFileCount} untested with 0 hits; ${report.skippedZeroDenominatorDirs} type-only/zero-denominator dirs omitted from ranking)`);
  lines.push('- **Thresholds:** None enforced yet (#4530 — observe real merged floors first).');
  lines.push('');

  if (!report.ok) {
    lines.push('### Shard / Merge Errors');
    lines.push('');
    for (const err of report.errors) {
      lines.push(`- ${escapeMarkdownCell(err)}`);
    }
    lines.push('');
    lines.push('### Shard Status');
    lines.push('');
    lines.push('| Shard | Artifact | Status | Unit Outcome | Files | Details |');
    lines.push('|---|---|---|---|---|---|');
    for (const shard of report.shards) {
      lines.push(
        `| ${shard.shard ?? '?'} | \`${escapeMarkdownCell(shard.artifactName)}\` | ${escapeMarkdownCell(shard.status)} | ${escapeMarkdownCell(shard.unitOutcome ?? 'unknown')} | ${shard.fileCount} | ${escapeMarkdownCell(shard.error ?? 'ok')} |`,
      );
    }
    lines.push('');
    lines.push('No complete merged coverage figures were published because one or more required shards were missing, failed, or inconsistent.');
    return `${lines.join('\n')}\n`;
  }

  lines.push('### Global Metrics (Merged Across All Linux Shards)');
  lines.push('');
  lines.push('| Metric | Covered | Total | Coverage |');
  lines.push('|---|---:|---:|---:|');
  lines.push(`| Lines | ${report.totals.lines.covered} | ${report.totals.lines.total} | ${formatPct(report.totals.lines)} |`);
  lines.push(`| Statements | ${report.totals.statements.covered} | ${report.totals.statements.total} | ${formatPct(report.totals.statements)} |`);
  lines.push(`| Branches | ${report.totals.branches.covered} | ${report.totals.branches.total} | ${formatPct(report.totals.branches)} |`);
  lines.push(`| Functions | ${report.totals.functions.covered} | ${report.totals.functions.total} | ${formatPct(report.totals.functions)} |`);
  lines.push('');

  lines.push(`### ${report.leastCoveredDirs.length} Least-Covered Directories`);
  lines.push('');
  if (report.leastCoveredDirs.length === 0) {
    lines.push('No coverable directories found.');
  } else {
    lines.push('| Rank | Directory | Files | Untested | Lines | Statements | Branches | Functions | Uncovered Lines |');
    lines.push('|---:|---|---:|---:|---:|---:|---:|---:|---:|');
    report.leastCoveredDirs.forEach((dir, index) => {
      lines.push(
        `| ${index + 1} | \`${escapeMarkdownCell(dir.dir)}\` | ${dir.fileCount} | ${dir.untestedFiles} | ${formatMetricPair(dir.lines)} | ${formatPct(dir.statements)} | ${formatPct(dir.branches)} | ${formatPct(dir.functions)} | ${dir.uncoveredLines} |`,
      );
    });
  }
  lines.push('');

  lines.push('### Shard Provenance');
  lines.push('');
  lines.push('| Shard | Artifact | Unit Outcome | Files |');
  lines.push('|---|---|---|---:|');
  for (const shard of report.shards) {
    lines.push(
      `| ${shard.shard}/${report.expectedShards} | \`${escapeMarkdownCell(shard.artifactName)}\` | ${escapeMarkdownCell(shard.unitOutcome ?? 'unknown')} | ${shard.fileCount} |`,
    );
  }

  return `${lines.join('\n')}\n`;
}

/** @param {string[]} argv */
export function parseCliArgs(argv) {
  /** @type {{
   *   artifactsDir: string | null,
   *   repoRoot: string,
   *   expectedShards: number,
   *   expectedSha: string | null,
   *   bottomDirs: number,
   *   stepSummary: boolean,
   *   json: boolean,
   * }} */
  const parsed = {
    artifactsDir: null,
    repoRoot: process.cwd(),
    expectedShards: DEFAULT_EXPECTED_SHARDS,
    expectedSha: null,
    bottomDirs: DEFAULT_BOTTOM_DIRS,
    stepSummary: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--artifacts-dir') {
      const value = argv[++i];
      if (!value) throw new Error('Usage: --artifacts-dir requires a directory path');
      parsed.artifactsDir = value;
    } else if (arg === '--repo-root') {
      const value = argv[++i];
      if (!value) throw new Error('Usage: --repo-root requires a directory path');
      parsed.repoRoot = value;
    } else if (arg === '--expected-shards') {
      const value = Number.parseInt(argv[++i] ?? '', 10);
      if (!Number.isInteger(value) || value < 1) {
        throw new Error('Usage: --expected-shards requires a positive integer');
      }
      parsed.expectedShards = value;
    } else if (arg === '--expected-sha') {
      const value = argv[++i];
      if (!value) throw new Error('Usage: --expected-sha requires a commit SHA');
      parsed.expectedSha = value;
    } else if (arg === '--bottom-dirs') {
      const value = Number.parseInt(argv[++i] ?? '', 10);
      if (!Number.isInteger(value) || value < 1) {
        throw new Error('Usage: --bottom-dirs requires a positive integer');
      }
      parsed.bottomDirs = value;
    } else if (arg === '--step-summary') {
      parsed.stepSummary = true;
    } else if (arg === '--json') {
      parsed.json = true;
    } else {
      throw new Error(`Usage: unknown argument "${arg}"`);
    }
  }

  if (!parsed.artifactsDir) {
    throw new Error('Usage: node scripts/ci/coverage-summary.mjs --artifacts-dir <dir> [--repo-root <dir>] [--expected-shards 2] [--expected-sha <sha>] [--bottom-dirs 10] [--step-summary] [--json]');
  }

  return parsed;
}

/**
 * Runs the CLI entry point and returns an exit code (0 when complete, 1 on error).
 * @param {string[]} argv
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   writeStdout?: (text: string) => void,
 *   writeStderr?: (text: string) => void,
 * }} [io]
 * @returns {number}
 */
export function runCli(argv, io = {}) {
  const env = io.env ?? process.env;
  const writeStdout = io.writeStdout ?? ((text) => process.stdout.write(text));
  const writeStderr = io.writeStderr ?? ((text) => process.stderr.write(text));

  let args;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeStderr(`${message}\n`);
    return 1;
  }

  const report = mergeCoverageArtifacts({
    artifactsDir: args.artifactsDir,
    repoRoot: args.repoRoot,
    expectedShards: args.expectedShards,
    expectedSha: args.expectedSha ?? undefined,
    bottomDirs: args.bottomDirs,
  });

  const markdown = formatMarkdownSummary(report);
  if (args.stepSummary && env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, markdown, 'utf8');
  }

  if (args.json) {
    writeStdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    writeStdout(markdown);
  }

  if (!report.ok) {
    writeStderr(`Coverage summary failed: ${report.errors.join(' | ')}\n`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exitCode = runCli(process.argv.slice(2));
}
