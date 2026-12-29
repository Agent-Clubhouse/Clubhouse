/**
 * The facts the chunk guards check (#5453), taken from real webpack builds of a
 * tiny app with stand-ins for the SDKs: a clean one, and one with each SDK
 * deliberately leaked into the entry chunk. No build of the app itself.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import webpack from 'webpack';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { removeTestTempDir } from '../test/temp-dir';
import { assertClaudeSdkChunk } from './check-claude-sdk-chunk.mjs';
import { assertCopilotSdkChunk } from './check-copilot-sdk-chunk.mjs';
import { assertTelemetryChunks } from './check-telemetry-chunk-size.mjs';
import { assertVoiceChunk, VOICE_LAZY_FILES, VOICE_MAIN_FILES } from './check-voice-chunk.mjs';
import { createBundleFactsPlugins, EMIT_ENV, READ_ENV, readBundleFacts as readFacts, restampBundleFacts, expectedBundleIdentity, writeMainBundleFacts } from './main-bundle-facts';

const ROOT = path.resolve(__dirname, '..');
const CLAUDE = '@anthropic-ai/claude-agent-sdk';
const COPILOT = '@microsoft/copilot-sdk';
const TELEMETRY = '@opentelemetry/api';
const AZURE = '@azure/monitor-opentelemetry-exporter/dist/commonjs/_configuration/configurationManager.js';
const LAZY: Record<string, string> = {
  'claude-agent-sdk': CLAUDE,
  'microsoft-copilot-sdk': COPILOT,
  'telemetry-sdk': TELEMETRY,
  'telemetry-azure': AZURE,
  'telemetry-otlp': './otlp.js',
  'telemetry-framebriar': './framebriar.js',
  'voice-calls': './voice-fixture.js',
};

let dir: string;
let cleanFile: string;
let leakyFile: string;
let wrongTargetFile: string;
const fixtureRoot = (file: string) => path.join(dir, file === leakyFile ? 'leaky' : 'clean');
const readBundleFacts = (file: string) => readFacts(file, expectedBundleIdentity(fixtureRoot(file)));
const SCRIPTS = ['main-bundle-facts.js', 'run-chunk-guard-cli.ts', 'check-claude-sdk-chunk.mjs', 'check-copilot-sdk-chunk.mjs', 'check-telemetry-chunk-size.mjs', 'check-voice-chunk.mjs'];
function seedScripts(app: string): void {
  for (const script of SCRIPTS) write(path.join(app, 'scripts', script), readFileSync(path.join(ROOT, 'scripts', script), 'utf8'));
}

function write(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** Builds the tiny app with the plugin Build app uses, and returns the facts file. */
async function build(name: string, leaks: string[], target = 'electron-main'): Promise<string> {
  const app = path.join(dir, name);
  seedScripts(app);
  write(path.join(app, 'webpack.main.config.ts'), '// tiny fixture production config');
  for (const request of [CLAUDE, COPILOT, TELEMETRY]) write(path.join(app, 'node_modules', request, 'index.js'), `export default ${JSON.stringify(request)};\n`);
  write(path.join(app, 'node_modules', AZURE), 'export default "azure";\n');
  for (const own of ['otlp', 'framebriar']) write(path.join(app, 'src/main', `${own}.js`), `export default "${own}";\n`);
  for (const file of [...VOICE_LAZY_FILES.map((file: string) => 'services/' + file), ...VOICE_MAIN_FILES]) {
    write(path.join(app, 'src/main', file + '.ts'), `globalThis[${JSON.stringify(file)}] = true; export default 1;`);
  }
  write(path.join(app, 'src/main/voice-fixture.js'), VOICE_LAZY_FILES.map((file: string) => `import './services/${file}.ts';`).join('\n'));
  write(path.join(app, 'src/main/index.ts'), [
    ...VOICE_MAIN_FILES.map((file: string) => `import './${file}.ts';`),
    ...leaks.map((request, i) => `import leak${i} from '${request}';\nglobalThis.leak${i} = leak${i};`),
    ...Object.entries(LAZY).map(([chunk, request]) => `globalThis['${chunk}'] = () => import(/* webpackChunkName: "${chunk}" */ '${request}');`),
  ].join('\n'));

  const file = path.join(app, 'facts', 'main-bundle-facts.json');
  await new Promise<void>((resolve, reject) => {
    webpack({
      context: app,
      mode: 'production',
      target,
      devtool: false,
      entry: './src/main/index.ts',
      output: { path: path.join(app, 'out'), filename: 'index.js' },
      plugins: createBundleFactsPlugins({ [EMIT_ENV]: file }),
    }, (err, stats) => {
      if (err || stats?.hasErrors()) reject(err ?? new Error(stats?.toString({ all: false, errors: true })));
      else resolve();
    });
  });
  return file;
}

beforeAll(async () => {
  // The real path: a guard started through macOS's /var symlink doesn't see that it's the script being run.
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'main-bundle-facts-test-')));
  cleanFile = await build('clean', []);
  leakyFile = await build('leaky', [CLAUDE, COPILOT, TELEMETRY, './services/' + VOICE_LAZY_FILES[0] + '.ts']);
  wrongTargetFile = await build('wrong-target', [], 'node');
});

afterAll(async () => {
  await removeTestTempDir(dir);
});

describe('chunk guards on a build’s facts', () => {
  it('pass a bundle that keeps every SDK in its lazy chunk', () => {
    const facts = readBundleFacts(cleanFile);
    expect(assertClaudeSdkChunk(facts).failures).toEqual([]);
    expect(assertCopilotSdkChunk(facts).failures).toEqual([]);
    expect(assertTelemetryChunks(facts).failures).toEqual([]);
    expect(() => assertVoiceChunk(facts)).not.toThrow();
    expect(assertClaudeSdkChunk(facts).report.sdkBytes).toBeGreaterThan(0);
    expect(assertCopilotSdkChunk(facts).report.sdkBytes).toBeGreaterThan(0);
    expect(assertTelemetryChunks(facts).report.sdkBytes).toBeGreaterThan(0);
  });

  it.each([
    ['Claude', assertClaudeSdkChunk, 'Main entry chunk contains Claude Agent SDK code'],
    ['Copilot', assertCopilotSdkChunk, 'Main entry chunk contains Copilot SDK code'],
    ['telemetry', assertTelemetryChunks, 'Main entry chunk contains telemetry SDK modules'],
  ])('fail the %s guard on a leak into the entry chunk, with its own message', (_name, check, message) => {
    expect(check(readBundleFacts(leakyFile)).failures).toEqual([expect.stringContaining(message)]);
  });

  it('rejects a voice implementation leaked into main, using the real guard assertions', () => {
    expect(() => assertVoiceChunk(readBundleFacts(leakyFile))).toThrow(VOICE_LAZY_FILES[0] + ' leaked into main');
    expect(runGuard('check-voice-chunk.mjs', cleanFile).status).toBe(0);
    const leaky = runGuard('check-voice-chunk.mjs', leakyFile);
    expect(leaky.status).toBe(1);
    expect(leaky.stderr).toContain(VOICE_LAZY_FILES[0] + ' leaked into main');
  });

  it('fails the telemetry CLI on the facts it is given', () => {
    const result = runGuard('check-telemetry-chunk-size.mjs', leakyFile);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('::error::Main entry chunk contains telemetry SDK modules');
  });
});

function runGuard(script: string, facts: string) {
  return spawnSync(process.execPath, [path.join(fixtureRoot(facts), 'scripts', script), '--static-only'], {
    cwd: fixtureRoot(facts), encoding: 'utf8', env: { ...process.env, [READ_ENV]: facts }, windowsHide: true,
  });
}

describe('facts a guard can’t trust', () => {
  it('rejects a real clean-looking compilation with the wrong target profile', () => {
    expect(() => readFacts(wrongTargetFile, expectedBundleIdentity(path.join(dir, 'wrong-target'))))
      .toThrow('checkout/config/input identity mismatch');
  });

  it.each(['revision', 'node', 'target', 'entry', 'config', 'inputs'])('rejects clean-looking downloaded facts with the wrong %s identity, without compiling', key => {
    const facts = JSON.parse(readFileSync(cleanFile, 'utf8'));
    facts.identity[key] = 'another-build';
    const file = path.join(dir, 'wrong-identity.json');
    writeFileSync(file, JSON.stringify(facts));
    expect(() => readBundleFacts(file)).toThrow('checkout/config/input identity mismatch');
    for (const script of ['check-claude-sdk-chunk.mjs', 'check-copilot-sdk-chunk.mjs', 'check-telemetry-chunk-size.mjs', 'check-voice-chunk.mjs']) {
      const result = runGuard(script, file);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('checkout/config/input identity mismatch');
      expect(result.stdout).not.toContain('own build');
    }
  }, 20_000); // four fresh Node CLIs per identity on a loaded Windows runner

  it.each(['webpack.main.config.ts', 'src/main/index.ts'])('independently rejects stale facts after the checkout input %s changes', relative => {
    const file = path.join(fixtureRoot(cleanFile), relative);
    const original = readFileSync(file, 'utf8');
    try {
      writeFileSync(file, original + '\n// changed after compilation\n');
      expect(() => readBundleFacts(cleanFile)).toThrow('checkout/config/input identity mismatch');
      expect(runGuard('check-voice-chunk.mjs', cleanFile).stderr).toContain('checkout/config/input identity mismatch');
    } finally {
      writeFileSync(file, original);
    }
  });

  it.each(['check-claude-sdk-chunk.mjs', 'check-copilot-sdk-chunk.mjs', 'check-telemetry-chunk-size.mjs', 'check-voice-chunk.mjs'])(
    '%s fails on a missing file instead of building its own bundle', script => {
      const result = runGuard(script, path.join(dir, 'absent.json'));
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('absent.json are not usable');
    });

  it.each([
    ['a development build', { mode: 'development' }, 'a development build'],
    ['another format', { format: 0 }, 'format 0'],
    ['no modules', { modules: [] }, 'src/main/index.ts is not in the main entry chunk'],
    ['missing assets', { assets: [] }, 'missing assets'],
    ['malformed modules', { modules: {} }, 'invalid modules'],
    ['malformed groups', { groups: { main: 'not an array' } }, 'invalid chunk groups'],
    ['unknown chunks', { groups: { main: ['not-emitted'] } }, 'invalid chunk groups'],
    ['invalid byte counts', { assets: [{ name: 'index.js', size: -1 }] }, 'invalid assets'],
  ])('rejects %s', (_name, change, why) => {
    const file = path.join(dir, 'changed.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(cleanFile, 'utf8')), ...change }));
    expect(() => readBundleFacts(file)).toThrow(why);
  });

  it('rejects a cut-off file', () => {
    const file = path.join(dir, 'cut.json');
    writeFileSync(file, readFileSync(cleanFile, 'utf8').slice(0, 100));
    expect(() => readBundleFacts(file)).toThrow('are not usable');
  });

  it('adds nothing to the main config unless the facts are asked for', () => {
    expect(createBundleFactsPlugins({})).toEqual([]);
    expect(createBundleFactsPlugins({ [EMIT_ENV]: '' })).toEqual([]);
  });
});

describe('facts from a build that rewrote package.json (the macOS test artifact)', () => {
  /** Builds with package.json rewritten, then puts it back, as package-integration.mjs does. */
  async function buildRewritten(name: string) {
    const app = path.join(dir, name);
    const pkg = path.join(app, 'package.json');
    seedScripts(app);
    const original = JSON.stringify({ name: 'app', version: '1.0.0' });
    write(pkg, JSON.stringify({ name: 'app', productName: 'Integration', version: '0.0.0-integration.1.1' }));
    const file = await build(name, []);
    const built = expectedBundleIdentity(app);
    write(pkg, original);
    return { app, file, built, checkout: expectedBundleIdentity(app) };
  }

  it('are refused until restamped, then pass for the plain checkout with the same bundle', async () => {
    const { file, built, checkout } = await buildRewritten('rewritten');
    expect(() => readFacts(file, checkout)).toThrow('identity mismatch');
    const before = readFacts(file, built);
    restampBundleFacts(file, built, checkout);
    expect(readFacts(file, checkout)).toEqual({ ...before, identity: checkout });
  });

  it('are removed, not restamped, when they are some other build\'s', async () => {
    const { file, built, checkout } = await buildRewritten('rewritten-other');
    const other = path.join(dir, 'rewritten-other.json');
    writeFileSync(other, readFileSync(file));
    expect(() => restampBundleFacts(other, { ...built, inputs: 'another-input' }, checkout)).toThrow('identity mismatch');
    expect(existsSync(other)).toBe(false);
    expect(() => restampBundleFacts(file, built, { ...checkout, arch: 'another-arch' })).toThrow('different checkout or machine');
    expect(existsSync(file)).toBe(false);
  });
});

describe('one shared production main preparation', () => {
  it('runs the preparation CLI against a tiny production main config, ignoring inherited facts', () => {
    const app = path.join(dir, 'preparation-cli');
    seedScripts(app);
    write(path.join(app, 'src/main/index.ts'), 'globalThis.productionMain = true;');
    // Like the real main config, this imports the facts plugin from the CLI's
    // module. Its exports must be ready before the CLI loads this config.
    write(path.join(app, 'webpack.main.config.ts'), `
      import { createBundleFactsPlugins } from './scripts/main-bundle-facts';
      export const mainConfig = { entry: './src/main/index.ts', plugins: createBundleFactsPlugins({}) };
    `);
    const file = path.join(app, 'facts.json');
    const result = spawnSync(process.execPath, [path.join(app, 'scripts/main-bundle-facts.js'), '--write', file], {
      cwd: app, encoding: 'utf8', timeout: 30_000, windowsHide: true,
      env: { ...process.env, NODE_PATH: path.join(ROOT, 'node_modules'), [READ_ENV]: path.join(app, 'not-to-be-read.json') },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Prepared shared production main bundle facts:');
    expect(readFacts(file, expectedBundleIdentity(app)).groups.main.length).toBeGreaterThan(0);
  }, 45_000); // tiny production compile plus supervisor/child startup; the subprocess is capped at 30 s

  it('builds once without inheriting a facts file, reusable by the SDK and telemetry guards', async () => {
    const file = path.join(dir, 'shared.json');
    const facts = readBundleFacts(cleanFile);
    const build = vi.fn(async () => ({ facts, source: 'stand-in build' }));
    await writeMainBundleFacts(file, build, expectedBundleIdentity(fixtureRoot(cleanFile)));
    expect(build.mock.calls).toEqual([[{}]]);
    for (const check of [assertClaudeSdkChunk, assertTelemetryChunks, assertCopilotSdkChunk]) {
      expect(check(readBundleFacts(file)).failures).toEqual([]);
    }
    expect(build).toHaveBeenCalledTimes(1);
  });

  it('removes stale facts before a failed build, so no guard can pass on the old bundle', async () => {
    const file = path.join(dir, 'failed-shared.json');
    writeFileSync(file, readFileSync(cleanFile));
    await expect(writeMainBundleFacts(file, async () => { throw new Error('compiler failed'); })).rejects.toThrow('compiler failed');
    expect(existsSync(file)).toBe(false);
    for (const script of ['check-claude-sdk-chunk.mjs', 'check-telemetry-chunk-size.mjs', 'check-voice-chunk.mjs']) {
      const result = runGuard(script, file);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('failed-shared.json are not usable');
    }
  });

  it('removes malformed output instead of publishing a successful preparation', async () => {
    const file = path.join(dir, 'malformed-shared.json');
    const facts = { ...readBundleFacts(cleanFile), modules: [] };
    await expect(writeMainBundleFacts(file, async () => ({ facts, source: 'bad build' }), expectedBundleIdentity(fixtureRoot(cleanFile))))
      .rejects.toThrow('src/main/index.ts is not in the main entry chunk');
    expect(existsSync(file)).toBe(false);
  });

  it('rejects prepared facts from a different checkout/config/input identity and removes the output', async () => {
    const file = path.join(dir, 'wrong-preparation.json');
    const facts = { ...readBundleFacts(cleanFile), identity: { ...expectedBundleIdentity(fixtureRoot(cleanFile)), inputs: 'another-input' } };
    const build = vi.fn(async () => ({ facts, source: 'wrong build' }));
    await expect(writeMainBundleFacts(file, build, expectedBundleIdentity(fixtureRoot(cleanFile))))
      .rejects.toThrow('checkout/config/input identity mismatch');
    expect(build).toHaveBeenCalledTimes(1);
    expect(existsSync(file)).toBe(false);
  });
});
