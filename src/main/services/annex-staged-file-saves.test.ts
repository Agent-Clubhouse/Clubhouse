import * as syncFs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { createHash, randomUUID } from 'crypto';
import { execFileSync } from 'child_process';
import { StagedFileSaves, inspectSaveMetadata } from './annex-staged-file-saves';
import { fileVersion, RemoteFileError } from './annex-file-identity';
import type { RemoteFileRequest, RemoteSaveDisposition } from '../../shared/annex-files';
vi.mock('fs', async original => { const actual = await original<typeof import('fs')>(); return { ...actual, renameSync: vi.fn(actual.renameSync) }; });
vi.mock('fs/promises', async original => { const actual = await original<typeof import('fs/promises')>(); return { ...actual, rename: vi.fn(actual.rename) }; });
let root: string; let target: string; let now: number; let saves: StagedFileSaves;
const current = async () => {};
const inspect = async () => {};
const owner = 'original-pairing-and-target';
const digest = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const call = async (request: RemoteFileRequest, auth = current, identity = owner) => await saves.operation(target, request, identity, auth) as RemoteSaveDisposition;
const original = Buffer.from('original\n'.repeat(80000));
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'staged-editor-'))); target = path.join(root, 'file.txt'); now = Date.now();
  await fs.writeFile(target, original, { mode: 0o640 });
  saves = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal'), inspect, now: () => now });
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });
async function begin(data: Buffer, id = randomUUID()) {
  const version = fileVersion(await fs.stat(target)); const readToken = randomUUID();
  saves.rememberRead(owner, target, version, readToken);
  await call({ op: 'saveBegin', session: id, total: data.length, digest: digest(data), version, readToken });
  return id;
}
async function upload(id: string, data: Buffer) {
  for (let offset = 0; offset < data.length; offset += 262144) await call({ op: 'saveChunk', session: id, offset, data: data.subarray(offset, offset + 262144).toString('base64') });
}
async function noStage() { expect((await fs.readdir(root)).filter(n => n.startsWith('.clubhouse-save-'))).toEqual([]); }
describe.skipIf(process.platform === 'win32')('bounded staged editor saves on temporary files', () => {
  it('saves >512 KiB UTF-8 atomically with mode and queryable disposition, without replay', async () => {
    const data = Buffer.from('é💛\n'.repeat(100000)); const id = await begin(data);
    await upload(id, data); expect(await fs.readFile(target)).toEqual(original);
    const result = await call({ op: 'saveCommit', session: id });
    expect(result.state).toBe('committed'); expect(result.readToken).toBeTruthy();
    expect(await fs.readFile(target)).toEqual(data); expect((await fs.stat(target)).mode & 0o777).toBe(0o640);
    const inode = (await fs.stat(target)).ino;
    expect(await call({ op: 'saveStatus', session: id })).toEqual(result);
    expect(await call({ op: 'saveCommit', session: id })).toEqual(result);
    expect((await fs.stat(target)).ino).toBe(inode); await noStage();
  });
  it.runIf(process.platform === 'darwin')('uses actual macOS metadata inspection for a real staged save', async () => {
    saves = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal') });
    const data = Buffer.from('actual host fixture\n'.repeat(40000)); const id = await begin(data); await upload(id, data);
    expect((await call({ op: 'saveCommit', session: id })).state).toBe('committed');
    expect(await fs.readFile(target)).toEqual(data); await noStage();
  });
  it('uses metadata preparation before upload and after final bytes, retaining only its fingerprint in the existing journal', async () => {
    const metadata = 'linux-visible-xattrs-v1:fixture-fingerprint';
    const prepare = vi.fn(async (source: string, stage: string) => { await fs.chmod(stage, (await fs.stat(source)).mode & 0o777); });
    const metadataBackend = { inspect: vi.fn(async () => metadata), prepare };
    saves = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal'), inspect, metadataBackend });
    const data = Buffer.from('metadata-preserving draft\n'.repeat(30000)), id = await begin(data);
    const record = JSON.parse(await fs.readFile(path.join(root, 'journal', `${id}.json`), 'utf8'));
    expect(record.metadata).toBe(metadata); expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenLastCalledWith(target, record.stage, { metadata, originalVersion: record.original, stage: { dev: (await fs.stat(record.stage, { bigint: true })).dev.toString(), ino: (await fs.stat(record.stage, { bigint: true })).ino.toString() } });
    await upload(id, data);
    expect((await call({ op: 'saveCommit', session: id })).state).toBe('committed');
    expect(prepare).toHaveBeenCalledTimes(2); expect(await fs.readFile(target)).toEqual(data);
    await call({ op: 'saveStatus', session: id }); await call({ op: 'saveCommit', session: id });
    expect(prepare).toHaveBeenCalledTimes(2); await noStage();
  });
  it('journals a metadata restoration refusal without publishing and never retries it', async () => {
    const prepare = vi.fn(async () => {});
    saves = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal'), inspect, metadataBackend: { inspect: async () => 'fingerprint', prepare } });
    const data = Buffer.from('private staged bytes\n'.repeat(40000)), id = await begin(data); await upload(id, data);
    prepare.mockRejectedValueOnce(new RemoteFileError('unsupported_linux_metadata_restore_failed'));
    await expect(call({ op: 'saveCommit', session: id })).rejects.toThrow('unsupported_linux_metadata_restore_failed');
    expect(await call({ op: 'saveStatus', session: id })).toMatchObject({ state: 'failed', reason: 'unsupported_linux_metadata_restore_failed' });
    expect(await call({ op: 'saveCommit', session: id })).toMatchObject({ state: 'failed' });
    expect(prepare).toHaveBeenCalledTimes(2); expect(await fs.readFile(target)).toEqual(original); await noStage();
  });
  it('keeps the original admission error when catch-path persistence fails, after cleaning the stage', async () => {
    const admission = new RemoteFileError('unsupported_linux_metadata_restore_failed'); let refused = false;
    saves = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal'), inspect, metadataBackend: {
      inspect: async () => 'fingerprint', prepare: async () => { refused = true; throw admission; },
    } });
    const rename = (await vi.importActual<typeof import('fs/promises')>('fs/promises')).rename;
    const secondary = Object.assign(new Error('catch-path journal failure'), { code: 'EIO' });
    const spy = vi.mocked(fs.rename).mockImplementation(async (from, to) => { if (refused) throw secondary; return rename(from, to); });
    const id = randomUUID();
    try {
      await expect(begin(Buffer.from('draft'), id)).rejects.toBe(admission);
      expect(refused).toBe(true); expect(spy.mock.calls.filter(([from]) => String(from).endsWith('.json.next'))).toHaveLength(2);
      await noStage(); expect(await fs.readFile(target)).toEqual(original);
      expect(await call({ op: 'saveStatus', session: id })).toMatchObject({ state: 'failed', reason: admission.code });
    } finally { spy.mockRestore(); }
  });
  it('recovers a committing metadata-backed journal as unknown without restoring or replaying', async () => {
    const prepare = vi.fn(async () => {});
    const options = { journalRoot: () => path.join(root, 'journal'), inspect, metadataBackend: { inspect: async () => 'fingerprint', prepare } };
    saves = new StagedFileSaves(options);
    const data = Buffer.from('private staged bytes\n'.repeat(40000)), id = await begin(data); await upload(id, data);
    const journal = path.join(root, 'journal', `${id}.json`), record = JSON.parse(await fs.readFile(journal, 'utf8'));
    record.state = 'committing'; await fs.writeFile(journal, JSON.stringify(record));
    prepare.mockClear(); saves = new StagedFileSaves(options);
    expect(await call({ op: 'saveStatus', session: id })).toMatchObject({ state: 'unknown', reason: 'host_restarted_during_commit' });
    expect(await call({ op: 'saveCommit', session: id })).toMatchObject({ state: 'unknown' });
    expect(prepare).not.toHaveBeenCalled(); expect(await fs.readFile(target)).toEqual(original); await noStage();
  });
  it('preserves the original and reports queryable uncertainty on a final fence failure', async () => {
    const data = Buffer.from('x'.repeat(600000)); const id = await begin(data); await upload(id, data);
    let checks = 0;
    expect(await call({ op: 'saveCommit', session: id }, async () => { if (++checks === 3) throw new Error('disconnect after target lookup'); })).toMatchObject({ state: 'unknown' });
    expect(await fs.readFile(target)).toEqual(original); await noStage();
    expect(await call({ op: 'saveCommit', session: id })).toMatchObject({ state: 'unknown' });
  });
  it('preserves the original on a failed atomic rename and never repeats that mutation', async () => {
    const data = Buffer.from('x'.repeat(600000)); const id = await begin(data); await upload(id, data);
    const rename = (await vi.importActual<typeof import('fs')>('fs')).renameSync;
    const spy = vi.mocked(syncFs.renameSync).mockImplementation((from, to) => {
      if (from === path.join(root, `.clubhouse-save-${id}`, 'content') && to === target) throw Object.assign(new Error('fixture rename refused'), { code: 'EACCES' });
      return rename(from, to);
    });
    try {
      expect(await call({ op: 'saveCommit', session: id })).toMatchObject({ state: 'unknown' });
      expect(await fs.readFile(target)).toEqual(original); await noStage();
      expect(await call({ op: 'saveCommit', session: id })).toMatchObject({ state: 'unknown' });
    } finally { spy.mockRestore(); }
  });
  it('keeps directory-fsync failure uncertain after rename, then reconciles by status without another rename', async () => {
    let syncs = 0;
    saves = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal'), inspect, syncDirectory: async directory => {
      if (++syncs === 1) throw new Error('injected destination directory sync failure');
      const handle = await fs.open(directory, 'r'); try { await handle.sync(); } finally { await handle.close(); }
    } });
    const data = Buffer.from('durable draft\n'.repeat(50000)); const id = await begin(data); await upload(id, data);
    expect(await call({ op: 'saveCommit', session: id })).toMatchObject({ state: 'unknown', reason: 'commit_outcome_uncertain' });
    expect(await fs.readFile(target)).toEqual(data); const inode = (await fs.stat(target)).ino;
    const effects = vi.mocked(syncFs.renameSync).mock.calls.filter(([from, to]) => from === path.join(root, `.clubhouse-save-${id}`, 'content') && to === target).length;
    expect(await call({ op: 'saveStatus', session: id })).toMatchObject({ state: 'committed', reason: 'committed_reconciled_without_replay' });
    expect((await fs.stat(target)).ino).toBe(inode);
    expect(vi.mocked(syncFs.renameSync).mock.calls.filter(([from, to]) => from === path.join(root, `.clubhouse-save-${id}`, 'content') && to === target)).toHaveLength(effects);
    expect(await call({ op: 'saveCommit', session: id })).toMatchObject({ state: 'committed' }); await noStage();
  });
  it('refuses stage byte changes during the final async fence before publication', async () => {
    const data = Buffer.from('approved\n'.repeat(70000)); const id = await begin(data); await upload(id, data);
    let checks = 0;
    const result = await call({ op: 'saveCommit', session: id }, async () => {
      if (++checks === 3) await fs.writeFile(path.join(root, `.clubhouse-save-${id}`, 'content'), Buffer.alloc(data.length, 120));
    });
    expect(result.state).toBe('unknown'); expect(await fs.readFile(target)).toEqual(original);
    expect(vi.mocked(syncFs.renameSync).mock.calls.filter(([, to]) => to === target)).toHaveLength(0);
    await noStage();
  });
  it('refuses a target parent whose permissions changed during the final async fence', async () => {
    const data = Buffer.from('approved\n'.repeat(70000)); const id = await begin(data); await upload(id, data);
    let checks = 0;
    expect(await call({ op: 'saveCommit', session: id }, async () => { if (++checks === 3) await fs.chmod(root, 0o770); })).toMatchObject({ state: 'unknown' });
    expect(await fs.readFile(target)).toEqual(original); await fs.chmod(root, 0o700); await noStage();
    expect(vi.mocked(syncFs.renameSync).mock.calls.filter(([, to]) => to === target)).toHaveLength(0);
  });
  it('never confirms committed when post-publication bytes differ from the approved digest', async () => {
    const data = Buffer.from('approved\n'.repeat(70000)); const id = await begin(data); await upload(id, data);
    const actual = await vi.importActual<typeof import('fs')>('fs');
    const spy = vi.mocked(syncFs.renameSync).mockImplementation((from, to) => {
      actual.renameSync(from, to);
      if (to === target) actual.writeFileSync(target, Buffer.alloc(data.length, 121));
    });
    try {
      expect(await call({ op: 'saveCommit', session: id })).toMatchObject({ state: 'unknown' });
      expect(await call({ op: 'saveStatus', session: id })).toMatchObject({ state: 'unknown' });
      expect(await call({ op: 'saveCommit', session: id })).toMatchObject({ state: 'unknown' });
      expect(spy.mock.calls.filter(([, to]) => to === target)).toHaveLength(1);
      await noStage();
    } finally { spy.mockRestore(); }
  });
  it('measures the synchronous integrity publication section at the 8 MiB cap', async () => {
    const milliseconds: number[] = [];
    for (let i = 0; i < 3; i++) {
      const data = Buffer.alloc(8 * 1024 * 1024, 97 + i); const id = await begin(data); await upload(id, data);
      const record = JSON.parse(await fs.readFile(path.join(root, 'journal', `${id}.json`), 'utf8'));
      await fs.chmod(record.stage, record.mode);
      record.approvedStageVersion = fileVersion(await fs.stat(record.stage));
      const start = performance.now();
      (saves as unknown as { publish(record: unknown, current: typeof current): void }).publish(record, current);
      milliseconds.push(performance.now() - start);
      expect(digest(await fs.readFile(target))).toBe(digest(data));
    }
    console.info('8 MiB integrity publication milliseconds:', milliseconds.map(n => n.toFixed(2)).join(', '));
  });
  it('refuses stale original reads and a replacement pairing', async () => {
    const data = Buffer.from('x'.repeat(600000)); const id = await begin(data); await upload(id, data);
    await expect(call({ op: 'saveCommit', session: id }, current, 'new-pairing')).rejects.toThrow('save_session_not_owned');
    await fs.writeFile(target, 'external edit');
    await expect(call({ op: 'saveCommit', session: id })).rejects.toThrow('changed_since_read');
    expect(await fs.readFile(target, 'utf8')).toBe('external edit'); await noStage();
  });
  it('serializes competing saves from the same original version', async () => {
    const a = Buffer.from('a'.repeat(600000)), b = Buffer.from('b'.repeat(600000));
    const first = await begin(a), second = await begin(b); await upload(first, a); await upload(second, b);
    const outcomes = await Promise.allSettled([call({ op: 'saveCommit', session: first }), call({ op: 'saveCommit', session: second })]);
    expect(outcomes.filter(o => o.status === 'fulfilled')).toHaveLength(1);
    expect(await fs.readFile(target)).toEqual(a); await noStage();
  });
  it('preserves the original on incomplete, bad digest, and precommit authorization failure', async () => {
    const data = Buffer.from('draft'.repeat(120000)); let id = await begin(data);
    await expect(call({ op: 'saveCommit', session: id })).rejects.toThrow('incomplete_save'); await noStage();
    id = await begin(data); await upload(id, Buffer.from('wrong'.repeat(120000)));
    await expect(call({ op: 'saveCommit', session: id })).rejects.toThrow('save_digest_mismatch'); await noStage();
    id = await begin(data); await upload(id, data);
    await expect(call({ op: 'saveCommit', session: id }, async () => { throw new Error('revoked'); })).rejects.toThrow('revoked');
    await call({ op: 'saveAbort', session: id });
    expect(await fs.readFile(target)).toEqual(original); await noStage();
  });
  it('rejects out-of-order chunks and cleans active-process idle reservations', async () => {
    const data = Buffer.from('x'.repeat(600000)); let id = await begin(data);
    await expect(call({ op: 'saveChunk', session: id, offset: 5, data: 'eA==' })).rejects.toThrow('invalid_save_chunk'); await noStage();
    id = await begin(data); now += 31000; await saves.expire(id);
    expect((await call({ op: 'saveStatus', session: id })).state).toBe('aborted'); await noStage();
  });
  it('recovers pinned stages after host exit without replaying an uncertain commit', async () => {
    const data = Buffer.from('x'.repeat(600000)); const id = await begin(data); await upload(id, data);
    const journal = path.join(root, 'journal', `${id}.json`);
    const record = JSON.parse(await fs.readFile(journal, 'utf8')); record.state = 'committing'; await fs.writeFile(journal, JSON.stringify(record));
    const restarted = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal'), inspect, now: () => now });
    expect(await restarted.operation(target, { op: 'saveStatus', session: id }, owner, current)).toMatchObject({ state: 'unknown', reason: 'host_restarted_during_commit' });
    expect(await fs.readFile(target)).toEqual(original); await noStage();
  });
  it('fails closed when recovery cannot prove sibling identity', async () => {
    const id = await begin(Buffer.from('x'.repeat(600000)));
    const stage = path.join(root, `.clubhouse-save-${id}`, 'content'); await fs.rename(stage, `${stage}.held`); await fs.writeFile(stage, 'unowned replacement');
    const restarted = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal'), inspect });
    await expect(restarted.operation(target, { op: 'saveStatus', session: id }, owner, current)).rejects.toThrow('staging_recovery_needed');
    expect(await fs.readFile(stage, 'utf8')).toBe('unowned replacement');
  });
  it('refuses hardlinks/metadata before allocating staging and enforces disk/session budgets', async () => {
    await fs.link(target, path.join(root, 'alias'));
    expect(await call({ op: 'saveCheck' })).toMatchObject({ supported: false, reason: 'unsupported_hardlinked_file' });
    await fs.unlink(path.join(root, 'alias'));
    for (let i = 0; i < 8; i++) await begin(Buffer.alloc(0));
    await expect(begin(Buffer.from('x'))).rejects.toThrow('save_budget');
    if (process.platform === 'darwin') {
      // macOS adds com.apple.provenance only for files a tracked app creates, so a CI runner's files have no attributes at all.
      await expect(inspectSaveMetadata(target)).resolves.toMatch(/^(?:none|com\.apple\.provenance:(?:[a-f0-9]{2})+)$/);
      // Host-independent refusals: any other attribute or a file flag is refused whether or not the marker is there.
      execFileSync('/usr/bin/xattr', ['-w', 'com.example.extra', 'v', target]);
      await expect(inspectSaveMetadata(target)).rejects.toThrow('unsupported_extended_attributes');
      execFileSync('/usr/bin/xattr', ['-d', 'com.example.extra', target]);
      execFileSync('/usr/bin/chflags', ['hidden', target]);
      try { await expect(inspectSaveMetadata(target)).rejects.toThrow('unsupported_file_flags'); } finally { execFileSync('/usr/bin/chflags', ['nohidden', target]); }
    }
  });
});

// Windows has no process.getuid ownership witness. Model that policy on every OS;
// the supported POSIX fixtures above continue to exercise real publication.
it('refuses missing ownership support before staging or publication and preserves original bytes', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'getuid');
  const publication = vi.mocked(syncFs.renameSync);
  const journalPublication = vi.mocked(fs.rename);
  publication.mockClear(); journalPublication.mockClear();
  try {
    Object.defineProperty(process, 'getuid', { configurable: true, value: undefined });
    expect(await call({ op: 'saveCheck' })).toEqual({ supported: false, reason: 'unsupported_file_ownership_or_special_mode', maximumBytes: 8 * 1024 * 1024 });
    expect(await fs.readFile(target)).toEqual(original);
    expect(publication).not.toHaveBeenCalled(); expect(journalPublication).not.toHaveBeenCalled();
    expect(await fs.readdir(root)).toEqual(['file.txt']);
  } finally {
    if (descriptor) Object.defineProperty(process, 'getuid', descriptor);
    else Reflect.deleteProperty(process, 'getuid');
  }
});

it.each([
  ['linux', 'unsupported_linux_native_save_backend'],
  ['win32', 'unsupported_windows_native_save_guarantees'],
] as const)('refuses %s large saves before any journal, stage or publication effect', async (platform, reason) => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const metadataBackend = { inspect: vi.fn(async () => 'unused'), prepare: vi.fn(async () => {}) };
  saves = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal'), metadataBackend, linuxBackend: null });
  const publication = vi.mocked(syncFs.renameSync), journalPublication = vi.mocked(fs.rename);
  publication.mockClear(); journalPublication.mockClear();
  const id = randomUUID(), version = fileVersion(await fs.stat(target)), readToken = randomUUID();
  saves.rememberRead(owner, target, version, readToken);
  const before = await fs.stat(target);
  try {
    Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
    await expect(inspectSaveMetadata(target)).rejects.toThrow(reason);
    expect(await call({ op: 'saveCheck' })).toEqual({ supported: false, reason, maximumBytes: 8 * 1024 * 1024 });
    for (const op of ['saveBegin', 'saveChunk', 'saveCommit', 'saveStatus', 'saveAbort'] as const) {
      await expect(call({ op, session: id, total: original.length, digest: digest(original), version, readToken })).rejects.toThrow(reason);
    }
  } finally { Object.defineProperty(process, 'platform', descriptor); }
  expect(await fs.readFile(target)).toEqual(original);
  expect(fileVersion(await fs.stat(target))).toBe(fileVersion(before));
  expect((await fs.stat(target)).ino).toBe(before.ino);
  expect(publication).not.toHaveBeenCalled(); expect(journalPublication).not.toHaveBeenCalled();
  expect(metadataBackend.inspect).not.toHaveBeenCalled(); expect(metadataBackend.prepare).not.toHaveBeenCalled();
  expect(await fs.readdir(root)).toEqual(['file.txt']);
});
