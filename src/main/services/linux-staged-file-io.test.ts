/** Portable syscall fake plus real temporary bytes; this is not Linux kernel evidence. */
import { removeTestTempDir } from '../../../test/temp-dir';
import * as fs from 'fs';
import * as promises from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LinuxStagedFileIO, type NativeLinuxStat, type NativeLinuxSyscalls } from './linux-staged-file-io';
import type { LinuxOpenOptions } from './linux-staged-save-metadata';
import { StagedFileSaves } from './annex-staged-file-saves';
import { fileVersion } from './annex-file-identity';
import type { RemoteFileRequest, RemoteSaveDisposition } from '../../shared/annex-files';

class FakeKernel implements NativeLinuxSyscalls {
  handles = new Map<number, string>();
  attrs = new Map<string, Map<string, Buffer>>();
  revisions = new Map<string, number>();
  renames: Array<[string, string]> = [];
  hook?: (operation: string, name: string) => void;
  private key(s: fs.Stats) { return `${s.dev}:${s.ino}:${s.birthtimeMs}`; }
  private value(s: fs.Stats): NativeLinuxStat {
    const key = this.key(s), ns = (value: number) => BigInt(Math.round(value * 1e6));
    const mtimeNs = ns(s.mtimeMs).toString(), ctimeNs = (ns(s.ctimeMs) + BigInt(this.revisions.get(key) ?? 0)).toString();
    const kind = s.isFile() ? 'file' : s.isDirectory() ? 'directory' : 'other';
    return { dev: String(s.dev), ino: String(s.ino), rdev: String(s.rdev), size: s.size, uid: s.uid, gid: s.gid, mode: s.mode, nlink: s.nlink, kind, symlink: s.isSymbolicLink(), hasBirthtime: true,
      atimeMs: s.atimeMs, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, birthtimeMs: s.birthtimeMs, mtimeNs, ctimeNs, blksize: s.blksize, blocks: s.blocks,
      identity: key, witness: JSON.stringify([key, s.size, s.uid, s.gid, s.mode, s.nlink, mtimeNs, ctimeNs]) };
  }
  private name(fd: number) { const name = this.handles.get(fd); if (!name) throw new Error('bad fake fd'); return name; }
  private attributeMap(fd: number) {
    const key = this.key(fs.fstatSync(fd)); if (!this.attrs.has(key)) this.attrs.set(key, new Map()); return this.attrs.get(key)!;
  }
  bump(name: string) { const key = this.key(fs.statSync(name)); this.revisions.set(key, (this.revisions.get(key) ?? 0) + 1); }
  attribute(name: string, key: string, value: Buffer) {
    const fd = this.openAt(null, '/', { noFollow: true, closeOnExec: true, nonBlock: true, directory: true }); this.close(fd);
    const ino = this.key(fs.statSync(name)); if (!this.attrs.has(ino)) this.attrs.set(ino, new Map()); this.attrs.get(ino)!.set(key, Buffer.from(value)); this.bump(name);
  }
  openAt(parent: number | null, name: string, options: LinuxOpenOptions & { write?: boolean; createExclusive?: boolean }) {
    expect(options).toMatchObject({ noFollow: true, closeOnExec: true, nonBlock: true });
    if (parent !== null) expect(name).not.toContain('/');
    const target = parent === null ? name : path.join(this.name(parent), name); this.hook?.('open', target);
    const flags = fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK | (options.directory ? fs.constants.O_DIRECTORY : 0)
      | (options.write || options.createExclusive ? fs.constants.O_RDWR : fs.constants.O_RDONLY) | (options.createExclusive ? fs.constants.O_CREAT | fs.constants.O_EXCL : 0);
    const fd = fs.openSync(target, flags, 0o600); this.handles.set(fd, target); return fd;
  }
  close(fd: number) { this.handles.delete(fd); fs.closeSync(fd); }
  stat(fd: number) { return this.value(fs.fstatSync(fd)); }
  statAt(parent: number, name: string, options: { noFollow: true }) { expect(options.noFollow).toBe(true); return this.value(fs.lstatSync(path.join(this.name(parent), name))); }
  fileFlags() { return 0; }
  access(fd: number) { fs.accessSync(this.name(fd), fs.constants.W_OK); }
  listXattrs(fd: number) { return [...this.attributeMap(fd).keys()]; }
  getXattr(fd: number, name: string) { return Buffer.from(this.attributeMap(fd).get(name)!); }
  setXattr(fd: number, name: string, value: Buffer) { this.hook?.('setxattr', this.name(fd)); this.attributeMap(fd).set(name, Buffer.from(value)); this.bump(this.name(fd)); }
  removeXattr(fd: number, name: string) { this.attributeMap(fd).delete(name); this.bump(this.name(fd)); }
  chown(fd: number, uid: number, gid: number) { fs.fchownSync(fd, uid, gid); }
  chmod(fd: number, mode: number) { fs.fchmodSync(fd, mode); }
  fsync(fd: number) { this.hook?.('fsync', this.name(fd)); fs.fsyncSync(fd); }
  read(fd: number, position: number, maximum: number) { const buffer = Buffer.alloc(maximum), size = fs.readSync(fd, buffer, 0, maximum, position); return buffer.subarray(0, size); }
  write(fd: number, position: number, bytes: Buffer) { return fs.writeSync(fd, bytes, 0, bytes.length, position); }
  mkdirAt(parent: number, name: string) { fs.mkdirSync(path.join(this.name(parent), name), { mode: 0o700 }); }
  unlinkAt(parent: number, name: string, expected: string, directory: boolean) {
    const target = path.join(this.name(parent), name), seen = this.statAt(parent, name, { noFollow: true });
    if (seen.identity !== expected || seen.symlink || !directory && seen.nlink !== 1) throw new Error('fake ownership refused');
    if (directory) fs.rmdirSync(target); else fs.unlinkSync(target);
  }
  renameAt(fromParent: number, from: string, toParent: number, to: string, expectedSource: string, expectedTarget: string | null) {
    const source = this.statAt(fromParent, from, { noFollow: true }); let target: NativeLinuxStat | undefined;
    try { target = this.statAt(toParent, to, { noFollow: true }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    if (source.witness !== expectedSource || (target?.witness ?? null) !== expectedTarget) throw new Error('fake native witness refused');
    const sourceName = path.join(this.name(fromParent), from), targetName = path.join(this.name(toParent), to);
    fs.renameSync(sourceName, targetName); this.renames.push([sourceName, targetName]);
  }
  readDirectory(fd: number) { return fs.readdirSync(this.name(fd)); }
}
let root: string, target: string, kernel: FakeKernel, io: LinuxStagedFileIO, saves: StagedFileSaves;
const owner = 'original-window-pair-target', current = async () => {}, hash = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const original = Buffer.from('original\n'.repeat(70000)), draft = Buffer.from('replacement 💚\n'.repeat(50000));
const call = (req: RemoteFileRequest, check = current) => saves.operation(target, req, owner, check) as Promise<RemoteSaveDisposition>;
async function begin() {
  const version = fileVersion(await promises.stat(target)), readToken = randomUUID(), session = randomUUID();
  saves.rememberRead(owner, target, version, readToken);
  await call({ op: 'saveBegin', session, total: draft.length, digest: hash(draft), version, readToken }); return session;
}
async function upload(session: string) { for (let offset = 0; offset < draft.length; offset += 262144) await call({ op: 'saveChunk', session, offset, data: draft.subarray(offset, offset + 262144).toString('base64') }); }
beforeEach(async () => {
  root = await promises.realpath(await promises.mkdtemp(path.join(os.tmpdir(), 'linux-save-fake-'))); target = path.join(root, 'file.txt');
  await promises.writeFile(target, original, { mode: 0o640 }); kernel = new FakeKernel(); io = new LinuxStagedFileIO(kernel);
  saves = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal'), linuxBackend: io });
});
afterEach(async () => { expect(kernel.handles.size).toBe(0); await removeTestTempDir(root); });
describe.skipIf(process.platform === 'win32')('Linux journal integration with an explicit syscall fake', () => {
  it('publishes bytes with mode/owner/group and visible binary attributes while journaling only fingerprints', async () => {
    kernel.attribute(target, 'user.binary', Buffer.from([0, 255, 10])); kernel.attribute(target, 'system.posix_acl_access', Buffer.from('fake ACL bytes'));
    const metadata = await io.metadata.inspect(target), session = await begin();
    const journal = JSON.parse(await promises.readFile(path.join(root, 'journal', `${session}.json`), 'utf8'));
    expect(journal.metadata).toBe(metadata); expect(JSON.stringify(journal)).not.toContain('fake ACL bytes');
    await upload(session); expect((await call({ op: 'saveCommit', session })).state).toBe('committed');
    expect(await promises.readFile(target)).toEqual(draft); expect((await promises.stat(target)).mode & 0o777).toBe(0o640); expect(await io.metadata.inspect(target)).toBe(metadata);
    const effects = kernel.renames.filter(([, destination]) => destination === target).length;
    expect((await call({ op: 'saveCommit', session })).state).toBe('committed'); expect(kernel.renames.filter(([, destination]) => destination === target)).toHaveLength(effects);
  });
  it('refuses an uncopyable visible attribute, preserving the original and cleaning only its owned stage', async () => {
    kernel.attribute(target, 'security.example', Buffer.from('visible'));
    kernel.hook = (op, name) => { if (op === 'setxattr' && name !== target) throw Object.assign(new Error('fixture'), { code: 'EPERM' }); };
    await expect(begin()).rejects.toThrow('unsupported_linux_metadata_restore_failed');
    expect(await promises.readFile(target)).toEqual(original); expect((await promises.readdir(root)).some(name => name.startsWith('.clubhouse-save-'))).toBe(false);
  });
  it('binds the read token to the native nanosecond witness, independently of unchanged wire millisecond values', async () => {
    const version = fileVersion(await promises.stat(target)), readToken = randomUUID(); saves.rememberRead(owner, target, version, readToken); kernel.bump(target);
    expect(fileVersion(await promises.stat(target))).toBe(version);
    await expect(call({ op: 'saveBegin', session: randomUUID(), total: draft.length, digest: hash(draft), version, readToken })).rejects.toThrow('changed_since_read');
    expect(await promises.readFile(target)).toEqual(original);
  });
  it('refuses a source metadata change after the final async authority lookup without any publication', async () => {
    const session = await begin(); await upload(session); let checks = 0;
    expect(await call({ op: 'saveCommit', session }, async () => { if (++checks === 3) kernel.attribute(target, 'user.concurrent', Buffer.from('external')); })).toMatchObject({ state: 'unknown' });
    expect(await promises.readFile(target)).toEqual(original); expect(kernel.renames.filter(([, destination]) => destination === target)).toHaveLength(0);
  });
  it('does not delete a foreign replacement at its private stage name', async () => {
    const session = await begin(); await upload(session); let checks = 0;
    const name = path.join(root, `.clubhouse-save-${session}`, 'content');
    await expect(call({ op: 'saveCommit', session }, async () => { if (++checks === 3) { await promises.unlink(name); await promises.writeFile(name, 'foreign bytes'); } })).rejects.toThrow('staging_recovery_needed');
    expect(await promises.readFile(name, 'utf8')).toBe('foreign bytes'); expect(await promises.readFile(target)).toEqual(original);
  });
  it('keeps post-rename directory-sync failure unknown and reconciles without a second rename', async () => {
    let syncs = 0;
    saves = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal'), linuxBackend: io, syncDirectory: async directory => { if (++syncs === 1) throw new Error('fixture durability failure'); io.checkDirectorySync(directory); } });
    const session = await begin(); await upload(session);
    expect(await call({ op: 'saveCommit', session })).toMatchObject({ state: 'unknown' }); const renamed = kernel.renames.filter(([, to]) => to === target).length;
    expect(await call({ op: 'saveStatus', session })).toMatchObject({ state: 'committed', reason: 'committed_reconciled_without_replay' });
    expect(kernel.renames.filter(([, to]) => to === target)).toHaveLength(renamed); expect(await promises.readFile(target)).toEqual(draft);
  });
  it('recovers an interrupted receiving session without replaying or restoring metadata', async () => {
    const session = await begin(); await upload(session);
    saves = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal'), linuxBackend: io });
    expect(await call({ op: 'saveStatus', session })).toMatchObject({ state: 'aborted', reason: 'host_restarted' });
    expect(await promises.readFile(target)).toEqual(original); expect(kernel.renames.filter(([, to]) => to === target)).toHaveLength(0);
  });
});
