import { createHash } from 'crypto';
import { EventEmitter } from 'events';
import * as path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renameWithRetry, syncRecoveryDirectory } from '../util/atomic-file';
import { git, isWhollyAppManagedOnDisk, rereadTree, SessionConfigRefusal, type CheckpointTreeWitness } from './agent-runtime/checkpoints';
import { readOnlyRepositoryRoot } from './read-only-repository-changes';
import {
  listIgnored, patchBase, savePatchRefusal, SavePatchError, sharedGitDir, snapshotWorktree, worktreeHead, worktreeTree, writeProvenPatch,
} from './save-patch-before-delete';

const io = vi.hoisted(() => ({
  realpath: vi.fn(), lstat: vi.fn(), readdir: vi.fn(), open: vi.fn(), rm: vi.fn(),
  createReadStream: vi.fn(), lstatSync: vi.fn(), spawn: vi.fn(),
}));
vi.mock('fs/promises', () => io);
vi.mock('fs', async (original) => ({ ...await original<typeof import('fs')>(), createReadStream: io.createReadStream, lstatSync: io.lstatSync }));
vi.mock('child_process', () => ({ spawn: io.spawn }));
vi.mock('./agent-runtime/checkpoints', async (original) => ({
  ...await original<typeof import('./agent-runtime/checkpoints')>(),
  git: vi.fn(), rereadTree: vi.fn(), isWhollyAppManagedOnDisk: vi.fn(),
  withTempIndex: (work: (env: NodeJS.ProcessEnv) => Promise<string>) => work({ GIT_INDEX_FILE: 'private-index' }),
}));
vi.mock('./read-only-repository-changes', () => ({ readOnlyRepositoryRoot: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./save-worktree-before-delete', () => ({ gitFailureText: String }));
vi.mock('../util/atomic-file', async (original) => ({
  ...await original<typeof import('../util/atomic-file')>(), renameWithRetry: vi.fn(), syncRecoveryDirectory: vi.fn(),
}));

const root = path.resolve('agent');
const base = 'a'.repeat(40);
const tree = 'b'.repeat(40);
const snapshot: CheckpointTreeWitness = { tree, skipped: [], repos: [] };
const missing = Object.assign(new Error('missing'), { code: 'ENOENT' });
const run = vi.mocked(git);

function child(output: Buffer, code = 0) {
  const process = Object.assign(new EventEmitter(), { stdout: new EventEmitter() });
  queueMicrotask(() => {
    process.stdout.emit('data', output);
    process.emit('exit', code);
    process.emit('close', code);
  });
  return process;
}

beforeEach(() => {
  io.realpath.mockImplementation(async (file: string) => file);
  vi.mocked(readOnlyRepositoryRoot).mockResolvedValue(root);
  vi.mocked(rereadTree).mockResolvedValue(snapshot);
  vi.mocked(isWhollyAppManagedOnDisk).mockResolvedValue(false);
  run.mockResolvedValue('');
});

describe('patch ancestry and refusals', () => {
  it('reads the ref and canonical common directory without replacement objects', async () => {
    run.mockResolvedValueOnce(`${base}\nrefs/heads/task\n`).mockResolvedValueOnce('alias\n');
    io.realpath.mockResolvedValueOnce(path.resolve('common'));
    expect(await worktreeHead(root)).toEqual({ commit: base, ref: 'refs/heads/task' });
    expect(await sharedGitDir(root)).toBe(path.resolve('common'));
    expect(io.realpath).toHaveBeenCalledWith('alias');
    expect(run.mock.calls.map(([, , options]) => options.env.GIT_NO_REPLACE_OBJECTS)).toEqual(['1', '1']);
  });

  it('requires a full recorded object name and proof of ancestry even with no branch', async () => {
    await expect(patchBase(root, 'task', 'a'.repeat(41))).rejects.toMatchObject({ code: 'base_unprovable' });
    await expect(patchBase(root, undefined, undefined)).rejects.toMatchObject({ code: 'base_unprovable' });
    expect(run).not.toHaveBeenCalled();
    const recorded = 'c'.repeat(64);
    expect(await patchBase(root, undefined, recorded)).toBe(recorded);
    expect(run).toHaveBeenCalledWith(root, ['merge-base', '--is-ancestor', recorded, 'HEAD'], expect.any(Object));
    run.mockRejectedValueOnce(new Error('unrelated'));
    await expect(patchBase(root, 'task', base)).rejects.toMatchObject({ code: 'base_unprovable' });
  });

  it('prefers main and refuses missing or ambiguous trunk evidence', async () => {
    run.mockResolvedValueOnce(`refs/heads/master ${tree}\nrefs/heads/main ${base}\n`).mockResolvedValueOnce(`${base}\n`);
    expect(await patchBase(root, 'task', undefined)).toBe(base);
    expect(run.mock.calls[1][1]).toEqual(['merge-base', '--all', 'HEAD', base]);
    await expect(patchBase(root, 'task', undefined)).rejects.toMatchObject({ code: 'base_unprovable' });
    run.mockResolvedValueOnce(`refs/heads/master ${tree}`).mockResolvedValueOnce(`${tree}\n${base}`);
    await expect(patchBase(root, 'task', undefined)).rejects.toMatchObject({ code: 'base_unprovable' });
  });

  it('shows explicit refusal guidance without forwarding arbitrary failure text', () => {
    expect(savePatchRefusal(new SavePatchError('proof_failed', 'Try again'))).toEqual({ code: 'proof_failed', message: 'Try again' });
    const unknown = savePatchRefusal(new Error('private detail'));
    expect(unknown.code).toBe('export_or_save_failed');
    expect(unknown.message).not.toContain('private detail');
  });
});

describe('ignored inventory', () => {
  it('limits the preview independently for folders and small notable files and escapes display controls', async () => {
    const folders = Array.from({ length: 11 }, (_, n) => `dir${n}/`);
    const files = Array.from({ length: 19 }, (_, n) => `file${n}`);
    run.mockResolvedValue([...folders, 'café\u202e\n', 'keys/id_worker', 'nested/log', ...files, 'big.key'].join('\0'));
    io.lstat.mockImplementation(async (file: string) => ({ size: file.endsWith('big.key') ? 65537n : 65536n, mtimeNs: 1n }));
    expect((await listIgnored(root)).summary).toEqual({
      files: 23, folders: 11, folderNames: folders.slice(0, 10), moreFolders: 1,
      namedFiles: ['café\\u202e\\n', 'keys/id_worker', ...files.slice(0, 18)], moreNamedFiles: 1, otherFiles: 2,
    });
    expect(io.lstat).toHaveBeenCalledTimes(23);
  });

  it('binds folder names and nanosecond changes to the digest even with identical display counts', async () => {
    run.mockResolvedValue('one/\0file\0');
    io.lstat.mockResolvedValueOnce({ size: 1n, mtimeNs: 1n }).mockResolvedValue({ size: 1n, mtimeNs: 2n });
    const first = await listIgnored(root);
    const changed = await listIgnored(root);
    expect(first.summary).toEqual(changed.summary);
    expect(first.digest).not.toBe(changed.digest);
    run.mockResolvedValue('two/\0file\0');
    expect((await listIgnored(root)).digest).not.toBe(changed.digest);
  });

  it('accepts 100,000 ignored directories and refuses one more before inspecting files', async () => {
    const limit = 'dir/\0'.repeat(100_000);
    run.mockResolvedValueOnce(limit).mockResolvedValueOnce(limit + 'extra\0');
    expect((await listIgnored(root)).summary.folders).toBe(100_000);
    await expect(listIgnored(root)).rejects.toMatchObject({ code: 'ignored_list' });
    expect(io.lstat).not.toHaveBeenCalled();
  });
});

describe('snapshot completeness', () => {
  it('rejects a replaced worktree before taking a snapshot', async () => {
    vi.mocked(readOnlyRepositoryRoot).mockResolvedValue(path.dirname(root));
    await expect(worktreeTree(root)).rejects.toMatchObject({ code: 'worktree_replaced' });
    expect(rereadTree).not.toHaveBeenCalled();
  });

  it('distinguishes damaged session files from a generic checkpoint failure', async () => {
    vi.mocked(rereadTree).mockRejectedValueOnce(new SessionConfigRefusal('.mcp.json', 'private')).mockRejectedValueOnce(new Error('io'));
    await expect(worktreeTree(root)).rejects.toMatchObject({ code: 'would_be_incomplete', reason: expect.stringContaining('“.mcp.json”') });
    await expect(worktreeTree(root)).rejects.toMatchObject({ code: 'git_failed' });
  });

  it.each([
    { skipped: ['too\nbig'], repos: ['other'], reason: /“too\\nbig” is over 10 MB/ },
    { skipped: [], repos: ['nested'], reason: /“nested” is a git repository/ },
  ])('reports the first unrepresentable entry ($reason)', async ({ skipped, repos, reason }) => {
    vi.mocked(rereadTree).mockResolvedValue({ tree, skipped, repos });
    await expect(worktreeTree(root)).rejects.toMatchObject({ code: 'would_be_incomplete', reason: expect.stringMatching(reason) });
  });

  it('refuses a populated gitlink but allows an uninitialized one', async () => {
    io.readdir.mockResolvedValueOnce(['work']).mockResolvedValueOnce([]);
    const gitlink = `160000 commit ${base}\tmodule\0`;
    run.mockResolvedValueOnce(gitlink);
    await expect(snapshotWorktree(root, base)).rejects.toMatchObject({ reason: expect.stringContaining('“module”') });
    run.mockResolvedValueOnce(gitlink);
    expect(await snapshotWorktree(root, base)).toBe(tree);
  });

  it.each(['h', 'S'])('rejects hidden tag %s even if the path is in the snapshot', async (tag) => {
    run.mockResolvedValueOnce(`100644 blob ${base}\tf\0`).mockResolvedValueOnce(`${tag} f\0`);
    io.lstat.mockResolvedValue({ isDirectory: () => false });
    await expect(snapshotWorktree(root, base)).rejects.toMatchObject({ reason: expect.stringContaining('overlook changes') });
  });

  it('allows sparse absence, a replaced folder and wholly managed omissions on both lists', async () => {
    run.mockResolvedValueOnce(`120000 blob ${base}\tlink\0`)
      .mockResolvedValueOnce('S omitted\0H link/child\0H .mcp.json\0').mockResolvedValueOnce('.github/mcp.json\0');
    io.lstat.mockImplementation(async (file: string) => {
      if (file === path.join(root, 'omitted')) throw missing;
      return { isDirectory: () => false };
    });
    vi.mocked(isWhollyAppManagedOnDisk).mockImplementation(async (_, file) => file.endsWith('.json'));
    expect(await snapshotWorktree(root, base)).toBe(tree);
    expect(io.lstat.mock.calls.map(([file]) => file)).not.toContain(path.join(root, 'link', 'child'));
  });

  it.each([
    ['H tracked', '', 'tracked'], ['', 'untracked/', 'untracked'], ['H bad\ufffd', '', 'bad\ufffd'],
  ])('refuses to omit %s%s', async (tracked, others, name) => {
    run.mockResolvedValueOnce('').mockResolvedValueOnce(tracked).mockResolvedValueOnce(others);
    io.lstat.mockResolvedValue({ isDirectory: () => false });
    await expect(snapshotWorktree(root, base)).rejects.toMatchObject({ reason: `The patch would leave out “${name}”.` });
    if (name.includes('\ufffd')) expect(io.lstat).not.toHaveBeenCalled();
  });

  it('does not mistake an unreadable file for a missing one', async () => {
    run.mockResolvedValueOnce('').mockResolvedValueOnce('H denied');
    io.lstat.mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }));
    await expect(snapshotWorktree(root, base)).rejects.toMatchObject({ code: 'EACCES' });
  });
});

describe('filtered file recovery', () => {
  const contents = Buffer.from('full data\n');
  function filtered(oid: string, prior = '', file = 'data') {
    run.mockResolvedValueOnce(`100644 blob ${oid}\t${file}\0`).mockResolvedValueOnce('').mockResolvedValueOnce('')
      .mockResolvedValueOnce('filter.store.process\nrun\0').mockResolvedValueOnce(`${file}\0filter\0store\0`)
      .mockResolvedValueOnce(prior && `100644 blob ${prior}\told\0`);
    io.lstat.mockResolvedValue({ size: contents.length });
    io.createReadStream.mockImplementation(() => [contents]);
  }

  it('only checks regular user files with a configured clean or process command', async () => {
    io.lstat.mockResolvedValue({ size: contents.length });
    io.createReadStream.mockReturnValue([contents]);
    run.mockResolvedValueOnce(`100644 blob ${base}\t.mcp.json\0` + `100755 blob ${tree}\ttool\0`)
      .mockResolvedValueOnce('').mockResolvedValueOnce('').mockResolvedValueOnce('filter.fmt.smudge\nshow\0')
      .mockResolvedValueOnce('tool\0filter\0fmt\0');
    expect(await snapshotWorktree(root, base)).toBe(tree);
    expect(run.mock.calls.at(-1)[2].input).toBe('tool');
    expect(io.createReadStream).not.toHaveBeenCalled();
  });

  it('accepts raw SHA-256 blobs and rejects changed references absent from the base', async () => {
    filtered(createHash('sha256').update('blob 10\0full data\n').digest('hex'));
    expect(await snapshotWorktree(root, base)).toBe(tree);
    filtered(tree);
    io.spawn.mockImplementation(() => child(contents));
    await expect(snapshotWorktree(root, base)).rejects.toMatchObject({ reason: expect.stringContaining('filter changes') });
    expect(io.spawn).not.toHaveBeenCalled();
  });

  it('recognizes an unchanged LFS reference without running a checkout filter', async () => {
    const digest = createHash('sha256').update(contents).digest('hex');
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${digest}\nsize 10\n`;
    const oid = createHash('sha1').update(`blob ${pointer.length}\0${pointer}`).digest('hex');
    filtered(oid, oid);
    io.spawn.mockImplementation(() => child(contents));
    expect(await snapshotWorktree(root, base)).toBe(tree);
    expect(io.spawn).not.toHaveBeenCalled();
  });

  it.each([
    [0, 'different', /filter changes/], [1, 'full data\n', /filter failed/],
  ] as const)('refuses a failed or lossy checkout (%i)', async (code, output, reason) => {
    filtered(base, base);
    io.spawn.mockImplementation(() => child(Buffer.from(output), code));
    await expect(snapshotWorktree(root, base)).rejects.toMatchObject({ reason: expect.stringMatching(reason) });
  });

  it('refuses invalid UTF-8 paths before opening them', async () => {
    filtered(base, base, 'data\ufffd');
    await expect(snapshotWorktree(root, base)).rejects.toMatchObject({ reason: expect.stringContaining("isn't UTF-8") });
    expect(io.createReadStream).not.toHaveBeenCalled();
  });
});

describe('publishing a proven patch', () => {
  const common = path.resolve('metadata');
  const privateDir = path.resolve('worktree-git');
  const scratch = path.resolve('scratch');
  const destination = path.resolve('agent-backups', 'saved.patch');
  const stamp = { dev: 1n, ino: 2n, size: 123n, mtimeNs: 4n };
  const handle = { fd: 7, writeFile: vi.fn(), sync: vi.fn(), close: vi.fn() };
  const save = (file = destination) => writeProvenPatch(root, base, tree, file, [scratch]);

  beforeEach(() => {
    run.mockImplementation(async (_, args) => {
      if (args.includes('--verify')) return base + '\n';
      if (args.includes('--git-common-dir')) return `${common}\n${privateDir}\n`;
      return args[0] === 'write-tree' ? tree + '\n' : '';
    });
    io.lstat.mockResolvedValue({ ...stamp, isFile: () => true });
    io.open.mockResolvedValue(handle);
    io.lstatSync.mockReturnValue(stamp);
    io.spawn.mockImplementation(() => child(Buffer.alloc(0)));
  });

  it.each([root, common, privateDir, scratch])('rejects a destination under %s before staging', async (dir) => {
    await expect(save(path.join(dir, 'save.patch'))).rejects.toMatchObject({ code: 'destination_inside_source' });
    expect(io.open).not.toHaveBeenCalled();
  });

  it('checks the canonical destination parent even through an alias into scratch', async () => {
    io.realpath.mockResolvedValueOnce(scratch);
    await expect(save()).rejects.toMatchObject({ code: 'destination_inside_source' });
    expect(io.open).not.toHaveBeenCalled();
  });

  it('refuses identical trees, relative names and embedded NUL before consulting the filesystem', async () => {
    run.mockResolvedValueOnce(tree + '\n');
    await expect(save()).rejects.toMatchObject({ code: 'no_changes' });
    await expect(save('relative.patch')).rejects.toMatchObject({ code: 'destination_unsupported' });
    await expect(save(destination + '\0')).rejects.toMatchObject({ code: 'destination_unsupported' });
    expect(io.realpath).not.toHaveBeenCalled();
  });

  it('does not replace a symbolic link or other non-file target', async () => {
    io.lstat.mockResolvedValue({ isFile: () => false });
    await expect(save()).rejects.toMatchObject({ code: 'destination_unsupported' });
    expect(io.open).not.toHaveBeenCalled();
  });

  it('flushes and closes the private file before applying it to a temporary index and publishing it', async () => {
    const verify = await save();
    const staged = io.open.mock.calls[0][0];
    expect(path.dirname(staged)).toBe(path.dirname(destination));
    expect(staged).not.toBe(destination);
    expect(io.open).toHaveBeenCalledWith(staged, 'ax+', 0o600);
    expect(handle.writeFile).toHaveBeenCalledWith(expect.stringContaining(`apply to ${base}\n`));
    expect(io.spawn).toHaveBeenCalledWith('git', expect.arrayContaining(['diff-tree', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', base, tree]),
      expect.objectContaining({ cwd: root, stdio: ['ignore', handle.fd, 'ignore'], env: expect.objectContaining({ GIT_NO_REPLACE_OBJECTS: '1' }) }));
    expect(io.spawn).toHaveBeenCalledBefore(handle.sync);
    expect(handle.sync).toHaveBeenCalledBefore(handle.close);
    expect(run.mock.calls.slice(-3).map(([, args]) => args)).toEqual([
      ['read-tree', base], ['apply', '--cached', '--whitespace=nowarn', '--no-ignore-whitespace', staged], ['write-tree'],
    ]);
    for (const [, , options] of run.mock.calls.slice(-3)) {
      expect(options.env).toEqual({ GIT_INDEX_FILE: 'private-index', GIT_NO_REPLACE_OBJECTS: '1' });
    }
    expect(renameWithRetry).toHaveBeenCalledWith(staged, destination);
    expect(handle.close.mock.invocationCallOrder[0]).toBeLessThan(run.mock.invocationCallOrder.at(-3));
    expect(run.mock.invocationCallOrder.at(-1)).toBeLessThan(vi.mocked(renameWithRetry).mock.invocationCallOrder[0]);
    expect(renameWithRetry).toHaveBeenCalledBefore(vi.mocked(syncRecoveryDirectory));
    expect(syncRecoveryDirectory).toHaveBeenCalledWith(path.dirname(destination));
    verify();
    io.lstatSync.mockReturnValue({ ...stamp, ino: 5n });
    expect(verify).toThrow('patch_changed');
  });

  it('refuses a change seen immediately after publication', async () => {
    io.lstatSync.mockReturnValue({ ...stamp, mtimeNs: 9n });
    await expect(save()).rejects.toThrow('patch_changed');
  });

  it.each(['diff', 'proof', 'sync'])('cleans up only the staged file on %s failure', async (step) => {
    if (step === 'diff') io.spawn.mockImplementation(() => child(Buffer.alloc(0), 2));
    if (step === 'proof') run.mockResolvedValue('wrong-tree');
    if (step === 'sync') handle.sync.mockRejectedValueOnce(new Error('disk full'));
    await expect(save()).rejects.toThrow({ diff: 'git_failed', proof: 'proof_failed', sync: 'disk full' }[step]);
    expect(handle.close).toHaveBeenCalledOnce();
    expect(io.rm.mock.calls).toEqual([[io.open.mock.calls[0][0], { force: true }]]);
    expect(renameWithRetry).not.toHaveBeenCalled();
    expect(syncRecoveryDirectory).not.toHaveBeenCalled();
  });
});
