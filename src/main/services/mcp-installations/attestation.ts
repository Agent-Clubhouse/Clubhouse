import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { isRandomId, randomId, snapshotBinding, snapshotTarget, TYPES, type Binding } from './host-entry';
import { bounded, fenced, live, type Operation } from './oauth';

type Json = Record<string, unknown>;

function object(value: unknown): value is Json {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function exact(value: Json, keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

/** Count syntactic member separators outside strings before JSON parsing collapses duplicate names. */
function parse(text: string): Json {
  const members = text.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length - 1;
  let count = 0;
  const parsed: unknown = JSON.parse(text, (_key, value: unknown) => {
    if (object(value)) count += Object.keys(value).length;
    return value;
  });
  if (!object(parsed) || count !== members) throw new Error('invalid-object');
  return parsed;
}

function decode(part: string): Buffer {
  const bytes = Buffer.from(part, 'base64url');
  if (!part || bytes.toString('base64url') !== part) throw new Error('invalid-encoding');
  return bytes;
}

function claims(part: string): Json {
  return parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(decode(part)));
}

interface VerificationKey {
  readonly key: KeyObject;
  readonly thumbprint: string;
}

function parseKeys(raw: string): Map<string, VerificationKey> {
  if (Buffer.byteLength(raw) > 65536) throw new Error('oversized-key-set');
  const { keys } = parse(raw);
  if (!Array.isArray(keys) || keys.length > 64) throw new Error('invalid-key-set');
  const result = new Map<string, VerificationKey>();
  for (const item of keys) {
    if (!object(item) || Object.keys(item).some(k => !['kid', 'alg', 'use', 'key_ops', 'kty', 'crv', 'x', 'y'].includes(k))
      || typeof item.kid !== 'string' || !item.kid || result.has(item.kid)
      || item.kty !== 'EC' || item.crv !== 'P-256' || !isRandomId(item.x) || !isRandomId(item.y)
      || (item.alg !== undefined && item.alg !== 'ES256') || (item.use !== undefined && item.use !== 'sig')
      || (item.key_ops !== undefined && JSON.stringify(item.key_ops) !== '["verify"]')) {
      throw new Error('invalid-key');
    }
    const jwk = { crv: 'P-256', kty: 'EC', x: item.x, y: item.y };
    const key = createPublicKey({ key: jwk, format: 'jwk' });
    const thumbprint = createHash('sha256').update(JSON.stringify(jwk)).digest('base64url');
    result.set(item.kid, { key, thumbprint });
  }
  return result;
}

const coverage = ['codes', 'access', 'refresh', 'descendants', 'subscriptions'];

export type Evidence =
  | { readonly result: 'verified' | 'mismatch'; readonly expiresAt: number }
  | { readonly result: 'issued'; readonly binding: Binding; readonly expiresAt: number }
  | { readonly result: 'unknown' | 'stale' };

export interface Challenge {
  readonly binding: Binding;
  readonly nonce: string;
  readonly requestId?: string;
  readonly issuedAt: number;
}

export type Registration = Omit<Binding, 'familyId' | 'serviceGeneration'>;
interface IssuanceChallenge extends Omit<Challenge, 'binding' | 'requestId'> {
  readonly binding: Registration;
  readonly previous: Binding | null;
  readonly requestId?: never;
}

/** One verifier per approved issuer. Key discovery is limited to the pinned metadata endpoint. */
export class ServiceVerifier {
  private readonly outstanding = new WeakSet<Challenge | IssuanceChallenge>();
  private cache?: { endpoint: string; keys: Map<string, VerificationKey>; fetched: number };
  private lastRefresh = -Infinity;
  private refreshing = false;

  constructor(private readonly isInstallationKey: (thumbprint: string) => boolean) {}

  challenge(binding: Binding, now: number, requestId?: string): Challenge {
    const challenge = Object.freeze({ binding: snapshotBinding(binding), nonce: randomId(), requestId, issuedAt: now });
    this.outstanding.add(challenge);
    return challenge;
  }

  /** The service chooses the family. Never seed a new binding from the token response. */
  issuance(input: Registration, previous: Binding | null, now: number): IssuanceChallenge {
    const binding = Object.freeze({ ...snapshotTarget(input), clientId: input.clientId, jkt: input.jkt });
    const challenge = Object.freeze({
      binding, previous: previous && snapshotBinding(previous), nonce: randomId(), issuedAt: now,
    });
    this.outstanding.add(challenge);
    return challenge;
  }

  private async key(op: Operation, endpoint: string, kid: string): Promise<VerificationKey | undefined> {
    const now = op.now();
    const cache = this.cache;
    if (cache && cache.endpoint !== endpoint) return;
    if (cache && now >= cache.fetched && now - cache.fetched < 300 && cache.keys.has(kid)) {
      return cache.keys.get(kid);
    }
    if (this.refreshing || now - this.lastRefresh < 1 || !live(op)) return;
    this.refreshing = true;
    this.lastRefresh = now;
    try {
      const keys = parseKeys(await bounded(op.signal, fenced(op, transport => transport.jwks(endpoint, op.signal))));
      if (!live(op) || op.now() < now || op.now() - now >= 300) return;
      this.cache = { endpoint, keys, fetched: now };
      return keys.get(kid);
    } finally {
      this.refreshing = false;
    }
  }

  async verify(op: Operation, challenge: Challenge | IssuanceChallenge, compact: unknown): Promise<Evidence> {
    const unknown = { result: 'unknown' } as const;
    try {
      if (!this.outstanding.delete(challenge) || !live(op)
        || typeof compact !== 'string' || Buffer.byteLength(compact) > 8192) return unknown;
      const parts = compact.split('.');
      if (parts.length !== 3) return unknown;
      const [header, payload, sig] = parts;
      const h = claims(header);
      const { binding: b, nonce, requestId, issuedAt } = challenge;
      if (op.lease.installationId !== b.installationId || op.lease.generation !== b.generation
        || !Number.isSafeInteger(issuedAt) || issuedAt < 1) return unknown;
      const receipt = requestId !== undefined;
      if (!exact(h, ['typ', 'alg', 'kid']) || h.typ !== (receipt ? TYPES.receipt : TYPES.attest)
        || h.alg !== 'ES256' || typeof h.kid !== 'string' || !h.kid) return unknown;
      const trusted = await this.key(op, b.pins.jwks, h.kid);
      if (!trusted || trusted.thumbprint === b.jkt || this.isInstallationKey(trusted.thumbprint) !== false
        || !live(op)) return unknown;
      const signature = decode(sig);
      if (signature.length !== 64 || !verify('sha256', Buffer.from(header + '.' + payload),
        { key: trusted.key, dsaEncoding: 'ieee-p1363' }, signature)) return unknown;

      const c = claims(payload);
      const now = op.now();
      if (!exact(c, ['v', 'iss', 'aud', 'client_id', 'installation_id', 'agent_id', 'resource', 'family_id',
        'generation', 'cnf', 'nonce', 'iat', 'exp', 'jti', 'status', ...(receipt ? ['request_id', 'coverage', 'revoked_at'] : [])])
        || c.v !== 1 || c.iss !== b.pins.issuer || c.aud !== b.clientId || c.client_id !== b.clientId
        || c.installation_id !== b.serviceId || c.resource !== b.pins.resource
        || !object(c.cnf) || !exact(c.cnf, ['jkt']) || c.cnf.jkt !== b.jkt
        || c.nonce !== nonce || typeof c.jti !== 'string' || !c.jti || c.status !== (receipt ? 'revoked' : 'active')
        || typeof c.iat !== 'number' || typeof c.exp !== 'number' || !Number.isSafeInteger(c.iat)
        || !Number.isSafeInteger(c.exp) || c.iat < issuedAt - 5 || c.iat > now + 5
        || c.exp <= c.iat || c.exp - c.iat > 60 || now < issuedAt || now >= issuedAt + 60) return unknown;
      if ('previous' in challenge) {
        const prior = challenge.previous;
        if (receipt || typeof c.family_id !== 'string' || !c.family_id || typeof c.generation !== 'number'
          || !Number.isSafeInteger(c.generation) || (!prior && c.generation !== 1)
          || (prior && (c.family_id === prior.familyId || c.generation !== prior.serviceGeneration + 1
            || b.clientId !== prior.clientId || b.jkt === prior.jkt || b.installationId !== prior.installationId
            || b.serviceId !== prior.serviceId || b.agentRef !== prior.agentRef || b.pins.resource !== prior.pins.resource))
          || c.agent_id !== b.agentRef || c.exp <= now) return unknown;
        return {
          result: 'issued', expiresAt: Math.min(c.exp, issuedAt + 60),
          binding: snapshotBinding({ ...b, familyId: c.family_id, serviceGeneration: c.generation }),
        };
      }
      if (c.family_id !== challenge.binding.familyId || c.generation !== challenge.binding.serviceGeneration) return unknown;
      if (c.exp <= now) return { result: 'stale' };
      if (receipt) {
        const scopes = c.coverage;
        if (!requestId || c.request_id !== requestId || !Array.isArray(scopes) || scopes.length !== coverage.length
          || !coverage.every(scope => scopes.includes(scope)) || typeof c.revoked_at !== 'number'
          || !Number.isSafeInteger(c.revoked_at) || c.revoked_at <= 0 || c.revoked_at > c.iat + 5) return unknown;
      }
      if (!isRandomId(c.agent_id)) return unknown;
      return { result: c.agent_id === b.agentRef ? 'verified' : 'mismatch', expiresAt: Math.min(c.exp, issuedAt + 60) };
    } catch {
      // telemetry-exempt: malformed proofs and untrusted key data stay inside the verifier.
      return unknown;
    }
  }
}
