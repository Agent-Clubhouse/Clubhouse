/** Native human destination review. A peer/renderer never supplies an output path to publish(). */
import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { HANDOFF_ARTIFACT_CHUNK_BYTES } from '../../shared/handoff-artifacts';
import type { HandoffArtifactOffer } from '../../shared/handoff-artifacts';
import { FrozenHandoffArtifact, HandoffArtifactError, artifactFailure } from './handoff-artifact-files';

const fail = (code: 'invalid' | 'unsafe_entry' | 'changed' | 'cancelled' | 'hash_mismatch' | 'filesystem_failed'): never => { throw new HandoffArtifactError(code); };
const identity = (value: fs.BigIntStats) => [value.dev, value.ino, value.mode].join(':');
const stamp = (value: fs.BigIntStats) => [identity(value), value.nlink, value.size, value.mtimeNs, value.ctimeNs].join(':');
const portable = (name: string) => name.normalize('NFC').toLowerCase();
const lstat = (name: string) => {
  try { return fs.lstatSync(name, { bigint: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
};

/** main-only, unforgeable by copying its public fields. */
export interface ArtifactDestinationReview { readonly overwrite: boolean }
interface Destination {
  folder: string; name: string; manifest: string; original?: string;
  parents: Map<string, string>;
}
const reviewed = new WeakMap<ArtifactDestinationReview, Destination>();
function captureParents(folder: string): Map<string, string> {
  const parents = new Map<string, string>();
  let current = path.parse(folder).root;
  for (const part of ['', ...path.relative(current, folder).split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part);
    const value = fs.lstatSync(current, { bigint: true });
    if (!value.isDirectory() || value.isSymbolicLink()) return fail('unsafe_entry');
    parents.set(current, identity(value));
  }
  return parents;
}
function assertFolder(destination: Destination): void {
  for (const [name, expected] of destination.parents) {
    const value = fs.lstatSync(name, { bigint: true });
    if (!value.isDirectory() || value.isSymbolicLink() || identity(value) !== expected) return fail('changed');
  }
}
function assertDestination(destination: Destination): void {
  assertFolder(destination);
  const names = fs.readdirSync(destination.folder).filter(name => portable(name) === portable(destination.name));
  if (names.some(name => name !== destination.name) || names.length > 1) return fail('unsafe_entry');
  const value = lstat(path.join(destination.folder, destination.name));
  if (value && (!value.isFile() || value.isSymbolicLink() || value.nlink !== 1n)) return fail('unsafe_entry');
  if ((value && stamp(value)) !== destination.original) return fail('changed');
}

export interface ArtifactSaveAuthority { authorize(): Promise<void>; current(): void }
export interface ArtifactDestinationPrompts {
  /** The adapter invokes the real native picker on the originating human window. */
  chooseFolder(): Promise<string | undefined>;
  /** Called only for the exact existing regular file captured before this prompt. */
  confirmOverwrite(name: string): Promise<boolean>;
}

export async function reviewArtifactDestination(
  artifact: FrozenHandoffArtifact, authority: ArtifactSaveAuthority, prompts: ArtifactDestinationPrompts,
): Promise<ArtifactDestinationReview> {
  await authority.authorize(); authority.current(); artifact.assertCurrent();
  const selected = await prompts.chooseFolder();
  authority.current(); artifact.assertCurrent();
  if (selected === undefined) return fail('cancelled');
  if (!path.isAbsolute(selected)) return fail('invalid');
  const leaf = fs.lstatSync(selected, { bigint: true });
  if (!leaf.isDirectory() || leaf.isSymbolicLink()) return fail('unsafe_entry');
  const folder = fs.realpathSync(selected), name = artifact.manifest.file.name;
  const destination: Destination = { folder, name, manifest: artifact.manifest.manifest_sha256, parents: captureParents(folder) };
  const old = lstat(path.join(folder, name));
  if (old) destination.original = stamp(old);
  assertDestination(destination);
  if (old) {
    const accepted = await prompts.confirmOverwrite(name);
    authority.current(); artifact.assertCurrent(); assertDestination(destination);
    if (!accepted) return fail('cancelled');
  }
  await authority.authorize(); authority.current(); artifact.assertCurrent(); assertDestination(destination);
  const result = Object.freeze({ overwrite: !!old }); reviewed.set(result, destination); return result;
}

/**
 * Copies and re-hashes the received bytes on the chosen volume before publication.
 * Existing-file replacement has the native check/rename boundary; it is not a
 * cross-process compare-and-swap. No-overwrite creation uses an exclusive link.
 */
export async function saveHandoffArtifact(options: ArtifactSaveAuthority & {
  artifact: FrozenHandoffArtifact; destination: ArtifactDestinationReview;
  /** Durably records the save intent before dispatch. A failed/unknown intent must not replay. */
  beforeCommit(): Promise<void>;
}): Promise<{ receipt: NonNullable<HandoffArtifactOffer['result']>; cleanupFailed: boolean }> {
  const destination = reviewed.get(options.destination);
  reviewed.delete(options.destination); // human review is one use, even on refusal or uncertain publication
  if (!destination || destination.manifest !== options.artifact.manifest.manifest_sha256) return fail('invalid');
  let allocated: string | undefined, ownedIdentity: string | undefined, dispatched = false;
  let receipt: NonNullable<HandoffArtifactOffer['result']> | undefined, failure: HandoffArtifactError | undefined;
  const current = () => {
    options.current(); options.artifact.assertCurrent(); assertDestination(destination);
    if (allocated && ownedIdentity) {
      const value = fs.lstatSync(allocated, { bigint: true });
      if (!value.isDirectory() || value.isSymbolicLink() || identity(value) !== ownedIdentity) return fail('changed');
    }
  };
  try {
    await options.authorize(); current();
    await options.artifact.verify(options.authorize, current); current();
    const temporary = path.join(destination.folder, `.clubhouse-artifact-${randomUUID()}`);
    await fs.promises.mkdir(temporary, { mode: 0o700 });
    allocated = temporary;
    const directory = fs.lstatSync(temporary, { bigint: true });
    if (!directory.isDirectory() || directory.isSymbolicLink()) return fail('changed');
    ownedIdentity = identity(directory);
    current();
    const outputName = path.join(temporary, 'payload');
    const output = await fs.promises.open(outputName, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
    let expected: string;
    try {
      for (let offset = 0; offset < options.artifact.manifest.file.size; offset += HANDOFF_ARTIFACT_CHUNK_BYTES) {
        await options.authorize(); current();
        const bytes = await options.artifact.read(offset, current);
        let written = 0;
        while (written < bytes.length) {
          current();
          const next = await output.write(bytes, written, bytes.length - written, offset + written);
          if (!next.bytesWritten) return fail('filesystem_failed'); written += next.bytesWritten;
        }
      }
      await output.sync(); current();
      const hash = createHash('sha256'), buffer = Buffer.alloc(HANDOFF_ARTIFACT_CHUNK_BYTES);
      for (let offset = 0; offset < options.artifact.manifest.file.size;) {
        const next = await output.read(buffer, 0, Math.min(buffer.length, options.artifact.manifest.file.size - offset), offset);
        current(); if (!next.bytesRead) return fail('hash_mismatch'); hash.update(buffer.subarray(0, next.bytesRead)); offset += next.bytesRead;
      }
      const value = await output.stat({ bigint: true }); current();
      if (!value.isFile() || value.nlink !== 1n || value.size !== BigInt(options.artifact.manifest.file.size)
        || hash.digest('hex') !== options.artifact.manifest.file.sha256 || stamp(fs.lstatSync(outputName, { bigint: true })) !== stamp(value)) return fail('hash_mismatch');
      expected = stamp(value);
    } finally { await output.close(); }
    await options.beforeCommit();
    await options.authorize(); current();
    if (identity(fs.lstatSync(temporary, { bigint: true })) !== ownedIdentity || stamp(fs.lstatSync(outputName, { bigint: true })) !== expected) return fail('changed');
    // No await between the last original human/file/folder check and publication.
    dispatched = true;
    const target = path.join(destination.folder, destination.name);
    if (destination.original) fs.renameSync(outputName, target);
    else {
      try { fs.linkSync(outputName, target); } // atomic refusal if a different file appeared
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') { dispatched = false; return fail('changed'); }
        throw error;
      }
    }
    options.current(); assertFolder(destination);
    const value = fs.lstatSync(target, { bigint: true });
    if (!value.isFile() || value.isSymbolicLink() || identity(value) !== expected.split(':').slice(0, 3).join(':')) throw new HandoffArtifactError('outcome_unknown');
    receipt = { size: options.artifact.manifest.file.size, sha256: options.artifact.manifest.file.sha256, disposition: destination.original ? 'overwritten' : 'created', savedAt: Date.now() };
  } catch (error) {
    failure = dispatched ? new HandoffArtifactError('outcome_unknown') : artifactFailure(error);
  }
  let cleanupFailed = !!allocated && !ownedIdentity;
  if (allocated && ownedIdentity) {
    try {
      assertFolder(destination);
      const value = fs.lstatSync(allocated, { bigint: true });
      if (!value.isDirectory() || value.isSymbolicLink() || identity(value) !== ownedIdentity) return fail('changed');
      fs.rmSync(allocated, { recursive: true });
    } catch { cleanupFailed = true; /* telemetry-exempt: never follow retired parents or remove a replacement during cleanup */ }
  }
  if (failure) { failure.cleanupFailed = cleanupFailed; throw failure; }
  if (!receipt) return fail('filesystem_failed');
  return { receipt, cleanupFailed };
}
