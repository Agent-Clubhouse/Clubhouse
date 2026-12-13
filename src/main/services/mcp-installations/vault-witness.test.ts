import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { InstallationId, InstallationRef, InstallationVersion } from '../../../shared/mcp-installation';
import { readHead, slotDigest, verifiedSlots, type VaultHead } from './rollback';
import { InstallationVault, type VaultHost } from './vault';
import { VaultOSKey } from './vault-os-key';
import { VaultSlotStore } from './vault-slot-store';
import { VaultWitness } from './vault-witness';

const id = 'example' as InstallationId;
const base: InstallationVersion = {
  installationId: id, hostInstance: 'host', projectRegistration: 'project', agentIncarnation: 'agent',
  partId: 'part', partRevision: 1, generation: 1, revision: 1,
};
const family = 'family' as InstallationRef<'family'>;
const tag = (n: number) => Buffer.alloc(32, n).toString('base64url');
let root: string;
let profile: string;
let independent: string;
let witness: VaultWitness;
const platform = process.platform;

function fixture() {
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  let wrapped = '';
  const backend = new VaultOSKey(profile, {
    isEncryptionAvailable: () => true,
    encryptString(value) { wrapped = value; return Buffer.from('example'); },
    decryptString() { return wrapped; },
  }, () => 'keychain');
  backend.provision(id);
  witness.provision(base);
  const yes = () => true;
  const host: VaultHost = {
    backend, acquire: target => witness.acquire(target),
    reset: yes, verify: yes, replay: yes, reconcileRemoval: yes, restoreFences: yes, reconcile: yes,
    invalidate: yes, invalidateLeases: yes, acknowledge: yes, remove: yes, authorize: yes, refresh: yes,
    use: (_version, value) => Buffer.from('first').equals(value),
  };
  const vault = new InstallationVault(id, host);
  const version = vault.replace(vault.open(), { kind: 'connect', family }, {
    credential: Buffer.from('first'), refresh: Buffer.from('second'),
  });
  return { vault, version, host };
}

describe.skipIf(platform === 'win32')('independent installation witness (requires POSIX permissions)', () => {
  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vault-witness-')));
    profile = path.join(root, 'profile');
    independent = path.join(root, 'ledger');
    for (const dir of [profile, independent]) fs.mkdirSync(dir, { mode: 0o700 });
    witness = new VaultWitness(profile, independent);
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform });
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('requires an independent root and explicit one-time creation', () => {
    expect(() => new VaultWitness(profile, profile)).toThrow();
    expect(() => new VaultWitness(profile, path.join(profile, 'ledger'))).toThrow();
    expect(() => witness.acquire(id)).toThrow();
    witness.provision(base);
    expect(() => witness.provision(base)).toThrow();
    const writer = witness.acquire(id);
    writer.release(true);
    expect(() => writer.replaceSlots('late')).toThrow();
  });

  it('rolls back a partial index insert and rejects stale or regressing CAS', () => {
    witness.provision(base);
    const writer = witness.acquire(id);
    try {
      const before = readHead(writer, id);
      const first: VaultHead = {
        ...before, sequence: 2, family, digest: slotDigest('first'), vaultVersion: 1, refreshTag: tag(2),
      };
      writer.replaceSlots('first');
      writer.advance(before, first, [tag(1), tag(2)]);
      expect(() => writer.advance(before, first, [tag(1), tag(2)])).toThrow();
      expect(() => writer.advance(first, { ...first, sequence: 1 }, [])).toThrow();
      expect(() => writer.advance(first, { ...first, sequence: 3, digest: slotDigest('next') }, [])).toThrow();
      writer.replaceSlots('next');
      const next = { ...first, sequence: 3, generation: 2, revision: 2,
        family: 'next' as InstallationRef<'family'>, vaultVersion: 2, digest: slotDigest('next') };
      expect(() => writer.advance(first, next, [tag(3), tag(2)])).toThrow();
      expect(writer.spent.has(tag(3))).toBe(false);
      expect(writer.spent.size).toBe(2);
      expect(writer.readWitness()).toEqual(first);
      expect(() => verifiedSlots(writer, first)).toThrow();
    } finally {
      writer.release(false);
    }
  });

  it('detects restoration of a valid older slot file after a clean restart', () => {
    const { vault, version, host } = fixture();
    const slots = new VaultSlotStore(profile, id);
    try {
      vault.use(version);
      const old = slots.read();
      vault.replace(version, { kind: 'rotate', family: 'next' as InstallationRef<'family'> }, {
        credential: Buffer.from('third'), refresh: Buffer.from('fourth'),
      });
      vault.close();
      slots.replace(old, () => true);
      const restored = new InstallationVault(id, host);
      try {
        expect(() => restored.open()).toThrow('vault unavailable');
        expect(restored.quarantined).toBe(true);
      } finally {
        restored.close();
      }
    } finally {
      vault.close();
    }
  });

  it('retains all indexed tags across reopen and a durable local denial', () => {
    const { vault, version, host } = fixture();
    vault.close();
    const reopened = new InstallationVault(id, host);
    try {
      expect(reopened.open()).toEqual(version);
      reopened.use(version);
      reopened.deny({ ...version, kind: 'disconnect', transactionId: 'request' as InstallationRef<'transaction'> });
    } finally {
      reopened.close();
    }
    const writer = witness.acquire(id);
    try {
      expect(writer.cleanStart).toBe(true);
      expect(writer.spent.size).toBe(2);
      expect(writer.readWitness()?.journal).toBe('complete');
      expect(writer.readSlots()).toBeNull();
    } finally {
      writer.release(true);
    }
  });
});
