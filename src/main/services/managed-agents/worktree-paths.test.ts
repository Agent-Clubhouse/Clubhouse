import * as fs from 'node:fs';
import * as os from 'node:os';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import { insideWithoutLinks, isWithin, trackedFiles } from './worktree-paths';

vi.mock('fs/promises', async original => ({ ...await original<typeof fsp>() }));
vi.mock('path', async original => ({ ...await original<typeof path>() }));

type GitError = { code?: string | number | null; signal?: string | null };
type GitReply = (err: GitError | null, stdout: string, stderr: string) => void;
const { execFile } = vi.hoisted(() => ({
  execFile: vi.fn((_file: string, _args: string[], _options: { env: NodeJS.ProcessEnv; maxBuffer: number }, done: GitReply) => {
    done(null, '', '');
  }),
}));
vi.mock('child_process', () => ({ execFile }));

describe('isWithin', () => {
  it('uses whole path components and allows names that merely start with two dots', () => {
    const base = path.resolve('base');
    expect(isWithin(base, base)).toBe(true);
    expect(isWithin(base, path.join(base, 'nested', 'file'))).toBe(true);
    expect(isWithin(base, path.join(base, '..hidden'))).toBe(true);
    expect(isWithin(base, base + '2')).toBe(false);
    expect(isWithin(base, path.dirname(base))).toBe(false);
    expect(isWithin(base, path.join(base, '..', 'other'))).toBe(false);
  });

  it('rejects the absolute relative path returned between Windows drives', () => {
    vi.spyOn(path, 'relative').mockImplementation(path.win32.relative);
    vi.spyOn(path, 'isAbsolute').mockImplementation(path.win32.isAbsolute);
    expect(isWithin('C:\\base', 'D:\\base\\file')).toBe(false);
  });
});

describe('insideWithoutLinks', () => {
  let temp: string, base: string, nested: string, file: string;
  beforeEach(() => {
    temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-')));
    base = path.join(temp, 'base');
    nested = path.join(base, 'skills', 'build');
    file = path.join(nested, 'SKILL.md');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(file, 'build');
  });
  afterEach(() => removeTestTempDirSync(temp));

  it('accepts the base itself, real nested directories and regular files', async () => {
    for (const target of [base, nested, file]) {
      await expect(insideWithoutLinks(base, target)).resolves.toBe(true);
    }
  });

  it('rejects an outside target before inspecting any path components', async () => {
    const probe = vi.spyOn(fsp, 'lstat');
    await expect(insideWithoutLinks(base, temp)).resolves.toBe(false);
    expect(probe).not.toHaveBeenCalled();
  });

  it('rejects both leaf and intermediate junctions even when they resolve inside the base', async () => {
    const link = path.join(base, 'linked');
    fs.symlinkSync(nested, link, 'junction');
    await expect(insideWithoutLinks(base, link)).resolves.toBe(false);
    await expect(insideWithoutLinks(base, path.join(link, 'SKILL.md'))).resolves.toBe(false);
  });

  it('fails closed on missing and unreadable components', async () => {
    await expect(insideWithoutLinks(base, path.join(nested, 'missing'))).resolves.toBe(false);
    vi.spyOn(fsp, 'lstat').mockRejectedValueOnce(new Error('unreadable'));
    await expect(insideWithoutLinks(base, file)).resolves.toBe(false);
  });

  it.each(['base', 'target'])('rechecks containment when the %s resolves elsewhere after lstat', async component => {
    const moved = component === 'base' ? base : file;
    vi.spyOn(fsp, 'realpath').mockImplementation(async input =>
      input === moved ? path.join(temp, 'other') : String(input));
    await expect(insideWithoutLinks(base, file)).resolves.toBe(false);
  });

  it('fails closed when resolution fails', async () => {
    vi.spyOn(fsp, 'realpath').mockRejectedValueOnce(new Error('unresolvable'));
    await expect(insideWithoutLinks(base, file)).resolves.toBe(false);
  });
});

describe('trackedFiles', () => {
  const cwd = path.resolve('worktree');
  const rels = ['skills/*', '-other'];
  afterEach(() => { vi.unstubAllEnvs(); });

  it('never runs an unrestricted query when the path list is empty', async () => {
    await expect(trackedFiles(cwd, [])).resolves.toEqual({ ok: true, files: [] });
    expect(execFile.mock.calls.length).toBe(0);
  });

  it('uses a bounded literal pathspec query and preserves filenames across NUL separators', async () => {
    vi.stubEnv('GIT_OPTIONAL_LOCKS', '0');
    vi.stubEnv('LC_ALL', 'fr_FR');
    execFile.mockImplementationOnce((_file, _args, _options, done) => {
      done(null, 'skills\\build\\a b\0\0-other/new\nline \0', '');
    });
    await expect(trackedFiles(cwd, rels)).resolves.toEqual({
      ok: true, files: ['skills/build/a b', '-other/new\nline '],
    });
    expect(execFile).toHaveBeenCalledOnce();
    const [command, args, { env, ...options }] = execFile.mock.calls[0];
    expect(command).toBe('git');
    expect(args).toEqual(['--literal-pathspecs', 'ls-files', '-z', '--', ...rels]);
    expect(options).toEqual({ cwd, timeout: 10_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
    expect(env.LC_ALL).toBe('C');
    expect(env.GIT_OPTIONAL_LOCKS).toBe('0');
  });

  it('honors a caller-supplied buffer limit', async () => {
    await expect(trackedFiles(cwd, ['skills'], 2048)).resolves.toEqual({ ok: true, files: [] });
    expect(execFile.mock.calls[0][2].maxBuffer).toBe(2048);
  });

  it('recognizes the non-repository diagnostic case-insensitively on stderr', async () => {
    execFile.mockImplementationOnce((_file, _args, _options, done) => {
      done({ code: 128 }, '', 'fatal: NOT a Git repository (or any parent directory)');
    });
    await expect(trackedFiles(cwd, rels)).resolves.toEqual({ ok: true, files: [] });
  });

  it.each([
    [{ code: 128, signal: 'SIGTERM' }, '128'],
    [{ code: 0, signal: 'SIGTERM' }, '0'],
    [{ code: 'ENOENT' }, 'ENOENT'],
    [{ code: null, signal: 'SIGKILL' }, 'SIGKILL'],
    [{}, 'unknown'],
  ] as const)('reports other failures from %o without returning partial files', async (error, code) => {
    execFile.mockImplementationOnce((_file, _args, _options, done) => {
      done(error, 'partial\0', 'fatal: dubious ownership in git repository');
    });
    await expect(trackedFiles(cwd, rels)).resolves.toEqual({ ok: false, code });
  });
});
