import { removeTestTempDirSync } from '../../../test/temp-dir';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SessionConfigRefusalError } from './clubhouse-session-config';
import { branchInFlight, invalidateGitQueryCache } from './git-exec';
import {
  countUntrackedLines,
  getBranchChanges,
  getBranchFilePatch,
  getBranchLog,
  getDiffNumstat,
  parseNumstatZ,
  resolveMergeBase,
} from './git-branch-changes';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const temps: string[] = [];
let repo: string;

function mkTempDir(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function configureRepo(dir: string): void {
  gitIn(dir, 'config', 'user.name', 'Test User');
  gitIn(dir, 'config', 'user.email', 'test@example.com');
  gitIn(dir, 'config', 'core.autocrlf', 'false');
  gitIn(dir, 'config', 'commit.gpgsign', 'false');
  gitIn(dir, 'config', 'core.excludesfile', '');
}

function initRepo(defaultBranch = 'main'): string {
  const dir = mkTempDir('gbc-repo-');
  gitIn(dir, 'init', '-q', '-b', defaultBranch);
  configureRepo(dir);
  return dir;
}

function writeFile(rel: string, content: string | Buffer, dir = repo): string {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

function createOrigin(defaultBranch = 'main', dir = repo): { remote: string; other: string } {
  const remote = mkTempDir('gbc-origin-');
  gitIn(remote, 'init', '-q', '--bare', '-b', defaultBranch);
  gitIn(dir, 'remote', 'add', 'origin', remote);
  gitIn(dir, 'push', '-q', 'origin', `HEAD:${defaultBranch}`);
  gitIn(dir, 'fetch', '-q', 'origin');
  gitIn(dir, 'remote', 'set-head', 'origin', defaultBranch);
  const other = mkTempDir('gbc-other-');
  execFileSync('git', ['clone', '-q', remote, other], { stdio: ['ignore', 'pipe', 'pipe'] });
  configureRepo(other);
  return { remote, other };
}

const CLUBHOUSE_MCP_ENTRY = {
  clubhouse: {
    type: 'http',
    url: 'http://127.0.0.1:41234/mcp',
    headers: { 'X-Clubhouse-Nonce': '${CLUBHOUSE_MCP_NONCE}' },
  },
};

beforeEach(() => {
  invalidateGitQueryCache();
  repo = initRepo('main');
  writeFile('src/app.ts', 'export const a = 1;\n');
  writeFile('README.md', '# project\n');
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-q', '-m', 'initial commit');
});

afterEach(() => {
  vi.restoreAllMocks();
  invalidateGitQueryCache();
  for (const dir of temps.splice(0)) removeTestTempDirSync(dir);
});

describe('parseNumstatZ', () => {
  it('parses text additions, deletions, binary entries, and renames/copies', () => {
    const raw = [
      '12\t3\tsrc/app.ts',
      '-\t-\tassets/logo.png',
      '4\t2\t', 'old/name.ts', 'new/name.ts',
      '0\t10\tdeleted.txt',
      '-\t5\tpartial-bin.dat',
      '5\t-\tpartial-bin2.dat',
      'bad-line-without-tabs',
      '',
      '1\t0\t', 'orphan-old-only',
      '',
    ].join('\0');

    expect(parseNumstatZ(raw)).toEqual([
      { path: 'src/app.ts', added: 12, removed: 3, binary: false },
      { path: 'assets/logo.png', added: 0, removed: 0, binary: true },
      { path: 'new/name.ts', added: 4, removed: 2, binary: false },
      { path: 'deleted.txt', added: 0, removed: 10, binary: false },
      { path: 'partial-bin.dat', added: 0, removed: 0, binary: true },
      { path: 'partial-bin2.dat', added: 0, removed: 0, binary: true },
    ]);
  });

  it('returns empty array for empty input and handles paths with spaces or tabs', () => {
    expect(parseNumstatZ('')).toEqual([]);
    expect(parseNumstatZ('2\t1\tdir with spaces/file\tname.ts\0')).toEqual([
      { path: 'dir with spaces/file\tname.ts', added: 2, removed: 1, binary: false },
    ]);
  });
});

describe('countUntrackedLines', () => {
  it('handles empty, binary (NUL byte), single-line, multi-line, trailing-LF, and CRLF buffers', () => {
    expect(countUntrackedLines(new Uint8Array())).toEqual({ added: 0, binary: false });
    expect(countUntrackedLines(new Uint8Array([0x61, 0x00, 0x62]))).toEqual({ added: 0, binary: true });
    expect(countUntrackedLines(new Uint8Array([0x00]))).toEqual({ added: 0, binary: true });
    expect(countUntrackedLines(Buffer.from('\n'))).toEqual({ added: 1, binary: false });
    expect(countUntrackedLines(Buffer.from('single'))).toEqual({ added: 1, binary: false });
    expect(countUntrackedLines(Buffer.from('single\n'))).toEqual({ added: 1, binary: false });
    expect(countUntrackedLines(Buffer.from('one\ntwo'))).toEqual({ added: 2, binary: false });
    expect(countUntrackedLines(Buffer.from('one\ntwo\n'))).toEqual({ added: 2, binary: false });
    expect(countUntrackedLines(Buffer.from('one\r\ntwo\r\n'))).toEqual({ added: 2, binary: false });
  });
});

describe('getDiffNumstat', () => {
  it('returns empty array for unsafe base refs (including valid git flags like --cached) or non-repositories', async () => {
    const nonRepo = mkTempDir('gbc-nonrepo-');
    // Stage a real edit so `--cached` would return non-empty stats if the leading-`-` guard were bypassed.
    writeFile('src/app.ts', 'export const a = 42;\n');
    gitIn(repo, 'add', 'src/app.ts');

    expect(await getDiffNumstat(repo, '--cached')).toEqual([]);
    expect(await getDiffNumstat(repo, '-HEAD')).toEqual([]);
    expect(await getDiffNumstat(repo, 'HEAD\0extra')).toEqual([]);
    expect(await getDiffNumstat(nonRepo)).toEqual([]);
  });

  it('throws on unsafe pathPrefix values', async () => {
    await expect(getDiffNumstat(repo, undefined, '../outside')).rejects.toThrow('Invalid path prefix');
    await expect(getDiffNumstat(repo, undefined, '/abs')).rejects.toThrow('Invalid path prefix');
    await expect(getDiffNumstat(repo, undefined, 'a/.git')).rejects.toThrow('Invalid path prefix');
  });

  it('counts modified, deleted, tracked binary, and untracked files (text, empty, binary, and 1 MiB boundary)', async () => {
    // Commit a binary file then modify it to exercise tracked binary numstat handling.
    writeFile('assets/icon.bin', Buffer.from([0x00, 0x01, 0x02, 0x03]));
    gitIn(repo, 'add', 'assets/icon.bin');
    gitIn(repo, 'commit', '-q', '-m', 'add binary');
    writeFile('assets/icon.bin', Buffer.from([0x00, 0x04, 0x05, 0x06]));

    writeFile('src/app.ts', 'export const a = 2;\nexport const b = 3;\n');
    fs.unlinkSync(path.join(repo, 'README.md'));
    writeFile('untracked-text.ts', 'line1\nline2');
    writeFile('untracked-empty.txt', '');
    writeFile('untracked-bin.dat', Buffer.from([0x89, 0x50, 0x00, 0x47]));
    // Exact 1 MiB text file is still read; 1 MiB + 1 byte is treated as binary without reading.
    writeFile('exact-1mb.txt', Buffer.alloc(1024 * 1024, 0x61));
    writeFile('over-1mb.txt', Buffer.alloc(1024 * 1024 + 1, 0x61));

    const stats = await getDiffNumstat(repo);
    const byPath = new Map(stats.map((e) => [e.path, e]));

    expect(byPath.get('assets/icon.bin')).toEqual({ path: 'assets/icon.bin', added: 0, removed: 0, binary: true });
    expect(byPath.get('src/app.ts')).toEqual({ path: 'src/app.ts', added: 2, removed: 1, binary: false });
    expect(byPath.get('README.md')).toEqual({ path: 'README.md', added: 0, removed: 1, binary: false });
    expect(byPath.get('untracked-text.ts')).toEqual({ path: 'untracked-text.ts', added: 2, removed: 0, binary: false });
    expect(byPath.get('untracked-empty.txt')).toEqual({ path: 'untracked-empty.txt', added: 0, removed: 0, binary: false });
    expect(byPath.get('untracked-bin.dat')).toEqual({ path: 'untracked-bin.dat', added: 0, removed: 0, binary: true });
    expect(byPath.get('exact-1mb.txt')).toEqual({ path: 'exact-1mb.txt', added: 1, removed: 0, binary: false });
    expect(byPath.get('over-1mb.txt')).toEqual({ path: 'over-1mb.txt', added: 0, removed: 0, binary: true });
  });

  it('reuses cached untracked line counts while size and mtime match, and invalidates when modified', async () => {
    const file = writeFile('cached.txt', 'a\nb\n');
    const readSpy = vi.spyOn(fs.promises, 'readFile');

    const first = await getDiffNumstat(repo);
    expect(first.find((e) => e.path === 'cached.txt')).toEqual({ path: 'cached.txt', added: 2, removed: 0, binary: false });
    const readsAfterFirst = readSpy.mock.calls.filter(([p]) => path.resolve(String(p)) === file).length;
    expect(readsAfterFirst).toBe(1);

    const second = await getDiffNumstat(repo);
    expect(second.find((e) => e.path === 'cached.txt')).toEqual({ path: 'cached.txt', added: 2, removed: 0, binary: false });
    const readsAfterSecond = readSpy.mock.calls.filter(([p]) => path.resolve(String(p)) === file).length;
    expect(readsAfterSecond).toBe(1);

    // Changing content invalidates cache (different size).
    writeFile('cached.txt', 'a\nb\nc\n');
    const third = await getDiffNumstat(repo);
    expect(third.find((e) => e.path === 'cached.txt')).toEqual({ path: 'cached.txt', added: 3, removed: 0, binary: false });
    const readsAfterThird = readSpy.mock.calls.filter(([p]) => path.resolve(String(p)) === file).length;
    expect(readsAfterThird).toBe(2);
  });

  it('enforces the 200-file per-call untracked read budget and counts the remainder once earlier files are cached', async () => {
    for (let i = 0; i < 202; i++) {
      writeFile(`bulk/f-${String(i).padStart(3, '0')}.txt`, 'line1\nline2\n');
    }

    const first = await getDiffNumstat(repo);
    const bulkFirst = first.filter((e) => e.path.startsWith('bulk/'));
    expect(bulkFirst).toHaveLength(202);
    expect(bulkFirst.filter((e) => e.added === 2)).toHaveLength(200);
    expect(bulkFirst.filter((e) => e.added === 0 && !e.binary)).toHaveLength(2);

    // Second call hits cache for the first 200 and spends read budget on the remaining 2.
    const second = await getDiffNumstat(repo);
    const bulkSecond = second.filter((e) => e.path.startsWith('bulk/'));
    expect(bulkSecond.filter((e) => e.added === 2)).toHaveLength(202);
  });

  it('scopes tracked and untracked files to pathPrefix (including glob-like literal folder names) and enforces scope confinement', async () => {
    writeFile('src/app.ts', 'export const a = 99;\n');
    writeFile('src/new.ts', 'hello\n');
    writeFile('docs/guide.md', 'outside prefix\n');
    writeFile('dir[1]/tracked.ts', 'v1\n');
    writeFile('dir1/decoy.ts', 'd1\n');
    gitIn(repo, 'add', 'dir[1]/tracked.ts', 'dir1/decoy.ts');
    gitIn(repo, 'commit', '-q', '-m', 'add bracket dir');
    writeFile('dir[1]/tracked.ts', 'v2\n');
    writeFile('dir[1]/untracked.ts', 'u1\nu2\n');
    writeFile('dir1/decoy.ts', 'd2\n');

    const stats = await getDiffNumstat(repo, undefined, 'src');
    expect(stats.map((e) => e.path).sort()).toEqual(['src/app.ts', 'src/new.ts']);

    // Brackets in pathPrefix must be treated literally (GIT_LITERAL_PATHSPECS=1), not matching dir1/decoy.ts as a glob.
    const bracketStats = await getDiffNumstat(repo, undefined, 'dir[1]');
    expect(bracketStats.map((e) => e.path).sort()).toEqual(['dir[1]/tracked.ts', 'dir[1]/untracked.ts']);

    // An untracked file whose realpath escapes to a sibling directory sharing the scopeReal prefix (`src-other`)
    // must still be rejected (verifying `+ path.sep` boundary enforcement).
    const escapedFile = path.resolve(repo, 'src', 'new.ts');
    const origRealpath = fs.promises.realpath.bind(fs.promises);
    const resolvedRepo = path.resolve(repo);
    vi.spyOn(fs.promises, 'realpath').mockImplementation(async (p, opts) => {
      if (path.resolve(String(p)) === escapedFile) return path.resolve(repo, 'src-other', 'guide.md');
      return origRealpath(p, opts as never);
    });
    const scopedEscape = await getDiffNumstat(repo, undefined, 'src');
    expect(scopedEscape.find((e) => e.path === 'src/new.ts')).toEqual({
      path: 'src/new.ts', added: 0, removed: 0, binary: false,
    });
    vi.restoreAllMocks();

    // An untracked file whose realpath escapes to a sibling directory sharing the rootReal prefix (`<repo>-other`)
    // must be rejected (verifying `+ path.sep` boundary enforcement at repo root).
    const outsideDir = mkTempDir('gbc-real-out-');
    vi.spyOn(fs.promises, 'realpath').mockImplementation(async (p, opts) => {
      if (path.resolve(String(p)) === escapedFile) return `${resolvedRepo}-other${path.sep}ext.txt`;
      return origRealpath(p, opts as never);
    });
    const rootEscape = await getDiffNumstat(repo);
    expect(rootEscape.find((e) => e.path === 'src/new.ts')).toEqual({
      path: 'src/new.ts', added: 0, removed: 0, binary: false,
    });
    vi.restoreAllMocks();

    // When root itself canonicalizes to a different realpath (e.g. Windows 8.3 short path or symlinked mount),
    // untracked files under that canonical root are still recognized as in-repo and counted.
    const canonicalRoot = path.resolve(outsideDir, 'canonical-root');
    vi.spyOn(fs.promises, 'realpath').mockImplementation(async (p, opts) => {
      if (path.resolve(String(p)) === resolvedRepo) return canonicalRoot;
      if (path.resolve(String(p)) === escapedFile) return path.join(canonicalRoot, 'src', 'new.ts');
      return origRealpath(p, opts as never);
    });
    const canonicalStats = await getDiffNumstat(repo);
    expect(canonicalStats.find((e) => e.path === 'src/new.ts')).toEqual({
      path: 'src/new.ts', added: 1, removed: 0, binary: false,
    });
  });

  it('filters Clubhouse-only session config changes, counts real user edits, and refuses oversized or malformed configs', async () => {
    // Untracked pure Clubhouse .mcp.json is omitted.
    writeFile('.mcp.json', JSON.stringify({ mcpServers: CLUBHOUSE_MCP_ENTRY }, null, 2));
    expect((await getDiffNumstat(repo)).find((e) => e.path === '.mcp.json')).toBeUndefined();

    // Untracked mixed user + Clubhouse .mcp.json counts only user lines.
    writeFile('.mcp.json', JSON.stringify({
      mcpServers: {
        ...CLUBHOUSE_MCP_ENTRY,
        userServer: { command: 'echo', args: ['hi'] },
      },
    }, null, 2));
    const mixed = (await getDiffNumstat(repo)).find((e) => e.path === '.mcp.json');
    expect(mixed).toBeDefined();
    expect(mixed!.added).toBeGreaterThan(0);
    expect(mixed!.binary).toBe(false);

    // Tracked .mcp.json where only Clubhouse entry is added in working tree -> omitted.
    writeFile('.mcp.json', JSON.stringify({ mcpServers: { userServer: { command: 'echo', args: ['hi'] } } }, null, 2));
    gitIn(repo, 'add', '.mcp.json');
    gitIn(repo, 'commit', '-q', '-m', 'add user mcp');
    writeFile('.mcp.json', JSON.stringify({
      mcpServers: {
        userServer: { command: 'echo', args: ['hi'] },
        ...CLUBHOUSE_MCP_ENTRY,
      },
    }, null, 2));
    expect((await getDiffNumstat(repo)).find((e) => e.path === '.mcp.json')).toBeUndefined();

    // Tracked .mcp.json with real user edit + Clubhouse entry -> counts only user diff lines (binary: false).
    writeFile('.mcp.json', JSON.stringify({
      mcpServers: {
        userServer: { command: 'echo', args: ['changed', 'extra'] },
        ...CLUBHOUSE_MCP_ENTRY,
      },
    }, null, 2));
    const edited = (await getDiffNumstat(repo)).find((e) => e.path === '.mcp.json');
    expect(edited).toBeDefined();
    expect(edited!.added).toBeGreaterThan(0);
    expect(edited!.removed).toBeGreaterThan(0);
    expect(edited!.binary).toBe(false);

    // Tracked .mcp.json whose reconciled diff exceeds readOnlyTextDiff's 128 KiB limit -> SessionConfigRefusalError('session_config_diff_too_large').
    const bigUserEntries: Record<string, { command: string; args: string[] }> = {};
    for (let i = 0; i < 35; i++) bigUserEntries[`srv_${i}`] = { command: 'node', args: [`arg_${i}_${'x'.repeat(4000)}`] };
    writeFile('.mcp.json', JSON.stringify({ mcpServers: bigUserEntries }, null, 2));
    await expect(getDiffNumstat(repo)).rejects.toMatchObject({
      name: 'SessionConfigRefusalError',
      reason: 'session_config_diff_too_large',
    });

    // Tracked .mcp.json with malformed JSON throws SessionConfigRefusalError (not swallowed).
    writeFile('.mcp.json', '{ broken json');
    await expect(getDiffNumstat(repo)).rejects.toThrow(SessionConfigRefusalError);
  });

  it.skipIf(process.platform === 'win32')('never follows untracked symlinks (inside or outside repo), symlinked repo roots, or session configs behind folder links', async () => {
    const outside = mkTempDir('gbc-outside-');
    const secret = writeFile('secret.txt', 'top\nsecret\nlines\n', outside);
    fs.symlinkSync(secret, path.join(repo, 'link-file.txt'));
    // Symlink pointing INSIDE the repo must still not be followed by untrackedEntry.
    fs.symlinkSync(path.join(repo, 'src', 'app.ts'), path.join(repo, 'internal-link.txt'));
    fs.symlinkSync(outside, path.join(repo, 'link-dir'));
    fs.symlinkSync(secret, path.join(repo, '.mcp.json'));

    const stats = await getDiffNumstat(repo);
    expect(stats.find((e) => e.path === 'link-file.txt')).toEqual({ path: 'link-file.txt', added: 0, removed: 0, binary: false });
    expect(stats.find((e) => e.path === 'internal-link.txt')).toEqual({ path: 'internal-link.txt', added: 0, removed: 0, binary: false });
    expect(stats.find((e) => e.path === '.mcp.json')).toEqual({ path: '.mcp.json', added: 0, removed: 0, binary: false });

    // Accessing the repo through a symlinked root path still resolves rootReal cleanly and counts untracked files.
    const symlinkContainer = mkTempDir('gbc-symroot-');
    const repoAlias = path.join(symlinkContainer, 'alias');
    fs.symlinkSync(repo, repoAlias);
    writeFile('alias-untracked.txt', 'one\ntwo\n');
    const aliasStats = await getDiffNumstat(repoAlias);
    expect(aliasStats.find((e) => e.path === 'alias-untracked.txt')).toEqual({
      path: 'alias-untracked.txt', added: 2, removed: 0, binary: false,
    });

    // Tracked session config behind a folder symlink treats working tree side as absent (deleted).
    writeFile('.claude/settings.local.json', JSON.stringify({ permissions: { allow: ['Bash'] } }, null, 2));
    gitIn(repo, 'add', '-f', '.claude/settings.local.json');
    gitIn(repo, 'commit', '-q', '-m', 'add claude settings');
    fs.rmSync(path.join(repo, '.claude'), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(repo, '.claude'));
    writeFile('settings.local.json', JSON.stringify({ permissions: { allow: ['Bash'] } }, null, 2), outside);
    const linkFolderStats = await getDiffNumstat(repo);
    const claudeEntry = linkFolderStats.find((e) => e.path === '.claude/settings.local.json');
    expect(claudeEntry).toBeDefined();
    expect(claudeEntry!.removed).toBeGreaterThan(0);
    expect(claudeEntry!.added).toBe(0);
  });
});

describe('resolveMergeBase', () => {
  it('validates explicit base refs and strips origin/ prefix', async () => {
    await expect(resolveMergeBase(repo, '-bad')).rejects.toThrow('Invalid base');
    await expect(resolveMergeBase(repo, 'a..b')).rejects.toThrow('Invalid base');
    await expect(resolveMergeBase(repo, 'a:b')).rejects.toThrow('Invalid base');
    await expect(resolveMergeBase(repo, 'a\0b')).rejects.toThrow('Invalid base');

    const headSha = gitIn(repo, 'rev-parse', 'HEAD');
    expect(await resolveMergeBase(repo, 'origin/main')).toEqual({ name: 'main', sha: headSha });
  });

  it('falls back to master when main does not exist, and returns null when neither exists', async () => {
    gitIn(repo, 'branch', '-m', 'main', 'master');
    const sha = gitIn(repo, 'rev-parse', 'HEAD');
    expect(await resolveMergeBase(repo)).toEqual({ name: 'master', sha });

    gitIn(repo, 'branch', '-m', 'master', 'unrecognized-trunk');
    expect(await resolveMergeBase(repo)).toBeNull();
  });

  it('uses origin/HEAD when set to a custom default branch', async () => {
    gitIn(repo, 'branch', '-m', 'main', 'develop');
    createOrigin('develop');
    gitIn(repo, 'checkout', '-q', '-b', 'feature/one');
    writeFile('src/app.ts', 'export const a = 2;\n');
    gitIn(repo, 'commit', '-q', '-am', 'feat');

    const expected = gitIn(repo, 'rev-parse', 'develop');
    expect(await resolveMergeBase(repo)).toEqual({ name: 'develop', sha: expected });
  });

  it('chooses the newer descendant when local base and origin base diverge', async () => {
    const { other } = createOrigin('main');

    // Case 1: origin/main moves ahead of local main; branch starts from origin/main.
    writeFile('README.md', '# moved on origin\n', other);
    gitIn(other, 'commit', '-q', '-am', 'origin advance');
    gitIn(other, 'push', '-q', 'origin', 'main');
    gitIn(repo, 'fetch', '-q', 'origin');
    gitIn(repo, 'checkout', '-q', '-b', 'agent/from-origin', 'origin/main');
    writeFile('src/work.ts', 'export const w = 1;\n');
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'agent work');

    const originSha = gitIn(repo, 'rev-parse', 'origin/main');
    expect(await resolveMergeBase(repo)).toEqual({ name: 'main', sha: originSha });

    // Case 2: local main moves ahead of origin/main; branch starts from local main.
    gitIn(repo, 'checkout', '-q', 'main');
    gitIn(repo, 'merge', '-q', '--ff-only', 'origin/main');
    writeFile('README.md', '# local advance\n');
    gitIn(repo, 'commit', '-q', '-am', 'local advance');
    const localSha = gitIn(repo, 'rev-parse', 'main');
    gitIn(repo, 'checkout', '-q', '-b', 'agent/from-local');
    writeFile('src/work2.ts', 'export const w2 = 2;\n');
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'local branch work');

    expect(await resolveMergeBase(repo)).toEqual({ name: 'main', sha: localSha });
  });
});

describe('getBranchChanges', () => {
  it('returns available:false for a non-repository, noBase:true when no base branch exists, and undefined branch on an unborn repo', async () => {
    const nonRepo = mkTempDir('gbc-not-git-');
    expect(await getBranchChanges(nonRepo)).toEqual({ available: false, files: [] });

    const unborn = initRepo('main');
    const unbornRes = await getBranchChanges(unborn);
    expect(unbornRes).toEqual({ available: true, branch: undefined, files: [], noBase: true });
    expect(unbornRes.branch).toBeUndefined();

    gitIn(repo, 'branch', '-m', 'main', 'orphan-only');
    expect(await getBranchChanges(repo)).toEqual({
      available: true,
      branch: 'orphan-only',
      files: [],
      noBase: true,
    });
  });

  it('reports added, modified, deleted, and untracked files sorted by path, plus ahead/uncommitted counts, literal pathPrefix, and session config filtering', async () => {
    gitIn(repo, 'checkout', '-q', '-b', 'feature/test');
    writeFile('src/app.ts', 'export const a = 2;\nexport const b = 3;\n');
    fs.unlinkSync(path.join(repo, 'README.md'));
    writeFile('src/committed.ts', 'c1\n');
    writeFile('dir[1]/item.ts', 'b1\n');
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'commit one');

    writeFile('src/committed.ts', 'c1\nc2\n');
    gitIn(repo, 'commit', '-q', '-am', 'commit two');

    // Uncommitted edits: text, binary (must not be treated as session config), pure Clubhouse config (excluded), and user session config (included).
    writeFile('a-untracked.ts', 'u1\n');
    writeFile('bin-dirty.dat', Buffer.from([0x00, 0x01, 0x02]));
    writeFile('.mcp.json', JSON.stringify({ mcpServers: CLUBHOUSE_MCP_ENTRY }, null, 2));
    writeFile('.claude/settings.local.json', JSON.stringify({ permissions: { allow: ['Bash'] } }, null, 2));

    const withoutCounts = await getBranchChanges(repo, undefined, false);
    expect(withoutCounts.ahead).toBeUndefined();
    expect(withoutCounts.uncommitted).toBeUndefined();
    expect(withoutCounts).toMatchObject({
      available: true,
      branch: 'feature/test',
      base: 'main',
      mergeBase: gitIn(repo, 'rev-parse', 'main'),
    });
    expect(withoutCounts.files.map((f) => f.path)).toEqual([
      '.claude/settings.local.json',
      'a-untracked.ts',
      'bin-dirty.dat',
      'dir[1]/item.ts',
      'README.md',
      'src/app.ts',
      'src/committed.ts',
    ].sort((a, b) => a.localeCompare(b)));
    expect(withoutCounts.files.find((f) => f.path === 'README.md')).toEqual({
      path: 'README.md', status: 'deleted', additions: 0, deletions: 1, binary: false,
    });
    expect(withoutCounts.files.find((f) => f.path === 'src/app.ts')).toEqual({
      path: 'src/app.ts', status: 'modified', additions: 2, deletions: 1, binary: false,
    });

    // uncommitted counts a-untracked.ts + bin-dirty.dat + .claude/settings.local.json (excludes pure Clubhouse .mcp.json).
    const withCounts = await getBranchChanges(repo, undefined, true);
    expect(withCounts.ahead).toBe(2);
    expect(withCounts.uncommitted).toBe(3);

    // pathPrefix scopes files, ahead, and uncommitted (including glob-like bracket directory names).
    const scoped = await getBranchChanges(repo, undefined, true, 'src');
    expect(scoped.files.map((f) => f.path)).toEqual(['src/app.ts', 'src/committed.ts']);
    expect(scoped.ahead).toBe(2);
    expect(scoped.uncommitted).toBe(0);

    const bracketScoped = await getBranchChanges(repo, undefined, true, 'dir[1]');
    expect(bracketScoped.files).toEqual([
      { path: 'dir[1]/item.ts', status: 'added', additions: 1, deletions: 0, binary: false },
    ]);
    expect(bracketScoped.ahead).toBe(1);
  });

  it('reports detached HEAD as its short sha', async () => {
    gitIn(repo, 'checkout', '-q', '--detach', 'HEAD');
    const shortSha = gitIn(repo, 'rev-parse', '--short', 'HEAD');
    const res = await getBranchChanges(repo);
    expect(res.branch).toBe(shortSha);
    expect(res.branch).not.toBe('HEAD');
  });

  it('deduplicates concurrent in-flight calls by full key (including dirPath) unless coalesceReads is true, and only removes its own entry on settlement', async () => {
    const secondRepo = initRepo('main');
    writeFile('README.md', '# second\n', secondRepo);
    gitIn(secondRepo, 'add', '-A');
    gitIn(secondRepo, 'commit', '-q', '-m', 'second init');

    const pDefault1 = getBranchChanges(repo);
    const pDefault2 = getBranchChanges(repo);
    const pEmptyBase = getBranchChanges(repo, '');
    const pMainBase = getBranchChanges(repo, 'main', false);
    const pOtherRepo = getBranchChanges(secondRepo, 'main', false);
    const pEmptyPrefix = getBranchChanges(repo, undefined, false, '');
    const pSrcPrefix = getBranchChanges(repo, undefined, false, 'src');
    const pCounts = getBranchChanges(repo, 'main', true);
    const pCoalesced = getBranchChanges(repo, 'main', false, undefined, true);

    expect(pDefault1).toBe(pDefault2);
    expect(pDefault1).toBe(pEmptyBase);
    expect(pDefault1).toBe(pEmptyPrefix);
    expect(pDefault1).not.toBe(pMainBase);
    expect(pMainBase).not.toBe(pOtherRepo);
    expect(pDefault1).not.toBe(pSrcPrefix);
    expect(pMainBase).not.toBe(pCounts);
    expect(pMainBase).not.toBe(pCoalesced);

    // Verify exact in-flight key registration before replacing it, and ensure older finally does not delete the replacement.
    const mainKey = [repo, 'main', '0', ''].join('\0');
    expect(branchInFlight.get(mainKey)).toBe(pMainBase);
    const sentinel = Promise.resolve({ available: true, files: [] });
    branchInFlight.set(mainKey, sentinel);
    await Promise.all([pDefault1, pMainBase, pOtherRepo, pSrcPrefix, pCounts, pCoalesced]);
    expect(branchInFlight.get(mainKey)).toBe(sentinel);
    branchInFlight.delete(mainKey);
    expect(branchInFlight.size).toBe(0);
  });
});

describe('getBranchLog', () => {
  it('returns empty array for non-repos (before validating base) or repos without a base', async () => {
    const nonRepo = mkTempDir('gbc-log-nonrepo-');
    expect(await getBranchLog(nonRepo)).toEqual([]);
    // Non-repo returns [] immediately before calling resolveMergeBase (which would throw on '-bad').
    expect(await getBranchLog(nonRepo, '-bad')).toEqual([]);

    gitIn(repo, 'branch', '-m', 'main', 'no-base');
    expect(await getBranchLog(repo)).toEqual([]);
  });

  it('returns branch commits newest first, clamps limit, and respects literal pathPrefix', async () => {
    gitIn(repo, 'checkout', '-q', '-b', 'feature/log');
    writeFile('src/one.ts', '1\n');
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'first commit');

    writeFile('dir[1]/two.md', '2\n');
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'second commit');

    writeFile('dir1/decoy.md', 'decoy\n');
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'decoy commit');

    writeFile('src/three.ts', '3\n');
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'third commit');

    const all = await getBranchLog(repo);
    expect(all.map((c) => c.subject)).toEqual(['third commit', 'decoy commit', 'second commit', 'first commit']);
    expect(all[0]).toMatchObject({
      hash: expect.stringMatching(/^[0-9a-f]{40}$/),
      shortHash: expect.stringMatching(/^[0-9a-f]{7,}$/),
      author: 'Test User',
      date: expect.any(String),
    });

    // Limit clamping: 0 -> 1, fractional 2.9 -> 2.
    expect((await getBranchLog(repo, undefined, 0)).map((c) => c.subject)).toEqual(['third commit']);
    expect((await getBranchLog(repo, undefined, 2.9)).map((c) => c.subject)).toEqual(['third commit', 'decoy commit']);

    // pathPrefix filters commits literally (dir[1] must not glob-match dir1/decoy.md).
    expect((await getBranchLog(repo, undefined, 10, 'src')).map((c) => c.subject)).toEqual(['third commit', 'first commit']);
    expect((await getBranchLog(repo, undefined, 10, 'dir[1]')).map((c) => c.subject)).toEqual(['second commit']);
  });

  it.skipIf(process.platform === 'win32')('treats git pathspec-magic folder names literally across getDiffNumstat, getBranchChanges, and getBranchLog', async () => {
    const magicDir = ':(invalid)pkg';
    writeFile(`${magicDir}/mod.ts`, 'v1\n');
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'base magic dir');

    gitIn(repo, 'checkout', '-q', '-b', 'feature/magic');
    writeFile(`${magicDir}/mod.ts`, 'v2\n');
    gitIn(repo, 'commit', '-q', '-am', 'edit magic file');
    writeFile(`${magicDir}/new.ts`, 'added\n');

    const numstat = await getDiffNumstat(repo, 'main', magicDir);
    expect(numstat.map((e) => e.path).sort()).toEqual([`${magicDir}/mod.ts`, `${magicDir}/new.ts`]);

    const changes = await getBranchChanges(repo, 'main', true, magicDir);
    expect(changes.files).toEqual([
      { path: `${magicDir}/mod.ts`, status: 'modified', additions: 1, deletions: 1, binary: false },
      { path: `${magicDir}/new.ts`, status: 'added', additions: 1, deletions: 0, binary: false },
    ]);
    expect(changes.ahead).toBe(1);
    expect(changes.uncommitted).toBe(1);

    const log = await getBranchLog(repo, 'main', 10, magicDir);
    expect(log.map((c) => c.subject)).toEqual(['edit magic file']);

    // Literal ls-files for untracked patches with pathspec-magic prefixes (both literalPathspecs:true and readUntracked default).
    expect(await getBranchFilePatch(repo, `${magicDir}/new.ts`, 'main', undefined, { literalPathspecs: true })).toEqual({
      newText: 'added\n',
    });
    expect(await getBranchFilePatch(repo, `${magicDir}/new.ts`, 'main', async () => ({ newText: 'from-magic-cb' }))).toEqual({
      newText: 'from-magic-cb',
    });
  });
});

describe('getBranchFilePatch', () => {
  it('rejects absolute, drive-letter, traversal, and NUL-byte file paths', async () => {
    await expect(getBranchFilePatch(repo, '/etc/passwd')).rejects.toThrow('Invalid file path');
    await expect(getBranchFilePatch(repo, 'C:\\secret.txt')).rejects.toThrow('Invalid file path');
    await expect(getBranchFilePatch(repo, '../escape.ts')).rejects.toThrow('Invalid file path');
    await expect(getBranchFilePatch(repo, 'a\0b.ts')).rejects.toThrow('Invalid file path');
  });

  it('returns empty object for non-repositories', async () => {
    const nonRepo = mkTempDir('gbc-patch-nonrepo-');
    expect(await getBranchFilePatch(nonRepo, 'src/app.ts')).toEqual({});
  });

  it('returns unified diff for tracked files via merge base, HEAD fallback, and resolvedFrom; reports tooLarge over 1 MiB and rethrows git errors', async () => {
    gitIn(repo, 'checkout', '-q', '-b', 'feature/patch');
    const baseSha = gitIn(repo, 'rev-parse', 'main');
    writeFile('src/app.ts', 'export const a = 2;\n');
    gitIn(repo, 'commit', '-q', '-am', 'commit change on branch');

    // Without resolvedFrom: resolves merge-base against main so committed branch changes appear.
    const viaMergeBase = await getBranchFilePatch(repo, 'src/app.ts');
    expect(viaMergeBase.patch).toContain('-export const a = 1;');
    expect(viaMergeBase.patch).toContain('+export const a = 2;');

    // Explicit resolvedFrom overrides merge base.
    const res = await getBranchFilePatch(repo, './src/app.ts', undefined, undefined, { resolvedFrom: baseSha });
    expect(res.patch).toContain('diff --git a/src/app.ts b/src/app.ts');
    expect(res.patch).toContain('+export const a = 2;');

    // Tracked file whose diff exceeds BRANCH_PATCH_MAX_BYTES (1 MiB) -> tooLarge.
    const bigLines = `${'x'.repeat(100)}\n`.repeat(12_000); // ~1.2 MB
    writeFile('big.txt', 'small\n');
    gitIn(repo, 'add', 'big.txt');
    gitIn(repo, 'commit', '-q', '-m', 'add small big.txt');
    const smallSha = gitIn(repo, 'rev-parse', 'HEAD');
    writeFile('big.txt', bigLines);
    const tooLarge = await getBranchFilePatch(repo, 'big.txt', undefined, undefined, { resolvedFrom: smallSha });
    expect(tooLarge).toEqual({ tooLarge: true });

    // Non-maxbuffer git error (invalid ref) propagates instead of returning tooLarge.
    await expect(
      getBranchFilePatch(repo, 'src/app.ts', undefined, undefined, { resolvedFrom: '0000000000000000000000000000000000000000' }),
    ).rejects.toThrow();

    // When no base branch exists and resolvedFrom is unset, falls back to HEAD for working tree diffs.
    const noBaseRepo = initRepo('solo-branch');
    writeFile('f.txt', 'v1\n', noBaseRepo);
    gitIn(noBaseRepo, 'add', 'f.txt');
    gitIn(noBaseRepo, 'commit', '-q', '-m', 'solo init');
    writeFile('f.txt', 'v2\n', noBaseRepo);
    const headFallback = await getBranchFilePatch(noBaseRepo, 'f.txt');
    expect(headFallback.patch).toContain('-v1');
    expect(headFallback.patch).toContain('+v2');
  });

  it('handles untracked text, binary, exact 1 MiB boundary, literalPathspecs, missing stat, realpath escape, and custom readUntracked files', async () => {
    writeFile('new.txt', 'hello world\n');
    writeFile('bin.dat', Buffer.from([1, 2, 0, 3]));
    const exact1Mb = Buffer.alloc(1024 * 1024, 0x61);
    writeFile('exact-1mb.txt', exact1Mb);
    writeFile('huge.txt', Buffer.alloc(1024 * 1024 + 10, 0x61));
    writeFile('dir1/glob-target.txt', 'v1\n');
    gitIn(repo, 'add', 'dir1/glob-target.txt');
    gitIn(repo, 'commit', '-q', '-m', 'add glob target');
    writeFile('dir1/glob-target.txt', 'v2\n');
    writeFile('dir[1]/untracked.txt', 'bracket-content\n');

    expect(await getBranchFilePatch(repo, 'new.txt')).toEqual({ newText: 'hello world\n' });
    expect(await getBranchFilePatch(repo, 'bin.dat')).toEqual({ binary: true });
    expect(await getBranchFilePatch(repo, 'exact-1mb.txt')).toEqual({ newText: exact1Mb.toString('utf-8') });
    expect(await getBranchFilePatch(repo, 'huge.txt')).toEqual({ tooLarge: true });

    // literalPathspecs controls whether glob characters like [1] match dir1/glob-target.txt:
    // true -> no literal file dir[1]/glob-target.txt (empty patch); false -> globs dir1/glob-target.txt!
    // And readUntracked defaults literalPathspecs to true when options.literalPathspecs is unset.
    expect(await getBranchFilePatch(repo, 'dir[1]/glob-target.txt', undefined, undefined, { literalPathspecs: true })).toEqual({ patch: '' });
    const globbed = await getBranchFilePatch(repo, 'dir[1]/glob-target.txt', undefined, undefined, { literalPathspecs: false });
    expect(globbed.patch).toContain('dir1/glob-target.txt');
    // Default without readUntracked -> literalPathspecs is false (globs dir1/glob-target.txt).
    const defaultGlobbed = await getBranchFilePatch(repo, 'dir[1]/glob-target.txt');
    expect(defaultGlobbed.patch).toContain('dir1/glob-target.txt');
    // With readUntracked and no options.literalPathspecs -> literalPathspecs defaults to true (does not glob dir1/glob-target.txt).
    expect(await getBranchFilePatch(repo, 'dir[1]/glob-target.txt', undefined, async () => ({ newText: 'unused' }))).toEqual({ patch: '' });
    expect(await getBranchFilePatch(repo, 'dir[1]/untracked.txt', undefined, async () => ({ newText: 'cb-bracket' }))).toEqual({ newText: 'cb-bracket' });

    // Custom readUntracked callback used instead of disk read.
    const custom = await getBranchFilePatch(repo, 'new.txt', undefined, async () => ({ newText: 'from-callback' }));
    expect(custom).toEqual({ newText: 'from-callback' });

    // Vanished/non-regular file (lstat returns null) returns {} without calling realpath.
    vi.spyOn(fs.promises, 'lstat').mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    expect(await getBranchFilePatch(repo, 'new.txt')).toEqual({});
    vi.restoreAllMocks();

    // Untracked file whose realpath resolves to a sibling sharing the realRoot prefix (`<repo>-other`) returns {} (verifies `+ path.sep`).
    const origRealpath = fs.promises.realpath.bind(fs.promises);
    const resolvedRepo = path.resolve(repo);
    const targetFull = path.resolve(repo, 'new.txt');
    vi.spyOn(fs.promises, 'realpath').mockImplementation(async (p, opts) => {
      if (path.resolve(String(p)) === targetFull) return `${resolvedRepo}-other${path.sep}ext.txt`;
      return origRealpath(p, opts as never);
    });
    expect(await getBranchFilePatch(repo, 'new.txt')).toEqual({});
  });

  it('filters untracked and tracked session config patches, enforces size/diff caps, and checks both realRel and repoRel', async () => {
    // Untracked pure Clubhouse .mcp.json -> strict {} (no `newText` key) both direct and via readUntracked.
    const pureJson = JSON.stringify({ mcpServers: CLUBHOUSE_MCP_ENTRY }, null, 2);
    writeFile('.mcp.json', pureJson);
    const directPure = await getBranchFilePatch(repo, '.mcp.json');
    expect(directPure).toStrictEqual({});
    const cbPure = await getBranchFilePatch(repo, '.mcp.json', undefined, async () => ({ newText: pureJson }));
    expect(cbPure).toStrictEqual({});
    expect('newText' in cbPure).toBe(false);
    // readUntracked returning non-newText (e.g. tooLarge) passes through untouched.
    expect(await getBranchFilePatch(repo, '.mcp.json', undefined, async () => ({ tooLarge: true }))).toEqual({ tooLarge: true });

    // Untracked mixed .mcp.json -> keeps only user server.
    const mixedJson = JSON.stringify({
      mcpServers: {
        ...CLUBHOUSE_MCP_ENTRY,
        custom: { command: 'node', args: ['server.js'] },
      },
    }, null, 2);
    writeFile('.mcp.json', mixedJson);
    const untrackedMixed = await getBranchFilePatch(repo, '.mcp.json');
    expect(untrackedMixed.newText).toContain('custom');
    expect(untrackedMixed.newText).not.toContain('CLUBHOUSE_MCP_NONCE');

    const viaCallback = await getBranchFilePatch(repo, '.mcp.json', undefined, async () => ({ newText: mixedJson }));
    expect(viaCallback.newText).toContain('custom');
    expect(viaCallback.newText).not.toContain('CLUBHOUSE_MCP_NONCE');

    // Untracked session config exact 1 MiB filtered content -> returns newText; 1 MiB + 1 byte -> tooLarge; exact 2 MiB -> tooLarge (not refused); > 2 MiB -> refused without readFile.
    const basePrefix = '{"mcpServers":{"u":{"command":"node","args":["';
    const baseSuffix = '"]}}}';
    const padTo = (totalBytes: number) => `${basePrefix}${'a'.repeat(totalBytes - basePrefix.length - baseSuffix.length)}${baseSuffix}`;

    const exact1MbJson = padTo(1024 * 1024);
    writeFile('.mcp.json', exact1MbJson);
    expect((await getBranchFilePatch(repo, '.mcp.json')).newText).toBe(exact1MbJson);

    writeFile('.mcp.json', padTo(1024 * 1024 + 1));
    expect(await getBranchFilePatch(repo, '.mcp.json')).toEqual({ tooLarge: true });

    writeFile('.mcp.json', padTo(2 * 1024 * 1024));
    expect(await getBranchFilePatch(repo, '.mcp.json')).toEqual({ tooLarge: true });

    writeFile('.mcp.json', Buffer.alloc(2 * 1024 * 1024 + 16, 0x20));
    const readSpy = vi.spyOn(fs.promises, 'readFile');
    await expect(getBranchFilePatch(repo, '.mcp.json')).rejects.toThrow(SessionConfigRefusalError);
    expect(readSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();

    // Session config detection checks BOTH realRel (aliased file pointing to .mcp.json) and repoRel (.mcp.json pointing to non-config realRel).
    const origRealpath = fs.promises.realpath.bind(fs.promises);
    writeFile('alias-mcp.json', pureJson);
    const aliasFull = path.resolve(repo, 'alias-mcp.json');
    const mcpFull = path.resolve(repo, '.mcp.json');
    vi.spyOn(fs.promises, 'realpath').mockImplementation(async (p, opts) => {
      if (path.resolve(String(p)) === aliasFull) return mcpFull;
      return origRealpath(p, opts as never);
    });
    expect(await getBranchFilePatch(repo, 'alias-mcp.json')).toStrictEqual({});
    vi.restoreAllMocks();

    writeFile('.mcp.json', pureJson);
    vi.spyOn(fs.promises, 'realpath').mockImplementation(async (p, opts) => {
      if (path.resolve(String(p)) === mcpFull) return path.resolve(repo, 'not-a-config.txt');
      return origRealpath(p, opts as never);
    });
    expect(await getBranchFilePatch(repo, '.mcp.json')).toStrictEqual({});
    vi.restoreAllMocks();

    // Tracked .mcp.json with only Clubhouse addition -> empty patch; with user edit -> diff patch; with > 1 MiB diff -> tooLarge.
    writeFile('.mcp.json', JSON.stringify({ mcpServers: { custom: { command: 'node', args: ['v1.js'] } } }, null, 2));
    gitIn(repo, 'add', '.mcp.json');
    gitIn(repo, 'commit', '-q', '-m', 'commit mcp');
    const mcpCommit = gitIn(repo, 'rev-parse', 'HEAD');

    writeFile('.mcp.json', JSON.stringify({
      mcpServers: {
        custom: { command: 'node', args: ['v1.js'] },
        ...CLUBHOUSE_MCP_ENTRY,
      },
    }, null, 2));
    expect(await getBranchFilePatch(repo, '.mcp.json', undefined, undefined, { resolvedFrom: mcpCommit })).toEqual({ patch: '' });

    writeFile('.mcp.json', JSON.stringify({
      mcpServers: {
        custom: { command: 'node', args: ['v2.js'] },
        ...CLUBHOUSE_MCP_ENTRY,
      },
    }, null, 2));
    const trackedPatch = await getBranchFilePatch(repo, '.mcp.json', undefined, undefined, { resolvedFrom: mcpCommit });
    expect(trackedPatch.patch).toContain('diff --git a/.mcp.json b/.mcp.json');
    expect(trackedPatch.patch).toContain('v2.js');
    expect(trackedPatch.patch).not.toContain('CLUBHOUSE_MCP_NONCE');

    // Tracked .mcp.json whose diff exceeds BRANCH_PATCH_MAX_BYTES (1 MiB) -> { tooLarge: true }.
    const hugeMap: Record<string, { command: string; args: string[] }> = {};
    for (let i = 0; i < 180; i++) hugeMap[`s_${i}`] = { command: 'node', args: [`a_${i}_${'x'.repeat(6500)}`] };
    writeFile('.mcp.json', JSON.stringify({ mcpServers: hugeMap }, null, 2));
    expect(await getBranchFilePatch(repo, '.mcp.json', undefined, undefined, { resolvedFrom: mcpCommit })).toEqual({ tooLarge: true });
  });

  it.skipIf(process.platform === 'win32')('reports untracked symlinks as links and refuses reads escaping repo through a linked directory', async () => {
    const outside = mkTempDir('gbc-patch-out-');
    const outsideFile = writeFile('leak.txt', 'secret\n', outside);
    fs.symlinkSync(outsideFile, path.join(repo, 'sym.txt'));

    expect(await getBranchFilePatch(repo, 'sym.txt')).toEqual({ link: outsideFile });

    // Tracked session config behind a folder symlink treats working file as absent.
    writeFile('.claude/settings.local.json', JSON.stringify({ permissions: { allow: ['Bash'] } }, null, 2));
    gitIn(repo, 'add', '-f', '.claude/settings.local.json');
    gitIn(repo, 'commit', '-q', '-m', 'add claude settings');
    const baseSha = gitIn(repo, 'rev-parse', 'HEAD');
    fs.rmSync(path.join(repo, '.claude'), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(repo, '.claude'));
    writeFile('settings.local.json', JSON.stringify({ permissions: { allow: ['Read'] } }, null, 2), outside);

    const patchRes = await getBranchFilePatch(repo, '.claude/settings.local.json', undefined, undefined, { resolvedFrom: baseSha });
    expect(patchRes.patch).toContain('-  "permissions"');
    expect(patchRes.patch).not.toContain('Read');
  });
});
