/** Stage and Stage all with real Git: they stage what the status shows, and leave session config Clubhouse generated out of the index. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { copyGitFixture, GIT_FIXTURE_FORMAT } from '../../../test/git-fixture';
import { removeTestTempDirSync } from '../../../test/temp-dir';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { getBranchChanges, getBranchFilePatch, getCommitFileDiff, getDiffNumstat, getFileDiff, getGitInfo, showCommit, stage, stageAll } from './git-service';

const MINE = { command: 'npx', args: ['-y', '@example/user-mcp'] };
const GENERATED = {
  command: 'node',
  args: ['/Applications/Clubhouse.app/Contents/Resources/bridge/clubhouse-mcp-bridge.js'],
  env: { CLUBHOUSE_MCP_FALLBACK_PORT: '41234', CLUBHOUSE_MCP_FALLBACK_AGENT_ID: 'durable_1_stage', CLUBHOUSE_HOOK_NONCE: 'synthetic-stage-value' },
};
const json = (servers: Record<string, unknown>) => `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`;
const ONLY_MINE = json({ mine: MINE });
const ONLY_GENERATED = json({ clubhouse: GENERATED });
/** What Clubhouse leaves of a file it wrote over once the agent stops. */
const EMPTIED = JSON.stringify({ mcpServers: {} }, null, 2);
const BOTH = json({ mine: MINE, clubhouse: GENERATED });

let base: string;
let repo: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (rel: string, content: string) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), content); };
const read = (rel: string) => fs.readFileSync(path.join(repo, rel), 'utf-8');
const commit = (message: string) => { git('add', '-A'); git('commit', '-q', '-m', message); };
const staged = () => git('diff', '--cached', '--name-only').split('\n').filter(Boolean);
const objects = () => git('cat-file', '--batch-check=%(objectname)', '--batch-all-objects').split('\n').sort();
/** Commits `.mcp.json` as a link to `shared.json`, in a repository that checks links out as text files. */
const linkAsText = () => {
  git('config', 'core.symlinks', 'false');
  write('.mcp.json', 'shared.json');
  git('update-index', '--add', '--cacheinfo', `120000,${git('hash-object', '-w', '.mcp.json')},.mcp.json`);
  git('commit', '-q', '-m', 'Link');
  expect(git('status', '--porcelain')).toBe('');
};
const servers = (spec: string) => JSON.parse(git('show', spec)).mcpServers;

beforeEach(async () => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-stage-')));
  const config = path.join(base, 'gitconfig');
  fs.writeFileSync(config, '[core]\n\tautocrlf = false\n[commit]\n\tgpgsign = false\n[user]\n\tname = Test\n\temail = test@example.com\n');
  vi.stubEnv('GIT_CONFIG_GLOBAL', config); vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1'); vi.stubEnv('XDG_CONFIG_HOME', base);
  repo = path.join(base, 'repo');
  await copyGitFixture(repo, { files: { 'README.md': 'readme\n' }, message: 'Start' });
  git('branch', '-m', 'work');
});
afterEach(() => { vi.unstubAllEnvs(); removeTestTempDirSync(base); });

describe('Stage all', () => {
  it('stages exactly the files the status shows, and writes no object for a generated one', async () => {
    write('work.txt', 'work\n'); write('.mcp.json', ONLY_GENERATED); write('packages/app/.mcp.json', ONLY_GENERATED);
    fs.rmSync(path.join(repo, 'README.md'));
    const shown = (await getGitInfo(repo)).status.map((file) => file.path).sort();
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(shown).toEqual(['README.md', 'work.txt']);
    expect(staged()).toEqual(shown);
    expect(objects()).not.toContain(git('hash-object', '.mcp.json'));
    expect(read('.mcp.json')).toBe(ONLY_GENERATED);
  });

  it('stages only the user’s own entries of a mixed file, tracked or new, and keeps the file', async () => {
    write('.mcp.json', ONLY_MINE); commit('Mine');
    write('.mcp.json', json({ mine: MINE, second: MINE, clubhouse: GENERATED })); write('.github/mcp.json', BOTH);
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(staged()).toEqual(['.github/mcp.json', '.mcp.json']);
    expect(servers(':.mcp.json')).toEqual({ mine: MINE, second: MINE });
    expect(servers(':.github/mcp.json')).toEqual({ mine: MINE });
    expect(read('.github/mcp.json')).toBe(BOTH);
  });

  it('stages a file of the user’s own byte for byte, and its deletion', async () => {
    const own = '{ "mcpServers": { "clubhouse": { "command": "node", "args": ["./mine.js"] } } }\n';
    write('.mcp.json', own);
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(git('rev-parse', ':.mcp.json')).toBe(git('hash-object', '.mcp.json'));
    git('commit', '-q', '-m', 'Own');
    fs.rmSync(path.join(repo, '.mcp.json'));
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(git('diff', '--cached', '--name-status')).toBe('D\t.mcp.json');
  });

  it('takes generated entries that were already staged back out', async () => {
    write('.mcp.json', ONLY_MINE); commit('Mine');
    write('.mcp.json', BOTH); write('.github/mcp.json', ONLY_GENERATED); git('add', '-A');
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(staged()).toEqual([]);
    expect(read('.mcp.json')).toBe(BOTH);
  });

  it('leaves a file the user stopped tracking and ignored out of the index', async () => {
    write('.mcp.json', ONLY_MINE); commit('Mine');
    git('rm', '-q', '--cached', '.mcp.json'); write('.gitignore', '.mcp.json\n'); write('.mcp.json', BOTH);
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(git('ls-files')).toBe('.gitignore\nREADME.md');
  });

  it('works from a subfolder and still stages the whole repository', async () => {
    write('packages/app/a.txt', 'a\n'); write('root.txt', 'root\n'); write('.mcp.json', ONLY_GENERATED);
    expect(await stageAll(path.join(repo, 'packages/app'))).toMatchObject({ ok: true });
    expect(staged()).toEqual(['packages/app/a.txt', 'root.txt']);
  });

  it('refuses a file it can’t read, says what to do, and changes nothing', async () => {
    write('work.txt', 'work\n'); write('.mcp.json', '{ "mcpServers": { "clubhouse": "synthetic-stage-value" ');
    const before = { index: git('ls-files', '--stage'), objects: objects() };
    const result = await stageAll(repo);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/"\.mcp\.json".*JSON syntax.*Nothing was staged\./);
    expect(result.message).not.toContain('synthetic-stage-value');
    expect({ index: git('ls-files', '--stage'), objects: objects() }).toEqual(before);
    expect(read('work.txt')).toBe('work\n');
  });

  it('refuses generated entries under a name the status doesn’t filter', async () => {
    // Enough entries of the user's own that git still sees a rename.
    const many = Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f'].map((name) => [name, MINE]));
    write('.mcp.json', json(many)); commit('Mine');
    git('mv', '.mcp.json', 'notes.json'); write('notes.json', json({ ...many, clubhouse: GENERATED }));
    const index = git('ls-files', '--stage');
    expect(await stageAll(repo)).toMatchObject({ ok: false, message: expect.stringContaining('"notes.json"') });
    expect(git('ls-files', '--stage')).toBe(index);
    git('add', 'notes.json');
    const all = git('ls-files', '--stage');
    expect(git('status', '--porcelain')).toBe('R  .mcp.json -> notes.json');
    expect(await stageAll(repo)).toMatchObject({ ok: false, message: expect.stringContaining('"notes.json"') });
    expect(git('ls-files', '--stage')).toBe(all);
  });

  it('finishes a merge once the user has resolved the file, and refuses it before', async () => {
    write('.mcp.json', ONLY_MINE); commit('Mine');
    git('checkout', '-q', '-b', 'other'); write('.mcp.json', json({ mine: { ...MINE, args: ['theirs'] } })); commit('Theirs');
    git('checkout', '-q', 'work'); write('.mcp.json', json({ mine: { ...MINE, args: ['ours'] } })); commit('Ours');
    expect(() => git('merge', '-q', 'other')).toThrow();
    expect(await stageAll(repo)).toMatchObject({ ok: false });
    expect(git('ls-files', '--unmerged')).not.toBe('');
    write('.mcp.json', json({ mine: { ...MINE, args: ['both'] }, clubhouse: GENERATED }));
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(git('ls-files', '--unmerged')).toBe('');
    expect(servers(':.mcp.json')).toEqual({ mine: { ...MINE, args: ['both'] } });
  });
});

describe('a file of the user’s own that Clubhouse wrote over', () => {
  const shown = async () => (await getGitInfo(repo)).status.map((file) => `${file.status} ${file.path}`);

  it.each([
    ['after an unfinished edit', ONLY_MINE],
    ['because it starts with a byte order mark', `\ufeff${ONLY_MINE}`],
    ['because their only server is named clubhouse', json({ clubhouse: { command: 'node', args: ['./mine.js'] } })],
  ])('%s stays as it is in Stage all, and is staged as deleted when named', async (_why, own) => {
    write('.mcp.json', own); commit('Mine');
    const index = git('ls-files', '--stage', '.mcp.json');
    write('.mcp.json', ONLY_GENERATED); write('work.txt', 'work\n');
    expect(await shown()).toEqual(['M .mcp.json', '?? work.txt']);
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(git('ls-files', '--stage', '.mcp.json')).toBe(index);
    expect(await shown()).toEqual(['M .mcp.json', 'A work.txt']);

    expect(await stage(repo, '.mcp.json')).toMatchObject({ ok: true });
    expect(await shown()).toEqual(['D .mcp.json', 'A work.txt']);
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(await shown()).toEqual(['D .mcp.json', 'A work.txt']);
    expect(read('.mcp.json')).toBe(ONLY_GENERATED);
  });

  it.each([
    ['after an unfinished edit', ONLY_MINE],
    ['because it starts with a byte order mark', `\ufeff${ONLY_MINE}`],
    ['because their only server is named clubhouse', json({ clubhouse: { command: 'node', args: ['./mine.js'] } })],
  ])('%s stays as it is in Stage all after the agent stops, and is staged without entries when named', async (_why, own) => {
    write('.mcp.json', own); commit('Mine');
    const index = git('ls-files', '--stage', '.mcp.json');
    write('.mcp.json', EMPTIED);
    expect(await shown()).toEqual(['M .mcp.json']);
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(git('ls-files', '--stage', '.mcp.json')).toBe(index);
    expect(await shown()).toEqual(['M .mcp.json']);
    expect(await stage(repo, '.mcp.json')).toMatchObject({ ok: true });
    expect(servers(':.mcp.json')).toEqual({});
  });

  it('stays as it is in Stage all when it is TOML that has nothing left', async () => {
    write('.codex/config.toml', '[mcp_servers.clubhouse]\ncommand = "node"\nargs = ["./mine.js"]\n'); commit('Mine');
    const index = git('ls-files', '--stage', '.codex/config.toml');
    write('.codex/config.toml', '');
    expect(await shown()).toEqual(['M .codex/config.toml']);
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(git('ls-files', '--stage', '.codex/config.toml')).toBe(index);
  });

  it('keeps entries staged before, over HEAD’s and as new ones', async () => {
    write('.mcp.json', ONLY_MINE); commit('Mine');
    const next = json({ mine: MINE, second: MINE });
    for (const rel of ['.mcp.json', '.github/mcp.json']) { write(rel, next); git('add', rel); write(rel, ONLY_GENERATED); }
    const index = git('ls-files', '--stage');
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(git('ls-files', '--stage')).toBe(index);
    for (const left of [ONLY_GENERATED, EMPTIED]) {
      for (const rel of ['.mcp.json', '.github/mcp.json']) {
        write(rel, left);
        expect(await stage(repo, rel)).toMatchObject({ ok: false, message: expect.stringContaining('Nothing left to stage') });
        expect(git('ls-files', '--stage')).toBe(index);
      }
    }
  });

  /** Leaves `.mcp.json` in conflict between two sides that both changed the user's entries. */
  const conflict = (ours: string, theirs: string) => {
    write('.mcp.json', ONLY_MINE); commit('Mine');
    git('checkout', '-q', '-b', 'other'); write('.mcp.json', theirs); commit('Theirs');
    git('checkout', '-q', 'work'); write('.mcp.json', ours); commit('Ours');
    expect(() => git('merge', '-q', 'other')).toThrow();
    expect(git('ls-files', '--unmerged', '.mcp.json')).not.toBe('');
  };
  const edited = (name: string) => json({ mine: { ...MINE, args: [name] } });
  const refusedConflict = { ok: false, message: expect.stringMatching(/"\.mcp\.json".*merge conflict.*Nothing was staged\./) };

  it('keeps an unresolved merge conflict, names the file and stages nothing', async () => {
    conflict(edited('ours'), edited('theirs'));
    write('README.md', 'changed\n'); write('work.txt', 'work\n');
    const index = git('ls-files', '--stage');
    for (const [left, run] of [
      [ONLY_GENERATED, () => stageAll(repo)], [ONLY_GENERATED, () => stage(repo, '.mcp.json')], [EMPTIED, () => stageAll(repo)],
    ] as const) {
      write('.mcp.json', left);
      expect(await run()).toMatchObject(refusedConflict);
      expect(git('ls-files', '--stage')).toBe(index);
    }
  });

  it.each([
    ['emptied by the user', edited('ours'), edited('theirs'), null],
    ['empty in our side', EMPTIED, edited('theirs'), '--ours'],
    ['empty in their side', edited('ours'), EMPTIED, '--theirs'],
    ['empty in both sides', EMPTIED, '{}\n', '--ours'],
  ])('resolves a merge conflict with a file %s only when Stage names it', async (_, ours, theirs, side) => {
    conflict(ours, theirs);
    if (side) git('checkout', side, '--', '.mcp.json');
    else write('.mcp.json', EMPTIED);
    const index = git('ls-files', '--stage');
    expect(await stageAll(repo)).toMatchObject(refusedConflict);
    expect(git('ls-files', '--stage')).toBe(index);
    expect(await stage(repo, '.mcp.json')).toMatchObject({ ok: true });
    expect(git('ls-files', '--unmerged')).toBe('');
    expect(git('show', ':.mcp.json')).toBe(EMPTIED);
    expect(read('.mcp.json')).toBe(EMPTIED);
  });

  it('resolves a merge conflict between sides with only generated entries when the file is deleted', async () => {
    conflict(ONLY_GENERATED, json({ clubhouse: { ...GENERATED, env: { ...GENERATED.env, CLUBHOUSE_MCP_FALLBACK_PORT: '41235' } } }));
    git('checkout', '--ours', '--', '.mcp.json');
    const index = git('ls-files', '--stage');
    expect(await stage(repo, '.mcp.json')).toMatchObject(refusedConflict);
    expect(git('ls-files', '--stage')).toBe(index);
    fs.rmSync(path.join(repo, '.mcp.json'));
    expect(await stage(repo, '.mcp.json')).toMatchObject({ ok: true });
    expect(git('ls-files')).toBe('README.md');
  });

  it('takes out a generated file added by name only', async () => {
    write('.mcp.json', ONLY_GENERATED); git('add', '--intent-to-add', '.mcp.json');
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(git('ls-files')).toBe('README.md');
  });
});

describe('Stage all in less usual repositories', () => {
  it.skipIf(process.platform === 'win32').each(['inside', 'outside'])('shows and stages a config folder replaced by a link to a folder %s the repository', async (where) => {
    write('.codex/config.toml', 'model = "o3"\n'); commit('Config');
    const target = where === 'inside' ? 'shared' : '../shared';
    fs.renameSync(path.join(repo, '.codex'), path.join(repo, target)); fs.symlinkSync(target, path.join(repo, '.codex'));
    const info = await getGitInfo(repo);
    expect(info.statusError).toBeUndefined();
    expect(info.status.map((file) => `${file.status} ${file.path}`).sort())
      .toEqual(['?? .codex', ...(where === 'inside' ? ['?? shared/config.toml'] : []), 'D .codex/config.toml']);
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(git('ls-files').split('\n')).toEqual(['.codex', 'README.md', ...(where === 'inside' ? ['shared/config.toml'] : [])]);
    expect(git('diff', '--name-only')).toBe('');
    expect(fs.readFileSync(path.join(repo, target, 'config.toml'), 'utf-8')).toBe('model = "o3"\n');
  });

  it.skipIf(process.platform === 'win32')('stages the user’s own entries of a file that took a committed link’s place', async () => {
    write('shared.json', ONLY_MINE); fs.symlinkSync('shared.json', path.join(repo, '.mcp.json')); commit('Link');
    fs.rmSync(path.join(repo, '.mcp.json')); write('.mcp.json', BOTH); write('work.txt', 'work\n');
    expect((await getGitInfo(repo)).status.map((file) => file.path).sort()).toEqual(['.mcp.json', 'work.txt']);
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(staged()).toEqual(['.mcp.json', 'work.txt']);
    expect(git('ls-files', '--stage', '.mcp.json')).toMatch(/^100644 /);
    expect(servers(':.mcp.json')).toEqual({ mine: MINE });
    expect(read('.mcp.json')).toBe(BOTH);
  });

  it.skipIf(process.platform === 'win32').each([
    ['shared.json', false], ['shared.json', true], ['missing.json', false],
  ])('keeps a committed link when only a generated file took its place (to %s, staged before: %s)', async (target, before) => {
    write('shared.json', ONLY_MINE); fs.symlinkSync(target, path.join(repo, '.mcp.json')); commit('Link');
    const link = git('ls-files', '--stage', '.mcp.json');
    fs.rmSync(path.join(repo, '.mcp.json')); write('.mcp.json', ONLY_GENERATED); write('work.txt', 'work\n');
    if (before) git('add', '.mcp.json');
    expect((await getGitInfo(repo)).status.map((file) => file.path).sort()).toEqual(['.mcp.json', 'work.txt']);
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(staged()).toEqual(['work.txt']);
    expect(git('ls-files', '--stage', '.mcp.json')).toBe(link);
    expect(read('.mcp.json')).toBe(ONLY_GENERATED);
    expect((await getGitInfo(repo)).status.map((file) => `${file.status} ${file.path}`)).toContain('T .mcp.json');
    expect(await stage(repo, '.mcp.json')).toMatchObject({ ok: false, message: expect.stringContaining('session config that Clubhouse generated') });
    expect(git('ls-files', '--stage', '.mcp.json')).toBe(link);
  });

  it('keeps a committed link that git checked out as a text file, and stages its deletion', async () => {
    linkAsText();
    const link = git('ls-files', '--stage', '.mcp.json');
    write('.mcp.json', ONLY_GENERATED); write('work.txt', 'work\n');
    expect((await getGitInfo(repo)).status.map((file) => `${file.status} ${file.path}`)).toEqual(['M .mcp.json', '?? work.txt']);
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(staged()).toEqual(['work.txt']);
    expect(git('ls-files', '--stage', '.mcp.json')).toBe(link);
    fs.rmSync(path.join(repo, '.mcp.json'));
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(staged()).toEqual(['.mcp.json', 'work.txt']);
    expect(git('ls-files', '.mcp.json')).toBe('');
  });

  it('takes generated entries out of a config file git stored as a link', async () => {
    linkAsText();
    const link = git('ls-files', '--stage', '.mcp.json');
    write('.mcp.json', ONLY_GENERATED); git('add', '.mcp.json');
    expect(git('ls-files', '--stage', '.mcp.json')).toMatch(/^120000 /);
    expect(await getFileDiff(repo, '.mcp.json', true)).toEqual({ original: 'shared.json', modified: '' });
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(git('ls-files', '--stage', '.mcp.json')).toBe(link);
    write('.mcp.json', BOTH); git('add', '.mcp.json');
    expect(git('ls-files', '--stage', '.mcp.json')).toMatch(/^120000 /);
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(git('ls-files', '--stage', '.mcp.json')).toMatch(/^100644 /);
    expect(servers(':.mcp.json')).toEqual({ mine: MINE });
  });

  it.each([
    ['broken', '{ "mcpServers": ', 'JSON syntax'],
    ['with a duplicate key', '{ "mcpServers": {}, "mcpServers": {} }', 'duplicate keys'],
  ])('refuses a config file git stored as a link, %s', async (_what, text, reason) => {
    linkAsText(); write('.mcp.json', text); git('add', '.mcp.json');
    expect(git('ls-files', '--stage', '.mcp.json')).toMatch(/^120000 /);
    await expect(getGitInfo(repo)).rejects.toThrow(reason);
    await expect(getFileDiff(repo, '.mcp.json', true)).rejects.toThrow(reason);
    git('commit', '-q', '-m', 'Stored');
    await expect(getCommitFileDiff(repo, git('rev-parse', 'HEAD'), '.mcp.json')).rejects.toThrow(reason);
  });

  it('shows the user’s own config file git stored as a link', async () => {
    linkAsText(); write('.mcp.json', ONLY_MINE);
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(git('ls-files', '--stage', '.mcp.json')).toMatch(/^120000 /);
    expect((await getGitInfo(repo)).status.map((file) => `${file.status} ${file.path}`)).toEqual(['M .mcp.json']);
    expect(await getFileDiff(repo, '.mcp.json', true)).toEqual({ original: 'shared.json', modified: ONLY_MINE });
  });

  it('leaves generated entries out of the view of a commit that has them in a link', async () => {
    linkAsText(); write('.mcp.json', BOTH); git('add', '.mcp.json'); git('commit', '-q', '-m', 'Both');
    expect(git('ls-tree', 'HEAD', '.mcp.json')).toMatch(/^120000 /);
    const diff = await getCommitFileDiff(repo, git('rev-parse', 'HEAD'), '.mcp.json');
    expect(diff.original).toBe('shared.json');
    expect(JSON.parse(diff.modified)).toEqual({ mcpServers: { mine: MINE } });
  });

  it('passes over tracked config outside a sparse checkout, as git add -A does, and says so for one file', async () => {
    write('in/a.txt', 'a\n'); write('out/.mcp.json', ONLY_MINE); write('out/.github/mcp.json', ONLY_MINE); commit('Folders');
    git('sparse-checkout', 'set', '--cone', 'in');
    write('out/.mcp.json', json({ mine: MINE, second: MINE })); write('out/.github/mcp.json', json({ mine: MINE, second: MINE, clubhouse: GENERATED }));
    write('in/a.txt', 'changed\n');
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(staged()).toEqual(['in/a.txt']);
    expect(await stage(repo, 'out/.mcp.json')).toMatchObject({ ok: false, message: expect.stringContaining('sparse') });
    expect(staged()).toEqual(['in/a.txt']);
  });

  it('keeps the merged version of a file outside a sparse checkout, which git left off the disk', async () => {
    write('in/a.txt', 'a\n'); write('out/.mcp.json', ONLY_MINE); commit('Folders');
    git('checkout', '-q', '-b', 'other'); write('in/a.txt', 'theirs\n'); write('out/.mcp.json', json({ mine: MINE, second: MINE })); commit('Theirs');
    git('checkout', '-q', 'work'); write('in/a.txt', 'ours\n'); commit('Ours');
    git('sparse-checkout', 'set', '--cone', 'in');
    expect(() => git('merge', '-q', 'other')).toThrow();
    expect(fs.existsSync(path.join(repo, 'out/.mcp.json'))).toBe(false);
    write('in/a.txt', 'both\n');
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(git('rev-parse', ':out/.mcp.json')).toBe(git('rev-parse', 'other:out/.mcp.json'));
    expect(git('ls-files', '--unmerged')).toBe('');
  });

  it.each([['skip-worktree', 'S'], ['assume-unchanged', 'h']])('keeps a staged file marked %s by hand and missing from disk', async (mark, tag) => {
    write('.mcp.json', ONLY_MINE); git('add', '-A'); git('update-index', `--${mark}`, '.mcp.json');
    fs.rmSync(path.join(repo, '.mcp.json'));
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(servers(':.mcp.json')).toEqual({ mine: MINE });
    write('.github/mcp.json', BOTH); git('add', '.github/mcp.json'); git('update-index', `--${mark}`, '.github/mcp.json');
    fs.rmSync(path.join(repo, '.github/mcp.json'));
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(servers(':.github/mcp.json')).toEqual({ mine: MINE });
    expect(git('ls-files', '-v', '.github/mcp.json')).toBe(`${tag} .github/mcp.json`);
    expect(git('diff', '--name-only')).toBe('');
  });

  it('names an untracked config file outside a sparse checkout, and stages the rest', async () => {
    write('in/a.txt', 'a\n'); commit('Folder'); git('sparse-checkout', 'set', '--cone', 'in');
    write('new/.mcp.json', ONLY_MINE); write('new/other.txt', 'other\n'); write('new/.github/mcp.json', ONLY_GENERATED);
    write('in/a.txt', 'changed\n'); write('in/.mcp.json', BOTH);
    const result = await stageAll(repo);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('new/.mcp.json'); expect(result.message).toContain('new/other.txt');
    expect(result.message).not.toContain('new/.github/mcp.json');
    expect(staged()).toEqual(['in/.mcp.json', 'in/a.txt']);
    expect(servers(':in/.mcp.json')).toEqual({ mine: MINE });
  });

  it('leaves an edit outside a sparse checkout alone, but takes staged generated entries out', async () => {
    write('in/a.txt', 'a\n'); write('out/.mcp.json', ONLY_MINE); commit('Folders'); git('sparse-checkout', 'set', '--cone', 'in');
    write('out/.mcp.json', BOTH); git('add', '--sparse', 'out/.mcp.json');
    const edit = json({ mine: MINE, second: MINE }); write('out/.mcp.json', edit);
    expect(git('status', '--porcelain')).toBe('MM out/.mcp.json');
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(servers(':out/.mcp.json')).toEqual({ mine: MINE });
    expect(read('out/.mcp.json')).toBe(edit);
  });

  it('stages past a file it can’t read when that file has nothing left to stage', async () => {
    write('.mcp.json', '{ "mcpServers": '); git('add', '.mcp.json');
    write('work.txt', 'work\n');
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(staged()).toEqual(['.mcp.json', 'work.txt']);
    git('commit', '-q', '-m', 'Broken');
    write('more.txt', 'more\n');
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(staged()).toEqual(['more.txt']);
  });

  it('stages a changed submodule', async () => {
    const sub = path.join(repo, 'sub');
    const inSub = (...args: string[]) => execFileSync('git', args, { cwd: sub, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    fs.mkdirSync(sub); inSub('init', '-q', GIT_FIXTURE_FORMAT); inSub('commit', '-q', '--allow-empty', '-m', 'One'); commit('Submodule');
    inSub('commit', '-q', '--allow-empty', '-m', 'Two'); write('.mcp.json', ONLY_GENERATED);
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(staged()).toEqual(['sub']);
    expect(git('rev-parse', ':sub')).toBe(inSub('rev-parse', 'HEAD'));
  });

  it('works in a repository with no commits', async () => {
    fs.rmSync(path.join(repo, '.git'), { recursive: true }); git('init', '-q');
    write('.mcp.json', ONLY_GENERATED); write('.github/mcp.json', BOTH);
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(git('ls-files')).toBe('.github/mcp.json\nREADME.md');
    expect(servers(':.github/mcp.json')).toEqual({ mine: MINE });
  });

  it('stages no line-ending change when git converts them', async () => {
    const own = 'model = "o3"\napproval_policy = "never"\n';
    write('.codex/config.toml', own); commit('Config');
    git('config', 'core.autocrlf', 'true');
    const generated = ['[mcp_servers.clubhouse]', 'command = "node"', `args = ["${GENERATED.args[0]}"]`, ''].join('\n');
    write('.codex/config.toml', `${own}\n${generated}`.replace(/\n/g, '\r\n'));
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(staged()).toEqual([]);
    write('.codex/config.toml', `${own.replace('o3', 'o4')}\n${generated}`.replace(/\n/g, '\r\n'));
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(execFileSync('git', ['cat-file', 'blob', ':.codex/config.toml'], { cwd: repo, encoding: 'utf-8' })).toBe(own.replace('o3', 'o4'));
  });
});

describe.skipIf(process.platform === 'win32')('a link or a file at a config path', () => {
  type Content = 'link' | 'other' | 'own' | 'mixed' | 'generated' | 'emptied' | 'none';
  const FILES = { own: ONLY_MINE, mixed: BOTH, generated: ONLY_GENERATED, emptied: EMPTIED };
  const put = (content: Content) => {
    fs.rmSync(path.join(repo, '.mcp.json'), { force: true });
    if (content === 'link') fs.symlinkSync('shared.json', path.join(repo, '.mcp.json'));
    else if (content === 'other') fs.symlinkSync('other.json', path.join(repo, '.mcp.json'));
    else if (content !== 'none') write('.mcp.json', FILES[content]);
  };
  const shown = async () => (await getGitInfo(repo)).status.map((file) => `${file.status} ${file.path}`);
  const uncommitted = async () => (await getBranchChanges(repo, 'work', true)).uncommitted;
  /** What the index holds at the path. */
  const indexed = (): string => {
    const mode = git('ls-files', '--stage', '.mcp.json').split(' ')[0];
    if (!mode) return 'none';
    return mode === '120000' ? git('show', ':.mcp.json') : Object.keys(servers(':.mcp.json')).join();
  };

  // HEAD, index, worktree | what the status shows, what Stage all leaves in the index, what the status shows then
  it.each<[Content, Content, Content, string[], string, string[]]>([
    ['link', 'link', 'none', ['D'], 'none', ['D']],
    ['link', 'none', 'none', ['D'], 'none', ['D']],
    ['link', 'link', 'other', ['M'], 'other.json', ['M']],
    ['link', 'link', 'own', ['T'], 'mine', ['T']],
    ['link', 'link', 'mixed', ['T'], 'mine', ['TM']],
    ['link', 'link', 'generated', ['T'], 'shared.json', ['T']],
    ['link', 'none', 'generated', ['D'], 'none', ['D']],
    ['link', 'none', 'own', ['D', '??'], 'mine', ['T']],
    ['link', 'none', 'link', ['D', '??'], 'shared.json', []],
    ['link', 'other', 'other', ['M'], 'other.json', ['M']],
    ['link', 'other', 'none', ['MD'], 'none', ['D']],
    ['link', 'own', 'own', ['T'], 'mine', ['T']],
    ['link', 'own', 'none', ['TD'], 'none', ['D']],
    ['link', 'own', 'link', ['TT'], 'shared.json', []],
    ['link', 'own', 'generated', ['TM'], 'mine', ['TM']],
    ['link', 'mixed', 'generated', ['TM'], 'mine', ['TM']],
    ['link', 'other', 'generated', ['MT'], 'other.json', ['MT']],
    ['link', 'generated', 'generated', ['T'], 'shared.json', ['T']],
    ['link', 'generated', 'none', ['TD'], 'none', ['D']],
    ['own', 'own', 'link', ['T'], 'shared.json', ['T']],
    ['own', 'link', 'link', ['T'], 'shared.json', ['T']],
    ['own', 'link', 'none', ['TD'], 'none', ['D']],
    ['own', 'link', 'own', ['TT'], 'mine', []],
    ['own', 'link', 'generated', ['TT'], 'shared.json', ['TT']],
    ['own', 'own', 'generated', ['M'], 'mine', ['M']],
    ['own', 'mixed', 'generated', ['MM'], 'mine', ['M']],
    ['own', 'generated', 'generated', ['M'], 'mine', ['M']],
    ['own', 'none', 'link', ['D', '??'], 'shared.json', ['T']],
    ['own', 'none', 'generated', ['D'], 'none', ['D']],
    ['own', 'none', 'own', ['D', '??'], 'mine', []],
    ['own', 'none', 'mixed', ['D', '??'], 'mine', []],
    ['link', 'link', 'emptied', ['T'], 'shared.json', ['T']],
    ['link', 'generated', 'emptied', ['TM'], 'shared.json', ['T']],
    ['own', 'own', 'emptied', ['M'], 'mine', ['M']],
    ['own', 'mixed', 'emptied', ['MM'], 'mine', ['M']],
    ['own', 'generated', 'emptied', ['MM'], 'mine', ['M']],
    ['own', 'link', 'emptied', ['TT'], 'shared.json', ['TT']],
    ['own', 'emptied', 'emptied', ['M'], '', ['M']],
    ['own', 'emptied', 'generated', ['MM'], '', ['MM']],
    ['own', 'none', 'emptied', ['D', '??'], '', ['M']],
    ['emptied', 'emptied', 'own', ['M'], 'mine', ['M']],
    ['emptied', 'emptied', 'generated', [], '', []],
    ['emptied', 'own', 'emptied', ['MM'], 'mine', ['MM']],
    ['none', 'none', 'emptied', ['??'], '', ['A']],
    ['none', 'own', 'emptied', ['AM'], 'mine', ['AM']],
    ['none', 'link', 'emptied', ['AT'], 'shared.json', ['AT']],
    ['none', 'generated', 'emptied', ['AM'], '', ['A']],
    ['none', 'none', 'link', ['??'], 'shared.json', ['A']],
    ['none', 'link', 'link', ['A'], 'shared.json', ['A']],
    ['none', 'link', 'none', ['AD'], 'none', []],
    ['none', 'link', 'other', ['AM'], 'other.json', ['A']],
    ['none', 'link', 'own', ['AT'], 'mine', ['A']],
    ['none', 'link', 'generated', ['AT'], 'shared.json', ['AT']],
    ['none', 'own', 'generated', ['AM'], 'mine', ['AM']],
    ['none', 'mixed', 'generated', ['AM'], 'mine', ['AM']],
    ['none', 'generated', 'generated', [], 'none', []],
    ['none', 'own', 'link', ['AT'], 'shared.json', ['A']],
  ])('HEAD %s, index %s, worktree %s', async (head, index, work, before, staysStaged, after) => {
    const rows = (codes: string[]) => codes.map((code) => `${code} .mcp.json`);
    write('shared.json', ONLY_MINE); write('other.json', ONLY_MINE); put(head); commit('Start');
    if (index !== head) { put(index); if (index === 'none') git('rm', '-q', '--cached', '.mcp.json'); else git('add', '.mcp.json'); }
    put(work);
    expect(await shown()).toEqual(rows(before));
    expect(await uncommitted()).toBe(before.length);
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(indexed()).toBe(staysStaged);
    expect(await shown()).toEqual(rows(after));
    expect(await uncommitted()).toBe(after.length);
    if (work === 'generated') expect(read('.mcp.json')).toBe(ONLY_GENERATED);
  });

  it('counts the lines of a link like git, and a file whose folder became a link as deleted', async () => {
    write('shared.json', ONLY_MINE); put('link'); write('.codex/config.toml', 'model = "o3"\n'); commit('Start');
    put('none');
    expect(await getDiffNumstat(repo)).toEqual([{ path: '.mcp.json', added: 0, removed: 1, binary: false }]);
    put('other');
    expect(await getDiffNumstat(repo)).toEqual([{ path: '.mcp.json', added: 1, removed: 1, binary: false }]);
    put('generated');
    expect(await getDiffNumstat(repo)).toEqual([{ path: '.mcp.json', added: 0, removed: 1, binary: false }]);
    put('link'); fs.symlinkSync('../shared.json', path.join(repo, '.codex/hooks.json'));
    expect(await getDiffNumstat(repo)).toEqual([{ path: '.codex/hooks.json', added: 0, removed: 0, binary: false }]);
    fs.renameSync(path.join(repo, '.codex'), path.join(base, 'codex')); fs.symlinkSync(path.join(base, 'codex'), path.join(repo, '.codex'));
    expect(await shown()).toEqual(['D .codex/config.toml', '?? .codex']);
    expect(await uncommitted()).toBe(2);
    expect(await getDiffNumstat(repo)).toEqual([
      { path: '.codex/config.toml', added: 0, removed: 1, binary: false },
      { path: '.codex', added: 0, removed: 0, binary: false },
    ]);
    expect(await getFileDiff(repo, '.codex/config.toml', false)).toEqual({ original: 'model = "o3"\n', modified: '' });
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(git('diff', '--cached', '--name-status', '--no-renames')).toBe('A\t.codex\nD\t.codex/config.toml');
  });

  it('refuses a file it can’t read in the link’s place, in the status as in Stage all', async () => {
    write('shared.json', ONLY_MINE); put('link'); commit('Link');
    fs.rmSync(path.join(repo, '.mcp.json')); write('.mcp.json', '{ "mcpServers": ');
    const index = git('ls-files', '--stage');
    await expect(getGitInfo(repo)).rejects.toThrow('JSON syntax');
    expect(await stageAll(repo)).toMatchObject({ ok: false, message: expect.stringContaining('JSON syntax') });
    expect(git('ls-files', '--stage')).toBe(index);
  });

  it.each(['HEAD', 'main'])('opens the diff of a link in %s that was deleted or replaced', async (ref) => {
    write('shared.json', ONLY_MINE); put('link'); commit('Link'); git('branch', 'main');
    write('work.txt', 'work\n'); commit('Work');
    const diff = (inIndex: boolean) => getFileDiff(repo, '.mcp.json', inIndex, ref);
    put('none');
    expect(await diff(false)).toEqual({ original: 'shared.json', modified: '' });
    expect((await getBranchFilePatch(repo, '.mcp.json', 'main')).patch).toContain('-shared.json');
    put('mixed');
    const mixed = await diff(false);
    expect(mixed.original).toBe('shared.json');
    expect(JSON.parse(mixed.modified)).toEqual({ mcpServers: { mine: MINE } });
    put('generated');
    expect(await diff(false)).toEqual({ original: 'shared.json', modified: '' });
    put('other'); git('add', '.mcp.json');
    expect(await diff(true)).toEqual({ original: 'shared.json', modified: 'other.json' });
    expect(await getDiffNumstat(repo, ref)).toContainEqual({ path: '.mcp.json', added: 1, removed: 1, binary: false });
    await expect(diff(false)).rejects.toThrow('symbolic link');
  });

  it('opens commits that add, delete or move a link', async () => {
    write('shared.json', ONLY_MINE); put('link'); git('add', '.mcp.json'); git('commit', '-q', '-m', 'Add');
    expect((await showCommit(repo, git('rev-parse', 'HEAD'))).files).toEqual([{ status: 'A', path: '.mcp.json' }]);
    expect(await getCommitFileDiff(repo, git('rev-parse', 'HEAD'), '.mcp.json')).toEqual({ original: '', modified: 'shared.json' });
    fs.mkdirSync(path.join(repo, 'app')); git('mv', '.mcp.json', 'app/.mcp.json'); git('commit', '-q', '-m', 'Move');
    expect((await showCommit(repo, git('rev-parse', 'HEAD'))).files).toMatchObject([{ origPath: '.mcp.json', path: 'app/.mcp.json' }]);
    git('rm', '-q', 'app/.mcp.json'); git('commit', '-q', '-m', 'Delete');
    expect((await showCommit(repo, git('rev-parse', 'HEAD'))).files).toEqual([{ status: 'D', path: 'app/.mcp.json' }]);
    expect(await getCommitFileDiff(repo, git('rev-parse', 'HEAD'), 'app/.mcp.json')).toEqual({ original: 'shared.json', modified: '' });
  });

  it('shows a link moved to another config path', async () => {
    write('shared.json', ONLY_MINE); fs.symlinkSync('../shared.json', path.join(repo, 'link')); fs.mkdirSync(path.join(repo, '.github'));
    fs.renameSync(path.join(repo, 'link'), path.join(repo, '.github/mcp.json')); commit('Link');
    fs.mkdirSync(path.join(repo, 'app')); git('mv', '.github/mcp.json', 'app/.mcp.json');
    expect(await shown()).toEqual(['R app/.mcp.json']);
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(await shown()).toEqual(['R app/.mcp.json']);
  });
});

describe('Stage for one file', () => {
  it('accepts a file whose deletion is already staged', async () => {
    write('.mcp.json', ONLY_MINE); commit('Mine'); git('rm', '-q', '.mcp.json');
    expect(await stage(repo, '.mcp.json')).toMatchObject({ ok: true });
    expect(git('diff', '--cached', '--name-status')).toBe('D\t.mcp.json');
  });

  it('stages only the user’s own entries of a mixed file', async () => {
    write('.mcp.json', BOTH); write('other.txt', 'other\n');
    expect(await stage(repo, '.mcp.json')).toMatchObject({ ok: true });
    expect(staged()).toEqual(['.mcp.json']);
    expect(servers(':.mcp.json')).toEqual({ mine: MINE });
  });

  it('says there is nothing to stage in a wholly generated file', async () => {
    write('.mcp.json', ONLY_GENERATED);
    expect(await stage(repo, '.mcp.json')).toEqual({ ok: false, message: 'Nothing left to stage in ".mcp.json": what isn\'t staged is session config that Clubhouse generated.' });
    expect(staged()).toEqual([]);
  });

  it('leaves generated files out of a folder, whose name is taken literally', async () => {
    write('app[1]/a.txt', 'a\n'); write('app[1]/.mcp.json', ONLY_GENERATED); write('app1/b.txt', 'b\n');
    expect(await stage(repo, 'app[1]')).toMatchObject({ ok: true });
    expect(staged()).toEqual(['app[1]/a.txt']);
  });
});
