import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electron = vi.hoisted(() => ({ safeStorage: {} as Record<string, unknown> }));
vi.mock('electron', () => ({ get safeStorage() { return electron.safeStorage; } }));

import { asyncOnlySafeStorage, fakeKeychain, syncOnlySafeStorage } from '../../telemetry/__test-utils__/fake-safe-storage';
import { createSecretStore, type RemoteMcpSecret } from './secrets';

let folder: string;
const platform = process.platform;
const store = () => createSecretStore(() => folder);
const secret: RemoteMcpSecret = {
  serverUrl: 'https://example.com/mcp', origin: 'https://example.com', resource: 'https://example.com/mcp', issuer: 'https://example.com', tokenEndpoint: 'https://example.com/token',
  client: { clientId: 'c', authMethod: 'none' }, tokens: { accessToken: 'plain-access', refreshToken: 'plain-refresh', expiresAt: 5 },
};
beforeEach(() => { folder = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-mcp-secrets-')); });
afterEach(() => { Object.defineProperty(process, 'platform', { value: platform }); fs.rmSync(folder, { recursive: true, force: true }); });

describe('createSecretStore', () => {
  it.each([['async', asyncOnlySafeStorage], ['sync', syncOnlySafeStorage]] as const)('saves encrypted with the %s keychain API', async (_name, fake) => {
    electron.safeStorage = fake(fakeKeychain());
    await store().write('a', 's', secret);
    const [file] = fs.readdirSync(folder);
    expect(fs.readFileSync(path.join(folder, file), 'utf8')).not.toContain('plain-');
    expect(await store().read('a', 's')).toEqual(secret);
    await store().remove('a', 's');
    expect(await store().read('a', 's')).toBeUndefined();
  });

  it('keeps ids that join alike apart', async () => {
    electron.safeStorage = asyncOnlySafeStorage(fakeKeychain());
    await store().write('a', 'b:c', secret);
    expect(await store().read('a:b', 'c')).toBeUndefined();
  });

  it('refuses without encryption', async () => {
    electron.safeStorage = asyncOnlySafeStorage(fakeKeychain({ available: false }));
    await expect(store().write('a', 's', secret)).rejects.toMatchObject({ code: 'storage' });
    expect(fs.readdirSync(folder)).toEqual([]);
  });

  it.each(['basic_text', 'unknown'])('refuses the Linux %s store', async (backend) => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    electron.safeStorage = asyncOnlySafeStorage(fakeKeychain(), { backend });
    expect(await store().available()).toBe(false);
    await expect(store().write('a', 's', secret)).rejects.toMatchObject({ code: 'storage' });
  });

  it('treats a sign-in from another keychain as none', async () => {
    electron.safeStorage = asyncOnlySafeStorage(fakeKeychain({ key: 'old' }));
    await store().write('a', 's', secret);
    electron.safeStorage = asyncOnlySafeStorage(fakeKeychain({ key: 'new' }));
    expect(await store().read('a', 's')).toBeUndefined();
  });
});
