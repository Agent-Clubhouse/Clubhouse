/**
 * A Streamable HTTP MCP client for one signed-in server. It speaks the current
 * per-request protocol first and falls back to the `initialize` handshake, and
 * takes answers as JSON or as an event stream. The token is asked for on each
 * request and only ever goes in the Authorization header.
 */
import { isRecord } from '../../../shared/records';
import { RemoteMcpError } from './errors';
import type { RemoteHttp, RemoteResponse } from './http';
import type { Redactor } from './redact';

export interface RemoteTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  destructive: boolean;
}

export interface EventBatch { events: unknown[]; cursor: string | null; hasMore: boolean; nextPollMs?: number }

export interface McpClientDeps {
  http: RemoteHttp;
  url: string;
  /** A token to send. With `rejected`, the service just refused that one. Throws `sign_in_needed`. */
  authorize(rejected?: string): Promise<string>;
  /** The service refused a token that was just renewed. */
  onRefused(): Promise<void>;
}

type Outcome = { result: Record<string, unknown> } | { error: { code: number; message: string; data?: unknown } };
interface SendOptions { signal?: AbortSignal; maxBytes?: number; timeoutMs?: number; name?: string; schema?: Record<string, unknown>; args?: Record<string, unknown> }

export const EVENTS_EXTENSION = 'io.modelcontextprotocol/events';
const MODERN = '2026-07-28';
const LEGACY = '2025-11-25';
const UNSUPPORTED_VERSION = -32022;
const MAX_TOOLS = 200;
const MAX_PAGES = 20;
const MAX_SCHEMA_CHARS = 20_000;
const MAX_DESCRIPTION_CHARS = 2000;
const ANSWER_MAX_BYTES = 4 * 1024 * 1024;
const CLIENT_INFO = { name: 'clubhouse', version: '1' };

const isEventStream = (contentType: string | undefined): boolean => /^text\/event-stream\b/i.test(contentType ?? '');

/** The answer to request `id` in one JSON message; undefined when it is something else. */
export function rpcAnswer(text: string, id: number): Outcome | undefined {
  if (!text) return undefined;
  let message: unknown;
  try { message = JSON.parse(text); } catch {
    // telemetry-exempt: not JSON: the caller reports a missing answer
    return undefined;
  }
  if (!isRecord(message) || message.id !== id) return undefined;
  if (isRecord(message.result)) return { result: message.result };
  if (isRecord(message.error)) return { error: { code: Number(message.error.code), message: String(message.error.message ?? ''), data: message.error.data } };
  return undefined;
}

/**
 * Finds the answer to request `id` in an event stream as it arrives. Each piece
 * is read once and each event parsed once, so a service that sends a long
 * stream in tiny pieces can't make the app go over it again and again.
 */
export function streamAnswer(id: number) {
  let line: string[] = [];
  let data: string[] = [];
  let afterReturn = false;
  let answer: Outcome | undefined;

  function endLine(): void {
    const text = line.join('');
    line = [];
    if (text.startsWith('data:')) { data.push(text.slice(5).replace(/^ /, '')); return; }
    if (text || !data.length) return;
    answer ??= rpcAnswer(data.join('\n'), id);
    data = [];
  }

  return {
    /** The next piece of text. True once the answer is there. */
    push(piece: string): boolean {
      if (answer || !piece) return !!answer;
      // The second half of a line end split between two pieces.
      let from = afterReturn && piece.startsWith('\n') ? 1 : 0;
      afterReturn = piece.endsWith('\r');
      const ends = /\r\n|\n|\r/g;
      ends.lastIndex = from;
      for (let end = ends.exec(piece); end; end = ends.exec(piece)) {
        line.push(piece.slice(from, end.index));
        from = ends.lastIndex;
        endLine();
        if (answer) return true;
      }
      if (from < piece.length) line.push(piece.slice(from));
      return false;
    },
    /** The stream ended: an event without its closing blank line still counts. */
    finish(): Outcome | undefined {
      if (!answer) { endLine(); endLine(); }
      return answer;
    },
  };
}

/** A value as an HTTP header, encoded where plain ASCII can't carry it. */
export function headerValue(value: string): string {
  const plain = /^[\x21-\x7E]([\x20-\x7E]*[\x21-\x7E])?$/.test(value) && !(value.startsWith('=?base64?') && value.endsWith('?='));
  return plain ? value : `=?base64?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

/** `Mcp-Param-*` headers for arguments the schema marks with `x-mcp-header`. */
function paramHeaders(schema: Record<string, unknown> | undefined, args: Record<string, unknown> | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!isRecord(schema?.properties) || !args) return headers;
  for (const [key, property] of Object.entries(schema.properties)) {
    const name = isRecord(property) ? property['x-mcp-header'] : undefined;
    const value = args[key];
    if (typeof name !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(name) || !['string', 'number', 'boolean'].includes(typeof value)) continue;
    headers[`Mcp-Param-${name}`] = headerValue(String(value));
  }
  return headers;
}

function retryAfterMs(response: RemoteResponse): number | undefined {
  const seconds = Number(response.headers['retry-after']);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 3600) * 1000 : undefined;
}

/** What a failed status means to the caller. */
export function statusError(response: RemoteResponse): RemoteMcpError {
  const { status } = response;
  if (status === 403) return new RemoteMcpError('http', 'The service doesn’t allow this with the current sign-in. Check the scopes, then reconnect.', { status });
  return new RemoteMcpError('http', undefined, { status, ...(retryAfterMs(response) !== undefined && { retryAfterMs: retryAfterMs(response) }) });
}

/** One listed tool, with tokens taken out of what the service wrote. The names of our own fields stay as they are. */
function toolOf(value: unknown, redact: Pick<Redactor, 'text' | 'data'>): RemoteTool | undefined {
  if (!isRecord(value) || typeof value.name !== 'string' || !value.name || value.name.length > 128) return undefined;
  const schema = isRecord(value.inputSchema) && value.inputSchema.type === 'object' && JSON.stringify(value.inputSchema).length <= MAX_SCHEMA_CHARS ? value.inputSchema : { type: 'object' };
  const hints = isRecord(value.annotations) ? value.annotations : {};
  return {
    name: redact.text(value.name),
    // Before the cut: half a token would no longer be found.
    description: typeof value.description === 'string' ? redact.text(value.description).slice(0, MAX_DESCRIPTION_CHARS) : '',
    inputSchema: redact.data(schema) as Record<string, unknown>,
    readOnly: hints.readOnlyHint === true && hints.destructiveHint !== true,
    destructive: hints.destructiveHint === true,
  };
}

export function createMcpClient({ http, url, authorize, onRefused }: McpClientDeps) {
  let nextId = 1;
  let session: { version: string; modern: boolean; id?: string; events: boolean } | undefined;
  let connecting: Promise<void> | undefined;
  let eventTypes: Array<{ name: string; inputSchema: Record<string, unknown> }> | undefined;

  /** One authorized request, renewing the token once if the service refuses it. */
  async function authorized(request: (token: string) => Promise<RemoteResponse>): Promise<RemoteResponse> {
    const token = await authorize();
    const response = await request(token);
    if (response.status !== 401) return response;
    const again = await request(await authorize(token));
    if (again.status !== 401) return again;
    await onRefused();
    throw new RemoteMcpError('sign_in_needed');
  }

  async function post(method: string, params: Record<string, unknown>, as: { version?: string; modern: boolean; sessionId?: string }, options: SendOptions = {}): Promise<{ response: RemoteResponse; outcome?: Outcome }> {
    const id = nextId++;
    const body = JSON.stringify({
      jsonrpc: '2.0', id, method,
      params: as.modern ? { ...params, _meta: {
        'io.modelcontextprotocol/protocolVersion': as.version,
        'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
        'io.modelcontextprotocol/clientCapabilities': { extensions: { [EVENTS_EXTENSION]: {} } },
      } } : params,
    });
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Mcp-Method': method,
      ...(options.name !== undefined && { 'Mcp-Name': headerValue(options.name) }),
      ...(as.modern && paramHeaders(options.schema, options.args)),
      ...(as.version && { 'MCP-Protocol-Version': as.version }),
      ...(as.sessionId && { 'Mcp-Session-Id': as.sessionId }),
    };
    let stream = streamAnswer(id);
    const response = await authorized((token) => {
      // A retry is another stream.
      stream = streamAnswer(id);
      return http({
        url, method: 'POST', headers: { ...headers, Authorization: `Bearer ${token}` }, body,
        maxBytes: options.maxBytes ?? ANSWER_MAX_BYTES, timeoutMs: options.timeoutMs, signal: options.signal,
        complete: stream.push,
      });
    });
    return { response, outcome: isEventStream(response.headers['content-type']) ? stream.finish() : rpcAnswer(response.body, id) };
  }

  const hasEvents = (result: Record<string, unknown>): boolean => {
    const capabilities = isRecord(result.capabilities) ? result.capabilities : {};
    return [capabilities.extensions, capabilities.experimental].some((group) => isRecord(group) && isRecord(group[EVENTS_EXTENSION]));
  };

  async function open(): Promise<void> {
    const found = await post('server/discover', {}, { version: MODERN, modern: true });
    if (found.outcome && 'result' in found.outcome && found.response.status < 300) {
      session = { version: MODERN, modern: true, events: hasEvents(found.outcome.result) };
      return;
    }
    const refusal = found.outcome && 'error' in found.outcome ? found.outcome.error : undefined;
    const supported = refusal?.code === UNSUPPORTED_VERSION && isRecord(refusal.data) && Array.isArray(refusal.data.supported) ? refusal.data.supported.map(String) : undefined;
    if (supported && !supported.some((version) => /^\d{4}-\d\d-\d\d$/.test(version) && version <= LEGACY)) throw new RemoteMcpError('protocol', 'This service uses a version of MCP that Clubhouse doesn’t support yet.');
    if (found.response.status === 429 || found.response.status >= 500) {
      // Only a server that doesn't know the request falls through to the handshake.
      if (found.response.status !== 501) throw statusError(found.response);
    }

    const { response, outcome } = await post('initialize', { protocolVersion: LEGACY, capabilities: {}, clientInfo: CLIENT_INFO }, { modern: false });
    if (!outcome || !('result' in outcome)) throw response.status >= 300 ? statusError(response) : new RemoteMcpError('protocol');
    const version = typeof outcome.result.protocolVersion === 'string' && /^\d{4}-\d\d-\d\d$/.test(outcome.result.protocolVersion) ? outcome.result.protocolVersion : LEGACY;
    const id = response.headers['mcp-session-id'];
    session = { version, modern: false, events: hasEvents(outcome.result), ...(id && /^[\x21-\x7E]{1,1024}$/.test(id) && { id }) };
    await authorized((token) => http({
      url, method: 'POST',
      headers: {
        'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': version,
        ...(session?.id && { 'Mcp-Session-Id': session.id }), Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      complete: () => true,
    }));
  }

  const connect = (): Promise<void> => {
    if (session) return Promise.resolve();
    connecting ??= open().finally(() => { connecting = undefined; });
    return connecting;
  };

  async function send(method: string, params: Record<string, unknown>, options: SendOptions = {}): Promise<Outcome> {
    for (let attempt = 0; ; attempt++) {
      await connect();
      const current = session;
      if (!current) throw new RemoteMcpError('protocol');
      const { response, outcome } = await post(method, params, { version: current.version, modern: current.modern, sessionId: current.id }, options);
      // The service forgot the session: open another, once.
      if (response.status === 404 && current.id && attempt === 0) {
        if (session === current) session = undefined;
        continue;
      }
      if (outcome) {
        if ('result' in outcome && outcome.result.resultType !== undefined && outcome.result.resultType !== 'complete') {
          throw new RemoteMcpError('protocol', 'The service asked for more input, which Clubhouse can’t give it.');
        }
        return outcome;
      }
      throw response.status >= 300 ? statusError(response) : new RemoteMcpError('protocol');
    }
  }

  async function resultOf(method: string, params: Record<string, unknown>, options?: SendOptions): Promise<Record<string, unknown>> {
    const outcome = await send(method, params, options);
    if ('result' in outcome) return outcome.result;
    throw new RemoteMcpError('http', undefined, { rpcCode: outcome.error.code });
  }

  async function pages(method: string, key: string): Promise<unknown[]> {
    const items: unknown[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES && items.length < MAX_TOOLS; page++) {
      const result = await resultOf(method, cursor ? { cursor } : {});
      if (Array.isArray(result[key])) items.push(...result[key]);
      if (typeof result.nextCursor !== 'string' || !result.nextCursor) break;
      cursor = result.nextCursor;
    }
    return items.slice(0, MAX_TOOLS);
  }

  return {
    /** Never holds a token: the list is kept in a plain file and shown to the agent. */
    async listTools(redact: Pick<Redactor, 'text' | 'data'>): Promise<RemoteTool[]> {
      const tools = (await pages('tools/list', 'tools')).map((tool) => toolOf(tool, redact)).filter((tool): tool is RemoteTool => !!tool);
      return tools.filter((tool, index) => tools.findIndex((other) => other.name === tool.name) === index);
    },
    /** The raw outcome: a service's refusal is the agent's to read. */
    callTool: (tool: Pick<RemoteTool, 'name' | 'inputSchema'>, args: Record<string, unknown>, options: Pick<SendOptions, 'signal' | 'maxBytes' | 'timeoutMs'> = {}) =>
      send('tools/call', { name: tool.name, arguments: args }, { ...options, name: tool.name, schema: tool.inputSchema, args }),
    /** Events this server lets a client poll for; empty when it doesn't advertise them. */
    async pollableEvents(): Promise<Array<{ name: string; inputSchema: Record<string, unknown> }>> {
      await connect();
      if (!session?.events) return [];
      eventTypes ??= (await pages('events/list', 'events')).flatMap((event) =>
        isRecord(event) && typeof event.name === 'string' && Array.isArray(event.delivery) && event.delivery.includes('poll')
          ? [{ name: event.name, inputSchema: isRecord(event.inputSchema) ? event.inputSchema : {} }] : []);
      return eventTypes;
    },
    async pollEvents(event: { name: string; inputSchema: Record<string, unknown> }, args: Record<string, unknown>, cursor: string | null, options: Pick<SendOptions, 'signal' | 'maxBytes'>): Promise<EventBatch> {
      const result = await resultOf('events/poll', { name: event.name, arguments: args, cursor, maxEvents: 50 }, { ...options, name: event.name, schema: event.inputSchema, args });
      if (!Array.isArray(result.events)) throw new RemoteMcpError('protocol');
      const next = Number(result.nextPollMs);
      return {
        events: result.events.slice(0, 200),
        cursor: typeof result.cursor === 'string' ? result.cursor.slice(0, 4096) : null,
        hasMore: result.hasMore === true,
        ...(Number.isFinite(next) && next > 0 && { nextPollMs: Math.min(next, 60 * 60 * 1000) }),
      };
    },
    authorized,
  };
}

export type McpClient = ReturnType<typeof createMcpClient>;
