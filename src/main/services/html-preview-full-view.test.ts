import { removeTestTempDir } from '../../../test/temp-dir';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
const f = vi.hoisted(() => ({ root: '' }));
vi.mock('electron', () => ({ app: { getPath: () => f.root }, shell: { openExternal: vi.fn(async () => {}) } }));
vi.mock('./handoff-quarantine-windows', () => ({ verifyWindowsQuarantineRoot: vi.fn(async () => {}) }));
import { verifyWindowsQuarantineRoot } from './handoff-quarantine-windows';
import { shell } from 'electron';
import { openHtmlFullView, sweepHtmlFullViews } from './html-preview-full-view';
beforeEach(async () => {
  f.root = await fs.mkdtemp(path.join(os.tmpdir(), 'html full #view-test-'));
});
afterEach(async () => {
  await removeTestTempDir(f.root);
});
const folder = () => path.join(f.root, 'clubhouse-html-full-view');
it('creates only an exclusive private temp copy and hands its encoded file URL to the browser on explicit invocation', async () => {
  expect(shell.openExternal).not.toHaveBeenCalled();
  const source = '<script>inline()</script>\r\n<p>é &amp; 漢</p>';
  await openHtmlFullView(source);
  const url = vi.mocked(shell.openExternal).mock.calls[0][0];
  expect(url).toMatch(/^file:/);
  const file = fileURLToPath(url);
  expect(path.dirname(path.dirname(file))).toBe(folder());
  expect(path.basename(path.dirname(file))).toMatch(/^[a-f0-9-]{36}$/);
  expect(await fs.readFile(file, 'utf8')).toBe(source);
  if (process.platform !== 'win32') {
    expect((await fs.stat(folder())).mode & 0o777).toBe(0o700);
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  } else expect(verifyWindowsQuarantineRoot).toHaveBeenCalledWith(folder(), true);
});
it('sweeps only expired unchanged copies, preserving edits, extras, symlinks and unknown files', async () => {
  const copies: string[] = [];
  for (let i = 0; i < 4; i++) {
    await openHtmlFullView('original');
    copies.push(fileURLToPath(vi.mocked(shell.openExternal).mock.lastCall![0]));
  }
  for (const file of copies) {
    const marker = path.join(path.dirname(file), '.owner.json');
    const value = JSON.parse(await fs.readFile(marker, 'utf8'));
    value.createdAt = 0;
    await fs.writeFile(marker, JSON.stringify(value));
  }
  await fs.writeFile(copies[1], 'user edit');
  await fs.writeFile(path.join(path.dirname(copies[2]), 'extra'), 'keep');
  if (process.platform !== 'win32') {
    await fs.unlink(copies[3]);
    await fs.symlink(copies[1], copies[3]);
  } else await fs.writeFile(copies[3], 'user edit');
  await fs.writeFile(path.join(folder(), 'unknown.html'), 'keep');
  await sweepHtmlFullViews(Date.now());
  await expect(fs.stat(copies[0])).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await fs.readFile(copies[1], 'utf8')).toBe('user edit');
  if (process.platform !== 'win32') expect((await fs.lstat(copies[3])).isSymbolicLink()).toBe(true);
  expect(await fs.readFile(path.join(folder(), 'unknown.html'), 'utf8')).toBe('keep');
  expect(await fs.readFile(copies[2], 'utf8')).toBe('original');
});
