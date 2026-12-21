import { EventEmitter, once } from 'events';
import * as http from 'http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLoopbackHttpServer, handleLoopbackRequest, readLoopbackBody } from './loopback-http-server';

function requestFixture() {
  return Object.assign(new EventEmitter(), { destroyed: false, destroy: vi.fn() });
}

function responseFixture() {
  return {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead: vi.fn(),
    end: vi.fn(),
    destroy: vi.fn(),
  };
}

const asRequest = (req: ReturnType<typeof requestFixture>) => req as unknown as http.IncomingMessage;
const asResponse = (res: ReturnType<typeof responseFixture>) => res as unknown as http.ServerResponse;

function options() {
  return {
    name: 'Test server',
    addressError: 'Failed to get test server address',
    handleRequest: vi.fn((_req: http.IncomingMessage, res: http.ServerResponse) => { res.end('ok'); }),
    onError: vi.fn(),
    onServerError: vi.fn(),
    onAddressError: vi.fn(),
    onListening: vi.fn(),
  };
}

const servers: ReturnType<typeof createLoopbackHttpServer>[] = [];
function makeServer(overrides: Partial<Parameters<typeof createLoopbackHttpServer>[0]> = {}) {
  const server = createLoopbackHttpServer({ ...options(), ...overrides });
  servers.push(server);
  return server;
}

afterEach(() => {
  for (const server of servers.splice(0)) server.stop();
  vi.restoreAllMocks();
});

describe('loopback lifecycle', () => {
  it('binds separate ephemeral IPv4 listeners and shares concurrent/idempotent starts', async () => {
    const localAddresses: Array<string | undefined> = [];
    const config = options();
    const server = makeServer({ ...config, handleRequest: (req, res) => {
      localAddresses.push(req.socket.localAddress);
      res.end('ok');
    } });
    expect(server.getPort()).toBe(0);
    expect(server.isStarted()).toBe(false);
    await expect(server.waitReady()).rejects.toThrow('Test server not started');
    const ready = server.start();
    expect(server.start()).toBe(ready);
    expect(server.waitReady()).toBe(ready);
    const port = await ready;
    expect(port).toBeGreaterThan(0);
    expect(server.getPort()).toBe(port);
    await expect(server.start()).resolves.toBe(port);
    await expect(server.waitReady()).resolves.toBe(port);
    expect(config.onListening).toHaveBeenCalledExactlyOnceWith(port);
    const other = makeServer();
    expect(await other.start()).not.toBe(port);
    await new Promise<void>((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port }, (res) => {
        res.resume();
        res.on('end', resolve);
        res.on('error', reject);
      });
      req.on('error', reject);
    });
    expect(localAddresses).toEqual(['127.0.0.1']);
    server.stop();
    server.stop();
    expect(server.getPort()).toBe(0);
    expect(server.isStarted()).toBe(false);
    await expect(server.waitReady()).rejects.toThrow('not started');
    expect(await server.start()).toBeGreaterThan(0);
  });

  it('stop closes active connections, including responses deliberately kept open', async () => {
    const server = makeServer({ closeConnectionsOnStop: true, handleRequest: (_req, res) => { res.writeHead(200); res.write('stream'); } });
    const port = await server.start();
    const req = http.get({ host: '127.0.0.1', port });
    const [res] = await once(req, 'response') as [http.IncomingMessage];
    res.resume();
    // A forced server stop aborts an open response; consume its expected stream error.
    res.on('error', () => undefined);
    const closed = new Promise<void>((resolve) => res.once('close', resolve));
    server.stop();
    await closed;
    expect(server.getPort()).toBe(0);
  });

  it('rejects replaced pending starts and ignores their late callbacks', async () => {
    function pending(port: number) {
      let listened!: () => void;
      const fake = Object.assign(new EventEmitter(), {
        listen: vi.fn((_port: number, _host: string, cb: () => void) => { listened = cb; }),
        address: () => ({ port }), close: vi.fn(),
      });
      return { fake, listened: () => listened() };
    }
    const first = pending(40001);
    const second = pending(40002);
    const createServer = vi.fn((listener: http.RequestListener) => http.createServer(listener))
      .mockReturnValueOnce(first.fake as unknown as http.Server)
      .mockReturnValueOnce(second.fake as unknown as http.Server);
    const config = options();
    const server = makeServer({ ...config, replacePendingStart: true, createServer });
    const oldReady = server.start();
    const newReady = server.start();
    await expect(oldReady).rejects.toThrow('Test server start replaced by a newer start');
    first.fake.emit('error', new Error('late failure'));
    first.listened();
    expect(first.fake.close).toHaveBeenCalledOnce();
    expect(server.getPort()).toBe(0);
    expect(server.waitReady()).toBe(newReady);
    second.listened();
    await expect(newReady).resolves.toBe(40002);
    expect(config.onServerError).toHaveBeenCalledOnce();
    expect(config.onListening).toHaveBeenCalledExactlyOnceWith(40002);
  });

  it('reports a failed listen, rejects its waiters, and can retry', async () => {
    const error = new Error('synthetic listen failure');
    const fake = Object.assign(new EventEmitter(), {
      listen: () => { setImmediate(() => fake.emit('error', error)); }, close: vi.fn(),
    });
    const createServer = vi.fn((listener: http.RequestListener) => http.createServer(listener))
      .mockReturnValueOnce(fake as unknown as http.Server);
    const config = options();
    const server = makeServer({ ...config, createServer });
    const ready = server.start();
    const waiter = server.waitReady();
    await expect(ready).rejects.toBe(error);
    await expect(waiter).rejects.toBe(error);
    expect(config.onServerError).toHaveBeenCalledExactlyOnceWith(error);
    expect(await server.start()).toBeGreaterThan(0);
    expect(fake.close).toHaveBeenCalledOnce();
  });

  it('settles a stopped pending start and refuses a late published port', async () => {
    let listened!: () => void;
    const fake = Object.assign(new EventEmitter(), {
      listen: (_port: number, _host: string, cb: () => void) => { listened = cb; },
      address: () => ({ port: 40003 }), close: vi.fn(),
    });
    const createServer = vi.fn((listener: http.RequestListener) => http.createServer(listener))
      .mockReturnValueOnce(fake as unknown as http.Server);
    const server = makeServer({ createServer });
    const ready = server.start();
    server.stop();
    await expect(ready).rejects.toThrow('Test server stopped');
    listened();
    expect(server.getPort()).toBe(0);
    await expect(server.waitReady()).rejects.toThrow('not started');
  });
});

describe('request error boundary (#4500 case 1)', () => {
  it.each(['throw', 'reject'])('reports handler %s and sends the default fallback', async (failure) => {
    const error = new Error('handler failed');
    const req = asRequest(requestFixture());
    const res = responseFixture();
    const onError = vi.fn();
    await handleLoopbackRequest(req, asResponse(res), {
      handleRequest: () => {
        if (failure === 'throw') throw error;
        return Promise.reject(error);
      }, onError,
    });
    expect(onError).toHaveBeenCalledExactlyOnceWith(error, req);
    expect(res.writeHead).toHaveBeenCalledExactlyOnceWith(500, { 'Content-Type': 'text/plain' });
    expect(res.end).toHaveBeenCalledExactlyOnceWith('Internal error');
  });

  it('wraps the registered HTTP listener so rejected requests receive a response', async () => {
    const error = new Error('async handler failure');
    const onError = vi.fn();
    const server = makeServer({ handleRequest: () => Promise.reject(error), onError });
    const port = await server.start();
    const response = await new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      });
      req.on('error', reject);
    });
    expect(response).toEqual({ status: 500, body: 'Internal error' });
    expect(onError).toHaveBeenCalledExactlyOnceWith(error, expect.any(http.IncomingMessage));
  });

  it('supports a custom JSON-RPC fallback response', async () => {
    const res = responseFixture();
    const body = JSON.stringify({ jsonrpc: '2.0', id: 7, error: { code: -32603, message: 'Internal error' } });
    await handleLoopbackRequest(asRequest(requestFixture()), asResponse(res), {
      handleRequest: () => Promise.reject(new Error('failure')), onError: vi.fn(),
      errorResponse: (response) => { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(body); },
    });
    expect(res.writeHead).toHaveBeenCalledExactlyOnceWith(200, { 'Content-Type': 'application/json' });
    expect(res.end).toHaveBeenCalledExactlyOnceWith(body);
  });

  it.each(['headersSent', 'writableEnded', 'destroyed'] as const)('avoids double writes with %s', async (state) => {
    const res = responseFixture();
    res[state] = true;
    const onError = vi.fn();
    const errorResponse = vi.fn();
    await handleLoopbackRequest(asRequest(requestFixture()), asResponse(res), {
      handleRequest: () => { throw new Error('failure'); }, onError, errorResponse,
    });
    expect(onError).toHaveBeenCalledOnce();
    expect(errorResponse).not.toHaveBeenCalled();
    expect(res.writeHead).not.toHaveBeenCalled();
    expect(res.end).toHaveBeenCalledTimes(state === 'headersSent' ? 1 : 0);
  });

  it('still answers if the error reporter throws, and destroys an unusable response', async () => {
    const res = responseFixture();
    res.end.mockImplementation(() => { throw new Error('closed socket'); });
    await handleLoopbackRequest(asRequest(requestFixture()), asResponse(res), {
      handleRequest: () => { throw new Error('failure'); },
      onError: () => { throw new Error('reporter failed'); },
    });
    expect(res.writeHead).toHaveBeenCalledOnce();
    expect(res.destroy).toHaveBeenCalledOnce();
  });
});

describe('capped request body (#4500 case 2)', () => {
  function expectCleaned(req: ReturnType<typeof requestFixture>) {
    for (const event of ['data', 'end', 'close', 'aborted']) expect(req.listenerCount(event)).toBe(0);
    // Only a module-level no-op remains for a late destroy error, with no body closure.
    expect(req.listenerCount('error')).toBe(1);
  }

  it('decodes split UTF-8 at the exact byte cap and preserves unrelated listeners', async () => {
    const req = requestFixture();
    const unrelated = vi.fn();
    req.on('end', unrelated);
    const body = Buffer.from('a😀é');
    const ready = readLoopbackBody(asRequest(req), asResponse(responseFixture()), body.length);
    req.emit('data', body.subarray(0, 3));
    req.emit('data', body.subarray(3));
    req.emit('end');
    await expect(ready).resolves.toBe('a😀é');
    expect(unrelated).toHaveBeenCalledOnce();
    req.removeListener('end', unrelated);
    expectCleaned(req);
  });

  it('reads an empty body', async () => {
    const req = requestFixture();
    const ready = readLoopbackBody(asRequest(req), asResponse(responseFixture()), 0);
    req.emit('end');
    await expect(ready).resolves.toBe('');
    expectCleaned(req);
  });

  it.each(['close', 'error', 'aborted'])('settles once on mid-body %s and releases body listeners', async (event) => {
    const req = requestFixture();
    const res = responseFixture();
    const settled = vi.fn();
    const ready = readLoopbackBody(asRequest(req), asResponse(res), 100).then(settled);
    req.emit('data', Buffer.from('partial'));
    req.emit(event, new Error('disconnected'));
    req.emit('end');
    req.emit('close');
    req.emit('error', new Error('late destroy error'));
    req.emit('data', Buffer.from('ignored'));
    await ready;
    expect(settled).toHaveBeenCalledExactlyOnceWith(null);
    expect(res.writeHead).not.toHaveBeenCalled();
    expectCleaned(req);
  });

  it('settles an already destroyed request', async () => {
    const req = requestFixture();
    req.destroyed = true;
    await expect(readLoopbackBody(asRequest(req), asResponse(responseFixture()), 100)).resolves.toBeNull();
    expectCleaned(req);
  });

  it.each([false, true])('returns null and destroys oversized requests even if response write throws (%s)', async (writeFails) => {
    const req = requestFixture();
    const res = responseFixture();
    if (writeFails) res.writeHead.mockImplementation(() => { throw new Error('disconnected'); });
    const ready = readLoopbackBody(asRequest(req), asResponse(res), 2);
    req.emit('data', Buffer.from('é'));
    req.emit('data', Buffer.from('x'));
    req.emit('data', Buffer.from('ignored'));
    req.emit('error', new Error('late destroy error'));
    await expect(ready).resolves.toBeNull();
    expect(res.writeHead).toHaveBeenCalledExactlyOnceWith(413);
    expect(res.end).toHaveBeenCalledTimes(writeFails ? 0 : 1);
    expect(req.destroy).toHaveBeenCalledOnce();
    expectCleaned(req);
  });
});
