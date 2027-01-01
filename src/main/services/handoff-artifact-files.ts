/** One frozen regular file. No Git, archive extraction, configuration import or provider activation. */
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { isSafeHandoffPath, validateHandoffBounds, type HandoffTransferBounds } from '../../shared/handoff-manifest';
import { HANDOFF_SECRET_CONTENT_MAX_BYTES, scanHandoffSecrets } from '../../shared/handoff-secrets';
import { HANDOFF_ARTIFACT_BOUNDS, HANDOFF_ARTIFACT_CHUNK_BYTES, canonicalHandoffArtifactManifest, isArtifactId, isArtifactName, parseHandoffArtifactManifest, type HandoffArtifactManifest, type ArtifactDetectedType } from '../../shared/handoff-artifacts';
import { Staging } from './handoff-transfer-receiver';
import { HandoffArtifactError, artifactFailure, type ArtifactFailure } from './handoff-artifact-errors';
export { HandoffArtifactError, artifactFailure, type ArtifactFailure } from './handoff-artifact-errors';
const fail = (code: ArtifactFailure): never => { throw new HandoffArtifactError(code); };
const stamp = (value: fs.BigIntStats) => [value.dev, value.ino, value.mode, value.nlink, value.size, value.mtimeNs, value.ctimeNs].join(':');
/** Keeps native auth-directory context in local policy only; OS-specific parent names never go on the wire. */
function sourcePolicyPath(source: string): string {
  return path.relative(path.parse(source).root, source).split(path.sep).map(part => isSafeHandoffPath(part) ? part : 'native-parent').join('/');
}
export function artifactInspection(name: string, sample: Uint8Array, size: number): HandoffArtifactManifest['inspection'] {
  const starts = (...prefix: number[]) => prefix.every((byte, index) => sample[index] === byte);
  let detected: ArtifactDetectedType = starts(0x50, 0x4b, 3, 4) || starts(0x50, 0x4b, 5, 6) || starts(0x50, 0x4b, 7, 8) ? 'zip'
    : starts(0x1f, 0x8b) ? 'gzip' : starts(0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c) ? '7z'
      : starts(0x52, 0x61, 0x72, 0x21, 0x1a, 0x07) ? 'rar'
        : new TextDecoder().decode(sample.subarray(257, 262)) === 'ustar' ? 'tar' : 'binary';
  let coverage: 'raw-text' | 'path-only' = 'path-only';
  if (size <= HANDOFF_SECRET_CONTENT_MAX_BYTES && sample.length === size && !sample.includes(0)) {
    try { new TextDecoder('utf-8', { fatal: true }).decode(sample); coverage = 'raw-text'; if (detected === 'binary') detected = 'text'; }
    catch { /* telemetry-exempt: binary content remains explicitly path-only, never reflected in diagnostics */ }
  }
  return { detected, archive: !['text', 'binary'].includes(detected) || /\.(?:zip|gz|tgz|tar|bz2|xz|zst|7z|rar)$/i.test(name), coverage };
}
export function inspectArtifactSecrets(name: string, bytes: Uint8Array): void {
  const findings = [...scanHandoffSecrets(name, bytes), ...scanHandoffSecrets('artifact-metadata.json', Buffer.from(name))];
  if (findings.length) throw new HandoffArtifactError('secret_blocked', findings);
}
export function sealArtifactManifest(value: Omit<HandoffArtifactManifest, 'manifest_sha256'>, bounds: HandoffTransferBounds = HANDOFF_ARTIFACT_BOUNDS): HandoffArtifactManifest {
  const draft = { ...value, manifest_sha256: '0'.repeat(64) };
  return parseHandoffArtifactManifest({ ...draft, manifest_sha256: createHash('sha256').update(canonicalHandoffArtifactManifest(draft, bounds)).digest('hex') }, bounds);
}
export function verifyArtifactManifest(raw: unknown, bounds: HandoffTransferBounds = HANDOFF_ARTIFACT_BOUNDS): HandoffArtifactManifest {
  let manifest: HandoffArtifactManifest;
  try { manifest = parseHandoffArtifactManifest(raw, bounds); } catch { /* telemetry-exempt: an unparseable manifest is a closed invalid result */ return fail('invalid'); }
  if (createHash('sha256').update(canonicalHandoffArtifactManifest(manifest, bounds)).digest('hex') !== manifest.manifest_sha256) return fail('hash_mismatch');
  return manifest;
}

/** Retains only app-owned frozen-file metadata, not the ended picker/caller request. */
export class FrozenHandoffArtifact {
  readonly manifest: HandoffArtifactManifest;
  private readonly parentIdentity: string;
  constructor(readonly root: string, manifest: HandoffArtifactManifest, private readonly stage: Staging, private readonly expected: string) {
    const copy = structuredClone(manifest);
    Object.freeze(copy.file); Object.freeze(copy.inspection); this.manifest = Object.freeze(copy);
    const parent = fs.lstatSync(path.dirname(root), { bigint: true }); this.parentIdentity = [parent.dev, parent.ino, parent.mode].join(':');
  }
  assertCurrent(): void {
    this.stage.checkSync();
    const stat = fs.lstatSync(path.join(this.root, 'payload'), { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stamp(stat) !== this.expected) return fail('changed');
  }
  async read(offset: number, current: () => void, maximumBytes = HANDOFF_ARTIFACT_CHUNK_BYTES): Promise<Buffer> {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > this.manifest.file.size
      || !Number.isSafeInteger(maximumBytes) || maximumBytes <= 0 || maximumBytes > HANDOFF_ARTIFACT_CHUNK_BYTES) return fail('invalid');
    current(); this.assertCurrent();
    const file = await fs.promises.open(path.join(this.root, 'payload'), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      current(); this.assertCurrent();
      if (stamp(await file.stat({ bigint: true })) !== this.expected) return fail('changed');
      current(); this.assertCurrent();
      const bytes = Buffer.alloc(Math.min(maximumBytes, this.manifest.file.size - offset));
      let size = 0;
      while (size < bytes.length) { const result = await file.read(bytes, size, bytes.length - size, offset + size); current(); this.assertCurrent(); if (!result.bytesRead) return fail('changed'); size += result.bytesRead; }
      current(); this.assertCurrent(); return bytes;
    } finally { await file.close(); current(); this.assertCurrent(); }
  }
  async cleanup(): Promise<void> {
    try { await this.stage.remove(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = fs.lstatSync(path.dirname(this.root), { bigint: true });
      if (!parent.isDirectory() || parent.isSymbolicLink() || [parent.dev, parent.ino, parent.mode].join(':') !== this.parentIdentity) throw error;
      try { fs.lstatSync(this.root); }
      catch (missing) { if ((missing as NodeJS.ErrnoException).code === 'ENOENT') return; throw missing; }
      throw error;
    }
  }
  async verify(authorize: () => Promise<void>, current: () => void): Promise<void> {
    verifyArtifactManifest(this.manifest);
    const hash = createHash('sha256'), sample = Buffer.alloc(Math.min(this.manifest.file.size, HANDOFF_SECRET_CONTENT_MAX_BYTES + 1));
    for (let offset = 0; offset < this.manifest.file.size; offset += HANDOFF_ARTIFACT_CHUNK_BYTES) {
      await authorize(); current();
      const bytes = await this.read(offset, current); hash.update(bytes);
      if (offset < sample.length) bytes.copy(sample, offset, 0, Math.min(bytes.length, sample.length - offset));
    }
    await authorize(); current(); this.assertCurrent();
    const inspected = artifactInspection(this.manifest.file.name, sample, this.manifest.file.size), expected = this.manifest.inspection;
    if (hash.digest('hex') !== this.manifest.file.sha256 || inspected.detected !== expected.detected || inspected.archive !== expected.archive || inspected.coverage !== expected.coverage) return fail('hash_mismatch');
    inspectArtifactSecrets(this.manifest.file.name, sample);
  }
}

/** Restores only a verified app-owned frozen file; caller authority is checked independently. */
export async function openFrozenHandoffArtifact(root: string, raw: unknown, authorize: () => Promise<void>, current: () => void): Promise<FrozenHandoffArtifact> {
  const manifest = verifyArtifactManifest(raw), stage = new Staging(root);
  await authorize(); current();
  await stage.directory(path.dirname(root), false); await stage.directory(root, false); current();
  const file = fs.lstatSync(path.join(root, 'payload'), { bigint: true });
  if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1n || file.size !== BigInt(manifest.file.size)) return fail('unsafe_entry');
  const snapshot = new FrozenHandoffArtifact(root, manifest, stage, stamp(file));
  await snapshot.verify(authorize, current); current(); snapshot.assertCurrent(); return snapshot;
}

/** Size/type admission happens before any staging, source content read or transfer request. */
export async function freezeHandoffArtifact(options: { source: string; stagingRoot: string; id: string; authorize(source: string): Promise<void>; current(): void; bounds?: HandoffTransferBounds; admit?(size: number): void }): Promise<FrozenHandoffArtifact> {
  if (!isArtifactId(options.id) || !path.isAbsolute(options.source)) return fail('invalid');
  const bounds = validateHandoffBounds(options.bounds ?? HANDOFF_ARTIFACT_BOUNDS), name = path.basename(options.source);
  if (!isArtifactName(name)) return fail('unsafe_entry');
  options.current();
  const parent = fs.realpathSync(path.dirname(options.source)), source = path.join(parent, name), parentBefore = fs.lstatSync(parent, { bigint: true });
  await options.authorize(source); options.current();
  const before = fs.lstatSync(source, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n) return fail('unsafe_entry');
  if (before.size > BigInt(Math.min(bounds.perFileBytes, bounds.totalBytes, HANDOFF_ARTIFACT_BOUNDS.perFileBytes))) return fail('bounds_exceeded');
  const policyPath = sourcePolicyPath(source);
  inspectArtifactSecrets(policyPath, new Uint8Array());
  options.admit?.(Number(before.size)); // main-only aggregate reservation, before content reads or staging
  const sourceCurrent = () => {
    options.current();
    const nowParent = fs.lstatSync(parent, { bigint: true });
    if (fs.realpathSync(path.dirname(options.source)) !== parent || nowParent.dev !== parentBefore.dev || nowParent.ino !== parentBefore.ino
      || stamp(fs.lstatSync(source, { bigint: true })) !== stamp(before)) return fail('changed');
  };
  await options.authorize(source); sourceCurrent();
  const stageParent = await fs.promises.realpath(options.stagingRoot), stage = new Staging(path.join(stageParent, options.id));
  await stage.directory(stageParent, false); sourceCurrent();
  await fs.promises.mkdir(stage.root, { mode: 0o700 });
  try {
    await stage.directory(stage.root, false); sourceCurrent();
    const input = await fs.promises.open(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      if (stamp(await input.stat({ bigint: true })) !== stamp(before)) return fail('changed');
      const output = await stage.open(path.join(stage.root, 'payload'));
      try {
        const hash = createHash('sha256'), sample = Buffer.alloc(Math.min(Number(before.size), HANDOFF_SECRET_CONTENT_MAX_BYTES + 1));
        const chunk = Buffer.alloc(HANDOFF_ARTIFACT_CHUNK_BYTES); let offset = 0;
        while (offset < Number(before.size)) {
          await options.authorize(source); sourceCurrent(); await stage.check(); sourceCurrent();
          const read = await input.read(chunk, 0, Math.min(chunk.length, Number(before.size) - offset), offset);
          sourceCurrent(); if (!read.bytesRead) return fail('changed');
          const bytes = chunk.subarray(0, read.bytesRead); hash.update(bytes);
          if (offset < sample.length) bytes.copy(sample, offset, 0, Math.min(bytes.length, sample.length - offset));
          let written = 0;
          while (written < bytes.length) { sourceCurrent(); stage.checkSync(); const next = await output.write(bytes, written, bytes.length - written, offset + written); if (!next.bytesWritten) return fail('filesystem_failed'); written += next.bytesWritten; }
          offset += bytes.length;
        }
        sourceCurrent(); await output.sync(); sourceCurrent();
        inspectArtifactSecrets(policyPath, sample);
        const manifest = sealArtifactManifest({ v: 1, kind: 'artifact', file: { name, size: Number(before.size), sha256: hash.digest('hex') }, inspection: artifactInspection(name, sample, Number(before.size)) });
        await options.authorize(source); sourceCurrent(); await stage.check(); sourceCurrent();
        const stat = await output.stat({ bigint: true });
        sourceCurrent(); stage.checkSync();
        if (!stat.isFile() || stat.nlink !== 1n || stat.size !== before.size) return fail('changed');
        const frozen = new FrozenHandoffArtifact(stage.root, manifest, stage, stamp(stat));
        await frozen.verify(() => options.authorize(source), options.current); sourceCurrent(); return frozen;
      } finally { await output.close(); options.current(); }
    } finally { await input.close(); options.current(); }
  } catch (error) {
    const failure = artifactFailure(error);
    try { await stage.remove(); } catch { failure.cleanupFailed = true; /* telemetry-exempt: do not follow retired parents to remove a partial */ }
    throw failure;
  }
}
