import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { CLUBHOUSE_LOCAL_PATTERNS as patterns } from './local-excludes';
import { ensureGitignore } from './project-gitignore';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
// Spy on this suite's exports without changing Node's own fs bindings.
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>() }));

const header = '# Clubhouse agent manager';
const block = [header, ...patterns, ''].join('\n');
const limit = 1024 * 1024;
const unsafe = /bounded, singly linked regular file/;
let root: string, file: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ignore-'));
  file = path.join(root, '.gitignore');
});
afterEach(() => {
  vi.restoreAllMocks();
  removeTestTempDirSync(root);
});
const read = () => fs.readFileSync(file, 'utf8');

describe('ensureGitignore', () => {
  it('creates the whole block with a final newline and leaves a complete file untouched', async () => {
    await expect(ensureGitignore(root)).resolves.toBe(true);
    expect(read()).toBe(block);
    const existing = patterns.join('\r\n');
    fs.writeFileSync(file, existing);
    await expect(ensureGitignore(root)).resolves.toBe(false);
    expect(read()).toBe(existing);
  });

  it.each([true, false])('appends only missing lines in order (already has header: %s)', async hasHeader => {
    const existing = [hasHeader ? header : '# local', patterns[0], 'build/'].join('\r\n');
    fs.writeFileSync(file, existing);
    await expect(ensureGitignore(root)).resolves.toBe(true);
    expect(read()).toBe(existing + '\n' + (hasHeader ? '' : header + '\n') + patterns.slice(1).join('\n') + '\n');
  });
});

describe('guarded .gitignore edits', () => {
  const flags = fs.constants;
  const extra = (flags.O_NOFOLLOW ?? 0) | (flags.O_NONBLOCK ?? 0);

  it('checks authority before inspection and exclusive creation, then closes the new file', async () => {
    const guard = vi.fn();
    const inspect = vi.spyOn(fs, 'lstatSync'), open = vi.spyOn(fs, 'openSync'), close = vi.spyOn(fs, 'closeSync');
    await expect(ensureGitignore(root, guard)).resolves.toBe(true);
    expect(guard).toHaveBeenCalledTimes(2);
    expect(guard.mock.invocationCallOrder[0]).toBeLessThan(inspect.mock.invocationCallOrder[0]);
    expect(inspect.mock.invocationCallOrder[0]).toBeLessThan(guard.mock.invocationCallOrder[1]);
    expect(guard.mock.invocationCallOrder[1]).toBeLessThan(open.mock.invocationCallOrder[0]);
    expect(open).toHaveBeenCalledExactlyOnceWith(file, flags.O_WRONLY | flags.O_CREAT | flags.O_EXCL | extra, 0o644);
    expect(close).toHaveBeenCalledExactlyOnceWith(open.mock.results[0].value);
    expect(read()).toBe(block);
  });

  it('preserves a file that appears at the last guard before creation', async () => {
    const guard = vi.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => fs.writeFileSync(file, 'user'));
    await expect(ensureGitignore(root, guard)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(read()).toBe('user');
  });

  it('rechecks after reading and appends through the same open descriptor', async () => {
    const existing = [header, ...patterns.slice(0, -1), ''].join('\n');
    fs.writeFileSync(file, existing);
    const guard = vi.fn();
    const open = vi.spyOn(fs, 'openSync'), readSync = vi.spyOn(fs, 'readSync');
    const write = vi.spyOn(fs, 'writeFileSync'), close = vi.spyOn(fs, 'closeSync');
    await expect(ensureGitignore(root, guard)).resolves.toBe(true);
    expect(open).toHaveBeenCalledExactlyOnceWith(file, flags.O_RDWR | flags.O_APPEND | extra, 0o644);
    expect(guard).toHaveBeenCalledTimes(3);
    expect(readSync.mock.invocationCallOrder.at(-1)).toBeLessThan(guard.mock.invocationCallOrder[2]);
    expect(guard.mock.invocationCallOrder[2]).toBeLessThan(write.mock.invocationCallOrder[0]);
    const fd = open.mock.results[0].value;
    const addition = `\n${patterns.at(-1)}\n`;
    expect(write).toHaveBeenCalledExactlyOnceWith(fd, addition, 'utf8');
    expect(close).toHaveBeenCalledExactlyOnceWith(fd);
    expect(read()).toBe(existing + addition);
  });

  it('closes without writing when the post-read check revokes permission', async () => {
    fs.writeFileSync(file, 'original');
    const close = vi.spyOn(fs, 'closeSync');
    let checks = 0;
    await expect(ensureGitignore(root, () => {
      if (++checks === 3) throw new Error('revoked');
    })).rejects.toThrow('revoked');
    expect(close).toHaveBeenCalledTimes(1);
    expect(read()).toBe('original');
  });

  it('closes the descriptor and propagates a write failure', async () => {
    fs.writeFileSync(file, 'keep');
    const failure = new Error('disk full');
    const open = vi.spyOn(fs, 'openSync'), close = vi.spyOn(fs, 'closeSync');
    vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => { throw failure; });
    await expect(ensureGitignore(root, vi.fn())).rejects.toBe(failure);
    expect(close).toHaveBeenCalledExactlyOnceWith(open.mock.results[0].value);
    expect(read()).toBe('keep');
  });

  it.each(['directory', 'symlink', 'hardlink', 'oversize'])('refuses a %s before opening it', async kind => {
    const other = path.join(root, 'other');
    if (kind === 'directory') {
      fs.mkdirSync(file);
      // Some platforms also reject directories by link count. Isolate the type check.
      const entry = fs.lstatSync(file, { bigint: true });
      entry.nlink = 1n;
      vi.spyOn(fs, 'lstatSync').mockReturnValueOnce(entry);
    }
    if (kind === 'symlink') {
      fs.mkdirSync(other);
      fs.symlinkSync(other, file, process.platform === 'win32' ? 'junction' : 'dir');
    }
    if (kind === 'hardlink') {
      fs.writeFileSync(other, 'shared');
      fs.linkSync(other, file);
    }
    if (kind === 'oversize') fs.writeFileSync(file, Buffer.alloc(limit + 1));
    const open = vi.spyOn(fs, 'openSync');
    await expect(ensureGitignore(root, vi.fn())).rejects.toThrow(unsafe);
    expect(open).not.toHaveBeenCalled();
    if (kind === 'hardlink') expect(fs.readFileSync(other, 'utf8')).toBe('shared');
  });

  it('accepts a complete 1 MiB file without writing, and closes it', async () => {
    fs.writeFileSync(file, block.padEnd(limit, '#'));
    const write = vi.spyOn(fs, 'writeFileSync'), close = vi.spyOn(fs, 'closeSync');
    await expect(ensureGitignore(root, vi.fn())).resolves.toBe(false);
    expect(write).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each([0, 1])('checks the combined byte count at 1 MiB plus %i bytes', async overflow => {
    const addition = '\n' + block;
    const original = 'x'.repeat(limit - Buffer.byteLength(addition) + overflow);
    fs.writeFileSync(file, original);
    const edit = ensureGitignore(root, vi.fn());
    if (overflow) await expect(edit).rejects.toThrow(unsafe);
    else await expect(edit).resolves.toBe(true);
    expect(read()).toBe(overflow ? original : original + addition);
  });

  it('rejects a short read even if both stats have the same size', async () => {
    fs.writeFileSync(file, 'contents');
    vi.spyOn(fs, 'readSync').mockReturnValueOnce(0);
    await expect(ensureGitignore(root, vi.fn())).rejects.toThrow(unsafe);
    expect(read()).toBe('contents');
  });

  // Change one observation at a time. Native timestamp precision and rename
  // semantics vary, and a real replacement would change several fields at once.
  it.each([
    ['before', 'ino'], ['current', 'ino'], ['current', 'isSymbolicLink'],
    ['opened', 'isFile'], ['opened', 'nlink'], ['opened', 'size'],
    ['latest', 'isFile'], ['latest', 'nlink'], ['latest', 'ino'],
    ['held', 'ino'], ['held', 'size'], ['held', 'mtimeNs'], ['held', 'ctimeNs'],
  ] as const)('preserves the file on %s %s drift', async (stage, key) => {
    fs.writeFileSync(file, 'keep');
    const stat = () => fs.statSync(file, { bigint: true });
    const before = stat(), opened = stat(), current = stat(), latest = stat(), held = stat();
    const changed = { before, opened, current, latest, held }[stage];
    if (key === 'isFile') changed.isFile = () => false;
    else if (key === 'isSymbolicLink') changed.isSymbolicLink = () => true;
    else if (stage === 'opened' && key === 'size') changed.size = BigInt(limit + 1);
    else changed[key] += 1n;
    // The path and fd now agree with each other but differ from the opened file.
    if (stage === 'held' && key === 'ino') latest.ino = held.ino;
    vi.spyOn(fs, 'lstatSync').mockReturnValueOnce(before).mockReturnValueOnce(current).mockReturnValueOnce(latest);
    vi.spyOn(fs, 'fstatSync').mockReturnValueOnce(opened).mockReturnValueOnce(held);
    const close = vi.spyOn(fs, 'closeSync'), readSync = vi.spyOn(fs, 'readSync');
    await expect(ensureGitignore(root, vi.fn())).rejects.toThrow(unsafe);
    if (stage === 'before' || stage === 'opened' || stage === 'current') expect(readSync).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
    expect(read()).toBe('keep');
  });
});
