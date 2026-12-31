#!/usr/bin/env node
// Totals of what each agent used, from the durable usage store
// (~/.clubhouse/usage/usage-*.jsonl) and the `core:usage` lines in the local
// log folder (~/.clubhouse/logs/telemetry-*.jsonl). Every provider an agent
// ran in chat; see docs/usage-attribution.md for what is and isn't covered.
// Reads only those lines' numbers and ids.
//
//   node scripts/usage-rollup.mjs                              # by day, provider, role, agent
//   node scripts/usage-rollup.mjs --by provider,role --since 2026-11-24
//   node scripts/usage-rollup.mjs --dir <log folder> --json   # that folder only
//   node scripts/usage-rollup.mjs --store <usage folder> --json

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rollupUsage, USAGE_ROLLUP_DIMENSIONS } from '../src/shared/usage-rollup.mjs';
import { keptUsageFiles, openPlainFile, readUsageFilePolicy, USAGE_DAY_FILE_MAX_BYTES } from '../src/main/services/usage-store-files.mjs';
import { readLines } from './codex-usage-summary.mjs';

/** Parsed `core:usage` lines from the log files, skipping everything else unparsed. */
export function* usageRecords(files, read = readLines) {
  for (const file of files) {
    for (const line of read(file)) {
      if (!line.includes('"core:usage"')) continue;
      try {
        yield JSON.parse(line);
      } catch {
        yield null;
      }
    }
  }
}

/**
 * The store's lines, from the files the app would read: in retention, and plain
 * files of the user's own. `failed` is told of each it can't read.
 */
export function* storeLines(dir, failed, since) {
  let files;
  try {
    files = keptUsageFiles(dir, since);
  } catch (err) {
    if (err.code !== 'ENOENT') failed(dir, err);
    return;
  }
  for (const file of files) {
    try {
      yield* readLines(openPlainFile(file, { maxBytes: USAGE_DAY_FILE_MAX_BYTES }));
    } catch (err) {
      failed(file, err);
    }
  }
}

function logFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((n) => /^telemetry-.*\.jsonl$/.test(n)).sort().map((n) => path.join(dir, n));
}

const fmt = (n) => (n === null ? 'unknown' : n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));

function main(argv) {
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i === -1 ? undefined : argv[i + 1];
  };
  const home = path.join(os.homedir(), '.clubhouse');
  const dir = arg('--dir') ?? path.join(home, 'logs');
  const store = arg('--store') ?? (arg('--dir') === undefined ? path.join(home, 'usage') : undefined);
  const by = arg('--by')?.split(',').map((s) => s.trim());
  const bad = by?.filter((d) => !USAGE_ROLLUP_DIMENSIONS.includes(d)) ?? [];
  if (bad.length > 0) {
    console.error(`Unknown --by ${bad.join(', ')}. Choose from: ${USAGE_ROLLUP_DIMENSIONS.join(', ')}`);
    process.exit(2);
  }
  for (const flag of ['--since', '--until']) {
    const day = arg(flag);
    if (day !== undefined && !(/^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(`${day}T00:00:00Z`)))) {
      console.error(`${flag} takes a UTC day, YYYY-MM-DD`);
      process.exit(2);
    }
  }
  const logs = logFiles(dir);
  let unreadable = 0;
  const failed = (file, err) => {
    unreadable++;
    console.error(`Skipped ${file}: ${err.code ?? err.message}`);
  };
  // The store is one source: its files are opened one at a time, as they are read.
  const sources = [...(store ? [store] : []), ...logs];
  let clearedAt = -Infinity;
  try {
    if (store) clearedAt = readUsageFilePolicy(store).clearedAt ?? -Infinity;
  } catch (err) {
    failed(store, err);
    clearedAt = Infinity;
  }
  const raw = usageRecords(sources, (file) => (file === store ? storeLines(store, failed, arg('--since')) : readLines(file)));
  const records = function* () {
    if (clearedAt === Infinity) return;
    for (const record of raw) {
      if (record?.meta?.sourceKind === 'backfill') continue;
      if (record && Date.parse(record.meta?.at ?? record.ts) <= clearedAt) continue;
      yield record;
    }
  };
  const result = rollupUsage(records(), { groupBy: by, since: arg('--since'), until: arg('--until') });
  if (argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify({ files: logs.length, unreadable, ...result }, null, 2)}\n`);
    return;
  }
  if (result.noLines) {
    console.log(`No usage turn lines in the usage store or ${logs.length} log files. They are written by builds with usage attribution, while Settings › Logging is on with core:usage at info or lower.`);
    return;
  }
  const t = result.totals;
  console.log(`${logs.length} log files${store ? ' and the usage store' : ''}; ${t.turns} turns (${t.turnsWithoutUsage} reported no usage, ${t.turnsWithoutId} without an id so a repeat can't be detected); ${result.sessionTotalsSkipped} session totals not added; ${result.repeats} repeated turns skipped; ${result.malformed} malformed lines`);
  console.log([...result.groupBy, 'turns', 'no usage', 'no id', 'input', 'uncached in', 'cached in', 'cache write', 'output', 'reasoning', 'sources', 'missing'].join('\t'));
  for (const r of result.rows) {
    const sources = Object.entries(r.sources).map(([k, n]) => `${k}:${n}`).join(',');
    const missing = Object.entries(r.missing).map(([k, n]) => `${k}:${n}`).join(',') || '-';
    console.log([...result.groupBy.map((d) => r[d]), r.turns, r.turnsWithoutUsage, r.turnsWithoutId, fmt(r.input), fmt(r.uncachedInput), fmt(r.cachedInput), fmt(r.cacheWrite), fmt(r.output), fmt(r.reasoning), sources, missing].join('\t'));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
