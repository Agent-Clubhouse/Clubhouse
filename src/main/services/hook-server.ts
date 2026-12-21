import { HookCallbackChannelGeneration } from './managed-agents/plugin-hook-channel';
import { terminalPromptState } from './terminal-prompt-state';
import * as http from 'http';
import { IPC } from '../../shared/ipc-channels';
import { ATTR } from '../../shared/telemetry/attributes';
import { getAgentProjectPath, getAgentOrchestrator, getAgentNonce, resolveOrchestrator, agentRegistry } from './agent-registry';
import { launchAccessForChatLevel } from '../../shared/orchestration-policy';
import { isHookCapable } from '../orchestrators';
import { appLog } from './log-service';
import { CLI_ROUTE_PREFIX, handleCliRequest } from './cli-endpoint';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { nonceMatches } from '../util/nonce-match';
import * as annexEventBus from './annex-event-bus';
import { clearHookWait, holdHookWait, publishFromHookEvent } from './app-event-bus';
import { noteAgentToolCall } from './git-command-log';
import { installationDelivery } from './mcp-installations/launch-plan';
import * as permissionQueue from './annex-permission-queue';
import { recordHookEvent, recordPermission } from '../telemetry/agent-signals';
import { noteHookSessionId } from './hook-session-ids';

const MAX_BODY_SIZE = 1024 * 1024; // 1MB

/**
 * Interval at which we scan for pending permissions older than
 * STUCK_PERMISSION_AGE_MS and log them at WARN.  Helps diagnose stuck-state
 * bugs (the kind that motivated this whole logging pass) by surfacing the
 * stuck queue state instead of leaving it invisible until a user reports it.
 */
const STUCK_PERMISSION_SCAN_INTERVAL_MS = 30_000;
const STUCK_PERMISSION_AGE_MS = 30_000;

let server: any = null;
let serverPort = 0;
const managedHookChannels = new HookCallbackChannelGeneration(getAgentNonce);
/** Non-secret channel generation only. Callback credentials stay in host memory and never enter a plan. */
export function managedHookChannelGeneration(agentId: string): string { return managedHookChannels.current(agentId); }
let readyPromise: Promise<number> | null = null;
let stuckScanTimer: ReturnType<typeof setInterval> | null = null;
let enabled = true;
let unsubscribeAuth: (() => void) | null = null;

/**
 * Per-run hook summaries (#1927). Each received event is logged at debug;
 * at info, one line per agent run gives its counts by hook kind. The line is
 * written when the run ends (the agent is untracked or its nonce changes) or
 * when its hook stream has been quiet for HOOK_SUMMARY_IDLE_MS, whichever
 * comes first; a later event starts a new summary.
 *
 * Bounded: at most MAX_SUMMARY_AGENTS agents (the oldest is written early to
 * make room) and MAX_SUMMARY_KINDS distinct kinds per agent (the rest count
 * under 'other'). Only metadata already in the per-event log is kept.
 */
export const HOOK_SUMMARY_IDLE_MS = 60_000;
const MAX_SUMMARY_AGENTS = 128;
const MAX_SUMMARY_KINDS = 16;

type SummaryReason = 'idle' | 'run-ended' | 'capacity' | 'server-stopped';

interface HookSummary {
  orchestrator: string | undefined;
  counts: Map<string, number>;
  total: number;
  firstAt: number;
  lastAt: number;
  timer: ReturnType<typeof setTimeout>;
}

const summaries = new Map<string, HookSummary>();

function flushSummary(agentId: string, reason: SummaryReason): void {
  const summary = summaries.get(agentId);
  if (!summary) return;
  clearTimeout(summary.timer);
  summaries.delete(agentId);
  appLog('core:hook-server', 'info', 'Hook event summary', {
    meta: {
      agentId,
      orchestrator: summary.orchestrator,
      reason,
      total: summary.total,
      counts: Object.fromEntries(summary.counts),
      durationMs: summary.lastAt - summary.firstAt,
    },
  });
}

function idleTimer(agentId: string): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => flushSummary(agentId, 'idle'), HOOK_SUMMARY_IDLE_MS);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

function noteHookForSummary(agentId: string, orchestrator: string | undefined, kind: string): void {
  const now = Date.now();
  let summary = summaries.get(agentId);
  if (summary) {
    clearTimeout(summary.timer);
    summary.timer = idleTimer(agentId);
    summary.lastAt = now;
  } else {
    if (summaries.size >= MAX_SUMMARY_AGENTS) {
      const oldest = summaries.keys().next().value;
      if (oldest !== undefined) flushSummary(oldest, 'capacity');
    }
    summary = { orchestrator, counts: new Map(), total: 0, firstAt: now, lastAt: now, timer: idleTimer(agentId) };
    summaries.set(agentId, summary);
  }
  const key = summary.counts.has(kind) || summary.counts.size < MAX_SUMMARY_KINDS ? kind : 'other';
  summary.counts.set(key, (summary.counts.get(key) ?? 0) + 1);
  summary.total++;
}

/**
 * Toggle whether the hook server processes incoming hook callbacks.  When
 * disabled, the server keeps listening (so existing curls don't dangle on
 * connection refused) but returns 200 immediately for every `/hook/*` route.
 *
 * The toggle is the durable escape hatch for users whose orchestrator hook
 * integration gets stuck.  See hook-server-toggle.ts for the side effects
 * (stripping injected hooks from running agents' configs).
 */
export function setEnabled(value: boolean): void {
  if (enabled === value) return;
  enabled = value;
  managedHookChannels.advance();
  appLog('core:hook-server', 'info', `Hook server ${value ? 'enabled' : 'disabled'}`, {
    meta: { enabled: value },
  });
}

export function isEnabled(): boolean {
  return enabled;
}

export function getPort(): number {
  return serverPort;
}

/** Wait for the server to be ready and return the port */
/**
 * Environment for a spawned agent so its hook commands can resolve the hook
 * server's port at run time.
 *
 * The port must not be baked into the hook command string: Codex hashes hook
 * commands for its trust model and skips any whose hash changed, so an
 * ephemeral port baked in would un-trust the hooks on every app launch.
 * Returns an empty object when the server isn't listening, leaving the variable
 * unset rather than pointing hooks at port 0.
 */
export function portEnv(): Record<string, string> {
  const port = getPort();
  return port > 0 ? { CLUBHOUSE_HOOK_PORT: String(port) } : {};
}

export function waitReady(): Promise<number> {
  if (serverPort > 0) return Promise.resolve(serverPort);
  if (readyPromise) return readyPromise;
  return Promise.reject(new Error('Hook server not started'));
}

/** Parse URL path into agentId and optional event hint */
function parseRoute(url: string): { agentId: string; eventHint?: string } | null {
  if (!url.startsWith('/hook/')) return null;
  const urlPath = url.slice('/hook/'.length);
  const slashIdx = urlPath.indexOf('/');
  const agentId = slashIdx === -1 ? urlPath : urlPath.slice(0, slashIdx);
  const eventHint = slashIdx === -1 ? undefined : urlPath.slice(slashIdx + 1);
  return agentId ? { agentId, eventHint } : null;
}

/** Read request body with size limit enforcement. Returns null if limit exceeded. */
function readBody(req: http.IncomingMessage, res: http.ServerResponse): Promise<string | null> {
  return new Promise((resolve) => {
    // Collect raw Buffers and decode once at the end — `body += chunk` would
    // decode each chunk separately and corrupt multi-byte UTF-8 characters
    // split across chunk boundaries.
    const chunks: Buffer[] = [];
    let bodySize = 0;
    let limitExceeded = false;
    req.on('data', (chunk: Buffer) => {
      if (limitExceeded) return;
      bodySize += chunk.length;
      if (bodySize > MAX_BODY_SIZE) {
        limitExceeded = true;
        res.writeHead(413);
        res.end();
        req.destroy();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!limitExceeded) resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

/** Validate nonce header against expected value for the agent */
function validateNonce(agentId: string, req: http.IncomingMessage): boolean {
  const expectedNonce = getAgentNonce(agentId);
  if (!expectedNonce || !nonceMatches(req.headers['x-clubhouse-nonce'], expectedNonce)) {
    if (!expectedNonce) {
      appLog('core:hook-server', 'warn', 'Rejected hook event — no nonce registered for agent', {
        meta: { agentId },
      });
    } else {
      appLog('core:hook-server', 'warn', 'Rejected hook event with invalid nonce', {
        meta: { agentId },
      });
    }
    return false;
  }
  return true;
}

/** Build hook event object from normalized event with resolved tool verb */
function buildHookEvent(
  provider: { toolVerb(name: string): string | undefined },
  normalized: { kind: string; toolName?: string; toolInput?: Record<string, unknown>; message?: string },
) {
  const toolVerb = normalized.toolName
    ? (provider.toolVerb(normalized.toolName) || `Using ${normalized.toolName}`)
    : undefined;

  return {
    kind: normalized.kind,
    toolName: normalized.toolName,
    toolInput: normalized.toolInput,
    message: normalized.message,
    toolVerb,
    timestamp: Date.now(),
  };
}

function refusePermission(res: http.ServerResponse): void {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny' } }));
}

/**
 * Handle permission request lifecycle — holds the HTTP response open
 * until the Annex client sends a decision (allow/deny) or the request times
 * out.  Queue timeout < orchestrator hook timeout (see PERMISSION_QUEUE_TIMEOUT_MS)
 * so we always respond before the orchestrator kills the curl child.
 */
function handlePermissionRequest(
  agentId: string,
  normalized: { toolName?: string; toolInput?: Record<string, unknown>; message?: string },
  res: http.ServerResponse,
  admitted: () => boolean,
  orchestratorId?: string,
): void {
  const toolName = normalized.toolName || 'unknown';
  const startedAt = Date.now();
  const registration = agentRegistry.get(agentId);
  if (!admitted()) return refusePermission(res);
  const { requestId, decision } = permissionQueue.createPermission(
    agentId,
    toolName,
    normalized.toolInput,
    normalized.message,
  );

  if (!requestId) return refusePermission(res);

  // Tell the desktop UI about the pending request. The generic hook event
  // broadcast above carries no requestId, so without this the renderer can
  // flag "needs permission" but has nothing to resolve (issue #1553).
  broadcastToAllWindows(IPC.AGENT.PERMISSION_PENDING, agentId, {
    requestId,
    agentId,
    toolName,
    toolInput: normalized.toolInput,
    message: normalized.message,
    createdAt: Date.now(),
    timeoutMs: permissionQueue.PERMISSION_QUEUE_TIMEOUT_MS,
  });

  decision.then((result) => {
    const permissionDecision = result === 'timeout' ? 'ask' : result;
    recordPermission({
      startMs: startedAt,
      orchestrator: orchestratorId,
      toolName,
      decision: permissionDecision,
      timedOut: result === 'timeout',
    });
    const responseBody = JSON.stringify({
      hookSpecificOutput: { permissionDecision },
    });
    const elapsedMs = Date.now() - startedAt;
    // A true deadline hands the question to the CLI's own prompt; withdrawal or agent stop before it does not.
    const handedToCli = result === 'timeout' && elapsedMs >= permissionQueue.PERMISSION_QUEUE_TIMEOUT_MS
      && registration?.runtime === 'pty' && agentRegistry.get(agentId) === registration;
    // On 'ask' the CLI puts the question to the person itself, so the wait goes on. A handoff
    // restores it, in case another request was answered from Clubhouse meanwhile.
    if (permissionDecision !== 'ask') clearHookWait(agentId);
    else if (handedToCli) holdHookWait(agentId, startedAt);
    try {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(responseBody),
      });
      res.end(responseBody);
      appLog('core:hook-server', 'info', 'Permission hook decision sent to orchestrator', {
        meta: { agentId, requestId, toolName, decision: permissionDecision, queueResult: result, elapsedMs },
      });
    } catch (err) {
      appLog('core:hook-server', 'error', 'Failed to write permission response', {
        meta: {
          agentId,
          requestId,
          toolName,
          decision: permissionDecision,
          elapsedMs,
          error: err instanceof Error ? err.message : String(err),
          writableEnded: res.writableEnded,
        },
      });
    }

    // Drop the pending prompt in the desktop UI. Fires for every outcome —
    // allow, deny, timeout, and agent-stop clearing — because they all settle
    // this promise.
    broadcastToAllWindows(IPC.AGENT.PERMISSION_SETTLED, agentId, {
      requestId,
      agentId,
      decision: permissionDecision,
    });

    // The run that asked has ended (or been replaced) while the request was held.
    // A hook event now would read as the agent being awake again (#4448).
    if (agentRegistry.get(agentId) !== registration) return;

    // Remove the hook card for every settlement.
    const terminalPrompt = handedToCli
      ? terminalPromptState.hookTimedOut(agentId).terminalPrompt : terminalPromptState.get(agentId)?.terminalPrompt;
    const resolvedEvent = {
      ...(terminalPrompt && { terminalPrompt }),
      kind: 'permission_resolved' as const,
      toolName,
      message: permissionDecision, // 'allow' | 'deny' | 'ask'
      timestamp: Date.now(),
    };
    broadcastToAllWindows(IPC.AGENT.HOOK_EVENT, agentId, resolvedEvent);
    annexEventBus.emitHookEvent(agentId, resolvedEvent as any);
  }).catch((err) => {
    appLog('core:hook-server', 'error', 'Permission decision promise rejected', {
      meta: { agentId, requestId, toolName, error: err instanceof Error ? err.message : String(err) },
    });
    try { if (!res.writableEnded) res.end(); } catch { /* response already closed */ }
  });
}

/** Main request handler for the hook server */
async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  // The clubhouse CLI's own routes, with their own auth, and no part of the hook toggle.
  if (req.url?.startsWith(CLI_ROUTE_PREFIX)) {
    await handleCliRequest(req, res);
    return;
  }

  if (req.method !== 'POST' || !req.url?.startsWith('/hook/')) {
    res.writeHead(404);
    res.end();
    return;
  }

  // When disabled, short-circuit every hook route with a fast 200.  The
  // orchestrator's curl child returns immediately and the orchestrator
  // falls through to its own permission UI.  We deliberately don't drain
  // the body — saves time, and the orchestrator doesn't care about response
  // body content for non-permission hooks.
  if (!enabled) {
    res.writeHead(200);
    res.end();
    return;
  }

  const route = parseRoute(req.url);
  if (!route) {
    res.writeHead(400);
    res.end();
    return;
  }

  const body = await readBody(req, res);
  if (body === null) return; // size limit exceeded, response already sent

  const { agentId, eventHint } = route;
  const bodyBytes = Buffer.byteLength(body);

  try {
    const raw = JSON.parse(body);
    // Inject event type hint from URL when not present in payload
    // (GHCP doesn't include hook_event_name in stdin, unlike Claude Code)
    if (eventHint && !raw.hook_event_name) {
      raw.hook_event_name = eventHint;
    }
    const projectPath = getAgentProjectPath(agentId);
    const orchestrator = getAgentOrchestrator(agentId);

    if (!projectPath) {
      appLog('core:hook-server', 'warn', 'Hook event ignored (no project path for agent)', {
        meta: { agentId, eventHint, orchestrator, bodyBytes },
      });
      res.writeHead(200);
      res.end();
      return;
    }

    if (!validateNonce(agentId, req)) {
      res.writeHead(200);
      res.end();
      return;
    }

    const registration = agentRegistry.get(agentId), nonce = registration?.nonce, runtime = registration?.runtime;
    const provider = await resolveOrchestrator(projectPath, orchestrator);
    if (!isHookCapable(provider)) {
      appLog('core:hook-server', 'warn', 'Hook event ignored (provider not hook-capable)', {
        meta: { agentId, eventHint, orchestrator: provider?.id, bodyBytes },
      });
      res.writeHead(200);
      res.end();
      return;
    }
    const normalized = provider.parseHookEvent(raw);

    if (!normalized) {
      appLog('core:hook-server', 'warn', 'Hook event ignored (unknown event for orchestrator)', {
        meta: {
          agentId,
          eventHint,
          orchestrator: provider.id,
          rawEventName: raw?.hook_event_name,
          bodyBytes,
        },
      });
      res.writeHead(200);
      res.end();
      return;
    }

    const admitted = () => {
      try {
        installationDelivery.require(agentId);
        return (runtime === 'pty' || runtime === 'headless')
          && registration?.runtime === runtime && registration.projectPath === projectPath
          && !!nonce && registration.nonce === nonce && getAgentNonce(agentId) === nonce && agentRegistry.get(agentId) === registration
          && nonceMatches(req.headers['x-clubhouse-nonce'], nonce);
      } catch {
        // telemetry-exempt: an unavailable permission admission has no event.
        return false;
      }
    };
    if (normalized.kind === 'permission_request' && !admitted()) return refusePermission(res);
    noteHookForSummary(agentId, provider.id, normalized.kind);
    appLog('core:hook-server', 'debug', 'Hook event received', {
      meta: {
        agentId,
        eventHint,
        orchestrator: provider.id,
        kind: normalized.kind,
        toolName: normalized.toolName,
        bodyBytes,
      },
    });

    recordHookEvent(provider.id, normalized.kind, normalized.toolName, agentId);
    if (normalized.sessionId) noteHookSessionId(agentId, provider.id, normalized.sessionId);
    // A terminal agent's live level, for its helpers' ceiling (#2228). The
    // agent's own shell holds this endpoint's id and nonce, so a report is
    // only trusted up to the spawn cap: it can lower the record or restore
    // it, never raise it. Chat agents track theirs from the driver.
    if (normalized.permissionLevel && agentRegistry.get(agentId)?.runtime !== 'chat') {
      agentRegistry.reportLaunchAccess(agentId, launchAccessForChatLevel(normalized.permissionLevel));
    }

    if (normalized.kind === 'pre_tool' || normalized.kind === 'permission_request') terminalPromptState.clear(agentId);
    const terminalPrompt = terminalPromptState.get(agentId)?.terminalPrompt;
    const hookEvent = { ...buildHookEvent(provider, normalized), ...(terminalPrompt && { terminalPrompt }) };
    broadcastToAllWindows(IPC.AGENT.HOOK_EVENT, agentId, hookEvent);
    annexEventBus.emitHookEvent(agentId, hookEvent as any);
    publishFromHookEvent(agentId, { ...normalized, rawName: typeof raw?.hook_event_name === 'string' ? raw.hook_event_name : undefined });
    // A shell git command, for the git watcher's attribution (#2955). The
    // hook payload's top-level cwd is where the shell ran (Claude sends it).
    if (normalized.kind === 'pre_tool' || normalized.kind === 'post_tool') {
      noteAgentToolCall(agentId, normalized.toolInput, {
        cwd: typeof raw?.cwd === 'string' ? raw.cwd : undefined,
        callId: typeof raw?.tool_use_id === 'string' ? raw.tool_use_id : undefined,
      });
    }

    if (normalized.kind === 'permission_request') {
      handlePermissionRequest(agentId, normalized, res, admitted, provider.id);
      return; // Don't respond yet — the promise will handle it
    }
  } catch (err) {
    appLog('core:hook-server', 'error', 'Failed to parse hook event', {
      meta: { agentId, eventHint, bodyBytes, error: err instanceof Error ? err.message : String(err) },
    });
  }

  // For non-permission events, respond immediately
  res.writeHead(200);
  res.end();
}

/**
 * Periodic scan for stuck pending permissions.  Logs a WARN line for any
 * permission that has been pending longer than STUCK_PERMISSION_AGE_MS.
 * Without this, a stuck queue is silent until a user reports the symptom.
 */
/** Requests already exported as stuck, so telemetry sees each one once. */
const reportedStuck = new Set<string>();

export function scanForStuckPermissions(): void {
  const now = Date.now();
  const pending = permissionQueue.listPending();
  // Drop ids that resolved or timed out since the last scan.
  const pendingIds = new Set(pending.map((p) => p.requestId));
  for (const id of reportedStuck) {
    if (!pendingIds.has(id)) reportedStuck.delete(id);
  }
  for (const p of pending) {
    const ageMs = now - p.createdAt;
    if (ageMs >= STUCK_PERMISSION_AGE_MS) {
      const remainingMs = (p.createdAt + p.timeoutMs) - now;
      const firstReport = !reportedStuck.has(p.requestId);
      reportedStuck.add(p.requestId);
      appLog('core:permission-queue', 'warn', 'Stuck pending permission', {
        meta: {
          requestId: p.requestId,
          agentId: p.agentId,
          toolName: p.toolName,
          ageMs,
          timeoutMs: p.timeoutMs,
          remainingMs,
        },
        ...(firstReport
          ? { telemetry: { event: 'clubhouse.agent.permission.stuck' as const, attrs: [ATTR.agentIdHash(p.agentId)] } }
          : {}),
      });
    }
  }
}

export function start(): Promise<number> {
  managedHookChannels.advance();
  // A run ends when the agent is untracked or respawned with a new nonce.
  if (!unsubscribeAuth) unsubscribeAuth = agentRegistry.onAuthChange((id) => flushSummary(id, 'run-ended'));
  readyPromise = new Promise((resolve, reject) => {
    server = http.createServer(handleRequest);

    server.listen(0, '127.0.0.1', () => {
      const addr = server?.address();
      if (addr && typeof addr === 'object') {
        serverPort = addr.port;
        appLog('core:hook-server', 'info', `Hook server listening on 127.0.0.1:${serverPort}`, {
          meta: { port: serverPort },
        });
        if (!stuckScanTimer) {
          stuckScanTimer = setInterval(scanForStuckPermissions, STUCK_PERMISSION_SCAN_INTERVAL_MS);
          // Don't keep the event loop alive on the scan timer alone
          if (typeof stuckScanTimer.unref === 'function') stuckScanTimer.unref();
        }
        resolve(serverPort);
      } else {
        const err = new Error('Failed to get hook server address');
        appLog('core:hook-server', 'error', err.message);
        reject(err);
      }
    });

    server.on('error', (err: Error) => {
      appLog('core:hook-server', 'error', 'Hook server error', {
        meta: { error: err.message, stack: err.stack },
      });
      reject(err);
    });
  });

  return readyPromise;
}

export function stop(): void {
  managedHookChannels.advance();
  if (stuckScanTimer) {
    clearInterval(stuckScanTimer);
    stuckScanTimer = null;
  }
  reportedStuck.clear();
  if (unsubscribeAuth) {
    unsubscribeAuth();
    unsubscribeAuth = null;
  }
  for (const agentId of [...summaries.keys()]) flushSummary(agentId, 'server-stopped');
  if (server) {
    server.close();
    server = null;
    serverPort = 0;
    readyPromise = null;
  }
}
