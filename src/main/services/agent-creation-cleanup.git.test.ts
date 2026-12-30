import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDir } from '../../../test/temp-dir';
import type { DurableAgentConfig, DurableCreationEvent } from '../../shared/types';
import { cancelDurableCreation, onDurableCreationEvent, startDurableCreation } from './agent-creation';
import { clearAgentConfigCache, deleteDurable, deleteUnregister, flushAgentConfig } from './agent-config';
import { projectGitEnv } from './project-git-env';

vi.mock('./base-dir', () => ({ getBaseDirPath: () => path.join(root, 'home', '.clubhouse-test') }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));

const params = { name: 'candidate', color: 'blue' };
const branch = 'candidate/standby';
const ref = `refs/heads/${branch}`;
const setupError = 'fixture setup failed';
let root: string;
let project: string;
let checkout: string;
let start: string;
let originalRegistrations: string;
let unsubscribe: () => void;
const events: DurableCreationEvent[] = [];

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: project, env: projectGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

const registrations = () => git('worktree', 'list', '--porcelain', '-z');
const registeredCheckout = () => `worktree ${checkout.split(path.sep).join('/')}\0`;
const tracked = () => path.join(checkout, 'tracked.txt');
const diskAgents = (folder = path.join(project, '.clubhouse')) =>
  JSON.parse(fs.readFileSync(path.join(folder, 'agents.json'), 'utf8')) as DurableAgentConfig[];

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-create-rollback-')));
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('XDG_CONFIG_HOME', home);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(home, 'gitconfig'));
  project = path.join(root, 'project');
  checkout = path.join(project, '.clubhouse', 'agents', params.name);
  fs.mkdirSync(project);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture User');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  fs.mkdirSync(path.join(project, 'nested'));
  fs.writeFileSync(path.join(project, 'nested', 'tracked.txt'), 'nested content\n');
  fs.writeFileSync(path.join(project, 'tracked.txt'), 'initial content\n');
  fs.writeFileSync(path.join(project, '.gitignore'), 'ignored.cache\n');
  git('add', '--', 'tracked.txt', 'nested/tracked.txt', '.gitignore');
  git('commit', '-qm', 'Initial commit');
  start = git('rev-parse', 'HEAD').trim();
  originalRegistrations = registrations();
  unsubscribe = onDurableCreationEvent(event => events.push(event));
});

afterEach(async () => {
  unsubscribe();
  events.length = 0;
  clearAgentConfigCache();
  vi.unstubAllEnvs();
  await removeTestTempDir(root);
});

async function failAfterAdd(change: () => void = () => {}) {
  const started = await startDurableCreation(project, params, {
    injectRequired: true,
    inject: async () => {
      change();
      throw new Error(setupError);
    },
  });
  expect(await started.done).toBe('failed');
  return started;
}

function expectCheckoutRemoved() {
  expect(fs.existsSync(checkout)).toBe(false);
  expect(fs.existsSync(path.join(project, '.git', 'worktrees', params.name))).toBe(false);
  expect(registrations()).toBe(originalRegistrations);
  expect(git('rev-parse', 'HEAD').trim()).toBe(start);
}

describe('creation rollback of a real linked checkout', () => {
  it('cancels after add, removes checkout and registration, and frees the folder and branch', async () => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = await startDurableCreation(project, params, { inject: async () => { enter(); await gate; } });
    let cancelled: Promise<boolean> | undefined;
    try {
      await Promise.race([entered, started.done.then(() => { throw new Error('Creation ended before injection'); })]);
      expect(fs.readFileSync(tracked(), 'utf8')).toBe('initial content\n');
      expect(registrations()).toContain(registeredCheckout());
      expect(git('rev-parse', ref).trim()).toBe(start);
      cancelled = cancelDurableCreation(project, started.agentId);
    } finally {
      release();
    }
    await expect(cancelled).resolves.toBe(true);
    expect(await started.done).toBe('cancelled');
    expectCheckoutRemoved();
    expect(() => git('show-ref', '--verify', ref)).toThrow();
    expect(events.at(-1)).toMatchObject({ stage: 'cancelled', agentId: started.agentId });
    expect(diskAgents()).toEqual([]);

    const again = await startDurableCreation(project, params);
    expect(await again.done).toBe('ready');
    expect(registrations()).toContain(registeredCheckout());
  });

  it('rolls back a required setup failure and leaves a deletable failure record', async () => {
    let checkedOut = false;
    const started = await failAfterAdd(() => {
      checkedOut = fs.existsSync(tracked()) && registrations().includes(registeredCheckout());
    });
    expect(checkedOut).toBe(true);
    expectCheckoutRemoved();
    expect(() => git('show-ref', '--verify', ref)).toThrow();
    const failed = diskAgents()[0];
    expect(failed.creation).toMatchObject({ state: 'failed', reason: `Could not set up the new agent: ${setupError}` });
    expect(failed.creation?.cleanupPending).toBeUndefined();
    expect(failed.worktreePath).toBeUndefined();
    expect(failed.branch).toBeUndefined();
    await deleteDurable(project, started.agentId);
    await flushAgentConfig(project);
    expect(diskAgents()).toEqual([]);
  });

  it('removes a clean checkout on a reused branch and retains the branch', async () => {
    git('branch', '--', branch);
    await failAfterAdd();
    expectCheckoutRemoved();
    expect(git('rev-parse', ref).trim()).toBe(start);
    expect(diskAgents()[0].creation?.cleanupPending).toBeUndefined();
  });

  const changes = [
    ['a tracked edit', () => {
      fs.writeFileSync(tracked(), 'local work');
      return () => expect(fs.readFileSync(tracked(), 'utf8')).toBe('local work');
    }],
    ['an ignored file', () => {
      const ignored = path.join(checkout, 'ignored.cache');
      fs.writeFileSync(ignored, 'ignored local work');
      git('-C', checkout, 'check-ignore', '--', 'ignored.cache');
      return () => expect(fs.readFileSync(ignored, 'utf8')).toBe('ignored local work');
    }],
    ['a staged edit with the checkout restored', () => {
      fs.writeFileSync(tracked(), 'staged local work');
      git('-C', checkout, 'add', '--', 'tracked.txt');
      fs.writeFileSync(tracked(), 'initial content\n');
      return () => expect(git('-C', checkout, 'show', ':tracked.txt')).toBe('staged local work');
    }],
    ['an assume-unchanged entry', () => {
      git('-C', checkout, 'update-index', '--assume-unchanged', 'tracked.txt');
      fs.writeFileSync(tracked(), 'hidden local work');
      return () => expect(fs.readFileSync(tracked(), 'utf8')).toBe('hidden local work');
    }],
    ['an unexpected empty directory', () => {
      const extra = path.join(checkout, '.extra');
      fs.mkdirSync(extra);
      return () => expect(fs.statSync(extra).isDirectory()).toBe(true);
    }],
    ['a changed Git link', () => {
      const link = path.join(checkout, '.git');
      fs.writeFileSync(link, 'gitdir: nowhere\n');
      return () => expect(fs.readFileSync(link, 'utf8')).toBe('gitdir: nowhere\n');
    }],
    ['a locked registration', () => {
      git('worktree', 'lock', '--reason', 'fixture lock', '--', checkout);
      return () => expect(registrations()).toContain('locked fixture lock\0');
    }],
    ['a changed branch tip', () => {
      git('-C', checkout, 'commit', '--allow-empty', '-qm', 'Local commit');
      const tip = git('rev-parse', ref);
      return () => { expect(tip.trim()).not.toBe(start); expect(git('rev-parse', ref)).toBe(tip); };
    }],
  ] as const;

  it.each(changes)('retains %s for explicit review', async (_description, change) => {
    let verify: (() => void) | undefined;
    const started = await failAfterAdd(() => { verify = change(); });
    expect(verify).toBeTypeOf('function');
    verify!();
    expect(registrations()).toContain(registeredCheckout());
    expect(git('show-ref', '--verify', ref)).toContain(ref);
    expect(diskAgents()[0]).toMatchObject({ worktreePath: checkout, branch, creation: { state: 'failed', cleanupPending: true } });
    if (_description === 'a changed Git link') return;
    await expect(deleteDurable(project, started.agentId)).rejects.toThrow(/preserved/i);
    await expect(deleteUnregister(project, started.agentId)).resolves.toMatchObject({ ok: true, branch: { status: 'kept' } });
    await flushAgentConfig(project);
    expect(diskAgents()).toEqual([]);
    expect(registrations()).toContain(registeredCheckout());
    verify!();
  });

  it.each([
    ['a ref only this checkout has', () => git('-C', checkout, 'update-ref', 'refs/worktree/keep', start),
      () => expect(git('-C', checkout, 'rev-parse', 'refs/worktree/keep').trim()).toBe(start)],
    ['a changed repository config', () => git('config', 'fixture.changed', 'true'),
      () => expect(git('config', '--get', 'fixture.changed').trim()).toBe('true')],
  ] as const)('does not roll back with %s', async (_description, change, verify) => {
    await failAfterAdd(() => { change(); });
    verify();
    expect(registrations()).toContain(registeredCheckout());
    expect(fs.readFileSync(tracked(), 'utf8')).toBe('initial content\n');
    expect(git('rev-parse', ref).trim()).toBe(start);
    expect(diskAgents()[0].creation).toMatchObject({ state: 'failed', cleanupPending: true });
  });

  it('saves a failed state when the checkout parent moves but record storage is still safe', async () => {
    const moved = path.join(project, 'moved-agents');
    const started = await failAfterAdd(() => fs.renameSync(path.dirname(checkout), moved));
    expect(fs.readFileSync(path.join(moved, params.name, 'tracked.txt'), 'utf8')).toBe('initial content\n');
    expect(git('show-ref', '--verify', ref)).toContain(ref);
    expect(events.at(-1)).toMatchObject({ stage: 'failed', agentId: started.agentId, config: { creation: { cleanupPending: true } } });
    expect(diskAgents()[0].creation).toMatchObject({ state: 'failed', cleanupPending: true });
  });

  it('reports failure without writing a replacement record store', async () => {
    const moved = path.join(project, 'original-storage');
    const clubhouse = path.join(project, '.clubhouse');
    const started = await failAfterAdd(() => {
      fs.renameSync(clubhouse, moved);
      fs.mkdirSync(clubhouse);
    });
    expect(events.at(-1)).toMatchObject({
      stage: 'failed', agentId: started.agentId, config: { creation: { state: 'failed', cleanupPending: true } },
      reason: expect.stringContaining('Restore access'),
    });
    expect(fs.readdirSync(clubhouse)).toEqual([]);
    expect(diskAgents(moved)[0].creation?.state).toBe('creating');
    expect(fs.readFileSync(path.join(moved, 'agents', params.name, 'tracked.txt'), 'utf8')).toBe('initial content\n');
    expect(git('show-ref', '--verify', ref)).toContain(ref);
  });
});
