import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { AGENT_ARTIFACT_CAPS as CAPS, type AgentArtifactIdentity, type AgentArtifactManifestEntry, type AgentArtifactVersion } from '../../../shared/agent-artifact-types';
import { nativeWindowsSyscalls, type NativeWindowsSyscalls } from '../windows-staged-file-io';

const fail = (code: string): never => { throw new Error(`agent-artifact:${code}`); };
const ARTIFACT_DIRECTORY_ENTRY_CAP = 1024;
export const AGENT_ARTIFACT_ANCESTOR_ENTRY_CAP = 100_000;
/** Matches native/large-file-save/src/windows.cc readDirectory(fd, maximum) ceiling (4096). */
export const AGENT_ARTIFACT_WINDOWS_ANCESTOR_ENTRY_CAP = 4095;
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
export const artifactIdentityKey = (identity: AgentArtifactIdentity): string => digest(JSON.stringify([identity.hostId, identity.pairingIncarnation, identity.projectId, identity.agentId, identity.artifactId]));
/** A conservative portable subset deliberately rejects Unicode, encoded names and device aliases. */
export function artifactRelativeName(input: string): string[] {
  if (typeof input !== 'string' || Buffer.byteLength(input) > CAPS.pathBytes || !input || input.startsWith('/') || input.includes('\\') || input.includes('%') || input.includes(':') || input.includes('\0')) return fail('path');
  const parts = input.split('/');
  if (parts.length > CAPS.depth || parts.some(part => !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part) || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part))) return fail('path');
  return parts;
}
export function artifactResourceName(input: string): void {
  artifactRelativeName(input);
  const extension = input.split('.').pop() ?? '';
  if (!['html', 'js', 'mjs', 'css', 'json', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'woff', 'woff2', 'ttf', 'otf'].includes(extension) || extension === 'html' && input !== 'index.html') fail('mime');
}
interface Observation { identity: string; witness: string; kind: 'file' | 'directory' | 'other'; links: number; size: number }
export interface SourceIO {
  readonly win32?: boolean;
  root(name: string): number; child(parent: number, name: string, directory: boolean): number;
  stat(fd: number): Observation; named(parent: number, name: string): Observation;
  names(fd: number): string[]; verifyAncestorEntry(fd: number, name: string): void;
  read(fd: number, offset: number, maximum: number): Buffer; close(fd: number): void;
}
function resolveAncestorCap(requested: number | undefined, ceiling: number): number {
  if (requested === undefined) return ceiling;
  if (!Number.isSafeInteger(requested) || requested < 1) return fail('ancestor-entries');
  return Math.min(requested, ceiling);
}
function verifyListedEntry(entries: readonly string[], name: string): void {
  const folded = name.normalize('NFC').toLowerCase();
  let exact = false, aliases = 0;
  for (const candidate of entries) {
    if (candidate.normalize('NFC').toLowerCase() === folded) {
      if (candidate !== name || ++aliases > 1) return fail('alias');
      exact = true;
    }
  }
  if (!exact || aliases !== 1) return fail('alias');
}
function verifyStreamedAncestorEntry(directory: fs.Dir, name: string, ancestorCap: number, onComplete?: () => void): void {
  const folded = name.normalize('NFC').toLowerCase();
  let scanned = 0, exact = false, aliases = 0;
  try {
    for (;;) {
      const entry = directory.readSync();
      if (!entry) { onComplete?.(); break; }
      if (++scanned > ancestorCap) return fail('ancestor-entries');
      if (entry.name.normalize('NFC').toLowerCase() === folded) {
        if (entry.name !== name || ++aliases > 1) return fail('alias');
        exact = true;
      }
    }
  } finally { directory.closeSync(); }
  if (!exact || aliases !== 1) return fail('alias');
}
const observePosix = (s: fs.BigIntStats): Observation => ({ identity: `${s.dev}:${s.ino}`, witness: `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.nlink}`, kind: s.isDirectory() ? 'directory' : s.isFile() ? 'file' : 'other', links: Number(s.nlink), size: Number(s.size) });
function posixSource(ancestorEntryCap?: number): SourceIO {
  const ancestorCap = resolveAncestorCap(ancestorEntryCap, AGENT_ARTIFACT_ANCESTOR_ENTRY_CAP);
  // The only followed link is the kernel's descriptor namespace, never an artifact name.
  // Unsupported descriptor-relative lookup fails at open; there is no pathname fallback.
  const relative = (fd: number, name = '') => `/proc/self/fd/${fd}${name ? '/' + name : ''}`;
  const open = (name: string, directory: boolean) => fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK | (directory ? fs.constants.O_DIRECTORY : 0));
  return {
    root: () => open('/', true), child: (fd, name, directory) => open(relative(fd, name), directory),
    stat: fd => observePosix(fs.fstatSync(fd, { bigint: true })), named: (fd, name) => observePosix(fs.lstatSync(relative(fd, name), { bigint: true })),
    names: fd => {
      const directory = fs.opendirSync(relative(fd)), names: string[] = [];
      try {
        for (;;) { const entry = directory.readSync(); if (!entry) return names; if (names.length >= ARTIFACT_DIRECTORY_ENTRY_CAP) return fail('files'); names.push(entry.name); }
      } finally { directory.closeSync(); }
    },
    verifyAncestorEntry: (fd, name) => verifyStreamedAncestorEntry(fs.opendirSync(relative(fd), { bufferSize: 256 }), name, ancestorCap),
    read: (fd, offset, maximum) => { const bytes = Buffer.alloc(maximum); return bytes.subarray(0, fs.readSync(fd, bytes, 0, maximum, offset)); },
    close: fd => fs.closeSync(fd),
  };
}
/** Darwin fdescfs cannot traverse directory descriptors. Pin all ancestor descriptors and paths,
 * reject every symlink hop, and check both pathname membership and nanosecond fd witnesses before
 * and after every bounded read/await. No /dev/fd descendant lookup or followed source link. */
function darwinSource(worktree: string, ancestorEntryCap?: number): SourceIO {
  const ancestorCap = resolveAncestorCap(ancestorEntryCap, AGENT_ARTIFACT_ANCESTOR_ENTRY_CAP);
  if (fs.realpathSync(worktree) !== worktree) return fail('root-alias');
  const held = new Map<number, { name: string; identity: string }>();
  const checked = (fd: number): string => {
    const entry = held.get(fd);
    if (!entry) return fail('mutation');
    const stat = fs.lstatSync(entry.name, { bigint: true });
    const relative = path.relative(worktree, entry.name);
    const ancestor = worktree === entry.name || worktree.startsWith(entry.name === '/' ? '/' : entry.name + '/');
    if (stat.isSymbolicLink() || observePosix(stat).identity !== entry.identity || fs.realpathSync(entry.name) !== entry.name || !ancestor && (relative.startsWith('../') || path.isAbsolute(relative))) return fail('mutation');
    if (observePosix(fs.fstatSync(fd, { bigint: true })).identity !== entry.identity) return fail('mutation');
    return entry.name;
  };
  const open = (name: string, directory: boolean): number => {
    const before = fs.lstatSync(name, { bigint: true });
    if (before.isSymbolicLink()) return fail('not-regular');
    const fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK | (directory ? fs.constants.O_DIRECTORY : 0));
    try {
      const opened = observePosix(fs.fstatSync(fd, { bigint: true }));
      held.set(fd, { name, identity: opened.identity });
      const previous = observePosix(before);
      if (opened.identity !== previous.identity || opened.kind !== previous.kind || !directory && opened.witness !== previous.witness) fail('mutation');
      for (const parent of held.keys()) checked(parent);
      return fd;
    } catch (error) { held.delete(fd); fs.closeSync(fd); throw error; }
  };
  return {
    root: () => open('/', true), child: (fd, name, directory) => open(path.join(checked(fd), name), directory),
    stat: fd => { checked(fd); return observePosix(fs.fstatSync(fd, { bigint: true })); },
    named: (fd, name) => { const parent = checked(fd), result = observePosix(fs.lstatSync(path.join(parent, name), { bigint: true })); checked(fd); return result; },
    names: fd => {
      const directory = fs.opendirSync(checked(fd)), names: string[] = [];
      try { for (;;) { const entry = directory.readSync(); if (!entry) { checked(fd); return names; } if (names.length >= ARTIFACT_DIRECTORY_ENTRY_CAP) return fail('files'); names.push(entry.name); } }
      finally { directory.closeSync(); }
    },
    verifyAncestorEntry: (fd, name) => verifyStreamedAncestorEntry(fs.opendirSync(checked(fd), { bufferSize: 256 }), name, ancestorCap, () => { checked(fd); }),
    read: (fd, offset, maximum) => {
      for (const parent of held.keys()) checked(parent);
      const before = observePosix(fs.fstatSync(fd, { bigint: true })), bytes = Buffer.alloc(maximum);
      if (before.kind !== 'file' || before.links !== 1 || before.size > CAPS.snapshotBytes) return fail('not-regular');
      const count = fs.readSync(fd, bytes, 0, maximum, offset);
      for (const parent of held.keys()) checked(parent);
      if (observePosix(fs.fstatSync(fd, { bigint: true })).witness !== before.witness) return fail('mutation');
      return bytes.subarray(0, count);
    },
    close: fd => { held.delete(fd); fs.closeSync(fd); },
  };
}
export function artifactWindowsSource(sys: NativeWindowsSyscalls | undefined = nativeWindowsSyscalls(), options: { ancestorEntryCap?: number } = {}): SourceIO {
  if (!sys) return fail('native-no-follow-unavailable');
  const ancestorCap = resolveAncestorCap(options.ancestorEntryCap, AGENT_ARTIFACT_WINDOWS_ANCESTOR_ENTRY_CAP);
  const observe = (s: ReturnType<NativeWindowsSyscalls['stat']>): Observation => ({ identity: s.identity, witness: s.witness, kind: s.reparseTag || s.attributes & 0x400 ? 'other' : s.kind, links: s.links, size: s.size });
  return {
    win32: true,
    root: name => sys.openRoot(name, { openReparsePoint: true, backupSemantics: true, access: 'inspect' }),
    child: (fd, name, directory) => {
      const handle = sys.openRelative(fd, name, { openReparsePoint: true, backupSemantics: true, access: directory ? 'inspect' : 'read', directory });
      try {
        const extras = sys.extras(handle);
        if (!extras.requestedPrimary || (typeof extras.primaryName === 'string' && extras.primaryName !== name) || extras.shortName || extras.objectId || extras.eaBytes) return fail('alias');
        if (!directory) { const streams = sys.streams(handle, 2); if (!streams.complete || streams.names.some(stream => stream !== '::$DATA')) return fail('alias'); }
        return handle;
      } catch (error) { sys.close(handle); throw error; }
    },
    stat: fd => observe(sys.stat(fd)), named: (fd, name) => observe(sys.statRelative(fd, name)),
    names: fd => {
      try {
        const entries = sys.readDirectory(fd, CAPS.files + 1);
        if (entries.length > CAPS.files) return fail('files');
        return entries;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'E2BIG') return fail('files');
        throw error;
      }
    },
    verifyAncestorEntry: (fd, name) => {
      let entries: string[];
      try { entries = sys.readDirectory(fd, ancestorCap + 1); }
      catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'E2BIG') return fail('ancestor-entries');
        throw error;
      }
      if (entries.length > ancestorCap) return fail('ancestor-entries');
      verifyListedEntry(entries, name);
    },
    read: (fd, offset, maximum) => sys.read(fd, offset, maximum), close: fd => sys.close(fd),
  };
}
interface Held { fd: number; parent?: number; name: string; observation: Observation; strictWitness: boolean }
/** Native identity lease across every await, held from filesystem root through every ancestor. */
class SourceLease {
  readonly held: Held[] = [];
  private readonly directoryNames = new Map<number, { witness: string; names: string[] }>();
  constructor(readonly io: SourceIO, root: string) {
    try {
      const ops = io.win32 ? path.win32 : path;
      const parsed = ops.parse(root);
      if (!ops.isAbsolute(root) || root !== ops.normalize(root) || root.includes('\0') || (io.win32 || process.platform === 'win32') && !/^[a-z]:\\$/i.test(parsed.root)) fail('root');
      this.remember(io.root(parsed.root), parsed.root, undefined, true);
      for (const name of root.slice(parsed.root.length).split(ops.sep).filter(Boolean)) this.open(name, true);
    } catch (error) { this.close(); throw error; }
  }
  private remember(fd: number, name: string, parent: number | undefined, directory: boolean): Held {
    const held: Held = { fd, name, parent, observation: { identity: '', witness: '', kind: 'other', links: 0, size: 0 }, strictWitness: !directory || !!this.held[this.held.length - 1]?.strictWitness };
    this.held.push(held); held.observation = this.io.stat(fd);
    if (held.observation.kind !== (directory ? 'directory' : 'file') || !directory && held.observation.links !== 1) fail('not-regular');
    return held;
  }
  open(name: string, directory: boolean): Held {
    const parentHeld = this.held[this.held.length - 1];
    const parent = parentHeld.fd;
    if (parentHeld.strictWitness) {
      const witness = this.io.stat(parent).witness;
      let cached = this.directoryNames.get(parent);
      if (!cached || cached.witness !== witness) { cached = { witness, names: this.io.names(parent) }; this.directoryNames.set(parent, cached); }
      verifyListedEntry(cached.names, name);
    } else {
      this.io.verifyAncestorEntry(parent, name);
    }
    const before = this.io.named(parent, name);
    if (before.kind !== (directory ? 'directory' : 'file') || !directory && before.links !== 1) fail('not-regular');
    const held = this.remember(this.io.child(parent, name, directory), name, parent, directory);
    if (before.identity !== held.observation.identity || before.kind !== held.observation.kind || held.strictWitness && before.witness !== held.observation.witness) fail('mutation');
    this.current(); return held;
  }
  pinSourceRoot(): void {
    this.held[this.held.length - 1].strictWitness = true; this.current();
  }
  current(): void {
    for (const held of this.held) {
      const now = this.io.stat(held.fd);
      // Ancestor metadata can change when unrelated worktrees or /tmp siblings change. Their
      // native directory identity and no-follow membership remain mandatory; content witnesses
      // apply to files and to directories strictly within the selected artifact subtree.
      if (now.identity !== held.observation.identity || now.kind !== held.observation.kind || held.strictWitness && now.witness !== held.observation.witness) fail('mutation');
      if (held.parent !== undefined) {
        const named = this.io.named(held.parent, held.name);
        if (named.identity !== held.observation.identity || named.kind !== held.observation.kind) fail('mutation');
      }
    }
  }
  pop(): void { const held = this.held.pop(); if (held) { this.directoryNames.delete(held.fd); this.io.close(held.fd); } }
  close(): void { while (this.held.length) this.pop(); }
}
export interface AgentArtifactSourceAdmission { identity: AgentArtifactIdentity; worktree: string; current(): void }
export interface AgentArtifactSnapshotStoreOptions {
  onVerifiedRead?(bytes: number): void;
  ancestorEntryCap?: number;
  sourceIO?(worktree: string): SourceIO;
}
interface Sealed { directory: string; version: AgentArtifactVersion }
/** Private verified bytes, owned by exactly one view load or transfer resource. Consumers receive
 * copies of bounded slices and cannot mutate the retained buffer. close releases its memory. */
export interface AgentArtifactVerifiedResource {
  readonly byteLength: number;
  read(offset: number, maximum: number): Buffer;
  close(): void;
}
/** New private byte copies only. Publication is a single sealed-manifest rename. Only unpublished
 * temporary bytes may be discarded automatically; sealed user data requires human deletion. */
export class AgentArtifactSnapshotStore {
  private readonly sealed = new Map<string, Sealed[]>();
  private busy = false;
  private retained = 0;
  readonly root: string;
  private readonly identityByDirectory = new Map<string, string>();
  private readonly unpublished = new Map<string, AgentArtifactIdentity>();
  constructor(baseDir: string, private readonly budget = CAPS.retainedBytes, private readonly options: AgentArtifactSnapshotStoreOptions = {}) {
    this.root = path.join(baseDir, 'agent-artifacts');
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const info = fs.lstatSync(this.root);
    if (!info.isDirectory() || info.isSymbolicLink() || process.platform !== 'win32' && (info.uid !== process.getuid!() || (info.mode & 0o077) !== 0)) fail('private-storage');
    for (const name of fs.readdirSync(this.root)) {
      if (!/^snapshot-[a-f0-9-]+$/.test(name)) continue;
      const directory = path.join(this.root, name), stat = fs.lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) fail('private-storage');
      for (const blob of fs.readdirSync(directory)) {
        const entry = fs.lstatSync(path.join(directory, blob));
        if (!entry.isFile() || entry.nlink !== 1 || entry.isSymbolicLink()) fail('private-storage');
        this.retained += entry.size;
      }
      const seal = path.join(directory, 'sealed.json');
      if (!fs.existsSync(seal)) {
        const owner = path.join(directory, 'owner.json');
        if (!fs.existsSync(owner) || fs.lstatSync(owner).size > 4096) fail('private-storage');
        const identity = JSON.parse(fs.readFileSync(owner, 'utf8')) as AgentArtifactIdentity;
        for (const key of ['hostId', 'pairingIncarnation', 'projectId', 'agentId', 'artifactId'] as const) if (typeof identity[key] !== 'string' || !identity[key] || identity[key].length > 256) fail('manifest');
        this.unpublished.set(directory, identity); continue;
      }
      const file = fs.openSync(seal, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      let version: AgentArtifactVersion;
      try {
        if (fs.fstatSync(file).size > CAPS.envelopeBytes) fail('manifest');
        version = JSON.parse(fs.readFileSync(file, 'utf8')) as AgentArtifactVersion;
      } finally { fs.closeSync(file); }
      this.validate(version);
      const key = artifactIdentityKey(version), rows = this.sealed.get(key) ?? [];
      if (rows.some(row => row.version.version === version.version)) fail('manifest');
      rows.push({ directory, version }); rows.sort((a, b) => a.version.version - b.version.version); this.sealed.set(key, rows);
      this.identityByDirectory.set(directory, key);
    }
  }
  private validate(version: AgentArtifactVersion): void {
    if (!version || !Number.isSafeInteger(version.version) || version.version < 1 || !Array.isArray(version.entries) || !version.entries.length || version.entries.length > CAPS.files || !Number.isSafeInteger(version.bytes) || version.bytes < 0 || version.bytes > CAPS.snapshotBytes || typeof version.title !== 'string' || Buffer.byteLength(version.title) > 256 || !/^[a-f0-9]{64}$/.test(version.digest)) fail('manifest');
    for (const key of ['hostId', 'pairingIncarnation', 'projectId', 'agentId', 'artifactId'] as const) if (typeof version[key] !== 'string' || !version[key] || version[key].length > 256) fail('manifest');
    const names = new Set<string>(); let bytes = 0;
    for (const entry of version.entries) {
      artifactResourceName(entry.name);
      const key = entry.name.normalize('NFC').toLowerCase();
      if (names.has(key) || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0 || !/^[a-f0-9]{64}$/.test(entry.digest) || !/^[a-f0-9-]+\.blob$/.test(entry.blob)) fail('manifest');
      names.add(key); bytes += entry.bytes;
    }
    if (bytes !== version.bytes || !names.has('index.html') || version.digest !== digest(JSON.stringify(version.entries.map(({ name, bytes: count, digest: hash }) => [name, count, hash])))) fail('manifest');
  }
  versions(identity: AgentArtifactIdentity): AgentArtifactVersion[] { return (this.sealed.get(artifactIdentityKey(identity)) ?? []).map(row => JSON.parse(JSON.stringify(row.version)) as AgentArtifactVersion); }
  /** Mobile requests need just one sealed version, even for a long publication history. */
  manifest(identity: AgentArtifactIdentity, version: number): AgentArtifactVersion | undefined {
    const row = this.sealed.get(artifactIdentityKey(identity))?.find(item => item.version.version === version);
    return row && JSON.parse(JSON.stringify(row.version)) as AgentArtifactVersion;
  }
  summary(identity: AgentArtifactIdentity) {
    const rows = this.sealed.get(artifactIdentityKey(identity));
    if (!rows?.length) return undefined;
    const { artifactId, agentId, projectId, title, version, digest, bytes, entries, createdAt } = rows[rows.length - 1].version;
    return { artifactId, agentId, projectId, title, version, latestVersion: version, versions: rows.map(row => row.version.version),
      digest, bytes, fileCount: entries.length, createdAt };
  }
  all(): AgentArtifactVersion[] { return [...this.sealed.values()].flatMap(rows => rows.map(row => JSON.parse(JSON.stringify(row.version)) as AgentArtifactVersion)); }
  identities(): AgentArtifactIdentity[] {
    const identities = new Map<string, AgentArtifactIdentity>();
    // Do not clone every historical file entry on every resource request.
    for (const [key, rows] of this.sealed) {
      const { hostId, pairingIncarnation, projectId, agentId, artifactId } = rows[0].version;
      identities.set(key, { hostId, pairingIncarnation, projectId, agentId, artifactId });
    }
    for (const identity of this.unpublished.values()) identities.set(artifactIdentityKey(identity), { ...identity });
    return [...identities.values()];
  }
  async snapshot(admission: AgentArtifactSourceAdmission, relative: string, title: string, afterChunk: () => Promise<void> = () => Promise.resolve()): Promise<AgentArtifactVersion> {
    admission.current(); artifactRelativeName(relative);
    if (this.busy) fail('busy');
    if (this.all().length >= 1024 || this.versions(admission.identity).length >= 128) fail('retention-budget');
    if (typeof title !== 'string' || Buffer.byteLength(title) > 256) fail('title');
    this.busy = true;
    let lease: SourceLease | undefined, published = false;
    const directory = path.join(this.root, 'snapshot-' + randomUUID());
    try {
      const io = this.options.sourceIO
        ? this.options.sourceIO(admission.worktree)
        : process.platform === 'win32'
          ? artifactWindowsSource(undefined, { ancestorEntryCap: this.options.ancestorEntryCap })
          : process.platform === 'darwin'
            ? darwinSource(admission.worktree, this.options.ancestorEntryCap)
            : process.platform === 'linux'
              ? posixSource(this.options.ancestorEntryCap)
              : fail('platform');
      lease = new SourceLease(io, admission.worktree);
      const parts = artifactRelativeName(relative);
      if (parts[parts.length - 1] === 'index.html') parts.pop();
      for (const part of parts) lease.open(part, true);
      lease.pinSourceRoot();
      fs.mkdirSync(directory, { mode: 0o700 });
      const owner = Buffer.from(JSON.stringify(admission.identity));
      if (this.diskBytes() + owner.length > this.budget) fail('disk-budget');
      fs.writeFileSync(path.join(directory, 'owner.json'), owner, { flag: 'wx', mode: 0o600 }); this.retained += owner.length;
      let total = 0, scanned = 0;
      const entries: AgentArtifactManifestEntry[] = [];
      const deadline = Date.now() + 30000;
      const current = () => { admission.current(); lease!.current(); if (Date.now() > deadline) fail('deadline'); };
      const walk = async (prefix: string): Promise<void> => {
        current();
        const fd = lease!.held[lease!.held.length - 1].fd, names = io.names(fd), aliases = new Set<string>();
        if (names.length > CAPS.files) fail('files');
        for (const name of names.sort()) {
          if (++scanned > 1024) fail('files');
          const relativeName = prefix + name; artifactRelativeName(relativeName);
          const alias = name.normalize('NFC').toLowerCase();
          if (aliases.has(alias)) fail('alias'); aliases.add(alias);
          const stat = io.named(fd, name);
          if (stat.kind === 'directory') {
            lease!.open(name, true); await walk(relativeName + '/'); current(); lease!.pop(); continue;
          }
          if (stat.kind !== 'file' || stat.links !== 1) fail('not-regular');
          artifactResourceName(relativeName);
          if (entries.length >= CAPS.files) fail('files');
          const held = lease!.open(name, false), blob = randomUUID() + '.blob';
          const out = fs.openSync(path.join(directory, blob), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
          let offset = 0; const hash = createHash('sha256');
          try {
            for (;;) {
              current();
              const bytes = io.read(held.fd, offset, Math.min(65536, CAPS.snapshotBytes - total + 1));
              current();
              if (!bytes.length) break;
              total += bytes.length;
              if (total > CAPS.snapshotBytes) fail('snapshot-bytes');
              if (this.diskBytes() + bytes.length > this.budget) fail('disk-budget');
              let written = 0;
              while (written < bytes.length) { const count = fs.writeSync(out, bytes, written, bytes.length - written); if (count <= 0) fail('copy'); written += count; this.retained += count; }
              hash.update(bytes); offset += bytes.length;
              await afterChunk(); current();
            }
            if (offset !== held.observation.size || !fs.fstatSync(out).isFile() || fs.fstatSync(out).nlink !== 1) fail('mutation');
            fs.fsyncSync(out);
          } finally { fs.closeSync(out); }
          entries.push({ name: relativeName, blob, bytes: offset, digest: hash.digest('hex') });
          current(); lease!.pop();
        }
      };
      await walk(''); current();
      const previous = this.versions(admission.identity), last = previous[previous.length - 1];
      const contentDigest = digest(JSON.stringify(entries.map(({ name, bytes, digest: hash }) => [name, bytes, hash])));
      // Identical content does not publish another version.
      if (last?.digest === contentDigest) return last;
      const version: AgentArtifactVersion = { ...admission.identity, version: last ? last.version + 1 : 1, title, createdAt: Date.now(), digest: contentDigest, bytes: total, entries };
      this.validate(version);
      const body = Buffer.from(JSON.stringify(version));
      if (this.diskBytes() + body.length > this.budget) fail('disk-budget');
      const seal = path.join(directory, 'pending.json'), out = fs.openSync(seal, 'wx', 0o600);
      try { fs.writeFileSync(out, body); fs.fsyncSync(out); this.retained += body.length; } finally { fs.closeSync(out); }
      current(); fs.renameSync(seal, path.join(directory, 'sealed.json'));
      const rows = this.sealed.get(artifactIdentityKey(admission.identity)) ?? [];
      rows.push({ directory, version }); this.sealed.set(artifactIdentityKey(admission.identity), rows);
      this.identityByDirectory.set(directory, artifactIdentityKey(admission.identity)); published = true;
      return JSON.parse(JSON.stringify(version)) as AgentArtifactVersion;
    } finally {
      try { lease?.close(); }
      finally {
        this.busy = false;
        if (!published && fs.existsSync(directory)) this.removeDirectory(directory);
      }
    }
  }
  read(identity: AgentArtifactIdentity, version: number, name: string, offset = 0, maximum = CAPS.chunkBytes): Buffer {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(maximum) || maximum < 1 || maximum > CAPS.chunkBytes) fail('chunk');
    const resource = this.openResource(identity, version, name);
    try { return resource.read(offset, maximum); } finally { resource.close(); }
  }
  /** One bounded full-resource read/hash per active reader, never per wire chunk. Fresh authority
   * is checked by its view/transfer owner before opening and before each subsequent delivery. */
  openResource(identity: AgentArtifactIdentity, version: number, name: string): AgentArtifactVerifiedResource {
    artifactResourceName(name);
    const row = this.sealed.get(artifactIdentityKey(identity))?.find(item => item.version.version === version);
    const entry = row?.version.entries.find(item => item.name === name);
    if (!row || !entry || entry.bytes > CAPS.snapshotBytes) return fail('unavailable');
    const blob = path.join(row.directory, entry.blob);
    // O_NOFOLLOW covers only the leaf (and is unavailable on Windows). Check
    // private directory replacements and the name-to-descriptor binding too.
    const named = () => {
      if (!fs.lstatSync(this.root).isDirectory() || !fs.lstatSync(row.directory).isDirectory()) fail('sealed-mutation');
      const stat = fs.lstatSync(blob, { bigint: true });
      if (!stat.isFile()) fail('sealed-mutation');
      return stat;
    };
    const original = named();
    const file = fs.openSync(blob, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const before = fs.fstatSync(file, { bigint: true });
      if (original.dev !== before.dev || original.ino !== before.ino || !before.isFile() || before.nlink !== BigInt(1) || before.size !== BigInt(entry.bytes)) fail('sealed-mutation');
      let body: Buffer | undefined = Buffer.alloc(entry.bytes), count = 0;
      while (count < body.length) { const read = fs.readSync(file, body, count, body.length - count, count); if (!read) break; count += read; }
      const extra = Buffer.alloc(1);
      if (count !== entry.bytes || fs.readSync(file, extra, 0, 1, entry.bytes)) fail('sealed-mutation');
      const after = fs.fstatSync(file, { bigint: true });
      const final = named();
      if (final.dev !== after.dev || final.ino !== after.ino) fail('sealed-mutation');
      if (body.length !== entry.bytes || digest(body) !== entry.digest || !after.isFile() || after.nlink !== BigInt(1) || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) fail('sealed-mutation');
      this.options.onVerifiedRead?.(entry.bytes);
      return Object.freeze({
        byteLength: entry.bytes,
        read: (offset: number, maximum: number): Buffer => {
          if (!body) return fail('retired');
          if (!Number.isSafeInteger(offset) || offset < 0 || offset > body.length || !Number.isSafeInteger(maximum) || maximum < 1 || maximum > CAPS.snapshotBytes) return fail('chunk');
          return Buffer.from(body.subarray(offset, Math.min(offset + maximum, body.length)));
        },
        close: () => { body = undefined; },
      });
    } finally { fs.closeSync(file); }
  }
  get retainedBytes(): number { return this.diskBytes(); }
  /** Includes data checkpoints and abandoned crash staging; never assumes successful cleanup. */
  diskBytes(): number {
    let total = 0;
    for (const name of fs.readdirSync(this.root)) {
      const file = path.join(this.root, name), stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) fail('private-storage');
      if (stat.isFile()) { if (stat.nlink !== 1) fail('private-storage'); total += stat.size; }
      else if (stat.isDirectory()) {
        for (const leaf of fs.readdirSync(file)) { const entry = fs.lstatSync(path.join(file, leaf)); if (!entry.isFile() || entry.nlink !== 1 || entry.isSymbolicLink()) fail('private-storage'); total += entry.size; }
      } else fail('private-storage');
    }
    return total;
  }
  /** Deletes one snapshot folder, which may hold only regular, unshared files. */
  private removeDirectory(directory: string): void {
    for (const name of fs.readdirSync(directory)) {
      const file = path.join(directory, name), stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) fail('private-storage');
      fs.unlinkSync(file); this.retained -= stat.size;
    }
    fs.rmdirSync(directory);
  }
  /** Human-only retention control. The manager first closes every affected view. */
  delete(identity: AgentArtifactIdentity): void {
    if (this.busy) fail('busy');
    for (const row of this.sealed.get(artifactIdentityKey(identity)) ?? []) this.removeDirectory(row.directory);
    for (const [directory, owner] of this.unpublished) if (artifactIdentityKey(owner) === artifactIdentityKey(identity)) {
      this.removeDirectory(directory); this.unpublished.delete(directory);
    }
    this.sealed.delete(artifactIdentityKey(identity));
    for (const [directory, key] of this.identityByDirectory) if (key === artifactIdentityKey(identity)) this.identityByDirectory.delete(directory);
  }
}
