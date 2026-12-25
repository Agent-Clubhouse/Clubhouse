import { net } from 'electron';

/** Statuses a Response refuses a body for. */
const NO_BODY = new Set([204, 205, 304]);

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
      let open = true;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          fail = (err) => { open = false; controller.error(err); };
          response.on('data', (chunk: Buffer) => { if (open) controller.enqueue(new Uint8Array(chunk)); });
          response.on('end', () => {
            signal?.removeEventListener('abort', onAbort);
            if (open) controller.close();
            open = false;
          });
          response.on('error', fail);
          response.on('aborted', () => fail(new Error('The image could not be loaded')));
        },
        cancel() { open = false; request.abort(); },
      });
      const status = response.statusCode >= 200 && response.statusCode <= 599 ? response.statusCode : 502;
      resolve(new Response(NO_BODY.has(status) ? null : body, { status, headers }));
    });
    request.on('error', (err) => { signal?.removeEventListener('abort', onAbort); fail(err); });
    request.end();
  });
}
