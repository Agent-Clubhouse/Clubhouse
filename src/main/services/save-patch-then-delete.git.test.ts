import { copyGitFixture } from '../../../test/git-fixture';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Real git, real removal: "Save as patch, then delete" must never delete work the patch doesn't hold.

const m = vi.hoisted(() => ({
  root: '',
  isAgentRunning: vi.fn(() => false),
  helpers: [] as unknown[],
  /** Stands in for the move to the Trash. */
  removal: undefined as undefined | ((run: () => void) => Promise<void>),
}));
// Inject faults at the move itself, after the real approval and patch accounting.
vi.mock('electron', () => ({
  app: { getPath: () => m.root, isPackaged: false, on: vi.fn(), once: vi.fn() },
  shell: {
    trashItem: async (file: string) => {
      const move = () => fs.renameSync(file, path.join(fs.mkdtempSync(path.join(m.root, 'trash-')), path.basename(file)));
      if (m.removal) await m.removal(move);
      else move();
    },
  },
}));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => m.root }));
vi.mock('fs', async (original) => ({
  ...await original<typeof import('fs')>(),
  watch: vi.fn(() => ({ on: vi.fn().mockReturnThis(), close: vi.fn() })),
}));
vi.mock('./agent-running', () => ({ isAgentRunning: m.isAgentRunning }));
vi.mock('./agent-system', () => ({
  resolveOrchestrator: vi.fn(), isAgentRunning: m.isAgentRunning, killAgent: vi.fn(() => { throw new Error('Nothing may be stopped'); }),
}));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('./free-agent-settings', () => ({ accessForNewAgent: vi.fn(), agentAccess: vi.fn(), getPermissionMode: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./settings-audit', () => ({ auditChanged: vi.fn(), auditChanges: vi.fn(), withSettingsSurface: (_surface: string, _principal: string, run: () => unknown) => run() }));
vi.mock('./managed-agents/changed-notice', () => ({ noteManagedSettingsChanged: vi.fn() }));
vi.mock('./managed-agents/delivery-records', () => ({ forgetDelivery: vi.fn() }));
vi.mock('./agent-runtime/chat-media-retention', () => ({ removeAgentChatMedia: vi.fn(async () => {}) }));
vi.mock('./grant-requests', () => ({ dropGrantRequestsFor: vi.fn() }));
vi.mock('./helper-auto-state', () => ({ forgetAutoHelper: vi.fn() }));
vi.mock('./helper-index', () => ({ listHelpersEverywhere: vi.fn(async () => m.helpers) }));
vi.mock('./dispatcher/dispatcher-service', () => ({ isDispatcherIdentityAgentId: () => false, isDispatcherPath: () => false }));
vi.mock('./orchestration-policy', () => ({
  settleHelpers: vi.fn(), withAgentLock: async (_project: string, _agent: string, run: () => unknown) => run(),
}));

import {
  beginDurableCreation, captureSavePatchPreview, clearAgentConfigCache, deleteSaveAsPatch, flushAllAgentConfigs,
  getDurableConfig, isDurableCreationActive, prepareSaveAsPatch, updateDurableConfig, withSavePatchPreview,
} from './agent-config';
import { deleteAgent } from './agent-delete';
import { agentRegistry } from './agent-registry';
import { isAgentRunning } from './agent-system';
import { withDeleteReview } from './delete-review-guard';
import type { DeleteResult, DurableAgentConfig } from '../../shared/types';

const ISOLATION_ENV = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'];
const savedEnv: Record<string, string | undefined> = {};

let project: string;
let wt: string;
let patch: string;
let base: string;
let agents: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
const write = (file: string, content: string) => fs.writeFileSync(path.join(wt, file), content);
const read = (file: string) => fs.readFileSync(file, 'utf-8');
const branches = () => git(project, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n');
const savedAgents = async (): Promise<DurableAgentConfig[]> => { await flushAllAgentConfigs(); return JSON.parse(read(agents)); };

function register(...folders: string[]): void {
  fs.writeFileSync(path.join(m.root, 'projects.json'),
    JSON.stringify({ version: 1, projects: folders.map((folder, i) => ({ id: `project-${i}`, name: `Project ${i}`, path: folder })) }));
}

/** Changes the saved agent, and loads the list as an open window has it. */
async function saveAgent(changes: Partial<DurableAgentConfig> = {}): Promise<void> {
  clearAgentConfigCache(project);
  const agent = { id: 'agent', name: 'Original', color: 'blue', createdAt: '2026-01-01T00:00:00.000Z', worktreePath: wt, branch: 'agent', branchOwned: true, branchStartSha: base };
  fs.writeFileSync(agents, JSON.stringify([{ ...agent, ...changes }]));
  await updateDurableConfig(project, 'not-present', {});
}

const request = () => ({ mode: 'save-patch' as const, savePath: patch });

/** Opens the delete dialog, lets `meanwhile` happen, and saves. */
async function deleteFromDialog(meanwhile: () => void = () => {}) {
  const source = await captureSavePatchPreview(project, 'agent');
  meanwhile();
  return withSavePatchPreview(source, () => {}, () => deleteAgent(project, 'agent', request()));
}

/** The worktree, its branch and the agent are still there. */
async function expectKept(result: DeleteResult, reason: string): Promise<void> {
  expect(result.ok).toBe(false);
  expect(result.message).toContain(reason);
  expect(fs.existsSync(path.join(wt, 'tracked.txt'))).toBe(true);
  expect(branches()).toContain('agent');
  expect((await savedAgents()).map((agent) => agent.id)).toEqual(['agent']);
}

beforeAll(() => {
  for (const key of ISOLATION_ENV) savedEnv[key] = process.env[key];
});

beforeEach(async () => {
  vi.mocked(isAgentRunning).mockReturnValue(false);
  m.helpers = [];
  m.removal = undefined;
  m.root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-patch-delete-')));
  vi.stubEnv('HOME', m.root);
  vi.stubEnv('USERPROFILE', m.root);
  process.env.GIT_CONFIG_GLOBAL = path.join(m.root, 'empty.gitconfig');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '');
  project = path.join(m.root, 'project');
  // Exercise the real storage layout used by planDurableWorktree.
  wt = path.join(project, '.clubhouse', 'agents', 'worktree');
  patch = path.join(m.root, 'chosen.patch');
  agents = path.join(project, '.clubhouse', 'agents.json');
  await copyGitFixture(project, {
    message: 'base',
    files: { 'tracked.txt': 'base\n', 'other.txt': 'other\n', '.gitignore': '.env\n.clubhouse/\n' },
  });
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  base = git(project, 'rev-parse', 'HEAD');
  git(project, 'worktree', 'add', '-q', '-b', 'agent', wt);
  register(project);
  await saveAgent();
});

it('refuses to prepare or delete a linked sibling outside the project agent folders', async () => {
  const sibling = path.join(m.root, 'sibling');
  git(project, 'worktree', 'move', wt, sibling);
  wt = sibling;
  await saveAgent();
  const note = path.join(sibling, 'notes.txt');
  fs.writeFileSync(note, 'keep this');
  await expect(captureSavePatchPreview(project, 'agent')).rejects.toThrow();
  expect(fs.readFileSync(note, 'utf8')).toBe('keep this');
  expect(fs.existsSync(patch)).toBe(false);
  expect(git(project, 'rev-parse', 'refs/heads/agent')).toBe(base);
  expect(JSON.parse(fs.readFileSync(agents, 'utf8'))).toMatchObject([{ id: 'agent', worktreePath: sibling }]);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await flushAllAgentConfigs();
  clearAgentConfigCache();
  removeTestTempDirSync(m.root);
});

afterAll(() => {
  for (const key of ISOLATION_ENV) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('deleting after the patch is saved', () => {
  it('saves everything not ignored, then removes the worktree and the agent, and keeps a branch with commits', async () => {
    write('committed.txt', 'committed\n');
    git(wt, 'add', '-A');
    git(wt, 'commit', '-q', '-m', 'agent work');
    write('tracked.txt', 'changed\n');
    write('new.txt', 'new\n');
    write('.env', 'ignored private\n');

    const result = await deleteFromDialog();

    expect(result).toMatchObject({ ok: true, deleted: true, message: `Patch saved to ${patch}. Its folder is in the Trash.`, branch: { status: 'kept', reason: 'it has moved since the agent was created' } });
    expect(fs.existsSync(wt)).toBe(false);
    const inTrash = fs.readdirSync(m.root).filter((item) => item.startsWith('trash-')).map((item) => path.join(m.root, item, 'worktree', '.env'));
    expect(inTrash.map(read)).toEqual(['ignored private\n']);
    expect(await savedAgents()).toEqual([]);
    expect(branches()).toEqual(['agent', 'main']);
    expect(read(patch)).not.toContain('ignored private');
    git(project, 'apply', patch);
    expect(['committed.txt', 'tracked.txt', 'new.txt', 'other.txt'].map((file) => read(path.join(project, file)))).toEqual(['committed\n', 'changed\n', 'new\n', 'other\n']);
  });

  it('removes a branch that Clubhouse made and nobody committed to', async () => {
    write('new.txt', 'new\n');
    expect(await deleteFromDialog()).toMatchObject({ ok: true, branch: { status: 'removed' } });
    expect(branches()).toEqual(['main']);
  });

  it('includes what changed while the dialog was open', async () => {
    write('tracked.txt', 'before\n');
    expect(await deleteFromDialog(() => write('tracked.txt', 'while open\n'))).toMatchObject({ ok: true });
    expect(read(patch)).toContain('+while open');
  });

  it('keeps the patch, record, folder and branch if the Trash refuses the folder', async () => {
    write('new.txt', 'new\n');
    m.removal = async () => { throw new Error('no Trash here'); };
    const result = await deleteFromDialog();
    await expectKept(result, 'The folder could not be moved to the Trash');
    expect(result.message).toContain('is complete');
    expect(read(path.join(wt, 'new.txt'))).toBe('new\n');
    expect(read(patch)).toContain('+new');
  });

  it('is not stopped by a registered project whose folder is gone', async () => {
    register(project, path.join(m.root, 'moved-away'));
    write('new.txt', 'new\n');
    expect(await deleteFromDialog()).toMatchObject({ ok: true });
  });

  it('saves the right worktree when Clubhouse was started with another repository in its environment', async () => {
    const other = path.join(m.root, 'other');
    fs.mkdirSync(other);
    git(other, 'init', '-q', '-b', 'main');
    write('new.txt', 'new\n');
    vi.stubEnv('GIT_DIR', path.join(other, '.git'));
    vi.stubEnv('GIT_WORK_TREE', other);
    expect(await deleteFromDialog()).toMatchObject({ ok: true });
    vi.unstubAllEnvs();
    expect(read(patch)).toContain('+new');
    expect(fs.existsSync(wt)).toBe(false);
  });
});

describe('a worktree that changes between saving and deleting', () => {
  it.each([
    ['an edit', () => write('tracked.txt', 'later\n')],
    ['a new file', () => write('later.txt', 'later\n')],
    ['a deletion', () => fs.rmSync(path.join(wt, 'other.txt'))],
    ['a commit', () => { git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'later'); }],
    ['an ignored file', () => write('.env', 'later\n')],
  ])('is kept with its patch after %s', async (_what, change) => {
    write('tracked.txt', 'saved\n');
    const prepared = await prepareSaveAsPatch(project, 'agent', patch);
    const saved = read(patch);
    change();
    const result = await prepared.run(() => deleteSaveAsPatch(project, 'agent', patch));
    await expectKept(result, 'The worktree changed after it was checked. Look at the changes again before deleting. Nothing was stopped or deleted. Any saved patch was kept.');
    expect(saved).toContain('+saved');
    expect(read(patch)).toBe(saved);
  });

  it.each([
    ['took only some of it', () => fs.rmSync(path.join(wt, 'other.txt'))],
    ['took its .git and could not go on', () => fs.rmSync(path.join(wt, '.git'))],
    ['failed and something was written', () => write('later.txt', 'later\n')],
  ])('is kept when the Trash %s', async (_what, change) => {
    write('tracked.txt', 'saved\n');
    m.removal = async () => { change(); throw new Error('the Trash stopped'); };
    await expectKept(await deleteFromDialog(), `The patch at ${patch} is complete: it holds everything that was in the worktree when the removal started, except ignored files. `
      + 'The folder could not be moved to the Trash, or something new is at its path, so the agent was kept. Anything written there since then is not in the patch.');
    expect(read(patch)).toContain('+saved');
    expect(read(path.join(wt, 'tracked.txt'))).toBe('saved\n');
  });

  it('does not call the patch complete when that was changed as well', async () => {
    write('tracked.txt', 'saved\n');
    m.removal = async () => { fs.appendFileSync(patch, 'edited'); throw new Error('the Trash stopped'); };
    await expectKept(await deleteFromDialog(), 'Removal was attempted; the original worktree disposition is unknown. Any saved patch was kept.');
  });

  it.each(['late.txt', '.env'])('is kept when %s is written while the last check is still reading', async (late) => {
    const written = path.join(m.root, 'write-now');
    // The check asks for a checkout of this file, and the filter writes another one meanwhile.
    fs.writeFileSync(path.join(m.root, 'smudge.sh'), `if [ -f "${written.replaceAll('\\', '/')}" ]; then echo late > ${late}; fi; cat; echo output\n`);
    git(project, 'config', 'filter.example.clean', 'sed /output/d');
    git(project, 'config', 'filter.example.smudge', `sh "${path.join(m.root, 'smudge.sh').replaceAll('\\', '/')}"`);
    write('.gitattributes', 'tracked.txt filter=example\n');
    write('tracked.txt', 'base\noutput\n');
    const prepared = await prepareSaveAsPatch(project, 'agent', patch);
    fs.writeFileSync(written, '');
    await expectKept(await prepared.run(() => deleteSaveAsPatch(project, 'agent', patch)), 'The worktree changed after it was checked');
    expect(read(path.join(wt, late))).toBe('late\n');
  });

  it('is kept when another folder took its place', async () => {
    write('tracked.txt', 'saved\n');
    const prepared = await prepareSaveAsPatch(project, 'agent', patch);
    fs.renameSync(wt, `${wt}-original`);
    fs.cpSync(`${wt}-original`, wt, { recursive: true });
    const result = await prepared.run(() => deleteSaveAsPatch(project, 'agent', patch));
    await expectKept(result, 'Nothing was stopped or deleted. Any saved patch was kept.');
    expect(read(path.join(`${wt}-original`, 'tracked.txt'))).toBe('saved\n');
  });

  it('is kept when it stopped being a worktree', async () => {
    write('tracked.txt', 'saved\n');
    const prepared = await prepareSaveAsPatch(project, 'agent', patch);
    fs.renameSync(path.join(wt, '.git'), path.join(wt, '.git-moved'));
    await expectKept(await prepared.run(() => deleteSaveAsPatch(project, 'agent', patch)), 'Nothing was stopped or deleted.');
  });
});

describe('a saved patch or agent that changes before the delete', () => {
  it('keeps everything when the patch file was changed or removed', async () => {
    write('tracked.txt', 'saved\n');
    const changed = await prepareSaveAsPatch(project, 'agent', patch);
    fs.appendFileSync(patch, 'edited');
    await expect(changed.run(() => deleteSaveAsPatch(project, 'agent', patch))).rejects.toThrow('patch_changed');
    const removed = await prepareSaveAsPatch(project, 'agent', patch);
    fs.rmSync(patch);
    await expect(removed.run(() => deleteSaveAsPatch(project, 'agent', patch))).rejects.toThrow();
    await expectKept(removed.failure(undefined), 'Nothing was stopped or deleted.');
  });

  it('keeps everything when the agent was changed or started, and the later change stays', async () => {
    write('tracked.txt', 'saved\n');
    const started = await prepareSaveAsPatch(project, 'agent', patch);
    vi.mocked(isAgentRunning).mockImplementation((id) => id === 'agent');
    expect(started.current).toThrow('not_stopped');
    vi.mocked(isAgentRunning).mockReturnValue(false);
    const changed = await prepareSaveAsPatch(project, 'agent', patch);
    await updateDurableConfig(project, 'agent', { helperTemplateId: 'later' });
    await expect(changed.run(() => deleteSaveAsPatch(project, 'agent', patch))).rejects.toThrow('agent_changed');
    expect(await savedAgents()).toEqual([expect.objectContaining({ id: 'agent', helperTemplateId: 'later' })]);
    expect(fs.existsSync(wt)).toBe(true);
  });

  it('keeps the agent record when it changed while the worktree was removed', async () => {
    write('tracked.txt', 'saved\n');
    m.removal = async (move) => { move(); await updateDurableConfig(project, 'agent', { helperTemplateId: 'later' }); };
    const result = await deleteFromDialog();
    expect(result.ok).toBe(false);
    expect(result.message).toContain('Worktree removal was observed; agent membership cleanup remains pending.');
    expect(read(patch)).toContain('+saved');
    expect(await savedAgents()).toEqual([expect.objectContaining({ id: 'agent', helperTemplateId: 'later' })]);
  });
});

describe('who may save a patch, and when', () => {
  beforeEach(() => write('tracked.txt', 'work\n'));
  afterEach(() => { expect(fs.existsSync(patch)).toBe(false); });

  it.each(['the agent', 'a quick agent in its worktree'])('refuses while %s runs', async (which) => {
    const id = which === 'the agent' ? 'agent' : 'quick';
    if (id === 'quick') agentRegistry.register('quick', { projectPath: project, cwd: wt, orchestrator: 'claude-code', runtime: 'pty' });
    vi.mocked(isAgentRunning).mockImplementation((running) => running === id);
    try {
      await expectKept(await deleteAgent(project, 'agent', request()), 'Stop the original agent and any running agents in its worktree before exporting.');
    } finally {
      agentRegistry.untrack('quick');
    }
  });

  it('refuses to save the sole patch in disposable agent scratch', async () => {
    patch = path.join(m.root, 'scratch', 'agent', 'chosen.patch');
    fs.mkdirSync(path.dirname(patch), { recursive: true });
    await expectKept(await deleteAgent(project, 'agent', request()), 'agent scratch directories');
  });

  it('refuses an agent with helpers', async () => {
    m.helpers = [{ projectPath: project, config: { id: 'helper', name: 'Helper' } }];
    await expectKept(await deleteSaveAsPatch(project, 'agent', patch), 'cannot represent the agent’s helpers');
  });

  it('refuses a delete that an agent asked for and someone reviewed', async () => {
    for (const remove of [() => deleteAgent(project, 'agent', request()), () => deleteSaveAsPatch(project, 'agent', patch)]) {
      await expectKept(await withDeleteReview(async () => {}, remove), 'This reviewed deletion cannot use the local legacy plain-export path.');
    }
  });

  it('refuses a creation in progress without stopping it', async () => {
    let release!: () => void;
    let entered = false;
    const handle = await beginDurableCreation(project, { name: 'pending', color: 'blue', useWorktree: false },
      { inject: async () => { entered = true; await new Promise<void>((done) => { release = done; }); } });
    try {
      await vi.waitFor(() => expect(entered).toBe(true));
      const result = await deleteSaveAsPatch(project, handle.config.id, patch);
      expect(result).toMatchObject({ ok: false, message: expect.stringContaining('Wait for agent creation to finish before exporting.') });
      expect(isDurableCreationActive(handle.config.id)).toBe(true);
      expect(await getDurableConfig(project, handle.config.id)).not.toBeNull();
    } finally {
      release?.();
      await handle.done;
    }
  });

  it('refuses ignored files that the dialog did not show', async () => {
    write('.env', 'ignored\n');
    await expectKept(await deleteAgent(project, 'agent', request()), 'Nothing was stopped or deleted');
    await expectKept(await deleteFromDialog(() => write('.env', 'changed since\n')), 'The worktree changed after it was checked.');
    expect(read(path.join(wt, '.env'))).toBe('changed since\n');
  });

  it('refuses once the window that asked is gone', async () => {
    let open = true;
    const source = await captureSavePatchPreview(project, 'agent', () => { if (!open) throw new Error('window closed'); });
    open = false;
    expect(() => withSavePatchPreview(source, () => {}, () => deleteAgent(project, 'agent', request()))).toThrow('window closed');
    open = true;
    source.retire();
    expect(() => withSavePatchPreview(source, () => {}, () => deleteAgent(project, 'agent', request()))).toThrow('agent_changed');
    await expectKept(await deleteSaveAsPatch(project, 'missing', patch), 'A finished worktree is required');
  });

  it('refuses a worktree that is on another branch, or an agent without one', async () => {
    git(wt, 'checkout', '-q', '-b', 'task');
    await expectKept(await deleteAgent(project, 'agent', request()), 'on a different branch from the agent’s own');
    git(wt, 'checkout', '-q', 'agent');
    await saveAgent({ worktreePath: undefined });
    await expectKept(await deleteAgent(project, 'agent', request()), 'A finished worktree is required for a recoverable plain patch.');
  });

  it('refuses a worktree with a registered project in it, or when the projects cannot be read', async () => {
    fs.mkdirSync(path.join(wt, 'inner'));
    register(project, path.join(wt, 'inner'));
    await expectKept(await deleteAgent(project, 'agent', request()), 'Nothing was stopped or deleted');
    fs.writeFileSync(path.join(m.root, 'projects.json'), '{ broken');
    await expectKept(await deleteAgent(project, 'agent', request()), 'Nothing was stopped or deleted');
  });

  it('refuses a repository of its own at the worktree path', async () => {
    fs.rmSync(path.join(wt, '.git'));
    git(wt, 'init', '-q', '-b', 'agent');
    await expectKept(await deleteAgent(project, 'agent', request()), 'Nothing was stopped or deleted');
  });
});

it('cannot use a prepared save for a reviewed delete', async () => {
  write('tracked.txt', 'work\n');
  const prepared = await prepareSaveAsPatch(project, 'agent', patch);
  await expect(withDeleteReview(async () => {}, () => prepared.run(() => deleteSaveAsPatch(project, 'agent', patch)))).rejects.toThrow('reviewed_delete');
  expect(fs.existsSync(wt)).toBe(true);
  expect(await savedAgents()).toHaveLength(1);
});
