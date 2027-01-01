import { removeTestTempDir } from '../../../test/temp-dir';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
vi.mock('./project-store', () => ({ list: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('../telemetry/facade', () => ({ tel: { count: vi.fn() } }));
import * as projects from './project-store';
import { projectFileOperation as run, utf8Boundary } from './annex-project-files';
import type { RemoteFileChunk, RemoteDirectoryPage } from '../../shared/annex-files';
import { stagedFileSaves } from './annex-staged-file-saves';
let base: string;
let root: string;
const current = async () => {};
beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'annex-files-'));
  root = path.join(base, 'project'); await fs.mkdir(root);
  vi.mocked(projects.list).mockResolvedValue([{ id: 'p', name: 'fixture', path: root }]);
});
afterEach(async () => { await removeTestTempDir(base); });
describe('remote project files on temporary fixtures', () => {
  it.skipIf(process.platform === 'win32').each([['linux', 'final'], ['linux', 'ancestor'], ['win32', 'final'], ['win32', 'ancestor']])('preserves a %s save %s symlink spelling for native refusal after sandbox authorization', async (platform, kind) => {
    await fs.writeFile(path.join(root, 'real'), 'preserve');
    const spelling = kind === 'final' ? 'link' : 'alias/real';
    await fs.symlink(kind === 'final' ? path.join(root, 'real') : root, path.join(root, kind === 'final' ? 'link' : 'alias'));
    const operation = vi.spyOn(stagedFileSaves, 'operation').mockResolvedValue({ supported: false, reason: 'fixture', maximumBytes: 0 });
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
      await run(root, { op: 'saveCheck', path: spelling }, current);
      expect(operation).toHaveBeenCalledWith(`${root}${path.sep}${spelling}`, { op: 'saveCheck', path: spelling }, 'fixture', expect.any(Function));
      expect(await fs.readFile(path.join(root, 'real'), 'utf8')).toBe('preserve');
    } finally { Object.defineProperty(process, 'platform', descriptor); }
  });
  it('creates, writes, reads, renames, searches and deletes through local services', async () => {
    await run(root, { op: 'mkdir', path: 'src' }, current);
    await run(root, { op: 'write', path: 'src/a.txt', content: 'hello world' }, current);
    await run(root, { op: 'rename', path: 'src/a.txt', destination: 'src/b.txt' }, current);
    expect(await run(root, { op: 'stat', path: 'src/b.txt' }, current)).toMatchObject({ size: 11, isFile: true });
    expect(await run(root, { op: 'search', query: 'hello' }, current)).toMatchObject({ totalMatches: 1 });
    await run(root, { op: 'copy', path: 'src/b.txt', destination: 'copy.txt' }, current);
    await run(root, { op: 'delete', path: 'src' }, current);
    expect(await fs.readFile(path.join(root, 'copy.txt'), 'utf8')).toBe('hello world');
  });
  it('preserves multibyte and binary bytes across chunks and refuses mixed revisions', async () => {
    const data = Buffer.from('a💛\n' + 'long line'.repeat(40000));
    await fs.writeFile(path.join(root, 'data'), data);
    const a = await run(root, { op: 'read', path: 'data', length: 3 }, current) as RemoteFileChunk;
    const b = await run(root, { op: 'read', path: 'data', offset: 3, length: 10, version: a.version, session: a.session }, current) as RemoteFileChunk;
    expect(Buffer.concat([Buffer.from(a.data, 'base64'), Buffer.from(b.data, 'base64')])).toEqual(data.subarray(0, 13));
    await fs.writeFile(path.join(root, 'data'), Buffer.from([0, 255, 128, 1]));
    await expect(run(root, { op: 'read', path: 'data', version: a.version }, current)).rejects.toThrow('changed');
    const binary = await run(root, { op: 'read', path: 'data' }, current) as RemoteFileChunk;
    expect(Buffer.from(binary.data, 'base64')).toEqual(Buffer.from([0, 255, 128, 1]));
  });
  it('says where a read continues and whether it is cut', async () => {
    await fs.writeFile(path.join(root, 'six'), 'abcdef');
    const part = await run(root, { op: 'read', path: 'six', length: 4 }, current) as RemoteFileChunk;
    expect(part).toMatchObject({ offset: 0, length: 4, total: 6, eof: false, truncated: true, next: 4 });
    const rest = await run(root, { op: 'read', path: 'six', offset: part.next, length: 4, session: part.session, version: part.version }, current) as RemoteFileChunk;
    expect(rest).toMatchObject({ offset: 4, length: 2, eof: true, truncated: false });
    expect(rest).not.toHaveProperty('next');
  });
  it('ends an aligned text chunk between characters, so every chunk decodes alone and the parts add up', async () => {
    const text = 'a💛é\n'.repeat(50) + 'long line '.repeat(30) + '日本語'.repeat(20);
    const data = Buffer.from(text);
    await fs.writeFile(path.join(root, 'text'), data);
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let offset = 0, session: string | undefined, version: string | undefined;
    const parts: Buffer[] = [];
    for (;;) {
      const chunk = await run(root, { op: 'read', path: 'text', offset, length: 7, align: 'utf8', session, version }, current) as RemoteFileChunk;
      expect(chunk.length).toBeGreaterThan(0);
      expect(() => decoder.decode(Buffer.from(chunk.data, 'base64'))).not.toThrow();
      parts.push(Buffer.from(chunk.data, 'base64'));
      ({ session, version } = chunk);
      if (chunk.eof) break;
      offset = chunk.next!;
    }
    expect(Buffer.concat(parts).toString('utf8')).toBe(text);
  });
  it('does not align without being asked, and sends a bare partial character rather than nothing', async () => {
    await fs.writeFile(path.join(root, 'heart'), Buffer.from('💛💛'));
    expect(await run(root, { op: 'read', path: 'heart', length: 2 }, current)).toMatchObject({ length: 2 });
    expect(await run(root, { op: 'read', path: 'heart', length: 2, align: 'utf8' }, current)).toMatchObject({ length: 2 });
    expect(await run(root, { op: 'read', path: 'heart', length: 6, align: 'utf8' }, current)).toMatchObject({ length: 4, next: 4 });
  });
  it('lists each entry with its kind, and its size when it is a file', async () => {
    await fs.writeFile(path.join(root, 'file.txt'), 'four');
    await fs.mkdir(path.join(root, 'dir'));
    const page = await run(root, { op: 'list' }, current) as RemoteDirectoryPage;
    expect(page.entries).toEqual([
      expect.objectContaining({ name: 'dir', kind: 'directory', isDirectory: true }),
      expect.objectContaining({ name: 'file.txt', kind: 'file', isDirectory: false, size: 4 }),
    ]);
    expect(page.entries[0]).not.toHaveProperty('size');
  });
  it('pages 501 entries deterministically and refuses a changed cursor', async () => {
    await Promise.all(Array.from({ length: 501 }, (_, i) => fs.writeFile(path.join(root, `f${i}`), '')));
    const first = await run(root, { op: 'list' }, current) as RemoteDirectoryPage;
    expect(first.entries).toHaveLength(500); expect(first.truncated).toBe(true);
    const last = await run(root, { op: 'list', cursor: first.cursor }, current) as RemoteDirectoryPage;
    expect(last.entries).toHaveLength(1); expect(last.truncated).toBe(false);
    await fs.writeFile(path.join(root, 'new'), '');
    await expect(run(root, { op: 'list', cursor: first.cursor }, current)).rejects.toThrow('changed');
  }, 30_000); // writes 501 real tempdir files and pages them with real directory reads, twice plus a changed-cursor retry
  it('rejects traversal, symlink and dangling-link writes but deletes a link itself', async () => {
    await fs.writeFile(path.join(base, 'outside'), 'private');
    await fs.symlink(path.join(base, 'outside'), path.join(root, 'link'));
    await fs.symlink(path.join(base, 'missing'), path.join(root, 'dangling'));
    for (const candidate of ['../outside', 'link', 'dangling']) {
      await expect(run(root, { op: 'write', path: candidate, content: 'bad' }, current)).rejects.toThrow('path_denied');
    }
    await run(root, { op: 'delete', path: 'link' }, current);
    expect(await fs.readFile(path.join(base, 'outside'), 'utf8')).toBe('private');
    await expect(run(root, { op: 'delete', path: '.' }, current)).rejects.toThrow('path_denied');
  });
  it('refuses before mutation and discards a read revoked after IO', async () => {
    await fs.writeFile(path.join(root, 'f'), 'old');
    await expect(run(root, { op: 'write', path: 'f', content: 'new' }, async () => { throw new Error('revoked'); })).rejects.toThrow('revoked');
    expect(await fs.readFile(path.join(root, 'f'), 'utf8')).toBe('old');
    let checks = 0;
    await expect(run(root, { op: 'read', path: 'f' }, async () => { if (++checks === 3) throw new Error('revoked'); })).rejects.toThrow('revoked');
  });
  it('refuses oversized edits without changing the existing file', async () => {
    await fs.writeFile(path.join(root, 'existing'), 'preserve me');
    await expect(run(root, { op: 'write', path: 'existing', content: 'x'.repeat(512 * 1024 + 1) }, current)).rejects.toThrow('too_large');
    expect(await fs.readFile(path.join(root, 'existing'), 'utf8')).toBe('preserve me');
  });
  it('refuses directories and FIFOs before opening them', async () => {
    await expect(run(root, { op: 'read', path: '.' }, current)).rejects.toThrow('unsupported');
    if (process.platform !== 'win32') {
      const { execFile } = await import('child_process');
      await new Promise<void>((resolve, reject) => execFile('mkfifo', [path.join(root, 'pipe')], error => error ? reject(error) : resolve()));
      await expect(run(root, { op: 'read', path: 'pipe' }, current)).rejects.toThrow('unsupported');
    }
  });
  it('rejects excessive reads and unknown operations explicitly', async () => {
    await fs.writeFile(path.join(root, 'f'), 'x');
    await expect(run(root, { op: 'read', path: 'f', length: 300000 }, current)).rejects.toThrow('invalid_range');
    await expect(run(root, { op: 'unsupported' } as never, current)).rejects.toThrow('not_supported');
    expect(await run(root, { op: 'capabilities' }, current)).toMatchObject({ protocol: 1, chunkBytes: 262144 });
  });
});

describe('utf8Boundary', () => {
  const bytes = (text: string) => new Uint8Array(Buffer.from(text));
  it('keeps a chunk that ends on a character', () => {
    expect(utf8Boundary(bytes('abc'))).toBe(3);
    expect(utf8Boundary(bytes('a💛'))).toBe(5);
    expect(utf8Boundary(bytes('é'))).toBe(2);
    expect(utf8Boundary(new Uint8Array())).toBe(0);
  });
  it('cuts back a chunk that ends inside a character, by one to three bytes', () => {
    const heart = bytes('a💛');
    expect(utf8Boundary(heart.subarray(0, 4))).toBe(1);
    expect(utf8Boundary(heart.subarray(0, 3))).toBe(1);
    expect(utf8Boundary(heart.subarray(0, 2))).toBe(1);
    expect(utf8Boundary(bytes('aé').subarray(0, 2))).toBe(1);
  });
  it('keeps a chunk that is only part of one character, so reading advances', () => {
    expect(utf8Boundary(bytes('💛').subarray(0, 2))).toBe(2);
  });
  it('leaves bytes that are not text as they are', () => {
    expect(utf8Boundary(new Uint8Array([0, 255, 128, 1]))).toBe(4);
    expect(utf8Boundary(new Uint8Array([0x80, 0x80, 0x80]))).toBe(3);
  });
});
