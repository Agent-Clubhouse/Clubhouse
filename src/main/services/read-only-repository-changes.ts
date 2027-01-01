/** Passive git-object/worktree comparisons. Never calls checkpoint creation, index update or recovery. */
import { execFile } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { cleanInheritedEnv, cleanSpawnEnv } from '../util/shell';
import { readOnlyTextDiff } from '../../shared/read-only-diff';
import type { RemoteChangedFile, RemoteChangesQuery, RemoteAgentChanges } from '../../shared/remote-agent-changes';
import { REMOTE_CHANGES_PAGE_SIZE, remoteChangesDiffstat } from '../../shared/remote-agent-changes';
import { readOnlyWorktreeFile } from './read-only-worktree-file';
import { redactSecretValues } from '../telemetry/diag-redaction';
import { redactChangeText } from './read-only-display-text';
import { replaceAsciiControl } from '../../shared/ascii-control';
import {
  MAX_SESSION_CONFIG_BYTES,
  canonicalJsonText,
  isEmptySessionConfigSkeleton,
  isSessionConfigPath,
  sanitizeSessionConfig,
} from './clubhouse-session-config';

const MAX_PATHS = 2000;
const MAX_CONTENT = 1024 * 1024;
const MAX_TOTAL_CONTENT = 32 * 1024 * 1024;
const MAX_GIT_OUTPUT = 2 * 1024 * 1024;
const MAX_EXACT_RENAME_CHECKS = 32;
type TreeEntry = { oid: string; size: number; mode: string };
type ExactRenameFile = { path: string; bytes: Buffer; observedBytes: Buffer; mode: string };
export interface ReadOnlyComparison { root: string; from: string; to?: string; identity: string; prefix?: string }

const withinRoot = (root: string, target: string) =>
  target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

const validateScopePrefix = (prefix: string): string => {
  if (!prefix || prefix.includes('\0') || prefix.includes('\\') || prefix.startsWith('/') || prefix.endsWith('/')
    || prefix.split('/').some((s) => !s || s === '.' || s === '..' || s.toLowerCase() === '.git')) {
    throw new Error('Invalid repository prefix.');
  }
  return prefix;
};

const inPrefix = (filePath: string, prefix?: string): boolean => !prefix || filePath.startsWith(`${prefix}/`);

export class ReadOnlyGitError extends Error {
  constructor(readonly code: number | string | null, readonly stderr: string) { super('Repository evidence could not be read.'); }
}
export function readOnlyGit(cwd: string, args: string[], maxBuffer = MAX_GIT_OUTPUT, input?: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const env = cleanInheritedEnv({ ...process.env });
    // A desktop launched from a Git/agent shell must not inherit another repository,
    // index, object database, config injection or executable/helper override.
    for (const key of Object.keys(env)) if (/^(GIT_|DYLD_|LD_)/i.test(key) || /^(SSH_ASKPASS|SSH_AUTH_SOCK|ASKPASS)$/i.test(key)) delete env[key];
    Object.assign(env, { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_PROTOCOL_FROM_USER: '0', LC_ALL: 'C' });
    const child = execFile('git', ['--no-pager', '--no-lazy-fetch', `--work-tree=${path.resolve(cwd)}`, '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${os.devNull}`, '-c', 'credential.helper=', '-c', 'protocol.allow=never', ...args], {
      cwd, env: cleanSpawnEnv(env),
      timeout: 10_000, maxBuffer, encoding: 'buffer', windowsHide: true,
    }, (error, stdout, stderr) => error ? reject(new ReadOnlyGitError(error.code ?? null, stderr.toString())) : resolve(stdout));
    child.stdin?.on('error', () => reject(new ReadOnlyGitError('STDIN', 'Repository input was not accepted.')));
    child.stdin?.end(input);
  });
}
export async function readOnlyRepositoryRoot(cwd: string): Promise<string | null> {
  // Discover the enclosing .git marker from the selected folder, independently
  // of Git environment/config core.worktree overrides. Linked worktrees use a file.
  let current = await fs.realpath(cwd);
  const device = (await fs.stat(current)).dev;
  for (let depth = 0; depth < 128; depth++) {
    let marker: Awaited<ReturnType<typeof fs.lstat>> | null = null;
    try { marker = await fs.lstat(path.join(current, '.git')); }
    catch (error) { if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; }
    if (marker) {
      if (marker.isSymbolicLink() || !marker.isDirectory() && (!marker.isFile() || marker.size > 16 * 1024)) throw new Error('Repository marker is unsafe.');
      const actual = (await readOnlyGit(current, ['rev-parse', '--show-toplevel'])).toString().trim();
      if (await fs.realpath(actual) !== current) throw new Error('Repository context changed.');
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current || (await fs.stat(parent)).dev !== device) return null;
    current = parent;
  }
  throw new Error('Repository discovery exceeds its bound.');
}
export async function readOnlyRepositoryScope(cwd: string, projectPath?: string): Promise<{ root: string; prefix: string } | null> {
  const root = await readOnlyRepositoryRoot(cwd);
  if (!root) return null;
  const cwdReal = await fs.realpath(cwd);
  if (!withinRoot(root, cwdReal)) throw new Error('Repository scope mismatch.');
  const cwdPrefix = cwdReal === root ? '' : path.relative(root, cwdReal).split(path.sep).join('/').replace(/\/+$/, '');
  if (cwdPrefix) validateScopePrefix(cwdPrefix);
  if (!projectPath) return { root, prefix: cwdPrefix };

  const projectReal = await fs.realpath(projectPath);
  if (projectReal === cwdReal) return { root, prefix: cwdPrefix };
  const projectRoot = await readOnlyRepositoryRoot(projectPath);
  if (!projectRoot) {
    if (withinRoot(projectReal, root)) return { root, prefix: cwdPrefix };
    throw new Error('Repository scope mismatch.');
  }
  if (!withinRoot(projectRoot, projectReal)) throw new Error('Repository scope mismatch.');
  const projectPrefix = projectReal === projectRoot ? '' : path.relative(projectRoot, projectReal).split(path.sep).join('/').replace(/\/+$/, '');
  if (projectPrefix) validateScopePrefix(projectPrefix);
  if (!projectPrefix) return { root, prefix: '' };
  if (!cwdPrefix) return { root, prefix: projectPrefix };
  if (cwdPrefix === projectPrefix || cwdPrefix.startsWith(`${projectPrefix}/`)) return { root, prefix: cwdPrefix };
  throw new Error('Repository scope mismatch.');
}

async function tree(root: string, ref: string, prefix?: string): Promise<Map<string, TreeEntry>> {
  if (!/^[a-f0-9]{40,64}$/.test(ref)) throw new Error('Invalid immutable tree.');
  const raw = await readOnlyGit(root, ['ls-tree', '-rz', '-l', ref, ...(prefix ? ['--', prefix] : [])]);
  const entries = new Map<string, TreeEntry>();
  for (const item of raw.toString().split('\0').filter(Boolean)) {
    const match = /^(\d+) (blob|commit) ([a-f0-9]{40,64})\s+(\d+|-)\t([\s\S]+)$/.exec(item);
    if (!match) throw new Error('Malformed tree evidence.');
    if (!inPrefix(match[5], prefix)) continue;
    entries.set(match[5], { mode: match[1], oid: match[3], size: match[4] === '-' ? 0 : Number(match[4]) });
  }
  return entries;
}
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const keyFor = (comparison: ReadOnlyComparison, file: string) =>
  hash(Buffer.from(`${comparison.identity}\0${comparison.root}\0${comparison.from}\0${comparison.to ?? 'worktree'}${comparison.prefix ? `\0${comparison.prefix}` : ''}\0${file}`));
// Two opaque endpoint tags keep the existing 64-hex query shape while binding
// both names. Every lookup requires a unique destination AND source; these are
// selection witnesses, never an authorization substitute.
const renameKeyFor = (comparison: ReadOnlyComparison, destination: string, source: string) => keyFor(comparison, destination).slice(0, 32) + keyFor(comparison, source).slice(0, 32);
const privatePath = (p: string) => p.split('/').some((part) => /^(?:\.git|\.clubhouse|\.claude|\.codex|\.aws|\.ssh|\.azure|\.kube|\.netrc|\.npmrc|\.pypirc|\.env(?:\..*)?|credentials(?:\..*)?|id_(?:rsa|ed25519)|.*\.(?:pem|key|p12|pfx))$/i.test(part));
const displayPath = (p: string) => redactSecretValues(p).replace(/\p{Cc}/gu, ' ').slice(0, 2048);

/** Exact regular-file object identity only. Duplicate prior content is ambiguous,
 * including copies at withheld paths: never use those to infer a rename. */
function exactRenameSource(before: Map<string, TreeEntry>, file: ExactRenameFile): string | undefined {
  const matches: string[] = [];
  const oids = new Map<number, string>();
  for (const [name, entry] of before) {
    if (!['100644', '100755'].includes(entry.mode) || entry.mode !== file.mode || entry.size !== file.bytes.length) continue;
    let oid = oids.get(entry.oid.length);
    if (!oid) {
      oid = createHash(entry.oid.length === 64 ? 'sha256' : 'sha1').update(`blob ${file.bytes.length}\0`).update(file.bytes).digest('hex');
      oids.set(entry.oid.length, oid);
    }
    if (entry.oid === oid) matches.push(name);
  }
  return matches.length === 1 && !privatePath(matches[0]) ? matches[0] : undefined;
}

async function blobs(root: string, entries: Map<string, TreeEntry>, budget: { bytes: number }): Promise<Map<string, Buffer>> {
  const selected = [...new Map([...entries.values()].filter((v) => v.mode !== '160000' && v.mode !== '120000' && v.size <= MAX_CONTENT).map((e) => [e.oid, e])).values()]
    .filter((entry) => { if (entry.size > budget.bytes) return false; budget.bytes -= entry.size; return true; });
  if (!selected.length) return new Map();
  const result = await readOnlyGit(root, ['cat-file', '--batch'], MAX_TOTAL_CONTENT + MAX_GIT_OUTPUT, selected.map((e) => e.oid).join('\n') + '\n');
  const out = new Map<string, Buffer>();
  let offset = 0;
  for (const entry of selected) {
    const end = result.indexOf(10, offset);
    if (end < 0 || result.subarray(offset, end).toString() !== `${entry.oid} blob ${entry.size}`) throw new Error('Blob evidence changed.');
    offset = end + 1;
    if (result.length < offset + entry.size + 1 || result[offset + entry.size] !== 10) throw new Error('Incomplete blob evidence.');
    out.set(entry.oid, result.subarray(offset, offset + entry.size));
    offset += entry.size + 1;
  }
  return out;
}

export async function readOnlyRepositoryChanges(comparison: ReadOnlyComparison, query: RemoteChangesQuery, authorized: () => boolean = () => true): Promise<Pick<RemoteAgentChanges, 'files' | 'totalFiles' | 'diffstat' | 'offset' | 'nextOffset' | 'uncompared' | 'patch'>> {
  const check = () => { if (!authorized()) throw new Error('read_revoked'); };
  const checked = async <T>(work: Promise<T>): Promise<T> => { const value = await work; check(); return value; };
  check();
  const prefix = comparison.prefix ? validateScopePrefix(comparison.prefix) : undefined;
  const anchor = await checked(fs.realpath(comparison.root));
  const before = await checked(tree(anchor, comparison.from, prefix));
  const after = comparison.to ? await checked(tree(anchor, comparison.to, prefix)) : null;
  let fileMode = true;
  if (!after) {
    try { fileMode = (await checked(readOnlyGit(anchor, ['config', '--bool', 'core.fileMode']))).toString().trim() !== 'false'; }
    catch (error) { if (!(error instanceof ReadOnlyGitError) || error.code !== 1) throw error; }
  }
  const worktree = after ? [] : (await checked(readOnlyGit(anchor, ['ls-files', '--cached', '--others', '--exclude-standard', '-z', ...(prefix ? ['--', prefix] : [])]))).toString().split('\0').filter((p) => p && inPrefix(p, prefix));
  const renames = new Map<string, string>();
  const restrictedRenames = new Set<string>();
  if (after && query.scope !== 'branch') {
    const parts = (await checked(readOnlyGit(anchor, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--name-status', '-z', '-M', comparison.from, comparison.to!, '--', ...(prefix ? [prefix] : [])]))).toString().split('\0');
    for (let i = 0; i < parts.length && parts[i];) {
      const code = parts[i++];
      if (/^[RC]\d+$/.test(code)) {
        const old = parts[i++], next = parts[i++];
        if (!inPrefix(old, prefix) || !inPrefix(next, prefix)) continue;
        if (privatePath(old) || privatePath(next)) { restrictedRenames.add(old); restrictedRenames.add(next); }
        else if (code.startsWith('R') && before.has(old) && after.has(next)) renames.set(next, old);
      }
      else i++;
    }
  }
  const renamedFrom = new Set(renames.values());
  const all = [...new Set([...before.keys(), ...(after?.keys() ?? worktree)])].filter((p) => inPrefix(p, prefix) && !renamedFrom.has(p)).sort();
  const eligible = all.filter((p) => !privatePath(p) && !restrictedRenames.has(p));
  const renameDestinations = !after && query.fileKey ? eligible.filter((file) => !before.has(file) && keyFor(comparison, file).slice(0, 32) === query.fileKey!.slice(0, 32)) : [];
  const renameSources = !after && query.fileKey ? eligible.filter((file) => before.has(file) && keyFor(comparison, file).slice(0, 32) === query.fileKey!.slice(32)) : [];
  const selectedRename = renameDestinations.length === 1 && renameSources.length === 1 ? { destination: renameDestinations[0], source: renameSources[0] } : undefined;
  const ordinarySelection = query.fileKey ? eligible.filter((file) => keyFor(comparison, file) === query.fileKey) : [];
  if (ordinarySelection.length && selectedRename) throw new Error('Ambiguous file evidence.');
  const paths = query.fileKey ? selectedRename ? [selectedRename.destination] : ordinarySelection : eligible.slice(0, MAX_PATHS);
  if (query.fileKey && paths.length > 1) throw new Error('Ambiguous file evidence.');
  const attributes = new Map<string, Record<string, string>>();
  let autoCrlf = false;
  if (!after && paths.length) {
    try {
      const value = (await checked(readOnlyGit(anchor, ['config', '--bool-or-str', '--get', 'core.autocrlf']))).toString().trim().toLowerCase();
      if (!['true', 'false', 'input'].includes(value)) throw new Error('Invalid Git line-ending setting.');
      autoCrlf = value !== 'false';
    }
    catch (error) { if (!(error instanceof ReadOnlyGitError) || error.code !== 1) throw error; }
    const attributePaths = selectedRename ? [...paths, selectedRename.source] : paths;
    const values = (await checked(readOnlyGit(anchor, ['check-attr', '-z', '--stdin', 'text', 'eol', 'filter'], MAX_GIT_OUTPUT, attributePaths.join('\0') + '\0'))).toString().split('\0');
    for (let i = 0; i + 2 < values.length; i += 3) attributes.set(values[i], { ...attributes.get(values[i]), [values[i + 1]]: values[i + 2] });
  }
  const wanted = (entries: Map<string, TreeEntry>) => new Map(paths.filter((p) => !privatePath(p)).map((p) => [p, entries.get(p)]).filter((pair): pair is [string, TreeEntry] => !!pair[1]));
  const budget = { bytes: MAX_TOTAL_CONTENT };
  const beforeWanted = wanted(before);
  for (const p of paths) { const old = renames.get(p); if (old) beforeWanted.set(old, before.get(old)!); }
  const beforeBlobs = await checked(blobs(anchor, beforeWanted, budget));
  const afterBlobs = after ? await checked(blobs(anchor, wanted(after), budget)) : new Map<string, Buffer>();
  const files: RemoteChangedFile[] = [];
  const additions = new Map<string, ExactRenameFile>();
  const deletions = new Set<string>();
  let unprovenAddition = false;
  const diffBudget = { remaining: 4_000_000 };
  let patch: RemoteAgentChanges['patch'];
  const revalidateRename = async (source: string, destination: ExactRenameFile): Promise<boolean> => {
    // A zero-byte no-follow read checks absence without reading recreated content.
    if ((await checked(readOnlyWorktreeFile(anchor, source, 0))).state !== 'missing' || budget.bytes < destination.observedBytes.length) return false;
    const current = await checked(readOnlyWorktreeFile(anchor, destination.path, Math.min(MAX_CONTENT, budget.bytes)));
    if (current.state !== 'ok') return false;
    budget.bytes -= current.bytes.length;
    if (current.mode !== destination.mode || !current.bytes.equals(destination.observedBytes)) return false;
    return (await checked(readOnlyWorktreeFile(anchor, source, 0))).state === 'missing';
  };
  for (const p of paths) {
    check();
    const oldPath = renames.get(p);
    const left = before.get(oldPath ?? p), right = after?.get(p);
    if (!oldPath && after && left?.oid === right?.oid && left?.mode === right?.mode) continue;
    const fileKey = keyFor(comparison, p);
    const current = after ? null : privatePath(p) ? { state: 'unsafe' as const } : budget.bytes > 0 ? await checked(readOnlyWorktreeFile(anchor, p, Math.min(MAX_CONTENT, budget.bytes))) : { state: 'budget' as const };
    if (current?.state === 'ok') budget.bytes -= current.bytes.length;
    const oldBytesRaw = left ? beforeBlobs.get(left.oid) : Buffer.alloc(0);
    let newBytesRaw = after ? right ? afterBlobs.get(right.oid) : Buffer.alloc(0) : current?.state === 'ok' ? current.bytes : current?.state === 'missing' ? Buffer.alloc(0) : undefined;
    const attrs = attributes.get(p);
    const filtered = !!attrs?.filter && !['unspecified', 'unset'].includes(attrs.filter);
    let evidence: RemoteChangedFile['evidence'] = 'text';
    if (privatePath(p) || left?.mode === '120000' || right?.mode === '120000' || current?.state === 'unsafe') evidence = 'unsafe';
    else if (left?.mode === '160000' || right?.mode === '160000') evidence = 'submodule';
    else if ((left?.size ?? 0) > MAX_CONTENT || (right?.size ?? 0) > MAX_CONTENT || current?.state === 'too-large') evidence = 'too-large';
    else if (current && current.state !== 'ok' && current.state !== 'missing') evidence = current.state;
    else if (!oldBytesRaw || !newBytesRaw) evidence = 'budget';
    else if (oldBytesRaw.includes(0) || newBytesRaw.includes(0)) evidence = 'binary';
    else {
      try { new TextDecoder('utf-8', { fatal: true }).decode(oldBytesRaw); new TextDecoder('utf-8', { fatal: true }).decode(newBytesRaw); }
      catch { /* telemetry-exempt: bytes that are not valid UTF-8 are classified as binary evidence */ evidence = 'binary'; }
    }
    if (filtered) evidence = 'filtered';
    if (evidence === 'text' && !after && newBytesRaw && attrs?.text !== 'unset'
      && (autoCrlf || attrs?.text === 'set' || attrs?.text === 'auto' || ['lf', 'crlf'].includes(attrs?.eol ?? ''))) newBytesRaw = Buffer.from(newBytesRaw.toString('utf8').replace(/\r\n/g, '\n'));
    let oldBytes = oldBytesRaw;
    let newBytes = newBytesRaw;
    let leftPresent = !!left;
    let rightPresent = after ? !!right : current?.state === 'ok';
    const oldTarget = oldPath ?? p;
    const oldIsSessionConfig = isSessionConfigPath(oldTarget);
    const newIsSessionConfig = isSessionConfigPath(p);
    if (oldIsSessionConfig || newIsSessionConfig) {
      if ((oldIsSessionConfig && leftPresent && ((left?.size ?? 0) > MAX_SESSION_CONFIG_BYTES || evidence !== 'text'))
        || (newIsSessionConfig && rightPresent && (((after ? right?.size : current?.state === 'ok' ? current.bytes.length : 0) ?? 0) > MAX_SESSION_CONFIG_BYTES || evidence !== 'text'))) {
        evidence = 'unsafe';
      } else if (evidence === 'text' && oldBytes && newBytes) {
        if (leftPresent && oldIsSessionConfig) {
          const cleanOld = sanitizeSessionConfig(oldTarget, oldBytes.toString('utf8'));
          if (cleanOld.kind === 'refuse') evidence = 'unsafe';
          else if (cleanOld.kind === 'omit') { leftPresent = false; oldBytes = Buffer.alloc(0); }
          else if (cleanOld.kind === 'replace') oldBytes = Buffer.from(cleanOld.content, 'utf8');
        }
        if (evidence === 'text' && rightPresent && newIsSessionConfig) {
          const cleanNew = sanitizeSessionConfig(p, newBytes.toString('utf8'));
          if (cleanNew.kind === 'refuse') evidence = 'unsafe';
          else if (cleanNew.kind === 'omit') {
            if (!oldPath && leftPresent && isEmptySessionConfigSkeleton(oldTarget, oldBytes.toString('utf8'))) {
              newBytes = oldBytes;
            } else {
              rightPresent = false;
              newBytes = Buffer.alloc(0);
            }
          } else if (cleanNew.kind === 'replace') {
            const oldCanon = !oldPath && leftPresent ? canonicalJsonText(oldBytes.toString('utf8')) : null;
            const newCanon = canonicalJsonText(cleanNew.content);
            if (!oldPath && leftPresent && oldCanon !== null && oldCanon === newCanon) {
              newBytes = oldBytes;
            } else {
              newBytes = Buffer.from(cleanNew.content, 'utf8');
            }
          }
        }
        if (evidence === 'text' && !leftPresent && !rightPresent) continue;
      }
    }
    const nextMode = after ? right?.mode : current?.state === 'ok' ? current.mode : undefined;
    const modeChanged = leftPresent && rightPresent && !!left && !!nextMode && (after || fileMode) && left.mode !== nextMode;
    const presenceChanged = leftPresent !== rightPresent;
    if (!oldPath && !filtered && oldBytes && newBytes && oldBytes.equals(newBytes) && !modeChanged && !presenceChanged) continue;
    const diff = evidence === 'text' && oldBytes && newBytes ? readOnlyTextDiff(oldBytes.toString('utf8'), newBytes.toString('utf8'), p, 2_000_000, 128 * 1024, diffBudget) : null;
    if (evidence === 'text' && !diff) evidence = 'too-large';
    const label = replaceAsciiControl(redactSecretValues(p));
    files.push({ path: label.length > 2048 ? label.slice(0, 2020) + '… [path truncated]' : label, ...(oldPath && { oldPath: replaceAsciiControl(redactSecretValues(oldPath)).slice(0, 2048) }), fileKey, status: filtered || !oldBytes || !newBytes ? 'unknown' : oldPath ? 'renamed' : !leftPresent ? 'added' : !rightPresent ? 'deleted' : 'modified', additions: diff?.additions ?? 0, deletions: diff?.deletions ?? 0, binary: evidence === 'binary', countsKnown: !!diff, evidence });
    if (!after && evidence === 'text' && diff) {
      if (!leftPresent && rightPresent && current?.state === 'ok' && newBytes) additions.set(p, { path: p, bytes: newBytes, observedBytes: current.bytes, mode: current.mode });
      if (leftPresent && !rightPresent) deletions.add(p);
    }
    if (!after && !leftPresent && !additions.has(p)) unprovenAddition = true;
    if (query.fileKey) {
      if (p === selectedRename?.destination) {
        const destination = additions.get(p);
        const source = destination && exactRenameSource(before, destination);
        const sourceFilter = attributes.get(selectedRename.source)?.filter;
        patch = sourceFilter && !['unspecified', 'unset'].includes(sourceFilter) ? { fileKey: query.fileKey, state: 'filtered' }
          : source && source === selectedRename.source && await revalidateRename(source, destination!)
          ? { fileKey: query.fileKey, state: 'text', text: `rename from ${displayPath(source)}\nrename to ${displayPath(p)}\n` }
          : { fileKey: query.fileKey, state: 'stale' };
        continue;
      }
      const beforeText = oldBytes?.toString('utf8') ?? '', afterText = newBytes?.toString('utf8') ?? '';
      const safeBefore = redactChangeText(beforeText), safeAfter = redactChangeText(afterText);
      if (safeBefore === null || safeAfter === null) { patch = { fileKey, state: 'unsafe', redacted: true }; continue; }
      const redacted = safeBefore !== beforeText || safeAfter !== afterText;
      // Redact WHOLE files first: a hunk may begin in the middle of a private key or credential.
      const safeDiff = diff && redacted ? readOnlyTextDiff(safeBefore, safeAfter, p, 2_000_000, 128 * 1024, diffBudget) : diff;
      const text = safeDiff ? redactSecretValues((oldPath ? `rename from ${oldPath}\nrename to ${p}\n` : '') + (modeChanged ? `old mode ${left!.mode}\nnew mode ${nextMode}\n` : '') + safeDiff.patch) : undefined;
      patch = diff && !safeDiff || text && Buffer.byteLength(text) > 128 * 1024 ? { fileKey, state: 'too-large' }
        : redacted && text === '' && diff?.patch ? { fileKey, state: 'unsafe', redacted: true }
          : { fileKey, state: evidence, ...(text !== undefined && { text }), ...(redacted && { redacted: true }) };
    }
  }
  const pairedSources = new Set<string>();
  // No matching over a cut/private/unknown inventory. Only a unique prior source
  // and a unique observed addition qualify; edited/similar files are not guessed.
  if (!after && !query.fileKey && all.length === paths.length && !unprovenAddition) {
    const candidates = new Map<string, ExactRenameFile[]>();
    for (const destination of additions.values()) {
      const source = exactRenameSource(before, destination);
      if (source && deletions.has(source)) candidates.set(source, [...candidates.get(source) ?? [], destination]);
    }
    let attempts = 0;
    for (const [source, destinations] of candidates) {
      if (destinations.length !== 1 || attempts++ >= MAX_EXACT_RENAME_CHECKS) continue;
      const destination = destinations[0];
      if (!await revalidateRename(source, destination)) continue;
      const row = files.find((file) => file.fileKey === keyFor(comparison, destination.path))!;
      Object.assign(row, { oldPath: displayPath(source), status: 'renamed', additions: 0, deletions: 0, countsKnown: true, fileKey: renameKeyFor(comparison, destination.path, source) });
      pairedSources.add(keyFor(comparison, source));
    }
  }
  const presented = files.filter((file) => !pairedSources.has(file.fileKey));
  const offset = query.offset ?? 0;
  check();
  if (query.fileKey && !patch) patch = { fileKey: query.fileKey, state: paths.length && !selectedRename ? 'unchanged' : 'stale' };
  return { files: query.fileKey ? [] : presented.slice(offset, offset + REMOTE_CHANGES_PAGE_SIZE), totalFiles: presented.length, offset,
    ...(!query.fileKey && { diffstat: remoteChangesDiffstat(presented) }),
    nextOffset: !query.fileKey && offset + REMOTE_CHANGES_PAGE_SIZE < presented.length ? offset + REMOTE_CHANGES_PAGE_SIZE : null,
    uncompared: query.fileKey ? 0 : Math.max(0, all.length - paths.length), ...(patch && { patch }) };
}
