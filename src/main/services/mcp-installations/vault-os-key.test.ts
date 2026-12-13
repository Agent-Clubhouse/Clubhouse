import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { InstallationId } from '../../../shared/mcp-installation';
import { VaultOSKey } from './vault-os-key';
import { VaultSlotStore } from './vault-slot-store';

const a = 'first' as InstallationId;
const b = 'second' as InstallationId;
let root: string;

function fixture() {
  const wrapped = new Map<string, string>();
  const provider = {
    isEncryptionAvailable: () => true,
    encryptString(value: string) {
      const handle = String(wrapped.size);
      wrapped.set(handle, value);
      return Buffer.from(handle);
    },
    decryptString(bytes: Buffer) {
      const value = wrapped.get(bytes.toString());
      if (value === undefined) throw new Error('synthetic provider message');
      return value;
    },
  };
  const create = () => new VaultOSKey(root, provider, () => 'keychain');
  return { provider, create, backend: create(), wrapped };
}

const platform = process.platform;
describe.skipIf(platform === 'win32')('wrapped installation keys (requires POSIX ownership checks)', () => {
  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vault-key-')));
    Object.defineProperty(process, 'platform', { value: 'darwin' });
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform });
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('rejects a Keychain claim on a non-macOS host', () => {
    const { backend } = fixture();
    expect(backend.state()).toBe('strong');
    Object.defineProperty(process, 'platform', { value: 'linux' });
    expect(backend.state()).toBe('unknown');
    expect(() => backend.provision(a)).toThrow('vault unavailable');
  });

  it('never provisions on read and retains a distinct stable key per installation', () => {
    const { backend, create, wrapped } = fixture();
    expect(() => backend.withKey(a, () => {})).toThrow('vault unavailable');
    expect(wrapped.size).toBe(0);
    backend.provision(a);
    backend.provision(b);
    expect(() => backend.provision(a)).toThrow();
    const results: string[] = [];
    for (const id of [a, b, a]) {
      create().withKey(id, key => { results.push(createHmac('sha256', key).update('sample').digest('hex')); });
    }
    expect(results[0]).toBe(results[2]);
    expect(results[0]).not.toBe(results[1]);
    const saved = new VaultSlotStore(root, a, 'key').read();
    expect([...wrapped.values()]).not.toContain(saved);
  });

  it('rejects a swapped envelope and suppresses raw provider errors', () => {
    const { backend, provider } = fixture();
    backend.provision(a);
    const wrapped = new VaultSlotStore(root, a, 'key').read();
    new VaultSlotStore(root, b, 'key').replace(wrapped, () => true);
    let used = false;
    expect(() => backend.withKey(b, () => { used = true; })).toThrow('vault unavailable');
    provider.decryptString = () => { throw new Error('synthetic provider message'); };
    expect(() => backend.withKey(a, () => { used = true; })).toThrow(/^vault unavailable$/);
    expect(used).toBe(false);
  });

  it('refuses weak, unknown and locked storage even when encryption reports available', () => {
    const { provider, backend } = fixture();
    backend.provision(a);
    for (const state of ['weak', 'basic_text', 'locked', 'unknown', 'unavailable'] as const) {
      const blocked = new VaultOSKey(root, provider, () => state);
      expect(blocked.state()).toBe(state);
      expect(() => blocked.provision(b)).toThrow();
      expect(() => blocked.withKey(a, () => {})).toThrow();
    }
    const basic = new VaultOSKey(root, { ...provider, getSelectedStorageBackend: () => 'basic_text' }, () => 'linux');
    expect(basic.state()).toBe('basic_text');
    provider.isEncryptionAvailable = () => false;
    expect(backend.state()).toBe('unavailable');
    provider.isEncryptionAvailable = () => { throw new Error('synthetic provider message'); };
    expect(backend.state()).toBe('unavailable');
  });

  it('checks provider state again after unwrapping', () => {
    const { provider, backend } = fixture();
    backend.provision(a);
    const unwrap = provider.decryptString;
    provider.decryptString = bytes => {
      provider.isEncryptionAvailable = () => false;
      return unwrap(bytes);
    };
    let used = false;
    expect(() => backend.withKey(a, () => { used = true; })).toThrow();
    expect(used).toBe(false);
  });
});
