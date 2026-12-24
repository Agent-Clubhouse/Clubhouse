import { net } from 'electron';

/**
 * A fetch for click-to-load images over Electron's net (system proxy, no
 * cookies), with redirects handed back as 3xx responses so fetchRemoteImage
 * checks every hop before following it.
 */
export function electronImageFetch(url: string, init: RequestInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    const request = net.request({ url, method: 'GET', redirect: 'manual', credentials: 'omit', useSessionCookies: false });
    request.setHeader('Accept', 'image/*');
    const signal = init.signal;
    // Fails the promise, or the body once there is one: Electron ends an aborted response without an event that says so.
    let fail: (err: Error) => void = reject;
    const onAbort = () => { request.abort(); fail(new Error('The image took too long to load')); };
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    request.on('redirect', (statusCode, _method, redirectUrl) => {
      request.abort();
      signal?.removeEventListener('abort', onAbort);
      resolve(new Response(null, { status: statusCode, headers: { location: redirectUrl } }));
    });
    request.on('response', (response) => {
      // Only the size is read. The rest stays behind: a value that isn't Latin-1, such as a file name, makes Headers throw here.
      const size = Number(response.headers['content-length']);
      const headers = Number.isFinite(size) ? { 'content-length': String(size) } : undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          fail = (err) => controller.error(err);
          response.on('data', (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)));
          response.on('end', () => { signal?.removeEventListener('abort', onAbort); controller.close(); });
          response.on('error', fail);
          response.on('aborted', () => fail(new Error('The image could not be loaded')));
        },
        cancel() { request.abort(); },
      });
      const status = response.statusCode >= 200 && response.statusCode <= 599 ? response.statusCode : 502;
      resolve(new Response(status === 204 || status === 304 ? null : body, { status, headers }));
    });
    request.on('error', (err) => { signal?.removeEventListener('abort', onAbort); fail(err); });
    request.end();
  });
}
