import { createHash, createPublicKey, generateKeyPairSync, sign, verify, type JsonWebKey } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { randomId, REGISTERED_REDIRECT, TYPES, type CallbackRequest, type ServicePins } from '../host-entry';
import type { ServiceRequest, Transport } from '../oauth';
import type { ServiceRequest as ToolCall } from '../transport';
import { CaptureSinks } from './capture-sinks';

export function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

export function pause() {
  const entered = latch();
  const resume = latch();
  return { entered: entered.wait, resume: resume.release, async hold() {
    entered.release();
    await resume.wait;
  } };
}

const issuer = 'https://service.invalid';
export const pins: ServicePins = {
  issuer, registration: issuer + '/register', authorization: issuer + '/authorize', token: issuer + '/token',
  resource: issuer + '/resource', attest: issuer + '/attest', revoke: issuer + '/revoke',
  jwks: issuer + '/installations/jwks', scope: 'read',
};

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Fixture refused exchange');
}

const digest = (s: string) => createHash('sha256').update(s).digest('base64url');
const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString('base64url');
type Fields = Record<string, string | number>;

function unpack(jwt: string, typ: string, expected?: JsonWebKey) {
  const [header, payload, signature, extra] = jwt.split('.');
  const h = JSON.parse(Buffer.from(header, 'base64url').toString());
  check(!extra && h.typ === typ && h.alg === 'ES256');
  const jwk: JsonWebKey = expected ?? h.jwk;
  const { crv, kty, x, y } = jwk;
  check(kty === 'EC' && crv === 'P-256' && !jwk.d && verify('sha256', Buffer.from(header + '.' + payload),
    { key: createPublicKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
  const claims: Fields = JSON.parse(Buffer.from(payload, 'base64url').toString());
  return { claims, jwk, jkt: digest(JSON.stringify({ crv, kty, x, y })) };
}

function signer() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const kid = randomId();
  return {
    jwk: { kid, ...pair.publicKey.export({ format: 'jwk' }) },
    jwt(typ: string, fields: object) {
      const data = encode({ alg: 'ES256', typ, kid }) + '.' + encode(fields);
      return data + '.' + sign('sha256', Buffer.from(data),
        { key: pair.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    },
  };
}

interface Family {
  installation_id: string;
  agent_id: string;
  client_id: string;
  resource: string;
  family_id: string;
  generation: number;
  cnf: { jkt: string };
}

type AuthorityReply = Awaited<ReturnType<Transport['post']>>;
function success(body: unknown, status = 200): AuthorityReply {
  let delivered = false;
  return { status, outcome: 'success', deliver(accept) {
    check(!delivered);
    delivered = true;
    accept(body);
  } };
}

/** In-process service. No listener, SDK, account or network. */
export class SyntheticService implements Transport {
  readonly sinks = new CaptureSinks();
  readonly clients = new Map<string, { installation: string; jkt: string }>();
  private readonly codes = new Map<string, URLSearchParams>();
  private readonly families = new Map<string, Family>();
  private readonly tokens = new Map<string, { access: string; refresh: string }>();
  private readonly challenges = new Map<string, string>();
  private readonly used = new Set<string>();
  private signing = signer();
  private keys = [this.signing.jwk];
  readonly dispatches: string[] = [];
  readonly effects: string[] = [];
  readonly revoked = new Set<string>();
  readonly attempts: Fields[] = [];
  readonly challengesAccepted: string[] = [];
  readonly now = () => this.time;
  time = 1_800_000_000;
  discoveries = 0;
  defer = false;
  challengeRefresh = false;
  refreshRequests = 0;
  revokePosts = 0;
  attestFailures = 0;
  attestPosts = 0;
  attestHold?: ReturnType<typeof pause>;
  readonly probes: unknown[] = [];
  omitDescendants = false;
  corruptReceipt = false;
  readonly injections: string[] = [];
  swapAgent?: string;
  responseHold?: ReturnType<typeof pause>;
  fault?: 'exception' | 'stream' | 'frame';

  rotateKeys() {
    this.signing = signer();
    this.keys.push(this.signing.jwk);
  }

  async jwks(endpoint: string) {
    check(endpoint === pins.jwks);
    this.discoveries++;
    return JSON.stringify({ keys: this.keys });
  }

  browser() {
    let receive: (request: CallbackRequest) => boolean;
    return {
      listener: { bind: async (_ip: string, _port: number, accept: typeof receive) => {
        receive = accept;
        return { port: 54321, close() {} };
      } },
      open: async (url: URL) => {
        const q = url.searchParams;
        const client = this.clients.get(q.get('client_id'));
        check(url.origin + url.pathname === pins.authorization && client
          && client.installation === q.get('installation_id')
          && q.get('code_challenge_method') === 'S256' && q.get('prompt') === 'login');
        const prior = this.families.get(client.installation);
        check(!q.has('prior_family_id') && !q.has('prior_generation'));
        if (prior) {
          check(prior.client_id === q.get('client_id') && prior.agent_id === q.get('agent_id')
            && prior.resource === q.get('resource') && prior.cnf.jkt !== q.get('dpop_jkt'));
        } else check(q.get('dpop_jkt') === client.jkt);
        const code = randomId();
        this.codes.set(code, q);
        this.sinks.mark(code, q.get('state'), q.get('agent_id'), q.get('code_challenge'), url.href);
        const query = new URLSearchParams({ code, state: q.get('state'), iss: issuer });
        check(receive({ peer: '127.0.0.1', host: '127.0.0.1:54321', method: 'GET', target: '/oauth/callback?' + query }));
      },
    };
  }

  async post(request: ServiceRequest): Promise<AuthorityReply> {
    if (request.endpoint === pins.attest) this.attestPosts++;
    if (request.endpoint === pins.revoke) this.revokePosts++;
    const { endpoint, authorization, dpop, body } = request;
    const { claims, jwk, jkt } = unpack(dpop, 'dpop+jwt');
    check(claims.htm === 'POST' && claims.htu === endpoint && claims.iat === this.time && !this.used.has(String(claims.jti)));
    this.used.add(String(claims.jti));
    this.sinks.mark(dpop, jkt, authorization);
    const key = endpoint + '#' + jkt;
    const registration = endpoint === pins.registration;
    const attest = endpoint === pins.attest;
    if (attest) {
      check(authorization?.startsWith('DPoP ') && claims.ath === digest(authorization.slice(5)));
    } else check(!authorization && !claims.ath);
    const refresh = endpoint === pins.token && typeof body === 'object' && body.grant_type === 'refresh_token';
    if (refresh) this.refreshRequests++;
    if (endpoint !== pins.token || (refresh && this.challengeRefresh)) {
      if (!claims.nonce) {
        const nonce = randomId();
        this.challenges.set(key, nonce);
        this.sinks.mark(nonce);
        return { status: attest ? 401 : 400, outcome: 'use_dpop_nonce', nonce, processed: false };
      }
      check(this.challenges.get(key) === claims.nonce);
      this.challenges.delete(key);
      this.challengesAccepted.push(endpoint);
    }
    if (registration) {
      check(typeof body === 'object' && typeof body.installation_id === 'string'
        && isDeepStrictEqual(body.redirect_uris, [REGISTERED_REDIRECT]));
      const client_id = randomId();
      this.clients.set(client_id, { installation: body.installation_id, jkt });
      this.sinks.mark(client_id, body.installation_id);
      return success({ client_id }, 201);
    }
    if (endpoint === pins.token) {
      check(typeof body === 'object');
      const response = this.issue(body as Record<string, string>, jkt);
      if (body.grant_type === 'refresh_token') await this.responseHold?.hold();
      return response;
    }

    const family = [...this.families.values()].find(f => f.cnf.jkt === jkt);
    check(family && !this.revoked.has(family.family_id));
    const common = { v: 1, iss: issuer, aud: family.client_id, ...family, iat: this.time, exp: this.time + 60, jti: randomId() };
    let compact: string;
    if (attest) {
      check(typeof body === 'object' && body.v === 1 && body.nonce && body.nonce !== claims.nonce
        && authorization === 'DPoP ' + this.tokens.get(family.family_id)?.access);
      this.probes.push(body.nonce);
      await this.attestHold?.hold();
      if (this.attestFailures > 0) {
        this.attestFailures--;
        return { status: 503, outcome: 'failed' };
      }
      compact = this.signing.jwt(TYPES.attest, {
        ...common, nonce: body.nonce, status: 'active', agent_id: this.swapAgent ?? family.agent_id,
      });
    } else {
      check(endpoint === pins.revoke && typeof body === 'string');
      const { claims: job } = unpack(body, TYPES.revoke, jwk);
      check(job.aud === endpoint && job.iss === family.client_id && job.client_id === family.client_id
        && job.installation_id === family.installation_id && job.agent_id === family.agent_id
        && job.family_id === family.family_id && job.generation === family.generation && job.jkt === jkt
        && job.resource === family.resource && job.action === 'revoke' && job.request_id && job.nonce
        && job.nonce !== claims.nonce && job.iat === this.time && job.exp === this.time + 60);
      this.sinks.mark(body, String(job.request_id), String(job.nonce));
      this.attempts.push({ ...job, proofId: claims.jti });
      if (this.defer) return { status: 503, outcome: 'temporarily_unavailable', processed: false };
      this.revoked.add(family.family_id);
      this.tokens.delete(family.family_id);
      const coverage = ['codes', 'access', 'refresh', 'subscriptions'];
      if (!this.omitDescendants) coverage.push('descendants');
      compact = this.signing.jwt(TYPES.receipt, {
        ...common, status: 'revoked', nonce: job.nonce, request_id: job.request_id, revoked_at: this.time, coverage,
      });
    }
    if (!attest && this.corruptReceipt) {
      const [header, payload, signature] = compact.split('.');
      const bytes = Buffer.from(signature, 'base64url');
      bytes[0] ^= 1;
      compact = [header, payload, bytes.toString('base64url')].join('.');
    }
    this.sinks.mark(compact);
    return success(compact);
  }

  private issue(body: Record<string, string>, jkt: string) {
    const { client_id, resource } = body;
    const client = this.clients.get(client_id);
    check(client);
    const installation_id = client.installation;
    let family = this.families.get(installation_id);
    if (body.grant_type === 'authorization_code') {
      const q = this.codes.get(body.code);
      check(this.codes.delete(body.code) && q && q.get('client_id') === client_id && q.get('resource') === resource
        && q.get('dpop_jkt') === jkt && q.get('redirect_uri') === body.redirect_uri && q.get('code_challenge') === digest(body.code_verifier));
      const agent_id = q.get('agent_id');
      if (family) this.tokens.delete(family.family_id);
      family = { installation_id, agent_id, resource, client_id, cnf: { jkt }, family_id: randomId(),
        generation: (family?.generation ?? 0) + 1 };
      this.families.set(installation_id, family);
      this.sinks.mark(body.code_verifier, family.family_id, resource);
    } else {
      check(body.grant_type === 'refresh_token' && family && family.cnf.jkt === jkt && family.client_id === client_id && family.resource === resource
        && body.refresh_token && this.tokens.get(family.family_id)?.refresh === body.refresh_token);
    }
    const access = 'access+/=' + randomId();
    const refresh = 'refresh+/=' + randomId();
    this.sinks.mark(access, refresh);
    this.tokens.set(family.family_id, { access, refresh });
    return success({ token_type: 'DPoP', access_token: access, refresh_token: refresh,
      expires_in: 3600, family_id: family.family_id, generation: family.generation });
  }

  readonly received: unknown[] = [];
  toolPosts = 0;
  private readonly toolChallenges = new Map<string, { nonce: string; body: string }>();

  // The HTTP boundary for the signed route. Check each send before dispatch.
  async tool(endpoint: string, init: RequestInit) {
    this.toolPosts++;
    const headers = new Headers(init.headers);
    const proof = headers.get('DPoP');
    const auth = headers.get('Authorization');
    check(init.method === 'POST' && init.redirect === 'error' && typeof init.body === 'string'
      && proof && auth?.startsWith('DPoP '));
    const { claims, jkt } = unpack(proof, 'dpop+jwt');
    const family = [...this.families.values()].find(item => item.cnf.jkt === jkt);
    check(family && !this.revoked.has(family.family_id) && endpoint === family.resource
      && auth.slice(5) === this.tokens.get(family.family_id)?.access && claims.ath === digest(auth.slice(5))
      && claims.htm === 'POST' && claims.htu === endpoint && claims.iat === this.time
      && typeof claims.jti === 'string' && claims.jti && !this.used.has(claims.jti));
    this.used.add(claims.jti);
    this.sinks.mark(proof, auth);
    const reply = (status: number, value: object, extra = {}) => Object.defineProperty(
      new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json', ...extra } }),
      'url', { value: endpoint });
    const challenge = this.toolChallenges.get(jkt);
    if (!challenge) {
      check(claims.nonce === undefined);
      const nonce = randomId();
      this.toolChallenges.set(jkt, { nonce, body: init.body });
      return reply(401, { error: 'use_dpop_nonce' }, {
        'WWW-Authenticate': 'DPoP error="use_dpop_nonce"', 'DPoP-Nonce': nonce,
      });
    }
    this.toolChallenges.delete(jkt);
    check(claims.nonce === challenge.nonce && init.body === challenge.body);
    const rpc = JSON.parse(init.body);
    check(rpc.jsonrpc === '2.0' && typeof rpc.id === 'string' && rpc.id
      && rpc.method === 'tools/call' && rpc.params.name === 'lookup');
    this.received.push(rpc);
    this.effects.push(family.agent_id);
    const { labels, limit, archived } = rpc.params.arguments.filter;
    const inventory = [{ label: 'blue', archived: false }, { label: 'green', archived: true },
      { label: 'red', archived: false }, { label: 'yellow', archived: false }];
    const content = inventory.filter(row => labels.includes(row.label) && row.archived === archived)
      .slice(0, limit).map(row => ({ type: 'text', text: 'Found ' + row.label }));
    return reply(200, { jsonrpc: '2.0', id: rpc.id, result: { content } });
  }

  // Controllable peer for the asynchronous fault and retirement cases.
  write(installation: string, request: ToolCall, bytes: Uint8Array) {
    this.dispatches.push(installation);
    const family = this.families.get(installation);
    const access = Buffer.from(bytes).toString();
    check(family && request.tool === 'lookup' && this.tokens.get(family.family_id)?.access === access);
    const { fault } = this;
    const injected = (value: string) => {
      check(value === this.tokens.get(family.family_id)?.access && value.length > 0);
      this.injections.push(fault);
    };
    if (fault === 'exception') {
      const error = new Error(access);
      injected(error.message);
      throw error;
    }
    this.effects.push(family.agent_id);
    return (async function* () {
      yield { id: request.id, kind: 'progress' };
      if (fault === 'stream') {
        const error = new Error(access);
        injected(error.message);
        throw error;
      }
      if (fault === 'frame') {
        const message = { id: request.id, kind: 'complete', detail: access };
        injected(message.detail);
        yield message;
      } else yield { id: request.id, kind: 'complete', content: [{ type: 'text', text: 'Completed' }] };
    })();
  }
}
