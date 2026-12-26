import { createHash } from 'crypto';
import { EventEmitter } from 'events';
import { constants } from 'fs';
import * as path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { findHiddenGitEdits } from './git-hidden-edits';

const git = vi.hoisted(() => ({ execFile: vi.fn(), spawn: vi.fn() }));
const disk = vi.hoisted(() => ({ lstat: vi.fn(), readlink: vi.fn(), readdir: vi.fn(), open: vi.fn() }));
vi.mock('child_process', () => git);
vi.mock('fs/promises', () => disk);

const root = path.resolve('worktree');
const oid = 'a'.repeat(40);
function entry(name: string, tag = 'h', mode = '100644', id = oid, stage = 0) {
  return `${tag} ${mode} ${id} ${stage}\t${name}\0`;
}
function blob(bytes: Buffer, algorithm = 'sha1') {
  return createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}
const failure = (code: number | string) => Object.assign(new Error(String(code)), { code });
function index(rows: string, fileMode: string | Error = 'false', head: string | Error = oid, status = '') {
  const outputs = new Map<string, string | Error>([['ls-files', rows], ['config', fileMode], ['rev-parse', head], ['status', status]]);
  git.execFile.mockImplementation((_cmd: string, args: string[], _options: unknown, done: (error: Error | null, out: string) => void) => {
    const reply = outputs.get(args[0]) ?? new Error('Unexpected Git call');
    if (reply instanceof Error) done(reply, '');
    else done(null, reply);
  });
}

function stat(kind: 'file' | 'folder' | 'link' | 'other', mode = 0o644) {
  return { isSymbolicLink: () => kind === 'link', isFile: () => kind === 'file', isDirectory: () => kind === 'folder', mode };
}
function descriptor(bytes: Buffer) {
  const handle = {
    stat: vi.fn().mockResolvedValue({ ...stat('file'), size: bytes.length }),
    read: vi.fn(async (buf: Buffer, start: number, length: number, position: number) => ({
      bytesRead: position >= bytes.length ? 0 : bytes.copy(buf, start, position, position + length),
    })),
    close: vi.fn(),
  };
  disk.open.mockResolvedValue(handle);
  return handle;
}

// Model the child streams separately so the exit event can precede EOF.
function hashProcess(output: string, code = 0) {
  const proc = new EventEmitter();
  const stdout = new EventEmitter();
  const chunks: Buffer[] = [];
  const stdin = Object.assign(new EventEmitter(), {
    destroyed: false,
    write: vi.fn((chunk: Buffer) => { chunks.push(chunk); return true; }),
    end: vi.fn(() => {
      stdout.emit('data', Buffer.from(output.slice(0, 8)));
      stdout.emit('data', Buffer.from(output.slice(8)));
      proc.emit('close', code);
    }),
    destroy: vi.fn(() => { stdin.destroyed = true; stdin.emit('close'); }),
  });
  const child = Object.assign(proc, { stdin, stdout, kill: vi.fn() });
  git.spawn.mockReturnValue(child);
  return { child, chunks };
}

beforeEach(() => {
  disk.lstat.mockResolvedValue(stat('file'));
  disk.open.mockRejectedValue(failure('ENOENT'));
  disk.readdir.mockResolvedValue([]);
});

describe('flagged index evidence', () => {
  it('ignores malformed, unmarked, conflicted and sparse directory entries without probing disk or config', async () => {
    index('malformed\0' + entry('ordinary', 'H') + entry('conflict', 'h', '100644', oid, 2) + entry('folder', 'S', '040000'));
    expect(await findHiddenGitEdits(root)).toEqual([]);
    expect(git.execFile).toHaveBeenCalledOnce();
    expect(git.execFile).toHaveBeenCalledWith('git', ['ls-files', '--stage', '-v', '-z'], expect.objectContaining({ cwd: root }), expect.any(Function));
    expect(disk.lstat).not.toHaveBeenCalled();
  });

  it('keeps both marks and unusual path bytes, but only reports absence as deletion for a bare assume mark', async () => {
    const name = 'two words\t雪\n';
    index(entry('sparse', 'S') + entry('both-missing', 's') + entry(name) + entry('both', 's'));
    disk.lstat.mockRejectedValueOnce(failure('ENOENT')).mockRejectedValueOnce(failure('ENOTDIR'))
      .mockRejectedValueOnce(failure('ENOENT')).mockResolvedValueOnce(stat('folder'));
    expect(await findHiddenGitEdits(root)).toEqual([
      { path: name, status: 'D', hiddenByGit: 'assume-unchanged', marks: ['assume-unchanged'] },
      { path: 'both', status: 'M', hiddenByGit: 'skip-worktree', marks: ['skip-worktree', 'assume-unchanged'] },
    ]);
  });

  it('marks undecodable or unsafe names as modified without attempting any lookup', async () => {
    const names = ['bad\ufffd', 'a/../b', '.git/index', 'a//b', 'a/./b', '/absolute'];
    index(names.map((name) => entry(name, 'S')).join(''));
    expect(await findHiddenGitEdits(root)).toEqual(names.map((name) => ({
      path: name, status: 'M', hiddenByGit: 'skip-worktree', marks: ['skip-worktree'],
    })));
    expect(disk.lstat).not.toHaveBeenCalled();
  });

  it('propagates failures reading the index and non-unset config errors', async () => {
    const error = failure(128);
    git.execFile.mockImplementationOnce((_cmd, _args, _options, done) => done(error, ''));
    await expect(findHiddenGitEdits(root)).rejects.toBe(error);
    index(entry('marked'), error);
    await expect(findHiddenGitEdits(root)).rejects.toBe(error);
    expect(disk.lstat).not.toHaveBeenCalled();
  });
});

describe('type and identity checks', () => {
  it('stops at an ancestor link or non-directory and distinguishes an absent ancestor', async () => {
    index(entry('dir/link/file') + entry('blocked/file') + entry('absent/file'));
    disk.lstat.mockResolvedValueOnce(stat('folder')).mockResolvedValueOnce(stat('link'))
      .mockResolvedValueOnce(stat('file')).mockRejectedValueOnce(failure('ENOTDIR'));
    expect((await findHiddenGitEdits(root)).map(({ status }) => status)).toEqual(['M', 'M', 'D']);
    expect(disk.lstat.mock.calls.map(([name]) => name)).toEqual([
      path.join(root, 'dir'), path.join(root, 'dir', 'link'), path.join(root, 'blocked'), path.join(root, 'absent'),
    ]);
    expect(disk.open).not.toHaveBeenCalled();
  });

  it('compares the raw symlink target as a SHA-256 blob without following it or reading filemode', async () => {
    const target = Buffer.from([0xff, 0x61]);
    index(entry('same', 'h', '120000', blob(target, 'sha256')) + entry('changed', 'S', '120000') + entry('replaced', 'h', '120000'));
    disk.lstat.mockResolvedValueOnce(stat('link')).mockResolvedValueOnce(stat('link'));
    disk.readlink.mockResolvedValue(target);
    expect((await findHiddenGitEdits(root)).map(({ path }) => path)).toEqual(['changed', 'replaced']);
    expect(disk.readlink).toHaveBeenCalledTimes(2);
    expect(disk.readlink).toHaveBeenCalledWith(path.join(root, 'same'), { encoding: 'buffer' });
    expect(git.execFile).toHaveBeenCalledOnce();
    expect(disk.open).not.toHaveBeenCalled();
  });

  it('will not open a regular path replaced by a link, an unknown mode or a gitlink replaced by a file', async () => {
    index(entry('link') + entry('unknown', 'h', '100600') + entry('module', 'h', '160000'));
    disk.lstat.mockResolvedValueOnce(stat('link'));
    expect((await findHiddenGitEdits(root)).map(({ status }) => status)).toEqual(['M', 'M', 'M']);
    expect(disk.open).not.toHaveBeenCalled();
    expect(disk.readdir).not.toHaveBeenCalled();
  });

  it.each([
    ['empty', [], oid, '', false],
    ['clean', ['file'], oid.toUpperCase() + '\n', '', false],
    ['dirty', ['file'], oid, '?? local\n', true],
    ['moved', ['file'], 'b'.repeat(40), '', true],
    ['unreadable', ['file'], failure(128), '', true],
  ] as const)('checks a %s submodule in its own directory', async (_, files, head, status, changed) => {
    index(entry('module', 'h', '160000'), 'false', head, status);
    disk.lstat.mockResolvedValue(stat('folder'));
    disk.readdir.mockResolvedValue(files);
    const edits = await findHiddenGitEdits(root);
    expect(edits.map(({ status }) => status)).toEqual(changed ? ['M'] : []);
    if (!files.length) expect(git.execFile).toHaveBeenCalledOnce();
    for (const [, , options] of git.execFile.mock.calls.slice(1)) expect(options.cwd).toBe(path.join(root, 'module'));
  });

  it.each([
    ['true', '100644', 0o645, true],
    ['true', '100755', 0o644, true],
    ['false', '100755', 0o644, false],
    [failure(1), '100644', 0o755, process.platform !== 'win32'],
  ] as const)('respects core.filemode=%s for %s vs %i', async (config, mode, actual, changed) => {
    const bytes = Buffer.from('same');
    index(entry('file', 'h', mode, blob(bytes)), config);
    disk.lstat.mockResolvedValue(stat('file', actual));
    descriptor(bytes);
    hashProcess('', 1);
    expect((await findHiddenGitEdits(root)).map(({ status }) => status)).toEqual(changed ? ['M'] : []);
    expect(disk.open).toHaveBeenCalledTimes(changed ? 0 : 1);
  });
});

describe('descriptor races and Git normalization', () => {
  it('treats disappearance and link swaps at open as missing or modified according to the mark', async () => {
    index(entry('gone') + entry('sparse', 'S') + entry('swap'));
    disk.open.mockRejectedValueOnce(failure('ENOENT')).mockRejectedValueOnce(failure('ENOTDIR')).mockRejectedValueOnce(failure('ELOOP'));
    expect((await findHiddenGitEdits(root)).map(({ path, status }) => [path, status])).toEqual([['gone', 'D'], ['swap', 'M']]);
    expect(disk.open).toHaveBeenCalledWith(path.join(root, 'swap'), constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  });

  it('propagates permission errors from lookup and open rather than reporting a deletion', async () => {
    index(entry('denied'));
    const denied = failure('EACCES');
    disk.lstat.mockRejectedValueOnce(denied);
    disk.open.mockRejectedValueOnce(denied);
    await expect(findHiddenGitEdits(root)).rejects.toBe(denied);
    await expect(findHiddenGitEdits(root)).rejects.toBe(denied);
  });

  it('rechecks the opened type and closes a descriptor even when the next read fails', async () => {
    const bytes = Buffer.from('data');
    index(entry('swap', 'h', '100644', blob(bytes)));
    const handle = descriptor(bytes);
    handle.stat.mockResolvedValueOnce({ ...stat('other'), size: bytes.length });
    expect(await findHiddenGitEdits(root)).toMatchObject([{ status: 'M' }]);
    expect(handle.read).not.toHaveBeenCalled();
    handle.read.mockRejectedValueOnce(new Error('disk error'));
    await expect(findHiddenGitEdits(root)).rejects.toThrow('disk error');
    expect(handle.close).toHaveBeenCalledTimes(2);
  });

  it('hashes raw bytes in bounded reads and avoids a subprocess for a match', async () => {
    const bytes = Buffer.alloc(65537, 1);
    const handle = descriptor(bytes);
    index(entry('large', 'h', '100644', blob(bytes)));
    hashProcess('', 1);
    expect(await findHiddenGitEdits(root)).toEqual([]);
    expect(handle.read.mock.calls.map(([, , length, position]) => [length, position])).toEqual([[65536, 0], [65536, 65536], [65536, 65537]]);
    expect(git.spawn).not.toHaveBeenCalled();
    expect(handle.close).toHaveBeenCalledOnce();
  });

  it('rewinds the same descriptor, respects backpressure and accepts a normalized match without writing objects', async () => {
    const bytes = Buffer.concat([Buffer.alloc(65536, 97), Buffer.from('\r\n')]);
    const handle = descriptor(bytes);
    const expected = blob(Buffer.concat([bytes.subarray(0, 65536), Buffer.from('\n')]));
    index(entry('-text', 'S', '100644', expected));
    const { child, chunks } = hashProcess(expected.toUpperCase() + '\n');
    let readsBeforeDrain = 0;
    child.stdin.write.mockImplementationOnce((chunk) => {
      chunks.push(chunk);
      setImmediate(() => {
        readsBeforeDrain = handle.read.mock.calls.length;
        child.stdin.emit('drain');
      });
      return false;
    });
    expect(await findHiddenGitEdits(root)).toEqual([]);
    expect(readsBeforeDrain).toBe(4);
    expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
    expect(git.spawn).toHaveBeenCalledWith('git', ['hash-object', '--stdin', '--path=-text'],
      expect.objectContaining({ cwd: root, timeout: 30_000, stdio: ['pipe', 'pipe', 'ignore'] }));
    expect(handle.close).toHaveBeenCalledAfter(child.stdin.end);
  });

  it.each([[oid, 128], ['bad output', 0], ['b'.repeat(40), 0]])('fails closed for hash output %s on close %i', async (output, code) => {
    index(entry('edit'));
    descriptor(Buffer.from('changed'));
    hashProcess(output, code);
    expect(await findHiddenGitEdits(root)).toMatchObject([{ path: 'edit', status: 'M' }]);
  });

  it('stops waiting for filter output on signal exit even if a pipe stays open', async () => {
    index(entry('edit'));
    const handle = descriptor(Buffer.from('changed'));
    const { child } = hashProcess(oid);
    const closePipe = vi.fn(() => child.emit('close', null, 'SIGTERM'));
    child.stdin.end.mockImplementation(() => {
      child.emit('exit', null, 'SIGTERM');
      setImmediate(closePipe);
    });
    expect(await findHiddenGitEdits(root)).toMatchObject([{ status: 'M' }]);
    // Flush the scheduled pipe event even when the read ended early.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(child.stdin.destroy).toHaveBeenCalledBefore(handle.close);
    expect(handle.close).toHaveBeenCalledBefore(closePipe);
  });

  it('kills a waiting child when the second pass cannot read the descriptor', async () => {
    index(entry('edit'));
    const handle = descriptor(Buffer.alloc(0));
    handle.read.mockResolvedValueOnce({ bytesRead: 0 }).mockRejectedValueOnce(new Error('second pass'));
    const { child } = hashProcess(oid);
    expect(await findHiddenGitEdits(root)).toMatchObject([{ status: 'M' }]);
    expect(child.kill).toHaveBeenCalledBefore(handle.close);
  });
});
