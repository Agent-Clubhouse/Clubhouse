/** Complete bounded preservation package; no live index, ref, working-file or delete mutation. */
import { constants, lstatSync, type BigIntStats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import * as os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cleanInheritedEnv, cleanSpawnEnv } from '../util/shell';
import { DELETE_PATCH_SOURCE_LIMITS, parseDeletePatchPackage, type DeletePatchFile, type DeletePatchPackage } from './delete-patch-package';
export { DELETE_PATCH_SOURCE_LIMITS, type DeletePatchFile, type DeletePatchPackage } from './delete-patch-package';
import { readOnlyGit, readOnlyRepositoryRoot } from './read-only-repository-changes';
import { isSafeHandoffPath } from '../../shared/handoff-manifest';
import { DELETE_PATCH_LIMITS } from './delete-patch-artifacts';
import { streamLegacyBaseTree, type captureLegacyIgnoredSource } from './legacy-ignored-source';
import {
  MAX_SESSION_CONFIG_BYTES,
  canonicalJsonText,
  isEmptySessionConfigSkeleton,
  isSessionConfigPath,
  sanitizeSessionConfig,
} from './clubhouse-session-config';
type IgnoredSelection = Awaited<ReturnType<typeof captureLegacyIgnoredSource>>;

export class DeletePatchSourceError extends Error {
  constructor(readonly code: string) { super(code); }
}
const refuse = (code: string): never => { throw new DeletePatchSourceError(code); };
const hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const patchGit = (root: string, args: string[], limit?: number, input?: string) => readOnlyGit(root, ['--no-replace-objects', ...args], limit, input);
const text = (bytes: Buffer) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const stamp = (s: BigIntStats) => `${s.dev}:${s.ino}:${s.size}:${s.mode}:${s.uid}:${s.gid}:${s.nlink}:${s.mtimeNs}:${s.ctimeNs}`;
const identity = (s: BigIntStats) => `${s.dev}:${s.ino}:${s.birthtimeNs}`;
interface Snapshot { head: string; branch?: string; commonDir: string; entries: string; version: string; files: DeletePatchFile[]; metadata?: ReadonlyMap<string, string | null>; assertCurrentSync(): void }
/** Retain only original metadata primitives, never the source walk's file payloads. */
function sourceCurrentFence(witnesses: ReadonlyMap<string, string | null>, current: () => void): () => void {
  const original = new Map(witnesses);
  return () => {
    current();
    for (const [name, expected] of original) {
      let actual: BigIntStats | null;
      try { actual = lstatSync(name, { bigint: true }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; actual = null; }
      if ((actual ? stamp(actual) : null) !== expected) refuse('patch_source_changed');
    }
    current();
  };
}

async function sourceSnapshot(root: string, current: () => void, retainMetadata = false, ignored?: IgnoredSelection): Promise<Snapshot> {
  current();
  if (ignored) { if (ignored.root !== root) refuse('patch_ignored_root_changed'); ignored.assertCurrentSync(); }
  // Every asynchronous read is followed by a final, non-yielding metadata fence.
  // Nanosecond stamps include change time; normal Git writes cannot restore this witness with mtime alone.
  const witnesses = new Map<string, string | null>();
  const remember = (name: string, stat: BigIntStats | null) => {
    const value = stat ? stamp(stat) : null;
    if (witnesses.has(name) && witnesses.get(name) !== value) refuse('patch_source_changed');
    witnesses.set(name, value);
  };
  const sample = async (name: string): Promise<BigIntStats | null> => {
    let stat: BigIntStats | null;
    try { stat = await fs.lstat(name, { bigint: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; stat = null; }
    if (stat?.isSymbolicLink()) refuse('patch_git_identity_unsupported');
    remember(name, stat); return stat;
  };
  const rootStat = await sample(root);
  if (!rootStat?.isDirectory()) refuse('patch_root_unsupported');
  const marker = await sample(path.join(root, '.git'));
  if (!marker || !marker.isDirectory() && !marker.isFile()) refuse('patch_git_identity_unsupported');
  const dirs = text(await patchGit(root, ['rev-parse', '--absolute-git-dir', '--git-common-dir'])).trim().split('\n');
  if (dirs.length !== 2) refuse('patch_git_identity_unsupported');
  const gitIdentity: string[] = [], canonicalDirs: string[] = [];
  for (const directory of dirs) {
    const requested = path.resolve(root, directory), canonical = await fs.realpath(requested);
    if (requested !== canonical) refuse('patch_git_identity_unsupported');
    const stat = await sample(canonical);
    if (!stat?.isDirectory()) refuse('patch_git_identity_unsupported');
    canonicalDirs.push(canonical); gitIdentity.push(`${canonical}:${identity(stat)}`);
  }
  const [gitDir, commonDir] = canonicalDirs;
  const control = async (name: string) => {
    const stat = await sample(name);
    if (stat && (!stat.isFile() || stat.nlink !== 1n || stat.size > 8n * 1024n * 1024n)) refuse('patch_git_control_unsupported');
    return stat;
  };
  for (const name of [path.join(gitDir, 'index'), path.join(gitDir, 'commondir'), path.join(gitDir, 'config.worktree'), path.join(commonDir, 'config'), path.join(commonDir, 'packed-refs')]) await control(name);
  for (const name of [path.join(commonDir, 'shallow'), path.join(commonDir, 'info', 'grafts'), path.join(commonDir, 'objects', 'info', 'alternates')]) {
    if (await control(name)) refuse('patch_repository_extensions_unsupported');
  }
  const headFile = path.join(gitDir, 'HEAD');
  const headStat = await control(headFile);
  if (!headStat || headStat.size > 16384n) refuse('patch_git_control_unsupported');
  const headDescriptor = await fs.open(headFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let headText: string;
  try {
    if (stamp(await headDescriptor.stat({ bigint: true })) !== stamp(headStat)) refuse('patch_source_changed');
    const bytes = Buffer.alloc(Number(headStat.size) + 1);
    const { bytesRead } = await headDescriptor.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== Number(headStat.size) || stamp(await headDescriptor.stat({ bigint: true })) !== stamp(headStat)) refuse('patch_source_changed');
    headText = text(bytes.subarray(0, bytesRead)).trim();
  } finally { await headDescriptor.close(); }
  if (headText.startsWith('ref: ')) {
    const ref = headText.slice(5);
    if (!/^refs\/heads\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(ref) || ref.includes('..')) refuse('patch_git_control_unsupported');
    const parts = ref.split('/');
    for (let n = 1; n < parts.length; n++) {
      const stat = await sample(path.join(commonDir, ...parts.slice(0, n)));
      if (stat && !stat.isDirectory()) refuse('patch_git_control_unsupported');
    }
    await control(path.join(commonDir, ref));
  } else if (!/^[a-f0-9]{40}$/.test(headText)) refuse('patch_git_control_unsupported');
  const head = text(await patchGit(root, ['rev-parse', '--verify', 'HEAD'])).trim(); current();
  if (!/^[0-9a-f]{40}$/.test(head)) refuse('patch_commit_format_unsupported');
  const rawEntries = await patchGit(root, ['ls-files', '--stage', '-z']); current();
  const entries = text(rawEntries);
  const indexRows = entries.split('\0').filter(Boolean);
  if (indexRows.length > DELETE_PATCH_SOURCE_LIMITS.files) refuse('patch_index_entries_exceeded');
  for (const entry of indexRows) {
    const match = /^(100644|100755) ([a-f0-9]{40}) 0\t([\s\S]+)$/.exec(entry);
    if (!match || !isSafeHandoffPath(match[3])) refuse('patch_index_entry_unsupported');
    if (isSessionConfigPath(match[3])) {
      const sizeText = text(await patchGit(root, ['cat-file', '-s', match[2]])).trim(); current();
      if (!/^\d+$/.test(sizeText) || Number(sizeText) > MAX_SESSION_CONFIG_BYTES) refuse('patch_session_config_staged');
      const stagedBlob = await patchGit(root, ['cat-file', 'blob', match[2]], MAX_SESSION_CONFIG_BYTES + 1024); current();
      if (stagedBlob.includes(0)) refuse('patch_session_config_staged');
      let stagedText: string;
      try { stagedText = text(stagedBlob); } catch { refuse('patch_session_config_staged'); }
      if (sanitizeSessionConfig(match[3], stagedText!).kind !== 'unchanged') refuse('patch_session_config_staged');
    }
  }
  const flags = text(await patchGit(root, ['ls-files', '-v', '-z']));
  if (flags.split('\0').some(entry => entry && entry[0] !== 'H')) refuse('patch_index_flags_unsupported');
  // Extended intent-to-add and sparse flags do not survive an ordinary index patch.
  const debug = text(await patchGit(root, ['ls-files', '--debug'])); current();
  for (const match of debug.matchAll(/flags: ([0-9a-f]+)/g)) {
    if ((BigInt(`0x${match[1]}`) & 0x60000000n) !== 0n) refuse('patch_index_flags_unsupported');
  }
  const files: DeletePatchFile[] = [], namespaces: string[] = [];
  let bytes = 0, directories = 0;
  const walk = async (directory: string, relative: string): Promise<void> => {
    current(); const before = await fs.lstat(directory, { bigint: true }); remember(directory, before);
    if (!before.isDirectory() || before.isSymbolicLink() || ++directories > DELETE_PATCH_SOURCE_LIMITS.directories) refuse('patch_directory_unsupported');
    namespaces.push(`${relative}:${identity(before)}`);
    if (ignored) { await ignored.observeDirectory(directory); current(); }
    const names = (await fs.readdir(directory)).sort();
    if (relative && !names.length) refuse('patch_empty_directory_unsupported');
    for (const name of names) {
      if (!relative && name === '.git') continue;
      const key = relative ? `${relative}/${name}` : name;
      if (ignored?.excludes(key)) continue;
      if (name === '.git' || !isSafeHandoffPath(key)) refuse('patch_nested_repository_or_path_unsupported');
      const absolute = path.join(directory, name), stat = await fs.lstat(absolute, { bigint: true }); remember(absolute, stat); current();
      if (stat.isDirectory() && !stat.isSymbolicLink()) { await walk(absolute, key); continue; }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) refuse('patch_file_type_unsupported');
      if (files.length >= DELETE_PATCH_SOURCE_LIMITS.files || stat.size > BigInt(DELETE_PATCH_SOURCE_LIMITS.fileBytes)
        || bytes + Number(stat.size) > DELETE_PATCH_SOURCE_LIMITS.workingBytes) refuse('patch_working_bytes_exceeded');
      const descriptor = await fs.open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let content: Buffer;
      try {
        const held = await descriptor.stat({ bigint: true });
        if (!held.isFile() || stamp(held) !== stamp(stat)) refuse('patch_source_changed');
        content = Buffer.alloc(Number(stat.size) + 1); let offset = 0;
        while (offset < content.length) { const result = await descriptor.read(content, offset, content.length - offset, offset); if (!result.bytesRead) break; offset += result.bytesRead; }
        if (offset !== Number(stat.size) || stamp(await descriptor.stat({ bigint: true })) !== stamp(stat) || stamp(await fs.lstat(absolute, { bigint: true })) !== stamp(stat)) refuse('patch_source_changed');
        content = content.subarray(0, offset);
      } finally { await descriptor.close(); }
      let exportedContent = content;
      if (isSessionConfigPath(key)) {
        if (content.length > MAX_SESSION_CONFIG_BYTES || content.includes(0)) refuse('patch_session_config_unsupported');
        let decoded: string;
        try { decoded = text(content); } catch { refuse('patch_session_config_unsupported'); }
        const filtered = sanitizeSessionConfig(key, decoded!);
        if (filtered.kind === 'refuse') refuse('patch_session_config_unsupported');
        if (filtered.kind !== 'unchanged') {
          const headLs = text(await patchGit(root, ['ls-tree', '-z', '-l', head, '--', key])).split('\0').filter(Boolean); current();
          let cleanHead: { bytes: Buffer; text: string } | null = null;
          if (headLs.length > 0) {
            const hm = /^(100644|100755) blob ([a-f0-9]{40})\s+(\d+)\t([\s\S]+)$/.exec(headLs[0]);
            if (hm) {
              if (Number(hm[3]) > MAX_SESSION_CONFIG_BYTES) refuse('patch_session_config_unsupported');
              const headBlob = await patchGit(root, ['cat-file', 'blob', hm[2]], MAX_SESSION_CONFIG_BYTES + 1024); current();
              if (headBlob.includes(0)) refuse('patch_session_config_unsupported');
              let headText: string;
              try { headText = text(headBlob); } catch { refuse('patch_session_config_unsupported'); }
              const headCheck = sanitizeSessionConfig(key, headText!);
              if (headCheck.kind === 'refuse') refuse('patch_session_config_unsupported');
              if (headCheck.kind === 'unchanged') cleanHead = { bytes: headBlob, text: headText! };
            }
          }
          if (filtered.kind === 'omit') {
            if (cleanHead && isEmptySessionConfigSkeleton(key, cleanHead.text)) exportedContent = cleanHead.bytes;
            else continue;
          } else if (filtered.kind === 'replace') {
            const headCanon = cleanHead ? canonicalJsonText(cleanHead.text) : null;
            const nextCanon = canonicalJsonText(filtered.content);
            exportedContent = cleanHead && (cleanHead.text === filtered.content || (headCanon !== null && headCanon === nextCanon))
              ? cleanHead.bytes
              : Buffer.from(filtered.content, 'utf8');
          }
        }
      }
      if (bytes + exportedContent.length > DELETE_PATCH_SOURCE_LIMITS.workingBytes) refuse('patch_working_bytes_exceeded');
      bytes += exportedContent.length;
      files.push({ path: key, mode: stat.mode & 0o111n ? '100755' : '100644', sha256: hash(exportedContent), content: exportedContent.toString('base64') });
    }
    if (stamp(await fs.lstat(directory, { bigint: true })) !== stamp(before) || JSON.stringify(await fs.readdir(directory).then(v => v.sort())) !== JSON.stringify(names)) refuse('patch_source_changed');
  };
  await walk(root, ''); current();
  const originalFence = sourceCurrentFence(witnesses, current);
  const assertCurrentSync = ignored ? () => { originalFence(); ignored.assertCurrentSync(); originalFence(); } : originalFence;
  assertCurrentSync();
  const versionFields = [root, identity(rootStat), gitIdentity, [...witnesses], head, entries, flags, namespaces,
    files.map(({ path: file, mode, sha256 }) => [file, mode, sha256])];
  if (ignored) versionFields.push(ignored.digest);
  const version = hash(JSON.stringify(versionFields));
  return { head, branch: headText.startsWith('ref: refs/heads/') ? headText.slice('ref: refs/heads/'.length) : undefined, commonDir, entries, version, files,
    ...(retainMetadata && { metadata: new Map(witnesses) }), assertCurrentSync };
}

/** Main-private original metadata capture BEFORE effects. Does not replace a review/version, replay, grant or native fence. */
export async function readDeletePatchSequenceMetadata(worktreeRoot: string, expectedVersion: string, current: () => void, ignored?: IgnoredSelection) {
  if (process.platform === 'win32') refuse('patch_platform_unsupported');
  if (!/^[a-f0-9]{64}$/.test(expectedVersion)) refuse('patch_source_changed');
  current(); const root = await fs.realpath(worktreeRoot); current();
  const leaf = await fs.lstat(worktreeRoot); current();
  if (!leaf.isDirectory() || leaf.isSymbolicLink() || await readOnlyRepositoryRoot(root) !== root) refuse('patch_root_unsupported');
  current(); const original = await sourceSnapshot(root, current, true, ignored); if (ignored) { await ignored.recheck(); current(); }
  if (original.version !== expectedVersion || !original.metadata) refuse('patch_source_changed');
  original.assertCurrentSync();
  // No source file payload, parsed index or bundle survives in this return value.
  return { root, head: original.head, branch: original.branch, commonDir: original.commonDir, version: original.version,
    metadata: new Map(original.metadata), current: original.assertCurrentSync };
}

/** Main-only raw review evidence. It neither refreshes an index nor runs filters; preservation still requires full independent replay. */
export async function readDeletePatchReviewSource(worktreeRoot: string, current: () => void, ignored?: IgnoredSelection) {
  if (process.platform === 'win32') refuse('patch_platform_unsupported');
  current(); const root = await fs.realpath(worktreeRoot); current();
  if (await readOnlyRepositoryRoot(root) !== root) refuse('patch_root_unsupported');
  current(); const original = await sourceSnapshot(root, current, false, ignored); if (ignored) { await ignored.recheck(); current(); }
  const files = original.files.map(file => {
    const bytes = Buffer.from(file.content, 'base64');
    try { return { path: file.path, mode: file.mode, oid: createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') }; }
    finally { bytes.fill(0); }
  });
  original.assertCurrentSync();
  return { root, head: original.head, commonDir: original.commonDir, entries: original.entries, version: original.version, files, current: original.assertCurrentSync };
}

/** Only called for this process's just-produced bundle AFTER source object expansion preflight. */
async function verifyProducedRoundTrip(encoded: Buffer, original: Snapshot, reachable: string[], objectIds: string[], objectRows: string[], current: () => void, presentation: 'companion-json' | 'working-only') {
  if (process.platform === 'win32') refuse('patch_private_replay_unsupported_on_this_platform');
  const payload = parseDeletePatchPackage(encoded);
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'clubhouse-patch-proof-'));
  const recovery = path.join(temporary, 'recovered');
  const execute = promisify(execFile);
  const git = async (args: string[], input?: Buffer, maximum = 2 * 1024 ** 2) => {
    current();
    const env = cleanInheritedEnv({ ...process.env });
    for (const key of Object.keys(env)) if (/^(GIT_|DYLD_|LD_)/i.test(key) || /^(SSH_ASKPASS|SSH_AUTH_SOCK|ASKPASS)$/i.test(key)) delete env[key];
    Object.assign(env, { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull, GIT_CONFIG_NOSYSTEM: '1',
      GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_PROTOCOL_FROM_USER: '0', LC_ALL: 'C' });
    const pending = execute('git', ['--no-pager', '--no-lazy-fetch', '--no-replace-objects', '-c', `core.hooksPath=${os.devNull}`,
      '-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false', '-c', 'credential.helper=', '-c', 'protocol.allow=never', ...args],
    { cwd: recovery, env: cleanSpawnEnv(env), timeout: 10000, maxBuffer: maximum, encoding: 'buffer', windowsHide: true });
    pending.child.stdin?.on('error', () => { /* telemetry-exempt: command result and complete response protocol are checked below. */ });
    pending.child.stdin?.end(input);
    const result = await pending; current(); return result.stdout;
  };
  const disk = async () => {
    let total = 0, count = 0;
    const walk = async (directory: string) => {
      for (const name of await fs.readdir(directory)) {
        current(); const target = path.join(directory, name), stat = await fs.lstat(target);
        if (++count > DELETE_PATCH_SOURCE_LIMITS.historyObjects + DELETE_PATCH_SOURCE_LIMITS.files * 3 + 1024 || stat.isSymbolicLink()) refuse('patch_replay_disk_exceeded');
        if (stat.isDirectory()) await walk(target);
        else if (stat.isFile() && stat.nlink === 1) { total += stat.size; if (total > DELETE_PATCH_SOURCE_LIMITS.replayDiskBytes) refuse('patch_replay_disk_exceeded'); }
        else refuse('patch_replay_file_unsupported');
      }
    };
    await walk(temporary); current();
  };
  try {
    await fs.mkdir(recovery, { mode: 0o700 }); current();
    await git(['init', '--template=', '--initial-branch=recovery']);
    const bundle = path.join(temporary, 'history.bundle');
    await fs.writeFile(bundle, Buffer.from(payload.bundle, 'base64'), { flag: 'wx', mode: 0o600 }); current();
    await git(['bundle', 'unbundle', bundle]); await disk();
    await git(['update-ref', 'HEAD', payload.head]); await git(['read-tree', 'HEAD']);
    if (payload.indexPatch) {
      const patch = path.join(temporary, 'index.patch');
      await fs.writeFile(patch, Buffer.from(payload.indexPatch, 'base64'), { flag: 'wx', mode: 0o600 }); current();
      await git(['apply', '--cached', '--binary', '--whitespace=nowarn', patch]); await disk();
    }
    // Never checkout through filters, external tools or hooks. Materialize approved regular bytes exclusively.
    for (const file of payload.files) {
      current(); const target = path.join(recovery, file.path);
      await fs.mkdir(path.dirname(target), { recursive: true }); current();
      await fs.writeFile(target, Buffer.from(file.content, 'base64'), { flag: 'wx', mode: file.mode === '100755' ? 0o755 : 0o644 }); current();
    }
    await disk();
    const restored = await sourceSnapshot(await fs.realpath(recovery), current);
    const summary = (files: DeletePatchFile[]) => files.map(({ path: name, mode, sha256 }) => [name, mode, sha256]);
    if (restored.head !== original.head || restored.entries !== original.entries || JSON.stringify(summary(restored.files)) !== JSON.stringify(summary(original.files))) refuse('patch_round_trip_mismatch');
    await git(['merge-base', '--is-ancestor', payload.base, payload.head]);
    const restoredReachable = text(await patchGit(recovery, ['rev-list', '--objects', '--no-object-names', payload.head])).trim().split('\n'); current();
    const restoredObjects = text(await patchGit(recovery, ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], 2 * 1024 ** 2, objectIds.join('\n') + '\n')).trim().split('\n'); current();
    if (JSON.stringify(restoredReachable.sort()) !== JSON.stringify([...reachable].sort()) || JSON.stringify(restoredObjects) !== JSON.stringify(objectRows)) refuse('patch_round_trip_mismatch');
    // Build an ordinary Git diff from the recorded base to raw final working bytes.
    // All index/object writes below are confined to the private recovery repository.
    const rawOids = payload.files.length ? text(await git(['hash-object', '-w', '--no-filters', '--stdin-paths'], Buffer.from(payload.files.map(file => file.path).join('\n') + '\n'))).trim().split('\n') : [];
    if (rawOids.length !== payload.files.length || rawOids.some(oid => !/^[a-f0-9]{40}$/.test(oid))) refuse('patch_plain_tree_invalid');
    await git(['read-tree', '--empty']);
    if (payload.files.length) await git(['update-index', '-z', '--index-info'], Buffer.from(payload.files.map((file, i) => `${file.mode} ${rawOids[i]}\t${file.path}\0`).join('')));
    const tree = text(await git(['write-tree'])).trim();
    if (!/^[a-f0-9]{40}$/.test(tree)) refuse('patch_plain_tree_invalid');
    let diff: Buffer;
    try { diff = await git(['diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', payload.base, tree, '--'], undefined, DELETE_PATCH_SOURCE_LIMITS.plainPatchBytes); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') refuse('patch_plain_bytes_exceeded'); throw error; }
    if (!diff.length) refuse('patch_no_net_working_patch');
    const scope = presentation === 'working-only' ? 'working-file contents are preserved; commit history and staging are not preserved'
      : 'net raw working bytes; exact commits and staged state require the companion JSON.';
    const plainPatch = Buffer.concat([Buffer.from(`# Clubhouse patch: apply to ${payload.base}\n# Scope: ${scope}\n`), diff]);
    if (plainPatch.length > DELETE_PATCH_SOURCE_LIMITS.plainPatchBytes || encoded.length + plainPatch.length > DELETE_PATCH_LIMITS.artifactBytes) refuse('patch_outputs_bytes_exceeded');
    const plainFile = path.join(temporary, 'working.patch');
    await fs.writeFile(plainFile, plainPatch, { flag: 'wx', mode: 0o600 }); current(); await disk();
    // Reuse the scratch slot sequentially: never retain two expanded repositories at once.
    await fs.rm(recovery, { recursive: true, force: true }); current();
    await fs.mkdir(recovery, { mode: 0o700 }); current();
    await git(['init', '--template=', '--initial-branch=ordinary']);
    await git(['bundle', 'unbundle', bundle]); await git(['update-ref', 'HEAD', payload.base]); await git(['read-tree', 'HEAD']);
    const baseRows = text(await git(['ls-files', '--stage', '-z'])).split('\0').filter(Boolean);
    if (baseRows.length > DELETE_PATCH_SOURCE_LIMITS.files) refuse('patch_plain_base_tree_unsupported');
    const baseFiles = baseRows.map(entry => {
      const row = /^(100644|100755) ([a-f0-9]{40}) 0\t([\s\S]+)$/.exec(entry);
      if (!row || !isSafeHandoffPath(row[3])) refuse('patch_plain_base_tree_unsupported');
      return { mode: row[1], oid: row[2], path: row[3] };
    });
    const baseBytes = baseFiles.length ? await git(['cat-file', '--batch'], Buffer.from(baseFiles.map(file => file.oid).join('\n') + '\n'), DELETE_PATCH_SOURCE_LIMITS.historyBytes + 2 * 1024 ** 2) : Buffer.alloc(0);
    let start = 0;
    for (const file of baseFiles) {
      const end = baseBytes.indexOf(10, start), row = /^([a-f0-9]{40}) blob ([0-9]+)$/.exec(baseBytes.subarray(start, end).toString());
      if (end < 0 || !row || row[1] !== file.oid || Number(row[2]) > DELETE_PATCH_SOURCE_LIMITS.historyObjectBytes) refuse('patch_plain_base_tree_unsupported');
      start = end + 1; const length = Number(row[2]), data = baseBytes.subarray(start, start + length);
      if (data.length !== length || baseBytes[start + length] !== 10 || createHash('sha1').update(`blob ${length}\0`).update(data).digest('hex') !== file.oid) refuse('patch_plain_base_tree_unsupported');
      const target = path.join(recovery, file.path);
      await fs.mkdir(path.dirname(target), { recursive: true }); current();
      await fs.writeFile(target, data, { flag: 'wx', mode: file.mode === '100755' ? 0o755 : 0o644 }); current();
      start += length + 1;
    }
    if (start !== baseBytes.length) refuse('patch_plain_base_tree_unsupported');
    await disk();
    await git(['apply', '--check', '--binary', '--whitespace=nowarn', plainFile]);
    await git(['apply', '--binary', '--whitespace=nowarn', plainFile]); await disk();
    const ordinary = await sourceSnapshot(await fs.realpath(recovery), current);
    if (JSON.stringify(summary(ordinary.files)) !== JSON.stringify(summary(original.files))) refuse('patch_plain_round_trip_mismatch');
    current(); return { sha256: hash(encoded), head: original.head, base: payload.base, plainPatch };

  } finally {
    // This path is minted by mkdtemp; cleanup never names the source worktree or an externally supplied destination.
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

/** Includes ignored regular files too; nothing is silently dropped to make the package fit. */
export async function generateDeletePatch(worktreeRoot: string, current: () => void, reviewedBase: string, presentation: 'companion-json' | 'working-only' = 'companion-json') {
  current();
  if (presentation !== 'companion-json' && presentation !== 'working-only') refuse('patch_presentation_unsupported');
  if (!/^[a-f0-9]{40}$/.test(reviewedBase)) refuse('patch_reviewed_base_required');
  if (process.platform === 'win32') refuse('patch_private_replay_unsupported_on_this_platform');
  const root = await readOnlyRepositoryRoot(worktreeRoot); current();
  if (!root || root !== await fs.realpath(worktreeRoot)) refuse('patch_registered_root_required');
  const original = await sourceSnapshot(root, current);
  // An immutable host-reviewed ancestor is required; never guess main/master or a destination.
  try { await patchGit(root, ['merge-base', '--is-ancestor', reviewedBase, original.head]); }
  catch { refuse('patch_reviewed_base_unsupported'); }
  current();
  const indexPatch = await patchGit(root, ['diff', '--cached', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', original.head, '--'], DELETE_PATCH_SOURCE_LIMITS.indexPatchBytes); current();
  // Avoid status/diff against working files: repository clean filters must never execute during preservation.
  const headRows = text(await patchGit(root, ['ls-tree', '-rz', '--full-tree', original.head])).split('\0').filter(Boolean); current();
  const headFiles = new Map<string, { mode: string; oid: string }>();
  for (const entry of headRows) {
    const row = /^(\d{6}) (?:blob|commit) ([a-f0-9]{40})\t([\s\S]+)$/.exec(entry);
    if (!row || headFiles.has(row[3])) refuse('patch_history_evidence_invalid');
    headFiles.set(row[3], { mode: row[1], oid: row[2] });
  }
  const matchesHead = headFiles.size === original.files.length && original.files.every(file => {
    const entry = headFiles.get(file.path), bytes = Buffer.from(file.content, 'base64');
    return entry?.mode === file.mode && entry.oid === createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  });
  if (original.head === reviewedBase && !indexPatch.length && matchesHead) refuse('patch_no_changes_to_preserve');
  const reachable = text(await patchGit(root, ['rev-list', '--objects', '--no-object-names', original.head])).trim().split('\n'); current();
  // Staged blobs can be absent from both HEAD and the working tree; their expansion must be bounded too.
  const indexed = original.entries.split('\0').filter(Boolean).map(entry => entry.split(' ')[1]);
  const objectIds = [...new Set([...reachable, ...indexed])];
  if (objectIds.length > DELETE_PATCH_SOURCE_LIMITS.historyObjects || objectIds.some(id => !/^[a-f0-9]{40}$/.test(id)) || new Set(objectIds).size !== objectIds.length) refuse('patch_history_objects_exceeded');
  const objectRows = text(await patchGit(root, ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], 2 * 1024 ** 2, objectIds.join('\n') + '\n')).trim().split('\n'); current();
  if (objectRows.length !== objectIds.length) refuse('patch_history_evidence_invalid');
  let expanded = 0;
  for (let i = 0; i < objectRows.length; i++) {
    const row = /^([a-f0-9]{40}) (commit|tree|blob) ([0-9]+)$/.exec(objectRows[i]);
    if (!row || row[1] !== objectIds[i] || !Number.isSafeInteger(Number(row[3]))) refuse('patch_history_evidence_invalid');
    const size = Number(row[3]); expanded += size;
    if (size > DELETE_PATCH_SOURCE_LIMITS.historyObjectBytes || expanded > DELETE_PATCH_SOURCE_LIMITS.historyBytes) refuse('patch_expanded_history_exceeded');
  }
  // Git writes the bundle to stdout, never a ref/object/index or temporary source file.
  const bundle = await patchGit(root, ['bundle', 'create', '-', 'HEAD'], DELETE_PATCH_SOURCE_LIMITS.bundleBytes); current();
  if (!bundle.subarray(0, 32).toString('ascii').startsWith('# v2 git bundle\n')) refuse('patch_bundle_format_unsupported');
  const payload: DeletePatchPackage = { format: 'clubhouse-delete-patch', version: 1, head: original.head, sourceVersion: original.version,
    base: reviewedBase, indexEntries: original.entries, indexPatch: indexPatch.toString('base64'), bundle: bundle.toString('base64'), files: original.files };
  const encoded = Buffer.from(JSON.stringify(payload));
  if (encoded.length > DELETE_PATCH_LIMITS.artifactBytes) refuse('patch_artifact_bytes_exceeded');
  const assertCurrent = async () => { current(); if ((await sourceSnapshot(root, current)).version !== original.version) refuse('patch_source_changed'); original.assertCurrentSync(); };
  await assertCurrent();
  const { plainPatch, ...roundTrip } = await verifyProducedRoundTrip(encoded, original, reachable, objectIds, objectRows, current, presentation);
  await assertCurrent();
  return { roundTrip, plainPatch: { bytes: plainPatch, base: reviewedBase, scope: 'base-to-working' as const, sha256: hash(plainPatch) }, bytes: encoded, version: original.version, head: original.head, assertCurrent, assertCurrentSync: original.assertCurrentSync };
}

/** Legacy opt-in: only nonignored working contents are represented. No history
 * bundle/index recovery is produced, so ignored former blobs cannot consume
 * the nonignored preservation budgets or enter the chosen plain output. */
export async function generateLegacyNonignoredPatch(worktreeRoot: string, current: () => void, reviewedBase: string, ignored: IgnoredSelection) {
  current(); if (process.platform === 'win32' || !/^[a-f0-9]{40}$/.test(reviewedBase)) refuse('patch_reviewed_base_required');
  const root = await readOnlyRepositoryRoot(worktreeRoot); current(); if (!root || root !== ignored.root) refuse('patch_ignored_root_changed');
  const original = await sourceSnapshot(root, current, false, ignored); await ignored.recheck(); current(); original.assertCurrentSync();
  try { await patchGit(root, ['merge-base', '--is-ancestor', reviewedBase, original.head]); } catch { refuse('patch_reviewed_base_unsupported'); }
  current();
  const baseFiles: Array<{ path: string; mode: string; oid: string; data?: Buffer }> = [], parents = new Set<string>();
  await streamLegacyBaseTree(root, reviewedBase, current, raw => {
    const row = /^(\d{6}) (?:blob|commit) ([a-f0-9]{40})\t([\s\S]+)$/.exec(raw); if (!row) refuse('patch_plain_base_tree_unsupported');
    if (ignored.excludes(row![3])) return;
    if (!['100644', '100755'].includes(row![1]) || !isSafeHandoffPath(row![3]) || baseFiles.length >= DELETE_PATCH_SOURCE_LIMITS.files) refuse('patch_plain_base_tree_unsupported');
    const parts = row![3].split('/'); for (let i = 1; i < parts.length; i++) { parents.add(parts.slice(0, i).join('/')); if (parents.size >= DELETE_PATCH_SOURCE_LIMITS.directories) refuse('patch_directory_unsupported'); }
    baseFiles.push({ path: row![3], mode: row![1], oid: row![2] });
  });
  let baseBytes = 0;
  const check = () => { current(); };
  const assertSource = () => { current(); original.assertCurrentSync(); current(); };
  if (baseFiles.length) {
    const info = text(await patchGit(root, ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], 2 * 1024 ** 2, baseFiles.map(file => file.oid).join('\n') + '\n')).trim().split('\n'); check();
    if (info.length !== baseFiles.length) refuse('patch_plain_base_tree_unsupported');
    for (let i = 0; i < info.length; i++) {
      const row = /^([a-f0-9]{40}) blob ([0-9]+)$/.exec(info[i]); if (!row || row[1] !== baseFiles[i].oid || !Number.isSafeInteger(Number(row[2]))) refuse('patch_plain_base_tree_unsupported');
      baseBytes += Number(row![2]); if (Number(row![2]) > DELETE_PATCH_SOURCE_LIMITS.fileBytes || baseBytes > DELETE_PATCH_SOURCE_LIMITS.workingBytes) refuse('patch_working_bytes_exceeded');
    }
    const bytes = await patchGit(root, ['cat-file', '--batch'], DELETE_PATCH_SOURCE_LIMITS.historyBytes, baseFiles.map(file => file.oid).join('\n') + '\n'); check();
    let start = 0;
    for (const file of baseFiles) {
      const end = bytes.indexOf(10, start), row = /^([a-f0-9]{40}) blob ([0-9]+)$/.exec(bytes.subarray(start, end).toString());
      if (end < 0 || !row || row[1] !== file.oid) refuse('patch_plain_base_tree_unsupported'); start = end + 1;
      const length = Number(row![2]), data = bytes.subarray(start, start + length); start += length + 1;
      if (!Number.isSafeInteger(length) || length > DELETE_PATCH_SOURCE_LIMITS.fileBytes || data.length !== length || bytes[start - 1] !== 10
        || createHash('sha1').update(`blob ${length}\0`).update(data).digest('hex') !== file.oid) refuse('patch_plain_base_tree_unsupported');
      file.data = data;
    }
    if (start !== bytes.length) refuse('patch_plain_base_tree_unsupported');
  }
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'clubhouse-patch-proof-')), recovery = path.join(temporary, 'recovered');
  const execute = promisify(execFile);
  const env = cleanInheritedEnv({ ...process.env }); for (const name of Object.keys(env)) if (/^(GIT_|DYLD_|LD_)/i.test(name) || /^(SSH_ASKPASS|SSH_AUTH_SOCK|ASKPASS)$/i.test(name)) delete env[name];
  Object.assign(env, { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_PROTOCOL_FROM_USER: '0', LC_ALL: 'C',
    GIT_AUTHOR_NAME: 'Patch proof', GIT_AUTHOR_EMAIL: 'patch-proof@example.invalid', GIT_COMMITTER_NAME: 'Patch proof', GIT_COMMITTER_EMAIL: 'patch-proof@example.invalid' });
  const git = async (args: string[], input?: Buffer, maximum = 2 * 1024 ** 2) => {
    check(); const pending = execute('git', ['--no-pager', '--no-lazy-fetch', '--no-replace-objects', '-c', `core.hooksPath=${os.devNull}`, '-c', 'core.fsmonitor=false',
      '-c', 'core.autocrlf=false', '-c', 'credential.helper=', '-c', 'protocol.allow=never', ...args], { cwd: recovery, env: cleanSpawnEnv(env), timeout: 10000, maxBuffer: maximum, encoding: 'buffer', windowsHide: true });
    pending.child.stdin?.on('error', () => {}); // telemetry-exempt: command and complete response are verified below.
    pending.child.stdin?.end(input); const result = await pending; check(); return result.stdout;
  };
  const disk = async () => {
    let bytes = 0, count = 0;
    const walk = async (directory: string): Promise<void> => {
      for (const name of await fs.readdir(directory)) {
        check(); const file = path.join(directory, name), stat = await fs.lstat(file);
        if (++count > DELETE_PATCH_SOURCE_LIMITS.files * 6 + DELETE_PATCH_SOURCE_LIMITS.directories * 4 + 1024 || stat.isSymbolicLink()) refuse('patch_replay_disk_exceeded');
        if (stat.isDirectory()) await walk(file); else if (stat.isFile() && stat.nlink === 1) bytes += stat.size; else refuse('patch_replay_file_unsupported');
        if (bytes > DELETE_PATCH_SOURCE_LIMITS.replayDiskBytes) refuse('patch_replay_disk_exceeded');
      }
    }; await walk(temporary); check();
  };
  const index = async (files: Array<{ path: string; mode: string; data: Buffer }>) => {
    await git(['read-tree', '--empty']);
    for (const file of files) {
      const oid = text(await git(['hash-object', '-w', '--stdin', '--no-filters'], file.data)).trim();
      if (!/^[a-f0-9]{40}$/.test(oid) || oid !== createHash('sha1').update(`blob ${file.data.length}\0`).update(file.data).digest('hex')) refuse('patch_plain_round_trip_mismatch');
      await git(['update-index', '--add', '--cacheinfo', `${file.mode},${oid},${file.path}`]);
    }
    return text(await git(['write-tree'])).trim();
  };
  try {
    await fs.mkdir(recovery, { mode: 0o700 }); check(); await git(['init', '--template=', '--initial-branch=ordinary']);
    const base = baseFiles.map(file => ({ path: file.path, mode: file.mode, data: file.data! }));
    const baseTree = await index(base), workingTree = await index(original.files.map(file => ({ path: file.path, mode: file.mode, data: Buffer.from(file.content, 'base64') })));
    const diff = await git(['diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', baseTree, workingTree, '--'], undefined, DELETE_PATCH_SOURCE_LIMITS.plainPatchBytes);
    if (!diff.length) refuse('patch_no_net_working_patch');
    const plainPatch = Buffer.concat([Buffer.from(`# Clubhouse patch: apply to ${reviewedBase}\n# Scope: working-file contents are preserved; commit history and staging are not preserved\n`), diff]);
    if (plainPatch.length > DELETE_PATCH_SOURCE_LIMITS.plainPatchBytes) refuse('patch_outputs_bytes_exceeded');
    const plainFile = path.join(temporary, 'working.patch'); await fs.writeFile(plainFile, plainPatch, { flag: 'wx', mode: 0o600 }); check();
    const commit = text(await git(['commit-tree', '-m', 'Independent plain base', baseTree])).trim(); if (!/^[a-f0-9]{40}$/.test(commit)) refuse('patch_plain_round_trip_mismatch');
    await git(['update-ref', 'HEAD', commit]); await git(['read-tree', baseTree]);
    for (const file of base) { const target = path.join(recovery, file.path); await fs.mkdir(path.dirname(target), { recursive: true }); check(); await fs.writeFile(target, file.data, { flag: 'wx', mode: file.mode === '100755' ? 0o755 : 0o644 }); check(); }
    await disk(); await git(['apply', '--check', '--binary', '--whitespace=nowarn', plainFile]); await git(['apply', '--binary', '--whitespace=nowarn', plainFile]); await disk();
    const restored = await sourceSnapshot(await fs.realpath(recovery), current), summary = (files: DeletePatchFile[]) => files.map(file => [file.path, file.mode, file.sha256]);
    if (JSON.stringify(summary(restored.files)) !== JSON.stringify(summary(original.files))) refuse('patch_plain_round_trip_mismatch');
    await ignored.recheck(); assertSource();
    return { head: original.head, version: original.version, plainPatch: { bytes: plainPatch, base: reviewedBase, scope: 'base-to-working' as const, sha256: hash(plainPatch) }, assertCurrentSync: assertSource };
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
}
