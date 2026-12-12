/**
 * The facts the chunk guards check (#5453), taken from real webpack builds of a
 * tiny app with stand-ins for the SDKs: a clean one, and one with each SDK
 * deliberately leaked into the entry chunk. No build of the app itself.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import webpack from 'webpack';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { removeTestTempDir } from '../test/temp-dir';
import { assertClaudeSdkChunk } from './check-claude-sdk-chunk.mjs';
import { assertCopilotSdkChunk } from './check-copilot-sdk-chunk.mjs';
import { assertTelemetryChunks } from './check-telemetry-chunk-size.mjs';
import { createBundleFactsPlugins, EMIT_ENV, READ_ENV, readBundleFacts, writeMainBundleFacts } from './main-bundle-facts';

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
};

let dir: string;
let cleanFile: string;
let leakyFile: string;

function write(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** Builds the tiny app with the plugin Build app uses, and returns the facts file. */
async function build(name: string, leaks: string[]): Promise<string> {
  const app = path.join(dir, name);
  for (const request of [CLAUDE, COPILOT, TELEMETRY]) write(path.join(app, 'node_modules', request, 'index.js'), `export default ${JSON.stringify(request)};\n`);
  write(path.join(app, 'node_modules', AZURE), 'export default "azure";\n');
  for (const own of ['otlp', 'framebriar']) write(path.join(app, 'src/main', `${own}.js`), `export default "${own}";\n`);
  write(path.join(app, 'src/main/index.ts'), [
    ...leaks.map((request, i) => `import leak${i} from '${request}';\nglobalThis.leak${i} = leak${i};`),
    ...Object.entries(LAZY).map(([chunk, request]) => `globalThis['${chunk}'] = () => import(/* webpackChunkName: "${chunk}" */ '${request}');`),
  ].join('\n'));

  const file = path.join(app, 'facts', 'main-bundle-facts.json');
  await new Promise<void>((resolve, reject) => {
    webpack({
      context: app,
      mode: 'production',
      target: 'node',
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
  dir = mkdtempSync(path.join(tmpdir(), 'main-bundle-facts-test-'));
  cleanFile = await build('clean', []);
  leakyFile = await build('leaky', [CLAUDE, COPILOT, TELEMETRY]);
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

  it('fails the telemetry CLI on the facts it is given', () => {
    const result = runGuard('check-telemetry-chunk-size.mjs', leakyFile);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('::error::Main entry chunk contains telemetry SDK modules');
  });
});

function runGuard(script: string, facts: string) {
  return spawnSync(process.execPath, [path.join(ROOT, 'scripts', script), '--static-only'], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, [READ_ENV]: facts }, windowsHide: true,
  });
}

describe('facts a guard can’t trust', () => {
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

describe('one shared production main preparation', () => {
  it('runs the preparation CLI against a tiny production main config, ignoring inherited facts', () => {
    const app = path.join(dir, 'preparation-cli');
    write(path.join(app, 'scripts/main-bundle-facts.js'), readFileSync(path.join(ROOT, 'scripts/main-bundle-facts.js'), 'utf8'));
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
    expect(readBundleFacts(file).groups.main.length).toBeGreaterThan(0);
  }, 45_000);

  it('builds once without inheriting a facts file, reusable by the SDK and telemetry guards', async () => {
    const file = path.join(dir, 'shared.json');
    const facts = readBundleFacts(cleanFile);
    const build = vi.fn(async () => ({ facts, source: 'stand-in build' }));
    await writeMainBundleFacts(file, build);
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
    await expect(writeMainBundleFacts(file, async () => ({ facts, source: 'bad build' })))
      .rejects.toThrow('src/main/index.ts is not in the main entry chunk');
    expect(existsSync(file)).toBe(false);
  });
});
