import { EventEmitter } from 'events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const net = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('electron', () => ({ net }));

import { fetchRemoteImage } from './chat-media';
import { electronImageFetch } from './electron-image-fetch';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const URL_ = 'https://example.com/a.png';

class FakeRequest extends EventEmitter {
  setHeader = vi.fn();
  abort = vi.fn();
  end = vi.fn();
}
class FakeResponse extends EventEmitter {
  constructor(readonly statusCode: number, readonly headers: Record<string, string | string[]> = {}) { super(); }
}

let requests: FakeRequest[];
beforeEach(() => {
  requests = [];
  net.request.mockImplementation(() => { const request = new FakeRequest(); requests.push(request); return request; });
});

/** Answers the newest request with a whole response. */
function answer(response: FakeResponse, ...chunks: Buffer[]): void {
  requests.at(-1)!.emit('response', response);
  for (const chunk of chunks) response.emit('data', chunk);
  response.emit('end');
}

describe('electronImageFetch', () => {
  it('asks without cookies or credentials, and leaves redirects to the caller', () => {
    void electronImageFetch(URL_, {});
    expect(net.request).toHaveBeenCalledWith({ url: URL_, method: 'GET', redirect: 'manual', credentials: 'omit', useSessionCookies: false });
    expect(requests[0].setHeader).toHaveBeenCalledWith('Accept', 'image/*');
    expect(requests[0].end).toHaveBeenCalledOnce();
  });

  it('gives back the status, the size and the bytes', async () => {
    const fetched = electronImageFetch(URL_, {});
    answer(new FakeResponse(200, { 'content-length': '12' }), PNG.subarray(0, 5), PNG.subarray(5));
    const res = await fetched;
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe('12');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(PNG);
  });

  it.each([
    { name: 'a file name outside Latin-1', headers: { 'content-disposition': 'inline; filename="画像.png"' } },
    { name: 'bytes that did not decode', headers: { 'x-title': 'caf\ufffd' } },
    { name: 'a size that is not a number', headers: { 'content-length': '画' } },
    { name: 'the same header twice', headers: { 'set-cookie': ['a=1', 'b=2'] } },
  ])('loads an image whose response has $name', async ({ headers }) => {
    const fetched = electronImageFetch(URL_, {});
    answer(new FakeResponse(200, headers), PNG);
    expect(Buffer.from(await (await fetched).arrayBuffer())).toEqual(PNG);
  });

  it('hands a redirect back unfollowed', async () => {
    const fetched = electronImageFetch(URL_, {});
    requests[0].emit('redirect', 302, 'GET', 'https://example.com/b.png', {});
    const res = await fetched;
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://example.com/b.png');
    expect(requests[0].abort).toHaveBeenCalledOnce();
  });

  it.each([{ status: 204, seen: 204 }, { status: 205, seen: 205 }, { status: 304, seen: 304 }, { status: 999, seen: 502 }])('turns a $status answer into $seen', async ({ status, seen }) => {
    const fetched = electronImageFetch(URL_, {});
    answer(new FakeResponse(status));
    expect((await fetched).status).toBe(seen);
  });

  it('fails when the request does', async () => {
    const fetched = electronImageFetch(URL_, {});
    requests[0].emit('error', new Error('net::ERR_NAME_NOT_RESOLVED'));
    await expect(fetched).rejects.toThrow('net::ERR_NAME_NOT_RESOLVED');
  });

  it.each([
    { event: 'aborted', error: undefined, message: 'The image could not be loaded' },
    { event: 'error', error: new Error('net::ERR_CONNECTION_RESET'), message: 'net::ERR_CONNECTION_RESET' },
  ])('fails the read when the response ends early with "$event"', async ({ event, error, message }) => {
    const fetched = electronImageFetch(URL_, {});
    const response = new FakeResponse(200);
    requests[0].emit('response', response);
    response.emit('data', PNG);
    response.emit(event, error);
    await expect((await fetched).arrayBuffer()).rejects.toThrow(message);
  });

  it('stops the request when the time is up, before it starts or after', async () => {
    const late = new AbortController();
    const fetched = electronImageFetch(URL_, { signal: late.signal });
    late.abort();
    await expect(fetched).rejects.toThrow('The image took too long to load');
    expect(requests[0].abort).toHaveBeenCalledOnce();

    await expect(electronImageFetch(URL_, { signal: AbortSignal.abort() })).rejects.toThrow('The image took too long to load');
    expect(requests[1].abort).toHaveBeenCalledOnce();
    expect(requests[1].end).not.toHaveBeenCalled();
  });

  it('fails the read when the time runs out partway through the image', async () => {
    const timer = new AbortController();
    const fetched = electronImageFetch(URL_, { signal: timer.signal });
    const response = new FakeResponse(200);
    // Electron destroys the response without an error, so all it says is "close".
    requests[0].abort.mockImplementation(() => { response.emit('close'); });
    requests[0].emit('response', response);
    response.emit('data', PNG);
    const read = (await fetched).arrayBuffer();
    timer.abort();
    await expect(read).rejects.toThrow('The image took too long to load');
    expect(requests[0].abort).toHaveBeenCalledOnce();
  });

  it('ignores what still arrives after the read was cancelled', async () => {
    const fetched = electronImageFetch(URL_, {});
    const response = new FakeResponse(200);
    requests[0].emit('response', response);
    await (await fetched).body!.cancel();
    expect(requests[0].abort).toHaveBeenCalledOnce();
    expect(() => { response.emit('data', PNG); response.emit('end'); response.emit('error', new Error('late')); }).not.toThrow();
  });

  it('leaves a finished request alone when its time runs out afterwards', async () => {
    const timer = new AbortController();
    const fetched = electronImageFetch(URL_, { signal: timer.signal });
    answer(new FakeResponse(200), PNG);
    await (await fetched).arrayBuffer();
    timer.abort();
    expect(requests[0].abort).not.toHaveBeenCalled();
  });
});

describe('fetchRemoteImage over Electron', () => {
  const publicDns = async () => ['93.184.216.34'];

  it('follows a checked redirect to the image', async () => {
    const loading = fetchRemoteImage(URL_, electronImageFetch, publicDns);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    requests[0].emit('redirect', 301, 'GET', 'https://cdn.example.com/a.png', {});
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(net.request).toHaveBeenLastCalledWith(expect.objectContaining({ url: 'https://cdn.example.com/a.png' }));
    answer(new FakeResponse(200), PNG);
    expect(await loading).toEqual({ mimeType: 'image/png', data: new Uint8Array(PNG) });
  });

  it('refuses a redirect to a private address without asking for it', async () => {
    const loading = fetchRemoteImage(URL_, electronImageFetch, publicDns);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    requests[0].emit('redirect', 302, 'GET', 'http://127.0.0.1/a.png', {});
    await expect(loading).rejects.toThrow('Images from this address are not loaded');
    expect(requests).toHaveLength(1);
  });

  it.each([
    { name: 'says it is too large', status: 200, headers: { 'content-length': String(64 * 1024 * 1024) }, message: 'too large' },
    { name: 'is not there', status: 404, headers: {}, message: 'could not be loaded' },
  ])('refuses an image that $name before reading it, and ends the request', async ({ status, headers, message }) => {
    const loading = fetchRemoteImage(URL_, electronImageFetch, publicDns);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    requests[0].emit('response', new FakeResponse(status, headers));
    await expect(loading).rejects.toThrow(message);
    expect(requests[0].abort).toHaveBeenCalledOnce();
  });
});
