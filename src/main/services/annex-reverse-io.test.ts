import type * as http from 'http';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ControlHttpRequest } from '../../shared/annex-control-protocol';
import type { DispatchContext } from './annex-control';
import {
  PEER_REVOKED_CLOSE_CODE, reverseIncomingMessage, reverseLinkLiveness, reverseRequestLive, ReverseResponse, ReverseSubscriber,
} from './annex-reverse-io';

describe('ReverseResponse', () => {
  it('collects the status, headers and body of a finished answer, without the headers of an HTTP connection', () => {
    const res = new ReverseResponse();
    res.setHeader('X-Many', ['a', 'b']);
    res.writeHead(201, { 'Content-Type': 'text/plain', 'Content-Length': 4, Connection: 'close' });
    res.write('ab');
    res.end(Buffer.from('cd'));
    expect(res.result()).toEqual({ status: 201, headers: { 'x-many': 'a, b', 'content-type': 'text/plain' }, body: Buffer.from('abcd'), complete: true });
  });

  it('keeps one byte more than its limit, enough to see that the answer is too large', () => {
    const res = new ReverseResponse(4);
    res.write('abc');
    res.write('defgh');
    res.end('ij');
    expect(res.result().body.toString()).toBe('abcde');
  });

  it('is not complete when it was cut off, even if the handler ends it later', () => {
    const res = new ReverseResponse(), closed = vi.fn();
    res.on('close', closed);
    res.write('part');
    res.destroy();
    res.destroy();
    res.end('late');
    expect(res.result()).toMatchObject({ body: Buffer.from('part'), complete: false });
    expect(res.write('more')).toBe(false);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('calls back and emits finish, then close, once', () => {
    const res = new ReverseResponse(), seen: string[] = [];
    res.on('finish', () => seen.push('finish')).on('close', () => seen.push('close'));
    res.end(() => seen.push('ended'));
    res.end();
    expect(seen).toEqual(['ended', 'finish', 'close']);
  });
});

describe('reverseIncomingMessage', () => {
  let cancel: AbortController, deadline: AbortController, linkOpen: boolean, ctx: DispatchContext;
  const request = (over: Partial<ControlHttpRequest> = {}): ControlHttpRequest => ({ method: 'POST', path: '/api/v1/thing?x=1', ...over }) as ControlHttpRequest;
  beforeEach(() => {
    cancel = new AbortController(); deadline = new AbortController(); linkOpen = true;
    ctx = { remoteAddress: '192.0.2.7', signal: cancel.signal, deadline: deadline.signal, linkOpen: () => linkOpen };
  });

  it('carries the method, address, allowed headers and whole body, and no certificate', async () => {
    const req = reverseIncomingMessage(request({ headers: { 'content-type': 'application/json', cookie: 'secret' } as ControlHttpRequest['headers'] }), Buffer.from('{}'), ctx);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe('{}');
    expect(req).toMatchObject({ method: 'POST', url: '/api/v1/thing?x=1', complete: true, aborted: false });
    expect(req.headers).toEqual({ 'content-type': 'application/json', 'content-length': '2' });
    expect(req.socket).toEqual({ remoteAddress: '192.0.2.7', encrypted: false });
  });

  it('gives a GET without a body no content length', () => {
    expect(reverseIncomingMessage(request({ method: 'GET' }), Buffer.alloc(0), ctx).headers).toEqual({});
  });

  it('closes when the requester stops waiting, also when that was before it started', () => {
    const later = reverseIncomingMessage(request(), Buffer.from('x'), ctx), aborted = vi.fn();
    later.on('aborted', aborted);
    expect(later.destroyed).toBe(false);
    cancel.abort();
    expect(aborted).toHaveBeenCalledTimes(1);
    expect(later).toMatchObject({ aborted: true, destroyed: true });
    expect(reverseIncomingMessage(request(), Buffer.from('x'), ctx)).toMatchObject({ aborted: true, destroyed: true });
  });

  it.each<[string, () => void, boolean]>([
    ['the requester cancels', () => cancel.abort(), true],
    ['its time is up', () => deadline.abort(), true],
    ['the connection goes', () => { linkOpen = false; }, false],
  ])('stops being live when %s', (_what, stop, linkStays) => {
    const req = reverseIncomingMessage(request(), Buffer.alloc(0), ctx);
    expect(reverseRequestLive(req)).toBe(true);
    stop();
    expect(reverseRequestLive(req)).toBe(false);
    expect(reverseLinkLiveness.get(req)?.()).toBe(linkStays);
  });

  it('counts a direct request as live: its own socket says when it ends', () => {
    expect(reverseRequestLive({} as http.IncomingMessage)).toBe(true);
  });
});

describe('ReverseSubscriber', () => {
  const setUp = (sends = true) => {
    const seen: string[] = [];
    const sink = { send: vi.fn(() => sends), end: vi.fn((code: string) => { seen.push(`told ${code}`); }), pauseReading: vi.fn(), resumeReading: vi.fn() };
    const subscriber = new ReverseSubscriber(sink, () => seen.push('ended'));
    subscriber.on('close', (code: number, reason: Buffer) => seen.push(`close ${code} ${reason.toString()}`));
    return { sink, subscriber, seen };
  };

  it('sends frames as text while it is open, and nothing after', () => {
    const { sink, subscriber } = setUp();
    subscriber.send(Buffer.from('one'));
    subscriber.close();
    subscriber.send('two');
    expect(sink.send.mock.calls).toEqual([['one']]);
  });

  it('stops reading its connection only while it is open, and can always resume', () => {
    const { sink, subscriber } = setUp();
    subscriber.pause();
    expect(sink.pauseReading).toHaveBeenCalledTimes(1);
    subscriber.close();
    subscriber.pause();
    expect(sink.pauseReading).toHaveBeenCalledTimes(1);
    expect(sink.resumeReading).not.toHaveBeenCalled();
    subscriber.resume();
    expect(sink.resumeReading).toHaveBeenCalledTimes(1);
  });

  it.each([
    [PEER_REVOKED_CLOSE_CODE, 'authorization_revoked'],
    [1001, 'closed'],
  ])('ends once, and tells the subscriber why (close code %i)', (code, told) => {
    const { subscriber, seen } = setUp();
    subscriber.close(code, 'why');
    subscriber.terminate();
    expect(seen).toEqual(['ended', `told ${told}`, `close ${code} why`]);
  });

  it('is over when a frame is refused, without telling the subscriber', () => {
    const { subscriber, seen } = setUp(false);
    subscriber.send('one');
    expect(seen).toEqual(['ended', 'close 1000 subscription_ended']);
  });

  it('answers the heartbeat while it is open', async () => {
    const { subscriber } = setUp(), pong = vi.fn();
    subscriber.on('pong', pong);
    subscriber.ping();
    await Promise.resolve();
    expect(pong).toHaveBeenCalledTimes(1);
    subscriber.close();
    subscriber.ping();
    await Promise.resolve();
    expect(pong).toHaveBeenCalledTimes(1);
  });
});
