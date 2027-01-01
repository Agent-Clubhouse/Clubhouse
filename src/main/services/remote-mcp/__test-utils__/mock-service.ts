/**
 * A real HTTP server on 127.0.0.1 for tests: an OAuth 2.1 sign-in service (PKCE
 * S256, dynamic registration, rotating refresh tokens, revocation) and a
 * Streamable HTTP MCP server at a dedicated address, plus a plain address to check.
 */
import { createHash, randomUUID } from 'crypto';
import * as http from 'http';
import type { AddressInfo } from 'net';

export interface Recorded { method: string; path: string; headers: http.IncomingHttpHeaders; form: URLSearchParams; json?: Record<string, unknown> }

export interface MockServiceOptions {
  /** Answers as an event stream left open, not as JSON. */
  sse?: boolean;
  /** Speaks the per-request protocol with `server/discover`; otherwise only `initialize`. */
  modern?: boolean;
  events?: boolean;
  /** The event's name, `message.received` unless set. */
  eventName?: string;
  revocation?: boolean;
  /** The dedicated document is missing: only this parent path (`''` for the whole site) is described. */
  parentOnly?: string;
  /** The 401 names no document. */
  bareChallenge?: boolean;
  expiresIn?: number;
}

export const RESOURCE_PATH = '/api/mcp/3f0b6c1e-8f0e-4a5e-9d53-0d8f7a1f2b11';

export async function startMockService(options: MockServiceOptions = {}) {
  const requests: Recorded[] = [];
  const clients = new Map<string, { redirectUris: string[] }>();
  const codes = new Map<string, { clientId: string; challenge: string; resource: string; redirectUri: string }>();
  const access = new Map<string, { resource: string }>();
  const refresh = new Map<string, { clientId: string; resource: string }>();
  const revoked: string[] = [];
  const state = {
    unread: { unreadCount: 1, latest: 'm1' } as unknown,
    /** Puts the answer in `structuredContent` or as JSON in the first text. */
    structured: false,
    events: [] as Array<Record<string, unknown>>,
    endpoint: { status: 200, body: JSON.stringify({ unreadCount: 1, data: { latestId: 'a' } }), headers: {} as Record<string, string> },
    refuseRefresh: false,
    /** Set to hold tool calls open: each entry answers its call with 401. */
    held: undefined as Array<() => void> | undefined,
    /** Answers a tool call instead of the usual answer, as `{ result }` or `{ error }`. Gets the token it was sent with. */
    answer: undefined as ((tool: string, bearer: string) => Promise<Record<string, unknown>> | Record<string, unknown>) | undefined,
    /** The description of `whoami`, from the token the list was asked for with. */
    describe: undefined as ((bearer: string) => string) | undefined,
    /** Every token stops working, as if it had expired there. */
    expireAccess: () => access.clear(),
    grants: 0,
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', base());
      const isJson = /json/.test(req.headers['content-type'] ?? '');
      const recorded: Recorded = { method: req.method ?? '', path: url.pathname, headers: req.headers, form: new URLSearchParams(isJson ? '' : body), ...(isJson && body && { json: JSON.parse(body) }) };
      requests.push(recorded);
      route(recorded, url, res);
    });
  });
  const base = (): string => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const resource = (): string => base() + RESOURCE_PATH;
  const json = (res: http.ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(value === undefined ? undefined : JSON.stringify(value));
  };

  function issue(clientId: string, bound: string) {
    const tokens = { access_token: `access-${randomUUID()}`, refresh_token: `refresh-${randomUUID()}` };
    access.set(tokens.access_token, { resource: bound });
    refresh.set(tokens.refresh_token, { clientId, resource: bound });
    state.grants++;
    return { ...tokens, token_type: 'Bearer', expires_in: options.expiresIn ?? 3600 };
  }

  function token({ form }: Recorded, res: http.ServerResponse): void {
    const refuse = () => json(res, 400, { error: 'invalid_grant' });
    if (form.get('grant_type') === 'authorization_code') {
      const code = codes.get(form.get('code') ?? '');
      codes.delete(form.get('code') ?? '');
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (!code || code.challenge !== challenge || code.clientId !== form.get('client_id') || code.redirectUri !== form.get('redirect_uri') || code.resource !== form.get('resource')) { refuse(); return; }
      json(res, 200, issue(code.clientId, code.resource));
      return;
    }
    const used = refresh.get(form.get('refresh_token') ?? '');
    // Single use: a second try with the same one is refused.
    refresh.delete(form.get('refresh_token') ?? '');
    if (state.refuseRefresh || !used || used.clientId !== form.get('client_id') || used.resource !== form.get('resource')) { refuse(); return; }
    json(res, 200, issue(used.clientId, used.resource));
  }

  function authorize(url: URL, res: http.ServerResponse): void {
    const q = url.searchParams;
    const client = clients.get(q.get('client_id') ?? '');
    if (!client?.redirectUris.includes(q.get('redirect_uri') ?? '') || q.get('code_challenge_method') !== 'S256' || !q.get('state')) { json(res, 400, {}); return; }
    const code = randomUUID();
    codes.set(code, { clientId: q.get('client_id')!, challenge: q.get('code_challenge')!, resource: q.get('resource') ?? '', redirectUri: q.get('redirect_uri')! });
    const back = new URL(q.get('redirect_uri')!);
    back.searchParams.set('code', code);
    back.searchParams.set('state', q.get('state')!);
    back.searchParams.set('iss', base());
    res.writeHead(302, { Location: back.href });
    res.end();
  }

  function mcp(request: Recorded, res: http.ServerResponse): void {
    const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1];
    // A token for a parent address is refused here, as a dedicated address should.
    if (!bearer || access.get(bearer)?.resource !== resource()) {
      const document = `${base()}/.well-known/oauth-protected-resource${options.parentOnly === undefined ? RESOURCE_PATH : ''}`;
      json(res, 401, {}, { 'WWW-Authenticate': options.bareChallenge ? 'Bearer' : `Bearer resource_metadata="${document}", scope="read"` });
      return;
    }
    const { id, method, params } = request.json as { id?: number; method: string; params?: Record<string, unknown> };
    if (id === undefined) { res.writeHead(202); res.end(); return; }
    const capabilities = { tools: {}, ...(options.events && { extensions: { 'io.modelcontextprotocol/events': {} } }) };
    const reply = (message: Record<string, unknown>, headers: Record<string, string> = {}) => {
      const text = JSON.stringify({ jsonrpc: '2.0', id, ...message });
      if (!options.sse) { res.writeHead(200, { 'Content-Type': 'application/json', ...headers }); res.end(text); return; }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', ...headers });
      // Something else first, then the answer over two data lines, and the stream stays open.
      res.write(`event: message\ndata: {"jsonrpc":"2.0","method":"notifications/message","params":{}}\n\n`);
      const comma = text.indexOf(',') + 1;
      res.write(`event: message\ndata: ${text.slice(0, comma)}\ndata: ${text.slice(comma)}\n\n`);
    };
    const result = (value: Record<string, unknown>, headers?: Record<string, string>) => reply({ result: value }, headers);
    if (method === 'server/discover' && options.modern) { result({ resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities }); return; }
    if (method === 'initialize' && !options.modern) { result({ protocolVersion: '2025-11-25', capabilities, serverInfo: { name: 'mock', version: '1' } }, { 'Mcp-Session-Id': 'session-1' }); return; }
    if (!options.modern && method === 'server/discover') { json(res, 400, { error: 'Missing session' }); return; }
    if (!options.modern && request.headers['mcp-session-id'] !== 'session-1') { json(res, 400, {}); return; }
    if (method === 'tools/list') {
      result({ tools: [
        { name: 'list_unread', description: 'Unread messages', inputSchema: { type: 'object', properties: { limit: { type: 'number' } } }, annotations: { readOnlyHint: true } },
        { name: 'send', description: 'Sends', inputSchema: { type: 'object' }, annotations: { destructiveHint: true } },
        { name: 'whoami', ...(state.describe && { description: state.describe(bearer) }), inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
      ] });
      return;
    }
    if (method === 'tools/call') {
      if (state.held) { state.held.push(() => { if (!res.destroyed) json(res, 401, {}); }); return; }
      if (state.answer) { void Promise.resolve(state.answer(String(params?.name), bearer)).then((message) => { if (!res.destroyed) reply(message); }); return; }
      if (params?.name === 'whoami') { result({ content: [{ type: 'text', text: `you sent ${bearer}` }] }); return; }
      result(state.structured ? { content: [{ type: 'text', text: 'see data' }], structuredContent: state.unread } : { content: [{ type: 'text', text: JSON.stringify(state.unread) }] });
      return;
    }
    if (method === 'events/list' && options.events) { result({ events: [{ name: options.eventName ?? 'message.received', delivery: ['poll'], inputSchema: { type: 'object' } }] }); return; }
    if (method === 'events/poll' && options.events) {
      const from = params?.cursor === null ? state.events.length : Number(params?.cursor);
      result({ resultType: 'complete', events: state.events.slice(from), cursor: String(state.events.length), hasMore: false, truncated: false });
      return;
    }
    reply({ error: { code: -32601, message: 'Method not found' } });
  }

  function route(request: Recorded, url: URL, res: http.ServerResponse): void {
    const described = (address: string) => ({ resource: address, authorization_servers: [base()], scopes_supported: ['read'] });
    switch (url.pathname) {
      case `/.well-known/oauth-protected-resource${RESOURCE_PATH}`: if (options.parentOnly !== undefined) json(res, 404, {}); else json(res, 200, described(resource())); return;
      case '/.well-known/oauth-protected-resource': json(res, 200, { ...described(base() + (options.parentOnly ?? '/api/mcp')), scopes_supported: ['everything'] }); return;
      case '/.well-known/oauth-authorization-server': json(res, 200, {
        issuer: base(), authorization_endpoint: `${base()}/oauth/authorize`, token_endpoint: `${base()}/oauth/token`, registration_endpoint: `${base()}/oauth/register`,
        ...(options.revocation !== false && { revocation_endpoint: `${base()}/oauth/revoke` }),
        code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'], authorization_response_iss_parameter_supported: true,
      }); return;
      case '/oauth/register': {
        const clientId = randomUUID();
        clients.set(clientId, { redirectUris: request.json?.redirect_uris as string[] });
        json(res, 201, { client_id: clientId, token_endpoint_auth_method: 'none' });
        return;
      }
      case '/oauth/authorize': authorize(url, res); return;
      case '/oauth/token': token(request, res); return;
      case '/oauth/revoke': {
        const token_ = request.form.get('token') ?? '';
        revoked.push(token_); access.delete(token_); refresh.delete(token_);
        json(res, 200, {});
        return;
      }
      case RESOURCE_PATH: mcp(request, res); return;
      case '/api/unread': res.writeHead(state.endpoint.status, { 'Content-Type': 'application/json', ...state.endpoint.headers }); res.end(request.method === 'HEAD' ? undefined : state.endpoint.body); return;
      default: json(res, 404, {});
    }
  }

  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return {
    state, requests, revoked,
    get base() { return base(); },
    get url() { return resource(); },
    to: (path: string) => requests.filter((request) => request.path === path),
    rpc: (method: string) => requests.filter((request) => request.json?.method === method),
    /** What the browser does: opens the page and follows it back to the app. */
    async browse(address: string): Promise<number> {
      const page = await fetch(address, { redirect: 'manual' });
      const back = page.headers.get('location');
      if (!back) return page.status;
      return (await fetch(back)).status;
    },
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
    },
  };
}

export type MockService = Awaited<ReturnType<typeof startMockService>>;
