/** Answers on the Annex ports: JSON, compressed or versioned where that helps, and JSON to a request whose upload won't be read. */
import type * as http from 'http';
import { encodeBody, etagMatches, weakEtag, withVary } from './annex-wire';

/** An answer with one of these has no body, so nothing that describes one either. */
const hasNoBody = (status: number): boolean => status < 200 || status === 204 || status === 304;

/** With `req`, a large answer goes compressed to a client that takes it. Leave it out for answers that carry secrets. */
export function sendJson(res: http.ServerResponse, status: number, body: unknown, req?: http.IncomingMessage): void {
  if (hasNoBody(status)) { res.writeHead(status); res.end(); return; }
  const json = JSON.stringify(body);
  if (req) { sendEncodedJson(req, res, status, json); return; }
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(json),
  });
  res.end(json);
}

/** Sends JSON already serialized, compressed when the client takes it and it's large enough. */
export function sendEncodedJson(req: http.IncomingMessage, res: http.ServerResponse, status: number, json: string, headers: http.OutgoingHttpHeaders = {}): void {
  if (hasNoBody(status)) { res.writeHead(status, headers); res.end(); return; }
  const encoded = encodeBody(json, req.headers?.['accept-encoding'], res.getHeader?.('Vary'));
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers, ...encoded.headers });
  res.end(encoded.body);
}

/**
 * Answers a conditional GET: 304 with no body when the client already has this
 * version, the whole answer otherwise. `authorized` comes first, so a caller
 * whose access ended gets a 403 with no ETag, never a 304 that confirms what it
 * holds. `versionOf` is what the version covers, when that isn't the whole body.
 */
export function sendConditionalJson({ req, res }: { req: http.IncomingMessage; res: http.ServerResponse }, authorized: () => boolean, body: unknown, versionOf: unknown = body): void {
  const json = JSON.stringify(body);
  const etag = weakEtag(versionOf === body ? json : JSON.stringify(versionOf));
  if (!authorized()) { sendJson(res, 403, { error: 'authorization_revoked' }); return; }
  const headers = { ETag: etag, 'Cache-Control': 'private, no-cache' };
  if (etagMatches(req.headers?.['if-none-match'], etag)) {
    sendEncodedJson(req, res, 304, '', { ...headers, Vary: withVary(res.getHeader?.('Vary'), 'Accept-Encoding') });
    return;
  }
  sendEncodedJson(req, res, 200, json, headers);
}

/** How much of a refused upload is discarded, and for how long, so the client gets to read its answer. */
const OVERSIZED_BODY_DRAIN_BYTES = 16 * 1024 * 1024;
const OVERSIZED_BODY_DRAIN_MS = 10_000;

/**
 * Answers a request whose upload won't be read, such as a body over its limit.
 * Ending the response closes the socket, and closing on unread upload bytes can
 * reset the connection and lose the answer, so the answer goes out now and the
 * response ends once the upload is over or a bound is hit.
 */
export function sendJsonAndDrain(req: http.IncomingMessage, res: http.ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(json), Connection: 'close' });
  res.write(json);
  if (req.readableEnded || req.destroyed) { res.end(); return; }
  let discarded = 0;
  const finish = () => {
    clearTimeout(timer);
    req.off('data', discard);
    req.off('end', finish);
    req.off('close', finish);
    res.end();
  };
  const discard = (chunk: Buffer) => {
    discarded += chunk.length;
    if (discarded > OVERSIZED_BODY_DRAIN_BYTES) finish();
  };
  const timer = setTimeout(finish, OVERSIZED_BODY_DRAIN_MS);
  req.on('data', discard);
  req.on('end', finish);
  req.on('close', finish);
  req.resume();
}
