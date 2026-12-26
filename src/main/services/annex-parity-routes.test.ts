import { Readable, Writable } from 'stream';
import type * as http from 'http';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnnexAuthResult, AnnexPrincipal } from './annex-authorizer';
import { createAnnexCallers, type AnnexCallerDeps } from './annex-caller';
import { createParityRoutes, type ParityContext, type ParityReads, type ParityReply, type ParityWrites } from './annex-parity-routes';

/** What must hold for the caller. A test ends one of them and watches what the caller hears. */
const live = { serving: true, pairing: true, controls: true, reauthorized: true, link: true };
const caller: AnnexPrincipal = { fingerprint: 'aa:bb', pin: 'pin', role: 'controller', via: 'direct' };
const failed = vi.fn(), asCaller = vi.fn(), pairingOf = vi.fn();
const deps: AnnexCallerDeps = {
  serverRun: () => live.serving ? 1 : null, pairing: fingerprint => { pairingOf(fingerprint); return { key: 'pairing', current: () => live.pairing }; }, controls: () => live.controls, requestLive: () => live.link,
};
const routes = createParityRoutes<ParityContext>({ callerOf: createAnnexCallers(deps), asCaller: (fingerprint, run) => { asCaller(fingerprint); return run(); }, failed }), match = ['', 'agent-1'] as unknown as RegExpMatchArray;
const reads = (family: Partial<ParityReads> = {}) => routes.reads({ name: 'test read', ...family });
const writes = (family: Partial<ParityWrites> = {}) => routes.writes({ name: 'test write', maxBytes: 64, ...family });

class Response extends Writable {
  statusCode = 0; readonly headers: Record<string, unknown> = {}; text = '';
  constructor() { super({ autoDestroy: false }); }
  setHeader(name: string, value: unknown) { this.headers[name] = value; return this; }
  writeHead(status: number, headers: Record<string, unknown>) { this.statusCode = status; Object.assign(this.headers, headers); return this; }
  override _write(chunk: Buffer, _encoding: string, done: () => void) { this.text += chunk.toString(); done(); }
}
function send(route: (ctx: ParityContext, match: RegExpMatchArray) => Promise<void>, body?: string | Buffer, over: Partial<ParityContext> = {}) {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(body)]), { headers: {}, aborted: false }) as unknown as http.IncomingMessage, res = new Response();
  const ctx: ParityContext = { req, res: res as unknown as http.ServerResponse, url: '/api/v1/test', principal: caller, requireMtls: () => false,
    reauthorize: () => ({ ok: live.reauthorized }) as AnnexAuthResult, ...over };
  const done = (async () => { const finished = new Promise(resolve => res.once('finish', resolve)); await route(ctx, match); if (!res.destroyed) await finished; return { status: res.statusCode, body: res.text ? JSON.parse(res.text) as unknown : null, headers: res.headers }; })();
  return { done, ctx, req, res };
}
const REVOKED = { status: 403, body: { error: 'authorization_revoked' } };
const ends = Object.keys(live) as (keyof typeof live)[];

beforeEach(() => { vi.clearAllMocks(); for (const key of ends) live[key] = true; });

describe('routes that ask one host', () => {
  const host = { ask: vi.fn(async (...args: unknown[]) => ({ status: 200, body: args.filter(arg => typeof arg !== 'function') })) };
  const getHost = vi.fn(() => host);
  it.each(['read', 'write'])('rechecks the caller before a cold %s reaches the host', async kind => {
    const load = vi.fn(async () => {
      await Promise.resolve();
      live.pairing = false;
      return host;
    });
    const run = (ready: typeof host) => ready.ask();
    const route = kind === 'read' ? routes.hostReads(load, { name: 'read' })(run, 'failed')
      : routes.hostWrites(load, { name: 'write', maxBytes: 16 })(run, 'failed');
    expect(await send(route, '{}').done).toMatchObject(REVOKED);
    expect(load).toHaveBeenCalledOnce();
    expect(host.ask).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
  });
  it('reads from the host with the path and query, and makes it only for a query it takes', async () => {
    const route = routes.hostReads(getHost, { name: 'test read' })((asked, authorized, found, query) => asked.ask(found[1], query.get('kind'), query.get('id'), authorized), 'failed', { required: ['kind'], optional: ['id'] });
    expect(route.privateRead).toBe(true); expect(getHost).not.toHaveBeenCalled();
    for (const query of ['', '?id=1', '?kind=a&kind=b', '?kind=a&id=1&id=2', '?kind=a&other=1']) {
      expect(await send(route, undefined, { url: `/api/v1/test${query}` }).done).toMatchObject({ status: 400, body: { error: 'invalid_query' } });
    }
    expect(getHost).not.toHaveBeenCalled();
    expect(await send(route, undefined, { url: '/api/v1/test?kind=a' }).done).toMatchObject({ status: 200, body: ['agent-1', 'a', null] });
    expect(await send(route, undefined, { url: '/api/v1/test?id=1&kind=' }).done).toMatchObject({ status: 200, body: ['agent-1', '', '1'] });
  });
  it('takes any query where none is declared, and none where an empty one is', async () => {
    const read = routes.hostReads(getHost, { name: 'test read' }), over = { url: '/api/v1/test?x=1' };
    expect(await send(read(asked => asked.ask(), 'failed'), undefined, over).done).toMatchObject({ status: 200 });
    expect(await send(read(asked => asked.ask(), 'failed', { required: [] }), undefined, over).done).toMatchObject({ status: 400, body: { error: 'invalid_query' } });
  });
  it('writes to the host as the caller, within the size of the family or of the route', async () => {
    const write = routes.hostWrites(getHost, { name: 'test write', maxBytes: 16 });
    const run = (asked: typeof host, body: unknown, authorized: () => boolean, found: RegExpMatchArray, ctx: ParityContext) => asked.ask(body, found[1], ctx.principal.fingerprint, authorized);
    expect(await send(write(run, 'failed'), '{"a":1}').done).toMatchObject({ status: 200, body: [{ a: 1 }, 'agent-1', 'aa:bb'] });
    expect(asCaller).toHaveBeenCalledWith('aa:bb');
    const long = JSON.stringify({ a: 'x'.repeat(20) });
    expect(await send(write(run, 'failed'), long).done).toMatchObject({ status: 413 });
    expect(await send(write(run, 'failed', 64), long).done).toMatchObject({ status: 200 });
  });
});

describe('a read', () => {
  it('answers the caller, is never cached, and marks its answer private', async () => {
    const run = vi.fn(async (ctx: ParityContext, found: RegExpMatchArray) => ({ status: 200, body: { id: found[1], url: ctx.url } })), route = reads()(run, 'failed');
    expect(route.privateRead).toBe(true);
    expect(await send(route).done).toMatchObject({ status: 200, body: { id: 'agent-1', url: '/api/v1/test' }, headers: { 'Cache-Control': 'no-store' } });
    expect(pairingOf).toHaveBeenCalledWith('aa:bb'); expect(asCaller).not.toHaveBeenCalled();
    await send(reads({ asCaller: true })(run, 'failed')).done; expect(asCaller).toHaveBeenCalledWith('aa:bb');
  });
  it('stops at a caller no longer paired, whose refusal is already written', async () => {
    const run = vi.fn(), { req, res, ctx } = send(async () => { /* only to build a request */ }); void ctx; res.destroy();
    const resumed = vi.spyOn(req, 'resume'); await reads()(run, 'failed')({ ...ctx, requireMtls: () => true }, match);
    expect(run).not.toHaveBeenCalled(); expect(pairingOf).not.toHaveBeenCalled(); expect(resumed).toHaveBeenCalled();
  });
  it('refuses a query only where the route takes none', async () => {
    const run = vi.fn(async () => ({ status: 200, body: {} })), over = { url: '/api/v1/test?x=1' };
    expect(await send(reads({ noQuery: true })(run, 'failed'), undefined, over).done).toMatchObject({ status: 400, body: { error: 'invalid_query' } }); expect(run).not.toHaveBeenCalled();
    expect(await send(writes({ noQuery: true })(run, 'failed'), '{}', over).done).toMatchObject({ status: 400, body: { error: 'invalid_query' } }); expect(run).not.toHaveBeenCalled();
    expect(await send(reads()(run, 'failed'), undefined, over).done).toMatchObject({ status: 200 });
  });
});

describe.each(ends)('when %s ends', what => {
  it('before the route, nothing runs', async () => {
    live[what] = false; const run = vi.fn();
    expect(await send(reads()(run, 'failed')).done).toMatchObject(REVOKED); expect(await send(writes()(run, 'failed'), '{}').done).toMatchObject(REVOKED); expect(run).not.toHaveBeenCalled();
  });
  it('while the body arrives, nothing runs', async () => {
    const run = vi.fn(), body = Readable.from((async function* () { yield Buffer.from('{'); live[what] = false; yield Buffer.from('}'); })());
    expect(await send(writes()(run, 'failed'), undefined, { req: Object.assign(body, { headers: {}, aborted: false }) as unknown as http.IncomingMessage }).done).toMatchObject(REVOKED); expect(run).not.toHaveBeenCalled();
  });
  it('during a read, what was read is withheld', async () => {
    expect(await send(reads()(async (_ctx, _match, authorized) => { expect(authorized()).toBe(true); live[what] = false; expect(authorized()).toBe(false); return { status: 200, body: { secret: 1 } }; }, 'failed')).done).toMatchObject(REVOKED);
  });
  it('while the answer is being written out, what was read is withheld', async () => {
    const body = { toJSON() { live[what] = false; return { secret: 1 }; } };
    expect(await send(reads()(async () => ({ status: 200, body }), 'failed')).done).toEqual({ ...REVOKED, headers: expect.any(Object) });
  });
  it('during a failure, the caller hears only that access ended', async () => {
    expect(await send(reads()(async () => { live[what] = false; throw new Error('/private/path'); }, 'failed')).done).toMatchObject(REVOKED); expect(failed).not.toHaveBeenCalled();
  });
  it('after a change was made, the caller hears that it was made', async () => {
    const change = (reply: Partial<ParityReply>) => async () => { live[what] = false; return { status: 200, body: { done: true }, ...reply }; }, kept = writes({ afterCommit: 'made_but_revoked' });
    expect(await send(kept(change({ committed: true }), 'failed'), '{}').done).toMatchObject({ status: 409, body: { error: 'made_but_revoked', committed: true } }); live[what] = true;
    expect(await send(kept(change({}), 'failed'), '{}').done).toMatchObject(REVOKED); live[what] = true;
    expect(await send(writes()(change({ committed: true }), 'failed'), '{}').done).toMatchObject(REVOKED); live[what] = true;
    expect(await send(writes()(change({ status: 409, body: { error: 'own_words', committed: true } }), 'failed'), '{}').done).toMatchObject({ status: 409, body: { error: 'own_words', committed: true } });
  });
});

describe('a body', () => {
  const echo = vi.fn(async (_ctx: ParityContext, _match: RegExpMatchArray, body: unknown) => ({ status: 200, body: { got: Buffer.isBuffer(body) ? body.toString() : body === undefined ? 'nothing' : body } }));
  it.each([
    [undefined, ' {"a":1} ', { a: 1 }], [undefined, ' \n', {}], ['undefined-when-empty', '', 'nothing'], ['undefined-when-empty', '[]', []], ['required', '{"a":1}', { a: 1 }], ['raw', '{not json', '{not json'], ['raw', '', ''],
  ] as const)('read as %s: %j', async (body, sent, got) => {
    expect(await send(writes({ body })(echo, 'failed'), sent).done).toMatchObject({ status: 200, body: { got } });
  });
  it.each([[undefined, '{'], ['undefined-when-empty', 'x'], ['required', ''], ['required', '  ']] as const)('refused as %s: %j', async (body, sent) => {
    expect(await send(writes({ body })(echo, 'failed'), sent).done).toMatchObject({ status: 400, body: { error: 'invalid_body' } }); expect(echo).not.toHaveBeenCalled(); expect(failed).not.toHaveBeenCalled();
  });
  it('may be exactly the limit, the family\'s or the route\'s own', async () => {
    const full = (size: number) => JSON.stringify('x'.repeat(size - 2));
    expect(await send(writes()(echo, 'failed'), full(64)).done).toMatchObject({ status: 200 }); expect(await send(writes()(echo, 'failed', 80), full(80)).done).toMatchObject({ status: 200 }); echo.mockClear();
    expect(await send(writes()(echo, 'failed'), full(65)).done).toMatchObject({ status: 413, body: { error: 'payload_too_large' } });
    expect(await send(writes({ tooLarge: 'body_too_large' })(echo, 'failed', 80), full(81)).done).toMatchObject({ status: 413, body: { error: 'body_too_large' }, headers: { Connection: 'close' } }); expect(echo).not.toHaveBeenCalled();
  });
  it('is a change in the caller\'s name, unless it is only a preview', async () => {
    await send(writes()(echo, 'failed'), '{}').done; expect(asCaller).toHaveBeenCalledWith('aa:bb'); asCaller.mockClear();
    await send(writes({ asCaller: false })(echo, 'failed'), '{}').done; expect(asCaller).not.toHaveBeenCalled();
  });
});

it('no longer counts as asked once the request was aborted or its answer closed', async () => {
  const seen: boolean[] = [], aborted = send(reads()(async (ctx, _match, authorized) => { seen.push(authorized()); Object.assign(ctx.req, { aborted: true }); seen.push(authorized()); return { status: 200, body: { secret: 1 } }; }, 'failed'));
  expect(await aborted.done).toMatchObject(REVOKED);
  const { ctx, res } = send(async () => { /* only to build a request */ }); await reads()(async (_ctx, _match, authorized) => { seen.push(authorized()); res.destroy(); seen.push(authorized()); return { status: 200, body: {} }; }, 'failed')(ctx, match);
  expect(seen).toEqual([true, false, true, false]);
});
it('goes on judging the caller that asked, whatever happens to the request', async () => {
  const controls = vi.spyOn(deps, 'controls'), principal = { ...caller };
  await send(reads()(async () => { principal.fingerprint = 'cc:dd'; return { status: 200, body: {} }; }, 'failed'), undefined, { principal }).done;
  expect(controls.mock.calls.length).toBeGreaterThan(1); expect(controls.mock.calls.every(([asked]) => asked.fingerprint === 'aa:bb')).toBe(true); controls.mockRestore();
});
it('answers an error the family throws on purpose by its code, unless access has ended', async () => {
  const family = { refusal: (error: unknown) => error instanceof RangeError ? { status: 404, code: error.message } : undefined }, refuse = async () => { throw new RangeError('thing_missing'); };
  expect(await send(reads(family)(refuse, 'failed')).done).toMatchObject({ status: 404, body: { error: 'thing_missing' } }); expect(failed).not.toHaveBeenCalled();
  expect(await send(reads(family)(async () => { throw new Error('other'); }, 'failed')).done).toMatchObject({ status: 500, body: { error: 'failed' } });
  expect(await send(reads(family)(async () => { live.pairing = false; return refuse(); }, 'failed')).done).toMatchObject(REVOKED);
});
it('leaves the control connection to its own checks where a family says so', async () => {
  const route = writes({ guarded: false, malformed: 'bad_thing' })(async () => ({ status: 200, body: {} }), 'failed'); expect(route.privateRead).toBeUndefined();
  const { done, ctx } = send(route, '{}'); expect(await done).toMatchObject({ status: 200 }); expect(ctx.assertRecoveryCurrent).toBeUndefined();
  expect(await send(route, '{').done).toMatchObject({ status: 400, body: { error: 'bad_thing' } });
});
it('says which route failed, and keeps the reason to the log', async () => {
  const error = new Error('/private/path'); expect(await send(reads()(async () => { throw error; }, 'things_read_failed')).done).toMatchObject({ status: 500, body: { error: 'things_read_failed' } });
  expect(failed).toHaveBeenCalledWith('test read', 'things_read_failed', error);
});
it('sends nothing to a closed connection', async () => {
  const { done, res } = send(reads()(async () => { await Promise.resolve(); res.destroy(); return { status: 200, body: { secret: 1 } }; }, 'failed')); await done.catch(() => undefined); expect(res.text).toBe('');
});
it('keeps the check that came with the request, for the reply on a control connection', async () => {
  const outer = vi.fn(), { done, ctx } = send(reads()(async () => ({ status: 200, body: {} }), 'failed'), undefined, { assertRecoveryCurrent: outer }); await done;
  outer.mockClear(); ctx.assertRecoveryCurrent!(); expect(outer).toHaveBeenCalledOnce(); live.pairing = false; expect(() => ctx.assertRecoveryCurrent!()).toThrow('parity_authorization_revoked');
});
