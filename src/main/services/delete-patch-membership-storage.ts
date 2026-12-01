/** Main-private opt-in metadata publication. Ordinary agent writers and recovery are not changed. */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { DurableAgentConfig } from '../../shared/types';
import { canonical } from '../../shared/canonical';
import { createReadOnlyMetadataBudget, readReadOnlyPrimaryMetadata } from './read-only-agent-target-witness';

export interface PatchMembershipCacheCommit {
  /** Same original loaded cache entry/revision/namespace, allowing only this port's own accepted transition. */
  current(): void;
  /** Synchronous cache acceptance after observed disk publication; must recheck the original entry before changing it. */
  accept(rows: readonly DurableAgentConfig[]): void;
  release(): void;
}
export interface PatchMembershipPublication {
  publication: 'not_attempted' | 'renamed' | 'unknown';
  disk: 'original' | 'observed' | 'unknown';
  cache: 'not_accepted' | 'accepted' | 'unknown';
  stage: 'removed' | 'retained';
}
export class PatchMembershipPublicationError extends Error {
  constructor(readonly receipt: PatchMembershipPublication) { super('patch_membership_publication_incomplete'); }
}
export const PATCH_MEMBERSHIP_STORAGE_LIMITS = { rows: 5_000, bytes: 4 * 1024 * 1024, commits: 8 } as const;
const json = (value: unknown) => canonical(JSON.parse(JSON.stringify(value)));
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const fail = (): never => { throw new Error('patch_membership_storage_changed'); };
const namespace = (s: fs.BigIntStats) => `${s.dev}:${s.ino}:${s.mode}:${s.uid}:${s.gid}:${s.birthtimeNs}`;
const identity = (s: fs.BigIntStats) => `${s.dev}:${s.ino}:${s.birthtimeNs}`;
const stamp = (s: fs.BigIntStats) => `${namespace(s)}:${s.nlink}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
function synchronous(check: () => unknown): void {
  const value = check(); if (value && typeof (value as { then?: unknown }).then === 'function') {
    void Promise.resolve(value).catch(() => {}); fail(); // telemetry-exempt: final publication checks cannot await another authority lookup.
  }
}
function rows(value: readonly DurableAgentConfig[]): DurableAgentConfig[] {
  if (!Array.isArray(value) || value.length > PATCH_MEMBERSHIP_STORAGE_LIMITS.rows
    || value.some(row => !row || typeof row !== 'object' || typeof row.id !== 'string' || !row.id || typeof row.createdAt !== 'string' || !row.createdAt)
    || new Set(value.map(row => row.id)).size !== value.length) fail();
  const encoded = JSON.stringify(value); if (Buffer.byteLength(encoded) > PATCH_MEMBERSHIP_STORAGE_LIMITS.bytes) fail();
  return JSON.parse(encoded);
}
function regular(s: fs.BigIntStats) {
  if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1n || s.uid !== BigInt(process.getuid!()) || (s.mode & 0o7022n)) fail();
}
async function heldBytes(handle: fsp.FileHandle, expected: Buffer): Promise<string> {
  const before = fs.fstatSync(handle.fd, { bigint: true }), actual = Buffer.alloc(expected.length + 1);
  try {
    let offset = 0;
    while (offset < actual.length) { const read = await handle.read(actual, offset, actual.length - offset, offset); if (!read.bytesRead) break; offset += read.bytesRead; }
    if (stamp(before) !== stamp(fs.fstatSync(handle.fd, { bigint: true })) || offset !== expected.length || digest(actual.subarray(0, offset)) !== digest(expected)) fail();
    return stamp(before);
  } finally { actual.fill(0); }
}

/**
 * Capture BEFORE effects, from registered original rows and a pristine cache reservation.
 * The fixed exclusive stage bounds crash leftovers to one <=4 MiB payload per admitted project.
 * A preexisting stage refuses; no restart adoption, recursive cleanup or recovery of somebody else's path.
 */
export function capturePatchMembershipStorage(projectPath: string, originalRows: readonly DurableAgentConfig[], originalCurrent: () => void,
  cache: PatchMembershipCacheCommit) {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') throw new Error('patch_membership_platform_unsupported');
  const authority = () => synchronous(originalCurrent), heldCache = { current: cache.current.bind(cache), accept: cache.accept.bind(cache), release: cache.release.bind(cache) };
  authority(); heldCache.current();
  let expected = rows(originalRows), retired = false, busy = false;
  const root = fs.realpathSync(projectPath), directory = path.join(root, '.clubhouse'), destination = path.join(directory, 'agents.json');
  const rootStat = fs.lstatSync(root, { bigint: true }), parentStat = fs.lstatSync(directory, { bigint: true });
  if (!rootStat.isDirectory() || !parentStat.isDirectory() || parentStat.isSymbolicLink()) fail();
  const stage = path.join(directory, '.delete-patch-membership-stage'), content = path.join(stage, 'content');
  const absentStage = () => { try { fs.lstatSync(stage); throw new Error('patch_membership_staging_recovery_required'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } };
  absentStage();
  regular(fs.lstatSync(destination, { bigint: true }));
  let primary = readReadOnlyPrimaryMetadata(root, '.clubhouse/agents.json', { budget: createReadOnlyMetadataBudget() });
  if (primary.missing || json(primary.raw) !== json(expected)) fail();
  const checkNamespace = () => {
    if (fs.realpathSync(projectPath) !== root || namespace(fs.lstatSync(root, { bigint: true })) !== namespace(rootStat)
      || namespace(fs.lstatSync(directory, { bigint: true })) !== namespace(parentStat)) fail();
  };
  const baseCurrent = () => { if (retired) fail(); authority(); heldCache.current(); checkNamespace(); };
  const current = () => { try { baseCurrent(); if (!primary.receipt.current()) fail(); } catch (error) { retired = true; throw error; } };
  const observations: PatchMembershipPublication[] = [];
  current();
  return {
    current,
    observations: () => structuredClone(observations),
    async commit(rawNext: readonly DurableAgentConfig[], approve: (before: readonly DurableAgentConfig[], after: readonly DurableAgentConfig[]) => void) {
      if (busy || observations.length >= PATCH_MEMBERSHIP_STORAGE_LIMITS.commits) fail(); current(); absentStage();
      const next = rows(rawNext), validate = approve;
      if (json(next) === json(expected)) fail();
      synchronous(() => validate(structuredClone(expected), structuredClone(next))); current();
      const payload = Buffer.from(JSON.stringify(next));
      const receipt: PatchMembershipPublication = { publication: 'not_attempted', disk: 'original', cache: 'not_accepted', stage: 'removed' };
      let stageIdentity: string | undefined, contentIdentity: string | undefined, handle: fsp.FileHandle | undefined, parent: fsp.FileHandle | undefined, approved: string | undefined;
      busy = true;
      try {
        const original = fs.lstatSync(destination, { bigint: true }); regular(original);
        await fsp.mkdir(stage, { mode: 0o700 });
        const created = fs.lstatSync(stage, { bigint: true });
        if (!created.isDirectory() || created.isSymbolicLink() || created.uid !== BigInt(process.getuid!()) || created.mode & 0o077n) fail();
        stageIdentity = namespace(created); receipt.stage = 'retained'; current();
        parent = await fsp.open(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
        if (namespace(fs.fstatSync(parent.fd, { bigint: true })) !== namespace(parentStat)) fail();
        handle = await fsp.open(content, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
        contentIdentity = identity(fs.fstatSync(handle.fd, { bigint: true }));
        await handle.writeFile(payload); await handle.chmod(Number(original.mode & 0o777n));
        if (fs.fstatSync(handle.fd, { bigint: true }).gid !== original.gid) await handle.chown(Number(original.uid), Number(original.gid));
        await handle.sync(); approved = await heldBytes(handle, payload); current();
        // Short synchronous publication section. Hashing the held descriptor is done ahead of this boundary.
        current();
        if (namespace(fs.lstatSync(stage, { bigint: true })) !== stageIdentity || stamp(fs.lstatSync(content, { bigint: true })) !== approved
          || stamp(fs.fstatSync(handle.fd, { bigint: true })) !== approved) fail();
        receipt.publication = 'unknown'; receipt.disk = 'unknown';
        fs.renameSync(content, destination); receipt.publication = 'renamed';
        const publishedBytes = await heldBytes(handle, payload); await parent.sync();
        baseCurrent();
        const published = fs.fstatSync(handle.fd, { bigint: true }); regular(published);
        if (stamp(published) !== publishedBytes || stamp(fs.lstatSync(destination, { bigint: true })) !== publishedBytes) fail();
        receipt.disk = 'observed';
        // The original cache reservation rechecks entry/revision/namespace at this distinct acceptance boundary.
        receipt.cache = 'unknown'; heldCache.accept(structuredClone(next)); receipt.cache = 'accepted';
        baseCurrent();
        const accepted = readReadOnlyPrimaryMetadata(root, '.clubhouse/agents.json', { budget: createReadOnlyMetadataBudget() });
        if (accepted.missing || json(accepted.raw) !== json(next) || stamp(fs.lstatSync(destination, { bigint: true })) !== stamp(published)) fail();
        expected = next; primary = accepted; current();
      } catch {
        if (!stageIdentity) { try { fs.lstatSync(stage); receipt.stage = 'retained'; } catch { /* telemetry-exempt: absence owns no cleanup. */ } }
        // A renamed destination may already hold the approved bytes even if authority/cache acceptance failed.
        if (receipt.publication !== 'not_attempted' && handle) {
          try {
            const verified = await heldBytes(handle, payload);
            if (stamp(fs.lstatSync(destination, { bigint: true })) === verified && stamp(fs.fstatSync(handle.fd, { bigint: true })) === verified) receipt.disk = 'observed';
            else receipt.disk = 'unknown';
          } catch { receipt.disk = 'unknown'; }
        }
        retired = true;
      } finally {
        // Only our held stage inode can be removed. An unknown/replaced stage is left for explicit host recovery.
        try {
          checkNamespace();
          if (stageIdentity && namespace(fs.lstatSync(stage, { bigint: true })) === stageIdentity) {
            if (handle && contentIdentity) {
              try {
                const named = fs.lstatSync(content, { bigint: true }), held = fs.fstatSync(handle.fd, { bigint: true });
                if (identity(named) !== contentIdentity || identity(held) !== contentIdentity || named.nlink !== 1n) fail();
                fs.unlinkSync(content);
              } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') fail(); }
            }
            fs.rmdirSync(stage); receipt.stage = 'removed';
          }
        } catch { retired = true; }
        const closed = await Promise.allSettled([handle?.close(), parent?.close()]);
        if (closed.some(result => result.status === 'rejected')) retired = true;
        payload.fill(0); busy = false;
        observations.push(structuredClone(receipt));
      }
      if (retired || receipt.disk !== 'observed' || receipt.cache !== 'accepted' || receipt.stage !== 'removed') throw new PatchMembershipPublicationError(structuredClone(receipt));
      return structuredClone(receipt);
    },
    dispose() { retired = true; heldCache.release(); },
  };
}
