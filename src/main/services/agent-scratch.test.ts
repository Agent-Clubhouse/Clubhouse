import * as fs from 'node:fs';
import * as os from 'node:os';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { getBaseDirPath } from './base-dir';
import {
  agentScratchDir, existingScratchDirectory, existingScratchRoot, sameScratchDirectory,
  scratchInstructions, scratchRoot, setAgentScratchEnv,
} from './agent-scratch';

vi.mock('./base-dir', () => ({ getBaseDirPath: vi.fn() }));
vi.mock('fs/promises', async original => ({ ...await original<typeof fsp>() }));
vi.mock('path', async original => ({ ...await original<typeof path>() }));

const agentId = 'Worker_9-a';
let temp: string, base: string, root: string, dir: string;
beforeEach(() => {
  temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-')));
  base = path.join(temp, 'base');
  root = path.join(base, 'scratch');
  dir = path.join(root, agentId);
  vi.mocked(getBaseDirPath).mockReturnValue(base);
});
afterEach(() => removeTestTempDirSync(temp));

describe('scratch paths and launch environment', () => {
  it('names a single child of the configured scratch root without creating it', () => {
    expect(scratchRoot()).toBe(root);
    expect(agentScratchDir(agentId)).toBe(dir);
    expect(fs.existsSync(base)).toBe(false);
    vi.spyOn(path, 'relative').mockReturnValueOnce('different');
    expect(agentScratchDir(agentId)).toBeNull();
  });

  it('rejects non-string IDs, separators, dot components and whitespace', () => {
    for (const invalid of ['', '.', '..', 'a.b', 'a/b', 'a\\b', 'a b', ' a', 'a ', 123, null]) {
      expect(agentScratchDir(invalid as string), JSON.stringify(invalid)).toBeNull();
    }
  });

  it.each([agentId, '../other'])('clears inherited variants before applying the path for %s', id => {
    const env = {
      clubhouse_scratch_dir: 'old', Clubhouse_Scratch_Dir: 'old', CLUBHOUSE_SCRATCH_DIR: 'old',
      CLUBHOUSE_SCRATCH_DIR_BACKUP: 'keep',
    };
    setAgentScratchEnv(env, id);
    expect(env).toStrictEqual(id === agentId
      ? { CLUBHOUSE_SCRATCH_DIR_BACKUP: 'keep', CLUBHOUSE_SCRATCH_DIR: dir }
      : { CLUBHOUSE_SCRATCH_DIR_BACKUP: 'keep' });
  });

  it('includes the scratch path in instructions only for a valid ID', () => {
    expect(scratchInstructions('..')).toBeUndefined();
    expect(scratchInstructions(agentId)).toBe(
      `Use your own $CLUBHOUSE_SCRATCH_DIR (${dir}) even in another agent's workspace. ` +
      'Create it as needed for temporary build caches, DerivedData, build logs, screenshots and raw traces. ' +
      'Scratch is deleted on disposal. Keep durable outputs in repos, PRs or published artifacts.',
    );
  });
});

describe('existingScratchRoot', () => {
  it('rejects a relative base before probing the filesystem', async () => {
    vi.mocked(getBaseDirPath).mockReturnValue(path.relative(temp, base));
    const probe = vi.spyOn(fsp, 'lstat').mockRejectedValue(new Error('unexpected probe'));
    await expect(existingScratchRoot()).resolves.toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
  });

  it('requires both directories to exist', async () => {
    await expect(existingScratchRoot()).resolves.toBeUndefined();
    fs.mkdirSync(base);
    await expect(existingScratchRoot()).resolves.toBeUndefined();
    fs.mkdirSync(root);
    await expect(existingScratchRoot()).resolves.toBe(root);
  });

  it.each(['base', 'scratch'])('rejects a file at %s', async component => {
    if (component === 'scratch') fs.mkdirSync(base);
    fs.writeFileSync(component === 'base' ? base : root, '');
    await expect(existingScratchRoot()).resolves.toBeUndefined();
  });

  it.each(['base', 'scratch'])('stops at a %s junction even with a real agent directory behind it', async component => {
    const target = path.join(temp, 'target');
    const targetRoot = component === 'base' ? path.join(target, 'scratch') : target;
    fs.mkdirSync(path.join(targetRoot, agentId), { recursive: true });
    if (component === 'scratch') fs.mkdirSync(base);
    fs.symlinkSync(target, component === 'base' ? base : root, 'junction');
    const probe = vi.spyOn(fsp, 'lstat');
    await expect(existingScratchRoot()).resolves.toBeUndefined();
    await expect(existingScratchDirectory(agentId)).resolves.toBeUndefined();
    expect(probe.mock.calls.map(([file]) => file)).not.toContain(component === 'base' ? root : dir);
  });
});

describe('scratch directory identity', () => {
  it.each(['root', 'agent'])('propagates access errors at the %s directory', async component => {
    fs.mkdirSync(dir, { recursive: true });
    const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
    vi.spyOn(fsp, 'lstat').mockImplementation(async (file, options) => {
      if (file === (component === 'root' ? root : dir)) throw denied;
      return fs.promises.lstat(file, options);
    });
    await expect(existingScratchDirectory(agentId)).rejects.toBe(denied);
  });

  it('requires a valid ID, an existing root and a real agent directory', async () => {
    await expect(existingScratchDirectory(agentId)).resolves.toBeUndefined();
    fs.mkdirSync(root, { recursive: true });
    await expect(existingScratchDirectory('..')).resolves.toBeUndefined();
    await expect(existingScratchDirectory(agentId)).resolves.toBeUndefined();
    fs.writeFileSync(dir, '');
    await expect(existingScratchDirectory(agentId)).resolves.toBeUndefined();
  });

  it('refuses an agent junction', async () => {
    fs.mkdirSync(root, { recursive: true });
    const other = path.join(root, 'other');
    fs.mkdirSync(other);
    fs.symlinkSync(other, dir, 'junction');
    await expect(existingScratchDirectory(agentId)).resolves.toBeUndefined();
  });

  it('cannot pin a directory with an unavailable inode', async () => {
    fs.mkdirSync(dir, { recursive: true });
    const stat = fs.lstatSync(dir, { bigint: true });
    stat.ino = 0n;
    vi.spyOn(fsp, 'lstat').mockImplementation(async (file, options) =>
      file === dir ? stat : fs.promises.lstat(file, options));
    await expect(existingScratchDirectory(agentId)).resolves.toBeUndefined();
  });

  it('matches the full path, device and inode and rejects deletion or replacement', async () => {
    fs.mkdirSync(dir, { recursive: true });
    const { dev, ino } = fs.lstatSync(dir, { bigint: true });
    const pin = { agentId, dir, dev, ino };
    await expect(existingScratchDirectory(agentId)).resolves.toStrictEqual(pin);
    await expect(sameScratchDirectory(pin)).resolves.toBe(true);
    for (const patch of [{ dir: root }, { dev: dev + 1n }, { ino: ino + 1n }]) {
      await expect(sameScratchDirectory({ ...pin, ...patch })).resolves.toBe(false);
    }
    // Keep the old inode allocated so the filesystem can't recycle it for the replacement.
    fs.renameSync(dir, path.join(root, 'previous'));
    fs.mkdirSync(dir);
    await expect(sameScratchDirectory(pin)).resolves.toBe(false);
    fs.rmdirSync(dir);
    await expect(sameScratchDirectory(pin)).resolves.toBe(false);
  });
});
