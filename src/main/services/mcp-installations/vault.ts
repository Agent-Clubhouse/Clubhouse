import { createCipheriv, createDecipheriv, createHmac, randomBytes, type KeyObject } from 'node:crypto';
import type { InstallationDenial, InstallationId } from '../../../shared/mcp-installation';
import { recordDenial, type DenialEffects } from './denials';
import { recoverVault, type RecoveryHost } from './recovery';
import {
  matchesVersion, readHead, requireVault, vaultVersion, verifiedSlots, verifyHead,
  type VaultHead, type VaultVersion, type VaultWriter,
} from './rollback';
import { publishRotation, reserveRefresh, successor, type Attempt, type Rotation } from './rotation';

export interface VaultBackend {
  /** Strong requires a verified OS provider and an unlocked, owner-only key. */
  state(): 'strong' | 'locked' | 'weak' | 'basic_text' | 'unknown' | 'unavailable';
  /** Synchronous, stable installation key. Never create a missing key on read. */
  withKey(id: InstallationId, use: (key: KeyObject) => void): void;
}

export interface CredentialInput {
  /** Includes the private binding. The refresh slot is reserved for single-use dispatch. */
  readonly credential: Uint8Array;
  readonly refresh: Uint8Array;
}

type Purpose = keyof CredentialInput;
type Operation = Rotation['kind'] | 'use' | 'begin-refresh';
const stale = Symbol('stale');

export interface VaultHost extends RecoveryHost, DenialEffects {
  acquire(id: InstallationId): VaultWriter;
  backend: VaultBackend;
  /** Check the live owner, review or dispatch lease under this same sequencer. */
  authorize(version: VaultVersion, operation: Operation, proposed?: VaultVersion): boolean;
  /** Fixed broker entry points. Consume synchronously. Buffers expire on return. */
  use(version: VaultVersion, credential: Uint8Array): boolean;
  refresh(version: VaultVersion, attempt: Attempt, refresh: Uint8Array): boolean;
}

function context(version: VaultVersion, purpose: Purpose): Buffer {
  return Buffer.from(JSON.stringify(['mcp-slot-v1', vaultVersion(version), purpose]));
}

function seal(key: Buffer, version: VaultVersion, purpose: Purpose, value: Buffer): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(context(version, purpose));
  return Buffer.concat([nonce, cipher.update(value), cipher.final(), cipher.getAuthTag()]).toString('base64');
}

function consume(
  key: Buffer, version: VaultVersion, purpose: Purpose, slots: string, send: (bytes: Buffer) => void,
): void {
  const bytes = Buffer.from(JSON.parse(slots)[purpose], 'base64');
  requireVault(bytes.length > 28);
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  decipher.setAAD(context(version, purpose));
  decipher.setAuthTag(bytes.subarray(-16));
  const value = decipher.update(bytes.subarray(12, -16));
  try {
    decipher.final();
    send(value);
  } finally {
    value.fill(0);
  }
}

/** One synchronous main-process sequencer per installation. Never wait for a remote reply under it. */
export class InstallationVault {
  #writer: VaultWriter | undefined;
  #head: VaultHead | undefined;
  #busy = false;
  #blocked = true;
  #host: VaultHost;
  #id: InstallationId;

  constructor(id: InstallationId, host: VaultHost) {
    this.#id = id;
    this.#host = host;
  }

  get quarantined(): boolean { return this.#blocked; }

  #run<T>(operation: () => T): T {
    requireVault(!this.#busy);
    this.#busy = true;
    try {
      return operation();
    } catch (error) {
      // A late result cannot close a healthy replacement's gate.
      if (error !== stale) this.#blocked = true;
      throw new Error('vault unavailable');
    } finally {
      this.#busy = false;
    }
  }

  #strong = () => this.#host.backend.state() === 'strong';

  open(): VaultVersion {
    return this.#run(() => {
      requireVault(!this.#writer);
      const writer = this.#writer = this.#host.acquire(this.#id);
      const head = recoverVault(writer, this.#id, this.#host, this.#strong);
      this.#head = head;
      this.#blocked = false;
      return vaultVersion(head);
    });
  }

  close(): void {
    this.#run(() => {
      const writer = this.#writer;
      const clean = !this.#blocked && this.#head?.attempt === null;
      this.#blocked = true;
      this.#writer = undefined;
      this.#head = undefined;
      writer?.release(clean);
    });
  }

  #check(expected: VaultVersion, operation: Operation, proposed?: VaultVersion) {
    const writer = this.#writer;
    const head = this.#head;
    requireVault(!this.#blocked && !!writer && !!head);
    if (!matchesVersion(head, expected)) throw stale;
    requireVault(this.#host.authorize(vaultVersion(head), operation, proposed));
    requireVault(this.#strong());
    verifyHead(writer, head);
    return { writer, head };
  }

  #withKey(work: (key: Buffer, master: KeyObject) => void): void {
    let active = true;
    let completed = false;
    try {
      this.#host.backend.withKey(this.#id, master => {
        requireVault(active && master.type === 'secret' && master.symmetricKeySize >= 32);
        active = false;
        requireVault(this.#strong());
        const key = createHmac('sha256', master).update('mcp-encryption-v1').digest();
        try {
          work(key, master);
          completed = true;
        } finally {
          key.fill(0);
        }
      });
    } finally {
      active = false;
    }
    requireVault(completed && this.#strong());
  }

  replace(expected: VaultVersion, change: Rotation, input: CredentialInput): VaultVersion {
    return this.#run(() => {
      const proposal: Rotation = { ...change };
      const { writer, head } = this.#check(expected, proposal.kind);
      if (proposal.kind === 'refresh' && proposal.attempt !== head.attempt) throw stale;
      const next = vaultVersion(successor(head, proposal));
      let credential: Buffer;
      let refresh: Buffer;
      try {
        credential = Buffer.from(input.credential);
        refresh = Buffer.from(input.refresh);
        requireVault(credential.length > 0 && refresh.length > 0);
        this.#withKey((key, master) => {
          const slots = JSON.stringify({
            credential: seal(key, next, 'credential', credential),
            refresh: seal(key, next, 'refresh', refresh),
          });
          const tags = [credential, refresh].map(value =>
            createHmac('sha256', master).update('mcp-reuse-v1').update(value).digest('hex'));
          this.#check(head, proposal.kind, next);
          this.#head = publishRotation(writer, head, next, { slots, tags }, this.#strong);
        });
      } finally {
        credential?.fill(0);
        refresh?.fill(0);
      }
      return vaultVersion(next);
    });
  }

  use(expected: VaultVersion): void {
    this.#run(() => {
      const { head, writer } = this.#check(expected, 'use');
      if (head.journal !== 'clean' || head.attempt !== null || head.digest === null) throw stale;
      this.#dispatch(writer, head, 'credential');
    });
  }

  beginRefresh(expected: VaultVersion): Attempt {
    return this.#run(() => {
      const { head, writer } = this.#check(expected, 'begin-refresh');
      if (head.attempt !== null) return head.attempt;
      const reserved = this.#head = reserveRefresh(writer, head, expected);
      requireVault(!!reserved.attempt);
      this.#dispatch(writer, reserved, 'refresh');
      return reserved.attempt;
    });
  }

  #dispatch(writer: VaultWriter, head: VaultHead, purpose: Purpose): void {
    const version = vaultVersion(head);
    this.#withKey(key => {
      const slots = verifiedSlots(writer, head);
      requireVault(slots !== null);
      consume(key, version, purpose, slots, bytes => {
        this.#check(head, purpose === 'credential' ? 'use' : 'begin-refresh');
        if (purpose === 'credential') {
          requireVault(this.#host.use(version, bytes));
        } else {
          requireVault(!!head.attempt && this.#host.refresh(version, head.attempt, bytes));
        }
      });
    });
    verifyHead(writer, head);
  }

  /** Available even after backend failure. No key access or remote effect. */
  deny(request: InstallationDenial): VaultVersion {
    return this.#run(() => {
      const wasBlocked = this.#blocked;
      this.#blocked = true;
      const writer = this.#writer;
      requireVault(!!writer);
      const head = readHead(writer, this.#id);
      this.#head = recordDenial(writer, head, request, this.#host);
      this.#blocked = wasBlocked;
      return vaultVersion(this.#head);
    });
  }
}
