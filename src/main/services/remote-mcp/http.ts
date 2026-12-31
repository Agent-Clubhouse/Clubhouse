/**
 * Every request to a remote MCP server or its sign-in service goes through here.
 *
 * - https only, to public addresses only. The name is looked up once, every
 *   address it has must be public, and the connection goes to the address that
 *   was checked, so a second lookup can't point it somewhere else.
 * - A redirect is an error. It is never followed, with or without a sign-in.
 * - No Origin header: Node's client sends none, and one passed in is refused.
 * - The answer is capped and the whole exchange has one deadline.
 */
import * as dns from 'dns';
import * as http from 'http';
import * as https from 'https';
import { isIP } from 'net';
import { StringDecoder } from 'string_decoder';
import { isPublicAddress } from './addresses';
import { RemoteMcpError } from './errors';

export interface RemoteRequest {
  url: string;
  method: 'GET' | 'POST' | 'HEAD' | 'DELETE';
  headers?: Record<string, string>;
  body?: string;
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Reads an event stream, which the service may leave open. Gets each new piece of text once; true when it has what it needs. `body` is then empty. */
  complete?: (piece: string) => boolean;
}

export interface RemoteResponse {
  status: number;
  headers: Record<string, string | undefined>;
  body: string;
}

export type RemoteHttp = (request: RemoteRequest) => Promise<RemoteResponse>;
export interface ResolvedAddress { address: string; family: number }

export interface RemoteHttpOptions {
  resolve?: (hostname: string) => Promise<ResolvedAddress[]>;
  /** Tests only: plain http to 127.0.0.1. The app never sets it. */
  allowLoopbackHttp?: boolean;
}

export const POLL_MAX_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;

const lookupAll = (hostname: string): Promise<ResolvedAddress[]> => dns.promises.lookup(hostname, { all: true, verbatim: true });

/** Rejects as soon as `signal` fires, for work that can't be cancelled itself. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new RemoteMcpError('timeout'));
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export function createRemoteHttp({ resolve = lookupAll, allowLoopbackHttp = false }: RemoteHttpOptions = {}): RemoteHttp {
  async function checkedAddress(url: URL, signal: AbortSignal): Promise<ResolvedAddress> {
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    if (allowLoopbackHttp && url.protocol === 'http:' && hostname === '127.0.0.1') return { address: hostname, family: 4 };
    if (url.protocol !== 'https:') throw new RemoteMcpError('not_https');
    const literal = isIP(hostname);
    let addresses: ResolvedAddress[];
    if (literal) addresses = [{ address: hostname, family: literal }];
    else {
      try { addresses = await untilAborted(resolve(hostname), signal); } catch (err) {
        throw err instanceof RemoteMcpError ? err : new RemoteMcpError('network');
      }
    }
    if (!addresses.length) throw new RemoteMcpError('network');
    // One private answer among public ones is how a name is turned against its caller: refuse them all.
    if (!addresses.every(({ address }) => isPublicAddress(address))) throw new RemoteMcpError('blocked_address');
    return addresses[0];
  }

  return async (request) => {
    let url: URL;
    try { url = new URL(request.url); } catch { throw new RemoteMcpError('protocol'); }
    if (url.username || url.password) throw new RemoteMcpError('protocol');
    if (Object.keys(request.headers ?? {}).some((name) => name.toLowerCase() === 'origin')) throw new RemoteMcpError('protocol');
    const deadline = AbortSignal.timeout(request.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const signal = request.signal ? AbortSignal.any([request.signal, deadline]) : deadline;
    const failure = (fallback: RemoteMcpError) => request.signal?.aborted ? new RemoteMcpError('cancelled') : deadline.aborted ? new RemoteMcpError('timeout') : fallback;
    let pinned: ResolvedAddress;
    try { pinned = await checkedAddress(url, signal); } catch (err) {
      throw err instanceof RemoteMcpError && !signal.aborted ? err : failure(new RemoteMcpError('network'));
    }
    // Stopped while the name was looked up: nothing is sent.
    if (signal.aborted) throw failure(new RemoteMcpError('network'));
    const maxBytes = request.maxBytes ?? POLL_MAX_BYTES;

    return new Promise<RemoteResponse>((done, reject) => {
      const send = url.protocol === 'https:' ? https.request : http.request;
      const outgoing = send(url, {
        method: request.method,
        headers: {
          'User-Agent': 'mcp-client',
          ...request.headers,
          ...(request.body !== undefined && { 'Content-Length': String(Buffer.byteLength(request.body)) }),
        },
        // A fresh connection each time: a pooled one could have been opened for another check.
        agent: false,
        signal,
        // The address checked above, whatever the name says by now.
        lookup: ((_hostname: string, options: dns.LookupOptions, callback: (err: Error | null, address: string | dns.LookupAddress[], family?: number) => void) => {
          if (options.all) callback(null, [pinned]);
          else callback(null, pinned.address, pinned.family);
        }) as never,
      }, (incoming) => {
        const status = incoming.statusCode ?? 0;
        const fail = (err: RemoteMcpError) => { reject(err); incoming.destroy(); };
        if (status >= 300 && status < 400) { fail(new RemoteMcpError('redirect', undefined, { status })); return; }
        if (Number(incoming.headers['content-length']) > maxBytes && request.method !== 'HEAD') { fail(new RemoteMcpError('too_large')); return; }
        const headers = Object.fromEntries(Object.entries(incoming.headers).map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : value]));
        const decoder = new StringDecoder('utf8');
        const streamed = /^text\/event-stream\b/i.test(headers['content-type'] ?? '');
        let size = 0;
        let body = '';
        incoming.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) { fail(new RemoteMcpError('too_large')); return; }
          const piece = decoder.write(chunk);
          if (!streamed || !request.complete) { body += piece; return; }
          if (request.complete(piece)) { done({ status, headers, body }); incoming.destroy(); }
        });
        incoming.on('end', () => done({ status, headers, body: body + decoder.end() }));
        incoming.on('error', () => reject(failure(new RemoteMcpError('network'))));
        incoming.on('aborted', () => reject(failure(new RemoteMcpError('network'))));
      });
      outgoing.on('error', () => reject(failure(new RemoteMcpError('network'))));
      outgoing.end(request.body);
    });
  };
}
