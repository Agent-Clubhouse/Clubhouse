#!/usr/bin/env node
/**
 * Checks the telemetry lazy chunks of the main-process bundle
 * (docs/telemetry-otel-spec.md §6.3):
 *
 *  - the SDK and each destination are emitted as separate async chunks, so
 *    the main entry chunk contains no OpenTelemetry or Azure exporter code;
 *  - the telemetry chunks, plus any shared chunks webpack split out of them,
 *    total at most 2 MB for each destination (SDK + that destination).
 *
 * The bundle is the one named by CLUBHOUSE_MAIN_BUNDLE_FACTS, or else one this
 * script builds with the production webpack config (scripts/main-bundle-facts.js).
 *
 * Usage: node scripts/check-telemetry-chunk-size.mjs [--json]
 * --json prints the report, with the failed checks in `failures`.
 * CI runs it through scripts/check-telemetry-chunk-size.test.ts.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { mainBundleFacts, bytesOfChunks, lazyChunkIds, modulesInEntry } = require('./main-bundle-facts.js');
export const LIMIT_BYTES = 2 * 1024 * 1024;
const SDK_CHUNK = 'telemetry-sdk';
const DESTINATION_CHUNKS = ['telemetry-azure', 'telemetry-otlp', 'telemetry-framebriar'];

const fmt = (n) => `${(n / 1024 / 1024).toFixed(2)} MB`;

/** Returns { report, failures } for one bundle's facts; throws if a chunk is missing. */
export function assertTelemetryChunks(facts) {
  const groupBytes = (name) => {
    const ids = lazyChunkIds(facts, name);
    if (!ids) throw new Error(`Chunk group "${name}" was not emitted: is lazy-chunks.js still plain JS with webpackChunkName comments?`);
    return { ids, bytes: bytesOfChunks(facts, ids) };
  };

  const failures = [];
  const sdkModule = /node_modules[\\/](@opentelemetry|@azure[\\/]monitor-opentelemetry-exporter)[\\/]/;
  const leaked = modulesInEntry(facts, sdkModule);
  if (leaked.length) failures.push(`Main entry chunk contains telemetry SDK modules (first: ${leaked[0].resource})`);

  // destinations/azure.ts neutralizes the exporter's OneSettings singleton by
  // file path into dist/commonjs. If webpack ever bundled the ESM build too,
  // that would be a second, un-neutralized instance.
  const azure = facts.modules.map((m) => m.resource).filter((r) => r.includes('monitor-opentelemetry-exporter'));
  if (azure.some((r) => /monitor-opentelemetry-exporter[\\/]dist[\\/]esm[\\/]/.test(r))) {
    failures.push('The Azure exporter ESM build is bundled; OneSettings neutralization would miss that instance');
  }
  const configManagers = azure.filter((r) => /_configuration[\\/]configurationManager\.js$/.test(r));
  if (configManagers.length !== 1) {
    failures.push(`Expected exactly one Azure exporter ConfigurationManager module, found ${configManagers.length}`);
  }

  const sdk = groupBytes(SDK_CHUNK);
  const report = { limitBytes: LIMIT_BYTES, sdkBytes: sdk.bytes, destinations: {} };
  for (const dest of DESTINATION_CHUNKS) {
    const d = groupBytes(dest);
    const total = bytesOfChunks(facts, new Set([...sdk.ids, ...d.ids]));
    report.destinations[dest] = { ownBytes: d.bytes, totalWithSdkBytes: total };
    if (total > LIMIT_BYTES) failures.push(`${SDK_CHUNK} + ${dest} is ${fmt(total)}, over the ${fmt(LIMIT_BYTES)} limit`);
  }
  return { report, failures };
}

export async function checkTelemetryChunks() {
  const { facts, source } = await mainBundleFacts();
  const { report, failures } = assertTelemetryChunks(facts);
  return { report: { bundle: source, ...report }, failures };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { report, failures } = await checkTelemetryChunks();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ ...report, failures }, null, 2));
  } else {
    console.log(`bundle: ${report.bundle}`);
    console.log(`telemetry-sdk: ${fmt(report.sdkBytes)}`);
    for (const [dest, r] of Object.entries(report.destinations)) {
      console.log(`${dest}: ${fmt(r.ownBytes)} (with SDK: ${fmt(r.totalWithSdkBytes)}, limit ${fmt(LIMIT_BYTES)})`);
    }
  }
  for (const f of failures) console.error(`::error::${f}`);
  if (failures.length) process.exitCode = 1;
}
