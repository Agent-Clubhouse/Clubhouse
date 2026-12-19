import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { removeTestTempDir } from '../../../test/temp-dir';

const fx = vi.hoisted(() => ({ home: '', linkUnsupported: false }));

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  const link: typeof actual.link = async (existing, target) => {
    if (fx.linkUnsupported) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    return actual.link(existing, target);
  };
  return { ...actual, link, default: { ...actual, link } };
});

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: () => fx.home,
  },
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('../telemetry/annex-telemetry', () => ({ recordIdentityRegenerated: vi.fn() }));

import { isValidLocalMachineId } from '../../shared/group-project-identity';
import { _setRenameSleepForTesting } from './atomic-rename-retry';
import { getLocalMachineId, _resetLocalMachineIdForTesting } from './local-machine-id';
import * as annexIdentity from './annex-identity';

const prevEnv = {
  ephemeral: process.env.CLUBHOUSE_ANNEX_EPHEMERAL,
  loopback: process.env.CLUBHOUSE_ANNEX_LOOPBACK_ONLY,
  userData: process.env.CLUBHOUSE_USER_DATA_DIR,
};

describe('local-machine-id', () => {
  beforeEach(async () => {
    delete process.env.CLUBHOUSE_ANNEX_EPHEMERAL;
    delete process.env.CLUBHOUSE_ANNEX_LOOPBACK_ONLY;
    delete process.env.CLUBHOUSE_USER_DATA_DIR;
    fx.home = await fsp.mkdtemp(path.join(os.tmpdir(), 'local-machine-id-'));
    _resetLocalMachineIdForTesting();
    annexIdentity.resetForTests();
  });

  afterEach(async () => {
    if (prevEnv.ephemeral === undefined) delete process.env.CLUBHOUSE_ANNEX_EPHEMERAL;
    else process.env.CLUBHOUSE_ANNEX_EPHEMERAL = prevEnv.ephemeral;
    if (prevEnv.loopback === undefined) delete process.env.CLUBHOUSE_ANNEX_LOOPBACK_ONLY;
    else process.env.CLUBHOUSE_ANNEX_LOOPBACK_ONLY = prevEnv.loopback;
    if (prevEnv.userData === undefined) delete process.env.CLUBHOUSE_USER_DATA_DIR;
    else process.env.CLUBHOUSE_USER_DATA_DIR = prevEnv.userData;
    _resetLocalMachineIdForTesting();
    annexIdentity.resetForTests();
    if (fx.home) {
      await removeTestTempDir(fx.home);
      fx.home = '';
    }
  });

  it('creates a 128-bit hex id once atomically and keeps it across restarts and concurrent calls', async () => {
    const [first, second] = await Promise.all([getLocalMachineId(), getLocalMachineId()]);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(isValidLocalMachineId(first.machineId)).toBe(true);
    expect(second.machineId).toBe(first.machineId);

    const filePath = path.join(fx.home, 'local-machine-id.json');
    const persisted = JSON.parse(await fsp.readFile(filePath, 'utf-8')) as { version: number; machineId: string };
    expect(persisted.version).toBe(1);
    expect(persisted.machineId).toBe(first.machineId);

    _resetLocalMachineIdForTesting();
    const afterRestart = await getLocalMachineId();
    expect(afterRestart).toEqual({ ok: true, machineId: first.machineId });
  });

  it('never regenerates when Annex identity is deleted or reset', async () => {
    const first = await getLocalMachineId();
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const annexBefore = annexIdentity.getOrCreateIdentity();
    annexIdentity.deleteIdentity();
    const annexAfter = annexIdentity.getOrCreateIdentity();
    expect(annexAfter.fingerprint).not.toBe(annexBefore.fingerprint);

    _resetLocalMachineIdForTesting();
    const afterReset = await getLocalMachineId();
    expect(afterReset).toEqual({ ok: true, machineId: first.machineId });
  });

  it('fails closed without overwriting when local-machine-id.json is corrupt or invalid', async () => {
    const filePath = path.join(fx.home, 'local-machine-id.json');
    await fsp.writeFile(filePath, '{corrupt json', 'utf-8');

    const result = await getLocalMachineId();
    expect(result.ok).toBe(false);
    if (result.ok === false) expect(result.code).toBe('unreadable_machine_id');
    expect(await fsp.readFile(filePath, 'utf-8')).toBe('{corrupt json');

    await fsp.writeFile(filePath, JSON.stringify({ version: 1, machineId: 'not-hex' }), 'utf-8');
    const invalid = await getLocalMachineId();
    expect(invalid.ok).toBe(false);
    if (invalid.ok === false) expect(invalid.code).toBe('unreadable_machine_id');
  });

  it('fails closed in an ephemeral session without writing to disk', async () => {
    process.env.CLUBHOUSE_ANNEX_EPHEMERAL = '1';
    process.env.CLUBHOUSE_ANNEX_LOOPBACK_ONLY = '1';
    process.env.CLUBHOUSE_USER_DATA_DIR = fx.home;
    const result = await getLocalMachineId();
    expect(result.ok).toBe(false);
    if (result.ok === false) expect(result.code).toBe('ephemeral_machine_id');
    await expect(fsp.access(path.join(fx.home, 'local-machine-id.json'))).rejects.toThrow();
  });
});

describe('local-machine-id rename lock retry (#5360)', () => {
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let restoreSleep: () => void;
  let home = '';
  const lockError = (code: string) => Object.assign(new Error(code), { code });
  const tmpFiles = async () => (await fsp.readdir(home)).filter((f) => f.includes('.tmp.'));
  beforeEach(async () => {
    delete process.env.CLUBHOUSE_ANNEX_EPHEMERAL;
    home = await fsp.mkdtemp(path.join(os.tmpdir(), 'local-machine-id-retry-'));
    fx.home = home;
    _resetLocalMachineIdForTesting();
    restoreSleep = _setRenameSleepForTesting(async () => undefined);
    Object.defineProperty(process, 'platform', { ...realPlatform, value: 'win32' });
    // Hard links unsupported -> creation falls back to rename.
    fx.linkUnsupported = true;
  });
  afterEach(async () => {
    Object.defineProperty(process, 'platform', realPlatform);
    restoreSleep();
    fx.linkUnsupported = false;
    vi.restoreAllMocks();
    _resetLocalMachineIdForTesting();
    await removeTestTempDir(home);
    fx.home = '';
  });

  it.each(['EPERM', 'EBUSY', 'EACCES'])('persists the id after a transient %s on rename', async (code) => {
    const real = fs.promises.rename.bind(fs.promises);
    let calls = 0;
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (a, b) => { if (++calls <= 2) throw lockError(code); return real(a, b); });
    const result = await getLocalMachineId();
    expect(result.ok).toBe(true);
    expect(calls).toBe(3);
    const persisted = JSON.parse(await fsp.readFile(path.join(home, 'local-machine-id.json'), 'utf8')) as { machineId: string };
    if (result.ok) expect(persisted.machineId).toBe(result.machineId);
    expect(await tmpFiles()).toEqual([]);
  });

  it('fails closed and removes the temp file when a lock persists', async () => {
    const spy = vi.spyOn(fs.promises, 'rename').mockRejectedValue(lockError('EBUSY'));
    const result = await getLocalMachineId();
    expect(result).toMatchObject({ ok: false, code: 'unreadable_machine_id' });
    expect(spy).toHaveBeenCalledTimes(7);
    expect(await tmpFiles()).toEqual([]);
  });

  it.each(['ENOENT', 'ENOSPC'])('does not retry %s', async (code) => {
    const spy = vi.spyOn(fs.promises, 'rename').mockRejectedValue(lockError(code));
    const result = await getLocalMachineId();
    expect(result.ok).toBe(false);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await tmpFiles()).toEqual([]);
  });
});
