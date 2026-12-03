'use strict';
// Windows only, using the same node-gyp dependency as build-large-save-native.js.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
if (process.platform !== 'win32') {
  console.log('RENAME_MATRIX skipped: Windows only');
  process.exit(0);
}
const gyp = require.resolve('@electron/node-gyp/bin/node-gyp.js');
const build = spawnSync(process.execPath, [gyp, 'rebuild'], { cwd: __dirname, stdio: 'inherit' });
if (build.error) throw build.error;
assert.equal(build.status, 0, 'diagnostic addon build');
const { probe } = require('./build/Release/rename_matrix.node');
const inspect = 0x20000 | 0x80 | 0x8 | 0x100000;
const broad = inspect | 1 | 2 | 4 | 0x100 | 0x10000;
const write = inspect | 1 | 2 | 0x100 | 0x10 | 0x10000 | 0x40000 | 0x80000;
const rootAccesses = { broad, minimal: 0x20 | 0x80 | 0x100000, inspect, noDelete: broad & ~0x10000 };
const sourceAccesses = { write, delete: 0x10000 | 0x100000, noDelete: write & ~0x10000 };
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'rename-matrix-'));
const results = [];
let verified = 0;
console.log('RENAME_MATRIX method/root/share/dest/source/share/location/class/residual => operation:NTSTATUS');
try {
  for (const [rootName, rootAccess] of Object.entries(rootAccesses))
    for (const rootShare of [7, 3])
      for (const destination of [0, 1, 2])
        for (const [sourceName, sourceAccess] of Object.entries(sourceAccesses))
          for (const sourceShare of [7, 0])
            for (const stage of [0, 1])
              for (const informationClass of [10, 65])
                for (const residual of [0, 1])
                  for (const method of [0, 1, 2]) {
                  const base = path.join(temp, String(results.length));
                  fs.mkdirSync(path.join(base, 'stage'), { recursive: true });
                  const sourcePath = path.join(base, stage ? 'stage' : '', 'source');
                  fs.writeFileSync(sourcePath, 'source');
                  fs.writeFileSync(path.join(base, 'target'), 'target');
                  const options = { rootAccess, rootShare, destination, sourceAccess, sourceShare, stage, informationClass, residual, method };
                  const result = probe(base, options);
                  const variant = `${['empty', 'ReOpenFile', 'leaf'][method]}/${rootName}/${rootShare}/${['closed', 'shareD', 'noShareD'][destination]}/${sourceName}/${sourceShare}/${stage ? 'stage' : 'same'}/${informationClass}/${residual}`;
                  const status = `0x${result.status.toString(16).padStart(8, '0')}`;
                  console.log(`RENAME_MATRIX ${variant} => ${result.operation}:${status}`);
                  if (result.status === 0) {
                    assert.equal(result.operation, 'rename');
                    assert.equal(fs.readFileSync(path.join(base, 'target'), 'utf8'), 'source');
                    assert.equal(fs.existsSync(sourcePath), false);
                    verified++;
                  } else {
                    assert.equal(fs.readFileSync(path.join(base, 'target'), 'utf8'), 'target');
                    assert.equal(fs.readFileSync(sourcePath, 'utf8'), 'source');
                  }
                  results.push({ variant, ...options, ...result, hex: status });
                  fs.rmSync(base, { recursive: true, force: true });
                }
  const counts = {};
  for (const row of results) { const key = `${row.operation}:${row.hex}`; counts[key] = (counts[key] || 0) + 1; }
  console.log(`RENAME_MATRIX SUMMARY ${JSON.stringify({ total: results.length, verified, counts })}`);
  fs.writeFileSync(path.join(__dirname, 'results.json'), JSON.stringify(results, null, 2));
  assert.ok(verified > 0, 'at least one handle-relative replacement must work');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
