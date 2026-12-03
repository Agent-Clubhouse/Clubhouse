/** CI/test admission only. Keep this contract aligned with nativeLinuxSyscalls. */
const LINUX_SAVE_NATIVE_FUNCTIONS = Object.freeze([
  'openAt', 'close', 'stat', 'statAt', 'fileFlags', 'access', 'read', 'write',
  'mkdirAt', 'unlinkAt', 'renameAt', 'readDirectory', 'listXattrs', 'getXattr',
  'setXattr', 'removeXattr', 'chown', 'chmod', 'fsync',
]);

function requireLinuxSaveSyscalls(syscalls) {
  if (!syscalls || !LINUX_SAVE_NATIVE_FUNCTIONS.every(name => typeof syscalls[name] === 'function')) {
    throw new Error('Required native Linux save syscalls are unavailable or incomplete');
  }
}

function requireLinuxSaveBinding(binding, platform = process.platform) {
  if (platform !== 'linux' || !binding?.available || !binding.backendReady) {
    throw new Error('Required native Linux save backend was not built');
  }
  requireLinuxSaveSyscalls(binding.linux);
}

if (require.main === module) requireLinuxSaveBinding(require('clubhouse-file-save-native'));
module.exports = { LINUX_SAVE_NATIVE_FUNCTIONS, requireLinuxSaveBinding, requireLinuxSaveSyscalls };
