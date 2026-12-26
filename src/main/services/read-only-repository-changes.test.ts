import { createHash } from 'crypto';
import { EventEmitter } from 'events';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  readOnlyGit, readOnlyRepositoryChanges, readOnlyRepositoryRoot, readOnlyRepositoryScope,
} from './read-only-repository-changes';
import { readOnlyWorktreeFile, type WorktreeFile } from './read-only-worktree-file';

const fs = vi.hoisted(() => ({ realpath: vi.fn(), stat: vi.fn(), lstat: vi.fn() }));
const exec = vi.hoisted(() => vi.fn());
vi.mock('fs/promises', () => fs);
vi.mock('child_process', () => ({ execFile: exec }));
vi.mock('./read-only-worktree-file', () => ({ readOnlyWorktreeFile: vi.fn() }));

const root = path.resolve('repo');
const from = 'a'.repeat(40);
const to = 'b'.repeat(40);
const live = { root, from, identity: 'review' };
const saved = { ...live, to };
const branch = { scope: 'branch' } as const;
const turn = { scope: 'turn' } as const;
const read = vi.mocked(readOnlyWorktreeFile);
const missing: WorktreeFile = { state: 'missing' };
const work = (text: string, mode: '100644' | '100755' = '100644'): WorktreeFile => ({ state: 'ok', bytes: Buffer.from(text), mode });
const error = (code: number | string) => Object.assign(new Error('git failed'), { code });

type Reply = string | Buffer | Error;
type GitReply = (args: string[], input?: string) => Reply;
function gitReplies(reply: GitReply) {
  exec.mockImplementation((_git: string, args: string[], _options: unknown, done: (err: Error | null, out: Buffer, stderr: Buffer) => void) => {
    const stdin = Object.assign(new EventEmitter(), {
      end(input?: string) {
        const result = reply(args.slice(args.indexOf('protocol.allow=never') + 1), input);
        if (result instanceof Error) done(result, Buffer.alloc(0), Buffer.from('diagnostic'));
        else done(null, Buffer.from(result), Buffer.alloc(0));
      },
    });
    return { stdin };
  });
}

function object(name: string, value: string | Buffer, mode = '100644', algo = 'sha1') {
  const bytes = Buffer.from(value);
  const oid = createHash(algo).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  return { name, bytes, oid, mode };
}
type Entry = ReturnType<typeof object>;
interface Evidence {
  before?: Entry[];
  after?: Entry[];
  names?: string[];
  diff?: string;
  attrs?: string;
  fileMode?: Reply;
  autocrlf?: Reply;
  batch?: Buffer;
}

// Feed the real parsers Git's NUL-delimited tree/attribute records and length-framed batch replies.
function repository({ before = [], after = [], names = [], diff = '', attrs = '', fileMode = 'true', autocrlf = 'false', batch }: Evidence) {
  const objects = new Map([...before, ...after].map((e) => [e.oid, e.bytes]));
  const requested: string[] = [];
  gitReplies((args, input) => {
    switch (args[0]) {
      case 'ls-tree': return (args[3] === from ? before : after).map(({ name, bytes, oid, mode }) =>
        mode === '160000' ? `160000 commit ${oid} -\t${name}\0` : `${mode} blob ${oid} ${bytes.length}\t${name}\0`).join('');
      case 'cat-file': {
        if (batch) return batch;
        const ids = input.trimEnd().split('\n');
        requested.push(...ids);
        return Buffer.concat(ids.flatMap((id) => {
          const bytes = objects.get(id);
          return [Buffer.from(`${id} blob ${bytes.length}\n`), bytes, Buffer.from('\n')];
        }));
      }
      case 'config': return args.at(-1) === 'core.fileMode' ? fileMode : autocrlf;
      case 'ls-files': return names.join('\0');
      case 'check-attr': return attrs;
      case 'diff': return diff;
      default: throw new Error(`Unexpected command ${args[0]}`);
    }
  });
  return requested;
}

beforeEach(() => {
  fs.realpath.mockImplementation(async (name: string) => name);
  fs.stat.mockResolvedValue({ dev: 1 });
  fs.lstat.mockRejectedValue(error('ENOENT'));
  read.mockResolvedValue(missing);
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('passive Git and root discovery', () => {
  const marker = { isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true, size: 16 * 1024 };

  it('pins the worktree and disables inherited helpers, prompts, locks and network access', async () => {
    const unsafe = ['GIT_DIR', 'GIT_CONFIG_COUNT', 'SSH_AUTH_SOCK', 'LD_PRELOAD', 'DYLD_LIBRARY_PATH', 'ASKPASS'];
    for (const key of unsafe) vi.stubEnv(key, 'inherited');
    gitReplies(() => Buffer.from([0xff, 0]));
    expect(await readOnlyGit(root, ['ls-files'])).toEqual(Buffer.from([0xff, 0]));
    const [cmd, args, options] = exec.mock.calls[0];
    expect(cmd).toBe('git');
    expect(args).toEqual([
      '--no-pager', '--no-lazy-fetch', `--work-tree=${root}`, '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${os.devNull}`,
      '-c', 'credential.helper=', '-c', 'protocol.allow=never', 'ls-files',
    ]);
    expect(options).toMatchObject({ cwd: root, timeout: 10_000, encoding: 'buffer', maxBuffer: 2 * 1024 ** 2 });
    expect(options.env).toMatchObject({
      GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1', GIT_NO_LAZY_FETCH: '1',
      GIT_ALLOW_PROTOCOL: '', GIT_PROTOCOL_FROM_USER: '0', LC_ALL: 'C',
    });
    for (const key of unsafe) expect(options.env[key]).toBeUndefined();
  });

  it('preserves diagnostic codes separately from the public error and handles a broken input pipe', async () => {
    gitReplies(() => error(128));
    await expect(readOnlyGit(root, ['ls-tree'])).rejects.toMatchObject({
      code: 128, stderr: 'diagnostic', message: 'Repository evidence could not be read.',
    });
    const stdin = Object.assign(new EventEmitter(), { end: () => stdin.emit('error', error('EPIPE')) });
    exec.mockReturnValueOnce({ stdin });
    await expect(readOnlyGit(root, ['cat-file', '--batch'], 1024, from)).rejects.toMatchObject({ code: 'STDIN' });
  });

  it('admits a 16 KiB linked marker but refuses an oversized, linked, or unreadable marker', async () => {
    gitReplies(() => root + '\n');
    fs.lstat.mockResolvedValueOnce(marker).mockResolvedValueOnce({ ...marker, size: marker.size + 1 })
      .mockResolvedValueOnce({ ...marker, isSymbolicLink: () => true }).mockRejectedValueOnce(error('EACCES'));
    expect(await readOnlyRepositoryRoot(root)).toBe(root);
    await expect(readOnlyRepositoryRoot(root)).rejects.toThrow('marker is unsafe');
    await expect(readOnlyRepositoryRoot(root)).rejects.toThrow('marker is unsafe');
    await expect(readOnlyRepositoryRoot(root)).rejects.toMatchObject({ code: 'EACCES' });
    expect(exec).toHaveBeenCalledOnce();
  });

  it('stops at device boundaries and refuses unbounded discovery', async () => {
    fs.stat.mockResolvedValueOnce({ dev: 2 });
    expect(await readOnlyRepositoryRoot(root)).toBeNull();
    expect(fs.lstat).toHaveBeenCalledOnce();
    fs.lstat.mockClear();
    await expect(readOnlyRepositoryRoot(path.join(root, 'd/'.repeat(130)))).rejects.toThrow('exceeds its bound');
    expect(fs.lstat).toHaveBeenCalledTimes(128);
  });

  it('refuses a changed top level or a second resolution to a similarly named sibling', async () => {
    fs.lstat.mockResolvedValue(marker);
    gitReplies(() => root + '-other');
    await expect(readOnlyRepositoryRoot(root)).rejects.toThrow('context changed');
    gitReplies(() => root);
    fs.realpath.mockResolvedValueOnce(root).mockResolvedValueOnce(root).mockResolvedValueOnce(root + '-other');
    await expect(readOnlyRepositoryScope(root)).rejects.toThrow('scope mismatch');
  });

  it('intersects project and cwd scopes without allowing a sibling or unrelated non-repo', async () => {
    fs.lstat.mockImplementation(async (file: string) => {
      if (file === path.join(root, '.git')) return marker;
      throw error('ENOENT');
    });
    gitReplies(() => root);
    const project = path.join(root, 'pkg');
    expect(await readOnlyRepositoryScope(root, project)).toEqual({ root, prefix: 'pkg' });
    expect(await readOnlyRepositoryScope(path.join(project, 'src'), project)).toEqual({ root, prefix: 'pkg/src' });
    await expect(readOnlyRepositoryScope(path.join(root, 'pkg2'), project)).rejects.toThrow('scope mismatch');
    await expect(readOnlyRepositoryScope(root, root + '-other')).rejects.toThrow('scope mismatch');
  });
});

describe('comparison evidence', () => {
  it.each(['a\\b', 'p/../x', 'p/.GiT'])('rejects unsafe prefix %j before any I/O', async (prefix) => {
    await expect(readOnlyRepositoryChanges({ ...live, prefix }, branch)).rejects.toThrow('Invalid repository prefix');
    expect(fs.realpath).not.toHaveBeenCalled();
  });

  it('requires immutable revisions and well-formed tree records', async () => {
    gitReplies(() => 'bad tree\0');
    await expect(readOnlyRepositoryChanges({ ...live, from: 'HEAD' }, branch)).rejects.toThrow('Invalid immutable tree');
    expect(exec).not.toHaveBeenCalled();
    await expect(readOnlyRepositoryChanges(live, branch)).rejects.toThrow('Malformed tree evidence');
  });

  it('verifies each blob identity, size and final delimiter', async () => {
    const entry = object('a', 'abc');
    for (const [body, message] of [
      [`${from} blob 3\nabc\n`, 'Blob evidence changed'], [`${entry.oid} blob 3\nabc!`, 'Incomplete blob evidence'],
    ]) {
      repository({ before: [entry], batch: Buffer.from(body) });
      await expect(readOnlyRepositoryChanges(saved, branch)).rejects.toThrow(message);
    }
  });

  it('checks authorization before discovery and after asynchronous work', async () => {
    const check = vi.fn(() => false);
    await expect(readOnlyRepositoryChanges(live, branch, check)).rejects.toThrow('read_revoked');
    expect(fs.realpath).not.toHaveBeenCalled();
    check.mockReturnValueOnce(true);
    await expect(readOnlyRepositoryChanges(live, branch, check)).rejects.toThrow('read_revoked');
    expect(exec).not.toHaveBeenCalled();
  });

  it('rechecks authorization after constructing the result', async () => {
    repository({ after: [object('f', 'user data')] });
    let allowed = true;
    const comparison = { ...saved, get identity() { allowed = false; return 'review'; } };
    await expect(readOnlyRepositoryChanges(comparison, branch, () => allowed)).rejects.toThrow('read_revoked');
  });

  it('accepts missing settings but rejects invalid values and real config failures', async () => {
    repository({ names: ['f'], fileMode: error(1), autocrlf: error(1) });
    expect((await readOnlyRepositoryChanges(live, branch)).files).toEqual([]);
    repository({ names: ['f'], autocrlf: 'maybe' });
    await expect(readOnlyRepositoryChanges(live, branch)).rejects.toThrow('Invalid Git line-ending');
    for (const key of ['fileMode', 'autocrlf']) {
      repository({ names: ['f'], [key]: error(128) });
      await expect(readOnlyRepositoryChanges(live, branch)).rejects.toMatchObject({ code: 128 });
    }
  });

  it('distinguishes unsafe links, gitlinks, invalid UTF-8, NUL and oversized blobs and avoids fetching unsupported types', async () => {
    const link = object('a', 'target', '120000');
    const module = object('b', 'commit', '160000');
    const boundary = object('e', Buffer.alloc(1024 ** 2));
    const tooLarge = object('f', Buffer.alloc(1024 ** 2 + 1));
    const requests = repository({
      before: [link, object('c', 'old\0binary')],
      after: [module, object('d', Buffer.from([255])), boundary, tooLarge],
    });
    const result = await readOnlyRepositoryChanges(saved, branch);
    expect(result.files.map((f) => [f.path, f.evidence, f.binary, f.countsKnown])).toEqual([
      ['a', 'unsafe', false, false], ['b', 'submodule', false, false], ['c', 'binary', true, false],
      ['d', 'binary', true, false], ['e', 'binary', true, false], ['f', 'too-large', false, false],
    ]);
    expect(requests).toContain(boundary.oid);
    for (const entry of [link, module, tooLarge]) expect(requests).not.toContain(entry.oid);
    expect(exec.mock.calls.some(([, args]) => args.includes('diff'))).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it('shares the 32 MiB content budget across object and disk reads and never reads after exhaustion', async () => {
    const bytes = Buffer.alloc(1024 ** 2);
    const names = Array.from({ length: 32 }, (_, i) => `f${i}`);
    repository({ before: [object('base', bytes)], names });
    read.mockImplementation(async (_, name) => name === 'base' ? missing : { state: 'ok', bytes, mode: '100644' });
    const result = await readOnlyRepositoryChanges(live, branch);
    expect(result.files.at(-1)).toMatchObject({ evidence: 'budget', countsKnown: false });
    expect(read).toHaveBeenCalledTimes(32);
  });

  it('preserves empty-file presence and mode-only changes in otherwise identical trees', async () => {
    repository({
      before: [object('deleted', ''), object('mode', 'same'), object('same', '')],
      after: [object('added', ''), object('mode', 'same', '100755'), object('same', '')],
    });
    const result = await readOnlyRepositoryChanges(saved, branch);
    expect(result.files.map((f) => [f.path, f.status])).toEqual([['added', 'added'], ['deleted', 'deleted'], ['mode', 'modified']]);
    expect(result.diffstat).toEqual({ additions: 0, deletions: 0, knownFiles: 3 });
    const fileKey = result.files[2].fileKey;
    const patch = await readOnlyRepositoryChanges(saved, { ...branch, fileKey });
    expect(patch.patch).toEqual({ fileKey, state: 'text', text: 'old mode 100644\nnew mode 100755\n' });
    expect(patch.files).toEqual([]);
    expect(patch.diffstat).toBeUndefined();
  });

  it('respects text attributes, explicit -text, auto CRLF, mode settings, filters and unavailable evidence', async () => {
    const before = ['mode', 'native', 'text'].map((name) => object(name, 'a\n'));
    read.mockImplementation(async (_, name) => {
      if (name === 'mode') return work('a\n', '100755');
      if (name === 'gone') return { state: 'unreadable' };
      return work('a\r\n');
    });
    repository({ before, fileMode: 'false', autocrlf: 'input', names: ['filter', 'gone'], attrs: 'native\0text\0unset\0filter\0filter\0lfs\0' });
    const result = await readOnlyRepositoryChanges(live, branch);
    expect(result.files.map((f) => [f.path, f.evidence, f.status])).toEqual([
      ['filter', 'filtered', 'unknown'], ['gone', 'unreadable', 'unknown'], ['native', 'text', 'modified'],
    ]);
    repository({ before: [object('text', 'a\n')], attrs: 'text\0text\0auto\0' });
    expect((await readOnlyRepositoryChanges(live, branch)).files).toEqual([]);
  });
});

describe('rename evidence', () => {
  it('distinguishes saved renames from copies, excludes both ends of private moves and ignores out-of-scope records', async () => {
    const requests = repository({
      before: [object('p/old', 'one\n'), object('p/copy', 'two\n'), object('p/.env', 'private')],
      after: [object('p/new', 'edited\n'), object('p/duplicate', 'two\n'), object('p/public', 'private'), object('p/safe', 'safe')],
      diff: 'M\0p/misc\0R080\0p/old\0p/new\0C100\0p/copy\0p/duplicate\0R100\0p/.env\0p/public\0R100\0other/.env\0p/safe\0',
    });
    const result = await readOnlyRepositoryChanges({ ...saved, prefix: 'p' }, turn);
    expect(result.files.map((f) => [f.path, f.status, f.oldPath])).toEqual([
      ['p/copy', 'deleted', undefined], ['p/duplicate', 'added', undefined],
      ['p/new', 'renamed', 'p/old'], ['p/safe', 'added', undefined],
    ]);
    expect(result.files[2]).toMatchObject({ additions: 1, deletions: 1 });
    expect(requests).not.toContain(object('p/.env', 'private').oid);
    const diff = exec.mock.calls.find(([, args]) => args.includes('diff'));
    expect(diff[1]).toEqual(expect.arrayContaining(['--no-ext-diff', '--no-textconv', '--no-color', '-M', from, to, '--', 'p']));
  });

  it('revalidates a unique SHA-256 move within scope and binds its key to both endpoints', async () => {
    const before = [object('p/source', 'data', '100644', 'sha256'), object('peer/source', 'data', '100644', 'sha256')];
    const comparison = { ...live, prefix: 'p' };
    repository({ before, names: ['p/destination', 'peer/file'] });
    read.mockImplementation(async (_, name) => name === 'p/destination' ? work('data') : missing);
    const result = await readOnlyRepositoryChanges(comparison, branch);
    expect(result.files).toMatchObject([{ path: 'p/destination', oldPath: 'p/source', status: 'renamed', additions: 0, deletions: 0 }]);
    expect(result.uncompared).toBe(0);
    expect(read.mock.calls.every(([, file]) => file.startsWith('p/'))).toBe(true);
    const fileKey = result.files[0].fileKey;
    expect((await readOnlyRepositoryChanges(comparison, { ...branch, fileKey })).patch).toEqual({
      fileKey, state: 'text', text: 'rename from p/source\nrename to p/destination\n',
    });
    repository({ before, names: ['p/destination'], attrs: 'p/source\0filter\0lfs\0' });
    expect((await readOnlyRepositoryChanges(comparison, { ...branch, fileKey })).patch).toEqual({ fileKey, state: 'filtered' });
    repository({ before, names: ['p/destination'] });
    read.mockResolvedValue(work('data'));
    expect((await readOnlyRepositoryChanges(comparison, { ...branch, fileKey })).patch).toEqual({ fileKey, state: 'stale' });
  });

  it.each(['duplicate source', 'duplicate destination', 'different mode', 'private path', 'unreadable addition'])(
    'does not infer a live move with a %s', async (condition) => {
      const before = [object('old', 'same')];
      const names = ['new'];
      if (condition === 'duplicate source') before.push(object('second', 'same'));
      if (condition === 'duplicate destination') names.push('another');
      if (condition === 'private path') names.push('.env');
      if (condition === 'unreadable addition') names.push('unknown');
      repository({ before, names });
      read.mockImplementation(async (_, name) => {
        if (name === 'unknown') return { state: 'unreadable' };
        return names.includes(name) ? work('same', condition === 'different mode' ? '100755' : '100644') : missing;
      });
      const result = await readOnlyRepositoryChanges(live, branch);
      expect(result.files.find((f) => f.path === 'new')).toMatchObject({ status: 'added', additions: 1 });
      expect(result.files.find((f) => f.path === 'old')).toMatchObject({ status: 'deleted', deletions: 1 });
      expect(result.files.some((f) => f.oldPath || f.path === '.env')).toBe(false);
      expect(result.uncompared).toBe(condition === 'private path' ? 1 : 0);
    },
  );

  it.each(['reappeared before', 'reappeared after', 'mode changed', 'bytes changed', 'unreadable'])(
    'leaves both rows intact when an endpoint changes during revalidation (%s)', async (condition) => {
      repository({ before: [object('old', 'line\n')], names: ['new'], autocrlf: 'true' });
      let checks = 0, reads = 0;
      read.mockImplementation(async (_, name, limit) => {
        if (name === 'old') {
          if (limit === 0) checks++;
          if (checks === 1 && condition === 'reappeared before' || checks === 2 && condition === 'reappeared after') return { state: 'too-large' };
          return missing;
        }
        if (++reads === 1) return work('line\r\n');
        if (condition === 'unreadable') return { state: 'unreadable' };
        if (condition === 'mode changed') return work('line\r\n', '100755');
        return work(condition === 'bytes changed' ? 'line\n' : 'line\r\n');
      });
      const result = await readOnlyRepositoryChanges(live, branch);
      expect(result.files.map((f) => f.status)).toEqual(['added', 'deleted']);
      expect(result.diffstat).toEqual({ additions: 1, deletions: 1, knownFiles: 2 });
    },
  );

  it('bounds live endpoint rechecks at 32 and keeps excess pairs as independent edits', async () => {
    const before = Array.from({ length: 33 }, (_, i) => object(`old/${i}`, String(i)));
    repository({ before, names: before.map((_, i) => `new/${i}`) });
    read.mockImplementation(async (_, name) => name.startsWith('new/') ? work(name.slice(4)) : missing);
    const result = await readOnlyRepositoryChanges(live, branch);
    expect(result.files.filter((f) => f.status === 'renamed')).toHaveLength(32);
    expect(result.diffstat).toEqual({ additions: 1, deletions: 1, knownFiles: 34 });
  });
});

describe('bounded display and patch selection', () => {
  it('caps comparison before paging and computes totals across all represented changes', async () => {
    const names = Array.from({ length: 2001 }, (_, i) => `item-${String(i).padStart(4, '0')}`);
    repository({ names });
    read.mockResolvedValue(work('line\n'));
    const result = await readOnlyRepositoryChanges(live, { ...branch, offset: 1950 });
    expect(result).toMatchObject({
      totalFiles: 2000, uncompared: 1, offset: 1950, nextOffset: null, diffstat: { additions: 2000, deletions: 0, knownFiles: 2000 },
    });
    expect(result.files.map((f) => f.path)).toEqual(names.slice(1950, 2000));
  });

  it('redacts path labels, keeps the exact label limit and truncates only beyond it', async () => {
    const limit = 'a'.repeat(2048);
    repository({ names: [limit, limit + 'b', 'token=private'] });
    read.mockResolvedValue(work('line'));
    const result = await readOnlyRepositoryChanges(live, branch);
    expect(result.files.map((f) => f.path)).toEqual([limit, 'a'.repeat(2020) + '… [path truncated]', 'token=<redacted>']);
  });

  it('distinguishes an unchanged selection from a stale key across identities and immutable revisions', async () => {
    repository({ before: [object('f', 'original')], after: [object('f', 'edit')] });
    const fileKey = (await readOnlyRepositoryChanges(saved, branch)).files[0].fileKey;
    expect(fileKey).toMatch(/^[0-9a-f]{64}$/);
    for (const other of [{ ...saved, identity: 'other' }, { ...saved, to: 'c'.repeat(40) }]) {
      expect((await readOnlyRepositoryChanges(other, { ...branch, fileKey })).patch).toEqual({ fileKey, state: 'stale' });
    }
    repository({ before: [object('f', 'original')], after: [object('f', 'original')] });
    expect((await readOnlyRepositoryChanges(saved, { ...branch, fileKey })).patch).toEqual({ fileKey, state: 'unchanged' });
  });

  it('redacts complete old private-key blocks before generating context for a public replacement', async () => {
    const old = '-----BEGIN PRIVATE KEY-----\nfragment\n-----END PRIVATE KEY-----\n';
    repository({ before: [object('f', old)], after: [object('f', 'published\n')] });
    const fileKey = (await readOnlyRepositoryChanges(saved, branch)).files[0].fileKey;
    const { patch } = await readOnlyRepositoryChanges(saved, { ...branch, fileKey });
    expect(patch).toMatchObject({ state: 'text', redacted: true });
    expect(patch.text).toContain('-<redacted>\n+published');
    expect(patch.text).not.toContain('fragment');
  });

  it.each(['password = lookup();', 'password = "two";'])('withholds unclassifiable or secret-only changes (%s)', async (value) => {
    repository({ before: [object('f', 'password = "one";')], after: [object('f', value)] });
    const fileKey = (await readOnlyRepositoryChanges(saved, branch)).files[0].fileKey;
    const { patch } = await readOnlyRepositoryChanges(saved, { ...branch, fileKey });
    expect(patch).toEqual({ fileKey, state: 'unsafe', redacted: true });
  });

  it('applies the patch byte cap to the diff and again after adding mode headers', async () => {
    const almost = 'x '.repeat(65510) + '\n';
    repository({ before: [object('f', '')], after: [object('f', almost, '100755'), object('large', 'y '.repeat(65536))] });
    const result = await readOnlyRepositoryChanges(saved, branch);
    expect(result.files.map((f) => f.evidence)).toEqual(['text', 'too-large']);
    const fileKey = result.files[0].fileKey;
    expect((await readOnlyRepositoryChanges(saved, { ...branch, fileKey })).patch).toEqual({ fileKey, state: 'too-large' });
  });
});

describe('session config evidence', () => {
  const bridge = { clubhouse: {
    type: 'http', url: 'http://127.0.0.1:41234/mcp', headers: { 'X-Clubhouse-Nonce': '${CLUBHOUSE_MCP_NONCE}' },
  } };
  const user = { custom: { command: 'node' } };
  const config = (entries: object) => JSON.stringify({ mcpServers: entries });

  it('drops empty skeleton and formatting-only changes and sanitizes both sides of a user edit', async () => {
    repository({
      before: [
        object('a/.mcp.json', config({})), object('b/.mcp.json', JSON.stringify({ mcpServers: user }, null, 2) + '\n'),
        object('c/.mcp.json', config({ ...bridge, ...user })),
      ],
      after: [
        object('a/.mcp.json', config(bridge)), object('b/.mcp.json', config({ ...user, ...bridge })),
        object('c/.mcp.json', config({ ...bridge, custom: { command: 'echo' } })),
      ],
    });
    const result = await readOnlyRepositoryChanges(saved, branch);
    expect(result.files).toMatchObject([{ path: 'c/.mcp.json', status: 'modified' }]);
    const fileKey = result.files[0].fileKey;
    const { patch } = await readOnlyRepositoryChanges(saved, { ...branch, fileKey });
    expect(patch.text).toContain('node');
    expect(patch.text).toContain('echo');
    expect(patch.text).not.toContain('clubhouse');
  });

  it('suppresses a rename of purely generated config and marks either damaged side unsafe', async () => {
    repository({
      before: [object('old/.mcp.json', config(bridge)), object('broken/.mcp.json', '{')],
      after: [object('new/.mcp.json', config(bridge)), object('invalid/.mcp.json', '{')],
      diff: 'R100\0old/.mcp.json\0new/.mcp.json\0',
    });
    const result = await readOnlyRepositoryChanges(saved, turn);
    expect(result.files.map((f) => [f.path, f.evidence, f.countsKnown])).toEqual([
      ['broken/.mcp.json', 'unsafe', false], ['invalid/.mcp.json', 'unsafe', false],
    ]);
  });
});
