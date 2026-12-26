// Shared verbatim by the target Electron at package time and the ASAR loader.
'use strict';
const { createHash } = require('node:crypto');
const Module = require('node:module');
const vm = require('node:vm');

function compile(filename, bundle, cachedData) {
  return new vm.Script(Module.wrap(bundle.toString('utf8')), {
    filename,
    // Account for the CommonJS prefix on the first line only.
    columnOffset: -Module.wrapper[0].length,
    importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
    cachedData,
  });
}

// V8's source check is not a content check. Bind the exact bytes (including
// the wrapper) to the payload. The ASAR integrity seal authenticates both.
function sourceHash(bundle) {
  return createHash('sha256').update(Module.wrapper[0]).update(bundle).update(Module.wrapper[1]).digest();
}

function payloadHash(source, data) {
  return createHash('sha256').update(source).update(data).digest();
}

// index.cache = SHA256(wrapped source) | SHA256(first hash + payload) | payload
function encodeCache(bundle, data) {
  const source = sourceHash(bundle);
  return Buffer.concat([source, payloadHash(source, data), data]);
}

function checkCache(bundle, cache) {
  if (cache.length <= 64) return { outcome: 'invalid' };
  const source = cache.subarray(0, 32);
  const data = cache.subarray(64);
  if (!payloadHash(source, data).equals(cache.subarray(32, 64))) return { outcome: 'invalid' };
  if (!sourceHash(bundle).equals(source)) return { outcome: 'mismatch' };
  return { data };
}

module.exports = { compile, encodeCache, checkCache };
