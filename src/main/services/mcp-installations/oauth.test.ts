import { createHash, createPublicKey, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { InstallationId } from '../../../shared/mcp-installation';
import { randomId, type Binding, type CallbackRequest, type Target } from './host-entry';
import { connect, refresh, type ConnectionHost, type FamilyKey, type RefreshHost, type ServiceRequest, type Transport } from './oauth';

const issuer = 'https://service.example';
const pins = {
  issuer, registration: issuer + '/register', authorization: issuer + '/authorize', token: issuer + '/token',
  scope: 'tools', resource: issuer + '/resource', attest: issuer + '/attest',
  revoke: issuer + '/revoke', jwks: issuer + '/installations/jwks',
};

function hash(text: string) {
  return createHash('sha256').update(text).digest('base64url');
}

function fixture() {
  const target: Target = {
    installationId: randomId() as InstallationId, serviceId: randomId(), agentRef: randomId(),
    generation: 1, lifecycleEpoch: 4, pins,
  };
  const events: string[] = [];
  const sent: ServiceRequest[] = [];
  const proofs: Array<{ jkt: string; valid: boolean; nonce?: string; jti: string; ath?: string }> = [];
  const registrations: Binding[] = [];
  const keys: FamilyKey[] = [];
  const challenge = randomId();
  let callback!: (input: CallbackRequest) => boolean;
  let authorization!: URLSearchParams;
  let transaction!: CallbackRequest;
  const service = {
    target, launch: 'start', revision: 1, shutdown: new AbortController(), beforeWrite: () => {},
    beforeReply: async () => {}, beforeRetry: async () => {},
    approved: true, now: 1000, highWater: 4, active: true, takes: 0, client: 0, challenge,
    challengeCount: 0, status: 400, lost: false, failAfterChallenge: false,
    tokenType: 'DPoP', wrongKey: false, replayAccepted: false, busy: false,
    mutateCallback: (input: CallbackRequest) => input,
    mutateConsent: (input: Record<string, unknown>) => input,
    onChallenge: () => {},
  };
  const host: ConnectionHost = {
    shutdown: service.shutdown.signal,
    lease: () => ({
      installationId: service.target.installationId, generation: service.target.generation,
      launch: service.launch, revision: service.revision,
    }),
    write(_lease, effect) { service.beforeWrite(); return effect(transport); },
    now: () => service.now,
    current: input => service.active && input.lifecycleEpoch >= service.highWater,
    approve: () => { service.takes++; return service.approved; },
    listener: {
      async bind(address, port, receive) {
        events.push(`bind ${address}:${port}`);
        callback = receive;
        return { port: 49152, close: () => events.push('closed') };
      },
    },
    async open(url) {
      events.push('authorize');
      authorization = url.searchParams;
      transaction = service.mutateCallback({
        host: '127.0.0.1:49152', peer: '127.0.0.1', method: 'GET',
        target: '/oauth/callback?' + new URLSearchParams({
          iss: issuer, code: 'synthetic-code', state: authorization.get('state')!,
        }),
      });
      callback(transaction);
      service.replayAccepted = callback(transaction);
    },
    commit(binding, _prior, key) { keys.push(key); registrations.push(binding); return true; },
  };
  const transport: Transport = {
    async jwks() { throw new Error('unexpected'); },
    async post(request) {
      sent.push(request);
      const [header, payload, signature] = request.dpop.split('.');
      const { jwk, typ, alg } = JSON.parse(Buffer.from(header, 'base64url').toString());
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
      const jkt = hash(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }));
      const valid = typ === 'dpop+jwt' && alg === 'ES256' && !('d' in jwk)
        && claims.htu === request.endpoint && claims.htm === 'POST' && claims.iat === service.now
        && verify('sha256', Buffer.from(header + '.' + payload),
          { key: createPublicKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' },
          Buffer.from(signature, 'base64url'));
      proofs.push({ ...claims, jkt, valid });
      if (service.lost) throw new Error('synthetic-failure');
      if (service.challengeCount-- > 0) {
        service.onChallenge();
        await service.beforeRetry();
        if (service.failAfterChallenge) return { status: 400, outcome: 'failed' };
        return { outcome: 'use_dpop_nonce', status: service.status, processed: false, nonce: service.challenge };
      }
      if (request.endpoint === pins.registration) {
        events.push('register');
        const client_id = 'client-' + ++service.client;
        return { status: 201, outcome: 'success', deliver: accept => accept({ client_id }) };
      }
      events.push('exchange');
      await service.beforeReply();
      if (service.busy) return { status: 503, outcome: 'temporarily_unavailable', processed: false };
      const body = {
        token_type: service.tokenType, access_token: 'synthetic-access', refresh_token: 'synthetic-refresh',
        expires_in: 300, family_id: 'family-' + service.client, generation: service.client,
        cnf: { jkt: service.wrongKey ? randomId() : jkt },
        owner: service.mutateConsent({
          fresh_login: true, original_owner: true, consented: true,
          installation_id: authorization.get('installation_id'), client_id: authorization.get('client_id'),
          dpop_jkt: authorization.get('dpop_jkt'), resource: authorization.get('resource'),
          agent_id: authorization.get('agent_id'), prior_family_id: authorization.get('prior_family_id'),
          prior_generation: Number(authorization.get('prior_generation')) || null,
        }),
      };
      return { status: 200, outcome: 'success', deliver: accept => accept(body) };
    },
  };
  return { target, host, service, events, sent, proofs, registrations, keys,
    authorization: () => authorization, lateCallback: () => callback(transaction) };
}

describe('installation authorization', () => {
  it('keeps reconnect unconfirmed on a definite service non-commit', async () => {
    const { target, host, service, registrations } = fixture();
    expect(await connect(host, target, null)).toBe('connected');
    service.target = { ...target, generation: 2 };
    service.busy = true;
    expect(await connect(host, service.target, registrations[0])).toEqual({
      connection: 'temporarily_unavailable', revocation: 'unconfirmed',
    });
    expect(registrations).toHaveLength(1);
  });

  it.each(['authorized', 'retired', 'shutdown', 'lost'])('conditions refresh publication on its original lease for %s', async mode => {
    const { target, host, service, sent, keys, registrations } = fixture();
    expect(await connect(host, target, null)).toBe('connected');
    let spent = false;
    let published = 0;
    const writer: RefreshHost = {
      ...host, current: () => service.active,
      reserve() {
        if (spent) return false;
        spent = true;
        return true;
      },
      withRefresh(_binding, _attempt, use) { use('synthetic-refresh'); },
      publish() { published++; return true; },
    };
    let stop!: () => void;
    let resume!: () => void;
    const held = new Promise<void>(resolve => { stop = resolve; });
    service.beforeReply = () => new Promise<void>(resolve => { resume = resolve; stop(); });
    const pending = refresh(writer, registrations[0], keys[0]);
    await held;
    if (mode === 'retired') service.revision++;
    if (mode === 'shutdown') service.shutdown.abort();
    if (mode === 'lost') service.wrongKey = true;
    resume();
    await pending;
    await refresh(writer, registrations[0], keys[0]);
    expect(sent).toHaveLength(3);
    expect(sent[2].body).toMatchObject({ grant_type: 'refresh_token', resource: pins.resource });
    expect(published).toBe(mode === 'authorized' ? 1 : 0);
  });

  it.each(['authorized', 'shutdown', 'timeout', 'restart', 'generation', 'revision'])(
    'fences delayed token and refresh publication after %s', async mode => {
      const { target, host, service, sent, registrations, events } = fixture();
      let stop!: () => void;
      let resume!: () => void;
      const held = new Promise<void>(resolve => { stop = resolve; });
      service.beforeReply = () => new Promise<void>(resolve => { resume = resolve; stop(); });
      const pending = connect(host, target, null);
      await held;
      if (mode === 'shutdown') service.shutdown.abort();
      if (mode === 'timeout') service.now += 300;
      if (mode === 'restart') service.launch = 'new';
      if (mode === 'generation') service.target = { ...target, generation: 2 };
      if (mode === 'revision') service.revision++;
      if (mode === 'shutdown') {
        // The adapter still holds the reply. Shutdown must release the listener anyway.
        await pending;
        expect(events.at(-1)).toBe('closed');
      }
      resume();
      await pending;
      expect(sent).toHaveLength(2);
      expect(registrations).toHaveLength(mode === 'authorized' ? 1 : 0);
      expect(events.at(-1)).toBe('closed');
    },
  );

  it('suppresses a queued nonce retry if the lease changes while the challenge is held', async () => {
    const { target, host, service, sent, registrations } = fixture();
    let stop!: () => void;
    let resume!: () => void;
    const held = new Promise<void>(resolve => { stop = resolve; });
    service.challengeCount = 1;
    service.beforeRetry = () => new Promise<void>(resolve => { resume = resolve; stop(); });
    const pending = connect(host, target, null);
    await held;
    service.revision++;
    resume();
    await pending;
    expect(sent).toHaveLength(1);
    expect(registrations).toHaveLength(0);
  });

  it('checks again inside the writer between preparation and the actual send', async () => {
    const { target, host, service, sent, events, registrations } = fixture();
    service.beforeWrite = () => {
      if (events.includes('authorize')) service.launch = 'replacement';
    };
    await connect(host, target, null);
    expect(events).toContain('authorize');
    expect(sent).toHaveLength(1);
    expect(registrations).toHaveLength(0);
  });

  it('binds first, uses one exact redirect and ties S256 and DPoP to the new registration', async () => {
    const { host, target, events, sent, proofs, service, authorization, lateCallback, registrations } = fixture();
    expect(await connect(host, target, null)).toBe('connected');
    expect(events).toEqual(['bind 127.0.0.1:0', 'register', 'authorize', 'exchange', 'closed']);
    expect(sent[0].body).toMatchObject({
      redirect_uris: ['http://127.0.0.1/oauth/callback'], installation_id: target.serviceId,
      token_endpoint_auth_method: 'none',
    });
    const auth = authorization();
    const exchange = sent[1].body as Record<string, string>;
    expect(auth.get('redirect_uri')).toBe('http://127.0.0.1:49152/oauth/callback');
    expect(exchange.redirect_uri).toBe(auth.get('redirect_uri'));
    expect(auth.get('code_challenge_method')).toBe('S256');
    expect(hash(exchange.code_verifier)).toBe(auth.get('code_challenge'));
    expect(auth.get('installation_id')).toBe(target.serviceId);
    expect(auth.get('agent_id')).toBe(target.agentRef);
    expect(auth.toString()).not.toContain(target.installationId);
    expect(auth.get('resource')).toBe(pins.resource);
    expect(exchange.resource).toBe(pins.resource);
    expect(proofs.every(proof => proof.valid && !proof.ath && proof.jkt === auth.get('dpop_jkt'))).toBe(true);
    expect(registrations[0].jkt).toBe(proofs[0].jkt);
    expect(service.replayAccepted || lateCallback()).toBe(false);
  });

  it.each([
    { host: 'localhost:49152' }, { host: '[::1]:49152' }, { host: '127.0.0.1:49151' },
    { peer: '0.0.0.0' }, { method: 'POST' },
  ])('rejects a substituted callback %o', async change => {
    const { host, target, service, sent } = fixture();
    service.mutateCallback = request => ({ ...request, ...change });
    expect(await connect(host, target, null)).toBe('failed');
    expect(sent).toHaveLength(1);
  });

  it.each(['path', 'state', 'iss', 'duplicate', 'expired', 'generation'])('rejects callback drift in %s', async field => {
    const { host, target, service, sent } = fixture();
    service.mutateCallback = request => {
      if (field === 'expired') service.now += 300;
      if (field === 'generation') service.active = false;
      const path = field === 'path' ? request.target.replace('/callback', '/different')
        : field === 'duplicate' ? request.target + '&code=second' : request.target.replace(field + '=', field + '=x');
      return { ...request, target: path };
    };
    expect(await connect(host, target, null)).toBe('failed');
    expect(sent).toHaveLength(1);
  });

  it('uses separate clients and keys for each installation and generation', async () => {
    const { host, target, registrations, service } = fixture();
    const other = fixture();
    expect(await connect(host, target, null)).toBe('connected');
    service.target = other.target;
    expect(await connect(host, other.target, null)).toBe('connected');
    service.target = { ...target, generation: 2 };
    expect(await connect(host, service.target, registrations[0])).toBe('connected');
    expect(new Set(registrations.map(row => row.jkt)).size).toBe(3);
    expect(new Set(registrations.map(row => row.clientId)).size).toBe(3);
  });

  it.each(['fresh_login', 'original_owner', 'consented', 'installation_id', 'prior_family_id',
    'prior_generation', 'agent_id', 'resource', 'dpop_jkt', 'client_id'])(
    'refuses rebind or lost-key recovery without fresh service proof of %s', async field => {
      const { host, target, service, registrations } = fixture();
      expect(await connect(host, target, null)).toBe('connected');
      service.mutateConsent = proof => ({ ...proof, [field]: false });
      service.target = { ...target, generation: 2 };
      expect(await connect(host, service.target, registrations[0])).toBe('failed');
      expect(service.client).toBe(2);
      expect(registrations).toHaveLength(1);
    },
  );

  it('requires new host consent to register again after an unbound client expires', async () => {
    const { host, target, service, sent } = fixture();
    service.mutateCallback = request => ({ ...request, method: 'POST' });
    expect(await connect(host, target, null)).toBe('failed');
    service.now += 86400;
    service.approved = false;
    expect(await connect(host, target, null)).toBe('failed');
    expect(service.takes).toBe(2);
    expect(sent).toHaveLength(1);
  });

  it('requires the host to retain the monotonic lifecycle epoch across abandoned reservations', async () => {
    const { host, target, service, sent } = fixture();
    // Abandonment spends a reservation but stores no lifecycle high-water mark in the registry.
    service.highWater = target.lifecycleEpoch + 1;
    expect(await connect(host, target, null)).toBe('failed');
    expect(sent).toHaveLength(0);
  });

  it.each(['bearer', 'wrong-key'])('refuses %s token responses', async kind => {
    const { host, target, service, registrations } = fixture();
    if (kind === 'bearer') service.tokenType = 'Bearer';
    else service.wrongKey = true;
    expect(await connect(host, target, null)).toBe('failed');
    expect(registrations).toHaveLength(0);
  });

  it('retries a verified registration nonce once with the same body and a new proof', async () => {
    const { host, target, service, sent, proofs } = fixture();
    service.challengeCount = 1;
    expect(await connect(host, target, null)).toBe('connected');
    expect(sent[0].body).toEqual(sent[1].body);
    expect(proofs[1].nonce).toBe(service.challenge);
    expect(proofs[1].jti).not.toBe(proofs[0].jti);
    expect(proofs[1].jkt).toBe(proofs[0].jkt);
  });

  it.each(['repeat', 'missing', 'malformed', 'changed', 'deadline', 'lost', 'ambiguous', 'wrong-status'])(
    'stops registration on %s without replaying an uncertain effect', async mode => {
      const { host, target, service, sent } = fixture();
      service.challengeCount = mode === 'repeat' ? 2 : 1;
      if (mode === 'missing') service.challenge = '';
      if (mode === 'malformed') service.challenge = '*';
      if (mode === 'changed') service.onChallenge = () => { service.active = false; };
      if (mode === 'deadline') service.onChallenge = () => { service.now += 300; };
      if (mode === 'lost') service.lost = true;
      if (mode === 'ambiguous') service.failAfterChallenge = true;
      if (mode === 'wrong-status') service.status = 401;
      expect(await connect(host, target, null)).toBe('failed');
      expect(sent).toHaveLength(mode === 'repeat' ? 2 : 1);
    },
  );
});
