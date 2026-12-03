import { createHash } from 'crypto';
import { describe, expect, it } from 'vitest';
import { WindowsStagedSaveMetadata, type WindowsSaveOpen, type WindowsSaveSecurity, type WindowsSaveStat, type WindowsSaveSyscalls, type WindowsSaveTimes } from './windows-staged-save-metadata';

const original = 'C:\\project\\original', stage = 'C:\\project\\.stage\\content';
const cloneSecurity = (s: WindowsSaveSecurity): WindowsSaveSecurity => ({ ...s, owner: Buffer.from(s.owner), group: Buffer.from(s.group), dacl: s.dacl === null ? null : Buffer.from(s.dacl), sacl: s.sacl === null ? null : Buffer.from(s.sacl) });
interface Node { stat: WindowsSaveStat; security: WindowsSaveSecurity; streams: { complete: boolean; names: string[] }; bytes: Buffer; }
const copy = (node: Node): Node => ({ stat: structuredClone(node.stat), security: cloneSecurity(node.security), streams: structuredClone(node.streams), bytes: Buffer.from(node.bytes) });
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
  replaceFile(source: number, replacement: number, directory: number, name: string) {
    const before = this.held(source), next = this.effect(replacement, 'replaceFile');
    const destination = `${this.held(directory).name.replace(/\\$/, '')}\\${name}`;
    if (this.nodes.get(destination) !== before.node) throw new Error('ORIGINAL_CHANGED');
    this.nodes.set(destination, next.node); this.nodes.delete(next.name); this.changed(next.node);
  }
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
async function approved() {
  const f = await fixture(); await f.backend.prepare(original, stage, f.expected);
  return { ...f, publication: { original: f.backend.witness(original), stage: f.backend.witness(stage) } };
}

describe('Windows metadata and replacement model through handle syscalls', () => {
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
      await expect(backend.prepare(original, stage, expected)).rejects.toThrow(effect === 'security' ? 'unsupported_windows_metadata_restore_mismatch' : 'windows_staging_content_changed'); expect(sys.handles.size).toBe(0);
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
  it('performs one same-volume replacement with file and directory flushes and a verified final read', async () => {
    const { sys, backend, source, replacement, publication } = await approved(), before = copy(source);
    expect(backend.replace(original, stage, publication, () => {})).toEqual({ state: 'committed' });
    expect(sys.nodes.get(original)).toBe(replacement); expect(sys.nodes.has(stage)).toBe(false); expect(source).toEqual(before);
    expect(sys.events.filter(([op]) => op === 'replaceFile')).toHaveLength(1); expect(sys.events.some(([op]) => op === 'flushDirectory')).toBe(true); expect(sys.handles.size).toBe(0);
  });
  it.each(['same-length-bytes', 'owner', 'native-128-bit-id', 'timestamp'])('refuses a changed-original %s witness before replacing anything', async effect => {
    const { sys, backend, source, publication } = await approved();
    if (effect === 'same-length-bytes') source.bytes.fill(120);
    else if (effect === 'owner') source.security.owner[0]++;
    else if (effect === 'native-128-bit-id') source.stat.fileId += '1';
    else source.stat.times.change += '1';
    expect(() => backend.replace(original, stage, publication, () => {})).toThrow('changed_since_read');
    expect(sys.events.some(([op]) => op === 'replaceFile')).toBe(false); expect(sys.handles.size).toBe(0);
  });
  it('rechecks bytes and security after the final synchronous authority callback', async () => {
    const { sys, backend, source, publication } = await approved();
    expect(() => backend.replace(original, stage, publication, () => { source.bytes.fill(120); })).toThrow('changed_since_read');
    expect(sys.events.some(([op]) => op === 'replaceFile')).toBe(false); expect(sys.handles.size).toBe(0);
  });
  it.each(['before', 'after'])('keeps an authority failure %s replacement honest', async phase => {
    const { sys, backend, publication } = await approved(); let calls = 0;
    const current = () => { if (++calls === (phase === 'before' ? 1 : 2)) throw new Error('AUTHORITY_RETIRED'); };
    if (phase === 'before') expect(() => backend.replace(original, stage, publication, current)).toThrow('unsupported_windows_publication_failed');
    else expect(backend.replace(original, stage, publication, current)).toEqual({ state: 'unknown', reason: 'commit_outcome_uncertain' });
    expect(sys.events.filter(([op]) => op === 'replaceFile')).toHaveLength(phase === 'before' ? 0 : 1); expect(sys.handles.size).toBe(0);
  });
  it('refuses a cross-volume stage without publication', async () => {
    const { sys, backend, replacement, publication } = await approved(); replacement.stat.volume = 'different';
    expect(() => backend.replace(original, stage, publication, () => {})).toThrow('unsupported_windows_stage_identity'); expect(sys.events.some(([op]) => op === 'replaceFile')).toBe(false);
  });
  it.each(['replaceFile', 'flushFile', 'flushDirectory'])('reports unknown after an attempted replacement fails at %s without a fallback or replay', async operation => {
    const { sys, backend, publication } = await approved();
    sys.hook = op => { if (op === operation) throw new Error('NATIVE_FAILURE'); };
    expect(backend.replace(original, stage, publication, () => {})).toEqual({ state: 'unknown', reason: 'commit_outcome_uncertain' });
    expect(sys.events.filter(([op]) => op === 'replaceFile')).toHaveLength(1); expect(sys.handles.size).toBe(0);
  });
  it('cannot confirm a mismatched post-publication file', async () => {
    const { sys, backend, publication } = await approved();
    sys.hook = op => { if (op === 'flushDirectory') sys.nodes.get(original)!.bytes.fill(120); };
    expect(backend.replace(original, stage, publication, () => {})).toEqual({ state: 'unknown', reason: 'commit_outcome_uncertain' }); expect(sys.handles.size).toBe(0);
  });
  it.each(['C:\\project\\..\\original', 'C:\\project\\original:stream', 'C:\\project\\trailing.', '\\\\?\\C:\\project\\original', 'relative'])('rejects ambiguous path %s before opening handles', async name => {
    const sys = new FakeWindows(); await expect(new WindowsStagedSaveMetadata(sys).inspect(name)).rejects.toThrow('unsupported_windows_noncanonical_path'); expect(sys.handles.size).toBe(0);
  });
});
