import * as http from 'http';
import * as https from 'https';
import { checkServerIdentity } from 'tls';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { createGunzip, createInflate, createBrotliDecompress } from 'zlib';
import * as net from 'net';
import { lookup } from 'dns/promises';
import type { AddressInfo } from 'net';

/** Reject local, reserved and mapped IP ranges before a proxy makes a pinned connection. */
export function htmlPreviewPublicAddress(address: string): boolean {
  if (net.isIPv4(address)) {
    const [a, b, c] = address.split('.').map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 169 && b === 254) ||
      address === '168.63.129.16' ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0 || b === 2 || (b === 88 && c === 99))) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)
    );
  }
  if (net.isIPv6(address)) {
    const [first, second = '0'] = address.split(':');
    const prefix = parseInt(first, 16),
      next = parseInt(second || '0', 16);
    return (
      prefix >= 0x2000 &&
      prefix <= 0x3fff &&
      prefix !== 0x2002 &&
      prefix !== 0x3ffe &&
      prefix !== 0x3fff &&
      !(prefix === 0x2001 && (next < 0x200 || next === 0xdb8))
    );
  }
  return false;
}
export function htmlPreviewNetworkUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const host = url.hostname
      .replace(/^\[|\]$/g, '')
      .replace(/\.$/, '')
      .toLowerCase();
    return (
      ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !!url.hostname &&
      host !== 'localhost' &&
      host !== 'html-preview.invalid' &&
      !['.localhost', '.local', '.internal', '.home.arpa', '.html-preview.invalid'].some((suffix) => host.endsWith(suffix)) &&
      (net.isIP(host) ? htmlPreviewPublicAddress(host) : host.includes('.'))
    );
  } catch {
    // telemetry-exempt: malformed private resource URLs are refused without recording them.
    return false;
  }
}
/** What a page's request may not carry out, and what an answer may not bring back. */
const DROPPED_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  'cookie', 'authorization', 'proxy-authorization', 'proxy-connection', 'referer',
  'host', 'connection', 'content-length', 'accept-encoding',
]);
const DROPPED_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  'set-cookie', 'set-cookie2', 'www-authenticate', 'proxy-authenticate',
  'connection', 'transfer-encoding', 'content-length', 'content-encoding',
]);
const DECODERS: ReadonlyMap<string, () => Transform> = new Map<string, () => Transform>([
  ['gzip', () => createGunzip()],
  ['deflate', () => createInflate()],
  ['br', () => createBrotliDecompress()],
]);
interface ProxyOptions {
  allowed(): boolean;
  exceeded(): void;
  resolve?: typeof lookup;
  dial?: typeof net.connect;
  send?: typeof https.request;
  local?: {
    base: string;
    live(): boolean;
    respond(url: string, method: string, range: string | null): Promise<Response>;
  };
}
/** What stays the same for one resource across its redirects. */
interface ResourceFetch {
  headers: Record<string, string>;
  signal: AbortSignal;
  finish(): void;
}
/** A per-view owned broker, never an open proxy: private loopback listener + session-only token. */
export class HtmlPreviewProxy {
  private server: http.Server;
  private sockets = new Set<net.Socket>();
  private windowAt = Date.now();
  private requests = 0;
  private bytes = 0;
  private closed = false;
  private pending = 0;
  private resources = 0;
  private active = new Set<net.Socket>();
  constructor(private options: ProxyOptions, readonly token: string) {
    this.server = http.createServer({ maxHeaderSize: 8192 }, (req, res) => {
      void this.request(req, res);
    });
    this.server.on('connect', (req, socket, head) => {
      void this.tunnel(req, socket as net.Socket, head);
    });
    this.server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      socket.on('error', () => {});
    });
    this.server.requestTimeout = 15_000;
    this.server.headersTimeout = 10_000;
    this.server.maxConnections = 32;
    this.server.on('clientError', (_error, socket) => socket.destroy());
    this.server.on('upgrade', (_request, socket) => socket.destroy());
  }
  async start(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    return (this.server.address() as AddressInfo).port;
  }
  abort(): void {
    for (const socket of this.active) socket.destroy();
    this.active.clear();
  }
  close(): void {
    this.closed = true;
    this.abort();
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.server.close();
  }
  /** Native HTTP(S) broker: no platform client-certificate selection, cookies or ambient proxy/auth. */
  async resource(incoming: Request, ownerSignal: AbortSignal): Promise<Response> {
    if (this.closed || !this.options.allowed() || this.resources + this.active.size + this.pending >= 16)
      throw new Error('Remote HTML resource unavailable');
    this.resources++;
    const controller = new AbortController();
    const abort = () => controller.abort();
    ownerSignal.addEventListener('abort', abort, { once: true });
    incoming.signal.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(abort, 15_000);
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      ownerSignal.removeEventListener('abort', abort);
      incoming.signal.removeEventListener('abort', abort);
      this.resources--;
    };
    controller.signal.addEventListener('abort', finish, { once: true });
    if (ownerSignal.aborted || incoming.signal.aborted) abort();
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      if (incoming.body)
        for await (const chunk of Readable.fromWeb(incoming.body as import('stream/web').ReadableStream<Uint8Array>, {
          signal: controller.signal,
        })) {
          bytes += chunk.length;
          if (bytes > 512 * 1024) throw new Error('Upload limit');
          chunks.push(Buffer.from(chunk));
        }
      const headers: Record<string, string> = {};
      incoming.headers.forEach((value, key) => {
        if (!DROPPED_REQUEST_HEADERS.has(key.toLowerCase())) headers[key] = value;
      });
      headers['accept-encoding'] = 'identity';
      const fetching = { headers, signal: controller.signal, finish };
      return await this.resourceHop(fetching, incoming.url, incoming.method, Buffer.concat(chunks), 0);
    } catch {
      // telemetry-exempt: private URL/body/TLS errors are reduced to a bounded unavailable response.
      abort();
      finish();
      throw new Error('Remote HTML resource unavailable');
    }
  }
  private async resourceHop(fetching: ResourceFetch, value: string, method: string, body: Buffer, hops: number): Promise<Response> {
    const { headers, signal, finish } = fetching;
    if (signal.aborted || this.closed || !this.options.allowed() || !htmlPreviewNetworkUrl(value) || hops > 5)
      throw new Error('Resource denied');
    if (!this.countRequest()) {
      this.options.exceeded();
      throw new Error('Request limit');
    }
    const url = new URL(value),
      host = url.hostname.replace(/^\[|\]$/g, '');
    const address = await Promise.race([
      this.address(host),
      new Promise<never>((_resolve, reject) => {
        if (signal.aborted) reject(new Error('Deadline'));
        else signal.addEventListener('abort', () => reject(new Error('Deadline')), { once: true });
      }),
    ]);
    if (signal.aborted || this.closed || !this.options.allowed()) throw new Error('Resource denied');
    // An explicit empty proxyEnv prevents Node's environment-proxy opt-in too.
    const agent =
      url.protocol === 'https:'
        ? new https.Agent({ keepAlive: false, maxSockets: 1, maxCachedSessions: 0, proxyEnv: {} })
        : new http.Agent({ keepAlive: false, maxSockets: 1, proxyEnv: {} });
    return new Promise<Response>((resolve, reject) => {
      const send = this.options.send || (url.protocol === 'https:' ? https.request : http.request);
      const options: https.RequestOptions = {
        host: address,
        port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search,
        method,
        headers: { ...headers, host: url.host },
        agent,
        signal,
        rejectUnauthorized: true,
        servername: net.isIP(host) ? undefined : host,
        checkServerIdentity: (_name, certificate) => checkServerIdentity(host, certificate),
      };
      // No cert/key/pfx/auth/session options are ever copied from the page or platform store.
      let redirecting = false;
      const outgoing = send(options, (response) => {
        const redirect = response.headers.location;
        if (redirect && [301, 302, 303, 307, 308].includes(response.statusCode || 0)) {
          redirecting = true;
          response.destroy();
          agent.destroy();
          const nextMethod =
            response.statusCode === 303 || ([301, 302].includes(response.statusCode!) && method === 'POST')
              ? 'GET'
              : method;
          const nextBody = nextMethod === 'GET' ? Buffer.alloc(0) : body;
          void this.resourceHop(fetching, new URL(redirect, value).href, nextMethod, nextBody, hops + 1).then(resolve, reject);
          return;
        }
        const safe = new Headers();
        for (const [key, value] of Object.entries(response.headers)) {
          if (value === undefined || DROPPED_RESPONSE_HEADERS.has(key)) continue;
          for (const part of Array.isArray(value) ? value : [value]) safe.append(key, String(part));
        }
        let bytes = 0;
        const limited = new Transform({
          transform(chunk, _encoding, done) {
            bytes += chunk.length;
            if (bytes > 20 * 1024 * 1024) done(new Error('Resource size limit'));
            else done(null, chunk);
          },
        });
        response.on('error', () => limited.destroy(new Error('Resource unavailable')));
        limited.once('close', () => {
          outgoing.destroy();
          agent.destroy();
          finish();
        });
        limited.once('error', () => outgoing.destroy());
        const encoding = String(response.headers['content-encoding'] || 'identity')
          .trim()
          .toLowerCase();
        const decoder = DECODERS.get(encoding)?.();
        if (encoding !== 'identity' && !decoder) {
          response.destroy();
          agent.destroy();
          finish();
          reject(new Error('Unsupported encoding'));
          return;
        }
        if (decoder) {
          decoder.once('error', () => limited.destroy(new Error('Resource unavailable')));
          limited.once('close', () => decoder.destroy());
          response.pipe(decoder).pipe(limited);
        } else response.pipe(limited);
        const status = response.statusCode || 502;
        if ([204, 205, 304].includes(status)) {
          response.resume();
          finish();
          resolve(new Response(null, { status, headers: safe }));
        } else resolve(new Response(Readable.toWeb(limited) as ReadableStream<Uint8Array>, { status, headers: safe }));
      });
      outgoing.on('socket', (socket) => this.track(socket));
      outgoing.once('error', () => {
        if (redirecting) return;
        agent.destroy();
        finish();
        reject(new Error('Resource unavailable'));
      });
      outgoing.on('finish', () => this.countBytes(body.length));
      outgoing.end(body);
    });
  }
  private authenticated(req: http.IncomingMessage): boolean {
    return req.headers['proxy-authorization'] === 'Basic ' + Buffer.from('preview:' + this.token).toString('base64');
  }
  /** Count one more request. False past the budget of the current minute. */
  private countRequest(): boolean {
    const now = Date.now();
    if (now - this.windowAt >= 60_000) {
      this.windowAt = now;
      this.requests = 0;
      this.bytes = 0;
    }
    return ++this.requests <= 256;
  }
  private admit(req: http.IncomingMessage): boolean {
    if (this.closed || !this.options.allowed() || !this.authenticated(req)) return false;
    if (!this.countRequest() || this.active.size + this.pending >= 16) {
      this.options.exceeded();
      return false;
    }
    return true;
  }
  private async address(host: string): Promise<string> {
    if (!this.options.allowed() || !htmlPreviewNetworkUrl('https://' + (host.includes(':') ? '[' + host + ']' : host)))
      throw new Error('denied');
    const addresses = net.isIP(host)
      ? [{ address: host }]
      : await (this.options.resolve || lookup)(host, { all: true, verbatim: true });
    if (
      !addresses.length ||
      addresses.some((item) => !htmlPreviewPublicAddress(item.address)) ||
      !this.options.allowed()
    )
      throw new Error('denied');
    return addresses[0].address;
  }
  private track(socket: net.Socket): void {
    this.active.add(socket);
    socket.on('close', () => this.active.delete(socket));
    socket.on('error', () => {});
    socket.on('data', (data) => this.countBytes(data.length));
  }
  private countBytes(count: number): void {
    this.bytes += count;
    if (this.bytes > 64 * 1024 * 1024) {
      this.options.exceeded();
      this.abort();
    }
  }
  private async tunnel(req: http.IncomingMessage, client: net.Socket, head: Buffer): Promise<void> {
    if (this.options.allowed() && !this.authenticated(req)) {
      client.end(
        'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="HTML Preview"\r\nContent-Length: 0\r\n\r\n',
      );
      return;
    }
    if (!this.admit(req)) {
      client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    this.pending++;
    try {
      const target = new URL('https://' + req.url);
      const port = target.port ? Number(target.port) : 443;
      const address = await this.address(target.hostname.replace(/^\[|\]$/g, ''));
      if (this.closed || !this.options.allowed()) throw new Error('denied');
      const remote = (this.options.dial || net.connect)({ host: address, port });
      this.track(remote);
      remote.setTimeout(15_000, () => remote.destroy());
      client.on('data', (data) => this.countBytes(data.length));
      remote.once('connect', () => {
        if (!this.options.allowed()) {
          remote.destroy();
          client.destroy();
          return;
        }
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) remote.write(head);
        remote.pipe(client);
        client.pipe(remote);
      });
      remote.once('error', () => client.destroy());
      client.once('close', () => remote.destroy());
    } catch {
      // telemetry-exempt: denied proxy requests never expose URL or content to logs.
      client.destroy();
    } finally {
      this.pending--;
    }
  }
  private async request(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const local = this.options.local;
    if (local && req.url?.startsWith(local.base)) {
      await this.localRequest(local, req, res);
      return;
    }
    if (this.options.allowed() && !this.authenticated(req)) {
      res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="HTML Preview"' });
      res.end();
      return;
    }
    if (!this.admit(req) || !req.url || !htmlPreviewNetworkUrl(req.url)) {
      res.writeHead(403);
      res.end();
      return;
    }
    this.pending++;
    try {
      const url = new URL(req.url);
      if (url.protocol !== 'http:') throw new Error('denied');
      const address = await this.address(url.hostname);
      if (this.closed || !this.options.allowed()) throw new Error('denied');
      const headers = { ...req.headers };
      for (const key of ['proxy-authorization', 'proxy-connection', 'cookie', 'authorization', 'referer'])
        delete headers[key];
      const directAgent = new http.Agent({ keepAlive: false, maxSockets: 1, proxyEnv: {} });
      const upstream = http.request(
        {
          host: address,
          agent: directAgent,
          port: Number(url.port) || 80,
          path: url.pathname + url.search,
          method: req.method,
          headers: { ...headers, host: url.host },
        },
        (reply) => {
          if (!this.options.allowed()) {
            reply.destroy();
            res.destroy();
            return;
          }
          const safe = { ...reply.headers };
          delete safe['set-cookie'];
          res.writeHead(reply.statusCode || 502, safe);
          reply.pipe(res);
        },
      );
      upstream.setTimeout(15_000, () => upstream.destroy());
      req.on('data', (data) => this.countBytes(data.length));
      upstream.on('socket', (socket) => this.track(socket));
      upstream.on('error', () => {
        directAgent.destroy();
        res.destroy();
      });
      res.once('close', () => {
        upstream.destroy();
        directAgent.destroy();
      });
      req.pipe(upstream);
    } catch {
      // telemetry-exempt: refusal is enforced locally without retaining request details.
      res.writeHead(403);
      res.end();
    } finally {
      this.pending--;
    }
  }

  /** HTTP companions use Chromium's native CORS loader. The synthetic origin has no DNS
   * endpoint and is served only through the guest's authenticated, private proxy. */
  private async localRequest(local: NonNullable<ProxyOptions['local']>, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (this.closed || !local.live() || req.headers.host !== new URL(local.base).host ||
      req.headers.cookie !== undefined || req.headers.authorization !== undefined ||
      req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) !== 0) {
      res.writeHead(403).end();
      return;
    }
    if (!this.authenticated(req)) {
      res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="HTML Preview"', Connection: 'close' }).end();
      return;
    }
    try {
      const response = await local.respond(req.url!, req.method ?? '', req.headers.range ?? null);
      if (res.destroyed || this.closed || !local.live()) {
        await response.body?.cancel();
        res.destroy();
        return;
      }
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) {
        await pipeline(Readable.fromWeb(response.body as import('stream/web').ReadableStream<Uint8Array>), res, {
          signal: AbortSignal.timeout(15_000),
        });
      } else res.end();
    } catch {
      // telemetry-exempt: transport shutdown and private resource errors are bounded responses.
      if (!res.headersSent && !res.destroyed) res.writeHead(403).end();
      else res.destroy();
    }
  }
}
