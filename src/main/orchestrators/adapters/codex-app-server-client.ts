import { tel } from '../../telemetry/facade';
import { LogRedactor } from '../../../shared/log-redaction';
import { spawn, type ChildProcess } from 'child_process';
import { stopStructuredChild } from './stop-structured-child';
import { cleanInheritedEnv, cleanSpawnEnv } from '../../util/shell';
import { RpcError } from './rpc-error';
import {
  isKnownNotificationMethod,
  isKnownServerRequestMethod,
  type CodexClientRequestMethod,
  type CodexRequestParams,
  type CodexResponse,
  type CodexServerRequestMethod,
  type CodexServerRequestResult,
  type CodexUnrecognizedMessage,
  type InitializeResponse,
  type RateLimitSnapshot,
  type RequestId,
  type ServerNotification,
  type ServerRequest,
  type ThreadResumeParams,
  type ThreadStartParams,
  type TurnStartParams,
  type UserInput,
} from './codex-protocol';

/** Rejection for requests still pending when the agent process exits. */
export class ProcessExitedError extends Error {
  constructor(readonly code: number | null, readonly signal: string | null) {
    super(`Process exited with code ${code}, signal ${signal}`);
    this.name = 'ProcessExitedError';
  }
}

/** Default RPC request timeout (ms). Prevents indefinite hangs on init failures. */
const DEFAULT_RPC_TIMEOUT_MS = 30_000;

export interface RpcRequestOptions {
  /** Main-only scoped wake admission, after logging/preparation and before the native request write. */
  beforeWrite?: () => void;
  /** Invoked synchronously immediately before the serialized request is written to stdin. */
  onHandoffEntered?: () => void;
  /**
   * Per-request timeout override in milliseconds.  `null` disables the
   * timeout — for requests whose reply legitimately takes minutes, such as
   * one that only answers when the whole turn has ended.
   */
  timeoutMs?: number | null;
}

/** JSON-RPC error codes Clubhouse sends back for server requests it can't serve. */
export const CODEX_RPC_METHOD_NOT_FOUND = -32601;
export const CODEX_RPC_INTERNAL_ERROR = -32603;

/** Thrown before any RPC write when a steer targets a thread with no active turn. */
export class NoActiveCodexTurnError extends Error {
  constructor(readonly threadId: string) {
    super(`No active Codex turn to steer on thread ${threadId}`);
    this.name = 'NoActiveCodexTurnError';
  }
}

export interface CodexAppServerClientOpts {
  binary: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** RPC request timeout in milliseconds (default: 30000) */
  rpcTimeoutMs?: number;
  /** Spawn with windowsVerbatimArguments (args are pre-quoted for cmd.exe). */
  windowsVerbatimArguments?: boolean;
  /** Called when the process exits */
  onExit?: (code: number | null, signal: string | null) => void;
  /** Optional logger for diagnostic messages */
  onLog?: (level: 'debug' | 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>) => void;
  /** A notification whose method the vendored schema knows. */
  onCodexNotification?: (notification: ServerNotification) => void;
  /**
   * A server request whose method the vendored schema knows. Codex blocks the
   * turn until it is answered with respondToServerRequest. With no handler,
   * the client answers with an error, and a handler that throws or rejects
   * while the request is still open gets an internal-error reply, so a broken
   * handler can't hang the turn.
   */
  onCodexServerRequest?: (request: ServerRequest) => void | Promise<void>;
  /**
   * A message the vendored schema has no type for — usually a method from a
   * newer Codex. Unknown server requests have already been answered with
   * "method not found" when this fires, so the turn is never left blocked.
   */
  onUnrecognizedMessage?: (message: CodexUnrecognizedMessage) => void;
}

/**
 * Typed JSON-RPC client for `codex app-server` (protocol v2), on the bindings
 * vendored in ./codex-protocol/generated.
 *
 * Spawns the app-server as a child process and speaks newline-delimited JSON
 * over stdio. Codex omits the `jsonrpc: '2.0'` field in both directions.
 *
 * This is a thin protocol layer: it types requests, notifications and server
 * requests, tracks each thread's active turn (needed by turn/steer and
 * turn/interrupt), and tolerates anything the pinned schema doesn't know by
 * logging and surfacing it. Mapping to Clubhouse's chat events lives above it.
 */
export class CodexAppServerClient {
  private proc: ChildProcess | null = null;
  private processExitObserved = false;
  private nextId = 1;
  private readonly pending = new Map<
    number | string,
    { resolve: (result: unknown) => void; reject: (err: Error) => void }
  >();
  private killed = false;
  private stopping: Promise<boolean> = Promise.resolve(true);
  private readonly stderrBuffer: string[] = [];
  private chunks: string[] = [];
  private readonly logRedactor: LogRedactor;
  private readonly activeTurns = new Map<string, string>();
  /** Last completed turn per thread, so a late turn/start reply can't revive it. */
  private readonly completedTurns = new Map<string, string>();
  private readonly openServerRequests = new Map<RequestId, CodexServerRequestMethod>();

  constructor(private readonly opts: CodexAppServerClientOpts) {
    this.logRedactor = new LogRedactor(opts.args);
  }

  private log(level: 'debug' | 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>): void {
    this.opts.onLog?.(level, message, this.logRedactor.meta(meta));
  }

  getStderr(): string {
    return this.stderrBuffer.join('');
  }

  kill(): void {
    if (this.killed) return;
    this.killed = true;
    this.flush();
    this.logRedactor.endRun();
    // Ends stdin, then kills the whole process tree (a Windows .cmd shim's
    // cmd.exe and the CLI under it), not just the direct child. A process that
    // ignores that is forced after a wait (#4412).
    const proc = this.proc;
    if (!proc) return;
    this.stopping = stopStructuredChild(proc).then((gone) => {
      if (!gone) this.log('error', 'Codex app-server is still running after a forced kill', { pid: proc.pid });
      return gone;
    });
  }

  /** After kill(): true once the process has exited, false if even a forced kill didn't end it. */
  stopped(): Promise<boolean> {
    return this.stopping;
  }

  hasExited(): boolean {
    return this.processExitObserved || !!this.proc && (this.proc.exitCode != null || this.proc.signalCode != null);
  }

  /** Restart-only stop; a child exit event or status is the evidence. */
  async stopForRestart(): Promise<{ exitConfirmed: boolean }> {
    this.kill();
    if (await this.stopped()) return { exitConfirmed: true };
    const child = this.proc;
    return { exitConfirmed: !!child && await stopStructuredChild(child) };
  }

  get alive(): boolean {
    return this.proc !== null && !this.killed && this.proc.exitCode === null;
  }

  private spawnProcess(): void {
    this.processExitObserved = false;
    this.proc = spawn(this.opts.binary, this.opts.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: this.opts.cwd,
      // Never hand it the host Claude Code session's markers or messaging
      // socket, even if a caller's env (or process.env, when none is given)
      // carries them. process.env is Clubhouse's own, so it also loses any
      // inherited agent nonce (#2222).
      env: cleanSpawnEnv({ ...(this.opts.env ?? cleanInheritedEnv({ ...process.env })) }),
      ...(this.opts.windowsVerbatimArguments && { windowsVerbatimArguments: true }),
    });

    this.logRedactor.startRun();
    this.proc.stdout?.setEncoding('utf8');
    this.proc.stdout?.on('data', (chunk: string) => this.feed(chunk));

    const stderrLog = this.logRedactor.stream();
    const logStderr = (text: string) => { if (text.trim()) this.log('warn', 'Codex app-server stderr', { text: text.trim() }); };
    this.proc.stderr?.setEncoding('utf8');
    this.proc.stderr?.on('data', (chunk: string) => {
      this.stderrBuffer.push(chunk);
      logStderr(stderrLog.feed(chunk));
    });

    this.proc.stderr?.on('end', () => logStderr(stderrLog.flush()));
    this.proc.on('exit', (code, signal) => {
      this.processExitObserved = true;
      logStderr(stderrLog.flush());
      this.handleProcessExit(code, signal);
    });
    this.proc.on('error', (err) => {
      this.logRedactor.endRun();
      this.log('error', 'Codex app-server spawn error', { error: err.message });
      this.rejectAllPending(err);
      this.opts.onExit?.(null, null);
    });
  }

  /** The in-progress turn on a thread, per turn/started and turn/completed. */
  getActiveTurnId(threadId: string): string | undefined {
    return this.activeTurns.get(threadId);
  }

  /** Server requests that are still waiting on an answer from this client. */
  getOpenServerRequests(): ReadonlyMap<RequestId, CodexServerRequestMethod> {
    return this.openServerRequests;
  }

  /** Spawn the child process, begin parsing stdout, and complete the init handshake. */
  async start(): Promise<InitializeResponse> {
    this.log('info', 'Spawning Codex app-server process', {
      binary: this.opts.binary,
      args: this.opts.args,
      cwd: this.opts.cwd,
    });

    this.spawnProcess();

    this.log('info', 'Starting Codex init handshake');
    const result = await this.request('initialize', {
      clientInfo: { name: 'clubhouse', title: 'Clubhouse', version: '1.0.0' },
      capabilities: { experimentalApi: false, requestAttestation: false },
    });
    this.notify('initialized');
    this.log('info', 'Codex init handshake complete', {
      userAgent: result?.userAgent,
      platformOs: result?.platformOs,
    });
    return result;
  }

  // ── Typed requests ──────────────────────────────────────────────────────

  threadStart(params: ThreadStartParams) {
    return this.request('thread/start', params);
  }

  threadResume(params: ThreadResumeParams) {
    return this.request('thread/resume', params);
  }

  /**
   * Start a turn. The reply already carries the new turn, so it becomes the
   * thread's active turn here rather than waiting for turn/started; until then
   * a steer would start a second turn and an interrupt would find nothing.
   */
  async turnStart(params: TurnStartParams, options?: RpcRequestOptions) {
    const result = await this.request('turn/start', params, options);
    const turn = result?.turn;
    if (turn?.status === 'inProgress' && this.completedTurns.get(params.threadId) !== turn.id) {
      this.activeTurns.set(params.threadId, turn.id);
    }
    return result;
  }

  /**
   * Add input to the thread's in-progress turn. Codex rejects the steer when
   * `expectedTurnId` is no longer the active turn.
   */
  turnSteer(threadId: string, input: UserInput[], options?: RpcRequestOptions) {
    const expectedTurnId = this.activeTurns.get(threadId);
    if (!expectedTurnId) {
      return Promise.reject(new NoActiveCodexTurnError(threadId));
    }
    return this.request('turn/steer', { threadId, input, expectedTurnId }, options);
  }

  /** Interrupt the thread's active turn. */
  turnInterrupt(threadId: string) {
    const turnId = this.activeTurns.get(threadId);
    if (!turnId) {
      return Promise.reject(new Error(`No active Codex turn to interrupt on thread ${threadId}`));
    }
    return this.request('turn/interrupt', { threadId, turnId });
  }

  async readRateLimits(): Promise<RateLimitSnapshot> {
    const result = await this.request('account/rateLimits/read', undefined);
    return result.rateLimits;
  }

  /**
   * Send a typed client request and wait for its result. Methods outside
   * CodexResponseMap resolve to `unknown`; requestRaw covers methods the
   * vendored schema doesn't have (experimental or newer than the pin).
   */
  request<M extends CodexClientRequestMethod>(
    method: M,
    params: CodexRequestParams<M>,
    options?: RpcRequestOptions,
  ): Promise<CodexResponse<M>> {
    return this.requestRaw(method, params, options) as Promise<CodexResponse<M>>;
  }

  /** Send an untyped request. Rejects with RpcError on an error response, or after the timeout. */
  requestRaw(method: string, params?: unknown, options?: RpcRequestOptions): Promise<unknown> {
    // Nothing would carry it: fail now rather than wait out the RPC timeout for a reply that cannot come.
    if (!this.proc || !this.alive || !this.proc.stdin?.writable) {
      return Promise.reject(new ProcessExitedError(this.proc?.exitCode ?? null, this.proc?.signalCode ?? null));
    }
    this.logRedactor.remember(params);
    const id = this.nextId++;
    const msg: Record<string, unknown> = { id, method };
    if (params !== undefined) msg.params = params;
    const timeoutMs = options?.timeoutMs === undefined
      ? (this.opts.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS)
      : options.timeoutMs;

    // Method and id only: params carry prompt text and MCP config secrets (#1919).
    this.log('debug', `RPC request → ${method}`, { id, method });
    options?.beforeWrite?.();
    if (!this.proc || !this.alive || !this.proc.stdin?.writable) {
      return Promise.reject(new ProcessExitedError(this.proc?.exitCode ?? null, this.proc?.signalCode ?? null));
    }

    return new Promise((resolve, reject) => {
      const timer = timeoutMs === null ? null : setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          this.log('error', `RPC timeout → ${method}`, { id, timeoutMs });
          reject(new Error(`RPC request '${method}' timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (result) => { if (timer) clearTimeout(timer); resolve(result); },
        reject: (err) => { if (timer) clearTimeout(timer); reject(err); },
      });
      try {
        this.sendStrict(msg, options?.onHandoffEntered);
      } catch (err) {
        // telemetry-exempt: send failures reject the pending RPC request below.
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** Send a JSON-RPC notification (no id, no response expected). */
  notify(method: string, params?: unknown): void {
    const msg: Record<string, unknown> = { method };
    if (params !== undefined) msg.params = params;
    this.send(msg);
  }

  private send(msg: Record<string, unknown>): void {
    if (!this.proc?.stdin?.writable) return;
    this.proc.stdin.write(JSON.stringify(msg) + '\n');
  }

  /** Write an RPC request line or throw ProcessExitedError before handoff if stdin is gone/unwritable. */
  private sendStrict(msg: Record<string, unknown>, onBeforeWrite?: () => void): void {
    if (!this.proc || !this.alive || !this.proc.stdin?.writable) {
      throw new ProcessExitedError(this.proc?.exitCode ?? null, this.proc?.signalCode ?? null);
    }
    const line = JSON.stringify(msg) + '\n';
    onBeforeWrite?.();
    this.proc.stdin.write(line);
  }

  private feed(chunk: string): void {
    this.chunks.push(chunk);

    if (chunk.indexOf('\n') === -1) return;

    const buffer = this.chunks.join('');
    let start = 0;
    let idx: number;

    while ((idx = buffer.indexOf('\n', start)) !== -1) {
      const line = buffer.substring(start, idx).trim();
      start = idx + 1;
      if (!line) continue;
      try {
        const parsed = JSON.parse(line);
        this.dispatch(parsed);
      } catch (err) {
        // telemetry-exempt: malformed JSON (SyntaxError) is expected CLI noise; other dispatch failures are reported.
        if (!(err instanceof SyntaxError)) {
          tel.exception(Object.assign(new Error('ndjson_rpc_line_dispatch_failed'), { stack: undefined }), { origin: 'main', handled: true });
        }
        this.log('warn', 'Malformed JSON line from Codex stdout', {
          line: line,
        });
      }
    }

    const remainder = start < buffer.length ? buffer.substring(start) : '';
    this.chunks = remainder ? [remainder] : [];
  }

  private flush(): void {
    const buffer = this.chunks.join('').trim();
    if (buffer) {
      try {
        const parsed = JSON.parse(buffer);
        this.dispatch(parsed);
      } catch (err) {
        // telemetry-exempt: an incomplete JSON tail (SyntaxError) is expected at shutdown; other dispatch failures are reported.
        if (!(err instanceof SyntaxError)) {
          tel.exception(Object.assign(new Error('ndjson_rpc_tail_dispatch_failed'), { stack: undefined }), { origin: 'main', handled: true });
        }
      }
    }
    this.chunks = [];
  }

  // ── Answering server requests ───────────────────────────────────────────

  /** Answer a server request with the result type its method expects. */
  respondToServerRequest<M extends CodexServerRequestMethod>(
    id: RequestId,
    method: M,
    result: CodexServerRequestResult<M>,
  ): void {
    const open = this.openServerRequests.get(id);
    if (open && open !== method) {
      this.log('warn', 'Codex server request answered as a different method', { id, open, method });
    }
    this.respond(id, result);
  }

  /** Send a raw JSON-RPC result for a server request. */
  respond(id: RequestId, result: unknown): void {
    if (!this.openServerRequests.delete(id)) {
      this.log('warn', 'Answering a Codex server request that is not open', { id });
    }
    this.send({ id, result });
  }

  /**
   * Send a JSON-RPC error back to the server.
   *
   * Every server-initiated request must be answered. Codex blocks the turn
   * waiting for a reply, so an unanswered request stalls the session with
   * nothing surfaced to the user — far worse than an explicit rejection,
   * which Codex can report and recover from.
   */
  respondWithError(id: RequestId, code: number, message: string): void {
    this.openServerRequests.delete(id);
    this.log('warn', `RPC error response → id=${id}`, { code, message });
    this.send({ id, error: { code, message } });
  }

  // ── Inbound dispatch ────────────────────────────────────────────────────

  private dispatch(msg: Record<string, unknown>): void {
    const hasId = 'id' in msg && (typeof msg.id === 'number' || typeof msg.id === 'string');
    const hasMethod = typeof msg.method === 'string';

    if (hasId && !hasMethod) {
      this.handleResponse(msg);
    } else if (hasId && hasMethod) {
      this.handleServerRequest(msg.id as RequestId, msg.method as string, msg.params);
    } else if (hasMethod) {
      this.handleNotification(msg.method as string, msg.params);
    } else {
      this.handleUnknownMessage(msg);
    }
  }

  private handleNotification(method: string, params: unknown): void {
    if (!isKnownNotificationMethod(method)) {
      this.log('warn', 'Unrecognized Codex notification', { method });
      this.surfaceUnrecognized({ kind: 'notification', method, params });
      return;
    }
    const notification = { method, params } as ServerNotification;
    this.trackNotification(notification);
    this.invokeHandler('onCodexNotification', () => this.opts.onCodexNotification?.(notification));
  }

  private trackNotification(notification: ServerNotification): void {
    switch (notification.method) {
      case 'turn/started':
        if (notification.params?.turn?.id) {
          this.activeTurns.set(notification.params.threadId, notification.params.turn.id);
        }
        break;
      case 'turn/completed':
        if (notification.params?.turn?.id) {
          this.completedTurns.set(notification.params.threadId, notification.params.turn.id);
        }
        if (this.activeTurns.get(notification.params?.threadId) === notification.params?.turn?.id) {
          this.activeTurns.delete(notification.params.threadId);
        }
        break;
      case 'serverRequest/resolved':
        // Codex withdrew the request itself (the turn ended or was interrupted).
        this.openServerRequests.delete(notification.params?.requestId);
        break;
      default:
        break;
    }
  }

  private handleServerRequest(id: RequestId, method: string, params: unknown): void {
    if (!isKnownServerRequestMethod(method)) {
      this.log('warn', 'Unrecognized Codex server request; answering method-not-found', { id, method });
      this.send({ id, error: { code: CODEX_RPC_METHOD_NOT_FOUND, message: `Clubhouse does not support '${method}'` } });
      this.surfaceUnrecognized({ kind: 'request', id, method, params });
      return;
    }

    this.openServerRequests.set(id, method);
    const handler = this.opts.onCodexServerRequest;
    if (!handler) {
      this.respondWithError(id, CODEX_RPC_METHOD_NOT_FOUND, `No handler for '${method}'`);
      return;
    }
    const request = { id, method, params } as ServerRequest;
    const failIfOpen = () => {
      if (this.openServerRequests.has(id)) {
        this.respondWithError(id, CODEX_RPC_INTERNAL_ERROR, `Clubhouse failed to handle '${method}'`);
      }
    };
    let returned: void | Promise<void> = undefined;
    const ok = this.invokeHandler('onCodexServerRequest', () => { returned = handler(request); });
    if (!ok) {
      failIfOpen();
    } else if (returned && typeof (returned as Promise<void>).then === 'function') {
      (returned as Promise<void>).then(undefined, (err: unknown) => {
        this.log('error', 'Codex onCodexServerRequest handler rejected', {
          error: err instanceof Error ? err.message : String(err),
        });
        failIfOpen();
      });
    }
  }

  private handleUnknownMessage(msg: Record<string, unknown>): void {
    this.log('warn', 'Codex message with neither id nor method', { keys: Object.keys(msg) });
    this.surfaceUnrecognized({ kind: 'other', message: msg });
  }

  private surfaceUnrecognized(message: CodexUnrecognizedMessage): void {
    this.invokeHandler('onUnrecognizedMessage', () => this.opts.onUnrecognizedMessage?.(message));
  }

  /** Run a consumer callback so a throwing handler can't break stdout parsing. */
  private invokeHandler(name: string, fn: () => void): boolean {
    try {
      fn();
      return true;
    } catch (err) {
      tel.exception(Object.assign(new Error('codex_consumer_handler_failed'), { stack: undefined }), { origin: 'main', handled: true });
      this.log('error', `Codex ${name} handler threw`, {
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  private handleResponse(msg: Record<string, unknown>): void {
    const id = msg.id as RequestId;
    const pending = this.pending.get(id);
    if (!pending) {
      this.log('warn', 'RPC response for unknown request', { id });
      return;
    }
    this.pending.delete(id);

    if (msg.error) {
      const err = msg.error as { code?: number; message?: string; data?: unknown };
      this.log('error', `RPC error ← id=${id}`, {
        code: err.code,
        message: err.message,
        data: err.data,
      });
      pending.reject(new RpcError(err.code ?? -1, err.message ?? 'unknown error', err.data));
    } else {
      this.log('debug', `RPC response ← id=${id}`, { id });
      pending.resolve(msg.result);
    }
  }

  private handleProcessExit(code: number | null, signal: string | null): void {
    const stderr = this.getStderr().trim();
    this.log(code === 0 ? 'info' : 'error', 'Codex app-server process exited', {
      code,
      signal,
      pendingRequests: this.pending.size,
      ...(stderr ? { stderr: stderr } : {}),
    });
    this.flush();
    this.rejectAllPending(new ProcessExitedError(code, signal));
    this.logRedactor.endRun();
    this.opts.onExit?.(code, signal);
    // Last: the flush above can repopulate these.
    this.activeTurns.clear();
    this.completedTurns.clear();
    this.openServerRequests.clear();
  }

  private rejectAllPending(err: Error): void {
    for (const [, { reject }] of this.pending) {
      reject(err);
    }
    this.pending.clear();
  }
}
