import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { InstallationId } from '../../../shared/mcp-installation';
import { ServiceVerifier } from './attestation';
import { randomId, type Binding } from './host-entry';
import type { Operation, Transport } from './oauth';

const issuer = 'https://service.example';
const binding: Binding = {
  installationId: randomId() as InstallationId, serviceId: randomId(), agentRef: randomId(),
  lifecycleEpoch: 1, generation: 4, serviceGeneration: 2, clientId: 'client', familyId: 'family', jkt: randomId(),
  pins: {
    issuer, registration: issuer + '/register', authorization: issuer + '/authorize', token: issuer + '/token',
    resource: issuer + '/resource', attest: issuer + '/attest', revoke: issuer + '/revoke',
    jwks: issuer + '/installations/jwks', scope: 'tools',
  },
};

function signer(kid: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { crv, kty, x, y } = publicKey.export({ format: 'jwk' });
  const jwk = { crv, kty, x, y };
  return {
    jwk: { ...jwk, kid, use: 'sig', alg: 'ES256' },
    jkt: createHash('sha256').update(JSON.stringify(jwk)).digest('base64url'),
    sign(payload: string, header: object = {}) {
      const protectedHeader = { alg: 'ES256', typ: 'mcp-attest+jwt', kid, ...header };
      const input = [JSON.stringify(protectedHeader), payload].map(s => Buffer.from(s).toString('base64url')).join('.');
      return input + '.' + sign('sha256', Buffer.from(input), {
        key: privateKey, dsaEncoding: 'ieee-p1363',
      }).toString('base64url');
    },
  };
}

function fixture() {
  const first = signer('first');
  const store = { now: 1000, keys: [first.jwk], active: true, familyKeys: new Set<string>() };
  const verifier = new ServiceVerifier(key => store.familyKeys.has(key));
  const reads: string[] = [];
  const op: Operation = {
    signal: new AbortController().signal, deadline: 2000, now: () => store.now, current: () => store.active,
    lease: { installationId: binding.installationId, generation: binding.generation, revision: 1, launch: 'start' },
    host: {
      lease: () => op.lease, now: () => store.now,
      write(_lease, effect) { return effect(transport); },
    },
  };
  const transport: Transport = {
    async post() { throw new Error('unexpected'); },
    async jwks(endpoint) { reads.push(endpoint); return JSON.stringify({ keys: store.keys }); },
  };
  const issue = (b = binding) => {
    const challenge = verifier.challenge(b, store.now);
    const claims = {
      v: 1, iss: b.pins.issuer, aud: b.clientId, client_id: b.clientId, installation_id: b.serviceId,
      agent_id: b.agentRef, resource: b.pins.resource, family_id: b.familyId, generation: b.serviceGeneration,
      cnf: { jkt: b.jkt }, nonce: challenge.nonce, iat: store.now, exp: store.now + 60, jti: randomId(), status: 'active',
    };
    return { challenge, claims };
  };
  return { first, verifier, op, store, reads, issue };
}

describe('signed installation evidence', () => {
  it('requires a current signature and consumes its challenge once', async () => {
    const { first, verifier, op, issue } = fixture();
    const { challenge, claims } = issue();
    const signed = first.sign(JSON.stringify(claims));
    expect(await verifier.verify(op, challenge, signed)).toEqual({ result: 'verified', expiresAt: 1060 });
    expect(await verifier.verify(op, challenge, signed)).toEqual({ result: 'unknown' });
    expect(await verifier.verify(op, issue().challenge, signed)).toEqual({ result: 'unknown' });
  });

  it('checks signed status, issuer, scalar audience and every binding field independently', async () => {
    const { first, verifier, op, issue } = fixture();
    for (const change of [
      { status: undefined }, { status: 'revoked' }, { iss: 'other' }, { aud: 'other' }, { aud: [binding.clientId] },
      { client_id: 'other' }, { installation_id: randomId() }, { agent_id: null }, { resource: 'other' },
      { family_id: 'other' }, { generation: binding.generation }, { cnf: { jkt: randomId() } },
      { nonce: randomId() }, { v: 2 }, { iat: 1006 }, { exp: 1061 }, { jti: '' },
    ]) {
      const { challenge, claims } = issue();
      expect(await verifier.verify(op, challenge, first.sign(JSON.stringify({ ...claims, ...change }))))
        .toEqual({ result: 'unknown' });
    }
  });

  it('rejects wrong types, duplicate names, untrusted key sources, oversized and forged proofs', async () => {
    const { first, verifier, op, issue } = fixture();
    for (const header of [
      { typ: 'other+jwt' }, { typ: 'mcp-revoke-receipt+jwt' }, { typ: undefined }, { alg: 'none' },
      { jwk: first.jwk }, { jku: issuer }, { kid: undefined }, { crit: ['extra'] },
    ]) {
      const { challenge, claims } = issue();
      expect(await verifier.verify(op, challenge, first.sign(JSON.stringify(claims), header)))
        .toEqual({ result: 'unknown' });
    }
    const { challenge, claims } = issue();
    const duplicate = '{"status":"revoked",' + JSON.stringify(claims).slice(1);
    expect(await verifier.verify(op, challenge, first.sign(duplicate))).toEqual({ result: 'unknown' });
    expect(await verifier.verify(op, issue().challenge, 'x'.repeat(8193))).toEqual({ result: 'unknown' });
    const fresh = issue();
    expect(await verifier.verify(op, fresh.challenge, signer('first').sign(JSON.stringify(fresh.claims))))
      .toEqual({ result: 'unknown' });
  });

  it('refuses both the current installation key and unrelated installation keys as signing authorities', async () => {
    const { first, verifier, op, issue, store } = fixture();
    for (const b of [{ ...binding, jkt: first.jkt }, binding]) {
      const { challenge, claims } = issue(b);
      expect(await verifier.verify(op, challenge, first.sign(JSON.stringify(claims)))).toEqual({ result: 'unknown' });
      store.familyKeys.add(first.jkt);
    }
  });

  it('refreshes a rotated key once at the pinned endpoint and rejects unknown or removed keys', async () => {
    const { first, verifier, op, store, issue, reads } = fixture();
    const check = async (key: ReturnType<typeof signer>) => {
      const { challenge, claims } = issue();
      return (await verifier.verify(op, challenge, key.sign(JSON.stringify(claims)))).result;
    };
    expect(await check(first)).toBe('verified');
    const second = signer('second');
    store.keys = [second.jwk];
    store.now++;
    expect(await check(second)).toBe('verified');
    expect(await check(first)).toBe('unknown');
    store.now++;
    expect(await check(signer('absent'))).toBe('unknown');
    expect(await check(signer('absent'))).toBe('unknown');
    expect(reads).toEqual(Array(3).fill(binding.pins.jwks));
    store.now += 300;
    store.keys = [];
    expect(await check(second)).toBe('unknown');
  });

  it('rejects ambiguous key sets and unapproved metadata endpoints', async () => {
    const { first, verifier, op, store, issue } = fixture();
    store.keys.push(first.jwk);
    const { challenge, claims } = issue();
    expect(await verifier.verify(op, challenge, first.sign(JSON.stringify(claims)))).toEqual({ result: 'unknown' });
    expect(() => issue({ ...binding, pins: { ...binding.pins, jwks: issuer + '/other' } })).toThrow();
  });
});
