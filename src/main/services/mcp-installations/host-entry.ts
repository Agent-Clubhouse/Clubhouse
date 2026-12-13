import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { InstallationId } from '../../../shared/mcp-installation';

export const TYPES = Object.freeze({
  attest: 'mcp-attest+jwt',
  revoke: 'mcp-revoke+jwt',
  receipt: 'mcp-revoke-receipt+jwt',
});

/** Exact approved endpoints. The injected transport also enforces peer pins and refuses redirects. */
export interface ServicePins {
  readonly issuer: string;
  readonly registration: string;
  readonly authorization: string;
  readonly token: string;
  readonly resource: string;
  readonly attest: string;
  readonly revoke: string;
  readonly jwks: string;
  readonly scope: string;
}

export interface Target {
  readonly installationId: InstallationId;
  /** Stable random 256-bit service identifier mapped to the local installation by the host. */
  readonly serviceId: string;
  readonly lifecycleEpoch: number;
  readonly generation: number;
  /** Opaque random value unique to this installation and durable agent incarnation. */
  readonly agentRef: string;
  readonly pins: ServicePins;
}

export interface Binding extends Target {
  readonly clientId: string;
  readonly familyId: string;
  readonly serviceGeneration: number;
  readonly jkt: string;
}

export function randomId(): string {
  return randomBytes(32).toString('base64url');
}

export function isRandomId(value: unknown): value is string {
  return typeof value === 'string' && /^[\w-]{43}$/.test(value)
    && Buffer.from(value, 'base64url').toString('base64url') === value;
}

/** Capture host inputs before crossing any asynchronous boundary. */
export function snapshotTarget(target: Target): Target {
  const { installationId, serviceId, agentRef, lifecycleEpoch, generation } = target;
  const pins = Object.freeze({ ...target.pins });
  const { issuer, registration, authorization, token, resource, attest, revoke, jwks, scope } = pins;
  const endpoints = [registration, authorization, token, resource, attest, revoke, jwks];
  if (!installationId || !isRandomId(agentRef) || serviceId === agentRef || !isRandomId(serviceId) || !scope
    || String(installationId) === agentRef || String(installationId) === serviceId
    || !Number.isSafeInteger(lifecycleEpoch) || lifecycleEpoch < 1 || !Number.isSafeInteger(generation) || generation < 1
    || jwks !== issuer + '/installations/jwks' || !URL.canParse(issuer) || !issuer.startsWith('https://')
    || issuer !== new URL(issuer).origin || new Set(endpoints).size !== endpoints.length
    || endpoints.some(value => {
      if (!URL.canParse(value)) return true;
      const url = new URL(value);
      return url.origin !== issuer || url.username || url.password || value !== issuer + url.pathname
        || /[%\\]/.test(value);
    })) throw new Error('invalid-target');
  return Object.freeze({ installationId, serviceId, agentRef, lifecycleEpoch, generation, pins });
}

export function snapshotBinding(binding: Binding): Binding {
  const { clientId, familyId, serviceGeneration, jkt } = binding;
  if (!clientId || !familyId || !isRandomId(jkt) || !Number.isSafeInteger(serviceGeneration) || serviceGeneration < 1) {
    throw new Error('invalid-binding');
  }
  return Object.freeze({ ...snapshotTarget(binding), clientId, familyId, serviceGeneration, jkt });
}

// This host chooses numeric IPv4 loopback only.
const address = '127.0.0.1';
const path = '/oauth/callback';
export const REGISTERED_REDIRECT = `http://${address}${path}`;

export interface CallbackRequest {
  readonly peer: string;
  readonly host: string;
  readonly method: string;
  readonly target: string;
}

export interface Loopback {
  bind(address: '127.0.0.1', port: 0, receive: (request: CallbackRequest) => boolean, signal: AbortSignal):
    Promise<{ readonly port: number; close(): void }>;
}

/** Production socket adapter. Nothing binds until an approved transaction actually starts. */
export const loopback: Loopback = {
  bind(host, port, receive, signal) {
    return new Promise((resolve, reject) => {
      const server = createServer((request, response) => {
        const valid = receive({
          peer: request.socket.remoteAddress ?? '', method: request.method ?? '',
          host: request.headersDistinct.host?.length === 1 ? request.headers.host ?? '' : '',
          target: request.url ?? '',
        });
        response.writeHead(valid ? 200 : 400, { 'Cache-Control': 'no-store', Connection: 'close' });
        response.end();
        // Any first request consumes the listener. A local probe fails the transaction closed.
        server.close();
      });
      const close = () => {
        signal.removeEventListener('abort', fail);
        server.close();
        server.closeAllConnections();
      };
      const fail = () => { close(); reject(new Error('listener-unavailable')); };
      if (signal.aborted) return fail();
      signal.addEventListener('abort', fail, { once: true });
      server.once('error', fail);
      server.listen({ host, port, exclusive: true }, () => {
        const bound = server.address();
        if (!bound || typeof bound === 'string' || bound.address !== address || signal.aborted) return fail();
        resolve({ port: bound.port, close });
      });
    });
  },
};

/** The one-use code is delivered only to the broker's exchange callback. */
export async function withLoopback(
  listener: Loopback, signal: AbortSignal,
  run: (redirect: string, state: string, accept: (issuer: string, exchange: (code: string) => void) => void) => Promise<void>,
): Promise<void> {
  const state = randomId();
  let host = '';
  let consumed = false;
  let handler: ((request: CallbackRequest) => boolean) | undefined;
  const socket = await listener.bind(address, 0, request => {
    if (signal.aborted || consumed || !handler) return false;
    consumed = true;
    return handler(request);
  }, signal);
  try {
    const { port } = socket;
    if (!Number.isInteger(port) || port < 1 || port > 65535 || signal.aborted) throw new Error('listener-unavailable');
    host = `${address}:${port}`;
    await run(`http://${host}${path}`, state, (issuer, exchange) => {
      if (handler) throw new Error('callback-already-bound');
      handler = request => {
        const [route, query] = request.target.split('?');
        const params = new URLSearchParams(query);
        const code = params.get('code');
        const valid = request.method === 'GET' && request.host === host && request.peer === address
          && route === path && request.target.split('?').length === 2 && !request.target.includes('#')
          && [...params.keys()].every(key => ['state', 'code', 'iss'].includes(key) && params.getAll(key).length === 1)
          && params.get('state') === state && params.get('iss') === issuer && !!code;
        exchange(valid ? code : '');
        return valid;
      };
    });
  } finally {
    consumed = true;
    socket.close();
  }
}
