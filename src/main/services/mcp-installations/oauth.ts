import { createHash, webcrypto } from 'node:crypto';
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

type Post =
  | { kind: 'registration'; target: Target; body: Fields; authority: typeof issuance }
  | { kind: 'token'; target: Target; submit: (send: (body: Fields) => void) => void; authority: typeof issuance }
  | { kind: 'attest'; target: Binding; verifier: string; withAccess: (use: (access: string) => void) => void }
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
      const post: Post = input.kind === 'attest' || input.kind === 'revoke'
        ? { ...input, target: snapshotBinding(input.target) }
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
      } else if (post.target.jkt !== this.jkt || !isRandomId(post.verifier)) return false;
      const endpoint = target.pins[post.kind];
      const challengeStatus = post.kind === 'attest' ? 401 : 400;
      const verifier = 'verifier' in post ? post.verifier : undefined;
      const deadline = op.deadline;
      return await serialized(target.installationId, async () => {
        let nonce: string | undefined;
        let initialDigest: string | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
          if (!live(op) || op.now() >= deadline) return false;
          const iat = op.now();
          let ath: string | undefined;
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
          let body: Fields | string = Object.freeze({ nonce: verifier });
          if (post.kind === 'revoke') {
            const b = post.target;
            body = await this.#jwt({ typ: TYPES.revoke, alg: 'ES256' }, {
              v: 1, iss: b.clientId, aud: endpoint, client_id: b.clientId, installation_id: b.serviceId,
              agent_id: b.agentRef, resource: b.pins.resource, family_id: b.familyId, generation: b.serviceGeneration,
              jkt: b.jkt, action: 'revoke', request_id: post.requestId, nonce: verifier,
              iat, exp: iat + 60, jti: randomId(),
            });
          } else if (post.kind === 'registration') body = post.body;
          if (!live(op) || op.now() >= deadline || op.now() < iat || op.now() >= iat + 60) return false;
          const pending = fenced(op, transport => {
            const send = (payload: Fields | string, access?: string) => transport.post(Object.freeze({
              method: 'POST', endpoint, body: payload, dpop, ...(access && { authorization: 'DPoP ' + access }),
            }), op.signal);
            // Journal the first dispatch after signing, under the transport writer.
            // A nonce retry is part of that same scheduled attempt.
            if (post.kind === 'revoke' && !attempt) beforeDispatch?.();
            if (post.kind !== 'attest' && post.kind !== 'token') return send(body);
            let sent: ReturnType<Transport['post']> | undefined;
            let open = true;
            const dispatch = (payload: Fields | string, access?: string) => {
              if (open && live(op)) {
                open = false;
                sent = send(payload, access);
              }
            };
            try {
              if (post.kind === 'token') post.submit(payload => dispatch(payload));
              else post.withAccess(access => {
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
          if (reply.outcome === 'temporarily_unavailable' && reply.processed === false) {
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

export interface OwnerConsent {
  readonly installation_id: string;
  readonly agent_id: string;
  readonly resource: string;
  readonly client_id: string;
  readonly dpop_jkt: string;
  readonly prior_family_id: string | null;
  readonly prior_generation: number | null;
}

/** Host inputs come from the authoritative store, never from a caller's proposed setup. */
export interface ConnectionHost extends AuthorityHost {
  readonly listener: Loopback;
  /** Compare the full target and durable predecessor, including after lost-key recovery. */
  current(target: Target, previous: Binding | null): boolean;
  /** Consume host approval once per new registration, including after an unbound client expires. */
  approve(target: Target, previous: Binding | null, jkt: string): boolean;
  open(authorization: URL, signal: AbortSignal): Promise<void>;
  /** Atomically reject reused clients, keys or families and stale predecessor or target versions. */
  commit(binding: Binding, previous: Binding | null, key: FamilyKey, access: string, refresh: string,
    expiresAt: number): boolean;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Validate and consume the broker response inside the final writer turn. */
function consumeTokens(
  body: unknown, key: FamilyKey, op: Operation,
  commit: (family: string, generation: number, access: string, refresh: string, expiresAt: number) => boolean,
): boolean {
  if (!record(body)) return false;
  const { token_type, cnf, access_token, refresh_token, expires_in, family_id, generation } = body;
  if (token_type !== 'DPoP' || !record(cnf) || cnf.jkt !== key.jkt
    || typeof access_token !== 'string' || !access_token || typeof refresh_token !== 'string' || !refresh_token
    || typeof expires_in !== 'number' || !Number.isSafeInteger(expires_in) || expires_in < 1
    || typeof family_id !== 'string' || !family_id || typeof generation !== 'number'
    || !Number.isSafeInteger(generation) || generation < 1) return false;
  const expiresAt = op.now() + expires_in;
  return Number.isSafeInteger(expiresAt) && live(op)
    && commit(family_id, generation, access_token, refresh_token, expiresAt) === true;
}

/** Evidence supplied by the authenticated service exchange, independent of the local approval. */
function ownerConfirmed(value: unknown, expected: OwnerConsent): boolean {
  return record(value) && value.fresh_login === true && value.original_owner === true && value.consented === true
    && Object.entries(expected).every(([key, field]) => value[key] === field);
}

const connecting = new Set<string>();

/** Each approved generation starts a fresh public registration. No implicit registration retry. */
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
    if (!live(op) || fenced(op, () => host.approve(target, previous, key.jkt)) !== true || !live(op)) return 'failed';
    let committed = false;
    let deferred = false;
    const unavailable = () => { deferred = true; };
    const listener: Loopback = {
      bind: (...args) => fenced(op, () => host.listener.bind(...args)),
    };
    await withLoopback(listener, op.signal, async (redirect, state, accept) => {
      const { pins } = target;
      const verifier = randomId();
      let clientId = '';
      const registered = await key.send(op, {
        kind: 'registration', target, authority: issuance, body: Object.freeze({
          installation_id: target.serviceId, redirect_uris: Object.freeze([REGISTERED_REDIRECT]),
          token_endpoint_auth_method: 'none', grant_types: Object.freeze(['authorization_code', 'refresh_token']),
          response_types: Object.freeze(['code']), scope: pins.scope,
        }),
      }, body => {
        if (record(body) && typeof body.client_id === 'string' && !('client_secret' in body)) clientId = body.client_id;
      }, unavailable);
      if (!registered || !clientId || clientId === previous?.clientId || !live(op)) return;
      const consent: OwnerConsent = {
        installation_id: target.serviceId, agent_id: target.agentRef, resource: pins.resource, client_id: clientId,
        prior_family_id: previous?.familyId ?? null, prior_generation: previous?.serviceGeneration ?? null,
        dpop_jkt: key.jkt,
      };
      const authorization = new URL(pins.authorization);
      for (const [name, value] of Object.entries(consent)) {
        if (value !== null) authorization.searchParams.set(name, String(value));
      }
      for (const [name, value] of Object.entries({
        response_type: 'code', scope: pins.scope, redirect_uri: redirect, state, prompt: 'login consent',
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
      await key.send(op, {
        kind: 'token', target, authority: issuance, submit: send => send(Object.freeze({
          grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: redirect,
          resource: pins.resource, code_verifier: verifier,
        })),
      }, body => {
        if (!record(body) || !ownerConfirmed(body.owner, consent)) return;
        committed = consumeTokens(body, key, op, (familyId, serviceGeneration, access, refresh, expiresAt) => {
          if (familyId === previous?.familyId || serviceGeneration <= (previous?.serviceGeneration ?? 0)) return false;
          const binding = snapshotBinding({ ...target, clientId, familyId, serviceGeneration, jkt: key.jkt });
          return live(op) && host.commit(binding, previous, key, access, refresh, expiresAt);
        });
      }, unavailable);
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
  current(binding: Binding, attempt: string): boolean;
  reserve(binding: Binding, attempt: string): boolean;
  withRefresh(binding: Binding, attempt: string, use: (token: string) => void): void;
  publish(binding: Binding, attempt: string, access: string, refresh: string, expiresAt: number): boolean;
}

export async function refresh(host: RefreshHost, input: Binding, key: FamilyKey): Promise<'updated' | 'failed'> {
  try {
    const binding = snapshotBinding(input);
    if (key.jkt !== binding.jkt) return 'failed';
    const attempt = randomId();
    const op: Operation = {
      host, lease: capture(host, binding), now: () => host.now(), current: () => host.current(binding, attempt),
      deadline: host.now() + 15, signal: lifetime(host, AbortSignal.timeout(15_000)),
    };
    if (!fenced(op, () => host.reserve(binding, attempt))) return 'failed';
    let published = false;
    const sent = await key.send(op, {
      kind: 'token', target: binding, authority: issuance,
      submit: send => host.withRefresh(binding, attempt, token => {
        if (token) send(Object.freeze({
          grant_type: 'refresh_token', client_id: binding.clientId, resource: binding.pins.resource, refresh_token: token,
        }));
      }),
    }, body => {
      published = consumeTokens(body, key, op, (family, generation, access, next, expiresAt) =>
        family === binding.familyId && generation === binding.serviceGeneration
          && host.publish(binding, attempt, access, next, expiresAt));
    });
    return sent && published && sameLease(host, op.lease) ? 'updated' : 'failed';
  } catch {
    // telemetry-exempt: never surface credential material or retry an uncertain exchange.
    return 'failed';
  }
}
