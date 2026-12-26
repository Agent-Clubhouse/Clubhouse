import * as path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  countUntrackedLines, getBranchChanges, getBranchFilePatch, getBranchLog, getDiffNumstat, parseNumstatZ, resolveMergeBase,
} from './git-branch-changes';
import { branchInFlight, gitExec, tryGitExec } from './git-exec';
import {
  classifyStatusSessionConfigRow, isBehindFolderLink, readSessionConfigSide, readSessionConfigTreeSide, readSessionConfigWorkingBlob,
} from './git-session-config';

const disk = vi.hoisted(() => ({ lstat: vi.fn(), realpath: vi.fn(), readlink: vi.fn(), readFile: vi.fn() }));
vi.mock('fs', async (original) => ({ ...await original<typeof import('fs')>(), promises: disk }));
vi.mock('./git-exec', () => ({ gitExec: vi.fn(), tryGitExec: vi.fn(), branchInFlight: new Map(), NUMSTAT_MAX_BUFFER: 16 * 1024 * 1024 }));
vi.mock('./git-status', () => ({ parseLogLines: vi.fn() }));
vi.mock('./git-session-config', async (original) => ({
  ...await original<typeof import('./git-session-config')>(),
  readSessionConfigSide: vi.fn(), readSessionConfigTreeSide: vi.fn(), readSessionConfigWorkingBlob: vi.fn(),
  isBehindFolderLink: vi.fn(), classifyStatusSessionConfigRow: vi.fn(),
}));

const root = path.resolve('repo');
const exec = vi.mocked(gitExec);
const probe = vi.mocked(tryGitExec);
const managed = { clubhouse: {
  type: 'http', url: 'http://127.0.0.1:41234/mcp', headers: { 'X-Clubhouse-Nonce': '${CLUBHOUSE_MCP_NONCE}' },
} };
const generated = JSON.stringify({ mcpServers: managed });
const mixed = JSON.stringify({ mcpServers: { ...managed, user: { command: 'echo' } } });
const file = (size = 1, mtimeMs = 0) => ({ isFile: () => true, isSymbolicLink: () => false, size, mtimeMs });

function inventory(numstat: string, others = '', status = '', names = '') {
  exec.mockImplementation(async (args) => {
    switch (args[0]) {
      case 'rev-parse': return root + '\n';
      case 'diff': return args.includes('--numstat') ? numstat : names;
      case 'ls-files': return others;
      case 'status': return status;
      default: throw new Error(`Unexpected git ${args[0]}`);
    }
  });
}

beforeEach(() => {
  branchInFlight.clear();
  inventory('');
  probe.mockResolvedValue(null);
  disk.realpath.mockImplementation(async (name: string) => name);
  disk.lstat.mockResolvedValue(file());
  disk.readFile.mockResolvedValue(Buffer.from('x'));
  vi.mocked(readSessionConfigTreeSide).mockResolvedValue(null);
});

describe('line counts', () => {
  it('keeps embedded tabs and newlines, skips broken records and consumes both rename paths', () => {
    const raw = ['bogus', '3\t12\t', 'old', 'new\tname\n', '-\t1\timage', '0\t2\tfile', '4\t5\t', 'orphan'].join('\0');
    expect(parseNumstatZ(raw)).toEqual([
      { path: 'new\tname\n', added: 3, removed: 12, binary: false },
      { path: 'image', added: 0, removed: 0, binary: true },
      { path: 'file', added: 0, removed: 2, binary: false },
    ]);
  });

  it.each([
    ['', 0, false], ['a\r\nb', 2, false], ['a\n\0', 0, true],
  ] as const)('counts %j without manufacturing a trailing line', (text, added, binary) => {
    expect(countUntrackedLines(Buffer.from(text))).toEqual({ added, binary });
  });

  it('refuses unsafe refs or scope before running Git and stops on an empty root', async () => {
    for (const ref of ['--cached', 'bad\0ref']) expect(await getDiffNumstat(root, ref)).toEqual([]);
    await expect(getDiffNumstat(root, 'HEAD', '../outside')).rejects.toThrow('Invalid path prefix');
    expect(exec).not.toHaveBeenCalled();
    exec.mockResolvedValue(' \n');
    expect(await getDiffNumstat(root)).toEqual([]);
    expect(exec).toHaveBeenCalledOnce();
  });

  it('confines both inventories and disk reads to the literal project including through directory links', async () => {
    const scope = 'pkg[1]';
    inventory('1\t0\tpkg[1]/tracked\0' + '2\t0\tpkg1/other\0', 'pkg[1]/tracked\0pkg1/u\0pkg[1]/link\0pkg[1]/escape\0pkg[1]/ok\0');
    disk.lstat.mockResolvedValueOnce({ ...file(), isSymbolicLink: () => true });
    disk.realpath.mockImplementation(async (name: string) => name.endsWith('escape') ? path.join(root, 'pkg[1]-other', 'f') : name);
    expect(await getDiffNumstat(root, 'base', scope, true)).toEqual([
      { path: 'pkg[1]/tracked', added: 1, removed: 0, binary: false },
      { path: 'pkg[1]/link', added: 0, removed: 0, binary: false },
      { path: 'pkg[1]/escape', added: 0, removed: 0, binary: false },
      { path: 'pkg[1]/ok', added: 1, removed: 0, binary: false },
    ]);
    expect(disk.readFile.mock.calls).toEqual([[path.join(root, scope, 'ok')]]);
    for (const call of exec.mock.calls.slice(1)) {
      expect(call[0].slice(-2)).toEqual(['--', scope]);
      expect(call.slice(5)).toEqual([true, true]);
    }
  });

  it('reads exactly 1 MiB, marks larger files binary and keeps an unreadable row without counts', async () => {
    inventory('', 'boundary\0huge\0gone\0');
    disk.lstat.mockResolvedValueOnce(file(1024 ** 2)).mockResolvedValueOnce(file(1024 ** 2 + 1)).mockRejectedValueOnce(new Error('gone'));
    expect(await getDiffNumstat(root)).toEqual([
      { path: 'boundary', added: 1, removed: 0, binary: false },
      { path: 'huge', added: 0, removed: 0, binary: true },
      { path: 'gone', added: 0, removed: 0, binary: false },
    ]);
    expect(disk.readFile).toHaveBeenCalledOnce();
  });

  it('uses cached counts only while both size and timestamp match', async () => {
    inventory('', 'cached');
    disk.lstat.mockResolvedValueOnce(file(2, 1)).mockResolvedValueOnce(file(2, 1)).mockResolvedValueOnce(file(2, 2)).mockResolvedValueOnce(file(3, 2));
    disk.readFile.mockResolvedValueOnce(Buffer.from('ab')).mockResolvedValueOnce(Buffer.from('\n\n')).mockResolvedValueOnce(Buffer.from('\n\nx'));
    const additions: number[] = [];
    for (let i = 0; i < 4; i++) additions.push((await getDiffNumstat(root))[0].added);
    expect(additions).toEqual([1, 1, 2, 3]);
    expect(disk.readFile).toHaveBeenCalledTimes(3);
  });

  it('caps the inventory at 1,000 and spends the next read budget on uncached files', async () => {
    inventory('', Array.from({ length: 1001 }, (_, i) => `generated/${i}`).join('\0'));
    const first = await getDiffNumstat(root);
    expect(first).toHaveLength(1000);
    expect(first[199].added).toBe(1);
    expect(first[200].added).toBe(0);
    expect(disk.readFile).toHaveBeenCalledTimes(200);
    const next = await getDiffNumstat(root);
    expect(next[399].added).toBe(1);
    expect(next[400].added).toBe(0);
  });

  it('drops generated config and skips linked config contents while counting user changes', async () => {
    inventory('9\t3\t.mcp.json\0', 'a/.mcp.json\0b/.mcp.json\0c/.mcp.json\0');
    vi.mocked(readSessionConfigSide)
      .mockResolvedValueOnce({ link: null, raw: generated })
      .mockResolvedValueOnce({ link: 'elsewhere', raw: null })
      .mockResolvedValueOnce({ link: null, raw: generated })
      .mockResolvedValueOnce({ link: null, raw: '{"user":1}\r\n\n' });
    expect(await getDiffNumstat(root)).toEqual([
      { path: 'a/.mcp.json', added: 0, removed: 0, binary: false },
      { path: 'c/.mcp.json', added: 2, removed: 0, binary: false },
    ]);
    expect(disk.readFile).not.toHaveBeenCalled();
  });

  it('keeps session refusals distinct from unavailable Git statistics', async () => {
    inventory('1\t0\t.mcp.json');
    vi.mocked(readSessionConfigSide).mockResolvedValue({ link: null, raw: '{' });
    await expect(getDiffNumstat(root)).rejects.toMatchObject({ reason: 'invalid_json' });
    exec.mockRejectedValueOnce(new Error('not a repo'));
    expect(await getDiffNumstat(root)).toEqual([]);
  });
});

describe('branch comparison', () => {
  it('validates the base before probing and considers master only when main has no base', async () => {
    await expect(resolveMergeBase(root, 'bad..ref')).rejects.toThrow('Invalid base');
    expect(probe).not.toHaveBeenCalled();
    probe.mockImplementation(async (args) => args.at(-1) === 'refs/heads/master' ? 'local' : null);
    expect(await resolveMergeBase(root)).toEqual({ name: 'master', sha: 'local' });
  });

  it.each([['', 'local'], [null, 'remote']])('chooses the descendant of origin and local using ancestry result %j', async (result, sha) => {
    probe.mockResolvedValueOnce('origin/stable').mockResolvedValueOnce('remote').mockResolvedValueOnce('local').mockResolvedValueOnce(result);
    expect(await resolveMergeBase(root)).toEqual({ name: 'stable', sha });
    expect(probe.mock.calls.map(([args]) => args).slice(1)).toEqual([
      ['merge-base', 'HEAD', 'refs/remotes/origin/stable'], ['merge-base', 'HEAD', 'refs/heads/stable'],
      ['merge-base', '--is-ancestor', 'remote', 'local'],
    ]);
  });

  it('distinguishes a missing repo from a detached checkout with no base', async () => {
    expect(await getBranchChanges(root)).toEqual({ available: false, files: [] });
    probe.mockResolvedValueOnce(root).mockResolvedValueOnce('HEAD').mockResolvedValueOnce('abcdef0');
    expect(await getBranchChanges(root)).toEqual({ available: true, branch: 'abcdef0', noBase: true, files: [] });
  });

  it('shares identical pending reads only and preserves a newer request across invalidation', async () => {
    const original = getBranchChanges(root);
    expect(getBranchChanges(root)).toBe(original);
    const counted = getBranchChanges(root, undefined, true);
    expect(counted).not.toBe(original);
    const fresh = getBranchChanges(root, undefined, false, undefined, true);
    expect(fresh).not.toBe(original);
    branchInFlight.clear();
    let release: (value: string | null) => void;
    probe.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    const newer = getBranchChanges(root);
    await original;
    const joined = getBranchChanges(root);
    release(null);
    await Promise.all([counted, fresh, newer, joined]);
    expect(joined).toBe(newer);
    expect(branchInFlight.size).toBe(0);
  });

  it('joins scoped stats and statuses, ignoring generated and out-of-scope dirty rows', async () => {
    probe.mockResolvedValueOnce(root).mockResolvedValueOnce('task').mockResolvedValueOnce('fork').mockResolvedValueOnce('fork').mockResolvedValueOnce('bad count');
    inventory('0\t2\tp/z\0' + '3\t1\tp/a\0', 'p/u', ' M p/a\0?? p/.mcp.json\0?? peer/f\0', 'D\0p/z\0M\0p/a\0');
    vi.mocked(classifyStatusSessionConfigRow).mockResolvedValue(false);
    expect(await getBranchChanges(root, 'origin/main', true, 'p')).toEqual({
      available: true, branch: 'task', base: 'main', mergeBase: 'fork', ahead: 0, uncommitted: 1,
      files: [
        { path: 'p/a', status: 'modified', additions: 3, deletions: 1, binary: false },
        { path: 'p/u', status: 'added', additions: 1, deletions: 0, binary: false },
        { path: 'p/z', status: 'deleted', additions: 0, deletions: 2, binary: false },
      ],
    });
    expect(probe.mock.calls.at(-1)[0]).toEqual(['rev-list', '--count', 'fork..HEAD', '--', 'p']);
    expect(probe).toHaveBeenCalledTimes(5);
  });

  it('omits commit and dirty counts for lightweight reads', async () => {
    probe.mockResolvedValueOnce(root).mockResolvedValueOnce('task').mockResolvedValueOnce('fork');
    expect(await getBranchChanges(root, 'main')).toEqual({ available: true, branch: 'task', base: 'main', mergeBase: 'fork', files: [] });
    expect(exec.mock.calls.some(([args]) => args[0] === 'status')).toBe(false);
  });

  it.each([[0, 1], [2.8, 2], [999, 500]])('bounds log limit %s and keeps field and record delimiters separate', async (limit, expected) => {
    probe.mockResolvedValueOnce(root).mockResolvedValueOnce('fork');
    exec.mockResolvedValue('abcd\x1fab\x1ffix | test\x1fA B\x1fyesterday\x1e\n');
    expect(await getBranchLog(root, 'main', limit, 'p')).toEqual([
      { hash: 'abcd', shortHash: 'ab', subject: 'fix | test', author: 'A B', date: 'yesterday' },
    ]);
    expect(exec.mock.calls[0][0].slice(1)).toEqual([`-${expected}`, expect.any(String), 'fork..HEAD', '--', 'p']);
  });
});

describe('single file patches', () => {
  beforeEach(() => { probe.mockResolvedValueOnce(root); });

  it('rejects upward traversal before contacting Git', async () => {
    await expect(getBranchFilePatch(root, '..\\outside')).rejects.toThrow('Invalid file path');
    expect(probe).not.toHaveBeenCalled();
  });

  it('requires an exact untracked match and pins the literal diff to the requested revision', async () => {
    exec.mockResolvedValueOnce('p/abc\0').mockResolvedValueOnce('patch');
    const read = vi.fn();
    expect(await getBranchFilePatch(root, './p/[a]bc', undefined, read, { resolvedFrom: 'pinned' })).toEqual({ patch: 'patch' });
    expect(read).not.toHaveBeenCalled();
    expect(exec).toHaveBeenLastCalledWith(
      ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', 'pinned', '--', 'p/[a]bc'],
      root, undefined, 'branch_patch', 1024 ** 2, true,
    );
    expect(probe).toHaveBeenCalledOnce();
  });

  it('falls back to HEAD and translates only output overflow into tooLarge', async () => {
    exec.mockResolvedValueOnce('').mockRejectedValueOnce({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
    expect(await getBranchFilePatch(root, 'f')).toEqual({ tooLarge: true });
    expect(exec.mock.calls[1][0]).toContain('HEAD');
    probe.mockResolvedValueOnce(root);
    exec.mockResolvedValueOnce('').mockRejectedValueOnce(new Error('read failed'));
    await expect(getBranchFilePatch(root, 'f')).rejects.toThrow('read failed');
  });

  it('returns the link itself and never reads through a parent resolving to a sibling', async () => {
    exec.mockResolvedValue('link\0dir/file\0');
    disk.lstat.mockResolvedValueOnce({ ...file(), isSymbolicLink: () => true });
    disk.readlink.mockResolvedValue('../target');
    expect(await getBranchFilePatch(root, 'link')).toEqual({ link: '../target' });
    probe.mockResolvedValueOnce(root);
    disk.realpath.mockResolvedValueOnce(path.join(root + '-other', 'file'));
    expect(await getBranchFilePatch(root, 'dir/file')).toEqual({});
    expect(disk.readFile).not.toHaveBeenCalled();
  });

  it('distinguishes a missing file, a binary at the limit and an oversized file before reading', async () => {
    exec.mockResolvedValue('f');
    disk.lstat.mockRejectedValueOnce(new Error('gone')).mockResolvedValueOnce(file(1024 ** 2)).mockResolvedValueOnce(file(1024 ** 2 + 1));
    disk.readFile.mockResolvedValue(Buffer.from([0]));
    for (const expected of [{}, { binary: true }, { tooLarge: true }]) {
      probe.mockResolvedValue(root);
      expect(await getBranchFilePatch(root, 'f')).toEqual(expected);
    }
    expect(disk.readFile).toHaveBeenCalledOnce();
  });

  it('sanitizes pinned untracked reads without losing user settings or exposing generated-only config', async () => {
    exec.mockResolvedValue('.mcp.json\0');
    const read = vi.fn().mockResolvedValueOnce({ newText: generated }).mockResolvedValueOnce({ newText: mixed });
    expect(await getBranchFilePatch(root, '.mcp.json', undefined, read)).toStrictEqual({});
    probe.mockResolvedValueOnce(root);
    const result = await getBranchFilePatch(root, '.mcp.json', undefined, read);
    expect(JSON.parse(result.newText)).toEqual({ mcpServers: { user: { command: 'echo' } } });
    expect(disk.lstat).not.toHaveBeenCalled();
  });

  it('recognizes config by its resolved name and enforces the separate 2 MiB limit', async () => {
    exec.mockResolvedValue('alias');
    disk.realpath.mockImplementation(async (file: string) => file === root ? root : path.join(root, '.mcp.json'));
    disk.lstat.mockResolvedValueOnce(file(2 * 1024 ** 2)).mockResolvedValueOnce(file(2 * 1024 ** 2 + 1));
    disk.readFile.mockResolvedValue(Buffer.from(generated));
    expect(await getBranchFilePatch(root, 'alias')).toEqual({});
    probe.mockResolvedValueOnce(root);
    await expect(getBranchFilePatch(root, 'alias')).rejects.toMatchObject({ reason: 'session_config_too_large' });
    expect(disk.readFile).toHaveBeenCalledOnce();
  });

  it('never reads tracked config behind a folder link for either stats or patch', async () => {
    inventory('1\t0\tp/.mcp.json');
    vi.mocked(isBehindFolderLink).mockResolvedValue(true);
    expect(await getDiffNumstat(root)).toEqual([]);
    expect(await getBranchFilePatch(root, 'p/.mcp.json')).toEqual({ patch: '' });
    expect(readSessionConfigSide).not.toHaveBeenCalled();
    expect(readSessionConfigWorkingBlob).not.toHaveBeenCalled();
  });

  it('derives tracked config counts and patch from the same sanitized user edit', async () => {
    inventory('200\t100\t.mcp.json');
    vi.mocked(readSessionConfigSide).mockResolvedValue({ link: null, raw: mixed });
    vi.mocked(readSessionConfigWorkingBlob).mockResolvedValue(Buffer.from(mixed));
    const stats = await getDiffNumstat(root);
    const { patch } = await getBranchFilePatch(root, '.mcp.json');
    expect(patch).toContain('diff --git a/.mcp.json b/.mcp.json\n');
    expect(patch).toContain('echo');
    expect(patch).not.toContain('clubhouse');
    const lines = patch.split('\n').filter((line) => line.startsWith('+') && !line.startsWith('+++'));
    expect(stats).toEqual([{ path: '.mcp.json', added: lines.length, removed: 0, binary: false }]);
  });
});
