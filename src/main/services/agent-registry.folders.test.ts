/** Which agents shared a folder, and when. Real folders: a link has to count as the folder it leads to. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

/** Real lookups, unless a test names one that fails or never answers for a folder of this name. */
const broken = vi.hoisted(() => ({ lookups: new Map<string, 'fails' | 'throws' | 'hangs'>(), hung: vi.fn() }));
vi.mock('fs', async (importActual) => {
  const actual = await importActual<typeof import('fs')>();
  const realpath = ((folder: string, done: (error: Error | null, found?: string) => void) => {
    if (broken.lookups.has('realpath')) done(new Error('realpath'));
    else actual.realpath(folder, done);
  }) as typeof actual.realpath;
  return { ...actual, realpath, default: { ...actual, realpath } };
});
vi.mock('fs/promises', async (importActual) => {
  const actual = await importActual<typeof import('fs/promises')>();
  const through = <A extends unknown[], R>(name: string, real: (...args: A) => Promise<R>) => (...args: A): Promise<R> => {
    const how = broken.lookups.get(name);
    if (!how) return real(...args);
    if (how === 'throws') throw new Error(name);
    if (how === 'fails') return Promise.reject(new Error(name));
    broken.hung();
    return new Promise<R>(() => {});
  };
  const mocked = { realpath: through('nativeRealpath', actual.realpath), stat: through('stat', actual.stat as (...args: unknown[]) => Promise<unknown>) };
  return { ...actual, ...mocked, default: { ...actual, ...mocked } };
});
vi.mock('../orchestrators', () => ({ getProvider: () => undefined }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { cwdKey } from '../orchestrators/copilot-session-store';
import { agentRegistry, type AgentRegistration } from './agent-registry';

let root: string;
let now = 0;
const run = (id: string, folder: string, extra: Partial<AgentRegistration> = {}): AgentRegistration => {
  const registration: AgentRegistration = { projectPath: root, cwd: path.join(root, folder), orchestrator: 'codex-cli', runtime: 'pty', ...extra };
  agentRegistry.register(id, registration);
  return registration;
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-folders-'));
  for (const name of ['one', 'two']) fs.mkdirSync(path.join(root, name));
  fs.symlinkSync(path.join(root, 'one'), path.join(root, 'link'), 'junction');
  now += 1_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => {
  broken.lookups.clear();
  broken.hung.mockClear();
  vi.useRealTimers();
  for (const id of agentRegistry.getAllRegistrations().keys()) agentRegistry.untrack(id);
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

it('knows a folder through a link, and tells other folders and providers apart', async () => {
  const one = run('a', 'one');
  run('b', 'two');
  run('c', 'one', { orchestrator: 'copilot-cli' });
  expect(await agentRegistry.sharedFolderSince(one, now)).toBe(false);
  const linked = run('d', 'link');
  expect(await agentRegistry.sharedFolderSince(one, now)).toBe(true);
  expect(await agentRegistry.sharedFolderSince(linked, now)).toBe(true);
});

it('takes a folder it can\'t read as shared, but only next to another agent', async () => {
  const gone = run('a', 'gone');
  expect(await agentRegistry.sharedFolderSince(gone, now)).toBe(false);
  run('b', 'two');
  expect(await agentRegistry.sharedFolderSince(gone, now)).toBe(true);
});

it('remembers one that has ended, for messages sent before its end', async () => {
  const one = run('a', 'one');
  run('b', 'one');
  now += 1_000;
  agentRegistry.untrack('b');
  fs.rmSync(path.join(root, 'link'));
  agentRegistry.untrack('a');
  expect(await agentRegistry.sharedFolderSince(one, now)).toBe(true);
  expect(await agentRegistry.sharedFolderSince(one, now + 1)).toBe(false);
});

it('counts one that started after this one ended', async () => {
  const one = run('a', 'one');
  agentRegistry.untrack('a');
  now += 1_000;
  run('b', 'two');
  expect(await agentRegistry.sharedFolderSince(one, now)).toBe(false);
  run('c', 'link');
  expect(await agentRegistry.sharedFolderSince(one, now)).toBe(true);
});

it('ends the earlier run of an agent that is registered again, and does not count it against itself', async () => {
  const one = run('a', 'one');
  run('b', 'one');
  now += 1_000;
  run('b', 'two');
  expect(await agentRegistry.sharedFolderSince(one, now)).toBe(true);
  expect(await agentRegistry.sharedFolderSince(one, now + 1)).toBe(false);
  const again = run('a', 'one');
  expect(await agentRegistry.sharedFolderSince(again, now + 1)).toBe(false);
});

it('can\'t vouch for a registration it never saw', async () => {
  expect(await agentRegistry.sharedFolderSince({ projectPath: root, orchestrator: 'codex-cli', runtime: 'pty' }, now)).toBe(true);
});

it('knows a folder that was renamed, and a new one under its old name', async () => {
  const one = run('a', 'one');
  await agentRegistry.folderPaths(one);
  fs.renameSync(path.join(root, 'one'), path.join(root, 'renamed'));
  run('b', 'renamed');
  expect(await agentRegistry.sharedFolderSince(one, now)).toBe(true);
  agentRegistry.untrack('b');
  now += 1_000;
  fs.mkdirSync(path.join(root, 'one'));
  run('c', 'one');
  expect(await agentRegistry.sharedFolderSince(one, now)).toBe(true);
});

it('keeps the paths a folder had when its agent started', async () => {
  const linked = run('a', 'link');
  const one = path.join(root, 'one');
  const paths = new Set([path.join(root, 'link'), fs.realpathSync(one), fs.realpathSync.native(one)].map(name => cwdKey(name)));
  expect(await agentRegistry.folderPaths(linked)).toEqual(paths);
  fs.rmSync(path.join(root, 'link'), { recursive: true });
  fs.symlinkSync(path.join(root, 'two'), path.join(root, 'link'), 'junction');
  expect(await agentRegistry.folderPaths(linked)).toEqual(paths);
});

/**
 * Every way a record can name the linked folder, less what a failed lookup would have written. The two can spell a
 * folder differently, as on Windows with a short (8.3) temporary folder name.
 */
const linkedPaths = (failed?: string) => {
  const one = path.join(root, 'one');
  return new Set([
    path.join(root, 'link'),
    ...(failed === 'realpath' ? [] : [fs.realpathSync(one)]),
    ...(failed === 'nativeRealpath' ? [] : [fs.realpathSync.native(one)]),
  ].map(name => cwdKey(name)));
};

// Given one of the two ways of resolving a folder's path fails
// When another agent of the provider works in a different folder
// Then the folder is still known, by the other's resolved path too, and is not taken as shared
it.each(['nativeRealpath', 'realpath'])('still knows a folder when only %s fails', async (lookup) => {
  broken.lookups.set(lookup, 'fails');
  const linked = run('a', 'link');
  run('b', 'two');
  expect(await agentRegistry.folderPaths(linked)).toEqual(linkedPaths(lookup));
  expect(await agentRegistry.sharedFolderSince(linked, now)).toBe(false);
});

// Given one of the two ways of resolving a folder's path fails
// When two agents of the provider use the same folder, one through a link
// Then they are still taken as sharing it
it.each(['nativeRealpath', 'realpath'])('still sees a shared folder when only %s fails', async (lookup) => {
  broken.lookups.set(lookup, 'fails');
  const linked = run('a', 'link');
  const direct = run('b', 'one');
  expect(await agentRegistry.sharedFolderSince(linked, now)).toBe(true);
  expect(await agentRegistry.sharedFolderSince(direct, now)).toBe(true);
});

// Given a lookup that throws at once, as one missing from a stand-in for the file system does
// When another agent of the provider works in a different folder
// Then nothing is left unhandled, and a lookup that fails this way counts like any other failure
it.each([['nativeRealpath', false], ['stat', true]] as const)('survives %s throwing at once', async (lookup, shared) => {
  broken.lookups.set(lookup, 'throws');
  const one = run('a', 'one');
  run('b', 'two');
  expect(await agentRegistry.sharedFolderSince(one, now)).toBe(shared);
});

// Given neither way resolves the path, so the names a record can use are unknown
// When another agent of the provider works elsewhere
// Then the folder is taken as shared
it('takes a folder whose path can\'t be resolved as shared', async () => {
  broken.lookups.set('nativeRealpath', 'fails').set('realpath', 'fails');
  const one = run('a', 'one');
  run('b', 'two');
  expect(await agentRegistry.sharedFolderSince(one, now)).toBe(true);
});

// Given the folder's path resolves and then the folder itself never answers
// When the wait runs out
// Then the paths found so far are still used, and the folder is taken as shared
it('keeps the paths it found when a lookup never answers', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  broken.lookups.set('stat', 'hangs');
  const linked = run('a', 'link');
  run('b', 'two');
  await vi.waitFor(() => expect(broken.hung).toHaveBeenCalledTimes(2));
  const paths = agentRegistry.folderPaths(linked);
  const shared = agentRegistry.sharedFolderSince(linked, now);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await paths).toEqual(linkedPaths());
  expect(await shared).toBe(true);
});

// Given an agent whose folder can't be identified ran beside this one
// When it has ended
// Then a message sent before its end is still taken as shared
it('keeps counting an unidentified folder after its agent ends, for messages sent before then', async () => {
  const one = run('a', 'one');
  run('b', 'gone');
  now += 1_000;
  agentRegistry.untrack('b');
  expect(await agentRegistry.sharedFolderSince(one, now)).toBe(true);
  expect(await agentRegistry.sharedFolderSince(one, now + 1)).toBe(false);
});
