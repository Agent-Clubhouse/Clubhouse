/**
 * Stand-ins for the HTTP request, the HTTP response and the /ws socket of a paired computer that reaches this
 * machine over the control connection (#3613), so the same routes and the same stream serve it unchanged.
 */
import { EventEmitter } from 'events';
import type * as http from 'http';
import { Readable } from 'stream';
import { WebSocket } from 'ws';
import { CONTROL_FRAME_MAX_BYTES, CONTROL_REQUEST_HEADERS, type ControlHttpRequest } from '../../shared/annex-control-protocol';
import type * as annexControl from './annex-control';

/** Close code for a peer whose pairing was removed; reconnecting gets 401 peer_not_paired. */
export const PEER_REVOKED_CLOSE_CODE = 4401;

/** Response headers that describe the HTTP connection, not the answer: not carried. */
const REVERSE_DROPPED_RESPONSE_HEADERS = new Set(['connection', 'content-length', 'transfer-encoding', 'keep-alive']);

/**
 * What a route handler writes its answer to, for a reverse request: the parts
 * of `http.ServerResponse` the handlers use. Keeps at most one byte more than a
 * transport budget can carry, so a bounded response is refused without
 * holding all of it. Bulk file reads retain the existing uncapped body.
 */
export class ReverseResponse extends EventEmitter {
  statusCode = 200;
  headersSent = false;
  writableEnded = false;
  writableFinished = false;
  destroyed = false;
  private readonly headers = new Map<string, string>();
  private readonly chunks: Buffer[] = [];
  private bytes = 0;

  constructor(private readonly limit = CONTROL_FRAME_MAX_BYTES) { super(); }

  setHeader(name: string, value: string | number | readonly string[]): this {
    this.headers.set(name.toLowerCase(), Array.isArray(value) ? value.join(', ') : String(value));
    return this;
  }
  getHeader(name: string): string | undefined { return this.headers.get(name.toLowerCase()); }
  hasHeader(name: string): boolean { return this.headers.has(name.toLowerCase()); }
  removeHeader(name: string): void { this.headers.delete(name.toLowerCase()); }
  flushHeaders(): void { this.headersSent = true; }

  writeHead(status: number, reasonOrHeaders?: string | http.OutgoingHttpHeaders, maybeHeaders?: http.OutgoingHttpHeaders): this {
    this.statusCode = status;
    const headers = typeof reasonOrHeaders === 'object' ? reasonOrHeaders : maybeHeaders;
    for (const [name, value] of Object.entries(headers ?? {})) if (value !== undefined) this.setHeader(name, value as string | number | string[]);
    this.headersSent = true;
    return this;
  }

  write(chunk: string | Buffer | Uint8Array, encodingOrCb?: BufferEncoding | (() => void), cb?: () => void): boolean {
    if (this.writableEnded || this.destroyed) return false;
    this.headersSent = true;
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, typeof encodingOrCb === 'string' ? encodingOrCb : 'utf8') : Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const room = this.limit + 1 - this.bytes;
    if (room > 0) this.chunks.push(buf.length > room ? buf.subarray(0, room) : buf);
    this.bytes += Math.min(buf.length, Math.max(room, 0));
    const done = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
    done?.();
    return true;
  }

  end(chunk?: string | Buffer | Uint8Array | (() => void), encodingOrCb?: BufferEncoding | (() => void), cb?: () => void): this {
    // Cut off (its time ran out): a late end() doesn't make the response complete.
    if (this.writableEnded || this.destroyed) return this;
    if (typeof chunk === 'function') { cb = chunk; chunk = undefined; }
    if (chunk !== undefined) this.write(chunk as string | Buffer | Uint8Array, encodingOrCb);
    this.headersSent = true;
    this.writableEnded = true;
    this.writableFinished = true;
    (typeof encodingOrCb === 'function' ? encodingOrCb : cb)?.();
    this.emit('finish');
    this.emit('close');
    return this;
  }

  destroy(): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    this.emit('close');
    return this;
  }

  /** The answer, and whether the handler completed it with end(). Only a complete one is sent or remembered. */
  result(): annexControl.DispatchResult {
    const headers: Record<string, string> = {};
    for (const [name, value] of this.headers) if (!REVERSE_DROPPED_RESPONSE_HEADERS.has(name)) headers[name] = value;
    return { status: this.statusCode, headers, body: this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks), complete: this.writableEnded };
  }
}

/**
 * The request a route handler reads, for a reverse request: the method, URL,
 * the allowed headers and the body, from no TLS socket. Anything that reads the
 * socket for a certificate finds none and refuses.
 */
const reverseRequestLiveness = new WeakMap<http.IncomingMessage, () => boolean>();

export const reverseLinkLiveness = new WeakMap<http.IncomingMessage, () => boolean>();

export function reverseRequestLive(req: http.IncomingMessage): boolean { return reverseRequestLiveness.get(req)?.() ?? true; }

export function reverseIncomingMessage(request: ControlHttpRequest, body: Buffer, ctx: annexControl.DispatchContext): http.IncomingMessage {
  const headers: http.IncomingHttpHeaders = {};
  for (const name of CONTROL_REQUEST_HEADERS) {
    const value = request.headers?.[name];
    if (value !== undefined) headers[name] = value;
  }
  if (request.method !== 'GET' || body.length) headers['content-length'] = String(body.length);
  const socket = { remoteAddress: ctx.remoteAddress, encrypted: false };
  const req = Object.assign(new Readable({ read() { /* the body is pushed whole */ } }), {
    method: request.method, url: request.path, headers, httpVersion: '1.1', socket, connection: socket,
    // The control frame already contains the whole request, even after Readable auto-destroys on end.
    complete: true, aborted: false,
  });
  if (body.length) req.push(body);
  req.push(null);
  // The requester stopped waiting (cancelled, or the connection went): the handler sees its request close, as a direct one would.
  const onAbort = () => { req.aborted = true; req.emit('aborted'); req.destroy(); };
  if (ctx.signal.aborted) onAbort();
  else ctx.signal.addEventListener('abort', onAbort, { once: true });
  reverseRequestLiveness.set(req as unknown as http.IncomingMessage, () => ctx.linkOpen() && !ctx.signal.aborted && !ctx.deadline.aborted);
  reverseLinkLiveness.set(req as unknown as http.IncomingMessage, ctx.linkOpen);
  return req as unknown as http.IncomingMessage;
}

/**
 * A reverse subscription served as a /ws client (#3613 P4). It has the surface
 * the server uses on a /ws socket and sits in `wss.clients`, registered as the
 * subscriber's own mTLS socket would be (its identity, the certificate the
 * control connection verified), so the snapshot, held frames, broadcasts,
 * grant filtering, member no-lock, heartbeat and revocation all apply to it
 * unchanged. It has no `message` listener: the only way in is the control
 * connection's `client` frames (P5), handed to handleWsMessage directly. Its
 * shells are its own, and on its end they detach for the same reattach grace a
 * direct socket's do (#3843), fenced as reverse.
 */
export class ReverseSubscriber extends EventEmitter {
  readyState: number = WebSocket.OPEN;

  /** `ended`: called once, before the subscriber is told and before `close` is emitted. */
  constructor(private readonly sink: annexControl.SubscriptionSink, private readonly ended: () => void) { super(); }

  send(data: string | Buffer): void {
    if (this.readyState !== WebSocket.OPEN) return;
    // Refused (the subscriber lost access, the frame can't fit, or the connection went): it's over.
    if (!this.sink.send(typeof data === 'string' ? data : data.toString())) this.finish(1000, 'subscription_ended', false);
  }

  /** Stop and resume reading this subscription's connection while its terminal input is paced (#3681). */
  pause(): void {
    if (this.readyState === WebSocket.OPEN) this.sink.pauseReading?.();
  }

  resume(): void {
    this.sink.resumeReading?.();
  }

  /** The heartbeat's ping: the control connection has its own, so this one answers for it. */
  ping(): void {
    if (this.readyState === WebSocket.OPEN) queueMicrotask(() => this.emit('pong'));
  }

  close(code?: number, reason?: string): void {
    this.finish(code ?? 1000, reason ?? '', true);
  }

  terminate(): void {
    this.finish(1006, '', true);
  }

  /** `tell`: let the subscriber hear why (it didn't end on its side). */
  finish(code: number, reason: string, tell: boolean): void {
    if (this.readyState !== WebSocket.OPEN) return;
    this.readyState = WebSocket.CLOSED;
    this.ended();
    if (tell) this.sink.end(code === PEER_REVOKED_CLOSE_CODE ? 'authorization_revoked' : 'closed');
    this.emit('close', code, Buffer.from(reason));
  }
}
