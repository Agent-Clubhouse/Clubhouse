import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT_ARTIFACT_WINDOWS_ANCESTOR_ENTRY_CAP,
  AgentArtifactSnapshotStore,
  artifactRelativeName,
  artifactWindowsSource,
  type SourceIO,
} from './snapshot-store';
import { AGENT_ARTIFACT_CAPS as CAPS, type AgentArtifactIdentity } from '../../../shared/agent-artifact-types';
import type { NativeWindowsStat, NativeWindowsSyscalls } from '../windows-staged-file-io';
const identity: AgentArtifactIdentity = { hostId: 'host', pairingIncarnation: 'local', projectId: 'project', agentId: 'agent', artifactId: 'artifact' };
let root: string, worktree: string, store: AgentArtifactSnapshotStore;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'agent-artifact-'));
  worktree = path.join(root, 'worktree'); fs.mkdirSync(worktree); fs.mkdirSync(path.join(worktree, 'site'));
  fs.writeFileSync(path.join(worktree, 'site/index.html'), '<h1>Immutable</h1>');
  store = new AgentArtifactSnapshotStore(path.join(root, 'private'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const admit = () => ({ identity, worktree, current: () => {} });

describe('portable source names', () => {
  it('rejects encoded/drive/UNC/ADS/device/dot/Unicode/long aliases', () => {
    for (const name of ['../secret', '/etc/passwd', 'a//b', 'a/./b', 'a/../b', 'a\\b', 'C:/secret', '//host/share', 'x:stream', 'con.txt', 'LPT1', 'name.', 'name ', 'a%2fb', 'a%252fb', 'a\0b', 'e\u0301.css', 'a/'.repeat(17) + 'b', 'x'.repeat(241)]) expect(() => artifactRelativeName(name), name).toThrow();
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
  it('allows exactly 500 files and refuses the next file', async () => {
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
    const disk = store.diskBytes(); store = new AgentArtifactSnapshotStore(path.join(root, 'private'), disk + 10);
    fs.writeFileSync(path.join(worktree, 'site/index.html'), 'new content exceeds remaining budget');
    await expect(store.snapshot(admit(), 'site', 'Refused')).rejects.toThrow('disk-budget');
    expect(store.read(identity, first.version, 'index.html').toString()).toBe('<h1>Immutable</h1>');
    store.delete(identity); expect(store.versions(identity)).toEqual([]);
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
  it('still rejects directories inside the artifact with > 1,024 entries using agent-artifact:files', async () => {
    const inside = path.join(worktree, 'site', 'many');
    fs.mkdirSync(inside, { recursive: true });
    for (let i = 0; i < 1025; i++) fs.closeSync(fs.openSync(path.join(inside, `f${i}.json`), 'w'));
    await expect(store.snapshot(admit(), 'site', 'Too many inside')).rejects.toThrow('agent-artifact:files');
    expect(store.all()).toEqual([]);
  });
  it('fails closed with agent-artifact:ancestor-entries when an ancestor exceeds the ancestor safety cap', async () => {
    const crowded = path.join(worktree, 'capped');
    const target = path.join(crowded, 'site');
    fs.mkdirSync(target, { recursive: true });
    for (let i = 0; i < 1100; i++) fs.closeSync(fs.openSync(path.join(crowded, `e${i}`), 'w'));
    fs.writeFileSync(path.join(target, 'index.html'), '<h1>Boundary</h1>');
    // 1,100 sibling files + 'site' = 1,101 entries in `capped`.
    const tighter = new AgentArtifactSnapshotStore(path.join(root, 'private-tight'), undefined, { ancestorEntryCap: 1100 });
    await expect(tighter.snapshot(admit(), 'capped/site', 'Over ancestor cap')).rejects.toThrow('agent-artifact:ancestor-entries');
    expect(tighter.all()).toEqual([]);
    const exact = new AgentArtifactSnapshotStore(path.join(root, 'private-exact'), undefined, { ancestorEntryCap: 1101 });
    const version = await exact.snapshot(admit(), 'capped/site', 'At ancestor cap');
    expect(exact.read(identity, version.version, 'index.html').toString()).toBe('<h1>Boundary</h1>');
  });
});

interface MockWinNode {
  kind: 'directory' | 'file';
  identity: string;
  witness: string;
  entries?: string[];
  children?: Map<string, MockWinNode>;
  content?: Buffer;
  reparseTag?: number;
  attributes?: number;
  primaryNameOverride?: string;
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
    kind: node.kind, links: 1, size: node.content?.length ?? 0,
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
      return { eaBytes: 0, shortName: '', objectId: false, primaryName: entry.name, requestedPrimary: true };
    },
    streams: () => ({ complete: true, names: ['::$DATA'] }),
    readDirectory: (handle: number, maximum: number) => {
      readDirectoryCalls.push({ handle, maximum });
      // Mirrors native/large-file-save/src/windows.cc: integer(env, a[1], 4096)
      if (mode === 'native-e2big' && (!Number.isSafeInteger(maximum) || maximum < 0 || maximum > 4096)) {
        throw Object.assign(new Error('native_integer'), { code: 'EINVAL' });
      }
      const entry = openHandles.get(handle);
      if (!entry || entry.node.kind !== 'directory') throw Object.assign(new Error('ENOTDIR'), { code: 'ENOTDIR' });
      const entries = entry.node.entries ?? [...(entry.node.children?.keys() ?? [])];
      if (mode === 'truncate') return entries.slice(0, maximum);
      if (entries.length > maximum) throw Object.assign(new Error('directory_size'), { code: 'E2BIG' });
      return [...entries];
    },
    read: (handle: number, offset: number, maximum: number) => {
      const entry = openHandles.get(handle);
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
function mockFile(id: string, content: string): MockWinNode {
  return { kind: 'file', identity: id, witness: `w:${id}`, content: Buffer.from(content) };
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
});
