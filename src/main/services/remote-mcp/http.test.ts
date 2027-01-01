import { EventEmitter } from 'events';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it, vi } from 'vitest';

type Lookup = (hostname: string, options: object, callback: (...args: unknown[]) => void) => void;
const secure = vi.hoisted(() => ({
  request: (_url: URL, _options: { agent: unknown; lookup: Lookup }): unknown => { throw new Error('No test may open a real https connection'); },
}));
vi.mock('https', async (original) => ({ ...await original<typeof import('https')>(), request: (url: URL, options: never) => secure.request(url, options) }));

import { isPublicAddress } from './addresses';
import { createRemoteHttp, type RemoteHttpOptions } from './http';

const BLOCKED = [
  '127.0.0.1', '127.8.8.8', '0.0.0.0', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '100.127.255.255',
  '192.0.0.1', '198.18.0.1', '224.0.0.1', '255.255.255.255',
  '::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fe80::1%en0', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:8.8.8.8', '64:ff9b::7f00:1', '2002:7f00:1::', '2001:db8::1', '2001::1',
];

describe('isPublicAddress', () => {
  it.each(BLOCKED)('refuses %s', (address) => { expect(isPublicAddress(address)).toBe(false); });
  it.each(['8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '2606:4700::1111'])('allows %s', (address) => { expect(isPublicAddress(address)).toBe(true); });
  it('refuses what is not an address', () => { expect(isPublicAddress('localhost')).toBe(false); });
});

let server: http.Server | undefined;
async function serve(handler: http.RequestListener): Promise<string> {
  server = http.createServer(handler);
  await new Promise<void>((resolve) => { server!.listen(0, '127.0.0.1', resolve); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
afterEach(async () => {
  const open = server;
  server = undefined;
  open?.closeAllConnections();
  if (open) await new Promise<void>((resolve) => { open.close(() => resolve()); });
});

const production = (resolve?: RemoteHttpOptions['resolve']) => createRemoteHttp({ ...(resolve && { resolve }) });
const local = createRemoteHttp({ allowLoopbackHttp: true });

describe('where a request may go', () => {
  it.each([
    'https://127.0.0.1/', 'https://2130706433/', 'https://0x7f.1/', 'https://10.0.0.5/', 'https://169.254.169.254/latest/meta-data',
    'https://100.100.100.100/', 'https://[::1]/', 'https://[fe80::1]/', 'https://[fd00::1]/', 'https://[::ffff:127.0.0.1]/', 'https://[::ffff:a00:1]/',
    'https://[::FFFF:169.254.169.254]/', 'https://[::ffff:0:127.0.0.1]/', 'https://127.0.0.1./', 'https://0177.0.0.1/',
  ])('refuses the address %s', async (url) => {
    await expect(production()({ url, method: 'GET' })).rejects.toMatchObject({ code: 'blocked_address' });
  });

  it.each(['http://example.com/', 'http://127.0.0.1/', 'ftp://example.com/', 'file:///etc/passwd'])('refuses %s without https', async (url) => {
    const resolve = vi.fn();
    await expect(production(resolve)({ url, method: 'GET' })).rejects.toMatchObject({ code: 'not_https' });
    expect(resolve).not.toHaveBeenCalled();
  });

  it('refuses a name with any private address, even among public ones', async () => {
    const mixed = async () => [{ address: '93.184.216.34', family: 4 }, { address: '192.168.0.10', family: 4 }];
    await expect(production(mixed)({ url: 'https://example.com/', method: 'GET' })).rejects.toMatchObject({ code: 'blocked_address' });
  });

  it.each(['::ffff:127.0.0.1', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe', 'fe80::1%en0', '127.0.0.1'])('refuses a name that leads to %s, however it is written', async (address) => {
    const resolve = vi.fn(async () => [{ address, family: address.includes(':') ? 6 : 4 }]);
    for (const url of ['https://LocalHost./', 'https://Metadata.Example./']) await expect(production(resolve)({ url, method: 'GET' })).rejects.toMatchObject({ code: 'blocked_address' });
    expect(resolve.mock.calls).toEqual([['localhost.'], ['metadata.example.']]);
  });

  it('looks a name up once and connects to the address it checked, so a changed answer cannot move it', async () => {
    const answers = [[{ address: '93.184.216.34', family: 4 }], [{ address: '127.0.0.1', family: 4 }]];
    const resolve = vi.fn(async () => answers.shift()!);
    const seen: unknown[] = [];
    // Stands in for the connection: asks for the address as Node would, then fails.
    secure.request = (_url, options) => {
      options.lookup('rebind.example', {}, (...args) => seen.push(args));
      options.lookup('rebind.example', { all: true }, (...args) => seen.push(args));
      seen.push(options.agent);
      const request = Object.assign(new EventEmitter(), { end: () => { queueMicrotask(() => request.emit('error', new Error('stop here'))); } });
      return request;
    };
    await expect(production(resolve)({ url: 'https://rebind.example/', method: 'GET' })).rejects.toMatchObject({ code: 'network' });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([[null, '93.184.216.34', 4], [null, [{ address: '93.184.216.34', family: 4 }]], false]);
  });

  it('refuses a user name or password in the address', async () => {
    for (const url of ['https://a@example.com/', 'https://:b@example.com/']) await expect(production()({ url, method: 'GET' })).rejects.toMatchObject({ code: 'protocol' });
    await expect(production()({ url: 'https://a:b@example.com/', method: 'GET' })).rejects.toMatchObject({ code: 'protocol' });
  });
});

describe('one exchange', () => {
  it('sends no Origin, and refuses to be given one', async () => {
    let headers: http.IncomingHttpHeaders = {};
    const base = await serve((req, res) => { headers = req.headers; res.end('{}'); });
    await local({ url: base, method: 'POST', body: '{}', headers: { Authorization: 'Bearer t' } });
    expect(headers).not.toHaveProperty('origin');
    expect(headers['content-length']).toBe('2');
    await expect(local({ url: base, method: 'GET', headers: { oRiGiN: base } })).rejects.toMatchObject({ code: 'protocol' });
  });

  it.each([301, 302, 303, 307, 308])('fails on a %s and never asks the next address', async (status) => {
    const paths: string[] = [];
    const base = await serve((req, res) => { paths.push(req.url ?? ''); res.writeHead(status, { Location: '/next' }); res.end(); });
    await expect(local({ url: `${base}/first`, method: 'GET', headers: { Authorization: 'Bearer t' } })).rejects.toMatchObject({ code: 'redirect' });
    expect(paths).toEqual(['/first']);
  });

  it('stops reading at the cap, announced or not', async () => {
    const base = await serve((req, res) => {
      if (req.url === '/announced') { res.writeHead(200, { 'Content-Length': '100' }); res.end('x'.repeat(100)); return; }
      res.write('x'.repeat(60)); res.end('x'.repeat(40));
    });
    for (const path of ['/announced', '/chunked']) await expect(local({ url: base + path, method: 'GET', maxBytes: 64 })).rejects.toMatchObject({ code: 'too_large' });
    expect((await local({ url: `${base}/announced`, method: 'GET', maxBytes: 100 })).body).toHaveLength(100);
  });

  it('gives up on a service that never answers, and when told to', async () => {
    const base = await serve(() => { /* silent */ });
    await expect(local({ url: base, method: 'GET', timeoutMs: 30 })).rejects.toMatchObject({ code: 'timeout' });
    const controller = new AbortController();
    const waiting = local({ url: base, method: 'GET', signal: controller.signal });
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ code: 'cancelled' });
  });

  it('takes an answer from an event stream that stays open', async () => {
    const base = await serve((_req, res) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write('data: 1\n\n'); });
    const pieces: string[] = [];
    expect((await local({ url: base, method: 'POST', complete: (piece) => { pieces.push(piece); return piece.includes('1'); } })).status).toBe(200);
    expect(pieces).toEqual(['data: 1\n\n']);
  });

  it('hands over each piece of an event stream once, never the whole of it again', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const parts = ['data: é1\n', '\ndata: 2', '\n\n'];
      const next = (): void => { const part = parts.shift(); if (part) res.write(part, () => { setImmediate(next); }); else res.end(); };
      next();
    });
    const pieces: string[] = [];
    await local({ url: base, method: 'POST', complete: (piece) => { pieces.push(piece); return false; } });
    expect(pieces.join('')).toBe('data: é1\n\ndata: 2\n\n');
  });

  it('sends nothing once it was stopped', async () => {
    const seen = vi.fn();
    const base = await serve((_req, res) => { seen(); res.end(); });
    await expect(local({ url: base, method: 'POST', signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'cancelled' });
    expect(seen).not.toHaveBeenCalled();
  });
});
