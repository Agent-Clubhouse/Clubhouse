/** Reuse the one Electron build in existing E2E jobs; never compile in each shard. */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const filename = 'clubhouse_file_save.node';
const source = root => {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch { return null; } // telemetry-exempt: a nongit source archive may package; it cannot restore a source-bound CI artifact.
};
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const supported = platform => platform === 'linux' || platform === 'win32';
function stageNativeFileSaveArtifact(root, output, platform, arch, sourceCommit = undefined) {
  if (!supported(platform)) return;
  sourceCommit ??= source(root);
  const binary = path.join(output, 'resources/app.asar.unpacked/node_modules/clubhouse-file-save-native/build/Release', filename);
  const stat = fs.lstatSync(binary);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('native_file_save_package_binary_missing');
  const bytes = fs.readFileSync(binary), destination = path.join(root, '.webpack', arch, 'native-file-save');
  const electronVersion = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).devDependencies.electron;
  fs.mkdirSync(destination, { recursive: true });
  fs.writeFileSync(path.join(destination, filename), bytes);
  fs.writeFileSync(path.join(destination, 'manifest.json'), JSON.stringify({ platform, arch, electronVersion, sourceCommit, sha256: sha(bytes) }));
}
function restoreNativeFileSaveArtifact(root, platform = process.platform, arch = process.arch, sourceCommit = undefined) {
  if (!supported(platform)) return;
  sourceCommit ??= source(root);
  const directory = path.join(root, '.webpack', arch, 'native-file-save'), binary = path.join(directory, filename);
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
  const electronVersion = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).devDependencies.electron;
  if (!sourceCommit || !manifest || manifest.platform !== platform || manifest.arch !== arch || manifest.electronVersion !== electronVersion || manifest.sourceCommit !== sourceCommit) throw new Error('native_file_save_artifact_mismatch');
  const stat = fs.lstatSync(binary);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('native_file_save_artifact_mismatch');
  const bytes = fs.readFileSync(binary);
  if (sha(bytes) !== manifest.sha256) throw new Error('native_file_save_artifact_mismatch');
  const destination = path.join(root, 'native/large-file-save/build/Release');
  fs.mkdirSync(destination, { recursive: true }); fs.writeFileSync(path.join(destination, filename), bytes);
}
module.exports = { stageNativeFileSaveArtifact, restoreNativeFileSaveArtifact };
if (require.main === module) restoreNativeFileSaveArtifact(path.resolve(__dirname, '..'));
