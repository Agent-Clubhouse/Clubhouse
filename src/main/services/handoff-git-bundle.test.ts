import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { canonicalHandoffManifest, HANDOFF_TRANSFER_DEFAULTS } from '../../shared/handoff-manifest';
import { HANDOFF_SECRET_CONTENT_MAX_BYTES } from '../../shared/handoff-secrets';
import { MAX_SESSION_CONFIG_BYTES } from './clubhouse-session-config';
import { prepareHandoffBundle, scanHandoffGitHistory } from './handoff-git-bundle';
import { HandoffSecretPolicy } from './handoff-secret-settings';
import { openHandoffRepository, type HandoffSnapshot } from './handoff-snapshot';

vi.mock('./handoff-snapshot', async (original) => ({
  ...await original<typeof import('./handoff-snapshot')>(), openHandoffRepository: vi.fn(),
}));
vi.mock('./project-store', () => ({ peekProjects: async () => [{ id: 'project' }] }));
vi.mock('./replica-store', () => ({
  createGuardedDisk: () => ({
    read: () => ({ v: 1, projects: { project: {
      revision: '12345678-abcd-4abc-bdef-123456789abc', notSecretPaths: ['.env'], historyActionIds: [] as string[],
    } } }),
  }),
}));

const base = 'a'.repeat(40);
const oid = 'b'.repeat(40);
const zero = '0'.repeat(40);
const token = `ghp_${'x'.repeat(36)}`;
const header = (mode = '100644', hash = oid) => `:100644 ${mode} ${base} ${hash} ${mode === '000000' ? 'D' : 'M'}`;
const change = (name: string, mode?: string, hash?: string) => `${header(mode, hash)}\0${name}\0`;
const tree = (name: string, size: number) => `100644 blob ${oid} ${size}\t${name}\0`;
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

function repository() {
  const empty = Buffer.alloc(0);
  const output = {
    history: empty as Buffer | null, messages: empty as Buffer | null, sessions: empty as Buffer | null,
    tree: empty as Buffer | null, size: undefined as string | undefined, blob: Buffer.from('{}') as Buffer | null,
    heads: `${base} HEAD\n`, bundle: Buffer.from('bundle'),
  };
  const create = vi.fn((file: string) => fs.writeFileSync(file, output.bundle));
  const read = vi.fn(async (args: string[]) => {
    switch (args[0]) {
      case 'ls-tree': return output.tree;
      case 'log':
        if (args.includes('--format=%H')) return output.sessions;
        if (args.includes('--format=%B')) return output.messages;
        return output.history;
      case 'cat-file':
        if (args[1] === '-s') return Buffer.from(output.size ?? String(output.blob?.length ?? 2));
        return output.blob;
      case 'bundle':
        if (args[1] === 'create') { create(args[2]); return empty; }
        return Buffer.from(output.heads);
      default: throw new Error(`Unexpected Git operation: ${args[0]}`);
    }
  });
  const repo: HandoffSnapshot['manifest']['repo'] = { remote: null, base, branch: 'main' };
  return { repo, read, create, output, assertCurrent: vi.fn(async () => {}), streamBlob: vi.fn() };
}

afterEach(() => vi.restoreAllMocks());

describe('historical paths and content', () => {
  it.each([
    ['missing log', null, 'git_failed'],
    ['invalid UTF-8', Buffer.from([0xff]), 'unsafe_entry'],
    ['missing name', Buffer.from(header()), 'unsupported_repository'],
    ['gitlink', Buffer.from(change('sub', '160000')), 'unsupported_repository'],
    ['zero object', Buffer.from(change('item', '100644', zero)), 'unsupported_repository'],
    ['unsafe name', Buffer.from(change('../item')), 'unsafe_entry'],
    ['deleted secret', Buffer.from(change('.env', '000000', zero)), 'secret_blocked'],
  ] as const)('fails closed on %s', async (_case, history, code) => {
    const git = repository();
    git.output.history = history;
    await expect(scanHandoffGitHistory(git)).rejects.toMatchObject({ code });
    expect(git.assertCurrent).not.toHaveBeenCalled();
  });

  it.each([
    ['message', 'metadata/commit-messages.txt'], ['filename', 'metadata/path.txt'], ['body', 'file'],
  ])('reports a %s finding without returning the matched text', async (where, reportPath) => {
    const git = repository();
    git.output.history = Buffer.from(change(where === 'filename' ? token : 'file'));
    if (where === 'message') git.output.messages = Buffer.from(token);
    if (where === 'body') git.output.blob = Buffer.from(token);
    const failure = await scanHandoffGitHistory(git).catch((error) => error);
    expect(failure).toMatchObject({ code: 'secret_blocked', findings: [{ path: reportPath, rule: 'content.github_token' }] });
    expect(JSON.stringify(failure)).not.toContain(token);
  });

  it('scans every alias even when one blob has multiple historical names', async () => {
    const git = repository();
    git.output.history = Buffer.from(change('.npmrc') + change('notes.txt'));
    git.output.blob = Buffer.from('_authToken=fixture');
    await expect(scanHandoffGitHistory(git)).rejects.toMatchObject({ code: 'secret_blocked', findings: [{ path: '.npmrc' }] });
    expect(git.read).toHaveBeenCalledWith(['log', '-m', '--format=', '--raw', '-z', '--no-renames', '--root', '--no-abbrev', base]);
  });

  it('requires a trusted policy and honors a confirmed exact path exception', async () => {
    const git = repository();
    git.output.history = Buffer.from(change('.env') + change('old', '000000', zero));
    await expect(scanHandoffGitHistory(git, {} as HandoffSecretPolicy)).rejects.toMatchObject({ code: 'secret_blocked' });
    expect(git.read).not.toHaveBeenCalled();
    const policy = await HandoffSecretPolicy.forProject('project');
    await scanHandoffGitHistory(git, policy);
    expect(policy.usedPaths()).toEqual(['.env']);
    expect(git.read.mock.calls.filter(([args]) => args[0] === 'cat-file')).toEqual([
      [['cat-file', '-s', oid]], [['cat-file', 'blob', oid]],
    ]);
    expect(git.assertCurrent).toHaveBeenCalledOnce();
  });

  it.each([
    ['invalid size', '1x', Buffer.from('x'), 'git_failed'],
    ['missing body', '2', null, 'git_failed'],
    ['short read', '3', Buffer.from('ab'), 'git_failed'],
    ['LFS pointer', undefined, Buffer.from('version https://git-lfs.github.com/spec/v1\nmore'), 'unsupported_repository'],
  ] as const)('refuses a blob with %s', async (_case, size, blob, code) => {
    const git = repository();
    Object.assign(git.output, { history: Buffer.from(change('file')), size, blob });
    await expect(scanHandoffGitHistory(git)).rejects.toMatchObject({ code });
  });

  it('scans at the size limit and refuses uninspectable auth config above it', async () => {
    const git = repository();
    git.output.history = Buffer.from(change('.npmrc'));
    git.output.blob = Buffer.from('_authToken=fixture'.padEnd(HANDOFF_SECRET_CONTENT_MAX_BYTES));
    await expect(scanHandoffGitHistory(git)).rejects.toMatchObject({ findings: [{ rule: 'content.auth_config' }] });
    git.output.size = String(HANDOFF_SECRET_CONTENT_MAX_BYTES + 1);
    await expect(scanHandoffGitHistory(git)).rejects.toMatchObject({ findings: [{ rule: 'path.auth_config_uninspectable' }] });
  });
});

describe('bundle preparation', () => {
  let root: string;
  let git: ReturnType<typeof repository>;
  let options: Parameters<typeof prepareHandoffBundle>[0];
  let stage: string;

  beforeEach(async () => {
    root = await fs.promises.realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-unit-')));
    const worktreeRoot = path.join(root, 'repo');
    stage = path.join(root, 'stage');
    fs.mkdirSync(worktreeRoot);
    fs.mkdirSync(stage);
    git = repository();
    vi.mocked(openHandoffRepository).mockResolvedValue({ ...git, root: worktreeRoot });
    const snapshot: HandoffSnapshot = {
      root: stage,
      manifest: {
        v: 1, repo: { ...git.repo }, include: { tracked_changes: true, untracked: true, ignored: [] },
        exclude: [], deletions: [], files: [], total_bytes: 0, manifest_sha256: '0'.repeat(64),
      },
    };
    options = { snapshot, worktreeRoot, handoffId: randomUUID(), bounds: HANDOFF_TRANSFER_DEFAULTS };
  });
  afterEach(() => removeTestTempDirSync(root));

  it.each(['branch', 'commit', 'existing bundle'])('refuses a changed source or invalid manifest (%s) before reading Git', async (reason) => {
    if (reason === 'branch') git.repo.branch = 'other';
    if (reason === 'commit') git.repo.base = options.snapshot.manifest.repo.base = 'HEAD';
    if (reason === 'existing bundle') options.snapshot.manifest.bundle = { size: 1, sha256: digest('x') };
    await expect(prepareHandoffBundle(options)).rejects.toMatchObject({ code: 'source_changed' });
    expect(git.read).not.toHaveBeenCalled();
  });

  it.each([
    ['unavailable', null, 'git_failed'],
    ['truncated', Buffer.from(tree('a', 1).slice(0, -1)), 'git_failed'],
    ['invalid UTF-8', Buffer.from([0xff]), 'unsafe_entry'],
    ['unsafe', Buffer.from(tree('dir/.git', 2)), 'unsupported_repository'],
  ] as const)('rejects an %s expanded tree before bundle creation', async (_case, raw, code) => {
    git.output.tree = raw;
    await expect(prepareHandoffBundle(options)).rejects.toMatchObject({ code });
    expect(git.create).not.toHaveBeenCalled();
  });

  it('bounds the expanded tree after overlays and redacts diagnostic names', async () => {
    git.output.tree = Buffer.from(tree(token, 7) + tree('file', 1) + tree('removed', 8));
    const manifest = options.snapshot.manifest;
    manifest.files = [{ path: 'file', mode: '100644', size: 4, sha256: digest('text') }];
    manifest.total_bytes = 4;
    manifest.deletions = ['removed'];
    options.bounds = { maxFiles: 3, perFileBytes: 8, totalBytes: 10 };
    await expect(prepareHandoffBundle(options)).rejects.toMatchObject({
      code: 'bounds_exceeded', boundsReport: { totalBytes: 11, fileCount: 2, largestFiles: [{ path: '[redacted]', size: 7 }, { path: 'file', size: 4 }] },
    });
    expect(git.create).not.toHaveBeenCalled();
  });

  it.each([
    ['generated', JSON.stringify({ mcpServers: { local: { url: 'http://127.0.0.1:49152/mcp/a', headers: { 'X-Clubhouse-Nonce': 'fixture' } } } }), 'that Clubhouse generated'],
    ['malformed', '{', "that Clubhouse can't check"],
  ])('identifies the first unpushed commit with %s config', async (_case, body, reason) => {
    git.output.sessions = Buffer.from(`${oid}\0${change('pkg/.mcp.json')}${base}\0${change('pkg/.mcp.json', '000000', zero)}`);
    git.output.blob = Buffer.from(body);
    await expect(prepareHandoffBundle(options)).rejects.toMatchObject({
      code: 'unsafe_entry', file: 'pkg/.mcp.json', instruction: expect.stringContaining(reason),
      message: expect.stringContaining(`Commit ${oid.slice(0, 10)},`),
    });
    expect(git.read).toHaveBeenCalledWith(expect.arrayContaining(['--reverse', '--not', '--remotes=origin', ':(glob,icase)**/.mcp.json']));
    expect(git.create).not.toHaveBeenCalled();
  });

  it('checks identical config pairs once at the size limit, skipping links and deletions', async () => {
    git.output.blob = Buffer.from('{}'.padEnd(MAX_SESSION_CONFIG_BYTES));
    const name = '.mcp.json';
    git.output.sessions = Buffer.from(`${base}\0${change(name, '120000')}${change(name, '000000', zero)}${change(name)}${change(name)}`);
    await prepareHandoffBundle(options);
    expect(git.read.mock.calls.filter(([args]) => args[0] === 'cat-file')).toEqual([
      [['cat-file', '-s', oid]], [['cat-file', 'blob', oid]],
    ]);
  });

  it.each([
    ['missing log', null, undefined, Buffer.from('{}'), 'git_failed'],
    ['missing name', Buffer.from(header()), undefined, Buffer.from('{}'), 'unsupported_repository'],
    ['invalid mode', Buffer.from(change('.mcp.json', '160000')), undefined, Buffer.from('{}'), 'unsafe_entry'],
    ['missing blob', Buffer.from(change('.mcp.json')), '2', null, 'git_failed'],
    ['bad size', Buffer.from(change('.mcp.json')), 'NaN', Buffer.from('{}'), 'git_failed'],
    ['oversize', Buffer.from(change('.mcp.json')), String(MAX_SESSION_CONFIG_BYTES + 1), Buffer.from('{}'), 'unsafe_entry'],
  ] as const)('stops on unreadable session history (%s)', async (_case, sessions, size, blob, code) => {
    Object.assign(git.output, { sessions, size, blob });
    await expect(prepareHandoffBundle(options)).rejects.toMatchObject({ code });
    expect(git.create).not.toHaveBeenCalled();
  });

  it.each(['same', 'ancestor', 'descendant', 'file'])('requires an independent staging directory (%s)', async (kind) => {
    if (kind === 'same') options.snapshot.root = options.worktreeRoot;
    if (kind === 'ancestor') options.snapshot.root = root;
    if (kind === 'descendant') {
      options.snapshot.root = path.join(options.worktreeRoot, 'inside');
      fs.mkdirSync(options.snapshot.root);
    }
    if (kind === 'file') {
      options.snapshot.root = path.join(stage, 'file');
      fs.writeFileSync(options.snapshot.root, '');
    }
    await expect(prepareHandoffBundle(options)).rejects.toMatchObject({ code: 'invalid_staging' });
    expect(git.create).not.toHaveBeenCalled();
  });

  it('stops before bundle creation if commit messages cannot be read', async () => {
    git.output.messages = null;
    await expect(prepareHandoffBundle(options)).rejects.toMatchObject({ code: 'git_failed' });
    expect(git.create).not.toHaveBeenCalled();
  });

  it('hashes all chunks and publishes canonical metadata at the exact tree and bundle limits', async () => {
    git.output.bundle = Buffer.alloc(65537, 37);
    git.output.tree = Buffer.from(tree('file', 65537));
    options.bounds = { maxFiles: 1, perFileBytes: 65537, totalBytes: 65537 };
    const policy = await HandoffSecretPolicy.forProject('project');
    const record = vi.spyOn(policy, 'recordUse');
    const result = await prepareHandoffBundle({ ...options, secretPolicy: policy });
    expect(record).toHaveBeenCalledWith(options.handoffId, 'sender');
    expect(git.read).toHaveBeenCalledWith(['bundle', 'create', expect.any(String), 'HEAD']);
    expect(git.assertCurrent).toHaveBeenCalledTimes(2);
    const file = path.join(stage, 'bundle.bin');
    expect(fs.readFileSync(file).equals(git.output.bundle)).toBe(true);
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(result.manifest.bundle).toEqual({ size: 65537, sha256: digest(git.output.bundle) });
    expect(result.manifest.total_bytes).toBe(65537);
    expect(result.manifest.manifest_sha256).toBe(digest(canonicalHandoffManifest(result.manifest)));
    expect(JSON.parse(fs.readFileSync(path.join(stage, 'manifest.json'), 'utf8'))).toEqual(result.manifest);
    expect(fs.readdirSync(stage).sort()).toEqual(['bundle.bin', 'manifest.json']);
  });

  it('refuses a bundle artifact with another hard link', async () => {
    git.create.mockImplementationOnce((file) => {
      fs.writeFileSync(file, git.output.bundle);
      fs.linkSync(file, path.join(root, 'other'));
    });
    await expect(prepareHandoffBundle(options)).rejects.toMatchObject({ code: 'unsafe_entry' });
    expect(fs.readdirSync(stage)).toEqual([]);
  });

  it.each(['before', 'after'])('checks bundle identity %s reading its bytes', async (when) => {
    const open = fs.promises.open;
    const replacement = path.join(root, 'replacement');
    fs.writeFileSync(replacement, git.output.bundle);
    let read: ReturnType<typeof vi.fn>;
    vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (file, flags) => {
      const handle = await open(when === 'before' ? replacement : file, flags);
      read = vi.spyOn(handle, 'read');
      if (when === 'after') {
        // The descriptor is stable but the path now names a different file.
        const lstat = fs.promises.lstat;
        vi.spyOn(fs.promises, 'lstat').mockImplementation((name, opts) => lstat(name === file ? replacement : name, opts));
      }
      return handle;
    });
    await expect(prepareHandoffBundle(options)).rejects.toMatchObject({ code: 'source_changed' });
    expect(read!).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
    expect(fs.readdirSync(stage)).toEqual([]);
  });

  it('refuses a replaced staging directory at the final repository check', async () => {
    git.assertCurrent.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
      const original = path.join(root, 'original');
      fs.renameSync(stage, original);
      fs.cpSync(original, stage, { recursive: true });
    });
    await expect(prepareHandoffBundle(options)).rejects.toMatchObject({ code: 'source_changed' });
    expect(fs.readdirSync(stage)).toEqual([]);
  });

  it('cleans up the temporary artifact if the advertised HEAD changes', async () => {
    git.output.heads = `${oid} HEAD`;
    await expect(prepareHandoffBundle(options)).rejects.toMatchObject({ code: 'source_changed' });
    expect(fs.readdirSync(stage)).toEqual([]);
  });

  it('counts overlays, deletions and the bundle in the transfer limit report', async () => {
    options.snapshot.manifest.deletions = ['old'];
    options.snapshot.manifest.files = [{ path: 'file', mode: '100644', size: 2, sha256: digest('hi') }];
    options.snapshot.manifest.total_bytes = 2;
    options.bounds = { totalBytes: 7, perFileBytes: 6, maxFiles: 3 };
    await expect(prepareHandoffBundle(options)).rejects.toMatchObject({
      code: 'bounds_exceeded', file: 'bundle.bin', boundsReport: { totalBytes: 8, fileCount: 3 },
    });
    expect(fs.readdirSync(stage)).toEqual([]);
  });

  it.each(['history', 'publication'])('stops on policy revocation during %s before recording a use', async (phase) => {
    const policy = await HandoffSecretPolicy.forProject('project');
    const record = vi.spyOn(policy, 'recordUse');
    vi.spyOn(policy, 'assertCurrent').mockImplementation(() => {
      if (phase === 'history' || git.create.mock.calls.length) throw new Error('revoked');
    });
    const result = prepareHandoffBundle({ ...options, secretPolicy: policy });
    if (phase === 'history') {
      await expect(result).rejects.toThrow('revoked');
      expect(git.create).not.toHaveBeenCalled();
    } else {
      await expect(result).rejects.toMatchObject({ code: 'filesystem_failed' });
    }
    expect(record).not.toHaveBeenCalled();
    expect(fs.readdirSync(stage)).toEqual([]);
  });

  it('never removes a pre-existing destination on exclusive publish failure', async () => {
    const file = path.join(stage, 'bundle.bin');
    fs.writeFileSync(file, 'mine');
    await expect(prepareHandoffBundle(options)).rejects.toMatchObject({ code: 'filesystem_failed', file: 'bundle.bin' });
    expect(fs.readFileSync(file, 'utf8')).toBe('mine');
    expect(fs.readdirSync(stage)).toEqual(['bundle.bin']);
  });

  it('rolls back published bytes and temporary metadata on rename failure', async () => {
    fs.mkdirSync(path.join(stage, 'manifest.json'));
    await expect(prepareHandoffBundle(options)).rejects.toMatchObject({ code: 'filesystem_failed', file: 'bundle.bin' });
    expect(fs.readdirSync(stage)).toEqual(['manifest.json']);
  });
});
