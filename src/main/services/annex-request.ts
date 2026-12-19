/**
 * The Annex client's transport (#4406): the one place it makes an HTTP request. A lint rule
 * (eslint.config.mjs) keeps raw http/https imports out of annex-client*.ts and
 * annex-startup-probe.ts.
 *
 * - `requestOverRoute` sends a request to a paired computer over the route the
 *   client chose: a direct pinned HTTPS request, or the reverse control link.
 *   Both fail with the same `ControlRequestError`, whose `indeterminate` says
 *   whether the request may have run there. Both settle, with a deadline.
 * - `plainGet` and `pinnedPost` are the requests made before a pairing exists
 *   (discovery's identity probe, the pairing post), which have no route or
 *   lease. `requestOnce` settles each of them.
 *
 * Choosing the route and binding a request to its connection stay with the
 * client, which owns that state.
 */
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import type * as tls from 'tls';
import { isStartupStatus, type StartupStatus } from '../../shared/startup-status';
import type { ControlErrorCode } from '../../shared/annex-control-protocol';
import * as annexControl from './annex-control';
import { ControlRequestError, type ControlRequestInput } from './annex-control';

/** Brackets an IPv6 literal for a URL authority. */
export function bracketHost(host: string): string {
  return net.isIPv6(host) ? `[${host}]` : host;
}

export interface AnnexResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

export type AnnexRequestInput = ControlRequestInput & {
  timeoutMs: number;
  signal?: AbortSignal;
  maxResponseBytes?: number;
};

export type AnnexRoute =
  | { via: 'direct'; host: string; port: number; tlsOptions: tls.ConnectionOptions }
  | { via: 'reverse'; fingerprint: string };

export interface AnnexRequestOptions {
  /** The caller's signal combined with the client's for this request's connection. */
  signal: AbortSignal;
  requestId: string;
  /**
   * Why the client ended the request, when it did and the caller didn't (the
   * route or its authority went): reported instead of `cancelled`.
   */
  retirement: () => ControlErrorCode | null;
  /** Headers that identify this client, built only for the direct route; the control link carries its own. */
  clientHeaders: () => Record<string, string>;
}

/** A direct response this large is a bulk transfer: progress on it extends the deadline, as on the control route. */
export const DIRECT_BULK_BYTES = 64 * 1024;
/**
 * However the answer progresses, a direct request ends this many times its timeout after it was
 * sent (#4406), or later for a large byte limit (see directResponseCapMs): a large body that
 * trickles in past DIRECT_BULK_BYTES can't keep it open for good.
 */
export const DIRECT_RESPONSE_CAP_FACTOR = 20;
/**
 * The slowest link a full-size direct response is still allowed to arrive over, in bytes a
 * second. A request with a large byte limit gets at least that limit's time at this rate, so a
 * 64 MiB file read on a slow link isn't cut at 20 × its 10 s timeout.
 */
export const DIRECT_RESPONSE_FLOOR_BYTES_PER_SECOND = 64 * 1024;

/**
 * A direct request's absolute cap: its timeout times the factor, or its byte limit at the floor
 * rate, whichever is longer. A missing, non-finite or non-positive limit adds nothing.
 */
export function directResponseCapMs(timeoutMs: number, maxResponseBytes?: number): number {
  const usable = maxResponseBytes !== undefined && Number.isFinite(maxResponseBytes) && maxResponseBytes > 0;
  const byLimit = usable ? Math.ceil((maxResponseBytes / DIRECT_RESPONSE_FLOOR_BYTES_PER_SECOND) * 1000) : 0;
  return Math.max(timeoutMs * DIRECT_RESPONSE_CAP_FACTOR, byLimit);
}

/** Sends one request over the route the client chose. */
export function requestOverRoute(route: AnnexRoute, input: AnnexRequestInput, options: AnnexRequestOptions): Promise<AnnexResponse> {
  if (route.via === 'direct') return directRequest(route, input, options);
  const { signal, requestId } = options;
  return annexControl.request(route.fingerprint, input, { signal, requestId, timeoutMs: input.timeoutMs, maxResponseBytes: input.maxResponseBytes }).catch((error: unknown) => {
    // Retiring the lease aborts the request locally; that is the route or its authority going, not a caller's cancel.
    const retired = error instanceof ControlRequestError && error.code === 'cancelled' ? options.retirement() : null;
    if (retired && error instanceof ControlRequestError) throw new ControlRequestError(retired, error.indeterminate, error.requestId);
    throw error;
  });
}

function directRequest(route: Extract<AnnexRoute, { via: 'direct' }>, input: AnnexRequestInput, options: AnnexRequestOptions): Promise<AnnexResponse> {
  const { signal, requestId } = options;
  return new Promise<AnnexResponse>((resolve, reject) => {
    let settled = false;
    // Handed to the socket in full ('finish'), or answered: from then on a request that changes
    // something may have run there. Before it, a failure proves it didn't (#4406).
    let flushed = false;
    // The same errors as the control route, so callers can tell "not sent" from "may have run".
    // The messages stay as they were; callers and the renderer show them.
    const typed = (code: ControlErrorCode, message: string, cause?: unknown) => {
      const error = new ControlRequestError(code, flushed && !['GET', 'HEAD'].includes(input.method), requestId);
      error.message = message;
      if (cause !== undefined) Object.assign(error, { cause });
      return error;
    };
    const onAbort = () => fail(typed(options.retirement() ?? 'cancelled', 'Annex request aborted.'));
    // A deadline for the answer, as the control route has, refreshed only by progress on a large
    // body. The socket's idle timeout restarts on every byte, so alone a trickle never ended. It
    // starts once the request is sent: sending a large upload stays under the idle timeout.
    // A fixed cap beside it, never refreshed, long enough for the byte limit on a slow link.
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let cap: ReturnType<typeof setTimeout> | undefined;
    let request: http.ClientRequest | undefined;
    const stopTimers = () => { clearTimeout(deadline); clearTimeout(cap); };
    const awaitAnswer = () => {
      if (deadline || settled) return;
      const giveUp = () => { fail(typed('timeout', 'Timeout')); request?.destroy(); };
      deadline = setTimeout(giveUp, input.timeoutMs);
      deadline.unref?.();
      cap = setTimeout(giveUp, directResponseCapMs(input.timeoutMs, input.maxResponseBytes));
      cap.unref?.();
    };
    const fail = (error: Error) => {
      if (!settled) { settled = true; stopTimers(); signal.removeEventListener('abort', onAbort); reject(error); }
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) { onAbort(); return; }
    try {
      const req = request = https.request(`https://${bracketHost(route.host)}:${route.port}${input.path}`, {
        ...route.tlsOptions, method: input.method, timeout: input.timeoutMs, signal,
        headers: { ...input.headers, ...options.clientHeaders(), ...(input.body !== undefined && { 'Content-Length': Buffer.byteLength(input.body) }) },
      }, (res) => {
        flushed = true;
        awaitAnswer();
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on('error', (error) => fail(typed('transport_unavailable', error.message, error)));
        res.on('data', (chunk: Buffer) => {
          if (settled || signal.aborted) return;
          bytes += chunk.byteLength;
          if (input.maxResponseBytes !== undefined && bytes > input.maxResponseBytes) {
            const error = typed('response_too_large', 'Annex response exceeds its byte limit.');
            fail(error);
            req.destroy(error);
            return;
          }
          if (bytes > DIRECT_BULK_BYTES) deadline?.refresh();
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled || signal.aborted) return;
          settled = true;
          stopTimers();
          signal.removeEventListener('abort', onAbort);
          resolve({ status: res.statusCode ?? 0, headers: res.headers ?? {}, body: Buffer.concat(chunks) });
        });
        res.on('close', () => { if (!settled) fail(typed('transport_unavailable', 'Annex response closed before completion.')); });
      });
      req.on('finish', () => { flushed = true; awaitAnswer(); });
      req.on('error', (error) => fail(typed('transport_unavailable', error.message, error)));
      req.on('timeout', () => { fail(typed('timeout', 'Timeout')); req.destroy(); });
      if (input.body !== undefined) req.write(input.body);
      req.end();
    } catch (error) {
      stopTimers();
      signal.removeEventListener('abort', onAbort);
      throw error;
    }
  });
}

/**
 * One request made before a pairing exists, so without requestSatelliteRaw's
 * leases (#4406). It settles once: on the response's end, an error or close on
 * either side, or a deadline for the whole exchange, whichever comes first. A
 * response cut off mid-body ends with 'close' and no 'end'.
 */
export function requestOnce(
  start: (onResponse: (res: http.IncomingMessage) => void) => http.ClientRequest,
  deadlineMs: number,
  timeoutMessage: string,
  /** Writes and ends the request, once every listener is attached. */
  send?: (req: http.ClientRequest) => void,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    // Set once the request exists (below), so a start that throws leaves no timer behind.
    const timer: { deadline?: ReturnType<typeof setTimeout> } = {};
    let req: http.ClientRequest | undefined;
    const settle = () => { if (settled) return false; settled = true; clearTimeout(timer.deadline); return true; };
    const fail = (error: Error) => { if (settle()) { req?.destroy(); reject(error); } };
    try {
      req = start((res) => {
        // Collect raw bytes and decode once — per-chunk string coercion corrupts
        // multi-byte UTF-8 characters split across chunk boundaries.
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer | string) => { chunks.push(typeof c === 'string' ? Buffer.from(c) : c); });
        res.on('end', () => { if (settle()) resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }); });
        res.on('error', fail);
        res.on('close', () => fail(new Error('Annex response closed before completion.')));
      });
    } catch (error) {
      // telemetry-exempt: passed to the caller. An invalid address or option throws here, before any socket.
      fail(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    req.on('error', fail);
    req.on('close', () => fail(new Error('Annex request closed before a response.')));
    try {
      send?.(req);
    } catch (error) {
      // telemetry-exempt: passed to the caller. A write that throws ends the request here.
      fail(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    // Armed once there is a request to end.
    if (settled) return;
    timer.deadline = setTimeout(() => fail(new Error(timeoutMessage)), deadlineMs);
    timer.deadline.unref?.();
  });
}

/** A plain HTTP GET made before a pairing exists: discovery's identity probe. */
export function plainGet(host: string, port: number, path: string, signal: AbortSignal, deadlineMs: number, timeoutMessage: string): Promise<{ status: number; body: string }> {
  return requestOnce((onResponse) => http.get(`http://${bracketHost(host)}:${port}${path}`, { signal }, onResponse), deadlineMs, timeoutMessage);
}

/** A pinned JSON POST made before a pairing exists: the pairing request. Its body is written once every listener is attached. */
export function pinnedPost(
  host: string, port: number, urlPath: string, tlsOptions: tls.ConnectionOptions, json: string,
  headers: Record<string, string>, deadlineMs: number, timeoutMessage: string,
): Promise<{ status: number; body: string }> {
  return requestOnce((onResponse) => https.request(`https://${bracketHost(host)}:${port}${urlPath}`, {
    ...tlsOptions,
    method: 'POST',
    agent: false,
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(json), ...headers },
  }, onResponse), deadlineMs, timeoutMessage, (req) => { req.write(json); req.end(); });
}

/**
 * The explicit startup diagnostic's pinned GET. The caller owns the five-second
 * deadline for the whole operation (including credential preflight), and supplies
 * its combined deadline/retirement signal. Check its original authority witness
 * at response end, before accepting private status, just as before extraction.
 */
export function startupStatusGet(
  host: string, port: number, tlsOptions: tls.ConnectionOptions, signal: AbortSignal, authorized: () => void,
): Promise<StartupStatus> {
  return new Promise<StartupStatus>((resolve, reject) => {
    const authority = host.includes(':') ? `[${host}]` : host;
    const req = https.request(`https://${authority}:${port}/api/v1/app/startup`, {
      ...tlsOptions, method: 'GET', signal, timeout: 5000, agent: false,
    }, res => {
      const chunks: Buffer[] = []; let bytes = 0;
      res.on('error', () => reject(new Error('startup_status_unavailable')));
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 8192) { req.destroy(); reject(new Error('startup_status_unavailable')); return; }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          authorized();
          const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (signal.aborted || res.statusCode !== 200 || !isStartupStatus(value)) throw new Error('startup_status_unavailable');
          resolve(value);
        } catch {
          // telemetry-exempt: forwarded to the diagnostic caller with the existing public error, without private response details.
          reject(new Error('startup_status_unavailable'));
        }
      });
      res.on('close', () => reject(new Error('startup_status_unavailable')));
    });
    req.on('error', () => reject(new Error('startup_status_unavailable')));
    req.on('timeout', () => { req.destroy(); reject(new Error('startup_status_unavailable')); });
    req.end();
  });
}
