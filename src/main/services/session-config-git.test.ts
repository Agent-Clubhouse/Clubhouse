import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { MAX_SESSION_CONFIG_BYTES, SessionConfigRefusalError } from './clubhouse-session-config';
import {
  indexMarkOptions, withinPath, isGoneFromWorktree, parseStatusZ, readSessionConfigDiskFile, readSessionConfigIndexEntries,
  readSessionConfigTreeBlob, type SessionConfigGit,
} from './session-config-git';

const oid = 'a'.repeat(40);
const rel = 'dir [1]/.mcp.json';

function mockGit() {
  return {
    text: vi.fn<SessionConfigGit['text']>(),
    hasCommit: vi.fn<SessionConfigGit['hasCommit']>(),
    blob: vi.fn<SessionConfigGit['blob']>(),
  };
}

describe('session config Git records', () => {
  it.each(['R ', 'C ', ' R', ' C'])('consumes the source of %s even when it resembles another status', (xy) => {
    expect(parseStatusZ(xy + ' new name\0?? old\0 M café\0')).toEqual([
      { x: xy[0], y: xy[1], path: 'new name', origPath: '?? old' },
      { x: ' ', y: 'M', path: 'café' },
    ]);
  });

  it('ignores broken records, accepts a one-character path and distinguishes deletion conflicts', () => {
    expect(parseStatusZ('?? \0 M!bad\0?? a\0')).toEqual([{ x: '?', y: '?', path: 'a' }]);
    expect(isGoneFromWorktree(' ', 'D')).toBe(true);
    expect(isGoneFromWorktree('D', ' ')).toBe(false);
    expect(isGoneFromWorktree('D', 'D')).toBe(false);
    expect(isGoneFromWorktree('U', 'D')).toBe(false);
  });

  it('looks up one literal path and reads its object as bytes', async () => {
    const git = mockGit();
    const raw = Buffer.from([0xff, 0]);
    git.text.mockResolvedValue(`100644 blob ${oid}       2\t${rel}\0`);
    git.blob.mockResolvedValue(raw);
    expect(await readSessionConfigTreeBlob(git, 'HEAD^', rel)).toEqual({ mode: '100644', oid, raw });
    expect(git.text).toHaveBeenCalledWith(['ls-tree', '-z', '-l', 'HEAD^', '--', rel]);
    expect(git.blob).toHaveBeenCalledWith(oid);
  });

  it('limits index stages to the exact requested path', async () => {
    const git = mockGit();
    const theirs = 'b'.repeat(64);
    git.text.mockResolvedValue([
      `100755 ${oid} 2\t${rel}`, `100644 ${oid} 0\t${rel}.bak`, 'invalid', `100644 ${theirs} 3\t${rel}`, '',
    ].join('\0'));
    expect(await readSessionConfigIndexEntries(git, rel)).toEqual([
      { mode: '100755', oid, stage: '2' }, { mode: '100644', oid: theirs, stage: '3' },
    ]);
    expect(git.text).toHaveBeenCalledWith(['ls-files', '--stage', '-z', '--', rel]);
  });
});

describe('session config worktree reads', () => {
  let root: string;
  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'config-git-')));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    removeTestTempDirSync(root);
  });

  it('distinguishes missing from a regular file and preserves exact bytes', async () => {
    expect(await readSessionConfigDiskFile(root, rel)).toBeNull();
    fs.mkdirSync(path.join(root, 'dir [1]'));
    const raw = Buffer.from([0, 0xff]);
    fs.writeFileSync(path.join(root, rel), raw);
    expect(await readSessionConfigDiskFile(root, rel)).toEqual({ mode: '100644', raw });
  });

  it('requires a separator at the root boundary, including when one is already present', () => {
    expect(withinPath(root, root)).toBe(true);
    expect(withinPath(root + path.sep, path.join(root, 'child'))).toBe(true);
    expect(withinPath(root, root + '-other')).toBe(false);
  });

  it('rejects a linked ancestor resolving to a sibling with the same prefix', async () => {
    const work = path.join(root, 'work');
    const outside = path.join(root, 'work-other');
    fs.mkdirSync(work);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, '.mcp.json'), 'private');
    fs.symlinkSync(outside, path.join(work, 'dir [1]'), 'junction');
    const read = vi.spyOn(fs.promises, 'readFile');
    await expect(readSessionConfigDiskFile(work, rel)).rejects.toMatchObject({
      reason: 'session_config_outside_worktree', relPath: rel,
    });
    await expect(readSessionConfigDiskFile(work, '../work-other/.mcp.json')).rejects.toMatchObject({
      reason: 'session_config_outside_worktree', relPath: '../work-other/.mcp.json',
    });
    expect(read).not.toHaveBeenCalled();
  });

  it.runIf(process.platform !== 'win32')('refuses even a final symlink pointing inside the worktree', async () => {
    fs.writeFileSync(path.join(root, 'target'), 'private');
    fs.symlinkSync('target', path.join(root, 'link'));
    await expect(readSessionConfigDiskFile(root, 'link')).rejects.toMatchObject({ reason: 'session_config_symlink' });
  });

  it('refuses directories and treats a missing ancestor directory as absence', async () => {
    fs.mkdirSync(path.join(root, 'folder'));
    await expect(readSessionConfigDiskFile(root, 'folder')).rejects.toMatchObject({
      reason: 'session_config_unsupported_type',
    });
    vi.spyOn(fs.promises, 'lstat').mockRejectedValueOnce({ code: 'ENOTDIR' });
    expect(await readSessionConfigDiskFile(root, rel)).toBeNull();
  });

  it('accepts exactly the limit but refuses a larger file before reading it', async () => {
    const file = path.join(root, 'config');
    fs.writeFileSync(file, '');
    fs.truncateSync(file, MAX_SESSION_CONFIG_BYTES);
    if (process.platform !== 'win32') fs.chmodSync(file, 0o610);
    const result = await readSessionConfigDiskFile(root, 'config');
    expect(result?.raw.length).toBe(MAX_SESSION_CONFIG_BYTES);
    if (process.platform !== 'win32') expect(result?.mode).toBe('100755');
    fs.appendFileSync(file, 'x');
    const read = vi.spyOn(fs.promises, 'readFile');
    await expect(readSessionConfigDiskFile(root, 'config')).rejects.toMatchObject({ reason: 'session_config_too_large' });
    expect(read).not.toHaveBeenCalled();
  });

  it.each(['lstat', 'realpath', 'readFile'] as const)('fails closed on %s denial', async (operation) => {
    fs.writeFileSync(path.join(root, 'config'), 'secret');
    vi.spyOn(fs.promises, operation).mockRejectedValueOnce({ code: 'EACCES' });
    await expect(readSessionConfigDiskFile(root, 'config')).rejects.toMatchObject({
      reason: 'session_config_unreadable', relPath: 'config',
    });
  });
});

describe('tree and index safeguards', () => {
  it('restores both index marks independently from the status letter alone', () => {
    expect(indexMarkOptions('s config')).toEqual(['--skip-worktree', '--assume-unchanged']);
    expect(indexMarkOptions('S config')).toEqual(['--skip-worktree']);
    expect(indexMarkOptions('h config')).toEqual(['--assume-unchanged']);
    expect(indexMarkOptions('H settings')).toEqual([]);
  });

  it('accepts executable SHA-256 blobs exactly at the limit', async () => {
    const git = mockGit();
    const long = 'f'.repeat(64);
    git.text.mockResolvedValue(`100755 blob ${long} ${MAX_SESSION_CONFIG_BYTES}\t${rel}\0`);
    const raw = Buffer.alloc(MAX_SESSION_CONFIG_BYTES);
    git.blob.mockResolvedValue(raw);
    const result = await readSessionConfigTreeBlob(git, 'HEAD', rel);
    expect(result?.raw).toBe(raw);
    expect(result?.mode).toBe('100755');
    expect(git.blob).toHaveBeenCalledWith(long);
  });

  it.each([
    [`120000 blob ${oid} 10\t${rel}`, 'session_config_unsupported_mode'],
    [`100644 tree ${oid} 5\t${rel}`, 'session_config_unsupported_mode'],
    [`100644 blob ${oid} 5\t${rel}.bak`, 'session_config_unsupported_mode'],
    ['malformed', 'session_config_unsupported_mode'],
    [`100644 blob ${oid} -\t${rel}`, 'session_config_too_large'],
    [`100644 blob ${oid} ${MAX_SESSION_CONFIG_BYTES + 1}\t${rel}`, 'session_config_too_large'],
  ])('refuses %s before loading data', async (entry, reason) => {
    const git = mockGit();
    git.text.mockResolvedValue(entry + '\0');
    await expect(readSessionConfigTreeBlob(git, 'HEAD', rel)).rejects.toMatchObject({ reason, relPath: rel });
    expect(git.blob).not.toHaveBeenCalled();
  });

  it('treats a missing path or reference as absent without fetching a blob', async () => {
    const git = mockGit();
    git.text.mockResolvedValueOnce('').mockRejectedValueOnce(new Error('missing revision'));
    git.hasCommit.mockResolvedValue(false);
    expect(await readSessionConfigTreeBlob(git, 'HEAD', rel)).toBeNull();
    expect(await readSessionConfigTreeBlob(git, 'HEAD^', rel)).toBeNull();
    expect(git.hasCommit).toHaveBeenCalledExactlyOnceWith('HEAD^');
    expect(git.blob).not.toHaveBeenCalled();
  });

  it.each(['tree', 'blob', 'index'])('replaces private %s errors with a path-scoped refusal', async (source) => {
    const git = mockGit();
    const failure = new Error('private stderr');
    git.hasCommit.mockResolvedValue(true);
    if (source === 'blob') {
      git.text.mockResolvedValue(`100644 blob ${oid} 2\t${rel}\0`);
      git.blob.mockRejectedValue(failure);
    } else {
      git.text.mockRejectedValue(failure);
    }
    const read = source === 'index' ? readSessionConfigIndexEntries(git, rel) : readSessionConfigTreeBlob(git, 'HEAD', rel);
    await expect(read).rejects.toBeInstanceOf(SessionConfigRefusalError);
    await expect(read).rejects.toMatchObject({
      reason: 'session_config_git_read_failed', relPath: rel, message: expect.not.stringContaining('private stderr'),
    });
  });
});
