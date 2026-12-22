/** Answers on the Annex ports: JSON, and JSON to a request whose upload won't be read. */
import type * as http from 'http';

export function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(json),
  });
  res.end(json);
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
