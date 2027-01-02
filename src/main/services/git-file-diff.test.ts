import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { MAX_SESSION_CONFIG_BYTES } from './clubhouse-session-config';
import { gitExec, tryGitExec } from './git-exec';
import { getFileDiff } from './git-file-diff';
import { readSessionConfigSide, readSessionConfigTreeSide } from './git-session-config';

vi.mock('./git-exec', () => ({
  gitExec: vi.fn(),
  tryGitExec: vi.fn(),
  gitOp: async (_op: string, run: () => Promise<{ value: unknown }>) => (await run()).value,
}));
vi.mock('./git-session-config', async original => ({
  ...await original<typeof import('./git-session-config')>(),
  readSessionConfigTreeSide: vi.fn(),
  readSessionConfigSide: vi.fn(),
}));

let temp: string, root: string, cwd: string;
beforeEach(() => {
  temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'git-file-diff-')));
  root = path.join(temp, 'repo');
  cwd = path.join(root, 'packages', 'ui');
  fs.mkdirSync(cwd, { recursive: true });
  vi.mocked(tryGitExec).mockResolvedValue(root);
  vi.mocked(gitExec).mockResolvedValue('committed\n');
  vi.mocked(readSessionConfigTreeSide).mockResolvedValue(null);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  removeTestTempDirSync(temp);
});

describe('diff arguments', () => {
  it.each(['../outside', 'sub\\..\\..\\outside', path.resolve('absolute'), 'C:\\outside', 'file\0name'])(
    'rejects unsafe paths before probing git: %j', async file => {
      await expect(getFileDiff(root, file, false)).rejects.toThrow('Invalid file path');
      expect(tryGitExec).not.toHaveBeenCalled();
      expect(gitExec).not.toHaveBeenCalled();
    });

  it.each(['--stat', 'HEAD:file', 'HEAD\0'])('rejects unsafe base %j before git or a pinned read', async ref => {
    const read = vi.fn();
    await expect(getFileDiff(root, 'notes', false, ref, read)).rejects.toThrow('Invalid base: ' + ref);
    expect(gitExec).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it.each(['0:notes.txt', '--output=notes.txt'])('keeps %s inside one show spec with explicit stage zero', async name => {
    vi.mocked(gitExec).mockResolvedValueOnce('before').mockResolvedValueOnce('index');
    const read = vi.fn();
    expect(await getFileDiff(root, './' + name, true, undefined, read)).toEqual({ original: 'before', modified: 'index' });
    expect(vi.mocked(gitExec).mock.calls).toEqual([
      [['show', 'HEAD:' + name], root, undefined, 'diff'],
      [['show', ':0:' + name], root, undefined, 'diff'],
    ]);
    expect(read).not.toHaveBeenCalled();
    expect(tryGitExec).not.toHaveBeenCalled();
  });
});

describe('working tree and revision alignment', () => {
  it.each([
    { base: undefined, spec: 'HEAD:notes', modified: 'root' },
    { base: 'abc123', spec: 'abc123:packages/ui/notes', modified: 'nested' },
    { base: 'abc123', scope: 'repo' as const, spec: 'abc123:notes', modified: 'root' },
    { base: undefined, scope: 'cwd' as const, spec: 'HEAD:packages/ui/notes', modified: 'nested' },
  ])('compares the same file on both sides for $spec', async ({ base, scope, spec, modified }) => {
    fs.writeFileSync(path.join(root, 'notes'), 'root');
    fs.writeFileSync(path.join(cwd, 'notes'), 'nested');
    expect(await getFileDiff(cwd, '.\\notes', false, base, undefined, scope)).toEqual({ original: 'committed\n', modified });
    expect(tryGitExec).toHaveBeenCalledWith(['rev-parse', '--show-toplevel'], cwd, 'diff');
    expect(gitExec).toHaveBeenCalledWith(['show', spec], root, undefined, 'diff');
  });

  it.each([null, 'relative'])('ignores an unusable repository root (%j) before resolving paths', async top => {
    vi.mocked(tryGitExec).mockResolvedValue(top);
    const resolve = vi.spyOn(fs.promises, 'realpath');
    await getFileDiff(cwd, 'notes', true);
    expect(resolve).not.toHaveBeenCalled();
    expect(gitExec).toHaveBeenCalledWith(['show', 'HEAD:notes'], cwd, undefined, 'diff');
  });

  it('keeps cwd scope free of a leading slash at the root and treats an empty base as HEAD', async () => {
    await getFileDiff(root, 'notes', true, '', undefined, 'cwd');
    expect(gitExec).toHaveBeenCalledWith(['show', 'HEAD:notes'], root, undefined, 'diff');
  });

  it('uses the lexical prefix when the working directory disappeared after the probe', async () => {
    await getFileDiff(path.join(root, 'gone'), 'notes', true, 'abc');
    expect(gitExec).toHaveBeenCalledWith(['show', 'abc:gone/notes'], root, undefined, 'diff');
  });

  it('resolves independent aliases of the repository and cwd before computing the prefix', async () => {
    const alias = path.join(temp, 'linked-repo');
    const nested = path.join(temp, 'linked-ui');
    fs.symlinkSync(root, alias, 'junction');
    fs.symlinkSync(cwd, nested, 'junction');
    vi.mocked(tryGitExec).mockResolvedValue(alias);
    fs.writeFileSync(path.join(cwd, 'notes'), 'nested');
    expect(await getFileDiff(nested, 'notes', false, 'abc')).toEqual({ original: 'committed\n', modified: 'nested' });
    expect(gitExec).toHaveBeenCalledWith(['show', 'abc:packages/ui/notes'], root, undefined, 'diff');
  });

  it('falls back to the supplied directory for an unrelated repository root', async () => {
    vi.mocked(tryGitExec).mockResolvedValue(path.join(temp, 'other'));
    fs.writeFileSync(path.join(cwd, 'notes'), 'local');
    expect(await getFileDiff(cwd, 'notes', false)).toEqual({ original: 'committed\n', modified: 'local' });
    expect(gitExec).toHaveBeenCalledWith(['show', 'HEAD:notes'], cwd, undefined, 'diff');
  });

  it('keeps untracked bytes decoded as text and treats an absent working file as deleted', async () => {
    vi.mocked(gitExec).mockRejectedValueOnce(new Error('missing'));
    fs.writeFileSync(path.join(root, 'new'), 'café\0two\n');
    expect(await getFileDiff(root, 'new', false)).toEqual({ original: '', modified: 'café\0two\n' });
    expect(await getFileDiff(root, 'deleted', false)).toEqual({ original: 'committed\n', modified: '' });
  });

  it('uses the pinned reader instead of disk and propagates its errors', async () => {
    const failure = new Error('pin changed');
    const read = vi.fn().mockResolvedValueOnce('pinned').mockResolvedValueOnce(null).mockRejectedValueOnce(failure);
    expect(await getFileDiff(root, 'file', false, 'abc', read)).toEqual({ original: 'committed\n', modified: 'pinned' });
    expect(await getFileDiff(root, 'file', false, 'abc', read)).toEqual({ original: 'committed\n', modified: '' });
    await expect(getFileDiff(root, 'file', false, 'abc', read)).rejects.toBe(failure);
    expect(tryGitExec).not.toHaveBeenCalled();
  });

  it('refuses a parent link into a sibling with a common path prefix', async () => {
    const outside = root + '-other';
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'notes'), 'outside');
    fs.symlinkSync(outside, path.join(root, 'link'), 'junction');
    await expect(getFileDiff(root, 'link/notes', false)).rejects.toThrow('resolves outside repository root');
  });

  it.each(['root', 'file'])('fails closed when the real %s path cannot be confirmed', async which => {
    vi.mocked(tryGitExec).mockResolvedValue(null);
    fs.writeFileSync(path.join(root, 'notes'), 'private');
    const resolve = vi.spyOn(fs.promises, 'realpath');
    const read = vi.spyOn(fs.promises, 'readFile');
    if (which === 'file') resolve.mockResolvedValueOnce(root);
    resolve.mockRejectedValueOnce(new Error('unresolvable'));
    await expect(getFileDiff(root, 'notes', false)).rejects.toThrow('Invalid file path: resolves outside repository root');
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    ['undefined promise', () => Promise.resolve(undefined as unknown as string)],
    ['synchronous undefined', () => undefined as unknown as Promise<string>],
    ['non-string value', () => Promise.resolve(123 as unknown as string)],
    ['empty string', () => Promise.resolve('')],
  ])('fails closed without reading when realpath returns %s', async (_label, stub) => {
    vi.mocked(tryGitExec).mockResolvedValue(null);
    fs.writeFileSync(path.join(root, 'notes'), 'private');
    vi.spyOn(fs.promises, 'realpath').mockImplementation(stub);
    const read = vi.spyOn(fs.promises, 'readFile');
    await expect(getFileDiff(root, 'notes', false)).rejects.toThrow('Invalid file path: resolves outside repository root');
    expect(read).not.toHaveBeenCalled();
  });

  it('still enforces realpath confinement when lstat returns a stub without isSymbolicLink', async () => {
    vi.mocked(tryGitExec).mockResolvedValue(null);
    fs.writeFileSync(path.join(root, 'notes'), 'private');
    vi.spyOn(fs.promises, 'lstat').mockResolvedValueOnce(undefined as unknown as fs.Stats);
    vi.spyOn(fs.promises, 'realpath').mockResolvedValue(undefined as unknown as string);
    const read = vi.spyOn(fs.promises, 'readFile');
    await expect(getFileDiff(root, 'notes', false)).rejects.toThrow('Invalid file path: resolves outside repository root');
    expect(read).not.toHaveBeenCalled();
  });

  it('treats a parent replaced by a file as a deletion', async () => {
    vi.spyOn(fs.promises, 'lstat').mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'ENOTDIR' }));
    expect(await getFileDiff(root, 'dir/notes', false)).toEqual({ original: 'committed\n', modified: '' });
  });

  it('keeps the original when an ordinary file becomes unreadable after inspection', async () => {
    fs.writeFileSync(path.join(root, 'notes'), 'current');
    vi.spyOn(fs.promises, 'readFile').mockRejectedValueOnce(new Error('read failed'));
    expect(await getFileDiff(root, 'notes', false)).toEqual({ original: 'committed\n', modified: '' });
  });

  it('does not treat inspection failures as deletion', async () => {
    vi.spyOn(fs.promises, 'lstat').mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));
    await expect(getFileDiff(root, 'notes', false)).rejects.toThrow('Invalid file path: target cannot be inspected safely');
  });
});

describe('session config sides', () => {
  const config = '.mcp.json';
  const bridge = { command: 'node', args: ['/app/bridge/clubhouse-mcp-bridge.js'] };
  const generated = JSON.stringify({ mcpServers: { clubhouse: bridge } });

  it('uses the requested tree and index, returning only the reconciled text', async () => {
    vi.mocked(readSessionConfigTreeSide).mockResolvedValue({ mode: '100644', oid: 'old', link: null, raw: '{"old":true}' });
    vi.mocked(readSessionConfigSide).mockResolvedValue({ link: null, raw: '{"new":true}' });
    const read = vi.fn();
    expect(await getFileDiff(root, config, true, 'abc', read)).toStrictEqual({ original: '{"old":true}', modified: '{"new":true}' });
    expect(readSessionConfigTreeSide).toHaveBeenCalledWith(root, 'abc', config);
    expect(readSessionConfigSide).toHaveBeenCalledWith(root, config, 'index');
    expect(read).not.toHaveBeenCalled();
    expect(gitExec).not.toHaveBeenCalled();
  });

  it('does not even invoke a pinned reader behind a linked folder', async () => {
    fs.symlinkSync(cwd, path.join(root, 'linked'), 'junction');
    const read = vi.fn().mockResolvedValue('{"private":true}');
    expect(await getFileDiff(root, 'linked/.mcp.json', false, undefined, read)).toStrictEqual({ original: '', modified: '' });
    expect(read).not.toHaveBeenCalled();
  });

  it('filters a pinned config before returning it', async () => {
    const read = vi.fn().mockResolvedValue(generated);
    expect(await getFileDiff(root, config, false, undefined, read)).toStrictEqual({ original: '', modified: '' });
    expect(read).toHaveBeenCalledOnce();
  });

  it.each([
    ['session_config_binary', Buffer.from('a\0b')],
    ['session_config_too_large', Buffer.alloc(MAX_SESSION_CONFIG_BYTES + 1, 32)],
  ] as const)('propagates the working config refusal %s', async (reason, content) => {
    fs.writeFileSync(path.join(root, config), content);
    await expect(getFileDiff(root, config, false)).rejects.toMatchObject({ reason });
  });

  it.each([true, false])('keeps user config through a directory alias (generated entry present: %s)', async includeBridge => {
    const folder = path.join(root, '.github');
    fs.mkdirSync(folder);
    fs.symlinkSync(folder, path.join(root, 'alias'), 'junction');
    const user = { command: 'user-tool' };
    fs.writeFileSync(path.join(folder, 'mcp.json'), JSON.stringify({ mcpServers: { user, ...(includeBridge && { clubhouse: bridge }) } }));
    const { modified } = await getFileDiff(root, 'alias/mcp.json', false);
    expect(JSON.parse(modified)).toEqual({ mcpServers: { user } });
  });

  it.skipIf(process.platform === 'win32')('classifies an in-tree leaf link by its real config path', async () => {
    fs.writeFileSync(path.join(root, config), generated);
    fs.symlinkSync(config, path.join(root, 'alias'));
    expect(await getFileDiff(root, 'alias', false)).toEqual({ original: 'committed\n', modified: '' });
  });
});
