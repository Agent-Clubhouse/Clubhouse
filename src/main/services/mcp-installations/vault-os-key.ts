import { createHmac, createSecretKey, randomBytes, timingSafeEqual, type KeyObject } from 'node:crypto';
import type { SafeStorage } from 'electron';
import type { InstallationId } from '../../../shared/mcp-installation';
import { requireVault } from './rollback';
import type { VaultBackend } from './vault';
import { installationName, storage, VaultSlotStore } from './vault-slot-store';

type Provider = Pick<SafeStorage, 'isEncryptionAvailable' | 'encryptString' | 'decryptString'>
  & Partial<Pick<SafeStorage, 'getSelectedStorageBackend'>>;
type State = ReturnType<VaultBackend['state']>;
type Evidence = 'keychain' | 'linux' | Exclude<State, 'strong'>;

function binding(id: InstallationId, master: Buffer): Buffer {
  return createHmac('sha256', master).update('mcp-key-v1').update(installationName(id)).digest();
}

/** Main supplies Electron safeStorage and an independent live provider/lock check.
 * Only a verified macOS Keychain configuration is enabled. No fallback provider.
 * safeStorage's string API passes the base64 key through immutable JS strings.
 * The working buffers are erased, but those strings cannot be zeroed. */
export class VaultOSKey implements VaultBackend {
  constructor(
    private readonly userData: string,
    private readonly provider: Provider,
    private readonly evidence: () => Evidence,
  ) {}

  state(): State {
    try {
      const proof = this.evidence();
      if (proof === 'linux') {
        const selected = this.provider.getSelectedStorageBackend?.();
        if (selected === 'basic_text') return 'basic_text';
        return 'unknown';
      }
      if (proof === 'weak' || proof === 'locked' || proof === 'basic_text' || proof === 'unavailable') return proof;
      if (proof !== 'keychain' || process.platform !== 'darwin') return 'unknown';
      return this.provider.isEncryptionAvailable() === true ? 'strong' : 'unavailable';
    } catch { // telemetry-exempt: provider diagnostics stay inside the key adapter
      return 'unavailable';
    }
  }

  /** Explicit first provisioning only. A missing key on an existing installation requires recovery. */
  provision(id: InstallationId): void {
    storage(() => {
      requireVault(this.state() === 'strong');
      const file = new VaultSlotStore(this.userData, id, 'key');
      requireVault(file.read() === null);
      const master = randomBytes(32);
      const envelope = Buffer.concat([master, binding(id, master)]);
      try {
        const wrapped = this.provider.encryptString(envelope.toString('base64'));
        requireVault(Buffer.isBuffer(wrapped) && wrapped.length > 0 && this.state() === 'strong');
        requireVault(this.provider.decryptString(wrapped) === envelope.toString('base64'));
        requireVault(file.replace(wrapped.toString('base64'), () => this.state() === 'strong'));
      } finally {
        master.fill(0);
        envelope.fill(0);
      }
    });
  }

  withKey(id: InstallationId, use: (key: KeyObject) => void): void {
    // Preserve the vault's own refusal signals across the callback boundary.
    const key = storage(() => {
      requireVault(this.state() === 'strong');
      const saved = new VaultSlotStore(this.userData, id, 'key').read();
      requireVault(saved !== null);
      const wrapped = Buffer.from(saved, 'base64');
      requireVault(wrapped.toString('base64') === saved && this.state() === 'strong');
      const plaintext = this.provider.decryptString(wrapped);
      const bytes = Buffer.from(plaintext, 'base64');
      try {
        requireVault(bytes.length === 64 && bytes.toString('base64') === plaintext);
        const master = bytes.subarray(0, 32);
        requireVault(timingSafeEqual(bytes.subarray(32), binding(id, master)) && this.state() === 'strong');
        return createSecretKey(master);
      } finally {
        bytes.fill(0);
      }
    });
    use(key);
  }
}
