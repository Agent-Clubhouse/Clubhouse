#!/usr/bin/env node
// Minimal formatter and blob-presence guard for nightly Linux V8 coverage (#4530).
// Vitest 5.1.2's built-in `--reporter=blob` + `--merge-reports` performs the
// canonical V8 coverage union and writes `coverage-summary.json` via `json-summary`.
// This script uses only Node built-ins to verify expected distinct shard blobs
// and format the four global metrics and ten least-covered directories.

import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_BOTTOM_DIRS = 10;
export const MAX_SUMMARY_BYTES = 16 * 1024 * 1024;
const METRIC_KEYS = /** @type {const} */ (['lines', 'statements', 'branches', 'functions']);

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

/** @param {string} value */
function escapeMarkdown(value) {
  return String(value)
    .replaceAll('\r', ' ')
    .replaceAll('\n', ' ')
    .replaceAll('|', '\\|')
    .replaceAll('`', '\\`')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/** @param {string} value */
function normalizeRoot(value) {
  let root = value.trim().replaceAll('\\', '/');
  while (root.length > 1 && root.endsWith('/')) root = root.slice(0, -1);
  if (/^[A-Za-z]:\//.test(root)) root = `${root[0].toUpperCase()}${root.slice(1)}`;
  return root;
}

/**
 * Normalizes an absolute or relative file path from `coverage-summary.json`
 * into a repo-relative POSIX path under `src/`.
 * @param {string} rawPath
 * @param {string} [repoRoot]
 */
export function normalizeSrcPath(rawPath, repoRoot = process.cwd()) {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0 || hasControlChar(rawPath)) {
    throw new Error(`Invalid coverage file path: ${String(rawPath)}`);
  }
  let candidate = rawPath.trim().replaceAll('\\', '/');
  if (/^[A-Za-z]:\//.test(candidate)) {
    candidate = `${candidate[0].toUpperCase()}${candidate.slice(1)}`;
  }
  if (candidate.startsWith('/') || /^[A-Za-z]:\//.test(candidate)) {
    const root = normalizeRoot(repoRoot);
    const prefix = root === '/' ? '/' : `${root}/`;
    if (!root || !candidate.startsWith(prefix)) {
      throw new Error(`Coverage path outside repo root (${root}): ${rawPath}`);
    }
    candidate = candidate.slice(prefix.length);
  } else {
    while (candidate.startsWith('./')) candidate = candidate.slice(2);
  }
  const segments = candidate.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) {
    throw new Error(`Invalid or traversal coverage path: ${rawPath}`);
  }
  if (segments[0] !== 'src') {
    throw new Error(`Coverage path outside src/ scope: ${candidate}`);
  }
  return segments.join('/');
}

/** @param {unknown} raw @param {string} label */
function parseTotals(raw, label) {
  if (!isPlainObject(raw)) {
    throw new Error(`Missing metric object for ${label}`);
  }
  const { covered, total } = raw;
  if (
    typeof covered !== 'number' || !Number.isInteger(covered) || covered < 0
    || typeof total !== 'number' || !Number.isInteger(total) || total < 0
    || covered > total
  ) {
    throw new Error(`Invalid counts for ${label}`);
  }
  const pct = total > 0 ? Math.floor((1000 * 100 * covered) / total / 10) / 100 : null;
  return { covered, total, pct };
}

/** @param {unknown} entry @param {string} label */
function parseMetrics(entry, label) {
  if (!isPlainObject(entry)) {
    throw new Error(`Coverage summary entry for ${label} must be an object`);
  }
  return {
    lines: parseTotals(entry.lines, `${label}.lines`),
    statements: parseTotals(entry.statements, `${label}.statements`),
    branches: parseTotals(entry.branches, `${label}.branches`),
    functions: parseTotals(entry.functions, `${label}.functions`),
  };
}

/** @param {{ covered: number, total: number }} a @param {{ covered: number, total: number }} b */
function compareRatioAsc(a, b) {
  const lhs = (a.total > 0 ? a.covered : 1) * (b.total > 0 ? b.total : 1);
  const rhs = (b.total > 0 ? b.covered : 1) * (a.total > 0 ? a.total : 1);
  return lhs === rhs ? 0 : lhs < rhs ? -1 : 1;
}

/**
 * Verifies that `blobDir` contains exactly the expected distinct, non-empty
 * shard blob files and no unexpected files or subdirectories.
 * @param {string} blobDir
 * @param {string[]} expectedFiles
 */
export function verifyExpectedBlobs(blobDir, expectedFiles) {
  const uniqueExpected = [...new Set(expectedFiles)].sort();
  if (uniqueExpected.length !== expectedFiles.length || uniqueExpected.length === 0) {
    throw new Error('expectedFiles must be a non-empty list of distinct blob filenames');
  }
  if (!existsSync(blobDir) || !statSync(blobDir).isDirectory()) {
    return { ok: false, missing: uniqueExpected, empty: [], unexpected: [] };
  }
  const found = readdirSync(blobDir).sort();
  const foundSet = new Set(found);
  const expectedSet = new Set(uniqueExpected);
  /** @type {string[]} */
  const missing = [];
  /** @type {string[]} */
  const empty = [];
  for (const name of uniqueExpected) {
    if (!foundSet.has(name)) {
      missing.push(name);
      continue;
    }
    const stat = statSync(path.join(blobDir, name));
    if (!stat.isFile() || stat.size === 0) empty.push(name);
  }
  const unexpected = found.filter((name) => !expectedSet.has(name));
  return {
    ok: missing.length === 0 && empty.length === 0 && unexpected.length === 0,
    missing,
    empty,
    unexpected,
  };
}

/**
 * Verifies that each expected shard summary artifact directory under
 * `summariesDir` contains a valid `coverage-summary.json` with
 * `total.lines.total > 0` and `total.lines.covered > 0`.
 *
 * This is evidence that each shard ran with active V8 instrumentation — not a
 * coverage quality floor or independent validation of serialized blob contents.
 * @param {string} summariesDir
 * @param {string[]} expectedArtifacts
 */
export function verifyShardSummaries(summariesDir, expectedArtifacts) {
  const uniqueExpected = [...new Set(expectedArtifacts)].sort();
  if (uniqueExpected.length !== expectedArtifacts.length || uniqueExpected.length === 0) {
    throw new Error('expectedArtifacts must be a non-empty list of distinct shard summary artifact names');
  }

  /** @type {Array<{ artifact: string, reason: string }>} */
  const failures = [];
  /** @type {Array<{ artifact: string, linesCovered: number, linesTotal: number }>} */
  const verified = [];

  for (const artifact of uniqueExpected) {
    const filePath = path.join(summariesDir, artifact, 'coverage-summary.json');
    if (!existsSync(filePath)) {
      failures.push({ artifact, reason: 'missing coverage-summary.json' });
      continue;
    }
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size === 0) {
      failures.push({ artifact, reason: 'empty coverage-summary.json' });
      continue;
    }
    if (stat.size > MAX_SUMMARY_BYTES) {
      failures.push({ artifact, reason: `exceeds size cap (${stat.size} > ${MAX_SUMMARY_BYTES})` });
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      failures.push({ artifact, reason: `malformed JSON (${detail})` });
      continue;
    }
    if (!isPlainObject(parsed) || !isPlainObject(parsed.total)) {
      failures.push({ artifact, reason: 'missing "total" object' });
      continue;
    }
    let lines;
    try {
      lines = parseTotals(parsed.total.lines, `${artifact}.total.lines`);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      failures.push({ artifact, reason: detail });
      continue;
    }
    if (lines.total <= 0) {
      failures.push({ artifact, reason: 'total.lines.total must be > 0' });
      continue;
    }
    if (lines.covered <= 0) {
      failures.push({ artifact, reason: 'total.lines.covered must be > 0 (shard shows 0 covered lines)' });
      continue;
    }
    verified.push({ artifact, linesCovered: lines.covered, linesTotal: lines.total });
  }

  return { ok: failures.length === 0, verified, failures };
}

/**
 * Reads Vitest's merged `coverage-summary.json` and computes the four global
 * metrics and weighted bottom-N directories (omitting 0/0 type-only dirs).
 * @param {{ summaryPath: string, repoRoot?: string, bottomDirs?: number, sha?: string | null }} options
 */
export function summarizeCoverageJson(options) {
  const { summaryPath, repoRoot = process.cwd(), bottomDirs = DEFAULT_BOTTOM_DIRS, sha = null } = options;
  if (!existsSync(summaryPath)) throw new Error(`Missing coverage summary file: ${summaryPath}`);
  const stat = statSync(summaryPath);
  if (!stat.isFile() || stat.size === 0) throw new Error(`Empty coverage summary file: ${summaryPath}`);
  if (stat.size > MAX_SUMMARY_BYTES) throw new Error(`Coverage summary exceeds size cap (${stat.size} > ${MAX_SUMMARY_BYTES})`);

  const parsed = JSON.parse(readFileSync(summaryPath, 'utf8'));
  if (!isPlainObject(parsed) || !isPlainObject(parsed.total)) {
    throw new Error('coverage-summary.json must be an object with a "total" entry');
  }

  const totals = parseMetrics(parsed.total, 'total');
  if (totals.lines.total === 0 && totals.statements.total === 0) {
    throw new Error('Merged coverage summary contains 0 coverable lines and 0 coverable statements');
  }

  /** @type {Map<string, { dir: string, fileCount: number, untestedFiles: number, counts: Record<'lines' | 'statements' | 'branches' | 'functions', { covered: number, total: number }> }>} */
  const dirs = new Map();
  let fileCount = 0;
  let untestedFileCount = 0;

  for (const [key, value] of Object.entries(parsed)) {
    if (key === 'total') continue;
    const relPath = normalizeSrcPath(key, repoRoot);
    const metrics = parseMetrics(value, relPath);
    fileCount += 1;

    const isUntested = (metrics.lines.total > 0 || metrics.statements.total > 0)
      && metrics.lines.covered === 0
      && metrics.statements.covered === 0;
    if (isUntested) untestedFileCount += 1;

    const dir = path.posix.dirname(relPath);
    let bucket = dirs.get(dir);
    if (!bucket) {
      bucket = {
        dir,
        fileCount: 0,
        untestedFiles: 0,
        counts: {
          lines: { covered: 0, total: 0 },
          statements: { covered: 0, total: 0 },
          branches: { covered: 0, total: 0 },
          functions: { covered: 0, total: 0 },
        },
      };
      dirs.set(dir, bucket);
    }
    bucket.fileCount += 1;
    if (isUntested) bucket.untestedFiles += 1;
    for (const metric of METRIC_KEYS) {
      bucket.counts[metric].covered += metrics[metric].covered;
      bucket.counts[metric].total += metrics[metric].total;
    }
  }

  if (fileCount === 0) {
    throw new Error('coverage-summary.json contains 0 file entries');
  }

  let skippedZeroDenominatorDirs = 0;
  const rankable = [];
  for (const bucket of dirs.values()) {
    const lines = parseTotals(bucket.counts.lines, `${bucket.dir}.lines`);
    const statements = parseTotals(bucket.counts.statements, `${bucket.dir}.statements`);
    const branches = parseTotals(bucket.counts.branches, `${bucket.dir}.branches`);
    const functions = parseTotals(bucket.counts.functions, `${bucket.dir}.functions`);
    if (lines.total === 0 && statements.total === 0) {
      skippedZeroDenominatorDirs += 1;
      continue;
    }
    rankable.push({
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

  rankable.sort((a, b) => (
    compareRatioAsc(a.lines.total > 0 ? a.lines : a.statements, b.lines.total > 0 ? b.lines : b.statements)
    || (b.uncoveredLines - a.uncoveredLines)
    || compareRatioAsc(a.statements, b.statements)
    || compareRatioAsc(a.branches, b.branches)
    || a.dir.localeCompare(b.dir)
  ));

  return {
    sha,
    fileCount,
    untestedFileCount,
    directoryCount: rankable.length,
    skippedZeroDenominatorDirs,
    totals,
    leastCoveredDirs: rankable.slice(0, bottomDirs),
  };
}

/** @param {{ covered: number, total: number, pct: number | null }} m */
function fmtPct(m) {
  return m.pct === null ? 'N/A' : `${m.pct.toFixed(2)}%`;
}

/** @param {ReturnType<typeof summarizeCoverageJson>} report */
export function formatMarkdownSummary(report) {
  const lines = [
    '## Nightly Linux V8 Coverage Summary',
    '',
    `- **Commit:** \`${escapeMarkdown(report.sha ?? 'unknown')}\``,
    '- **Scope:** `src/**/*.{ts,tsx}` (including untested files; excluding tests, QA, `.d.ts`, mocks, fixtures, test-utils)',
    `- **Measured files:** ${report.fileCount} (${report.untestedFileCount} untested with 0 hits; ${report.skippedZeroDenominatorDirs} zero-denominator dirs omitted from ranking)`,
    '- **Thresholds:** None enforced yet (#4530 — observe real merged floors first).',
    '- **Timing note:** Scheduled Linux unit shards run with V8 coverage instrumentation; their slow-file durations are not comparable to uncovered benchmarks.',
    '',
    '### Global Metrics (Merged Across Linux Shards 1/2 + 2/2)',
    '',
    '| Metric | Covered | Total | Coverage |',
    '|---|---:|---:|---:|',
    `| Lines | ${report.totals.lines.covered} | ${report.totals.lines.total} | ${fmtPct(report.totals.lines)} |`,
    `| Statements | ${report.totals.statements.covered} | ${report.totals.statements.total} | ${fmtPct(report.totals.statements)} |`,
    `| Branches | ${report.totals.branches.covered} | ${report.totals.branches.total} | ${fmtPct(report.totals.branches)} |`,
    `| Functions | ${report.totals.functions.covered} | ${report.totals.functions.total} | ${fmtPct(report.totals.functions)} |`,
    '',
    `### ${report.leastCoveredDirs.length} Least-Covered Directories`,
    '',
    '| Rank | Directory | Files | Untested | Lines | Statements | Branches | Functions | Uncovered Lines |',
    '|---:|---|---:|---:|---:|---:|---:|---:|---:|',
  ];
  report.leastCoveredDirs.forEach((d, i) => {
    lines.push(
      `| ${i + 1} | \`${escapeMarkdown(d.dir)}\` | ${d.fileCount} | ${d.untestedFiles} | ${d.lines.covered}/${d.lines.total} (${fmtPct(d.lines)}) | ${fmtPct(d.statements)} | ${fmtPct(d.branches)} | ${fmtPct(d.functions)} | ${d.uncoveredLines} |`,
    );
  });
  return `${lines.join('\n')}\n`;
}

/** @param {string[]} argv @param {{ env?: NodeJS.ProcessEnv, writeStdout?: (s: string) => void, writeStderr?: (s: string) => void }} [io] */
export function runCli(argv, io = {}) {
  const env = io.env ?? process.env;
  const writeStdout = io.writeStdout ?? ((s) => process.stdout.write(s));
  const writeStderr = io.writeStderr ?? ((s) => process.stderr.write(s));

  let verifyBlobsDir = null;
  /** @type {string[]} */
  let expectedBlobs = [];
  let verifyShardSummariesDir = null;
  /** @type {string[]} */
  let expectedSummaries = [];
  let summaryPath = null;
  let repoRoot = process.cwd();
  let sha = null;
  let bottomDirs = DEFAULT_BOTTOM_DIRS;
  let stepSummary = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--verify-blobs') verifyBlobsDir = argv[++i] ?? '';
    else if (arg === '--expected-blobs') expectedBlobs = (argv[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (arg === '--verify-shard-summaries') verifyShardSummariesDir = argv[++i] ?? '';
    else if (arg === '--expected-summaries') expectedSummaries = (argv[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (arg === '--summary') summaryPath = argv[++i] ?? '';
    else if (arg === '--repo-root') repoRoot = argv[++i] ?? '';
    else if (arg === '--sha') sha = argv[++i] ?? null;
    else if (arg === '--bottom-dirs') bottomDirs = Number.parseInt(argv[++i] ?? '', 10);
    else if (arg === '--step-summary') stepSummary = true;
    else {
      writeStderr(`Unknown argument: ${arg}\n`);
      return 1;
    }
  }

  try {
    if (verifyBlobsDir !== null) {
      const result = verifyExpectedBlobs(verifyBlobsDir, expectedBlobs);
      if (!result.ok) {
        const msg = `Expected distinct non-empty shard blobs [${expectedBlobs.join(', ')}] in ${verifyBlobsDir}; missing=[${result.missing.join(', ')}], empty=[${result.empty.join(', ')}], unexpected=[${result.unexpected.join(', ')}].`;
        const md = `## Nightly Linux V8 Coverage Summary\n\n- **Status:** FAILED — ${escapeMarkdown(msg)}\n`;
        if (stepSummary && env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, md, 'utf8');
        writeStderr(`${msg}\n`);
        return 1;
      }
      writeStdout(`Verified shard blobs: ${expectedBlobs.join(', ')}\n`);
      return 0;
    }

    if (verifyShardSummariesDir !== null) {
      const result = verifyShardSummaries(verifyShardSummariesDir, expectedSummaries);
      if (!result.ok) {
        const detail = result.failures.map((f) => `${f.artifact}: ${f.reason}`).join('; ');
        const msg = `Shard instrumentation summary check failed in ${verifyShardSummariesDir}: ${detail}.`;
        const md = `## Nightly Linux V8 Coverage Summary\n\n- **Status:** FAILED — ${escapeMarkdown(msg)}\n`;
        if (stepSummary && env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, md, 'utf8');
        writeStderr(`${msg}\n`);
        return 1;
      }
      const okList = result.verified.map((v) => `${v.artifact} (${v.linesCovered}/${v.linesTotal} lines)`).join(', ');
      writeStdout(`Verified shard instrumentation summaries: ${okList}\n`);
      return 0;
    }

    if (!summaryPath || !Number.isInteger(bottomDirs) || bottomDirs < 1) {
      writeStderr('Usage: coverage-summary.mjs (--verify-blobs <dir> --expected-blobs a,b | --verify-shard-summaries <dir> --expected-summaries a,b | --summary <file>) [--repo-root <dir>] [--sha <sha>] [--bottom-dirs 10] [--step-summary]\n');
      return 1;
    }

    const report = summarizeCoverageJson({ summaryPath, repoRoot, bottomDirs, sha });
    const md = formatMarkdownSummary(report);
    if (stepSummary && env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, md, 'utf8');
    writeStdout(md);
    return 0;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const md = `## Nightly Linux V8 Coverage Summary\n\n- **Status:** FAILED — ${escapeMarkdown(msg)}\n`;
    if (stepSummary && env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, md, 'utf8');
    writeStderr(`${msg}\n`);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exitCode = runCli(process.argv.slice(2));
}
