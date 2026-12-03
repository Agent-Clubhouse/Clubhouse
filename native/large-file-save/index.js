// Loading this optional host-only package never enables a platform backend by itself.
'use strict';
const unavailable = Object.freeze({ available: false, backendReady: false });
if (process.platform !== 'linux' && process.platform !== 'win32') module.exports = unavailable;
else {
  try {
    const native = require('./build/Release/clubhouse_file_save.node');
    module.exports = native.apiVersion === 1 && native.platform === process.platform
      ? Object.freeze({ ...native, available: true }) : unavailable;
  } catch { // telemetry-exempt: missing/incompatible optional binary keeps large saves unavailable; no paths or loader diagnostics escape.
    module.exports = unavailable;
  }
}
