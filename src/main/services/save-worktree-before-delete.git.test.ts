/** What the save before deletion refuses, with real Git. A refusal because of a session config file leaves the branch, the index and every file as they were. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { copyGitFixture, GIT_FIXTURE_FORMAT } from '../../../test/git-fixture';
import { removeTestTempDirSync } from '../../../test/temp-dir';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import type { DurableAgentConfig } from '../../shared/types';
import { MAX_SESSION_CONFIG_BYTES } from './clubhouse-session-config';
import { assertNoUnpushedSessionConfigCommits, assertTreeSessionConfigClassifiable, saveWorktreeBeforeDelete } from './save-worktree-before-delete';

const ENV = { GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
const MINE = JSON.stringify({ mcpServers: { mine: { command: 'npx', args: ['-y', '@example/user-mcp'] } } }, null, 2);
const CLUBHOUSE_SERVER = {
  command: 'node',
  args: ['/Applications/Clubhouse.app/Contents/Resources/bridge/clubhouse-mcp-bridge.js'],
  env: { CLUBHOUSE_MCP_FALLBACK_PORT: '41234', CLUBHOUSE_MCP_FALLBACK_AGENT_ID: 'durable_1_saver', CLUBHOUSE_HOOK_NONCE: 'synthetic-token' },
};
const CLUBHOUSES = JSON.stringify({ mcpServers: { clubhouse: CLUBHOUSE_SERVER } }, null, 2);
/** What Clubhouse leaves of a file it wrote over once the agent stops. */
const EMPTIED = JSON.stringify({ mcpServers: {} }, null, 2);
const BOTH = JSON.stringify({ mcpServers: { ...JSON.parse(MINE).mcpServers, clubhouse: CLUBHOUSE_SERVER } }, null, 2);

let base: string;
let wt: string;
const agent = { id: 'durable_1_saver', name: 'saver', branch: 'work', branchOwned: true } as DurableAgentConfig;
const git = (...args: string[]) => execFileSync('git', args, { cwd: wt, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (rel: string, content: string) => { fs.mkdirSync(path.dirname(path.join(wt, rel)), { recursive: true }); fs.writeFileSync(path.join(wt, rel), content); };
const commit = (message: string) => { git('add', '-A'); git('commit', '-q', '-m', message); };
const files = () => Object.fromEntries((fs.readdirSync(wt, { recursive: true }) as string[]).filter(name => name.split(path.sep)[0] !== '.git' && fs.lstatSync(path.join(wt, name)).isFile())
  .map(name => [name, fs.readFileSync(path.join(wt, name), 'base64')]));
const state = () => ({ head: git('rev-parse', 'HEAD'), index: git('ls-files', '--stage'), status: git('status', '--porcelain'), files: files() });
const save = (over: Partial<DurableAgentConfig> = {}) => saveWorktreeBeforeDelete(wt, { ...agent, ...over }, { commitMessage: 'Save work' });

/** The save is refused for `reason`, and nothing about the repository changed. */
async function refuses(reason: string, relPath: string) {
  const before = state();
  await expect(save()).rejects.toMatchObject({ name: 'SessionConfigRefusalError', reason, relPath });
  expect(state()).toEqual(before);
}

beforeAll(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-save-before-delete-'));
  const config = path.join(base, 'gitconfig');
  fs.writeFileSync(config, '[core]\n\tautocrlf = false\n[commit]\n\tgpgsign = false\n');
  for (const [key, value] of Object.entries({ ...ENV, GIT_CONFIG_GLOBAL: config, XDG_CONFIG_HOME: base })) vi.stubEnv(key, value);
});
afterAll(() => { vi.unstubAllEnvs(); removeTestTempDirSync(base); });
beforeEach(async () => {
  wt = path.join(fs.mkdtempSync(path.join(base, 'case-')), 'repo');
  await copyGitFixture(wt, { files: { 'README.md': 'readme\n' }, message: 'Start' });
  git('branch', '-m', 'work');
});

describe('session config the save can not vouch for', () => {
  it('refuses a session config moved to another name, which would carry its token into the commit', async () => {
    write('.mcp.json', MINE); commit('Mine');
    git('mv', '.mcp.json', 'notes.json'); write('notes.json', BOTH);
    await refuses('session_config_renamed', 'notes.json');
  });

  it('saves a moved session config that holds only the user’s own servers', async () => {
    write('.mcp.json', MINE); commit('Mine');
    git('mv', '.mcp.json', 'notes.json');
    expect(await save()).toEqual({ committed: true, pushed: false });
    expect(git('ls-tree', '-r', '--name-only', 'HEAD')).toBe('README.md\nnotes.json');
    expect(git('show', 'HEAD:notes.json')).toBe(MINE);
  });

  it('refuses one left in conflict by a merge', async () => {
    write('.mcp.json', MINE); commit('Mine');
    git('checkout', '-q', '-b', 'other'); write('.mcp.json', MINE.replace('user-mcp', 'theirs')); commit('Theirs');
    git('checkout', '-q', 'work'); write('.mcp.json', MINE.replace('user-mcp', 'ours')); commit('Ours');
    expect(() => git('merge', '-q', 'other')).toThrow();
    await refuses('session_config_conflicted', '.mcp.json');
  });

  it('refuses one too large to check, on disk or staged', async () => {
    write('.mcp.json', ' '.repeat(MAX_SESSION_CONFIG_BYTES + 1));
    await refuses('session_config_too_large', '.mcp.json');
    git('add', '.mcp.json'); write('.mcp.json', MINE);
    await refuses('session_config_too_large', '.mcp.json');
  });

  it('refuses a folder with its name', async () => {
    write('.mcp.json', MINE); commit('Mine');
    fs.rmSync(path.join(wt, '.mcp.json')); fs.mkdirSync(path.join(wt, '.mcp.json'));
    await refuses('session_config_unsupported_type', '.mcp.json');
  });

  it.skipIf(process.platform === 'win32')('refuses a link, whether new or committed', async () => {
    write('elsewhere.json', MINE); fs.symlinkSync('elsewhere.json', path.join(wt, '.mcp.json'));
    await refuses('session_config_symlink', '.mcp.json');
    commit('Link');
    await expect(assertTreeSessionConfigClassifiable(wt, 'HEAD')).rejects.toMatchObject({ reason: 'session_config_unsupported_mode', relPath: '.mcp.json' });
    fs.rmSync(path.join(wt, '.mcp.json')); write('.mcp.json', MINE);
    await refuses('session_config_unsupported_mode', '.mcp.json');
  });

  it.skipIf(process.platform === 'win32').each(['inside', 'outside'])('saves a config folder replaced by a link to a folder %s the worktree', async (where) => {
    write('.claude/settings.local.json', '{"model":"opus"}'); commit('Settings');
    const target = where === 'inside' ? path.join(wt, 'shared') : path.join(fs.mkdtempSync(path.join(base, 'outside-')), 'claude');
    fs.renameSync(path.join(wt, '.claude'), target); fs.symlinkSync(where === 'inside' ? 'shared' : target, path.join(wt, '.claude'));
    expect(await save()).toEqual({ committed: true, pushed: false });
    expect(git('ls-tree', '-r', '--name-only', 'HEAD').split('\n')).toEqual(['.claude', 'README.md', ...(where === 'inside' ? ['shared/settings.local.json'] : [])]);
    expect(git('status', '--porcelain')).toBe('');
    expect(fs.readFileSync(path.join(target, 'settings.local.json'), 'utf-8')).toBe('{"model":"opus"}');
  });

  it.skipIf(process.platform === 'win32')('refuses Clubhouse’s entries moved to another folder behind a link', async () => {
    write('.github/mcp.json', MINE); commit('Mine');
    fs.renameSync(path.join(wt, '.github'), path.join(wt, 'shared')); fs.symlinkSync('shared', path.join(wt, '.github'));
    write('shared/mcp.json', BOTH);
    await refuses('session_config_renamed', '.github/mcp.json');
  });
});

describe('what the save does with the user’s own changes to session config', () => {
  it('keeps a deletion', async () => {
    write('.mcp.json', MINE); commit('Mine');
    fs.rmSync(path.join(wt, '.mcp.json'));
    expect(await save()).toEqual({ committed: true, pushed: false });
    expect(git('ls-tree', '-r', '--name-only', 'HEAD')).toBe('README.md');
  });

  it('takes a staged Clubhouse entry back out of the index, so nothing is left to commit', async () => {
    write('.mcp.json', MINE); commit('Mine');
    const head = git('rev-parse', 'HEAD');
    write('.mcp.json', BOTH); git('add', '.mcp.json');
    expect(await save()).toEqual({ committed: false, pushed: false });
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(git('diff', '--cached', '--name-only')).toBe('');
    expect(fs.readFileSync(path.join(wt, '.mcp.json'), 'utf-8')).toBe(BOTH);
  });

  it('commits the first work in a repository without commits, still without Clubhouse’s file', async () => {
    fs.rmSync(path.join(wt, '.git'), { recursive: true }); git('init', '-q'); git('checkout', '-q', '-b', 'work');
    write('.mcp.json', CLUBHOUSES); git('add', '.mcp.json');
    await expect(assertNoUnpushedSessionConfigCommits(wt)).resolves.toBeUndefined();
    expect(await save()).toEqual({ committed: true, pushed: false });
    expect(git('ls-tree', '-r', '--name-only', 'HEAD')).toBe('README.md');
  });
});

describe('a config file of the user’s own that Clubhouse wrote over', () => {
  const NEXT = MINE.replace('user-mcp', 'next');
  const inHead = () => git('ls-tree', '--name-only', 'HEAD').split('\n').includes('.mcp.json') ? git('show', 'HEAD:.mcp.json') : null;
  const LEFT = [['while the agent runs', CLUBHOUSES], ['after it stops', EMPTIED]];
  const noneGenerated = () => expect(git('log', '--format=', '-p')).not.toContain('synthetic-token');

  it.each([
    ['after an unfinished edit', MINE],
    ['because it starts with a byte order mark', `\ufeff${MINE}`],
    ['because their only server is named clubhouse', JSON.stringify({ mcpServers: { clubhouse: { command: 'node', args: ['./mine.js'] } } }, null, 2)],
  ].flatMap(([why, own]) => LEFT.map(([when, left]) => [why, when, own, left])))('is kept as committed %s, %s', async (_why, _when, own, left) => {
    write('.mcp.json', own); commit('Mine');
    const entry = git('ls-tree', 'HEAD', '.mcp.json');
    write('.mcp.json', left); write('work.txt', 'work\n');
    expect(await save()).toEqual({ committed: true, pushed: false, kept: ['.mcp.json'] });
    expect(git('show', '--format=', '--name-only', 'HEAD')).toBe('work.txt');
    expect(git('ls-tree', 'HEAD', '.mcp.json')).toBe(entry);
    expect(await save()).toEqual({ committed: false, pushed: false, kept: ['.mcp.json'] });
    noneGenerated();
  });

  it.each(([
    ['the staged version over HEAD’s', MINE, NEXT, NEXT],
    ['a new staged version', null, MINE, MINE],
    ['the user’s part of a staged version', null, BOTH, MINE],
    ['the user’s part of a staged change', MINE, BOTH.replace('user-mcp', 'next'), NEXT],
    ['HEAD’s version when only Clubhouse’s entries are staged', MINE, CLUBHOUSES, MINE],
  ] as [string, string | null, string, string][]).flatMap(([what, ...rest]) => LEFT.map(([when, left]) => [`${what}, ${when}`, ...rest, left] as [string, string | null, string, string, string])))('saves %s', async (_what, head, index, saved, left) => {
    if (head) { write('.mcp.json', head); commit('Mine'); }
    write('.mcp.json', index); git('add', '.mcp.json'); write('.mcp.json', `${left}\n`); write('work.txt', 'work\n');
    expect(await save()).toEqual({ committed: true, pushed: false, kept: ['.mcp.json'] });
    expect(inHead()).toBe(saved);
    noneGenerated();
  });

  it('keeps TOML that has nothing left', async () => {
    const own = '[mcp_servers.clubhouse]\ncommand = "node"\nargs = ["./mine.js"]\n';
    write('.codex/config.toml', own); commit('Mine'); write('.codex/config.toml', '');
    expect(await save()).toEqual({ committed: false, pushed: false, kept: ['.codex/config.toml'] });
    expect(git('show', 'HEAD:.codex/config.toml')).toBe(own.trim());
  });

  it.each(LEFT)('saves a file the user staged without entries, %s', async (_when, left) => {
    write('.mcp.json', MINE); commit('Mine');
    write('.mcp.json', EMPTIED); git('add', '.mcp.json'); write('.mcp.json', left);
    expect(await save()).toEqual({ committed: true, pushed: false });
    expect(inHead()).toBe(EMPTIED);
  });

  it.each(['skip-worktree', 'assume-unchanged'])('keeps it when it is marked %s and has nothing left', async (mark) => {
    write('.mcp.json', MINE); commit('Mine'); git('update-index', `--${mark}`, '.mcp.json'); write('.mcp.json', EMPTIED);
    expect(await save()).toEqual({ committed: false, pushed: false });
    expect(inHead()).toBe(MINE);
  });

  it.each([['only Clubhouse’s', CLUBHOUSES, null], ['the user’s own', MINE, MINE], ['both', BOTH, MINE]])('saves a file added by name only with %s entries', async (_what, content, saved) => {
    write('.mcp.json', content); git('add', '--intent-to-add', '.mcp.json'); write('work.txt', 'work\n');
    expect(git('status', '--porcelain', '.mcp.json')).toBe('A .mcp.json');
    expect(await save()).toEqual({ committed: true, pushed: false });
    expect(inHead()).toBe(saved);
    noneGenerated();
  });

  it('saves a deletion the user staged', async () => {
    write('.mcp.json', MINE); commit('Mine');
    git('rm', '-q', '--cached', '.mcp.json'); write('.mcp.json', CLUBHOUSES);
    expect(await save()).toEqual({ committed: true, pushed: false });
    expect(inHead()).toBeNull();
  });

  it('is still refused in a merge conflict', async () => {
    write('.mcp.json', MINE); commit('Mine');
    git('checkout', '-q', '-b', 'other'); write('.mcp.json', MINE.replace('user-mcp', 'theirs')); commit('Theirs');
    git('checkout', '-q', 'work'); write('.mcp.json', MINE.replace('user-mcp', 'ours')); commit('Ours');
    expect(() => git('merge', '-q', 'other')).toThrow();
    write('.mcp.json', CLUBHOUSES);
    await refuses('session_config_conflicted', '.mcp.json');
  });

  it.skipIf(process.platform === 'win32').each([true, false])('is still refused with a link staged in its place (committed before: %s)', async (committed) => {
    if (committed) { write('.mcp.json', MINE); commit('Mine'); fs.rmSync(path.join(wt, '.mcp.json')); }
    fs.symlinkSync('elsewhere.json', path.join(wt, '.mcp.json')); git('add', '.mcp.json');
    fs.rmSync(path.join(wt, '.mcp.json')); write('.mcp.json', CLUBHOUSES);
    await refuses('session_config_unsupported_mode', '.mcp.json');
  });
});

describe('a session config file that goes after git looked', () => {
  /** Removes `.mcp.json` when the save first looks at it on disk. */
  const goesWhenRead = () => {
    const file = path.join(wt, '.mcp.json');
    const lstat = fs.promises.lstat;
    return vi.spyOn(fs.promises, 'lstat').mockImplementation((async (target: fs.PathLike) => {
      if (target === file) fs.rmSync(file, { force: true });
      return lstat(target);
    }) as typeof fs.promises.lstat);
  };

  it.each([['new', false], ['tracked', true]])('takes Clubhouse’s staged entries out of a %s file', async (_state, tracked) => {
    if (tracked) { write('.mcp.json', MINE); commit('Mine'); }
    write('.mcp.json', tracked ? BOTH : CLUBHOUSES); git('add', '.mcp.json');
    write('.mcp.json', `${tracked ? BOTH : CLUBHOUSES}\n`); write('work.txt', 'work\n'); git('add', 'work.txt');
    expect(git('status', '--porcelain', '.mcp.json')).toBe(tracked ? 'MM .mcp.json' : 'AM .mcp.json');
    const spy = goesWhenRead();
    try {
      // A tracked file is then missing, which the check after the commit reports.
      if (tracked) await expect(save()).rejects.toThrow('1 change was still uncommitted');
      else expect(await save()).toEqual({ committed: true, pushed: false });
    } finally { spy.mockRestore(); }
    expect(git('show', '--format=', '--name-only', 'HEAD')).toBe('work.txt');
    expect(git('log', '--format=', '-p')).not.toContain('synthetic-token');
    if (tracked) expect(git('show', 'HEAD:.mcp.json')).toBe(MINE);
  });

  it('commits the user’s own staged version, then reports the missing file', async () => {
    write('.mcp.json', MINE); git('add', '.mcp.json'); write('.mcp.json', MINE.replace('user-mcp', 'next'));
    const spy = goesWhenRead();
    try { await expect(save()).rejects.toThrow('1 change was still uncommitted'); } finally { spy.mockRestore(); }
    expect(git('show', 'HEAD:.mcp.json')).toBe(MINE);
  });
});

describe('session config git left out of the worktree', () => {
  const committed = () => { write('in/a.txt', 'a\n'); write('out/.mcp.json', MINE); write('.mcp.json', MINE); commit('Folders'); };
  const kept = (rel: string) => expect(git('show', `HEAD:${rel}`)).toBe(MINE);

  it.each([true, false])('keeps files outside a sparse checkout (other changes: %s)', async (changes) => {
    committed(); git('sparse-checkout', 'set', '--cone', 'in');
    expect(fs.existsSync(path.join(wt, 'out'))).toBe(false);
    if (changes) write('in/a.txt', 'changed\n');
    expect(await save()).toEqual({ committed: changes, pushed: false });
    kept('out/.mcp.json'); kept('.mcp.json');
    if (changes) expect(git('show', '--format=', '--name-only', 'HEAD')).toBe('in/a.txt');
  });

  describe.each([['skip-worktree', 'session_config_skip_worktree_edit'], ['assume-unchanged', 'session_config_assume_unchanged_edit']])('and marked %s by hand', (mark, reason) => {
    const setMark = (rel: string) => git('update-index', `--${mark}`, rel);

    it('refuses the user’s own edit, says how to save it, and saves it once the mark is gone', async () => {
      const edit = MINE.replace('user-mcp', 'edited');
      committed(); setMark('.mcp.json'); write('.mcp.json', edit); write('in/a.txt', 'changed\n');
      expect(git('status', '--porcelain')).toBe('M in/a.txt');
      await refuses(reason, '.mcp.json');
      await expect(save()).rejects.toThrow(new RegExp(`"\\.mcp\\.json".*git update-index --no-${mark} -- \\.mcp\\.json\``));
      git('update-index', `--no-${mark}`, '.mcp.json');
      expect(await save()).toEqual({ committed: true, pushed: false });
      expect(git('show', 'HEAD:.mcp.json')).toBe(edit);
    });

    it('refuses the edit next to Clubhouse’s entries, on disk or staged', async () => {
      const edit = BOTH.replace('user-mcp', 'edited');
      committed(); setMark('.mcp.json'); write('.mcp.json', edit);
      await refuses(reason, '.mcp.json');
      git('update-index', `--no-${mark}`, '.mcp.json'); write('.mcp.json', BOTH); git('add', '.mcp.json'); setMark('.mcp.json'); write('.mcp.json', edit);
      await refuses(reason, '.mcp.json');
    });

    it('saves past the user’s own entries when Clubhouse’s are the only difference', async () => {
      committed(); setMark('.mcp.json'); write('.mcp.json', BOTH); write('in/a.txt', 'changed\n');
      expect(await save()).toEqual({ committed: true, pushed: false });
      expect(git('show', '--format=', '--name-only', 'HEAD')).toBe('in/a.txt');
      kept('.mcp.json');
    });

    it('saves past line endings git converts', async () => {
      write('.codex/config.toml', 'model = "o3"\n'); commit('Config'); git('config', 'core.autocrlf', 'true');
      setMark('.codex/config.toml'); write('.codex/config.toml', 'model = "o3"\r\n');
      expect(await save()).toEqual({ committed: false, pushed: false });
      write('.codex/config.toml', 'model = "o4"\r\n');
      await refuses(reason, '.codex/config.toml');
    });
  });

  it.each(['skip-worktree', 'assume-unchanged'].flatMap(mark => [[mark, 'missing', undefined], [mark, 'holding only Clubhouse’s entries', CLUBHOUSES]]))('keeps a file marked %s by hand and %s', async (mark, _state, content) => {
    committed(); git('update-index', `--${mark}`, '.mcp.json');
    if (content) write('.mcp.json', content); else fs.rmSync(path.join(wt, '.mcp.json'));
    write('in/a.txt', 'changed\n');
    expect(await save()).toEqual({ committed: true, pushed: false });
    kept('.mcp.json');
  });

  it.each([[['skip-worktree']], [['assume-unchanged']], [['skip-worktree', 'assume-unchanged']]])('keeps a staged version marked %s and still takes Clubhouse’s entries out of one', async (marks) => {
    committed();
    const next = MINE.replace('user-mcp', 'next');
    write('out/.mcp.json', next); write('.mcp.json', BOTH); git('add', '-A');
    for (const rel of ['out/.mcp.json', '.mcp.json']) { for (const mark of marks) git('update-index', `--${mark}`, rel); fs.rmSync(path.join(wt, rel)); }
    expect(await save()).toEqual({ committed: true, pushed: false });
    expect(git('show', 'HEAD:out/.mcp.json')).toBe(next); kept('.mcp.json');
    expect(git('status', '--porcelain')).toBe('');
  });

  it('refuses Clubhouse’s entries staged under another name and missing from disk', async () => {
    // Enough entries of the user's own that git still sees a rename.
    const many = Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f'].map(name => [name, JSON.parse(MINE).mcpServers.mine]));
    write('.mcp.json', JSON.stringify({ mcpServers: many }, null, 2)); commit('Many');
    git('mv', '.mcp.json', 'notes.json'); write('notes.json', JSON.stringify({ mcpServers: { ...many, clubhouse: CLUBHOUSE_SERVER } }, null, 2)); git('add', 'notes.json');
    expect(git('status', '--porcelain')).toBe('R  .mcp.json -> notes.json');
    git('update-index', '--skip-worktree', 'notes.json'); fs.rmSync(path.join(wt, 'notes.json'));
    await refuses('session_config_renamed', 'notes.json');
  });

  it('leaves out of git a file the user stopped tracking and ignored', async () => {
    committed(); git('rm', '-q', '--cached', '.mcp.json'); write('.gitignore', '/.mcp.json\n'); write('.mcp.json', BOTH);
    expect(await save()).toEqual({ committed: true, pushed: false });
    expect(git('ls-tree', '--name-only', 'HEAD').split('\n')).not.toContain('.mcp.json');
  });
});

describe('a branch that can not be pushed by its name', () => {
  it.each([['work:main', 'the branch name "work:main" can\'t be pushed'], ['--force', 'the branch name "--force" can\'t be pushed'], ['refs/heads/*', 'the branch name "refs/heads/*" can\'t be pushed'], [undefined, "the agent has no branch name that can't be pushed"]])('%s stops after the commit and sends nothing', async (branch, message) => {
    const remote = fs.mkdtempSync(path.join(base, 'remote-'));
    execFileSync('git', ['init', '-q', '--bare', GIT_FIXTURE_FORMAT, remote]); git('remote', 'add', 'origin', remote);
    write('work.txt', 'work\n');
    await expect(save({ branch })).rejects.toThrow(`The work is committed locally, but ${message}`);
    expect(git('show', 'HEAD:work.txt')).toBe('work');
    expect(git('ls-remote', 'origin')).toBe('');
  });
});
