/**
 * Signing in to a remote MCP server: OAuth 2.1 with PKCE (S256), dynamic client
 * registration, and tokens bound to the server's own address (RFC 8707).
 * Nothing here keeps state; the service stores what these functions return.
 */
import { createHash, randomBytes } from 'crypto';
import { isRecord } from '../../../shared/records';
import { RemoteMcpError, remoteMcpErrorCode } from './errors';
import type { RemoteHttp, RemoteResponse } from './http';

export interface SignInTarget {
  /** Sent as `resource` on every authorize and token request. Always the server's own address, never a parent's. */
  resource: string;
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string;
  revocationEndpoint?: string;
  issParameter: boolean;
  scope?: string;
  authMethod: ClientAuthMethod;
}

export type ClientAuthMethod = 'none' | 'client_secret_basic' | 'client_secret_post';
export interface OAuthClient { clientId: string; clientSecret?: string; authMethod: ClientAuthMethod }
export interface OAuthTokens { accessToken: string; refreshToken?: string; expiresAt?: number }

const CLIENT_AUTH_METHODS: readonly ClientAuthMethod[] = ['none', 'client_secret_basic', 'client_secret_post'];

const string = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
const strings = (value: unknown): string[] | undefined => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : undefined);

function jsonOf(response: RemoteResponse): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(response.body); } catch { throw new RemoteMcpError('protocol'); }
  if (!isRecord(value)) throw new RemoteMcpError('protocol');
  return value;
}

/** One parameter of a `WWW-Authenticate: Bearer` challenge. */
export function challengeParam(header: string | undefined, name: string): string | undefined {
  const match = new RegExp(`(?:^|[\\s,])${name}\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|([^\\s,]+))`, 'i').exec(header ?? '');
  return match ? (match[1]?.replace(/\\(.)/g, '$1') ?? match[2]) : undefined;
}

/** `/.well-known/<name>` with the address's own path after it (RFC 8414 and RFC 9728). */
function wellKnown(address: string, name: string, withPath: boolean): string {
  const url = new URL(address);
  const path = withPath ? url.pathname.replace(/\/$/, '') : '';
  return `${url.origin}/.well-known/${name}${path}${withPath && name === 'oauth-protected-resource' ? url.search : ''}`;
}

const trimSlash = (value: string): string => value.replace(/\/$/, '');

/** Whether `resource` names the server itself (`exact`) or a parent of it on the same site. */
function resourceMatch(resource: string, serverUrl: string): 'exact' | 'parent' | undefined {
  let named: URL;
  try { named = new URL(resource); } catch {
    // telemetry-exempt: a resource that isn't an address matches nothing
    return undefined;
  }
  const server = new URL(serverUrl);
  if (named.origin !== server.origin) return undefined;
  if (trimSlash(named.href) === trimSlash(server.href)) return 'exact';
  return !named.search && `${trimSlash(server.pathname)}/`.startsWith(`${trimSlash(named.pathname)}/`) ? 'parent' : undefined;
}

/** A document that may not be there: undefined for a 4xx or something that isn't JSON. Blocked addresses and redirects still fail. */
async function optionalDocument(http: RemoteHttp, url: string): Promise<Record<string, unknown> | undefined> {
  const response = await http({ url, method: 'GET', headers: { Accept: 'application/json' } });
  if (response.status >= 500) throw new RemoteMcpError('http', undefined, { status: response.status });
  if (response.status !== 200) return undefined;
  try { return jsonOf(response); } catch (err) {
    // telemetry-exempt: a web page served at an unknown path counts as no document
    if (remoteMcpErrorCode(err) === 'protocol') return undefined;
    throw err;
  }
}

/**
 * Where to sign in for `serverUrl`. A document that names this exact address
 * wins. One for a parent address only says which service signs people in: the
 * token is still asked for this address, never for the wider one.
 */
export async function discoverSignIn(http: RemoteHttp, serverUrl: string, wantedScopes: string): Promise<SignInTarget> {
  // An unsigned request: the service answers 401 and may say where its documents are.
  const probe = await http({
    url: serverUrl, method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    complete: () => true,
  });
  const challenge = probe.status === 401 ? probe.headers['www-authenticate'] : undefined;
  const named = challengeParam(challenge, 'resource_metadata');
  const candidates = [...new Set([...(named ? [named] : []), wellKnown(serverUrl, 'oauth-protected-resource', true), wellKnown(serverUrl, 'oauth-protected-resource', false)])];
  let exact: { document: Record<string, unknown>; resource: string } | undefined;
  let parent: Record<string, unknown> | undefined;
  for (const url of candidates) {
    const document = await optionalDocument(http, url);
    const resource = string(document?.resource);
    const match = resource && resourceMatch(resource, serverUrl);
    if (!document || !resource || !match) continue;
    if (match === 'exact') { exact = { document, resource }; break; }
    parent ??= document;
  }
  const described = exact?.document ?? parent;
  const issuer = described ? strings(described.authorization_servers)?.[0] : new URL(serverUrl).origin;
  if (!issuer) throw new RemoteMcpError('unsupported');
  const metadata = await authorizationServer(http, issuer);

  const authorizationEndpoint = string(metadata.authorization_endpoint);
  const tokenEndpoint = string(metadata.token_endpoint);
  const registrationEndpoint = string(metadata.registration_endpoint);
  if (!authorizationEndpoint || !tokenEndpoint || !strings(metadata.code_challenge_methods_supported)?.includes('S256')) throw new RemoteMcpError('unsupported');
  if (!registrationEndpoint) throw new RemoteMcpError('unsupported', 'This service doesn’t let apps register themselves, so Clubhouse can’t sign in to it.');
  const methods = strings(metadata.token_endpoint_auth_methods_supported);
  const authMethod = methods ? CLIENT_AUTH_METHODS.find((method) => methods.includes(method)) : 'none';
  if (!authMethod) throw new RemoteMcpError('unsupported');

  const suggested = challengeParam(challenge, 'scope') ?? strings(exact?.document.scopes_supported)?.join(' ');
  // Asks for a lasting sign-in where the service offers one. Scopes a person typed are sent as they are.
  const lasting = suggested && strings(metadata.scopes_supported)?.includes('offline_access') && !suggested.split(' ').includes('offline_access') ? `${suggested} offline_access` : suggested;
  const scope = wantedScopes || lasting;
  const revocationEndpoint = string(metadata.revocation_endpoint);
  return {
    resource: exact?.resource ?? serverUrl,
    issuer: string(metadata.issuer)!,
    authorizationEndpoint, tokenEndpoint, registrationEndpoint, authMethod,
    issParameter: metadata.authorization_response_iss_parameter_supported === true,
    ...(revocationEndpoint && { revocationEndpoint }),
    ...(scope && { scope }),
  };
}

async function authorizationServer(http: RemoteHttp, issuer: string): Promise<Record<string, unknown>> {
  let hasPath: boolean;
  try { hasPath = new URL(issuer).pathname !== '/'; } catch { throw new RemoteMcpError('protocol'); }
  const candidates = [
    wellKnown(issuer, 'oauth-authorization-server', true),
    wellKnown(issuer, 'openid-configuration', true),
    ...(hasPath ? [`${trimSlash(issuer)}/.well-known/openid-configuration`] : []),
  ];
  for (const url of candidates) {
    const document = await optionalDocument(http, url);
    // A document for another issuer could send the sign-in elsewhere (RFC 8414 section 3.3).
    if (document && trimSlash(string(document.issuer) ?? '') === trimSlash(issuer)) return document;
  }
  throw new RemoteMcpError('unsupported');
}

export async function registerClient(http: RemoteHttp, target: SignInTarget, redirectUri: string): Promise<OAuthClient> {
  const response = await http({
    url: target.registrationEndpoint, method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_name: 'Clubhouse',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: target.authMethod,
      ...(target.scope && { scope: target.scope }),
    }),
  });
  if (response.status !== 200 && response.status !== 201) throw new RemoteMcpError('sign_in_failed', 'The service didn’t accept Clubhouse as an app.', { status: response.status });
  const document = jsonOf(response);
  const clientId = string(document.client_id);
  if (!clientId) throw new RemoteMcpError('protocol');
  const clientSecret = string(document.client_secret);
  const given = document.token_endpoint_auth_method ?? target.authMethod;
  const authMethod = CLIENT_AUTH_METHODS.find((method) => method === given);
  if (!authMethod || (authMethod !== 'none' && !clientSecret)) throw new RemoteMcpError('unsupported');
  return { clientId, authMethod, ...(clientSecret && { clientSecret }) };
}

export interface PkcePair { verifier: string; challenge: string }

export function createPkce(): PkcePair {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export const createState = (): string => randomBytes(32).toString('base64url');

export function authorizeUrl(target: SignInTarget, client: OAuthClient, request: { redirectUri: string; state: string; challenge: string }): string {
  const url = new URL(target.authorizationEndpoint);
  const params: Record<string, string> = {
    response_type: 'code',
    client_id: client.clientId,
    redirect_uri: request.redirectUri,
    state: request.state,
    code_challenge: request.challenge,
    code_challenge_method: 'S256',
    resource: target.resource,
    ...(target.scope && { scope: target.scope }),
  };
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  return url.href;
}

/** A form post as the client, with its secret where the service gave one. */
function clientForm(client: OAuthClient, fields: Record<string, string>): { headers: Record<string, string>; body: string } {
  const form = new URLSearchParams(fields);
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  if (client.authMethod === 'client_secret_basic') {
    const encode = (value: string) => new URLSearchParams({ v: value }).toString().slice(2);
    headers.Authorization = `Basic ${Buffer.from(`${encode(client.clientId)}:${encode(client.clientSecret ?? '')}`).toString('base64')}`;
  } else {
    form.set('client_id', client.clientId);
    if (client.authMethod === 'client_secret_post') form.set('client_secret', client.clientSecret ?? '');
  }
  return { headers, body: form.toString() };
}

async function requestTokens(http: RemoteHttp, tokenEndpoint: string, client: OAuthClient, fields: Record<string, string>, now: number): Promise<OAuthTokens> {
  const response = await http({ url: tokenEndpoint, method: 'POST', ...clientForm(client, fields) });
  // 400 and 401 are the service's final word on this grant; anything else may pass later.
  if (response.status === 400 || response.status === 401) throw new RemoteMcpError('sign_in_needed', undefined, { status: response.status });
  if (response.status !== 200) throw new RemoteMcpError('http', undefined, { status: response.status });
  const document = jsonOf(response);
  const accessToken = string(document.access_token);
  if (!accessToken || string(document.token_type)?.toLowerCase() !== 'bearer') throw new RemoteMcpError('protocol');
  // Visible characters only: anything else can't go in a header, so it would be saved and then never work.
  if (!/^[\x21-\x7E]+$/.test(accessToken)) throw new RemoteMcpError('protocol');
  const refreshToken = string(document.refresh_token);
  const seconds = Number(document.expires_in);
  return {
    accessToken,
    ...(refreshToken && { refreshToken }),
    ...(Number.isFinite(seconds) && seconds > 0 && { expiresAt: now + seconds * 1000 }),
  };
}

export function exchangeCode(http: RemoteHttp, target: Pick<SignInTarget, 'tokenEndpoint' | 'resource'>, client: OAuthClient, grant: { code: string; verifier: string; redirectUri: string }, now: number): Promise<OAuthTokens> {
  return requestTokens(http, target.tokenEndpoint, client, {
    grant_type: 'authorization_code', code: grant.code, code_verifier: grant.verifier, redirect_uri: grant.redirectUri, resource: target.resource,
  }, now);
}

export function refreshTokens(http: RemoteHttp, target: Pick<SignInTarget, 'tokenEndpoint' | 'resource'>, client: OAuthClient, refreshToken: string, now: number): Promise<OAuthTokens> {
  return requestTokens(http, target.tokenEndpoint, client, { grant_type: 'refresh_token', refresh_token: refreshToken, resource: target.resource }, now);
}

/** RFC 7009. The refresh token first: many services end the access token with it. */
export async function revokeTokens(http: RemoteHttp, revocationEndpoint: string, client: OAuthClient, tokens: OAuthTokens): Promise<void> {
  const each: Array<[string, string]> = [...(tokens.refreshToken ? [[tokens.refreshToken, 'refresh_token'] as [string, string]] : []), [tokens.accessToken, 'access_token']];
  for (const [token, hint] of each) {
    const response = await http({ url: revocationEndpoint, method: 'POST', timeoutMs: 5000, ...clientForm(client, { token, token_type_hint: hint }) });
    if (response.status !== 200) throw new RemoteMcpError('http', undefined, { status: response.status });
  }
}
