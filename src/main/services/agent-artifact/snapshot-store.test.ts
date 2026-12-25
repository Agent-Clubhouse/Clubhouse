import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';

vi.mock('fs', async (original) => { const real = await original<typeof import('fs')>(); return { ...real, default: real }; });
import {
  AGENT_ARTIFACT_WINDOWS_ANCESTOR_ENTRY_CAP,
  AgentArtifactSnapshotStore,
  artifactRelativeName,
  artifactResourceName,
  artifactWindowsSource,
  type SourceIO,
} from './snapshot-store';
import { AGENT_ARTIFACT_CAPS as CAPS, type AgentArtifactIdentity, type AgentArtifactVersion } from '../../../shared/agent-artifact-types';
import type { NativeWindowsStat, NativeWindowsSyscalls } from '../windows-staged-file-io';
const identity: AgentArtifactIdentity = { hostId: 'host', pairingIncarnation: 'local', projectId: 'project', agentId: 'agent', artifactId: 'artifact' };
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
function seedSealedSnapshot(
  storeRoot: string,
  dirName: string,
  overrides: Partial<AgentArtifactVersion> & { files?: Array<{ name: string; content: string; blob?: string }>; skipBlob?: boolean } = {},
): { dir: string; version: AgentArtifactVersion } {
  const dir = path.join(storeRoot, dirName);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const files = overrides.files ?? [{ name: 'index.html', content: '<h1>Seed</h1>' }];
  const entries = files.map((f, idx) => {
    const blob = f.blob ?? `${idx.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000.blob`;
    const buf = Buffer.from(f.content);
    if (!overrides.skipBlob) fs.writeFileSync(path.join(dir, blob), buf, { mode: 0o600 });
    return { name: f.name, blob, bytes: buf.length, digest: sha256(buf) };
  });
  const totalBytes = entries.reduce((sum, e) => sum + e.bytes, 0);
  const manifestEntries = overrides.entries ?? entries;
  const computedDigest = sha256(JSON.stringify(manifestEntries.map(({ name, bytes, digest }) => [name, bytes, digest])));
  const version: AgentArtifactVersion = {
    ...identity,
    version: 1,
    title: 'Seeded',
    createdAt: 1,
    bytes: totalBytes,
    digest: computedDigest,
    ...overrides,
    entries: manifestEntries,
  };
  fs.writeFileSync(path.join(dir, 'sealed.json'), JSON.stringify(version), { mode: 0o600 });
  return { dir, version };
}
let root: string, worktree: string, store: AgentArtifactSnapshotStore;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'agent-artifact-'));
  worktree = path.join(root, 'worktree'); fs.mkdirSync(worktree); fs.mkdirSync(path.join(worktree, 'site'));
  fs.writeFileSync(path.join(worktree, 'site/index.html'), '<h1>Immutable</h1>');
  store = new AgentArtifactSnapshotStore(path.join(root, 'private'));
});
afterEach(() => { vi.restoreAllMocks(); removeTestTempDirSync(root); });
const admit = () => ({ identity, worktree, current: () => {} });

describe('portable source and resource names', () => {
  it('rejects encoded/drive/UNC/ADS/device/dot/Unicode/long aliases and enforces exact path/depth bounds', () => {
    for (const name of ['', '../secret', '/etc/passwd', 'a//b', 'a/./b', 'a/../b', '.hidden', 'a\\b', 'C:/secret', '//host/share', 'x:stream', 'con', 'con.txt', 'prn.js', 'aux', 'nul.css', 'com0.json', 'LPT1', 'name.', 'name ', 'a%2fb', 'a%252fb', 'a\0b', 'e\u0301.css', 'a/'.repeat(16) + 'b', 'x'.repeat(241)]) {
      expect(() => artifactRelativeName(name), name).toThrow('agent-artifact:path');
    }
    expect(() => artifactRelativeName(null as unknown as string)).toThrow('agent-artifact:path');
    // Exact boundaries succeed: 240 bytes and 16 segments.
    expect(artifactRelativeName('x'.repeat(CAPS.pathBytes))).toEqual(['x'.repeat(CAPS.pathBytes)]);
    expect(artifactRelativeName('a/'.repeat(CAPS.depth - 1) + 'b')).toHaveLength(CAPS.depth);
  });

  it('enforces allowed resource MIME extensions and restricts HTML strictly to root index.html', () => {
    for (const allowed of ['index.html', 'app.js', 'mod.mjs', 'style.css', 'data.json', 'a.png', 'a.jpg', 'a.jpeg', 'a.gif', 'a.webp', 'a.ico', 'f.woff', 'f.woff2', 'f.ttf', 'f.otf', 'assets/app.js']) {
      expect(() => artifactResourceName(allowed), allowed).not.toThrow();
    }
    for (const badMime of ['other.html', 'sub/index.html', 'script.svg', 'notes.txt', 'binary.exe', 'noext']) {
      expect(() => artifactResourceName(badMime), badMime).toThrow('agent-artifact:mime');
    }
    expect(() => artifactResourceName('../index.html')).toThrow('agent-artifact:path');
  });
});
// Open-handle directory rename is POSIX-specific; Windows native handle tests own that proof.
describe.skipIf(process.platform === 'win32')('sealed snapshots on POSIX', () => {
  it('copies privately, persists sealed versions, and reuses identical content', async () => {
    const first = await store.snapshot(admit(), 'site', 'Preview');
    const again = await store.snapshot(admit(), 'site', 'Preview'); expect(again.version).toBe(first.version);
    fs.writeFileSync(path.join(worktree, 'site/index.html'), 'changed');
    expect(store.read(identity, 1, 'index.html').toString()).toBe('<h1>Immutable</h1>');
    const second = await store.snapshot(admit(), 'site/index.html', 'Preview'); expect(second.version).toBe(2);
    store = new AgentArtifactSnapshotStore(path.join(root, 'private'));
    expect(store.versions(identity).map(row => row.version)).toEqual([1, 2]);
    expect(() => store.read({ ...identity, agentId: 'other' }, 1, 'index.html')).toThrow();
    expect(() => store.read(identity, 3, 'index.html')).toThrow();
  });
  it('rejects source directory and file symlinks, hardlinks and case aliases', async () => {
    fs.symlinkSync(path.join(worktree, 'site'), path.join(worktree, 'link'));
    await expect(store.snapshot(admit(), 'link', 'Bad')).rejects.toThrow();
    fs.symlinkSync(path.join(worktree, 'site/index.html'), path.join(worktree, 'site/link.json'));
    await expect(store.snapshot(admit(), 'site', 'Bad')).rejects.toThrow(); fs.unlinkSync(path.join(worktree, 'site/link.json'));
    fs.linkSync(path.join(worktree, 'site/index.html'), path.join(worktree, 'site/hard.json'));
    await expect(store.snapshot(admit(), 'site', 'Bad')).rejects.toThrow(); fs.unlinkSync(path.join(worktree, 'site/hard.json'));
    await expect(store.snapshot(admit(), 'Site', 'Bad')).rejects.toThrow();
    expect(store.all()).toEqual([]);
  });
  it('rejects sparse and aggregate bytes beyond 32 MiB without publishing', async () => {
    const sparse = path.join(worktree, 'site/sparse.json'); fs.closeSync(fs.openSync(sparse, 'w')); fs.truncateSync(sparse, CAPS.snapshotBytes + 1);
    await expect(store.snapshot(admit(), 'site', 'Bad')).rejects.toThrow(); expect(store.all()).toEqual([]);
    expect(fs.readdirSync(store.root).filter(name => name.startsWith('snapshot-'))).toEqual([]);
  });
  it('allows exactly 500 files and refuses the next file', { timeout: 60_000 }, async () => {
    for (let i = 0; i < 499; i++) fs.writeFileSync(path.join(worktree, `site/f${i}.json`), '{}');
    expect((await store.snapshot(admit(), 'site', 'Full')).entries).toHaveLength(500);
    fs.writeFileSync(path.join(worktree, 'site/extra.json'), '{}');
    await expect(store.snapshot(admit(), 'site', 'Too many')).rejects.toThrow('files');
    expect(store.versions(identity)).toHaveLength(1);
  });
  it('copies the exact 32 MiB byte boundary and refuses one additional streamed byte', async () => {
    fs.writeFileSync(path.join(worktree, 'site/index.html'), '');
    const file = path.join(worktree, 'site/body.json');
    fs.writeFileSync(file, Buffer.alloc(CAPS.snapshotBytes));
    const full = await store.snapshot(admit(), 'site', 'At cap'); expect(full.bytes).toBe(CAPS.snapshotBytes);
    fs.appendFileSync(file, 'x');
    await expect(store.snapshot(admit(), 'site', 'Over cap')).rejects.toThrow(); expect(store.versions(identity)).toHaveLength(1);
  });
  it('verifies a multi-chunk resource once and slices immutable bytes without more filesystem reads', async () => {
    const verifiedRead = vi.fn();
    store = new AgentArtifactSnapshotStore(path.join(root, 'private'), undefined, { onVerifiedRead: verifiedRead });
    const body = Buffer.alloc(CAPS.chunkBytes * 3 + 7, 65);
    fs.writeFileSync(path.join(worktree, 'site/body.json'), body);
    await store.snapshot(admit(), 'site', 'Chunks');
    expect(verifiedRead).not.toHaveBeenCalled();
    const resource = store.openResource(identity, 1, 'body.json'), chunks: Buffer[] = [];
    try {
      expect(verifiedRead).toHaveBeenCalledExactlyOnceWith(body.length);
      for (let offset = 0; offset < body.length; offset += CAPS.chunkBytes) chunks.push(resource.read(offset, CAPS.chunkBytes));
      expect(Buffer.concat(chunks)).toEqual(body); expect(verifiedRead).toHaveBeenCalledExactlyOnceWith(body.length);
      chunks[0].fill(0); expect(resource.read(0, 1)[0]).toBe(65);
    } finally { resource.close(); }
    expect(() => resource.read(0, 1)).toThrow('retired');
  });
  it('ignores metadata changes outside the selected source while keeping pinned ancestry', async () => {
    const sibling = root + '-neighbor'; let changed = false;
    try {
      const version = await store.snapshot(admit(), 'site', 'Unrelated writes', async () => {
        if (changed) return; changed = true;
        fs.mkdirSync(sibling); // Changes /tmp or its platform equivalent above the pinned worktree.
        fs.mkdirSync(path.join(root, 'unrelated'));
        fs.writeFileSync(path.join(worktree, 'outside-source.json'), '{}');
      });
      expect(version.entries.map(entry => entry.name)).toEqual(['index.html']);
    } finally { fs.rmSync(sibling, { recursive: true, force: true }); }
  });
  it('still rejects selected source directory mutations across copy awaits', async () => {
    let changed = false;
    await expect(store.snapshot(admit(), 'site', 'Changed source', async () => {
      if (changed) return; changed = true;
      fs.mkdirSync(path.join(worktree, 'site/new-directory'));
    })).rejects.toThrow('mutation');
    expect(store.all()).toEqual([]);
  });
  it('rejects worktree ancestor replacement despite relaxed directory metadata checks', async () => {
    let changed = false;
    await expect(store.snapshot(admit(), 'site', 'Swapped worktree', async () => {
      if (changed) return; changed = true;
      fs.renameSync(worktree, path.join(root, 'moved-worktree')); fs.mkdirSync(worktree);
    })).rejects.toThrow('mutation');
    expect(store.all()).toEqual([]);
  });
  it('aborts source mutations and ancestor swaps across copy awaits', async () => {
    let changed = false;
    await expect(store.snapshot(admit(), 'site', 'Bad', async () => {
      if (!changed) { changed = true; fs.writeFileSync(path.join(worktree, 'site/index.html'), 'new'); }
    })).rejects.toThrow('mutation');
    changed = false;
    await expect(store.snapshot(admit(), 'site', 'Bad', async () => {
      if (!changed) { changed = true; fs.renameSync(path.join(worktree, 'site'), path.join(worktree, 'moved')); fs.mkdirSync(path.join(worktree, 'site')); }
    })).rejects.toThrow('mutation'); expect(store.all()).toEqual([]);
  });
  it('refuses retained disk overflow without silently deleting earlier versions', async () => {
    const first = await store.snapshot(admit(), 'site', 'Kept');
    const disk = store.diskBytes();
    expect(store.retainedBytes).toBe(disk);
    store = new AgentArtifactSnapshotStore(path.join(root, 'private'), disk + 10);
    fs.writeFileSync(path.join(worktree, 'site/index.html'), 'new content exceeds remaining budget');
    await expect(store.snapshot(admit(), 'site', 'Refused')).rejects.toThrow('disk-budget');
    expect(store.read(identity, first.version, 'index.html').toString()).toBe('<h1>Immutable</h1>');
    store.delete(identity);
    expect(store.versions(identity)).toEqual([]);
    expect(fs.readdirSync(store.root)).toEqual([]);
    expect(store.diskBytes()).toBe(0);
  });
  it('snapshots cleanly when ancestor directories above and within the worktree have > 1,024 entries', async () => {
    const crowdedParent = path.join(root, 'crowded-parent');
    const nestedWorktree = path.join(crowdedParent, 'worktree');
    const nestedSite = path.join(nestedWorktree, 'nested', 'site');
    fs.mkdirSync(nestedSite, { recursive: true });
    for (let i = 0; i < 1100; i++) {
      fs.closeSync(fs.openSync(path.join(crowdedParent, `p${i}`), 'w'));
      fs.closeSync(fs.openSync(path.join(nestedWorktree, `w${i}`), 'w'));
    }
    fs.writeFileSync(path.join(nestedSite, 'index.html'), '<h1>Crowded</h1>');
    const version = await store.snapshot({ identity, worktree: nestedWorktree, current: () => {} }, 'nested/site', 'Crowded');
    expect(version.entries.map(entry => entry.name)).toEqual(['index.html']);
    expect(store.read(identity, version.version, 'index.html').toString()).toBe('<h1>Crowded</h1>');
  });
  it('still rejects case aliases and symlinks inside crowded ancestor directories (> 1,024 entries)', async () => {
    const crowded = path.join(worktree, 'crowded');
    const target = path.join(crowded, 'site');
    fs.mkdirSync(target, { recursive: true });
    for (let i = 0; i < 1100; i++) fs.closeSync(fs.openSync(path.join(crowded, `s${i}`), 'w'));
    fs.writeFileSync(path.join(target, 'index.html'), '<h1>Safe</h1>');
    fs.symlinkSync(target, path.join(crowded, 'link'));
    await expect(store.snapshot(admit(), 'crowded/Site', 'Bad case')).rejects.toThrow('agent-artifact:alias');
    await expect(store.snapshot(admit(), 'crowded/link', 'Bad link')).rejects.toThrow('agent-artifact:not-regular');
    expect(store.all()).toEqual([]);
  });
  it('still rejects directories inside the artifact with > 500 or > 1,024 entries using agent-artifact:files', async () => {
    const inside = path.join(worktree, 'site', 'many');
    fs.mkdirSync(inside, { recursive: true });
    // 501 empty subdirs passes darwinSource.names (cap 1,024) and hits walk()'s names.length > CAPS.files (500).
    for (let i = 0; i < CAPS.files + 1; i++) fs.mkdirSync(path.join(inside, `d${i}`));
    await expect(store.snapshot(admit(), 'site', 'Over 500 entries in one dir')).rejects.toThrow('agent-artifact:files');
    // 1,025 entries hits darwinSource.names()'s ARTIFACT_DIRECTORY_ENTRY_CAP (1,024).
    for (let i = CAPS.files + 1; i < 1025; i++) fs.closeSync(fs.openSync(path.join(inside, `f${i}.json`), 'w'));
    await expect(store.snapshot(admit(), 'site', 'Too many inside')).rejects.toThrow('agent-artifact:files');
    expect(store.all()).toEqual([]);
  });
  it('fails closed with agent-artifact:ancestor-entries when an ancestor exceeds the ancestor safety cap', async () => {
    // Pick the temp root with fewer entries along its ancestry so an overcrowded host $TMPDIR
    // cannot trip ancestorEntryCap before reaching our controlled `capped` directory.
    const maxAncestryEntries = (dir: string): number => {
      let max = 0, cur = fs.realpathSync(dir);
      for (;;) {
        max = Math.max(max, fs.readdirSync(cur).length);
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      return max;
    };
    const candidates = [os.tmpdir(), '/tmp'].filter(d => fs.existsSync(d));
    const bestBase = candidates.sort((a, b) => maxAncestryEntries(a) - maxAncestryEntries(b))[0];
    const outerMax = maxAncestryEntries(bestBase);
    const siblings = Math.max(1100, outerMax + 25);
    const localRoot = fs.mkdtempSync(path.join(fs.realpathSync(bestBase), 'agent-artifact-cap-'));
    try {
      const localWt = path.join(localRoot, 'worktree');
      const crowded = path.join(localWt, 'capped');
      const target = path.join(crowded, 'site');
      fs.mkdirSync(target, { recursive: true });
      for (let i = 0; i < siblings; i++) fs.closeSync(fs.openSync(path.join(crowded, `e${i}`), 'w'));
      fs.writeFileSync(path.join(target, 'index.html'), '<h1>Boundary</h1>');
      // `siblings` files + 'site' = siblings + 1 entries in `capped`.
      const tighter = new AgentArtifactSnapshotStore(path.join(localRoot, 'private-tight'), undefined, { ancestorEntryCap: siblings });
      await expect(tighter.snapshot({ identity, worktree: localWt, current: () => {} }, 'capped/site', 'Over ancestor cap')).rejects.toThrow('agent-artifact:ancestor-entries');
      expect(tighter.all()).toEqual([]);
      const exact = new AgentArtifactSnapshotStore(path.join(localRoot, 'private-exact'), undefined, { ancestorEntryCap: siblings + 1 });
      const version = await exact.snapshot({ identity, worktree: localWt, current: () => {} }, 'capped/site', 'At ancestor cap');
      expect(exact.read(identity, version.version, 'index.html').toString()).toBe('<h1>Boundary</h1>');
    } finally {
      removeTestTempDirSync(localRoot);
    }
  });
  it('enforces private 0o700/0o600 storage permissions, rejects symlinked worktree root, and handles nested subdirs', async () => {
    fs.mkdirSync(path.join(worktree, 'site', 'assets'));
    fs.writeFileSync(path.join(worktree, 'site', 'assets', 'app.js'), 'console.log(1);');
    const version = await store.snapshot(admit(), 'site', 'Nested');
    expect(version.entries.map(e => e.name)).toEqual(['assets/app.js', 'index.html']);
    expect(store.read(identity, version.version, 'assets/app.js').toString()).toBe('console.log(1);');

    // Verify private directory (0o700) and file (0o600) modes on snapshot storage.
    const snapDirName = fs.readdirSync(store.root).find(n => n.startsWith('snapshot-'))!;
    const snapDir = path.join(store.root, snapDirName);
    expect(fs.lstatSync(snapDir).mode & 0o777).toBe(0o700);
    for (const file of fs.readdirSync(snapDir)) {
      expect(fs.lstatSync(path.join(snapDir, file)).mode & 0o777).toBe(0o600);
    }

    // Symlinked worktree path is refused by darwinSource (or SourceLease on Linux).
    const linkedWt = path.join(root, 'wt-link');
    fs.symlinkSync(worktree, linkedWt);
    await expect(store.snapshot({ identity, worktree: linkedWt, current: () => {} }, 'site', 'Linked')).rejects.toThrow();

    // Private root with group/other permissions fails closed on reload.
    fs.chmodSync(store.root, 0o755);
    try {
      expect(() => new AgentArtifactSnapshotStore(path.join(root, 'private'))).toThrow('agent-artifact:private-storage');
    } finally {
      fs.chmodSync(store.root, 0o700);
    }

    // Symlinked private root fails closed on reload.
    const altBase = path.join(root, 'alt-base');
    fs.mkdirSync(altBase);
    fs.symlinkSync(store.root, path.join(altBase, 'agent-artifacts'));
    expect(() => new AgentArtifactSnapshotStore(altBase)).toThrow('agent-artifact:private-storage');

    // Non-file/non-dir entry (FIFO) inside store.root fails diskBytes().
    const fifo = path.join(store.root, 'pipe');
    execFileSync('mkfifo', [fifo]);
    try {
      expect(() => store.diskBytes()).toThrow('agent-artifact:private-storage');
    } finally {
      fs.unlinkSync(fifo);
    }
  });
});

interface MockWinNode {
  kind: 'directory' | 'file' | 'other';
  identity: string;
  witness: string;
  entries?: string[];
  children?: Map<string, MockWinNode>;
  content?: Buffer;
  reparseTag?: number;
  attributes?: number;
  links?: number;
  primaryNameOverride?: string;
  extrasOverride?: Partial<{ eaBytes: number; shortName: string; objectId: boolean; primaryName: string | undefined; requestedPrimary: boolean }>;
  streamsOverride?: { complete: boolean; names: readonly string[] };
  readDirectoryError?: NodeJS.ErrnoException;
  onRead?: () => Buffer | undefined;
}

function createMockWindowsSyscalls(
  tree: MockWinNode,
  mode: 'native-e2big' | 'truncate' = 'native-e2big',
): { sys: NativeWindowsSyscalls; readDirectoryCalls: Array<{ handle: number; maximum: number }>; openHandles: Set<number> } {
  let nextHandle = 1;
  const openHandles = new Map<number, { node: MockWinNode; name: string }>();
  const readDirectoryCalls: Array<{ handle: number; maximum: number }> = [];
  const toStat = (node: MockWinNode): NativeWindowsStat => ({
    volume: '1', fileId: node.identity, identity: node.identity, witness: node.witness,
    kind: node.kind, links: node.links ?? 1, size: node.content?.length ?? 0,
    attributes: node.attributes ?? (node.kind === 'directory' ? 0x10 : 0x80),
    reparseTag: node.reparseTag ?? 0,
    times: { creation: '1', access: '1', write: '1', change: '1' },
    nodeDev: '1', nodeIno: node.identity, mtimeMs: 1, ctimeMs: 1, atimeMs: 1, birthtimeMs: 1,
    owned: true, privateAccess: true, safeParent: true,
  });
  const resolveChild = (parent: MockWinNode, name: string): { actualName: string; node: MockWinNode } => {
    const exact = parent.children?.get(name);
    if (exact) return { actualName: name, node: exact };
    // Simulate NTFS case-insensitive lookup when exact spelling differs.
    const lowered = name.toLowerCase();
    for (const [key, child] of parent.children ?? []) {
      if (key.toLowerCase() === lowered) return { actualName: key, node: child };
    }
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  };
  const sys = {
    openRoot: (_rootName: string) => {
      const handle = nextHandle++;
      openHandles.set(handle, { node: tree, name: 'C:\\' });
      return handle;
    },
    openRelative: (parentHandle: number, name: string) => {
      const parent = openHandles.get(parentHandle);
      if (!parent) throw Object.assign(new Error('retired_handle'), { code: 'EINVAL' });
      const { actualName, node } = resolveChild(parent.node, name);
      const handle = nextHandle++;
      openHandles.set(handle, { node, name: node.primaryNameOverride ?? actualName });
      return handle;
    },
    close: (handle: number) => { openHandles.delete(handle); },
    stat: (handle: number) => {
      const entry = openHandles.get(handle);
      if (!entry) throw Object.assign(new Error('retired_handle'), { code: 'EINVAL' });
      return toStat(entry.node);
    },
    statRelative: (parentHandle: number, name: string) => {
      const parent = openHandles.get(parentHandle);
      if (!parent) throw Object.assign(new Error('retired_handle'), { code: 'EINVAL' });
      return toStat(resolveChild(parent.node, name).node);
    },
    extras: (handle: number) => {
      const entry = openHandles.get(handle);
      if (!entry) throw Object.assign(new Error('retired_handle'), { code: 'EINVAL' });
      return { eaBytes: 0, shortName: '', objectId: false, primaryName: entry.name, requestedPrimary: true, ...entry.node.extrasOverride };
    },
    streams: (handle: number) => {
      const entry = openHandles.get(handle);
      return entry?.node.streamsOverride ?? { complete: true, names: ['::$DATA'] };
    },
    readDirectory: (handle: number, maximum: number) => {
      readDirectoryCalls.push({ handle, maximum });
      // Mirrors native/large-file-save/src/windows.cc: integer(env, a[1], 4096)
      if (mode === 'native-e2big' && (!Number.isSafeInteger(maximum) || maximum < 0 || maximum > 4096)) {
        throw Object.assign(new Error('native_integer'), { code: 'EINVAL' });
      }
      const entry = openHandles.get(handle);
      if (!entry || entry.node.kind !== 'directory') throw Object.assign(new Error('ENOTDIR'), { code: 'ENOTDIR' });
      if (entry.node.readDirectoryError) throw entry.node.readDirectoryError;
      const entries = entry.node.entries ?? [...(entry.node.children?.keys() ?? [])];
      if (mode === 'truncate') return entries.slice(0, maximum);
      if (entries.length > maximum) throw Object.assign(new Error('directory_size'), { code: 'E2BIG' });
      return [...entries];
    },
    read: (handle: number, offset: number, maximum: number) => {
      const entry = openHandles.get(handle);
      if (entry?.node.onRead) {
        const custom = entry.node.onRead();
        if (custom !== undefined) return custom;
      }
      if (!entry?.node.content) return Buffer.alloc(0);
      return Buffer.from(entry.node.content.subarray(offset, offset + maximum));
    },
  } as unknown as NativeWindowsSyscalls;
  return {
    sys,
    readDirectoryCalls,
    get openHandles() { return new Set(openHandles.keys()); },
  };
}

function mockDir(id: string, children: Record<string, MockWinNode>, extraEntries?: string[], extras?: Partial<MockWinNode>): MockWinNode {
  const map = new Map(Object.entries(children));
  return { kind: 'directory', identity: id, witness: `w:${id}`, children: map, entries: extraEntries ?? [...map.keys()], ...extras };
}
function mockFile(id: string, content: string, extras?: Partial<MockWinNode>): MockWinNode {
  return { kind: 'file', identity: id, witness: `w:${id}`, content: Buffer.from(content), ...extras };
}

describe('Windows ancestor directory handling (mocked NativeWindowsSyscalls)', () => {
  it('snapshots cleanly with > 1,024 entries in ancestors above and inside workspace without exceeding windows.cc ceiling', async () => {
    const site = mockDir('site', { 'index.html': mockFile('idx', '<h1>Windows Crowded</h1>') });
    const sub = mockDir('sub', { site });
    const worktreeSiblings = Array.from({ length: 1500 }, (_, i) => `w${i}`);
    const wsNode = mockDir('ws', { sub }, [...worktreeSiblings, 'sub']);
    const tempSiblings = Array.from({ length: 1500 }, (_, i) => `t${i}`);
    // Place 'worktree' AFTER entry 1,025 so any truncation at 1,025 would fail.
    const temp = mockDir('temp', { worktree: wsNode }, [...tempSiblings, 'worktree']);
    const drive = mockDir('drive', { Temp: temp });
    const mock = createMockWindowsSyscalls(drive, 'native-e2big');

    const namesCalledOn: number[] = [];
    const verifyCalledOn: Array<{ fd: number; name: string }> = [];
    const winStore = new AgentArtifactSnapshotStore(path.join(root, 'private-win'), undefined, {
      sourceIO: () => {
        const io = artifactWindowsSource(mock.sys);
        const wrapped: SourceIO = {
          ...io,
          names: fd => { namesCalledOn.push(fd); return io.names(fd); },
          verifyAncestorEntry: (fd, name) => { verifyCalledOn.push({ fd, name }); return io.verifyAncestorEntry(fd, name); },
        };
        return wrapped;
      },
    });
    const version = await winStore.snapshot({ identity, worktree: 'C:\\Temp\\worktree', current: () => {} }, 'sub/site', 'Win Crowded');
    expect(winStore.read(identity, version.version, 'index.html').toString()).toBe('<h1>Windows Crowded</h1>');
    expect(mock.readDirectoryCalls.every(call => call.maximum <= 4096)).toBe(true);
    expect(verifyCalledOn.map(call => call.name)).toEqual(['Temp', 'worktree', 'sub', 'site']);
    // Ancestor handles never invoke `names()`; only the pinned artifact root invokes `names()`.
    const ancestorFds = new Set(verifyCalledOn.map(call => call.fd));
    expect(namesCalledOn.length).toBeGreaterThan(0);
    expect(namesCalledOn.every(fd => !ancestorFds.has(fd))).toBe(true);
    expect(mock.openHandles.size).toBe(0);
  });

  it('rejects case and Unicode NFC/NFD alias collisions and primaryName mismatches in crowded Windows ancestors', async () => {
    const site = mockDir('site', { 'index.html': mockFile('idx', '<h1>Blocked</h1>') });
    const siblings = Array.from({ length: 1200 }, (_, i) => `s${i}`);

    // 1) Case collision in a > 1,024-entry ancestor (collision placed after entry 1,200).
    const caseTree = mockDir('drive', {
      Temp: mockDir('temp', { worktree: mockDir('ws', { site }) }, ['worktree', ...siblings, 'Worktree']),
    });
    const caseMock = createMockWindowsSyscalls(caseTree, 'native-e2big');
    const caseStore = new AgentArtifactSnapshotStore(path.join(root, 'private-win-case'), undefined, {
      sourceIO: () => artifactWindowsSource(caseMock.sys),
    });
    await expect(caseStore.snapshot({ identity, worktree: 'C:\\Temp\\worktree', current: () => {} }, 'site', 'Case')).rejects.toThrow('agent-artifact:alias');
    expect(caseMock.openHandles.size).toBe(0);

    // 2) Unicode NFC vs NFD collision in a > 1,024-entry ancestor.
    const nfc = 'caf\u00e9';
    const nfd = 'cafe\u0301';
    const nfcTree = mockDir('drive', {
      Temp: mockDir('temp', { [nfc]: mockDir('ws', { site }) }, [nfc, ...siblings, nfd]),
    });
    const nfcMock = createMockWindowsSyscalls(nfcTree, 'native-e2big');
    const nfcStore = new AgentArtifactSnapshotStore(path.join(root, 'private-win-nfc'), undefined, {
      sourceIO: () => artifactWindowsSource(nfcMock.sys),
    });
    await expect(nfcStore.snapshot({ identity, worktree: `C:\\Temp\\${nfc}`, current: () => {} }, 'site', 'NFC')).rejects.toThrow('agent-artifact:alias');
    expect(nfcMock.openHandles.size).toBe(0);

    // 3) extras.primaryName mismatch even when requestedPrimary is true (case-insensitive CompareStringOrdinal).
    const primaryTree = mockDir('drive', {
      Temp: mockDir('temp', { worktree: mockDir('ws', { site }, undefined, { primaryNameOverride: 'Worktree' }) }, [...siblings, 'worktree']),
    });
    const primaryMock = createMockWindowsSyscalls(primaryTree, 'native-e2big');
    const primaryStore = new AgentArtifactSnapshotStore(path.join(root, 'private-win-primary'), undefined, {
      sourceIO: () => artifactWindowsSource(primaryMock.sys),
    });
    await expect(primaryStore.snapshot({ identity, worktree: 'C:\\Temp\\worktree', current: () => {} }, 'site', 'Primary')).rejects.toThrow('agent-artifact:alias');
    expect(primaryMock.openHandles.size).toBe(0);
  });

  it('rejects reparse points in crowded Windows ancestors and enforces CAPS.files inside the artifact', async () => {
    const site = mockDir('site', { 'index.html': mockFile('idx', '<h1>Test</h1>') });
    const siblings = Array.from({ length: 1200 }, (_, i) => `s${i}`);

    // Reparse point / junction in crowded ancestor.
    const reparseTree = mockDir('drive', {
      Temp: mockDir('temp', {
        worktree: mockDir('ws', { site }, undefined, { attributes: 0x410, reparseTag: 0xa0000003 }),
      }, [...siblings, 'worktree']),
    });
    const reparseMock = createMockWindowsSyscalls(reparseTree, 'native-e2big');
    const reparseStore = new AgentArtifactSnapshotStore(path.join(root, 'private-win-reparse'), undefined, {
      sourceIO: () => artifactWindowsSource(reparseMock.sys),
    });
    await expect(reparseStore.snapshot({ identity, worktree: 'C:\\Temp\\worktree', current: () => {} }, 'site', 'Reparse')).rejects.toThrow('agent-artifact:not-regular');
    expect(reparseMock.openHandles.size).toBe(0);

    // > CAPS.files (501 and 1,100 -> E2BIG) inside the artifact still fails with agent-artifact:files.
    for (const count of [CAPS.files + 1, 1100]) {
      const files: Record<string, MockWinNode> = { 'index.html': mockFile('idx', '<h1>Many</h1>') };
      for (let i = 0; i < count - 1; i++) files[`f${i}.json`] = mockFile(`f${i}`, '{}');
      const fullTree = mockDir('drive', {
        Temp: mockDir('temp', { worktree: mockDir('ws', { site: mockDir('site', files) }) }, [...siblings, 'worktree']),
      });
      const fullMock = createMockWindowsSyscalls(fullTree, 'native-e2big');
      const fullStore = new AgentArtifactSnapshotStore(path.join(root, `private-win-files-${count}`), undefined, {
        sourceIO: () => artifactWindowsSource(fullMock.sys),
      });
      await expect(fullStore.snapshot({ identity, worktree: 'C:\\Temp\\worktree', current: () => {} }, 'site', 'Too many')).rejects.toThrow('agent-artifact:files');
      expect(fullMock.openHandles.size).toBe(0);
    }
  });

  it('fails closed with agent-artifact:ancestor-entries at the Windows ancestor cap on both native E2BIG and truncating reads', async () => {
    const site = mockDir('site', { 'index.html': mockFile('idx', '<h1>Cap</h1>') });
    const ws = mockDir('ws', { site });

    // Exact Windows boundary (4,095 entries = 4,094 siblings + 'worktree') succeeds.
    const atCap = mockDir('drive', {
      Temp: mockDir('temp', { worktree: ws }, [...Array.from({ length: AGENT_ARTIFACT_WINDOWS_ANCESTOR_ENTRY_CAP - 1 }, (_, i) => `e${i}`), 'worktree']),
    });
    const atCapMock = createMockWindowsSyscalls(atCap, 'native-e2big');
    const atCapStore = new AgentArtifactSnapshotStore(path.join(root, 'private-win-at-cap'), undefined, {
      sourceIO: () => artifactWindowsSource(atCapMock.sys),
    });
    const ok = await atCapStore.snapshot({ identity, worktree: 'C:\\Temp\\worktree', current: () => {} }, 'site', 'At Win Cap');
    expect(atCapStore.read(identity, ok.version, 'index.html').toString()).toBe('<h1>Cap</h1>');

    // 4,096 entries (returned length > 4,095) fails closed with agent-artifact:ancestor-entries.
    const oneOver = mockDir('drive', {
      Temp: mockDir('temp', { worktree: ws }, [...Array.from({ length: AGENT_ARTIFACT_WINDOWS_ANCESTOR_ENTRY_CAP }, (_, i) => `e${i}`), 'worktree']),
    });
    const oneOverMock = createMockWindowsSyscalls(oneOver, 'native-e2big');
    const oneOverStore = new AgentArtifactSnapshotStore(path.join(root, 'private-win-one-over'), undefined, {
      sourceIO: () => artifactWindowsSource(oneOverMock.sys),
    });
    await expect(oneOverStore.snapshot({ identity, worktree: 'C:\\Temp\\worktree', current: () => {} }, 'site', 'One Over')).rejects.toThrow('agent-artifact:ancestor-entries');

    // 4,200 entries (native windows.cc throws E2BIG) fails closed with agent-artifact:ancestor-entries.
    const nativeE2Big = mockDir('drive', {
      Temp: mockDir('temp', { worktree: ws }, [...Array.from({ length: 4200 }, (_, i) => `e${i}`), 'worktree']),
    });
    const e2bigMock = createMockWindowsSyscalls(nativeE2Big, 'native-e2big');
    const e2bigStore = new AgentArtifactSnapshotStore(path.join(root, 'private-win-e2big'), undefined, {
      sourceIO: () => artifactWindowsSource(e2bigMock.sys),
    });
    await expect(e2bigStore.snapshot({ identity, worktree: 'C:\\Temp\\worktree', current: () => {} }, 'site', 'E2BIG')).rejects.toThrow('agent-artifact:ancestor-entries');

    // Truncating readDirectory where target sits after truncation point fails with ancestor-entries (NOT false alias).
    const truncAfter = mockDir('drive', {
      Temp: mockDir('temp', { worktree: ws }, [...Array.from({ length: 5000 }, (_, i) => `e${i}`), 'worktree']),
    });
    const truncAfterMock = createMockWindowsSyscalls(truncAfter, 'truncate');
    const truncAfterStore = new AgentArtifactSnapshotStore(path.join(root, 'private-win-trunc-after'), undefined, {
      sourceIO: () => artifactWindowsSource(truncAfterMock.sys),
    });
    await expect(truncAfterStore.snapshot({ identity, worktree: 'C:\\Temp\\worktree', current: () => {} }, 'site', 'Trunc After')).rejects.toThrow('agent-artifact:ancestor-entries');

    // Truncating readDirectory where target is entry 0 and colliding alias sits after truncation point STILL fails closed with ancestor-entries.
    const truncCollision = mockDir('drive', {
      Temp: mockDir('temp', { worktree: ws }, ['worktree', ...Array.from({ length: 5000 }, (_, i) => `e${i}`), 'Worktree']),
    });
    const truncCollisionMock = createMockWindowsSyscalls(truncCollision, 'truncate');
    const truncCollisionStore = new AgentArtifactSnapshotStore(path.join(root, 'private-win-trunc-collision'), undefined, {
      sourceIO: () => artifactWindowsSource(truncCollisionMock.sys),
    });
    await expect(truncCollisionStore.snapshot({ identity, worktree: 'C:\\Temp\\worktree', current: () => {} }, 'site', 'Trunc Collision')).rejects.toThrow('agent-artifact:ancestor-entries');
  });

  it('rejects missing native syscalls, invalid ancestorEntryCap, reparse flags individually, extras/ADS anomalies, and non-E2BIG errors', async () => {
    expect(() => artifactWindowsSource(undefined)).toThrow('agent-artifact:native-no-follow-unavailable');

    const baseTree = () => mockDir('drive', { Temp: mockDir('temp', { worktree: mockDir('ws', { site: mockDir('site', { 'index.html': mockFile('idx', '<h1>Ok</h1>') }) }) }) });
    const dummyMock = createMockWindowsSyscalls(baseTree());
    for (const badCap of [0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => artifactWindowsSource(dummyMock.sys, { ancestorEntryCap: badCap })).toThrow('agent-artifact:ancestor-entries');
    }
    // ancestorEntryCap === 1 is valid (exact lower bound).
    const capOneMock = createMockWindowsSyscalls(baseTree());
    const capOneStore = new AgentArtifactSnapshotStore(path.join(root, 'private-win-cap1'), undefined, {
      sourceIO: () => artifactWindowsSource(capOneMock.sys, { ancestorEntryCap: 1 }),
    });
    await expect(capOneStore.snapshot({ identity, worktree: 'C:\\Temp\\worktree', current: () => {} }, 'site', 'Cap 1')).resolves.toMatchObject({ version: 1 });
    expect(capOneMock.openHandles.size).toBe(0);

    // Reparse tag alone (without 0x400 attribute bit) AND 0x400 attribute alone (without reparseTag) both fail.
    for (const [label, nodeOpts] of [
      ['reparseTag-only', { attributes: 0x10, reparseTag: 0xa0000003 }],
      ['attr-bit-only', { attributes: 0x410, reparseTag: 0 }],
    ] as const) {
      const t = mockDir('drive', {
        Temp: mockDir('temp', { worktree: mockDir('ws', { site: mockDir('site', { 'index.html': mockFile('idx', '<h1>x</h1>') }) }, undefined, nodeOpts) }),
      });
      const m = createMockWindowsSyscalls(t);
      const s = new AgentArtifactSnapshotStore(path.join(root, `private-win-${label}`), undefined, { sourceIO: () => artifactWindowsSource(m.sys) });
      await expect(s.snapshot({ identity, worktree: 'C:\\Temp\\worktree', current: () => {} }, 'site', label)).rejects.toThrow('agent-artifact:not-regular');
      expect(m.openHandles.size).toBe(0);
    }

    // Extras anomalies on child handles: !requestedPrimary, shortName, objectId, eaBytes.
    for (const [label, extrasOverride] of [
      ['no-primary', { requestedPrimary: false }],
      ['short-name', { shortName: 'WORKTR~1' }],
      ['object-id', { objectId: true }],
      ['ea-bytes', { eaBytes: 16 }],
    ] as const) {
      const t = mockDir('drive', {
        Temp: mockDir('temp', { worktree: mockDir('ws', { site: mockDir('site', { 'index.html': mockFile('idx', '<h1>x</h1>') }) }, undefined, { extrasOverride }) }),
      });
      const m = createMockWindowsSyscalls(t);
      const s = new AgentArtifactSnapshotStore(path.join(root, `private-win-extras-${label}`), undefined, { sourceIO: () => artifactWindowsSource(m.sys) });
      await expect(s.snapshot({ identity, worktree: 'C:\\Temp\\worktree', current: () => {} }, 'site', label)).rejects.toThrow('agent-artifact:alias');
      expect(m.openHandles.size).toBe(0);
    }

    // File stream anomalies: incomplete stream list and alternate data streams (ADS).
    for (const [label, streamsOverride] of [
      ['incomplete-streams', { complete: false, names: ['::$DATA'] }],
      ['ads-stream', { complete: true, names: ['::$DATA', ':Zone.Identifier:$DATA'] }],
    ] as const) {
      const t = mockDir('drive', {
        Temp: mockDir('temp', { worktree: mockDir('ws', { site: mockDir('site', { 'index.html': mockFile('idx', '<h1>x</h1>', { streamsOverride }) }) }) }),
      });
      const m = createMockWindowsSyscalls(t);
      const s = new AgentArtifactSnapshotStore(path.join(root, `private-win-streams-${label}`), undefined, { sourceIO: () => artifactWindowsSource(m.sys) });
      await expect(s.snapshot({ identity, worktree: 'C:\\Temp\\worktree', current: () => {} }, 'site', label)).rejects.toThrow('agent-artifact:alias');
      expect(m.openHandles.size).toBe(0);
    }

    // Non-E2BIG readDirectory errors propagate directly instead of turning into files/ancestor-entries.
    const eacces = Object.assign(new Error('denied'), { code: 'EACCES' });
    const ancErrTree = mockDir('drive', { Temp: mockDir('temp', { worktree: mockDir('ws', { site: mockDir('site', {}) }) }, undefined, { readDirectoryError: eacces }) });
    const ancErrMock = createMockWindowsSyscalls(ancErrTree);
    const ancErrStore = new AgentArtifactSnapshotStore(path.join(root, 'private-win-anc-err'), undefined, { sourceIO: () => artifactWindowsSource(ancErrMock.sys) });
    await expect(ancErrStore.snapshot({ identity, worktree: 'C:\\Temp\\worktree', current: () => {} }, 'site', 'Err')).rejects.toThrow('denied');
    expect(ancErrMock.openHandles.size).toBe(0);

    const artErrTree = mockDir('drive', { Temp: mockDir('temp', { worktree: mockDir('ws', { site: mockDir('site', {}, undefined, { readDirectoryError: eacces }) }) }) });
    const artErrMock = createMockWindowsSyscalls(artErrTree);
    const artErrStore = new AgentArtifactSnapshotStore(path.join(root, 'private-win-art-err'), undefined, { sourceIO: () => artifactWindowsSource(artErrMock.sys) });
    await expect(artErrStore.snapshot({ identity, worktree: 'C:\\Temp\\worktree', current: () => {} }, 'site', 'Err')).rejects.toThrow('denied');
    expect(artErrMock.openHandles.size).toBe(0);

    // Invalid Windows root paths rejected by SourceLease constructor.
    for (const badRoot of ['relative\\path', 'C:\\Temp\\..\\worktree', 'C:\\Temp\0\\worktree', '\\\\server\\share\\wt', '\\Temp\\worktree']) {
      const m = createMockWindowsSyscalls(baseTree());
      const s = new AgentArtifactSnapshotStore(path.join(root, 'private-win-badroot'), undefined, { sourceIO: () => artifactWindowsSource(m.sys) });
      await expect(s.snapshot({ identity, worktree: badRoot, current: () => {} }, 'site', 'BadRoot')).rejects.toThrow('agent-artifact:root');
      expect(m.openHandles.size).toBe(0);
    }
  });

  it('enforces walk caps (scanned > 1024, entries >= 500 across subdirs, case/NFC aliases, MIME, truncation, strict subdir witness)', async () => {
    const okTree = () => mockDir('drive', { Temp: mockDir('temp', { worktree: mockDir('ws', { site: mockDir('site', { 'index.html': mockFile('i', '<h1>x</h1>') }) }) }) });
    const runWin = (dirSuffix: string, tree: MockWinNode, budget?: number, title = 'Walk', admissionOverrides?: Partial<{ current(): void }>) => {
      const m = createMockWindowsSyscalls(tree);
      const s = new AgentArtifactSnapshotStore(path.join(root, dirSuffix), budget, { sourceIO: () => artifactWindowsSource(m.sys) });
      return { s, m, run: (rel = 'site', afterChunk?: () => Promise<void>) => s.snapshot({ identity, worktree: 'C:\\Temp\\worktree', current: () => {}, ...admissionOverrides }, rel, title, afterChunk) };
    };

    // 1) Case alias collision INSIDE artifact directory.
    const caseInside = mockDir('drive', { Temp: mockDir('temp', { worktree: mockDir('ws', { site: mockDir('site', { 'index.html': mockFile('i', '<h1>x</h1>'), 'app.js': mockFile('a', '1'), 'App.js': mockFile('A', '2') }) }) }) });
    await expect(runWin('p-case-inside', caseInside).run()).rejects.toThrow('agent-artifact:alias');

    // 2) Disallowed MIME inside artifact (nested index.html and .txt).
    const badMime = mockDir('drive', { Temp: mockDir('temp', { worktree: mockDir('ws', { site: mockDir('site', { 'index.html': mockFile('i', '<h1>x</h1>'), 'sub': mockDir('sub', { 'index.html': mockFile('i2', '<h1>y</h1>') }) }) }) }) });
    await expect(runWin('p-bad-mime', badMime).run()).rejects.toThrow('agent-artifact:mime');

    // 3) Hard-linked file or non-regular entry inside artifact.
    const hardFile = mockDir('drive', { Temp: mockDir('temp', { worktree: mockDir('ws', { site: mockDir('site', { 'index.html': mockFile('i', '<h1>x</h1>', { links: 2 }) }) }) }) });
    await expect(runWin('p-hard-file', hardFile).run()).rejects.toThrow('agent-artifact:not-regular');

    // 4) Exact 1024 scanned directory entries succeeds; 1025 triggers scanned > 1024 cap.
    //    Also > 500 sibling entries (even empty subdirs) in a single directory fails upfront via names.length > CAPS.files.
    const singleDirMany: Record<string, MockWinNode> = { 'index.html': mockFile('i', '<h1>x</h1>') };
    for (let i = 0; i < CAPS.files; i++) singleDirMany[`d${i}`] = mockDir(`d${i}`, {});
    await expect(runWin('p-single-dir-501', mockDir('drive', { Temp: mockDir('temp', { worktree: mockDir('ws', { site: mockDir('site', singleDirMany) }) }) })).run()).rejects.toThrow('agent-artifact:files');

    const mkScannedTree = (extra: number) => {
      const dirs: Record<string, MockWinNode> = { 'index.html': mockFile('i', '<h1>x</h1>') };
      // 1 index.html + 3 group dirs + (340 + 340 + 340 + extra) empty subdirs = 1024 + extra scanned entries
      for (let g = 0; g < 3; g++) {
        const grp: Record<string, MockWinNode> = {};
        const count = 340 + (g === 2 ? extra : 0);
        for (let j = 0; j < count; j++) grp[`e${j}`] = mockDir(`g${g}_${j}`, {});
        dirs[`g${g}`] = mockDir(`g${g}`, grp);
      }
      return mockDir('drive', { Temp: mockDir('temp', { worktree: mockDir('ws', { site: mockDir('site', dirs) }) }) });
    };
    await expect(runWin('p-scanned-1024', mkScannedTree(0)).run()).resolves.toMatchObject({ version: 1 });
    await expect(runWin('p-scanned-1025', mkScannedTree(1)).run()).rejects.toThrow('agent-artifact:files');

    // 5) TOCTOU swap between statRelative (named) and openRelative (child) in SourceLease.open, and named mismatch in SourceLease.current.
    for (const [label, mutateOpen] of [
      ['open-id-swap', (st: NativeWindowsStat) => ({ ...st, identity: 'swapped-id' })],
      ['open-witness-swap', (st: NativeWindowsStat) => ({ ...st, witness: 'w:swapped' })],
    ] as const) {
      const base = okTree();
      const m = createMockWindowsSyscalls(base);
      const origStat = m.sys.stat;
      let calls = 0;
      const wrappedSys = {
        ...m.sys,
        stat: (h: number) => {
          const st = origStat(h);
          if (st.identity === 'i' && ++calls === 1) return mutateOpen(st);
          return st;
        },
      } as NativeWindowsSyscalls;
      const s = new AgentArtifactSnapshotStore(path.join(root, `p-${label}`), undefined, { sourceIO: () => artifactWindowsSource(wrappedSys) });
      await expect(s.snapshot({ identity, worktree: 'C:\\Temp\\worktree', current: () => {} }, 'site', label)).rejects.toThrow('agent-artifact:mutation');
      expect(m.openHandles.size).toBe(0);
    }

    // Named entry replaced under parent while held fd stat stays unchanged (caught by SourceLease.current()).
    {
      const base = okTree();
      const m = createMockWindowsSyscalls(base);
      const origStatRel = m.sys.statRelative;
      let swapNamed = false;
      const wrappedSys = {
        ...m.sys,
        statRelative: (parent: number, name: string) => {
          const st = origStatRel(parent, name);
          if (swapNamed && name === 'index.html') return { ...st, identity: 'replaced-at-parent' };
          return st;
        },
      } as NativeWindowsSyscalls;
      const s = new AgentArtifactSnapshotStore(path.join(root, 'p-named-swap'), undefined, { sourceIO: () => artifactWindowsSource(wrappedSys) });
      await expect(s.snapshot({ identity, worktree: 'C:\\Temp\\worktree', current: () => {} }, 'site', 'NamedSwap', async () => { swapNamed = true; })).rejects.toThrow('agent-artifact:mutation');
      expect(m.openHandles.size).toBe(0);
    }

    // 5) Source file returning fewer bytes than stat.size fails with mutation (offset !== held.observation.size).
    const truncFile = mockDir('drive', { Temp: mockDir('temp', { worktree: mockDir('ws', { site: mockDir('site', { 'index.html': mockFile('i', '<h1>truncated</h1>', { onRead: () => Buffer.alloc(0) }) }) }) }) });
    await expect(runWin('p-trunc-src', truncFile).run()).rejects.toThrow('agent-artifact:mutation');

    // 6) Strict witness check on nested subdir inside artifact: mutating subdir witness while held aborts.
    // Name subdir `a-sub` so it sorts before `index.html` and is held in lease when its file's afterChunk runs.
    const nestedSub = mockDir('sub', { 'a.js': mockFile('a', 'console.log(1);') });
    const strictTree = mockDir('drive', { Temp: mockDir('temp', { worktree: mockDir('ws', { site: mockDir('site', { 'a-sub': nestedSub, 'index.html': mockFile('i', '<h1>x</h1>') }) }) }) });
    let mutatedSub = false;
    await expect(runWin('p-strict-sub', strictTree).run('site', async () => {
      if (!mutatedSub) { mutatedSub = true; nestedSub.witness = 'w:sub-changed'; }
    })).rejects.toThrow('agent-artifact:mutation');

    // 7) Title bounds (exact 256 bytes allowed, 257 bytes and non-string refused), admission.current(), busy, and deadline.
    await expect(runWin('p-title-256', okTree(), undefined, 't'.repeat(256)).run()).resolves.toMatchObject({ title: 't'.repeat(256) });
    await expect(runWin('p-title-257', okTree(), undefined, 't'.repeat(257)).run()).rejects.toThrow('agent-artifact:title');
    await expect(runWin('p-title-bad', okTree(), undefined, 123 as unknown as string).run()).rejects.toThrow('agent-artifact:title');
    await expect(runWin('p-admit-throw', okTree(), undefined, 'T', { current: () => { throw new Error('admission-revoked'); } }).run()).rejects.toThrow('admission-revoked');

    // Busy guard on concurrent snapshot() and delete().
    const busyRunner = runWin('p-busy', okTree());
    let releaseBusy!: () => void;
    let markEntered!: () => void;
    const entered = new Promise<void>(r => { markEntered = r; });
    const inFlight = busyRunner.run('site', async () => { markEntered(); await new Promise<void>(r => { releaseBusy = r; }); });
    try {
      await entered;
      await expect(busyRunner.run()).rejects.toThrow('agent-artifact:busy');
      expect(() => busyRunner.s.delete(identity)).toThrow('agent-artifact:busy');
    } finally {
      releaseBusy?.();
    }
    await expect(inFlight).resolves.toMatchObject({ version: 1 });

    // Deadline expiry mid-snapshot fails with agent-artifact:deadline.
    let fakeNow = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    await expect(runWin('p-deadline', okTree()).run('site', async () => { fakeNow += 30_001; })).rejects.toThrow('agent-artifact:deadline');
    vi.restoreAllMocks();

    // Disk budget checks: owner.json overflow and sealed manifest body overflow.
    await expect(runWin('p-budget-owner', okTree(), 10).run()).rejects.toThrow('agent-artifact:disk-budget');
    const ownerLen = Buffer.byteLength(JSON.stringify(identity));
    await expect(runWin('p-budget-body', okTree(), ownerLen + 20).run()).rejects.toThrow('agent-artifact:disk-budget');
  });

  it('refuses > 500 files split across subdirectories via aggregate entries cap', { timeout: 60_000 }, async () => {
    vi.spyOn(fs, 'fsyncSync').mockImplementation(() => {});
    const d1: Record<string, MockWinNode> = {}, d2: Record<string, MockWinNode> = {};
    for (let i = 0; i < 250; i++) d1[`a${i}.json`] = mockFile(`a${i}`, '{}');
    for (let i = 0; i < 250; i++) d2[`b${i}.json`] = mockFile(`b${i}`, '{}');
    const splitTree = mockDir('drive', {
      Temp: mockDir('temp', { worktree: mockDir('ws', { site: mockDir('site', { 'index.html': mockFile('i', '<h1>x</h1>'), d1: mockDir('d1', d1), d2: mockDir('d2', d2) }) }) }),
    });
    const m = createMockWindowsSyscalls(splitTree);
    const s = new AgentArtifactSnapshotStore(path.join(root, 'p-split-501'), undefined, { sourceIO: () => artifactWindowsSource(m.sys) });
    await expect(s.snapshot({ identity, worktree: 'C:\\Temp\\worktree', current: () => {} }, 'site', 'Split 501')).rejects.toThrow('agent-artifact:files');
    expect(m.openHandles.size).toBe(0);
  });
});

describe('storage recovery, manifest validation, retention limits, and sealed-blob integrity', () => {
  it('validates sealed manifests on reload, sorts versions, handles unpublished staging, and scopes delete()', async () => {
    const base = path.join(root, 'recovery');
    const s1 = new AgentArtifactSnapshotStore(base);
    // Seed v2 before v1 (reverse filename order) to prove sorting + non-snapshot file ignored by constructor.
    const otherId: AgentArtifactIdentity = { ...identity, agentId: 'other-agent' };
    seedSealedSnapshot(s1.root, 'snapshot-aaaa', { version: 2, title: 't'.repeat(256), files: [{ name: 'index.html', content: '<h1>v2</h1>' }] });
    seedSealedSnapshot(s1.root, 'snapshot-bbbb', { version: 1, files: [{ name: 'index.html', content: '<h1>v1</h1>' }] });
    seedSealedSnapshot(s1.root, 'snapshot-cccc', { ...otherId, version: 1, files: [{ name: 'index.html', content: '<h1>other</h1>' }] });
    fs.writeFileSync(path.join(s1.root, 'checkpoint.dat'), 'ok', { mode: 0o600 });

    // Unpublished crash-staged snapshot with valid owner.json at exact 4096-byte and 256-char id bounds (for both identities).
    const longId: AgentArtifactIdentity = { ...identity, artifactId: 'a'.repeat(256) };
    seedSealedSnapshot(s1.root, 'snapshot-a256', { ...longId, version: 1, files: [{ name: 'index.html', content: '<h1>256</h1>' }] });
    const unpub1 = path.join(s1.root, 'snapshot-dddd');
    fs.mkdirSync(unpub1, { mode: 0o700 });
    const ownerJson = JSON.stringify(identity);
    fs.writeFileSync(path.join(unpub1, 'owner.json'), ownerJson + ' '.repeat(4096 - ownerJson.length), { mode: 0o600 });
    const unpub2 = path.join(s1.root, 'snapshot-eeee');
    fs.mkdirSync(unpub2, { mode: 0o700 });
    fs.writeFileSync(path.join(unpub2, 'owner.json'), JSON.stringify({ ...otherId, artifactId: 'b'.repeat(256) }), { mode: 0o600 });

    const reloaded = new AgentArtifactSnapshotStore(base);
    expect(reloaded.versions(identity).map(v => v.version)).toEqual([1, 2]);
    expect(reloaded.identities()).toHaveLength(4);
    // Returned manifests are defensive copies.
    const copy = reloaded.versions(identity);
    copy[0].title = 'mutated';
    expect(reloaded.versions(identity)[0].title).toBe('Seeded');

    // delete(identity) removes ONLY identity's sealed + unpublished directories, leaving otherId intact.
    reloaded.delete(identity);
    expect(reloaded.versions(identity)).toEqual([]);
    expect(fs.existsSync(unpub1)).toBe(false);
    expect(fs.existsSync(unpub2)).toBe(true);
    expect(reloaded.versions(otherId)).toHaveLength(1);
    expect(reloaded.read(otherId, 1, 'index.html').toString()).toBe('<h1>other</h1>');
    // diskBytes counts regular checkpoint.dat file.
    expect(reloaded.diskBytes()).toBeGreaterThan(2);
  });

  it('rejects tampered manifests, invalid unpublished owners, and tampered storage entries on load and diskBytes()', () => {
    const expectBadLoad = (name: string, expected: string, setup: (storeRoot: string) => void) => {
      const base = path.join(root, `bad-${name}`);
      const s = new AgentArtifactSnapshotStore(base);
      setup(s.root);
      expect(() => new AgentArtifactSnapshotStore(base), name).toThrow(expected);
    };

    // Duplicate version across two snapshot folders.
    expectBadLoad('dup-version', 'agent-artifact:manifest', r => {
      seedSealedSnapshot(r, 'snapshot-1111', { version: 1 });
      seedSealedSnapshot(r, 'snapshot-2222', { version: 1 });
    });

    // Oversized sealed.json (> CAPS.envelopeBytes).
    expectBadLoad('big-envelope', 'agent-artifact:manifest', r => {
      const { dir } = seedSealedSnapshot(r, 'snapshot-1111');
      fs.writeFileSync(path.join(dir, 'sealed.json'), ' '.repeat(CAPS.envelopeBytes + 1));
    });

    // Unpublished missing owner.json, oversized owner.json (> 4096), and invalid identity fields in owner.json.
    expectBadLoad('no-owner', 'agent-artifact:private-storage', r => { fs.mkdirSync(path.join(r, 'snapshot-1111')); });
    expectBadLoad('big-owner', 'agent-artifact:private-storage', r => {
      const d = path.join(r, 'snapshot-1111'); fs.mkdirSync(d);
      fs.writeFileSync(path.join(d, 'owner.json'), ' '.repeat(4097));
    });
    for (const [label, badOwner] of [
      ['empty-id', { ...identity, agentId: '' }],
      ['nonstring-id', { ...identity, hostId: 42 }],
      ['long-id', { ...identity, projectId: 'x'.repeat(257) }],
    ] as const) {
      expectBadLoad(`owner-${label}`, 'agent-artifact:manifest', r => {
        const d = path.join(r, 'snapshot-1111'); fs.mkdirSync(d);
        fs.writeFileSync(path.join(d, 'owner.json'), JSON.stringify(badOwner));
      });
    }

    // Invalid sealed.json manifest fields (every validate() branch).
    const invalidManifests: Array<[string, string, (base: AgentArtifactVersion) => unknown]> = [
      ['null', 'agent-artifact:manifest', () => null],
      ['version-0', 'agent-artifact:manifest', v => ({ ...v, version: 0 })],
      ['version-float', 'agent-artifact:manifest', v => ({ ...v, version: 1.5 })],
      ['empty-entries', 'agent-artifact:manifest', v => ({ ...v, entries: [] })],
      ['too-many-entries', 'agent-artifact:manifest', v => {
        const e = v.entries[0];
        const entries = [e, ...Array.from({ length: CAPS.files }, (_, i) => ({ ...e, name: `f${i}.json` }))];
        return { ...v, entries, bytes: e.bytes * entries.length, digest: sha256(JSON.stringify(entries.map(x => [x.name, x.bytes, x.digest]))) };
      }],
      ['entries-nonarray', 'agent-artifact:manifest', v => ({ ...v, entries: 'nope' })],
      ['bytes-neg', 'agent-artifact:manifest', v => ({ ...v, bytes: -1 })],
      ['bytes-over', 'agent-artifact:manifest', v => ({ ...v, bytes: CAPS.snapshotBytes + 1 })],
      ['bytes-mismatch', 'agent-artifact:manifest', v => ({ ...v, bytes: v.bytes + 1 })],
      ['title-nonstring', 'agent-artifact:manifest', v => ({ ...v, title: 5 })],
      ['title-257', 'agent-artifact:manifest', v => ({ ...v, title: 'a'.repeat(257) })],
      ['bad-digest', 'agent-artifact:manifest', v => ({ ...v, digest: 'not-hex' })],
      ['wrong-digest', 'agent-artifact:manifest', v => ({ ...v, digest: '0'.repeat(64) })],
      ['id-empty', 'agent-artifact:manifest', v => ({ ...v, artifactId: '' })],
      ['id-257', 'agent-artifact:manifest', v => ({ ...v, hostId: 'h'.repeat(257) })],
      ['id-nonstring', 'agent-artifact:manifest', v => ({ ...v, agentId: null })],
      ['no-index', 'agent-artifact:manifest', v => {
        const entries = [{ name: 'app.js', blob: v.entries[0].blob, bytes: v.entries[0].bytes, digest: v.entries[0].digest }];
        return { ...v, entries, digest: sha256(JSON.stringify(entries.map(e => [e.name, e.bytes, e.digest]))) };
      }],
      ['bad-entry-mime', 'agent-artifact:mime', v => ({ ...v, entries: [{ ...v.entries[0], name: 'evil.svg' }] })],
      ['dup-case-entry', 'agent-artifact:manifest', v => {
        const idx = v.entries[0];
        const entries = [idx, { ...idx, name: 'app.js' }, { ...idx, name: 'App.js' }];
        return { ...v, entries, bytes: idx.bytes * 3, digest: sha256(JSON.stringify(entries.map(x => [x.name, x.bytes, x.digest]))) };
      }],
      ['entry-neg-bytes', 'agent-artifact:manifest', v => ({ ...v, entries: [{ ...v.entries[0], bytes: -1 }] })],
      ['entry-float-bytes', 'agent-artifact:manifest', v => ({ ...v, entries: [{ ...v.entries[0], bytes: 1.5 }] })],
      ['entry-bad-digest', 'agent-artifact:manifest', v => ({ ...v, entries: [{ ...v.entries[0], digest: 'xyz' }] })],
      ['entry-bad-blob', 'agent-artifact:manifest', v => ({ ...v, entries: [{ ...v.entries[0], blob: '../escape.blob' }] })],
    ];
    for (const [label, expected, mutate] of invalidManifests) {
      expectBadLoad(`manifest-${label}`, expected, r => {
        const { dir, version } = seedSealedSnapshot(r, 'snapshot-1111');
        fs.writeFileSync(path.join(dir, 'sealed.json'), JSON.stringify(mutate(version)));
      });
    }

    // Tampered storage entries: regular file named snapshot-*, nested subdir inside snapshot-*, hardlink inside snapshot-*.
    expectBadLoad('snap-is-file', 'agent-artifact:private-storage', r => { fs.writeFileSync(path.join(r, 'snapshot-1111'), 'nope'); });
    expectBadLoad('nested-dir', 'agent-artifact:private-storage', r => {
      const { dir } = seedSealedSnapshot(r, 'snapshot-1111');
      fs.mkdirSync(path.join(dir, 'extra-dir'));
    });
    expectBadLoad('hardlink-blob', 'agent-artifact:private-storage', r => {
      const { dir, version } = seedSealedSnapshot(r, 'snapshot-1111');
      fs.linkSync(path.join(dir, version.entries[0].blob), path.join(root, 'hard-outside.blob'));
    });

    // diskBytes() and removeDirectory() reject hardlinks and symlinks introduced after construction.
    const tamperBase = path.join(root, 'tamper-live');
    const tamperStore = new AgentArtifactSnapshotStore(tamperBase);
    const { dir: tamperDir, version: tamperVer } = seedSealedSnapshot(tamperStore.root, 'snapshot-1111');
    const liveReloaded = new AgentArtifactSnapshotStore(tamperBase);
    const hardFile = path.join(liveReloaded.root, 'top-file');
    const hardOutside = path.join(root, 'top-file-link');
    fs.writeFileSync(hardFile, 'abc');
    fs.linkSync(hardFile, hardOutside);
    expect(() => liveReloaded.diskBytes()).toThrow('agent-artifact:private-storage');
    fs.unlinkSync(hardOutside);
    fs.unlinkSync(hardFile);

    const blobPath = path.join(tamperDir, tamperVer.entries[0].blob);
    const blobLink = path.join(root, 'tamper-blob-link');
    fs.linkSync(blobPath, blobLink);
    expect(() => liveReloaded.diskBytes()).toThrow('agent-artifact:private-storage');
    expect(() => liveReloaded.delete(identity)).toThrow('agent-artifact:private-storage');
    fs.unlinkSync(blobLink);

    if (process.platform !== 'win32') {
      const sym = path.join(liveReloaded.root, 'sym');
      fs.symlinkSync(tamperDir, sym);
      expect(() => liveReloaded.diskBytes()).toThrow('agent-artifact:private-storage');
      fs.unlinkSync(sym);
    }
  });

  it('enforces per-identity (128) and global (1024) retention budgets', { timeout: 60_000 }, async () => {
    const winTree = mockDir('drive', { Temp: mockDir('temp', { worktree: mockDir('ws', { site: mockDir('site', { 'index.html': mockFile('i', '<h1>new</h1>') }) }) }) });
    const base128 = path.join(root, 'cap-128');
    const seed128 = new AgentArtifactSnapshotStore(base128);
    for (let v = 1; v <= 127; v++) seedSealedSnapshot(seed128.root, `snapshot-${v.toString(16).padStart(8, '0')}`, { version: v, skipBlob: true });
    // 127 versions -> 128th succeeds!
    const m127 = createMockWindowsSyscalls(winTree);
    const s127 = new AgentArtifactSnapshotStore(base128, undefined, { sourceIO: () => artifactWindowsSource(m127.sys) });
    await expect(s127.snapshot({ identity, worktree: 'C:\\Temp\\worktree', current: () => {} }, 'site', 'v128')).resolves.toMatchObject({ version: 128 });
    // 128 versions -> 129th fails with retention-budget!
    const m128 = createMockWindowsSyscalls(winTree);
    const s128 = new AgentArtifactSnapshotStore(base128, undefined, { sourceIO: () => artifactWindowsSource(m128.sys) });
    await expect(s128.snapshot({ identity, worktree: 'C:\\Temp\\worktree', current: () => {} }, 'site', 'v129')).rejects.toThrow('agent-artifact:retention-budget');

    // Global 1024 cap: 1023 total succeeds (becomes 1024); 1024 total refuses the 1025th snapshot.
    const base1024 = path.join(root, 'cap-1024');
    const seed1024 = new AgentArtifactSnapshotStore(base1024);
    for (let a = 0; a < 8; a++) {
      const limit = a === 7 ? 127 : 128;
      for (let v = 1; v <= limit; v++) {
        seedSealedSnapshot(seed1024.root, `snapshot-${a.toString(16).padStart(4, '0')}-${v.toString(16).padStart(4, '0')}`, {
          ...identity,
          agentId: `agent-${a}`,
          version: v,
          skipBlob: true,
        });
      }
    }
    const m1023 = createMockWindowsSyscalls(winTree);
    const s1023 = new AgentArtifactSnapshotStore(base1024, undefined, { sourceIO: () => artifactWindowsSource(m1023.sys) });
    await expect(s1023.snapshot({ identity: { ...identity, agentId: 'fresh-agent' }, worktree: 'C:\\Temp\\worktree', current: () => {} }, 'site', 'At 1024')).resolves.toMatchObject({ version: 1 });
    const m1024 = createMockWindowsSyscalls(winTree);
    const s1024 = new AgentArtifactSnapshotStore(base1024, undefined, { sourceIO: () => artifactWindowsSource(m1024.sys) });
    await expect(s1024.snapshot({ identity: { ...identity, agentId: 'fresh-agent-2' }, worktree: 'C:\\Temp\\worktree', current: () => {} }, 'site', 'Over 1024')).rejects.toThrow('agent-artifact:retention-budget');
  });

  it('enforces read/openResource offset & maximum bounds and detects sealed blob tampering', () => {
    const base = path.join(root, 'read-integrity');
    const seed = new AgentArtifactSnapshotStore(base);
    const { dir, version } = seedSealedSnapshot(seed.root, 'snapshot-1111', { files: [{ name: 'index.html', content: '0123456789' }] });
    const s = new AgentArtifactSnapshotStore(base);

    // read() offset / maximum validation & exact bounds.
    expect(s.read(identity, 1, 'index.html', 0, 1).toString()).toBe('0');
    expect(s.read(identity, 1, 'index.html', 10, CAPS.chunkBytes).toString()).toBe('');
    for (const [offset, max] of [[-1, 10], [1.5, 10], [0, 0], [0, -1], [0, 1.5], [0, CAPS.chunkBytes + 1]] as const) {
      expect(() => s.read(identity, 1, 'index.html', offset, max)).toThrow('agent-artifact:chunk');
    }

    // openResource() bounds & missing entry/mime validation.
    expect(() => s.openResource(identity, 1, 'bad.svg')).toThrow('agent-artifact:mime');
    expect(() => s.openResource(identity, 1, 'missing.js')).toThrow('agent-artifact:unavailable');
    const res = s.openResource(identity, 1, 'index.html');
    try {
      expect(res.read(10, 1).toString()).toBe('');
      expect(res.read(0, CAPS.snapshotBytes).toString()).toBe('0123456789');
      for (const [offset, max] of [[-1, 5], [1.5, 5], [11, 5], [0, 0], [0, 1.5], [0, CAPS.snapshotBytes + 1]] as const) {
        expect(() => res.read(offset, max)).toThrow('agent-artifact:chunk');
      }
    } finally {
      res.close();
    }

    // Tamper sealed blob: (1) same size, modified byte -> digest mismatch; (2) truncated; (3) grown; (4) hard-linked.
    const blobPath = path.join(dir, version.entries[0].blob);
    fs.writeFileSync(blobPath, 'X123456789');
    expect(() => s.openResource(identity, 1, 'index.html')).toThrow('agent-artifact:sealed-mutation');

    fs.writeFileSync(blobPath, '01234');
    expect(() => s.openResource(identity, 1, 'index.html')).toThrow('agent-artifact:sealed-mutation');

    fs.writeFileSync(blobPath, '0123456789extra');
    expect(() => s.openResource(identity, 1, 'index.html')).toThrow('agent-artifact:sealed-mutation');

    fs.writeFileSync(blobPath, '0123456789');
    const extraLink = path.join(root, 'sealed-hardlink');
    fs.linkSync(blobPath, extraLink);
    expect(() => s.openResource(identity, 1, 'index.html')).toThrow('agent-artifact:sealed-mutation');
    fs.unlinkSync(extraLink);
  });
});
