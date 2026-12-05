/** Real disposable merge-base/ref witnesses; no mutable production Git operation. */
import { removeTestTempDir } from '../../../test/temp-dir';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { captureLegacyPatchBase } from './legacy-patch-base';
const exec = promisify(execFile), nativeIt = it.skipIf(process.platform === 'win32'); let root: string, base: string;
async function git(...args: string[]) { const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))); Object.assign(env, { GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' }); return (await exec('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, env })).stdout.trim(); }
beforeEach(async () => { root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'legacy-base-proof-'))); await git('init', '--template=', '-b', 'main'); await fs.writeFile(path.join(root, 'file'), 'base'); await git('add', '.'); await git('commit', '-m', 'base'); base = await git('rev-parse', 'HEAD'); await git('branch', 'agent'); });
afterEach(async () => { await removeTestTempDir(root); });
nativeIt('uses the pinned merge-base, not a subsequently advanced main tip, and retires on ref change', async () => {
  await fs.writeFile(path.join(root, 'file'), 'main'); await git('commit', '-am', 'advanced main'); await git('checkout', 'agent'); await fs.writeFile(path.join(root, 'agent'), 'agent'); await git('add', '.'); await git('commit', '-m', 'agent branch');
  const captured = await captureLegacyPatchBase(root, 'agent', undefined, () => {}); expect(captured.base).toBe(base); captured.current();
  await git('update-ref', 'refs/heads/main', base); expect(captured.current).toThrow('legacy_patch_base_unprovable');
});
nativeIt('refuses missing main/master or an unprovable attached original branch without a HEAD fallback', async () => {
  await git('checkout', 'agent'); await git('branch', '-D', 'main'); await expect(captureLegacyPatchBase(root, 'agent', undefined, () => {})).rejects.toThrow();
  await expect(captureLegacyPatchBase(root, undefined, undefined, () => {})).rejects.toThrow();
});
nativeIt('retains an explicitly recorded valid base and original authority', async () => {
  let live = true; const result = await captureLegacyPatchBase(root, 'agent', base, () => { if (!live) throw new Error('retired'); }); expect(result.base).toBe(base); live = false; expect(result.current).toThrow('retired');
});
