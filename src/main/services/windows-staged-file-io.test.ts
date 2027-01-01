/** Portable Windows kernel fake: proves manager/lease semantics, not Windows OS behavior. */
import { createHash, randomUUID } from 'crypto';
import { win32 as path } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WindowsStagedFileIO, windowsSaveError, type NativeWindowsStat, type NativeWindowsSyscalls } from './windows-staged-file-io';
import type { WindowsSaveOpen, WindowsSaveSecurity, WindowsSaveTimes } from './windows-staged-save-metadata';
import { StagedFileSaves } from './annex-staged-file-saves';
import { fileVersion, RemoteFileError } from './annex-file-identity';
import type { RemoteFileRequest, RemoteSaveDisposition } from '../../shared/annex-files';
interface Node { id: string; kind: 'file' | 'directory'; bytes: Buffer; revision: number; times: WindowsSaveTimes; attributes: number; links: number; security: WindowsSaveSecurity; streams: string[]; }
const securityCopy = (s: WindowsSaveSecurity): WindowsSaveSecurity => ({ ...s, owner: Buffer.from(s.owner), group: Buffer.from(s.group), dacl: s.dacl && Buffer.from(s.dacl), sacl: s.sacl && Buffer.from(s.sacl) });
const denied = (code: string): never => { throw Object.assign(new Error(code), { code }); };
it('maps native errors by code alone, never by their text, and keeps typed refusals as they are', () => {
  // The absent-DACL refusal is decided from the requested descriptor before the native setter runs.
  expect(windowsSaveError(Object.assign(new Error('security_absent_acl'), { code: 'ENOTSUP' })).code).toBe('unsupported_windows_native_filesystem');
  expect(windowsSaveError(Object.assign(new Error('security_absent_acl_PRIVATE-SID-ACL-BYTES'), { code: 'ENOTSUP' })).message).toBe('unsupported_windows_native_filesystem');
  const typed = new RemoteFileError('unsupported_windows_absent_dacl');
  expect(windowsSaveError(typed)).toBe(typed);
});
class FakeKernel implements NativeWindowsSyscalls {
  nodes = new Map<string, Node>(); handles = new Map<number, { name: string; node: Node; exclusive: boolean; access: WindowsSaveOpen['access']; deleted?: string }>();
  serial = 1; publications = 0; hook?: (operation: string, name: string) => void;
  constructor() { this.add('C:\\', true); this.add('C:\\project', true); this.add(target, false, original); }
  add(name: string, directory: boolean, bytes = Buffer.alloc(0)) {
    const id = String(this.serial++), node: Node = { id, kind: directory ? 'directory' : 'file', bytes: Buffer.from(bytes), revision: 1, times: { creation: id, access: '2', write: '3', change: '4' }, attributes: directory ? 0x10 : 0x20, links: 1,
      security: { owner: Buffer.from('owner'), group: Buffer.from('group'), dacl: Buffer.from(directory ? 'private' : 'public'), sacl: Buffer.from(`hidden-${id}`), saclVisible: false, control: 0x8004 }, streams: ['::$DATA'] };
    this.nodes.set(name, node); this.touchParent(name); return node;
  }
  private touchParent(name: string) { const parent = this.nodes.get(path.dirname(name)); if (parent && path.dirname(name) !== name) this.change(parent); }
  private change(node: Node) { node.revision++; node.times.change = String(Number(node.times.change) + 1); }
  private held(handle: number) { const h = this.handles.get(handle); if (!h) denied('EINVAL'); return h; }
  private effect(handle: number, op: string) { const h = this.held(handle); this.hook?.(op, h.name); return h; }
  private value(node: Node): NativeWindowsStat {
    const identity = `volume:${node.id}`, witness = JSON.stringify([identity, node.revision, node.times.creation, node.bytes.length, node.attributes, node.links]);
    return { volume: 'volume', fileId: node.id, identity, witness, kind: node.kind, links: node.links, size: node.bytes.length, attributes: node.attributes, reparseTag: node.attributes & 0x400 ? 0xa0000003 : 0,
      times: { ...node.times }, nodeDev: '1', nodeIno: node.id, mtimeMs: Number(node.times.write), ctimeMs: Number(node.times.change), atimeMs: Number(node.times.access), birthtimeMs: Number(node.times.creation),
      owned: node.security.owner.toString() === 'owner', privateAccess: node.security.dacl?.toString() === 'private', safeParent: node.security.dacl?.toString() === 'private' };
  }
  private open(name: string, options: WindowsSaveOpen) {
    this.hook?.('open', name); let node = this.nodes.get(name);
    if (options.createExclusive) { if (node) denied('EEXIST'); node = this.add(name, !!options.directory); node.security.dacl = Buffer.from('private'); }
    if (!node) denied('ENOENT'); if (node.attributes & 0x400) denied('ELOOP');
    if (['read', 'write', 'writeCheck', 'delete', 'directoryWrite'].includes(options.access) && [...this.handles.values()].some(h => h.node === node && h.exclusive)) denied('EACCES');
    const handle = this.serial++; this.handles.set(handle, { name, node, exclusive: !!options.exclusive, access: options.access }); return handle;
  }
  openRoot(name: string, options: WindowsSaveOpen) { return this.open(name, options); }
  openRelative(parent: number, name: string, options: WindowsSaveOpen) { expect(name).not.toMatch(/[\\/]/); return this.open(path.join(this.held(parent).name, name), options); }
  close(handle: number) {
    const h = this.held(handle); this.handles.delete(handle);
    if (h.deleted && ![...this.handles.values()].some(other => other.node === h.node)) { if (this.nodes.get(h.deleted) === h.node) { this.nodes.delete(h.deleted); this.touchParent(h.deleted); } }
  }
  stat(handle: number) { return this.value(this.effect(handle, 'stat').node); }
  statRelative(parent: number, name: string) { const node = this.nodes.get(path.join(this.held(parent).name, name)); if (!node) denied('ENOENT'); if (node.attributes & 0x400) denied('ELOOP'); return this.value(node); }
  security(handle: number) { return securityCopy(this.effect(handle, 'security').node.security); }
  streams(handle: number) { return { complete: true, names: [...this.effect(handle, 'streams').node.streams] }; }
  extras(handle: number) { return { eaBytes: 0, shortName: '', objectId: false, primaryName: path.basename(this.held(handle).name), requestedPrimary: true }; }
  setSecurity(handle: number, value: WindowsSaveSecurity) { const h = this.effect(handle, 'setSecurity'), hidden = h.node.security.sacl; h.node.security = securityCopy(value); if (!value.saclVisible) { expect(value.sacl).toBeNull(); h.node.security.sacl = hidden; } this.change(h.node); }
  setBasicInfo(handle: number, attributes: number, times: Pick<WindowsSaveTimes, 'creation' | 'access' | 'write'>) { const h = this.effect(handle, 'setBasicInfo'); Object.assign(h.node.times, times); h.node.attributes = attributes; this.change(h.node); }
  read(handle: number, offset: number, maximum: number) { const h = this.effect(handle, 'read'); if (!['read', 'write', 'directoryWrite'].includes(h.access)) denied('EACCES'); return Buffer.from(h.node.bytes.subarray(offset, offset + maximum)); }
  write(handle: number, offset: number, bytes: Buffer) {
    const h = this.effect(handle, 'write'); if (h.access !== 'write') denied('EACCES');
    if (offset + bytes.length > h.node.bytes.length) { const next = Buffer.alloc(offset + bytes.length); h.node.bytes.copy(next); h.node.bytes = next; }
    bytes.copy(h.node.bytes, offset); this.change(h.node); return bytes.length;
  }
  flushFile(handle: number) { const h = this.effect(handle, 'flushFile'); if (h.access !== 'write') denied('EACCES'); }
  flushDirectory(handle: number) { const h = this.effect(handle, 'flushDirectory'); if (h.access !== 'directoryWrite') denied('EACCES'); }
  readDirectory(handle: number) { const h = this.effect(handle, 'readdir'); return [...this.nodes.keys()].filter(name => name !== h.name && path.dirname(name) === h.name).map(name => path.basename(name)); }
  rename(handle: number, parent: number, name: string, expectedSource: string, expectedTarget: string | null) {
    const h = this.effect(handle, 'rename'), targetName = path.join(this.held(parent).name, name), target = this.nodes.get(targetName);
    expect(this.held(parent).access).toBe('inspect'); expect(h.access).toBe('write');
    if (this.value(h.node).witness !== expectedSource || (target ? this.value(target).witness : null) !== expectedTarget) denied('EACCES');
    const old = h.name; this.nodes.delete(old); this.nodes.set(targetName, h.node); this.touchParent(old); this.touchParent(targetName); h.name = targetName; this.change(h.node); if (targetName === targetPath) this.publications++;
    this.hook?.('renamed', targetName);
  }
  unlink(handle: number, expected: string, directory: boolean) {
    const h = this.effect(handle, 'unlink'); if (this.value(h.node).identity !== expected || directory !== (h.node.kind === 'directory')) denied('EACCES');
    if (directory && [...this.nodes.keys()].some(name => name !== h.name && path.dirname(name) === h.name)) denied('ENOTEMPTY'); h.deleted = h.name;
  }
  competingOpen(name: string, access: WindowsSaveOpen['access']) { const h = this.open(name, { openReparsePoint: true, backupSemantics: true, access }); this.close(h); }
}
const targetPath = 'C:\\project\\file.txt', target = targetPath, original = Buffer.from('original\n'.repeat(70000)), draft = Buffer.from('Windows 💛\n'.repeat(60000));
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex'), current = async () => {}, owner = 'paired-original-window';
let sys: FakeKernel, io: WindowsStagedFileIO, saves: StagedFileSaves;
const call = (request: RemoteFileRequest, authority = current) => saves.operation(target, request, owner, authority) as Promise<RemoteSaveDisposition>;
async function begin() {
  const readToken = randomUUID(), session = randomUUID(), version = fileVersion(await io.async.stat(target)); saves.rememberRead(owner, target, version, readToken);
  await call({ op: 'saveBegin', session, readToken, version, total: draft.length, digest: hash(draft) }); return session;
}
async function upload(session: string) { for (let offset = 0; offset < draft.length; offset += 262144) await call({ op: 'saveChunk', session, offset, data: draft.subarray(offset, offset + 262144).toString('base64') }); }
beforeEach(() => { sys = new FakeKernel(); io = new WindowsStagedFileIO(sys); saves = new StagedFileSaves({ journalRoot: () => 'C:\\project\\journal', windowsBackend: io }); });
afterEach(() => { expect(sys.handles.size).toBe(0); });
describe('Windows native IO and shared journal with a portable handle fake', () => {
  it('publishes once with visible metadata and no SACL write, independently of mutable creation time', async () => {
    const before = securityCopy(sys.nodes.get(target)!.security), session = await begin(); await upload(session);
    expect(await call({ op: 'saveCommit', session })).toMatchObject({ state: 'committed' });
    expect(sys.nodes.get(target)!.bytes).toEqual(draft); expect(sys.nodes.get(target)!.security.dacl).toEqual(before.dacl); expect(sys.nodes.get(target)!.security.sacl).not.toEqual(before.sacl);
    expect(await call({ op: 'saveCommit', session })).toMatchObject({ state: 'committed' }); expect(sys.publications).toBe(1);
  });
  it('keeps an owner-only stage throughout upload and denies competing data reads, writes and deletion', async () => {
    const session = await begin(), stage = `C:\\project\\.clubhouse-save-${session}\\content`;
    expect(sys.nodes.get(stage)!.security.dacl?.toString()).toBe('private');
    try { for (const access of ['read', 'write', 'writeCheck', 'delete'] as const) expect(() => sys.competingOpen(stage, access)).toThrow('EACCES'); await upload(session); }
    finally { await call({ op: 'saveAbort', session }); }
    expect(sys.nodes.get(target)!.bytes).toEqual(original); expect(sys.nodes.has(stage)).toBe(false);
  });
  it.each(['saveChunk', 'saveBegin'] as const)('keeps the owned upload after an unowned %s is refused', async op => {
    const session = await begin(), stage = `C:\\project\\.clubhouse-save-${session}\\content`;
    expect(sys.handles.size).toBe(1);
    const request: RemoteFileRequest = op === 'saveChunk' ? { op, session, offset: 0, data: draft.subarray(0, 262144).toString('base64') } : { op, session, total: draft.length, digest: hash(draft) };
    await expect(saves.operation(target, request, 'another-window', current)).rejects.toThrow(op === 'saveChunk' ? 'save_session_not_owned' : 'save_session_exists_query_status');
    expect(sys.handles.size).toBe(1); expect(() => sys.competingOpen(stage, 'read')).toThrow('EACCES');
    await upload(session); expect(await call({ op: 'saveCommit', session })).toMatchObject({ state: 'committed' });
    expect(sys.nodes.get(target)!.bytes).toEqual(draft); expect(sys.handles.size).toBe(0); expect(sys.publications).toBe(1);
  });
  it('refuses a visible metadata copy failure without publishing or leaking the exclusive lease', async () => {
    const session = await begin(); await upload(session);
    sys.hook = op => { if (op === 'setSecurity') denied('EACCES'); };
    await expect(call({ op: 'saveCommit', session })).rejects.toThrow('unsupported_windows_metadata_restore_failed'); expect(sys.nodes.get(target)!.bytes).toEqual(original); expect(sys.publications).toBe(0);
  });
  it('returns the specific absent-DACL refusal as failed before publication and retires the stage lease', async () => {
    sys.nodes.get(target)!.security.control &= ~0x4; // SE_DACL_PRESENT
    const before = securityCopy(sys.nodes.get(target)!.security), session = await begin(); await upload(session);
    const stage = `C:\\project\\.clubhouse-save-${session}\\content`, requested: number[] = [], set = sys.setSecurity.bind(sys);
    sys.setSecurity = (handle, value) => { requested.push(value.control); set(handle, value); };
    await expect(call({ op: 'saveCommit', session })).rejects.toMatchObject({ code: 'unsupported_windows_absent_dacl' });
    // Refused from the requested descriptor: the native setter is never asked to write an absent DACL.
    expect(requested.filter(control => !(control & 0x4))).toEqual([]);
    expect(await call({ op: 'saveStatus', session })).toMatchObject({ state: 'failed', reason: 'unsupported_windows_absent_dacl' });
    expect(sys.nodes.get(target)!.bytes).toEqual(original); expect(sys.nodes.get(target)!.security).toEqual(before);
    expect(sys.publications).toBe(0); expect(sys.handles.size).toBe(0); expect(sys.nodes.has(stage)).toBe(false);
    expect(() => sys.competingOpen(target, 'read')).not.toThrow();
  });
  it('refuses native-only drift independently of the wire millisecond version', async () => {
    const session = await begin(); await upload(session); sys.nodes.get(target)!.revision++;
    await expect(call({ op: 'saveCommit', session })).rejects.toThrow('changed_since_read'); expect(sys.publications).toBe(0); expect(sys.nodes.get(target)!.bytes).toEqual(original);
  });
  it('finalizes the source DACL only at publication and restores private access on an unpublished failure', async () => {
    const session = await begin(), stage = `C:\\project\\.clubhouse-save-${session}\\content`, node = sys.nodes.get(stage)!;
    expect(node.security.dacl?.toString()).toBe('private'); await upload(session); expect(node.security.dacl?.toString()).toBe('private');
    let sawFinalDacl = false;
    sys.hook = (operation, name) => { if (operation === 'rename' && name === stage) { sawFinalDacl = node.security.dacl?.toString() === 'public'; denied('EIO'); } };
    expect(await call({ op: 'saveCommit', session })).toMatchObject({ state: 'unknown' });
    expect(sawFinalDacl).toBe(true); expect(node.security.dacl?.toString()).toBe('private');
    expect(sys.nodes.get(target)!.bytes).toEqual(original); expect(sys.publications).toBe(0);
  });
  it('returns unknown after a post-rename error, releases the lease, and reconciles by GET without replay', async () => {
    const session = await begin(); await upload(session); sys.hook = (op, name) => { if (op === 'renamed' && name === target) denied('EIO'); };
    expect(await call({ op: 'saveCommit', session })).toMatchObject({ state: 'unknown' }); expect(sys.nodes.get(target)!.bytes).toEqual(draft);
    sys.hook = undefined; expect(() => sys.competingOpen(target, 'read')).not.toThrow();
    expect(await call({ op: 'saveStatus', session })).toMatchObject({ state: 'committed' }); expect(sys.publications).toBe(1);
  });
  it('recovers an interrupted receiving journal as aborted and never resumes without its stage lease', async () => {
    const session = await begin(); await upload(session);
    for (const handle of [...sys.handles.keys()]) sys.close(handle); // Fixture process exit, not a real app restart.
    io = new WindowsStagedFileIO(sys); saves = new StagedFileSaves({ journalRoot: () => 'C:\\project\\journal', windowsBackend: io });
    expect(await call({ op: 'saveStatus', session })).toMatchObject({ state: 'aborted', reason: 'host_restarted' });
    expect(sys.nodes.get(target)!.bytes).toEqual(original); expect(sys.publications).toBe(0);
  });
  it('preserves the final synchronous authority fence before the native replacement', async () => {
    const session = await begin(); await upload(session);
    const retired = Object.assign(async () => {}, { check: () => { throw new Error('authority retired'); } });
    expect(await call({ op: 'saveCommit', session }, retired)).toMatchObject({ state: 'unknown' });
    expect(sys.publications).toBe(0); expect(sys.nodes.get(target)!.bytes).toEqual(original);
  });
  it('cannot resume or publish an old upload after revocation retires its lease', async () => {
    const session = await begin(); await upload(session);
    await expect(call({ op: 'saveCommit', session }, async () => { throw new Error('pair revoked'); })).rejects.toThrow('pair revoked');
    expect(sys.handles.size).toBe(0);
    await expect(call({ op: 'saveCommit', session })).rejects.toThrow('windows_staging_lease_missing');
    expect(sys.publications).toBe(0); expect(sys.nodes.get(target)!.bytes).toEqual(original);
    expect(await call({ op: 'saveStatus', session })).toMatchObject({ state: 'failed' });
  });
  it('refuses a named stream before creating any journal or stage', async () => {
    sys.nodes.get(target)!.streams.push(':Zone.Identifier:$DATA');
    expect(await saves.operation(target, { op: 'saveCheck' }, owner, current)).toMatchObject({ supported: false, reason: 'unsupported_windows_named_streams' });
    expect([...sys.nodes.keys()].sort()).toEqual(['C:\\', 'C:\\project', target].sort());
  });
  it('commits without a false changed_since_read when a 64-bit NTFS nodeIno exceeds MAX_SAFE_INTEGER (#4596)', async () => {
    const highNtfsIno = ((33n << 48n) | 12345n).toString();
    expect(String(Number(highNtfsIno))).not.toBe(highNtfsIno);
    sys.nodes.get(target)!.id = highNtfsIno;
    const session = await begin(); await upload(session);
    expect(await call({ op: 'saveCommit', session })).toMatchObject({ state: 'committed' });
    expect(sys.publications).toBe(1);
    expect(sys.nodes.get(target)!.bytes).toEqual(draft);
  });
  it('still refuses real drift on a high-nodeIno file via exact native witness (#4596)', async () => {
    const highNtfsIno = ((33n << 48n) | 12345n).toString();
    sys.nodes.get(target)!.id = highNtfsIno;
    const session = await begin(); await upload(session);
    sys.nodes.get(target)!.revision++;
    await expect(call({ op: 'saveCommit', session })).rejects.toThrow('changed_since_read');
    expect(sys.publications).toBe(0);
    expect(sys.nodes.get(target)!.bytes).toEqual(original);
  });
  it('refuses a high-nodeIno target replaced by a distinct 128-bit identity with the same rounded Number in preparePublication (#4596)', async () => {
    const highInoA = ((33n << 48n) | 12344n).toString();
    const highInoB = ((33n << 48n) | 12345n).toString();
    expect(highInoB).not.toBe(highInoA);
    expect(Number(highInoB)).toBe(Number(highInoA));
    sys.nodes.get(target)!.id = highInoA;

    const originalStat = io.rawStat(target);
    const originalVersion = fileVersion(await io.async.stat(target));
    const metadata = await io.metadata.inspect(target);
    const session = await begin(); await upload(session);
    const stage = `C:\\project\\.clubhouse-save-${session}\\content`;
    const stageStat = io.rawStat(stage);

    const swapTarget = () => {
      const prev = sys.nodes.get(target)!;
      sys.nodes.set(target, {
        ...prev,
        id: highInoB,
        bytes: Buffer.from(prev.bytes),
        times: { ...prev.times },
        security: securityCopy(prev.security),
        streams: [...prev.streams],
      });
    };

    // 1. Direct preparePublication call: Number-rounded fileVersion collides, but lossless 128-bit witness catches the replacement.
    swapTarget();
    expect(fileVersion(await io.async.stat(target))).toBe(originalVersion);
    expect(io.rawStat(target).identity).not.toBe(originalStat.identity);
    expect(() => io.preparePublication(target, stage, {
      metadata,
      originalVersion,
      nativeOriginalVersion: originalStat.witness,
      stageIdentity: stageStat.identity,
    })).toThrow('changed_since_read');
    expect(sys.publications).toBe(0);
    await call({ op: 'saveAbort', session });

    // 2. End-to-end saveCommit: swap right after saveCommit's initial witness check so lstat collides on fileVersion
    //    and preparePublication itself must refuse publication with changed_since_read.
    sys.nodes.get(target)!.id = highInoA;
    const session2 = await begin(); await upload(session2);
    let authorityChecks = 0;
    let prepareError: unknown;
    const origPreparePublication = io.preparePublication.bind(io);
    io.preparePublication = (...args) => {
      try { return origPreparePublication(...args); }
      catch (err) { prepareError = err; throw err; }
    };
    const commitRes = await call({ op: 'saveCommit', session: session2 }, async () => {
      authorityChecks++;
      if (authorityChecks === 2) swapTarget();
    });
    expect(prepareError).toMatchObject({ code: 'changed_since_read' });
    expect(commitRes).toMatchObject({ state: 'unknown', reason: 'commit_outcome_uncertain' });
    expect(sys.publications).toBe(0);
    expect(sys.nodes.get(target)!.id).toBe(highInoB);
    expect(sys.nodes.get(target)!.bytes).toEqual(original);
  });
});
