import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentArtifactSnapshotStore, artifactRelativeName } from './snapshot-store';
import { AGENT_ARTIFACT_CAPS as CAPS, type AgentArtifactIdentity } from '../../../shared/agent-artifact-types';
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
});
