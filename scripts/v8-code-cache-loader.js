// Packaged CommonJS entry only. No profile cache, environment override or writes.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
if (__dirname !== path.join(process.resourcesPath, 'app.asar', '.webpack', 'main')) {
  throw new Error('Expected the main loader inside app.asar');
}

const { compile, checkCache } = require('./v8-code-cache.js');
const filename = path.join(__dirname, 'index.js');

function load(bundle) {
  try {
    const cache = checkCache(bundle, fs.readFileSync(path.join(__dirname, 'index.cache')));
    if (!cache.data) return cache;
    const script = compile(filename, bundle, cache.data);
    // On rejection V8 has already compiled the supplied source.
    return { script, outcome: script.cachedDataRejected === false ? 'accepted' : 'rejected' };
  } catch (error) {
    return { outcome: error.code === 'ENOENT' ? 'missing' : 'invalid' };
  }
}

if (process.sourceMapsEnabled) {
  // Node registers maps for CommonJS files, but not for vm.Script. Keep
  // debugging with --enable-source-maps on the ordinary module loader.
  module.exports = require('./index.js');
} else {
  const bundle = fs.readFileSync(filename);
  const { script, outcome } = load(bundle);
  globalThis.__CLUBHOUSE_V8_CODE_CACHE__ = outcome;
  module.filename = filename;
  require.cache[filename] = module;
  // Keep execution outside the cache fallback. Never replay app side effects.
  const main = (script ?? compile(filename, bundle)).runInThisContext();
  main.call(module.exports, module.exports, require, module, filename, __dirname);
}
