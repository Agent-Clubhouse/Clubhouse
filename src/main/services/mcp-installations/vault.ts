import { createCipheriv, createDecipheriv, createHmac, randomBytes, type KeyObject } from 'node:crypto';
import type { InstallationDenial, InstallationId } from '../../../shared/mcp-installation';
import { denialIntent, recordDenial, type DenialEffects } from './denials';
import { recoverVault, type RecoveryHost } from './recovery';
import {
  advance, matchesVersion, readHead, requireVault, vaultVersion, verifiedSlots, verifyHead,
  type VaultHead, type VaultVersion, type VaultWriter,
} from './rollback';
import { publishRotation, reserveRefresh, successor, type Attempt, type Rotation } from './rotation';

export interface VaultBackend {
  /** Strong requires a verified OS provider and an unlocked, owner-only key. */
  state(): 'strong' | 'locked' | 'weak' | 'basic_text' | 'unknown' | 'unavailable';
  /** Synchronous, stable installation key. Never create a missing key on read. */
  withKey(id: InstallationId, use: (key: KeyObject) => void): void;
}

/** Ownership transfers on submission. Both buffers are erased on success or refusal. */
export interface CredentialInput {
  /** Includes the private binding. The refresh slot is reserved for single-use dispatch. */
  readonly credential: Uint8Array;
  /** Only rotating refresh tokens are supported. Returning the same token
   * refuses the exchange with refresh_not_rotated and requires a fresh family. */
  readonly refresh: Uint8Array;
}

export class RefreshNotRotatedError extends Error {
  readonly code = 'refresh_not_rotated';
  constructor() { super('refresh_not_rotated'); }
}

type Purpose = keyof CredentialInput;
type Dispatch = 'use' | 'begin-refresh' | 'retry-refresh-nonce';
type Operation = Rotation['kind'] | Dispatch;
const stale = Symbol('stale');
const notRotated = Symbol('refresh_not_rotated');

export interface VaultHost extends RecoveryHost, DenialEffects {
  acquire(id: InstallationId): VaultWriter;
  backend: VaultBackend;
  /** Check the live owner, review or dispatch lease under this same sequencer. */
  authorize(version: VaultVersion, operation: Operation, proposed?: VaultVersion): boolean;
  /** Additional synchronous check of the host entry point's already authorized intent. */
  authorizeDenial?(request: InstallationDenial): boolean;
  invalidateLeases(id: InstallationId): boolean;
  /** Fixed broker entry points. Consume synchronously. Buffers expire on return. */
  use(version: VaultVersion, credential: Uint8Array): boolean;
  refresh(version: VaultVersion, attempt: Attempt, refresh: Uint8Array): boolean;
  /** Consume the authenticated, unprocessed DPoP nonce challenge for this
   * live request under the transport fence. Absence disables redelivery. */
  consumeRefreshNonceChallenge?(version: VaultVersion, attempt: Attempt): boolean;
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
  #denyOnly = false;
  // An unfinished durable reservation is fenced on boot. No retry survives it.
  #refresh: { attempt: Attempt; signal?: AbortSignal; retried: boolean } | undefined;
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
      if (error === notRotated) throw new RefreshNotRotatedError();
      // A late result cannot close a healthy replacement's gate.
      if (error !== stale) this.#blocked = true;
      throw new Error('vault unavailable');
    } finally {
      this.#busy = false;
    }
  }

  #backendAvailable(): boolean {
    if (this.#host.backend.state() === 'strong') return true;
    requireVault(this.#host.invalidateLeases(this.#id));
    return false;
  }

  #strong = (written = false) => {
    if (this.#backendAvailable()) return true;
    // Only an intact, unchanged snapshot can be released cleanly on lock.
    requireVault(!written && !!this.#head && !!this.#writer && this.#head.attempt === null);
    verifyHead(this.#writer, this.#head);
    throw stale;
  };

  open(): VaultVersion {
    return this.#run(() => {
      if (this.#writer) {
        if (!this.#denyOnly || this.#blocked || !this.#head) throw stale;
        verifyHead(this.#writer, this.#head);
        this.#release();
      }
      const writer = this.#writer = this.#host.acquire(this.#id);
      const head = recoverVault(writer, this.#id, this.#host);
      const available = this.#backendAvailable();
      verifyHead(writer, head);
      this.#blocked = false;
      this.#head = head;
      // A verified journal can accept local denials even while keys are locked.
      this.#denyOnly = !available;
      if (this.#denyOnly) throw stale;
      return vaultVersion(head);
    });
  }

  #release(): void {
    const writer = this.#writer;
    const clean = !this.#blocked && this.#head?.attempt === null;
    this.#blocked = true;
    this.#denyOnly = false;
    this.#refresh = undefined;
    this.#writer = undefined;
    this.#head = undefined;
    writer?.release(clean);
  }

  close(): void {
    this.#run(() => this.#release());
  }

  #check(expected: VaultVersion, operation: Operation, proposed?: VaultVersion) {
    const writer = this.#writer;
    const head = this.#head;
    if (!writer || this.#denyOnly) throw stale;
    requireVault(!this.#blocked && !!head);
    if (!matchesVersion(head, expected)) throw stale;
    const authorized = this.#host.authorize(vaultVersion(head), operation, proposed);
    if (authorized === false && head.attempt === null) {
      verifyHead(writer, head);
      throw stale;
    }
    requireVault(authorized);
    requireVault(this.#strong());
    verifyHead(writer, head);
    return { writer, head };
  }

  #withKey(work: (key: Buffer, master: KeyObject) => void): void {
    const before = this.#head;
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
    requireVault(completed && this.#strong(before !== this.#head));
  }

  replace(expected: VaultVersion, change: Rotation, input: CredentialInput): VaultVersion {
    if (this.#busy) {
      input.credential.fill(0);
      input.refresh.fill(0);
      throw new Error('vault unavailable');
    }
    return this.#run(() => {
      const { credential: source, refresh: token } = input;
      let credential: Buffer;
      let refresh: Buffer;
      try {
        const proposal: Rotation = { ...change };
        const { writer, head } = this.#check(expected, proposal.kind);
        if (proposal.kind === 'refresh' && proposal.attempt !== head.attempt) throw stale;
        const next = vaultVersion(successor(head, proposal));
        credential = Buffer.from(source);
        refresh = Buffer.from(token);
        requireVault(credential.length > 0 && refresh.length > 0);
        this.#withKey((key, master) => {
          const tags = [credential, refresh].map(value =>
            createHmac('sha256', master).update('mcp-reuse-v1').update(value).digest('base64url'));
          this.#check(head, proposal.kind, next);
          if (proposal.kind === 'refresh' && tags[1] === head.refreshTag) {
            // Resolve the reservation without ever making the spent pair usable again.
            verifiedSlots(writer, head);
            requireVault(this.#host.invalidateLeases(this.#id));
            this.#head = advance(writer, head, { attempt: null, refreshRejected: true });
            return;
          }
          const slots = JSON.stringify({
            credential: seal(key, next, 'credential', credential),
            refresh: seal(key, next, 'refresh', refresh),
          });
          this.#head = publishRotation(writer, head, next, { slots, tags }, this.#strong);
        });
        this.#refresh = undefined;
        if (this.#head?.refreshRejected) throw notRotated;
        return next;
      } finally {
        credential?.fill(0);
        refresh?.fill(0);
        source.fill(0);
        token.fill(0);
      }
    });
  }

  use(expected: VaultVersion): void {
    this.#run(() => {
      const { head, writer } = this.#check(expected, 'use');
      if (head.refreshRejected) throw notRotated;
      if (head.journal !== 'clean' || head.attempt !== null || head.digest === null) throw stale;
      this.#dispatch(writer, head, 'use');
    });
  }

  beginRefresh(expected: VaultVersion, signal?: AbortSignal): Attempt {
    return this.#run(() => {
      const { head, writer } = this.#check(expected, 'begin-refresh');
      if (signal?.aborted) throw stale;
      if (head.refreshRejected) throw notRotated;
      if (head.attempt !== null) return head.attempt;
      const reserved = this.#head = reserveRefresh(writer, head, expected);
      requireVault(!!reserved.attempt);
      this.#refresh = { attempt: reserved.attempt, signal, retried: false };
      this.#dispatch(writer, reserved, 'begin-refresh');
      return reserved.attempt;
    });
  }

  retryRefreshNonce(expected: VaultVersion, attempt: Attempt): void {
    this.#run(() => {
      const pending = this.#refresh;
      if (!pending || pending.attempt !== attempt || pending.retried || pending.signal?.aborted) throw stale;
      const { head, writer } = this.#check(expected, 'retry-refresh-nonce');
      if (head.attempt !== attempt || head.journal !== 'clean'
        || this.#host.consumeRefreshNonceChallenge?.(vaultVersion(head), attempt) !== true) throw stale;
      pending.retried = true;
      this.#dispatch(writer, head, 'retry-refresh-nonce');
    });
  }

  #dispatch(writer: VaultWriter, head: VaultHead, operation: Dispatch): void {
    const purpose = operation === 'use' ? 'credential' : 'refresh';
    const version = vaultVersion(head);
    this.#withKey(key => {
      const slots = verifiedSlots(writer, head);
      requireVault(slots !== null);
      consume(key, version, purpose, slots, bytes => {
        this.#check(head, operation);
        if (purpose === 'credential') {
          requireVault(this.#host.use(version, bytes));
        } else {
          // Cancellation stops further sends. A reply already in flight still
          // needs the live lease and exact reservation to publish its successor.
          if (this.#refresh?.signal?.aborted) throw stale;
          requireVault(!!head.attempt && this.#host.refresh(version, head.attempt, bytes));
        }
      });
    });
    verifyHead(writer, head);
  }

  /**
   * The host entry point MUST verify authorized intent for this exact local
   * effect before invoking deny. An open writer can deny even after key lock.
   */
  deny(request: InstallationDenial): VaultVersion {
    return this.#run(() => {
      const writer = this.#writer;
      if (!writer) throw stale;
      const intent = denialIntent(request);
      if (this.#host.authorizeDenial && this.#host.authorizeDenial(intent) !== true) throw stale;
      const wasBlocked = this.#blocked;
      this.#blocked = true;
      this.#refresh = undefined;
      const head = readHead(writer, this.#id);
      this.#head = recordDenial(writer, head, intent, this.#host);
      this.#blocked = wasBlocked;
      return vaultVersion(this.#head);
    });
  }
}
