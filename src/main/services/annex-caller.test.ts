import { EventEmitter } from 'events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnnexPrincipal } from './annex-authorizer';
import { createAnnexCallers, type AnnexCaller, type AnnexCallerContext } from './annex-caller';

/** Each thing that has to stay true. A test ends one and asks again. */
const live = { run: 7 as number | null, pairing: true, controls: true, link: true, reauthorized: true, also: true };
const principal: AnnexPrincipal = { fingerprint: 'aa:bb', pin: 'pin', role: 'controller', via: 'direct' };
const controls = vi.fn((_principal: AnnexPrincipal) => live.controls), pairing = vi.fn((_fingerprint: string) => ({ key: 'pairing-1' as string | undefined, current: () => live.pairing }));
const requestLive = vi.fn((_req: unknown) => live.link);
const callerOf = createAnnexCallers({ serverRun: () => live.run, pairing, controls, requestLive });

function request(over: Partial<AnnexCallerContext> = {}) {
  const req = { aborted: false, socket: { destroyed: false } }, res = Object.assign(new EventEmitter(), { destroyed: false });
  const ctx = { req, res, principal: { ...principal }, reauthorize: () => ({ ok: live.reauthorized }), ...over } as unknown as AnnexCallerContext;
  return { req, res, ctx, caller: callerOf(ctx, () => live.also) };
}
const both = (caller: AnnexCaller) => ({ trusted: caller.trusted(), waiting: caller.waiting() });

beforeEach(() => { vi.clearAllMocks(); Object.assign(live, { run: 7, pairing: true, controls: true, link: true, reauthorized: true, also: true }); });

describe('the caller of an Annex request', () => {
  it.each([
    ['the server stopped', () => { live.run = null; }],
    ['the server restarted', () => { live.run = 8; }],
    ['the pairing ended or was made again', () => { live.pairing = false; }],
    ['its role changed', () => { live.controls = false; }],
    ['the route\'s own condition ended', () => { live.also = false; }],
  ])('is no longer trusted once %s', (_what, end) => {
    const { caller } = request(); expect(both(caller)).toEqual({ trusted: true, waiting: true });
    end(); expect(both(caller)).toEqual({ trusted: false, waiting: false });
  });

  it.each<[string, (sent: ReturnType<typeof request>) => void]>([
    ['it gave up', ({ req }) => { req.aborted = true; }],
    ['its connection closed', ({ req }) => { req.socket.destroyed = true; }],
    ['the answer was cut off', ({ res }) => { res.destroyed = true; }],
    ['its connection no longer proves who it is', () => { live.reauthorized = false; }],
    ['the control link went down', () => { live.link = false; }],
  ])('is trusted but no longer waiting once %s', (_what, end) => {
    const sent = request(); end(sent); expect(both(sent.caller)).toEqual({ trusted: true, waiting: false });
  });

  it('is never trusted by a server that was off when it asked, but trusts numeric server run 0', () => {
    live.run = null; const { caller } = request(); expect(both(caller)).toEqual({ trusted: false, waiting: false });
    live.run = 0; const zero = request(); expect(both(zero.caller)).toEqual({ trusted: true, waiting: true });
    expect(zero.caller.pairingKey).toBe('pairing-1');
    expect(requestLive).toHaveBeenLastCalledWith(zero.req);
  });

  it('needs no extra condition, and no socket on a control connection', () => {
    const { ctx, req } = request(); Object.assign(req, { socket: undefined });
    expect(both(callerOf(ctx))).toEqual({ trusted: true, waiting: true });
  });

  it('is the one that asked, whatever happens to the request object', () => {
    const { ctx, caller } = request(); ctx.principal.fingerprint = 'cc:dd'; caller.trusted();
    expect(controls).toHaveBeenLastCalledWith(principal); expect(caller.principal).toEqual(principal); expect(pairing).toHaveBeenCalledWith('aa:bb');
  });

  it('files work under the device, its certificate, role, pairing and server run', () => {
    const owner = request().caller.owner;
    expect(request().caller.owner).toBe(owner);
    const others = [request({ principal: { ...principal, fingerprint: 'cc:dd' } }), request({ principal: { ...principal, pin: 'other' } }), request({ principal: { ...principal, role: 'member' } })].map(sent => sent.caller.owner);
    pairing.mockReturnValueOnce({ key: 'pairing-2', current: () => true }); others.push(request().caller.owner);
    live.run = 8; others.push(request().caller.owner);
    expect(new Set([owner, ...others]).size).toBe(6);
    pairing.mockReturnValueOnce({ key: undefined, current: () => false }); expect(request().caller.pairingKey).toBeUndefined();
  });

  it('goes on with accepted work after the answer is sent, while the caller is trusted and its link is up', () => {
    const sent = request(), current = sent.caller.whileWaiting(() => new Error('revoked')); sent.caller.outliveAnswer();
    sent.res.destroyed = true; expect(current).toThrow('revoked');
    sent.res.destroyed = false; sent.res.emit('finish'); sent.res.destroyed = true; sent.req.socket.destroyed = true; live.reauthorized = false;
    expect(current).not.toThrow();
    live.link = false; expect(current).toThrow('revoked');
    live.link = true; live.pairing = false; expect(current).toThrow('revoked');
  });

  it('ends with the answer unless the route asked to outlive it', () => {
    const sent = request(); sent.res.emit('finish'); sent.res.destroyed = true; expect(sent.caller.waiting()).toBe(false);
  });

  it('refuses in the route\'s own words, with a new error each time', () => {
    const { caller, req } = request(), trusted = caller.whileTrusted(() => new RangeError('not trusted')), waiting = caller.whileWaiting(() => new RangeError('not waiting'));
    expect(trusted).not.toThrow(); expect(waiting).not.toThrow();
    req.aborted = true; expect(trusted).not.toThrow(); expect(waiting).toThrow(new RangeError('not waiting'));
    live.pairing = false; expect(trusted).toThrow(new RangeError('not trusted'));
    const thrown = [0, 1].map(() => { try { trusted(); return undefined; } catch (error) { return error; } }); expect(thrown[0]).not.toBe(thrown[1]);
  });
});
