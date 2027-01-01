import { errorText } from '../../../shared/error-text';
import { LogRedactor } from '../../../shared/log-redaction';
/**
 * Bridge Server — HTTP server on localhost that handles MCP JSON-RPC
 * requests from bridge scripts. Shares its listener lifecycle with hook-server.ts.
 */

import type * as http from 'http';
import { answer, createLoopbackHttpServer, readLoopbackBody } from '../loopback-http-server';
import { randomUUID } from 'crypto';
import { scratchInstructions } from '../agent-scratch';
import { appLog } from '../log-service';
import { getAgentNonce, agentRegistry } from '../agent-registry';
import { getScopedToolList, forgetAgentToolList, callTool, parseToolName, buildToolKey, isGlobalTool, refusalReasonOf, agentsWiredTo } from './tool-registry';
import { bindingManager } from './binding-manager';
import { onOrchestrationGateChange } from './orchestration-gate';
import { onRemoteToolsChange } from '../remote-mcp/tool-source';
import { emitAgentMcpConnected } from './connection-events';
import { broadcastToAllWindows } from '../../util/ipc-broadcast';
import { nonceMatches } from '../../util/nonce-match';
import { IPC } from '../../../shared/ipc-channels';
import type { JsonRpcRequest, JsonRpcResponse } from './types';
import type { AgentMcpConnection } from '../../../shared/types';
import { recordMcpToolCall } from '../../telemetry/agent-signals';
import { recordToolsList } from '../../telemetry/feature-events';
import { trackOperation } from '../main-stall-monitor';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import { sanitizeGeminiToolSchema } from './gemini-tool-schema';

const MAX_BODY_SIZE = 1024 * 1024; // 1MB
const MCP_PROTOCOL_VERSION = '2024-11-05';

/** Active SSE connections keyed by agentId. */
const sseConnections = new Map<string, Set<http.ServerResponse>>();

/**
 * Streamable HTTP sessions (#2240): `Mcp-Session-Id` → its agent and open
 * GET streams. Issued on initialize. A client that gets one (Copilot's rmcp)
 * echoes it, opens `GET /mcp/:agentId` for server notifications and DELETEs
 * it when done. The stdio bridge script ignores it and uses /events. The
 * session id is never a credential: every request still needs the nonce.
 */
const mcpSessions = new Map<string, { agentId: string; nonce: string; streams: Set<http.ServerResponse> }>();

/**
 * Sessions kept per agent. The stdio bridge script never sends DELETE, so
 * the oldest session (and its streams) is evicted past this.
 */
export const MAX_SESSIONS_PER_AGENT = 8;

const SESSION_HEADER = 'mcp-session-id';

/**
 * When each agent last finished the MCP handshake, and how many tools it was
 * last given. Agent details compares connectedAt with the agent's spawn time,
 * so an entry from an earlier run doesn't count as connected (#2093).
 */
const agentConnections = new Map<string, AgentMcpConnection>();
/** Auth identity stays inside main; no nonce is part of a display result. */
const connectionNonces = new Map<string, string>();

export function getAgentConnection(agentId: string): AgentMcpConnection | null {
  return agentConnections.get(agentId) ?? null;
}

/** A handshake belongs to this registered run only while its auth identity still matches. */
export function getCurrentAgentConnection(agentId: string): AgentMcpConnection | null {
  const nonce = getAgentNonce(agentId);
  return nonce && connectionNonces.get(agentId) === nonce ? getAgentConnection(agentId) : null;
}

function setAgentConnection(agentId: string, connection: AgentMcpConnection, admittedNonce: string): boolean {
  if (getAgentNonce(agentId) !== admittedNonce) return false;
  connectionNonces.set(agentId, admittedNonce);
  const previous = agentConnections.get(agentId);
  agentConnections.set(agentId, connection);
  if (previous?.connectedAt !== connection.connectedAt || previous?.toolCount !== connection.toolCount) {
    broadcastToAllWindows(IPC.MCP_BINDING.AGENT_CONNECTION_CHANGED, agentId);
  }
  return true;
}

let startGeneration = 0;
let readyPromise: Promise<number> | null = null;

export function getPort(): number {
  return loopbackServer.getPort();
}

export function waitReady(): Promise<number> {
  return readyPromise ?? loopbackServer.waitReady();
}

/** The header carrying the agent's nonce on every request. */
export const NONCE_HEADER = 'X-Clubhouse-Nonce';

/**
 * An agent's MCP endpoint (Streamable HTTP: POST JSON-RPC, JSON replies).
 * The stdio bridge script proxies to it; agents that take HTTP MCP servers
 * (Copilot, #2240) connect to it directly with {@link NONCE_HEADER}.
 */
export function agentEndpointUrl(port: number, agentId: string): string {
  return `http://127.0.0.1:${port}/mcp/${agentId}`;
}

/** Parse route: /mcp/:agentId or /mcp/:agentId/:action */
function parseRoute(url: string): { agentId: string; action: string } | null {
  if (!url.startsWith('/mcp/')) return null;
  const [agentId, ...action] = url.slice('/mcp/'.length).split('/');
  return agentId ? { agentId, action: action.join('/') } : null;
}

function validateNonce(agentId: string, req: http.IncomingMessage, expectedNonce: string | undefined): boolean {
  const receivedNonce = req.headers[NONCE_HEADER.toLowerCase()] as string | undefined;
  if (expectedNonce && nonceMatches(receivedNonce, expectedNonce)) return true;
  appLog('core:mcp', 'warn', expectedNonce ? 'Rejected MCP request with invalid nonce' : 'Rejected MCP request — no nonce registered for agent', { meta: { agentId } });
  return false;
}

function jsonResponse(res: http.ServerResponse, statusCode: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(json),
  });
  res.end(json);
}

function jsonRpcSuccess(id: number | string | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id: number | string | null, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

/** Handle MCP initialize handshake. */
function handleInitialize(agentId: string, id: number | string | null): JsonRpcResponse {
  return jsonRpcSuccess(id, {
    protocolVersion: MCP_PROTOCOL_VERSION,
    instructions: scratchInstructions(agentId),
    capabilities: {
      tools: { listChanged: true },
    },
    serverInfo: {
      name: 'clubhouse',
      version: '1.0.0',
    },
  });
}

/** Handle tools/list request. */
function handleToolsList(agentId: string, id: number | string | null, admittedNonce: string): JsonRpcResponse {
  const provider = providerDescriptor(agentRegistry.get(agentId)?.orchestrator);
  const nameLimit = provider?.mcpToolNameLimit;
  const scoped = getScopedToolList(agentId);
  // The agent reaches a connection whose tools aren't listed with call_wire_tool.
  const listed = nameLimit === undefined ? scoped : scoped.filter(tool => tool.name.length <= nameLimit);
  const tools = provider?.sanitizeGeminiToolSchema === true
    ? listed.map(tool => ({ ...tool, inputSchema: sanitizeGeminiToolSchema(tool.inputSchema) }))
    : listed;
  // §12 H8: an empty list here is the "tools missing until canvas renders" bug (#1544).
  recordToolsList(tools.length);
  const conn = getCurrentAgentConnection(agentId);
  if (!setAgentConnection(agentId, { connectedAt: conn?.connectedAt ?? Date.now(), toolCount: tools.length }, admittedNonce)) return jsonRpcError(id, -32000, 'Agent registration changed. Retry from the current run.');
  return jsonRpcSuccess(id, { tools });
}

/** Handle tools/call request. */
async function handleToolsCall(
  agentId: string,
  id: number | string | null,
  params: Record<string, unknown>,
): Promise<JsonRpcResponse> {
  const toolName = params.name as string;
  const args = (params.arguments as Record<string, unknown>) || {};

  if (!toolName) {
    return jsonRpcError(id, -32602, 'Missing tool name');
  }

  const logRedactor = new LogRedactor();
  logRedactor.remember(args, true);
  const callStartMs = Date.now();
  const isGlobal = isGlobalTool(toolName);
  try {
    const result = await trackOperation(`mcp ${toolName}`, () => callTool(agentId, toolName, args));
    recordMcpToolCall(toolName, callStartMs, result.isError ? 'tool_error' : 'ok', isGlobal, {
      agentId,
      refusal: refusalReasonOf(result),
    });
    // Success is covered by the mcp.tool_call span; only errors are logged.
    if (result.isError) {
      const detail = result.content?.find(c => c.type === 'text')?.text;
      appLog('core:mcp', 'warn', 'Tool call returned error', {
        meta: { agentId, toolName, ...(detail && { errorDetail: logRedactor.text(detail) }) },
      });
    }

    // Broadcast tool activity for wire animation (even on error — the agent tried)
    const parsed = parseToolName(toolName);
    if (parsed) {
      const bindings = bindingManager.getBindingsForAgent(agentId);
      const binding = bindings.find(b => {
        const expectedPrefix = b.targetKind === 'agent' ? 'clubhouse'
          : b.targetKind === 'group-project' ? 'group'
          : b.targetKind;
        return expectedPrefix === parsed.prefix && buildToolKey(b) === parsed.toolKey;
      });
      if (binding) {
        // read_output pulls data FROM the target → reverse direction
        const direction = parsed.suffix === 'read_output' ? 'reverse' : 'forward';
        broadcastToAllWindows(IPC.MCP_BINDING.TOOL_ACTIVITY, {
          sourceAgentId: agentId,
          targetId: binding.targetId,
          direction,
          toolSuffix: parsed.suffix,
          timestamp: Date.now(),
        });
      }
    }

    return jsonRpcSuccess(id, result);
  } catch (err) {
    // telemetry-exempt: recordMcpToolCall below records the 'threw' clubhouse.mcp.tool_call span; the redacted error is logged and returned as a JSON-RPC error
    recordMcpToolCall(toolName, callStartMs, 'threw', isGlobal, { agentId });
    appLog('core:mcp', 'error', 'Tool call threw exception', {
      meta: { agentId, toolName, error: logRedactor.text(errorText(err)) },
    });
    return jsonRpcError(id, -32000, errorText(err));
  }
}

/**
 * Handle SSE connection for tool list change notifications. The stdio
 * bridge's /events stream starts with a `ping` event; a Streamable HTTP
 * session's stream (`sessionId`) starts with an SSE comment instead, since
 * its client reads every event's data as a JSON-RPC message.
 */
function handleSSE(agentId: string, res: http.ServerResponse, sessionId?: string): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    ...(sessionId && { 'Mcp-Session-Id': sessionId }),
  });

  res.write(sessionId ? ': ping\n\n' : 'event: ping\ndata: {}\n\n');
  const session = sessionId ? mcpSessions.get(sessionId) : undefined;
  session?.streams.add(res);

  let connections = sseConnections.get(agentId);
  if (!connections) {
    connections = new Set();
    sseConnections.set(agentId, connections);
  }
  connections.add(res);

  res.on('close', () => {
    session?.streams.delete(res);
    const conns = sseConnections.get(agentId);
    if (conns) {
      conns.delete(res);
      if (conns.size === 0) sseConnections.delete(agentId);
    }
  });
}

/** Send tools/list_changed notification to an agent's SSE connections. */
function notifyToolsChanged(agentId: string): void {
  const connections = sseConnections.get(agentId);
  if (!connections || connections.size === 0) return;

  const notification = JSON.stringify({
    jsonrpc: '2.0',
    method: 'notifications/tools/list_changed',
  });

  for (const res of connections) {
    // A stream ended by DELETE or eviction may still be in the set until its close event.
    if (res.writableEnded || res.destroyed) continue;
    try {
      res.write(`data: ${notification}\n\n`);
    } catch {
      // telemetry-exempt: connection dead — will be cleaned up on close event
    }
  }
}

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  let route: ReturnType<typeof parseRoute> = null;
  let requestId: JsonRpcRequest['id'];
  try {
    route = parseRoute(req.url || '');
    if (!route) return answer(res, 404);

    const { agentId, action } = route;

    const admittedNonce = getAgentNonce(agentId);
    if (!validateNonce(agentId, req, admittedNonce)) return answer(res, 403);
    // SSE endpoint for the stdio bridge script.
    if (req.method === 'GET' && action === 'events') {
      handleSSE(agentId, res);
      return;
    }
    if (action !== '' && req.method !== 'POST') return answer(res, 405);

    // Streamable HTTP session: a request that names one must name a live
    // session of this agent (404 tells the client to initialize again).
    const sessionHeader = req.headers[SESSION_HEADER];
    const sessionId = typeof sessionHeader === 'string' ? sessionHeader : undefined;
    const session = sessionId ? mcpSessions.get(sessionId) : undefined;
    // Another agent's session: 404, and leave it alone.
    if (sessionId && session?.agentId !== agentId) return answer(res, 404);
    if (session && session.nonce !== admittedNonce) {
      // This agent's session, issued under an earlier nonce: the agent restarted.
      endSession(sessionId!);
      return answer(res, 404);
    }

    // Server-to-client stream (tools/list_changed) for a session.
    if (req.method === 'GET') {
      if (!sessionId || !String(req.headers.accept ?? '').includes('text/event-stream')) {
        return answer(res, sessionId ? 406 : 400);
      }
      handleSSE(agentId, res, sessionId);
      return;
    }

    // The client ends its session.
    if (req.method === 'DELETE') {
      if (!sessionId || !session) return answer(res, 400);
      endSession(sessionId);
      return answer(res, 200);
    }

    if (req.method !== 'POST') return answer(res, 405);

    const body = await readLoopbackBody(req, res, MAX_BODY_SIZE);
    if (body === null) return;
    // Body delivery is asynchronous. A request from a replaced/untracked run
    // must never acquire the replacement's scope, session or handshake evidence.
    const stillAdmitted = () => !!admittedNonce && getAgentNonce(agentId) === admittedNonce
      && (!sessionId || mcpSessions.get(sessionId) === session && session?.nonce === admittedNonce);
    if (!stillAdmitted()) return answer(res, 403);

    let rpcRequest: JsonRpcRequest;
    try {
      rpcRequest = JSON.parse(body);
    } catch {
      // telemetry-exempt: malformed client body, answered with a JSON-RPC parse error
      jsonResponse(res, 200, jsonRpcError(null, -32700, 'Parse error'));
      return;
    }
    // Batches (arrays) and other non-objects aren't requests this server takes.
    if (!rpcRequest || typeof rpcRequest !== 'object' || Array.isArray(rpcRequest)) {
      jsonResponse(res, 200, jsonRpcError(null, -32600, Array.isArray(rpcRequest) ? 'Invalid Request: batches are not supported' : 'Invalid Request'));
      return;
    }

    const { method, id, params } = rpcRequest;
    if (id !== undefined) requestId = id;

    // Notifications and client responses carry no id: 202, no body.
    if (id === undefined || id === null || typeof method !== 'string') {
      if (method === 'notifications/initialized') {
        appLog('core:mcp', 'info', 'Agent MCP connection initialized', { meta: { agentId } });
        if (!setAgentConnection(agentId, { connectedAt: Date.now(), toolCount: null }, admittedNonce!)) return answer(res, 403);
        emitAgentMcpConnected(agentId);
      }
      return answer(res, 202);
    }

    let response: JsonRpcResponse;

    switch (method) {
      case 'initialize': {
        const newSessionId = randomUUID();
        mcpSessions.set(newSessionId, { agentId, nonce: admittedNonce!, streams: new Set() });
        evictOldSessions(agentId);
        res.setHeader('Mcp-Session-Id', newSessionId);
        response = handleInitialize(agentId, id);
        break;
      }
      case 'tools/list':
        response = handleToolsList(agentId, id, admittedNonce!);
        break;
      case 'tools/call':
        response = await handleToolsCall(agentId, id, (params || {}) as Record<string, unknown>);
        break;
      default:
        response = jsonRpcError(id, -32601, `Method not found: ${method}`);
    }

    if (!stillAdmitted()) return answer(res, 403);
    jsonResponse(res, 200, response);
  } catch {
    // telemetry-exempt: transport failures are reported through core:mcp below.
    // Never log the raw URL, headers, body or exception: they can carry credentials.
    appLog('core:mcp', 'error', 'Unexpected MCP request failure', {
      meta: { agentId: route?.agentId, method: req.method, route: route ? '/mcp/:agentId/:action' : 'unmatched' },
    });
    if (res.writableEnded || res.destroyed) return;
    try {
      if (!res.headersSent) {
        if (requestId !== undefined) {
          jsonResponse(res, 200, jsonRpcError(requestId, -32603, 'Internal error'));
        } else {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('Internal error');
        }
      } else {
        res.end();
      }
    } catch {
      // telemetry-exempt: the request failure was reported above; the socket is unusable.
      res.destroy();
    }
  }
}

/**
 * Forget a session and close its streams. They leave sseConnections now,
 * not on their close event, so no notification is written after end.
 */
function endSession(sessionId: string): void {
  const session = mcpSessions.get(sessionId);
  if (!session) return;
  mcpSessions.delete(sessionId);
  const conns = sseConnections.get(session.agentId);
  for (const stream of session.streams) {
    conns?.delete(stream);
    try { stream.end(); } catch { /* telemetry-exempt: the stream is already gone */ }
  }
  if (conns && conns.size === 0) sseConnections.delete(session.agentId);
}

/** End every session of an agent (its nonce changed or it was untracked). */
function endAgentSessions(agentId: string): void {
  for (const [id, session] of [...mcpSessions]) {
    if (session.agentId === agentId) endSession(id);
  }
}

/** Keep at most MAX_SESSIONS_PER_AGENT for the agent, ending the oldest. */
function evictOldSessions(agentId: string): void {
  const ids = [...mcpSessions].filter(([, s]) => s.agentId === agentId).map(([id]) => id);
  for (const id of ids.slice(0, Math.max(0, ids.length - MAX_SESSIONS_PER_AGENT))) endSession(id);
}

/** Open Streamable HTTP sessions per agent, for tests. */
export function _sessionCountForTesting(agentId: string): number {
  return [...mcpSessions.values()].filter((s) => s.agentId === agentId).length;
}

let subscriptions: Array<() => void> = [];

/** Drop the change subscriptions, so a restart doesn't notify each change twice. */
function unsubscribeAll(): void {
  for (const unsubscribe of subscriptions) unsubscribe();
  subscriptions = [];
}

const loopbackServer = createLoopbackHttpServer({
  name: 'MCP bridge server',
  addressError: 'Failed to get MCP bridge server address',
  replacePendingStart: true,
  handleRequest,
  onError: (_error, req) => {
    // Never log raw transport errors or credentials.
    appLog('core:mcp', 'error', 'Unexpected MCP request failure', {
      meta: { method: req.method, route: 'unmatched' },
    });
  },
  onListening: (port) => {
    appLog('core:mcp', 'info', `MCP bridge server listening on 127.0.0.1:${port}`, {
      meta: { port },
    });
  },
  onAddressError: (err) => { appLog('core:mcp', 'error', err.message); },
  onServerError: (err) => {
    appLog('core:mcp', 'error', 'MCP bridge server error', {
      meta: { error: err.message, stack: err.stack },
    });
  },
});

export function start(beforeStart?: () => Promise<void>): Promise<number> {
  const gen = ++startGeneration;
  // A retry after a failed start: the last attempt's subscriptions go first.
  unsubscribeAll();
  const run = async (): Promise<number> => {
    if (beforeStart) await beforeStart();
    if (gen !== startGeneration) throw new Error('MCP bridge server stopped before listening');
    // Subscribe to binding changes to notify agents
    subscriptions.push(bindingManager.onChange((agentId) => notifyToolsChanged(agentId)));
    // Turning orchestration on or off adds or removes the orchestration tools (#2228).
    subscriptions.push(onOrchestrationGateChange(notifyToolsChanged));
    // Signing in to a remote server, or out of it, changes that agent's list. The Dispatcher's chat is told of the Dispatcher's too.
    subscriptions.push(onRemoteToolsChange(notifyToolsChanged));
    // A new nonce or an untracked agent invalidates its sessions, and wakes or
    // sleeps it as a wire target: the agents wired to it have a new tool list (#2564).
    subscriptions.push(agentRegistry.onAuthChange((agentId) => {
      endAgentSessions(agentId);
      if (!getAgentNonce(agentId)) {
        const wasConnected = agentConnections.delete(agentId);
        connectionNonces.delete(agentId);
        forgetAgentToolList(agentId);
        if (wasConnected) broadcastToAllWindows(IPC.MCP_BINDING.AGENT_CONNECTION_CHANGED, agentId);
      }
      for (const boundAgentId of agentsWiredTo(agentId)) notifyToolsChanged(boundAgentId);
    }));

    return loopbackServer.start();
  };
  const promise = run();
  readyPromise = promise;
  // Clear readyPromise if this attempt fails before stop() is called.
  promise.catch(() => {
    if (readyPromise === promise) readyPromise = null;
  });
  return promise;
}

export function stop(): void {
  startGeneration += 1;
  readyPromise = null;
  unsubscribeAll();

  // Close all SSE connections
  for (const connections of sseConnections.values()) {
    for (const res of connections) {
      try { res.end(); } catch { /* telemetry-exempt: best-effort close of an SSE stream during shutdown */ }
    }
  }
  sseConnections.clear();
  mcpSessions.clear();
  const connectedAgents = [...agentConnections.keys()];
  agentConnections.clear();
  connectionNonces.clear();
  for (const agentId of connectedAgents) {
    broadcastToAllWindows(IPC.MCP_BINDING.AGENT_CONNECTION_CHANGED, agentId);
  }

  const wasStarted = loopbackServer.isStarted();
  loopbackServer.stop();
  if (wasStarted) appLog('core:mcp', 'info', 'MCP bridge server stopped');
}
