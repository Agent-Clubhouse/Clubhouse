/** Original shared-ref observation. Only receipt-explained branch removals may change the captured namespace. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { canonical } from '../../shared/canonical';
const MAX_NODES = 4096, MAX_BYTES = 2 * 1024 * 1024;
const fail = (): never => { throw new Error('patch_sequence_refs_changed_or_unsupported'); };
export const sequenceStamp = (s: fs.BigIntStats) => `${s.dev}:${s.ino}:${s.size}:${s.mode}:${s.uid}:${s.gid}:${s.nlink}:${s.mtimeNs}:${s.ctimeNs}`;
export const sequenceNamespace = (s: fs.BigIntStats) => `${s.dev}:${s.ino}:${s.mode}:${s.uid}:${s.gid}:${s.birthtimeNs}`;
type Node = { stamp: string; namespace: string; directory: boolean; uid: bigint; gid: bigint; mode: bigint };
interface Snapshot { nodes: Map<string, Node>; packed?: Node; packedRefs: Map<string, string> }
const packedRef = /^([a-f0-9]{40}) (refs\/[^\s\0]+)$/;
function collect(common: string): Snapshot {
  const nodes = new Map<string, Node>(); let remaining = MAX_BYTES;
  const node = (file: string): { value: Node; stat: fs.BigIntStats } => {
    const stat = fs.lstatSync(file, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1n)) fail();
    return { value: { stamp: sequenceStamp(stat), namespace: sequenceNamespace(stat), directory: stat.isDirectory(), uid: stat.uid, gid: stat.gid, mode: stat.mode }, stat };
  };
  const read = (file: string, before: fs.BigIntStats) => {
    if (!before.isFile() || before.size > BigInt(remaining)) fail();
    const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      if (sequenceStamp(fs.fstatSync(descriptor, { bigint: true })) !== sequenceStamp(before)) fail();
      const bytes = Buffer.alloc(Number(before.size) + 1); let offset = 0;
      while (offset < bytes.length) { const count = fs.readSync(descriptor, bytes, offset, bytes.length - offset, offset); if (!count) break; offset += count; }
      if (offset !== Number(before.size) || sequenceStamp(fs.fstatSync(descriptor, { bigint: true })) !== sequenceStamp(before)
        || sequenceStamp(fs.lstatSync(file, { bigint: true })) !== sequenceStamp(before)) fail();
      remaining -= offset;
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset));
    } finally { fs.closeSync(descriptor); }
  };
  const walk = (relative: string, depth: number) => {
    if (depth > 32 || nodes.size >= MAX_NODES || relative.endsWith('.lock')) fail();
    const file = path.join(common, relative), { value, stat } = node(file); nodes.set(relative, value);
    if (!value.directory) { if (stat.size > 16_384n || !/^(?:[a-f0-9]{40}|ref: refs\/[^\s\0]+)\n?$/.test(read(file, stat))) fail(); return; }
    const directory = fs.opendirSync(file);
    try { for (let entry = directory.readSync(); entry; entry = directory.readSync()) walk(`${relative}/${entry.name}`, depth + 1); }
    finally { directory.closeSync(); }
    if (sequenceStamp(fs.lstatSync(file, { bigint: true })) !== value.stamp) fail();
  };
  try { walk('refs', 0); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // Missing root is known; a missing descendant during traversal is a changed snapshot.
    if (nodes.size || fs.existsSync(path.join(common, 'refs'))) fail();
  }
  for (const lock of ['packed-refs.lock', 'refs.lock']) if (fs.existsSync(path.join(common, lock))) fail();
  let packed: Node | undefined; const packedRefs = new Map<string, string>();
  try {
    const observed = node(path.join(common, 'packed-refs')); packed = observed.value;
    const content = read(path.join(common, 'packed-refs'), observed.stat); let prior: string | undefined;
    for (const line of content.split('\n')) {
      if (!line) continue;
      if (line.startsWith('#')) { if (!/^# pack-refs with: (?:peeled |fully-peeled |sorted )*$/.test(line + (line.endsWith(' ') ? '' : ' '))) fail(); continue; }
      if (line.startsWith('^')) { if (!prior || !/^\^[a-f0-9]{40}$/.test(line) || packedRefs.get(prior)!.includes('\n')) fail(); packedRefs.set(prior, packedRefs.get(prior)! + '\n' + line); prior = undefined; continue; }
      const match = packedRef.exec(line); if (!match || packedRefs.has(match[2])) fail();
      prior = match[2]; packedRefs.set(prior, match[1]);
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || packed !== undefined) throw error; }
  return { nodes, packed, packedRefs };
}
const sortedRefs = (refs: ReadonlyMap<string, string>) => [...refs].sort(([a], [b]) => a.localeCompare(b));

export function captureOriginalSequenceRefs(common: string) {
  const namespace = sequenceNamespace(fs.lstatSync(common, { bigint: true })), original = collect(common);
  const assert = (removed: ReadonlySet<string>) => {
    if (sequenceNamespace(fs.lstatSync(common, { bigint: true })) !== namespace) fail();
    const actual = collect(common), affected = (relative: string) => [...removed].some(ref => ref === relative || ref.startsWith(relative + '/'));
    for (const [relative, before] of original.nodes) {
      const now = actual.nodes.get(relative);
      if (!before.directory && removed.has(relative)) { if (now) fail(); continue; }
      if (!now) {
        if (!before.directory || !affected(relative) || [...original.nodes].some(([name, value]) => !value.directory && name.startsWith(relative + '/') && !removed.has(name))) fail();
      } else if (before.directory && affected(relative) ? before.namespace !== now.namespace : before.stamp !== now.stamp) fail();
    }
    for (const relative of actual.nodes.keys()) if (!original.nodes.has(relative)) fail();
    const expected = new Map([...original.packedRefs].filter(([ref]) => !removed.has(ref)));
    if (canonical(sortedRefs(expected)) !== canonical(sortedRefs(actual.packedRefs))) fail();
    if (!removed.size) { if (original.packed?.stamp !== actual.packed?.stamp) fail(); }
    else if (actual.packed) {
      if (original.packed ? original.packed.uid !== actual.packed.uid || original.packed.gid !== actual.packed.gid || original.packed.mode !== actual.packed.mode
        : process.getuid && actual.packed.uid !== BigInt(process.getuid())) fail();
    }
    if (sequenceNamespace(fs.lstatSync(common, { bigint: true })) !== namespace) fail();
  };
  assert(new Set());
  return { current: assert, clear: () => { original.nodes.clear(); original.packedRefs.clear(); } };
}
