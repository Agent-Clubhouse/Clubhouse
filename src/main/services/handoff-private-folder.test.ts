import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { app } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDir } from '../../../test/temp-dir';
import { handoffDataFolder, makePrivateFolder, realFolder } from './handoff-private-folder';

vi.mock('electron', () => ({ app: { getPath: vi.fn() } }));

let root: string;
beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-private-')));
  vi.mocked(app.getPath).mockReturnValue(root);
});
afterEach(async () => { await removeTestTempDir(root); });

function linkDirectory(target: string, link: string, skip: (reason: string) => never) {
  try {
    fs.symlinkSync(target, link, 'dir');
  } catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') {
      skip('Windows requires permission to create directory symlinks');
    }
    throw error;
  }
}

describe('makePrivateFolder', () => {
  it('creates an owner-only directory once', async () => {
    const folder = path.join(root, 'new');
    expect(await makePrivateFolder(folder)).toBe(true);
    const stat = fs.statSync(folder);
    expect(stat.isDirectory()).toBe(true);
    if (process.platform !== 'win32') expect(stat.mode & 0o777).toBe(0o700);
    expect(await makePrivateFolder(folder)).toBe(false);
  });

  it('leaves a same-name file alone', async () => {
    const file = path.join(root, 'existing');
    fs.writeFileSync(file, 'keep');
    expect(await makePrivateFolder(file)).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe('keep');
  });

  it('propagates a missing parent', async () => {
    await expect(makePrivateFolder(path.join(root, 'missing', 'child'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('realFolder', () => {
  it('returns the real directory identity as bigint stats', async () => {
    const stat = await realFolder(root);
    expect(stat?.isDirectory()).toBe(true);
    expect(stat?.ino).toBe(fs.lstatSync(root, { bigint: true }).ino);
    expect(typeof stat?.dev).toBe('bigint');
  });

  it('refuses files and relative directories and propagates missing paths', async () => {
    const file = path.join(root, 'file');
    fs.writeFileSync(file, '');
    expect(await realFolder(file)).toBeNull();
    expect(await realFolder('.')).toBeNull();
    await expect(realFolder(path.join(root, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses both a directory link and a directory beneath that link', async ({ skip }) => {
    const target = path.join(root, 'target');
    const link = path.join(root, 'link');
    fs.mkdirSync(path.join(target, 'child'), { recursive: true });
    linkDirectory(target, link, skip);
    expect(await realFolder(link)).toBeNull();
    expect(await realFolder(path.join(link, 'child'))).toBeNull();
  });
});

describe('handoffDataFolder', () => {
  const refusal = 'Untrusted handoff folder';
  it.each(['prepared', 'received'] as const)('creates and reuses %s under userData', async name => {
    const expected = path.join(root, 'handoff-data', name);
    expect(await handoffDataFolder(name, refusal)).toBe(expected);
    expect(app.getPath).toHaveBeenCalledWith('userData');
    expect(fs.lstatSync(expected).isDirectory()).toBe(true);
    const existing = path.join(expected, 'existing');
    fs.writeFileSync(existing, 'keep');
    expect(await handoffDataFolder(name, refusal)).toBe(expected);
    expect(fs.readFileSync(existing, 'utf8')).toBe('keep');
  });

  it('resolves userData before making or checking descendants', async ({ skip }) => {
    const data = path.join(root, 'data');
    const link = path.join(root, 'alias');
    fs.mkdirSync(data);
    linkDirectory(data, link, skip);
    vi.mocked(app.getPath).mockReturnValue(link);
    expect(await handoffDataFolder('prepared', refusal)).toBe(path.join(data, 'handoff-data', 'prepared'));
  });

  it.each(['container', 'leaf'])('refuses a file at the %s', async level => {
    const container = path.join(root, 'handoff-data');
    if (level === 'leaf') fs.mkdirSync(container);
    const file = level === 'leaf' ? path.join(container, 'prepared') : container;
    fs.writeFileSync(file, 'keep');
    await expect(handoffDataFolder('prepared', refusal)).rejects.toThrow(new Error(refusal));
    expect(fs.readFileSync(file, 'utf8')).toBe('keep');
  });

  it.for(['container', 'leaf'])('refuses a symlink at the %s without creating anything through it', async (level, { skip }) => {
    const target = path.join(root, 'target');
    const container = path.join(root, 'handoff-data');
    fs.mkdirSync(target);
    if (level === 'leaf') fs.mkdirSync(container);
    linkDirectory(target, level === 'leaf' ? path.join(container, 'received') : container, skip);
    await expect(handoffDataFolder('received', refusal)).rejects.toThrow(new Error(refusal));
    expect(fs.readdirSync(target)).toEqual([]);
  });
});
