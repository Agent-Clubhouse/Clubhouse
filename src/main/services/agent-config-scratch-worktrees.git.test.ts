import { copyGitFixture, GIT_FIXTURE_FORMAT } from '../../../test/git-fixture';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Real git: disposal and the temporary worktrees in an agent's scratch folder (#5269).

const base = vi.hoisted(() => ({ dir: '', locked: '', listed: (_dir: string, _inspecting: boolean): void => {} }));
vi.mock('fs/promises', async original => {
  const actual = await original<typeof import('fs/promises')>();
  return { ...actual, unlink: async (file: fs.PathLike) => {
    if (base.locked && path.basename(String(file)) === 'busy.log') throw Object.assign(new Error(base.locked), { code: base.locked });
    return actual.unlink(file);
  }, readdir: async (dir: string, options?: { withFileTypes: true }) => {
    const entries = await actual.readdir(dir, options);
    base.listed(dir, !!options?.withFileTypes);
    return entries;
  } };
});
vi.mock('./base-dir', () => ({ getBaseDirPath: () => base.dir }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-settings-service', () => ({
  readProjectAgentDefaults: vi.fn(async () => ({})),
}));
vi.mock('./agent-system', () => ({ resolveOrchestrator: vi.fn() }));
vi.mock('./chat-idle-settings', () => ({ setAgentIdleSleep: vi.fn() }));

import { clearAgentConfigCache, deleteForce, deleteUnregister, disposeHelper, flushAllAgentConfigs, getDisposeChecks } from './agent-config';
import { appLog } from './log-service';
import { agentRegistry } from './agent-registry';
import { agentScratchDir } from './agent-scratch';
import { withDeleteReview, type DeleteReviewProgress } from './delete-review-guard';
import { removeScratchWorktrees } from './agent-loss-checks';
import { buildWildcardContext } from './agent-wildcards';
import { replaceManagedWildcards } from '../../shared/wildcard-replacer';
import { BUILTIN_TEXT } from './managed-agents/builtin-text';
import type { DurableAgentConfig } from '../../shared/types';

const HELPER = 'durable_2_a';
let root: string;
let project: string;

function git(args: string[], cwd = project): string {
  return execFileSync('git', [
    '-c', 'user.name=Clubhouse Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false',
    ...args,
  ], { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function commit(cwd: string, file: string): void {
  fs.writeFileSync(path.join(cwd, file), `${file}\n`);
  git(['add', file], cwd);
  git(['commit', '-q', '-m', `add ${file}`], cwd);
}

function scratch(name: string, agentId = HELPER): string {
  const dir = path.join(agentScratchDir(agentId)!, name);
  git(['worktree', 'add', '-q', '--detach', dir, 'main']);
  return dir;
}

const real = (dir: string) => fs.realpathSync.native(dir);
const listed = () => git(['worktree', 'list', '--porcelain']).split(/\r?\n/)
  .filter((line) => line.startsWith('worktree ')).map((line) => path.basename(line.slice('worktree '.length)));

beforeEach(async () => {
  clearAgentConfigCache();
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-scratch-')));
  vi.stubEnv('HOME', root);
  vi.stubEnv('USERPROFILE', root);
  base.dir = path.join(root, 'base');
  base.locked = '';
  base.listed = () => {};
  project = path.join(root, 'project');
  await copyGitFixture(project, { files: { 'README.md': 'README.md\n' }, message: 'add README.md' });
  const remote = path.join(root, 'remote.git');
  git(['init', '-q', '--bare', GIT_FIXTURE_FORMAT, remote]);
  git(['remote', 'add', 'origin', remote]);
  git(['push', '-q', 'origin', 'main']);

  const worktreePath = path.join(project, '.clubhouse', 'agents', 'helper-a');
  git(['worktree', 'add', '-q', '-b', 'helper-a/standby', worktreePath, 'main']);
  const agents: DurableAgentConfig[] = [{
    id: HELPER, name: 'helper-a', color: 'blue', createdAt: '2026-12-08T00:00:00.000Z',
    worktreePath, branch: 'helper-a/standby', parentAgentId: 'durable_1_orch',
  }];
  fs.writeFileSync(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify(agents, null, 2));
});

afterEach(async () => {
  await flushAllAgentConfigs();
  clearAgentConfigCache();
  vi.unstubAllEnvs();
  removeTestTempDirSync(root);
});

describe('disposing a helper with temporary worktrees', () => {
  it('removes temporary files after disposal, logs their size, and never follows a sibling link', async () => {
    const dir = agentScratchDir(HELPER)!;
    const other = agentScratchDir('durable_1_orch')!;
    fs.mkdirSync(path.join(dir, 'DerivedData', 'Build'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'DerivedData', 'Build', 'trace'), '12345');
    fs.writeFileSync(path.join(dir, 'build.log'), 'log');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'keep'), 'safe');
    fs.symlinkSync(other, path.join(dir, 'sibling'), 'junction');

    expect((await disposeHelper(project, HELPER)).ok).toBe(true);
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.readFileSync(path.join(other, 'keep'), 'utf8')).toBe('safe');
    expect(appLog).toHaveBeenCalledWith('core:agent-config', 'info', expect.stringContaining('scratch'),
      { meta: { agentId: HELPER, reason: 'disposed', reclaimedBytes: 8 } });
  });

  it.each(['EBUSY', 'EPERM'])('finishes disposal and logs a locked scratch file (%s)', async code => {
    const dir = agentScratchDir(HELPER)!;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'busy.log'), 'locked');
    base.locked = code;
    expect((await disposeHelper(project, HELPER)).ok).toBe(true);
    expect(fs.existsSync(path.join(dir, 'busy.log'))).toBe(true);
    expect(appLog).toHaveBeenCalledWith('core:agent-config', 'warn', expect.stringContaining('scratch'),
      { meta: expect.objectContaining({ agentId: HELPER, error: code, reclaimedBytes: 0 }) });
  });

  it('also cleans up on direct agent deletion after removing a safe worktree', async () => {
    const dir = agentScratchDir(HELPER)!;
    scratch('clean');
    fs.writeFileSync(path.join(dir, 'build.log'), 'done');
    expect((await deleteForce(project, HELPER)).ok).toBe(true);
    expect(fs.existsSync(dir)).toBe(false);
    expect(listed()).toEqual(['project']);
  });

  it('preserves a clean scratch worktree that is another running agent’s cwd', async ({ onTestFinished }) => {
    const cwd = scratch('running');
    agentRegistry.register('quick_9_other', { projectPath: project, cwd, orchestrator: 'claude-code', runtime: 'pty' });
    onTestFinished(() => agentRegistry.untrack('quick_9_other'));
    expect((await disposeHelper(project, HELPER)).ok).toBe(true);
    expect(listed()).toContain('running');
    expect(fs.existsSync(path.join(cwd, '.git'))).toBe(true);
  });

  it('preserves a clean scratch checkout and its sibling files when a quick agent uses a cwd alias', async ({ onTestFinished }) => {
    const checkout = scratch('aliased');
    const alias = path.join(root, 'checkout-alias');
    fs.symlinkSync(checkout, alias, 'junction');
    const log = path.join(agentScratchDir(HELPER)!, 'build.log');
    fs.writeFileSync(log, 'kept');
    const runId = 'quick_9_alias';
    agentRegistry.register(runId, { projectPath: project, cwd: alias, orchestrator: 'claude-code', runtime: 'pty' });
    onTestFinished(() => agentRegistry.untrack(runId));

    expect((await disposeHelper(project, HELPER)).ok).toBe(true);
    expect(agentRegistry.get(runId)?.cwd).toBe(alias);
    expect(listed()).toContain('aliased');
    expect(fs.readFileSync(path.join(alias, 'README.md'), 'utf8')).toBe('README.md\n');
    expect(fs.readFileSync(log, 'utf8')).toBe('kept');
  });

  it('leaves files alone for unregister, which explicitly keeps files on disk', async () => {
    const dir = scratch('keep');
    expect((await deleteUnregister(project, HELPER)).ok).toBe(true);
    expect(fs.existsSync(dir)).toBe(true);
  });

  it.each(['locked', 'unpushed'])('preserves all scratch when git keeps a %s worktree, even with force', async (reason) => {
    const dir = scratch(reason);
    if (reason === 'locked') git(['worktree', 'lock', dir]);
    else commit(dir, 'local-only');
    const log = path.join(agentScratchDir(HELPER)!, 'build.log');
    fs.writeFileSync(log, 'kept');
    expect((await disposeHelper(project, HELPER, { force: true })).ok).toBe(true);
    expect(listed()).toContain(reason);
    expect(fs.readFileSync(log, 'utf8')).toBe('kept');
    expect(fs.existsSync(path.join(dir, '.git'))).toBe(true);
  });

  it('never removes a locked worktree through its clean enclosing worktree', async () => {
    const outer = scratch('outer');
    fs.mkdirSync(path.join(project, '.git', 'info'), { recursive: true });
    fs.appendFileSync(path.join(project, '.git', 'info', 'exclude'), '\ninner/\n');
    const inner = scratch(path.join('outer', 'inner'));
    git(['worktree', 'lock', inner]);
    expect(git(['status', '--porcelain'], outer)).toBe('');
    expect((await disposeHelper(project, HELPER)).ok).toBe(true);
    expect(fs.existsSync(path.join(inner, '.git'))).toBe(true);
  });

  it('keeps another repository that git worktree list cannot see', async () => {
    const dir = path.join(agentScratchDir(HELPER)!, 'other');
    git(['init', '-q', dir]);
    commit(dir, 'local');
    expect((await disposeHelper(project, HELPER)).ok).toBe(true);
    expect(git(['log', '-1', '--format=%s'], dir).trim()).toBe('add local');
  });

  it('never enters a linked scratch root, even to ask git to remove a clean worktree', async () => {
    const outside = path.join(root, 'elsewhere');
    const dir = path.join(outside, HELPER, 'review');
    git(['worktree', 'add', '-q', '--detach', dir, 'main']);
    fs.mkdirSync(base.dir, { recursive: true });
    fs.symlinkSync(outside, path.dirname(agentScratchDir(HELPER)!), 'junction');
    expect((await disposeHelper(project, HELPER)).ok).toBe(true);
    expect(listed()).toContain('review');
    expect(fs.existsSync(path.join(dir, '.git'))).toBe(true);
  });

  it('removes a clean one whose HEAD is pushed', async () => {
    const dir = scratch('review');
    commit(dir, 'x.txt');
    fs.writeFileSync(path.join(agentScratchDir(HELPER)!, 'build.log'), 'done');
    git(['push', '-q', 'origin', 'HEAD:refs/heads/side'], dir);

    expect(await getDisposeChecks(project, HELPER)).toEqual({ dirty: 0, unpushed: 0, unmerged: 0, unmergedBase: 'origin/main' });
    expect((await disposeHelper(project, HELPER)).ok).toBe(true);

    expect(fs.existsSync(dir)).toBe(false);
    expect(listed()).toEqual(['project']);
    expect(fs.existsSync(agentScratchDir(HELPER)!)).toBe(false);
    expect(git(['ls-remote', '--heads', 'origin'])).toContain('refs/heads/side');
  });

  it('removes one whose HEAD is only merged into local main, keeping its branch', async () => {
    const dir = scratch('merge');
    git(['checkout', '-q', '-b', 'side'], dir);
    commit(dir, 'x.txt');
    git(['merge', '-q', '--ff-only', 'side']);

    expect((await disposeHelper(project, HELPER)).ok).toBe(true);

    expect(fs.existsSync(dir)).toBe(false);
    expect(git(['rev-parse', '--verify', 'refs/heads/side'])).toBeTruthy();
  });

  it('blocks on a dirty one and lists it', async () => {
    const dir = scratch('dirty');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'draft\n');

    const result = await disposeHelper(project, HELPER);

    expect(result.ok).toBe(false);
    expect(result.checks).toMatchObject({ dirty: 1, unpushed: 0, scratch: [{ path: real(dir), dirty: 1, unpushed: 0 }] });
    expect(result.message).toContain(real(dir));
    expect(fs.existsSync(path.join(dir, 'notes.txt'))).toBe(true);
  });

  it('sees untracked files when git is configured to hide them', async () => {
    git(['config', 'status.showUntrackedFiles', 'no']);
    const dir = scratch('hidden');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'draft\n');

    expect((await disposeHelper(project, HELPER)).checks).toMatchObject({ dirty: 1, scratch: [{ path: real(dir), dirty: 1 }] });
    expect((await disposeHelper(project, HELPER, { force: true })).ok).toBe(true);
    expect(fs.existsSync(path.join(dir, 'notes.txt'))).toBe(true);
  });

  it('touches nothing when the scratch folder is a link to somewhere else', async () => {
    const elsewhere = path.join(root, 'elsewhere');
    const outside = path.join(elsewhere, 'review');
    git(['worktree', 'add', '-q', '--detach', outside, 'main']);
    fs.mkdirSync(path.dirname(agentScratchDir(HELPER)!), { recursive: true });
    // A junction needs no privileges on Windows; the type is ignored elsewhere.
    fs.symlinkSync(elsewhere, agentScratchDir(HELPER)!, 'junction');

    expect((await disposeHelper(project, HELPER)).ok).toBe(true);

    expect(fs.existsSync(outside)).toBe(true);
    expect(fs.lstatSync(agentScratchDir(HELPER)!).isSymbolicLink()).toBe(true);
  });

  it('blocks on unpushed commits', async () => {
    const dir = scratch('unpushed');
    commit(dir, 'x.txt');

    const result = await disposeHelper(project, HELPER);

    expect(result.ok).toBe(false);
    expect(result.checks).toMatchObject({ dirty: 0, unpushed: 1, scratch: [{ path: real(dir), unpushed: 1 }] });
    expect(fs.existsSync(dir)).toBe(true);
  });

  it('blocks on unpushed commits when the folder was deleted by hand', async () => {
    const dir = scratch('gone');
    commit(dir, 'x.txt');
    fs.rmSync(dir, { recursive: true, force: true });

    expect((await getDisposeChecks(project, HELPER)).unpushed).toBe(1);
  });

  it('leaves worktrees outside the scratch folder alone, whatever they hold', async () => {
    const outside = path.join(root, 'elsewhere');
    git(['worktree', 'add', '-q', '--detach', outside, 'main']);
    fs.writeFileSync(path.join(outside, 'notes.txt'), 'draft\n');
    const clean = scratch('other-agent', 'durable_9_other');
    const missing = path.join(root, 'unplugged');
    git(['worktree', 'add', '-q', '--detach', missing, 'main']);
    fs.rmSync(missing, { recursive: true, force: true });
    scratch('mine');

    expect(await getDisposeChecks(project, HELPER)).toEqual({ dirty: 0, unpushed: 0, unmerged: 0, unmergedBase: 'origin/main' });
    expect((await disposeHelper(project, HELPER)).ok).toBe(true);

    expect(fs.existsSync(path.join(outside, 'notes.txt'))).toBe(true);
    expect(fs.existsSync(clean)).toBe(true);
    expect(listed().sort()).toEqual(['elsewhere', 'other-agent', 'project', 'unplugged']);
  });

  it('with force, disposes and keeps the ones holding work', async () => {
    const dirty = scratch('dirty');
    fs.writeFileSync(path.join(dirty, 'notes.txt'), 'draft\n');
    const clean = scratch('clean');
    const log = path.join(agentScratchDir(HELPER)!, 'build.log');
    fs.writeFileSync(log, 'kept');

    const result = await disposeHelper(project, HELPER, { force: true });

    expect(result.ok).toBe(true);
    expect(fs.existsSync(path.join(dirty, 'notes.txt'))).toBe(true);
    expect(fs.existsSync(clean)).toBe(false);
    expect(fs.readFileSync(log, 'utf8')).toBe('kept');
    expect(fs.existsSync(path.join(project, '.clubhouse', 'agents', 'helper-a'))).toBe(false);
  });

  it('blocks on an unpushed commit made on a scratch worktree even when it checks out local main (#5883)', async () => {
    // Detach the main repo so a scratch worktree can check out local main directly.
    git(['checkout', '-q', '--detach', 'main']);
    const dir = path.join(agentScratchDir(HELPER)!, 'on-main');
    git(['worktree', 'add', '-q', dir, 'main']);
    commit(dir, 'local-main-only.txt');

    const checks = await getDisposeChecks(project, HELPER);
    expect(checks.unpushed).toBe(1);
    expect(checks.scratch).toEqual([{ path: real(dir), dirty: 0, unpushed: 1 }]);
    expect((await disposeHelper(project, HELPER)).ok).toBe(false);
    expect(fs.existsSync(dir)).toBe(true);
  });
});

describe('a reviewed deletion whose approval lapses during scratch cleanup', () => {
  let lapsed = false;
  const progress = new Set<DeleteReviewProgress>();
  beforeEach(() => { lapsed = false; progress.clear(); });
  const reviewed = <T>(run: () => T) => withDeleteReview(async () => {}, run, undefined,
    () => { if (lapsed) throw new Error('approval expired'); }, { force: false, progress });
  const worktree = () => path.join(project, '.clubhouse', 'agents', 'helper-a');
  const saved = async (): Promise<DurableAgentConfig[]> => {
    await flushAllAgentConfigs();
    return JSON.parse(fs.readFileSync(path.join(project, '.clubhouse', 'agents.json'), 'utf8'));
  };

  it.each(['during review', 'at submission'])('stops at the first temporary checkout if refused %s', async when => {
    const paths = [scratch('one'), scratch('two')];
    const [helper] = await saved();
    const denial = new Error('approval expired');
    const guard = vi.fn(async () => { if (when === 'during review') throw denial; });
    const effect = vi.fn();
    const check = vi.fn(() => { if (when === 'at submission') throw denial; });

    await expect(withDeleteReview(guard, () => removeScratchWorktrees(project, helper), effect, check))
      .rejects.toBe(denial);

    expect(guard).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledTimes(when === 'at submission' ? 1 : 0);
    expect(effect).not.toHaveBeenCalled();
    for (const folder of paths) expect(fs.existsSync(folder)).toBe(true);
  });

  it('keeps the empty scratch folder, the worktree and the record', async () => {
    const dir = agentScratchDir(HELPER)!;
    const temporary = scratch('clean');
    base.listed = (listing) => { if (listing === dir) lapsed = true; };

    const result = await reviewed(() => disposeHelper(project, HELPER));

    expect(result).toMatchObject({ ok: false, message: 'approval expired' });
    expect(fs.existsSync(temporary)).toBe(false);
    expect(fs.existsSync(dir)).toBe(true);
    expect(fs.existsSync(worktree())).toBe(true);
    expect([...progress]).toEqual(['scratch']);
    expect((await saved())[0].disposedAt).toBeUndefined();
  });

  it('keeps the empty scratch folder when a run registers through an alias during the final listing', async ({ onTestFinished }) => {
    const dir = agentScratchDir(HELPER)!;
    const temporary = scratch('clean');
    const alias = path.join(root, 'scratch-alias');
    fs.symlinkSync(dir, alias, 'junction');
    const [helper] = await saved();
    const runId = 'quick_9_late';
    onTestFinished(() => agentRegistry.untrack(runId));
    base.listed = listing => {
      if (listing === dir) agentRegistry.register(runId, { projectPath: project, cwd: alias, orchestrator: 'claude-code', runtime: 'pty' });
    };
    const effect = vi.fn();
    await withDeleteReview(async () => {}, () => removeScratchWorktrees(project, helper), effect, undefined, { force: false, progress });

    expect(agentRegistry.get(runId)?.cwd).toBe(alias);
    expect(fs.existsSync(temporary)).toBe(false);
    expect(fs.readdirSync(alias)).toEqual([]);
    expect(effect).toHaveBeenCalledTimes(1);
    expect([...progress]).toEqual(['scratch']);
  });

  it.each(['disposal', 'deletion'])('reports a failed %s, keeping the files not yet removed', async (operation) => {
    const dir = agentScratchDir(HELPER)!;
    fs.mkdirSync(dir, { recursive: true });
    const log = path.join(dir, 'build.log');
    fs.writeFileSync(log, 'kept');
    base.listed = (listing, inspecting) => { if (listing === dir && !inspecting) lapsed = true; };

    const result = await reviewed(() => (operation === 'disposal' ? disposeHelper : deleteForce)(project, HELPER));

    expect(result).toMatchObject({ ok: false, message: 'approval expired' });
    expect(fs.readFileSync(log, 'utf8')).toBe('kept');
    // The record and worktree went while approval was current.
    expect(fs.existsSync(worktree())).toBe(false);
    expect((await saved()).filter((row) => !row.disposedAt)).toEqual([]);
  });

  it('removes all of it while approval stays current', async () => {
    const temporary = scratch('clean');
    expect((await reviewed(() => disposeHelper(project, HELPER))).ok).toBe(true);
    expect(fs.existsSync(temporary)).toBe(false);
    expect(fs.existsSync(agentScratchDir(HELPER)!)).toBe(false);
  });
});

describe('the scratch folder in built-in instructions', () => {
  it.each(['helper.md', 'orchestrator.md', 'quality-assurance.md'] as const)('%s names this agent\'s folder', (file) => {
    const ctx = buildWildcardContext({ id: HELPER, name: 'helper-a', color: 'blue', createdAt: '' }, project);
    const text = replaceManagedWildcards(BUILTIN_TEXT[file], ctx);
    expect(text).toContain(`under \`${path.join(base.dir, 'scratch', HELPER).split(path.sep).join('/')}\``);
    expect(text).not.toContain('@@ScratchPath');
  });

  it.each([HELPER, 'quick_123_abcd'])('gives %s its own lazy path in the base instructions', (id) => {
    const dir = agentScratchDir(id)!;
    const ctx = buildWildcardContext({ id, name: 'agent', color: 'blue', createdAt: '' }, project);
    const text = replaceManagedWildcards(BUILTIN_TEXT['clubhouse-basics.md'], ctx);
    expect(text).toContain(dir.split(path.sep).join('/'));
    expect(text).toContain('$CLUBHOUSE_SCRATCH_DIR');
    expect(text).toContain('DerivedData');
    expect(text).toContain('published artifacts');
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('gives no folder to an id that could escape it', () => {
    expect(agentScratchDir(path.join('..', 'x'))).toBeNull();
  });
});
