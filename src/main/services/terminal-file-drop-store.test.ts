import { removeTestTempDir } from '../../../test/temp-dir';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { SEEN_TTL_MS } from './annex-control';
import { createHash, randomUUID } from 'node:crypto';
import { TERMINAL_FILE_DROP_LIMITS as LIMIT } from '../../shared/terminal-file-drop';
import { TerminalDropTempStore, terminalDropPathText } from './terminal-file-drop-store';
import type { TerminalDropStage } from './terminal-file-drop';
let parent: string, root: string, now: number, store: TerminalDropTempStore, operation: string, stage: TerminalDropStage;
const bytes = Buffer.from([0, 255, 13, 10, 27, 128, 34, 39]);
const manifest = () => ({ version: 1 as const, files: [{ name: "hostile ' $(echo NO) `NO` &.txt", bytes: bytes.length, digest: createHash('sha256').update(bytes).digest('hex') }] });
beforeEach(async () => { parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'terminal-drop-test-'))); root = path.join(parent, 'private'); now = Date.now(); operation = randomUUID(); store = new TerminalDropTempStore(root, 'posix', SEEN_TTL_MS, () => now); });
afterEach(async () => { store.dispose(); await removeTestTempDir(parent); });
it('stores unchanged binary bytes under generated names and inserts no dropped filename or controller path', async () => {
  stage = await store.create(operation, manifest()); await stage.append(0, 0, bytes);
  const prepared = await stage.finish(); prepared.check();
  expect(await fs.readFile(path.join(root, 'retained', operation, 'file-1.txt'))).toEqual(bytes);
  expect(prepared.text).toBe(`\x1b[200~'${path.join(root, 'retained', operation, 'file-1.txt')}'\x1b[201~`);
  expect(prepared.text).not.toContain('echo NO'); expect(prepared.text).not.toMatch(/[\r\n]/);
  expect(await fs.readdir(path.join(root, 'retained', operation))).toEqual(expect.arrayContaining(['file-1.txt', '.retention.json']));
});
it('quotes host paths for supported shells and refuses terminal controls or cmd expansions', () => {
  expect(terminalDropPathText(["/host/has ' quote/file-1.txt"], 'posix')).toContain("'\\''");
  expect(terminalDropPathText(["C:\\host's files\\file-1.txt"], 'powershell')).toContain("host''s");
  expect(terminalDropPathText(['C:\\host files\\file-1.txt'], 'cmd')).toBe('\x1b[200~"C:\\host files\\file-1.txt"\x1b[201~');
  for (const p of ['/host/\nfile', '/host/\rfile', '/host/\x1b[201~file', '/host/\0file']) expect(() => terminalDropPathText([p], 'posix')).toThrow('unsafe_host_path');
  for (const p of ['C:\\%PATH%\\file', 'C:\\!expand!\\file', 'C:\\" & command\\file']) expect(() => terminalDropPathText([p], 'cmd')).toThrow('unsafe_host_path');
});
it('verifies digest and original file identity before final input', async () => {
  stage = await store.create(operation, manifest()); await stage.append(0, 0, bytes);
  const prepared = await stage.finish();
  const name = path.join(root, 'retained', operation, 'file-1.txt'); await fs.unlink(name); await fs.writeFile(name, bytes);
  expect(() => prepared.check()).toThrow('storage_changed');
});
it('refuses mismatched or incomplete bytes before preparing any insertion text', async () => {
  stage = await store.create(operation, manifest()); await stage.append(0, 0, Buffer.alloc(bytes.length));
  await expect(stage.finish()).rejects.toThrow('digest_mismatch');
});
it('reopens reserved storage without deleting usable inserted paths, then reclaims after expiry', async () => {
  stage = await store.create(operation, manifest()); await stage.append(0, 0, bytes); await stage.finish();
  now += SEEN_TTL_MS + 1;
  const reopened = new TerminalDropTempStore(root, 'posix', SEEN_TTL_MS, () => now);
  const other = await reopened.create(randomUUID(), manifest());
  expect(await fs.readFile(path.join(root, 'retained', operation, 'file-1.txt'))).toEqual(bytes); await other.remove();
  now += LIMIT.retainedMs;
  await reopened.create(randomUUID(), manifest());
  await expect(fs.stat(path.join(root, 'retained', operation))).rejects.toMatchObject({ code: 'ENOENT' });
});
it('counts existing staging reservations after restart instead of silently overfilling disk', async () => {
  const large = { version: 1 as const, files: Array.from({ length: 4 }, (_, i) => ({ name: `${i}.bin`, bytes: LIMIT.reservedBytes / 4, digest: 'a'.repeat(64) })) };
  await store.create(operation, large);
  const reopened = new TerminalDropTempStore(root, 'posix', SEEN_TTL_MS, () => now);
  await expect(reopened.create(randomUUID(), manifest())).rejects.toThrow('busy');
});
it('does not recursively delete unexpected entries during cleanup', async () => {
  stage = await store.create(operation, manifest());
  const unexpected = path.join(root, 'staging', operation, 'unrelated'); await fs.writeFile(unexpected, 'preserve');
  await expect(stage.remove()).rejects.toBeDefined(); expect(await fs.readFile(unexpected, 'utf8')).toBe('preserve');
});

it('shares the disk budget between published and receiving batches', async () => {
  stage = await store.create(operation, manifest()); await stage.append(0, 0, bytes); await stage.finish();
  await expect(fs.stat(path.join(root, 'staging', operation))).rejects.toMatchObject({ code: 'ENOENT' });
  const full = { version: 1 as const, files: Array.from({ length: 4 }, (_, i) => ({ name: `${i}.bin`, bytes: LIMIT.reservedBytes / 4, digest: 'a'.repeat(64) })) };
  await expect(new TerminalDropTempStore(root, 'posix', SEEN_TTL_MS, () => now).create(randomUUID(), full)).rejects.toThrow('busy');
  expect(await fs.readFile(path.join(root, 'retained', operation, 'file-1.txt'))).toEqual(bytes);
});
it('reclaims expired partial staging after restart without touching published paths', async () => {
  stage = await store.create(operation, manifest()); await stage.append(0, 0, bytes.subarray(0, 3));
  now += SEEN_TTL_MS + 1;
  await new TerminalDropTempStore(root, 'posix', SEEN_TTL_MS, () => now).create(randomUUID(), manifest());
  await expect(fs.stat(path.join(root, 'staging', operation))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('refuses zero-byte record churn at the combined restart record bound', async () => {
  const empty = { version: 1 as const, files: [{ name: 'empty', bytes: 0, digest: createHash('sha256').update('').digest('hex') }] };
  // Seed both representations through the real store. Repeated admissions rescan
  // every earlier record; fixture construction is not a throughput benchmark.
  const stagingId = randomUUID(), retainedId = randomUUID();
  await store.create(stagingId, empty);
  const retained = await store.create(retainedId, empty); await retained.finish();
  const templates = await Promise.all(([['staging', stagingId], ['retained', retainedId]] as const).map(async ([family, id]) => {
    const dir = path.join(root, family, id), metadata = await fs.readFile(path.join(dir, '.retention.json'));
    expect((await fs.readdir(dir)).sort()).toEqual(['.retention.json', 'file-1']);
    expect((await fs.stat(path.join(dir, 'file-1'))).size).toBe(0);
    expect(JSON.parse(metadata.toString())).toEqual({ version: 1, bytes: 0, expires: now + (family === 'staging' ? SEEN_TTL_MS : LIMIT.retainedMs), files: ['file-1'] });
    return { family, metadata };
  }));
  // Bounded native fixture writes preserve private modes, canonical metadata and
  // actual zero-byte files, including records in both storage families.
  for (let offset = 2; offset < LIMIT.records; offset += 8) {
    await Promise.all(Array.from({ length: Math.min(8, LIMIT.records - offset) }, async (_, n) => {
      const template = templates[(offset + n) % templates.length], dir = path.join(root, template.family, randomUUID());
      await fs.mkdir(dir, { mode: 0o700 });
      await fs.writeFile(path.join(dir, 'file-1'), Buffer.alloc(0), { flag: 'wx', mode: 0o600 });
      await fs.writeFile(path.join(dir, '.retention.json'), template.metadata, { flag: 'wx', mode: 0o600 });
    }));
  }
  expect((await fs.readdir(path.join(root, 'staging'))).length + (await fs.readdir(path.join(root, 'retained'))).length).toBe(LIMIT.records);
  await expect(store.create(randomUUID(), empty)).rejects.toThrow('busy');
  const reopened = new TerminalDropTempStore(root, 'posix', SEEN_TTL_MS, () => now);
  try { await expect(reopened.create(randomUUID(), empty)).rejects.toThrow('busy'); }
  finally { reopened.dispose(); }
});
it('startup sweep reclaims only expired known orphan staging', async () => {
  stage = await store.create(operation, manifest()); await stage.append(0, 0, bytes);
  const metadata = path.join(root, 'staging', operation, '.retention.json'); await fs.writeFile(metadata, '{interrupted');
  now += SEEN_TTL_MS + 1000;
  const reopened = new TerminalDropTempStore(root, 'posix', SEEN_TTL_MS, () => now);
  try { await reopened.start(); await expect(fs.stat(path.join(root, 'staging', operation))).rejects.toMatchObject({ code: 'ENOENT' }); }
  finally { reopened.dispose(); }
});

it('keeps the active 30-minute publication promise across a forward wall jump and rollback', async () => {
  const wall = Date.now(); let elapsed = 0;
  const wallClock = vi.spyOn(Date, 'now').mockReturnValue(wall);
  const monotonic = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
  const active = new TerminalDropTempStore(path.join(parent, 'clock-store'), 'posix', SEEN_TTL_MS);
  try {
    const first = await active.create(operation, manifest()); await first.append(0, 0, bytes); await first.finish();
    const published = path.join(parent, 'clock-store', 'retained', operation, 'file-1.txt');
    wallClock.mockReturnValue(wall + LIMIT.retainedMs * 5); elapsed = 100;
    const second = await active.create(randomUUID(), manifest()); await second.remove();
    expect(await fs.readFile(published)).toEqual(bytes);
    wallClock.mockReturnValue(wall - LIMIT.retainedMs * 5); elapsed = LIMIT.retainedMs - 1;
    await active.start(); expect(await fs.readFile(published)).toEqual(bytes);
    elapsed = LIMIT.retainedMs + 1; await active.start();
    await expect(fs.stat(published)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { active.dispose(); wallClock.mockRestore(); monotonic.mockRestore(); }
});
