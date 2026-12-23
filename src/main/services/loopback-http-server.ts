import * as http from 'http';
import type { Socket } from 'net';

type RequestHandler = (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>;

interface RequestOptions {
  handleRequest: RequestHandler;
  onError: (error: unknown, req: http.IncomingMessage) => void;
  errorResponse?: (res: http.ServerResponse) => void;
}

/** Catch both synchronous and asynchronous failures, without rewriting an open stream's headers. */
export async function handleLoopbackRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: RequestOptions,
): Promise<void> {
  try {
    await options.handleRequest(req, res);
  } catch (error) {
    // telemetry-exempt: request failures are reported by the caller-provided onError hook.
    try {
      options.onError(error, req);
    } catch {
      // telemetry-exempt: the caller's error reporter itself failed; still answer the request.
    }
    if (res.writableEnded || res.destroyed) return;
    try {
      if (res.headersSent) res.end();
      else if (options.errorResponse) options.errorResponse(res);
      else {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Internal error');
      }
    } catch {
      // telemetry-exempt: the original failure was reported above; the response socket is unusable.
      res.destroy();
    }
  }
}

interface LoopbackOptions extends RequestOptions {
  name: string;
  addressError: string;
  /** The bridge historically replaces a pending start; other callers share it. */
  replacePendingStart?: boolean;
  /** Force-destroy open sockets on stop (opt-in; defaults to graceful server.close()). */
  closeConnectionsOnStop?: boolean;
  /** Injectable http.createServer factory for unit tests. */
  createServer?: (listener: http.RequestListener) => http.Server;
  onListening?: (port: number) => void;
  onServerError: (error: Error) => void;
  onAddressError: (error: Error) => void;
}

/** Each instance owns a separate ephemeral IPv4 loopback listener. */
export function createLoopbackHttpServer(options: LoopbackOptions) {
  let current: {
    server: http.Server;
    promise: Promise<number>;
    reject: (error: Error) => void;
    settled: boolean;
    sockets: Set<Socket>;
  } | null = null;
  let port = 0;

  function replace(why: string, close = true): void {
    const previous = current;
    current = null;
    port = 0;
    if (!previous) return;
    if (!previous.settled) {
      previous.settled = true;
      void previous.promise.catch((): undefined => undefined);
      previous.reject(new Error(why));
    }
    if (!close) return;
    previous.server.close();
    if (options.closeConnectionsOnStop) {
      previous.server.closeAllConnections?.();
      for (const socket of previous.sockets) socket.destroy();
    }
    previous.sockets.clear();
  }

  return {
    getPort: (): number => port,
    isStarted: (): boolean => current !== null,
    waitReady(): Promise<number> {
      if (port > 0) return Promise.resolve(port);
      return current?.promise ?? Promise.reject(new Error(`${options.name} not started`));
    },
    start(): Promise<number> {
      if (current && (port > 0 || (!current.settled && !options.replacePendingStart))) return current.promise;
      replace(`${options.name} start replaced by a newer start`, current?.settled ?? true);
      let resolveReady!: (port: number) => void;
      let rejectReady!: (error: Error) => void;
      const promise = new Promise<number>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
      const server = (options.createServer ?? http.createServer)((req, res) => { void handleLoopbackRequest(req, res, options); });
      const own = { server, promise, reject: rejectReady, settled: false, sockets: new Set<Socket>() };
      current = own;
      if (options.closeConnectionsOnStop) {
        server.on('connection', (socket: Socket) => {
          own.sockets.add(socket);
          socket.on('close', () => own.sockets.delete(socket));
        });
      }
      const onError = (error: Error) => {
        options.onServerError(error);
        own.settled = true;
        rejectReady(error);
      };
      server.on('error', onError);
      try {
        server.listen(0, '127.0.0.1', () => {
          if (current !== own) {
            server.close();
            return;
          }
          own.settled = true;
          const address = server.address();
          if (address && typeof address === 'object') {
            port = address.port;
            options.onListening?.(port);
            resolveReady(port);
          } else {
            const error = new Error(options.addressError);
            options.onAddressError(error);
            rejectReady(error);
          }
        });
      } catch (error) {
        // telemetry-exempt: onError forwards synchronous listen failures to the caller's server error reporter.
        onError(error instanceof Error ? error : new Error(String(error)));
      }
      return promise;
    },
    stop(): void { replace(`${options.name} stopped`); },
  };
}

/** A status with no body. */
export function answer(res: http.ServerResponse, status: number): void {
  res.writeHead(status);
  res.end();
}

// Retain no body/resolve closure if destroy emits an error after settlement.
const ignoreLateBodyError = (): void => { /* transport already settled */ };

/** Decode UTF-8 once, cap bytes, and settle null for oversized or disconnected bodies. */
export function readLoopbackBody(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  maxBytes: number,
): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (body: string | null) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onFailure);
      req.removeListener('close', onFailure);
      req.removeListener('aborted', onFailure);
      req.on('error', ignoreLateBodyError);
      resolve(body);
    };
    const onFailure = () => finish(null);
    const onEnd = () => finish(Buffer.concat(chunks).toString('utf8'));
    const onData = (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        // Settle even if a disconnected response throws while sending the 413.
        try {
          res.writeHead(413);
          res.end();
        } catch {
          // telemetry-exempt: a disconnected client cannot receive the oversized-body response.
          res.destroy();
        } finally {
          finish(null);
          req.destroy();
        }
        return;
      }
      chunks.push(chunk);
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onFailure);
    req.on('close', onFailure);
    req.on('aborted', onFailure);
    if (req.destroyed) finish(null);
  });
}
