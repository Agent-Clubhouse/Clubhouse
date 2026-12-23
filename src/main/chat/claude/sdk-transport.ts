import { withTimeout, settleWithin } from '../../services/timing';
import { installationOf } from '../../services/mcp-installations/launch-plan';
import { StringDecoder } from 'string_decoder';
import { ChatNonAdmissionError } from '../../../shared/chat/runtime';
import { LogRedactor } from '../../../shared/log-redaction';
import type { ChildProcess } from 'child_process';
import type {
  Options,
  PermissionResult,
  Query,
  SDKUserMessage,
  SpawnedProcess,
} from '@anthropic-ai/claude-agent-sdk';
import { AsyncQueue } from '../../orchestrators/adapters/async-queue';
import type { ClaudePermissionMode } from './events';
import { initializedFromWire, type ClaudeWireMessage } from './normalizer';
import { loadClaudeAgentSdk } from './sdk-loader';
import { stopStructuredChild } from '../../orchestrators/adapters/stop-structured-child';
import { killStructuredChild } from '../../orchestrators/adapters/structured-spawn';
import { throwIfStartAborted, untilStartAborted } from '../../orchestrators/adapters/start-abort';
import { buildClaudeEnv, spawnClaude } from './spawn';
import {
  appliedSettingsFromWire,
  ClaudeStartupTimeoutError,
  ClaudeTransportBase,
  toWireUserMessage,
  type ClaudeAppliedSettings,
  type ClaudeEffort,
  type ClaudeTransportLog,
  type ClaudeTransportOptions,
  type ClaudeUserInput,
} from './transport';

type ClaudeAgentSdk = Awaited<ReturnType<typeof loadClaudeAgentSdk>>;

/** How long close() waits for the CLI to exit on its own after stdin ends. */
const CLOSE_GRACE_MS = 5_000;

/**
 * Clubhouse's own budget for the SDK's `initialize` handshake
 * (`query.initializationResult()`), independent of anything the SDK enforces.
 * It covers real starts too (resume, MCP servers, a command prefix), not just
 * the probe. Past it, start() closes the query (which kills the CLI) and throws
 * ClaudeStartupTimeoutError, so preflight fails and the agent opens in the
 * terminal. Model turns have no such deadline.
 */
export const SDK_INIT_TIMEOUT_MS = 30_000;

/**
 * The Claude chat transport: the Claude Agent SDK's `query()` with
 * streaming input, pointed at the user's own `claude`
 * (docs/structured-chat-research.md §7 "SdkTransport").
 *
 * The SDK is loaded lazily from its own webpack chunk. Its bundled CLI binary
 * is never used: `pathToClaudeCodeExecutable` is always the user's install,
 * and the process is spawned through Clubhouse's own spawn rules.
 */
export class ClaudeSdkTransport extends ClaudeTransportBase {
  private readonly input = new AsyncQueue<SDKUserMessage>();
  private query: Query | null = null;
  private child: ChildProcess | null = null;
  private processExitObserved = false;
  private pump: Promise<void> | null = null;
  private installationClosed = false;

  constructor(
    opts: ClaudeTransportOptions,
    /** Injectable for tests. */
    private readonly loadSdk: () => Promise<Pick<ClaudeAgentSdk, 'query'>> = loadClaudeAgentSdk,
  ) {
    super(opts);
  }

  async start(): Promise<void> {
    if (this.query) throw new Error('Claude SDK transport already started');
    const { opts } = this;
    throwIfStartAborted(opts.signal);
    const sdk = await this.loadSdk();
    // Loading the SDK chunk is async, so check again before anything spawns.
    throwIfStartAborted(opts.signal);
    const options: Options = {
      cwd: opts.cwd,
      pathToClaudeCodeExecutable: opts.binary,
      env: buildClaudeEnv(opts.env),
      permissionMode: opts.permissionMode,
      allowDangerouslySkipPermissions: opts.permissionMode === 'bypassPermissions' || undefined,
      model: opts.model,
      effort: opts.effort,
      ...(opts.autocompact && { extraArgs: { autocompact: opts.autocompact } }),
      // Top-level only: the Clubhouse bridge is a stdio server, never an in-process SDK server
      // or one inside an agent definition (SDK 0.3.327 ignores those). Delivery is pinned to the
      // command line: SDK 0.3.333 made 'initialize' the default, which needs Claude Code 2.1.326
      // or newer, so a user's older install would fail to start the session.
      mcpServers: opts.mcpServers as Options['mcpServers'],
      mcpServersDelivery: 'argv',
      resume: opts.resume,
      ...(opts.continueLatest === true && !opts.resume && { continue: true }),
      forkSession: opts.forkSession,
      resumeSessionAt: opts.resumeSessionAt,
      includePartialMessages: opts.includePartialMessages ?? true,
      // Keep Claude Code's own prompt, as the TUI does; omitting it gives an empty prompt.
      systemPrompt: { type: 'preset', preset: 'claude_code', append: opts.appendSystemPrompt },
      allowedTools: opts.allowedTools,
      disallowedTools: opts.disallowedTools,
      additionalDirectories: opts.additionalDirectories,
      ...(opts.persistSession === false && { persistSession: false }),
      canUseTool: async (toolName, input, o) => {
        const requestId = this.chatRequestId((o as { requestId?: string }).requestId ?? o.toolUseID);
        // The SDK passes these at run time but leaves them out of its public types.
        const extra = o as { decisionReasonType?: unknown; decisionReasonCode?: unknown };
        const result = await this.awaitPermission({
          kind: 'permission_request',
          requestId,
          toolName,
          input,
          toolCallId: o.toolUseID,
          suggestions: o.suggestions ?? [],
          title: o.title,
          description: o.description,
          displayName: o.displayName,
          blockedPath: o.blockedPath,
          decisionReason: o.decisionReason,
          decisionReasonType: typeof extra.decisionReasonType === 'string' ? extra.decisionReasonType : undefined,
          decisionReasonCode: typeof extra.decisionReasonCode === 'string' ? extra.decisionReasonCode : undefined,
          agentId: o.agentID,
        }, o.signal);
        // Cancelled by the CLI: the SDK drops this answer, but canUseTool must return one.
        return (result ?? { behavior: 'deny', message: 'Request cancelled', toolUseID: o.toolUseID }) as PermissionResult;
      },
      spawnClaudeCodeProcess: (so) => {
        const child = sdkSpawnHook(so, opts.commandPrefix, (level, message, meta) => this.log(level, message, meta), this.logRedactor);
        this.child = child;
        child.once('exit', () => { this.processExitObserved = true; });
        return child as unknown as SpawnedProcess;
      },
    };

    this.log('info', 'Starting Claude SDK session', {
      binary: opts.binary, cwd: opts.cwd, permissionMode: opts.permissionMode, resume: opts.resume,
    });
    const installation = installationOf(opts);
    const query = installation ? installation.open(sdk, this.input, options) : sdk.query({ prompt: this.input, options });
    this.query = query;
    this.pump = this.drain(query);
    let init: Awaited<ReturnType<Query['initializationResult']>>;
    try {
      init = await untilStartAborted(this.initialized(query), opts.signal, () => this.abandonStartup(query));
      installation?.check();
    } catch (error) {
      if (!installation) throw error;
      if (!this.installationClosed) this.abandonStartup(query);
      throw new Error('MCP installation unavailable for this launch');
    }
    this.pushEvent(initializedFromWire(init as unknown as Record<string, unknown>));
  }

  /** `initializationResult()` under SDK_INIT_TIMEOUT_MS; on timeout, closes the query and its CLI first. */
  private async initialized(query: Query): ReturnType<Query['initializationResult']> {
    try {
      return await withTimeout(query.initializationResult(), SDK_INIT_TIMEOUT_MS, () => new ClaudeStartupTimeoutError(SDK_INIT_TIMEOUT_MS));
    } catch (err) {
      if (err instanceof ClaudeStartupTimeoutError) {
        this.log('warn', 'Claude SDK initialization timed out; closing query', { timeoutMs: SDK_INIT_TIMEOUT_MS });
        this.abandonStartup(query);
      }
      throw err;
    }
  }

  /**
   * Close a start that won't complete. query.close() ends stdin and kills only
   * after a delay (and, on Windows, not a .cmd shim's tree), so kill the CLI's
   * tree directly first.
   */
  private abandonStartup(query: Query): void {
    this.closeInstallation();
    if (this.child) void stopStructuredChild(this.child, { endStdin: false });
    if (installationOf(this.opts)) return;
    try {
      query.close();
    } catch (err) {
      // telemetry-exempt: best-effort query cleanup after startup has already failed.
      this.log('warn', 'Claude SDK query close failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private closeInstallation(): void {
    const plan = installationOf(this.opts);
    if (!plan || this.installationClosed) return;
    this.installationClosed = true;
    try { plan.close(); } finally {
      try { this.query?.close(); } catch {
        // telemetry-exempt: retired session, suppress provider diagnostics.
      }
    }
  }

  private async drain(query: Query): Promise<void> {
    let reason: string | undefined;
    try {
      const installation = installationOf(this.opts);
      for await (const msg of query) {
        try { installation?.check(); } catch {
          // telemetry-exempt: retire before iterator cleanup can suspend.
          this.closeInstallation();
          return;
        }
        this.pushWire(msg as unknown as ClaudeWireMessage);
      }
    } catch (err) {
      // telemetry-exempt: installation-backed runs suppress stream-failure diagnostics; other runs log and emit a fatal error event below.
      if (installationOf(this.opts)) return;
      reason = err instanceof Error ? err.message : String(err);
      this.log('error', 'Claude SDK stream failed', { error: reason });
      this.pushEvent({ kind: 'error', message: reason, fatal: true });
    } finally {
      this.closeInstallation();
      const status = await this.childExit();
      this.end(status.code, status.signal, reason);
    }
  }

  /** The CLI's exit status; the stream can end a moment before the process does. */
  private async childExit(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    const child = this.child;
    if (!child) return { code: null, signal: null };
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, CLOSE_GRACE_MS);
        timer.unref?.();
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    return { code: child.exitCode, signal: child.signalCode };
  }

  send(input: ClaudeUserInput, onBeforeWrite?: () => void): void {
    this.logRedactor.remember(input);
    if (!this.query || this.isEnded) {
      throw new ChatNonAdmissionError('Claude SDK session is not running', {
        stage: 'before_write',
        code: 'session_not_open',
      });
    }
    const wire = toWireUserMessage(input, this.sessionId) as unknown as SDKUserMessage;
    onBeforeWrite?.();
    installationOf(this.opts)?.check();
    this.input.push(wire);
  }

  async interrupt(): Promise<void> {
    await this.requireQuery().interrupt();
  }

  async setPermissionMode(mode: ClaudePermissionMode): Promise<string | void> {
    return (await this.requireQuery().setPermissionMode(mode))?.mode;
  }

  async setModel(model?: string): Promise<void> {
    await this.requireQuery().setModel(model);
  }

  async setEffort(effort: ClaudeEffort | null): Promise<void> {
    await this.requireQuery().applyFlagSettings({ effortLevel: effort });
  }

  async appliedSettings(): Promise<ClaudeAppliedSettings> {
    // getSettings is on the SDK's Query at runtime but not in its published types.
    const query = this.requireQuery() as Query & { getSettings?: () => Promise<unknown> };
    if (!query.getSettings) return {};
    return appliedSettingsFromWire(await query.getSettings());
  }

  async contextUsage(): Promise<unknown> {
    return this.requireQuery().getContextUsage();
  }

  async planUsage(): Promise<unknown> {
    // Experimental in the SDK: absent from older versions, so the driver treats it as optional.
    const query = this.requireQuery() as Query & { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: (o: { skipBehaviors?: boolean }) => Promise<unknown> };
    if (!query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET) return null;
    return query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
  }

  async mcpServerStatus(): Promise<unknown> {
    // Typed in the SDK this repo pins; checked anyway, so an older SDK just has no reasons to give.
    const query = this.requireQuery() as Partial<Pick<Query, 'mcpServerStatus'>>;
    if (typeof query.mcpServerStatus !== 'function') return undefined;
    return query.mcpServerStatus();
  }

  hasExited(): boolean {
    return this.processExitObserved || !!this.child && (this.child.exitCode != null || this.child.signalCode != null);
  }

  async stopForRestart(): Promise<{ exitConfirmed: boolean }> {
    await this.close();
    return { exitConfirmed: this.hasExited() };
  }

  async close(): Promise<void> {
    this.closeInstallation();
    try {
      if (!this.query) return;
      this.input.finish();
      const exited = await settleWithin(this.pump?.then(() => true), CLOSE_GRACE_MS, false, { unref: true });
      // The stream can end while the process lives on, so ask the process too (#4412).
      const child = this.child;
      if (!exited || (child && child.exitCode === null && child.signalCode === null)) {
        this.log('warn', 'Claude did not exit after stdin closed; closing query');
        // query.close() kills only its direct child, which on Windows is a .cmd shim's cmd.exe.
        const stopped = child && stopStructuredChild(child, { endStdin: false });
        if (!this.installationClosed) this.query.close();
        if (stopped && !await stopped) {
          this.log('error', 'Claude is still running after a forced kill', { pid: child?.pid });
        }
        // Bounded too: a query that doesn't end on close must not hang close() (#2274).
        await settleWithin(this.pump, CLOSE_GRACE_MS, undefined, { unref: true });
      }
    } finally {
      this.logRedactor.endRun();
    }
  }

  /**
   * End a CLI that was only asked a question: no prompt was sent, so there is
   * nothing to let it finish. close() would first wait for it to exit by itself.
   */
  async kill(): Promise<void> {
    const killed = this.child && killStructuredChild(this.child, { endStdin: false });
    this.query?.close();
    await killed;
    this.logRedactor.endRun();
  }

  private requireQuery(): Query {
    if (!this.query || this.isEnded) throw new Error('Claude SDK session is not running');
    return this.query;
  }
}

/**
 * Session helpers over the CLI's on-disk JSONL (SDK `listSessions` / `getSessionMessages`).
 *
 * `includeWorktrees` defaults to false here (the SDK defaults to true): each
 * Clubhouse agent runs in its own worktree, so its sessions are the ones for
 * that cwd. Including worktrees also makes the SDK resolve and run
 * `git worktree list`, which can take seconds on Windows.
 */
export async function listClaudeSessions(cwd: string, opts?: { limit?: number; offset?: number; includeWorktrees?: boolean }) {
  const sdk = await loadClaudeAgentSdk();
  return sdk.listSessions({ dir: cwd, limit: opts?.limit, offset: opts?.offset, includeWorktrees: opts?.includeWorktrees ?? false });
}

export async function readClaudeSession(sessionId: string, cwd: string, opts?: { limit?: number; offset?: number }) {
  const sdk = await loadClaudeAgentSdk();
  return sdk.getSessionMessages(sessionId, { dir: cwd, limit: opts?.limit, offset: opts?.offset });
}

/**
 * The Agent SDK's `spawnClaudeCodeProcess` hook: the user's `claude` under
 * the structured spawn rules. The SDK owns the child's stdin, so:
 * - an 'error' listener keeps a late SDK write (EPIPE, write-after-end once
 *   the process is gone) from becoming an uncaught exception in main;
 * - abort kills the process tree without ending stdin itself.
 */
export function sdkSpawnHook(
  so: { command: string; args: string[]; cwd?: string; env: Record<string, string | undefined>; signal: AbortSignal },
  commandPrefix: string | undefined,
  log: ClaudeTransportLog,
  logRedactor = new LogRedactor(so.args),
): ChildProcess {
  const child = spawnClaude({ binary: so.command, args: so.args, cwd: so.cwd, env: so.env, commandPrefix });
  child.stdin?.on('error', (err) => log('warn', 'claude stdin error', logRedactor.meta({ error: err.message })));
  const stderrDecoder = new StringDecoder('utf8');
  const stderrLog = logRedactor.stream();
  const logStderr = (stderr: string) => { if (stderr) log('warn', 'claude stderr', logRedactor.meta({ stderr })); };
  child.stderr?.on('data', (d: Buffer) => logStderr(stderrLog.feed(stderrDecoder.write(d))));
  const flushStderrLog = () => {
    logStderr(stderrLog.feed(stderrDecoder.end()));
    logStderr(stderrLog.flush());
  };
  child.stderr?.on('end', flushStderrLog);
  child.on('close', flushStderrLog);
  so.signal.addEventListener('abort', () => { void stopStructuredChild(child, { endStdin: false }); }, { once: true });
  return child;
}
