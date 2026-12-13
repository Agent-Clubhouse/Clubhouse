import { createHash, createPublicKey, verify, webcrypto } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InstallationId } from '../../../shared/mcp-installation';
import { refuse, type PinnedInstallation } from './admission';
import { randomId } from './host-entry';
import { FamilyKey, type Transport } from './oauth';
import { createServiceTransport, type ServiceRoute } from './service-transport';
import { exchange, type VaultPort } from './transport';

const issuer = 'https://service.example';
const endpoint = issuer + '/resource';
const token = 'synthetic-access-token';
const challenge = 'DPoP error="use_dpop_nonce"';

function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function response(status: number, body: BodyInit, input: HeadersInit = {}, url = endpoint) {
  const headers = new Headers(input);
  headers.set('Content-Type', 'application/json');
  const reply = new Response(body, { status, headers });
  return Object.defineProperty(reply, 'url', { value: url });
}

function nonceReply(nonce = randomId()) {
  return response(401, '{"error":"use_dpop_nonce"}', { 'WWW-Authenticate': challenge, 'DPoP-Nonce': nonce });
}

function success(id: string) {
  return response(200, JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: token }] } }));
}

async function fixture() {
  const entry = { installationId: randomId() as InstallationId, revision: 2, generation: 3 };
  const pin = {
    entry, launch: 'launch', recipient: 'peer', resource: 'resource', registration: 'registration',
    binding: 'binding', tools: ['lookup'],
  } as unknown as PinnedInstallation;
  const pins = {
    issuer, resource: endpoint, registration: issuer + '/register', authorization: issuer + '/authorize',
    token: issuer + '/token', attest: issuer + '/attest', revoke: issuer + '/revoke',
    jwks: issuer + '/installations/jwks', scope: 'tools',
  };
  const scope = { ...entry, lifecycleEpoch: 1, agentRef: randomId(), serviceId: randomId(), pins };
  const key = await FamilyKey.generate(scope);
  const target = { ...scope, clientId: 'client', familyId: 'family', serviceGeneration: 1, jkt: key.jkt };
  const lease = { ...entry, launch: 'launch' };
  const shutdown = new AbortController();
  const cancel = new AbortController();
  const keyReleased = latch();
  const state = {
    now: 1000, active: true, allowed: true, stale: false, access: token, writer: false, handingOff: false,
    beforeWrite: () => {}, beforeUse: () => {}, afterSend: async () => {},
    reply: async (id: string) => success(id),
  };
  const other: Transport = { post: () => refuse(), jwks: () => refuse() };
  const route: ServiceRoute = {
    ...pin, target,
    identity: {
      status: () => ({ identity: state.stale ? 'stale' : 'match', transport: 'connected' }),
      invalidate: () => { state.stale = true; },
    },
    host: {
      shutdown: shutdown.signal, now: () => state.now, lease: () => lease, current: () => state.active,
      async useKey(_, use) {
        try {
          await use(key);
          await state.afterSend();
        } finally {
          keyReleased.release();
        }
      },
      write(_, effect) {
        state.beforeWrite();
        state.writer = true;
        try { return effect(other); } finally { state.writer = false; }
      },
    },
  };
  const buffers: Uint8Array[] = [];
  const vault: VaultPort = {
    async withAccess(_, _signal, consume) {
      const initial = Buffer.from(token);
      buffers.push(initial);
      consume(initial);
    },
    use(_, consume) {
      state.beforeUse();
      const fresh = Buffer.from(state.access);
      buffers.push(fresh);
      state.handingOff = true;
      try { consume(fresh); } finally { state.handingOff = false; }
    },
  };
  const dispatches: Array<{ url: string; init: RequestInit; guarded: boolean }> = [];
  const authority = createServiceTransport(() => route, (url, init) => {
    dispatches.push({ url, init, guarded: state.writer && state.handingOff });
    return state.reply(JSON.parse(String(init.body)).id);
  });
  const publish = vi.fn();
  const quarantine = vi.fn();
  const run = async () => {
    await exchange({ authority, vault }, pin, 'lookup', cancel.signal, effect => {
      if (!state.allowed || cancel.signal.aborted) refuse();
      effect?.();
    }, quarantine);
    publish();
  };
  const stop = async (count: number, pending = run()) => {
    await expect(pending).rejects.toThrow('Installation unavailable');
    expect(dispatches).toHaveLength(count);
    expect(publish).not.toHaveBeenCalled();
    expect(buffers.every(bytes => bytes.every(byte => byte === 0))).toBe(true);
  };
  return {
    run, stop, state, target, dispatches, lease, key, shutdown, cancel, publish, quarantine, buffers,
    pin, authority, keyReleased: keyReleased.wait,
  };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('installation service transport', () => {
  it('acknowledges a matched direct result without forwarding its content', async () => {
    const f = await fixture();
    await f.run();
    expect(f.dispatches).toHaveLength(1);
    expect(f.publish.mock.calls).toEqual([[]]);
    expect(f.quarantine).not.toHaveBeenCalled();
    expect(f.buffers).toHaveLength(2);
    expect(f.buffers.every(bytes => bytes.every(byte => byte === 0))).toBe(true);
  });

  it('signs each guarded handoff and retries exactly the same stateless call once', async () => {
    const f = await fixture();
    const nonce = randomId();
    f.state.reply = async id => {
      if (f.dispatches.length === 1) {
        f.state.now++;
        return nonceReply(nonce);
      }
      return success(id);
    };
    await f.run();
    expect(f.dispatches).toHaveLength(2);
    expect(f.publish.mock.calls).toEqual([[]]);
    expect(f.buffers).toHaveLength(3);
    expect(f.buffers.every(bytes => bytes.every(byte => byte === 0))).toBe(true);
    const ids = new Set<string>();
    for (const [index, { url, init, guarded }] of f.dispatches.entries()) {
      expect(guarded).toBe(true);
      expect(url).toBe(endpoint);
      expect(init).toMatchObject({ method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store' });
      expect(init.body).toBe(f.dispatches[0].init.body);
      expect(JSON.parse(String(init.body))).toEqual({
        jsonrpc: '2.0', id: expect.any(String), method: 'tools/call', params: { name: 'lookup', arguments: {} },
      });
      const headers = new Headers(init.headers);
      expect(headers.get('MCP-Protocol-Version')).toBe('2025-11-25');
      expect(headers.get('Content-Type')).toBe('application/json');
      expect(headers.get('Accept')).toBe('application/json, text/event-stream');
      expect(headers.get('Authorization')).toBe('DPoP ' + token);
      expect(headers.has('Origin') || headers.has('Mcp-Session-Id')).toBe(false);
      const [header, payload, signature] = headers.get('DPoP')!.split('.');
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
      expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({
        typ: 'dpop+jwt', alg: 'ES256', jwk: f.key.jwk,
      });
      expect(verify('sha256', Buffer.from(header + '.' + payload), {
        key: createPublicKey({ key: f.key.jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363',
      }, Buffer.from(signature, 'base64url'))).toBe(true);
      expect(claims).toEqual({
        htm: 'POST', htu: endpoint, iat: 1000 + index, jti: expect.any(String),
        ath: createHash('sha256').update(token).digest('base64url'), ...(index ? { nonce } : {}),
      });
      ids.add(claims.jti);
    }
    expect(ids.size).toBe(2);
  });

  it('stops on a second challenge and refuses its reuse on a later call', async () => {
    const f = await fixture();
    const second = randomId();
    f.state.reply = async () => nonceReply(f.dispatches.length === 1 ? randomId() : second);
    await f.stop(2);
    await f.stop(3);
  });

  it.each([
    'status', 'scheme', 'missing', 'malformed', 'noncanonical', 'duplicate', 'multiple', 'extra', 'mismatch',
    'duplicate body', 'empty', 'wrong peer', 'redirected', 'redirect', 'session', 'sse', 'truncated', 'network',
  ])('does not replay after a %s challenge or transport failure', async mode => {
    const f = await fixture();
    f.state.reply = async () => {
      const reply = nonceReply();
      switch (mode) {
        case 'status': Object.defineProperty(reply, 'status', { value: 400 }); break;
        case 'scheme': reply.headers.set('WWW-Authenticate', 'Bearer error="use_dpop_nonce"'); break;
        case 'missing': reply.headers.delete('DPoP-Nonce'); break;
        case 'malformed': reply.headers.set('DPoP-Nonce', 'bad'); break;
        case 'noncanonical': reply.headers.set('DPoP-Nonce', 'z'.repeat(43)); break;
        case 'duplicate': reply.headers.append('DPoP-Nonce', randomId()); break;
        case 'multiple': reply.headers.append('WWW-Authenticate', challenge); break;
        case 'extra': return response(401, '{"error":"use_dpop_nonce","processed":true}', reply.headers);
        case 'mismatch': return response(401, '{"error":"invalid_token"}', reply.headers);
        case 'duplicate body': return response(401, '{"error":0,"error":"use_dpop_nonce"}', reply.headers);
        case 'empty': return response(401, '', reply.headers);
        case 'wrong peer': return response(401, '{"error":"use_dpop_nonce"}', reply.headers, issuer);
        case 'redirected': Object.defineProperty(reply, 'redirected', { value: true }); break;
        case 'redirect': reply.headers.set('Location', issuer); break;
        case 'session': reply.headers.set('Mcp-Session-Id', 'unexpected'); break;
        case 'sse': reply.headers.set('Content-Type', 'text/event-stream'); break;
        case 'truncated': return response(401, '{"error":', reply.headers);
        case 'network': throw new Error(token);
      }
      return reply;
    };
    await f.stop(1);
  });

  it.each(['target', 'key', 'generation', 'deadline', 'credential', 'grant', 'failure'])(
    'stops the retry on %s change or failure', async mode => {
      const f = await fixture();
      f.state.reply = async () => {
        if (f.dispatches.length === 2) throw new Error(token);
        switch (mode) {
          case 'target': f.target.pins.resource += '/changed'; break;
          case 'key': f.target.jkt = randomId(); break;
          case 'generation': f.lease.generation++; break;
          case 'deadline': f.state.now += 30; break;
          case 'credential': f.state.access += '-changed'; break;
          case 'grant': f.state.allowed = false; break;
        }
        return nonceReply();
      };
      await f.stop(mode === 'failure' ? 2 : 1);
    },
  );

  it.each(['revision', 'restart', 'grant', 'authority', 'timeout', 'shutdown', 'abort', 'retry'])(
    'retires during signing and counts no later handoff on %s', async mode => {
      const f = await fixture();
      const signing = latch();
      const resume = latch();
      const sign = webcrypto.subtle.sign.bind(webcrypto.subtle);
      const retry = mode === 'retry';
      if (retry) f.state.reply = async () => nonceReply();
      vi.spyOn(webcrypto.subtle, 'sign').mockImplementation(async (algorithm, key, data) => {
        if (f.dispatches.length === Number(retry)) {
          signing.release();
          await resume.wait;
        }
        return sign(algorithm, key, data);
      });
      const pending = f.run();
      await signing.wait;
      expect(f.buffers[0].every(byte => byte === 0)).toBe(true);
      switch (mode) {
        case 'restart': f.lease.launch = 'replacement'; break;
        case 'grant': f.state.allowed = false; break;
        case 'authority': f.state.active = false; break;
        case 'timeout': f.state.now += 30; break;
        case 'shutdown': f.shutdown.abort(); break;
        case 'abort': f.cancel.abort(); break;
        default: f.lease.revision++;
      }
      const stopped = f.stop(Number(retry), pending);
      if (mode === 'shutdown' || mode === 'abort') await stopped;
      resume.release();
      await stopped;
      await f.keyReleased;
      expect(f.dispatches).toHaveLength(Number(retry));
      expect(f.publish).not.toHaveBeenCalled();
    },
  );

  it.each(['writer', 'vault', 'commit'])('checks the %s boundary in the dispatch turn', async mode => {
    const f = await fixture();
    if (mode === 'writer') f.state.beforeWrite = () => { f.lease.generation++; };
    else f.state.beforeUse = () => {
      if (mode === 'vault') f.state.active = false;
      else f.state.allowed = false;
    };
    await f.stop(0);
  });

  it.each(['challenge', 'body', 'publication'])('drops a held %s after generation replacement', async mode => {
    const f = await fixture();
    const held = latch();
    const resume = latch();
    const hold = async () => { held.release(); await resume.wait; };
    if (mode === 'publication') f.state.afterSend = hold;
    else f.state.reply = async id => {
      await hold();
      return mode === 'challenge' ? nonceReply() : success(id);
    };
    const pending = f.run();
    await held.wait;
    f.lease.generation++;
    resume.release();
    await f.stop(1, pending);
  });

  it.each(['target', 'status', 'retired', 'oversize', 'abort', 'cancel failure'])(
    'cancels the unfinished response exactly once on %s refusal', async mode => {
      const f = await fixture();
      const reading = latch();
      const cancel = vi.fn(async () => {
        if (mode === 'cancel failure') throw new Error(token);
      });
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          reading.release();
          if (mode === 'oversize' || mode === 'cancel failure') controller.enqueue(new Uint8Array(65537));
        },
        cancel,
      }, { highWaterMark: 0 });
      f.state.reply = async () => {
        if (mode === 'retired') f.lease.revision++;
        return response(mode === 'status' ? 503 : 200, stream, {}, mode === 'target' ? issuer : endpoint);
      };
      const pending = f.run();
      if (mode === 'abort') {
        await reading.wait;
        f.cancel.abort();
      }
      await f.stop(1, pending);
      expect(cancel).toHaveBeenCalledOnce();
      expect(stream.locked).toBe(false);
      expect(f.quarantine).toHaveBeenCalledTimes(mode === 'cancel failure' ? 1 : 0);
    },
  );

  it('invalidates identity on explicit denial without replay or refresh', async () => {
    const f = await fixture();
    f.state.reply = async () => response(401, '{"error":"invalid_token"}', { 'WWW-Authenticate': 'DPoP error="invalid_token"' });
    await f.stop(1);
    expect(f.state.stale).toBe(true);
    expect(f.authority.active(f.pin)).toBe(false);
  });

  it.each(['tool', 'rpc', 'wrong id', 'oversize', 'sse', 'unavailable'])(
    'refuses %s responses without inferring an identity failure', async mode => {
      const f = await fixture();
      f.state.reply = async id => {
        if (mode === 'wrong id') return success('other');
        if (mode === 'unavailable') return response(503, '{}');
        const reply = response(200, JSON.stringify({
          jsonrpc: '2.0', id, ...(mode === 'rpc' ? { error: { code: -1, message: token } }
            : { result: { content: [], isError: mode === 'tool', text: mode === 'oversize' ? token.repeat(5000) : '' } }),
        }));
        if (mode === 'sse') reply.headers.set('Content-Type', 'text/event-stream');
        return reply;
      };
      await f.stop(1);
      expect(f.state.stale).toBe(false);
    },
  );

  it('discards thrown transport details and emits no diagnostics', async () => {
    const f = await fixture();
    const logs = (['log', 'warn', 'error', 'info', 'debug'] as const).map(name => vi.spyOn(console, name).mockImplementation(() => {}));
    f.state.reply = async () => { throw new Error([token, endpoint, randomId()].join(' ')); };
    const error = await f.run().catch((reason: Error) => reason);
    expect(String(error)).toBe('Error: Installation unavailable');
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(token);
    expect(logs.every(log => !log.mock.calls.length)).toBe(true);
    expect(f.dispatches).toHaveLength(1);
    expect(f.publish).not.toHaveBeenCalled();
  });
});
