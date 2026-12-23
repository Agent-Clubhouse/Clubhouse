/**
 * How Annex answers travel: compression for HTTP and WebSockets, and the
 * version tag that lets a client skip a body it already has. Nothing here
 * decides who may read an answer; callers check that first.
 */
import { createHash } from 'crypto';
import type { IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import { brotliCompressSync, constants, gzipSync } from 'zlib';

/** Smaller answers go as they are: compressing them saves nothing worth the work. */
export const COMPRESS_MIN_BYTES = 1024;
const BROTLI_QUALITY = 4;
const GZIP_LEVEL = 6;

export type WireEncoding = 'br' | 'gzip';

/** The capabilities' `compression`. */
export const COMPRESSION_CAPABILITY = { version: 1, http: ['gzip', 'br'], ws: ['permessage-deflate'] } as const;

/** GET routes that answer with an ETag and take `If-None-Match`, for the capabilities' `conditionalGet`. */
export const CONDITIONAL_GET_CAPABILITY = {
  version: 1,
  routes: [
    '/api/v1/mobile/capabilities',
    '/api/v1/mobile/network',
    '/api/v1/projects',
    '/api/v1/projects/{projectId}/agents',
    '/api/v1/mobile/projects/imports',
    '/api/v1/mobile/dispatcher/settings',
    '/api/v1/mobile/helper-routing',
    '/api/v1/mobile/agents/{agentId}/settings',
    '/api/v1/mobile/agents/{agentId}/chat',
  ],
} as const;

/**
 * permessage-deflate for every Annex WebSocket server. No context is kept
 * between messages, so an idle socket holds no zlib memory. `maxPayload` still
 * limits the inflated size of what a client sends.
 */
export const WS_DEFLATE_OPTIONS = {
  threshold: COMPRESS_MIN_BYTES,
  concurrencyLimit: 10,
  zlibDeflateOptions: { level: 4 },
  serverNoContextTakeover: true,
  clientNoContextTakeover: true,
};

/** The encoding to use for an `Accept-Encoding`: Brotli when both are equally welcome, nothing when neither is offered. */
export function negotiateEncoding(header: string | string[] | undefined): WireEncoding | undefined {
  if (!header) return undefined;
  const weights = new Map<string, number>();
  for (const part of (Array.isArray(header) ? header.join(',') : header).split(',')) {
    const [name, ...params] = part.split(';').map((piece) => piece.trim().toLowerCase());
    if (!name) continue;
    const q = params.find((param) => param.startsWith('q='));
    const weight = q === undefined ? 1 : Number(q.slice(2));
    weights.set(name, weight > 0 && weight <= 1 ? weight : 0);
  }
  const any = weights.get('*') ?? 0;
  const br = weights.get('br') ?? any;
  const gzip = weights.get('gzip') ?? any;
  if (br > 0 && br >= gzip) return 'br';
  return gzip > 0 ? 'gzip' : undefined;
}

export function compressBody(body: Buffer, encoding: WireEncoding): Buffer {
  return encoding === 'gzip' ? gzipSync(body, { level: GZIP_LEVEL }) : brotliCompressSync(body, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
      [constants.BROTLI_PARAM_SIZE_HINT]: body.length,
    },
  });
}

/** `Vary` with `name` in it, keeping what's there (an allowed local origin sets `Origin`). */
export function withVary(current: unknown, name: string): string {
  const names = (Array.isArray(current) ? current.join(',') : typeof current === 'string' ? current : '')
    .split(',').map((part) => part.trim()).filter(Boolean);
  if (!names.some((part) => part === '*' || part.toLowerCase() === name.toLowerCase())) names.push(name);
  return names.join(', ');
}

export interface EncodedBody {
  body: string | Buffer;
  headers: { 'Content-Length': number; 'Content-Encoding'?: WireEncoding; Vary?: string };
}

/** A JSON body as it goes out for this `Accept-Encoding`, with the headers that describe it. */
export function encodeBody(json: string, acceptEncoding: string | string[] | undefined, currentVary?: unknown): EncodedBody {
  const bytes = Buffer.byteLength(json);
  if (bytes < COMPRESS_MIN_BYTES) return { body: json, headers: { 'Content-Length': bytes } };
  const Vary = withVary(currentVary, 'Accept-Encoding');
  const encoding = negotiateEncoding(acceptEncoding);
  if (!encoding) return { body: json, headers: { 'Content-Length': bytes, Vary } };
  const body = compressBody(Buffer.from(json), encoding);
  return { body, headers: { 'Content-Length': body.length, 'Content-Encoding': encoding, Vary } };
}

/** Weak, because the same answer may go out compressed or not. */
export function weakEtag(json: string): string {
  return `W/"${createHash('sha256').update(json).digest('hex').slice(0, 16)}"`;
}

/** Whether `If-None-Match` names this version. `*` doesn't: it can't say which body the client has. */
export function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const opaque = (tag: string): string => tag.trim().replace(/^W\//, '');
  const wanted = opaque(etag);
  return (Array.isArray(header) ? header.join(',') : header).split(',').some((tag) => opaque(tag) === wanted);
}

const REFUSAL_TEXT = { 401: 'Unauthorized', 403: 'Forbidden', 503: 'Service Unavailable' };

/** Answers a WebSocket upgrade with a JSON error, the same body REST gives, then closes. */
export function refuseUpgrade(socket: Duplex, status: keyof typeof REFUSAL_TEXT, body: Record<string, unknown>): void {
  const json = JSON.stringify(body);
  socket.once('finish', () => socket.destroy());
  socket.end(`HTTP/1.1 ${status} ${REFUSAL_TEXT[status]}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\nConnection: close\r\n\r\n${json}`);
}

/** The error code a refused upgrade's small JSON body gives, if it has one. */
export function refusedUpgradeCode(res: IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const done = () => {
      let error: unknown;
      try { error = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { error?: unknown }).error; } catch { /* telemetry-exempt: a refusal without a JSON body is a plain one */ }
      resolve(error);
    };
    res.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= 16 * 1024) chunks.push(chunk);
    });
    for (const event of ['end', 'error', 'close']) res.on(event, done);
  });
}
