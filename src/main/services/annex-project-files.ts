import * as fs from 'fs/promises';
import { constants } from 'fs';
import * as path from 'path';
import { randomUUID, createHash } from 'crypto';
import { ANNEX_FILE_LIMITS, type RemoteFileRequest } from '../../shared/annex-files';
import * as files from './file-service';
import * as search from './search-service';
import { assertAllowedPath, isPathAllowed, resolveLocation, resolveRealPath } from './path-sandbox';

import { RemoteFileError, fileVersion as versionOf, type FileAuthority } from './annex-file-identity';
export { RemoteFileError } from './annex-file-identity';
import { stagedFileSaves } from './annex-staged-file-saves';
const integer = (n: unknown, fallback: number, max: number) => {
  if (n === undefined) return fallback;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0 || n > max) throw new RemoteFileError('invalid_range');
  return n;
};

/**
 * How many of the chunk's leading bytes to keep so it ends between UTF-8 characters:
 * all of them unless it ends partway through a multibyte sequence. Never none (a
 * chunk that is only part of one character is sent as it is, so reading always advances).
 */
export function utf8Boundary(chunk: Uint8Array): number {
  const end = chunk.length;
  for (let back = 1; back <= Math.min(3, end); back++) {
    const byte = chunk[end - back];
    if ((byte & 0xc0) === 0x80) continue;
    const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return need > back && end - back > 0 ? end - back : end;
  }
  return end;
}

const readSessions = new Map<string, { owner: string; target: string; version: string; bytes: number; expires: number }>();
const mediaMime = (target: string) => ({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg', '.wav': 'audio/wav' }[path.extname(target).toLowerCase()] ?? 'application/octet-stream');

/** Host-only adapter over the same services and sandbox used by local IPC. */
export async function projectFileOperation(root: string, request: RemoteFileRequest, current: FileAuthority, owner = 'fixture'): Promise<unknown> {
  const check = Object.assign(async () => { await current(); }, { check: current.check });
  await check();
  if (request.op === 'capabilities') return ANNEX_FILE_LIMITS;
  const canonicalRoot = await resolveRealPath(root);
  const nativeSaveSpelling = ['linux', 'win32'].includes(process.platform) && request.op.startsWith('save');
  const locate = async (input: unknown, linkItself = false) => {
    if (typeof input !== 'string' || !input || input.includes('\0')) throw new RemoteFileError('invalid_path');
    // Do not normalize before following links: link/.. must follow OS semantics.
    const full = path.isAbsolute(input) ? input : `${root}${path.sep}${input}`;
    const real = await (linkItself ? resolveLocation(full) : resolveRealPath(full));
    if (!isPathAllowed(real, [canonicalRoot])) throw new RemoteFileError('path_denied');
    await assertAllowedPath(full, { linkItself });
    await check();
    // Authorization still uses the resolved location. Native save I/O must receive the original
    // spelling so neither a final nor an ancestor symlink is erased before its no-follow walk.
    return nativeSaveSpelling ? full : real;
  };
  const link = request.op === 'delete' || request.op === 'rename';
  const target = await locate(request.path ?? '.', link);
  if (request.op.startsWith('save')) {
    const outcome = await stagedFileSaves.operation(target, request, owner, check);
    await check();
    return outcome;
  }
  let result: unknown;
  switch (request.op) {
    case 'stat': {
      const s = await fs.stat(target);
      if (!s.isFile() && !s.isDirectory()) throw new RemoteFileError('unsupported');
      result = { size: s.size, isDirectory: s.isDirectory(), isFile: s.isFile(), modifiedAt: s.mtimeMs, version: versionOf(s) };
      break;
    }
    case 'read': {
      const offset = integer(request.offset, 0, ANNEX_FILE_LIMITS.reviewBytes);
      const length = integer(request.length, ANNEX_FILE_LIMITS.chunkBytes, ANNEX_FILE_LIMITS.chunkBytes);
      const beforeOpen = await fs.lstat(target);
      if (!beforeOpen.isFile()) throw new RemoteFileError('unsupported');
      // Nonblocking also prevents a replacement FIFO from hanging between lstat and open.
      const handle = await fs.open(target, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      try {
        const before = await handle.stat();
        if (versionOf(beforeOpen) !== versionOf(before)) throw new RemoteFileError('changed');
        if (!before.isFile()) throw new RemoteFileError('unsupported');
        if (before.size > ANNEX_FILE_LIMITS.reviewBytes) throw new RemoteFileError('too_large');
        const version = versionOf(before);
        if (request.version !== undefined && request.version !== version) throw new RemoteFileError('changed');
        const now = Date.now();
        for (const [key, state] of readSessions) if (state.expires < now) readSessions.delete(key);
        const session = request.session ?? randomUUID();
        if (!request.session) {
          if (offset !== 0 || readSessions.size >= 128) throw new RemoteFileError('session_budget');
          readSessions.set(session, { owner, target, version, bytes: 0, expires: now + ANNEX_FILE_LIMITS.sessionTtlMs });
        }
        const state = readSessions.get(session);
        if (!state || state.owner !== owner || state.target !== target || state.version !== version) throw new RemoteFileError('changed');
        if (state.bytes + Math.min(length, Math.max(0, before.size - offset)) > ANNEX_FILE_LIMITS.reviewBytes) throw new RemoteFileError('session_budget');
        const buffer = Buffer.alloc(length);
        const read = await handle.read(buffer, 0, length, offset);
        // Only a chunk that does not reach the end of the file can end inside a character.
        const bytesRead = request.align === 'utf8' && offset + read.bytesRead < before.size ? utf8Boundary(buffer.subarray(0, read.bytesRead)) : read.bytesRead;
        if (versionOf(await handle.stat()) !== version || versionOf(await fs.stat(target)) !== version) throw new RemoteFileError('changed');
        state.bytes += bytesRead;
        if (offset + bytesRead >= before.size) {
          readSessions.delete(session);
          stagedFileSaves.rememberRead(owner, target, version, session);
        }
        const eof = offset + bytesRead >= before.size;
        result = { session, name: path.basename(target), mime: mediaMime(target), data: buffer.subarray(0, bytesRead).toString('base64'), encoding: 'base64', offset, length: bytesRead, total: before.size, eof, truncated: !eof, ...(!eof && { next: offset + bytesRead }), version };
      } finally { await handle.close(); }
      break;
    }
    case 'list': {
      const names = (await fs.readdir(target, { withFileTypes: true })).filter(e => request.includeHidden || !e.name.startsWith('.')).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      const version = createHash('sha256').update(JSON.stringify([canonicalRoot, target, request.includeHidden, names.map(e => [e.name, e.isDirectory()])])).digest('hex');
      let offset = 0;
      if (request.cursor) {
        const [v, n] = request.cursor.split(':');
        offset = Number(n);
        if (v !== version || !Number.isSafeInteger(offset) || offset < 0 || offset > names.length) throw new RemoteFileError('changed');
      }
      const entries = await Promise.all(names.slice(offset, offset + ANNEX_FILE_LIMITS.pageEntries).map(async e => {
        const kind = e.isDirectory() ? 'directory' as const : e.isFile() ? 'file' as const : e.isSymbolicLink() ? 'symlink' as const : 'other' as const;
        const size = kind === 'file' ? (await fs.lstat(path.join(target, e.name)).catch((): null => null))?.size : undefined;
        return { name: e.name, path: path.join(target, e.name), isDirectory: e.isDirectory(), kind, ...(size !== undefined && { size }) };
      }));
      const next = offset + entries.length;
      result = { entries, version, truncated: next < names.length, ...(next < names.length && { cursor: `${version}:${next}` }) };
      break;
    }
    case 'tree': result = await files.readTree(target, { depth: integer(request.depth, 2, 20), includeHidden: request.includeHidden, maxFiles: 10000 }); break;
    case 'search':
      if (typeof request.query !== 'string' || request.query.length > 10000) throw new RemoteFileError('invalid_query');
      result = await search.searchFiles(target, request.query, { ...request.options, maxResults: integer(request.options?.maxResults, 1000, 1000), contextLines: integer(request.options?.contextLines, 0, 20) }); break;
    case 'write':
      if (typeof request.content !== 'string' || Buffer.byteLength(request.content) > 512 * 1024) throw new RemoteFileError('too_large');
      await stagedFileSaves.serialize(target, async () => { await check(); await files.writeFile(target, request.content!); }); result = null; break;
    case 'mkdir': await check(); await files.mkdir(target); result = null; break;
    case 'delete':
      if (target === canonicalRoot) throw new RemoteFileError('path_denied');
      await check(); await files.deleteFile(target); result = null; break;
    case 'rename': case 'copy': {
      const dest = await locate(request.destination, request.op === 'rename');
      if (target === canonicalRoot || dest === canonicalRoot) throw new RemoteFileError('path_denied');
      await check(); await files[request.op](target, dest); result = null; break;
    }
    default: throw new RemoteFileError('not_supported');
  }
  await check();
  return result;
}
