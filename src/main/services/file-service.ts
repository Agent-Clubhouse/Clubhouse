import * as fs from 'fs/promises';
import type { BigIntStats } from 'fs';
import * as fsSync from 'fs';
import * as path from 'path';
import { shell } from 'electron';
import type { FileAccessOptions, FileNode, FileTreeOptions } from '../../shared/types';

const IGNORED = new Set([
  'node_modules', '.git', '.DS_Store', '.webpack', 'dist', '.next', '__pycache__',
]);

export interface ReadTreeOptions extends FileTreeOptions {
  /** Maximum total file/directory nodes to return. Limits traversal on large repos. */
  maxFiles?: number;
  /** AbortSignal to cancel an in-progress tree read. */
  signal?: AbortSignal;
  /** Filled in when the read finishes: node count and whether maxFiles cut it short. */
  stats?: { nodeCount: number; hitCap: boolean };
}

interface ReadTreeState {
  count: number;
  maxFiles: number;
  signal?: AbortSignal;
  withinRoot?: RootBoundary;
}

interface RootBoundary { root: string; sourceRoot: string }
interface PinnedPath { path: string; stat: BigIntStats }
interface ResolvedPath { path: string; target?: BigIntStats; pins: PinnedPath[] }
type ScopedPath = RootBoundary & ResolvedPath;
const MAX_SYMLINK_HOPS = 40;
// Only scoped I/O needs flags; importing the service must not eagerly access them.
function fsFlags(): typeof fsSync.constants { return fsSync.constants; }
const pathChanged = () => Object.assign(new Error('The selected worktree path changed during file access'), { code: 'EACCES' });
const sameIdentity = (before: BigIntStats, after: BigIntStats) => before.dev === after.dev && before.ino === after.ino
  && before.isSymbolicLink() === after.isSymbolicLink() && before.isDirectory() === after.isDirectory() && before.isFile() === after.isFile();

function pathSegments(value: string): string[] {
  // Junction targets can use Windows' extended path spelling; retain segment order and parent steps.
  const ordinary = process.platform === 'win32' ? value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '') : value;
  return ordinary.split(process.platform === 'win32' ? /[\\/]+/ : /\/+/).filter(segment => segment !== '' && segment !== '.');
}

/** Strip a known root spelling without normalizing away parent steps in a link's target. */
function beneathRoot(root: string, candidate: string): string[] | null {
  const base = pathSegments(root), parts = pathSegments(candidate);
  const equal = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  return parts.length >= base.length && base.every((part, index) => equal(part, parts[index])) ? parts.slice(base.length) : null;
}

function assertContained(root: string, candidate: string): void {
  const relative = path.relative(root, candidate);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw Object.assign(new Error('Access denied: path escapes the selected worktree root'), { code: 'EACCES' });
  }
}

/** Expand every link separately: a chain cannot escape and then return between containment checks. */
async function resolveInsideRoot(candidate: string, boundary: RootBoundary, allowNewFile = false): Promise<ResolvedPath> {
  const { root, sourceRoot } = boundary;
  assertContained(root, candidate);
  const rootStat = await fs.lstat(root, { bigint: true });
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw pathChanged();
  const pins = new Map<string, BigIntStats>([[root, rootStat]]);
  const pin = (file: string, stat: BigIntStats) => {
    const previous = pins.get(file);
    if (previous && !sameIdentity(previous, stat)) throw pathChanged();
    pins.set(file, stat);
  };
  const snapshot = (): PinnedPath[] => [...pins].map(([file, stat]) => ({ path: file, stat }));
  let current = root;
  let currentStat = rootStat;
  const relative = path.relative(root, candidate);
  const segments: string[] = relative ? pathSegments(relative) : [];
  let hops = 0;
  while (segments.length) {
    const segment = segments.shift()!;
    if (segment === '..') {
      current = path.dirname(current);
      assertContained(root, current);
      currentStat = await fs.lstat(current, { bigint: true });
      if (currentStat.isSymbolicLink() || !currentStat.isDirectory()) throw pathChanged();
      pin(current, currentStat);
      continue;
    }
    const entry = path.join(current, segment);
    let stat: BigIntStats;
    try {
      stat = await fs.lstat(entry, { bigint: true });
    } catch (error) {
      // telemetry-exempt: a missing final name is expected for exclusive creation; all other errors are rethrown.
      if (allowNewFile && segments.length === 0 && (error as NodeJS.ErrnoException).code === 'ENOENT') return { path: entry, pins: snapshot() };
      throw error;
    }
    pin(entry, stat);
    if (stat.isSymbolicLink()) {
      if (++hops > MAX_SYMLINK_HOPS) throw Object.assign(new Error('Too many symbolic links in the selected worktree root'), { code: 'ELOOP' });
      const target = await fs.readlink(entry);
      if (path.isAbsolute(target)) {
        // The original root spelling may include a host alias such as macOS /var -> /private/var.
        const tail = beneathRoot(root, target) ?? beneathRoot(sourceRoot, target);
        if (!tail) throw Object.assign(new Error('Access denied: path escapes the selected worktree root'), { code: 'EACCES' });
        assertContained(root, path.resolve(root, ...tail));
        current = root;
        currentStat = rootStat;
        segments.unshift(...tail);
      } else {
        assertContained(root, path.resolve(current, target));
        segments.unshift(...pathSegments(target));
      }
      continue;
    }
    if (segments.length && !stat.isDirectory()) throw Object.assign(new Error('A worktree path ancestor is not a directory'), { code: 'ENOTDIR' });
    current = entry;
    currentStat = stat;
  }
  return { path: current, target: currentStat, pins: snapshot() };
}

async function scopedPath(candidate: string, withinRoot: string, allowNewFile = false): Promise<ScopedPath> {
  const separator = process.platform === 'win32' ? /[\\/]+/ : /\/+/;
  if (!path.isAbsolute(withinRoot) || !path.isAbsolute(candidate)) {
    throw Object.assign(new Error('An absolute path and selected worktree root are required'), { code: 'EACCES' });
  }
  if ([candidate, withinRoot].some(value => value.split(separator).includes('..'))) {
    throw Object.assign(new Error('Access denied: parent traversal in the selected worktree root'), { code: 'EACCES' });
  }
  const givenRoot = path.resolve(withinRoot);
  const givenPath = path.resolve(candidate);
  assertContained(givenRoot, givenPath);
  const root = await fs.realpath(givenRoot);
  const boundary: RootBoundary = { root, sourceRoot: givenRoot };
  const resolved = await resolveInsideRoot(path.join(root, path.relative(givenRoot, givenPath)), boundary, allowNewFile);
  return { ...resolved, ...boundary };
}

async function verifyPinnedPaths(scoped: ScopedPath): Promise<void> {
  if (await fs.realpath(scoped.sourceRoot) !== scoped.root) throw pathChanged();
  for (const pinned of scoped.pins) {
    if (!sameIdentity(pinned.stat, await fs.lstat(pinned.path, { bigint: true }))) throw pathChanged();
  }
}

async function verifyHandle(scoped: ScopedPath, handle: fs.FileHandle): Promise<BigIntStats> {
  const opened = await handle.stat({ bigint: true });
  if (!opened.isFile() || (scoped.target && !sameIdentity(scoped.target, opened))) throw pathChanged();
  await verifyPinnedPaths(scoped);
  const named = await fs.lstat(scoped.path, { bigint: true });
  if (!sameIdentity(opened, named)) throw pathChanged();
  return opened;
}

/** Remove an aborted exclusive creation only while its name matches the inode kept alive by its handle. */
async function removeAbortedCreation(file: string, created: BigIntStats): Promise<void> {
  try {
    const named = await fs.lstat(file, { bigint: true });
    if (sameIdentity(created, named) && named.isFile()) await fs.unlink(file);
  } catch (error) {
    // telemetry-exempt: an already absent owned name needs no cleanup; all other errors are rethrown.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function readTreeInternal(
  dirPath: string,
  includeHidden: boolean,
  depth: number,
  state: ReadTreeState,
): Promise<FileNode[]> {
  if (depth <= 0 || state.count >= state.maxFiles) return [];
  if (state.signal?.aborted) return [];

  try {
    if (state.withinRoot) dirPath = (await resolveInsideRoot(dirPath, state.withinRoot)).path;
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    const filtered = entries
      .filter((e) => !IGNORED.has(e.name) && (includeHidden || !e.name.startsWith('.')))
      .sort((a, b) => {
        if (a.isDirectory() && !b.isDirectory()) return -1;
        if (!a.isDirectory() && b.isDirectory()) return 1;
        return a.name.localeCompare(b.name);
      });

    const results: FileNode[] = [];
    for (const e of filtered) {
      if (state.count >= state.maxFiles) break;
      if (state.signal?.aborted) break;

      state.count++;
      const fullPath = path.join(dirPath, e.name);
      if (state.withinRoot) await resolveInsideRoot(fullPath, state.withinRoot);
      const node: FileNode = {
        name: e.name,
        path: fullPath,
        isDirectory: e.isDirectory(),
      };
      if (e.isDirectory()) {
        node.children = await readTreeInternal(fullPath, includeHidden, depth - 1, state);
      }
      results.push(node);
    }
    return results;
  } catch (error) {
    // Scoped reads fail closed, including a boundary failure below the requested directory.
    if (state.withinRoot) throw error;
    // telemetry-exempt: legacy unscoped tree callers retain their empty-tree fallback on inaccessible folders.
    return [];
  }
}

const DEFAULT_MAX_FILES = 10_000;

export async function readTree(dirPath: string, options?: ReadTreeOptions): Promise<FileNode[]> {
  const depth = options?.depth ?? 10;
  const includeHidden = options?.includeHidden ?? false;
  const maxFiles = options?.maxFiles ?? DEFAULT_MAX_FILES;
  const scoped = options?.withinRoot !== undefined ? await scopedPath(dirPath, options.withinRoot) : undefined;
  const state: ReadTreeState = { count: 0, maxFiles, signal: options?.signal, withinRoot: scoped };
  const tree = await readTreeInternal(scoped?.path ?? dirPath, includeHidden, depth, state);
  if (options?.stats) {
    options.stats.nodeCount = state.count;
    options.stats.hitCap = state.count >= maxFiles;
  }
  return tree;
}

export async function readFile(filePath: string, options?: FileAccessOptions): Promise<string> {
  if (options?.withinRoot === undefined) return fs.readFile(filePath, 'utf-8');
  const scoped = await scopedPath(filePath, options.withinRoot);
  if (!scoped.target?.isFile()) throw pathChanged();
  // Node fs lacks openat2(RESOLVE_NO_SYMLINKS): races between consecutive user-space syscalls
  // remain outside its boundary. No-follow handles plus identity rechecks close leaf-link and stale-path I/O here.
  const flags = fsFlags();
  const handle = await fs.open(scoped.path, flags.O_RDONLY | (flags.O_NOFOLLOW ?? 0));
  try {
    await verifyHandle(scoped, handle);
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

export async function writeFile(filePath: string, content: string, options?: FileAccessOptions): Promise<void> {
  if (options?.withinRoot === undefined) { await fs.writeFile(filePath, content, 'utf-8'); return; }
  const scoped = await scopedPath(filePath, options.withinRoot, true);
  if (scoped.target && !scoped.target.isFile()) throw pathChanged();
  const creating = scoped.target === undefined;
  const constants = fsFlags();
  const flags = constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0) | (creating ? constants.O_CREAT | constants.O_EXCL : 0);
  const handle = await fs.open(scoped.path, flags);
  let created: BigIntStats | undefined;
  let verified = false;
  try {
    if (creating) created = await handle.stat({ bigint: true });
    await verifyHandle(scoped, handle);
    verified = true;
    if (!creating) await handle.truncate(0);
    await handle.writeFile(content, 'utf8');
  } finally {
    try { if (creating && !verified && created) await removeAbortedCreation(scoped.path, created); }
    finally { await handle.close(); }
  }
}

export async function mkdir(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true });
}

export async function deleteFile(filePath: string): Promise<void> {
  await fs.rm(filePath, { recursive: true, force: true });
}

/**
 * Moves a file or folder to the system Trash (the Recycle Bin on Windows).
 * Rejects where the platform has no Trash for that path, for example a network
 * volume or a Linux session with no trash service; nothing is removed then.
 */
export async function trash(filePath: string): Promise<void> {
  await shell.trashItem(filePath);
}

export async function rename(oldPath: string, newPath: string): Promise<void> {
  await fs.rename(oldPath, newPath);
}

export async function copy(src: string, dest: string): Promise<void> {
  await fs.cp(src, dest, { recursive: true });
}

export interface FileStatResult {
  size: number;
  isDirectory: boolean;
  isFile: boolean;
  modifiedAt: number;
}

export async function stat(filePath: string, options?: FileAccessOptions): Promise<FileStatResult> {
  if (options?.withinRoot !== undefined) {
    const scoped = await scopedPath(filePath, options.withinRoot);
    await verifyPinnedPaths(scoped);
    const s = scoped.target!;
    return { size: Number(s.size), isDirectory: s.isDirectory(), isFile: s.isFile(), modifiedAt: Number(s.mtimeMs) };
  }
  const s = await fs.stat(filePath);
  return {
    size: s.size,
    isDirectory: s.isDirectory(),
    isFile: s.isFile(),
    modifiedAt: s.mtimeMs,
  };
}

const MIME_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
};

export async function readBinary(filePath: string): Promise<string> {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  const data = await fs.readFile(filePath);
  return `data:${mime};base64,${data.toString('base64')}`;
}
