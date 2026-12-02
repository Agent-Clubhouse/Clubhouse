/** Disposable real Git baseline. Removal, helper settlement and branch deletion are inert. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({ root: '', worktree: '', failExports: false, failedReads: 0, effects: [] as string[], helpers: [] as unknown[],
  gone: false, replaced: false, gitSucceeds: false, fallbackSucceeds: false, checkEnv: false,
  requirePatch: false, envChecks: 0, failSave: undefined as undefined | 'write' | 'sync', hasGit: true,
  corruptReadback: false, corruptedReads: 0, corruptReplay: false, corruptedReplays: 0,
  beforeExistenceReturn: undefined as undefined | (() => void),
  beforeNative: undefined as undefined | (() => void), afterGit: undefined as undefined | (() => Promise<void>) }));
vi.mock('electron', () => ({ app: { getPath: () => m.root, isPackaged: false, on: vi.fn(), once: vi.fn() } }));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => m.root }));
vi.mock('node:os', async original => { const actual = await original<typeof import('node:os')>(); return { ...actual, tmpdir: () => m.root ? path.join(m.root, 'scratch') : actual.tmpdir() }; });
vi.mock('fs', async original => {
  const actual = await original<typeof import('fs')>();
  return { ...actual, watch: vi.fn(() => ({ on: vi.fn().mockReturnThis(), close: vi.fn() })),
    lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
      if (String(args[0]) === m.worktree && m.gone) throw Object.assign(new Error('Inert observed absence'), { code: 'ENOENT' });
      const value = actual.lstatSync(...args);
      if (String(args[0]) === m.worktree && m.replaced) return Object.assign(Object.create(Object.getPrototypeOf(value)), value, { ino: typeof value.ino === 'bigint' ? value.ino + 1n : value.ino + 1 });
      return value;
    }) as typeof actual.lstatSync };
});
vi.mock('../telemetry/workspace', async original => {
  const actual = await original<typeof import('../telemetry/workspace')>();
  return { ...actual, stepUnderFlow: (...args: Parameters<typeof actual.stepUnderFlow>) => {
    if (args[0] === 'clubhouse.git.worktree_remove') m.beforeNative?.();
    return actual.stepUnderFlow(...args);
  } };
});
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>();
  return { ...actual, open: async (...args: Parameters<typeof actual.open>) => {
    const handle = await actual.open(...args);
    if (String(args[0]) === path.join(m.root, 'chosen.patch')) {
      if (m.corruptReadback) {
        const read = handle.read.bind(handle);
        handle.read = (async (...readArgs: Parameters<typeof handle.read>) => {
          const result = await read(...readArgs);
          if (result.bytesRead) { result.buffer[0] ^= 1; m.corruptedReads++; }
          return result;
        }) as typeof handle.read;
      }
      if (m.failSave === 'sync') handle.sync = async () => { throw new Error('Injected chosen output sync failure'); };
      if (m.failSave === 'write') {
        const write = handle.writeFile.bind(handle);
        handle.writeFile = async data => { const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data)); await write(bytes.subarray(0, Math.max(1, Math.floor(bytes.length / 2)))); throw new Error('Injected partial chosen output write'); };
      }
    }
    return handle;
  }, access: async (...args: Parameters<typeof actual.access>) => {
    if (String(args[0]) === m.worktree && m.beforeExistenceReturn) {
      const hook = m.beforeExistenceReturn; m.beforeExistenceReturn = undefined; hook();
    }
    if (String(args[0]) === m.worktree && m.gone) throw Object.assign(new Error('Inert observed absence'), { code: 'ENOENT' });
    return actual.access(...args);
  }, rm: async (...args: Parameters<typeof actual.rm>) => {
    if (String(args[0]).startsWith(path.join(m.root, 'scratch', 'clubhouse-patch-proof-'))) return actual.rm(...args);
    if (String(args[0]) !== m.worktree) throw new Error('Unexpected removal forbidden');
    if (m.requirePatch) expect(readFileSync(path.join(m.root, 'chosen.patch'), 'utf8')).toContain('diff --git');
    m.effects.push('folder-remove'); // Inert even in a failing baseline.
    if (m.fallbackSucceeds) m.gone = true;
  } };
});
vi.mock('child_process', async original => {
  const actual = await original<typeof import('child_process')>();
  const { promisify } = await import('node:util');
  const wrapped = ((file: string, args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv }, callback: (error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => void) => {
    if (file !== 'git' || !m.root || !options.cwd?.startsWith(m.root + path.sep)) throw new Error('Out-of-fixture Git forbidden');
    if (m.checkEnv && args.includes('--no-pager')) {
      expect(!!options.env).toBe(true);
      expect(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'].filter(key => options.env?.[key] !== undefined)).toEqual([]); m.envChecks++;
    }
    if (args.includes('remove') || args.includes('-D') || args.includes('-d')) {
      if (m.requirePatch) expect(readFileSync(path.join(m.root, 'chosen.patch'), 'utf8')).toContain('diff --git');
      m.effects.push('git-remove');
      void Promise.resolve().then(async () => {
        if (m.gitSucceeds) m.gone = true;
        await m.afterGit?.(); callback(m.gitSucceeds ? null : new Error('Inert removal'), '', '');
      }).catch(error => callback(error, '', ''));
      return;
    }
    if (m.failExports && ['diff', 'ls-files', 'format-patch'].some(command => args.includes(command))) {
      m.failedReads++; queueMicrotask(() => callback(new Error('Injected export read failure'), '', '')); return { stdin: { on() {}, end() {} } };
    }
    // The harness cannot let inherited Git configuration target a real checkout.
    const env = Object.fromEntries(Object.entries(options.env ?? process.env).filter(([key]) => !/^(GIT_|DYLD_|LD_)/i.test(key)));
    Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: path.join(m.root, 'empty-config'), GIT_CONFIG_GLOBAL: path.join(m.root, 'empty-config'), GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' });
    return actual.execFile(file, ['-c', `core.hooksPath=${path.join(m.root, 'empty-hooks')}`, ...args], { ...options, env }, (error, stdout, stderr) => {
      // Change only the independently reconstructed working bytes, after the
      // actual plain apply and before its real inventory/hash comparison.
      if (!error && m.corruptReplay && args.includes('apply') && !args.includes('--check') && !args.includes('--cached')
        && args.at(-1) === path.join(path.dirname(options.cwd), 'working.patch')
        && options.cwd.startsWith(path.join(m.root, 'scratch', 'clubhouse-patch-proof-'))) {
        writeFileSync(path.join(options.cwd, 'tracked'), 'wrong reconstructed bytes\n'); m.corruptedReplays++;
      }
      callback(error, stdout, stderr);
    });
  }) as typeof actual.execFile;
  Object.defineProperty(wrapped, promisify.custom, { value: (file: string, args: string[], options: { cwd: string }) => {
    let child: ReturnType<typeof wrapped> | undefined;
    const pending = new Promise((resolve, reject) => { child = wrapped(file, args, options, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr })); });
    return Object.assign(pending, { child });
  } });
  return { ...actual, execFile: wrapped, exec: vi.fn(() => { throw new Error('Shell forbidden'); }) };
});
vi.mock('./agent-system', () => ({ resolveOrchestrator: vi.fn(), isAgentRunning: vi.fn(() => false), killAgent: vi.fn(() => { throw new Error('Unexpected stop forbidden'); }) }));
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
vi.mock('./git-service', () => ({ isInsideGitRepo: async () => m.hasGit }));
vi.mock('./dispatcher/dispatcher-service', () => ({ isDispatcherIdentityAgentId: () => false, isDispatcherPath: () => false }));
vi.mock('./orchestration-policy', () => ({ withAgentLock: async (_project: string, _agent: string, run: () => unknown) => run(),
  settleHelpers: vi.fn(async () => { m.effects.push('settle-helpers'); return { ok: false, message: 'Inert helper refusal' }; }) }));
import { captureLegacySavePreviewSource, withLegacySavePreview, clearAgentConfigCache, deleteSaveAsPatch, flushAllAgentConfigs, updateDurableConfig, prepareLegacySaveAsPatch, beginDurableCreation, isDurableCreationActive, getDurableConfig, reorderDurable, deleteForce } from './agent-config';
import { deleteAgent } from './agent-delete';
import { listHelpersEverywhere } from './helper-index';
import { withDeleteReview } from './delete-review-guard';
import { isAgentRunning, killAgent } from './agent-system';
import { agentRegistry } from './agent-registry';
import { appLog } from './log-service';
const nativeIt = it.skipIf(process.platform === 'win32');
const exec = promisify(execFile);
let project: string, primary: string, output: string, index: string;
async function git(root: string, ...args: string[]) { return (await exec('git', args, { cwd: root })).stdout.toString().trim(); }
beforeEach(async () => {
  vi.mocked(isAgentRunning).mockReturnValue(false);
  if (process.platform === 'win32') return;
  m.root = ''; m.root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'legacy-patch-baseline-'))); m.effects = []; m.helpers = []; m.failExports = false; m.failedReads = 0;
  m.gone = false; m.replaced = false; m.gitSucceeds = false; m.fallbackSucceeds = false; m.checkEnv = false; m.beforeNative = undefined; m.afterGit = undefined;
  m.requirePatch = false; m.failSave = undefined; m.envChecks = 0;
  m.hasGit = true; m.corruptReadback = false; m.corruptedReads = 0; m.corruptReplay = false; m.corruptedReplays = 0; m.beforeExistenceReturn = undefined;
  await fs.mkdir(path.join(m.root, 'scratch'));
  await fs.mkdir(path.join(m.root, 'empty-hooks')); await fs.writeFile(path.join(m.root, 'empty-config'), '');
  project = path.join(m.root, 'project'); m.worktree = path.join(m.root, 'worktree'); output = path.join(m.root, 'chosen.patch');
  await fs.mkdir(project); await git(project, 'init', '--template=', '-b', 'main'); await fs.writeFile(path.join(project, 'tracked'), 'base\n');
  await git(project, 'add', '.'); await git(project, 'commit', '-m', 'base'); await git(project, 'worktree', 'add', '-b', 'agent', m.worktree);
  index = path.resolve(m.worktree, await git(m.worktree, 'rev-parse', '--git-path', 'index'));
  primary = path.join(project, '.clubhouse', 'agents.json'); await fs.mkdir(path.dirname(primary));
  await fs.writeFile(primary, JSON.stringify([{ id: 'agent', name: 'Original', color: 'blue', createdAt: 'original', worktreePath: m.worktree, branch: 'agent' }]));
  await fs.writeFile(path.join(m.root, 'projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'project', name: 'Fixture', path: project }] }));
  await updateDurableConfig(project, 'not-present', {});
});
afterEach(async () => {
  if (process.platform === 'win32') return;
  vi.unstubAllEnvs(); m.failExports = false; await flushAllAgentConfigs(); clearAgentConfigCache();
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
nativeIt('prepares a nonempty root plain output before any inert destructive dispatch', async () => {
  await fs.writeFile(path.join(m.worktree, 'tracked'), 'working\n');
  const before = await fs.readFile(index), prepared = await prepareLegacySaveAsPatch(project, 'agent', output);
  prepared.current(); expect(await fs.readFile(output, 'utf8')).toContain('diff --git');
  expect(await fs.readFile(index)).toEqual(before); expect(m.effects).toEqual([]);
});
nativeIt.each(['empty', 'failed', 'no-worktree'] as const)('refuses %s export before any inert removal or membership change', async mode => {
  if (mode === 'failed') m.failExports = true;
  if (mode === 'no-worktree') {
    const rows = JSON.parse(await fs.readFile(primary, 'utf8')); delete rows[0].worktreePath; await fs.writeFile(primary, JSON.stringify(rows));
    clearAgentConfigCache(project); await updateDurableConfig(project, 'not-present', {});
  }
  const before = await fs.readFile(primary);
  const result = await deleteSaveAsPatch(project, 'agent', output);
  expect.soft(result.ok).toBe(false); expect.soft(m.effects).toEqual([]);
  if (mode === 'failed') expect(m.failedReads).toBeGreaterThan(0);
  if (mode === 'failed') expect(result.message).toContain('Repository evidence could not be read');
  if (mode === 'empty') expect(result.message).toContain('no working-file changes');
  if (mode === 'no-worktree') expect(result.message).toContain('finished worktree');
  expect(await fs.readFile(primary)).toEqual(before);
});
nativeIt('refuses an unrepresented helper before helper settlement or root export', async () => {
  m.helpers = [{ projectPath: project, config: { id: 'helper', name: 'Helper', parentAgentId: 'agent' } }];
  const result = await deleteAgent(project, 'agent', { mode: 'save-patch', savePath: output, helpers: 'dispose' });
  expect(result.ok).toBe(false); expect(m.effects).toEqual([]);
});
nativeIt('refuses an active creation without cancelling it or deleting its record', async () => {
  let release!: () => void, entered = false;
  const handle = await beginDurableCreation(project, { name: 'pending', color: 'blue', useWorktree: false }, { inject: async () => { entered = true; await new Promise<void>(done => { release = done; }); } });
  try {
    await vi.waitFor(() => expect(entered).toBe(true)); expect(isDurableCreationActive(handle.config.id)).toBe(true);
    const result = await deleteSaveAsPatch(project, handle.config.id, output);
    expect(result.ok).toBe(false); expect(isDurableCreationActive(handle.config.id)).toBe(true); expect(m.effects).toEqual([]);
    expect(await getDurableConfig(project, handle.config.id)).not.toBeNull();
    await expect(fs.stat(output)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { release?.(); await handle.done; }
});
nativeIt.each(['git', 'fallback'] as const)('retains the actual chosen patch before the inert %s removal and completes membership', async kind => {
  await fs.writeFile(path.join(m.worktree, 'tracked'), 'working\n');
  const before = await fs.readFile(index); m.gitSucceeds = kind === 'git'; m.fallbackSucceeds = kind === 'fallback'; m.requirePatch = true;
  const result = await deleteAgent(project, 'agent', { mode: 'save-patch', savePath: output });
  expect(result).toMatchObject({ ok: true, deleted: true, branch: { status: 'kept', reason: 'Clubhouse did not create it' } });
  expect(await fs.readFile(output, 'utf8')).toContain('diff --git');
  expect(m.effects).toEqual(kind === 'git' ? ['git-remove'] : ['git-remove', 'folder-remove']);
  await flushAllAgentConfigs(); expect(JSON.parse(await fs.readFile(primary, 'utf8'))).toEqual([]);
  expect(await fs.readFile(index)).toEqual(before); expect(await fs.readFile(path.join(m.worktree, 'tracked'), 'utf8')).toBe('working\n');
});
nativeIt.each(['dispatch', 'fallback', 'membership', 'ordinary-update'] as const)('refuses original %s replacement/drift with truthful observed consequences', async kind => {
  await fs.writeFile(path.join(m.worktree, 'tracked'), 'working\n');
  m.requirePatch = true;
  if (kind === 'dispatch') m.beforeNative = () => { m.replaced = true; };
  if (kind === 'fallback') m.afterGit = async () => { m.replaced = true; };
  if (kind === 'ordinary-update') { m.gitSucceeds = true; m.afterGit = async () => { await updateDurableConfig(project, 'agent', { helperTemplateId: 'later-ordinary-template' }); }; }
  if (kind === 'membership') {
    const live = await reorderDurable(project, ['agent']); await flushAllAgentConfigs(); m.gitSucceeds = true;
    Object.defineProperty(live, 'find', { value(predicate: (row: typeof live[number]) => boolean) {
      if (m.gone) live[0].helperTemplateId = 'later-cached-template';
      return Array.prototype.find.call(live, predicate);
    } });
  }
  const result = await deleteSaveAsPatch(project, 'agent', output);
  expect(result.ok).toBe(false); expect(m.effects).toEqual(kind === 'dispatch' ? [] : ['git-remove']);
  expect(result.message).toContain(['membership', 'ordinary-update'].includes(kind) ? 'Worktree removal was observed' : kind === 'dispatch' ? 'Nothing was stopped or deleted' : 'Removal was attempted');
  expect(await fs.readFile(output, 'utf8')).toContain('diff --git');
  expect(await getDurableConfig(project, 'agent')).not.toBeNull();
  if (kind === 'membership') await updateDurableConfig(project, 'agent', { helperTemplateId: 'later-cached-template' });
  await flushAllAgentConfigs();
  expect(JSON.parse(await fs.readFile(primary, 'utf8'))).toEqual([expect.objectContaining({ id: 'agent', name: 'Original',
    ...(['membership', 'ordinary-update'].includes(kind) && { helperTemplateId: kind === 'membership' ? 'later-cached-template' : 'later-ordinary-template' }) })]);
});
nativeIt('refuses actual working-file drift at final removal dispatch after verified preparation', async () => {
  await fs.writeFile(path.join(m.worktree, 'tracked'), 'working\n'); const before = await fs.readFile(primary), originalIndex = await fs.readFile(index);
  m.gitSucceeds = true; m.beforeNative = () => { writeFileSync(path.join(m.worktree, 'tracked'), 'newer working contents\n'); };
  const result = await deleteSaveAsPatch(project, 'agent', output);
  expect(result.ok).toBe(false); expect(result.message).toContain('Nothing was stopped or deleted'); expect(m.effects).toEqual([]);
  expect(await fs.readFile(output, 'utf8')).toContain('+working'); expect(await fs.readFile(path.join(m.worktree, 'tracked'), 'utf8')).toBe('newer working contents\n');
  expect(await fs.readFile(primary)).toEqual(before); expect(await fs.readFile(index)).toEqual(originalIndex);
});
nativeIt('refuses corrupted chosen-file readback at the actual post-save hash check', async () => {
  await fs.writeFile(path.join(m.worktree, 'tracked'), 'working\n'); const before = await fs.readFile(primary), originalIndex = await fs.readFile(index);
  m.corruptReadback = true; m.gitSucceeds = true;
  const result = await deleteSaveAsPatch(project, 'agent', output);
  expect(m.corruptedReads).toBe(1); expect(result.ok).toBe(false); expect(m.effects).toEqual([]);
  expect(appLog).toHaveBeenCalledWith('core:agent-config', 'info', 'Plain patch deletion refused', { meta: { reason: 'legacy_patch_save_unconfirmed' } });
  // Only the read response was damaged; the retained chosen file is still the
  // actual verified export. Removing the readback hash must fail this case.
  expect(await fs.readFile(output, 'utf8')).toContain('+working'); expect(await fs.readFile(primary)).toEqual(before); expect(await fs.readFile(index)).toEqual(originalIndex);
});
nativeIt('refuses reconstructed content mismatch at the actual independent plain comparison', async () => {
  await fs.writeFile(path.join(m.worktree, 'tracked'), 'working\n'); const before = await fs.readFile(primary), originalIndex = await fs.readFile(index);
  m.corruptReplay = true; m.gitSucceeds = true;
  const result = await deleteSaveAsPatch(project, 'agent', output);
  expect(m.corruptedReplays).toBe(1); expect(result.ok).toBe(false); expect(m.effects).toEqual([]);
  expect(appLog).toHaveBeenCalledWith('core:agent-config', 'info', 'Plain patch deletion refused', { meta: { reason: 'patch_plain_round_trip_mismatch' } });
  await expect(fs.stat(output)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await fs.readFile(path.join(m.worktree, 'tracked'), 'utf8')).toBe('working\n'); expect(await fs.readFile(primary)).toEqual(before); expect(await fs.readFile(index)).toEqual(originalIndex);
});
nativeIt.each(['git-absent', 'partial-git'] as const)('refuses source drift before fallback rm after %s with truthful prior outcomes', async kind => {
  await fs.writeFile(path.join(m.worktree, 'tracked'), 'working\n'); const before = await fs.readFile(primary), originalIndex = await fs.readFile(index);
  const prepared = await prepareLegacySaveAsPatch(project, 'agent', output);
  m.hasGit = kind !== 'git-absent';
  if (kind === 'partial-git') m.afterGit = async () => { await fs.writeFile(path.join(m.worktree, 'tracked'), 'partial Git removal changed bytes\n'); };
  else m.beforeExistenceReturn = () => { writeFileSync(path.join(m.worktree, 'tracked'), 'newer before fallback\n'); };
  const result = await prepared.run(() => deleteSaveAsPatch(project, 'agent', output));
  expect(result.ok).toBe(false); expect(m.effects).toEqual(kind === 'git-absent' ? [] : ['git-remove']);
  expect(result.message).toContain(kind === 'git-absent' ? 'Nothing was stopped or deleted' : 'Removal was attempted; the original worktree disposition is unknown');
  expect(await fs.readFile(primary)).toEqual(before); expect(await fs.readFile(index)).toEqual(originalIndex); expect(await fs.readFile(output, 'utf8')).toContain('+working');
});
nativeIt('keeps the ordinary no-option force path and result intact', async () => {
  m.gitSucceeds = true;
  expect(await deleteForce(project, 'agent')).toEqual({ ok: true, message: 'Deleted the agent and its worktree', branch: { status: 'kept', reason: 'Clubhouse did not create it' } });
  expect(m.effects).toEqual(['git-remove']); await flushAllAgentConfigs(); expect(JSON.parse(await fs.readFile(primary, 'utf8'))).toEqual([]);
});
nativeIt.each(['write', 'sync', 'invalid-parent', 'in-source'] as const)('preserves the original agent on %s Save failure and keeps any partial chosen output', async kind => {
  await fs.writeFile(path.join(m.worktree, 'tracked'), 'working\n'); const before = await fs.readFile(primary), beforeIndex = await fs.readFile(index);
  if (kind === 'write' || kind === 'sync') m.failSave = kind;
  const result = await deleteAgent(project, 'agent', { mode: 'save-patch', savePath: kind === 'invalid-parent' ? path.join(m.root, 'absent-parent', 'chosen.patch') : kind === 'in-source' ? path.join(m.worktree, 'chosen.patch') : output });
  expect(result.ok).toBe(false); expect(m.effects).toEqual([]); expect(await fs.readFile(primary)).toEqual(before); expect(await fs.readFile(index)).toEqual(beforeIndex);
  if (kind === 'write' || kind === 'sync') expect((await fs.readFile(output)).length).toBeGreaterThan(0);
  expect(await fs.readFile(path.join(m.worktree, 'tracked'), 'utf8')).toBe('working\n');
});
nativeIt('does not admit a foreign helper discovered by the protected registry reader', async () => {
  const foreign = path.join(m.root, 'foreign-project'); await fs.mkdir(path.join(foreign, '.clubhouse'), { recursive: true });
  await fs.writeFile(path.join(foreign, '.clubhouse', 'agents.json'), JSON.stringify([{ id: 'foreign-helper', name: 'Helper', color: 'blue', createdAt: 'original', parentAgentId: 'agent', parentProjectPath: project }]));
  await fs.writeFile(path.join(m.root, 'projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'project', name: 'Fixture', path: project }, { id: 'foreign', name: 'Foreign fixture', path: foreign }] }));
  expect((await deleteSaveAsPatch(project, 'agent', output)).ok).toBe(false); expect(m.effects).toEqual([]);
  await expect(fs.stat(output)).rejects.toMatchObject({ code: 'ENOENT' }); expect(await getDurableConfig(project, 'agent')).not.toBeNull();
});
nativeIt('keeps the original row captured before helper discovery instead of adopting a later ordinary edit', async () => {
  await fs.writeFile(path.join(m.worktree, 'tracked'), 'working\n');
  vi.mocked(listHelpersEverywhere).mockImplementationOnce(async () => { await updateDurableConfig(project, 'agent', { helperTemplateId: 'newer-during-read' }); return []; });
  expect((await deleteAgent(project, 'agent', { mode: 'save-patch', savePath: output })).ok).toBe(false);
  expect(m.effects).toEqual([]); await expect(fs.stat(output)).rejects.toMatchObject({ code: 'ENOENT' });
  await flushAllAgentConfigs(); expect(JSON.parse(await fs.readFile(primary, 'utf8'))[0].helperTemplateId).toBe('newer-during-read');
});
nativeIt.each(['desktop-service', 'direct-save'] as const)('refuses %s in a reviewed context before any write or lifecycle effect', async kind => {
  await fs.writeFile(path.join(m.worktree, 'tracked'), 'working\n'); const before = await fs.readFile(primary), beforeIndex = await fs.readFile(index);
  const helperReads = vi.mocked(listHelpersEverywhere).mock.calls.length;
  const result = await withDeleteReview(async () => {}, () => kind === 'direct-save' ? deleteSaveAsPatch(project, 'agent', output)
    : deleteAgent(project, 'agent', { mode: 'save-patch', savePath: output }));
  expect(result.ok).toBe(false); expect(result.message).toContain('reviewed deletion cannot use'); expect(m.effects).toEqual([]);
  expect(killAgent).not.toHaveBeenCalled();
  expect(vi.mocked(listHelpersEverywhere).mock.calls.length).toBe(helperReads);
  expect(await fs.readFile(primary)).toEqual(before); expect(await fs.readFile(index)).toEqual(beforeIndex);
  expect(await fs.readdir(path.join(m.root, 'scratch'))).toEqual([]); await expect(fs.stat(output)).rejects.toMatchObject({ code: 'ENOENT' });
});
nativeIt.each(['root', 'quick'] as const)('refuses a running %s before output or lifecycle effects', async kind => {
  await fs.writeFile(path.join(m.worktree, 'tracked'), 'working\n');
  if (kind === 'quick') agentRegistry.register('quick_fixture', { projectPath: project, cwd: m.worktree, orchestrator: 'claude-code', runtime: 'pty' });
  vi.mocked(isAgentRunning).mockImplementation(id => id === (kind === 'root' ? 'agent' : 'quick_fixture'));
  try {
    const before = await fs.readFile(primary), beforeIndex = await fs.readFile(index);
    const result = await deleteAgent(project, 'agent', { mode: 'save-patch', savePath: output });
    expect(result.ok).toBe(false); expect(result.message).toContain('Stop the original agent'); expect(m.effects).toEqual([]);
    expect(await fs.readFile(primary)).toEqual(before); expect(await fs.readFile(index)).toEqual(beforeIndex);
    await expect(fs.stat(output)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { agentRegistry.untrack('quick_fixture'); }
});
nativeIt('cannot transfer an already prepared local Save into a different reviewed context', async () => {
  await fs.writeFile(path.join(m.worktree, 'tracked'), 'working\n');
  const prepared = await prepareLegacySaveAsPatch(project, 'agent', output), before = await fs.readFile(output);
  await expect(withDeleteReview(async () => {}, () => prepared.run(() => deleteSaveAsPatch(project, 'agent', output)))).rejects.toThrow('legacy_patch_guarded_context_unsupported');
  expect(m.effects).toEqual([]); expect(await fs.readFile(output)).toEqual(before); expect(await getDurableConfig(project, 'agent')).not.toBeNull();
});
nativeIt.each(['worktree-marker', 'project-repository'] as const)('refuses %s replacement after verified Save without deleting anything', async kind => {
  await fs.writeFile(path.join(m.worktree, 'tracked'), 'working\n');
  const prepared = await prepareLegacySaveAsPatch(project, 'agent', output), chosen = await fs.readFile(output), before = await fs.readFile(primary);
  const marker = path.join(kind === 'worktree-marker' ? m.worktree : project, '.git');
  await fs.rename(marker, `${marker}-retired`);
  if (kind === 'worktree-marker') await fs.copyFile(`${marker}-retired`, marker);
  else await fs.mkdir(marker);
  await expect(prepared.run(() => deleteSaveAsPatch(project, 'agent', output))).rejects.toThrow();
  expect(m.effects).toEqual([]); expect(await fs.readFile(output)).toEqual(chosen); expect(await fs.readFile(primary)).toEqual(before);
});
nativeIt('refuses unloaded metadata without initiating cache loading or interrupted-creation recovery', async () => {
  clearAgentConfigCache(project); const before = await fs.readFile(primary);
  const result = await deleteSaveAsPatch(project, 'agent', output);
  expect(result.ok).toBe(false); expect(result.message).toContain('already be loaded'); expect(m.effects).toEqual([]);
  expect(await fs.readFile(primary)).toEqual(before); await expect(fs.stat(output)).rejects.toMatchObject({ code: 'ENOENT' });
});
nativeIt('preserves unpushed working contents while retaining a branch that moved under the existing rule', async () => {
  const base = await git(m.worktree, 'rev-parse', 'HEAD');
  await fs.writeFile(path.join(m.worktree, 'committed'), 'committed working content\n'); await git(m.worktree, 'add', '.'); await git(m.worktree, 'commit', '-m', 'unmerged fixture');
  await fs.writeFile(path.join(m.worktree, 'tracked'), 'staged\n'); await git(m.worktree, 'add', 'tracked'); await fs.writeFile(path.join(m.worktree, 'tracked'), 'working\n');
  const rows = JSON.parse(await fs.readFile(primary, 'utf8')); Object.assign(rows[0], { branchOwned: true, branchStartSha: base });
  await fs.writeFile(primary, JSON.stringify(rows)); clearAgentConfigCache(project); await updateDurableConfig(project, 'not-present', {});
  const before = await fs.readFile(index); m.gitSucceeds = true; m.requirePatch = true;
  const result = await deleteAgent(project, 'agent', { mode: 'save-patch', savePath: output });
  expect(result).toMatchObject({ ok: true, branch: { status: 'kept', reason: 'it has moved since the agent was created' } });
  expect(await fs.readFile(output, 'utf8')).toContain('committed working content'); expect(await fs.readFile(index)).toEqual(before); expect(m.effects).toEqual(['git-remove']);
});
nativeIt('keeps both source and foreign indices intact under inherited Git context', async () => {
  const foreign = path.join(m.root, 'foreign-git'); await fs.mkdir(foreign); await git(foreign, 'init', '--template=', '-b', 'main');
  await fs.writeFile(path.join(foreign, 'unrelated'), 'unrelated\n'); await git(foreign, 'add', '.'); await git(foreign, 'commit', '-m', 'unrelated');
  const foreignIndex = path.join(foreign, '.git/index'), originalForeign = await fs.readFile(foreignIndex), originalIndex = await fs.readFile(index);
  await fs.writeFile(path.join(m.worktree, 'tracked'), 'working\n'); m.checkEnv = true; m.gitSucceeds = true; m.requirePatch = true;
  vi.stubEnv('GIT_DIR', path.join(foreign, '.git')); vi.stubEnv('GIT_WORK_TREE', foreign); vi.stubEnv('GIT_INDEX_FILE', foreignIndex);
  expect((await deleteAgent(project, 'agent', { mode: 'save-patch', savePath: output })).ok).toBe(true);
  expect(m.envChecks).toBeGreaterThan(0); expect(await fs.readFile(index)).toEqual(originalIndex); expect(await fs.readFile(foreignIndex)).toEqual(originalForeign);
});
it.runIf(process.platform === 'win32')('refuses unsupported Windows before any export or delete I/O', async () => {
  const result = await deleteSaveAsPatch('Z:\\uncreated-fixture', 'absent', 'Z:\\uncreated-fixture.patch');
  expect(result.ok).toBe(false); expect(result.message).toContain('not supported on Windows'); expect(m.effects).toEqual([]);
});

nativeIt('binds the read-only ignored preview to the same saved output and original native effect', async () => {
  await fs.writeFile(path.join(m.worktree, '.gitignore'), '.env\nnode_modules/\n'); await fs.writeFile(path.join(m.worktree, '.env'), 'ignored private');
  await fs.mkdir(path.join(m.worktree, 'node_modules')); await fs.writeFile(path.join(m.worktree, 'node_modules/bulk'), Buffer.alloc(9 * 1024 ** 2));
  await fs.writeFile(path.join(m.worktree, 'tracked'), 'working nonignored\n');
  const before = await fs.readFile(primary), originalIndex = await fs.readFile(index);
  const source = await captureLegacySavePreviewSource(project, 'agent');
  expect(source.ignored.summary).toMatchObject({ files: 1, folders: 1, namedFiles: ['.env'], folderNames: ['node_modules/'] });
  expect(await fs.readFile(primary)).toEqual(before); expect(await fs.readFile(index)).toEqual(originalIndex); expect(m.effects).toEqual([]); await expect(fs.access(output)).rejects.toThrow();
  m.gitSucceeds = true; m.requirePatch = true;
  const result = await withLegacySavePreview(source, () => {}, () => deleteAgent(project, 'agent', { mode: 'save-patch', savePath: output }));
  expect(result.ok).toBe(true); expect(m.effects).toEqual(['git-remove']);
  expect(await fs.readFile(index)).toEqual(originalIndex); const saved = await fs.readFile(output, 'utf8'); expect(saved).not.toContain('ignored private'); expect(saved).not.toContain('diff --git a/.env');
});
nativeIt.each(['rule', 'window', 'unconfirmed'] as const)('refuses %s preview before output or native effects', async kind => {
  await fs.writeFile(path.join(m.worktree, '.gitignore'), '.env\n'); await fs.writeFile(path.join(m.worktree, '.env'), 'ignored'); await fs.writeFile(path.join(m.worktree, 'tracked'), 'changed\n');
  const before = await fs.readFile(primary); let current = true;
  const source = await captureLegacySavePreviewSource(project, 'agent', () => { if (!current) throw new Error('original_window_retired'); });
  if (kind === 'rule') await fs.writeFile(path.join(m.worktree, '.gitignore'), 'other\n');
  if (kind === 'window') current = false;
  if (kind === 'unconfirmed') expect((await deleteAgent(project, 'agent', { mode: 'save-patch', savePath: output })).ok).toBe(false);
  else expect(() => withLegacySavePreview(source, () => {}, () => deleteAgent(project, 'agent', { mode: 'save-patch', savePath: output }))).toThrow();
  expect(m.effects).toEqual([]); expect(await fs.readFile(primary)).toEqual(before); await expect(fs.access(output)).rejects.toThrow();
});
nativeIt('rule drift at actual native dispatch preserves saved output and refuses destruction', async () => {
  await fs.writeFile(path.join(m.worktree, '.gitignore'), '.env\n'); await fs.writeFile(path.join(m.worktree, '.env'), 'ignored'); await fs.writeFile(path.join(m.worktree, 'tracked'), 'working\n');
  const source = await captureLegacySavePreviewSource(project, 'agent'), before = await fs.readFile(primary);
  m.beforeNative = () => { writeFileSync(path.join(m.worktree, '.gitignore'), 'different\n'); }; m.gitSucceeds = true;
  const result = await withLegacySavePreview(source, () => {}, () => deleteAgent(project, 'agent', { mode: 'save-patch', savePath: output }));
  expect(result.ok).toBe(false); expect(m.effects).toEqual([]); expect(await fs.readFile(primary)).toEqual(before); expect((await fs.readFile(output)).length).toBeGreaterThan(0);
});
