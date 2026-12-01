import * as fs from 'node:fs/promises';
import { constants, type Stats } from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { ALL_SOUND_EVENTS, SUPPORTED_SOUND_EXTENSIONS } from '../../shared/types';
import type { SoundPackImportInput } from '../../shared/remote-sound-pack-import';
import { SOUND_PACK_IMPORT_LIMITS as LIMIT } from '../../shared/remote-sound-pack-import';
import { isSoundPackImportId, parseSoundPackImport, SoundPackImportError, SoundPackNotPublishedError,
  type SoundPackImportPublication, type SoundPackImportTarget } from './sound-pack-import-model';

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const identity = (value: Stats) => `${value.dev}:${value.ino}:${value.birthtimeMs}`;
const witness = (value: Stats) => `${identity(value)}:${value.size}:${value.mtimeMs}:${value.ctimeMs}`;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const regular = (value: Stats) => {
  if (!value.isFile() || value.isSymbolicLink() || value.nlink !== 1 || !process.getuid
    || value.uid !== process.getuid() || value.mode & 0o022) throw new SoundPackImportError('sound_pack_storage_needs_attention');
};
async function directory(value: string) {
  const stat = await fs.lstat(value);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !process.getuid || stat.uid !== process.getuid() || stat.mode & 0o022) throw new SoundPackImportError('sound_pack_storage_needs_attention');
  return identity(stat);
}
async function optionalStat(value: string) {
  try { return await fs.lstat(value); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}
const queues = new Map<string, { tail: Promise<unknown>; count: number }>();
/** Shared with local import/delete, around filesystem changes only, never a dialog. */
export async function withSoundPackWriter<T>(root: string, work: () => Promise<T>): Promise<T> {
  const key = path.resolve(root), queue = queues.get(key) ?? { tail: Promise.resolve(), count: 0 };
  if (queue.count >= 16) throw new SoundPackNotPublishedError('sound_pack_import_busy');
  queue.count++; queues.set(key, queue);
  const pending = queue.tail.catch(() => {}).then(work);
  queue.tail = pending;
  try { return await pending; } finally { if (!--queue.count) queues.delete(key); }
}
/** Local native-picker witness only; no path supplied by a remote caller reaches this function. */
export async function localSoundPackVersion(value: string): Promise<string> {
  const stat = await optionalStat(value);
  if (!stat) return 'absent';
  const children = stat.isDirectory() ? await Promise.all((await fs.readdir(value)).sort().map(async name => [name, await localSoundPackVersion(path.join(value, name))])) : [];
  return hash(JSON.stringify([witness(stat), stat.mode, children]));
}
interface PackSnapshot { revision: string; bytes: number; directory: string; files: string[] }
interface Journal {
  version: 1; operation: string; owner: string; packId: string; digest: string;
  original: string | null; originalDirectory: string | null; transactionDirectory: string; replacement?: string;
}
export interface SoundPackRecovery {
  operation: string; packId: string; state: 'unknown'; original: 'retained' | 'at-target' | 'absent'; replacement: 'staged' | 'at-target' | 'absent';
}
interface Options {
  /** Main-owned app sound directory; never from a renderer or remote path. */
  root: string;
  /** Inert fixture injection, not production platform support. */
  syncDirectory?: (directory: string) => Promise<void>;
  checkpoint?: (phase: 'original-moved' | 'replacement-published') => Promise<void>;
}
/** Inert fixture seam: model process interruption without executing another OS process. */
export class SoundPackImportInterrupted extends Error {}

/** App-owned storage. Unresolved transactions block all fresh publications, including creates. */
export class SoundPackImportStorage {
  private readonly root: string;
  private readonly staging: string;
  constructor(private readonly options: Options) {
    if (!path.isAbsolute(options.root)) throw new SoundPackImportError('invalid_sound_pack_root');
    this.root = path.resolve(options.root); this.staging = `${this.root}.imports`;
  }
  private target(id: string) {
    if (!isSoundPackImportId(id)) throw new SoundPackImportError('invalid_sound_pack_id');
    return path.join(this.root, id);
  }
  private async flush(value: string) {
    if (this.options.syncDirectory) return this.options.syncDirectory(value);
    const handle = await fs.open(value, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
  }
  private async establish() {
    // The app-data parent is already established. Flush every new name, including retries.
    const parent = path.dirname(this.root), parentId = await directory(parent);
    for (const value of [this.root, this.staging]) {
      try { await fs.mkdir(value, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      await directory(value);
    }
    await this.flush(parent);
    if (await directory(parent) !== parentId) throw new SoundPackImportError('sound_pack_storage_needs_attention');
  }
  private async read(file: string, limit: number): Promise<Buffer> {
    const before = await fs.lstat(file); regular(before);
    if (before.size > limit) throw new SoundPackImportError('sound_pack_storage_needs_attention');
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat(); regular(opened);
      if (witness(opened) !== witness(before)) throw new SoundPackImportError('sound_pack_target_changed');
      const bytes = Buffer.alloc(opened.size + 1);
      let bytesRead = 0;
      while (bytesRead < bytes.length) {
        const chunk = await handle.read(bytes, bytesRead, bytes.length - bytesRead, bytesRead);
        if (!chunk.bytesRead) break;
        bytesRead += chunk.bytesRead;
      }
      if (bytesRead !== opened.size || witness(await handle.stat()) !== witness(opened)) throw new SoundPackImportError('sound_pack_target_changed');
      return bytes.subarray(0, bytesRead);
    } finally { await handle.close(); }
  }
  private async pack(value: string): Promise<PackSnapshot | undefined> {
    if (!await optionalStat(value)) return undefined;
    const originalDirectory = await directory(value), names = (await fs.readdir(value)).sort();
    if (!names.length || names.length > ALL_SOUND_EVENTS.length + 1) throw new SoundPackImportError('sound_pack_storage_needs_attention');
    const seen = new Set<string>(), signatures: string[] = [];
    let bytes = 0;
    for (const name of names) {
      const rawExtension = path.extname(name), extension = rawExtension.toLowerCase(), event = path.basename(name, rawExtension);
      if (name !== 'manifest.json' && (!(ALL_SOUND_EVENTS as readonly string[]).includes(event)
        || !(SUPPORTED_SOUND_EXTENSIONS as readonly string[]).includes(extension) || seen.has(event))) throw new SoundPackImportError('sound_pack_storage_needs_attention');
      const data = await this.read(path.join(value, name), name === 'manifest.json' ? 16 * 1024 : LIMIT.fileBytes);
      if (name !== 'manifest.json') { seen.add(event); bytes += data.length; }
      if (bytes > LIMIT.totalBytes) throw new SoundPackImportError('sound_pack_storage_needs_attention');
      signatures.push(`${name}:${hash(data)}:${witness(await fs.lstat(path.join(value, name)))}`);
    }
    if (!seen.size || await directory(value) !== originalDirectory) throw new SoundPackImportError('sound_pack_target_changed');
    return { revision: hash(JSON.stringify([originalDirectory, signatures])), bytes, directory: originalDirectory, files: names };
  }
  private async transactions(): Promise<string[]> {
    if (!await optionalStat(this.staging)) return [];
    await directory(this.staging);
    const entries = await fs.readdir(this.staging);
    if (entries.length > 1 || entries.some(entry => !uuid.test(entry))) throw new SoundPackImportError('sound_pack_storage_needs_attention');
    return entries;
  }
  private async idle() {
    if ((await this.transactions()).length) throw new SoundPackImportError('sound_pack_recovery_required');
  }
  async assertIdle(): Promise<void> { await this.idle(); }
  async available(): Promise<boolean> {
    if (!process.getuid) return false;
    try {
      await directory(path.dirname(this.root)); await this.flush(path.dirname(this.root));
      if (await optionalStat(this.root)) { await directory(this.root); await this.flush(this.root); }
      await this.idle(); return true;
    } catch { return false; }
  }
  /** Bounded names and opaque revisions only: no paths, audio, manifests or private journals. */
  async catalog(): Promise<import('../../shared/remote-sound-pack-import').SoundPackImportCatalog> {
    await this.idle();
    if (!await optionalStat(this.root)) return { packs: [] };
    await directory(this.root);
    const names = await fs.readdir(this.root);
    if (names.length > 128) throw new SoundPackImportError('sound_pack_catalog_too_large');
    const packs: import('../../shared/remote-sound-pack-import').SoundPackImportCatalog['packs'] = [];
    for (const packId of names.sort()) {
      if (!isSoundPackImportId(packId)) continue;
      try { packs.push(await this.inspect(packId)); }
      catch { packs.push({ packId, revision: null, replaceable: false }); }
    }
    await this.idle();
    return { packs };
  }
  async inspect(packId: string): Promise<SoundPackImportTarget> {
    const value = this.target(packId);
    await this.idle();
    if (await optionalStat(this.root)) await directory(this.root);
    const snapshot = await this.pack(value);
    return { packId, revision: snapshot?.revision ?? null, replaceable: true };
  }
  private async write(file: string, bytes: string | Uint8Array) {
    const handle = await fs.open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
  }
  private async removePack(value: string, expected: PackSnapshot) {
    const snapshot = await this.pack(value);
    if (!snapshot || snapshot.revision !== expected.revision) throw new SoundPackImportError('sound_pack_storage_needs_attention');
    for (const name of snapshot.files) await fs.unlink(path.join(value, name));
    await fs.rmdir(value);
  }
  private async removeStage(value: string, expectedDirectory: string, input: SoundPackImportInput) {
    if (await directory(value) !== expectedDirectory) throw new SoundPackImportError('sound_pack_storage_needs_attention');
    const names = await fs.readdir(value), known = new Set(['manifest.json', ...input.files.map(file => `${file.event}${file.extension}`)]);
    if (names.some(name => !known.has(name))) throw new SoundPackImportError('sound_pack_storage_needs_attention');
    for (const name of names) regular(await fs.lstat(path.join(value, name)));
    for (const name of names) await fs.unlink(path.join(value, name));
    await fs.rmdir(value);
  }
  async publish(raw: SoundPackImportInput, current: () => void, publication: SoundPackImportPublication): Promise<void> {
    const { input, summary } = parseSoundPackImport(raw);
    if (!uuid.test(publication.operation) || !/^[a-f0-9]{64}$/.test(publication.owner)) throw new SoundPackNotPublishedError('invalid_sound_pack_operation');
    return withSoundPackWriter(this.root, async () => {
      current(); await this.establish(); await this.idle(); current();
      const target = this.target(input.packId), original = await this.pack(target);
      if ((original?.revision ?? null) !== input.expectedRevision) throw new SoundPackNotPublishedError('sound_pack_target_changed');
      const transaction = path.join(this.staging, publication.operation), staged = path.join(transaction, 'new'), retained = path.join(transaction, 'old');
      let journal: Journal | undefined, stageIdentity: string | undefined, newSnapshot: PackSnapshot | undefined, oldMoved = false, published = false;
      try {
        await fs.mkdir(transaction, { mode: 0o700 });
        journal = { version: 1, ...publication, packId: input.packId, digest: summary.digest, original: original?.revision ?? null,
          originalDirectory: original?.directory ?? null, transactionDirectory: await directory(transaction) };
        await this.write(path.join(transaction, 'journal.json'), JSON.stringify(journal));
        await this.flush(transaction); await this.flush(this.staging);
        await fs.mkdir(staged, { mode: 0o700 });
        stageIdentity = await directory(staged);
        await this.write(path.join(staged, 'manifest.json'), JSON.stringify(input.metadata));
        for (const file of input.files) await this.write(path.join(staged, `${file.event}${file.extension}`), Buffer.from(file.data, 'base64'));
        await this.flush(staged); await this.flush(transaction);
        newSnapshot = await this.pack(staged);
        if (!newSnapshot) throw new SoundPackNotPublishedError('sound_pack_stage_failed');
        journal.replacement = newSnapshot.revision;
        await this.write(path.join(transaction, 'journal.next'), JSON.stringify(journal));
        await fs.rename(path.join(transaction, 'journal.next'), path.join(transaction, 'journal.json')); await this.flush(transaction);
        current();
        const latest = await this.pack(target); current();
        if ((latest?.revision ?? null) !== input.expectedRevision) throw new SoundPackNotPublishedError('sound_pack_target_changed');
        if (original) {
          await fs.rename(target, retained); oldMoved = true;
          await this.flush(this.root); await this.flush(transaction);
          await this.options.checkpoint?.('original-moved');
          current();
        }
        // No caller-chosen destination or delete. The original remains retained until durable publication.
        if (await optionalStat(target)) throw new SoundPackNotPublishedError('sound_pack_target_changed');
        current(); await fs.rename(staged, target); published = true;
        await this.options.checkpoint?.('replacement-published');
        await this.flush(this.root); await this.flush(transaction);
        const final = await this.pack(target);
        if (!final || final.revision !== newSnapshot.revision) throw new Error('sound_pack_publication_unconfirmed');
        // Publication is durable. Cleanup failure cannot reinterpret a committed import as refusal.
        try {
          if (original) await this.removePack(retained, original);
          await fs.unlink(path.join(transaction, 'journal.json')); await fs.rmdir(transaction); await this.flush(this.staging);
        } catch { /* Retained transaction blocks further writes and stays inspectable. */ }
      } catch (error) {
        if (error instanceof SoundPackImportInterrupted) throw error;
        if (published) throw Object.assign(new Error('sound_pack_publication_unconfirmed'), { cause: error });
        try {
          if (oldMoved) {
            const backup = await this.pack(retained);
            if (!original || backup?.revision !== original.revision || await optionalStat(target)) throw new Error('sound_pack_restoration_unconfirmed');
            await fs.rename(retained, target); await this.flush(this.root); await this.flush(transaction);
            if ((await this.pack(target))?.revision !== original.revision) throw new Error('sound_pack_restoration_unconfirmed');
          }
          if (stageIdentity && await optionalStat(staged)) await this.removeStage(staged, stageIdentity, input);
          if (journal) {
            if (await optionalStat(path.join(transaction, 'journal.next'))) { regular((await fs.lstat(path.join(transaction, 'journal.next')))); await fs.unlink(path.join(transaction, 'journal.next')); }
            if (await optionalStat(path.join(transaction, 'journal.json'))) await fs.unlink(path.join(transaction, 'journal.json'));
            await fs.rmdir(transaction); await this.flush(this.staging);
          }
        } catch (cleanup) { throw Object.assign(new Error('sound_pack_recovery_required'), { cause: cleanup }); }
        throw new SoundPackNotPublishedError(error instanceof SoundPackImportError ? error.code : 'sound_pack_not_published');
      }
    });
  }
  /** Reads retained bytes' identities only. Recovery never renames, deletes or repeats an import. */
  async recovery(): Promise<SoundPackRecovery[]> {
    const result: SoundPackRecovery[] = [];
    for (const operation of await this.transactions()) {
      const transaction = path.join(this.staging, operation), raw = JSON.parse((await this.read(path.join(transaction, 'journal.json'), 4096)).toString('utf8')) as Journal;
      if (raw.version !== 1 || raw.operation !== operation || !isSoundPackImportId(raw.packId)
        || !/^[a-f0-9]{64}$/.test(raw.owner) || !/^[a-f0-9]{64}$/.test(raw.digest)
        || raw.replacement !== undefined && !/^[a-f0-9]{64}$/.test(raw.replacement)
        || raw.original !== null && !/^[a-f0-9]{64}$/.test(raw.original)
        || raw.transactionDirectory !== await directory(transaction)
        || (await fs.readdir(transaction)).some(name => !['journal.json', 'old', 'new'].includes(name))) throw new SoundPackImportError('sound_pack_storage_needs_attention');
      const retained = await this.pack(path.join(transaction, 'old')), staged = await this.pack(path.join(transaction, 'new')), target = await this.pack(this.target(raw.packId));
      result.push({ operation, packId: raw.packId, state: 'unknown', original: retained?.revision === raw.original ? 'retained' : target?.revision === raw.original ? 'at-target' : 'absent',
        replacement: staged?.revision === raw.replacement && raw.replacement ? 'staged' : target?.revision === raw.replacement && raw.replacement ? 'at-target' : 'absent' });
    }
    return result;
  }
}
