import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
vi.mock('./project-store', () => ({ list: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('../telemetry/facade', () => ({ tel: { count: vi.fn() } }));
import * as projects from './project-store';
import { projectFileOperation as run } from './annex-project-files';
import type { RemoteFileChunk, RemoteDirectoryPage } from '../../shared/annex-files';
let base: string;
let root: string;
const current = async () => {};
beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'annex-files-'));
  root = path.join(base, 'project'); await fs.mkdir(root);
  vi.mocked(projects.list).mockResolvedValue([{ id: 'p', name: 'fixture', path: root }]);
});
afterEach(async () => { await fs.rm(base, { recursive: true, force: true }); });
describe('remote project files on temporary fixtures', () => {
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
  it('pages 501 entries deterministically and refuses a changed cursor', async () => {
    await Promise.all(Array.from({ length: 501 }, (_, i) => fs.writeFile(path.join(root, `f${i}`), '')));
    const first = await run(root, { op: 'list' }, current) as RemoteDirectoryPage;
    expect(first.entries).toHaveLength(500); expect(first.truncated).toBe(true);
    const last = await run(root, { op: 'list', cursor: first.cursor }, current) as RemoteDirectoryPage;
    expect(last.entries).toHaveLength(1); expect(last.truncated).toBe(false);
    await fs.writeFile(path.join(root, 'new'), '');
    await expect(run(root, { op: 'list', cursor: first.cursor }, current)).rejects.toThrow('changed');
  });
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
