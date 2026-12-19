import { createHash, createPublicKey, verify, webcrypto } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InstallationId } from '../../../shared/mcp-installation';
import { refuse, type PinnedInstallation } from './admission';
import { randomId } from './host-entry';
import { permittedMethods, projectResult, snapshotArguments, type StructuredProjection } from './method-policy';
import { FamilyKey, type Transport } from './oauth';
import { createServiceTransport, type ServiceRoute } from './service-transport';
import { exchange, type VaultPort } from './transport';

const issuer = 'https://service.example';
const endpoint = issuer + '/resource';
const token = 'synthetic-access-token';
const challenge = 'DPoP error="use_dpop_nonce"';
const summary = 'Two requests are pending.';
const textBlock = (text: string) => ({ type: 'text', text });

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

function success(id: string, ...text: string[]) {
  const content = (text.length ? text : [summary]).map(textBlock);
  return response(200, JSON.stringify({ jsonrpc: '2.0', id, result: { content } }));
}

const defaults = { maxItems: 8, maxItemBytes: 4096, maxBytes: 16384 };
const input = () => ({ filter: { tags: ['alpha', 'beta'], include: true }, limit: 3 });
async function fixture(limits: typeof defaults & { structured?: StructuredProjection } = defaults) {
  const name = limits.structured ? 'synthetic_tiles' : 'lookup';
  const [method] = permittedMethods([{
    name, grant: 'allow', actor: true, target: true, action: true, serviceScope: true,
    projection: { version: 1, type: 'text', ...limits },
    schema: {
      type: 'object', version: 2, additionalProperties: false, fields: [
        { name: 'filter', value: { type: 'object', additionalProperties: false, fields: [
          { name: 'tags', value: { type: 'array', maxItems: 5, items: { type: 'string', maxLength: 40 } } },
          { name: 'include', value: { type: 'boolean' } },
        ] } },
        { name: 'limit', value: { type: 'integer', min: 1, max: 20 } },
      ],
    },
  }]);
  const entry = {
    installationId: randomId() as InstallationId, revision: 2, generation: 3,
    agentIncarnation: 'owner', hostInstance: 'host', projectRegistration: 'project',
  };
  const pin = {
    entry, launch: 'launch', recipient: 'peer', resource: 'resource', registration: 'registration',
    binding: 'binding', tools: [name], methods: [method], session: 'session', family: 'family-ref', epoch: { boot: 'boot' },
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
    const checked = snapshotArguments(method, input());
    const { content } = await exchange({ authority, vault }, pin, method, checked, cancel.signal, effect => {
      if (!state.allowed || cancel.signal.aborted) refuse();
      effect?.();
    }, quarantine);
    publish(content);
  };
  const stop = async (count: number, pending = run()) => {
    await expect(pending).rejects.toThrow('Installation unavailable');
    expect(dispatches).toHaveLength(count);
    expect(publish).not.toHaveBeenCalled();
    expect(buffers.every(bytes => bytes.every(byte => byte === 0))).toBe(true);
  };
  return {
    run, stop, state, target, dispatches, lease, key, shutdown, cancel, publish, quarantine, buffers,
    pin, method, authority, keyReleased: keyReleased.wait,
  };
}

afterEach(() => { vi.restoreAllMocks(); });

function tilePolicy(): StructuredProjection {
  return {
    schema: {
      version: 1, type: 'object', additionalProperties: false, fields: [
        { name: 'pips', value: { type: 'integer', min: -20, max: 20 } },
        { name: 'glowing', value: { type: 'boolean' } },
        { name: 'etching', value: { type: 'string', maxLength: 4096 } },
        { name: 'tiles', value: { type: 'array', maxItems: 32, items: {
          type: 'object', additionalProperties: false, fields: [
            { name: 'glyph', value: { type: 'string', maxLength: 24 } },
            { name: 'mark', optional: true, value: { type: 'boolean' } },
            { name: 'bands', optional: true, value: { type: 'array', maxItems: 32,
              items: { type: 'array', maxItems: 32, items: { type: 'boolean' } } } },
          ],
        } } },
      ],
    },
    fields: [
      { name: 'dots', source: 'pips', kind: 'integer' },
      { name: 'lit', source: 'glowing', kind: 'boolean' },
      { name: 'tile_count', source: 'tiles', kind: 'count' },
    ],
  };
}

const etching = 'synthetic-unpublished-etching';
const sample = () => ({
  pips: -12, glowing: false, etching, tiles: [{ glyph: '🌱', bands: [[true, false]] }, { glyph: 'unpublished-glyph' }],
});

function tileReply(id: string, result: unknown) {
  return response(200, JSON.stringify({ jsonrpc: '2.0', id, result }));
}

describe('reviewed structured installation results', () => {
  it('pins the closed schema and projects only the declared scalar fields and count', async () => {
    const structured = tilePolicy();
    const f = await fixture({ ...defaults, structured });
    const pinned = f.method.projection.structured;
    expect(Object.isFrozen(pinned.fields[0])).toBe(true);
    expect(Object.isFrozen(pinned.schema.fields[0].value)).toBe(true);
    Object.assign(structured.fields[0], { source: 'etching' });
    Object.assign(structured.schema.fields[0].value, { min: 0 });
    f.state.reply = async id => {
      const structuredContent = sample();
      const { tiles, etching, glowing, pips } = structuredContent;
      // Different key order, escapes and whitespace still denote the same tree.
      const text = JSON.stringify({ tiles, etching, glowing, pips }, null, 2).replace('🌱', '\\ud83c\\udf31');
      const result = { content: [textBlock(text)], isError: false, structuredContent };
      const bytes = Buffer.from(JSON.stringify({ id, result, jsonrpc: '2.0' }));
      return response(200, new ReadableStream({
        start(controller) {
          for (let i = 0; i < bytes.length; i += 5) controller.enqueue(bytes.subarray(i, i + 5));
          controller.close();
        },
      }));
    };
    await f.run();
    expect(f.publish.mock.calls).toEqual([[[textBlock('{"dots":-12,"lit":false,"tile_count":2}')]]]);
    expect(JSON.stringify(f.publish.mock.calls)).not.toContain(etching);
    expect(JSON.stringify(f.dispatches[0].init.body)).not.toContain('tile_count');
  });

  it('handles an empty array, zero and structuredContent first without isError', async () => {
    const f = await fixture({ ...defaults, structured: tilePolicy() });
    f.state.reply = async id => {
      const structuredContent = { ...sample(), tiles: [] as const, pips: 0, glowing: true };
      return tileReply(id, { structuredContent, content: [textBlock(JSON.stringify(structuredContent))] });
    };
    await f.run();
    expect(f.publish.mock.calls).toEqual([[[textBlock('{"dots":0,"lit":true,"tile_count":0}')]]]);
  });

  it('accepts the exact structured byte and aggregate key limits', async () => {
    const f = await fixture({ ...defaults, structured: tilePolicy() });
    f.state.reply = async id => {
      const tiles = Array.from({ length: 30 }, () => ({ glyph: 'a', mark: true }));
      const text = JSON.stringify({ ...sample(), tiles });
      const content = JSON.stringify([textBlock(text)]);
      const padded = text.padStart(8192);
      return response(200, '{"jsonrpc":"2.0","id":"' + id + '","result":{"content":' + content
        + ',"structuredContent":' + padded + '}}');
    };
    await f.run();
    expect(f.publish.mock.calls).toEqual([[[textBlock('{"dots":-12,"lit":false,"tile_count":30}')]]]);
  });

  it('applies the text limit to the projection even when both inputs fit', async () => {
    const policy = tilePolicy();
    const fields = Array.from({ length: 8 }, (_, i) => ({ ...policy.fields[0], name: 'synthetic_tile_dots_' + i }));
    const structuredContent = sample();
    const text = JSON.stringify(structuredContent);
    const f = await fixture({ ...defaults, structured: { ...policy, fields }, maxItemBytes: Buffer.byteLength(text) });
    f.state.reply = async id => tileReply(id, { structuredContent, content: [textBlock(text)] });
    await f.stop(1);
  });

  it('screens the projected block for reflected values and emits no diagnostics', async () => {
    const f = await fixture({ ...defaults, structured: tilePolicy() });
    const logs = (['log', 'warn', 'error', 'info', 'debug'] as const).map(name => vi.spyOn(console, name).mockImplementation(() => {}));
    f.state.reply = async id => {
      const structuredContent = sample();
      const reply = tileReply(id, { structuredContent, content: [textBlock(JSON.stringify(structuredContent))] });
      // This literal occurs only in the projection.
      reply.headers.set('Set-Cookie', 'a=tile_count; Secure');
      return reply;
    };
    await f.stop(1);
    expect(logs.every(log => !log.mock.calls.length)).toBe(true);
  });

  it.each(['unknown', 'nested unknown', 'missing', 'wrong type', 'range', 'fraction', 'non-object',
    '__proto__', 'constructor', 'prototype', 'duplicate', 'mirror duplicate', 'mismatch', 'array order',
    'malformed text', 'extra item', 'missing content', 'missing structured', 'unreviewed', 'isError'])(
    'refuses %s without publishing or disclosing either raw copy', async mode => {
      const f = await fixture(mode === 'unreviewed' ? defaults : { ...defaults, structured: tilePolicy() });
      f.state.reply = async id => {
        const original = sample();
        let structuredContent: unknown = original;
        switch (mode) {
          case 'unknown': structuredContent = { ...original, stray: etching }; break;
          case 'nested unknown': structuredContent = { ...original, tiles: [{ glyph: 'a', stray: true }] }; break;
          case 'missing': structuredContent = { ...original, etching: undefined }; break;
          case 'wrong type': structuredContent = { ...original, glowing: 'false' }; break;
          case 'range': structuredContent = { ...original, pips: 21 }; break;
          case 'fraction': structuredContent = { ...original, pips: 1.5 }; break;
          case 'non-object': structuredContent = [original]; break;
          case '__proto__': case 'constructor': case 'prototype':
            structuredContent = { ...original, tiles: [{ glyph: 'a', [mode]: {} }] };
            break;
        }
        let text = JSON.stringify(structuredContent);
        if (mode === 'mismatch') text = JSON.stringify({ ...original, etching: 'different' });
        if (mode === 'array order') text = JSON.stringify({ ...original, tiles: [...original.tiles].reverse() });
        if (mode === 'malformed text') text += '{}';
        const duplicate = text.replace('"pips":', '"p\\u0069ps":-12,"pips":');
        const content = [textBlock(mode === 'mirror duplicate' ? duplicate : text)];
        if (mode === 'extra item') content.push(textBlock(text));
        if (mode === 'duplicate') {
          const wire = JSON.stringify({ jsonrpc: '2.0', id, result: { structuredContent, content } });
          return response(200, wire.replace(text, duplicate));
        }
        if (mode === 'missing content') return tileReply(id, { structuredContent });
        if (mode === 'missing structured') return tileReply(id, { content });
        return tileReply(id, { structuredContent, content, isError: mode === 'isError' });
      };
      const pending = f.run();
      await f.stop(1, pending);
      const error = await pending.catch((reason: Error) => reason);
      expect(String(error)).toBe('Error: Installation unavailable');
      expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(etching);
    },
  );

  it.each(['depth', 'key count', 'value count', 'string bytes', 'field length', 'wire bytes', 'mirror depth', 'mirror bytes'])(
    'cancels at the structured %s limit before requesting another chunk', async mode => {
      const f = await fixture({ ...defaults, structured: tilePolicy() });
      const cancel = vi.fn();
      let pulls = 0;
      f.state.reply = async id => {
        const prefix = '{"jsonrpc":"2.0","id":"' + id + '","result":{';
        const deep = '{"tiles":[{"bands":[[[';
        let partial = prefix + '"structuredContent":';
        switch (mode) {
          case 'depth': partial += deep; break;
          case 'key count': partial += '{"tiles":[' + '{"glyph":"a","mark":true},'.repeat(31) + '{"glyph":"a","'; break;
          case 'value count': partial += '{"tiles":[{"bands":[' + ('[' + 'true,'.repeat(31) + 'true],').repeat(4); break;
          case 'string bytes': partial += '{"etching":"' + 'é'.repeat(2049); break;
          case 'field length': partial += '{"tiles":[{"glyph":"' + 'a'.repeat(25); break;
          case 'wire bytes': partial += '{"etching":"' + '\\u0061'.repeat(1366); break;
          case 'mirror depth':
          case 'mirror bytes': {
            const text = mode === 'mirror depth' ? deep : '{"etching":"' + 'a'.repeat(4096);
            partial = prefix + '"content":[{"type":"text","text":' + JSON.stringify(text).slice(0, -1);
            break;
          }
        }
        return response(200, new ReadableStream({
          pull(controller) {
            if (++pulls === 1) controller.enqueue(Buffer.from(partial));
            else controller.close();
          },
          cancel,
        }, { highWaterMark: 0 }));
      };
      await f.stop(1);
      expect(pulls).toBe(1);
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it.each(['open', 'prototype', 'unknown source', 'optional source', 'raw string', 'wrong kind', 'duplicate',
    'empty', 'unknown option', 'unsafe output'])('refuses an invalid structured policy (%s)', async mode => {
    const structured = tilePolicy();
    const field = structured.fields[0];
    switch (mode) {
      case 'open': Object.assign(structured.schema, { additionalProperties: true }); break;
      case 'prototype': Object.assign(structured.schema.fields[2], { name: '__proto__' }); break;
      case 'unknown source': Object.assign(field, { source: 'other' }); break;
      case 'optional source': Object.assign(structured.schema.fields[0], { optional: true }); break;
      case 'raw string': Object.assign(field, { kind: 'string', source: 'etching' }); break;
      case 'wrong kind': Object.assign(field, { kind: 'count' }); break;
      case 'duplicate': Object.assign(field, { name: structured.fields[1].name }); break;
      case 'empty': Object.assign(structured, { fields: [] }); break;
      case 'unknown option': Object.assign(structured, { passthrough: true }); break;
      case 'unsafe output': Object.assign(field, { name: 'constructor' }); break;
    }
    await expect(fixture({ ...defaults, structured })).rejects.toThrow('Unsupported tool data');
  });
});

describe('installation service transport', () => {
  it('delivers only the projected business text from a matched direct result', async () => {
    const f = await fixture();
    await f.run();
    expect(f.dispatches).toHaveLength(1);
    expect(f.publish.mock.calls).toEqual([[[textBlock(summary)]]]);
    expect(f.quarantine).not.toHaveBeenCalled();
    expect(f.buffers).toHaveLength(2);
    expect(f.buffers.every(bytes => bytes.every(byte => byte === 0))).toBe(true);
  });

  it('captures nested input before iteration and keeps the original bytes through a retry', async () => {
    const f = await fixture();
    const args = input();
    const checked = snapshotArguments(f.method, args);
    const id = randomId();
    const { signal } = f.cancel;
    const call = await f.authority.prepare(f.pin, signal);
    const initial = Buffer.from(token);
    const request = Object.freeze({
      id, method: 'tools/call', tool: 'lookup', arguments: checked.args, argumentsJson: checked.json,
      projection: f.method.projection,
    } as const);
    const stream = call.write(request, initial, signal, use => {
      const fresh = Buffer.from(token);
      try { use(fresh); } finally { fresh.fill(0); }
    });
    initial.fill(0);
    args.filter.tags[0] = 'replacement';
    f.state.reply = async requestId => {
      args.limit++;
      return f.dispatches.length === 1 ? nonceReply() : success(requestId);
    };
    const frames: unknown[] = [];
    try {
      for await (const frame of stream) frames.push(frame);
    } finally {
      await call.close();
    }
    expect(f.dispatches).toHaveLength(2);
    expect(f.dispatches[1].init.body).toBe(f.dispatches[0].init.body);
    expect(JSON.parse(String(f.dispatches[0].init.body))).toEqual({
      jsonrpc: '2.0', id, method: 'tools/call', params: {
        name: 'lookup', arguments: input(),
      },
    });
    expect(frames).toEqual([{ id, kind: 'complete', content: [textBlock(summary)] }]);
  });

  it.each(['encoding', 'tool', 'projection'])('refuses a substituted %s before dispatch', async mode => {
    const f = await fixture();
    const checked = snapshotArguments(f.method, input());
    const request = Object.freeze({
      id: randomId(), method: 'tools/call', tool: mode === 'tool' ? 'unexpected' : 'lookup',
      arguments: checked.args, argumentsJson: mode === 'encoding' ? '{}' : checked.json,
      projection: mode === 'projection' ? { ...f.method.projection, version: 2 } : f.method.projection,
    } as const);
    const { signal } = f.cancel;
    const call = await f.authority.prepare(f.pin, signal);
    const handoff = vi.fn();
    const bytes = Buffer.from(token);
    try {
      expect(() => call.write(request, bytes, signal, handoff)).toThrow('Installation unavailable');
    } finally {
      bytes.fill(0);
      await call.close();
    }
    expect(handoff).not.toHaveBeenCalled();
    expect(f.dispatches).toHaveLength(0);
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
    expect(f.publish.mock.calls).toEqual([[[textBlock(summary)]]]);
    expect(f.buffers).toHaveLength(3);
    expect(f.buffers.every(bytes => bytes.every(byte => byte === 0))).toBe(true);
    const ids = new Set<string>();
    for (const [index, { url, init, guarded }] of f.dispatches.entries()) {
      expect(guarded).toBe(true);
      expect(url).toBe(endpoint);
      expect(init).toMatchObject({ method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store' });
      expect(init.body).toBe(f.dispatches[0].init.body);
      expect(JSON.parse(String(init.body))).toEqual({
        jsonrpc: '2.0', id: expect.any(String), method: 'tools/call', params: { name: 'lookup', arguments: input() },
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

  it('decodes split UTF-8 and JSON escapes without changing the order of text blocks', async () => {
    const f = await fixture();
    const text = 'Café 🍎\n"quoted" \\ 🍏';
    f.state.reply = async id => {
      const wire = JSON.stringify({
        id, result: { isError: false, content: [{ text, type: 'text' }, textBlock(summary)] }, jsonrpc: '2.0',
      }).replace('🍏', '\\ud83c\\udf4f');
      return response(200, new ReadableStream({
        start(controller) {
          for (const byte of Buffer.from(wire)) controller.enqueue(Uint8Array.of(byte));
          controller.close();
        },
      }));
    };
    await f.run();
    expect(f.dispatches).toHaveLength(1);
    expect(f.publish.mock.calls).toEqual([[[textBlock(text), textBlock(summary)]]]);
  });

  it('accepts eight blocks at the exact aggregate UTF-8 limit without truncating', async () => {
    const f = await fixture();
    const texts = ['é'.repeat(2048), 'a'.repeat(4096), 'b'.repeat(4096), 'c'.repeat(4092), 'd', 'e', 'f', 'g'];
    f.state.reply = async id => success(id, ...texts);
    await f.run();
    expect(f.dispatches).toHaveLength(1);
    expect(f.publish.mock.calls).toEqual([[texts.map(textBlock)]]);
  });

  it.each(['access', 'family', 'control'])('screens a split %s echo before publication', async mode => {
    const f = await fixture();
    // Use a credential-shaped value independent of the access token. Only
    // the joined blocks should reveal the complete header and value.
    const value = mode === 'access' ? token : mode === 'family' ? f.pin.family : 'Authorization: synthetic-control-echo';
    const parts = [value.slice(0, 4), value.slice(4)];
    for (const part of parts) {
      expect(projectResult(f.method.projection, [textBlock(part)]).content).toEqual([textBlock(part)]);
    }
    f.state.reply = async id => success(id, ...parts);
    await f.stop(1);
  });

  it.each(['envelope', 'result', 'block', 'duplicate', 'escaped key', 'empty', 'blank', 'non-text',
    'mixed', 'structured', 'error', 'diagnostic', 'trailing', 'unpaired surrogate', 'invalid utf8'])(
    'refuses an entire response with %s data before publication', async mode => {
      const f = await fixture();
      f.state.reply = async id => {
        const content: unknown[] = [textBlock(summary)];
        const result: Record<string, unknown> = { content };
        const envelope: Record<string, unknown> = { jsonrpc: '2.0', id, result };
        switch (mode) {
          case 'envelope': envelope.extra = token; break;
          case 'result': result._meta = { secret: token }; break;
          case 'block': content.push({ ...textBlock(summary), extra: token }); break;
          case 'duplicate': return response(200, JSON.stringify(envelope).replace('"id":', '"id":"prior","id":'));
          case 'escaped key': return response(200, JSON.stringify(envelope).replace('"text":', '"te\\u0078t":"prior","text":'));
          case 'empty': result.content = []; break;
          case 'blank': content.push(textBlock(' ')); break;
          case 'non-text': result.content = [{ type: 'image', data: token }]; break;
          case 'mixed': content.push({ type: 'resource', uri: issuer }); break;
          case 'structured': result.structuredContent = { secret: token }; break;
          case 'error': result.isError = true; break;
          case 'diagnostic': result.diagnostics = token; break;
          case 'trailing': return response(200, JSON.stringify(envelope) + '{}');
          case 'unpaired surrogate': return success(id, '\ud800');
          case 'invalid utf8': return response(200, new Uint8Array([0xff]));
        }
        return response(200, JSON.stringify(envelope));
      };
      await f.stop(1);
    },
  );

  it.each(['depth', 'entries', 'block bytes', 'escaped bytes', 'total bytes', 'wire bytes', 'profile bytes'])(
    'stops reading at the %s limit without waiting for the next chunk', async mode => {
      const f = await fixture(mode === 'profile bytes' ? { ...defaults, maxItemBytes: 4 } : defaults);
      let pulls = 0;
      const cancel = vi.fn();
      f.state.reply = async id => {
        const prefix = '{"jsonrpc":"2.0","id":"' + id + '","result":{"content":[';
        const block = '{"type":"text","text":"';
        let partial = prefix;
        switch (mode) {
          case 'depth': partial += '['; break;
          case 'entries': partial += (JSON.stringify(textBlock(summary)) + ',').repeat(8); break;
          case 'block bytes': partial += block + 'é'.repeat(2049); break;
          case 'profile bytes': partial += block + 'ééx'; break;
          case 'escaped bytes': partial += block + '\\u00e9'.repeat(2049); break;
          case 'total bytes': partial += (JSON.stringify(textBlock('a'.repeat(4096))) + ',').repeat(4) + block + 'x'; break;
          case 'wire bytes': partial = ' '.repeat(65537); break;
        }
        return response(200, new ReadableStream({
          pull(controller) {
            if (++pulls === 1) controller.enqueue(Buffer.from(partial));
            else controller.close();
          },
          cancel,
        }, { highWaterMark: 0 }));
      };
      await f.stop(1);
      expect(pulls).toBe(1);
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it('publishes ordinary text even when it matches response metadata', async () => {
    const f = await fixture();
    const date = 'Thu, 01 Jan 2026 00:00:00 GMT';
    const text = 'Date: ' + date + '\nServer: report-archive\n512 rows in application/json. Cache: no-store, keep-alive.';
    f.state.reply = async id => {
      const wire = JSON.stringify({ jsonrpc: '2.0', id, result: { content: [textBlock(text)] } }).padEnd(512);
      return response(200, wire, {
        Date: date, Server: 'report-archive', 'Content-Length': String(Buffer.byteLength(wire)),
        'Cache-Control': 'no-store', Connection: 'keep-alive',
      });
    };
    await f.run();
    expect(f.dispatches).toHaveLength(1);
    expect(f.publish.mock.calls).toEqual([[[textBlock(text)]]]);
  });

  it('allows short and numeric values found in security headers', async () => {
    const f = await fixture();
    const text = 'Order 1234567890 shipped by express';
    f.state.reply = async id => {
      const reply = success(id, text);
      reply.headers.append('Set-Cookie', 'a=express; Secure');
      reply.headers.append('Set-Cookie', 'b=1234567890; Secure');
      return reply;
    };
    await f.run();
    expect(f.dispatches).toHaveLength(1);
    expect(f.publish.mock.calls).toEqual([[[textBlock(text)]]]);
  });

  it.each(['nonce', 'split nonce', 'challenge', 'split challenge', 'cookie', 'split cookie', 'first cookie',
    'repeated cookie', 'proof', 'first proof', 'claim', 'key', 'rpc id'])(
    'rejects a %s reflected in otherwise valid text', async mode => {
      const f = await fixture();
      const marker = 'abcdefgh';
      const nonce = randomId();
      f.state.reply = async id => {
        if (f.dispatches.length === 1) {
          const reply = nonceReply(nonce);
          if (mode === 'first cookie') reply.headers.set('Set-Cookie', 'a=' + marker + '; Secure');
          return reply;
        }
        const proof = new Headers(f.dispatches[mode === 'first proof' ? 0 : 1].init.headers).get('DPoP')!;
        let value = marker;
        if (mode.includes('nonce')) value = nonce;
        if (mode.includes('challenge')) value = challenge;
        if (mode.includes('proof')) value = proof;
        if (mode === 'claim') value = JSON.parse(Buffer.from(proof.split('.')[1], 'base64url').toString()).jti;
        if (mode === 'key') value = f.key.jwk.x;
        if (mode === 'rpc id') value = id;
        const reply = mode.startsWith('split ') ? success(id, value.slice(0, 3), value.slice(3))
          : success(id, summary, 'value=' + value);
        if (mode === 'repeated cookie') reply.headers.append('Set-Cookie', 'b=another-value');
        if (mode.includes('cookie') && mode !== 'first cookie') reply.headers.append('Set-Cookie', 'a=' + marker + '; Secure');
        if (mode === 'claim') reply.headers.set('X-Trace', value);
        return reply;
      };
      await f.stop(2);
    },
  );

  it('keeps reordered same-name responses with their own installations', async () => {
    const [a, b] = await Promise.all([fixture(), fixture()]);
    const held = latch();
    const resume = latch();
    a.state.reply = async id => { held.release(); await resume.wait; return success(id, 'First report'); };
    b.state.reply = async id => success(id, 'Second report');
    const first = a.run();
    await held.wait;
    await b.run();
    expect(a.publish).not.toHaveBeenCalled();
    resume.release();
    await first;
    expect(a.dispatches).toHaveLength(1);
    expect(b.dispatches).toHaveLength(1);
    expect(a.publish.mock.calls).toEqual([[[textBlock('First report')]]]);
    expect(b.publish.mock.calls).toEqual([[[textBlock('Second report')]]]);
  });

  it('cancels a partially decoded tool result if the original launch retires', async () => {
    const f = await fixture();
    const held = latch();
    const resume = latch();
    const cancel = vi.fn();
    let pulls = 0;
    f.state.reply = async id => response(200, new ReadableStream({
      async pull(controller) {
        if (++pulls === 1) {
          controller.enqueue(Buffer.from('{"id":"' + id + '","jsonrpc":"2.0","result":{"content":[{"type":"text","text":"'));
        } else {
          held.release();
          await resume.wait;
          controller.enqueue(Buffer.from('delayed result"}]}}'));
        }
      },
      cancel,
    }, { highWaterMark: 0 }));
    const pending = f.run();
    await held.wait;
    f.lease.launch = 'replacement';
    resume.release();
    await f.stop(1, pending);
    expect(pulls).toBe(2);
    expect(cancel).toHaveBeenCalledOnce();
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
