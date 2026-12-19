import { LogRedactor } from '../../../shared/log-redaction';
import { isInstallationTool, parseInstallationCall } from '../mcp-installations/review';
/**
 * Bridge Server — HTTP server on localhost that handles MCP JSON-RPC
 * requests from bridge scripts. Same lifecycle pattern as hook-server.ts.
 */

import * as http from 'http';
import { randomUUID } from 'crypto';
import { appLog } from '../log-service';
import { getAgentNonce, agentRegistry } from '../agent-registry';
import { getScopedToolList, forgetAgentToolList, callTool, parseToolName, buildToolKey, isGlobalTool, refusalReasonOf, agentsWiredTo } from './tool-registry';
import { bindingManager } from './binding-manager';
import { onOrchestrationGateChange } from './orchestration-gate';
import { emitAgentMcpConnected } from './connection-events';
import { broadcastToAllWindows } from '../../util/ipc-broadcast';
import { nonceMatches } from '../../util/nonce-match';
import { IPC } from '../../../shared/ipc-channels';
import type { JsonRpcRequest, JsonRpcResponse } from './types';
import type { AgentMcpConnection } from '../../../shared/types';
import { recordMcpToolCall } from '../../telemetry/agent-signals';
import { recordToolsList } from '../../telemetry/feature-events';
import { trackOperation } from '../main-stall-monitor';
import { ANTIGRAVITY_PROVIDER_ID } from '../../../shared/providers/antigravity';
import { sanitizeGeminiToolSchema } from './gemini-tool-schema';

const MAX_BODY_SIZE = 1024 * 1024; // 1MB
const MCP_PROTOCOL_VERSION = '2024-11-05';

let server: http.Server | null = null;
let serverPort = 0;
let readyPromise: Promise<number> | null = null;

/**
 * One start's readiness. A stop or a newer start rejects the one it replaces,
 * so nobody waits on it forever, and a replaced start's listen or error
 * callback never publishes a port or settles the newer one.
 */
interface Readiness {
  promise: Promise<number> | null;
  reject: (err: Error) => void;
  settled: boolean;
}
let readiness: Readiness | null = null;

function replaceReadiness(why: string): void {
  const replaced = readiness;
  readiness = null;
  if (!replaced || replaced.settled) return;
  replaced.settled = true;
  // It may have no waiter left: this rejection is never an unhandled one.
  replaced.promise?.catch((): undefined => undefined);
  replaced.reject(new Error(why));
}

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

export function getPort(): number {
  return serverPort;
}

export function waitReady(): Promise<number> {
  if (serverPort > 0) return Promise.resolve(serverPort);
  if (readyPromise) return readyPromise;
  return Promise.reject(new Error('MCP bridge server not started'));
}

function readBody(req: http.IncomingMessage, res: http.ServerResponse): Promise<string | null> {
  return new Promise((resolve) => {
    // Collect raw Buffers and decode once at the end — `body += chunk` would
    // decode each chunk separately and corrupt multi-byte UTF-8 characters
    // split across chunk boundaries.
    const chunks: Buffer[] = [];
    let bodySize = 0;
    let settled = false;
    const finish = (body: string | null) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('aborted', onFailure);
      req.removeListener('close', onFailure);
      // Keep the guarded error listener: destroy() can emit an error after abort.
      resolve(body);
    };
    const onFailure = () => finish(null);
    const onEnd = () => finish(Buffer.concat(chunks).toString('utf8'));
    const onData = (chunk: Buffer) => {
      if (settled) return;
      bodySize += chunk.length;
      if (bodySize > MAX_BODY_SIZE) {
        res.writeHead(413);
        res.end();
        finish(null);
        req.destroy();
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
  const rest = url.slice('/mcp/'.length);
  const parts = rest.split('/');
  if (parts.length < 1 || !parts[0]) return null;
  return { agentId: parts[0], action: parts.length > 1 ? parts.slice(1).join('/') : '' };
}

function validateNonce(agentId: string, req: http.IncomingMessage, expectedNonce: string | undefined): boolean {
  const receivedNonce = req.headers[NONCE_HEADER.toLowerCase()] as string | undefined;
  if (!expectedNonce || !nonceMatches(receivedNonce, expectedNonce)) {
    if (!expectedNonce) {
      appLog('core:mcp', 'warn', 'Rejected MCP request — no nonce registered for agent', { meta: { agentId } });
    } else {
      appLog('core:mcp', 'warn', 'Rejected MCP request with invalid nonce', { meta: { agentId } });
    }
    return false;
  }
  return true;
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
function handleInitialize(id: number | string | null): JsonRpcResponse {
  return jsonRpcSuccess(id, {
    protocolVersion: MCP_PROTOCOL_VERSION,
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
  const original = getScopedToolList(agentId);
  const tools = agentRegistry.get(agentId)?.orchestrator === ANTIGRAVITY_PROVIDER_ID
    ? original.map(tool => ({ ...tool, inputSchema: sanitizeGeminiToolSchema(tool.inputSchema) }))
    : original;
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
  if (isInstallationTool(toolName)) {
    if (!parseInstallationCall(toolName, args)) return jsonRpcError(id, -32602, 'Invalid installation selection.');
  } else logRedactor.remember(args, true);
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
      const errorText = result.content?.find(c => c.type === 'text')?.text;
      appLog('core:mcp', 'warn', 'Tool call returned error', {
        meta: { agentId, toolName, ...(errorText ? { errorDetail: logRedactor.text(errorText) } : {}) },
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
    recordMcpToolCall(toolName, callStartMs, 'threw', isGlobal, { agentId });
    appLog('core:mcp', 'error', 'Tool call threw exception', {
      meta: { agentId, toolName, error: logRedactor.text(err instanceof Error ? err.message : String(err)) },
    });
    return jsonRpcError(id, -32000, err instanceof Error ? err.message : String(err));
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
      // Connection dead — will be cleaned up on close event
    }
  }
}

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  let route: ReturnType<typeof parseRoute> = null;
  let requestId: JsonRpcRequest['id'];
  try {
    route = parseRoute(req.url || '');
    if (!route) {
      res.writeHead(404);
      res.end();
      return;
    }

    const { agentId, action } = route;

    const admittedNonce = getAgentNonce(agentId);
    if (!validateNonce(agentId, req, admittedNonce)) {
      res.writeHead(403);
      res.end();
      return;
    }
    // SSE endpoint for the stdio bridge script.
    if (req.method === 'GET' && action === 'events') {
      handleSSE(agentId, res);
      return;
    }
    if (action !== '' && req.method !== 'POST') {
      res.writeHead(405);
      res.end();
      return;
    }

    // Streamable HTTP session: a request that names one must name a live
    // session of this agent (404 tells the client to initialize again).
    const sessionHeader = req.headers[SESSION_HEADER];
    const sessionId = typeof sessionHeader === 'string' ? sessionHeader : undefined;
    const session = sessionId ? mcpSessions.get(sessionId) : undefined;
    // Another agent's session: 404, and leave it alone.
    if (sessionId && session?.agentId !== agentId) {
      res.writeHead(404);
      res.end();
      return;
    }
    if (session && session.nonce !== admittedNonce) {
      // This agent's session, issued under an earlier nonce: the agent restarted.
      endSession(sessionId!);
      res.writeHead(404);
      res.end();
      return;
    }

    // Server-to-client stream (tools/list_changed) for a session.
    if (req.method === 'GET') {
      if (!sessionId || !String(req.headers.accept ?? '').includes('text/event-stream')) {
        res.writeHead(sessionId ? 406 : 400);
        res.end();
        return;
      }
      handleSSE(agentId, res, sessionId);
      return;
    }

    // The client ends its session.
    if (req.method === 'DELETE') {
      if (!sessionId || !session) {
        res.writeHead(400);
        res.end();
        return;
      }
      endSession(sessionId);
      res.writeHead(200);
      res.end();
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405);
      res.end();
      return;
    }

    const body = await readBody(req, res);
    if (body === null) return;
    // Body delivery is asynchronous. A request from a replaced/untracked run
    // must never acquire the replacement's scope, session or handshake evidence.
    const stillAdmitted = () => !!admittedNonce && getAgentNonce(agentId) === admittedNonce
      && (!sessionId || mcpSessions.get(sessionId) === session && session?.nonce === admittedNonce);
    if (!stillAdmitted()) { res.writeHead(403); res.end(); return; }

    let rpcRequest: JsonRpcRequest;
    try {
      rpcRequest = JSON.parse(body);
    } catch {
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
        if (!setAgentConnection(agentId, { connectedAt: Date.now(), toolCount: null }, admittedNonce!)) { res.writeHead(403); res.end(); return; }
        emitAgentMcpConnected(agentId);
      }
      res.writeHead(202);
      res.end();
      return;
    }

    let response: JsonRpcResponse;

    switch (method) {
      case 'initialize': {
        const newSessionId = randomUUID();
        mcpSessions.set(newSessionId, { agentId, nonce: admittedNonce!, streams: new Set() });
        evictOldSessions(agentId);
        res.setHeader('Mcp-Session-Id', newSessionId);
        response = handleInitialize(id);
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

    if (!stillAdmitted()) { res.writeHead(403); res.end(); return; }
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

let unsubscribeBindingChanges: (() => void) | null = null;
let unsubscribeOrchestrationGate: (() => void) | null = null;
let unsubscribeAgentAuth: (() => void) | null = null;

/** Drop the change subscriptions, so a restart doesn't notify each change twice. */
function unsubscribeAll(): void {
  unsubscribeBindingChanges?.();
  unsubscribeBindingChanges = null;
  unsubscribeAgentAuth?.();
  unsubscribeAgentAuth = null;
  unsubscribeOrchestrationGate?.();
  unsubscribeOrchestrationGate = null;
}

export function start(): Promise<number> {
  // A retry after a failed start: the last attempt's subscriptions go first.
  unsubscribeAll();
  // Subscribe to binding changes to notify agents
  unsubscribeBindingChanges = bindingManager.onChange((agentId) => {
    notifyToolsChanged(agentId);
  });
  // Turning orchestration on or off adds or removes the orchestration tools (#2228).
  unsubscribeOrchestrationGate = onOrchestrationGateChange(notifyToolsChanged);
  // A new nonce or an untracked agent invalidates its sessions, and wakes or
  // sleeps it as a wire target: the agents wired to it have a new tool list (#2564).
  unsubscribeAgentAuth = agentRegistry.onAuthChange((agentId) => {
    endAgentSessions(agentId);
    if (!getAgentNonce(agentId)) {
      const wasConnected = agentConnections.delete(agentId);
      connectionNonces.delete(agentId);
      forgetAgentToolList(agentId);
      if (wasConnected) broadcastToAllWindows(IPC.MCP_BINDING.AGENT_CONNECTION_CHANGED, agentId);
    }
    for (const boundAgentId of agentsWiredTo(agentId)) notifyToolsChanged(boundAgentId);
  });

  replaceReadiness('MCP bridge server start replaced by a newer start');
  const own: Readiness = { promise: null, reject: () => undefined, settled: false };
  readiness = own;
  const ready = new Promise<number>((resolve, reject) => {
    own.reject = reject;
    const ownServer = http.createServer(handleRequest);
    server = ownServer;

    ownServer.listen(0, '127.0.0.1', () => {
      // Replaced by a stop or a newer start: never publish this server's port.
      if (readiness !== own) {
        try { ownServer.close(); } catch { /* telemetry-exempt: a replaced server that is already closed */ }
        return;
      }
      own.settled = true;
      const addr = ownServer.address();
      if (addr && typeof addr === 'object') {
        serverPort = addr.port;
        appLog('core:mcp', 'info', `MCP bridge server listening on 127.0.0.1:${serverPort}`, {
          meta: { port: serverPort },
        });
        resolve(serverPort);
      } else {
        const err = new Error('Failed to get MCP bridge server address');
        appLog('core:mcp', 'error', err.message);
        reject(err);
      }
    });

    ownServer.on('error', (err: Error) => {
      appLog('core:mcp', 'error', 'MCP bridge server error', {
        meta: { error: err.message, stack: err.stack },
      });
      own.settled = true;
      // Settles only this start's readiness, never a newer one.
      reject(err);
    });
  });
  own.promise = ready;
  readyPromise = ready;
  return readyPromise;
}

export function stop(): void {
  unsubscribeAll();
  // A start still waiting on its listen is over: its waiters get a rejection.
  replaceReadiness('MCP bridge server stopped');

  // Close all SSE connections
  for (const connections of sseConnections.values()) {
    for (const res of connections) {
      try { res.end(); } catch { /* ignore */ }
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

  if (server) {
    server.close();
    server = null;
    serverPort = 0;
    readyPromise = null;
    appLog('core:mcp', 'info', 'MCP bridge server stopped');
  }
}
