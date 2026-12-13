import { createHash, webcrypto } from 'node:crypto';
import type { Registration, ServiceVerifier } from './attestation';
import type { InstallationId } from '../../../shared/mcp-installation';
import {
  isRandomId, randomId, REGISTERED_REDIRECT, snapshotBinding, snapshotTarget, TYPES, withLoopback,
  type Binding, type Loopback, type Target,
} from './host-entry';

type Fields = Readonly<Record<string, unknown>>;
export interface ServiceRequest {
  readonly endpoint: string;
  readonly method: 'POST';
  readonly dpop: string;
  readonly authorization?: string;
  /** Encode both token grants as application/x-www-form-urlencoded, retaining resource. */
  readonly body: Fields | string;
}

/** The transport classifies only authenticated, unambiguous service responses.
 * A nonce challenge means the service guarantees the operation was not processed.
 * These methods perform the actual send synchronously before returning the
 * response promise. No deferred write, redirect, internal retry or raw logging.
 * Hand off a successful response exactly once inside the publication fence.
 */
export interface Transport {
  post(request: ServiceRequest, signal: AbortSignal): Promise<
    | { status: number; outcome: 'success'; deliver(accept: (body: unknown) => void): void }
    | { status: number; outcome: 'use_dpop_nonce'; nonce: string; processed: false }
    | { status: number; outcome: 'temporarily_unavailable'; processed: false }
    | { status: number; outcome: 'failed' | 'replay-cache-full' }
  >;
  jwks(endpoint: string, signal: AbortSignal): Promise<string>;
}

export interface AuthorityLease {
  readonly installationId: InstallationId;
  readonly launch: string;
  readonly generation: number;
  readonly revision: number;
}

export interface AuthorityHost {
  /** Always resolve the live lease. A restart or replacement must change the launch ID. */
  lease(): AuthorityLease | undefined;
  /** The host serializes this synchronous turn with retirement, including the actual send or commit.
   * Never hold the writer while awaiting the result. A sent request cannot be recalled here.
   * Remote effects still require the service's own commit fence. */
  write<T>(lease: AuthorityLease, effect: (transport: Transport) => T): T;
  readonly shutdown?: AbortSignal;
  /** Trusted seconds since the Unix epoch. */
  now(): number;
}

export interface Operation {
  readonly host: AuthorityHost;
  readonly lease: AuthorityLease;
  now(): number;
  /** Must include lifecycle, grant, generation, endpoint, storage and denial checks. */
  current(): boolean;
  readonly signal: AbortSignal;
  readonly deadline: number;
}

export function capture(host: AuthorityHost, target: Target): AuthorityLease {
  const lease = host.lease();
  if (!lease || lease.installationId !== target.installationId || lease.generation !== target.generation
    || !lease.launch || !Number.isSafeInteger(lease.revision) || lease.revision < 1) throw new Error('invalid-lease');
  return Object.freeze({ ...lease });
}

export function sameLease(host: AuthorityHost, expected: AuthorityLease): boolean {
  const actual = host.lease();
  return !host.shutdown?.aborted && actual?.installationId === expected.installationId
    && actual.launch === expected.launch && actual.generation === expected.generation && actual.revision === expected.revision;
}

export function live(op: Operation): boolean {
  const now = op.now();
  return !op.signal.aborted && Number.isSafeInteger(now) && now > 0 && now < op.deadline
    && op.current() === true && sameLease(op.host, op.lease);
}

export function fenced<T>(op: Operation, effect: (transport: Transport) => T): T {
  let open = true;
  try {
    return op.host.write(op.lease, transport => {
      if (!open || !live(op)) throw new Error('stale-lease');
      open = false;
      return effect(transport);
    });
  } finally {
    open = false;
  }
}

/** Stop waiting on shutdown or timeout even if an adapter ignores cancellation.
 * A resumed continuation still needs its own lease check. */
export async function bounded<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  let cancel!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => reject(new Error('cancelled'));
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
  });
  try {
    return await Promise.race([work, cancelled]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export function lifetime(host: AuthorityHost, timeout: AbortSignal): AbortSignal {
  return host.shutdown ? AbortSignal.any([timeout, host.shutdown]) : timeout;
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}

function encode(value: Fields): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

/** Valid only inside the synchronous delivery for this challenged token request. */
export interface RefreshNonceRetry {
  consume(): boolean;
}

type Post =
  | { kind: 'registration'; target: Target; body: Fields; authority: typeof issuance }
  | { kind: 'token'; target: Target; submit: (send: (body: Fields) => void, retry?: RefreshNonceRetry) => void; authority: typeof issuance }
  | { kind: 'resource'; target: Binding; ath: string; body: string; withAccess: (use: (access: string) => void) => void }
  | { kind: 'attest'; target: Registration; verifier: string; withAccess: (use: (access: string) => void) => void }
  | { kind: 'revoke'; target: Binding; verifier: string; requestId: string };

const issuance = Symbol();
const queues = new Map<string, Promise<void>>();

/** Serialize the entire challenge exchange, including the retry, for each installation. */
async function serialized<T>(id: string, run: () => Promise<T>): Promise<T> {
  const previous = queues.get(id) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  queues.set(id, gate);
  try {
    await previous;
    return await run();
  } finally {
    release();
    if (queues.get(id) === gate) queues.delete(id);
  }
}

/** Broker-only key handle. Its signing key is nonextractable and never returned. */
export class FamilyKey {
  readonly #key: webcrypto.CryptoKey;
  readonly #scope: Target;
  readonly #nonces = new Map<string, number>();

  private constructor(
    key: webcrypto.CryptoKey, readonly jwk: Readonly<{ kty: 'EC'; crv: 'P-256'; x: string; y: string }>,
    readonly jkt: string, scope: Target,
  ) {
    this.#key = key;
    this.#scope = scope;
    Object.freeze(this);
  }

  static async generate(input: Target): Promise<FamilyKey> {
    const scope = snapshotTarget(input);
    const pair = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const { x, y } = await webcrypto.subtle.exportKey('jwk', pair.publicKey);
    if (!x || !y) throw new Error('key-unavailable');
    const jwk = Object.freeze({ crv: 'P-256', kty: 'EC', x, y } as const);
    return new FamilyKey(pair.privateKey, jwk, digest(JSON.stringify(jwk)), scope);
  }

  async #jwt(header: Fields, claims: Fields): Promise<string> {
    const input = encode(header) + '.' + encode(claims);
    const sig = await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, this.#key, Buffer.from(input));
    const compact = input + '.' + Buffer.from(sig).toString('base64url');
    if (compact.length > 8192) throw new Error('proof-too-large');
    return compact;
  }

  /** Only the pinned service adapter receives proofs or access material. */
  async send(
    op: Operation, input: Post, accept: (body: unknown) => void, unavailable?: () => void,
    beforeDispatch?: () => void,
  ): Promise<boolean> {
    try {
      const post: Post = input.kind === 'resource' || input.kind === 'revoke'
        ? { ...input, target: snapshotBinding(input.target) }
        : input.kind === 'attest'
          ? { ...input, target: { ...snapshotTarget(input.target), clientId: input.target.clientId, jkt: input.target.jkt } }
          : { ...input, target: snapshotTarget(input.target) };
      const target = post.target;
      const scope = this.#scope;
      if (op.lease.installationId !== target.installationId || op.lease.generation !== target.generation
        || scope.installationId !== target.installationId || scope.generation !== target.generation
        || scope.lifecycleEpoch !== target.lifecycleEpoch || scope.serviceId !== target.serviceId
        || scope.agentRef !== target.agentRef || Object.entries(scope.pins).some(([name, value]) =>
          target.pins[name as keyof Target['pins']] !== value)) return false;
      if (post.kind === 'registration' || post.kind === 'token') {
        if (post.authority !== issuance) return false;
      } else if (post.target.jkt !== this.jkt || !isRandomId(post.kind === 'resource' ? post.ath : post.verifier)) return false;
      const endpoint = target.pins[post.kind];
      const challengeStatus = post.kind === 'attest' || post.kind === 'resource' ? 401 : 400;
      const verifier = 'verifier' in post ? post.verifier : undefined;
      const deadline = op.deadline;
      return await serialized(target.installationId, async () => {
        let nonce: string | undefined;
        let initialDigest: string | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
          if (!live(op) || op.now() >= deadline) return false;
          const iat = op.now();
          let ath = post.kind === 'resource' ? post.ath : undefined;
          if (post.kind === 'attest') {
            fenced(op, () => post.withAccess(access => { if (access) ath = digest(access); }));
            if (!ath || (attempt && ath !== initialDigest)) return false;
            initialDigest = ath;
          }
          const dpop = await this.#jwt({ typ: 'dpop+jwt', alg: 'ES256', jwk: this.jwk }, {
            htm: 'POST', htu: endpoint, iat, jti: randomId(),
            ...(nonce && { nonce }), ...(ath && { ath }),
          });
          if (!live(op)) return false;
          let body: Fields | string = Object.freeze({ v: 1, nonce: verifier });
          if (post.kind === 'revoke') {
            const b = post.target;
            body = await this.#jwt({ typ: TYPES.revoke, alg: 'ES256' }, {
              v: 1, iss: b.clientId, aud: endpoint, client_id: b.clientId, installation_id: b.serviceId,
              agent_id: b.agentRef, resource: b.pins.resource, family_id: b.familyId, generation: b.serviceGeneration,
              jkt: b.jkt, action: 'revoke', request_id: post.requestId, nonce: verifier,
              iat, exp: iat + 60, jti: randomId(),
            });
          } else if (post.kind === 'registration' || post.kind === 'resource') body = post.body;
          if (!live(op) || op.now() >= deadline || op.now() < iat || op.now() >= iat + 60) return false;
          const pending = fenced(op, transport => {
            const send = (payload: Fields | string, access?: string) => transport.post(Object.freeze({
              method: 'POST', endpoint, body: payload, dpop, ...(access && { authorization: 'DPoP ' + access }),
            }), op.signal);
            // Journal the first dispatch after signing, under the transport writer.
            // A nonce retry is part of that same scheduled attempt.
            if (post.kind === 'revoke' && !attempt) beforeDispatch?.();
            if (post.kind === 'registration' || post.kind === 'revoke') return send(body);
            let sent: ReturnType<Transport['post']> | undefined;
            let open = true;
            const dispatch = (payload: Fields | string, access?: string) => {
              if (open && live(op)) {
                open = false;
                sent = send(payload, access);
              }
            };
            try {
              if (post.kind === 'token') {
                let consumed = false;
                const retry = attempt ? Object.freeze({
                  consume() {
                    if (!open || consumed || !nonce || !live(op)) return false;
                    consumed = true;
                    return true;
                  },
                }) : undefined;
                post.submit(payload => {
                  if (!retry || consumed) dispatch(payload);
                }, retry);
              } else post.withAccess(access => {
                if (access && digest(access) === ath) dispatch(body, access);
              });
            } finally {
              open = false;
            }
            if (!sent) throw new Error('access-unavailable');
            return sent;
          });
          const reply = await bounded(op.signal, pending);
          if (!live(op) || op.now() >= deadline) return false;
          if (post.kind === 'attest' && reply.status >= 500 && reply.status < 600
            && (reply.outcome === 'failed' || reply.outcome === 'temporarily_unavailable')) {
            if (unavailable) fenced(op, unavailable);
            return false;
          }
          if (post.kind !== 'attest' && reply.outcome === 'temporarily_unavailable' && reply.processed === false) {
            if (unavailable) fenced(op, unavailable);
            return false;
          }
          if (reply.outcome === 'success' && reply.status === (post.kind === 'registration' ? 201 : 200)) {
            return fenced(op, () => {
              let open = true;
              try {
                reply.deliver(body => {
                  if (!open || !live(op)) return;
                  open = false;
                  accept(body);
                });
                return !open;
              } finally {
                open = false;
              }
            });
          }
          if (attempt || reply.outcome !== 'use_dpop_nonce' || reply.status !== challengeStatus
            || reply.processed !== false || !isRandomId(reply.nonce) || reply.nonce === verifier) return false;
          const now = op.now();
          for (const [id, until] of this.#nonces) if (until <= now) this.#nonces.delete(id);
          const id = endpoint + '#' + reply.nonce;
          if (this.#nonces.size >= 256 || this.#nonces.has(id)) return false;
          this.#nonces.set(id, now + 60);
          nonce = reply.nonce;
        }
        return false;
      });
    } catch {
      // telemetry-exempt: adapter failures can contain credentials.
      return false;
    }
  }
}

/** Host inputs come from the authoritative store, never from a caller's proposed setup. */
export interface ConnectionHost extends AuthorityHost {
  readonly listener: Loopback;
  readonly verifier: ServiceVerifier;
  /** Compare the full target and durable predecessor, including after lost-key recovery. */
  current(target: Target, previous: Binding | null): boolean;
  /** Consume approval for this exact rebind or an explicit new registration. Never infer loss from an error. */
  approve(target: Target, previous: Binding | null, jkt: string): boolean;
  open(authorization: URL, signal: AbortSignal): Promise<void>;
  /** Durably compare the entire predecessor and target before publishing. A client may only
   * be reused by its own installation. Refuse reused keys or families and stale approvals. */
  commit(binding: Binding, previous: Binding | null, key: FamilyKey, access: string, refresh: string,
    expiresAt: number): boolean;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const skew = 5;
type Exchange =
  | { kind: 'login'; registration: Registration; previous: Binding | null }
  | { kind: 'refresh'; binding: Binding; stage(access: string, refresh: string, until: number): boolean };

/** The only authority of these transient buffers is a proof at the pinned endpoint.
 * The adapter must release its decoded response after delivery. JS strings cannot
 * be scrubbed in place. Never retain them in the pending state or a retry queue. */
async function exchange(
  op: Operation, key: FamilyKey, verifier: ServiceVerifier, expected: Exchange,
  submit: Extract<Post, { kind: 'token' }>['submit'],
  commit: (binding: Binding, access: string, refresh: string, expiresAt: number) => boolean,
  unavailable?: () => void,
): Promise<boolean> {
  const target = expected.kind === 'login' ? expected.registration : expected.binding;
  const start = op.now();
  let access: Buffer | undefined;
  let refresh: Buffer | undefined;
  let family: string | undefined;
  let generation: number | undefined;
  let expires = 0;
  const clear = () => {
    access?.fill(0);
    refresh?.fill(0);
    access = refresh = undefined;
  };
  op.signal.addEventListener('abort', clear, { once: true });
  try {
    const sent = await key.send(op, { kind: 'token', target, authority: issuance, submit }, body => {
      if (!record(body)) return;
      const { token_type, access_token, refresh_token, expires_in, family_id } = body;
      if (token_type !== 'DPoP' || typeof access_token !== 'string' || !access_token
        || typeof refresh_token !== 'string' || !refresh_token || typeof expires_in !== 'number'
        || !Number.isSafeInteger(expires_in) || expires_in <= skew || !Number.isSafeInteger(start + expires_in)
        || typeof family_id !== 'string' || !family_id || typeof body.generation !== 'number'
        || !Number.isSafeInteger(body.generation) || body.generation < 1 || !live(op)) return;
      expires = start + expires_in - skew;
      // Still inside the token response writer. Only this attempt may attest the
      // pending rotation. Neither the pending nor the spent version grants access.
      if (expected.kind === 'refresh' && (family_id !== expected.binding.familyId
        || body.generation !== expected.binding.serviceGeneration || op.now() >= expires || !live(op)
        || expected.stage(access_token, refresh_token, expires) !== true || !live(op))) return;
      family = family_id;
      generation = body.generation;
      access = Buffer.from(access_token);
      refresh = Buffer.from(refresh_token);
    }, unavailable);
    const proofOp: Operation = {
      ...op, deadline: Math.min(op.deadline, expires), current: () => op.now() >= start && op.current(),
    };
    if (!sent || !access || !refresh || !live(proofOp)) return false;
    // One new probe for an explicit service outage, with a new verifier nonce.
    // The original deadline still applies. Never resubmit the token grant here.
    for (let probe = 0; probe < 2; probe++) {
      const challenge = expected.kind === 'login'
        ? verifier.issuance(expected.registration, expected.previous, op.now())
        : verifier.challenge(expected.binding, op.now());
      let signed: unknown;
      let unavailableProof = false;
      const delivered = await key.send(proofOp, {
        kind: 'attest', target, verifier: challenge.nonce,
        withAccess(use) { if (access && live(proofOp)) use(access.toString()); },
      }, body => { signed = body; }, () => { unavailableProof = true; });
      if (!live(proofOp)) return false;
      if (!delivered) {
        if (expected.kind === 'refresh' && probe === 0 && unavailableProof) continue;
        return false;
      }
      const proof = await verifier.verify(proofOp, challenge, signed);
      if (!live(proofOp)) return false;
      const binding = expected.kind === 'login'
        ? proof.result === 'issued' && proof.binding
        : proof.result === 'verified' && expected.binding;
      if (!binding || !('expiresAt' in proof) || family !== binding.familyId
        || generation !== binding.serviceGeneration) return false;
      const until = Math.min(expires, proof.expiresAt - skew);
      return fenced(proofOp, () => !!access && !!refresh && op.now() < until
        && commit(binding, access.toString(), refresh.toString(), until) === true);
    }
    return false;
  } finally {
    op.signal.removeEventListener('abort', clear);
    clear();
  }
}

const connecting = new Set<string>();

/** Only a new installation uses registration. Owner authentication, consent and the
 * predecessor check at the service require independent service-side assurance. */
export type ConnectionResult = 'connected' | 'failed'
  | { readonly connection: 'temporarily_unavailable'; readonly revocation: 'unconfirmed' };

export async function connect(
  host: ConnectionHost, input: Target, prior: Binding | null,
): Promise<ConnectionResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 300_000);
  let held: string | undefined;
  try {
    const target = snapshotTarget(input);
    const previous = prior && snapshotBinding(prior);
    if (connecting.has(target.installationId) || (previous && (previous.installationId !== target.installationId
      || previous.serviceId !== target.serviceId || previous.agentRef !== target.agentRef
      || previous.generation >= target.generation || previous.lifecycleEpoch !== target.lifecycleEpoch
      || previous.pins.resource !== target.pins.resource || previous.pins.issuer !== target.pins.issuer))) return 'failed';
    held = target.installationId;
    connecting.add(held);
    const op: Operation = {
      host, lease: capture(host, target), now: () => host.now(), signal: lifetime(host, controller.signal),
      deadline: host.now() + 300,
      current: () => host.current(target, previous),
    };
    const key = await FamilyKey.generate(target);
    if (key.jkt === previous?.jkt || !live(op) || fenced(op, () => host.approve(target, previous, key.jkt)) !== true || !live(op)) return 'failed';
    let committed = false;
    let deferred = false;
    const unavailable = () => { deferred = true; };
    const listener: Loopback = {
      bind: (...args) => fenced(op, () => host.listener.bind(...args)),
    };
    await withLoopback(listener, op.signal, async (redirect, state, accept) => {
      const { pins } = target;
      const verifier = randomId();
      let clientId = previous?.clientId ?? '';
      if (!previous) {
        const registered = await key.send(op, {
          kind: 'registration', target, authority: issuance, body: Object.freeze({
            installation_id: target.serviceId, redirect_uris: Object.freeze([REGISTERED_REDIRECT]),
            token_endpoint_auth_method: 'none', grant_types: Object.freeze(['authorization_code', 'refresh_token']),
            response_types: Object.freeze(['code']), scope: pins.scope,
          }),
        }, body => {
          if (record(body) && typeof body.client_id === 'string' && !('client_secret' in body)) clientId = body.client_id;
        }, unavailable);
        if (!registered || !clientId || !live(op)) return;
      }
      const registration = Object.freeze({ ...target, clientId, jkt: key.jkt });
      const authorization = new URL(pins.authorization);
      for (const [name, value] of Object.entries({
        installation_id: target.serviceId, agent_id: target.agentRef, resource: pins.resource,
        client_id: clientId, dpop_jkt: key.jkt, response_type: 'code', scope: pins.scope,
        redirect_uri: redirect, state, prompt: 'login',
        code_challenge: digest(verifier), code_challenge_method: 'S256',
      })) authorization.searchParams.set(name, value);

      let code = '';
      const callback = new Promise<void>(resolve => {
        op.signal.addEventListener('abort', () => resolve(), { once: true });
        accept(pins.issuer, value => { code = value; resolve(); });
      });
      await bounded(op.signal, fenced(op, () => host.open(authorization, op.signal)));
      if (!live(op)) return;
      await callback;
      if (!code || !live(op)) return;
      committed = await exchange(op, key, host.verifier, { kind: 'login', registration, previous },
        (send, retry) => {
          if (retry && !retry.consume()) return;
          send(Object.freeze({
            grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: redirect,
            resource: pins.resource, code_verifier: verifier,
          }));
        },
        (binding, access, refresh, until) => host.commit(binding, previous, key, access, refresh, until),
        unavailable);
    });
    if (!sameLease(host, op.lease)) return 'failed';
    if (deferred) return { connection: 'temporarily_unavailable', revocation: 'unconfirmed' };
    return committed ? 'connected' : 'failed';
  } catch {
    // telemetry-exempt: never surface transaction, browser or service data.
    return 'failed';
  } finally {
    if (held) connecting.delete(held);
    clearTimeout(timer);
    controller.abort();
  }
}

/** The durable writer owns the attempt and the conditional publication of its successor.
 * An incomplete attempt remains spent, including on timeout, cancellation or restart. */
export interface RefreshHost extends AuthorityHost {
  readonly verifier: ServiceVerifier;
  current(binding: Binding, attempt: string): boolean;
  /** Durably spend this version and exclude other writers before sending. */
  reserve(binding: Binding, attempt: string): boolean;
  /** A second delivery requires synchronous consumption by this attempt's vault writer. */
  withRefresh(binding: Binding, attempt: string, use: (token: string) => void, retry?: RefreshNonceRetry): void;
  /** Durably seal a pending pair for this attempt and launch only. Never issue a
   * lease from it. Discard on denial or retirement. Restart requires reconnect. */
  stage(binding: Binding, attempt: string, access: string, refresh: string, expiresAt: number): boolean;
  /** Durable CAS of rotated credentials and evidence for this exact attempt. A
   * pending or interrupted attempt cannot be used after restart. Require reconnect
   * if recovery cannot establish a fresh lease. Never roll back to a spent token. */
  persist(binding: Binding, attempt: string, access: string, refresh: string, expiresAt: number): boolean;
  /** Make only the committed version visible, within the same synchronous writer turn. */
  publish(binding: Binding, attempt: string): boolean;
}

const refreshing = new Set<string>();

export async function refresh(host: RefreshHost, input: Binding, key: FamilyKey): Promise<'updated' | 'failed'> {
  let held: string | undefined;
  try {
    const binding = snapshotBinding(input);
    if (key.jkt !== binding.jkt || refreshing.has(binding.installationId)) return 'failed';
    held = binding.installationId;
    refreshing.add(held);
    const attempt = randomId();
    const op: Operation = {
      host, lease: capture(host, binding), now: () => host.now(), current: () => host.current(binding, attempt),
      deadline: host.now() + 15, signal: lifetime(host, AbortSignal.timeout(15_000)),
    };
    if (!fenced(op, () => host.reserve(binding, attempt))) return 'failed';
    const published = await exchange(op, key, host.verifier, {
      kind: 'refresh', binding,
      stage: (access, next, until) => host.stage(binding, attempt, access, next, until),
    },
      (send, retry) => host.withRefresh(binding, attempt, token => {
        if (token) send(Object.freeze({
          grant_type: 'refresh_token', client_id: binding.clientId, resource: binding.pins.resource, refresh_token: token,
        }));
      }, retry),
      (verified, access, next, until) => host.persist(verified, attempt, access, next, until) === true
        && live(op) && op.now() < until && host.publish(verified, attempt));
    return published && sameLease(host, op.lease) ? 'updated' : 'failed';
  } catch {
    // telemetry-exempt: never surface credential material or retry an uncertain exchange.
    return 'failed';
  } finally {
    if (held) refreshing.delete(held);
  }
}
