/** Disposable real Git baseline. Removal, helper settlement and branch deletion are inert. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({ root: '', worktree: '', failExports: false, effects: [] as string[], helpers: [] as unknown[] }));
vi.mock('electron', () => ({ app: { getPath: () => m.root, isPackaged: false, on: vi.fn(), once: vi.fn() } }));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => m.root }));
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>(), watch: vi.fn(() => ({ on: vi.fn().mockReturnThis(), close: vi.fn() })) }));
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>();
  return { ...actual, rm: async (...args: Parameters<typeof actual.rm>) => {
    if (String(args[0]) !== m.worktree) throw new Error('Unexpected removal forbidden');
    m.effects.push('folder-remove'); // Inert even in a failing baseline.
  } };
});
vi.mock('child_process', async original => {
  const actual = await original<typeof import('child_process')>();
  const { promisify } = await import('node:util');
  const wrapped = ((file: string, args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv }, callback: (error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => void) => {
    if (file !== 'git' || !m.root || !options.cwd?.startsWith(m.root + path.sep)) throw new Error('Out-of-fixture Git forbidden');
    if (args.includes('remove') || args.includes('-D') || args.includes('-d')) {
      m.effects.push('git-remove'); queueMicrotask(() => callback(new Error('Inert removal'), '', '')); return;
    }
    if (m.failExports && ['diff', 'ls-files', 'format-patch'].includes(args[0])) {
      queueMicrotask(() => callback(new Error('Injected export read failure'), '', '')); return;
    }
    // The harness cannot let inherited Git configuration target a real checkout.
    const env = Object.fromEntries(Object.entries(options.env ?? process.env).filter(([key]) => !/^(GIT_|DYLD_|LD_)/i.test(key)));
    Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: path.join(m.root, 'empty-config'), GIT_CONFIG_GLOBAL: path.join(m.root, 'empty-config'), GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' });
    return actual.execFile(file, ['-c', `core.hooksPath=${path.join(m.root, 'empty-hooks')}`, ...args], { ...options, env }, callback as never);
  }) as typeof actual.execFile;
  Object.defineProperty(wrapped, promisify.custom, { value: (file: string, args: string[], options: { cwd: string }) => new Promise((resolve, reject) => {
    wrapped(file, args, options, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr }));
  }) });
  return { ...actual, execFile: wrapped, exec: vi.fn(() => { throw new Error('Shell forbidden'); }) };
});
vi.mock('./agent-system', () => ({ resolveOrchestrator: vi.fn(), isAgentRunning: () => false, killAgent: vi.fn(() => { throw new Error('Unexpected stop forbidden'); }) }));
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
vi.mock('./git-service', () => ({ isInsideGitRepo: async () => true }));
vi.mock('./dispatcher/dispatcher-service', () => ({ isDispatcherIdentityAgentId: () => false, isDispatcherPath: () => false }));
vi.mock('./orchestration-policy', () => ({ withAgentLock: async (_project: string, _agent: string, run: () => unknown) => run(),
  settleHelpers: vi.fn(async () => { m.effects.push('settle-helpers'); return { ok: false, message: 'Inert helper refusal' }; }) }));
import { clearAgentConfigCache, deleteSaveAsPatch, flushAllAgentConfigs, updateDurableConfig } from './agent-config';
import { deleteAgent } from './agent-delete';
const nativeIt = it.skipIf(process.platform === 'win32');
const exec = promisify(execFile);
let project: string, primary: string, output: string, index: string;
async function git(root: string, ...args: string[]) { return (await exec('git', args, { cwd: root })).stdout.toString().trim(); }
beforeEach(async () => {
  if (process.platform === 'win32') return;
  m.root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'legacy-patch-baseline-'))); m.effects = []; m.helpers = []; m.failExports = false;
  await fs.mkdir(path.join(m.root, 'empty-hooks')); await fs.writeFile(path.join(m.root, 'empty-config'), '');
  project = path.join(m.root, 'project'); m.worktree = path.join(m.root, 'worktree'); output = path.join(m.root, 'chosen.patch');
  await fs.mkdir(project); await git(project, 'init', '--template=', '-b', 'main'); await fs.writeFile(path.join(project, 'tracked'), 'base\n');
  await git(project, 'add', '.'); await git(project, 'commit', '-m', 'base'); await git(project, 'worktree', 'add', '-b', 'agent', m.worktree);
  index = path.resolve(m.worktree, await git(m.worktree, 'rev-parse', '--git-path', 'index'));
  primary = path.join(project, '.clubhouse', 'agents.json'); await fs.mkdir(path.dirname(primary));
  await fs.writeFile(primary, JSON.stringify([{ id: 'agent', name: 'Original', color: 'blue', createdAt: 'original', worktreePath: m.worktree, branch: 'agent' }]));
  await updateDurableConfig(project, 'not-present', {});
});
afterEach(async () => {
  if (process.platform === 'win32') return;
  m.failExports = false; await flushAllAgentConfigs(); clearAgentConfigCache();
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  await actual.rm(m.root, { recursive: true, force: true }); m.root = ''; m.worktree = '';
});
nativeIt('preserves distinct staged and working bytes plus untracked data in a read-only export', async () => {
  await fs.writeFile(path.join(m.worktree, 'tracked'), 'staged\n'); await git(m.worktree, 'add', 'tracked');
  await fs.writeFile(path.join(m.worktree, 'tracked'), 'working\n'); await fs.writeFile(path.join(m.worktree, 'untracked'), 'new\n');
  const before = await fs.readFile(index);
  await deleteSaveAsPatch(project, 'agent', output);
  expect(await fs.readFile(index)).toEqual(before);
});
nativeIt.each(['empty', 'failed', 'no-worktree'] as const)('refuses %s export before any inert removal or membership change', async mode => {
  if (mode === 'failed') m.failExports = true;
  if (mode === 'no-worktree') { const rows = JSON.parse(await fs.readFile(primary, 'utf8')); delete rows[0].worktreePath; await fs.writeFile(primary, JSON.stringify(rows)); clearAgentConfigCache(project); }
  const before = await fs.readFile(primary);
  const result = await deleteSaveAsPatch(project, 'agent', output);
  expect.soft(result.ok).toBe(false); expect.soft(m.effects).toEqual([]);
  expect(await fs.readFile(primary)).toEqual(before);
});
nativeIt('refuses an unrepresented helper before helper settlement or root export', async () => {
  m.helpers = [{ projectPath: project, config: { id: 'helper', name: 'Helper', parentAgentId: 'agent' } }];
  const result = await deleteAgent(project, 'agent', { mode: 'save-patch', savePath: output, helpers: 'dispose' });
  expect(result.ok).toBe(false); expect(m.effects).toEqual([]);
});
