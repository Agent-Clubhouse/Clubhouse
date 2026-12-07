/**
 * #5017: the portable (non-native) staged-save fallback reads 64-bit file IDs exactly.
 * Every staging object gets a mocked file ID in [2^60, 2^60 + 128) and one fixed birth time,
 * so all of them share one Number identity, the way nearby NTFS IDs above 2^53 do.
 */
import * as syncFs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { createHash, randomUUID } from 'crypto';
import type { BigIntStats } from 'fs';
import { StagedFileSaves } from './annex-staged-file-saves';
import { fileVersion } from './annex-file-identity';
import { exactStats } from './exact-stats';
import type { RemoteFileRequest, RemoteSaveDisposition } from '../../shared/annex-files';

const ids = vi.hoisted(() => {
  const base = 2n ** 60n;
  const state = { next: 0n, byIno: new Map<bigint, bigint>() };
  const override = (s: BigIntStats, name?: unknown): BigIntStats => {
    let fake = state.byIno.get(s.ino);
    if (fake === undefined && typeof name === 'string' && name.includes('.clubhouse-save-')) {
      fake = base + state.next++;
      state.byIno.set(s.ino, fake);
    }
    if (fake === undefined) return s;
    return Object.assign(Object.create(Object.getPrototypeOf(s)), s, { ino: fake, birthtimeNs: 1_765_000_000_123_456_789n });
  };
  const isBig = (options: unknown) => !!(options && typeof options === 'object' && (options as { bigint?: boolean }).bigint);
  return { state, override, isBig };
});
vi.mock('fs/promises', async original => {
  const actual = await original<typeof import('fs/promises')>();
  const wrap = (stat: typeof actual.lstat) => async (name: string, options?: unknown) => {
    const s = await stat(name, options as never);
    return ids.isBig(options) ? ids.override(s as unknown as BigIntStats, name) : s;
  };
  return {
    ...actual,
    lstat: wrap(actual.lstat), stat: wrap(actual.stat),
    open: async (name: string, ...rest: unknown[]) => {
      const handle = await (actual.open as (...args: unknown[]) => Promise<import('fs/promises').FileHandle>)(name, ...rest);
      return new Proxy(handle, { get(target, key) {
        if (key === 'stat') return async (options?: unknown) => {
          const s = await target.stat(options as never);
          return ids.isBig(options) ? ids.override(s as unknown as BigIntStats, name) : s;
        };
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    },
  };
});
vi.mock('fs', async original => {
  const actual = await original<typeof import('fs')>();
  return {
    ...actual,
    lstatSync: (name: string, options?: unknown) => {
      const s = actual.lstatSync(name, options as never);
      return ids.isBig(options) ? ids.override(s as unknown as BigIntStats, name) : s;
    },
    fstatSync: (fd: number, options?: unknown) => {
      const s = actual.fstatSync(fd, options as never);
      return ids.isBig(options) ? ids.override(s as unknown as BigIntStats) : s;
    },
  };
});

let root: string; let target: string; let saves: StagedFileSaves;
const current = async () => {};
const inspect = async () => {};
const owner = 'original-pairing-and-target';
const digest = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const data = Buffer.from('identity fixture\n'.repeat(1000));
const call = async (request: RemoteFileRequest, on = saves) => await on.operation(target, request, owner, current) as RemoteSaveDisposition;
const restart = () => new StagedFileSaves({ journalRoot: () => path.join(root, 'journal'), inspect });
const journal = (id: string) => path.join(root, 'journal', `${id}.json`);
const stageDirectory = (id: string) => path.join(root, `.clubhouse-save-${id}`);
const legacy = async (name: string) => { const s = exactStats(await fs.lstat(name, { bigint: true })); return `${s.dev}:${s.ino}:${s.birthtimeMs}`; };
async function begin(id = randomUUID()) {
  const version = fileVersion(await fs.stat(target)); const readToken = randomUUID();
  saves.rememberRead(owner, target, version, readToken);
  await call({ op: 'saveBegin', session: id, total: data.length, digest: digest(data), version, readToken });
  return id;
}
/** Moves the stage into a new, Number-colliding directory. */
async function replaceStageDirectory(id: string) {
  const held = path.join(root, `held-${id}`);
  await fs.rename(stageDirectory(id), held);
  await fs.mkdir(stageDirectory(id), { mode: 0o700 });
  await fs.rename(path.join(held, 'content'), path.join(stageDirectory(id), 'content'));
}
/** Replaces the stage file with a new, Number-colliding file. */
async function replaceStage(id: string) {
  const stage = path.join(stageDirectory(id), 'content');
  await fs.rename(stage, path.join(root, `held-content-${id}`));
  await fs.writeFile(stage, '', { mode: 0o600 });
}
/** Rewrites a journal as an older build would have written it, from the same objects. */
async function writeLegacyJournal(id: string) {
  const record = JSON.parse(await fs.readFile(journal(id), 'utf8'));
  Object.assign(record, { parentIdentity: await legacy(root), directoryIdentity: await legacy(stageDirectory(id)), stageIdentity: await legacy(path.join(stageDirectory(id), 'content')) });
  await fs.writeFile(journal(id), JSON.stringify(record));
  return record;
}

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'staged-identity-'))); target = path.join(root, 'file.txt');
  ids.state.next = 0n; ids.state.byIno.clear();
  await fs.writeFile(target, 'original\n', { mode: 0o640 });
  saves = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal'), inspect });
});
afterEach(async () => { ids.state.byIno.clear(); await fs.rm(root, { recursive: true, force: true }); });

// The portable fallback is not used on Windows (WindowsStagedFileIO owns identity there),
// and its POSIX ownership checks cannot pass on a Windows runner.
describe.skipIf(process.platform === 'win32')('staged-save fallback identities with 64-bit file IDs (#5017)', () => {
  it('journals exact, marked identities and still completes a save', async () => {
    const id = await begin();
    const record = JSON.parse(await fs.readFile(journal(id), 'utf8'));
    expect(record.directoryIdentity).toMatch(/^bigint:\d+:\d+:\d+$/);
    expect(record.stageIdentity).toMatch(/^bigint:\d+:\d+:\d+$/);
    expect(record.parentIdentity).toMatch(/^bigint:\d+:\d+:\d+$/);
    await call({ op: 'saveChunk', session: id, offset: 0, data: data.toString('base64') });
    expect((await call({ op: 'saveCommit', session: id })).state).toBe('committed');
    expect(await fs.readFile(target)).toEqual(data);
  });
  it('tells a colliding replacement stage directory apart', async () => {
    const id = await begin();
    const before = await legacy(stageDirectory(id));
    await replaceStageDirectory(id);
    expect(await legacy(stageDirectory(id))).toBe(before);
    await expect(call({ op: 'saveAbort', session: id })).rejects.toThrow('staging_recovery_needed');
    await expect(call({ op: 'saveStatus', session: id }, restart())).rejects.toThrow('staging_recovery_needed');
    expect((await fs.readdir(stageDirectory(id)))).toEqual(['content']);
  });
  it('tells a colliding replacement stage file apart', async () => {
    const id = await begin();
    const before = await legacy(path.join(stageDirectory(id), 'content'));
    await replaceStage(id);
    expect(await legacy(path.join(stageDirectory(id), 'content'))).toBe(before);
    await expect(call({ op: 'saveChunk', session: id, offset: 0, data: data.toString('base64') })).rejects.toThrow('staging_recovery_needed');
    await expect(call({ op: 'saveStatus', session: id }, restart())).rejects.toThrow('staging_recovery_needed');
  });
  it('keeps legacy unmarked journals on their Number comparison, without marking them', async () => {
    const id = await begin();
    const record = await writeLegacyJournal(id);
    // Unchanged legacy limit: a Number-colliding replacement directory is indistinguishable, as before.
    await replaceStageDirectory(id);
    expect(await call({ op: 'saveStatus', session: id }, restart())).toMatchObject({ state: 'aborted', reason: 'host_restarted' });
    await expect(fs.lstat(stageDirectory(id))).rejects.toMatchObject({ code: 'ENOENT' });
    const after = JSON.parse(await fs.readFile(journal(id), 'utf8'));
    expect([after.parentIdentity, after.directoryIdentity, after.stageIdentity]).toEqual([record.parentIdentity, record.directoryIdentity, record.stageIdentity]);
  });
  it('refuses a legacy journal whose Number identity differs', async () => {
    const id = await begin();
    const record = await writeLegacyJournal(id);
    const [dev, ino, birth] = record.stageIdentity.split(':');
    await fs.writeFile(journal(id), JSON.stringify({ ...record, stageIdentity: `${dev}:${Number(ino) + 512}:${birth}` }));
    await expect(call({ op: 'saveStatus', session: id }, restart())).rejects.toThrow('staging_recovery_needed');
  });
  it.each([
    ['marker on Number formatting', async (id: string) => `bigint:${await legacy(stageDirectory(id))}`],
    ['malformed marked value', async () => 'bigint:not-an-id'],
    ['bare marker', async () => 'bigint:'],
    ['empty', async () => ''],
  ])('fails closed on recorded identities with %s', async (_label, value) => {
    for (const field of ['directoryIdentity', 'stageIdentity', 'parentIdentity']) {
      const id = await begin();
      const record = JSON.parse(await fs.readFile(journal(id), 'utf8'));
      await fs.writeFile(journal(id), JSON.stringify({ ...record, [field]: await value(id) }));
      await expect(call({ op: 'saveStatus', session: id }, restart()), field).rejects.toThrow('staging_recovery_needed');
      await fs.rm(journal(id));
      await fs.rm(stageDirectory(id), { recursive: true });
    }
  });
});

describe('fallback stat fidelity', () => {
  it('derives the same Number Stats and file version from one bigint stat', async () => {
    for (const name of [root, target]) {
      const number = syncFs.lstatSync(name);
      const derived = exactStats(syncFs.lstatSync(name, { bigint: true }));
      for (const key of ['dev', 'ino', 'mode', 'nlink', 'uid', 'gid', 'size', 'mtimeMs', 'ctimeMs', 'birthtimeMs'] as const) expect(derived[key], key).toBe(number[key]);
      expect(fileVersion(derived)).toBe(fileVersion(number));
      expect(derived.isDirectory()).toBe(number.isDirectory());
      expect(derived.isFile()).toBe(number.isFile());
    }
  });
});
