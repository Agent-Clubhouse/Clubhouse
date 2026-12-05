import { removeTestTempDir } from '../../../test/temp-dir';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { createHash, generateKeyPairSync } from 'crypto';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import { readStartupFile, readStartupIdentity } from './annex-startup-files';
beforeEach(async () => { state.dir = await fs.mkdtemp(path.join(os.tmpdir(), 'startup-files-')); });
afterEach(async () => { await removeTestTempDir(state.dir); });
describe('read-only bounded startup files, disposable fixtures', () => {
  it('does not create or recover missing/torn files or read backup data', async () => {
    const file = path.join(state.dir, 'annex-identity.json');
    expect(await readStartupIdentity()).toBeNull(); expect(await fs.readdir(state.dir)).toEqual([]);
    await fs.writeFile(file + '.bak', JSON.stringify({ fingerprint: 'old-private-identity' }));
    await fs.writeFile(file, '{torn');
    expect(await readStartupIdentity()).toBeNull(); expect(await fs.readFile(file, 'utf8')).toBe('{torn');
    expect(await fs.readdir(state.dir)).toEqual(['annex-identity.json', 'annex-identity.json.bak']);
  });
  it('accepts a bounded saved peer array and retires its receipt when rewritten', async () => {
    const file = path.join(state.dir, 'annex-peers.json'); await fs.writeFile(file, '[{"fingerprint":"original"}]');
    const saved = await readStartupFile('annex-peers.json', 512 * 1024);
    expect(saved?.value).toEqual([{ fingerprint: 'original' }]); expect(saved?.current()).toBe(true);
    await fs.writeFile(file, '[]'); expect(saved?.current()).toBe(false);
  });
  it('refuses oversized or non-regular input without repair', async () => {
    const file = path.join(state.dir, 'annex-settings.json'); await fs.writeFile(file, '{"extra":"large"}');
    expect(await readStartupFile('annex-settings.json', 4)).toBeNull();
    await fs.rm(file); await fs.mkdir(file); expect(await readStartupFile('annex-settings.json', 4096)).toBeNull();
    expect((await fs.stat(file)).isDirectory()).toBe(true);
  });
  it('retires equal bytes after an atomic file replacement', async () => {
    const file = path.join(state.dir, 'annex-peers.json');
    await fs.writeFile(file, '[]'); const saved = await readStartupFile('annex-peers.json', 512 * 1024);
    await fs.writeFile(file + '.next', '[]'); await fs.rename(file + '.next', file);
    expect(saved?.current()).toBe(false);
  });
  it('requires an existing internally matching identity, without generating a replacement', async () => {
    const pair = generateKeyPairSync('ed25519');
    const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
    const fingerprint = createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('hex').slice(0, 32).match(/../g)!.join(':');
    const file = path.join(state.dir, 'annex-identity.json'), identity = { publicKey, privateKey, fingerprint, createdAt: new Date().toISOString() };
    await fs.writeFile(file, JSON.stringify(identity)); const saved = await readStartupIdentity();
    expect(saved?.identity).toEqual(identity); expect(saved?.current()).toBe(true);
    await fs.writeFile(file, JSON.stringify({ ...identity, fingerprint: 'wrong' }));
    expect(saved?.current()).toBe(false); expect(await readStartupIdentity()).toBeNull();
    expect(JSON.parse(await fs.readFile(file, 'utf8')).fingerprint).toBe('wrong');
  });
});
