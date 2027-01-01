/** Receives a single artifact with the existing offset/chunk transport; never applies Git or extracts archives. */
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import type { HandoffTransferBounds } from '../../shared/handoff-manifest';
import { HANDOFF_ARTIFACT_BOUNDS, HANDOFF_ARTIFACT_CHUNK_BYTES, HANDOFF_ARTIFACT_IN_FLIGHT, supportsHandoffArtifactTransfer, isArtifactId, canonicalHandoffArtifactManifest, decodeHandoffArtifactChunk, artifactMetadataFindings, type HandoffArtifactManifest } from '../../shared/handoff-artifacts';
import type { HandoffTransferRequest } from '../../shared/handoff-transfer';
import { HandoffTransferInterrupted, HandoffTransferRefused, Staging } from './handoff-transfer-receiver';
import { HandoffArtifactError, artifactFailure, verifyArtifactManifest, openFrozenHandoffArtifact } from './handoff-artifact-files';

export interface ReceiveHandoffArtifactOptions {
  id: string; stagingRoot: string; manifest: HandoffArtifactManifest; bounds?: HandoffTransferBounds;
  authorize(): Promise<void>; current(): void; signal?: AbortSignal;
  request(request: HandoffTransferRequest, signal?: AbortSignal): Promise<unknown>;
  progress?(bytes: number, total: number): Promise<void>;
}
const fail = (code: ConstructorParameters<typeof HandoffArtifactError>[0]): never => { throw new HandoffArtifactError(code); };
const identity = (stat: fs.BigIntStats) => `${stat.dev}:${stat.ino}:${stat.mode}`;

/** A persisted payload length is the resume offset. The original manifest is bound before reusing any bytes. */
export async function receiveHandoffArtifact(options: ReceiveHandoffArtifactOptions) {
  if (!isArtifactId(options.id)) return fail('invalid');
  const manifest = verifyArtifactManifest(options.manifest, options.bounds ?? HANDOFF_ARTIFACT_BOUNDS);
  const findings = artifactMetadataFindings(manifest);
  if (findings.length) throw new HandoffArtifactError('secret_blocked', findings); // path/metadata refusal needs no transfer
  const parent = await fs.promises.realpath(options.stagingRoot), stage = new Staging(path.join(parent, options.id));
  await stage.directory(parent, false); options.current();
  const check = async () => { await options.authorize(); options.current(); await stage.check(); options.current(); };
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  const request = async (value: HandoffTransferRequest) => {
    if (signal.aborted) throw new HandoffTransferInterrupted();
    await check(); let result: unknown;
    try { result = await options.request(value, signal); }
    catch (error) { if (error instanceof HandoffTransferRefused || error instanceof HandoffArtifactError) throw error; throw new HandoffTransferInterrupted(); }
    if (signal.aborted) throw new HandoffTransferInterrupted();
    await check(); return result;
  };
  let allocated = false;
  try {
    const reply = await request({ op: 'manifest', id: options.id });
    if (!reply || typeof reply !== 'object' || Array.isArray(reply) || !('manifest' in reply)) return fail('hash_mismatch');
    if (!('transfer' in reply) || !supportsHandoffArtifactTransfer(reply.transfer)) return fail('incompatible_peer');
    if (Object.keys(reply).length !== 2) return fail('hash_mismatch');
    if (verifyArtifactManifest(reply.manifest, options.bounds ?? HANDOFF_ARTIFACT_BOUNDS).manifest_sha256 !== manifest.manifest_sha256) return fail('hash_mismatch');
    await stage.directory(stage.root, true); allocated = true;
    const metadata = path.join(stage.root, 'manifest.json'), encoded = JSON.stringify({ manifest_sha256: manifest.manifest_sha256, canonical: canonicalHandoffArtifactManifest(manifest) });
    try {
      await check(); stage.checkSync();
      await fs.promises.writeFile(metadata, encoded, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const stat = await fs.promises.lstat(metadata, { bigint: true });
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size !== BigInt(Buffer.byteLength(encoded))) return fail('changed');
      const file = await fs.promises.open(metadata, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const opened = await file.stat({ bigint: true });
        if (identity(opened) !== identity(stat) || opened.nlink !== 1n) return fail('changed');
        const bytes = Buffer.alloc(Buffer.byteLength(encoded) + 1); let size = 0;
        while (size < bytes.length) { const read = await file.read(bytes, size, bytes.length - size, size); if (!read.bytesRead) break; size += read.bytesRead; }
        if (!bytes.subarray(0, size).equals(Buffer.from(encoded))) return fail('changed');
      } finally { await file.close(); }
    }
    await check();
    const destination = path.join(stage.root, 'payload'), output = await stage.open(destination);
    type ReadResult = { ok: true; raw: unknown } | { ok: false; error: unknown };
    const pending = new Map<number, Promise<ReadResult>>();
    try {
      const original = await output.stat({ bigint: true }); let offset = Number(original.size);
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > manifest.file.size) return fail('hash_mismatch');
      let nextOffset = offset;
      const fill = () => {
        while (pending.size < HANDOFF_ARTIFACT_IN_FLIGHT && nextOffset < manifest.file.size) {
          const at = nextOffset; nextOffset += HANDOFF_ARTIFACT_CHUNK_BYTES;
          // Capture rejections immediately, including replies which arrive out of order.
          pending.set(at, request({ op: 'read', id: options.id, file: 0, offset: at })
            .then(raw => ({ ok: true as const, raw }), error => ({ ok: false as const, error })));
        }
      };
      while (offset < manifest.file.size) {
        fill();
        const result = await pending.get(offset)!; pending.delete(offset);
        if (result.ok === false) throw result.error;
        const raw = result.raw;
        let bytes: Uint8Array;
        try { bytes = decodeHandoffArtifactChunk(raw, offset, manifest.file.size, base64 => Buffer.from(base64, 'base64')); }
        catch { /* telemetry-exempt: an undecodable chunk is a closed hash_mismatch result */ return fail('hash_mismatch'); }
        if (createHash('sha256').update(bytes).digest('hex') !== (raw as { sha256: string }).sha256
          || Buffer.from(bytes).toString('base64') !== (raw as { data: string }).data) return fail('hash_mismatch');
        await check();
        const pinned = await output.stat({ bigint: true }), leaf = fs.lstatSync(destination, { bigint: true });
        options.current(); stage.checkSync();
        if (!pinned.isFile() || pinned.nlink !== 1n || identity(pinned) !== identity(original) || identity(leaf) !== identity(pinned) || pinned.size !== BigInt(offset)) return fail('changed');
        let position = 0;
        while (position < bytes.length) {
          options.current(); stage.checkSync();
          const written = await output.write(bytes, position, bytes.length - position, offset + position);
          if (!written.bytesWritten) return fail('filesystem_failed'); position += written.bytesWritten;
        }
        await output.sync(); offset += bytes.length; await check(); await options.progress?.(offset, manifest.file.size); options.current();
      }
    } finally {
      // Stop and drain every read before closing/removing the pinned staging tree.
      controller.abort();
      await Promise.all(pending.values()); pending.clear();
      await output.close();
    }
    const verified = await openFrozenHandoffArtifact(stage.root, manifest, options.authorize, options.current);
    await check(); verified.assertCurrent(); return verified;
  } catch (caught) {
    let failure = caught;
    if (failure instanceof HandoffTransferInterrupted) {
      // The pipeline's own abort drains reads; only the original save can authorize resume.
      try {
        if (options.signal?.aborted) fail('cancelled');
        await check();
        if (options.signal?.aborted) fail('cancelled');
      } catch (retired) { failure = artifactFailure(retired); /* telemetry-exempt: preserve cancellation/authority failure for cleanup below. */ }
      if (failure instanceof HandoffTransferInterrupted) throw failure;
    }
    const error = failure instanceof HandoffTransferRefused ? new HandoffArtifactError('refused') : artifactFailure(failure);
    if (allocated) { try { await stage.remove(); } catch { error.cleanupFailed = true; /* telemetry-exempt: never follow a retired staging parent during cleanup */ } }
    throw error;
  }
}
