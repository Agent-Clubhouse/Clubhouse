/** Disposable ordinary/binary files, no Git/provider/native dialog/network operations. */
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { randomUUID, createHash } from 'crypto';
const leaves = vi.hoisted(() => ({ deny: vi.fn(() => { throw new Error('No external process in artifact fixture'); }) }));
vi.mock('child_process', () => ({ exec: leaves.deny, execFile: leaves.deny, execSync: leaves.deny, execFileSync: leaves.deny, spawn: leaves.deny }));
vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir(), isPackaged: false, on: vi.fn() } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>() }));
import {
  freezeHandoffArtifact,
  openFrozenHandoffArtifact,
  artifactInspection,
  sealArtifactManifest,
  verifyArtifactManifest,
  HandoffArtifactError,
} from './handoff-artifact-files';
import { HANDOFF_ARTIFACT_BOUNDS, HANDOFF_ARTIFACT_CHUNK_BYTES } from '../../shared/handoff-artifacts';
import { HANDOFF_SECRET_CONTENT_MAX_BYTES } from '../../shared/handoff-secrets';
import { handoffArtifactZip } from '../../../test/fixtures/handoff-artifact-zip';

let root: string, source: string, staging: string, live: boolean;
beforeEach(async () => {
  root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'artifact-files-')));
  source = path.join(root, 'sample.zip');
  staging = path.join(root, 'staging');
  await fsp.mkdir(staging, { mode: 0o700 });
  live = true;
});
afterEach(() => {
  vi.restoreAllMocks();
  removeTestTempDirSync(root);
  expect(leaves.deny).not.toHaveBeenCalled();
});
const current = () => { if (!live) throw new Error('retired'); };
const freeze = () => freezeHandoffArtifact({ source, stagingRoot: staging, id: randomUUID(), authorize: async () => current(), current });

it('freezes a 2 MiB ZIP outside any Git project and reads identical bounded chunks', async () => {
  const bytes = handoffArtifactZip(); await fsp.writeFile(source, bytes);
  const snapshot = await freeze();
  try {
    expect(snapshot.manifest).toMatchObject({ kind: 'artifact', file: { name: 'sample.zip', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }, inspection: { detected: 'zip', archive: true, coverage: 'path-only' } });
    verifyArtifactManifest(snapshot.manifest);
    const received: Buffer[] = [];
    for (let offset = 0; offset < bytes.length; offset += HANDOFF_ARTIFACT_CHUNK_BYTES) received.push(await snapshot.read(offset, current));
    expect(Buffer.concat(received)).toEqual(bytes); expect(await fsp.readdir(snapshot.root)).toEqual(['payload']);
    expect(fs.existsSync(path.join(root, '.git'))).toBe(false);
  } finally { await snapshot.cleanup(); }
  expect(fs.existsSync(snapshot.root)).toBe(false);
});

it('freezes original bytes rather than rereading a changed user file later', async () => {
  await fsp.writeFile(source, 'Original human-selected bytes'); const snapshot = await freeze();
  try { await fsp.writeFile(source, 'Changed after selection'); expect((await snapshot.read(0, current)).toString()).toBe('Original human-selected bytes'); }
  finally { await snapshot.cleanup(); }
});

it.each(['secret.txt', '.env', '.npmrc'])('refuses source secret findings in %s with class-only errors and no retained partial', async name => {
  source = path.join(root, name);
  await fsp.writeFile(source, name === '.npmrc' ? Buffer.from([0, 0xff]) : '-----BEGIN PRIVATE KEY-----\nSYNTHETIC_PRIVATE_VALUE');
  const failed = await freeze().then(() => undefined, error => error);
  expect(failed).toMatchObject({ code: 'secret_blocked' }); expect(failed.findingClasses.length).toBeGreaterThan(0);
  expect(JSON.stringify(failed)).not.toContain('SYNTHETIC_PRIVATE_VALUE'); expect(String(failed)).not.toContain(name);
  expect(await fsp.readdir(staging)).toEqual([]);
});

it('checks native auth-directory context without disclosing a source parent path and sanitizes non-safe parent names', async () => {
  const parent = path.join(root, '.aws'); await fsp.mkdir(parent); source = path.join(parent, 'config'); await fsp.writeFile(source, 'innocent-looking bytes');
  const admitSpy = vi.fn();
  const openSpy = vi.spyOn(fs.promises, 'open');
  const error = await freezeHandoffArtifact({ source, stagingRoot: staging, id: randomUUID(), authorize: async () => {}, current, admit: admitSpy }).catch(value => value);
  expect(error).toMatchObject({ code: 'secret_blocked', findingClasses: expect.arrayContaining(['path.aws']) });
  expect(admitSpy).not.toHaveBeenCalled();
  expect(openSpy).not.toHaveBeenCalled();
  expect(JSON.stringify(error)).not.toContain(root); expect(String(error)).not.toContain('.aws'); expect(await fsp.readdir(staging)).toEqual([]);
  openSpy.mockRestore();

  // On POSIX, a parent segment disallowed by isSafeHandoffPath (e.g. containing ':') is replaced with 'native-parent'
  // so a secret-like token inside an unsafe OS parent name does not get passed raw to secret path scanning.
  if (process.platform !== 'win32') {
    const unsafeParent = path.join(root, `dir:ghp_${'a'.repeat(36)}`);
    await fsp.mkdir(unsafeParent);
    source = path.join(unsafeParent, 'notes.txt');
    await fsp.writeFile(source, 'clean text');
    const ok = await freeze();
    try { expect(ok.manifest.file.name).toBe('notes.txt'); } finally { await ok.cleanup(); }
  }
});

/** Model only the size boundary; keep the physical fixture tiny on every filesystem. */
function sourceSize(size: number) {
  const original = fs.lstatSync;
  vi.spyOn(fs, 'lstatSync').mockImplementation(((file: fs.PathLike, options?: { bigint?: boolean }) => {
    const stat = original(file, options as { bigint: true });
    return file === source && options?.bigint ? new Proxy(stat, { get(target, key) { return key === 'size' ? BigInt(size) : Reflect.get(target, key); } }) : stat;
  }) as typeof fs.lstatSync);
}

it('refuses oversized selection before staging or transfer calls', async () => {
  await fsp.writeFile(source, Buffer.alloc(17)); sourceSize(HANDOFF_ARTIFACT_BOUNDS.perFileBytes + 1);
  const transfer = vi.fn();
  await expect(freeze().then(transfer)).rejects.toMatchObject({ code: 'bounds_exceeded' });
  expect(transfer).not.toHaveBeenCalled(); expect(await fsp.readdir(staging)).toEqual([]);
});

it('accepts an empty ordinary file and computes its exact digest', async () => {
  await fsp.writeFile(source, ''); const snapshot = await freeze();
  try { expect(snapshot.manifest.file).toMatchObject({ size: 0, sha256: createHash('sha256').digest('hex') }); expect(snapshot.manifest.inspection.coverage).toBe('raw-text'); }
  finally { await snapshot.cleanup(); }
});

it('refuses invalid id, relative path, unsafe filename, directory, hardlink, and symlink before staging', async () => {
  await fsp.writeFile(source, 'data');
  await expect(freezeHandoffArtifact({ source, stagingRoot: staging, id: 'bad-id', authorize: async () => {}, current })).rejects.toMatchObject({ code: 'invalid' });
  await expect(freezeHandoffArtifact({ source: 'relative/sample.zip', stagingRoot: staging, id: randomUUID(), authorize: async () => {}, current })).rejects.toMatchObject({ code: 'invalid' });
  await expect(freezeHandoffArtifact({ source: path.join(root, 'a'.repeat(241)), stagingRoot: staging, id: randomUUID(), authorize: async () => {}, current })).rejects.toMatchObject({ code: 'unsafe_entry' });

  // Hardlinked source -> unsafe_entry
  const hardlink = path.join(root, 'linked.bin');
  fs.linkSync(source, hardlink);
  await expect(freeze()).rejects.toMatchObject({ code: 'unsafe_entry' });
  fs.unlinkSync(hardlink);

  // Directory -> unsafe_entry
  await fsp.unlink(source);
  await fsp.mkdir(source);
  await expect(freeze()).rejects.toMatchObject({ code: 'unsafe_entry' });
  await fsp.rmdir(source);

  // Symlink (POSIX) -> unsafe_entry
  if (process.platform !== 'win32') {
    const target = path.join(root, 'outside');
    await fsp.writeFile(target, 'Outside');
    await fsp.symlink(target, source);
    await expect(freeze()).rejects.toMatchObject({ code: 'unsafe_entry' });
  }
  expect(await fsp.readdir(staging)).toEqual([]);
});

it('validates read offset/length bounds, detects hardlinked or tampered payload/staging, and supports idempotent safe cleanup', async () => {
  await fsp.writeFile(source, 'Original'); const snapshot = await freeze();
  try {
    // Boundary reads: offset === size returns empty Buffer; maximumBytes === 1 returns 1 byte
    expect((await snapshot.read(8, current)).length).toBe(0);
    expect((await snapshot.read(0, current, 1)).toString()).toBe('O');

    // Invalid read bounds -> invalid
    for (const [offset, max] of [[-1, 10], [1.5, 10], [9, 10], [0, 0], [0, -1], [0, 1.5], [0, HANDOFF_ARTIFACT_CHUNK_BYTES + 1]] as const) {
      await expect(snapshot.read(offset, current, max)).rejects.toMatchObject({ code: 'invalid' });
    }

    // Caller retirement before read must not open the payload file
    const openSpy = vi.spyOn(fs.promises, 'open');
    live = false; await expect(snapshot.read(0, current)).rejects.toThrow('retired'); live = true;
    expect(openSpy).not.toHaveBeenCalled();

    // Direct assertCurrent() catches hardlink, file modification, directory replacement, and staging parent tampering
    const extraLink = path.join(root, 'payload-link');
    fs.linkSync(path.join(snapshot.root, 'payload'), extraLink);
    expect(() => snapshot.assertCurrent()).toThrow('artifact_changed');
    await expect(snapshot.read(0, current)).rejects.toMatchObject({ code: 'changed' });
    expect(openSpy).not.toHaveBeenCalled();
    openSpy.mockRestore();
    fs.unlinkSync(extraLink);
  } finally { await snapshot.cleanup(); }

  // Modifying frozen payload -> assertCurrent() and read() reject with changed; read() checks current() at every step
  const snapMod = await freeze();
  try {
    for (const failOnCall of [1, 2, 3, 4, 5, 6]) {
      let calls = 0;
      await expect(snapMod.read(0, () => { if (++calls === failOnCall) throw new Error(`retired-${failOnCall}`); })).rejects.toThrow(`retired-${failOnCall}`);
    }
    await fsp.writeFile(path.join(snapMod.root, 'payload'), 'Modified');
    expect(() => snapMod.assertCurrent()).toThrow('artifact_changed');
    await expect(snapMod.read(0, current)).rejects.toMatchObject({ code: 'changed' });
  } finally { await snapMod.cleanup(); }

  // Direct assertCurrent() catches tampered staging parent directory
  const snapParent = await freeze();
  const movedStaging = path.join(root, 'staging-moved');
  fs.renameSync(staging, movedStaging);
  fs.mkdirSync(staging, { mode: 0o700 });
  expect(() => snapParent.assertCurrent()).toThrow();
  await expect(snapParent.cleanup()).rejects.toThrow();
  removeTestTempDirSync(movedStaging);
  removeTestTempDirSync(staging);
  fs.mkdirSync(staging, { mode: 0o700 });

  // Idempotent second cleanup when root is already gone and parent is intact
  const snapClean = await freeze();
  await snapClean.cleanup();
  await expect(snapClean.cleanup()).resolves.toBeUndefined();

  // Direct verify() checks authorize and current() both during and after reading chunks, plus final assertCurrent()
  const snapVer = await freeze();
  try {
    let authCalls = 0;
    await expect(snapVer.verify(async () => { if (++authCalls === 1) throw new Error('auth-loop'); }, current)).rejects.toThrow('auth-loop');
    authCalls = 0;
    await expect(snapVer.verify(async () => { if (++authCalls === 2) throw new Error('auth-post'); }, current)).rejects.toThrow('auth-post');
    authCalls = 0;
    await expect(snapVer.verify(async () => {
      if (++authCalls === 2) await fsp.writeFile(path.join(snapVer.root, 'payload'), 'Post-loop-tamper');
    }, current)).rejects.toMatchObject({ code: 'changed' });
  } finally { await snapVer.cleanup(); }
});

it('sniffs all archive formats, extension-only archives, exact size ceiling, truncated samples, and binary/invalid UTF-8', () => {
  // ZIP magic variants (with NUL byte for path-only coverage)
  expect(artifactInspection('a.bin', Uint8Array.from([0x50, 0x4b, 3, 4, 0]), 5)).toMatchObject({ archive: true, detected: 'zip', coverage: 'path-only' });
  expect(artifactInspection('a.bin', Uint8Array.from([0x50, 0x4b, 5, 6, 0]), 5)).toMatchObject({ archive: true, detected: 'zip', coverage: 'path-only' });
  expect(artifactInspection('a.bin', Uint8Array.from([0x50, 0x4b, 7, 8, 0]), 5)).toMatchObject({ archive: true, detected: 'zip', coverage: 'path-only' });
  // GZIP, 7z, RAR, TAR
  expect(artifactInspection('a.bin', Uint8Array.from([0x1f, 0x8b, 0x08]), 3)).toMatchObject({ archive: true, detected: 'gzip' });
  expect(artifactInspection('a.bin', Uint8Array.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]), 6)).toMatchObject({ archive: true, detected: '7z' });
  expect(artifactInspection('a.bin', Uint8Array.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]), 6)).toMatchObject({ archive: true, detected: 'rar' });
  const tarBuf = Buffer.alloc(300, 0x20);
  tarBuf.write('ustar', 257, 'ascii');
  expect(artifactInspection('a.bin', tarBuf, tarBuf.length)).toMatchObject({ archive: true, detected: 'tar' });

  // Plain text vs extension-only archive vs binary (NUL / invalid UTF-8)
  expect(artifactInspection('notes.txt', Buffer.from('plain'), 5)).toMatchObject({ archive: false, coverage: 'raw-text', detected: 'text' });
  expect(artifactInspection('notes.tar', Buffer.from('plain'), 5)).toMatchObject({ archive: true, coverage: 'raw-text', detected: 'text' });
  expect(artifactInspection('blob.dat', Uint8Array.from([0x41, 0x00, 0x42]), 3)).toMatchObject({ archive: false, coverage: 'path-only', detected: 'binary' });
  expect(artifactInspection('blob.dat', Uint8Array.from([0xff, 0xfe]), 2)).toMatchObject({ archive: false, coverage: 'path-only', detected: 'binary' });

  // Exact HANDOFF_SECRET_CONTENT_MAX_BYTES ceiling is still raw-text; +1 byte or truncated sample is path-only
  const exactMax = Buffer.alloc(HANDOFF_SECRET_CONTENT_MAX_BYTES, 0x61);
  expect(artifactInspection('exact.txt', exactMax, HANDOFF_SECRET_CONTENT_MAX_BYTES)).toMatchObject({ coverage: 'raw-text', detected: 'text' });
  expect(artifactInspection('over.txt', exactMax, HANDOFF_SECRET_CONTENT_MAX_BYTES + 1)).toMatchObject({ coverage: 'path-only', detected: 'binary' });
  expect(artifactInspection('trunc.txt', Buffer.from('hi'), 10)).toMatchObject({ coverage: 'path-only', detected: 'binary' });
});

it('verifyArtifactManifest rejects invalid shape and tampered manifest digest', () => {
  expect(() => verifyArtifactManifest(null)).toThrow('artifact_invalid');
  const sealed = sealArtifactManifest({
    v: 1,
    kind: 'artifact',
    file: { name: 'notes.txt', size: 5, sha256: createHash('sha256').update('hello').digest('hex') },
    inspection: { detected: 'text', archive: false, coverage: 'raw-text' },
  });
  expect(verifyArtifactManifest(sealed)).toEqual(sealed);
  expect(() => verifyArtifactManifest({ ...sealed, manifest_sha256: 'f'.repeat(64) })).toThrow('artifact_hash_mismatch');
});

it('openFrozenHandoffArtifact restores valid frozen artifacts and rejects tampered manifests, files, secrets, or revoked authority', async () => {
  source = path.join(root, 'notes.txt');
  await fsp.writeFile(source, 'Restorable content');
  const frozen = await freeze();
  try {
    const auth = vi.fn(async () => {});
    const restored = await openFrozenHandoffArtifact(frozen.root, frozen.manifest, auth, current);
    expect(auth).toHaveBeenCalled();
    expect((await restored.read(0, current)).toString()).toBe('Restorable content');

    // Authority or current() failure prevents restoration before touching staging or after verification
    const lstatSpy = vi.spyOn(fs, 'lstatSync');
    await expect(openFrozenHandoffArtifact(frozen.root, frozen.manifest, async () => { throw new Error('denied'); }, current)).rejects.toThrow('denied');
    expect(lstatSpy).not.toHaveBeenCalled();
    live = false;
    await expect(openFrozenHandoffArtifact(frozen.root, frozen.manifest, async () => {}, current)).rejects.toThrow('retired');
    live = true;
    expect(lstatSpy).not.toHaveBeenCalled();
    lstatSpy.mockRestore();

    // Failing current() at post-directory check (call 2) and post-verify check (last call)
    let cCalls = 0;
    await expect(openFrozenHandoffArtifact(frozen.root, frozen.manifest, async () => {}, () => { if (++cCalls === 2) throw new Error('retired-2'); })).rejects.toThrow('retired-2');
    const emptySource = path.join(root, 'empty.txt');
    await fsp.writeFile(emptySource, '');
    const emptyFrozen = await freezeHandoffArtifact({ source: emptySource, stagingRoot: staging, id: randomUUID(), authorize: async () => {}, current });
    try {
      // On 0-byte file, verify() loop does NOT run (offset < 0 is false, killing < -> <=): authorize runs once before stage + once after loop = 2 total!
      const emptyAuth = vi.fn(async () => {});
      await openFrozenHandoffArtifact(emptyFrozen.root, emptyFrozen.manifest, emptyAuth, current);
      expect(emptyAuth).toHaveBeenCalledTimes(2);
    } finally { await emptyFrozen.cleanup(); }

    // Tampered manifest hash -> hash_mismatch
    await expect(openFrozenHandoffArtifact(frozen.root, { ...frozen.manifest, manifest_sha256: 'a'.repeat(64) }, async () => {}, current))
      .rejects.toMatchObject({ code: 'hash_mismatch' });

    // Inspection mismatch in manifest (valid sealed manifest with wrong detected/archive/coverage) -> hash_mismatch
    const wrongArchiveManifest = sealArtifactManifest({
      ...frozen.manifest,
      inspection: { detected: 'text', archive: true, coverage: 'raw-text' },
    });
    await expect(openFrozenHandoffArtifact(frozen.root, wrongArchiveManifest, async () => {}, current))
      .rejects.toMatchObject({ code: 'hash_mismatch' });

    // Hardlinked payload -> unsafe_entry
    const link = path.join(root, 'restored-link');
    fs.linkSync(path.join(frozen.root, 'payload'), link);
    await expect(openFrozenHandoffArtifact(frozen.root, frozen.manifest, async () => {}, current))
      .rejects.toMatchObject({ code: 'unsafe_entry' });
    fs.unlinkSync(link);

    // Wrong payload size -> unsafe_entry
    await fsp.writeFile(path.join(frozen.root, 'payload'), 'short');
    await expect(openFrozenHandoffArtifact(frozen.root, frozen.manifest, async () => {}, current))
      .rejects.toMatchObject({ code: 'unsafe_entry' });

    // Same size but wrong content hash -> hash_mismatch
    await fsp.writeFile(path.join(frozen.root, 'payload'), 'XXXXXXXXXXXXXXXXXX');
    await expect(openFrozenHandoffArtifact(frozen.root, frozen.manifest, async () => {}, current))
      .rejects.toMatchObject({ code: 'hash_mismatch' });

    // Secret content matching a forged manifest -> secret_blocked
    const secretPayload = `ghp_${'a'.repeat(36)}`;
    await fsp.writeFile(path.join(frozen.root, 'payload'), secretPayload);
    const secretManifest = sealArtifactManifest({
      v: 1,
      kind: 'artifact',
      file: { name: 'notes.txt', size: secretPayload.length, sha256: createHash('sha256').update(secretPayload).digest('hex') },
      inspection: { detected: 'text', archive: false, coverage: 'raw-text' },
    });
    await expect(openFrozenHandoffArtifact(frozen.root, secretManifest, async () => {}, current))
      .rejects.toMatchObject({ code: 'secret_blocked' });

    // Directory instead of file payload -> unsafe_entry
    await fsp.unlink(path.join(frozen.root, 'payload'));
    await fsp.mkdir(path.join(frozen.root, 'payload'));
    await expect(openFrozenHandoffArtifact(frozen.root, frozen.manifest, async () => {}, current))
      .rejects.toMatchObject({ code: 'unsafe_entry' });
  } finally { await frozen.cleanup(); }
});

it('reauthorizes the resolved final source before opening and reading, and detects mid-freeze source mutation', async () => {
  await fsp.writeFile(source, 'File bytes'); const seen: string[] = [];
  const snapshot = await freezeHandoffArtifact({ source, stagingRoot: staging, id: randomUUID(), current,
    authorize: async resolved => { expect(resolved).toBe(source); seen.push(resolved); } });
  try { expect(seen.length).toBeGreaterThan(2); } finally { await snapshot.cleanup(); }

  // Source changed between initial stat and open/read -> changed before mkdir and no partial left in staging
  let authCall = 0;
  const mkdirSpy = vi.spyOn(fs.promises, 'mkdir');
  await expect(freezeHandoffArtifact({
    source,
    stagingRoot: staging,
    id: randomUUID(),
    current,
    authorize: async () => {
      if (++authCall === 2) await fsp.writeFile(source, 'Mutated mid-freeze!');
    },
  })).rejects.toMatchObject({ code: 'changed' });
  expect(mkdirSpy).not.toHaveBeenCalled();
  mkdirSpy.mockRestore();
  expect(await fsp.readdir(staging)).toEqual([]);

  // Authorize failure on call 2 stops before mkdir; call 3 stops before reading; call 4 stops before verify
  for (const [failCall, expectMkdir] of [[2, false], [3, true], [4, true]] as const) {
    let n = 0;
    const mk = vi.spyOn(fs.promises, 'mkdir');
    await expect(freezeHandoffArtifact({
      source,
      stagingRoot: staging,
      id: randomUUID(),
      current,
      authorize: async () => { if (++n === failCall) throw new HandoffArtifactError('refused'); },
    })).rejects.toMatchObject({ code: 'refused' });
    expect(n).toBe(failCall);
    if (!expectMkdir) expect(mk).not.toHaveBeenCalled();
    mk.mockRestore();
    expect(await fsp.readdir(staging)).toEqual([]);
  }

  // Tampering staged payload right before final frozen.verify() causes freeze to fail and clean up
  const idTamper = randomUUID();
  let tamperCalls = 0;
  await expect(freezeHandoffArtifact({
    source,
    stagingRoot: staging,
    id: idTamper,
    current,
    authorize: async () => {
      if (++tamperCalls === 5) await fsp.writeFile(path.join(staging, idTamper, 'payload'), 'Tampered!');
    },
  })).rejects.toMatchObject({ code: 'changed' });
  expect(await fsp.readdir(staging)).toEqual([]);

  // Parent directory swapped mid-freeze -> changed and no partial left in staging
  const subDir = path.join(root, 'sub-parent');
  await fsp.mkdir(subDir);
  const subFile = path.join(subDir, 'item.txt');
  await fsp.writeFile(subFile, 'before swap');
  let swapCall = 0;
  await expect(freezeHandoffArtifact({
    source: subFile,
    stagingRoot: staging,
    id: randomUUID(),
    current,
    authorize: async () => {
      if (++swapCall === 2) {
        await fsp.rename(subDir, path.join(root, 'sub-parent-moved'));
        await fsp.mkdir(subDir);
        await fsp.writeFile(subFile, 'after swap');
      }
    },
  })).rejects.toMatchObject({ code: 'changed' });
  expect(await fsp.readdir(staging)).toEqual([]);
});

it('does not open a source or stage it when resolved-source authorization or entry current() refuses', async () => {
  await fsp.writeFile(source, 'File bytes'); const open = vi.spyOn(fs.promises, 'open');
  const authSpy = vi.fn(async () => {});
  const admitSpy = vi.fn();
  live = false;
  await expect(freezeHandoffArtifact({ source, stagingRoot: staging, id: randomUUID(), current, authorize: authSpy, admit: admitSpy })).rejects.toThrow('retired');
  expect(authSpy).not.toHaveBeenCalled();
  expect(admitSpy).not.toHaveBeenCalled();
  live = true;
  await expect(freezeHandoffArtifact({ source, stagingRoot: staging, id: randomUUID(), current, admit: admitSpy,
    authorize: async () => { throw new Error('Outside Files sandbox'); } })).rejects.toThrow('Outside Files sandbox');
  expect(admitSpy).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled(); expect(await fsp.readdir(staging)).toEqual([]);
});

it('admits an 8 GiB size boundary before content copying with a tiny physical fixture', async () => {
  await fsp.writeFile(source, Buffer.alloc(17)); sourceSize(HANDOFF_ARTIFACT_BOUNDS.perFileBytes);
  const admitted = vi.fn((size: number) => { expect(size).toBe(8 * 1024 ** 3); throw new HandoffArtifactError('cancelled'); });
  await expect(freezeHandoffArtifact({ source, stagingRoot: staging, id: randomUUID(), current, authorize: async () => {}, admit: admitted })).rejects.toMatchObject({ code: 'cancelled' });
  expect(admitted).toHaveBeenCalledOnce(); expect(await fsp.readdir(staging)).toEqual([]);
});
