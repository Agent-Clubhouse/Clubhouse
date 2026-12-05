import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assertNoCopilotPackages, prepareNativeModules } from './package-native-modules';

const dirs: string[] = [];
function dir() { const value = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-package-guard-')); dirs.push(value); return value; }
// Windows can hold a loaded native module for a moment after its process exits.
afterEach(() => { for (const value of dirs.splice(0)) fs.rmSync(value, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

describe('packaged Copilot exclusions', () => {
  it.each(['copilot-sdk-v3-fixture', '@microsoft/copilot-sdk', '@microsoft/copilot-sdk-darwin-arm64', '@github/copilot-sdk-linux-x64', 'koffi', '@koromix/koffi-win32-x64', 'other/node_modules/copilot-sdk-v3-fixture'])('rejects %s from packaged node_modules', (name) => {
    const build = dir();
    fs.mkdirSync(path.join(build, 'node_modules', name), { recursive: true });
    expect(() => assertNoCopilotPackages(build)).toThrow('forbidden Copilot SDK/runtime/FFI package');
  });

  it('stages the production native modules without copying SDKs or the test-only alias', () => {
    const project = dir();
    const build = dir();
    const modules = path.join(project, 'node_modules');
    fs.mkdirSync(path.join(modules, 'node-pty'), { recursive: true });
    fs.writeFileSync(path.join(modules, 'node-pty/package.json'), JSON.stringify({ dependencies: { 'node-addon-api': '1.0.0' } }));
    fs.mkdirSync(path.join(modules, 'node-pty/prebuilds/darwin-arm64'), { recursive: true });
    fs.writeFileSync(path.join(modules, 'node-pty/prebuilds/darwin-arm64/pty.node'), 'fixture native binary');
    for (const name of ['node-addon-api', 'copilot-sdk-v3-fixture', '@microsoft/copilot-sdk-darwin-arm64', 'koffi']) {
      fs.mkdirSync(path.join(modules, name), { recursive: true });
      fs.writeFileSync(path.join(modules, name, 'package.json'), '{}');
    }
    prepareNativeModules(project, build, 'darwin', 'arm64');
    // node-addon-api is only for compiling node-pty (#4454).
    expect(fs.readdirSync(path.join(build, 'node_modules')).sort()).toEqual(['node-pty']);
    expect(() => assertNoCopilotPackages(build)).not.toThrow();
  });
  it('copies the owned local native package as regular files rather than a checkout symlink', async () => {
    const project = dir(), build = dir(), source = path.join(project, 'native/large-file-save');
    fs.mkdirSync(path.join(source, 'build/Release'), { recursive: true });
    fs.writeFileSync(path.join(source, 'package.json'), '{"name":"clubhouse-file-save-native"}');
    fs.writeFileSync(path.join(source, 'build/Release/clubhouse_file_save.node'), 'fixture native binary');
    fs.writeFileSync(path.join(source, 'build/config.gypi'), 'compiler configuration is not a runtime asset');
    fs.mkdirSync(path.join(project, 'node_modules'), { recursive: true });
    fs.symlinkSync(source, path.join(project, 'node_modules/clubhouse-file-save-native'), process.platform === 'win32' ? 'junction' : 'dir');
    prepareNativeModules(project, build);
    const packaged = path.join(build, 'node_modules/clubhouse-file-save-native');
    expect(fs.lstatSync(packaged).isSymbolicLink()).toBe(false);
    expect(await fs.promises.readFile(path.join(packaged, 'build/Release/clubhouse_file_save.node'), 'utf8')).toBe('fixture native binary');
    expect(fs.existsSync(path.join(packaged, 'build/config.gypi'))).toBe(false);
  });
});

/** The installed layout of node-pty 1.1.0, with the files a source build adds on Linux or Windows. */
const COMMON = [
  'package.json', 'LICENSE', 'README.md', 'binding.gyp', 'src/unix/pty.cc', 'scripts/prebuild.js', 'typings/node-pty.d.ts',
  'deps/winpty/LICENSE', 'deps/winpty/src/winpty.gyp', 'third_party/conpty/1.0/win10-x64/OpenConsole.exe',
  'lib/index.js', 'lib/index.js.map', 'lib/utils.test.js', 'lib/shared/conout.js', 'lib/worker/conoutSocketWorker.js',
];
const RUNTIME = ['LICENSE', 'lib/index.js', 'lib/shared/conout.js', 'lib/worker/conoutSocketWorker.js', 'package.json'];
const darwinPrebuild = (arch: string) => ['pty.node', 'spawn-helper'].map((f) => `prebuilds/darwin-${arch}/${f}`);
const winBinaries = ['conpty.node', 'conpty_console_list.node', 'pty.node', 'winpty-agent.exe', 'winpty.dll', 'conpty/conpty.dll', 'conpty/OpenConsole.exe'];
const winPrebuild = (arch: string) => winBinaries.map((f) => `prebuilds/win32-${arch}/${f}`);
const winSymbols = (arch: string) => ['conpty.pdb', 'pty.pdb', 'winpty.pdb'].map((f) => `prebuilds/win32-${arch}/${f}`);
const PREBUILDS = [
  ...darwinPrebuild('arm64'), ...darwinPrebuild('x64'),
  ...winPrebuild('x64'), ...winSymbols('x64'), ...winPrebuild('arm64'), ...winSymbols('arm64'),
];
/** What node-pty's install copies on Windows, for the host, even when the prebuild is used. */
const HOST_CONPTY = ['build/Release/conpty/conpty.dll', 'build/Release/conpty/OpenConsole.exe'];
const LINUX_BUILD = ['build/Release/pty.node'];
const LINUX_LEFTOVERS = ['build/Makefile', 'build/config.gypi', 'build/Release/obj.target/pty.node', 'build/Release/obj.target/pty/src/unix/pty.o', 'build/Release/.deps/pty.node.d'];
const WIN_BUILD = winBinaries.map((f) => `build/Release/${f}`);
const WIN_LEFTOVERS = ['build/Release/pty.pdb', 'build/Release/conpty.lib', 'build/Release/obj/pty/winpty.obj'];

describe('packaged node-pty (#4454)', () => {
  function installed(files: string[]) {
    const project = dir();
    for (const file of files) {
      const full = path.join(project, 'node_modules/node-pty', file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, file);
    }
    return project;
  }

  function staged(build: string) {
    const root = path.join(build, 'node_modules/node-pty');
    return (fs.readdirSync(root, { recursive: true, withFileTypes: true }) as fs.Dirent[])
      .filter((entry) => !entry.isDirectory())
      .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).replace(/\\/g, '/'))
      .sort();
  }

  it.each([
    { platform: 'darwin', arch: 'arm64', extra: [], kept: darwinPrebuild('arm64') },
    { platform: 'darwin', arch: 'x64', extra: [], kept: darwinPrebuild('x64') },
    { platform: 'win32', arch: 'x64', extra: HOST_CONPTY, kept: [...winPrebuild('x64'), 'deps/winpty/LICENSE'] },
    { platform: 'win32', arch: 'arm64', extra: HOST_CONPTY, kept: [...winPrebuild('arm64'), 'deps/winpty/LICENSE'] },
    { platform: 'win32', arch: 'x64', extra: [...WIN_BUILD, ...WIN_LEFTOVERS], kept: [...winPrebuild('x64'), ...WIN_BUILD, 'deps/winpty/LICENSE'] },
    { platform: 'linux', arch: 'x64', extra: [...LINUX_BUILD, ...LINUX_LEFTOVERS], kept: LINUX_BUILD },
  ])('keeps only what $platform-$arch loads ($extra.length files from the install’s build)', ({ platform, arch, extra, kept }) => {
    const project = installed([...COMMON, ...PREBUILDS, ...extra]);
    const build = dir();
    prepareNativeModules(project, build, platform, arch);
    expect(staged(build)).toEqual([...RUNTIME, ...kept].sort());
  });

  it.each([
    { platform: 'linux', arch: 'x64', extra: [] },
    { platform: 'linux', arch: 'arm64', extra: LINUX_LEFTOVERS },
    { platform: 'win32', arch: 'ia32', extra: HOST_CONPTY },
  ])('fails the packaging when there is no binary for $platform-$arch', ({ platform, arch, extra }) => {
    const project = installed([...COMMON, ...PREBUILDS, ...extra]);
    expect(() => prepareNativeModules(project, dir(), platform, arch)).toThrow(`for ${platform}-${arch}, so the packaged app couldn't start a terminal`);
  });

  it.skipIf(process.platform === 'win32')('keeps spawn-helper executable', () => {
    const project = installed([...COMMON, ...PREBUILDS]);
    const helper = 'node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper';
    fs.chmodSync(path.join(project, helper), 0o755);
    const build = dir();
    prepareNativeModules(project, build, 'darwin', 'arm64');
    expect(fs.statSync(path.join(build, helper)).mode & 0o777).toBe(0o755);
  });

  // A fresh Node loads the staged copy, as the packaged app does, and runs a program through it.
  it('spawns a terminal from the staged copy for this machine', { timeout: 30_000 }, () => {
    const build = dir();
    prepareNativeModules(path.resolve(__dirname, '..'), build);
    const script = `
      const pty = require(process.argv[1]);
      const terminal = pty.spawn(process.execPath, ['-e', 'console.log("pty-" + "ok")'], {});
      let out = '';
      terminal.onData((data) => { out += data; });
      terminal.onExit(() => setTimeout(() => { console.log(out.includes('pty-ok') ? 'spawned' : JSON.stringify(out)); process.exit(0); }, 500));
    `;
    const printed = execFileSync(process.execPath, ['-e', script, path.join(build, 'node_modules/node-pty')], { encoding: 'utf8', timeout: 20_000 });
    expect(printed.trim()).toBe('spawned');
  });

  // The installed module itself: for this machine, and for every target it ships a prebuild for.
  const targets = [...new Set([`${process.platform}-${process.arch}`, 'darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64'])];
  it.each(targets)('stages the installed node-pty for %s within its size budget', (target) => {
    const [platform, arch] = target.split('-');
    const build = dir();
    prepareNativeModules(path.resolve(__dirname, '..'), build, platform, arch);
    const files = staged(build);
    expect(files).toContain('lib/index.js');
    expect(files.filter((f) => f.endsWith('.pdb'))).toEqual([]);
    expect(files.filter((f) => f.startsWith('prebuilds/') && !f.startsWith(`prebuilds/${target}/`))).toEqual([]);
    const bytes = files.reduce((sum, f) => sum + fs.statSync(path.join(build, 'node_modules/node-pty', f)).size, 0);
    // About 62 MB installed. The Windows conpty and winpty programs make its package the larger one.
    expect(bytes).toBeLessThan((platform === 'win32' ? 4 : 2) * 1024 * 1024);
  });
});
