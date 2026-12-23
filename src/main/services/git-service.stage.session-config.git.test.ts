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
    write('.mcp.json', ONLY_MINE); commit('Mine');
    git('mv', '.mcp.json', 'notes.json'); write('notes.json', BOTH);
    const index = git('ls-files', '--stage');
    expect(await stageAll(repo)).toMatchObject({ ok: false, message: expect.stringContaining('"notes.json"') });
    expect(git('ls-files', '--stage')).toBe(index);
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

describe('Stage for one file', () => {
  it('stages only the user’s own entries of a mixed file', async () => {
    write('.mcp.json', BOTH); write('other.txt', 'other\n');
    expect(await stage(repo, '.mcp.json')).toMatchObject({ ok: true });
    expect(staged()).toEqual(['.mcp.json']);
    expect(servers(':.mcp.json')).toEqual({ mine: MINE });
  });

  it('says there is nothing to stage in a wholly generated file', async () => {
    write('.mcp.json', ONLY_GENERATED);
    expect(await stage(repo, '.mcp.json')).toEqual({ ok: false, message: 'Nothing to stage in ".mcp.json": its only changes are session config that Clubhouse generated.' });
    expect(staged()).toEqual([]);
  });

  it('leaves generated files out of a folder, whose name is taken literally', async () => {
    write('app[1]/a.txt', 'a\n'); write('app[1]/.mcp.json', ONLY_GENERATED); write('app1/b.txt', 'b\n');
    expect(await stage(repo, 'app[1]')).toMatchObject({ ok: true });
    expect(staged()).toEqual(['app[1]/a.txt']);
  });
});
