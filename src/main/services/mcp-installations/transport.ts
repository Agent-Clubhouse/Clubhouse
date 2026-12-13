import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { refuse, type PinnedInstallation } from './admission';
import { checkedFor, dataRecord, projectResult, type CheckedArguments, type ProjectedResult, type ToolArguments, type ToolMethod } from './method-policy';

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
  readonly arguments: ToolArguments;
  readonly argumentsJson: string;
  readonly projection: ToolMethod['projection'];
}

export type ServiceFrame =
  | { readonly id: string; readonly kind: 'progress' }
  | { readonly id: string; readonly kind: 'complete'; readonly content: ProjectedResult['content'] };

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

/** Screen the bounded plain text for a literal echo without retaining access.
 * The intended recipient still has to be trusted with the request. It can
 * encode arbitrary information in otherwise legitimate business text.
 */
function checkEcho(text: string, length: number, expected: Buffer, pin: PinnedInstallation, id: string) {
  const refs = [id, pin.binding, pin.family, pin.registration, pin.resource, pin.recipient, pin.launch, pin.session,
    pin.epoch.boot, pin.entry.installationId, pin.entry.agentIncarnation, pin.entry.hostInstance, pin.entry.projectRegistration];
  if (refs.some(ref => text === ref || (ref.length >= 8 && text.includes(ref)))) refuse();
  const bytes = Buffer.from(text);
  for (let i = 0; i + length <= bytes.length; i++) {
    if (timingSafeEqual(expected, digest(bytes.subarray(i, i + length)))) refuse();
  }
}

/** Copy the sole completion on receipt. Only EOF confirms that it was final. */
async function readReply(stream: AsyncIterable<unknown>, id: string, method: ToolMethod, guard: Fence): Promise<ProjectedResult> {
  const reader = stream[Symbol.asyncIterator]();
  let complete: ProjectedResult | undefined;
  let ended = false;
  try {
    for (let i = 0; i < 65; i++) {
      guard();
      const next = await reader.next();
      guard();
      if (next.done) {
        ended = true;
        if (complete) return complete;
        refuse();
      }
      const frame = dataRecord(next.value);
      const keys = Object.keys(frame);
      if (complete || !keys.includes('id') || !keys.includes('kind') || frame.id !== id) refuse();
      if (frame.kind === 'complete' && keys.length === 3 && keys.includes('content')) {
        complete = projectResult(method.projection, frame.content);
      } else if (frame.kind !== 'progress' || keys.length !== 2) refuse();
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
  ports: BrokerPorts, pin: PinnedInstallation, method: ToolMethod, checked: CheckedArguments, signal: AbortSignal, guard: Fence,
  quarantine: () => void,
): Promise<ProjectedResult> {
  try {
    if (!pin.methods.includes(method) || !checkedFor(method, checked)) refuse();
    return await exchangeChecked(ports, pin, method, checked, signal, guard, quarantine);
  } catch {
    // telemetry-exempt: no transport error, reply fragment or vault diagnostic escapes.
    return refuse();
  }
}

async function exchangeChecked(
  ports: BrokerPorts, pin: PinnedInstallation, method: ToolMethod, checked: CheckedArguments, signal: AbortSignal, guard: Fence,
  quarantine: () => void,
): Promise<ProjectedResult> {
  const request: ServiceRequest = Object.freeze({
    method: 'tools/call', id: randomUUID(), tool: method.name, arguments: checked.args,
    argumentsJson: checked.json, projection: method.projection,
  });
  let result: ProjectedResult;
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
    let fingerprint: Buffer;
    let length: number;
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
          length = access.byteLength;
          fingerprint = digest(access);
          const view = Buffer.from(access.buffer, access.byteOffset, access.byteLength);
          if (Buffer.from(checked.json).includes(view)) refuse();
          verifyPeer();
          guard(() => {
            stream = write(request, access, signal, handoff(fingerprint));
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
    result = await readReply(stream, request.id, method, guard);
    guard();
    if (!handoffs || locked) refuse();
    checkEcho(result.content.map(item => item.text).join(''), length, fingerprint, pin, request.id);
  } finally {
    signal.removeEventListener('abort', close);
    close();
    if (!await release) refuse();
  }
  guard();
  return result;
}
