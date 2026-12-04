import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { DELETE_PATCH_LIMITS as LIMIT, DeletePatchArtifacts, type PatchArtifactOwner } from './delete-patch-artifacts';

const owner: PatchArtifactOwner = { host: 'original-host', requester: 'desktop', pairing: 'effective-session-pairing-1' };
const binding = { operationEpoch: 'original-host-epoch', intentId: 'original-intent', reviewedDigest: 'a'.repeat(64), worktreeVersion: 'b'.repeat(64) };
const patch = Buffer.from('diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n');
const hash = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
let temporary: string;
let root: string;
let clock: number;
let elapsed: number;
let current: ReturnType<typeof vi.fn>;
let services: DeletePatchArtifacts[];

// Windows has no default private-storage proof. Its isolated fixture supplies a
// main-owned directory inspector; this does not establish production ACL support.
const fixtureInspection = process.getuid ? undefined : async (directory: string) => {
  const s = await fs.lstat(directory);
  if (!s.isDirectory() || s.isSymbolicLink()) throw new Error('unsafe fixture directory');
};
function store(extra: Partial<ConstructorParameters<typeof DeletePatchArtifacts>[0]> = {}) {
  const s = new DeletePatchArtifacts({ root, now: () => clock, monotonicNow: () => elapsed, inspectDirectory: fixtureInspection,
    ...(process.platform === 'win32' && { syncDirectory: async () => {} }), ...extra });
  services.push(s); return s;
}
beforeEach(async () => {
  temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'delete-patch-fixture-'));
  root = path.join(temporary, 'artifacts');
  clock = Date.now(); elapsed = 0; current = vi.fn(); services = [];
});
afterEach(async () => {
  for (const service of services) await service.close();
  await fs.rm(temporary, { recursive: true, force: true });
});

describe('isolated retained delete-patch artifacts (no executor or Save dialog)', () => {
  it('flushes the root name in its established parent, retrying even after mkdir succeeded', async () => {
    let attempts = 0;
    const s = store({ syncDirectory: async directory => {
      if (directory === temporary) {
        attempts++;
        expect(await fs.readdir(root)).toEqual([]);
        if (attempts === 1) throw new Error('parent flush failed');
      }
    } });
    await expect(s.publish(owner, binding, patch, current)).rejects.toThrow('parent flush failed');
    expect((await fs.lstat(root)).isDirectory()).toBe(true);
    expect(await fs.readdir(root)).toEqual([]);
    const a = await s.publish(owner, binding, patch, current);
    expect(attempts).toBe(2);
    expect(await s.status(owner, a.id, current)).toEqual({ state: 'available', artifact: a });
  });
  it('requires an established parent instead of creating an unflushed ancestor chain', async () => {
    const missing = path.join(temporary, 'not-established');
    const s = store({ root: path.join(missing, 'artifacts') });
    await expect(s.publish(owner, binding, patch, current)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.lstat(missing)).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('retains exact bytes independently of any worktree and reports no delete/save outcome', async () => {
    const s = store();
    const artifact = await s.publish(owner, binding, patch, current);
    expect(artifact).toMatchObject({ bytes: patch.length, sha256: hash(patch), expiresAt: clock + LIMIT.ttlMs });
    expect(await s.status(owner, artifact.id, current)).toEqual({ state: 'available', artifact });
    const part = await s.read(owner, artifact.id, 0, LIMIT.chunkBytes, current);
    expect(part).toEqual({ data: patch, artifact, offset: 0, eof: true });
    expect(Object.keys(artifact).sort()).toEqual(['bytes', 'expiresAt', 'id', 'sha256']);
    expect(await fs.readdir(temporary)).toEqual(['artifacts']);
  });
  it('copies caller bytes before yielding and never publishes a later draft', async () => {
    const s = store(); const draft = Buffer.from(patch);
    const pending = s.publish(owner, binding, draft, current);
    draft.fill(0);
    const artifact = await pending;
    expect((await s.read(owner, artifact.id, 0, patch.length, current)).data).toEqual(patch);
  });
  it('reuses a live artifact only for the same intent, reviewed work and bytes', async () => {
    const s = store(); const a = await s.publish(owner, binding, patch, current);
    expect(await s.publish(owner, { ...binding }, patch, current)).toEqual(a);
    await expect(s.publish(owner, { ...binding, reviewedDigest: 'c'.repeat(64) }, patch, current)).rejects.toMatchObject({ code: 'artifact_intent_conflict' });
    await expect(s.publish(owner, binding, Buffer.from('different'), current)).rejects.toMatchObject({ code: 'artifact_intent_conflict' });
    expect(await fs.readdir(root)).toEqual([a.id]);
  });
  it.each([
    { ...owner, requester: 'other-desktop' },
    { ...owner, pairing: 'same-pin-new-session' },
    { ...owner, pairing: 'persistent-pairing-transition' },
    { ...owner, host: 'other-host' },
  ])('does not authorize opaque ID under another effective owner: %j', async other => {
    const s = store(); const a = await s.publish(owner, binding, patch, current);
    expect(await s.status(other, a.id, current)).toEqual({ state: 'unknown' });
    await expect(s.read(other, a.id, 0, 1, current)).rejects.toMatchObject({ code: 'artifact_not_found' });
  });
  it('withholds bytes when the original authority retires during an async read', async () => {
    let retired = false;
    const s = store({ inspectDirectory: async directory => {
      expect((await fs.lstat(directory)).isDirectory()).toBe(true);
      if (retired) current.mockImplementation(() => { throw new Error('pairing retired'); });
    } });
    const a = await s.publish(owner, binding, patch, current);
    retired = true;
    await expect(s.read(owner, a.id, 0, 1, current)).rejects.toThrow('pairing retired');
  });
  it('refuses publication and removes only its private stage if authority retires', async () => {
    let syncs = 0;
    const s = store({ syncDirectory: async () => {
      if (++syncs === 3) current.mockImplementation(() => { throw new Error('disconnected'); });
    } });
    await expect(s.publish(owner, binding, patch, current)).rejects.toThrow('disconnected');
    expect(await fs.readdir(root)).toEqual([]);
  });
  it('never returns available after injected durability failure', async () => {
    const s = store({ syncDirectory: async directory => {
      if (directory !== root && (await fs.readdir(directory)).includes('content')) throw new Error('directory fsync failed');
    } });
    await expect(s.publish(owner, binding, patch, current)).rejects.toThrow('directory fsync failed');
    expect(await fs.readdir(root)).toEqual([]);
  });
  it('refuses a content replacement during the final asynchronous manifest flush', async () => {
    const s = store({ syncDirectory: async directory => {
      if (directory === root) return;
      const names = await fs.readdir(directory);
      if (names.includes('content') && !names.includes('manifest.next')) {
        const file = path.join(directory, 'content');
        await fs.rename(file, path.join(temporary, 'replaced-own-stage'));
        await fs.writeFile(file, patch, { mode: 0o600 });
      }
    } });
    await expect(s.publish(owner, binding, patch, current)).rejects.toMatchObject({ code: 'artifact_content_changed' });
    expect(await fs.readdir(root)).toEqual([]);
  });
  it('bounds full artifact and chunk sizes before accepting their bytes', async () => {
    const s = store();
    await expect(s.publish(owner, binding, Buffer.alloc(LIMIT.artifactBytes + 1), current)).rejects.toMatchObject({ code: 'patch_too_large_or_empty' });
    await expect(s.publish(owner, binding, Buffer.alloc(0), current)).rejects.toMatchObject({ code: 'patch_too_large_or_empty' });
    const a = await s.publish(owner, binding, patch, current);
    await expect(s.read(owner, a.id, 0, LIMIT.chunkBytes + 1, current)).rejects.toMatchObject({ code: 'invalid_artifact_range' });
    await expect(s.read(owner, a.id, -1, 1, current)).rejects.toMatchObject({ code: 'invalid_artifact_range' });
    await expect(s.read(owner, a.id, patch.length + 1, 1, current)).rejects.toMatchObject({ code: 'invalid_artifact_range' });
  });
  // Capacity fixtures publish and flush real artifacts. They inject smaller caps so
  // the same capacity logic runs on a few small artifacts instead of 16 or 256 MiB.
  it('bounds records across active-process expiry and restart without worktree lookup', async () => {
    const limits = { artifacts: 4 };
    let s = store({ limits });
    for (let i = 0; i < limits.artifacts; i++) await s.publish(owner, { ...binding, intentId: `intent-${i}` }, patch, current);
    await s.close(); s = store({ limits });
    await expect(s.publish(owner, binding, patch, current)).rejects.toMatchObject({ code: 'artifact_capacity' });
    clock += LIMIT.ttlMs;
    const a = await s.publish(owner, binding, patch, current);
    expect(await fs.readdir(root)).toEqual([a.id]);
  }, 30_000);
  it('enforces the total retained payload budget with cap-sized temp artifacts', async () => {
    // Same artifact-to-disk ratio as production (4 cap-sized artifacts fill the budget), at 1/1024 scale.
    const limits = { artifactBytes: LIMIT.artifactBytes / 1024, diskBytes: LIMIT.diskBytes / 1024 };
    const s = store({ limits });
    const bytes = Buffer.alloc(limits.artifactBytes, 65);
    await expect(s.publish(owner, binding, Buffer.alloc(limits.artifactBytes + 1), current)).rejects.toMatchObject({ code: 'patch_too_large_or_empty' });
    for (let i = 0; i < limits.diskBytes / limits.artifactBytes; i++) {
      await s.publish(owner, { ...binding, intentId: `cap-${i}` }, bytes, current);
    }
    await expect(s.publish(owner, binding, patch, current)).rejects.toMatchObject({ code: 'artifact_capacity' });
    expect((await fs.readdir(root)).length).toBe(limits.diskBytes / limits.artifactBytes);
  }, 30_000);
  it('cleans expired storage from its active timer without a status or read request', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let ready = false;
      let resolveCleanup!: () => void;
      const cleaned = new Promise<void>(resolve => { resolveCleanup = resolve; });
      const s = store({ syncDirectory: async directory => {
        if (ready && directory === root && (await fs.readdir(root)).length === 0) resolveCleanup();
      } });
      await s.publish(owner, binding, patch, current);
      ready = true; clock += LIMIT.ttlMs;
      await vi.advanceTimersByTimeAsync(LIMIT.ttlMs);
      await cleaned;
      expect(await fs.readdir(root)).toEqual([]);
    } finally { vi.useRealTimers(); }
  });
  it('expires an artifact without treating a previous fetch as a local save', async () => {
    const s = store(); const a = await s.publish(owner, binding, patch, current);
    await s.read(owner, a.id, 0, 1, current);
    clock += LIMIT.ttlMs;
    expect(await s.status(owner, a.id, current)).toEqual({ state: 'expired' });
    await expect(s.read(owner, a.id, 0, 1, current)).rejects.toMatchObject({ code: 'artifact_not_found' });
    expect(await fs.readdir(root)).toEqual([]);
  });
  it.each(['read', 'status'] as const)('withholds an artifact expiring during awaited %s inspection', async operation => {
    let cross = false;
    let expires = 0;
    const s = store({ inspectDirectory: async directory => {
      if (cross && directory !== root) {
        await Promise.resolve(); clock = expires; cross = false;
      }
    } });
    const a = await s.publish(owner, binding, patch, current);
    expires = a.expiresAt; cross = true;
    if (operation === 'read') await expect(s.read(owner, a.id, 0, 1, current)).rejects.toMatchObject({ code: 'artifact_expired' });
    else expect(await s.status(owner, a.id, current)).toEqual({ state: 'expired' });
  });
  it('refuses a duplicate that expires after its awaited content verification', async () => {
    const s = store(); const a = await s.publish(owner, binding, patch, current);
    let checks = 0;
    const late = () => { if (++checks === 3) clock = a.expiresAt; };
    await expect(s.publish(owner, binding, patch, late)).rejects.toMatchObject({ code: 'artifact_expired' });
    expect(checks).toBe(3);
  });
  it('rechecks expiry after final publication awaits even when the preceding expiry sweep passed', async () => {
    let flushed = false;
    let checksAfterFlush = 0;
    const s = store({ syncDirectory: async directory => {
      if (directory !== root && directory !== temporary && (await fs.readdir(directory)).includes('content')) flushed = true;
    } });
    const late = () => {
      if (flushed && ++checksAfterFlush === 2) clock += LIMIT.ttlMs;
    };
    await expect(s.publish(owner, binding, patch, late)).rejects.toMatchObject({ code: 'artifact_expired' });
    expect(await fs.readdir(root)).toEqual([]);
  });
  it('does not extend original TTL on reuse or wall-clock rollback within a process', async () => {
    const s = store(); const a = await s.publish(owner, binding, patch, current);
    clock += 1000; elapsed += 1000;
    expect(await s.publish(owner, binding, patch, current)).toEqual(a);
    clock -= LIMIT.ttlMs * 2;
    elapsed = LIMIT.ttlMs;
    expect(await s.status(owner, a.id, current)).toEqual({ state: 'expired' });
    expect(await fs.readdir(root)).toEqual([]);
  });
  it.each(['status', 'read', 'duplicate'] as const)('expires %s after a pre-admission forward wall jump is corrected backward', async operation => {
    const s = store();
    clock += 60 * 60 * 1000; // Service started at T; admission happens at wall T+1h.
    const a = await s.publish(owner, binding, patch, current);
    const fixedExpiry = a.expiresAt;
    clock -= 60 * 60 * 1000;
    elapsed = 1000;
    expect(await s.publish(owner, binding, patch, current)).toEqual(a);
    expect(a.expiresAt).toBe(fixedExpiry);
    elapsed = LIMIT.ttlMs; // Exactly 24h since admission, not since the wall correction.
    if (operation === 'status') expect(await s.status(owner, a.id, current)).toEqual({ state: 'expired' });
    else if (operation === 'read') await expect(s.read(owner, a.id, 0, 1, current)).rejects.toMatchObject({ code: 'artifact_not_found' });
    else await expect(s.publish(owner, binding, patch, current)).rejects.toMatchObject({ code: 'artifact_expired' });
    expect(await fs.readdir(root)).toEqual([]);
  });
  it('recovers published bytes and original-owner isolation after service restart', async () => {
    let s = store(); const a = await s.publish(owner, binding, patch, current);
    await s.close(); s = store();
    expect((await s.read(owner, a.id, 0, patch.length, current)).data).toEqual(patch);
    expect(await s.status({ ...owner, pairing: 'new-session' }, a.id, current)).toEqual({ state: 'unknown' });
  });
  it('cleans an interrupted reservation on restart instead of reporting an export', async () => {
    let s = store(); const a = await s.publish(owner, binding, patch, current);
    await s.close();
    const manifest = path.join(root, a.id, 'manifest.json');
    const data = JSON.parse(await fs.readFile(manifest, 'utf8'));
    await fs.writeFile(manifest, JSON.stringify({ ...data, state: 'reserved' }));
    s = store();
    expect(await s.status(owner, a.id, current)).toEqual({ state: 'unknown' });
    expect(await fs.readdir(root)).toEqual([]);
  });
  it('refuses changed content, including a same-byte replacement inode', async () => {
    const s = store(); const a = await s.publish(owner, binding, patch, current);
    const file = path.join(root, a.id, 'content');
    await fs.rename(file, path.join(temporary, 'old-owned-content'));
    await fs.writeFile(file, patch, { mode: 0o600 });
    await expect(s.status(owner, a.id, current)).rejects.toMatchObject({ code: 'artifact_content_changed' });
    await expect(s.publish(owner, binding, patch, current)).rejects.toMatchObject({ code: 'artifact_content_changed' });
  });
  it('rejects a nonregular content pathname before opening it', async () => {
    const s = store(); const a = await s.publish(owner, binding, patch, current);
    const file = path.join(root, a.id, 'content');
    await fs.rename(file, path.join(temporary, 'own-content'));
    await fs.mkdir(file, { mode: 0o700 });
    await expect(s.read(owner, a.id, 0, 1, current)).rejects.toMatchObject({ code: 'artifact_storage_needs_attention' });
  });
  it('blocks restart admission when retained bytes were altered', async () => {
    let s = store(); const a = await s.publish(owner, binding, patch, current);
    await s.close();
    await fs.writeFile(path.join(root, a.id, 'content'), Buffer.from('changed'));
    s = store();
    await expect(s.status(owner, a.id, current)).rejects.toMatchObject({ code: 'artifact_content_changed' });
  });
  it.each(['null', '7', '[]', '{broken'])('refuses corrupt restart metadata %s without removing it', async bytes => {
    let s = store(); const a = await s.publish(owner, binding, patch, current);
    await s.close();
    const manifest = path.join(root, a.id, 'manifest.json');
    await fs.writeFile(manifest, bytes);
    s = store();
    await expect(s.status(owner, a.id, current)).rejects.toMatchObject({ code: 'artifact_storage_needs_attention' });
    expect(await fs.readFile(manifest, 'utf8')).toBe(bytes);
  });
  it('refuses unfamiliar members instead of cleaning anything outside its journal', async () => {
    let s = store(); const a = await s.publish(owner, binding, patch, current);
    await s.close();
    const foreign = path.join(root, a.id, 'unrecognized');
    await fs.writeFile(foreign, 'retain');
    s = store(); clock += LIMIT.ttlMs;
    await expect(s.status(owner, a.id, current)).rejects.toMatchObject({ code: 'artifact_storage_needs_attention' });
    expect(await fs.readFile(foreign, 'utf8')).toBe('retain');
  });
  it('admits one publisher at a time and refuses duplicate store owners', async () => {
    const s = store();
    expect(() => store()).toThrow('artifact_store_already_open');
    const first = s.publish(owner, binding, patch, current);
    await expect(s.publish(owner, { ...binding, intentId: 'second' }, patch, current)).rejects.toMatchObject({ code: 'artifact_publication_busy' });
    await first;
  });
});

it('checks original owner, exact reference and absolute expiry synchronously without extending retention', async () => {
  const service = store();
  const reference = await service.publish(owner, binding, patch, current);
  expect(() => service.assertAvailable(owner, reference, current)).not.toThrow();
  expect(() => service.assertAvailable({ ...owner, pairing: 'replacement' }, reference, current)).toThrow('artifact_not_found');
  expect(() => service.assertAvailable(owner, { ...reference, sha256: '0'.repeat(64) }, current)).toThrow('artifact_not_found');
  const failure = vi.fn(() => { throw new Error('original authority retired'); });
  expect(() => service.assertAvailable(owner, reference, failure)).toThrow('original authority retired');
  clock = reference.expiresAt;
  expect(() => service.assertAvailable(owner, reference, current)).toThrow('artifact_expired');
  expect(await service.status(owner, reference.id, current)).toEqual({ state: 'expired' });
});

describe('local host-human retained artifact recovery (unwired read port)', () => {
  const output = { format: 'plain-patch' as const, target: { projectId: 'registered-project', agentId: 'original-agent' } };
  it('discovers retained format/target after reopening without adopting the original remote owner', async () => {
    const original = store();
    const artifact = await original.publish(owner, { ...binding, output }, patch, current);
    await original.close();
    const reopened = store();
    const retiredSession = { ...owner, pairing: 'new-process-session' };
    expect(await reopened.status(retiredSession, artifact.id, current)).toEqual({ state: 'unknown' });
    await expect(reopened.read(retiredSession, artifact.id, 0, 1, current)).rejects.toThrow('artifact_not_found');
    expect(await reopened.listForLocalHuman(current)).toEqual([{ artifact, output }]);
    expect((await reopened.readForLocalHuman(artifact.id, 0, patch.length, current)).data).toEqual(patch);
    // A local read does not rebind, rewrite ownership or extend TTL.
    expect(await reopened.status(retiredSession, artifact.id, current)).toEqual({ state: 'unknown' });
    expect(await reopened.listForLocalHuman(current)).toEqual([{ artifact, output }]);
  });
  it('keeps older formatless artifacts discoverable without guessing a format or exposing owner/binding', async () => {
    const s = store(), artifact = await s.publish(owner, binding, patch, current);
    expect(await s.listForLocalHuman(current)).toEqual([{ artifact }]);
  });
  it('pins presentation before yielding and refuses malformed durable labels', async () => {
    const s = store(), label = structuredClone(output);
    const pending = s.publish(owner, { ...binding, output: label }, patch, current);
    label.target.agentId = 'later-mutated-label';
    const artifact = await pending;
    expect(await s.listForLocalHuman(current)).toEqual([{ artifact, output }]);
    await expect(s.publish(owner, { ...binding, intentId: 'invalid', output: { ...output, target: { ...output.target, path: '/private' } } } as never, patch, current)).rejects.toThrow('invalid_artifact_binding');
  });
  it.each(['list', 'read'] as const)('withholds local-human %s results after window retirement during validation', async action => {
    let retire = false;
    const s = store({ inspectDirectory: async directory => {
      if (retire && directory !== root) current.mockImplementation(() => { throw new Error('human_window_retired'); });
    } });
    const artifact = await s.publish(owner, { ...binding, output }, patch, current);
    retire = true;
    await expect(action === 'list' ? s.listForLocalHuman(current) : s.readForLocalHuman(artifact.id, 0, 1, current)).rejects.toThrow('human_window_retired');
  });
  it.each(['list', 'read'] as const)('returns no expired reference or bytes when expiry crosses awaited local %s validation', async action => {
    let expire = false;
    const s = store({ inspectDirectory: async directory => {
      if (expire && directory !== root) { elapsed += LIMIT.ttlMs; expire = false; }
    } });
    const artifact = await s.publish(owner, { ...binding, output }, patch, current);
    expire = true;
    if (action === 'list') expect(await s.listForLocalHuman(current)).toEqual([]);
    else await expect(s.readForLocalHuman(artifact.id, 0, 1, current)).rejects.toThrow('artifact_expired');
    expect(await s.status(owner, artifact.id, current)).toEqual({ state: 'expired' });
  });
  it('rechecks earlier list entries after the final awaited item and never extends the earlier deadline', async () => {
    let expireAtLast = false, lastId: string;
    const s = store({ inspectDirectory: async directory => {
      if (expireAtLast && path.basename(directory) === lastId) { elapsed = LIMIT.ttlMs; expireAtLast = false; }
    } });
    await s.publish(owner, { ...binding, output }, patch, current);
    elapsed = 1000;
    const second = await s.publish(owner, { ...binding, intentId: 'second', output }, patch, current); lastId = second.id;
    expireAtLast = true;
    expect(await s.listForLocalHuman(current)).toEqual([{ artifact: second, output }]);
  });
});

it('read-only recovery discovery never creates an absent store and later publication still establishes it', async () => {
  const s = store();
  expect(await s.listForLocalHuman(current)).toEqual([]);
  expect(await s.listForLocalHuman(current)).toEqual([]);
  await expect(fs.stat(root)).rejects.toMatchObject({ code: 'ENOENT' });
  const artifact = await s.publish(owner, binding, patch, current);
  expect(await s.listForLocalHuman(current)).toEqual([{ artifact }]);
});
