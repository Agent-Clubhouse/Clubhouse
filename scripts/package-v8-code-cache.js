'use strict';
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { compile, encodeCache, checkCache } = require('./v8-code-cache');

function checkedData(dir, bundle) {
  const cache = checkCache(bundle, fs.readFileSync(path.join(dir, 'index.cache')));
  if (!cache.data) throw new Error(`Main V8 code cache: ${cache.outcome}`);
  return cache.data;
}

// The worker compiles but never executes application code. Verify in another
// process so V8 can't satisfy the second compilation from its in-memory cache.
function runWorker(action, dir, version, platform, arch) {
  if (process.versions.electron !== version || process.platform !== platform || process.arch !== arch) {
    throw new Error(`Expected Electron ${version} for ${platform}-${arch}`);
  }
  const filename = path.join(dir, 'index.js');
  const bundle = fs.readFileSync(filename);
  if (action === 'generate') {
    // V8 serializes the name. Don't ship a build machine's temporary path.
    // The verifier and the runtime supply the real, relocated filename.
    const data = compile('index.js', bundle).createCachedData();
    fs.writeFileSync(path.join(dir, 'index.cache'), encodeCache(bundle, data), { flag: 'wx' });
  } else if (compile(filename, bundle, checkedData(dir, bundle)).cachedDataRejected !== false) {
    throw new Error('Target Electron rejected its generated main V8 code cache');
  }
}

if (require.main === module) runWorker(...process.argv.slice(2));

function hasRosetta() {
  return spawnSync('/usr/bin/arch', ['-x86_64', '/usr/bin/true'], { timeout: 10_000 }).status === 0;
}

const NATIVE_CACHE_TIMEOUT_MS = 60_000;
const CROSS_ARCH_CACHE_TIMEOUT_MS = 180_000;

function canRunTarget(platform, arch, host = process.platform, hostArch = process.arch, rosetta = hasRosetta) {
  if (platform !== host) return false;
  if (arch === hostArch) return true;
  // macOS launches the thin Intel executable through Rosetta on Apple Silicon.
  return host === 'darwin' && hostArch === 'arm64' && arch === 'x64' && rosetta();
}

function codeCacheTimeoutMs(arch, hostArch = process.arch) {
  return arch !== hostArch ? CROSS_ARCH_CACHE_TIMEOUT_MS : NATIVE_CACHE_TIMEOUT_MS;
}

function generateMainCodeCache(buildPath, version, platform, arch, opts = {}) {
  const host = opts.host ?? process.platform;
  const hostArch = opts.hostArch ?? process.arch;
  const run = opts.execFileSync ?? execFileSync;
  if (!canRunTarget(platform, arch, host, hostArch, opts.rosetta)) {
    console.warn(`Skipping main V8 code cache: cannot run ${platform}-${arch} on ${host}-${hostArch}`);
    return;
  }
  const executable = platform === 'darwin' ? 'MacOS/Electron' : platform === 'win32' ? 'electron.exe' : 'electron';
  const binary = path.resolve(buildPath, '../..', executable);
  const dir = path.join(buildPath, '.webpack', arch, 'main');
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  delete env.NODE_OPTIONS;
  const timeout = codeCacheTimeoutMs(arch, hostArch);
  // The Fuses plugin opens `binary` for writing as soon as this hook returns, and
  // Linux refuses that (ETXTBSY) while anything is still executing the file. So
  // never execute it there: run a copy beside it, which finds the same libraries.
  const runner = platform === 'linux' ? `${binary}-v8-code-cache` : binary;
  try {
    if (runner !== binary) fs.copyFileSync(binary, runner);
    for (const action of ['generate', 'verify']) {
      run(runner, [__filename, action, dir, version, platform, arch], { env, windowsHide: true, timeout });
    }
  } finally {
    if (runner !== binary) fs.rmSync(runner, { force: true });
  }
}

function stageMainCodeCache(buildPath, platform, arch) {
  const dir = path.join(buildPath, '.webpack', 'main');
  // Check the final files after Forge has selected and moved the arch tree.
  if (fs.existsSync(path.join(dir, 'index.cache')) || canRunTarget(platform, arch)) {
    checkedData(dir, fs.readFileSync(path.join(dir, 'index.js')));
  }
  for (const file of ['v8-code-cache.js', 'v8-code-cache-loader.js']) {
    fs.copyFileSync(path.join(__dirname, file), path.join(dir, file));
  }
  const manifest = path.join(buildPath, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  pkg.main = '.webpack/main/v8-code-cache-loader.js';
  fs.writeFileSync(manifest, JSON.stringify(pkg, null, 2));
}

module.exports = {
  NATIVE_CACHE_TIMEOUT_MS,
  CROSS_ARCH_CACHE_TIMEOUT_MS,
  canRunTarget,
  codeCacheTimeoutMs,
  generateMainCodeCache,
  stageMainCodeCache,
};
