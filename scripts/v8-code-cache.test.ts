import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { createPackageWithOptions, extractFile, statFile } from '@electron/asar';
import webpack from 'webpack';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import forge from '../forge.config';
import { removeTestTempDirSync } from '../test/temp-dir';
import {
  NATIVE_CACHE_TIMEOUT_MS,
  CROSS_ARCH_CACHE_TIMEOUT_MS,
  canRunTarget,
  codeCacheTimeoutMs,
  generateMainCodeCache,
  stageMainCodeCache,
} from './package-v8-code-cache';
import { compile, encodeCache } from './v8-code-cache';

// A fresh process for each load: V8's in-memory compilation cache can
// otherwise conceal a rejected payload. Unit CI doesn't install Electron.
const probe = `
  process.resourcesPath = process.cwd();
  const fs = require('node:fs');
  const vm = require('node:vm');
  const read = fs.readFileSync;
  global.reads = [];
  global.writes = [];
  fs.readFileSync = (file, ...args) => {
    reads.push(file instanceof URL ? require('node:url').fileURLToPath(file) : file);
    return read(file, ...args);
  };
  fs.writeFileSync = file => writes.push(file);
  global.compilations = [];
  vm.Script = class extends vm.Script {
    constructor(source, options) {
      super(source, options);
      compilations.push({ supplied: !!options.cachedData, rejected: this.cachedDataRejected, map: this.sourceMapURL });
    }
  };
`;
const source = `exports.stack = new Error('fixture').stack;
  exports.value = 'first';
  exports.identity = this === exports && exports === module.exports &&
    module.filename === __filename && require.cache[__filename] === module && require.main === module;
  exports.filename = __filename;
  exports.dirname = __dirname;
  Promise.all([Promise.resolve().then(() => require('./' + 123 + '.js')), import('./lazy.mjs')])
    .then(([chunk, lazy]) => console.log(JSON.stringify({
      ...module.exports, chunk, lazy: lazy.default, outcome: globalThis.__CLUBHOUSE_V8_CODE_CACHE__,
      reads, writes, compilations,
    })));
  //# sourceMappingURL=index.js.map`;

let resources: string;
let app: string;
let dir: string;
let filename: string;
let cache: string;

function createCache() {
  const bundle = fs.readFileSync(filename);
  return encodeCache(bundle, compile('index.js', bundle).createCachedData());
}

beforeEach(() => {
  resources = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'v8 cache-')));
  app = path.join(resources, 'app.asar');
  dir = path.join(app, '.webpack', 'main');
  fs.mkdirSync(dir, { recursive: true });
  filename = path.join(dir, 'index.js');
  cache = path.join(dir, 'index.cache');
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ main: '.webpack/main' }));
  fs.writeFileSync(path.join(resources, 'probe.cjs'), probe);
  fs.writeFileSync(filename, source);
  fs.writeFileSync(path.join(dir, '123.js'), 'module.exports = 123;');
  fs.writeFileSync(path.join(dir, 'lazy.mjs'), 'export default 42;');
  fs.writeFileSync(cache, createCache());
  stageMainCodeCache(app, process.platform, process.arch);
});

afterEach(() => removeTestTempDirSync(resources));

function launch(flags: string[] = []) {
  const { main } = JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8'));
  return spawnSync(process.execPath, [...flags, '-r', './probe.cjs', path.join(app, main)], {
    cwd: resources, encoding: 'utf8', timeout: 10_000,
    env: { ...process.env, NODE_OPTIONS: '', CLUBHOUSE_USER_DATA: resources, HOME: resources },
  });
}

function boot(flags?: string[]) {
  const result = launch(flags);
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

describe('packaged main entry', () => {
  it('keeps the real webpack entry, cache and lazy chunk inside the configured ASAR', async () => {
    const entry = path.join(resources, 'entry.js');
    fs.writeFileSync(entry, `import(/* webpackChunkName: "delayed" */ './delayed.js')
      .then(mod => console.log(JSON.stringify([globalThis.__CLUBHOUSE_V8_CODE_CACHE__, mod.default])));`);
    fs.writeFileSync(path.join(resources, 'delayed.js'), 'export default 1234;');
    await new Promise<void>((resolve, reject) => {
      webpack({
        mode: 'production', target: 'electron-main', entry,
        output: { path: dir, filename: 'index.js', chunkFilename: '[name].js' },
      }, (err, stats) => {
        if (err || stats?.hasErrors()) reject(err ?? new Error(stats?.toString({ errors: true })));
        else resolve();
      });
    });
    fs.writeFileSync(cache, createCache());
    stageMainCodeCache(app, process.platform, process.arch);
    const archive = path.join(resources, 'sealed.asar');
    const options = forge.packagerConfig.asar;
    if (typeof options !== 'object') throw new Error('Missing ASAR options');
    // The packager returns its stream while the last archive writes can still be pending.
    await finished(await createPackageWithOptions(app, archive, options));
    for (const file of ['index.js', 'index.cache', 'v8-code-cache.js', 'v8-code-cache-loader.js', 'delayed.js']) {
      const name = path.join('.webpack', 'main', file);
      expect(statFile(archive, name)).toMatchObject({ integrity: { algorithm: 'SHA256' } });
      expect(statFile(archive, name).unpacked).toBeFalsy();
      expect(extractFile(archive, name)).toEqual(fs.readFileSync(path.join(dir, file)));
    }
    expect(boot()).toEqual(['accepted', 1234]);
  });

  it('refuses to run from an unpacked tree', () => {
    fs.renameSync(app, app + '.unpacked');
    app += '.unpacked';
    const result = launch();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Expected the main loader inside app.asar');
  });

  it('accepts bytecode, preserves CommonJS, both lazy loaders and original source positions', () => {
    const report = boot();
    expect(report).toMatchObject({
      outcome: 'accepted', filename, dirname: dir, identity: true, value: 'first', chunk: 123, lazy: 42,
      compilations: [{ supplied: true, rejected: false, map: 'index.js.map' }], writes: [],
    });
    expect(report.stack).toContain(filename + ':1:17');
    expect(report.reads).toEqual(expect.arrayContaining([filename, cache]));
    for (const file of report.reads) expect(path.dirname(file)).toBe(dir);
  });

  it('keeps Node source-map registration when explicitly enabled', () => {
    fs.writeFileSync(path.join(dir, 'index.js.map'), JSON.stringify({
      version: 3, sources: ['original.ts'], names: [], mappings: 'AACA',
    }));
    expect(boot(['--enable-source-maps']).stack).toContain('original.ts:2:1');
  });

  it('ignores a cache outside the archive and never regenerates it on a miss', () => {
    fs.renameSync(cache, path.join(resources, 'index.cache'));
    const report = boot();
    expect(report).toMatchObject({ outcome: 'missing', value: 'first', writes: [], compilations: [{ supplied: false }] });
    for (const file of report.reads) expect(path.dirname(file)).toBe(dir);
    expect(fs.existsSync(cache)).toBe(false);
  });

  it.each(['truncated', 'corrupt'])('discards %s bytes before V8 sees them', kind => {
    const bytes = fs.readFileSync(cache);
    bytes[bytes.length - 1] ^= 1;
    fs.writeFileSync(cache, kind === 'truncated' ? bytes.subarray(0, 10) : bytes);
    expect(boot()).toMatchObject({ outcome: 'invalid', value: 'first', compilations: [{ supplied: false }] });
  });

  it('fails packaging on same-length edits and executes only the new source at runtime', () => {
    fs.writeFileSync(filename, source.replace('first', 'other'));
    expect(() => stageMainCodeCache(app, process.platform, process.arch)).toThrow(/mismatch/);
    expect(boot()).toMatchObject({ outcome: 'mismatch', value: 'other', compilations: [{ supplied: false }] });
  });

  it('runs the source once when V8 itself rejects an incompatible cache', () => {
    const bundle = fs.readFileSync(filename);
    const incompatible = compile(filename, Buffer.concat([bundle, Buffer.from('\n')])).createCachedData();
    fs.writeFileSync(cache, encodeCache(bundle, incompatible));
    expect(boot()).toMatchObject({
      outcome: 'rejected', value: 'first', compilations: [{ supplied: true, rejected: true }],
    });
  });

  it('does not retry application exceptions as cache failures', () => {
    fs.writeFileSync(filename, 'console.log("ran"); throw new Error("application failure");');
    fs.writeFileSync(cache, createCache());
    const result = launch();
    expect(result.status).not.toBe(0);
    expect(result.stdout.trim()).toBe('ran');
    expect(result.stderr).toContain('application failure');
  });
});

describe('cache packaging targets', () => {
  it('runs native targets and supports Intel Electron via Rosetta', () => {
    for (const platform of ['linux', 'win32', 'darwin']) {
      for (const arch of ['arm64', 'x64']) expect(canRunTarget(platform, arch, platform, arch)).toBe(true);
    }
    expect(canRunTarget('darwin', 'x64', 'darwin', 'arm64', () => true)).toBe(true);
    expect(canRunTarget('darwin', 'x64', 'darwin', 'arm64', () => false)).toBe(false);
    expect(canRunTarget('win32', 'arm64', 'win32', 'x64')).toBe(false);
    expect(canRunTarget('linux', 'x64', 'darwin', 'x64')).toBe(false);
  });

  it('stages a working loader without trying to execute a foreign binary', () => {
    const target = process.platform === 'win32' && process.arch === 'arm64' ? 'linux' : 'win32';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fs.unlinkSync(cache);
    generateMainCodeCache(app, '45.8.2', target, 'arm64');
    expect(warn).toHaveBeenCalledOnce();
    stageMainCodeCache(app, target, 'arm64');
    expect(boot()).toMatchObject({ outcome: 'missing', value: 'first' });
  });

  describe('Given a packaged Linux Electron binary that the Fuses plugin rewrites next', () => {
    function packagedElectron() {
      const root = path.join(resources, 'linux package');
      const binary = path.join(root, 'electron');
      const buildPath = path.join(root, 'resources', 'app');
      fs.mkdirSync(buildPath, { recursive: true });
      fs.writeFileSync(binary, 'electron bytes', { mode: 0o755 });
      return { root, binary, buildPath };
    }

    it('When the code cache is built, Then only a copy is ever executed and it is removed', () => {
      const { root, binary, buildPath } = packagedElectron();
      const executed: string[] = [];
      generateMainCodeCache(buildPath, '45.8.2', 'linux', 'x64', {
        host: 'linux',
        hostArch: 'x64',
        execFileSync: (bin: string) => {
          expect(path.dirname(bin)).toBe(root);
          expect(fs.readFileSync(bin, 'utf8')).toBe('electron bytes');
          expect(fs.statSync(bin).ino).not.toBe(fs.statSync(binary).ino);
          executed.push(bin);
        },
      });
      expect(executed).toHaveLength(2);
      expect(executed).not.toContain(binary);
      expect(fs.readdirSync(root).sort()).toEqual(['electron', 'resources']);
    });

    it('When the worker fails, Then the copy is still removed', () => {
      const { root, buildPath } = packagedElectron();
      expect(() => generateMainCodeCache(buildPath, '45.8.2', 'linux', 'x64', {
        host: 'linux',
        hostArch: 'x64',
        execFileSync: () => { throw new Error('worker failed'); },
      })).toThrow('worker failed');
      expect(fs.readdirSync(root).sort()).toEqual(['electron', 'resources']);
    });
  });

  it('gives cross-arch Rosetta code-cache workers 180s while keeping native builds at 60s', () => {
    expect(codeCacheTimeoutMs('arm64', 'arm64')).toBe(NATIVE_CACHE_TIMEOUT_MS);
    expect(codeCacheTimeoutMs('x64', 'x64')).toBe(NATIVE_CACHE_TIMEOUT_MS);
    expect(codeCacheTimeoutMs('x64', 'arm64')).toBe(CROSS_ARCH_CACHE_TIMEOUT_MS);
    expect(NATIVE_CACHE_TIMEOUT_MS).toBe(60_000);
    expect(CROSS_ARCH_CACHE_TIMEOUT_MS).toBe(180_000);

    const calls: Array<{ action: string; timeout: number }> = [];
    const execMock = (_bin: string, args: string[], opts: { timeout: number }) => {
      calls.push({ action: args[1], timeout: opts.timeout });
    };
    generateMainCodeCache(app, '45.8.2', 'darwin', 'x64', {
      host: 'darwin',
      hostArch: 'arm64',
      rosetta: () => true,
      execFileSync: execMock,
    });
    expect(calls).toEqual([
      { action: 'generate', timeout: 180_000 },
      { action: 'verify', timeout: 180_000 },
    ]);

    calls.length = 0;
    generateMainCodeCache(app, '45.8.2', 'darwin', 'arm64', {
      host: 'darwin',
      hostArch: 'arm64',
      execFileSync: execMock,
    });
    expect(calls).toEqual([
      { action: 'generate', timeout: 60_000 },
      { action: 'verify', timeout: 60_000 },
    ]);
  });
});
