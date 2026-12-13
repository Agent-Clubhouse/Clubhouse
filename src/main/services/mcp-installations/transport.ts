import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { refuse, type PinnedInstallation } from './admission';

export interface VaultPort {
  /** Initial read for signing. Discard the callback on every exit. */
  withAccess(pin: PinnedInstallation, signal: AbortSignal, consume: (access: Uint8Array) => void): Promise<void>;
  /** Synchronously deliver a fresh buffer under the same pinned version. */
  use(pin: PinnedInstallation, consume: (access: Uint8Array) => void): void;
}

export interface ServiceRequest {
  readonly id: string;
  readonly method: 'tools/call';
  readonly tool: string;
}

/** Preparation verifies the actual peer without disclosing authorization.
 * close must confirm release. Uncertain release blocks another connection.
 */
export interface PreparedCall {
  readonly recipient: PinnedInstallation['recipient'];
  readonly resource: PinnedInstallation['resource'];
  readonly registration: PinnedInstallation['registration'];
  /** Signing may keep only the digest, with no access retained past write's synchronous return.
   * Dispatch exclusively through guard. Consume its fresh buffer synchronously.
   * No redirects or retries except one verified unprocessed nonce challenge.
   */
  write(request: ServiceRequest, access: Uint8Array, signal: AbortSignal, guard: Guard): AsyncIterable<unknown>;
  close(): Promise<void>;
}

export interface AuthorityPort {
  /** Require live, verified installation identity, current scope and access. */
  active(pin: PinnedInstallation): boolean;
  prepare(pin: PinnedInstallation, signal: AbortSignal): Promise<PreparedCall>;
}

export interface BrokerPorts {
  readonly vault: VaultPort;
  readonly authority: AuthorityPort;
}

export type Guard = (effect: (access: Uint8Array) => void) => void;
type Fence = (effect?: () => void) => void;

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest();

/** Only accept a bounded sequence of matched acknowledgements. Never forward
 * free-form data, remote diagnostics or progress to the SDK.
 */
async function readReply(stream: AsyncIterable<unknown>, id: string, guard: Fence): Promise<void> {
  const reader = stream[Symbol.asyncIterator]();
  let complete = false;
  let ended = false;
  try {
    for (let i = 0; i < 65; i++) {
      guard();
      const next = await reader.next();
      guard();
      if (next.done) {
        ended = true;
        if (complete) return;
        refuse();
      }
      const frame = next.value as Record<string, unknown>;
      if (complete || !frame || typeof frame !== 'object' || Array.isArray(frame)
        || Reflect.ownKeys(frame).length !== 2 || !Object.prototype.hasOwnProperty.call(frame, 'id')
        || !Object.prototype.hasOwnProperty.call(frame, 'kind')
        || frame.id !== id) refuse();
      if (frame.kind === 'complete') complete = true;
      else if (frame.kind !== 'progress') refuse();
    }
    refuse();
  } finally {
    if (!ended) await reader.return?.();
  }
}

/** A local fence can suppress completion. Once handed off, an operation can
 * still take effect. The service must check its own policy at commit.
 */
export async function exchange(
  ports: BrokerPorts, pin: PinnedInstallation, tool: string, signal: AbortSignal, guard: Fence,
  quarantine: () => void,
): Promise<void> {
  const request: ServiceRequest = Object.freeze({ method: 'tools/call', id: randomUUID(), tool });
  guard();
  const call = await ports.authority.prepare(pin, signal);
  let release: Promise<boolean> | undefined;
  const close = () => {
    release ??= Promise.resolve().then(() => call.close()).then(() => true, () => {
      quarantine();
      return false;
    });
  };
  signal.addEventListener('abort', close, { once: true });
  try {
    guard();
    const write = call.write.bind(call);
    const verifyPeer = () => {
      if (call.recipient !== pin.recipient || call.resource !== pin.resource
        || call.registration !== pin.registration) refuse();
    };
    verifyPeer();
    let stream: AsyncIterable<unknown> | undefined;
    let spent = false;
    let accepting = true;
    let handoffs = 0;
    let locked = false;
    const handoff = (expected: Buffer): Guard => effect => {
      if (locked || release || handoffs >= 2) refuse();
      // Reentry and an ambiguous handoff both preclude another attempt.
      locked = true;
      verifyPeer();
      guard(() => {
        let waiting = true;
        let delivered = false;
        try {
          ports.vault.use(pin, fresh => {
            try {
              if (!waiting) refuse();
              waiting = false;
              if (!timingSafeEqual(expected, digest(fresh))) refuse();
              verifyPeer();
              guard(() => {
                if (release) refuse();
                effect(fresh);
                delivered = true;
              });
            } finally {
              fresh.fill(0);
            }
          });
        } finally {
          waiting = false;
        }
        if (!delivered) refuse();
      });
      handoffs++;
      locked = false;
    };
    guard();
    try {
      await ports.vault.withAccess(pin, signal, access => {
        try {
          if (!accepting || spent || !access.byteLength) refuse();
          spent = true;
          verifyPeer();
          guard(() => {
            stream = write(request, access, signal, handoff(digest(access)));
          });
        } finally {
          access.fill(0);
        }
      });
    } finally {
      accepting = false;
    }
    guard();
    if (!stream) refuse();
    await readReply(stream, request.id, guard);
    guard();
    if (!handoffs || locked) refuse();
  } finally {
    signal.removeEventListener('abort', close);
    close();
    if (!await release) refuse();
  }
  guard();
}
