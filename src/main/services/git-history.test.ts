import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getCommitFileDiff, getLog, nameStatusRecords, showCommit } from './git-history';
import { NUMSTAT_MAX_BUFFER, run, runResultDetailed } from './git-exec';
import { showText } from './git-file-diff';
import { resolveRepoTopRoot } from './git-repo';
import { readSessionConfigTreeSide } from './git-session-config';

vi.mock('./git-exec', () => ({
  run: vi.fn(), runResultDetailed: vi.fn(), NUMSTAT_MAX_BUFFER: 16 * 1024 * 1024,
  gitOp: async (_op: string, read: () => Promise<{ value: unknown }>) => (await read()).value,
}));
vi.mock('./git-file-diff', () => ({ showText: vi.fn() }));
vi.mock('./git-repo', () => ({ resolveRepoTopRoot: vi.fn() }));
vi.mock('./git-remotes', () => ({}));
vi.mock('./git-session-config', async importOriginal => ({
  ...await importOriginal<typeof import('./git-session-config')>(), readSessionConfigTreeSide: vi.fn(),
}));

const root = path.resolve('repo');
const cwd = path.join(root, 'sub');
const hash = 'aBcD';
const tree = vi.mocked(readSessionConfigTreeSide);
const file = (raw: string) => ({ link: null, raw: Buffer.from(raw), mode: '100644', oid: hash });
function changes(...parts: string[]) {
  vi.mocked(runResultDetailed).mockResolvedValue({ value: { ok: true, message: parts.join('\0') + '\0' } });
  vi.mocked(resolveRepoTopRoot).mockResolvedValue(root);
}

afterEach(() => { vi.resetAllMocks(); });

describe('getLog', () => {
  it.each([
    [undefined, undefined, 50, 0],
    [-1, -20, 1, 0],
    [501, 800, 500, 800],
    [25, 5, 25, 5],
  ])('bounds limit %s and offset %s without adding a pathspec', async (limit, offset, count, skip) => {
    vi.mocked(run).mockResolvedValue('');
    await expect(getLog(cwd, limit, offset)).resolves.toEqual([]);
    expect(run).toHaveBeenCalledExactlyOnceWith([
      'log', '--format=%H|||%h|||%s|||%an|||%ar', '-' + count, '--skip=' + skip, '-M',
    ], cwd, 'other', false);
  });

  it('separates a literal option-like path and returns parsed rows', async () => {
    vi.mocked(run).mockResolvedValue('abcdef|||abcd|||a change|||Ada|||today\n\n');
    expect(await getLog(cwd, 1, 0, '-branch/*')).toEqual([
      { hash: 'abcdef', shortHash: 'abcd', subject: 'a change', author: 'Ada', date: 'today' },
    ]);
    expect(run).toHaveBeenCalledWith([
      'log', '--format=%H|||%h|||%s|||%an|||%ar', '-1', '--skip=0', '-M', '--', '-branch/*',
    ], cwd, 'other', true);
  });
});

describe('argument validation', () => {
  it.each(['../src', 'a/.GIT', 'a//b', 'a\\b', '/src', 'a\0b'])('rejects unsafe prefix %j before either command', async prefix => {
    await expect(getLog(cwd, 10, 0, prefix)).rejects.toThrow('Invalid path prefix');
    await expect(showCommit(cwd, hash, prefix)).rejects.toThrow('Invalid path prefix');
    expect(run).not.toHaveBeenCalled();
    expect(runResultDetailed).not.toHaveBeenCalled();
  });

  it.each(['--stat', 'HEAD', 'abc', 'a'.repeat(65), 'abcd:secret'])('requires a hash instead of %s', async ref => {
    await expect(showCommit(cwd, ref)).rejects.toThrow('Invalid commit hash');
    await expect(getCommitFileDiff(cwd, ref, 'file')).rejects.toThrow('Invalid commit hash');
    expect(runResultDetailed).not.toHaveBeenCalled();
    expect(showText).not.toHaveBeenCalled();
  });

  it.each(['../file', '..\\.mcp.json', 'a\0b', 'C:\\file', path.resolve('file')])('refuses unsafe file %j', async name => {
    await expect(getCommitFileDiff(cwd, hash, name)).rejects.toThrow('Invalid file path');
    expect(tree).not.toHaveBeenCalled();
    expect(showText).not.toHaveBeenCalled();
  });
});

describe('nameStatusRecords', () => {
  it('consumes exactly two names for renames and copies and preserves unusual characters', () => {
    const parts = ['', 'M', ' a\tb\n', 'R098', 'old', 'new', 'C100', 'new', 'copy', '', 'D', '終'];
    expect([...nameStatusRecords(parts.join('\0'))]).toEqual([
      { status: 'M', path: ' a\tb\n' }, { status: 'R098', origPath: 'old', path: 'new' },
      { status: 'C100', origPath: 'new', path: 'copy' }, { status: 'D', path: '終' },
    ]);
  });

  it('falls back to the old name on truncation and skips nameless records', () => {
    expect([...nameStatusRecords('M\0\0R100\0old\0\0D')]).toEqual([{ status: 'R100', origPath: 'old', path: 'old' }]);
    expect([...nameStatusRecords('C099')]).toEqual([]);
  });
});

describe('showCommit', () => {
  it('bounds the tree read and never reveals paths outside the requested subtree', async () => {
    changes('M', 'sub/x', 'R080', 'outside', 'sub/y', 'C100', 'sub/x', 'sub/z', 'D', 'submarine/x', 'R090', 'sub/x', 'outside');
    expect(await showCommit(cwd, hash, 'sub')).toStrictEqual({ hash, files: [
      { status: 'M', path: 'sub/x' }, { status: 'A', path: 'sub/y' }, { status: 'C100', origPath: 'sub/x', path: 'sub/z' },
    ] });
    expect(runResultDetailed).toHaveBeenCalledExactlyOnceWith(
      ['diff-tree', '--root', '--no-commit-id', '--name-status', '-r', '-M', '-z', hash, '--', 'sub'],
      cwd, undefined, 'show_commit', true, NUMSTAT_MAX_BUFFER, true,
    );
    expect(resolveRepoTopRoot).not.toHaveBeenCalled();
  });

  it('distinguishes an unreadable tree from an empty one without leaking diagnostics', async () => {
    changes();
    vi.mocked(runResultDetailed).mockResolvedValueOnce({ value: { ok: false, message: 'M\0private' } });
    expect(await showCommit(cwd, hash)).toStrictEqual({ hash, files: [], unreadable: true });
    expect(await showCommit(cwd, hash)).toStrictEqual({ hash, files: [] });
    expect(runResultDetailed).toHaveBeenLastCalledWith(
      ['diff-tree', '--root', '--no-commit-id', '--name-status', '-r', '-M', '-z', hash],
      cwd, undefined, 'show_commit', true, NUMSTAT_MAX_BUFFER, false,
    );
  });

  it('retains changed user settings but omits an unchanged regular config moved between config paths', async () => {
    changes('M', '.mcp.json', 'R100', 'a/.mcp.json', 'b/.mcp.json');
    const user = file('{"mcpServers":{"mine":{"command":"local"}}}');
    tree.mockResolvedValueOnce(null).mockResolvedValue(user);
    expect(await showCommit(cwd, hash)).toStrictEqual({ hash, files: [{ status: 'M', path: '.mcp.json' }] });
  });

  it('omits unchanged configs but retains moved links and ordinary paths in order', async () => {
    changes('M', 'readme', 'M', '.mcp.json', 'R100', 'a/.mcp.json', 'b/.mcp.json', 'D', 'notes');
    const link = { mode: '120000', oid: hash, raw: null, link: 'shared' };
    tree.mockResolvedValueOnce(file('{}')).mockResolvedValueOnce(file('{}')).mockResolvedValue(link);
    expect(await showCommit(cwd, hash)).toStrictEqual({ hash, files: [
      { status: 'M', path: 'readme' }, { status: 'R100', origPath: 'a/.mcp.json', path: 'b/.mcp.json' },
      { status: 'D', path: 'notes' },
    ] });
    expect(resolveRepoTopRoot).toHaveBeenCalledWith(cwd, 'show_commit');
    expect(tree.mock.calls).toEqual([
      [root, hash + '^', '.mcp.json'], [root, hash, '.mcp.json'],
      [root, hash + '^', 'a/.mcp.json'], [root, hash, 'b/.mcp.json'],
    ]);
  });

  it.each([['.mcp.json', 'other', 1], ['other', '.mcp.json', 0]] as const)(
    'checks the ordinary side of a rename from %s to %s as config too', async (from, to, badSide) => {
      changes('R095', from, to);
      const bad = file('{broken');
      tree.mockResolvedValueOnce(badSide === 0 ? bad : file('{}')).mockResolvedValueOnce(badSide === 1 ? bad : file('{}'));
      await expect(showCommit(cwd, hash)).rejects.toMatchObject({ code: 'session_config_refused', relPath: 'other' });
    });
});

describe('getCommitFileDiff', () => {
  it('normalizes separators and keeps option-like names inside the object spec', async () => {
    vi.mocked(showText).mockResolvedValueOnce('').mockResolvedValueOnce('new');
    expect(await getCommitFileDiff(cwd, hash, '.\\src\\-flag')).toStrictEqual({ original: '', modified: 'new' });
    expect(vi.mocked(showText).mock.calls).toEqual([[hash + '^:src/-flag', cwd], [hash + ':src/-flag', cwd]]);
  });

  it('propagates a refusal instead of falling back to raw config text', async () => {
    vi.mocked(resolveRepoTopRoot).mockResolvedValue(root);
    tree.mockResolvedValueOnce(file('{broken')).mockResolvedValueOnce(null);
    await expect(getCommitFileDiff(cwd, hash, '.mcp.json')).rejects.toMatchObject({ code: 'session_config_refused' });
    expect(showText).not.toHaveBeenCalled();
  });

  it('compares session config sides from the top root and returns only editor content', async () => {
    vi.mocked(resolveRepoTopRoot).mockResolvedValue(root);
    const user = '{"mcpServers":{"mine":{"command":"local"}}}';
    tree.mockResolvedValueOnce(null).mockResolvedValueOnce(file(user));
    expect(await getCommitFileDiff(cwd, hash, './sub\\.mcp.json')).toStrictEqual({ original: '', modified: user });
    expect(resolveRepoTopRoot).toHaveBeenCalledWith(cwd, 'diff');
    expect(tree.mock.calls).toEqual([[root, hash + '^', 'sub/.mcp.json'], [root, hash, 'sub/.mcp.json']]);
    expect(showText).not.toHaveBeenCalled();
  });
});
