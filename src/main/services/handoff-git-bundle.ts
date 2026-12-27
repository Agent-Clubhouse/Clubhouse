import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { canonicalHandoffManifest, isSafeHandoffPath, parseHandoffManifest, type HandoffTransferBounds } from '../../shared/handoff-manifest';
import { HANDOFF_SECRET_CONTENT_MAX_BYTES, scanHandoffSecrets, safeHandoffDiagnosticPath } from '../../shared/handoff-secrets';
import { HandoffSecretPolicy, isTrustedHandoffSecretPolicy } from './handoff-secret-settings';
import { HandoffSnapshotError, openHandoffRepository, type HandoffBlobBatchReader, type HandoffSnapshot } from './handoff-snapshot';
import { MAX_SESSION_CONFIG_BYTES, SESSION_CONFIG_LIST_SPECS, filterSessionConfigSide, isSessionConfigPath } from './clubhouse-session-config';

export interface HandoffHistoryRepository {
  repo: { base: string };
  read(args: string[]): Promise<Buffer | null>;
  /** Sender only. The receiver keeps its own flags and authorization per read. */
  blobBatchReader?(): Promise<HandoffBlobBatchReader | undefined>;
  assertCurrent(): Promise<void>;
}
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Refuses the history a bundle would send because of a session config file in one of its commits, and says what to do. */
class HandoffSessionConfigHistoryError extends HandoffSnapshotError {
  constructor(file: string, private readonly commit: string, private readonly problem: string) {
    super('unsafe_entry', file);
    this.message += ` ${this.instruction}`;
  }
  get instruction(): string {
    return `Commit ${this.commit.slice(0, 10)}, which isn't on origin yet, has a "${this.file}" ${this.problem}. Amend or drop that commit, then prepare the handoff again. Removing the file in a later commit isn't enough, because the handoff sends the earlier one too.`;
  }
}

/**
 * Refuses commits with session config that Clubhouse generated or that can't be
 * classified, as the push before a delete does. Only commits that aren't on
 * origin are read, and only those that touch such a file: what origin has is
 * already shared and can't be amended. Oldest first, so a refusal names the
 * commit that brought the file in and not a merge of it.
 */
async function assertNoSessionConfigInHistory(repository: HandoffHistoryRepository): Promise<void> {
  const raw = await repository.read(['log', '-m', '--full-history', '--topo-order', '--reverse', '--format=%H', '--raw', '-z', '--no-renames', '--root', '--no-abbrev',
    repository.repo.base, '--not', '--remotes=origin', '--', ...SESSION_CONFIG_LIST_SPECS]);
  if (!raw) throw new HandoffSnapshotError('git_failed');
  const records = raw.toString('utf8').split('\0');
  const checked = new Set<string>();
  let commit = '';
  for (let index = 0; index < records.length; index++) {
    const header = records[index].trim();
    if (!header) continue;
    if (COMMIT.test(header)) { commit = header; continue; }
    const match = /^:[0-7]{6} ([0-7]{6}) [0-9a-f]+ ([0-9a-f]{40}|[0-9a-f]{64}) [AMDT]$/.exec(header);
    if (!match || index + 1 >= records.length) throw new HandoffSnapshotError('unsupported_repository');
    const name = records[++index]; const [, mode, oid] = match;
    // A link's blob is only the path it points to, so there is no config in it.
    if (mode === '000000' || mode === '120000' || !isSessionConfigPath(name) || checked.has(`${oid} ${name}`)) continue;
    checked.add(`${oid} ${name}`);
    const unreadable = () => new HandoffSessionConfigHistoryError(name, commit, "that Clubhouse can't check for session config it generated");
    if (mode !== '100644' && mode !== '100755') throw unreadable();
    const size = Number((await repository.read(['cat-file', '-s', oid]))?.toString('ascii').trim() || NaN);
    if (!Number.isSafeInteger(size)) throw new HandoffSnapshotError('git_failed');
    if (size > MAX_SESSION_CONFIG_BYTES) throw unreadable();
    const content = await repository.read(['cat-file', 'blob', oid]);
    if (!content) throw new HandoffSnapshotError('git_failed');
    const side = filterSessionConfigSide(name, content);
    if (side.kind === 'refuse') throw unreadable();
    if (side.kind !== 'unchanged') throw new HandoffSessionConfigHistoryError(name, commit, 'with session config that Clubhouse generated');
  }
}

// Bound the size query and keep each content reply well below Git's 8 MiB
// output limit, even with the headers and trailing newlines.
const BATCH_OBJECTS = 256;
const BATCH_CONTENT_BYTES = 2 * 1024 ** 2;

/** Git's batch protocol frames binary bodies by byte count, with one LF after each. */
async function readHistoryBatches(oids: string[], read: HandoffBlobBatchReader, visit: (oid: string, content?: Buffer) => void): Promise<void> {
  for (let offset = 0; offset < oids.length; offset += BATCH_OBJECTS) {
    const ids = oids.slice(offset, offset + BATCH_OBJECTS);
    const headers = (await read('--batch-check', ids))?.toString('latin1').split('\n');
    if (!headers || headers.pop() !== '' || headers.length !== ids.length) throw new HandoffSnapshotError('git_failed');
    const sizes = headers.map((header, i) => {
      const match = /^([0-9a-f]+) blob (0|[1-9]\d{0,19})$/.exec(header);
      if (!match || match[1] !== ids[i]) throw new HandoffSnapshotError('git_failed');
      const size = BigInt(match[2]);
      return size > HANDOFF_SECRET_CONTENT_MAX_BYTES ? undefined : Number(size);
    });

    for (let first = 0; first < ids.length;) {
      // Oversized blobs still go through the same path checks, in order, but
      // their bytes must never be requested.
      const wanted: string[] = [];
      let end = first, bytes = 0;
      for (; end < ids.length; end++) {
        const size = sizes[end];
        if (size === undefined) continue;
        if (bytes + size > BATCH_CONTENT_BYTES) break;
        wanted.push(ids[end]);
        bytes += size;
      }
      if (first === end) throw new HandoffSnapshotError('git_failed');
      const data = wanted.length ? await read('--batch', wanted) : Buffer.alloc(0);
      if (!data) throw new HandoffSnapshotError('git_failed');
      let pos = 0;
      for (; first < end; first++) {
        const size = sizes[first];
        if (size === undefined) { visit(ids[first]); continue; }
        const newline = data.indexOf(10, pos);
        const stop = newline + 1 + size;
        if (newline < 0 || data.toString('latin1', pos, newline) !== headers[first] || data[stop] !== 10) throw new HandoffSnapshotError('git_failed');
        visit(ids[first], data.subarray(newline + 1, stop));
        pos = stop + 1;
      }
      if (pos !== data.length) throw new HandoffSnapshotError('git_failed');
    }
  }
}

/** Every historical pathname is checked: rev-list's first name per object loses rename aliases. */
export async function scanHandoffGitHistory(repository: HandoffHistoryRepository, policy?: HandoffSecretPolicy): Promise<void> {
  if (policy !== undefined && !isTrustedHandoffSecretPolicy(policy)) throw new HandoffSnapshotError('secret_blocked');
  const raw = await repository.read(['log', '-m', '--format=', '--raw', '-z', '--no-renames', '--root', '--no-abbrev', repository.repo.base]);
  if (!raw) throw new HandoffSnapshotError('git_failed');
  let records: string[];
  try { records = new TextDecoder('utf-8', { fatal: true }).decode(raw).split('\0'); }
  catch { throw new HandoffSnapshotError('unsafe_entry'); /* telemetry-exempt: historical names may contain private material */ }
  const messages = await repository.read(['log', '--format=%B', repository.repo.base]);
  if (!messages) throw new HandoffSnapshotError('git_failed');
  const messageFindings = scanHandoffSecrets('metadata/commit-messages.txt', messages);
  if (messageFindings.length) throw new HandoffSnapshotError('secret_blocked', undefined, messageFindings);
  const blobs = new Map<string, Set<string>>();
  const check = (name: string, bytes?: Uint8Array) => {
    if (!isSafeHandoffPath(name)) throw new HandoffSnapshotError('unsafe_entry');
    const metadataFindings = scanHandoffSecrets('metadata/path.txt', new TextEncoder().encode(name));
    if (metadataFindings.length) throw new HandoffSnapshotError('secret_blocked', undefined, metadataFindings);
    const findings = policy ? policy.scan(name, bytes) : scanHandoffSecrets(name, bytes);
    if (findings.length) throw new HandoffSnapshotError('secret_blocked', undefined, findings);
  };
  for (let index = 0; index < records.length; index++) {
    const header = records[index].trim();
    if (!header) continue;
    const match = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) [AMDT]$/.exec(header);
    if (!match || index + 1 >= records.length) throw new HandoffSnapshotError('unsupported_repository');
    const name = records[++index]; check(name, new Uint8Array());
    if (match[2] === '000000') continue;
    if (!['100644', '100755', '120000'].includes(match[2]) || /^0+$/.test(match[4])) throw new HandoffSnapshotError('unsupported_repository');
    const names = blobs.get(match[4]) ?? new Set<string>(); names.add(name); blobs.set(match[4], names);
  }
  const visit = (oid: string, content?: Buffer) => {
    if (content?.subarray(0, 43).toString() === 'version https://git-lfs.github.com/spec/v1\n') throw new HandoffSnapshotError('unsupported_repository');
    for (const name of blobs.get(oid)!) check(name, content);
  };
  const readBatch = blobs.size > 1 ? await repository.blobBatchReader?.() : undefined;
  if (readBatch) {
    await readHistoryBatches([...blobs.keys()], readBatch, visit);
  } else {
    for (const oid of blobs.keys()) {
      const sizeText = (await repository.read(['cat-file', '-s', oid]))?.toString('ascii').trim();
      if (!sizeText || !/^\d+$/.test(sizeText)) throw new HandoffSnapshotError('git_failed');
      const size = BigInt(sizeText);
      const content = size <= BigInt(HANDOFF_SECRET_CONTENT_MAX_BYTES) ? await repository.read(['cat-file', 'blob', oid]) : undefined;
      if (content === null || content !== undefined && BigInt(content.byteLength) !== size) throw new HandoffSnapshotError('git_failed');
      visit(oid, content);
    }
  }
  policy?.assertCurrent(); await repository.assertCurrent();
}

/** Bound the materialized tree too: a highly compressed bundle must not hide an oversized checkout. */
async function validateExpandedTree(repository: HandoffHistoryRepository, snapshot: HandoffSnapshot, bounds: HandoffTransferBounds): Promise<void> {
  const raw = await repository.read(['ls-tree', '-r', '-l', '-z', '--full-tree', snapshot.manifest.repo.base]);
  if (!raw) throw new HandoffSnapshotError('git_failed');
  const tree = new Map<string, number>();
  let records: string[];
  try { records = new TextDecoder('utf-8', { fatal: true }).decode(raw).split('\0'); }
  catch { throw new HandoffSnapshotError('unsafe_entry'); /* telemetry-exempt: tree names are never reflected */ }
  if (records.pop() !== '') throw new HandoffSnapshotError('git_failed');
  for (const record of records) {
    const match = /^(?:100644|100755|120000) blob (?:[0-9a-f]{40}|[0-9a-f]{64}) +([0-9]+)\t([\s\S]+)$/.exec(record);
    if (!match || !isSafeHandoffPath(match[2])) throw new HandoffSnapshotError('unsupported_repository');
    tree.set(match[2], Number(match[1]));
  }
  for (const name of snapshot.manifest.deletions) tree.delete(name);
  for (const file of snapshot.manifest.files) tree.set(file.path, file.size);
  const files = [...tree].map(([name, size]) => ({ path: safeHandoffDiagnosticPath(name), size }));
  const totalBytes = files.reduce((total, file) => total + file.size, 0);
  if (files.length > bounds.maxFiles || files.some((file) => !Number.isSafeInteger(file.size) || file.size > bounds.perFileBytes) || !Number.isSafeInteger(totalBytes) || totalBytes > bounds.totalBytes) {
    const error = new HandoffSnapshotError('bounds_exceeded');
    error.boundsReport = { totalBytes, fileCount: files.length, bounds, largestFiles: files.sort((a, b) => b.size - a.size || a.path.localeCompare(b.path)).slice(0, 10) };
    throw error;
  }
}

async function artifactHash(file: string, expectedSize: number): Promise<string> {
  const before = await fs.promises.lstat(file, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size !== BigInt(expectedSize)) throw new HandoffSnapshotError('unsafe_entry');
  const stamp = (stat: fs.BigIntStats) => [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    if (stamp(await handle.stat({ bigint: true })) !== stamp(before)) throw new HandoffSnapshotError('source_changed');
    const hash = createHash('sha256'); const buffer = Buffer.alloc(64 * 1024); let position = 0;
    while (position < expectedSize) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, expectedSize - position), position);
      if (!bytesRead) throw new HandoffSnapshotError('source_changed');
      hash.update(buffer.subarray(0, bytesRead)); position += bytesRead;
    }
    if (stamp(await handle.stat({ bigint: true })) !== stamp(before) || stamp(await fs.promises.lstat(file, { bigint: true })) !== stamp(before)) throw new HandoffSnapshotError('source_changed');
    return hash.digest('hex');
  } finally { await handle.close(); }
}

/** Fallback includes the complete commit ancestry; its actual bytes and history are checked before offering. */
export async function prepareHandoffBundle(options: {
  worktreeRoot: string; snapshot: HandoffSnapshot; bounds: HandoffTransferBounds;
  handoffId: string; secretPolicy?: HandoffSecretPolicy;
}): Promise<HandoffSnapshot> {
  const { snapshot, bounds, secretPolicy } = options;
  const repository = await openHandoffRepository(options.worktreeRoot);
  if (!COMMIT.test(snapshot.manifest.repo.base) || JSON.stringify(repository.repo) !== JSON.stringify(snapshot.manifest.repo) || snapshot.manifest.bundle) throw new HandoffSnapshotError('source_changed');
  await validateExpandedTree(repository, snapshot, bounds);
  await assertNoSessionConfigInHistory(repository);
  await scanHandoffGitHistory(repository, secretPolicy);
  const stageStat = await fs.promises.lstat(snapshot.root, { bigint: true });
  if (!stageStat.isDirectory() || stageStat.isSymbolicLink()) throw new HandoffSnapshotError('invalid_staging');
  const root = await fs.promises.realpath(snapshot.root);
  if (root === repository.root || root.startsWith(`${repository.root}${path.sep}`) || repository.root.startsWith(`${root}${path.sep}`)) throw new HandoffSnapshotError('invalid_staging');
  const temporary = path.join(root, `bundle-${randomUUID()}`); const destination = path.join(root, 'bundle.bin');
  const metadata = path.join(root, `manifest-${randomUUID()}.json`);
  let published = false;
  try {
    await repository.read(['bundle', 'create', temporary, 'HEAD']);
    const heads = (await repository.read(['bundle', 'list-heads', temporary]))?.toString('ascii').trim();
    if (heads !== `${snapshot.manifest.repo.base} HEAD`) throw new HandoffSnapshotError('source_changed');
    const stat = await fs.promises.lstat(temporary, { bigint: true });
    if (stat.size > BigInt(bounds.perFileBytes) || stat.size + BigInt(snapshot.manifest.total_bytes) > BigInt(bounds.totalBytes)) {
      const error = new HandoffSnapshotError('bounds_exceeded', 'bundle.bin');
      const files = [...snapshot.manifest.files.map((file) => ({ path: safeHandoffDiagnosticPath(file.path), size: file.size })), { path: 'bundle.bin', size: Number(stat.size) }];
      error.boundsReport = { totalBytes: Number(stat.size) + snapshot.manifest.total_bytes, fileCount: files.length + snapshot.manifest.deletions.length, bounds,
        largestFiles: files.sort((a, b) => b.size - a.size || a.path.localeCompare(b.path)).slice(0, 10) };
      throw error;
    }
    await fs.promises.chmod(temporary, 0o600);
    const size = Number(stat.size); const sha256 = await artifactHash(temporary, size);
    let manifest = parseHandoffManifest({ ...snapshot.manifest, bundle: { size, sha256 }, total_bytes: snapshot.manifest.total_bytes + size }, bounds);
    manifest = { ...manifest, manifest_sha256: createHash('sha256').update(canonicalHandoffManifest(manifest, bounds)).digest('hex') };
    await repository.assertCurrent(); secretPolicy?.assertCurrent();
    const current = await fs.promises.lstat(root, { bigint: true });
    if (!current.isDirectory() || current.dev !== stageStat.dev || current.ino !== stageStat.ino) throw new HandoffSnapshotError('source_changed');
    await secretPolicy?.recordUse(options.handoffId, 'sender');
    // An exclusive hard link cannot replace or follow a planted destination.
    await fs.promises.link(temporary, destination); published = true;
    const output = await fs.promises.open(metadata, 'wx', 0o600);
    try { await output.writeFile(JSON.stringify(manifest)); await output.sync(); } finally { await output.close(); }
    await fs.promises.rename(metadata, path.join(root, 'manifest.json'));
    return { root, manifest };
  } catch (error) {
    if (published) await fs.promises.rm(destination, { force: true });
    if (error instanceof HandoffSnapshotError) throw error;
    throw new HandoffSnapshotError('filesystem_failed', safeHandoffDiagnosticPath('bundle.bin'));
  } finally {
    await fs.promises.rm(temporary, { force: true }); await fs.promises.rm(metadata, { force: true });
  }
}
