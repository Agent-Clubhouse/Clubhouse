#!/usr/bin/env node
/**
 * Packaging guard for the Claude Agent SDK (docs/structured-chat-research.md
 * §8 "Spikes: Packaging"). Checks that in the main-process bundle:
 *
 *  - the SDK is emitted as its own lazy chunk (`claude-agent-sdk`), so the
 *    main entry chunk contains no SDK code, and that chunk stays under 2 MB;
 *  - none of the SDK's per-platform CLI binaries (~250 MB each) or any other
 *    native asset from it is emitted;
 *  - the bundled chunk actually runs: a smoke entry built from the same config
 *    starts a session against __fixtures__/fake-claude.mjs, from a temp dir
 *    with no node_modules to fall back on.
 *
 * The bundle is the one named by CLUBHOUSE_MAIN_BUNDLE_FACTS, or else one this
 * script builds with the production webpack config (scripts/main-bundle-facts.js).
 * The app doesn't contain the smoke entry, so that is always a small build here.
 *
 * Usage: node scripts/check-claude-sdk-chunk.mjs [--json]
 * --json prints the report, with the failed checks in `failures`.
 * CI runs it through scripts/check-claude-sdk-chunk.test.ts.
 */
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { mainBundleFacts, buildFromMainConfig, bytesOfChunks, lazyChunkIds, modulesInEntry } = require('./main-bundle-facts.js');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const LIMIT_BYTES = 2 * 1024 * 1024;
const SDK_CHUNK = 'claude-agent-sdk';
const SMOKE_ENTRY = './src/main/chat/claude/__fixtures__/sdk-bundle-smoke.ts';
const FAKE_CLAUDE = path.join(root, 'src/main/chat/claude/__fixtures__/fake-claude.mjs');

const fmt = (n) => `${(n / 1024 / 1024).toFixed(2)} MB`;

/** The checks on one bundle's facts. `report` is empty when the SDK has no chunk. */
export function assertClaudeSdkChunk(facts) {
  const failures = [];
  const sdkIds = lazyChunkIds(facts, SDK_CHUNK);
  if (!sdkIds) {
    failures.push(`Chunk group "${SDK_CHUNK}" was not emitted: is sdk-loader.js still plain JS with a webpackChunkName comment, and does the app still import it?`);
    return { report: {}, failures };
  }
  const sdkBytes = bytesOfChunks(facts, sdkIds);
  const mainBytes = bytesOfChunks(facts, facts.groups.main);
  if (sdkBytes > LIMIT_BYTES) failures.push(`${SDK_CHUNK} is ${fmt(sdkBytes)}, over the ${fmt(LIMIT_BYTES)} limit`);

  for (const m of modulesInEntry(facts, /node_modules[\\/]@anthropic-ai[\\/]claude-agent-sdk[\\/]/)) {
    failures.push(`Main entry chunk contains Claude Agent SDK code (${m.resource})`);
  }

  // The SDK's optional per-platform packages hold its bundled `claude`; none
  // of it may be copied into the bundle (e.g. by the asset relocator).
  const leakedAssets = facts.assets.map((a) => a.name).filter((n) => /claude-agent-sdk-|native_modules/.test(n));
  if (leakedAssets.length) failures.push(`Bundle emitted SDK binary assets: ${leakedAssets.join(', ')}`);

  return { report: { limitBytes: LIMIT_BYTES, sdkBytes, mainEntryBytes: mainBytes }, failures };
}

/** Builds the smoke entry and runs it against the fake `claude`. */
async function runBundledSmoke(failures) {
  const outDir = mkdtempSync(path.join(tmpdir(), 'clubhouse-claude-sdk-chunk-'));
  try {
    await buildFromMainConfig({
      entry: { 'claude-sdk-smoke': SMOKE_ENTRY },
      output: { path: outDir, filename: '[name].js', chunkFilename: '[name].js' },
    });
    try {
      const out = execFileSync(process.execPath, [path.join(outDir, 'claude-sdk-smoke.js'), FAKE_CLAUDE], {
        cwd: outDir,
        encoding: 'utf8',
        timeout: 60_000,
      });
      const smoke = JSON.parse(out.trim().split('\n').pop());
      for (const kind of ['initialized', 'session_started', 'message', 'turn_ended', 'session_ended']) {
        if (!smoke.kinds.includes(kind)) failures.push(`Bundled SDK smoke run saw no ${kind} event (saw: ${smoke.kinds.join(', ')})`);
      }
      return smoke;
    } catch (err) {
      failures.push(`Bundled SDK smoke run failed: ${err.stderr || err.message}`);
      return undefined;
    }
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

/** Returns { report, failures }; failures is empty when every check passes. */
export async function checkClaudeSdkChunk() {
  const { facts, source } = await mainBundleFacts();
  const { report, failures } = assertClaudeSdkChunk(facts);
  if (report.sdkBytes === undefined) return { report: { bundle: source }, failures };
  const smoke = await runBundledSmoke(failures);
  return { report: { bundle: source, ...report, smoke }, failures };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { report, failures } = await checkClaudeSdkChunk();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ ...report, failures }, null, 2));
  } else if (report.sdkBytes !== undefined) {
    console.log(`bundle: ${report.bundle}`);
    console.log(`${SDK_CHUNK}: ${fmt(report.sdkBytes)} (limit ${fmt(LIMIT_BYTES)}); main entry: ${fmt(report.mainEntryBytes)}`);
    if (report.smoke) console.log(`smoke events: ${report.smoke.kinds.join(' ')}`);
  }
  for (const f of failures) console.error(`::error::${f}`);
  if (failures.length) process.exitCode = 1;
}
