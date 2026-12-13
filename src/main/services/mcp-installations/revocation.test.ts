import { createPublicKey, generateKeyPairSync, sign, verify, webcrypto } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { InstallationId } from '../../../shared/mcp-installation';
import { ServiceVerifier } from './attestation';
import { randomId, type Binding } from './host-entry';
import { FamilyKey, type Transport } from './oauth';
import { revoke, type RevocationHost, type RevocationRecord } from './revocation';

async function fixture() {
  const issuer = 'https://service.example';
  const target = {
    installationId: randomId() as InstallationId, serviceId: randomId(), agentRef: randomId(),
    lifecycleEpoch: 2, generation: 5, serviceGeneration: 3, clientId: 'client', familyId: 'retired',
    pins: {
      issuer, registration: issuer + '/register', authorization: issuer + '/authorize', token: issuer + '/token',
      resource: issuer + '/resource', attest: issuer + '/attest', revoke: issuer + '/revoke',
      jwks: issuer + '/installations/jwks', scope: 'tools',
    },
  };
  const key = await FamilyKey.generate(target);
  const b: Binding = { ...target, jkt: key.jkt };
  const job = { binding: b, requestId: randomId(), deniedAt: 1000 };
  const verifier = new ServiceVerifier(jkt => jkt === key.jkt);
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const service = {
    revision: 1, beforeReceipt: async () => {}, beforeKey: async () => {},
    now: 1000, available: true, current: true, lost: false, unsigned: false, challengeCount: 0,
    revoked: false, confirms: 0, nonce: randomId(), busy: false, journal: new Map<string, RevocationRecord>(),
    change: {} as Record<string, unknown>, onPost: () => {}, typ: 'mcp-revoke-receipt+jwt',
  };
  const requests: Array<{
    claims: Record<string, unknown>; valid: boolean; proofNonce?: string; proofId: string;
  }> = [];
  const host: RevocationHost = {
    lease: () => ({
      installationId: b.installationId, generation: b.generation, launch: 'job', revision: service.revision,
    }),
    write(_lease, effect) { return effect(transport); },
    now: () => service.now,
    current: input => service.current && input.requestId === job.requestId && input.binding.familyId === b.familyId,
    async useRetiredKey(_job, use) {
      if (service.available) {
        await service.beforeKey();
        await use(key);
      }
    },
    journal: {
      read: id => service.journal.get(id) ?? null,
      commit(version, record) {
        if ((service.journal.get(record.requestId)?.version ?? null) !== version) return false;
        service.journal.set(record.requestId, record);
        if (record.state === 'confirmed') service.confirms++;
        return true;
      },
    },
  };
  const transport: Transport = {
    async jwks() {
      return JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test' }] });
    },
    async post(request) {
      const [h, p, sig] = String(request.body).split('.');
      const header = JSON.parse(Buffer.from(h, 'base64url').toString());
      const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
      const proof = JSON.parse(Buffer.from(request.dpop.split('.')[1], 'base64url').toString());
      const family = createPublicKey({ key: key.jwk, format: 'jwk' });
      const valid = verify('sha256', Buffer.from(h + '.' + p), { key: family, dsaEncoding: 'ieee-p1363' },
        Buffer.from(sig, 'base64url')) && header.typ === 'mcp-revoke+jwt' && header.alg === 'ES256'
        && proof.htm === 'POST' && proof.htu === b.pins.revoke && request.endpoint === b.pins.revoke
        && !proof.ath && !request.authorization;
      requests.push({ claims, valid, proofNonce: proof.nonce, proofId: proof.jti });
      service.onPost();
      if (service.challengeCount-- > 0) {
        return { status: 400, outcome: 'use_dpop_nonce', processed: false, nonce: service.nonce };
      }
      if (service.busy) return { status: 503, outcome: 'temporarily_unavailable', processed: false };
      service.revoked = true;
      if (service.lost) throw new Error('synthetic-failure');
      const receipt = {
        v: 1, iss: issuer, aud: b.clientId, client_id: b.clientId, installation_id: b.serviceId,
        agent_id: b.agentRef, resource: b.pins.resource, family_id: b.familyId, generation: b.serviceGeneration,
        cnf: { jkt: key.jkt }, nonce: claims.nonce, iat: service.now, exp: service.now + 60, jti: randomId(),
        status: 'revoked', revoked_at: 1000, request_id: job.requestId,
        coverage: ['codes', 'access', 'refresh', 'descendants', 'subscriptions'], ...service.change,
      };
      const input = [{ alg: 'ES256', typ: service.typ, kid: 'test' }, receipt]
        .map(value => Buffer.from(JSON.stringify(value)).toString('base64url')).join('.');
      await service.beforeReceipt();
      const response = service.unsigned ? receipt : input + '.' + sign('sha256', Buffer.from(input), {
        key: privateKey, dsaEncoding: 'ieee-p1363',
      }).toString('base64url');
      return { status: 200, outcome: 'success', deliver: accept => accept(response) };
    },
  };
  return { host, job, verifier, service, requests, run: () => revoke(job, host, verifier) };
}

describe('installation revocation', () => {
  it('resumes a definite non-commit from the journal with the same scope and fresh proofs', async () => {
    const { service, job, requests, run, host } = await fixture();
    service.busy = true;
    expect((await run()).revocation).toBe('unconfirmed');
    expect(service.revoked).toBe(false);
    const pending = service.journal.get(job.requestId)!;
    expect(pending).toMatchObject({ state: 'pending', nextAt: 1060, attempts: 1 });
    service.now = pending.nextAt - 1;
    await run();
    expect(requests).toHaveLength(1);
    service.now++;
    service.busy = false;
    const fresh = new ServiceVerifier(() => false);
    const restored = structuredClone(pending);
    const changed = { ...restored, binding: { ...restored.binding, serviceGeneration: 4 } };
    await revoke(changed, host, fresh);
    expect(requests).toHaveLength(1);
    expect((await revoke(restored, host, fresh)).revocation).toBe('confirmed');
    expect(service.journal.get(job.requestId)?.state).toBe('confirmed');
    expect(requests).toHaveLength(2);
    for (const name of ['request_id', 'installation_id', 'agent_id', 'client_id', 'family_id',
      'generation', 'resource', 'aud', 'iss', 'action', 'jkt']) {
      expect(requests[1].claims[name]).toBe(requests[0].claims[name]);
    }
    expect(requests[1].proofId).not.toBe(requests[0].proofId);
    expect(requests[1].claims.jti).not.toBe(requests[0].claims.jti);
    expect(requests[1].claims.nonce).not.toBe(requests[0].claims.nonce);
    await run();
    expect(requests).toHaveLength(2);
  });

  it('returns the verified terminal result only for the same job without another send', async () => {
    const { service, job, requests, run, host, verifier } = await fixture();
    expect((await run()).revocation).toBe('confirmed');
    service.now += 31 * 86400;
    expect(await run()).toEqual({ revocation: 'confirmed', transport: 'offline' });
    expect((await revoke({ ...job, deniedAt: job.deniedAt + 1 }, host, verifier)).revocation).toBe('unconfirmed');
    expect(service.confirms).toBe(1);
    expect(requests).toHaveLength(1);
  });

  it('backs off repeated non-commits and expires at 30 days without extending the deadline', async () => {
    const { service, job, requests, run } = await fixture();
    service.busy = true;
    await run();
    service.now += 60;
    await run();
    expect(service.journal.get(job.requestId)?.nextAt).toBe(service.now + 120);
    service.now = job.deniedAt + 30 * 86400;
    service.busy = false;
    expect(await run()).toEqual({ revocation: 'unconfirmed', transport: 'offline' });
    expect(service.journal.get(job.requestId)?.state).toBe('expired');
    expect(requests).toHaveLength(2);
    expect(service.confirms).toBe(0);
  });

  it('keeps a job retryable when the lease changes during signing', async () => {
    const { service, job, requests, run } = await fixture();
    const signProof = webcrypto.subtle.sign.bind(webcrypto.subtle);
    const signing = vi.spyOn(webcrypto.subtle, 'sign').mockImplementationOnce(async (...args) => {
      const proof = await signProof(...args);
      service.revision++;
      return proof;
    });
    try {
      expect((await run()).revocation).toBe('unconfirmed');
      expect(signing).toHaveBeenCalledOnce();
    } finally {
      signing.mockRestore();
    }
    expect(requests).toHaveLength(0);
    expect(service.journal.get(job.requestId)).toMatchObject({ state: 'pending', attempts: 0, nextAt: 1060 });
    service.now = 1060;
    service.onPost = () => {
      expect(service.journal.get(job.requestId)).toMatchObject({ state: 'sending', attempts: 1 });
    };
    expect((await run()).revocation).toBe('confirmed');
    expect(requests).toHaveLength(1);
    expect(requests[0].claims.request_id).toBe(job.requestId);
  });

  it.each(['beforeKey', 'beforeReceipt'] as const)('blocks late effects at %s after retirement', async stage => {
    const { run, service, requests } = await fixture();
    let stop!: () => void;
    let resume!: () => void;
    const held = new Promise<void>(resolve => { stop = resolve; });
    service[stage] = () => new Promise<void>(resolve => { resume = resolve; stop(); });
    const pending = run();
    await held;
    service.revision++;
    resume();
    expect((await pending).revocation).toBe('unconfirmed');
    expect(requests).toHaveLength(stage === 'beforeKey' ? 0 : 1);
    expect(service.confirms).toBe(0);
  });

  it('signs the full retired target and confirms only a signed descendant-covering receipt', async () => {
    const { job, service, requests, run } = await fixture();
    service.challengeCount = 1;
    expect(await run()).toEqual({ revocation: 'confirmed', transport: 'connected' });
    const b = job.binding;
    expect(service.confirms).toBe(1);
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.valid).toBe(true);
      expect(request.claims).toEqual({
        v: 1, iss: b.clientId, aud: b.pins.revoke, client_id: b.clientId, installation_id: b.serviceId,
        agent_id: b.agentRef, resource: b.pins.resource, family_id: b.familyId, generation: b.serviceGeneration,
        jkt: b.jkt, action: 'revoke', request_id: job.requestId, nonce: expect.stringMatching(/^[\w-]{43}$/),
        iat: service.now, exp: service.now + 60, jti: expect.any(String),
      });
    }
    expect(requests[0].proofNonce).toBeUndefined();
    expect(requests[1].proofNonce).toBe(service.nonce);
    expect(requests[1].claims.nonce).not.toBe(service.nonce);
    expect(requests[1].claims.nonce).toBe(requests[0].claims.nonce);
    expect(requests[1].claims.jti).not.toBe(requests[0].claims.jti);
    expect(requests[1].proofId).not.toBe(requests[0].proofId);
  });

  it('rejects retargeted, incomplete, stale and unsigned receipts even on success responses', async () => {
    for (const change of [
      { coverage: ['codes', 'access', 'refresh', 'subscriptions'] }, { status: 'active' }, { revoked_at: undefined },
      { request_id: randomId() }, { nonce: randomId() }, { family_id: 'other' }, { generation: 5 }, { agent_id: randomId() },
      { exp: 1000 }, { iss: 'other' }, { aud: ['client'] }, { cnf: { jkt: randomId() } },
      { unsigned: true }, { wrongType: true },
    ]) {
      const { service, run } = await fixture();
      if ('unsigned' in change) service.unsigned = true;
      else if ('wrongType' in change) service.typ = 'mcp-attest+jwt';
      else service.change = change;
      expect((await run()).revocation).toBe('unconfirmed');
      expect(service.confirms).toBe(0);
    }
  });

  it('keeps the installation job pending when retired key access is unavailable', async () => {
    const { service, requests, run } = await fixture();
    service.available = false;
    expect(await run()).toEqual({ revocation: 'unconfirmed', transport: 'offline' });
    expect([...service.journal.values()]).toMatchObject([{ state: 'pending', attempts: 0 }]);
    expect(requests).toHaveLength(0);
  });

  it('never replays an ambiguous mutation or spends a scheduled slot twice', async () => {
    const { service, requests, run } = await fixture();
    service.lost = true;
    expect((await run()).revocation).toBe('unconfirmed');
    expect(service.revoked).toBe(true);
    await run();
    expect(requests).toHaveLength(1);
    service.now += 900;
    await run();
    expect(requests).toHaveLength(1);
  });

  it.each(['repeated', 'malformed', 'deadline', 'cancelled'])('stops a %s revoke challenge', async mode => {
    const { service, requests, run } = await fixture();
    service.challengeCount = 2;
    if (mode === 'malformed') service.nonce = 'invalid';
    if (mode === 'deadline') service.onPost = () => { service.now += 15; };
    if (mode === 'cancelled') service.onPost = () => { service.current = false; };
    expect((await run()).revocation).toBe('unconfirmed');
    expect(requests).toHaveLength(mode === 'repeated' ? 2 : 1);
    expect(service.confirms).toBe(0);
  });
});
