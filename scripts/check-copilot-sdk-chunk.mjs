#!/usr/bin/env node
/**
 * Packaging guard for the GitHub Copilot SDK (docs/copilot-sdk-driver.md,
 * "Packaging"). Checks that in the main-process bundle:
 *
 *  - the SDK is emitted as its own lazy chunk (`microsoft-copilot-sdk`), so the main
 *    entry chunk contains no SDK code, and that chunk stays under 1 MB;
 *  - no CLI or native binary is emitted: not the SDK's per-platform runtime
 *    (~159 MB), and not `koffi` or its prebuilt binaries;
 *  - the bundled chunk actually runs: a smoke entry built from the same config
 *    completes a handshake and creates a session against the runtime in
 *    node_modules, from a temp dir with no node_modules to fall back on, under
 *    plain Node and under Electron's Node.
 *
 * The bundle is the one named by CLUBHOUSE_MAIN_BUNDLE_FACTS, or else one this
 * script builds with the production webpack config (scripts/main-bundle-facts.js).
 * The app doesn't contain the smoke entry, so that is a small build of its own,
 * made only when the smoke runs (not with --static-only).
 *
 * The smoke never sends a prompt. It runs with a throwaway home and with every
 * COPILOT_*, GH_* and GITHUB_* variable removed, so no paid request is possible.
 *
 * Usage: node scripts/check-copilot-sdk-chunk.mjs [--json] [--static-only] [--require-electron]
 * Without --require-electron, an Electron binary that isn't installed skips that run
 * and says so; with it, the binary is downloaded if needed, and failing to get it fails.
 * CI runs it in the `copilot-sdk-chunk` job of .github/workflows/validate.yml.
 */
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { mainBundleFacts, buildFromMainConfig, bytesOfChunks, lazyChunkIds, modulesInEntry } = require('./main-bundle-facts.js');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const LIMIT_BYTES = 1024 * 1024;
const SDK_CHUNK = 'microsoft-copilot-sdk';
const SMOKE_ENTRY = './src/main/chat/copilot/__fixtures__/sdk-bundle-smoke.ts';
const SMOKE_BUNDLE = 'sdk-bundle-smoke.js';

/** Emitted files that mean a CLI or native binary reached the build. */
const LEAKED_ASSET = /copilot-sdk-|copilot-runtime|koffi|msalruntime|OneAuth|native_modules|\.(node|exe|dll|dylib|so)$/i;
/** Bundled modules that should never be reachable from the SDK's chunk. */
const LEAKED_MODULE = /node_modules[\\/](copilot-sdk-v3-fixture[\\/]|koffi[\\/]|@koromix[\\/]|@(?:github|microsoft)[\\/]copilot-sdk-|@microsoft[\\/]copilot-sdk[\\/]dist[\\/]ffiRuntimeHost\.js)/;

export const findLeakedAssets = (names) => names.filter((n) => LEAKED_ASSET.test(n));
export const findLeakedModules = (resources) => resources.filter((r) => LEAKED_MODULE.test(r));

const fmt = (n) => `${(n / 1024 / 1024).toFixed(2)} MB`;

/** The runtime the SDK would pick itself, which npm ci installs for this platform. */
function findRuntime() {
  const platform = `${process.platform}-${process.arch}`;
  const binary = process.platform === 'win32' ? 'copilot-runtime.exe' : 'copilot-runtime';
  const runtime = path.join(root, 'node_modules', '@microsoft', `copilot-sdk-${platform}`, 'prebuilds', platform, binary);
  if (!existsSync(runtime)) return undefined;
  // The SDK makes it executable the same way when it picks this file itself.
  if (process.platform !== 'win32') chmodSync(runtime, 0o755);
  return runtime;
}

/**
 * The Electron binary's path, or undefined if it isn't available. Requiring the
 * `electron` package downloads a missing binary, so only do that when asked to.
 */
function findElectron(requireElectron) {
  const dir = path.join(root, 'node_modules', 'electron');
  if (!requireElectron) {
    const pathFile = path.join(dir, 'path.txt');
    const binary = existsSync(pathFile) ? path.join(dir, 'dist', readFileSync(pathFile, 'utf8')) : undefined;
    return binary && existsSync(binary) ? binary : undefined;
  }
  try {
    return require(dir);
  } catch {
    return undefined;
  }
}

/** A throwaway home and no credentials: nothing to log in with, nothing real to write to. */
function smokeEnv(home, extra) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(COPILOT_|GH_|GITHUB_|ELECTRON_RUN_AS_NODE$)/i.test(k)));
  const dirs = Object.fromEntries(['AppData', 'LocalAppData', 'cache', 'config', 'data'].map((d) => [d, path.join(home, d)]));
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: dirs.AppData,
    LOCALAPPDATA: dirs.LocalAppData,
    XDG_CACHE_HOME: dirs.cache,
    XDG_CONFIG_HOME: dirs.config,
    XDG_DATA_HOME: dirs.data,
    COPILOT_HOME: path.join(home, '.copilot'),
    ...extra,
  };
}

function runSmoke({ label, exec, bundle, runtime, cwd, home, extraEnv, failures }) {
  try {
    const out = execFileSync(exec, [bundle, runtime], { cwd, env: smokeEnv(home, extraEnv), encoding: 'utf8', timeout: 90_000 });
    const smoke = JSON.parse(out.trim().split('\n').pop());
    if (!smoke.version || !smoke.protocolVersion) failures.push(`${label}: the runtime reported no version (${out.trim()})`);
    if (!smoke.sessionId) failures.push(`${label}: no session was created (${out.trim()})`);
    if (smoke.authenticated !== false) failures.push(`${label}: the runtime found a login, so the smoke isn't isolated (${out.trim()})`);
    return smoke;
  } catch (err) {
    failures.push(`${label} failed: ${err.stderr || err.message}`);
    return undefined;
  }
}

/** The checks on one bundle's facts. `report` is empty when the SDK has no chunk. */
export function assertCopilotSdkChunk(facts) {
  const failures = [];
  const sdkIds = lazyChunkIds(facts, SDK_CHUNK);
  if (!sdkIds) {
    failures.push(`Chunk group "${SDK_CHUNK}" was not emitted: is sdk-loader.js still plain JS with a webpackChunkName comment, and does the app still import it?`);
    return { report: {}, failures };
  }
  const sdkBytes = bytesOfChunks(facts, sdkIds);
  const mainBytes = bytesOfChunks(facts, facts.groups.main);
  if (sdkBytes > LIMIT_BYTES) failures.push(`${SDK_CHUNK} is ${fmt(sdkBytes)}, over the ${fmt(LIMIT_BYTES)} limit`);

  for (const m of modulesInEntry(facts, /node_modules[\\/]@microsoft[\\/]copilot-sdk[\\/]/)) {
    failures.push(`Main entry chunk contains Copilot SDK code (${m.resource})`);
  }

  const leakedAssets = findLeakedAssets(facts.assets.map((a) => a.name));
  if (leakedAssets.length) failures.push(`Bundle emitted CLI or native assets: ${leakedAssets.join(', ')}`);
  const leakedModules = findLeakedModules(facts.modules.map((m) => m.resource));
  if (leakedModules.length) failures.push(`Bundle contains modules it shouldn't: ${leakedModules.join(', ')}`);

  return { report: { limitBytes: LIMIT_BYTES, sdkBytes, mainEntryBytes: mainBytes }, failures };
}

/** Builds the smoke entry and runs it under Node and, when there is one, Electron's Node. */
async function runBundledSmokes({ outDir, requireElectron, report, failures }) {
  const runtime = findRuntime();
  if (!runtime) {
    failures.push(`No @microsoft/copilot-sdk-${process.platform}-${process.arch} in node_modules, so the bundled smoke can't run. Was it installed with optional dependencies?`);
    return;
  }

  await buildFromMainConfig({
    entry: { [path.basename(SMOKE_BUNDLE, '.js')]: SMOKE_ENTRY },
    output: { path: path.join(outDir, 'bundle'), filename: '[name].js', chunkFilename: '[name].js' },
  });
  const smokeArgs = { bundle: path.join(outDir, 'bundle', SMOKE_BUNDLE), runtime, cwd: outDir, failures };
  report.node = runSmoke({ ...smokeArgs, label: 'Bundled SDK smoke under Node', exec: process.execPath, home: path.join(outDir, 'home-node') });

  const electron = findElectron(requireElectron);
  if (electron) {
    report.electron = runSmoke({
      ...smokeArgs,
      label: "Bundled SDK smoke under Electron's Node",
      exec: electron,
      home: path.join(outDir, 'home-electron'),
      extraEnv: { ELECTRON_RUN_AS_NODE: '1' },
    });
    if (report.electron && !report.electron.electron) failures.push(`The Electron smoke ran under plain Node: ${JSON.stringify(report.electron)}`);
  } else if (requireElectron) {
    failures.push('No Electron binary in node_modules, so the Electron smoke could not run');
  } else {
    report.electron = 'skipped: no Electron binary';
  }
}

/** Returns { report, failures }; failures is empty when every check passes. */
export async function checkCopilotSdkChunk({ requireElectron = false, staticOnly = false } = {}) {
  const { facts, source } = await mainBundleFacts();
  const { report: sizes, failures } = assertCopilotSdkChunk(facts);
  if (sizes.sdkBytes === undefined) return { report: { bundle: source }, failures };

  const outDir = mkdtempSync(path.join(tmpdir(), 'clubhouse-copilot-sdk-chunk-'));
  try {
    // Exercise the same package-node_modules staging and exclusion assertion
    // as Forge's afterCopy, without making or launching an Electron app.
    const { prepareNativeModules } = require('./package-native-modules.js');
    prepareNativeModules(root, path.join(outDir, 'staged-app'));
    const report = { bundle: source, packagedNodeModules: 'checked: no SDK test alias, native runtime or FFI', ...sizes };
    if (staticOnly) report.runtimeSmoke = 'not run: static-only';
    else await runBundledSmokes({ outDir, requireElectron, report, failures });
    return { report, failures };
  } finally {
    // The runtime can still be flushing logs; a leftover temp directory is harmless.
    try { rmSync(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* ignore */ }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { report, failures } = await checkCopilotSdkChunk({ requireElectron: process.argv.includes('--require-electron'), staticOnly: process.argv.includes('--static-only') });
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.sdkBytes !== undefined) {
    console.log(`bundle: ${report.bundle}`);
    console.log(`${SDK_CHUNK}: ${fmt(report.sdkBytes)} (limit ${fmt(LIMIT_BYTES)}); main entry: ${fmt(report.mainEntryBytes)}`);
    console.log(`Node smoke: ${JSON.stringify(report.node)}`);
    console.log(`Electron smoke: ${JSON.stringify(report.electron)}`);
  }
  for (const f of failures) console.error(`::error::${f}`);
  if (failures.length) process.exitCode = 1;
}
