/** Stage and Stage all with real Git: they stage what the status shows, and leave session config Clubhouse generated out of the index. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeTestTempDirSync } from '../../../test/temp-dir';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { getGitInfo, stage, stageAll } from './git-service';

const MINE = { command: 'npx', args: ['-y', '@example/user-mcp'] };
const GENERATED = {
  command: 'node',
  args: ['/Applications/Clubhouse.app/Contents/Resources/bridge/clubhouse-mcp-bridge.js'],
  env: { CLUBHOUSE_MCP_FALLBACK_PORT: '41234', CLUBHOUSE_MCP_FALLBACK_AGENT_ID: 'durable_1_stage', CLUBHOUSE_HOOK_NONCE: 'synthetic-stage-value' },
};
const json = (servers: Record<string, unknown>) => `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`;
const ONLY_MINE = json({ mine: MINE });
const ONLY_GENERATED = json({ clubhouse: GENERATED });
const BOTH = json({ mine: MINE, clubhouse: GENERATED });

let base: string;
let repo: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (rel: string, content: string) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), content); };
const read = (rel: string) => fs.readFileSync(path.join(repo, rel), 'utf-8');
const commit = (message: string) => { git('add', '-A'); git('commit', '-q', '-m', message); };
const staged = () => git('diff', '--cached', '--name-only').split('\n').filter(Boolean);
const objects = () => git('cat-file', '--batch-check=%(objectname)', '--batch-all-objects').split('\n').sort();
const servers = (spec: string) => JSON.parse(git('show', spec)).mcpServers;

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-stage-')));
  const config = path.join(base, 'gitconfig');
  fs.writeFileSync(config, '[core]\n\tautocrlf = false\n[commit]\n\tgpgsign = false\n[user]\n\tname = Test\n\temail = test@example.com\n');
  vi.stubEnv('GIT_CONFIG_GLOBAL', config); vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1'); vi.stubEnv('XDG_CONFIG_HOME', base);
  repo = path.join(base, 'repo'); fs.mkdirSync(repo);
  git('init', '-q'); git('checkout', '-q', '-b', 'work');
  write('README.md', 'readme\n'); commit('Start');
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

  it.skipIf(process.platform === 'win32').each([false, true])('keeps a committed link when only a generated file took its place (staged before: %s)', async (before) => {
    write('shared.json', ONLY_MINE); fs.symlinkSync('shared.json', path.join(repo, '.mcp.json')); commit('Link');
    const link = git('ls-files', '--stage', '.mcp.json');
    fs.rmSync(path.join(repo, '.mcp.json')); write('.mcp.json', ONLY_GENERATED); write('work.txt', 'work\n');
    if (before) git('add', '.mcp.json');
    expect(await stageAll(repo)).toMatchObject({ ok: true });
    expect(staged()).toEqual(['work.txt']);
    expect(git('ls-files', '--stage', '.mcp.json')).toBe(link);
    expect(read('.mcp.json')).toBe(ONLY_GENERATED);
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
    fs.mkdirSync(sub); inSub('init', '-q'); inSub('commit', '-q', '--allow-empty', '-m', 'One'); commit('Submodule');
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
