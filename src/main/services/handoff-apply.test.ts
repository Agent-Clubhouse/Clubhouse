import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { HANDOFF_TRANSFER_DEFAULTS, type HandoffManifestFile } from '../../shared/handoff-manifest';
import { applyHandoffSnapshot, handoffApplyPaths, recoverPendingHandoffApply } from './handoff-apply';
import { HandoffSnapshotError, openHandoffRepository, openHandoffSnapshotArtifact, verifyHandoffSnapshot, type HandoffSnapshot } from './handoff-snapshot';
import type { HandoffSecretPolicy } from './handoff-secret-settings';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./handoff-snapshot', async (original) => ({
  ...await original<typeof import('./handoff-snapshot')>(),
  openHandoffRepository: vi.fn(), openHandoffSnapshotArtifact: vi.fn(), verifyHandoffSnapshot: vi.fn(),
}));

const id = '12345678-abcd-4abc-bdef-123456789abc';
const base = 'a'.repeat(40);
const oid = 'b'.repeat(40);
const repo: HandoffSnapshot['manifest']['repo'] = { remote: null, base, branch: 'main' };
const blob = (name: string, size = 4, mode = '100644') => `${mode} blob ${oid} ${size}\t${name}\0`;
let root: string;

beforeEach(async () => {
  root = await fs.promises.realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'apply-unit-')));
});
afterEach(() => {
  vi.restoreAllMocks();
  removeTestTempDirSync(root);
});

// Simulate only Git's directory creation and move. Inspect rollback commands
// without letting a simulated remove erase the evidence of a failed apply.
function fixture() {
  const project = path.join(root, 'project');
  const staging = path.join(root, 'stage');
  fs.mkdirSync(project);
  fs.mkdirSync(staging);
  const paths = handoffApplyPaths(project, id);
  const { pending, worktree, branch } = paths;
  const checkpoint = { projectId: 'project', worktree, branch, stagingId: id };
  const git = {
    tree: Buffer.alloc(0) as Buffer | null,
    link: 'file',
    listing: `worktree ${pending}\0branch refs/heads/${branch}\0\0`,
    added: vi.fn(), moved: vi.fn(), remove: vi.fn(),
  };
  const commands: string[][] = [];
  const current = vi.fn(async () => {});
  const staged = vi.fn(async () => {});
  const read = vi.fn(async (args: string[]) => {
    if (args[0] === 'ls-tree') return git.tree;
    if (args[0] === 'cat-file') return Buffer.from(git.link);
    if (args[0] === 'worktree') return Buffer.from(git.listing);
    const command = args.slice(4);
    commands.push(command);
    if (command[1] === 'add') {
      fs.mkdirSync(pending);
      fs.writeFileSync(path.join(pending, '.git'), 'gitdir: staging');
      git.added();
    } else if (command[1] === 'move') {
      fs.renameSync(pending, worktree);
      git.moved();
    } else if (command[1] === 'remove') git.remove();
    return Buffer.alloc(0);
  });
  const repository = {
    repo, root: project, read, blobBatchReader: vi.fn(), assertCurrent: current,
    streamBlob: vi.fn(async (_oid: string, _size: number, sink: (bytes: Buffer) => Promise<void>) => sink(Buffer.from('base'))),
  };
  vi.mocked(openHandoffRepository).mockImplementation(async (dir) => dir === project
    ? repository : { ...repository, root: dir, assertCurrent: staged });

  const snapshot: HandoffSnapshot = {
    root: staging,
    manifest: {
      v: 1, repo, include: { tracked_changes: true, untracked: true, ignored: [] }, exclude: [],
      files: [], deletions: [], total_bytes: 0, manifest_sha256: 'c'.repeat(64),
    },
  };
  vi.mocked(verifyHandoffSnapshot).mockResolvedValue(snapshot);
  const overlay = (name: string, bytes: Buffer, mode: HandoffManifestFile['mode'] = '100644') => {
    snapshot.manifest.files.push({ path: name, size: bytes.length, mode, sha256: createHash('sha256').update(bytes).digest('hex') });
    snapshot.manifest.total_bytes += bytes.length;
    const reader = {
      size: bytes.length, close: vi.fn(async () => {}),
      read: vi.fn(async (offset: number) => bytes.subarray(offset, offset + 256 * 1024)),
    };
    vi.mocked(openHandoffSnapshotArtifact).mockResolvedValue(reader);
    return reader;
  };
  const options = {
    id, projectRoot: project, projectId: 'project', snapshot, bounds: { ...HANDOFF_TRANSFER_DEFAULTS },
    authorize: vi.fn(async () => {}), checkpoint: vi.fn(async () => {}),
  };
  const relative = (dir: string) => path.relative(project, dir);
  const rollback = (dir: string) => [
    ['worktree', 'remove', '--force', '--', relative(dir)], ['branch', '-D', '--', branch],
  ];
  return { ...paths, project, staging, checkpoint, git, current, staged, commands, read, overlay, options, relative, rollback,
    recover: () => recoverPendingHandoffApply(project, id, checkpoint) };
}

describe('handoff planning', () => {
  it('derives separate pending and published paths only for canonical staging ids', () => {
    const parent = path.join(root, '.clubhouse', 'handoffs');
    expect(handoffApplyPaths(root, id)).toEqual({
      parent, pending: path.join(parent, `pending-${id}`), worktree: path.join(parent, id), branch: 'handoff/12345678-abc',
    });
    for (const bad of [`../${id}`, id.toUpperCase(), id.replace('-4abc', '-0abc')]) {
      expect(() => handoffApplyPaths(root, bad)).toThrow('invalid_staging');
    }
  });

  it.each([
    ['missing output', null, 'git_failed'],
    ['truncated record', Buffer.from(blob('item').slice(0, -1)), 'git_failed'],
    ['invalid encoding', Buffer.from(blob('\xff'), 'latin1'), 'unsafe_entry'],
    ['reserved path', Buffer.from(blob('.git/config')), 'unsafe_entry'],
    ['conflicting parents', Buffer.from(blob('Lib/x') + blob('lib/y')), 'unsafe_entry'],
    ['file as a directory', Buffer.from(blob('lib') + blob('lib/y')), 'unsafe_entry'],
    ['normalized twins', Buffer.from(blob('é') + blob('e\u0301')), 'unsafe_entry'],
    ['empty link', Buffer.from(blob('link', 0, '120000')), 'unsafe_entry'],
    ['long link', Buffer.from(blob('link', 4097, '120000')), 'unsafe_entry'],
  ] as const)('rejects %s before checkpointing', async (_case, tree, code) => {
    const { options, git, read } = fixture();
    git.tree = tree;
    await expect(applyHandoffSnapshot(options)).rejects.toMatchObject({ code });
    expect(options.checkpoint).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('checks links from the base and overlay as a single graph and closes the reader', async () => {
    const { git, overlay, options } = fixture();
    git.tree = Buffer.from(blob('dir/up', 2, '120000'));
    git.link = '..';
    const reader = overlay('escape', Buffer.from('dir/up/../outside'), '120000');
    await expect(applyHandoffSnapshot(options)).rejects.toMatchObject({ code: 'unsafe_entry' });
    expect(reader.close).toHaveBeenCalledOnce();
    expect(options.checkpoint).not.toHaveBeenCalled();
  });

  it('reports the largest remaining files after deletions and replacements', async () => {
    const { git, options, overlay } = fixture();
    const sensitiveName = `ghp_${'x'.repeat(36)}`;
    git.tree = Buffer.from(blob('old', 7) + blob('a', 1) + blob(sensitiveName, 3));
    options.snapshot.manifest.deletions.push('old');
    overlay('a', Buffer.from('updated'));
    const bounds = { totalBytes: 9, perFileBytes: 8, maxFiles: 2 };
    await expect(applyHandoffSnapshot({ ...options, bounds })).rejects.toMatchObject({
      code: 'bounds_exceeded', boundsReport: { bounds, totalBytes: 10, fileCount: 2, largestFiles: [{ path: 'a', size: 7 }, { path: '[redacted]', size: 3 }] },
    });
    expect(options.checkpoint).not.toHaveBeenCalled();
  });
});

describe('handoff publication', () => {
  it('checkpoints before allocating and publishes the revalidated tree at the exact transfer limits', async () => {
    const f = fixture();
    const { options, git, pending, worktree, branch, relative } = f;
    const bytes = Buffer.alloc(256 * 1024 + 1, 65);
    git.tree = Buffer.from(blob('dir/file') + blob('old', bytes.length));
    options.snapshot.manifest.deletions.push('old');
    const reader = f.overlay('run', bytes, '100755');
    const bounds = { maxFiles: 2, totalBytes: bytes.length + 4, perFileBytes: bytes.length };
    await expect(applyHandoffSnapshot({ ...options, bounds })).resolves.toEqual({ worktree, branch, commit: base });
    expect(openHandoffRepository).toHaveBeenCalledWith(f.project, { mutableWorktree: true });
    expect(options.checkpoint).toHaveBeenCalledWith(f.checkpoint);
    expect(options.checkpoint).toHaveBeenCalledBefore(git.added);
    expect(f.current).toHaveBeenCalledBefore(git.added);
    expect(f.current).toHaveBeenCalledTimes(2);
    expect(f.current.mock.invocationCallOrder[1]).toBeLessThan(git.moved.mock.invocationCallOrder[0]);
    expect(f.staged).toHaveBeenCalledBefore(git.moved);
    for (const [args] of f.read.mock.calls.slice(1)) {
      expect(args.slice(0, 4)).toEqual([
        '-c', expect.stringContaining(`core.hooksPath=${path.join(f.staging, 'empty-hooks-')}`), '-c', 'core.fsmonitor=false',
      ]);
    }
    expect(f.commands).toEqual([
      ['worktree', 'add', '--no-checkout', '-b', branch, '--', relative(pending), base],
      ['-C', relative(pending), 'read-tree', '--reset', base],
      ['worktree', 'move', '--', relative(pending), relative(worktree)],
    ]);
    expect(openHandoffSnapshotArtifact).toHaveBeenCalledWith(expect.objectContaining({ handoffId: id, side: 'receiver', file: 0, authorize: options.authorize }));
    expect(reader.close).toHaveBeenCalledOnce();
    expect(fs.readFileSync(path.join(worktree, 'dir/file'), 'utf8')).toBe('base');
    const run = path.join(worktree, 'run');
    expect(fs.readFileSync(run).equals(bytes)).toBe(true);
    if (process.platform !== 'win32') expect(fs.statSync(run).mode & 0o777).toBe(0o755);
    expect(fs.existsSync(path.join(worktree, 'old'))).toBe(false);
    expect(fs.readdirSync(f.staging)).toEqual([]);
  });

  it('checks authorization before reading any snapshot bytes', async () => {
    const { options } = fixture();
    options.authorize.mockRejectedValue(new Error('revoked'));
    await expect(applyHandoffSnapshot(options)).rejects.toThrow('revoked');
    expect(verifyHandoffSnapshot).not.toHaveBeenCalled();
  });

  it('requires a real staging parent before allocating a worktree', async () => {
    const { project, options, commands } = fixture();
    fs.writeFileSync(path.join(project, '.clubhouse'), 'not a folder');
    await expect(applyHandoffSnapshot(options)).rejects.toMatchObject({ code: 'unsafe_entry' });
    expect(commands).toEqual([]);
  });

  it.each(['pending', 'worktree'] as const)('preserves an existing %s path', async (which) => {
    const f = fixture();
    fs.mkdirSync(f.parent, { recursive: true });
    fs.writeFileSync(f[which], 'mine');
    await expect(applyHandoffSnapshot(f.options)).rejects.toMatchObject({ code: 'invalid_staging' });
    expect(f.commands).toEqual([]);
    expect(fs.readFileSync(f[which], 'utf8')).toBe('mine');
  });

  it('aborts a policy change after checkpointing without attempting rollback', async () => {
    const { options, commands, staging } = fixture();
    const policy = { assertCurrent: () => {
      if (options.checkpoint.mock.calls.length) throw new Error('policy changed');
    } } as HandoffSecretPolicy;
    await expect(applyHandoffSnapshot({ ...options, secretPolicy: policy })).rejects.toThrow('policy changed');
    expect(commands).toEqual([]);
    expect(fs.readdirSync(staging)).toEqual([]);
  });

  it('rolls back a changed artifact while retaining the original failure', async () => {
    const { options, git, overlay, pending, commands, rollback } = fixture();
    const reader = overlay('file', Buffer.from('good'));
    reader.read.mockResolvedValue(Buffer.from('evil'));
    git.remove.mockImplementation(() => { throw new Error('busy'); });
    await expect(applyHandoffSnapshot(options)).rejects.toMatchObject({ code: 'hash_mismatch', cleanupFailed: true });
    expect(reader.close).toHaveBeenCalledOnce();
    expect(commands.slice(2)).toEqual(rollback(pending).slice(0, 1));
  });

  it('rolls back the final path on revocation after the move', async () => {
    const { options, git, commands, worktree, rollback } = fixture();
    git.moved.mockImplementation(() => options.authorize.mockRejectedValue(new HandoffSnapshotError('source_changed')));
    await expect(applyHandoffSnapshot(options)).rejects.toMatchObject({ code: 'source_changed' });
    expect(commands.slice(-2)).toEqual(rollback(worktree));
  });

  it('does not issue destructive Git commands through a replaced ancestor', async () => {
    const { options, git, parent } = fixture();
    git.added.mockImplementation(() => {
      fs.renameSync(parent, path.join(root, 'original'));
      fs.mkdirSync(parent);
    });
    await expect(applyHandoffSnapshot(options)).rejects.toMatchObject({ code: 'source_changed', cleanupFailed: true });
    expect(git.remove).not.toHaveBeenCalled();
  });

  it('does not overwrite a file planted in a newly allocated worktree', async () => {
    const { options, git, pending } = fixture();
    git.tree = Buffer.from(blob('item'));
    const item = path.join(pending, 'item');
    git.added.mockImplementation(() => fs.writeFileSync(item, 'mine'));
    await expect(applyHandoffSnapshot(options)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(fs.readFileSync(item, 'utf8')).toBe('mine');
  });
});

describe('destination integrity', () => {
  it.each([
    ['missing file', (file: string) => fs.unlinkSync(file), 'hash_mismatch'],
    ['extra file', (_file: string, dir: string) => fs.writeFileSync(path.join(dir, 'extra'), ''), 'unsafe_entry'],
    ['changed bytes', (file: string) => fs.writeFileSync(file, 'else'), 'hash_mismatch'],
    ['extra hard link', (file: string) => fs.linkSync(file, path.join(root, 'copy')), 'hash_mismatch'],
    ['directory at .git', (_file: string, dir: string) => {
      const git = path.join(dir, '.git');
      fs.unlinkSync(git);
      fs.mkdirSync(git);
    }, 'unsafe_entry'],
    ...(process.platform === 'win32' ? [] : [
      ['changed execute bit', (file: string) => fs.chmodSync(file, 0o755), 'hash_mismatch'] as const,
    ]),
  ] as const)('refuses publication on %s', async (_case, change, code) => {
    const { options, git, pending, commands, rollback } = fixture();
    git.tree = Buffer.from(blob('file'));
    const readdir = fs.promises.readdir;
    vi.spyOn(fs.promises, 'readdir').mockImplementationOnce((dir, opts) => {
      change(path.join(pending, 'file'), pending);
      return readdir(dir, opts);
    });
    await expect(applyHandoffSnapshot(options)).rejects.toMatchObject({ code });
    expect(git.moved).not.toHaveBeenCalled();
    expect(commands.slice(-2)).toEqual(rollback(pending));
  });

  it.each(['open', 'close'])('detects a same-content path replacement at verification %s', async (when) => {
    const { git, options, pending } = fixture();
    git.tree = Buffer.from(blob('file'));
    const file = path.join(pending, 'file');
    const replace = () => {
      fs.renameSync(file, path.join(root, 'original'));
      fs.writeFileSync(file, 'base');
    };
    const open = fs.promises.open;
    vi.spyOn(fs.promises, 'open').mockImplementation(async (name, flags, mode) => {
      if (name !== file || typeof flags !== 'number' || (flags & fs.constants.O_WRONLY)) return open(name, flags, mode);
      if (when === 'open') replace();
      const handle = await open(name, flags, mode);
      const close = handle.close.bind(handle);
      if (when === 'close') vi.spyOn(handle, 'close').mockImplementation(async () => {
        await close();
        replace();
      });
      return handle;
    });
    await expect(applyHandoffSnapshot(options)).rejects.toMatchObject({ code: 'source_changed' });
    expect(git.moved).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')('refuses a link whose target changed before verification', async () => {
    const { git, options } = fixture();
    git.tree = Buffer.from(blob('link', 4, '120000'));
    const symlink = fs.promises.symlink;
    vi.spyOn(fs.promises, 'symlink').mockImplementationOnce((_, file) => symlink('another', file));
    await expect(applyHandoffSnapshot(options)).rejects.toMatchObject({ code: 'unsafe_entry' });
    expect(git.moved).not.toHaveBeenCalled();
  });
});

describe('checkpoint recovery', () => {
  it.each(['stagingId', 'branch', 'worktree'] as const)('refuses a mismatched %s before inspecting Git', async (field) => {
    const { checkpoint, recover, read } = fixture();
    checkpoint[field] = path.join(root, randomUUID());
    await expect(recover()).rejects.toMatchObject({ code: 'invalid_staging' });
    expect(read).not.toHaveBeenCalled();
  });

  it('distinguishes absent and already published trees without deleting either', async () => {
    const { pending, worktree, recover, read } = fixture();
    await expect(recover()).resolves.toBe('none');
    fs.mkdirSync(pending, { recursive: true });
    fs.mkdirSync(worktree);
    await expect(recover()).resolves.toBe('published');
    expect(read).not.toHaveBeenCalled();
  });

  it('requires the branch and pending path on the same worktree record', async () => {
    const { pending, worktree, branch, recover, git, commands } = fixture();
    fs.mkdirSync(pending, { recursive: true });
    git.listing = `worktree ${pending}\0branch refs/heads/other\0\0worktree ${worktree}\0branch refs/heads/${branch}\0\0`;
    await expect(recover()).rejects.toMatchObject({ code: 'invalid_staging' });
    expect(commands).toEqual([]);
  });

  it('rechecks the pending directory after Git confirms ownership', async () => {
    const { pending, current, recover, commands } = fixture();
    fs.mkdirSync(pending, { recursive: true });
    current.mockImplementationOnce(async () => {
      fs.renameSync(pending, path.join(root, 'original'));
      fs.writeFileSync(pending, 'replacement');
    });
    await expect(recover()).rejects.toMatchObject({ code: 'unsafe_entry' });
    expect(commands).toEqual([]);
  });

  it('removes the registered pending tree before the branch and cleans up hooks', async () => {
    const { parent, pending, recover, commands, current, git, rollback, read } = fixture();
    fs.mkdirSync(pending, { recursive: true });
    await expect(recover()).resolves.toBe('removed');
    expect(current).toHaveBeenCalledBefore(git.remove);
    expect(commands).toEqual(rollback(pending));
    for (const [args] of read.mock.calls.slice(1)) {
      expect(args.slice(0, 4)).toEqual([
        '-c', expect.stringContaining(`core.hooksPath=${path.join(parent, 'recovery-hooks-')}`), '-c', 'core.fsmonitor=false',
      ]);
    }
    expect(fs.readdirSync(parent)).toEqual([path.basename(pending)]);
  });
});
