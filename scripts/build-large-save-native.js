/** Explicit optional developer build; npm ci (including --ignore-scripts) never invokes this. */
'use strict';
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function buildLargeSaveNative(root, { platform = process.platform, required = false, spawn = spawnSync } = {}) {
  if (platform !== 'linux' && platform !== 'win32') return { built: false, reason: 'unsupported_platform' };
  try {
    const gyp = require.resolve('@electron/node-gyp/bin/node-gyp.js');
    const result = spawn(process.execPath, [gyp, 'rebuild'], { cwd: path.join(root, 'native/large-file-save'), stdio: 'inherit' });
    if (result.status === 0 && !result.error) return { built: true, reason: 'built' };
  } catch {
    // telemetry-exempt: optional compiler/toolchain absence is handled below without affecting installation or app startup.
  }
  if (required) throw new Error('native_file_save_build_failed');
  console.warn('Native large-file saves remain unavailable: optional native build failed. Other app features remain available.');
  return { built: false, reason: 'build_failed' };
}
module.exports = { buildLargeSaveNative };
if (require.main === module) buildLargeSaveNative(path.resolve(__dirname, '..'), { required: process.argv.includes('--required') });
