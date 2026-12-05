import { removeTestTempDir } from '../../../test/temp-dir';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { beforeEach, afterEach, expect, it } from 'vitest';
import { captureIconCleanup, type IconReferenceFile } from './icon-cleanup';
import { withRemoteManagementAuthority } from './remote-management-authority';
let dir: string, primary: string, backup: string, old: string;
let sources: IconReferenceFile[];
const save = (file: string, icon?: string) => fsp.writeFile(file, JSON.stringify([{ id: 'i', ...(icon && { icon }) }]));
beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'icon-publication-'));
  primary = path.join(dir, 'primary.json'); backup = path.join(dir, 'backup.json'); old = path.join(dir, 'i.old.png');
  await fsp.writeFile(old, 'original');
  await save(primary, path.basename(old)); await save(backup);
  sources = [{ file: primary, rows: value => value }, { file: backup, optional: true, rows: value => value }];
});
afterEach(async () => { await removeTestTempDir(dir); });
it('keeps primary and backup images, then removes only an unchanged unreferenced old image', async () => {
  const cleanup = captureIconCleanup(dir, 'i', sources)!;
  await save(primary, 'i.new.png'); await save(backup, path.basename(old));
  await cleanup(); expect(await fsp.readFile(old, 'utf8')).toBe('original');
  await save(backup, 'i.new.png'); await cleanup();
  expect(fs.existsSync(old)).toBe(false);
});
it('never glob-deletes an independent staged upload or unrelated icon', async () => {
  const staged = path.join(dir, 'i.pending.png'), unrelated = path.join(dir, 'other.png');
  await fsp.writeFile(staged, 'pending'); await fsp.writeFile(unrelated, 'other');
  const cleanup = captureIconCleanup(dir, 'i', sources)!;
  await save(primary, 'i.new.png'); await cleanup();
  expect(await fsp.readFile(staged, 'utf8')).toBe('pending');
  expect(await fsp.readFile(unrelated, 'utf8')).toBe('other');
});
it.each(['modified', 'replacement', 'unknown-backup', 'pending-writer'] as const)('keeps the old image with %s evidence', async change => {
  let pending = false;
  const cleanup = captureIconCleanup(dir, 'i', sources, () => !pending)!;
  await save(primary, 'i.new.png');
  if (change === 'modified') await fsp.writeFile(old, 'local edit');
  if (change === 'replacement') { await fsp.rename(old, path.join(dir, 'retained.png')); await fsp.writeFile(old, 'replacement'); }
  if (change === 'unknown-backup') await fsp.writeFile(backup, 'invalid');
  if (change === 'pending-writer') pending = true;
  await cleanup(); expect(fs.existsSync(old)).toBe(true);
});
it('does not turn postcommit authority loss into deletion or a false rollback', async () => {
  let live = true;
  await withRemoteManagementAuthority(() => { if (!live) throw new Error('revoked'); }, async () => {
    const cleanup = captureIconCleanup(dir, 'i', sources)!;
    await save(primary, 'i.new.png'); live = false;
    await cleanup();
  });
  expect(JSON.parse(await fsp.readFile(primary, 'utf8'))[0].icon).toBe('i.new.png');
  expect(await fsp.readFile(old, 'utf8')).toBe('original');
});
