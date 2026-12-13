import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { InstallationId } from '../../../shared/mcp-installation';
import { ServiceVerifier } from './attestation';
import { randomId, type Binding } from './host-entry';
import { InstallationIdentity, type AccessHost } from './identity';
import { FamilyKey, type Transport } from './oauth';

async function fixture() {
  const issuer = 'https://service.example';
  const target = {
    installationId: randomId() as InstallationId, serviceId: randomId(), agentRef: randomId(),
    lifecycleEpoch: 2, generation: 3, serviceGeneration: 1, clientId: 'client', familyId: 'family',
    pins: {
      issuer, registration: issuer + '/register', authorization: issuer + '/authorize', token: issuer + '/token',
      resource: issuer + '/resource', attest: issuer + '/attest', revoke: issuer + '/revoke',
      jwks: issuer + '/installations/jwks', scope: 'tools',
    },
  };
  const key = await FamilyKey.generate(target);
  const binding: Binding = { ...target, jkt: key.jkt };
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const service = {
    now: 1000, active: true, saturated: false, unsigned: false, loseDuringRead: false, challenge: false,
    beforeKey: async () => {}, beforeProof: async () => {}, revision: 1, keyReads: 0,
    wrongStatus: false, agent: binding.agentRef, expiry: 30, attempts: 0, concurrent: 0, max: 0,
  };
  const challenges: Array<{ proof?: string; verifier: string; valid: boolean }> = [];
  const serverNonces = [randomId(), randomId()];
  let nonceIndex = 0;
  let active = binding;
  const host: AccessHost = {
    lease: () => ({
      installationId: active.installationId, generation: active.generation, launch: 'start', revision: service.revision,
    }),
    write(_lease, effect) { return effect(transport); },
    now: () => service.now, current: () => service.active,
    async useKey(_binding, use) { await service.beforeKey(); await use(key); },
    withAccess(_binding, use) { use('synthetic-access'); },
  };
  const transport: Transport = {
    async jwks() {
      service.keyReads++;
      if (service.loseDuringRead) service.active = false;
      return JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test' }] });
    },
    async post(request) {
      service.attempts++;
      service.max = Math.max(service.max, ++service.concurrent);
      await Promise.resolve();
      service.concurrent--;
      if (service.saturated) return { outcome: 'replay-cache-full', status: 503 };
      const proof = JSON.parse(Buffer.from(request.dpop.split('.')[1], 'base64url').toString());
      const nonce = (request.body as { nonce: string }).nonce;
      const valid = request.authorization === 'DPoP synthetic-access'
        && proof.ath === createHash('sha256').update('synthetic-access').digest('base64url')
        && proof.htu === binding.pins.attest;
      challenges.push({ proof: proof.nonce, verifier: nonce, valid });
      if (service.challenge && !proof.nonce) {
        return {
          status: service.wrongStatus ? 400 : 401, outcome: 'use_dpop_nonce', processed: false,
          nonce: serverNonces[nonceIndex++],
        };
      }
      const claims = {
        v: 1, iss: issuer, aud: binding.clientId, client_id: binding.clientId, installation_id: binding.serviceId,
        agent_id: service.agent, resource: binding.pins.resource, family_id: binding.familyId,
        generation: binding.serviceGeneration, cnf: { jkt: key.jkt }, nonce,
        iat: service.now, exp: service.now + service.expiry, jti: randomId(), status: 'active',
      };
      const input = [{ alg: 'ES256', typ: 'mcp-attest+jwt', kid: 'test' }, claims]
        .map(value => Buffer.from(JSON.stringify(value)).toString('base64url')).join('.');
      const response = service.unsigned ? claims : input + '.' + sign('sha256', Buffer.from(input), {
        key: privateKey, dsaEncoding: 'ieee-p1363',
      }).toString('base64url');
      await service.beforeProof();
      return { status: 200, outcome: 'success', deliver: accept => accept(response) };
    },
  };
  const create = (input = binding) => {
    active = input;
    return new InstallationIdentity(input, host, new ServiceVerifier(jkt => jkt === key.jkt));
  };
  return { service, create, identity: create(), binding, serverNonces, challenges };
}

describe('installation identity', () => {
  it.each(['beforeKey', 'beforeProof'] as const)('discards an old lease held at %s without updating its replacement', async stage => {
    const { service, identity, create } = await fixture();
    let stop!: () => void;
    let resume!: () => void;
    const held = new Promise<void>(resolve => { stop = resolve; });
    service[stage] = () => new Promise<void>(resolve => { resume = resolve; stop(); });
    const pending = identity.verify();
    await held;
    service.revision++;
    const replacement = create();
    resume();
    await pending;
    expect(service.attempts).toBe(stage === 'beforeKey' ? 0 : 1);
    expect(service.keyReads).toBe(0);
    expect(identity.status().identity).toBe('stale');
    expect(replacement.status().identity).toBe('unknown');
    service[stage] = async () => {};
    expect((await replacement.verify()).identity).toBe('match');
  });

  it('matches only signed active evidence and expires it without another probe', async () => {
    const { service, identity } = await fixture();
    expect(identity.status().identity).toBe('unknown');
    service.unsigned = true;
    expect((await identity.verify()).identity).toBe('unknown');
    service.unsigned = false;
    expect((await identity.verify()).identity).toBe('match');
    service.now += service.expiry;
    expect(identity.status().identity).toBe('stale');
    expect(service.attempts).toBe(2);
  });

  it('distinguishes a signed agent mismatch from absent evidence', async () => {
    const { service, identity } = await fixture();
    service.agent = randomId();
    expect((await identity.verify()).identity).toBe('mismatch');
  });

  it('invalidates on denial or access loss before, during or after verification', async () => {
    const { service, identity, create } = await fixture();
    expect((await identity.verify()).identity).toBe('match');
    service.active = false;
    expect(identity.status().identity).toBe('stale');
    expect((await create().verify()).identity).toBe('stale');
    service.active = true;
    service.loseDuringRead = true;
    expect((await create().verify()).identity).toBe('stale');
    expect((await identity.verify()).identity).toBe('stale');
    expect(service.attempts).toBe(2);
  });

  it('serializes the entire 401 exchange per binding and separates verifier and server nonces', async () => {
    const { service, identity, create, serverNonces, challenges } = await fixture();
    service.challenge = true;
    const results = await Promise.all([identity.verify(), create().verify()]);
    expect(results.map(result => result.identity)).toEqual(['match', 'match']);
    expect(service.max).toBe(1);
    expect(challenges.map(item => item.proof)).toEqual([undefined, serverNonces[0], undefined, serverNonces[1]]);
    expect(challenges.every(item => item.valid && !serverNonces.includes(item.verifier))).toBe(true);
    expect(challenges[0].verifier).toBe(challenges[1].verifier);
    expect(challenges[2].verifier).toBe(challenges[3].verifier);
    expect(challenges[0].verifier).not.toBe(challenges[2].verifier);
  });

  it('refuses to sign for another installation, generation, agent or resource even with a permissive host', async () => {
    const { binding, create, service } = await fixture();
    for (const change of [
      { installationId: randomId() as InstallationId }, { serviceId: randomId() }, { generation: 4 },
      { agentRef: randomId() }, { pins: { ...binding.pins, resource: binding.pins.issuer + '/other' } },
    ]) {
      expect((await create({ ...binding, ...change }).verify()).identity).toBe('unknown');
    }
    expect(service.attempts).toBe(0);
  });

  it('does not spend a server nonce twice for one key and endpoint', async () => {
    const { identity, service, serverNonces } = await fixture();
    serverNonces[1] = serverNonces[0];
    service.challenge = true;
    expect((await identity.verify()).identity).toBe('match');
    expect((await identity.verify()).identity).toBe('unknown');
    expect(service.attempts).toBe(3);
  });

  it('treats replay cache saturation and wrong challenge status as transport failures', async () => {
    const { service, identity } = await fixture();
    service.saturated = true;
    expect(await identity.verify()).toEqual({ identity: 'unknown', transport: 'failed' });
    service.saturated = false;
    service.challenge = service.wrongStatus = true;
    expect(await identity.verify()).toEqual({ identity: 'unknown', transport: 'failed' });
    expect(service.attempts).toBe(2);
  });
});
