import { afterEach, expect, it, vi } from 'vitest';
import * as http from 'http';
import type { RequestOptions } from 'https';
import * as net from 'net';
import { HtmlPreviewProxy, htmlPreviewNetworkUrl, htmlPreviewPublicAddress } from './html-preview-network';
const owned: Array<() => void> = [];
afterEach(() => {
  for (const close of owned.splice(0)) close();
});
it.each([
  '127.0.0.1',
  '10.0.0.1',
  '169.254.1.2',
  '172.16.0.1',
  '192.168.1.2',
  '100.64.0.1',
  '192.0.2.1',
  '198.51.100.1',
  '203.0.113.1',
  '224.0.0.1',
  '::1',
  '::ffff:8.8.8.8',
  'fc00::1',
  'fe80::1',
  '2001:db8::1',
  '2001::1',
  '2001:0000::1',
  '2002:7f00:1::',
  '3fff::1',
])('denies non-public address %s', (address) => expect(htmlPreviewPublicAddress(address)).toBe(false));
it.each([
  'https://localhost/a',
  'https://localhost./a',
  'https://printer/a',
  'https://x.local./a',
  'http://foo.local/a',
  'https://[::1]/',
  'file:///tmp/a',
  'data:text/html,x',
  'blob:https://example.com/a',
  'wss://example.com/a',
  'https://u:p@example.com/',
])('denies resource %s', (url) => expect(htmlPreviewNetworkUrl(url)).toBe(false));
it.each(['https://example.com/a', 'http://8.8.8.8/a', 'https://[2606:4700:4700::1111]/'])(
  'admits candidate public HTTP(S) %s for checked resolution',
  (url) => expect(htmlPreviewNetworkUrl(url)).toBe(true),
);
function request(port: number, auth = true): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        host: '127.0.0.1',
        port,
        path: 'http://fixture.example/a',
        headers: auth ? { 'Proxy-Authorization': 'Basic ' + Buffer.from('preview:token').toString('base64') } : {},
      },
      (response) => {
        response.resume();
        response.on('end', () => resolve(response.statusCode!));
      },
    );
    req.on('error', reject);
  });
}
it('default-deny HTTP and CONNECT perform no DNS or outbound dial', async () => {
  const resolve = vi.fn(),
    dial = vi.fn();
  const proxy = new HtmlPreviewProxy({ allowed: () => false, exceeded: vi.fn(), resolve, dial }, 'token');
  owned.push(() => proxy.close());
  const port = await proxy.start();
  expect(await request(port)).toBe(403);
  const reply = await new Promise<string>((resolveReply, reject) => {
    const socket = net.connect(port, '127.0.0.1', () =>
      socket.write('CONNECT fixture.example:443 HTTP/1.1\r\nHost: fixture.example\r\n\r\n'),
    );
    socket.on('error', reject);
    socket.once('data', (data) => {
      resolveReply(data.toString());
      socket.destroy();
    });
  });
  expect(reply).toContain('403');
  expect(resolve).not.toHaveBeenCalled();
  expect(dial).not.toHaveBeenCalled();
});
it('requires its private token even after opt-in', async () => {
  const resolve = vi.fn(),
    dial = vi.fn();
  const proxy = new HtmlPreviewProxy({ allowed: () => true, exceeded: vi.fn(), resolve, dial }, 'token');
  owned.push(() => proxy.close());
  expect(await request(await proxy.start(), false)).toBe(407);
  expect(resolve).not.toHaveBeenCalled();
  expect(dial).not.toHaveBeenCalled();
});
it('rejects a mixed public/private DNS result before connecting', async () => {
  const resolve = vi.fn(async () => [
      { address: '8.8.8.8', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ]),
    dial = vi.fn();
  const proxy = new HtmlPreviewProxy(
    { allowed: () => true, exceeded: vi.fn(), resolve: resolve as never, dial },
    'token',
  );
  owned.push(() => proxy.close());
  expect(await request(await proxy.start())).toBe(403);
  expect(dial).not.toHaveBeenCalled();
});
it('rechecks consent after DNS completes', async () => {
  let allow = true;
  const resolve = vi.fn(async () => {
    allow = false;
    return [{ address: '8.8.8.8', family: 4 }];
  });
  const proxy = new HtmlPreviewProxy({ allowed: () => allow, exceeded: vi.fn(), resolve: resolve as never }, 'token');
  owned.push(() => proxy.close());
  expect(await request(await proxy.start())).toBe(403);
});

async function broker(handler: http.RequestListener) {
  const server = http.createServer(handler);
  owned.push(() => server.closeAllConnections());
  owned.push(() => server.close());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  const seen: RequestOptions[] = [];
  const send = ((options: RequestOptions, callback: (response: http.IncomingMessage) => void) => {
    seen.push(options);
    return http.request(
      { ...options, host: '127.0.0.1', port, agent: new http.Agent({ keepAlive: false, proxyEnv: {} }) },
      callback,
    );
  }) as never;
  const resolve = vi.fn(async () => [{ address: '8.8.8.8', family: 4 }]);
  const proxy = new HtmlPreviewProxy(
    { allowed: () => true, exceeded: vi.fn(), send, resolve: resolve as never },
    'token',
  );
  owned.push(() => proxy.close());
  await proxy.start();
  return { proxy, seen, resolve };
}
it('brokers public pinned TLS requests without platform certificates, credentials, cookies or environment proxies', async () => {
  let headers: http.IncomingHttpHeaders = {};
  const { proxy, seen } = await broker((req, res) => {
    headers = req.headers;
    res.setHeader('Set-Cookie', 'secret=1');
    res.setHeader('WWW-Authenticate', 'Basic realm=private');
    res.end('fixture');
  });
  const response = await proxy.resource(
    new Request('https://public.example/a', {
      headers: { Cookie: 'secret', Authorization: 'secret', Referer: 'secret' },
    }),
    new AbortController().signal,
  );
  expect(await response.text()).toBe('fixture');
  expect(headers.cookie).toBeUndefined();
  expect(headers.authorization).toBeUndefined();
  expect(headers.referer).toBeUndefined();
  expect(response.headers.has('set-cookie')).toBe(false);
  expect(response.headers.has('www-authenticate')).toBe(false);
  expect(seen[0]).toMatchObject({ host: '8.8.8.8', servername: 'public.example', rejectUnauthorized: true });
  expect(seen[0].agent).toHaveProperty('options.proxyEnv', {});
  expect(seen[0].agent).toHaveProperty('options.maxCachedSessions', 0);
  for (const key of ['cert', 'key', 'pfx', 'auth', 'session']) expect(seen[0]).not.toHaveProperty(key);
});
it('rechecks redirect destinations, refuses metadata hops and bounds redirect loops', async () => {
  const { proxy, seen } = await broker((req, res) => {
    res.writeHead(302, {
      Location: req.url === '/private' ? 'http://169.254.169.254/latest/meta-data/' : 'https://public.example/loop',
    });
    res.end();
  });
  await expect(
    proxy.resource(new Request('https://public.example/private'), new AbortController().signal),
  ).rejects.toThrow();
  expect(seen).toHaveLength(1);
  await expect(
    proxy.resource(new Request('https://public.example/loop'), new AbortController().signal),
  ).rejects.toThrow();
  expect(seen).toHaveLength(7);
});
it('aborts an in-flight broker response when the view is revoked', async () => {
  const { proxy } = await broker((_req, res) => {
    res.writeHead(200);
    res.write('start');
  });
  const controller = new AbortController();
  const response = await proxy.resource(new Request('https://public.example/slow'), controller.signal);
  const reading = response.text();
  controller.abort();
  await expect(reading).rejects.toThrow();
});
it('enforces the total 15-second deadline independently of a stalled response', async () => {
  vi.useFakeTimers();
  try {
    const { proxy } = await broker(() => {});
    const outcome = proxy
      .resource(new Request('https://public.example/slow'), new AbortController().signal)
      .catch((error) => error);
    await vi.advanceTimersByTimeAsync(15_001);
    expect(await outcome).toBeInstanceOf(Error);
  } finally {
    vi.useRealTimers();
  }
});

it('decodes bounded compressed resources without retaining Content-Encoding', async () => {
  const { gzipSync } = await import('zlib');
  const { proxy } = await broker((_req, res) => {
    res.setHeader('Content-Encoding', 'gzip');
    res.end(gzipSync('inline library'));
  });
  const response = await proxy.resource(new Request('https://public.example/library'), new AbortController().signal);
  expect(await response.text()).toBe('inline library');
  expect(response.headers.has('content-encoding')).toBe(false);
});
it('bounds decompressed response size and refuses oversized uploads before DNS', async () => {
  const { gzipSync } = await import('zlib');
  const { proxy, resolve } = await broker((_req, res) => {
    res.setHeader('Content-Encoding', 'gzip');
    res.end(gzipSync(Buffer.alloc(20 * 1024 * 1024 + 1)));
  });
  await expect(
    proxy.resource(
      new Request('https://public.example/upload', { method: 'POST', body: 'x'.repeat(512 * 1024 + 1) }),
      new AbortController().signal,
    ),
  ).rejects.toThrow();
  expect(resolve).not.toHaveBeenCalled();
  const response = await proxy.resource(new Request('https://public.example/large'), new AbortController().signal);
  await expect(response.arrayBuffer()).rejects.toThrow();
});

it('serves the private HTTP origin only through authenticated proxy requests while remote stays blocked', async () => {
  const base = 'http://fixture.html-preview.invalid/';
  const respond = vi.fn(async (_url: string, method: string) => new Response(method === 'HEAD' ? null : 'abc', {
    status: 206, headers: { 'content-type': 'text/plain', 'content-length': '3', 'access-control-allow-origin': 'null' },
  }));
  const local = { base, live: () => true, respond };
  const resolve = vi.fn();
  const proxy = new HtmlPreviewProxy({ allowed: () => false, exceeded: vi.fn(), local, resolve }, 'token');
  const port = await proxy.start();
  owned.push(() => proxy.close());
  const auth = 'Basic ' + Buffer.from('preview:token').toString('base64');
  const requestLocal = (target: string, method: string, authorized: boolean) => new Promise<{ status?: number; text: string }>((done, fail) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path: target, method,
      headers: { host: new URL(target).host, range: 'bytes=0-2', ...(authorized && { 'proxy-authorization': auth }) },
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => done({ status: res.statusCode, text: Buffer.concat(chunks).toString() }));
      res.on('error', fail);
    });
    req.on('error', fail);
    req.end();
  });
  expect(await requestLocal(base + 'file.txt', 'GET', false)).toEqual({ status: 407, text: '' });
  expect(respond).not.toHaveBeenCalled();
  expect(await requestLocal(base + 'file.txt', 'GET', true)).toEqual({ status: 206, text: 'abc' });
  expect(await requestLocal(base + 'file.txt', 'HEAD', true)).toEqual({ status: 206, text: '' });
  expect(respond).toHaveBeenLastCalledWith(base + 'file.txt', 'HEAD', 'bytes=0-2');
  expect(await requestLocal('http://fixture.example/file.txt', 'GET', true)).toEqual({ status: 403, text: '' });
  expect(resolve).not.toHaveBeenCalled();
});
