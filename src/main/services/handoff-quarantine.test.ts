import { removeTestTempDirSync } from '../../../test/temp-dir';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHandoffQuarantine, handoffQuarantineFits, handoffQuarantineRoots, HANDOFF_QUARANTINE_MAX_AGE, sweepHandoffQuarantines, windowsHandoffQuarantineRoots } from './handoff-quarantine';
import * as windowsQuarantine from './handoff-quarantine-windows';
import * as logging from './log-service';
import { quarantineFailureCapture } from '../../../test/handoff-quarantine-diagnostics';

let fixture: string;
let staging: string;
let short: string;
beforeEach(async () => {
  fixture = await fs.promises.realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-q-test-')));
  staging = path.join(fixture, 'x'.repeat(100), 'y'.repeat(100));
  fs.mkdirSync(staging, { recursive: true });
  short = path.join(fixture, 'short');
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); removeTestTempDirSync(fixture); });
const create = (roots = [short]) => createHandoffQuarantine(staging, { roots, windows: true });
const noVerify = async () => undefined;
const createNoAcl = (roots = [short]) => {
  vi.spyOn(windowsQuarantine, 'verifyWindowsQuarantineRoot').mockResolvedValue(undefined);
  return createHandoffQuarantine(staging, { roots, windows: true, verify: noVerify, inspect: async () => true, retryDelay: 1 });
};
const unlinkDirLink = (linkPath: string) => {
  if (process.platform === 'win32') fs.rmdirSync(linkPath);
  else fs.unlinkSync(linkPath);
};
const old = (directory: string) => {
  const date = new Date(Date.now() - HANDOFF_QUARANTINE_MAX_AGE - 10_000);
  fs.utimesSync(directory, date, date);
};

it('keeps short staging local and relocates Windows directories exceeding the init limit', async () => {
  expect(HANDOFF_QUARANTINE_MAX_AGE).toBe(86_400_000);
  expect(handoffQuarantineFits(staging, false)).toBe(true);
  expect(handoffQuarantineFits('x'.repeat(253), true)).toBe(true);
  expect(handoffQuarantineFits('x'.repeat(254), true)).toBe(false);
  expect(handoffQuarantineFits('x'.repeat(254))).toBe(process.platform !== 'win32');
  const localStale = path.join(fixture, `q-${'2'.repeat(32)}`);
  fs.mkdirSync(localStale, { mode: 0o700 });
  old(localStale);
  const local = await createHandoffQuarantine(fixture, { roots: [short], windows: true });
  expect(path.dirname(local.directory)).toBe(fixture);
  // Creating a local quarantine must not sweep sibling directories in staging.
  expect(fs.existsSync(localStale)).toBe(true);
  await local.cleanup();

  const external = await create();
  expect(path.dirname(external.directory)).toBe(short);
  expect(path.basename(external.directory)).toMatch(/^q-[a-f0-9]{32}$/);
  expect(handoffQuarantineFits(external.directory, true)).toBe(true);
  await external.cleanup();
  expect(fs.existsSync(external.directory)).toBe(false);

  // Creating an external quarantine sweeps stale siblings under that root (isolate Windows ACL so win32 does not reject a pre-created root or spawn extra PowerShell).
  const sweepRoot = path.join(fixture, 'sweep-root');
  fs.mkdirSync(sweepRoot, { mode: 0o700 });
  const rootStale = path.join(sweepRoot, `q-${'3'.repeat(32)}`);
  fs.mkdirSync(rootStale, { mode: 0o700 });
  old(rootStale);
  const externalWithSweep = await createNoAcl([sweepRoot]);
  expect(fs.existsSync(rootStale)).toBe(false);
  await externalWithSweep.cleanup();
});

it('selects the shortest usable canonical root regardless of candidate order', async () => {
  const longer = path.join(fixture, 'longer-root');
  const owned = await create([longer, short]);
  expect(path.dirname(owned.directory)).toBe(short);
  expect(fs.existsSync(longer)).toBe(false);
  await owned.cleanup();
});

it('uses only profile-local LOCALAPPDATA on Windows, ignoring shared or custom temp', () => {
  expect(windowsHandoffQuarantineRoots('C:\\Users\\me\\AppData\\Local', 'C:\\Users\\me')).toEqual(['C:\\Users\\me\\AppData\\Local\\ch-q']);
  for (const candidate of [undefined, 'relative', 'C:\\Temp', 'D:\\Shared', 'C:\\Users\\me', 'C:\\Users\\me-other', 'C:\\Users\\me\\..\\other']) {
    expect(windowsHandoffQuarantineRoots(candidate, 'C:\\Users\\me')).toEqual([]);
  }
  expect(windowsHandoffQuarantineRoots('C:\\Users\\me\\AppData\\Local', 'Users\\me')).toEqual([]);
  expect(windowsHandoffQuarantineRoots(path.win32.resolve('.', 'sub'), '.')).toEqual([]);
  const roots = handoffQuarantineRoots();
  expect(roots.every(path.isAbsolute)).toBe(true);
  if (process.platform !== 'win32') {
    const expectedHash = createHash('sha256').update(os.homedir()).digest('hex').slice(0, 12);
    expect(roots).toEqual([path.join(os.tmpdir(), `ch-q-${expectedHash}`)]);
  }
});

it('creates unique private directories and rejects a symlink root', async () => {
  const first = await create(); const second = await create();
  expect(first.directory).not.toBe(second.directory);
  if (process.platform !== 'win32') {
    for (const directory of [short, first.directory, second.directory]) expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
  }
  const link = path.join(fixture, 'link');
  fs.symlinkSync(short, link, process.platform === 'win32' ? 'junction' : 'dir');
  await expect(create([link])).rejects.toMatchObject({ code: 'git_failed', message: expect.stringContaining('stderr=path_too_long.') });
  await first.cleanup(); await second.cleanup();
});

it.skipIf(process.platform === 'win32')('rejects an app root accessible by group or other users', async () => {
  for (const mode of [0o755, 0o750, 0o705]) {
    const dir = path.join(fixture, `mode-${mode.toString(8)}`);
    fs.mkdirSync(dir, { mode });
    fs.chmodSync(dir, mode);
    await expect(create([dir])).rejects.toMatchObject({ code: 'git_failed', message: expect.stringContaining('stderr=path_too_long.') });
  }
});

it('cleans only the owned directory and refuses a replacement symlink', async () => {
  const owned = await create();
  const moved = `${owned.directory}-moved`;
  fs.renameSync(owned.directory, moved);
  fs.symlinkSync(moved, owned.directory, process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(path.join(moved, 'keep'), 'keep');
  await expect(owned.assertCurrent()).rejects.toThrow('Unsafe');
  await expect(owned.cleanup()).rejects.toThrow('Unsafe');
  expect(fs.readFileSync(path.join(moved, 'keep'), 'utf8')).toBe('keep');
});

it('sweeps stale exact names on restart, preserving fresh/active dirs, links, files and near matches', async () => {
  const active = await create(); old(active.directory);
  const stale = path.join(short, `q-${'a'.repeat(32)}`);
  const staleAfterInvalid = path.join(short, `q-${'f'.repeat(31)}9`);
  const fresh = path.join(short, `q-${'b'.repeat(32)}`);
  const names = ['quarantine-old', `q-${'a'.repeat(31)}`, `q-${'D'.repeat(32)}`, `q-${'g'.repeat(32)}`, `q-${'c'.repeat(32)}-backup`, `prefix-q-${'d'.repeat(32)}`];
  if (process.platform !== 'win32') names.push(`q-${'9'.repeat(32)}\n`);
  for (const directory of [stale, staleAfterInvalid, fresh, ...names.map((name) => path.join(short, name))]) fs.mkdirSync(directory, { mode: 0o700 });
  old(stale); old(staleAfterInvalid);
  for (const name of names) old(path.join(short, name));
  const outside = path.join(fixture, 'outside'); fs.mkdirSync(outside); old(outside);
  const link = path.join(short, `q-${'e'.repeat(32)}`);
  fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  const file = path.join(short, `q-${'f'.repeat(31)}0`); fs.writeFileSync(file, 'keep'); old(file);
  await sweepHandoffQuarantines({ roots: [path.join(fixture, 'missing-root'), short] });
  expect(fs.existsSync(stale)).toBe(false);
  expect(fs.existsSync(staleAfterInvalid)).toBe(false);
  for (const directory of [active.directory, fresh, link, outside, file, ...names.map((name) => path.join(short, name))]) expect(fs.existsSync(directory)).toBe(true);
  await active.cleanup();
  // Simulate a crashed process: a stale directory is discovered without an in-memory handle.
  old(fresh);
  await sweepHandoffQuarantines({ roots: [short] });
  expect(fs.existsSync(fresh)).toBe(false);
  // Default roots option runs cleanly without throwing (avoid real %LOCALAPPDATA% / PowerShell on win32).
  if (process.platform === 'win32') {
    vi.stubEnv('LOCALAPPDATA', path.join(os.homedir(), 'ch-nonexistent-quarantine-test'));
  }
  await expect(sweepHandoffQuarantines()).resolves.toBeUndefined();
});

it('cleans partial contents before Git has initialized', async () => {
  // The handle can be cleaned even if no Git repository was created.
  const owned = await create();
  fs.writeFileSync(path.join(owned.directory, 'partial'), 'unverified');
  await owned.cleanup();
  expect(fs.readdirSync(short)).toEqual([]);
});

it.skipIf(process.platform === 'win32')('tries the next root when the shortest private root is unwritable', async () => {
  fs.mkdirSync(short, { mode: 0o500 });
  const longer = path.join(fixture, 'longer-root');
  try {
    const owned = await create([short, longer]);
    expect(path.dirname(owned.directory)).toBe(longer);
    await owned.cleanup();
  } finally { fs.chmodSync(short, 0o700); }
});

it.skipIf(process.platform === 'win32')('skips deletion when an app-root ancestor is replaced by a symlink', async () => {
  const owned = await create();
  await owned.cleanup();
  const staleName = `q-${'8'.repeat(32)}`;
  const stale = path.join(short, staleName); fs.mkdirSync(stale, { mode: 0o700 }); old(stale);
  const outside = path.join(fixture, 'outside'); fs.mkdirSync(outside, { mode: 0o700 });
  const victim = path.join(outside, staleName); fs.mkdirSync(victim, { mode: 0o700 });
  fs.writeFileSync(path.join(victim, 'keep'), 'keep');
  const readdir = fs.promises.readdir;
  let swapped = false;
  vi.spyOn(fs.promises, 'readdir').mockImplementation(async (...args: Parameters<typeof readdir>) => {
    const result = await readdir(...args);
    if (args[0] === stale && !swapped) {
      swapped = true;
      fs.renameSync(short, `${short}-moved`);
      fs.symlinkSync(outside, short, 'dir');
    }
    return result;
  });
  await sweepHandoffQuarantines({ roots: [short] });
  expect(swapped).toBe(true);
  expect(fs.readFileSync(path.join(victim, 'keep'), 'utf8')).toBe('keep');
});

it.skipIf(process.platform !== 'win32')('rejects a junction anywhere in the external root ancestor chain', async () => {
  const parent = path.join(fixture, 'parent'); fs.mkdirSync(parent);
  const junction = path.join(fixture, 'junction'); fs.symlinkSync(parent, junction, 'junction');
  await expect(create([path.join(junction, 'q')])).rejects.toMatchObject({ code: 'git_failed', message: expect.stringContaining('stderr=path_too_long.') });
  expect(fs.readdirSync(parent)).toEqual([]);
});

it.skipIf(process.platform !== 'win32')('refuses allocation and sweeping under an unverified inherited Windows ACL', async () => {
  fs.mkdirSync(short);
  const stale = path.join(short, `q-${'7'.repeat(32)}`); fs.mkdirSync(stale); old(stale);
  await expect(create()).rejects.toMatchObject({ code: 'git_failed', message: expect.stringContaining('stderr=path_too_long.') });
  await sweepHandoffQuarantines({ roots: [short] });
  expect(fs.readdirSync(short)).toEqual([path.basename(stale)]);
}, 30_000); // real PowerShell ACL verification refuses the allocation, then a sweep, on Windows

// Injected verification: deterministic on every platform.
const failClosed = { code: 'git_failed', message: expect.stringContaining('stderr=path_too_long.') };
const options = (verify: (directory: string, created: boolean) => Promise<void>, inspect?: (directory: string) => Promise<boolean>) =>
  ({ roots: [short], windows: true, verify, inspect, retryDelay: 1 });
const deny = () => Object.assign(new Error('Unverified Windows quarantine root.'), { code: 1 });
const timeout = () => Object.assign(new Error('timeout'), { killed: true });

it('removes a root it just created when verification fails, so the next attempt initializes it again', async () => {
  const verify = vi.fn().mockRejectedValueOnce(deny()).mockResolvedValue(undefined);
  const owned = await createHandoffQuarantine(staging, options(verify));
  expect(verify.mock.calls.map((call) => call[1])).toEqual([true, true]);
  expect(path.dirname(owned.directory)).toBe(short);
  await owned.cleanup();
});

it('fails closed without Git and leaves nothing behind when every attempt on a fresh root fails verification', async () => {
  const verify = vi.fn().mockRejectedValue(deny());
  await expect(createHandoffQuarantine(staging, options(verify))).rejects.toMatchObject(failClosed);
  expect(verify).toHaveBeenCalledTimes(3);
  expect(fs.existsSync(short)).toBe(false);
});

it('retries an existing root that is still being initialized by a concurrent creator', async () => {
  fs.mkdirSync(short, { mode: 0o700 });
  const verify = vi.fn().mockRejectedValueOnce(deny()).mockResolvedValue(undefined);
  const owned = await createHandoffQuarantine(staging, options(verify));
  expect(verify.mock.calls.map((call) => call[1])).toEqual([false, false]);
  expect(path.dirname(owned.directory)).toBe(short);
  await owned.cleanup();
});

it('recovers an empty, owned, non-reparse root left unverifiable by an earlier timed-out create', async () => {
  fs.mkdirSync(short, { mode: 0o700 });
  const verify = vi.fn(async (directory: string, created: boolean) => { if (!created) throw deny(); });
  const inspect = vi.fn().mockResolvedValue(true);
  const owned = await createHandoffQuarantine(staging, options(verify, inspect));
  expect(inspect).toHaveBeenCalledTimes(1);
  expect(verify.mock.calls.map((call) => call[1])).toEqual([false, false, false, true]);
  expect(path.dirname(owned.directory)).toBe(short);
  await owned.cleanup();
});

it('never recovers a non-empty root, and leaves its contents untouched', async () => {
  fs.mkdirSync(short, { mode: 0o700 });
  fs.writeFileSync(path.join(short, 'keep'), 'keep');
  const verify = vi.fn(async (directory: string, created: boolean) => { if (!created) throw deny(); });
  const inspect = vi.fn().mockResolvedValue(true);
  await expect(createHandoffQuarantine(staging, options(verify, inspect))).rejects.toMatchObject(failClosed);
  expect(fs.readFileSync(path.join(short, 'keep'), 'utf8')).toBe('keep');
  expect(verify.mock.calls.every((call) => call[1] === false)).toBe(true);
});

it('never recovers a root another user owns', async () => {
  fs.mkdirSync(short, { mode: 0o700 });
  const verify = vi.fn(async (directory: string, created: boolean) => { if (!created) throw deny(); });
  const inspect = vi.fn().mockResolvedValue(false);
  await expect(createHandoffQuarantine(staging, options(verify, inspect))).rejects.toMatchObject(failClosed);
  expect(inspect).toHaveBeenCalledTimes(1);
  expect(fs.existsSync(short)).toBe(true);
  expect(verify.mock.calls.every((call) => call[1] === false)).toBe(true);
});

it('never recovers a reparse point, and never touches its target', async () => {
  const target = path.join(fixture, 'target'); fs.mkdirSync(target, { mode: 0o700 });
  fs.writeFileSync(path.join(target, 'keep'), 'keep');
  const link = path.join(fixture, 'link');
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  const verify = vi.fn().mockResolvedValue(undefined);
  const inspect = vi.fn().mockResolvedValue(true);
  await expect(createHandoffQuarantine(staging, { roots: [link], windows: true, verify, inspect, retryDelay: 1 })).rejects.toMatchObject(failClosed);
  expect(inspect).not.toHaveBeenCalled();
  expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  expect(fs.readFileSync(path.join(target, 'keep'), 'utf8')).toBe('keep');
});

it('attempts recovery only once, and fails closed if the re-created root still does not verify', async () => {
  fs.mkdirSync(short, { mode: 0o700 });
  const verify = vi.fn().mockRejectedValue(deny());
  const inspect = vi.fn().mockResolvedValue(true);
  await expect(createHandoffQuarantine(staging, options(verify, inspect))).rejects.toMatchObject(failClosed);
  expect(inspect).toHaveBeenCalledTimes(1);
  expect(verify.mock.calls.map((call) => call[1])).toEqual([false, false, false, true]);
  expect(fs.existsSync(short)).toBe(false);
});

it('fails closed when no inspection is available, never recovering on its own say-so', async () => {
  fs.mkdirSync(short, { mode: 0o700 });
  const verify = vi.fn(async (directory: string, created: boolean) => { if (!created) throw deny(); });
  await expect(createHandoffQuarantine(staging, options(verify))).rejects.toMatchObject(failClosed);
  expect(verify.mock.calls.every((call) => call[1] === false)).toBe(true);
  expect(fs.existsSync(short)).toBe(true);
});

it.each([['existing', true], ['fresh', false]] as const)('stops at the first timed-out verification of a %s root instead of retrying or recovering', async (_kind, existing) => {
  const capture = quarantineFailureCapture();
  const log = logging.appLog;
  vi.spyOn(logging, 'appLog').mockImplementation((namespace, level, message, options) => {
    capture.record(namespace, message, options?.meta);
    log(namespace, level, message, options);
  });
  if (existing) fs.mkdirSync(short, { mode: 0o700 });
  const verify = vi.fn().mockRejectedValue(timeout());
  const inspect = vi.fn().mockResolvedValue(true);
  await expect(createHandoffQuarantine(staging, options(verify, inspect))).rejects.toMatchObject(failClosed);
  expect(verify).toHaveBeenCalledTimes(1);
  expect(inspect).not.toHaveBeenCalled();
  expect(fs.existsSync(short)).toBe(existing);
  expect(capture.snapshot()).toEqual({ events: [
    { event: 'root_rejected', failure: 'verify:timeout', attempt: 1, created: !existing, elapsedMs: expect.any(Number) },
    { event: 'allocation_rejected', eligible: 1, canonical: 1, fitting: 1, admitted: false, elapsedMs: expect.any(Number) },
  ], dropped: 0 });
});

it.each(['ineligible', 'canonical', 'length'] as const)('reports the %s admission gate without disclosing candidate text', async (gate) => {
  const capture = quarantineFailureCapture();
  vi.spyOn(logging, 'appLog').mockImplementation((namespace, _level, message, options) => capture.record(namespace, message, options?.meta));
  const roots = gate === 'ineligible' ? [] : gate === 'canonical' ? [path.join(short, 'missing-parent', 'root')] : [path.join(fixture, 'x'.repeat(260))];
  await expect(createHandoffQuarantine(staging, { roots, windows: true })).rejects.toMatchObject(failClosed);
  const { events } = capture.snapshot();
  expect(events[events.length - 1]).toEqual({ event: 'allocation_rejected', eligible: gate === 'ineligible' ? 0 : 1, canonical: gate === 'length' ? 1 : 0, fitting: 0, admitted: false, elapsedMs: expect.any(Number) });
  if (gate === 'canonical') expect(events[0]).toMatchObject({ event: 'root_rejected', failure: 'canonical:other' });
  expect(JSON.stringify(events)).not.toContain(fixture);
});

it('removes its child and fails closed if the verified root is replaced while the child is created', async () => {
  const verify = vi.fn().mockResolvedValue(undefined);
  const mkdir = fs.promises.mkdir;
  let swapped = false;
  let mkdirCalls = 0;
  const rootIdentity = (directory = short) => {
    const numeric = fs.lstatSync(directory);
    const exact = fs.lstatSync(directory, { bigint: true });
    return {
      dev: numeric.dev, ino: numeric.ino, safeDev: Number.isSafeInteger(numeric.dev), safeIno: Number.isSafeInteger(numeric.ino),
      exactDev: exact.dev.toString(), exactIno: exact.ino.toString(),
    };
  };
  let before: ReturnType<typeof rootIdentity> | undefined;
  let after: ReturnType<typeof rootIdentity> | undefined;
  let moved: ReturnType<typeof rootIdentity> | undefined;
  let afterChild: ReturnType<typeof rootIdentity> | undefined;
  vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (...args: Parameters<typeof mkdir>) => {
    mkdirCalls++;
    if (!swapped && /^q-[a-f0-9]{32}$/.test(path.basename(args[0].toString()))) {
      // A racing recovery removes the verified root and re-creates an uninitialized one.
      before = rootIdentity();
      swapped = true;
      // Keep the original alive so the replacement cannot reuse its inode.
      fs.renameSync(short, `${short}-moved`); fs.mkdirSync(short, { mode: 0o700 });
      moved = rootIdentity(`${short}-moved`);
      after = rootIdentity();
    }
    const result = await mkdir(...args);
    if (swapped) afterChild = rootIdentity();
    return result;
  });
  const diagnostic = (outcome: string) => process.stdout.write(`QUARANTINE_ROOT_SWAP ${JSON.stringify({
    platform: process.platform, node: process.version, mkdirCalls, swapped, before, moved, after, afterChild,
    verifyCalls: verify.mock.calls.length, outcome,
  })}\n`);
  const allocation = createHandoffQuarantine(staging, options(verify)).then(
    (handle) => { diagnostic('resolved'); return handle; },
    (error) => { diagnostic('rejected'); throw error; },
  );
  await expect(allocation).rejects.toMatchObject(failClosed);
  expect(swapped).toBe(true);
  expect(before).toBeDefined();
  expect(after).toBeDefined();
  expect(moved).toEqual(before);
  expect(afterChild).toEqual(after);
  expect([after?.exactDev, after?.exactIno]).not.toEqual([before?.exactDev, before?.exactIno]);
  expect(fs.readdirSync(short)).toEqual([]);
});

/** Controlled identity precision case, not evidence of the original Windows run's IDs. */
function collidingRootIdentity(field: 'dev' | 'ino', replace: boolean): () => boolean {
  const first = 2n ** 60n;
  const second = first + 1n;
  expect(first).not.toBe(second);
  expect(Number(first)).toBe(Number(second));
  const lstat = fs.promises.lstat;
  const mkdir = fs.promises.mkdir;
  let childCreated = false;
  vi.spyOn(fs.promises, 'lstat').mockImplementation((async (file: fs.PathLike, options?: fs.StatOptions) => {
    const stat = await lstat(file, options);
    if (file.toString() === short) {
      const value = replace && childCreated ? second : first;
      Object.assign(stat, { [field]: options?.bigint ? value : Number(value) });
    }
    return stat;
  }) as typeof fs.promises.lstat);
  vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (...args: Parameters<typeof mkdir>) => {
    const result = await mkdir(...args);
    if (/^q-[a-f0-9]{32}$/.test(path.basename(args[0].toString()))) childCreated = true;
    return result;
  });
  return () => childCreated;
}

it.each(['dev', 'ino'] as const)('rejects a replaced root when distinct exact %s identities collide as numbers', async (field) => {
  const childCreated = collidingRootIdentity(field, true);
  await expect(createHandoffQuarantine(staging, options(vi.fn().mockResolvedValue(undefined)))).rejects.toMatchObject(failClosed);
  expect(childCreated()).toBe(true);
  expect(fs.readdirSync(short)).toEqual([]);
});

it.each(['dev', 'ino'] as const)('accepts and cleans an unchanged exact %s identity above the safe-number range', async (field) => {
  const childCreated = collidingRootIdentity(field, false);
  const owned = await createHandoffQuarantine(staging, options(vi.fn().mockResolvedValue(undefined)));
  expect(childCreated()).toBe(true);
  await owned.assertCurrent();
  await owned.cleanup();
  expect(fs.readdirSync(short)).toEqual([]);
});

it.each(['dev', 'ino'] as const)('refuses cleanup when an entry exact %s changes despite a numeric identity collision', async (field) => {
  const owned = await create();
  const entry = path.join(owned.directory, 'keep');
  fs.writeFileSync(entry, 'keep');
  const lstat = fs.promises.lstat;
  let observations = 0;
  vi.spyOn(fs.promises, 'lstat').mockImplementation((async (file: fs.PathLike, options?: fs.StatOptions) => {
    const stat = await lstat(file, options);
    if (file.toString() === entry) {
      const value = 2n ** 60n + (observations++ === 0 ? 0n : 1n);
      Object.assign(stat, { [field]: options?.bigint ? value : Number(value) });
    }
    return stat;
  }) as typeof fs.promises.lstat);
  await expect(owned.cleanup()).rejects.toThrow('Handoff quarantine entry changed.');
  expect(observations).toBeGreaterThanOrEqual(2);
  expect(fs.readFileSync(entry, 'utf8')).toBe('keep');
});

it.each([
  ['exact age limit', 0, false],
  ['older than the age limit', 1, true],
  ['future modification time', -HANDOFF_QUARANTINE_MAX_AGE - 1, false],
  ['fractional injected millisecond', 0.75, false],
] as const)('preserves sweep cutoff for %s', async (_case, offset, removed) => {
  // Time-policy test: isolate ACL verification, leaving directory/no-follow identity guards real.
  vi.spyOn(windowsQuarantine, 'verifyWindowsQuarantineRoot').mockResolvedValue(undefined);
  fs.mkdirSync(short, { mode: 0o700 });
  const entry = path.join(short, `q-${'1'.repeat(32)}`);
  fs.mkdirSync(entry, { mode: 0o700 });
  const modified = 1_000_000_000_000;
  fs.utimesSync(entry, modified / 1000, modified / 1000);
  await sweepHandoffQuarantines({ roots: [short], now: modified + HANDOFF_QUARANTINE_MAX_AGE + offset });
  expect(fs.existsSync(entry)).toBe(!removed);
});

it('recursively cleans nested subdirectories (including 0o755) while unlinking directory symlinks without following them', async () => {
  const owned = await createNoAcl();
  const sub = path.join(owned.directory, 'sub');
  const deep = path.join(sub, 'deep');
  fs.mkdirSync(deep, { recursive: true, mode: 0o755 });
  if (process.platform !== 'win32') {
    fs.chmodSync(sub, 0o755);
    fs.chmodSync(deep, 0o755);
  }
  fs.writeFileSync(path.join(deep, 'file.txt'), 'nested');

  const outside = path.join(fixture, 'outside-target');
  fs.mkdirSync(outside, { mode: 0o700 });
  fs.writeFileSync(path.join(outside, 'keep'), 'keep');
  fs.symlinkSync(outside, path.join(owned.directory, 'ext-link'), process.platform === 'win32' ? 'junction' : 'dir');

  await owned.cleanup();
  expect(fs.existsSync(owned.directory)).toBe(false);
  expect(fs.readFileSync(path.join(outside, 'keep'), 'utf8')).toBe('keep');
});

it.skipIf(process.platform === 'win32')('rejects assertCurrent and cleanup if quarantine permissions are broadened after creation', async () => {
  const owned = await create();
  fs.writeFileSync(path.join(owned.directory, 'keep'), 'keep');
  try {
    fs.chmodSync(owned.directory, 0o755);
    await expect(owned.assertCurrent()).rejects.toThrow('Unsafe handoff quarantine directory.');
    await expect(owned.cleanup()).rejects.toThrow('Unsafe handoff quarantine directory.');
    expect(fs.readFileSync(path.join(owned.directory, 'keep'), 'utf8')).toBe('keep');
  } finally {
    fs.chmodSync(owned.directory, 0o700);
  }
});

it('detects root ancestor symlink swaps via realpath in assertCurrent, prepareRoot, and cleanup', async () => {
  const parent = path.join(fixture, 'anc-parent');
  const movedParent = path.join(fixture, 'anc-parent-moved');
  const root = path.join(parent, 'short');
  fs.mkdirSync(parent, { mode: 0o700 });
  const restoreParent = () => {
    if (fs.existsSync(movedParent)) {
      if (fs.existsSync(parent) && fs.lstatSync(parent).isSymbolicLink()) unlinkDirLink(parent);
      if (!fs.existsSync(parent)) fs.renameSync(movedParent, parent);
    }
  };

  try {
    // 1. Ancestor swap after allocation caught by assertCurrent (same root dev/ino, changed realpath).
    const owned = await createNoAcl([root]);
    fs.writeFileSync(path.join(owned.directory, 'keep'), 'keep');
    fs.renameSync(parent, movedParent);
    fs.symlinkSync(movedParent, parent, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(owned.assertCurrent()).rejects.toThrow('Handoff quarantine root changed.');
    restoreParent();

    // 2. Ancestor swap mid-cleanup caught by removeTree's guard() -> assertRoot().
    const readdir = fs.promises.readdir;
    let swapped = false;
    const readdirSpy = vi.spyOn(fs.promises, 'readdir').mockImplementation(async (...args: Parameters<typeof readdir>) => {
      const res = await readdir(...args);
      if (args[0] === owned.directory && !swapped) {
        swapped = true;
        fs.renameSync(parent, movedParent);
        fs.symlinkSync(movedParent, parent, process.platform === 'win32' ? 'junction' : 'dir');
      }
      return res;
    });
    await expect(owned.cleanup()).rejects.toThrow('Handoff quarantine root changed.');
    readdirSpy.mockRestore();
    expect(swapped).toBe(true);
    restoreParent();
    expect(fs.readFileSync(path.join(owned.directory, 'keep'), 'utf8')).toBe('keep');

    // 3. Ancestor swap during verify() caught immediately by prepareRoot's post-verify assertRoot() before creating a child.
    const captureVerifySwap = quarantineFailureCapture();
    vi.spyOn(logging, 'appLog').mockImplementation((namespace, _level, message, opts) => captureVerifySwap.record(namespace, message, opts?.meta));
    const origMkdir = fs.promises.mkdir;
    let childMkdirAttempted = false;
    const mkdirSpy = vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (...args: Parameters<typeof origMkdir>) => {
      if (/^q-[a-f0-9]{32}$/.test(path.basename(args[0].toString()))) childMkdirAttempted = true;
      return origMkdir(...args);
    });
    const verify = vi.fn(async () => {
      if (!fs.existsSync(movedParent)) {
        fs.renameSync(parent, movedParent);
        fs.symlinkSync(movedParent, parent, process.platform === 'win32' ? 'junction' : 'dir');
      }
    });
    await expect(createHandoffQuarantine(staging, { roots: [root], windows: true, verify, inspect: async () => false, retryDelay: 1 })).rejects.toMatchObject(failClosed);
    mkdirSpy.mockRestore();
    expect(childMkdirAttempted).toBe(false);
    expect(captureVerifySwap.snapshot().events).toContainEqual(expect.objectContaining({ event: 'root_rejected', failure: 'verify:other' }));
  } finally {
    restoreParent();
  }
});

it.each([
  'before-sub-readdir-symlink',
  'before-sub-readdir-file',
  'before-entry-lstat',
  'before-file-recheck',
  'before-unlink',
  'before-rmdir',
] as const)('aborts removeTree when a nested directory is replaced at checkpoint %s', async (checkpoint) => {
  const owned = await createNoAcl();
  const sub = path.join(owned.directory, 'sub');
  const file = path.join(sub, 'item.txt');
  fs.mkdirSync(sub, { mode: 0o700 });
  fs.writeFileSync(file, 'original');
  const moved = path.join(fixture, `moved-${checkpoint}`);

  let swapped = false;
  const swapSub = (kind: 'symlink' | 'file' | 'dir' = 'dir') => {
    if (swapped) return;
    swapped = true;
    fs.renameSync(sub, moved);
    if (kind === 'symlink') {
      fs.symlinkSync(moved, sub, process.platform === 'win32' ? 'junction' : 'dir');
    } else if (kind === 'file') {
      fs.writeFileSync(sub, 'not-a-dir');
    } else {
      fs.mkdirSync(sub, { mode: 0o700 });
      fs.writeFileSync(path.join(sub, 'item.txt'), 'victim');
    }
  };

  const origLstat = fs.promises.lstat;
  const origReaddir = fs.promises.readdir;
  const origUnlink = fs.promises.unlink;
  let subEntryLstatCount = 0;
  let sawSubFirstLstat = false;
  let subReaddirCalled = false;
  let fileLstatCalledAfterSwap = false;

  vi.spyOn(fs.promises, 'lstat').mockImplementation((async (p: fs.PathLike, opts?: fs.StatOptions) => {
    if (checkpoint === 'before-entry-lstat' && swapped && p.toString() === file) {
      fileLstatCalledAfterSwap = true;
    }
    const res = await origLstat(p, opts);
    if ((checkpoint === 'before-sub-readdir-symlink' || checkpoint === 'before-sub-readdir-file') && p.toString() === sub && !sawSubFirstLstat) {
      sawSubFirstLstat = true;
      swapSub(checkpoint === 'before-sub-readdir-symlink' ? 'symlink' : 'file');
    } else if (checkpoint === 'before-file-recheck' && p.toString() === file) {
      subEntryLstatCount++;
      if (subEntryLstatCount === 1) swapSub('dir');
    } else if (checkpoint === 'before-unlink' && p.toString() === file) {
      subEntryLstatCount++;
      if (subEntryLstatCount === 2) swapSub('dir');
    }
    return res;
  }) as typeof fs.promises.lstat);

  vi.spyOn(fs.promises, 'readdir').mockImplementation(async (...args: Parameters<typeof origReaddir>) => {
    if (args[0].toString() === sub) subReaddirCalled = true;
    const res = await origReaddir(...args);
    if (checkpoint === 'before-entry-lstat' && args[0].toString() === sub) {
      swapSub('dir');
    }
    return res;
  });

  vi.spyOn(fs.promises, 'unlink').mockImplementation(async (...args: Parameters<typeof origUnlink>) => {
    const res = await origUnlink(...args);
    if (checkpoint === 'before-rmdir' && args[0].toString() === file) {
      swapSub('dir');
    }
    return res;
  });

  const expectedError = checkpoint.startsWith('before-sub-readdir')
    ? 'Unsafe handoff quarantine directory.'
    : 'Handoff quarantine directory changed.';
  await expect(owned.cleanup()).rejects.toThrow(expectedError);
  expect(swapped).toBe(true);
  if (checkpoint.startsWith('before-sub-readdir')) {
    expect(subReaddirCalled).toBe(false);
    expect(fs.readFileSync(path.join(moved, 'item.txt'), 'utf8')).toBe('original');
  } else {
    if (checkpoint === 'before-entry-lstat') expect(fileLstatCalledAfterSwap).toBe(false);
    expect(fs.readFileSync(path.join(sub, 'item.txt'), 'utf8')).toBe('victim');
  }
});

it('classifies failure causes (permission, busy, non-object) and logs mkdir, child, and recover stages', async () => {
  // Verify causes: non-object, null, EACCES, EPERM, EBUSY (fresh capture per case so null cannot mask behind prior logs)
  for (const [cause, expected] of [
    ['raw-string', 'verify:other'],
    [null, 'verify:other'],
    [Object.assign(new Error('denied'), { code: 'EACCES' }), 'verify:permission'],
    [Object.assign(new Error('perm'), { code: 'EPERM' }), 'verify:permission'],
    [Object.assign(new Error('busy'), { code: 'EBUSY' }), 'verify:busy'],
  ] as const) {
    const capture = quarantineFailureCapture();
    const logSpy = vi.spyOn(logging, 'appLog').mockImplementation((namespace, _level, message, opts) => capture.record(namespace, message, opts?.meta));
    const verify = vi.fn().mockRejectedValue(cause);
    await expect(createHandoffQuarantine(staging, options(verify, vi.fn().mockResolvedValue(false)))).rejects.toMatchObject(failClosed);
    logSpy.mockRestore();
    const { events } = capture.snapshot();
    expect(events.some((e) => e.event === 'root_rejected' && e.failure === expected)).toBe(true);
  }

  // mkdir failure (non-EEXIST) logs mkdir:permission
  const origMkdir = fs.promises.mkdir;
  const mkdirSpy = vi.spyOn(fs.promises, 'mkdir').mockImplementationOnce(async () => {
    throw Object.assign(new Error('denied'), { code: 'EACCES' });
  });
  const captureMkdir = quarantineFailureCapture();
  vi.spyOn(logging, 'appLog').mockImplementation((namespace, _level, message, opts) => captureMkdir.record(namespace, message, opts?.meta));
  await expect(createHandoffQuarantine(staging, options(vi.fn().mockResolvedValue(undefined)))).rejects.toMatchObject(failClosed);
  mkdirSpy.mockRestore();
  expect(captureMkdir.snapshot().events).toContainEqual(expect.objectContaining({ event: 'root_rejected', failure: 'mkdir:permission' }));

  // child mkdir failure logs child:permission
  const captureChild = quarantineFailureCapture();
  vi.spyOn(logging, 'appLog').mockImplementation((namespace, _level, message, opts) => captureChild.record(namespace, message, opts?.meta));
  const childMkdirSpy = vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (...args: Parameters<typeof origMkdir>) => {
    if (/^q-[a-f0-9]{32}$/.test(path.basename(args[0].toString()))) {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    }
    return origMkdir(...args);
  });
  await expect(createHandoffQuarantine(staging, options(vi.fn().mockResolvedValue(undefined)))).rejects.toMatchObject(failClosed);
  childMkdirSpy.mockRestore();
  expect(captureChild.snapshot().events).toContainEqual(expect.objectContaining({ event: 'root_rejected', failure: 'child:permission' }));

  // recovery failure unwraps RootFailure cause (recover:permission) and preserves raw inspect error (recover:busy)
  const captureRecover = quarantineFailureCapture();
  vi.spyOn(logging, 'appLog').mockImplementation((namespace, _level, message, opts) => captureRecover.record(namespace, message, opts?.meta));
  if (!fs.existsSync(short)) fs.mkdirSync(short, { mode: 0o700 });
  const verifyPermOnRecover = vi.fn(async (_dir: string, created: boolean) => {
    throw created ? Object.assign(new Error('denied'), { code: 'EACCES' }) : deny();
  });
  await expect(createHandoffQuarantine(staging, options(verifyPermOnRecover, vi.fn().mockResolvedValue(true)))).rejects.toMatchObject(failClosed);
  expect(captureRecover.snapshot().events).toContainEqual(expect.objectContaining({ event: 'root_rejected', failure: 'recover:permission', recovery: true }));

  const captureRecoverBusy = quarantineFailureCapture();
  vi.spyOn(logging, 'appLog').mockImplementation((namespace, _level, message, opts) => captureRecoverBusy.record(namespace, message, opts?.meta));
  if (!fs.existsSync(short)) fs.mkdirSync(short, { mode: 0o700 });
  const inspectBusy = vi.fn().mockRejectedValue(Object.assign(new Error('busy'), { code: 'EBUSY' }));
  await expect(createHandoffQuarantine(staging, options(vi.fn().mockRejectedValue(deny()), inspectBusy))).rejects.toMatchObject(failClosed);
  expect(captureRecoverBusy.snapshot().events).toContainEqual(expect.objectContaining({ event: 'root_rejected', failure: 'recover:busy', recovery: true }));
});

it('backs off 250ms then 500ms only on existing-root verify retries, and skips retry/recovery for fresh or identity failures', async () => {
  const delays: number[] = [];
  const origSetTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    delays.push(ms ?? 0);
    fn(...args);
    return origSetTimeout(() => {}, 0);
  }) as typeof setTimeout);

  // Existing root failing verify 3 times sleeps [250, 500] (default retryDelay = 250, attempt 1 & 2 only).
  fs.mkdirSync(short, { mode: 0o700 });
  const inspect = vi.fn().mockResolvedValue(false);
  await expect(createHandoffQuarantine(staging, { roots: [short], windows: true, verify: vi.fn().mockRejectedValue(deny()), inspect })).rejects.toMatchObject(failClosed);
  expect(delays).toEqual([250, 500]);
  expect(inspect).toHaveBeenCalledTimes(1);

  // Explicit retryDelay overrides the 250ms default.
  delays.length = 0;
  await expect(createHandoffQuarantine(staging, { roots: [short], windows: true, verify: vi.fn().mockRejectedValue(deny()), inspect, retryDelay: 17 })).rejects.toMatchObject(failClosed);
  expect(delays).toEqual([17, 34]);

  // Fresh root failing verify 3 times does NOT sleep, does NOT call inspect, and never enters recovery (lastCreated === true).
  const captureFresh = quarantineFailureCapture();
  const logFreshSpy = vi.spyOn(logging, 'appLog').mockImplementation((namespace, _level, message, opts) => captureFresh.record(namespace, message, opts?.meta));
  delays.length = 0;
  fs.rmdirSync(short);
  inspect.mockClear();
  await expect(createHandoffQuarantine(staging, { roots: [short], windows: true, verify: vi.fn().mockRejectedValue(deny()), inspect })).rejects.toMatchObject(failClosed);
  logFreshSpy.mockRestore();
  expect(delays).toEqual([]);
  expect(inspect).not.toHaveBeenCalled();
  expect(captureFresh.snapshot().events.some((e) => 'recovery' in e && e.recovery === true)).toBe(false);

  // Existing non-directory failing identity stops on attempt 1 with no sleep, no inspect, and no recovery attempt.
  const captureIdentity = quarantineFailureCapture();
  const logIdSpy = vi.spyOn(logging, 'appLog').mockImplementation((namespace, _level, message, opts) => captureIdentity.record(namespace, message, opts?.meta));
  fs.writeFileSync(short, 'not-a-dir');
  inspect.mockClear();
  const verify = vi.fn().mockResolvedValue(undefined);
  await expect(createHandoffQuarantine(staging, { roots: [short], windows: true, verify, inspect })).rejects.toMatchObject(failClosed);
  logIdSpy.mockRestore();
  expect(delays).toEqual([]);
  expect(verify).not.toHaveBeenCalled();
  expect(inspect).not.toHaveBeenCalled();
  expect(captureIdentity.snapshot().events.some((e) => 'recovery' in e && e.recovery === true)).toBe(false);
});

it('guards removeEmptyRoot, concurrent recovery recreation, late root tampering, and child rmdir failures', async () => {
  // 1. Fresh root replaced during verify: removeEmptyRoot refuses to delete the replacement.
  const verifySwapFresh = vi.fn(async () => {
    if (!fs.existsSync(`${short}-orig`)) {
      fs.renameSync(short, `${short}-orig`);
      fs.mkdirSync(short, { mode: 0o700 });
    }
    throw deny();
  });
  await expect(createHandoffQuarantine(staging, options(verifySwapFresh, vi.fn().mockResolvedValue(false)))).rejects.toMatchObject(failClosed);
  expect(fs.existsSync(short)).toBe(true);
  fs.rmdirSync(short);
  fs.rmdirSync(`${short}-orig`);

  // 2. POSIX: fresh root broadened to 0o755 during failed verify is still removed (requirePrivate=false in removeEmptyRoot).
  if (process.platform !== 'win32') {
    const verifyBroaden = vi.fn(async () => {
      fs.chmodSync(short, 0o755);
      throw deny();
    });
    await expect(createHandoffQuarantine(staging, options(verifyBroaden))).rejects.toMatchObject(failClosed);
    expect(fs.existsSync(short)).toBe(false);
  }

  // 3. removeEmptyRoot swallows rmdir errors during fresh cleanup (still completes all 3 attempts) and fails recovery without calling createRoot/mkdir.
  const origRmdir = fs.promises.rmdir;
  const origMkdir = fs.promises.mkdir;
  const verifyAll3 = vi.fn().mockRejectedValue(deny());
  const rmdirBusySpy = vi.spyOn(fs.promises, 'rmdir').mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }));
  await expect(createHandoffQuarantine(staging, options(verifyAll3, vi.fn().mockResolvedValue(false)))).rejects.toMatchObject(failClosed);
  rmdirBusySpy.mockRestore();
  expect(verifyAll3).toHaveBeenCalledTimes(3);
  expect(fs.existsSync(short)).toBe(true);

  const verifyFailOnly = vi.fn().mockRejectedValue(deny());
  let mkdirAfterRecoverRmdir = false;
  let recoverRmdirFired = false;
  const rmdirBusyRecover = vi.spyOn(fs.promises, 'rmdir').mockImplementationOnce(async () => {
    recoverRmdirFired = true;
    throw Object.assign(new Error('busy'), { code: 'EBUSY' });
  });
  const mkdirAfterRecoverSpy = vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (...args: Parameters<typeof origMkdir>) => {
    if (recoverRmdirFired) mkdirAfterRecoverRmdir = true;
    return origMkdir(...args);
  });
  await expect(createHandoffQuarantine(staging, options(verifyFailOnly, vi.fn().mockResolvedValue(true)))).rejects.toMatchObject(failClosed);
  rmdirBusyRecover.mockRestore();
  mkdirAfterRecoverSpy.mockRestore();
  expect(recoverRmdirFired).toBe(true);
  expect(mkdirAfterRecoverRmdir).toBe(false);
  expect(verifyFailOnly.mock.calls.every((c) => c[1] === false)).toBe(true);

  // 4. Recovery refuses if root is concurrently recreated right after removeEmptyRoot.
  let recreated = false;
  const rmdirRace = vi.spyOn(fs.promises, 'rmdir').mockImplementation(async (...args: Parameters<typeof origRmdir>) => {
    const res = await origRmdir(...args);
    if (!recreated && args[0].toString() === short) {
      recreated = true;
      fs.mkdirSync(short, { mode: 0o700 });
    }
    return res;
  });
  const verifyConcurrent = vi.fn().mockRejectedValue(deny());
  await expect(createHandoffQuarantine(staging, options(verifyConcurrent, vi.fn().mockResolvedValue(true)))).rejects.toMatchObject(failClosed);
  rmdirRace.mockRestore();
  expect(recreated).toBe(true);
  expect(verifyConcurrent.mock.calls.every((c) => c[1] === false)).toBe(true);

  // 5. Recovery refuses (without calling inspect) if root becomes a file, symlink, or non-private dir (POSIX) after attempt 3.
  const tamperModes = process.platform === 'win32'
    ? (['file', 'symlink'] as const)
    : (['file', 'symlink', 'chmod'] as const);
  for (const mode of tamperModes) {
    if (fs.existsSync(short)) fs.rmSync(short, { recursive: true, force: true });
    fs.mkdirSync(short, { mode: 0o700 });
    let calls = 0;
    const inspect = vi.fn().mockResolvedValue(true);
    const verifyTamper = vi.fn(async () => {
      calls++;
      if (calls === 3) {
        if (mode === 'chmod') {
          fs.chmodSync(short, 0o755);
        } else {
          fs.rmdirSync(short);
          if (mode === 'file') fs.writeFileSync(short, 'keep');
          else {
            const target = path.join(fixture, `t-${mode}`);
            fs.mkdirSync(target, { mode: 0o700 });
            fs.symlinkSync(target, short, process.platform === 'win32' ? 'junction' : 'dir');
          }
        }
      }
      throw deny();
    });
    await expect(createHandoffQuarantine(staging, options(verifyTamper, inspect))).rejects.toMatchObject(failClosed);
    expect(inspect).not.toHaveBeenCalled();
    fs.rmSync(short, { recursive: true, force: true });
  }

  // 6. Child cleanup rmdir failure after root swap is swallowed so the original assertRoot error (child:other, not child:busy) is preserved.
  const captureChildRmdir = quarantineFailureCapture();
  const logChildSpy = vi.spyOn(logging, 'appLog').mockImplementation((namespace, _level, message, opts) => captureChildRmdir.record(namespace, message, opts?.meta));
  let swappedForChild = false;
  const mkdirSpy = vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (...args: Parameters<typeof origMkdir>) => {
    const res = await origMkdir(...args);
    if (!swappedForChild && /^q-[a-f0-9]{32}$/.test(path.basename(args[0].toString()))) {
      swappedForChild = true;
      fs.renameSync(short, `${short}-child-swap`);
      fs.mkdirSync(short, { mode: 0o700 });
    }
    return res;
  });
  const rmdirFailChild = vi.spyOn(fs.promises, 'rmdir').mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }));
  await expect(createHandoffQuarantine(staging, options(vi.fn().mockResolvedValue(undefined)))).rejects.toMatchObject(failClosed);
  mkdirSpy.mockRestore();
  rmdirFailChild.mockRestore();
  logChildSpy.mockRestore();
  expect(swappedForChild).toBe(true);
  expect(captureChildRmdir.snapshot().events).toContainEqual(expect.objectContaining({ event: 'root_rejected', failure: 'child:other' }));
});

it('enforces exact candidate root length boundary, default roots fallback, and releases active tracking in cleanup finally', async () => {
  // Exact candidate root length boundary: path.join(cand, 'q-' + '0'.repeat(32), 'repo').length + 2 === 260 fits; +1 does not.
  // path.join(cand, q34, 'repo').length = cand.length + 1 + 34 + 1 + 4 = cand.length + 40; + 2 <= 260 => cand.length <= 218.
  const needExact = 218 - fixture.length - 1;
  if (needExact > 2 && needExact < 200) {
    const exactCand = path.join(fixture, 'a'.repeat(needExact));
    const overCand = path.join(fixture, 'b'.repeat(needExact + 1));
    expect(handoffQuarantineFits(path.join(exactCand, `q-${'0'.repeat(32)}`), true)).toBe(true);
    expect(handoffQuarantineFits(path.join(overCand, `q-${'0'.repeat(32)}`), true)).toBe(false);

    await expect(createHandoffQuarantine(staging, { roots: [overCand], windows: true, verify: noVerify })).rejects.toMatchObject(failClosed);
    const ownedExact = await createNoAcl([exactCand]);
    expect(path.dirname(ownedExact.directory)).toBe(exactCand);
    await ownedExact.cleanup();
  }

  // active.delete(directory) runs even when cleanup throws so subsequent sweeps reclaim the stale dir.
  const owned = await createNoAcl();
  old(owned.directory);
  const rmdirFail = vi.spyOn(fs.promises, 'rmdir').mockRejectedValueOnce(new Error('transient rmdir failure'));
  await expect(owned.cleanup()).rejects.toThrow('transient rmdir failure');
  rmdirFail.mockRestore();
  expect(fs.existsSync(owned.directory)).toBe(true);
  await sweepHandoffQuarantines({ roots: [short] });
  expect(fs.existsSync(owned.directory)).toBe(false);

  // Default roots fallback allocates under handoffQuarantineRoots()[0] when options.roots is omitted (POSIX).
  if (process.platform !== 'win32') {
    const defaultRoot = handoffQuarantineRoots()[0];
    const existedBefore = fs.existsSync(defaultRoot);
    const ownedDefault = await createHandoffQuarantine(staging, { windows: true });
    try {
      expect(path.dirname(ownedDefault.directory)).toBe(await fs.promises.realpath(defaultRoot));
    } finally {
      await ownedDefault.cleanup();
      if (!existedBefore && fs.existsSync(defaultRoot) && fs.readdirSync(defaultRoot).length === 0) {
        fs.rmdirSync(defaultRoot);
      }
    }
  }
});
