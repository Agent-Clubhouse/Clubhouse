import { createHash } from 'crypto';
import { describe, expect, it } from 'vitest';
import { LinuxStagedSaveMetadata, type LinuxMetadataSyscalls, type LinuxOpenOptions, type LinuxSaveStat } from './linux-staged-save-metadata';

type Node = { stat: LinuxSaveStat; attributes: Map<string, Buffer>; symlink?: boolean };
const copy = (node: Node): Node => ({ ...node, stat: { ...node.stat }, attributes: new Map([...node.attributes].map(([name, value]) => [name, Buffer.from(value)])) });
/** In-memory descriptor fake: held descriptors keep their inode when a name is replaced. */
class FakeLinux implements LinuxMetadataSyscalls {
  nodes = new Map<string, Node>();
  descriptors = new Map<number, { name: string; node: Node }>();
  events: Array<[string, ...unknown[]]> = [];
  hook?: (operation: string, name: string, attribute?: string) => void;
  private serial = 1;
  constructor() {
    for (const name of ['/', '/project', '/project/.stage']) this.add(name, 'directory');
    this.add('/project/original', 'file'); this.add('/project/.stage/content', 'file');
  }
  add(name: string, kind: LinuxSaveStat['kind'], attributes: Record<string, Buffer> = {}) {
    const node: Node = { stat: { dev: '1', ino: String(this.serial++), kind, uid: 501, gid: 20, mode: kind === 'directory' ? 0o40700 : 0o100640, size: 123, nlink: 1, mtimeMs: 1, ctimeMs: 1, mtimeNs: '1000000', ctimeNs: '1000000' }, attributes: new Map(Object.entries(attributes)) };
    this.nodes.set(name, node); return node;
  }
  private held(fd: number) { const entry = this.descriptors.get(fd); if (!entry) throw new Error('EBADF'); return entry; }
  private effect(fd: number, operation: string, attribute?: string) {
    const held = this.held(fd); this.events.push([operation, held.name, attribute]); this.hook?.(operation, held.name, attribute); return held.node;
  }
  private changed(node: Node) { node.stat.ctimeMs++; node.stat.ctimeNs = String(node.stat.ctimeMs * 1000000); }
  openAt(parent: number | null, name: string, options: LinuxOpenOptions) {
    expect(options).toMatchObject({ noFollow: true, closeOnExec: true, nonBlock: true });
    if (parent !== null) expect(name).not.toContain('/');
    const full = parent === null ? name : `${this.held(parent).name.replace(/\/$/, '')}/${name}`;
    this.hook?.('open', full);
    const node = this.nodes.get(full);
    if (!node) throw new Error('ENOENT'); if (node.symlink) throw new Error('ELOOP');
    if (options.directory && node.stat.kind !== 'directory') throw new Error('ENOTDIR');
    const fd = this.serial++; this.descriptors.set(fd, { name: full, node }); this.events.push(['open', full, options]); return fd;
  }
  close(fd: number) { this.held(fd); this.descriptors.delete(fd); }
  stat(fd: number) { return { ...this.effect(fd, 'stat').stat }; }
  statAt(parent: number, name: string, options: { noFollow: true }) {
    expect(options.noFollow).toBe(true);
    const full = `${this.held(parent).name.replace(/\/$/, '')}/${name}`, node = this.nodes.get(full);
    if (!node) throw new Error('ENOENT'); return { ...node.stat, ...(node.symlink && { kind: 'other' as const }) };
  }
  listXattrs(fd: number, maximumBytes: number) {
    const names = [...this.effect(fd, 'list').attributes.keys()];
    if (names.reduce((n, name) => n + Buffer.byteLength(name) + 1, 0) > maximumBytes) throw new Error('E2BIG'); return names;
  }
  getXattr(fd: number, name: string, maximumBytes: number) {
    const value = this.effect(fd, 'get', name).attributes.get(name); if (!value) throw new Error('ENODATA');
    if (value.length > maximumBytes) throw new Error('E2BIG'); return Buffer.from(value);
  }
  setXattr(fd: number, name: string, value: Buffer) { const node = this.effect(fd, 'set', name); node.attributes.set(name, Buffer.from(value)); this.changed(node); }
  removeXattr(fd: number, name: string) { const node = this.effect(fd, 'remove', name); node.attributes.delete(name); this.changed(node); }
  chown(fd: number, uid: number, gid: number) { const node = this.effect(fd, 'chown'); node.stat.uid = uid; node.stat.gid = gid; node.attributes.delete('security.capability'); this.changed(node); }
  chmod(fd: number, mode: number) { const node = this.effect(fd, 'chmod'); node.stat.mode = 0o100000 | mode; node.attributes.delete('system.posix_acl_access'); this.changed(node); }
  fsync(fd: number) { this.effect(fd, 'fsync'); }
  fileFlags(fd: number) { this.effect(fd, 'flags'); return 0; }
}
const source = '/project/original', stage = '/project/.stage/content';
const attributes = { 'user.opaque': Buffer.from([0, 255, 128, 10]), 'security.capability': Buffer.from([1, 2, 3]), 'security.selinux': Buffer.from('a_label\0'), 'trusted.example': Buffer.from('opaque'), 'system.posix_acl_access': Buffer.from([2, 0, 0, 0]), 'system.posix_acl_default': Buffer.from([1, 0]), 'future.unknown': Buffer.alloc(0) };
async function fixture() {
  const sys = new FakeLinux(), backend = new LinuxStagedSaveMetadata(sys);
  sys.nodes.get(source)!.attributes = new Map(Object.entries(attributes));
  const original = sys.nodes.get(source)!, replacement = sys.nodes.get(stage)!;
  replacement.stat.gid = 30; replacement.stat.mode = 0o100600;
  replacement.attributes.set('user.inherited', Buffer.from('remove'));
  const metadata = await backend.inspect(source);
  const s = original.stat, originalVersion = createHash('sha256').update(`${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`).digest('hex');
  return { sys, backend, original, replacement, expected: { metadata, originalVersion, stage: { dev: replacement.stat.dev, ino: replacement.stat.ino } } };
}

describe('Linux visible-metadata preparation through descriptor syscalls', () => {
  it('restores binary user/security/trusted/ACL/unknown values and ownership/mode, removing inherited extras', async () => {
    const { sys, backend, original, replacement, expected } = await fixture();
    const before = copy(original);
    await backend.prepare(source, stage, expected);
    expect(replacement.attributes).toEqual(original.attributes);
    expect(replacement.stat).toMatchObject({ uid: original.stat.uid, gid: original.stat.gid, mode: original.stat.mode });
    expect(original).toEqual(before); expect(sys.descriptors.size).toBe(0);
    const operations = sys.events.map(([op]) => op);
    expect(operations.indexOf('chown')).toBeLessThan(operations.indexOf('chmod'));
    expect(operations.indexOf('chmod')).toBeLessThan(operations.indexOf('set'));
    expect(operations.lastIndexOf('set')).toBeLessThan(operations.indexOf('fsync'));
  });
  it('hashes only the visible set, independent of enumeration order, without claiming hidden attributes are absent', async () => {
    const { sys, backend, expected } = await fixture();
    const node = sys.nodes.get(source)!; node.attributes = new Map([...node.attributes].reverse());
    expect(await backend.inspect(source)).toBe(expected.metadata);
    node.attributes.set('user.empty', Buffer.alloc(0)); expect(await backend.inspect(source)).not.toBe(expected.metadata);
    expect(sys.descriptors.size).toBe(0);
  });
  it('preserves an exact inherited security label without requiring an unnecessary permission to reset it', async () => {
    const { sys, backend, replacement, expected } = await fixture();
    replacement.attributes.set('security.selinux', Buffer.from(attributes['security.selinux']));
    sys.hook = (op, name, attribute) => { if (op === 'set' && name === stage && attribute === 'security.selinux') throw new Error('EPERM'); };
    await backend.prepare(source, stage, expected); expect(replacement.attributes.get('security.selinux')).toEqual(attributes['security.selinux']); expect(sys.descriptors.size).toBe(0);
  });
  it.each(['user.opaque', 'security.capability', 'trusted.example', 'system.posix_acl_access'])('refuses unreadable %s before any stage mutation', async name => {
    const { sys, backend, replacement, expected } = await fixture(); const before = copy(replacement);
    sys.hook = (op, target, attribute) => { if (op === 'get' && target === source && attribute === name) throw new Error('EACCES'); };
    await expect(backend.prepare(source, stage, expected)).rejects.toThrow('unsupported_linux_metadata_restore_failed');
    expect(replacement).toEqual(before); expect(sys.descriptors.size).toBe(0);
  });
  it.each(['security.capability', 'trusted.example', 'system.posix_acl_access'])('refuses an uncopyable %s with original metadata unchanged', async name => {
    const { sys, backend, original, expected } = await fixture(); const before = copy(original);
    sys.hook = (op, target, attribute) => { if (op === 'set' && target === stage && attribute === name) throw new Error('EPERM'); };
    await expect(backend.prepare(source, stage, expected)).rejects.toThrow('unsupported_linux_metadata_restore_failed');
    expect(original).toEqual(before); expect(sys.descriptors.size).toBe(0);
  });
  it.each(['chown', 'chmod', 'remove', 'fsync'])('refuses a failed %s without mutating the original', async operation => {
    const { sys, backend, original, expected } = await fixture(); const before = copy(original);
    sys.hook = (op, target) => { if (op === operation && target === stage) throw new Error('EPERM'); };
    await expect(backend.prepare(source, stage, expected)).rejects.toThrow('unsupported_linux_metadata_restore_failed');
    expect(original).toEqual(before); expect(sys.descriptors.size).toBe(0);
  });
  it.each(['/project', source, '/project/.stage', stage])('refuses a symlink in %s without following it', async name => {
    const { sys, backend, original, expected } = await fixture(); const before = copy(original); sys.nodes.get(name)!.symlink = true;
    await expect(backend.prepare(source, stage, expected)).rejects.toThrow('unsupported_linux_metadata_restore_failed');
    expect(original.attributes).toEqual(before.attributes); expect(sys.descriptors.size).toBe(0);
    expect(sys.events.filter(([op]) => op === 'chown' || op === 'chmod' || op === 'set')).toHaveLength(0);
  });
  it.each([source, stage])('refuses a hardlink at %s before any mutation', async name => {
    const { sys, backend, expected } = await fixture(); sys.nodes.get(name)!.stat.nlink = 2;
    await expect(backend.prepare(source, stage, expected)).rejects.toThrow('unsupported_hardlinked_file');
    expect(sys.events.some(([op]) => op === 'chmod')).toBe(false); expect(sys.descriptors.size).toBe(0);
  });
  it.each(['size', 'mtimeNs', 'ctimeNs', 'ino', 'attributes'])('detects original %s drift during preparation', async field => {
    const { sys, backend, original, expected } = await fixture();
    sys.hook = (op, name) => {
      if (op !== 'chmod' || name !== stage) return;
      if (field === 'size') original.stat.size++;
      else if (field === 'ino') original.stat.ino += '1';
      else if (field === 'attributes') original.attributes.set('user.changed', Buffer.from('changed'));
      else original.stat[field as 'mtimeNs' | 'ctimeNs'] += '1';
    };
    await expect(backend.prepare(source, stage, expected)).rejects.toThrow(field === 'ino' ? 'linux_file_path_changed' : 'changed_since_read');
    expect(sys.descriptors.size).toBe(0);
  });
  it('refuses original content/version, metadata and stage-inode mismatches before touching the stage', async () => {
    for (const field of ['originalVersion', 'metadata', 'stage'] as const) {
      const { sys, backend, expected } = await fixture();
      const wrong = { ...expected, [field]: field === 'stage' ? { dev: '1', ino: '-1' } : 'wrong' };
      await expect(backend.prepare(source, stage, wrong)).rejects.toThrow(field === 'stage' ? 'linux_staging_identity_changed' : 'changed_since_read');
      expect(sys.events.some(([op]) => op === 'chmod')).toBe(false); expect(sys.descriptors.size).toBe(0);
    }
  });
  it('refuses a path swap even though the original held descriptor is still valid', async () => {
    const { sys, backend, expected } = await fixture();
    sys.hook = (op, name) => { if (op === 'get' && name === source) sys.add(source, 'file'); };
    await expect(backend.prepare(source, stage, expected)).rejects.toThrow('linux_file_path_changed');
    expect(sys.events.some(([op]) => op === 'chmod')).toBe(false); expect(sys.descriptors.size).toBe(0);
  });
  it('keeps adjacent inode identities beyond JavaScript integer precision distinct', async () => {
    const { sys, backend, replacement, expected } = await fixture();
    replacement.stat.ino = '9007199254740993'; expected.stage.ino = '9007199254740992';
    await expect(backend.prepare(source, stage, expected)).rejects.toThrow('linux_staging_identity_changed');
    expect(sys.events.some(([op]) => op === 'chmod')).toBe(false);
    expected.stage.ino = '9007199254740993';
    await backend.prepare(source, stage, expected); expect(sys.descriptors.size).toBe(0);
  });
  it('refuses a stage on a different filesystem before touching its metadata', async () => {
    const { sys, backend, replacement, expected } = await fixture(); replacement.stat.dev = '2'; expected.stage.dev = '2';
    await expect(backend.prepare(source, stage, expected)).rejects.toThrow('unsupported_linux_stage_filesystem');
    expect(sys.events.some(([op]) => op === 'chmod' || op === 'chown' || op === 'set')).toBe(false); expect(sys.descriptors.size).toBe(0);
  });
  it('refuses user inode flags before stage mutation instead of dropping them', async () => {
    const { sys, backend, expected } = await fixture(); sys.fileFlags = () => 0x40;
    await expect(backend.prepare(source, stage, expected)).rejects.toThrow('unsupported_linux_file_flags');
    expect(sys.events.some(([op]) => op === 'chmod' || op === 'chown' || op === 'set')).toBe(false); expect(sys.descriptors.size).toBe(0);
  });
  it('closes both walks if fstat fails immediately after opening the stage', async () => {
    const { sys, backend, expected } = await fixture();
    sys.hook = (op, name) => { if (op === 'stat' && name === stage) throw new Error('EIO'); };
    await expect(backend.prepare(source, stage, expected)).rejects.toThrow('unsupported_linux_metadata_restore_failed');
    expect(sys.descriptors.size).toBe(0);
  });
  it('refuses same-millisecond nanosecond drift while reading metadata', async () => {
    const { sys, backend, original } = await fixture();
    sys.hook = (op, name) => { if (op === 'get' && name === source) original.stat.ctimeNs += '1'; };
    await expect(backend.inspect(source)).rejects.toThrow('linux_metadata_changed_during_capture'); expect(sys.descriptors.size).toBe(0);
  });
  it('detects a syscall that silently drops an attribute or changes uploaded bytes', async () => {
    for (const effect of ['drop', 'content']) {
      const { sys, backend, replacement, expected } = await fixture();
      sys.hook = (op, name) => { if (op === 'fsync' && name === stage) {
        if (effect === 'drop') replacement.attributes.delete('trusted.example'); else replacement.stat.mtimeNs += '1';
      } };
      await expect(backend.prepare(source, stage, expected)).rejects.toThrow(effect === 'drop' ? 'unsupported_linux_metadata_restore_mismatch' : 'linux_staging_content_changed');
      expect(sys.descriptors.size).toBe(0);
    }
  });
  it('bounds capture and refuses excessive metadata before mutation', async () => {
    const { sys, backend, expected } = await fixture(); sys.nodes.get(source)!.attributes.set('user.large', Buffer.alloc(1024 * 1024));
    await expect(backend.prepare(source, stage, expected)).rejects.toThrow('unsupported_linux_metadata_restore_failed');
    expect(sys.events.some(([op]) => op === 'chmod')).toBe(false); expect(sys.descriptors.size).toBe(0);
  });
  it.each(['/project/../original', '/project//original', '/project/original/', 'project/original'])('refuses noncanonical %s before opening anything', async name => {
    const sys = new FakeLinux(); await expect(new LinuxStagedSaveMetadata(sys).inspect(name)).rejects.toThrow('unsupported_linux_noncanonical_path'); expect(sys.descriptors.size).toBe(0);
  });
});
