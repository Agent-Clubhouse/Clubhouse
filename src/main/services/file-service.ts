import * as fs from 'fs/promises';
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
  withinRoot?: string;
}

function assertContained(root: string, candidate: string): void {
  const relative = path.relative(root, candidate);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw Object.assign(new Error('Access denied: path escapes the selected worktree root'), { code: 'EACCES' });
  }
}

/** Resolve each component against one pinned canonical root, refusing an escaping intermediate link too. */
async function resolveInsideRoot(candidate: string, root: string, allowNewFile = false): Promise<string> {
  assertContained(root, candidate);
  let current = await fs.realpath(root);
  assertContained(root, current);
  const relative = path.relative(root, candidate);
  const segments = relative ? relative.split(path.sep) : [];
  for (let index = 0; index < segments.length; index++) {
    const entry = path.join(current, segments[index]);
    try {
      await fs.lstat(entry);
    } catch (error) {
      // Only a missing final name may be created. Dangling links and unreadable parents never qualify.
      if (allowNewFile && index === segments.length - 1 && (error as NodeJS.ErrnoException).code === 'ENOENT') return entry;
      throw error;
    }
    current = await fs.realpath(entry);
    assertContained(root, current);
  }
  return current;
}

async function scopedPath(candidate: string, withinRoot: string, allowNewFile = false): Promise<{ path: string; root: string }> {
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
  if (!(await fs.stat(root)).isDirectory()) throw Object.assign(new Error('The selected worktree root is not a directory'), { code: 'ENOTDIR' });
  const resolved = await resolveInsideRoot(path.join(root, path.relative(givenRoot, givenPath)), root, allowNewFile);
  return { path: resolved, root };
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
    if (state.withinRoot) dirPath = await resolveInsideRoot(dirPath, state.withinRoot);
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
  const state: ReadTreeState = { count: 0, maxFiles, signal: options?.signal, withinRoot: scoped?.root };
  const tree = await readTreeInternal(scoped?.path ?? dirPath, includeHidden, depth, state);
  if (options?.stats) {
    options.stats.nodeCount = state.count;
    options.stats.hitCap = state.count >= maxFiles;
  }
  return tree;
}

export async function readFile(filePath: string, options?: FileAccessOptions): Promise<string> {
  if (options?.withinRoot !== undefined) filePath = (await scopedPath(filePath, options.withinRoot)).path;
  return fs.readFile(filePath, 'utf-8');
}

export async function writeFile(filePath: string, content: string, options?: FileAccessOptions): Promise<void> {
  if (options?.withinRoot !== undefined) filePath = (await scopedPath(filePath, options.withinRoot, true)).path;
  await fs.writeFile(filePath, content, 'utf-8');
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
  if (options?.withinRoot !== undefined) filePath = (await scopedPath(filePath, options.withinRoot)).path;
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
