import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { refuse, type PinnedInstallation } from './admission';
import { isRandomId, snapshotBinding, type Binding } from './host-entry';
import type { AccessHost, InstallationIdentity } from './identity';
import {
  bounded, capture, fenced, lifetime, live, sameLease,
  type FamilyKey, type Operation, type Transport,
} from './oauth';
import type { AuthorityPort, Guard, PreparedCall, ServiceRequest } from './transport';

/** Resolved only by the host from the reviewed references. The host owns the
 * identity and key for this binding and invalidates them on authority changes. */
export interface ServiceRoute extends Pick<PinnedInstallation, 'recipient' | 'resource' | 'registration' | 'binding'> {
  readonly target: Binding;
  readonly host: Omit<AccessHost, 'withAccess'>;
  readonly identity: Pick<InstallationIdentity, 'status' | 'invalidate'>;
}

type Resolve = (pin: PinnedInstallation) => ServiceRoute | undefined;
type Send = (url: string, init: RequestInit) => Promise<Response>;
type Reply = Awaited<ReturnType<Transport['post']>>;

// Stateless tools/call only. No initialize, session, Origin, redirects or
// notifications. Advertise both HTTP types but accept only a single JSON reply.
const protocol = '2025-11-25';
const failed = { status: 0, outcome: 'failed' } as const;
const releaseFailed = new Error('Installation unavailable');

function checked(resolve: Resolve, pin: PinnedInstallation) {
  const route = resolve(pin);
  if (!route || route.binding !== pin.binding || route.recipient !== pin.recipient
    || route.resource !== pin.resource || route.registration !== pin.registration) refuse();
  const { host, identity } = route;
  const target = snapshotBinding(route.target);
  const lease = capture(host, target);
  if (lease.launch !== pin.launch || lease.revision !== pin.entry.revision
    || lease.generation !== pin.entry.generation || lease.installationId !== pin.entry.installationId
    || host.current(target) !== true || identity.status().identity !== 'match' || !sameLease(host, lease)) refuse();
  return { target, host, identity, lease };
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Refuse ambiguous members, including duplicate names collapsed by JSON.parse.
function parse(text: string) {
  let members = 0;
  const body: unknown = JSON.parse(text, (_name, value: unknown) => {
    if (object(value)) members += Object.keys(value).length;
    return value;
  });
  if (!object(body) || text.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length !== members + 1) refuse();
  return body;
}

async function readBody(op: Operation, response: Response, endpoint: string) {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let ended = false;
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let size = 0;
  let text = '';
  try {
    const { headers, status } = response;
    if (!live(op) || response.redirected !== false || response.url !== endpoint
      || (status !== 200 && status !== 401) || headers.has('location') || headers.has('mcp-session-id')
      || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(headers.get('content-type') ?? '')) refuse();
    reader = response.body?.getReader();
    if (!reader) refuse();
    for (let i = 0; i < 256; i++) {
      if (!live(op)) refuse();
      const chunk = await bounded(op.signal, reader.read());
      if (!live(op)) refuse();
      if (chunk.done) {
        ended = true;
        return { status, headers, body: parse(text + decoder.decode()) };
      }
      size += chunk.value.byteLength;
      if (size > 65536) refuse();
      text += decoder.decode(chunk.value, { stream: true });
    }
    refuse();
  } catch {
    // telemetry-exempt: discard HTTP and decoding diagnostics.
    // Refusal can precede reader acquisition. Releasing the lock alone
    // leaves an unfinished response producing data.
    try {
      if (!ended) {
        const cancelled = reader ? reader.cancel() : response.body?.cancel();
        if (cancelled) await bounded(AbortSignal.timeout(1_000), cancelled);
      }
    } catch {
      // telemetry-exempt: propagate only the need for quarantine.
      throw releaseFailed;
    }
    refuse();
  } finally {
    reader?.releaseLock();
  }
}

// Include terminal second challenges in the key's replay window too.
const challenges = new WeakMap<FamilyKey, Map<string, number>>();
function fresh(key: FamilyKey, nonce: string, now: number): boolean {
  const seen = challenges.get(key) ?? new Map<string, number>();
  for (const [id, until] of seen) if (until <= now) seen.delete(id);
  if (seen.has(nonce) || seen.size >= 256) return false;
  seen.set(nonce, now + 60);
  challenges.set(key, seen);
  return true;
}

async function responseFor(
  op: Operation, route: ReturnType<typeof checked>, key: FamilyKey, id: string, pending: Promise<Response>,
): Promise<Reply> {
  const response = await pending;
  const { status, headers, body } = await readBody(op, response, route.target.pins.resource);
  if (!live(op)) return failed;
  const auth = headers.get('www-authenticate');
  const nonce = headers.get('dpop-nonce');
  if (status === 401) {
    if (Object.keys(body).length !== 1) return failed;
    if (auth === 'DPoP error="invalid_token"' && body.error === 'invalid_token' && nonce === null) {
      // This cannot distinguish expiry from revocation. Recovery and fresh
      // attestation belong to the host, never replay this invocation.
      fenced(op, () => route.identity.invalidate());
      return failed;
    }
    // Only this complete challenge guarantees the service did not dispatch.
    if (auth !== 'DPoP error="use_dpop_nonce"' || body.error !== 'use_dpop_nonce' || !isRandomId(nonce)
      || !fresh(key, nonce, op.now())) return failed;
    return { status, outcome: 'use_dpop_nonce', nonce, processed: false };
  }
  const { result } = body;
  if (auth !== null || nonce !== null || Object.keys(body).length !== 3 || body.jsonrpc !== '2.0' || body.id !== id
    || !object(result) || !Array.isArray(result.content) || ('isError' in result && result.isError !== false)) return failed;
  // Never deliver service content or diagnostics to the broker.
  return { status, outcome: 'success', deliver: accept => accept(id) };
}

function prepare(resolve: Resolve, pin: PinnedInstallation, signal: AbortSignal, send: Send): PreparedCall {
  const route = checked(resolve, pin);
  const { target, host, identity, lease } = route;
  const close = new AbortController();
  const lifetimeSignal = lifetime(host, AbortSignal.any([signal, close.signal, AbortSignal.timeout(30_000)]));
  const deadline = host.now() + 30;
  if (!Number.isSafeInteger(deadline) || lifetimeSignal.aborted) refuse();
  let spent = false;
  let uncertain = false;
  let pending: Promise<Reply> | undefined;

  async function* run(request: ServiceRequest, ath: string, guard: Guard) {
    let used = false;
    const current = () => {
      const next = checked(resolve, pin);
      return next.host === host && next.identity === identity && isDeepStrictEqual(next.target, target);
    };
    try {
      const { id, tool } = request;
      const body = JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: tool, arguments: {} } });
      let complete = false;
      if (lifetimeSignal.aborted || !current() || !sameLease(host, lease) || host.now() >= deadline) refuse();
      await bounded(lifetimeSignal, host.useKey(target, async key => {
        if (used || key.jkt !== target.jkt) refuse();
        used = true;
        let accepted = false;
        let permitted = true;
        let handingOff = false;
        const transport: Transport = {
          jwks: () => refuse(),
          post(signed, abort) {
            if (!handingOff || signed.endpoint !== target.pins.resource || signed.body !== body
              || !signed.authorization || abort !== lifetimeSignal) refuse();
            handingOff = false;
            const init: RequestInit = {
              method: 'POST', body, signal: abort, redirect: 'error', credentials: 'omit', cache: 'no-store',
              headers: {
                'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
                'MCP-Protocol-Version': protocol, Authorization: signed.authorization, DPoP: signed.dpop,
              },
            };
            // Both writers are held through fetch handoff. Retirement can
            // suppress delivery but cannot recall a request already sent.
            if (!live(op)) refuse();
            const first = !pending;
            pending = responseFor(op, route, key, id, send(signed.endpoint, init)).then(reply => {
              if (!live(op)) return failed;
              // Only a verified, unprocessed first challenge can authorize
              // one more synchronous vault handoff for this request.
              permitted = first && reply.outcome === 'use_dpop_nonce' && reply.processed === false;
              return reply;
            }).catch(reason => {
              if (reason === releaseFailed) uncertain = true;
              return failed;
            });
            return pending;
          },
        };
        const op: Operation = {
          lease, current, deadline, signal: lifetimeSignal, now: () => host.now(),
          host: {
            lease: () => host.lease(), now: () => host.now(), shutdown: host.shutdown,
            write: (expected, effect) => host.write(expected, () => effect(transport)),
          },
        };
        if (!live(op)) refuse();
        const sent = await key.send(op, {
          kind: 'resource', target, ath, body,
          withAccess(use) {
            if (!permitted || !live(op)) refuse();
            permitted = false;
            guard(bytes => {
              if (!live(op)) refuse();
              handingOff = true;
              try {
                use(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8'));
              } finally {
                handingOff = false;
              }
            });
          },
        }, value => { accepted = value === id; });
        if (!live(op) || !sent || !accepted) refuse();
        complete = true;
      }));
      if (!complete || lifetimeSignal.aborted || !current() || !sameLease(host, lease) || host.now() >= deadline) refuse();
      yield { id, kind: 'complete' };
    } catch {
      // telemetry-exempt: signer, HTTP and host failures can include credentials.
      refuse();
    }
  }

  return Object.freeze({
    recipient: pin.recipient, resource: pin.resource, registration: pin.registration,
    write(request: ServiceRequest, bytes: Uint8Array, caller: AbortSignal, guard: Guard) {
      if (spent || caller !== signal || lifetimeSignal.aborted || !pin.tools.includes(request.tool)) refuse();
      spent = true;
      return run(request, createHash('sha256').update(bytes).digest('base64url'), guard);
    },
    async close() {
      close.abort();
      // An unresponsive HTTP implementation must quarantine the connection.
      if (pending) await bounded(AbortSignal.timeout(1_000), pending).catch(refuse);
      if (uncertain) refuse();
    },
  });
}

export function createServiceTransport(resolve: Resolve, send: Send = fetch): AuthorityPort {
  return {
    active(pin) {
      try {
        checked(resolve, pin);
        return true;
      } catch {
        // telemetry-exempt: never surface identity or binding details.
        return false;
      }
    },
    async prepare(pin, signal) {
      try {
        return prepare(resolve, pin, signal, send);
      } catch {
        // telemetry-exempt: suppress all host diagnostics.
        refuse();
      }
    },
  };
}
