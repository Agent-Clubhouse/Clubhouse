import { constants, type BigIntStats } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import { isHtmlFile, isHtmlPreviewMetadataPath, HTML_PREVIEW_COMPANION_DATA_BYTES, HTML_PREVIEW_LIMITS } from '../../shared/html-preview';
import { ancestorStayedInPlace, sameExactFileIdentity } from '../util/exact-file-identity';

const MiB = 1024 * 1024;
export const HTML_PREVIEW_COMPANION_LIMITS = {
  dataBytes: HTML_PREVIEW_COMPANION_DATA_BYTES,
  mediaBytes: 16 * MiB,
  viewBytes: 64 * MiB,
  requestsPerMinute: 256,
  concurrent: 16,
} as const;
const TYPES: ReadonlyMap<string, string> = new Map([
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.csv', 'text/csv; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.vtt', 'text/vtt; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.avif', 'image/avif'],
  ['.ico', 'image/x-icon'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'],
  ['.otf', 'font/otf'],
  ['.mp4', 'video/mp4'],
  ['.webm', 'video/webm'],
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
  ['.ogg', 'audio/ogg'],
  ['.m4a', 'audio/mp4'],
  ['.wasm', 'application/wasm'],
]);
const HEADERS = {
  'Access-Control-Allow-Origin': 'null',
  'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Range',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-DNS-Prefetch-Control': 'off',
};
const reply = (status: number, headers?: Record<string, string>, body?: Uint8Array<ArrayBuffer>) =>
  new Response(body ?? null, { status, headers: { ...HEADERS, ...headers } });

function segments(base: string, url: string): string[] | undefined {
  // Inspect the raw proxy target before URL parsing can normalize a dot segment or a backslash.
  if (!url.startsWith(base) || url.length > base.length + 4096 || /[?#\\]/.test(url)) return;
  try {
    const parts = url.slice(base.length).split('/').map(decodeURIComponent);
    if (parts.length <= 32 && parts.every(part => part && !part.startsWith('.') && !/[. ]$/.test(part)
      && !/[/\\:%]/.test(part) && !/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part)
      && !Array.from(part).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127))) return parts;
  } catch {
    // telemetry-exempt: malformed private URL paths are refused without logging them.
  }
}

function byteRange(range: string | null, size: number): { start: number; end: number } | undefined {
  if (range === null) return { start: 0, end: size };
  const match = /^bytes=(\d{0,16})-(\d{0,16})$/i.exec(range);
  if (!match || !size || (!match[1] && !match[2])) return;
  const first = Number(match[1]), last = Number(match[2]);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return;
  if (!match[1]) return last ? { start: Math.max(0, size - last), end: size } : undefined;
  if (first >= size || (match[2] && first > last)) return;
  return { start: first, end: match[2] ? Math.min(last + 1, size) : size };
}

const stat = (file: string) => fs.lstat(file, { bigint: true });
const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const sameVersion = (a: BigIntStats, b: BigIntStats) =>
  sameExactFileIdentity(a, b) && a.mode === b.mode && a.nlink === b.nlink && a.size === b.size &&
  a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
const regular = (file: BigIntStats) => file.isFile() && file.nlink === 1n;
const within = (root: string, file: string) => file.startsWith(root + path.sep);
const comparableName = (file: string) => file.normalize('NFC').toLowerCase();
const PLUGIN_DATA_DIRECTORIES = new Set(['plugin-data', 'plugin-data-local']);
function isPrivate(privateRoots: ReadonlySet<string>, file: string): boolean {
  if (isHtmlPreviewMetadataPath(file)) return true;
  const target = comparableName(file);
  for (const root of privateRoots) {
    if (target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) return true;
  }
  return false;
}

function missingDirectory(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function recordPrivateRoot(names: Set<string>, directory: string): Promise<string | undefined> {
  names.add(comparableName(path.resolve(directory)));
  try {
    const canonical = await fs.realpath(directory);
    names.add(comparableName(canonical));
    return canonical;
  } catch (error) {
    // telemetry-exempt: missing optional private roots have no resolved target. Other errors fail closed.
    if (!missingDirectory(error)) throw error;
  }
}

async function privateRootNames(directories: readonly string[]): Promise<ReadonlySet<string>> {
  const names = new Set<string>();
  for (const directory of new Set(directories)) {
    const canonical = await recordPrivateRoot(names, directory);
    if (!canonical || !PLUGIN_DATA_DIRECTORIES.has(path.basename(directory))) continue;
    // Plugin storage resolves each plugin's directory and its KV base independently.
    try {
      for await (const entry of await fs.opendir(canonical)) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const pluginRoot = path.join(canonical, entry.name);
        await recordPrivateRoot(names, pluginRoot);
        await recordPrivateRoot(names, path.join(pluginRoot, 'kv'));
      }
    } catch (error) {
      // telemetry-exempt: an optional plugin data directory may disappear during lookup.
      if (!missingDirectory(error)) throw error;
    }
  }
  return names;
}

interface Directory { name: string; observed: BigIntStats; aboveRoot: boolean }

async function observeDirectories(root: string, names: readonly string[]): Promise<Directory[]> {
  const top = path.parse(root).root;
  const chain = [...root.slice(top.length).split(path.sep), ...names];
  const directories: Directory[] = [];
  let name = top;
  for (const segment of ['', ...chain]) {
    name = path.join(name, segment);
    const observed = await stat(name);
    if (!observed.isDirectory()) throw new Error('Preview directory changed');
    directories.push({ name, observed, aboveRoot: name !== root && !within(root, name) });
  }
  return directories;
}

/** Recheck directories across each opened file and bounded read, including a replacement of the view's root.
 * The root and everything in it must be unchanged. A directory above it, such as `/tmp`, must be the same one,
 * still in place, but other programs may add and remove their own entries there. */
async function directoriesCurrent(directories: readonly Directory[]): Promise<boolean> {
  for (const { name, observed, aboveRoot } of [...directories].reverse()) {
    const current = await stat(name);
    if (aboveRoot ? !sameExactFileIdentity(observed, current) || !ancestorStayedInPlace(observed, current)
      : !sameVersion(observed, current)) return false;
  }
  return true;
}

async function readSlice(handle: fs.FileHandle, start: number, length: number, signal?: AbortSignal) {
  const result = new Uint8Array(length);
  let offset = 0;
  while (offset < result.length) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(result, offset, result.length - offset, start + offset);
    if (!bytesRead) throw new Error('Preview file changed');
    offset += bytesRead;
  }
  return result;
}

/** Accept only a canonical local HTML file admitted by the existing main-side file resolver.
 * A caller-supplied snapshot, including unsaved edits, cannot grant neighboring file access. */
export async function openHtmlPreviewCompanions(
  canonicalHtml: string, source: string, privateDirectories: readonly string[] = [],
): Promise<HtmlPreviewCompanions | undefined> {
  try {
    if (!path.isAbsolute(canonicalHtml) || !isHtmlFile(canonicalHtml) || isHtmlPreviewMetadataPath(canonicalHtml)) return;
    const privateRoots = await privateRootNames(privateDirectories);
    if (isPrivate(privateRoots, canonicalHtml)) return;
    const root = await fs.realpath(path.dirname(canonicalHtml));
    if (root === path.parse(root).root || !within(root, canonicalHtml) || await fs.realpath(canonicalHtml) !== canonicalHtml) return;
    const directories = await observeDirectories(root, []);
    const rootStat = directories[directories.length - 1].observed;
    const before = await stat(canonicalHtml);
    if (!regular(before) || before.size > BigInt(HTML_PREVIEW_LIMITS.sourceBytes)) return;
    const handle = await fs.open(canonicalHtml, openFlags);
    try {
      if (!sameVersion(before, await handle.stat({ bigint: true }))) return;
      const bytes = await readSlice(handle, 0, Number(before.size));
      if (Buffer.from(bytes.buffer).toString('utf8') !== source ||
        !sameVersion(before, await handle.stat({ bigint: true })) ||
        !sameVersion(before, await stat(canonicalHtml)) ||
        !await directoriesCurrent(directories) || await fs.realpath(root) !== root) return;
      return new HtmlPreviewCompanions(root, rootStat, privateRoots);
    } finally {
      await handle.close();
    }
  } catch {
    // telemetry-exempt: an unreadable or changed source disables companions without leaking private paths.
    return undefined;
  }
}

/** Per-view file capability. Caps survive document reloads and permission changes. */
export class HtmlPreviewCompanions {
  private bytes = 0;
  private pending = 0;
  private requests: number[] = [];

  constructor(
    private readonly root: string,
    private readonly identity: BigIntStats,
    private readonly privateRoots: ReadonlySet<string>,
  ) {}

  async resource(base: string, url: string, method: string, range: string | null, signal?: AbortSignal, now = Date.now()): Promise<Response> {
    const limit = HTML_PREVIEW_COMPANION_LIMITS;
    this.requests = this.requests.filter(at => at > now - 60_000);
    if (this.requests.length >= limit.requestsPerMinute || this.pending >= limit.concurrent) return reply(429);
    this.requests.push(now);
    if (method !== 'GET' && method !== 'HEAD') return reply(405, { Allow: 'GET, HEAD' });
    const parts = segments(base, url);
    if (!parts) return reply(403);
    const name = path.resolve(this.root, ...parts);
    const type = TYPES.get(path.extname(name).toLowerCase());
    if (!type || !within(this.root, name) || isPrivate(this.privateRoots, name)) return reply(403);
    this.pending++;
    try {
      signal?.throwIfAborted();
      const directories = await observeDirectories(this.root, parts.slice(0, -1));
      const rootIndex = directories.length - parts.length;
      if (!sameExactFileIdentity(this.identity, directories[rootIndex].observed) ||
        directories.slice(rootIndex).some(directory => directory.observed.dev !== this.identity.dev)) return reply(403);
      const before = await stat(name);
      if (!regular(before) || before.dev !== this.identity.dev || await fs.realpath(name) !== name) return reply(403);
      const fileLimit = /^(?:image|audio|video)\//.test(type) && type !== 'image/svg+xml' ? limit.mediaBytes : limit.dataBytes;
      if (before.size > BigInt(fileLimit)) return reply(413);
      const handle = await fs.open(name, openFlags);
      try {
        if (!sameVersion(before, await handle.stat({ bigint: true })) ||
          !await directoriesCurrent(directories) || await fs.realpath(name) !== name) return reply(403);
        const size = Number(before.size);
        const interval = byteRange(range, size);
        if (!interval) return reply(416, { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes */${size}` });
        const { start, end } = interval;
        const length = end - start;
        const headers: Record<string, string> = {
          'Accept-Ranges': 'bytes', 'Content-Length': String(length), 'Content-Type': type,
        };
        if (range !== null) headers['Content-Range'] = `bytes ${start}-${end - 1}/${size}`;
        let body: Uint8Array<ArrayBuffer> | undefined;
        if (method === 'GET') {
          if (this.bytes + length > limit.viewBytes) return reply(413);
          // Charge before awaiting a read, including failed reads, to bound concurrent work.
          this.bytes += length;
          body = await readSlice(handle, start, length, signal);
        }
        if (!sameVersion(before, await handle.stat({ bigint: true })) ||
          !sameVersion(before, await stat(name)) || !await directoriesCurrent(directories) ||
          await fs.realpath(name) !== name || signal?.aborted) return reply(403);
        return reply(range === null ? 200 : 206, headers, body);
      } finally {
        await handle.close();
      }
    } catch (error) {
      // telemetry-exempt: absent, changed, and forbidden paths never appear in logs or responses.
      return reply((error as NodeJS.ErrnoException).code === 'ENOENT' ? 404 : 403);
    } finally {
      this.pending--;
    }
  }
}
