import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  type AnnexRouteContext, boundedErrorMeta, failRouteRequest, isBodyTooLarge, parseJsonBody,
  privateRequestRefused, queryOf, readBody, refuseOversizedBody,
} from './annex-route';
import { appLog } from './log-service';
import { MobileUploadError } from './mobile-attachments';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./mobile-control', () => ({ MobileControlError: class extends Error {} }));

function request(body: string): IncomingMessage {
  return Object.assign(Readable.from([Buffer.from(body)]), { headers: {} }) as IncomingMessage;
}

function route() {
  const req = Object.assign(new EventEmitter(), {
    method: 'POST', url: '/items?key=private&key=a%20b', resume: vi.fn(),
  });
  const res = {
    setHeader: vi.fn(), writeHead: vi.fn(), write: vi.fn(), end: vi.fn(), destroy: vi.fn(),
    writableEnded: false, destroyed: false, headersSent: false,
  };
  const requireMtls = vi.fn();
  const ctx: AnnexRouteContext = {
    req: req as unknown as IncomingMessage, res: res as unknown as ServerResponse,
    method: req.method, url: '/items', requireMtls,
    principal: { fingerprint: 'peer', pin: 'pin', role: 'controller', via: 'direct' }, reauthorize: vi.fn(),
  };
  return { ctx, req, res, requireMtls };
}

describe('Annex request bodies', () => {
  it('reads UTF-8 at a byte cap and rejects one byte over it', async () => {
    await expect(readBody(request('é'), 2)).resolves.toBe('é');
    await expect(readBody(request('é!'), 2)).rejects.toMatchObject({ code: 'too_large', statusCode: 413 });
  });

  it('rejects a declared size above the default MiB limit', async () => {
    const req = request('');
    req.headers['content-length'] = '1048577';
    await expect(readBody(req)).rejects.toBeInstanceOf(MobileUploadError);
  });

  it('distinguishes overflows from unrelated upload failures', () => {
    expect(isBodyTooLarge(new MobileUploadError('too_large', 413))).toBe(true);
    expect(isBodyTooLarge(new MobileUploadError('quota', 429))).toBe(false);
    expect(isBodyTooLarge({ code: 'too_large', statusCode: 413 })).toBe(false);
  });

  it.each([
    { limit: undefined, expected: 1048576, path: '/items' },
    { limit: 32, expected: 32, path: undefined },
  ])('answers 413 and drains without logging the query (cap $expected)', ({ limit, expected, path }) => {
    const { ctx, req, res } = route();
    if (!path) ctx.req.url = undefined;
    refuseOversizedBody(ctx.req, ctx.res, limit);
    expect(res.end).not.toHaveBeenCalled();
    req.emit('end');
    expect(res.writeHead).toHaveBeenCalledWith(413, expect.objectContaining({ Connection: 'close' }));
    expect(JSON.parse(res.write.mock.calls[0][0])).toEqual({ error: 'too_large', maxBytes: expected });
    expect(req.resume).toHaveBeenCalledOnce();
    expect(res.end).toHaveBeenCalledOnce();
    expect(appLog).toHaveBeenCalledWith('core:annex', 'warn', expect.any(String), {
      meta: { method: 'POST', path, maxBytes: expected },
    });
  });

  it('parses JSON and returns null for malformed input', () => {
    expect(parseJsonBody('{"count":2}')).toEqual({ count: 2 });
    expect(parseJsonBody('{')).toBeNull();
  });

  it('reads repeated, decoded parameters from the request URL', () => {
    const { ctx } = route();
    expect(queryOf(ctx).getAll('key')).toEqual(['private', 'a b']);
    ctx.req.url = undefined;
    expect(queryOf(ctx).toString()).toBe('');
  });
});

describe('Annex response guards', () => {
  it.each([true, false])('sets no-store before the mTLS decision and drains only refusals (refused=%s)', (refused) => {
    const { ctx, req, res, requireMtls } = route();
    requireMtls.mockReturnValue(refused);
    expect(privateRequestRefused(ctx)).toBe(refused);
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(res.setHeader).toHaveBeenCalledBefore(requireMtls);
    expect(req.resume).toHaveBeenCalledTimes(refused ? 1 : 0);
  });

  it('logs a handler failure and returns a generic 500 before any headers', () => {
    const { ctx, res } = route();
    failRouteRequest(ctx, new Error('private failure'));
    expect(res.writeHead).toHaveBeenCalledWith(500, expect.anything());
    expect(JSON.parse(res.end.mock.calls[0][0])).toEqual({ error: 'internal_error' });
    expect(appLog).toHaveBeenCalledWith('core:annex', 'error', expect.any(String), {
      meta: { method: 'POST', error: 'private failure' },
    });
  });

  it('closes a partial answer without rewriting it', () => {
    const { ctx, res } = route();
    res.headersSent = true;
    failRouteRequest(ctx, new Error());
    expect(res.destroy).toHaveBeenCalledOnce();
    expect(res.writeHead).not.toHaveBeenCalled();
    expect(res.end).not.toHaveBeenCalled();
  });

  it.each(['writableEnded', 'destroyed'] as const)('leaves a %s response alone', (state) => {
    const { ctx, res } = route();
    res[state] = true;
    res.headersSent = true;
    failRouteRequest(ctx, new Error());
    expect(res.writeHead).not.toHaveBeenCalled();
    expect(res.end).not.toHaveBeenCalled();
    expect(res.destroy).not.toHaveBeenCalled();
  });
});

describe('bounded error metadata', () => {
  it('keeps safe tokens up to 64 characters without message or stack', () => {
    const code = 'E.-_'.repeat(16);
    expect(boundedErrorMeta(Object.assign(new TypeError('private message'), { code })))
      .toStrictEqual({ errorName: 'TypeError', errorCode: code });
  });

  it.each(['', 'a'.repeat(65), 123, 'logs/private file'])('omits unsafe name and code %j', (token) => {
    const error = Object.assign(new Error(), { name: token, code: token });
    expect(boundedErrorMeta(error)).toStrictEqual({ errorName: 'Error' });
  });

  it('uses the type for non-Error throws and allows their safe codes', () => {
    expect(boundedErrorMeta({ name: 'secret', code: 'E' })).toStrictEqual({ errorName: 'object', errorCode: 'E' });
    expect(boundedErrorMeta('private text')).toStrictEqual({ errorName: 'string' });
  });
});
