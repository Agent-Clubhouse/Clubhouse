import { execFile, execFileSync, type ChildProcess } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { randomUUID } from 'crypto';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { copyGitFixture, prepareGitFixture } from '../../../test/git-fixture';
import { removeTestTempDir } from '../../../test/temp-dir';
import * as logging from './log-service';
import { HANDOFF_TRANSFER_DEFAULTS } from '../../shared/handoff-manifest';
import { prepareHandoffSnapshot } from './handoff-snapshot';
import { prepareHandoffBundle } from './handoff-git-bundle';
import { receiveHandoffCommit } from './handoff-git-receive';
import { openHandoffRepository } from './handoff-snapshot';
import * as gitPaths from './handoff-git-paths';
import * as quarantines from './handoff-quarantine';
import * as bundles from './handoff-git-bundle';
import { HandoffSnapshotError, type HandoffSnapshot } from './handoff-snapshot';
import * as snapshotArtifacts from './handoff-snapshot';
const execution = vi.hoisted(() => ({ exec: vi.fn(), spawn: vi.fn(), children: new Set<import('child_process').ChildProcess>() }));
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const { promisify } = await import('util');
  // Remember every Git child so cleanup can wait for it, even after a timed-out case.
  const track = <T extends import('child_process').ChildProcess | undefined>(child: T): T => {
    if (child) { execution.children.add(child); child.once('close', () => execution.children.delete(child)); }
    return child;
  };
  const run = promisify(actual.execFile) as (...args: unknown[]) => Promise<unknown> & { child?: import('child_process').ChildProcess };
  execution.exec = vi.fn((...args: unknown[]) => { const result = run(...args); track(result.child); return result; });
  execution.spawn = vi.fn((...args: Parameters<typeof actual.spawn>) => track(actual.spawn(...args)));
  const wrapped = Object.assign(vi.fn(actual.execFile), { [promisify.custom]: execution.exec });
  return { ...actual, execFile: wrapped, spawn: execution.spawn };
});
const exec = promisify(execFile);
let root: string; let sender: string; let receiver: string; let staging: string;
let crossDriveRoot: string | undefined;
const url = 'https://example.invalid/team/project.git';
const git = (cwd: string, ...args: string[]) => exec('git', args, { cwd, env: { ...process.env, GIT_ATTR_NOSYSTEM: '1' } });
const senderSeed = { files: { 'public.txt': 'Sender base' }, message: 'Sender base', origin: url };
const receiverSeed = { files: { 'public.txt': 'Receiver original' }, message: 'Receiver original', origin: url };
// This suite already reused private templates (#3847). Keep its setup budget
// while sharing the immutable seed builder/copy and owned cleanup helpers.
const TEMPLATE_BUILD_BUDGET_MS = 60_000;
beforeAll(async () => {
  await prepareGitFixture(senderSeed);
  await prepareGitFixture(receiverSeed);
  await prepareSnapshotTemplate();
}, TEMPLATE_BUILD_BUDGET_MS);
// An absent file remote fails locally and deterministically; no test reaches the internet.
async function copyRegisteredReceiver(destination: string) {
  await copyGitFixture(destination, receiverSeed);
  await git(destination, 'config', `url.${pathToFileURL(path.join(root, 'absent.git')).href}.insteadOf`, url);
}
beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-commit-'))); sender = path.join(root, 'sender'); receiver = path.join(root, 'receiver'); staging = path.join(root, 'stage'); fs.mkdirSync(staging);
  const config = path.join(root, 'empty-config'); fs.writeFileSync(config, ''); vi.stubEnv('GIT_CONFIG_GLOBAL', config); vi.stubEnv('GIT_CONFIG_SYSTEM', config); vi.stubEnv('GIT_CONFIG_NOSYSTEM', '0');
  await copyGitFixture(sender, senderSeed);
  await copyRegisteredReceiver(receiver);
});
// Every receive is tracked: a case that times out leaves its receive (and Git
// children) running, and they would otherwise hold folders open during cleanup.
const receiving = new Set<Promise<unknown>>();
const receive = (options: Parameters<typeof receiveHandoffCommit>[0]) => {
  const pending = receiveHandoffCommit(options);
  const settled = pending.then(() => undefined, () => undefined).finally(() => receiving.delete(settled));
  receiving.add(settled);
  return pending;
};
const within = (promise: Promise<unknown>, ms: number) => new Promise<void>((resolve) => {
  const timer = setTimeout(resolve, ms); promise.then(() => { clearTimeout(timer); resolve(); });
});
const exited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;
function killTree(child: ChildProcess) {
  if (exited(child)) return;
  try {
    if (process.platform === 'win32' && child.pid) execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else child.kill('SIGKILL');
  } catch { /* already gone */ }
}
async function settleGit() {
  await within(Promise.all([...receiving]), 5_000);
  for (const child of execution.children) killTree(child);
  await within(Promise.all([...execution.children].map((child) => new Promise((resolve) => child.once('close', resolve)))), 10_000);
  await within(Promise.all([...receiving]), 10_000);
}
// The shared remover retries transient Windows handle contention after writers stop.
const remove = removeTestTempDir;
afterEach(async () => {
  vi.unstubAllEnvs();
  await settleGit();
  await remove(root);
  if (crossDriveRoot) { await remove(crossDriveRoot); crossDriveRoot = undefined; }
}, 60_000);
// All 16 prepared() cases need the same sender-side artifacts: a snapshot and
// bundle of the clean sender seed. Their manifest holds no handoff id, time or
// absolute path (the id only names the staging directory), and no case changes
// the sender before calling prepared(). So beforeAll builds one from a private
// copy of the seed, and each case copies it under a fresh id in its own staging
// directory. A build failure fails the suite, like the Git seeds above. The
// build runs under the same empty Git configuration the cases use, restored
// exactly afterwards. The template is generated here from the seed, so a plain
// fs.cp (new files, same bytes, no links) suffices; receiving re-hashes the
// bundle and every file.
let template: HandoffSnapshot | undefined;
let templateDirectory: string | undefined;
async function prepareSnapshotTemplate() {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-receive-template-')));
  templateDirectory = directory;
  const worktreeRoot = path.join(directory, 'sender');
  const stagingRoot = path.join(directory, 'stage');
  const config = path.join(directory, 'empty-config');
  fs.mkdirSync(stagingRoot);
  fs.writeFileSync(config, '');
  await copyGitFixture(worktreeRoot, senderSeed);
  const keys = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM'] as const;
  const prior = keys.map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_SYSTEM: config, GIT_CONFIG_NOSYSTEM: '0' });
  try {
    const handoffId = randomUUID();
    const snapshot = await prepareHandoffSnapshot({ worktreeRoot, stagingRoot, handoffId });
    template = await prepareHandoffBundle({ worktreeRoot, snapshot, handoffId, bounds: HANDOFF_TRANSFER_DEFAULTS });
  } finally {
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
afterAll(async () => {
  if (templateDirectory) await remove(templateDirectory);
});
async function prepared() {
  if (!template) throw new Error('Handoff snapshot template was not prepared');
  const projectRoot = receiver; const stagingRoot = staging; // this case's paths, read before any await
  const handoffId = randomUUID();
  const root = path.join(stagingRoot, handoffId);
  await fs.promises.cp(template.root, root, { recursive: true, force: false, errorOnExist: true });
  const snapshot: HandoffSnapshot = { root, manifest: structuredClone(template.manifest) };
  return { projectRoot, snapshot, handoffId, bounds: HANDOFF_TRANSFER_DEFAULTS, authorize: async () => {} };
}
it('passes exactly one Windows longpaths setting at every handoff Git execution boundary', async () => {
  const options = await prepared();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  execution.exec.mockClear(); execution.spawn.mockClear();
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  try {
    expect(await receive(options)).toMatchObject({ source: 'bundle' });
    const repository = await openHandoffRepository(receiver);
    const oid = (await repository.read(['rev-parse', `${options.snapshot.manifest.repo.base}:public.txt`]))!.toString('ascii').trim();
    await repository.streamBlob(oid, Buffer.byteLength('Sender base'), async () => {}, async () => {});
    const commands = execution.exec.mock.calls.map((call) => call[1] as string[]);
    // Receiver/sender reads, direct quarantine exec, and streaming spawn all run.
    expect(commands.some((args) => args.some((arg) => arg.startsWith('--git-dir=')))).toBe(true);
    expect(commands.some((args) => args.includes('fetch') && !args.some((arg) => arg.startsWith('--git-dir=')))).toBe(true);
    expect(execution.spawn).toHaveBeenCalledTimes(1);
    for (const args of [...commands, ...execution.spawn.mock.calls.map((call) => call[1] as string[])]) {
      expect(args.filter((arg) => arg.startsWith('core.longpaths='))).toEqual(['core.longpaths=true']);
    }
  } finally { Object.defineProperty(process, 'platform', platform); }
}, 30_000); // real Git bundle receive through a quarantine, plus a streamed blob read
it('classifies an impossible launch layout before spawning and cleans its quarantine', async () => {
  const options = await prepared(); execution.exec.mockClear();
  vi.spyOn(gitPaths, 'handoffGitLocation').mockReturnValueOnce(null);
  await expect(receiveHandoffCommit(options)).rejects.toMatchObject({
    code: 'git_failed', message: expect.stringContaining('Git: init; exit=unknown; stderr=path_too_long.'),
  });
  expect(execution.exec.mock.calls.some((call) => (call[1] as string[]).includes('init'))).toBe(false);
  expect(fs.readdirSync(options.snapshot.root).some((name) => name.startsWith('quarantine-'))).toBe(false);
}, 30_000); // real Git reads of the registered receiver before the refused quarantine launch
it.each(['setup', 'init', 'timeout', 'hash mismatch', 'secret rejection', 'copied bundle mismatch'] as const)('cleans an external quarantine after %s failure', async (failure) => {
  const options = await prepared();
  const destination = path.join(root, 'x'.repeat(220 - root.length - 1));
  await fs.promises.rename(options.snapshot.root, destination);
  options.snapshot.root = destination;
  const allocate = quarantines.createHandoffQuarantine;
  let directory: string | undefined;
  vi.spyOn(quarantines, 'createHandoffQuarantine').mockImplementation(async (staging) => {
    const owned = await allocate(staging, { roots: [path.join(root, 'q')], windows: true });
    directory = owned.directory;
    return owned;
  });
  if (failure === 'setup') {
    const mkdir = fs.promises.mkdir;
    vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (...args: Parameters<typeof mkdir>) => {
      if (path.basename(args[0].toString()) === 'hooks') throw new Error('Injected setup failure');
      return mkdir(...args);
    });
  } else if (failure === 'copied bundle mismatch') {
    const open = snapshotArtifacts.openHandoffSnapshotArtifact;
    vi.spyOn(snapshotArtifacts, 'openHandoffSnapshotArtifact').mockImplementation(async (request) => {
      const artifact = await open(request);
      return { ...artifact, read: async (...args: Parameters<typeof artifact.read>) => {
        const bytes = await artifact.read(...args);
        if (bytes.length) bytes[0] ^= 1;
        return bytes;
      } };
    });
  } else if (failure === 'secret rejection') {
    vi.spyOn(bundles, 'scanHandoffGitHistory').mockRejectedValueOnce(new HandoffSnapshotError('secret_blocked'));
  } else {
    const run = execution.exec.getMockImplementation()!;
    // Pass the original promise through so stdin callers keep its .child.
    execution.exec.mockImplementation((...args) => {
      const command = args[1] as string[];
      if (failure === 'hash mismatch' && command.includes('list-heads')) return Promise.resolve({ stdout: Buffer.from(`${'0'.repeat(40)} HEAD`), stderr: Buffer.alloc(0) });
      if (failure !== 'hash mismatch' && command.includes('init')) return Promise.reject(Object.assign(new Error('Injected Git failure'), failure === 'timeout' ? { code: 'ETIMEDOUT', killed: true } : { code: 128 }));
      return run(...args);
    });
  }
  if (failure === 'copied bundle mismatch') await expect(receiveHandoffCommit(options)).rejects.toMatchObject({ code: 'hash_mismatch' });
  else await expect(receiveHandoffCommit(options)).rejects.toThrow();
  expect(directory).toBeDefined();
  expect(path.dirname(directory!)).toBe(await fs.promises.realpath(path.join(root, 'q')));
  expect(fs.existsSync(directory!)).toBe(false);
  await expect(git(receiver, 'cat-file', '-e', `${options.snapshot.manifest.repo.base}^{commit}`)).rejects.toThrow();
}, 30_000); // each case runs a real Git receive up to its injected failure, then quarantine cleanup
const cleanupReport = ['core:handoff', 'warn', 'Handoff temporary cleanup failed', { meta: { temporary: 'quarantine', failure: 'busy' } }] as const;
it('returns the imported commit when its quarantine cannot be removed, and a later sweep removes it', async () => {
  const options = await prepared();
  const destination = path.join(root, 'x'.repeat(220 - root.length - 1));
  await fs.promises.rename(options.snapshot.root, destination);
  options.snapshot.root = destination;
  const quarantineRoot = path.join(root, 'q');
  const allocate = quarantines.createHandoffQuarantine;
  let directory: string | undefined;
  vi.spyOn(quarantines, 'createHandoffQuarantine').mockImplementation(async (staging) => {
    const owned = await allocate(staging, { roots: [quarantineRoot], windows: true });
    directory = owned.directory;
    return owned;
  });
  const log = vi.spyOn(logging, 'appLog').mockImplementation(() => {});
  const rmdir = fs.promises.rmdir;
  const held = vi.spyOn(fs.promises, 'rmdir').mockImplementation(async (...args: Parameters<typeof rmdir>) => {
    if (args[0] === directory) throw Object.assign(new Error('private detail'), { code: 'EBUSY' });
    return rmdir(...args);
  });
  expect(await receive(options)).toEqual({ commit: options.snapshot.manifest.repo.base, source: 'bundle' });
  expect(log).toHaveBeenCalledWith(...cleanupReport);
  expect(fs.existsSync(directory!)).toBe(true);
  held.mockRestore();
  await quarantines.sweepHandoffQuarantines({ roots: [quarantineRoot], now: Date.now() + quarantines.HANDOFF_QUARANTINE_MAX_AGE + 60_000 });
  expect(fs.existsSync(directory!)).toBe(false);
}, 60_000); // real Git receive, plus three Windows ACL checks for the external quarantine
it('keeps the receive error when the quarantine also cannot be removed', async () => {
  const options = await prepared();
  const allocate = quarantines.createHandoffQuarantine;
  vi.spyOn(quarantines, 'createHandoffQuarantine').mockImplementation(async (staging) => {
    const owned = await allocate(staging);
    return { ...owned, cleanup: async () => { await owned.cleanup(); throw Object.assign(new Error('private detail'), { code: 'EBUSY' }); } };
  });
  const log = vi.spyOn(logging, 'appLog').mockImplementation(() => {});
  vi.spyOn(bundles, 'scanHandoffGitHistory').mockRejectedValueOnce(new HandoffSnapshotError('secret_blocked'));
  await expect(receive(options)).rejects.toMatchObject({ code: 'secret_blocked' });
  expect(log).toHaveBeenCalledWith(...cleanupReport);
}, 30_000); // real Git receive
