import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { InstallationId } from '../../../shared/mcp-installation';
import { ServiceVerifier } from './attestation';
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
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const lifetime: number[] = [];
  const records = new Map<string, Binding>();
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
    change: {} as Record<string, unknown>, beforeAttest: async () => {}, proof: 'valid',
    generation: 1, family: 'family-1', expires: 300, evidenceLifetime: 60, persist: true,
    denyOwner: false, currentPrior: true, outages: 0,
    onChallenge: () => {},
  };
  const host: ConnectionHost = {
    shutdown: service.shutdown.signal,
    verifier: new ServiceVerifier(jkt => proofs.some(proof => proof.jkt === jkt)),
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
      if (service.denyOwner || authorization.has('prior_family_id') || authorization.has('prior_generation')) {
        throw new Error('authorization-refused');
      }
      transaction = service.mutateCallback({
        host: '127.0.0.1:49152', peer: '127.0.0.1', method: 'GET',
        target: '/oauth/callback?' + new URLSearchParams({
          iss: issuer, code: 'synthetic-code', state: authorization.get('state')!,
        }),
      });
      callback(transaction);
      service.replayAccepted = callback(transaction);
    },
    commit(binding, prior, key, _access, _refresh, until) {
      const saved = records.get(binding.installationId);
      if (!service.currentPrior || !service.persist || (saved?.familyId ?? null) !== (prior?.familyId ?? null)
        || saved?.serviceGeneration !== prior?.serviceGeneration) return false;
      records.set(binding.installationId, binding);
      lifetime.push(until);
      keys.push(key);
      registrations.push(binding);
      return true;
    },
  };
  const transport: Transport = {
    async jwks(endpoint) {
      if (endpoint !== pins.jwks) throw new Error('unexpected');
      return JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test' }] });
    },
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
      if (request.endpoint === pins.resource) {
        return { status: 200, outcome: 'success', deliver: accept => accept({}) };
      }
      if (request.endpoint === pins.attest) {
        events.push('attest');
        await service.beforeAttest();
        if (service.outages-- > 0) return { status: 503, outcome: 'failed' };
        const { nonce, v } = request.body as Record<string, unknown>;
        if (service.proof === 'unavailable' || !valid || !nonce || v !== 1 || Object.keys(request.body).length !== 2
          || request.authorization !== 'DPoP synthetic-access' || claims.ath !== hash('synthetic-access')) {
          return { status: 401, outcome: 'failed' };
        }
        const client = authorization.get('client_id');
        const evidence = {
          v, iss: issuer, aud: client, client_id: client, installation_id: service.target.serviceId,
          agent_id: service.target.agentRef, resource: pins.resource, family_id: service.family,
          generation: service.generation, cnf: { jkt: service.wrongKey ? randomId() : jkt },
          nonce, iat: service.now, exp: service.now + service.evidenceLifetime, jti: randomId(),
          status: 'active', ...service.change,
        };
        const input = [{ typ: 'mcp-attest+jwt', alg: 'ES256', kid: 'test' }, evidence]
          .map(value => Buffer.from(JSON.stringify(value)).toString('base64url')).join('.');
        const signed = input + '.' + sign('sha256', Buffer.from(input), {
          key: privateKey, dsaEncoding: 'ieee-p1363',
        }).toString('base64url');
        return { status: 200, outcome: 'success', deliver: accept => accept(
          service.proof === 'missing' ? undefined : service.proof === 'invalid' ? input : signed) };
      }
      events.push('exchange');
      await service.beforeReply();
      if (service.busy) return { status: 503, outcome: 'temporarily_unavailable', processed: false };
      const body = {
        token_type: service.tokenType, access_token: 'synthetic-access', refresh_token: 'synthetic-refresh',
        expires_in: service.expires, family_id: service.family, generation: service.generation,
      };
      return { status: 200, outcome: 'success', deliver: accept => accept(body) };
    },
  };
  return { target, host, service, events, sent, proofs, registrations, keys, lifetime, records,
    authorization: () => authorization, lateCallback: () => callback(transaction) };
}

describe('installation authorization', () => {
  it('uses a token without confirmation fields only for attestation until signed proof succeeds', async () => {
    const { host, target, service, registrations, sent, keys, lifetime } = fixture();
    let stop!: () => void;
    let resume!: () => void;
    const held = new Promise<void>(resolve => { stop = resolve; });
    service.beforeAttest = () => new Promise<void>(resolve => { resume = resolve; stop(); });
    const pending = connect(host, target, null);
    await held;
    expect(sent.filter(r => r.authorization).map(r => r.endpoint)).toEqual([pins.attest]);
    expect(sent[2].body).toEqual({ v: 1, nonce: expect.stringMatching(/^[\w-]{43}$/) });
    expect(keys).toHaveLength(0);
    expect(registrations).toHaveLength(0);
    resume();
    expect(await pending).toBe('connected');
    expect(lifetime).toEqual([1055]);
  });

  it.each(['invalid', 'missing', 'unavailable'])('clears staged credentials on %s evidence', async proof => {
    const { host, target, service, registrations, sent, keys } = fixture();
    service.proof = proof;
    const fill = vi.spyOn(Buffer.prototype, 'fill');
    const cleared: Buffer[] = [];
    try {
      expect(await connect(host, target, null)).toBe('failed');
      for (const [i, bytes] of fill.mock.contexts.entries()) {
        if (Buffer.isBuffer(bytes) && fill.mock.calls[i][0] === 0) cleared.push(bytes);
      }
    } finally {
      fill.mockRestore();
    }
    for (const value of ['synthetic-access', 'synthetic-refresh']) {
      expect(cleared.some(bytes => bytes.length === value.length && bytes.every(byte => byte === 0))).toBe(true);
    }
    expect(sent.filter(r => r.authorization).map(r => r.endpoint)).toEqual([pins.attest]);
    expect(keys).toHaveLength(0);
    expect(registrations).toHaveLength(0);
  });

  it.each(['aud', 'client_id', 'installation_id', 'agent_id', 'resource', 'family_id', 'generation',
    'nonce', 'status', 'iss'])('refuses signed %s drift before publication', async field => {
    const { host, target, service, registrations } = fixture();
    service.change = { [field]: field === 'generation' ? 2 : randomId() };
    expect(await connect(host, target, null)).toBe('failed');
    expect(registrations).toHaveLength(0);
  });

  it.each(['token', 'proof', 'expired', 'near', 'retired'])('bounds usable time for %s', async mode => {
    const { host, target, service, lifetime, sent } = fixture();
    service.expires = 60;
    service.beforeReply = async () => { service.now += 7; };
    if (mode === 'proof') service.evidenceLifetime = 12;
    if (mode === 'near') service.evidenceLifetime = 5;
    if (mode === 'expired') service.beforeAttest = async () => { service.now += 60; };
    if (mode === 'retired') service.beforeAttest = async () => { service.revision++; };
    await connect(host, target, null);
    expect(lifetime).toEqual(mode === 'token' ? [1055] : mode === 'proof' ? [1014] : []);
    expect(sent).toHaveLength(3);
  });

  it('requires generation one for a new registration even when both replies agree', async () => {
    const { host, target, service, registrations } = fixture();
    service.generation = 2;
    expect(await connect(host, target, null)).toBe('failed');
    expect(registrations).toHaveLength(0);
  });

  it.each(['recover', 'repeated', 'restart', 'revoke', 'deadline', 'storage', 'family', 'generation'])(
    'keeps pending rotation non-authorizing through %s', async mode => {
      const { host, target, service, registrations, keys, events, sent } = fixture();
      expect(await connect(host, target, null)).toBe('connected');
      const binding = registrations[0];
      const key = keys[0];
      events.length = 0;
      service.expires = 60;
      service.outages = mode === 'repeated' ? 2 : 1;
      if (mode === 'family') service.family = 'new-family';
      if (mode === 'generation') service.generation++;
      let reserved = false;
      let pending: string | undefined;
      let committed = false;
      let published = false;
      const writer: RefreshHost = {
        ...host, current: () => service.active,
        reserve() {
          if (reserved) return false;
          reserved = true;
          return true;
        },
        withRefresh(_binding, _attempt, use) { use('old-refresh'); },
        stage(_binding, id, access, next, until) {
          events.push('stage');
          if (mode === 'storage' || access !== 'synthetic-access' || next !== 'synthetic-refresh'
            || until !== 1055) return false;
          pending = id;
          return true;
        },
        persist(_binding, id) {
          events.push('persist');
          committed = pending === id;
          pending = undefined;
          return committed;
        },
        publish() { published = committed; return published; },
      };
      service.beforeAttest = async () => {
        if (!pending || published) throw new Error('invalid-state');
        if (mode === 'restart') service.launch = 'replacement';
        if (mode === 'revoke') { service.active = false; pending = undefined; }
        if (mode === 'deadline') service.now += 15;
      };
      expect(await refresh(writer, binding, key)).toBe(mode === 'recover' ? 'updated' : 'failed');
      expect(published).toBe(mode === 'recover');
      expect(committed).toBe(published);
      expect(service.takes).toBe(1);
      expect(sent.filter(request => request.endpoint === pins.token)).toHaveLength(2);
      if (mode === 'restart') {
        expect(pending).toBeDefined();
        expect(await refresh({ ...writer }, binding, key)).toBe('failed');
        expect(published).toBe(false);
      }
      if (mode === 'revoke') expect(pending).toBeUndefined();
      if (mode === 'recover' || mode === 'repeated') {
        expect(events).toEqual(['exchange', 'stage', 'attest', 'attest', ...(published ? ['persist'] : [])]);
        expect(sent[4].body).not.toEqual(sent[5].body);
      } else if (mode === 'family' || mode === 'generation') expect(events).toEqual(['exchange']);
      else if (mode === 'storage') expect(events).toEqual(['exchange', 'stage']);
      else expect(events).toEqual(['exchange', 'stage', 'attest']);
    },
  );

  it.each(['none', 'verified', 'repeated', 'missing', 'wrong-status', 'unused', 'retired'])(
    'allows one synchronous refresh redelivery only for a validated nonce (%s)', async mode => {
      const { host, target, service, registrations, keys, sent } = fixture();
      expect(await connect(host, target, null)).toBe('connected');
      service.challengeCount = mode === 'none' ? 0 : mode === 'repeated' ? 2 : 1;
      if (mode === 'missing') service.challenge = '';
      if (mode === 'wrong-status') service.status = 401;
      if (mode === 'retired') service.onChallenge = () => { service.revision++; };
      const attempts: string[] = [];
      const consumed: boolean[] = [];
      let late: (() => boolean) | undefined;
      const writer: RefreshHost = {
        ...host, current: () => true, reserve: () => true,
        withRefresh(_binding, attempt, use, retry) {
          attempts.push(attempt);
          if (retry) {
            late = retry.consume;
            if (mode !== 'unused') consumed.push(retry.consume(), retry.consume());
          }
          use('old-refresh');
          use('old-refresh');
        },
        stage: () => true, persist: () => true, publish: () => true,
      };
      const result = await refresh(writer, registrations[0], keys[0]);
      expect(result).toBe(mode === 'verified' || mode === 'none' ? 'updated' : 'failed');
      const valid = mode === 'verified' || mode === 'repeated';
      expect(attempts).toHaveLength(valid || mode === 'unused' ? 2 : 1);
      expect(new Set(attempts).size).toBe(1);
      expect(consumed).toEqual(valid ? [true, false] : []);
      if (late) expect(late()).toBe(false);
      expect(sent.slice(3).filter(r => r.endpoint === pins.token)).toHaveLength(valid ? 2 : 1);
    },
  );

  it.each(['success', 'persist', 'crash', 'revoke', 'restart', 'family', 'generation', 'key', 'expired'])(
    'serializes refresh and gates publication after %s', async mode => {
      const { host, target, service, registrations, keys, events, sent } = fixture();
      expect(await connect(host, target, null)).toBe('connected');
      const binding = registrations[0];
      const key = keys[0];
      events.length = 0;
      let spent = false;
      const writer: RefreshHost = {
        ...host, current: () => service.active,
        reserve() {
          if (spent) return false;
          spent = true;
          events.push('reserve');
          return true;
        },
        withRefresh(_binding, _attempt, use) { use('old-refresh'); },
        stage() { events.push('stage'); return true; },
        persist() {
          events.push('persist');
          if (mode === 'crash') throw new Error('interrupted');
          if (mode === 'restart') service.revision++;
          return mode !== 'persist';
        },
        publish() { events.push('publish'); return true; },
      };
      if (mode === 'family') service.change = { family_id: 'new-family' };
      if (mode === 'generation') service.change = { generation: 2 };
      if (mode === 'key') service.wrongKey = true;
      let stop!: () => void;
      let resume!: () => void;
      const held = new Promise<void>(resolve => { stop = resolve; });
      service.beforeAttest = () => new Promise<void>(resolve => { resume = resolve; stop(); });
      const result = refresh(writer, binding, key);
      await held;
      expect(events).toEqual(['reserve', 'exchange', 'stage', 'attest']);
      expect(await refresh(writer, binding, key)).toBe('failed');
      if (mode === 'revoke') service.active = false;
      if (mode === 'expired') service.now += 15;
      resume();
      expect(await result).toBe(mode === 'success' ? 'updated' : 'failed');
      const reached = ['success', 'persist', 'crash', 'restart'].includes(mode);
      expect(events).toEqual(['reserve', 'exchange', 'stage', 'attest', ...(reached ? ['persist'] : []),
        ...(mode === 'success' ? ['publish'] : [])]);
      // The durable reservation survives a fresh writer and refuses the old token.
      expect(await refresh({ ...writer }, binding, key)).toBe('failed');
      expect(sent).toHaveLength(5);
    },
  );

  it.each(['success', 'repeat', 'changed-access', 'wrong-status'])(
    'binds resource proof, body and one 401 retry for %s', async mode => {
      const { host, target, service, registrations, keys, sent, proofs } = fixture();
      expect(await connect(host, target, null)).toBe('connected');
      service.challengeCount = mode === 'repeat' ? 2 : 1;
      service.status = mode === 'wrong-status' ? 400 : 401;
      let access = 'synthetic-access';
      const ath = hash(access);
      if (mode === 'changed-access') service.onChallenge = () => { access = 'replacement'; };
      const delivered = vi.fn();
      const sentOk = await keys[0].send({
        host, lease: host.lease()!, now: host.now, current: () => true,
        deadline: service.now + 15, signal: service.shutdown.signal,
      }, {
        kind: 'resource', target: registrations[0], ath, body: '{}', withAccess: use => use(access),
      }, delivered);
      expect(sentOk).toBe(mode === 'success');
      expect(delivered).toHaveBeenCalledTimes(mode === 'success' ? 1 : 0);
      expect(sent.slice(3)).toHaveLength(mode === 'success' || mode === 'repeat' ? 2 : 1);
      for (const request of sent.slice(3)) {
        expect(request).toMatchObject({ endpoint: pins.resource, body: '{}', authorization: 'DPoP synthetic-access' });
      }
      expect(proofs.slice(3).every(proof => proof.valid && proof.ath === ath)).toBe(true);
      if (proofs[4]) {
        expect(proofs[4].nonce).toBe(service.challenge);
        expect(proofs[4].jti).not.toBe(proofs[3].jti);
      }
    },
  );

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
      stage: () => true, persist: () => true,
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
    expect(sent).toHaveLength(mode === 'authorized' || mode === 'lost' ? 5 : 4);
    expect(sent[3].body).toMatchObject({ grant_type: 'refresh_token', resource: pins.resource });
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
      expect(sent).toHaveLength(mode === 'authorized' ? 3 : 2);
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
    expect(events).toEqual(['bind 127.0.0.1:0', 'register', 'authorize', 'exchange', 'attest', 'closed']);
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
    expect(proofs.every(proof => proof.valid && proof.jkt === auth.get('dpop_jkt'))).toBe(true);
    expect(proofs.map(p => p.ath)).toEqual([undefined, undefined, hash('synthetic-access')]);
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

  it('rebinds only the approved installation with its recorded client, new key and fresh PKCE', async () => {
    const { host, target, registrations, service, authorization, records, events } = fixture();
    const other = fixture();
    expect(await connect(host, target, null)).toBe('connected');
    const first = authorization();
    service.target = other.target;
    service.family = 'other-family';
    expect(await connect(host, other.target, null)).toBe('connected');
    service.target = { ...target, generation: 2 };
    service.family = 'family-2';
    service.generation = 2;
    expect(await connect(host, service.target, registrations[0])).toBe('connected');
    expect(new Set(registrations.map(row => row.jkt)).size).toBe(3);
    expect(new Set(registrations.map(row => row.clientId)).size).toBe(2);
    expect(events.filter(event => event === 'register')).toHaveLength(2);
    expect(records.get(other.target.installationId)).toBe(registrations[1]);
    expect(registrations[2]).toMatchObject({
      clientId: registrations[0].clientId, serviceGeneration: 2, familyId: 'family-2',
    });
    const current = authorization();
    for (const name of ['agent_id', 'client_id', 'installation_id', 'resource']) {
      expect(current.get(name)).toBe(first.get(name));
    }
    expect(current.get('prompt')).toBe('login');
    expect(current.get('dpop_jkt')).not.toBe(first.get('dpop_jkt'));
    expect(current.get('code_challenge')).not.toBe(first.get('code_challenge'));
    expect(current.has('prior_generation') || current.has('prior_family_id')).toBe(false);
  });

  it.each(['prior_family_id', 'prior_generation'])('models rejection of unsupported %s at authorization', async field => {
    const { host, target, registrations, sent } = fixture();
    const original = host.open;
    host.open = (url, signal) => {
      url.searchParams.set(field, '1');
      return original(url, signal);
    };
    expect(await connect(host, target, null)).toBe('failed');
    expect(registrations).toHaveLength(0);
    expect(sent.map(r => r.endpoint)).toEqual([pins.registration]);
  });

  it.each(['same', 'skipped', 'old-family', 'old-key', 'stale-prior', 'owner-denied'])(
    'refuses a %s rebind without replacing the registration', async mode => {
      const { host, target, service, registrations } = fixture();
      expect(await connect(host, target, null)).toBe('connected');
      service.target = { ...target, generation: 2 };
      // Exactly one successor prevents silently adopting an intervening replacement.
      service.generation = mode === 'same' ? 1 : mode === 'skipped' ? 3 : 2;
      if (mode !== 'old-family') service.family = 'family-2';
      if (mode === 'old-key') service.change = { cnf: { jkt: registrations[0].jkt } };
      if (mode === 'owner-denied') service.denyOwner = true;
      if (mode === 'stale-prior') service.currentPrior = false;
      expect(await connect(host, service.target, registrations[0])).toBe('failed');
      expect(service.client).toBe(1);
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

  it('keeps the authorization code exchange bound to one validated challenge', async () => {
    const { host, target, service, sent, proofs } = fixture();
    service.mutateCallback = request => { service.challengeCount = 1; return request; };
    expect(await connect(host, target, null)).toBe('connected');
    expect(sent[1].endpoint).toBe(pins.token);
    expect(sent[2].body).toEqual(sent[1].body);
    expect(proofs[2].nonce).toBe(service.challenge);
    expect(proofs[1].jti).not.toBe(proofs[2].jti);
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
