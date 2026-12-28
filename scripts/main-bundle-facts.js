/**
 * What the chunk guards need to know about a main-process bundle (#5452, #5453):
 * its assets, chunks, named chunk groups and which modules are in which chunk.
 *
 * Validate's `Build app` sets CLUBHOUSE_EMIT_MAIN_BUNDLE_FACTS to a file outside
 * `.webpack`, so the packaged build writes its facts and the guards check that
 * bundle instead of building their own. Release builds don't set it, so their
 * webpack config is unchanged. A guard reads the file named by
 * CLUBHOUSE_MAIN_BUNDLE_FACTS; without that it builds the bundle itself.
 * Unit-only CI runs `node scripts/main-bundle-facts.js --write <file>` once,
 * then gives that required file to each separately named guard.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const EMIT_ENV = 'CLUBHOUSE_EMIT_MAIN_BUNDLE_FACTS';
const READ_ENV = 'CLUBHOUSE_MAIN_BUNDLE_FACTS';
const FORMAT = 2;

/** Independently snapshot checkout inputs; artifact metadata never chooses them. */
function expectedBundleIdentity(root = ROOT, target = 'electron-main') {
  const files = [];
  function visit(relative) {
    const file = path.join(root, relative);
    if (!fs.existsSync(file)) return;
    if (fs.statSync(file).isDirectory()) {
      for (const name of fs.readdirSync(file).sort()) {
        if (name !== 'node_modules' && name !== '.git') visit(path.join(relative, name));
      }
    } else files.push(relative.replaceAll('\\', '/'));
  }
  visit('src');
  visit('scripts');
  visit('assets');
  for (const name of fs.readdirSync(root).sort()) {
    if (/^(webpack\..*|forge\.config\.ts|tsconfig.*\.json|package(-lock)?\.json|\.npmrc)$/.test(name)) visit(name);
  }
  const digest = (names) => {
    const hash = createHash('sha256');
    for (const name of names.sort()) {
      const bytes = fs.readFileSync(path.join(root, name));
      hash.update(name + '\0' + bytes.length + '\0').update(bytes);
    }
    return hash.digest('hex');
  };
  let revision = null;
  try { revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 }).trim(); } catch { /* content identity also covers source archives and fixtures */ }
  return {
    revision, node: process.versions.node, platform: process.platform, arch: process.arch,
    buildSha: process.env.CLUBHOUSE_BUILD_SHA?.trim() || revision || process.env.GITHUB_SHA?.trim() || null,
    target, entry: ['src/main/index.ts'],
    config: digest(files.filter((name) => !name.includes('/'))), inputs: digest(files),
  };
}
/** The app's main entry, which a real main bundle holds in its entry chunk. */
const APP_ENTRY = /[\\/]src[\\/]main[\\/]index\.ts$/;

function collectBundleFacts(compilation) {
  const { chunkGraph } = compilation;
  const modules = [];
  for (const outer of compilation.modules) {
    // Expand concatenated modules so every bundled file is visible.
    for (const inner of outer.modules ?? [outer]) {
      if (inner.resource) modules.push({ resource: inner.resource, chunks: [...chunkGraph.getModuleChunks(outer)].map((c) => c.id) });
    }
  }
  return {
    format: FORMAT,
    identity: {
      ...expectedBundleIdentity(compilation.options.context ?? ROOT),
      // Stamp the compiler's actual target and entry, not just the files which
      // normally configure them. Readers expect the production app profile.
      target: compilation.options.target,
      entry: (compilation.options.entry?.main?.import ?? []).map((file) => path.relative(compilation.options.context ?? ROOT, path.resolve(compilation.options.context ?? ROOT, file)).replaceAll('\\', '/')).sort(),
    },
    mode: compilation.options.mode,
    // Emitted (minified) bytes, which is what ships in app.asar.
    assets: compilation.getAssets().map(({ name, source }) => ({ name, size: source.size() })),
    chunks: [...compilation.chunks].map((c) => ({ id: c.id, files: [...c.files] })),
    groups: Object.fromEntries([...compilation.namedChunkGroups].map(([name, group]) => [name, group.chunks.map((c) => c.id)])),
    modules,
  };
}

class MainBundleFactsPlugin {
  constructor(file) {
    this.file = file;
  }

  apply(compiler) {
    const expected = expectedBundleIdentity(compiler.context, compiler.options.target);
    compiler.hooks.afterEmit.tap('MainBundleFacts', (compilation) => {
      if (compilation.errors.length) return;
      const facts = collectBundleFacts(compilation);
      if (JSON.stringify(facts.identity) !== JSON.stringify(expected)) throw new Error('Main bundle inputs changed during compilation');
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(facts));
    });
  }
}

/**
 * For webpack.main.config.ts: nothing unless CI asked for the facts.
 * @returns {import('webpack').WebpackPluginInstance[]}
 */
function createBundleFactsPlugins(env = process.env) {
  return env[EMIT_ENV] ? [new MainBundleFactsPlugin(path.resolve(env[EMIT_ENV]))] : [];
}

/**
 * Reads facts a build wrote. Throws on anything a guard could pass vacuously:
 * a missing or cut-off file, a development build, or a bundle without the app.
 */
function readBundleFacts(file, expected = expectedBundleIdentity()) {
  const unusable = (why) => new Error(`Main bundle facts at ${file} are not usable: ${why}`);
  let facts;
  try {
    facts = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw unusable(err.message);
  }
  if (facts?.format !== FORMAT) throw unusable(`format ${facts?.format}, expected ${FORMAT}`);
  const identityFields = ['revision', 'node', 'platform', 'arch', 'buildSha', 'target', 'entry', 'config', 'inputs'];
  if (!facts.identity || identityFields.some((key) => JSON.stringify(facts.identity[key]) !== JSON.stringify(expected[key]))) {
    throw unusable('checkout/config/input identity mismatch');
  }
  if (facts.mode !== 'production') throw unusable(`a ${facts.mode} build, so chunk sizes would mean nothing`);
  // Validate the complete graph before any guard can pass on partial/NaN data.
  const id = (value) => typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
  if (!Array.isArray(facts.assets) || !facts.assets.every((a) => a && typeof a.name === 'string' && Number.isFinite(a.size) && a.size >= 0)) {
    throw unusable('invalid assets');
  }
  const assets = new Set(facts.assets.map((a) => a.name));
  if (assets.size !== facts.assets.length) throw unusable('duplicate assets');
  if (!Array.isArray(facts.chunks) || !facts.chunks.every((c) => c && id(c.id) && Array.isArray(c.files) && c.files.every((f) => assets.has(f)))) {
    throw unusable('invalid chunks or missing assets');
  }
  const chunks = new Set(facts.chunks.map((c) => c.id));
  if (chunks.size !== facts.chunks.length) throw unusable('duplicate chunks');
  const chunkIds = (ids) => Array.isArray(ids) && ids.every((value) => chunks.has(value));
  if (!facts.groups || typeof facts.groups !== 'object' || Array.isArray(facts.groups) || !Object.values(facts.groups).every(chunkIds)) {
    throw unusable('invalid chunk groups');
  }
  if (!Array.isArray(facts.modules) || !facts.modules.every((m) => m && typeof m.resource === 'string' && chunkIds(m.chunks))) {
    throw unusable('invalid modules');
  }
  const entry = new Set(facts.groups?.main ?? []);
  if (!facts.modules?.some((m) => APP_ENTRY.test(m.resource) && m.chunks.some((id) => entry.has(id)))) {
    throw unusable('src/main/index.ts is not in the main entry chunk');
  }
  if (!(bytesOfChunks(facts, entry) > 0)) throw unusable('the main entry chunk has no emitted bytes');
  return facts;
}

/**
 * For a packager that rewrites a root config file while it builds (the macOS
 * test artifact's name and version) and puts it back after. The facts carry the
 * rewritten checkout's identity, which a guard on the plain checkout refuses.
 * Restamps them for `checkout`, only when they are exactly `built`'s and the
 * two differ in nothing but file contents. The file goes if that fails.
 */
function restampBundleFacts(file, built, checkout) {
  try {
    const facts = readBundleFacts(file, built);
    const rest = (identity) => JSON.stringify({ ...identity, config: null, inputs: null });
    if (rest(built) !== rest(checkout)) throw new Error('Main bundle facts are from a different checkout or machine');
    fs.writeFileSync(file, JSON.stringify({ ...facts, identity: checkout }));
    readBundleFacts(file, checkout);
  } catch (err) {
    fs.rmSync(file, { force: true });
    throw err;
  }
}

/** Total emitted bytes of the files of these chunks. */
function bytesOfChunks(facts, ids) {
  const size = new Map(facts.assets.map((a) => [a.name, a.size]));
  const files = new Map(facts.chunks.map((c) => [c.id, c.files]));
  return [...ids].reduce((total, id) => total + files.get(id).reduce((sum, f) => sum + (size.get(f) ?? 0), 0), 0);
}

/** The named lazy chunk group's chunks, leaving out the main entry's; undefined if not emitted. */
function lazyChunkIds(facts, name) {
  const entry = new Set(facts.groups.main);
  return facts.groups[name]?.filter((id) => !entry.has(id));
}

/** The bundled modules matching `pattern` that are in the main entry chunk. */
function modulesInEntry(facts, pattern) {
  const entry = new Set(facts.groups.main);
  return facts.modules.filter((m) => pattern.test(m.resource) && m.chunks.some((id) => entry.has(id)));
}

/** Load the TypeScript webpack config with a minimal transpile-only hook. */
function loadTypeScriptModule(filename) {
  const ts = require('typescript');
  const previous = require.extensions['.ts'];
  require.extensions['.ts'] = (module, filename) => {
    const source = fs.readFileSync(filename, 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
      fileName: filename,
    });
    module._compile(outputText, filename);
  };
  try {
    return require(filename);
  } finally {
    if (previous) require.extensions['.ts'] = previous;
    else delete require.extensions['.ts'];
  }
}

/** Builds `overrides` on the production main config, as the guards need it. */
function buildFromMainConfig(overrides) {
  const config = {
    ...loadTypeScriptModule(path.join(ROOT, 'webpack.main.config.ts')).mainConfig,
    context: ROOT,
    mode: 'production',
    target: 'electron-main',
    devtool: false,
    // Type checking and asset copying don't affect main-process chunking.
    plugins: [],
    ...overrides,
  };
  const webpack = require('webpack');
  return new Promise((resolve, reject) => {
    webpack(config, (err, stats) => {
      if (err) return reject(err);
      if (stats.hasErrors()) return reject(new Error(stats.toString({ all: false, errors: true })));
      resolve(stats);
    });
  });
}

/**
 * The facts of the main bundle to check: read from CLUBHOUSE_MAIN_BUNDLE_FACTS
 * when set (never falling back to a build), else from a build of the app's entry.
 */
async function mainBundleFacts(env = process.env) {
  if (env[READ_ENV]) return { facts: readBundleFacts(env[READ_ENV]), source: `build output (${env[READ_ENV]})` };
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-main-bundle-'));
  try {
    const stats = await buildFromMainConfig({
      output: { path: outDir, filename: 'index.js', libraryTarget: 'commonjs2' },
      node: { __dirname: false, __filename: false },
    });
    return { facts: collectBundleFacts(stats.compilation), source: 'own build' };
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

/** Prepare one shared compilation, never reusing an inherited facts path. */
async function writeMainBundleFacts(file, build = mainBundleFacts, expected = expectedBundleIdentity()) {
  // A failed preparation must not leave an earlier passing bundle behind.
  fs.rmSync(file, { force: true });
  const { facts } = await build({});
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(file, JSON.stringify(facts));
    readBundleFacts(file, expected);
  } catch (err) {
    fs.rmSync(file, { force: true });
    throw err;
  }
}

module.exports = {
  EMIT_ENV,
  READ_ENV,
  expectedBundleIdentity,
  collectBundleFacts,
  createBundleFactsPlugins,
  readBundleFacts,
  restampBundleFacts,
  bytesOfChunks,
  lazyChunkIds,
  modulesInEntry,
  buildFromMainConfig,
  mainBundleFacts,
  writeMainBundleFacts,
};

if (require.main === module) {
  const [, , flag, file, ...extra] = process.argv;
  if (!['--write', '--write-child'].includes(flag) || !file || extra.length) {
    console.error('Usage: node scripts/main-bundle-facts.js --write <file>');
    process.exitCode = 1;
  } else if (flag === '--write-child') {
    writeMainBundleFacts(path.resolve(file)).catch((err) => { console.error(err); process.exitCode = 1; });
  } else {
    // The supervisor, outside the compiler process group, owns its scratch and
    // waits for group termination before cleanup. Reuse the guard CLI boundary.
    const abort = new AbortController();
    const cancel = () => abort.abort();
    process.on('SIGTERM', cancel);
    process.on('SIGINT', cancel);
    const { runChunkGuardProcess } = loadTypeScriptModule(path.join(ROOT, 'scripts/run-chunk-guard-cli.ts'));
    runChunkGuardProcess(__filename, ['--write-child', path.resolve(file)], { signal: abort.signal }).then(() => {
      readBundleFacts(path.resolve(file));
      console.log(`Prepared shared production main bundle facts: ${file}`);
    }).catch((err) => {
      fs.rmSync(path.resolve(file), { force: true });
      console.error(err);
      process.exitCode = 1;
    }).finally(() => {
      process.removeListener('SIGTERM', cancel);
      process.removeListener('SIGINT', cancel);
    });
  }
}
