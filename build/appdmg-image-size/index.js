'use strict';

// appdmg 0.6.6 measures the DMG background with
// require('image-size')(path, callback), the 0.x/1.x contract. The releases
// patched for GHSA-w3rx-r6r6-pgpr (2.0.3 onwards) dropped it, so package.json
// overrides appdmg's image-size with this build-time adapter. Remove it, the
// override and both image-size devDependencies once appdmg supports a patched
// release itself.
const { callbackify } = require('node:util');
const { imageSizeFromFile } = require('image-size-official/fromFile');

module.exports = callbackify(imageSizeFromFile);
