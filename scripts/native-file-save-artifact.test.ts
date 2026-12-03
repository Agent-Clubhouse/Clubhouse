import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { stageNativeFileSaveArtifact, restoreNativeFileSaveArtifact } from './native-file-save-artifact';
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function fixture(platform = 'linux') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-save-artifact-')); roots.push(root);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ devDependencies: { electron: '45.4.1' } }));
  const output = path.join(root, 'out'), directory = path.join(output, 'resources/app.asar.unpacked/node_modules/clubhouse-file-save-native/build/Release');
  fs.mkdirSync(directory, { recursive: true }); fs.writeFileSync(path.join(directory, 'clubhouse_file_save.node'), 'fixture binary');
  stageNativeFileSaveArtifact(root, output, platform, 'x64', 'fixture-source');
  return root;
}
it.each(['linux', 'win32'])('restores the exact built artifact for %s without a compiler or runtime loader fallback', async platform => {
  const root = fixture(platform); restoreNativeFileSaveArtifact(root, platform, 'x64', 'fixture-source');
  expect(await fs.promises.readFile(path.join(root, 'native/large-file-save/build/Release/clubhouse_file_save.node'), 'utf8')).toBe('fixture binary');
});
it.each(['sourceCommit', 'electronVersion', 'arch', 'platform', 'sha256'])('refuses mismatched %s before touching the package', async field => {
  const root = fixture(), manifest = path.join(root, '.webpack/x64/native-file-save/manifest.json'), raw = JSON.parse(await fs.promises.readFile(manifest, 'utf8'));
  raw[field] = 'different'; fs.writeFileSync(manifest, JSON.stringify(raw));
  expect(() => restoreNativeFileSaveArtifact(root, 'linux', 'x64', 'fixture-source')).toThrow('native_file_save_artifact_mismatch');
  expect(fs.existsSync(path.join(root, 'native'))).toBe(false);
});
it('refuses altered binary bytes before touching the package', () => {
  const root = fixture(); fs.writeFileSync(path.join(root, '.webpack/x64/native-file-save/clubhouse_file_save.node'), 'changed bytes');
  expect(() => restoreNativeFileSaveArtifact(root, 'linux', 'x64', 'fixture-source')).toThrow('native_file_save_artifact_mismatch'); expect(fs.existsSync(path.join(root, 'native'))).toBe(false);
});
it('does nothing on macOS', () => {
  expect(stageNativeFileSaveArtifact('/unused', '/unused', 'darwin', 'arm64', 'fixture')).toBeUndefined();
  expect(restoreNativeFileSaveArtifact('/unused', 'darwin', 'arm64', 'fixture')).toBeUndefined();
});
