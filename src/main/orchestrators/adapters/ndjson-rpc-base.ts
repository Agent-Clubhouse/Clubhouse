import { tel } from '../../telemetry/facade';
import { LogRedactor } from '../../../shared/log-redaction';
import { spawn, type ChildProcess } from 'child_process';
import { stopStructuredChild } from './stop-structured-child';
import { cleanInheritedEnv, cleanSpawnEnv } from '../../util/shell';

/** Rejection for requests still pending when the agent process exits. */
export class ProcessExitedError extends Error {
  constructor(readonly code: number | null, readonly signal: string | null) {
    super(`Process exited with code ${code}, signal ${signal}`);
    this.name = 'ProcessExitedError';
  }
}

/** Default RPC request timeout (ms). Prevents indefinite hangs on init failures. */
export const DEFAULT_RPC_TIMEOUT_MS = 30_000;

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

export interface BaseRpcOpts {
  binary: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** RPC request timeout in milliseconds (default: 30000) */
  rpcTimeoutMs?: number;
  /** Spawn with windowsVerbatimArguments (args are pre-quoted for cmd.exe). */
  windowsVerbatimArguments?: boolean;
  /** Called for notifications (method, no id) */
  onNotification?: (method: string, params: unknown) => void;
  /** Called for server-initiated requests (method + id) */
  onServerRequest?: (id: number | string, method: string, params: unknown) => void;
  /** Called with the length of each stdout line before it is dispatched (timing logs). */
  onLine?: (length: number) => void;
  /** Called when the process exits */
  onExit?: (code: number | null, signal: string | null) => void;
  /** Optional logger for diagnostic messages */
  onLog?: (level: 'debug' | 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>) => void;
}

/**
 * Shared base for JSON-RPC-over-stdio clients that communicate via NDJSON.
 *
 * Provides: process lifecycle, NDJSON line-buffered parsing, request/response
 * dispatching, pending-map management, and cleanup. Subclasses supply the
 * protocol-specific message formatting and initialization handshake.
 *
 * Log strings are parameterized via three abstract label properties so that
 * each subclass can preserve its exact existing log output.
 */
export abstract class NdjsonRpcBase<TOpts extends BaseRpcOpts> {
  protected proc: ChildProcess | null = null;
  private processExitObserved = false;
  protected nextId = 1;
  protected pending = new Map<
    number | string,
    { resolve: (result: unknown) => void; reject: (err: Error) => void }
  >();
  protected opts: TOpts;
  protected killed = false;
  private stopping: Promise<boolean> = Promise.resolve(true);
  protected stderrBuffer: string[] = [];
  private chunks: string[] = [];

  /**
   * Label used in stderr and spawn-error log messages.
   * e.g. 'ACP process' → "ACP process stderr"
   */
  protected abstract readonly processLabel: string;

  /**
   * Label used in process-exit log messages.
   * e.g. 'ACP process' → "ACP process exited"
   */
  protected abstract readonly exitLabel: string;

  /**
   * Label used in malformed-JSON log messages.
   * e.g. 'ACP' → "Malformed JSON line from ACP stdout"
   */
  protected abstract readonly malformedLabel: string;

  protected readonly logRedactor: LogRedactor;

  constructor(opts: TOpts) {
    this.opts = opts;
    this.logRedactor = new LogRedactor(opts.args);
  }

  protected log(level: 'debug' | 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>): void {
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
      if (!gone) this.log('error', `${this.processLabel} is still running after a forced kill`, { pid: proc.pid });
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

  protected spawnProcess(): void {
    this.processExitObserved = false;
    this.proc = spawn(this.opts.binary, this.opts.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: this.opts.cwd,
      // Codex app-server: never hand it the host Claude
      // Code session's markers or messaging socket, even if a caller's env
      // (or process.env, when none is given) carries them. process.env is
      // Clubhouse's own, so it also loses any inherited agent nonce (#2222).
      env: cleanSpawnEnv({ ...(this.opts.env ?? cleanInheritedEnv({ ...process.env })) }),
      ...(this.opts.windowsVerbatimArguments && { windowsVerbatimArguments: true }),
    });

    this.logRedactor.startRun();
    this.proc.stdout?.setEncoding('utf8');
    this.proc.stdout?.on('data', (chunk: string) => this.feed(chunk));

    const stderrLog = this.logRedactor.stream();
    const logStderr = (text: string) => { if (text.trim()) this.log('warn', `${this.processLabel} stderr`, { text: text.trim() }); };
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
      this.log('error', `${this.processLabel} spawn error`, { error: err.message });
      this.rejectAllPending(err);
      this.opts.onExit?.(null, null);
    });
  }

  protected send(msg: Record<string, unknown>): void {
    if (!this.proc?.stdin?.writable) return;
    this.proc.stdin.write(JSON.stringify(msg) + '\n');
  }

  /** Write an RPC request line or throw ProcessExitedError before handoff if stdin is gone/unwritable. */
  protected sendStrict(msg: Record<string, unknown>, onBeforeWrite?: () => void): void {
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
      this.opts.onLine?.(line.length);
      try {
        const parsed = JSON.parse(line);
        this.dispatch(parsed);
      } catch (err) {
        // telemetry-exempt: malformed JSON (SyntaxError) is expected CLI noise; other dispatch failures are reported.
        if (!(err instanceof SyntaxError)) {
          tel.exception(Object.assign(new Error('ndjson_rpc_line_dispatch_failed'), { stack: undefined }), { origin: 'main', handled: true });
        }
        this.log('warn', `Malformed JSON line from ${this.malformedLabel} stdout`, {
          line: line,
        });
      }
    }

    const remainder = start < buffer.length ? buffer.substring(start) : '';
    this.chunks = remainder ? [remainder] : [];
  }

  protected flush(): void {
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

  protected dispatch(msg: Record<string, unknown>): void {
    const hasId = 'id' in msg && msg.id !== undefined;
    const hasMethod = 'method' in msg && typeof msg.method === 'string';

    if (hasId && !hasMethod) {
      this.handleResponse(msg);
    } else if (hasId && hasMethod) {
      this.opts.onServerRequest?.(
        msg.id as number | string,
        msg.method as string,
        msg.params,
      );
    } else if (hasMethod) {
      this.opts.onNotification?.(msg.method as string, msg.params);
    } else {
      this.handleUnknownMessage(msg);
    }
  }

  /** Called for messages that have neither an `id` nor a `method`. Override to customize. */
  protected handleUnknownMessage(msg: Record<string, unknown>): void {
    this.log('warn', `${this.processLabel} message with neither id nor method`, {
      keys: Object.keys(msg),
    });
  }

  protected abstract handleResponse(msg: Record<string, unknown>): void;

  protected handleProcessExit(code: number | null, signal: string | null): void {
    const stderr = this.getStderr().trim();
    this.log(code === 0 ? 'info' : 'error', `${this.exitLabel} exited`, {
      code,
      signal,
      pendingRequests: this.pending.size,
      ...(stderr ? { stderr: stderr } : {}),
    });
    this.flush();
    this.rejectAllPending(new ProcessExitedError(code, signal));
    this.logRedactor.endRun();
    this.opts.onExit?.(code, signal);
  }

  protected rejectAllPending(err: Error): void {
    for (const [, { reject }] of this.pending) {
      reject(err);
    }
    this.pending.clear();
  }

  abstract request(method: string, params?: unknown, options?: RpcRequestOptions): Promise<unknown>;
  abstract notify(method: string, params?: unknown): void;
  abstract respond(id: number | string, result: unknown): void;
  abstract start(): Promise<unknown>;
}
