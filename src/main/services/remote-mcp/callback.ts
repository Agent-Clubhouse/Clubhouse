/**
 * Where the browser returns after a sign-in: one listener on 127.0.0.1, on a
 * port of its own, for one sign-in. Only a request with this sign-in's `state`
 * counts, only once, and the listener closes then or after five minutes.
 */
import { createLoopbackHttpServer } from '../loopback-http-server';
import { nonceMatches } from '../../util/nonce-match';
import { appLog } from '../log-service';
import { RemoteMcpError } from './errors';

export const CALLBACK_TIMEOUT_MS = 5 * 60 * 1000;

const page = (title: string, text: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><style>body{font:16px system-ui;margin:15vh auto;max-width:26rem;padding:0 1rem;color-scheme:light dark}</style></head><body><h1>${title}</h1><p>${text}</p></body></html>`;

// Fixed text only: nothing from the request is ever put in the page.
const DONE_PAGE = page('You can close this tab', 'Go back to Clubhouse to finish.');
const FAILED_PAGE = page('Sign-in didn’t finish', 'Go back to Clubhouse and try again.');
const HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  Connection: 'close',
};

export interface CallbackListener {
  redirectUri: string;
  /** The code the service sent back. */
  code: Promise<string>;
  /** Ends the wait; `code` rejects. */
  close(): void;
}

export async function listenForCallback(expected: { state: string; issuer: string; issParameter: boolean }, timeoutMs = CALLBACK_TIMEOUT_MS): Promise<CallbackListener> {
  let settled = false;
  let resolveCode!: (code: string) => void;
  let rejectCode!: (err: Error) => void;
  const code = new Promise<string>((resolve, reject) => { resolveCode = resolve; rejectCode = reject; });
  // The wait may end before anyone looks at it.
  code.catch((): undefined => undefined);

  const settle = (finish: () => void) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    finish();
    server.stop();
  };

  const server = createLoopbackHttpServer({
    name: 'Sign-in callback',
    addressError: 'Failed to get the sign-in callback address',
    handleRequest: (req, res) => {
      const reply = (status: number, body: string) => { res.writeHead(status, HEADERS); res.end(body); };
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method !== 'GET' || url.pathname !== '/callback' || req.headers.host !== `127.0.0.1:${server.getPort()}`) { reply(404, FAILED_PAGE); return; }
      // Someone else's request doesn't end the wait: the real one may still come.
      if (settled || !nonceMatches(url.searchParams.get('state') ?? undefined, expected.state)) { reply(400, FAILED_PAGE); return; }
      const iss = url.searchParams.get('iss');
      const received = url.searchParams.get('code');
      // RFC 9207: checked before anything else in the answer is used.
      const issuerMatches = iss === null ? !expected.issParameter : iss === expected.issuer;
      if (!issuerMatches || url.searchParams.has('error') || !received) {
        reply(400, FAILED_PAGE);
        settle(() => rejectCode(new RemoteMcpError('sign_in_failed')));
        return;
      }
      reply(200, DONE_PAGE);
      settle(() => resolveCode(received));
    },
    onError: () => { appLog('core:mcp', 'warn', 'The sign-in callback could not answer a request'); },
    onServerError: () => { settle(() => rejectCode(new RemoteMcpError('sign_in_failed'))); },
    onAddressError: () => { appLog('core:mcp', 'warn', 'The sign-in callback has no address'); },
  });
  const timer = setTimeout(() => settle(() => rejectCode(new RemoteMcpError('timeout', 'Sign-in wasn’t finished in time. Try again.'))), timeoutMs);
  timer.unref?.();
  try {
    const port = await server.start();
    return { redirectUri: `http://127.0.0.1:${port}/callback`, code, close: () => settle(() => rejectCode(new RemoteMcpError('cancelled'))) };
  } catch {
    // telemetry-exempt: shown to the person as a failed sign-in
    clearTimeout(timer);
    throw new RemoteMcpError('sign_in_failed');
  }
}
