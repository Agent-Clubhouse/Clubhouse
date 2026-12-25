import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canonicalHandoffManifest, HANDOFF_TRANSFER_DEFAULTS, summarizeHandoffManifest, type HandoffWorktreeManifest } from '../../shared/handoff-manifest';
import type { Handoff } from '../../shared/handoffs';
import { HANDOFF_CHUNK_BYTES } from '../../shared/handoff-transfer';
import type { HandoffSecretPolicy } from './handoff-secret-settings';
import { HandoffSnapshotError } from './handoff-snapshot';
import { HandoffTransferSource } from './handoff-transfer-source';
import {
  receiveHandoffSnapshot,
  HandoffTransferInterrupted,
  HandoffTransferRefused,
  Staging,
  type ReceiveHandoffSnapshotOptions,
} from './handoff-transfer-receiver';

let root: string; let incoming: string; let outgoing: string;
const machine = Array(16).fill('ab').join(':'); const peer = Array(16).fill('cd').join(':');
const hash = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex');

// Each chunk crosses real file descriptors and fsync boundaries on both endpoints.
describe('real-I/O handoff transport', { timeout: 30_000 }, () => {
  beforeEach(() => {
    // Use native realpath so Windows 8.3 short paths (e.g. RUNNER~1) match realFolder()'s fs.promises.realpath().
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-receive-')));
    incoming = path.join(root, 'incoming'); outgoing = path.join(root, 'outgoing');
    fs.mkdirSync(incoming); fs.mkdirSync(outgoing); fs.mkdirSync(path.join(outgoing, 'files'));
  });
  afterEach(() => removeTestTempDirSync(root));

  function fixture(bytes = Buffer.alloc(600 * 1024, 17), manifestOverrides: Partial<HandoffWorktreeManifest> = {}, bundleBytes?: Buffer) {
    const id = randomUUID(); const name = 'fixtures/selected.bin';
    const manifest: HandoffWorktreeManifest = {
      v: 1,
      repo: { branch: 'main', base: 'a'.repeat(40), remote: null },
      include: { tracked_changes: true, untracked: true, ignored: ['fixtures/*.bin'] },
      exclude: ['**/node_modules/**'],
      files: [{ path: name, size: bytes.length, mode: '100644', sha256: hash(bytes) }],
      deletions: [],
      ...(bundleBytes ? { bundle: { size: bundleBytes.length, sha256: hash(bundleBytes) } } : {}),
      total_bytes: bytes.length + (bundleBytes?.length ?? 0),
      manifest_sha256: 'b'.repeat(64),
      ...manifestOverrides,
    };
    manifest.manifest_sha256 = hash(canonicalHandoffManifest(manifest));
    fs.mkdirSync(path.join(outgoing, 'files', 'fixtures'), { recursive: true });
    fs.writeFileSync(path.join(outgoing, 'files', name), bytes);
    if (bundleBytes) fs.writeFileSync(path.join(outgoing, 'bundle.bin'), bundleBytes);
    const target = { machine: peer, agentId: 'receiver' };
    const record: Handoff = {
      schemaVersion: 1, id, createdAt: Date.now(), updatedAt: Date.now(), version: 2, state: 'accepted', history: [],
      from: { machine, agentId: 'sender' }, to: target, acceptance: { by: target, target },
      task: { title: 'Continue', brief: 'Work' }, mode: 'worktree', manifest: summarizeHandoffManifest(manifest),
    };
    const sender = new HandoffTransferSource({
      machine,
      record: () => record,
      authorize: async () => {},
      prepared: async () => ({ snapshot: { root: outgoing, manifest }, source: { bounds: HANDOFF_TRANSFER_DEFAULTS } }),
    });
    const options: ReceiveHandoffSnapshotOptions = {
      id, stagingRoot: incoming, expected: record.manifest!, bounds: HANDOFF_TRANSFER_DEFAULTS,
      authorize: async () => {}, request: (request) => sender.receive(peer, request),
    };
    return { bytes, name, id, manifest, record, sender, options };
  }

  it('copies selected ignored bytes over 512 KiB through the source boundary and verifies every hash', async () => {
    const f = fixture(); const progress = vi.fn(async () => {}); f.options.progress = progress;
    const received = await receiveHandoffSnapshot(f.options);
    expect(received.manifest).toEqual(f.manifest);
    expect(fs.readFileSync(path.join(received.root, 'files', f.name))).toEqual(f.bytes);
    expect(progress).toHaveBeenLastCalledWith(f.bytes.length, f.bytes.length); await f.sender.close();
  });

  it('transfers and verifies an optional git bundle alongside snapshot files', async () => {
    const bundleBytes = Buffer.from('# v2 git bundle\nplaceholder-bundle-payload');
    const f = fixture(Buffer.from('file body'), {}, bundleBytes);
    try {
      const received = await receiveHandoffSnapshot(f.options);
      expect(fs.readFileSync(path.join(received.root, 'bundle.bin'))).toEqual(bundleBytes);
      expect(fs.readFileSync(path.join(received.root, 'files', f.name))).toEqual(f.bytes);
    } finally { await f.sender.close(); }
  });

  it('reports verification reads after the last transfer progress update (#5573)', async () => {
    const f = fixture();
    const progress = vi.fn(async (_done: number, _total: number) => {});
    const verificationProgress = vi.fn();
    try {
      await receiveHandoffSnapshot({ ...f.options, progress, verificationProgress });
      expect(progress).toHaveBeenLastCalledWith(f.bytes.length, f.bytes.length);
      expect(verificationProgress.mock.invocationCallOrder[0]).toBeGreaterThan(progress.mock.invocationCallOrder.at(-1)!);
    } finally { await f.sender.close(); }
  });

  it('resumes at its fsynced file offset after both transport endpoints restart, and skips reads when already complete', async () => {
    const f = fixture(); const transport = f.options.request; let chunks = 0;
    f.options.request = async (request) => { if (request.op === 'read' && ++chunks === 2) throw new Error('disconnected'); return transport(request); };
    await expect(receiveHandoffSnapshot(f.options)).rejects.toBeInstanceOf(HandoffTransferInterrupted);
    expect(fs.statSync(path.join(incoming, f.id, 'files', f.name)).size).toBe(HANDOFF_CHUNK_BYTES); await f.sender.close();

    const restarted = new HandoffTransferSource({ machine, record: () => f.record, authorize: async () => {}, prepared: async () => ({ snapshot: { root: outgoing, manifest: f.manifest }, source: { bounds: HANDOFF_TRANSFER_DEFAULTS } }) });
    const offsets: number[] = [];
    f.options.request = async (request) => { if (request.op === 'read') offsets.push(request.offset); return restarted.receive(peer, request); };
    const result = await receiveHandoffSnapshot(f.options);
    expect(offsets[0]).toBe(HANDOFF_CHUNK_BYTES); expect(fs.readFileSync(path.join(result.root, 'files', f.name))).toEqual(f.bytes);

    // Re-running when artifact is already at exact artifact.size skips all read requests and verifies cleanly.
    const secondReads: number[] = [];
    f.options.request = async (request) => { if (request.op === 'read') secondReads.push(request.offset); return restarted.receive(peer, request); };
    await receiveHandoffSnapshot(f.options);
    expect(secondReads).toEqual([]);
    await restarted.close();
  });

  it('validates existing staging manifest.json and partial file sizes on resume', async () => {
    const f = fixture(Buffer.from('plain work'));
    try {
      // 1. Existing manifest.json at exact 2 MiB boundary succeeds on resume; 2 MiB + 1 rejects bounds_exceeded
      const stageDir = path.join(incoming, f.id);
      fs.mkdirSync(stageDir, { recursive: true });
      const rawJson = JSON.stringify(f.manifest);
      const exact2MiB = rawJson + ' '.repeat(2 * 1024 ** 2 - Buffer.byteLength(rawJson));
      fs.writeFileSync(path.join(stageDir, 'manifest.json'), exact2MiB);
      await expect(receiveHandoffSnapshot(f.options)).resolves.toMatchObject({ manifest: f.manifest });
      removeTestTempDirSync(stageDir);

      fs.mkdirSync(stageDir, { recursive: true });
      fs.writeFileSync(path.join(stageDir, 'manifest.json'), Buffer.alloc(2 * 1024 ** 2 + 1, 0x20));
      await expect(receiveHandoffSnapshot(f.options)).rejects.toMatchObject({ code: 'bounds_exceeded' });
      expect(fs.readdirSync(incoming)).toEqual([]);

      // 2. Existing manifest.json belonging to a different manifest -> hash_mismatch and cleaned up
      fs.mkdirSync(stageDir, { recursive: true });
      const otherManifest = { ...f.manifest, repo: { ...f.manifest.repo, branch: 'other' } };
      otherManifest.manifest_sha256 = hash(canonicalHandoffManifest(otherManifest));
      fs.writeFileSync(path.join(stageDir, 'manifest.json'), JSON.stringify(otherManifest));
      await expect(receiveHandoffSnapshot(f.options)).rejects.toMatchObject({ code: 'hash_mismatch' });
      expect(fs.readdirSync(incoming)).toEqual([]);

      // 3. Existing partial file larger than artifact.size -> hash_mismatch before final verification, and cleaned up
      fs.mkdirSync(path.join(stageDir, 'files', 'fixtures'), { recursive: true });
      fs.writeFileSync(path.join(stageDir, 'manifest.json'), JSON.stringify(f.manifest));
      fs.writeFileSync(path.join(stageDir, 'files', f.name), Buffer.alloc(f.bytes.length + 1, 1));
      const verifySpy = vi.fn();
      await expect(receiveHandoffSnapshot({ ...f.options, verificationProgress: verifySpy })).rejects.toMatchObject({ code: 'hash_mismatch' });
      expect(verifySpy).not.toHaveBeenCalled();
      expect(fs.readdirSync(incoming)).toEqual([]);
    } finally { await f.sender.close(); }
  });

  it('validates id, stagingRoot symlink, refusal propagation, manifest envelope, summary mismatch, and metadata secrets', async () => {
    const f = fixture(Buffer.from('plain work'));
    try {
      // Invalid id fails before any request
      const reqSpy = vi.fn(f.options.request);
      await expect(receiveHandoffSnapshot({ ...f.options, id: 'not-a-uuid', request: reqSpy })).rejects.toThrow();
      expect(reqSpy).not.toHaveBeenCalled();

      // Symlinked stagingRoot -> invalid_staging
      if (process.platform !== 'win32') {
        const linkRoot = path.join(root, 'incoming-link');
        fs.symlinkSync(incoming, linkRoot, 'dir');
        await expect(receiveHandoffSnapshot({ ...f.options, stagingRoot: linkRoot })).rejects.toMatchObject({ code: 'invalid_staging' });
      }

      // HandoffTransferRefused is propagated intact (not downgraded to HandoffTransferInterrupted)
      await expect(receiveHandoffSnapshot({
        ...f.options,
        request: async () => { throw new HandoffTransferRefused('agreement_binding'); },
      })).rejects.toMatchObject({ name: 'Error', diagnostic: 'agreement_binding' });
      await expect(receiveHandoffSnapshot({
        ...f.options,
        request: async () => { throw new HandoffTransferRefused('agreement_binding'); },
      })).rejects.toBeInstanceOf(HandoffTransferRefused);

      // Malformed manifest envelopes -> hash_mismatch
      for (const badReply of [null, [], {}, { wrong: 1 }, { manifest: f.manifest, extra: true }]) {
        await expect(receiveHandoffSnapshot({ ...f.options, request: async () => badReply })).rejects.toMatchObject({ code: 'hash_mismatch' });
      }

      // Summary mismatch (fileCount, totalBytes, sha256, forged canonical digest) must reject BEFORE any file reads
      const expectZeroReads = async (override: Partial<ReceiveHandoffSnapshotOptions>) => {
        let reads = 0;
        const baseReq = override.request ?? f.options.request;
        await expect(receiveHandoffSnapshot({
          ...f.options,
          ...override,
          request: async (req) => { if (req.op === 'read') reads++; return baseReq(req); },
        })).rejects.toMatchObject({ code: 'hash_mismatch' });
        expect(reads).toBe(0);
        expect(fs.readdirSync(incoming)).toEqual([]);
      };
      await expectZeroReads({ expected: { ...f.options.expected, fileCount: 99 } });
      await expectZeroReads({ expected: { ...f.options.expected, totalBytes: 99 } });
      await expectZeroReads({ expected: { ...f.options.expected, sha256: 'c'.repeat(64) } });
      const forged = { ...f.manifest, manifest_sha256: 'd'.repeat(64) };
      await expectZeroReads({ expected: { ...f.options.expected, sha256: 'd'.repeat(64) }, request: async () => ({ manifest: forged }) });

      // Metadata secret blocked before staging directory allocation or any file read
      const token = `ghp_${'a'.repeat(36)}`;
      const secretManifest = { ...f.manifest, repo: { ...f.manifest.repo, branch: `feat/${token}` } };
      secretManifest.manifest_sha256 = hash(canonicalHandoffManifest(secretManifest));
      let reads = 0;
      await expect(receiveHandoffSnapshot({
        ...f.options,
        expected: summarizeHandoffManifest(secretManifest),
        request: async (req) => { if (req.op === 'read') reads++; return { manifest: secretManifest }; },
      })).rejects.toMatchObject({ code: 'secret_blocked' });
      expect(reads).toBe(0);
      expect(fs.readdirSync(incoming)).toEqual([]);
    } finally { await f.sender.close(); }
  });

  it('re-checks authorize() before/after manifest, before artifact reads, and before/after final verification', async () => {
    const f = fixture(Buffer.from('plain work'));
    try {
      // Total authorize calls for a single-chunk transfer:
      // 1 (pre-manifest), 2 (post-manifest), 3 (artifact loop), 4 (pre-read), 5 (post-read), 6 (pre-verify), 7 (post-verify)
      for (const failOnCall of [1, 2, 3, 6, 7]) {
        let count = 0;
        await expect(receiveHandoffSnapshot({
          ...f.options,
          authorize: async () => { if (++count === failOnCall) throw new HandoffSnapshotError('source_changed'); },
        })).rejects.toMatchObject({ code: 'source_changed' });
        expect(fs.readdirSync(incoming)).toEqual([]);
      }
    } finally { await f.sender.close(); }
  });

  it('rejects every malformed or tampered chunk envelope and removes the entire receiving allocation', async () => {
    const f = fixture(Buffer.from('plain work'));
    const validChunk = {
      offset: 0,
      totalBytes: f.bytes.length,
      data: f.bytes.toString('base64'),
      sha256: hash(f.bytes),
      eof: true,
    };
    const oversize = Buffer.alloc(HANDOFF_CHUNK_BYTES + 1, 7);
    const badChunks: unknown[] = [
      null,
      { ...validChunk, extra: 1 },
      { ...validChunk, offset: 1 },
      { ...validChunk, totalBytes: f.bytes.length + 1 },
      { ...validChunk, data: 123 },
      { ...validChunk, data: 'A'.repeat(Math.ceil(HANDOFF_CHUNK_BYTES / 3) * 4 + 4) },
      { ...validChunk, data: 'not!base64!' },
      { ...validChunk, data: 'AB==', sha256: hash(Buffer.from('AB==', 'base64')) }, // non-canonical base64 pad bits
      { ...validChunk, sha256: 42 },
      { ...validChunk, sha256: 'Z'.repeat(64) },
      { ...validChunk, data: '', sha256: hash(Buffer.alloc(0)), eof: false },
      { ...validChunk, data: Buffer.from('corruption').toString('base64') },
      { ...validChunk, data: oversize.toString('base64'), sha256: hash(oversize), eof: false },
      { ...validChunk, data: Buffer.alloc(f.bytes.length + 1, 9).toString('base64'), sha256: hash(Buffer.alloc(f.bytes.length + 1, 9)), eof: false },
      { ...validChunk, eof: false },
    ];
    try {
      for (const bad of badChunks) {
        await expect(receiveHandoffSnapshot({
          ...f.options,
          request: async (req) => req.op === 'manifest' ? { manifest: f.manifest } : bad,
        })).rejects.toMatchObject({ code: 'hash_mismatch' });
        expect(fs.readdirSync(incoming)).toEqual([]);
      }
      // Isolated check: 1-byte file with non-canonical base64 pad bits ('AB==' decodes to 1 byte matching sha256 & eof: true)
      const f1 = fixture(Buffer.from('AB==', 'base64'));
      try {
        await expect(receiveHandoffSnapshot({
          ...f1.options,
          request: async (req) => req.op === 'manifest' ? { manifest: f1.manifest } : {
            offset: 0, totalBytes: 1, data: 'AB==', sha256: hash(f1.bytes), eof: true,
          },
        })).rejects.toMatchObject({ code: 'hash_mismatch' });
        expect(fs.readdirSync(incoming)).toEqual([]);
      } finally { await f1.sender.close(); }

      // Isolated check: >HANDOFF_CHUNK_BYTES on a 600 KiB file where offset + bytes.length < artifact.size and eof: false
      const fLarge = fixture(Buffer.alloc(600 * 1024, 5));
      try {
        await expect(receiveHandoffSnapshot({
          ...fLarge.options,
          request: async (req) => req.op === 'manifest' ? { manifest: fLarge.manifest } : {
            offset: 0, totalBytes: fLarge.bytes.length, data: oversize.toString('base64'), sha256: hash(oversize), eof: false,
          },
        })).rejects.toMatchObject({ code: 'hash_mismatch' });
        expect(fs.readdirSync(incoming)).toEqual([]);
      } finally { await fLarge.sender.close(); }
    } finally { await f.sender.close(); }
  });

  it('rejects receiver-side secrets, honors secretPolicy, and wraps unexpected errors as filesystem_failed', async () => {
    const f = fixture(Buffer.from(`ghp_${'a'.repeat(36)}`));
    try {
      // Deliberately bypass sender checks to model a malicious peer with a valid manifest.
      f.options.request = async (request) => request.op === 'manifest' ? { manifest: f.manifest } : {
        offset: request.offset, totalBytes: f.bytes.length, data: f.bytes.subarray(request.offset).toString('base64'), sha256: hash(f.bytes.subarray(request.offset)), eof: true,
      };
      await expect(receiveHandoffSnapshot(f.options)).rejects.toMatchObject({ code: 'secret_blocked' });
      expect(fs.readdirSync(incoming)).toEqual([]);
    } finally { await f.sender.close(); }

    // secretPolicy is forwarded to verifyHandoffSnapshot (untrusted policy rejects with secret_blocked)
    const f2 = fixture(Buffer.from('clean data'));
    try {
      await expect(receiveHandoffSnapshot({
        ...f2.options,
        secretPolicy: { assertCurrent: () => {} } as unknown as HandoffSecretPolicy,
      })).rejects.toMatchObject({ name: 'HandoffSnapshotError', code: 'secret_blocked' });
      expect(fs.readdirSync(incoming)).toEqual([]);

      // Unexpected non-snapshot error during transfer is normalized to filesystem_failed and cleans up
      await expect(receiveHandoffSnapshot({
        ...f2.options,
        authorize: async () => { throw new Error('unexpected io error'); },
      })).rejects.toMatchObject({ name: 'HandoffSnapshotError', code: 'filesystem_failed' });
      expect(fs.readdirSync(incoming)).toEqual([]);
    } finally { await f2.sender.close(); }
  });

  it('detects mid-transfer file tampering and marks cleanupFailed when staging parent is compromised', async () => {
    const f = fixture(Buffer.from('plain work'));
    try {
      // Tamper with the open destination file (truncate/write extra byte) while awaiting the read response -> source_changed.
      const transport = f.options.request;
      await expect(receiveHandoffSnapshot({
        ...f.options,
        request: async (req) => {
          const reply = await transport(req);
          if (req.op === 'read') {
            fs.writeFileSync(path.join(incoming, f.id, 'files', f.name), 'tampered');
          }
          return reply;
        },
      })).rejects.toMatchObject({ code: 'source_changed' });
      expect(fs.readdirSync(incoming)).toEqual([]);

      // Adding a hardlink to the open destination file (nlink === 2n, size still 0) during read -> source_changed
      const extraLink = path.join(root, 'dest-hardlink');
      await expect(receiveHandoffSnapshot({
        ...f.options,
        request: async (req) => {
          const reply = await transport(req);
          if (req.op === 'read') fs.linkSync(path.join(incoming, f.id, 'files', f.name), extraLink);
          return reply;
        },
      })).rejects.toMatchObject({ code: 'source_changed' });
      fs.unlinkSync(extraLink);
      expect(fs.readdirSync(incoming)).toEqual([]);

      // Compromising the pinned staging root after chunk handle close (authorize call 6) prevents unsafe recursive removal
      // and sets cleanupFailed on HandoffSnapshotError only. Running after handle.close() keeps rename portable on Windows NTFS.
      const f2 = fixture(Buffer.from('plain work'));
      try {
        const movedRoot = path.join(root, 'incoming-moved');
        let authCalls = 0;
        const err = await receiveHandoffSnapshot({
          ...f2.options,
          authorize: async () => {
            if (++authCalls === 6) {
              fs.renameSync(incoming, movedRoot);
              fs.mkdirSync(incoming);
            }
          },
        }).catch(e => e);
        expect(err).toMatchObject({ name: 'HandoffSnapshotError', code: 'unsafe_entry', cleanupFailed: true });
      } finally { await f2.sender.close(); }

      // Same compromised staging cleanup on a HandoffTransferRefused must NOT attach cleanupFailed.
      const f3 = fixture(Buffer.from('plain work'));
      try {
        const movedRoot2 = path.join(root, 'incoming-moved-2');
        let authCalls = 0;
        const refusedErr = await receiveHandoffSnapshot({
          ...f3.options,
          authorize: async () => {
            if (++authCalls === 6) {
              fs.renameSync(incoming, movedRoot2);
              fs.mkdirSync(incoming);
              throw new HandoffTransferRefused('peer_or_link');
            }
          },
        }).catch(e => e);
        expect(refusedErr).toBeInstanceOf(HandoffTransferRefused);
        expect('cleanupFailed' in refusedErr).toBe(false);
      } finally { await f3.sender.close(); }
    } finally { await f.sender.close(); }
  });

  it('sends zero file content when the sender scan blocks a forged prepared snapshot', async () => {
    const f = fixture(Buffer.from(`ghp_${'a'.repeat(36)}`)); const transport = f.options.request; let reads = 0;
    f.options.request = async (request) => { if (request.op === 'read') reads++; return transport(request); };
    await expect(receiveHandoffSnapshot(f.options)).rejects.toBeInstanceOf(HandoffTransferInterrupted);
    expect(reads).toBe(0); expect(fs.readdirSync(incoming)).toEqual([]); await f.sender.close();
  });

  it('refuses a planted receiving parent link without modifying its outside target', async () => {
    const f = fixture(Buffer.from('plain work')); const outside = path.join(root, 'outside'); fs.mkdirSync(outside);
    fs.mkdirSync(path.join(incoming, f.id)); fs.mkdirSync(path.join(incoming, f.id, 'files'));
    fs.symlinkSync(outside, path.join(incoming, f.id, 'files', 'fixtures'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(receiveHandoffSnapshot(f.options)).rejects.toMatchObject({ code: 'unsafe_entry' });
    expect(fs.readdirSync(outside)).toEqual([]); await f.sender.close();
  });

  it('Staging enforces path confinement, non-create directory check, sync/async parent pinning, and hardlink/dir leaf rejection', async () => {
    const stageRoot = path.join(incoming, 'stage-unit');
    const stage = new Staging(stageRoot);

    // directory(..., false) must not create a missing directory
    await expect(stage.directory(stageRoot, false)).rejects.toThrow();
    expect(fs.existsSync(stageRoot)).toBe(false);

    // Create and pin stageRoot
    await stage.directory(stageRoot, true);
    await expect(stage.check()).resolves.toBeUndefined();
    expect(() => stage.checkSync()).not.toThrow();

    // open() rejects traversal, empty relative path (root itself), and outside absolute paths
    await expect(stage.open(path.join(stageRoot, '..', 'escape.txt'))).rejects.toMatchObject({ code: 'unsafe_entry' });
    await expect(stage.open(stageRoot)).rejects.toMatchObject({ code: 'unsafe_entry' });
    await expect(stage.open(path.join(root, 'elsewhere.txt'))).rejects.toMatchObject({ code: 'unsafe_entry' });

    // open() rejects a hardlinked leaf (nlink === 2) and closes its handle cleanly
    const otherFile = path.join(root, 'other.txt');
    const linkedLeaf = path.join(stageRoot, 'hardlinked.txt');
    fs.writeFileSync(otherFile, 'secret');
    fs.linkSync(otherFile, linkedLeaf);
    await expect(stage.open(linkedLeaf)).rejects.toMatchObject({ code: 'unsafe_entry' });
    fs.unlinkSync(linkedLeaf);

    // open() rejects a directory at the leaf path
    fs.mkdirSync(path.join(stageRoot, 'dir-leaf'));
    await expect(stage.open(path.join(stageRoot, 'dir-leaf'))).rejects.toThrow();

    // Replacing pinned stageRoot with a new directory (different inode) breaks both check() and checkSync()
    const moved = path.join(root, 'stage-moved');
    fs.renameSync(stageRoot, moved);
    fs.mkdirSync(stageRoot);
    await expect(stage.check()).rejects.toMatchObject({ code: 'unsafe_entry' });
    expect(() => stage.checkSync()).toThrow(HandoffSnapshotError);

    // Replacing with a regular file also breaks check() and checkSync()
    fs.rmdirSync(stageRoot);
    fs.writeFileSync(stageRoot, 'not a dir');
    await expect(stage.check()).rejects.toMatchObject({ code: 'unsafe_entry' });
    expect(() => stage.checkSync()).toThrow(HandoffSnapshotError);

    // Replacing with a symlink (POSIX) also breaks check() and checkSync()
    if (process.platform !== 'win32') {
      fs.unlinkSync(stageRoot);
      fs.symlinkSync(moved, stageRoot);
      await expect(stage.check()).rejects.toMatchObject({ code: 'unsafe_entry' });
      expect(() => stage.checkSync()).toThrow(HandoffSnapshotError);
    }
  });
});
