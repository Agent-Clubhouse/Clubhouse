/** Which commits a handoff bundle refuses because of session config Clubhouse generated, with real Git. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { copyGitFixture, prepareGitFixture } from '../../../test/git-fixture';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { HANDOFF_TRANSFER_DEFAULTS } from '../../shared/handoff-manifest';
import { prepareHandoffBundle } from './handoff-git-bundle';
import { HandoffSnapshotError, prepareHandoffSnapshot } from './handoff-snapshot';

const MINE = { command: 'npx', args: ['-y', '@example/user-mcp'] };
const GENERATED = {
  command: 'node',
  args: ['/Applications/Clubhouse.app/Contents/Resources/bridge/clubhouse-mcp-bridge.js'],
  env: { CLUBHOUSE_MCP_FALLBACK_PORT: '41234', CLUBHOUSE_MCP_FALLBACK_AGENT_ID: 'durable_1_bundle' },
};
const json = (servers: Record<string, unknown>) => `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`;
const seed = { files: { 'file.txt': 'committed bytes' }, message: 'Fixture' };

let root: string; let repo: string; let staging: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (message: string) => { git('add', '-A'); git('-c', `core.hooksPath=${path.join(root, 'no-hooks')}`, 'commit', '-qm', message); };
const write = (content: string) => fs.writeFileSync(path.join(repo, '.mcp.json'), content);
/** Commits `content` as `.mcp.json`, then takes the file out again, so only the history has it. */
const passThrough = (content: string) => { write(content); commit('Add'); fs.rmSync(path.join(repo, '.mcp.json')); commit('Remove'); };

async function bundle() {
  const handoffId = randomUUID();
  const snapshot = await prepareHandoffSnapshot({ worktreeRoot: repo, stagingRoot: staging, handoffId });
  const files = () => fs.readdirSync(snapshot.root).sort();
  try { return { result: await prepareHandoffBundle({ snapshot, handoffId, worktreeRoot: repo, bounds: HANDOFF_TRANSFER_DEFAULTS }), files: files() }; }
  catch (error) { return { error: error as HandoffSnapshotError, files: files() }; }
}

beforeAll(async () => { await prepareGitFixture(seed); });
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-bundle-config-')); repo = path.join(root, 'repo'); staging = path.join(root, 'staging');
  const config = path.join(root, 'empty-git-config'); fs.writeFileSync(config, '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', config); vi.stubEnv('GIT_CONFIG_SYSTEM', config); vi.stubEnv('GIT_CONFIG_NOSYSTEM', '0');
  fs.mkdirSync(staging);
  await copyGitFixture(repo, seed);
});
afterEach(() => { vi.unstubAllEnvs(); removeTestTempDirSync(root); });

describe('a bundle and the session config in its history', () => {
  it.each([
    ['generated entries', json({ clubhouse: GENERATED }), 'with session config that Clubhouse generated'],
    ['generated entries next to the user’s own', json({ mine: MINE, clubhouse: GENERATED }), 'with session config that Clubhouse generated'],
    ['a file it can’t read', '{ "mcpServers": ', "that Clubhouse can't check"],
  ])('refuses %s in an earlier commit, says what to do, and writes no bundle', async (_what, content, problem) => {
    passThrough(content);
    const head = git('rev-parse', 'HEAD'); const added = git('rev-parse', 'HEAD~1');
    const { error, files } = await bundle();
    expect(error).toBeInstanceOf(HandoffSnapshotError);
    expect(error).toMatchObject({ code: 'unsafe_entry', file: '.mcp.json' });
    expect(error!.instruction).toContain(problem);
    expect(error!.instruction).toContain(`Commit ${added.slice(0, 10)}`);
    expect(error!.instruction).toContain('Amend or drop that commit');
    expect(error!.instruction).toContain("Removing the file in a later commit isn't enough");
    expect(error!.message).toContain(error!.instruction);
    expect(files).toEqual(['files', 'manifest.json']);
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(git('status', '--porcelain')).toBe('');
  }, 30_000); // real git commands

  it('refuses it on a merged side branch whose changes the merge no longer shows', async () => {
    const main = git('symbolic-ref', '--short', 'HEAD');
    git('checkout', '-q', '-b', 'side'); passThrough(json({ clubhouse: GENERATED }));
    git('checkout', '-q', main); fs.writeFileSync(path.join(repo, 'more.txt'), 'more'); commit('More');
    git('merge', '-q', '--no-ff', '-m', 'Merge', 'side');
    expect((await bundle()).error).toMatchObject({ code: 'unsafe_entry', file: '.mcp.json' });
  }, 30_000); // real git commands

  it('names the commit that added it, not the merge that brought it in', async () => {
    const main = git('symbolic-ref', '--short', 'HEAD');
    git('checkout', '-q', '-b', 'side'); write(json({ clubhouse: GENERATED })); commit('Add');
    const added = git('rev-parse', 'HEAD');
    git('checkout', '-q', main); fs.writeFileSync(path.join(repo, 'more.txt'), 'more'); commit('More');
    git('merge', '-q', '--no-ff', '-m', 'Merge', 'side');
    expect((await bundle()).error!.instruction).toContain(`Commit ${added.slice(0, 10)}`);
  }, 30_000); // real git commands

  it('sends history that holds only the user’s own entries', async () => {
    write(json({ mine: MINE })); commit('Mine');
    const { result, error } = await bundle();
    expect(error).toBeUndefined();
    const clone = path.join(root, 'receiver.git');
    execFileSync('git', ['clone', '-q', '--bare', path.join(result!.root, 'bundle.bin'), clone]);
    expect(JSON.parse(execFileSync('git', ['show', 'HEAD:.mcp.json'], { cwd: clone, encoding: 'utf-8' }))).toEqual({ mcpServers: { mine: MINE } });
  }, 30_000); // real git commands

  it.skipIf(process.platform === 'win32')('sends a link the user committed at a config path', async () => {
    fs.writeFileSync(path.join(repo, 'shared.json'), json({ mine: MINE })); fs.symlinkSync('shared.json', path.join(repo, '.mcp.json')); commit('Link');
    const { result, error } = await bundle();
    expect(error).toBeUndefined();
    expect(result!.manifest.bundle).toBeDefined();
  }, 30_000); // real git commands

  it('doesn’t hold back commits origin already has, but still checks the ones after them', async () => {
    passThrough(json({ clubhouse: GENERATED }));
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    fs.writeFileSync(path.join(repo, 'file.txt'), 'later'); commit('Later');
    expect((await bundle()).error).toBeUndefined();
    passThrough(json({ mine: MINE, clubhouse: GENERATED }));
    expect((await bundle()).error).toMatchObject({ code: 'unsafe_entry', file: '.mcp.json' });
  }, 30_000); // real git commands
});
