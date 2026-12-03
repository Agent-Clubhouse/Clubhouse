import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assertNoCopilotPackages, prepareNativeModules } from './package-native-modules';

const dirs: string[] = [];
function dir() { const value = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-package-guard-')); dirs.push(value); return value; }
afterEach(() => { for (const value of dirs.splice(0)) fs.rmSync(value, { recursive: true, force: true }); });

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
    for (const name of ['node-addon-api', 'copilot-sdk-v3-fixture', '@microsoft/copilot-sdk-darwin-arm64', 'koffi']) {
      fs.mkdirSync(path.join(modules, name), { recursive: true });
      fs.writeFileSync(path.join(modules, name, 'package.json'), '{}');
    }
    prepareNativeModules(project, build);
    expect(fs.readdirSync(path.join(build, 'node_modules')).sort()).toEqual(['node-addon-api', 'node-pty']);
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
