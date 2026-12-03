import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { buildLargeSaveNative } from './build-large-save-native';
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
it('skips the compiler entirely on macOS', () => {
  const spawn = vi.fn(); expect(buildLargeSaveNative('/unused', { platform: 'darwin', required: true, spawn })).toEqual({ built: false, reason: 'unsupported_platform' }); expect(spawn).not.toHaveBeenCalled();
});
it('keeps optional developer compiler failures nonfatal and required CI builds strict', () => {
  const spawn = vi.fn(() => ({ status: 1 })), warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect(buildLargeSaveNative('/checkout', { platform: 'linux', spawn })).toEqual({ built: false, reason: 'build_failed' });
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('Other app features remain available'));
  expect(() => buildLargeSaveNative('/checkout', { platform: 'win32', spawn, required: true })).toThrow('native_file_save_build_failed');
});
it.each(['linux', 'win32'])('builds only the owned module using the existing node-gyp tool on %s', platform => {
  const spawn = vi.fn(() => ({ status: 0 })); expect(buildLargeSaveNative('/checkout', { platform, spawn })).toEqual({ built: true, reason: 'built' });
  expect(spawn).toHaveBeenCalledWith(process.execPath, [expect.any(String), 'rebuild'], { cwd: path.join('/checkout', 'native/large-file-save'), stdio: 'inherit' });
  expect(spawn.mock.calls[0][1][0].replaceAll('\\', '/')).toContain('@electron/node-gyp/bin/node-gyp.js');
});
it.each(['linux', 'win32'])('the installed %s wrapper catches missing or incompatible binaries without a startup exception', platform => {
  for (const present of [false, true]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'optional-native-save-')); roots.push(root);
    fs.copyFileSync(path.resolve('native/large-file-save/index.js'), path.join(root, 'index.js'));
    if (present) {
      fs.mkdirSync(path.join(root, 'build/Release'), { recursive: true });
      fs.writeFileSync(path.join(root, 'build/Release/clubhouse_file_save.node'), 'invalid native binary fixture');
    }
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
      expect(require(path.join(root, 'index.js'))).toEqual({ available: false, backendReady: false });
    } finally { Object.defineProperty(process, 'platform', descriptor); }
  }
});
