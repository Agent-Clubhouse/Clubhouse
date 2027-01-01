import { createHash } from 'crypto';
import { describe, expect, it } from 'vitest';
import { RemoteFileError } from './annex-file-identity';
import { WINDOWS_METADATA_RESTORE_FIELDS, WINDOWS_METADATA_RESTORE_MISMATCH, type WindowsMetadataRestoreField } from '../../shared/annex-files';
import { SE_DACL_PRESENT, setWindowsSecurity, windowsSaveMetadataMismatch, WindowsStagedSaveMetadata, type WindowsSaveOpen, type WindowsSaveSecurity, type WindowsSaveStat, type WindowsSaveSyscalls, type WindowsSaveTimes } from './windows-staged-save-metadata';

const original = 'C:\\project\\original', stage = 'C:\\project\\.stage\\content';
const cloneSecurity = (s: WindowsSaveSecurity): WindowsSaveSecurity => ({ ...s, owner: Buffer.from(s.owner), group: Buffer.from(s.group), dacl: s.dacl === null ? null : Buffer.from(s.dacl), sacl: s.sacl === null ? null : Buffer.from(s.sacl) });
interface Node { stat: WindowsSaveStat; security: WindowsSaveSecurity; streams: { complete: boolean; names: string[] }; bytes: Buffer; }
const copy = (node: Node): Node => ({ stat: structuredClone(node.stat), security: cloneSecurity(node.security), streams: structuredClone(node.streams), bytes: Buffer.from(node.bytes) });
const metadataDifferences: Array<[Exclude<WindowsMetadataRestoreField, 'fingerprint'>, (node: Node) => void]> = [
  ['owner', node => { node.security.owner = Buffer.from('PRIVATE-SID-OWNER'); }],
  ['group', node => { node.security.group = Buffer.from('PRIVATE-SID-GROUP'); }],
  ['dacl', node => { node.security.dacl = Buffer.from('PRIVATE-DACL-BYTES'); }],
  ['sacl', node => { node.security.sacl = null; }],
  ['sacl_visible', node => { node.security.saclVisible = false; }],
  ['control', node => { node.security.control ^= 0x100; }],
  ['attributes', node => { node.stat.attributes ^= 0x2; }],
  ['creation_time', node => { node.stat.times.creation += '1'; }],
  ['access_time', node => { node.stat.times.access += '1'; }],
  ['write_time', node => { node.stat.times.write += '1'; }],
];
/** Handle fake keeps old inodes alive after a name swap, like a native open HANDLE. */
class FakeWindows implements WindowsSaveSyscalls {
  nodes = new Map<string, Node>();
  handles = new Map<number, { name: string; node: Node }>();
  events: Array<[string, ...unknown[]]> = [];
  hook?: (operation: string, name: string) => void;
  private serial = 1;
  constructor() {
    for (const name of ['C:\\', 'C:\\project', 'C:\\project\\.stage']) this.add(name, 'directory');
    this.add(original, 'file', Buffer.from('original')); this.add(stage, 'file', Buffer.from('replacement'));
  }
  add(name: string, kind: WindowsSaveStat['kind'], bytes = Buffer.alloc(0)) {
    const ino = String(this.serial++);
    const node: Node = {
      stat: { volume: 'volume-1', fileId: `128-bit-id-${ino}`, kind, links: 1, size: bytes.length, attributes: kind === 'file' ? 0x22 : 0x10, reparseTag: 0, times: { creation: '100', access: '200', write: '300', change: '400' }, nodeDev: '1', nodeIno: ino, mtimeMs: 3, ctimeMs: 4 },
      security: { owner: Buffer.from([1, 5, 1]), group: Buffer.from([1, 5, 2]), dacl: Buffer.from([2, 0, 3, 0]), sacl: Buffer.from([2, 0, 4, 255]), control: 0x9014, saclVisible: true },
      streams: { complete: true, names: ['::$DATA'] }, bytes,
    };
    this.nodes.set(name, node); return node;
  }
  private held(handle: number) { const held = this.handles.get(handle); if (!held) throw new Error('INVALID_HANDLE'); return held; }
  private effect(handle: number, operation: string) {
    const held = this.held(handle); this.events.push([operation, held.name]); this.hook?.(operation, held.name); return held;
  }
  private changed(node: Node) { node.stat.ctimeMs++; node.stat.times.change += '1'; }
  private open(name: string, options: WindowsSaveOpen) {
    expect(options).toMatchObject({ openReparsePoint: true, backupSemantics: true });
    this.hook?.('open', name); const node = this.nodes.get(name); if (!node) throw new Error('NOT_FOUND');
    const handle = this.serial++; this.handles.set(handle, { name, node }); this.events.push(['open', name, options]); return handle;
  }
  openRoot(root: string, options: WindowsSaveOpen) { return this.open(root, options); }
  openRelative(directory: number, name: string, options: WindowsSaveOpen) {
    expect(name).not.toMatch(/[\\/]/);
    return this.open(`${this.held(directory).name.replace(/\\$/, '')}\\${name}`, options);
  }
  close(handle: number) { this.held(handle); this.handles.delete(handle); }
  stat(handle: number) { return structuredClone(this.effect(handle, 'stat').node.stat); }
  statRelative(directory: number, name: string) {
    const node = this.nodes.get(`${this.held(directory).name.replace(/\\$/, '')}\\${name}`); if (!node) throw new Error('NOT_FOUND');
    return structuredClone(node.stat);
  }
  security(handle: number, maximumBytes: number) { expect(maximumBytes).toBe(256 * 1024); return cloneSecurity(this.effect(handle, 'security').node.security); }
  streams(handle: number, maximumCount: number) { expect(maximumCount).toBe(256); return structuredClone(this.effect(handle, 'streams').node.streams); }
  extras(handle: number) { this.effect(handle, 'extras'); return { eaBytes: 0, shortName: '', objectId: false, primaryName: this.held(handle).name.split('\\').pop()!, requestedPrimary: true }; }
  setSecurity(handle: number, security: WindowsSaveSecurity) {
    const node = this.effect(handle, 'setSecurity').node, before = node.security;
    node.security = cloneSecurity(security);
    if (!security.saclVisible) {
      expect(security.sacl).toBeNull();
      const saclControl = 0x10 | 0x20 | 0x200 | 0x800 | 0x2000;
      node.security.sacl = before.sacl; node.security.saclVisible = before.saclVisible;
      node.security.control = node.security.control & ~saclControl | before.control & saclControl;
    }
    this.changed(node);
  }
  setBasicInfo(handle: number, attributes: number, times: Pick<WindowsSaveTimes, 'creation' | 'access' | 'write'>) {
    const node = this.effect(handle, 'setBasicInfo').node; node.stat.attributes = attributes;
    node.stat.times.creation = times.creation; node.stat.times.access = times.access; node.stat.times.write = times.write; this.changed(node);
  }
  read(handle: number, offset: number, maximumBytes: number) { return Buffer.from(this.effect(handle, 'read').node.bytes.subarray(offset, offset + maximumBytes)); }
  flushFile(handle: number) { this.effect(handle, 'flushFile'); }
  flushDirectory(handle: number) { this.effect(handle, 'flushDirectory'); }

}
async function fixture() {
  const sys = new FakeWindows(), backend = new WindowsStagedSaveMetadata(sys);
  const source = sys.nodes.get(original)!, replacement = sys.nodes.get(stage)!;
  replacement.security.dacl = null; replacement.stat.times.creation = '999'; replacement.stat.attributes = 0x80;
  const metadata = await backend.inspect(original), stat = source.stat;
  const originalVersion = createHash('sha256').update(`${stat.nodeDev}:${stat.nodeIno}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`).digest('hex');
  const expected = { metadata, originalVersion, stage: { dev: replacement.stat.nodeDev, ino: replacement.stat.nodeIno } };
  return { sys, backend, source, replacement, expected };
}
describe('Windows metadata restoration through handle syscalls', () => {
  it('keeps the existing metadata fingerprint bytes unchanged and compares equivalent copies equally', async () => {
    const { backend, source, expected } = await fixture();
    const { security, stat } = source;
    const parts = [security.owner, security.group, security.dacl, security.sacl];
    const legacy = JSON.stringify([parts.map(value => value === null ? null : value.toString('base64')), security.saclVisible, security.control,
      stat.attributes, stat.times.creation, stat.times.access, stat.times.write]);
    expect(expected.metadata).toBe(`windows-security-v1:${createHash('sha256').update(legacy).digest('hex')}`);
    expect(await backend.inspect(original)).toBe(expected.metadata);
    expect(windowsSaveMetadataMismatch(source, copy(source))).toBeUndefined();
    expect(metadataDifferences.map(([field]) => field)).toEqual(WINDOWS_METADATA_RESTORE_FIELDS.filter(field => field !== 'fingerprint'));
  });
  it.each(metadataDifferences)('compares %s separately without returning descriptor values', async (field, change) => {
    const { source } = await fixture(), changed = copy(source);
    change(changed);
    expect(windowsSaveMetadataMismatch(source, changed)).toBe(field);
  });
  it.each(['dacl', 'sacl'] as const)('keeps null and empty %s buffers distinct in the comparison', async field => {
    const { source } = await fixture(), changed = copy(source);
    source.security[field] = null; changed.security[field] = Buffer.alloc(0);
    expect(windowsSaveMetadataMismatch(source, changed)).toBe(field);
  });
  it.each(metadataDifferences)('still refuses a restored %s mismatch, naming only the field and changed control bits', async (field, change) => {
    const { sys, backend, source, replacement, expected } = await fixture();
    if (field === 'sacl_visible') {
      // Keep the other normalized fields equal when visibility alone changes.
      source.security.sacl = null; source.security.control &= ~(0x10 | 0x20 | 0x200 | 0x800 | 0x2000);
      expected.metadata = await backend.inspect(original);
    }
    const before = copy(source);
    sys.hook = (operation, name) => { if (operation === 'flushFile' && name === stage) change(replacement); };
    const reason = `${WINDOWS_METADATA_RESTORE_MISMATCH}_${field}${field === 'control' ? '[SE_DACL_AUTO_INHERIT_REQ=0>1]' : ''}`;
    await expect(backend.prepare(original, stage, expected)).rejects.toMatchObject({ code: reason, message: reason });
    expect(source).toEqual(before); expect(sys.handles.size).toBe(0);
  });
  it('reports lost and added inheritance flags while refusing publication and leaving the original unchanged', async () => {
    const { sys, backend, source, replacement, expected } = await fixture();
    source.security.control |= 0x400; expected.metadata = await backend.inspect(original);
    const before = copy(source);
    sys.hook = (operation, name) => { if (operation === 'flushFile' && name === stage) replacement.security.control ^= 0x1500; };
    await expect(backend.prepare(original, stage, expected)).rejects.toMatchObject({
      code: `${WINDOWS_METADATA_RESTORE_MISMATCH}_control[SE_DACL_AUTO_INHERIT_REQ=0>1,SE_DACL_AUTO_INHERITED=1>0,SE_DACL_PROTECTED=1>0]`,
    });
    expect(source).toEqual(before); expect(sys.handles.size).toBe(0);
  });
  it('preserves owner/group, DACL/SACL bytes, control bits, attributes and creation/access/write times', async () => {
    const { sys, backend, source, replacement, expected } = await fixture(), before = copy(source), bytes = Buffer.from(replacement.bytes);
    await backend.prepare(original, stage, expected);
    expect(replacement.security).toEqual(source.security); expect(replacement.stat.attributes).toBe(source.stat.attributes);
    expect(replacement.stat.times).toMatchObject({ creation: '100', access: '200', write: '300' });
    expect(replacement.bytes).toEqual(bytes); expect(source).toEqual(before); expect(sys.handles.size).toBe(0);
    const operations = sys.events.map(([op]) => op);
    expect(operations.indexOf('setSecurity')).toBeLessThan(operations.indexOf('setBasicInfo'));
    expect(operations.indexOf('setBasicInfo')).toBeLessThan(operations.indexOf('flushFile'));
  });
  it.each([null, Buffer.alloc(0)])('keeps a null ACL distinct from an empty ACL (%s)', async dacl => {
    const { sys, backend } = await fixture(); sys.nodes.get(original)!.security.dacl = dacl;
    const absent = await backend.inspect(original); sys.nodes.get(original)!.security.control ^= 0x4;
    expect(await backend.inspect(original)).not.toBe(absent); expect(sys.handles.size).toBe(0);
  });
  it('preserves visible metadata without copying or clearing an unreadable SACL', async () => {
    const { sys, backend, source, replacement, expected } = await fixture();
    source.security.saclVisible = replacement.security.saclVisible = false;
    source.security.sacl = Buffer.from('hidden source SACL'); replacement.security.sacl = Buffer.from('hidden inherited stage SACL');
    const sourceBefore = copy(source), hiddenStage = Buffer.from(replacement.security.sacl);
    expected.metadata = await backend.inspect(original);
    await backend.prepare(original, stage, expected);
    expect(source).toEqual(sourceBefore); expect(replacement.security.sacl).toEqual(hiddenStage);
    expect(replacement.security.owner).toEqual(source.security.owner); expect(replacement.security.dacl).toEqual(source.security.dacl);
    expect(await backend.inspect(stage)).toBe(expected.metadata); expect(sys.handles.size).toBe(0);
  });
  it('preserves captured visibility while restoring a visible absent SACL through the previous setter', async () => {
    const { sys, backend, source, replacement, expected } = await fixture();
    for (const node of [source, replacement]) {
      node.security.saclVisible = true; node.security.sacl = null;
      node.security.control &= ~(0x10 | 0x20 | 0x200 | 0x800 | 0x2000);
    }
    expected.metadata = await backend.inspect(original);
    const before = copy(source), requests: WindowsSaveSecurity[] = [], set = sys.setSecurity.bind(sys);
    sys.setSecurity = (handle, security) => { requests.push(cloneSecurity(security)); set(handle, security); };
    await backend.prepare(original, stage, expected);
    expect(requests).toHaveLength(1); expect(requests[0].saclVisible).toBe(true);
    expect(requests[0].sacl).toBeNull(); expect(requests[0].control).toBe(before.security.control);
    expect(source).toEqual(before); expect(replacement.security.saclVisible).toBe(true);
    expect(await backend.inspect(stage)).toBe(expected.metadata); expect(sys.handles.size).toBe(0);
  });
  it('refuses an absent source DACL from its control bit, before the native setter runs', async () => {
    const { sys, backend, source, expected } = await fixture();
    source.security.control &= ~SE_DACL_PRESENT; expected.metadata = await backend.inspect(original);
    const before = copy(source), calls: number[] = [];
    sys.setSecurity = handle => { calls.push(handle); };
    const reason = 'unsupported_windows_absent_dacl';
    const refusal = await backend.prepare(original, stage, expected).then(() => undefined, (error: unknown) => error);
    expect(refusal).toBeInstanceOf(RemoteFileError); expect(refusal).toMatchObject({ code: reason, message: reason });
    expect(calls).toEqual([]); expect(source).toEqual(before); expect(sys.handles.size).toBe(0);
  });
  it.each(['security_absent_acl', 'security_absent_acl_PRIVATE-SID-ACL-BYTES'])('never reads native error text: %s from the setter is a generic restore failure', async text => {
    const { sys, backend, source, expected } = await fixture(), before = copy(source);
    sys.setSecurity = () => { throw Object.assign(new Error(text), { code: 'ENOTSUP' }); };
    const reason = 'unsupported_windows_metadata_restore_failed';
    await expect(backend.prepare(original, stage, expected)).rejects.toMatchObject({ code: reason, message: reason });
    expect(source).toEqual(before); expect(sys.handles.size).toBe(0);
  });
  it('setWindowsSecurity passes a descriptor with a DACL through unchanged', () => {
    const calls: Array<[number, WindowsSaveSecurity]> = [];
    const security: WindowsSaveSecurity = { owner: Buffer.from([1]), group: Buffer.from([2]), dacl: null, sacl: null, control: SE_DACL_PRESENT, saclVisible: false };
    setWindowsSecurity({ setSecurity: (handle, value) => { calls.push([handle, value]); } }, 7, security);
    expect(calls).toEqual([[7, security]]);
    let refusal: unknown;
    try { setWindowsSecurity({ setSecurity: () => { calls.push([0, security]); } }, 8, { ...security, control: 0 }); } catch (error) { refusal = error; }
    expect(refusal).toBeInstanceOf(RemoteFileError); expect(refusal).toMatchObject({ code: 'unsupported_windows_absent_dacl' });
    expect(calls).toHaveLength(1);
  });
  it('distinguishes an invisible SACL from a visible null SACL and keeps visible metadata fenced', async () => {
    const { sys, backend, source } = await fixture(); source.security.saclVisible = false;
    const unknown = await backend.inspect(original);
    source.security.sacl = Buffer.from('another hidden value'); source.security.control ^= 0x2000;
    expect(await backend.inspect(original)).toBe(unknown);
    source.security.owner[0]++; expect(await backend.inspect(original)).not.toBe(unknown); source.security.owner[0]--;
    source.security.saclVisible = true; source.security.sacl = null;
    expect(await backend.inspect(original)).not.toBe(unknown); expect(sys.handles.size).toBe(0);
  });
  it.each([':Zone.Identifier:$DATA', ':secret:$DATA', ':metadata:$UNKNOWN'])('enumerates and refuses named stream %s before any mutation', async name => {
    const { sys, backend, expected } = await fixture(); sys.nodes.get(original)!.streams.names.push(name);
    await expect(backend.prepare(original, stage, expected)).rejects.toThrow('unsupported_windows_named_streams');
    expect(sys.events.some(([op]) => op === 'setSecurity' || op === 'replaceFile')).toBe(false); expect(sys.handles.size).toBe(0);
  });
  it.each([
    [{ eaBytes: 4, shortName: '', objectId: false, primaryName: 'original', requestedPrimary: true }, 'unsupported_windows_extended_attributes'],
    [{ eaBytes: 0, shortName: 'ORIGIN~1', objectId: false, primaryName: 'original', requestedPrimary: false }, 'unsupported_windows_short_name'],
    [{ eaBytes: 0, shortName: '', objectId: true, primaryName: 'original', requestedPrimary: true }, 'unsupported_windows_object_id'],
  ] as const)('refuses visible NTFS metadata it cannot preserve (%s)', async (extras, code) => {
    const { sys, backend, source, expected } = await fixture(), before = copy(source);
    sys.extras = () => extras;
    await expect(backend.prepare(original, stage, expected)).rejects.toThrow(code);
    expect(source).toEqual(before); expect(sys.events.some(([op]) => op === 'setSecurity' || op === 'replaceFile')).toBe(false);
    expect(sys.handles.size).toBe(0);
  });
  it('accepts a primary-name request when the file also has a distinct DOS alias', async () => {
    const { sys, backend, expected } = await fixture();
    sys.extras = handle => ({ eaBytes: 0, shortName: 'ORIGIN~1', objectId: false, primaryName: sys.handles.get(handle)!.name.split('\\').pop()!, requestedPrimary: true });
    await expect(backend.prepare(original, stage, expected)).resolves.toBeUndefined(); expect(sys.handles.size).toBe(0);
  });
  it('refuses a stale native name result before metadata writes', async () => {
    const { sys, backend, source, expected } = await fixture(), before = copy(source);
    sys.extras = () => ({ eaBytes: 0, shortName: '', objectId: false }) as ReturnType<FakeWindows['extras']>;
    await expect(backend.prepare(original, stage, expected)).rejects.toThrow('unsupported_windows_metadata_capture_failed');
    expect(source).toEqual(before); expect(sys.events.some(([op]) => op === 'setSecurity')).toBe(false); expect(sys.handles.size).toBe(0);
  });
  it('refuses an incomplete or failed stream enumeration, including on the private stage', async () => {
    for (const name of [original, stage]) {
      const { sys, backend, expected } = await fixture(); sys.nodes.get(name)!.streams.complete = false;
      await expect(backend.prepare(original, stage, expected)).rejects.toThrow('unsupported_windows_stream_enumeration');
      expect(sys.events.some(([op]) => op === 'setSecurity')).toBe(false); expect(sys.handles.size).toBe(0);
    }
  });
  it.each(['C:\\', 'C:\\project', 'C:\\project\\.stage', original, stage])('refuses a reparse point at %s including ancestors', async name => {
    const { sys, backend, expected } = await fixture(); sys.nodes.get(name)!.stat.attributes |= 0x400;
    await expect(backend.prepare(original, stage, expected)).rejects.toThrow('unsupported_windows_reparse_point');
    expect(sys.events.some(([op]) => op === 'setSecurity')).toBe(false); expect(sys.handles.size).toBe(0);
  });
  it('also refuses a nonzero reparse tag without its attribute bit', async () => {
    const { sys, backend, expected } = await fixture(); sys.nodes.get(original)!.stat.reparseTag = 0xa0000003;
    await expect(backend.prepare(original, stage, expected)).rejects.toThrow('unsupported_windows_reparse_point'); expect(sys.handles.size).toBe(0);
  });
  it.each([original, stage])('refuses hardlinks at %s', async name => {
    const { sys, backend, expected } = await fixture(); sys.nodes.get(name)!.stat.links = 2;
    await expect(backend.prepare(original, stage, expected)).rejects.toThrow('unsupported_hardlinked_file'); expect(sys.handles.size).toBe(0);
  });
  it.each([0x200, 0x800, 0x4000, 0x8000, 0x1000])('refuses unimplemented sparse/compression/EFS/integrity/offline attribute %s', async attribute => {
    const { sys, backend, expected } = await fixture(); sys.nodes.get(original)!.stat.attributes |= attribute;
    await expect(backend.prepare(original, stage, expected)).rejects.toThrow('unsupported_windows_file_attributes'); expect(sys.handles.size).toBe(0);
  });
  it.each([0x40, 0x80, 0x4000])('refuses unrepresented security control %s before metadata writes', async control => {
    const { sys, backend, source, expected } = await fixture(); source.security.control |= control;
    await expect(backend.prepare(original, stage, expected)).rejects.toThrow('unsupported_windows_security_control');
    expect(sys.events.some(([operation]) => operation === 'setSecurity')).toBe(false); expect(sys.handles.size).toBe(0);
  });
  it.each(['setSecurity', 'setBasicInfo', 'flushFile'])('refuses a failed %s and leaves original bytes and security unchanged', async operation => {
    const { sys, backend, source, expected } = await fixture(), before = copy(source);
    sys.hook = (op, name) => { if (op === operation && name === stage) throw new Error('ACCESS_DENIED'); };
    await expect(backend.prepare(original, stage, expected)).rejects.toThrow('unsupported_windows_metadata_restore_failed');
    expect(source).toEqual(before); expect(sys.handles.size).toBe(0);
  });
  it('refuses silent security loss and uploaded-byte changes hidden by restored timestamps', async () => {
    for (const effect of ['security', 'bytes']) {
      const { sys, backend, replacement, expected } = await fixture();
      sys.hook = (op, name) => { if (op === 'flushFile' && name === stage) {
        if (effect === 'security') replacement.security.sacl = null; else replacement.bytes.fill(120);
      } };
      await expect(backend.prepare(original, stage, expected)).rejects.toThrow(effect === 'security' ? 'unsupported_windows_metadata_restore_mismatch_sacl' : 'windows_staging_content_changed'); expect(sys.handles.size).toBe(0);
    }
  });
  it.each(['fileId', 'writeTime', 'security', 'size'])('refuses original %s drift during preparation', async effect => {
    const { sys, backend, source, expected } = await fixture();
    sys.hook = (op, name) => { if (op === 'setSecurity' && name === stage) {
      if (effect === 'fileId') source.stat.fileId += '-new'; else if (effect === 'writeTime') source.stat.times.write += '1';
      else if (effect === 'security') source.security.owner[0]++; else source.stat.size++;
    } };
    await expect(backend.prepare(original, stage, expected)).rejects.toThrow(effect === 'fileId' ? 'windows_file_path_changed' : 'changed_since_read'); expect(sys.handles.size).toBe(0);
  });
  it('refuses a changed directory entry even while the old HANDLE still denotes the original inode', async () => {
    const { sys, backend, expected } = await fixture();
    sys.hook = (op, name) => { if (op === 'security' && name === original) sys.add(original, 'file'); };
    await expect(backend.prepare(original, stage, expected)).rejects.toThrow('windows_file_path_changed'); expect(sys.handles.size).toBe(0);
  });
  it.each(['C:\\project\\..\\original', 'C:\\project\\original:stream', 'C:\\project\\trailing.', '\\\\?\\C:\\project\\original', 'relative'])('rejects ambiguous path %s before opening handles', async name => {
    const sys = new FakeWindows(); await expect(new WindowsStagedSaveMetadata(sys).inspect(name)).rejects.toThrow('unsupported_windows_noncanonical_path'); expect(sys.handles.size).toBe(0);
  });
  it('matches the Node Number(nodeIno) read witness when a 64-bit NTFS MFT nodeIno exceeds MAX_SAFE_INTEGER (#4596)', async () => {
    const { sys, backend, source, replacement } = await fixture();
    // NTFS MFT sequence number >= 32 produces a 64-bit nodeIno above 2^53 - 1 where String(Number(ino)) !== ino.
    const highNtfsIno = ((33n << 48n) | 12345n).toString();
    expect(String(Number(highNtfsIno))).not.toBe(highNtfsIno);
    source.stat.nodeIno = highNtfsIno;
    const metadata = await backend.inspect(original);
    const wireOriginalVersion = createHash('sha256')
      .update(`${Number(source.stat.nodeDev)}:${Number(source.stat.nodeIno)}:${source.stat.size}:${source.stat.mtimeMs}:${source.stat.ctimeMs}`)
      .digest('hex');
    const expected = { metadata, originalVersion: wireOriginalVersion, stage: { dev: replacement.stat.nodeDev, ino: replacement.stat.nodeIno } };

    await backend.prepare(original, stage, expected);
    expect(replacement.security).toEqual(source.security);
    expect(sys.handles.size).toBe(0);

    // Real drift on the same high-nodeIno file is still refused via the exact 128-bit identity and witness.
    sys.hook = (op, name) => { if (op === 'setSecurity' && name === stage) source.stat.times.change += '1'; };
    await expect(backend.prepare(original, stage, expected)).rejects.toThrow('changed_since_read');
    expect(sys.handles.size).toBe(0);
  });
});
