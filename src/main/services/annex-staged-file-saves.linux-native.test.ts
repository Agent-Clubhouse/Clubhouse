/** Real kernel proof: optional locally; the existing build job refuses missing or incomplete syscalls. */
import { removeTestTempDir } from '../../../test/temp-dir';
import * as fs from 'fs/promises';
import * as sync from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StagedFileSaves } from './annex-staged-file-saves';
import { nativeLinuxSyscalls, LinuxStagedFileIO, type NativeLinuxSyscalls } from './linux-staged-file-io';
import { fileVersion } from './annex-file-identity';
import type { RemoteFileRequest, RemoteSaveDisposition } from '../../shared/annex-files';
import { requireLinuxSaveSyscalls } from '../../../scripts/ci/require-linux-save-native';

const native = nativeLinuxSyscalls();
if (process.env.CLUBHOUSE_REQUIRE_LINUX_NATIVE_SAVE === '1') requireLinuxSaveSyscalls(native);
const owner = 'native-linux-original-person-pair', current = async () => {};
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
let root: string, target: string, saves: StagedFileSaves, io: LinuxStagedFileIO, api: NativeLinuxSyscalls;
const original = Buffer.from('original\n'.repeat(75000)), draft = Buffer.from('native Linux 💚\n'.repeat(50000));
const call = (request: RemoteFileRequest, check = current) => saves.operation(target, request, owner, check) as Promise<RemoteSaveDisposition>;
async function begin() {
  const version = fileVersion(await fs.stat(target)), readToken = randomUUID(), session = randomUUID(); saves.rememberRead(owner, target, version, readToken);
  await call({ op: 'saveBegin', version, readToken, session, total: draft.length, digest: hash(draft) }); return session;
}
async function upload(session: string) { for (let offset = 0; offset < draft.length; offset += 262144) await call({ op: 'saveChunk', session, offset, data: draft.subarray(offset, offset + 262144).toString('base64') }); }
function descriptor(name: string) {
  const fd = sync.openSync(name, sync.constants.O_RDONLY | sync.constants.O_NOFOLLOW);
  return { fd, close: () => sync.closeSync(fd) };
}
function set(name: string, key: string, bytes: Buffer) { const file = descriptor(name); try { api.setXattr(file.fd, key, bytes); } finally { file.close(); } }
function get(name: string, key: string) { const file = descriptor(name); try { return api.getXattr(file.fd, key, 1024 * 1024); } finally { file.close(); } }
function acl() {
  const entries = [[1, 6, 0xffffffff], [2, 4, process.getuid!() + 1], [4, 0, 0xffffffff], [16, 4, 0xffffffff], [32, 0, 0xffffffff]];
  const bytes = Buffer.alloc(4 + 8 * entries.length); bytes.writeUInt32LE(2, 0);
  entries.forEach(([tag, permission, id], index) => { bytes.writeUInt16LE(tag, 4 + 8 * index); bytes.writeUInt16LE(permission, 6 + 8 * index); bytes.writeUInt32LE(id, 8 + 8 * index); }); return bytes;
}
describe.skipIf(process.platform !== 'linux' || !native)('real Linux native large-save syscalls', () => {
  beforeEach(async () => {
    api = native!; root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'large-save-native-'))); target = path.join(root, 'file.txt');
    await fs.writeFile(target, original, { mode: 0o640 }); io = new LinuxStagedFileIO(api); saves = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal') });
  });
  afterEach(async () => { await removeTestTempDir(root); });
  it('loads an actual Linux namespace, and accepts a supported temporary filesystem', async () => {
    expect(native).toBeDefined(); expect(await saves.operation(target, { op: 'saveCheck' }, owner, current)).toMatchObject({ supported: true });
    expect(await fs.readdir(root)).toEqual(['file.txt']);
  });
  it('preserves binary user attributes, POSIX ACL, mode, uid/gid and UTF-8 bytes through one atomic publication', async () => {
    set(target, 'user.binary', Buffer.from([0, 255, 0, 128, 10])); set(target, 'user.empty', Buffer.alloc(0)); set(target, 'system.posix_acl_access', acl());
    const before = await fs.stat(target), metadata = await io.metadata.inspect(target), binary = get(target, 'user.binary'), permissions = get(target, 'system.posix_acl_access');
    const session = await begin(); await upload(session);
    const result = await call({ op: 'saveCommit', session }); expect(result.state).toBe('committed');
    expect(await fs.readFile(target)).toEqual(draft); expect(await io.metadata.inspect(target)).toBe(metadata);
    expect(get(target, 'user.binary')).toEqual(binary); expect(get(target, 'user.empty')).toEqual(Buffer.alloc(0)); expect(get(target, 'system.posix_acl_access')).toEqual(permissions);
    const after = await fs.stat(target); expect([after.mode, after.uid, after.gid]).toEqual([before.mode, before.uid, before.gid]); expect(after.ino).not.toBe(before.ino);
    expect(await call({ op: 'saveCommit', session })).toEqual(result); expect((await fs.stat(target)).ino).toBe(after.ino);
    expect((await fs.readdir(root)).some(name => name.startsWith('.clubhouse-save-'))).toBe(false);
  });
  it.each(['final', 'ancestor'])('refuses a %s symlink with no journal or stage effects', async kind => {
    const actual = target;
    if (kind === 'final') { target = path.join(root, 'link'); await fs.symlink(actual, target); }
    else { const alias = path.join(root, 'alias'); await fs.symlink(root, alias); target = path.join(alias, 'file.txt'); }
    expect(await saves.operation(target, { op: 'saveCheck' }, owner, current)).toMatchObject({ supported: false });
    expect(await fs.readFile(actual)).toEqual(original); expect(await fs.readdir(root)).not.toContain('journal');
  });
  it('refuses a hardlinked original before journal creation and does not break either name', async () => {
    const link = path.join(root, 'other'); await fs.link(target, link);
    expect(await saves.operation(target, { op: 'saveCheck' }, owner, current)).toMatchObject({ supported: false, reason: 'unsupported_hardlinked_file' });
    expect((await fs.stat(target)).ino).toBe((await fs.stat(link)).ino); expect(await fs.readFile(link)).toEqual(original); expect(await fs.readdir(root)).not.toContain('journal');
  });
  it('refuses same-length original drift during the final lookup and never overwrites the external bytes', async () => {
    const session = await begin(); await upload(session); const external = Buffer.alloc(original.length, 120); let checks = 0;
    expect(await call({ op: 'saveCommit', session }, async () => { if (++checks === 3) await fs.writeFile(target, external); })).toMatchObject({ state: 'unknown' });
    expect(await fs.readFile(target)).toEqual(external); expect((await call({ op: 'saveCommit', session })).state).toBe('unknown');
  });
  it('refuses visible metadata drift after upload without changing the original bytes', async () => {
    set(target, 'user.original', Buffer.from('before')); const session = await begin(); await upload(session); set(target, 'user.original', Buffer.from('external'));
    await expect(call({ op: 'saveCommit', session })).rejects.toThrow('changed_since_read'); expect(await fs.readFile(target)).toEqual(original); expect(get(target, 'user.original')).toEqual(Buffer.from('external'));
  });
  it('keeps an uncopyable visible attribute refusal explicit and does not publish', async () => {
    set(target, 'user.original', Buffer.from('before'));
    const refused: NativeLinuxSyscalls = { ...api, setXattr: () => { throw Object.assign(new Error('fixture denied'), { code: 'EPERM' }); } };
    saves = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal'), linuxBackend: new LinuxStagedFileIO(refused) });
    await expect(begin()).rejects.toThrow('unsupported_linux_metadata_restore_failed'); expect(await fs.readFile(target)).toEqual(original);
    expect((await fs.readdir(root)).some(name => name.startsWith('.clubhouse-save-'))).toBe(false);
  });
  it('recovers a receiving journal as aborted without any replay', async () => {
    const session = await begin(); await upload(session); saves = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal') });
    expect(await call({ op: 'saveStatus', session })).toMatchObject({ state: 'aborted', reason: 'host_restarted' }); expect(await fs.readFile(target)).toEqual(original);
  });
  it('reports a post-rename durability failure as unknown, then reconciles by GET without a new inode', async () => {
    let syncs = 0;
    saves = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal'), syncDirectory: async directory => { if (++syncs === 1) throw new Error('fixture fsync failure'); io.checkDirectorySync(directory); } });
    const session = await begin(); await upload(session); expect(await call({ op: 'saveCommit', session })).toMatchObject({ state: 'unknown' });
    const inode = (await fs.stat(target)).ino; expect(await fs.readFile(target)).toEqual(draft);
    expect(await call({ op: 'saveStatus', session })).toMatchObject({ state: 'committed', reason: 'committed_reconciled_without_replay' }); expect((await fs.stat(target)).ino).toBe(inode);
  });
  it('guards native argument/size boundaries without traversing a caller-supplied absolute child', () => {
    const rootFd = api.openAt(null, '/', { noFollow: true, closeOnExec: true, nonBlock: true, directory: true });
    try {
      expect(() => api.openAt(rootFd, '/tmp', { noFollow: true, closeOnExec: true, nonBlock: true, directory: true })).toThrow();
      expect(() => api.read(rootFd, -1, 1)).toThrow(); expect(() => api.read(rootFd, 0, 262145)).toThrow();
    } finally { api.close(rootFd); }
  });
});
