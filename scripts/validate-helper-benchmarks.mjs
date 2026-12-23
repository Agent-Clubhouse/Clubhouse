// Usage: node scripts/validate-helper-benchmarks.mjs [--check | --format]
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

// Keep these aligned with src/shared/helper-benchmarks.ts (reading a model id)
// and the built-in IDs in src/shared/providers/descriptors.ts.
const PROVIDER_IDS = new Set(['antigravity-cli', 'claude-code', 'codex-cli', 'copilot-cli']);

const EFFORT_SUFFIX = /-(low|medium|high|xhigh|max|minimal|fast)$/;
const CLAUDE_FAMILY = /^claude-(opus|sonnet|haiku|fable)(?=-|$)/;
const BARE_CLAUDE_ALIAS = /^(?:claude-)?(opus|sonnet|haiku|fable)$/;

function parseStructuredModelIdentity(modelId) {
  const id = modelId.trim().toLowerCase().replace(/\[\d+[km]\]$/, '').replace(/_/g, '-');
  if (!/^[a-z][a-z0-9]*(?:[-.][a-z0-9]+)*$/.test(id)) return null;

  const suffix = id.match(EFFORT_SUFFIX);
  const base = suffix ? id.slice(0, -suffix[0].length) : id;
  const family = base.match(CLAUDE_FAMILY)?.[0] ?? base.split(/[-.]/, 1)[0];
  const remainder = base.slice(family.length + 1);
  const numeric = remainder.match(/^(\d+(?:[-.]\d+)*)(?:-(.+))?$/);
  const version = numeric?.[1].replace(/-/g, '.') ?? null;
  const qualifier = numeric ? numeric[2] ?? null : remainder || null;
  const modelBase = [family, version, qualifier].filter((part) => part !== null).join('-');

  return { modelBase, family, version, qualifier, embeddedEffort: suffix?.[1] ?? null };
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isList(value) {
  return Array.isArray(value);
}

function isText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function isHttpsUrl(value) {
  if (typeof value !== 'string' || !/^https:\/\/[^/\s\\]/.test(value) || /[\s\\]/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !!url.hostname && !url.username && !url.password;
  } catch {
    // Invalid URL syntax is a catalog validation error.
    return false;
  }
}

function nullableNumberInRange(value, max = Infinity) {
  return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max);
}

function requireText(record, fields, path, errors) {
  for (const field of fields) {
    if (!isText(record[field])) errors.push(`${path}.${field} must be non-empty text`);
  }
}

function validateEntries(entries, path, errors) {
  const tuples = new Set();
  const aliases = new Map();
  entries.forEach((entry, index) => {
    const at = `${path}.entries[${index}]`;
    if (!isRecord(entry)) {
      errors.push(`${at} must be an object`);
      return;
    }
    requireText(entry, ['modelFamily', 'modelVersion', 'canonicalModelId', 'effort', 'harness'], at, errors);
    const { provider, canonicalModelId, modelFamily, modelVersion, effort, harness, costBasis, costUsdPerTask } = entry;
    if (typeof provider !== 'string' || !PROVIDER_IDS.has(provider)) errors.push(`${at}.provider is unknown`);
    if (typeof entry.isDefaultEffort !== 'boolean') errors.push(`${at}.isDefaultEffort must be a boolean`);
    if (typeof entry.notes !== 'string') errors.push(`${at}.notes must be text`);
    if (!isHttpsUrl(entry.sourceUrl)) errors.push(`${at}.sourceUrl must be an HTTPS URL`);
    if (!nullableNumberInRange(entry.successRatePct, 100)) errors.push(`${at}.successRatePct must be null or a finite percentage in [0, 100]`);
    if (!nullableNumberInRange(entry.uncertaintyPct)) errors.push(`${at}.uncertaintyPct must be null or a finite non-negative number`);
    if (!nullableNumberInRange(costUsdPerTask)) errors.push(`${at}.costUsdPerTask must be null or a finite non-negative number`);
    if (costUsdPerTask === null ? costBasis !== 'unavailable' : costBasis !== 'measured-api-equivalent' && costBasis !== 'estimated-api-equivalent') {
      errors.push(`${at}.costBasis must agree with the availability of costUsdPerTask`);
    }

    const canonical = typeof canonicalModelId === 'string' ? parseStructuredModelIdentity(canonicalModelId) : null;
    if (!canonical || canonical.embeddedEffort || BARE_CLAUDE_ALIAS.test(canonical.modelBase)
      || canonical.family !== modelFamily || [canonical.version, canonical.qualifier].filter(Boolean).join('-') !== modelVersion) {
      errors.push(`${at}.canonicalModelId must agree with modelFamily and modelVersion`);
    }

    const tuple = JSON.stringify([provider, canonical?.modelBase, effort, harness]);
    if (tuples.has(tuple)) errors.push(`${at} duplicates a provider/model/effort/harness tuple`);
    tuples.add(tuple);

    if (!isList(entry.aliases)) {
      errors.push(`${at}.aliases must be an array`);
      return;
    }
    const seen = new Set();
    for (const alias of entry.aliases) {
      const identity = typeof alias === 'string' ? parseStructuredModelIdentity(alias) : null;
      if (!identity || BARE_CLAUDE_ALIAS.test(identity.modelBase) || (identity.embeddedEffort && identity.embeddedEffort !== effort)) {
        errors.push(`${at}.aliases contains an invalid model alias`);
      }
      if (typeof alias === 'string') {
        const spelling = alias.toLowerCase();
        if (seen.has(spelling)) errors.push(`${at}.aliases contains a duplicate alias`);
        seen.add(spelling);
      }
    }
    if (!canonical || typeof canonicalModelId !== 'string') return;
    for (const alias of [canonicalModelId, ...entry.aliases]) {
      const identity = typeof alias === 'string' ? parseStructuredModelIdentity(alias) : null;
      if (!identity) continue;
      const key = JSON.stringify([provider, effort, identity.modelBase]);
      const previous = aliases.get(key);
      if (previous !== undefined && previous !== canonical.modelBase) errors.push(`${at} has a conflicting alias: ${alias}`);
      aliases.set(key, canonical.modelBase);
    }
  });
}

export function validateBenchmarkCatalog(raw) {
  const errors = [];
  if (!isRecord(raw)) return { ok: false, errors: ['Catalog must be an object'] };
  if (raw.schemaVersion !== 1) errors.push('schemaVersion must be 1');
  requireText(raw, ['catalogRevision'], 'catalog', errors);
  if (!isIsoDate(raw.asOf)) errors.push('asOf must be an ISO date (YYYY-MM-DD)');
  if (!isList(raw.benchmarks) || !raw.benchmarks.length) {
    return { ok: false, errors: [...errors, 'benchmarks must be a non-empty array'] };
  }
  const ids = new Set();
  raw.benchmarks.forEach((benchmark, index) => {
    const path = `benchmarks[${index}]`;
    if (!isRecord(benchmark)) {
      errors.push(`${path} must be an object`);
      return;
    }
    requireText(benchmark, ['id', 'name', 'version', 'metric', 'metricLabel', 'harnessSummary', 'costDenominator', 'costMethodology', 'attribution'], path, errors);
    if (ids.has(benchmark.id)) errors.push(`${path}.id must be unique`);
    ids.add(benchmark.id);
    if (benchmark.metricUnit !== 'percent') errors.push(`${path}.metricUnit must be percent`);
    if (benchmark.costCurrency !== 'USD') errors.push(`${path}.costCurrency must be USD`);
    if (typeof benchmark.taskCount !== 'number' || !Number.isSafeInteger(benchmark.taskCount) || benchmark.taskCount < 1) {
      errors.push(`${path}.taskCount must be a positive integer`);
    }
    if (!isIsoDate(benchmark.snapshotDate)) errors.push(`${path}.snapshotDate must be an ISO date (YYYY-MM-DD)`);
    if (!isList(benchmark.sources) || !benchmark.sources.length) {
      errors.push(`${path}.sources must be a non-empty array`);
    } else {
      benchmark.sources.forEach((source, index) => {
        if (!isRecord(source) || !isText(source.label) || !isHttpsUrl(source.url)) {
          errors.push(`${path}.sources[${index}] must have a label and an HTTPS URL`);
        }
      });
    }
    if (isList(benchmark.entries)) validateEntries(benchmark.entries, path, errors);
    else errors.push(`${path}.entries must be an array`);
  });
  return errors.length ? { ok: false, errors } : { ok: true, catalog: raw };
}

const CATALOG = new URL('../src/shared/data/helper-benchmark-catalog.json', import.meta.url);
const ENTRY_ORDER = ['provider', 'canonicalModelId', 'effort', 'harness'];

function compare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareBy(fields) {
  return (a, b) => {
    for (const field of fields) {
      const result = compare(a[field], b[field]);
      if (result) return result;
    }
    return 0;
  };
}

function canonicalize(catalog) {
  return {
    ...catalog,
    benchmarks: [...catalog.benchmarks].sort(compareBy(['id'])).map((benchmark) => ({
      ...benchmark,
      entries: [...benchmark.entries].sort(compareBy(ENTRY_ORDER)).map((entry) => ({
        ...entry,
        aliases: [...entry.aliases].sort(compare),
      })),
    })),
  };
}

function sortObjectKeys(_key, value) {
  return isRecord(value) ? Object.fromEntries(Object.keys(value).sort(compare).map((key) => [key, value[key]])) : value;
}

function main(args) {
  const [mode = '--check'] = args;
  if (args.length > 1 || (mode !== '--check' && mode !== '--format')) {
    throw new Error('Usage: node scripts/validate-helper-benchmarks.mjs [--check | --format]');
  }
  const text = readFileSync(CATALOG, 'utf8');
  const result = validateBenchmarkCatalog(JSON.parse(text));
  if (!result.ok) throw new Error(result.errors.join('\n'));

  const formatted = JSON.stringify(canonicalize(result.catalog), sortObjectKeys, 2) + '\n';
  if (text !== formatted) {
    if (mode === '--check') throw new Error('Catalog formatting differs. Run with --format.');
    writeFileSync(CATALOG, formatted);
  }
  console.log(`Validated ${result.catalog.benchmarks.length} benchmark datasets (${result.catalog.catalogRevision}).`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    // Report file, JSON, and catalog errors as CLI diagnostics.
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
