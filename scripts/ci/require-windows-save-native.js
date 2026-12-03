/** CI/test admission: keep in lockstep with the main-only Windows adapter. */
const WINDOWS_SAVE_NATIVE_FUNCTIONS = Object.freeze([
  'openRoot', 'openRelative', 'close', 'stat', 'statRelative', 'security', 'streams',
  'extras', 'setSecurity', 'setBasicInfo', 'read', 'write', 'flushFile', 'flushDirectory',
  'readDirectory', 'rename', 'unlink',
]);
const WINDOWS_SAVE_PRIMITIVE_FUNCTIONS = Object.freeze(WINDOWS_SAVE_NATIVE_FUNCTIONS.filter(name => name !== 'rename'));
function requireWindowsSavePrimitiveBinding(binding, platform = process.platform) {
  if (platform !== 'win32' || !binding?.available || !binding.windows || !WINDOWS_SAVE_PRIMITIVE_FUNCTIONS.every(name => typeof binding.windows[name] === 'function')) throw new Error('Required native Windows save primitives are unavailable or incomplete');
}
function requireWindowsSaveSyscalls(syscalls) {
  if (!syscalls || !WINDOWS_SAVE_NATIVE_FUNCTIONS.every(name => typeof syscalls[name] === 'function')) throw new Error('Required native Windows save syscalls are unavailable or incomplete');
}
function requireWindowsSaveBinding(binding, platform = process.platform) {
  if (platform !== 'win32' || !binding?.available || !binding.backendReady) throw new Error('Required native Windows save backend was not built');
  requireWindowsSaveSyscalls(binding.windows);
}
if (require.main === module) requireWindowsSavePrimitiveBinding(require('clubhouse-file-save-native'));
module.exports = { WINDOWS_SAVE_PRIMITIVE_FUNCTIONS, requireWindowsSavePrimitiveBinding, WINDOWS_SAVE_NATIVE_FUNCTIONS, requireWindowsSaveBinding, requireWindowsSaveSyscalls };
