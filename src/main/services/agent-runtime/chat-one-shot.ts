/**
 * One-shot runs on the chat runtime (#5455): start, send one mission, finish
 * when its turn ends, stop. The chat counterpart of a headless run
 * (../headless-manager.ts), for callers with nobody there to answer prompts.
 * Nothing uses it yet; moving headless callers here is #5456.
 *
 * Unattended rule: what the run may do is set by its level and tool rules. The
 * CLI runs what those cover without asking, so a request that still reaches the
 * host is something they don't cover (a safety check kept in every mode, an
 * organization's policy, a user's ask rule). It is denied at once, at every
 * level: a headless run has nobody to approve it either.
 *
 * It drives ChatAgentRuntime through its public API only. What each provider's
 * headless command does that its chat driver can't yet is in
 * shared/providers/headless-to-chat-gaps.ts.
 */

import * as os from 'os';
import type { ChatDriver, ChatDriverStartOptions, ChatEvent, PermissionOption, RuntimeExitInfo, TokenUsage } from '../../../shared/chat';
import { appLog } from '../log-service';
import { ChatAgentRuntime, type ChatAgentRuntimeOptions } from './chat-runtime';

export type ChatOneShotStatus = 'completed' | 'failed' | 'cancelled';

/** The runtime methods a one-shot run uses. ChatAgentRuntime has them all. */
export type ChatOneShotRuntime = Pick<ChatAgentRuntime,
  'start' | 'stop' | 'interrupt' | 'onEvent' | 'onExit' | 'respondPermission' | 'answerQuestion'
  | 'getPendingPermissionOptions' | 'hasPendingQuestion'>;

export interface ChatOneShotOptions extends Omit<ChatDriverStartOptions, 'signal'> {
  /** Runs the CLI. The caller picks it, e.g. with resolveChatDriver. */
  driver: ChatDriver;
  /** The one message sent. Must not be blank. */
  mission: string;
  /** Aborting it cancels the run, as `cancel()` does. */
  signal?: AbortSignal;
  /** Makes the runtime. For tests, and for callers that register or observe it. */
  createRuntime?: (options: ChatAgentRuntimeOptions) => ChatOneShotRuntime;
}

/** A permission request the run answered. Always a denial: see the unattended rule above. */
export interface ChatOneShotPermission {
  requestId: string;
  toolName?: string;
  toolCallId?: string;
  title: string;
  decision: 'deny';
  optionId: string;
}

/**
 * The run's own figures, counted as HeadlessUsageAccumulator does:
 * `inputTokens` includes cache reads and writes, and a figure the provider did
 * not report is absent rather than zero.
 */
export interface ChatOneShotUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  costUsd?: number;
}

export interface ChatOneShotResult {
  status: ChatOneShotStatus;
  /**
   * 0 only for a completed run. A failed run has the CLI's own code when it
   * exited by itself with one, else 1 (what the one-off command exits with: a
   * chat CLI outlives its turn). A cancelled run is 128 + SIGTERM, as a
   * stopped headless run reports.
   */
  exitCode: number;
  /** The main agent's last message, or null when it wrote none. */
  summary: string | null;
  usage: ChatOneShotUsage;
  appliedPermissions: ChatOneShotPermission[];
  /** Everything the runtime published during the run, in order. */
  events: ChatEvent[];
  /** Why a failed run failed, when known. */
  error?: string;
}

export interface ChatOneShotHandle {
  /** Settles once the runtime has stopped. Never rejects. */
  readonly result: Promise<ChatOneShotResult>;
  /** Stop the run. No effect once it has finished. */
  cancel(): void;
}

const CANCELLED_EXIT_CODE = 128 + os.constants.signals.SIGTERM;

/**
 * A CLI that dies mid-turn ends its turn first and reports its exit right
 * after. How long a failed turn waits for that exit code before the run stops
 * a CLI that is still up.
 */
const EXIT_CODE_GRACE_MS = 1_000;

interface Outcome { status: ChatOneShotStatus; exitCode: number; error?: string }

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** What the agent is told with a denial, where its driver can say. */
const DENIED_MESSAGE = 'This run is unattended, so nobody can approve this. Continue without it.';

/** The narrowest refusal. Never "always", which would save a rule to the user's settings. */
function denialOption(options: readonly PermissionOption[]): PermissionOption | undefined {
  return options.find((o) => o.kind === 'reject_once') ?? options.find((o) => o.kind === 'cancel_turn');
}

/** Summary and usage, from the main agent's events. */
class OneShotReport {
  private readonly streamed = new Map<string, string>();
  private summary: string | null = null;
  private turnTokens: TokenUsage | undefined;
  private turnCostUsd: number | undefined;
  private sessionCostUsd: number | undefined;

  note(event: ChatEvent): void {
    switch (event.type) {
      case 'agent_message_chunk': {
        if (event.data.subagentId) return;
        const text = (this.streamed.get(event.data.messageId) ?? '') + event.data.text;
        this.streamed.set(event.data.messageId, text);
        if (text.trim()) this.summary = text;
        return;
      }
      case 'agent_message':
        if (!event.data.subagentId && event.data.text.trim()) this.summary = event.data.text;
        return;
      case 'usage':
        if (event.data.subagentId) return;
        if (event.data.scope === 'turn') {
          this.turnTokens = event.data.tokens ?? this.turnTokens;
          this.turnCostUsd = event.data.costUsd ?? this.turnCostUsd;
        } else {
          this.sessionCostUsd = event.data.costUsd ?? this.sessionCostUsd;
        }
        return;
      case 'turn_ended':
        this.turnTokens = event.data.usage ?? this.turnTokens;
        this.turnCostUsd = event.data.costUsd ?? this.turnCostUsd;
        return;
    }
  }

  result(): { summary: string | null; usage: ChatOneShotUsage } {
    const t = this.turnTokens;
    // A resumed session's first turn has no cost of its own; headless reports the session's total there too.
    const costUsd = this.turnCostUsd ?? this.sessionCostUsd;
    return {
      summary: this.summary,
      usage: {
        ...(t?.input !== undefined && { inputTokens: t.input }),
        ...(t?.output !== undefined && { outputTokens: t.output }),
        ...(t?.cachedInput !== undefined && { cacheReadTokens: t.cachedInput }),
        ...(t?.cacheWrite !== undefined && { cacheCreationTokens: t.cacheWrite }),
        ...(costUsd !== undefined && { costUsd }),
      },
    };
  }
}

function runtimeOptions(options: ChatOneShotOptions): ChatAgentRuntimeOptions {
  const {
    driver, mission: _mission, signal: _signal, createRuntime: _createRuntime,
    model, resumeNativeSessionId, ...start
  } = options;
  return {
    agentId: start.agentId,
    permissionLaunch: { kind: 'ordinary', agentId: start.agentId },
    provider: start.provider,
    driverId: driver.id,
    cwd: start.cwd,
    level: start.level,
    systemPrompt: start.systemPrompt,
    resumeNativeSessionId,
    // The run ends itself; an idle sleep would look like an exit.
    idleTimeoutMs: 0,
    startSession: (resumeId, signal) => driver.start({
      ...start,
      ...(model && model !== 'default' && { model }),
      ...(resumeId && { resumeNativeSessionId: resumeId }),
      signal,
    }),
  };
}

async function execute(options: ChatOneShotOptions, cancelled: AbortSignal): Promise<ChatOneShotResult> {
  const { agentId, mission } = options;
  const events: ChatEvent[] = [];
  const appliedPermissions: ChatOneShotPermission[] = [];
  const report = new OneShotReport();
  const result = (outcome: Outcome): ChatOneShotResult => ({ ...outcome, ...report.result(), appliedPermissions, events });
  if (cancelled.aborted) return result({ status: 'cancelled', exitCode: CANCELLED_EXIT_CODE });

  let settled = false;
  let finish!: (outcome: Outcome) => void;
  const finished = new Promise<Outcome>((resolve) => {
    finish = (outcome) => {
      settled = true;
      resolve(outcome);
    };
  });
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let opened = false;
  let turnRunning = false;
  let systemTurn = false;
  let lastError: string | undefined;

  const fail = (exitCode: number, error = lastError) => finish({ status: 'failed', exitCode, ...(error !== undefined && { error }) });
  /** Fail, with the CLI's own exit code if it turns out to have exited. */
  const failAfterGrace = (error?: string) => {
    lastError = error ?? lastError;
    graceTimer ??= setTimeout(() => fail(1), EXIT_CODE_GRACE_MS);
  };

  let runtime: ChatOneShotRuntime;
  try {
    runtime = (options.createRuntime ?? ((o: ChatAgentRuntimeOptions) => new ChatAgentRuntime(o)))(runtimeOptions(options));
  } catch (err) {
    // telemetry-exempt: the run's result carries the failure. There is no runtime to stop.
    return result({ status: 'failed', exitCode: 1, error: errorText(err) });
  }

  const denyPermission = async (data: Extract<ChatEvent, { type: 'permission_request' }>['data']) => {
    const option = denialOption(data.options);
    if (!option) {
      fail(1, `"${data.title}" needs approval and offers no way to refuse.`);
      return;
    }
    try {
      await runtime.respondPermission(data.requestId, option.optionId, { message: DENIED_MESSAGE });
      appliedPermissions.push({
        requestId: data.requestId,
        ...(data.toolName !== undefined && { toolName: data.toolName }),
        ...(data.toolCallId !== undefined && { toolCallId: data.toolCallId }),
        title: data.title,
        decision: 'deny',
        optionId: option.optionId,
      });
    } catch (err) {
      // telemetry-exempt: a request still open fails the run with this error; a withdrawn one needs no answer.
      if (runtime.getPendingPermissionOptions(data.requestId)) fail(1, `Could not answer "${data.title}": ${errorText(err)}`);
    }
  };

  const dismissQuestion = async (requestId: string) => {
    try {
      // The contract has no "decline": no answers is how a client says nobody replied.
      await runtime.answerQuestion(requestId, {});
    } catch (err) {
      // telemetry-exempt: a question still open fails the run with this error; a withdrawn one needs no answer.
      if (runtime.hasPendingQuestion(requestId)) fail(1, `Could not dismiss a question: ${errorText(err)}`);
    }
  };

  const onEvent = (event: ChatEvent) => {
    events.push(event);
    if (settled) return;
    report.note(event);
    switch (event.type) {
      case 'session_started':
        opened = true;
        return;
      case 'permission_request':
        void denyPermission(event.data);
        return;
      case 'question':
        void dismissQuestion(event.data.requestId);
        return;
      case 'error':
        lastError = event.data.message;
        return;
      case 'turn_started':
        turnRunning = true;
        systemTurn = event.data.trigger === 'system';
        return;
      case 'turn_ended': {
        turnRunning = false;
        // The agent's own work (e.g. a compaction) carries no mission.
        if (systemTurn) {
          systemTurn = false;
          return;
        }
        const { stopReason } = event.data;
        if (stopReason === 'cancelled') finish({ status: 'cancelled', exitCode: CANCELLED_EXIT_CODE });
        else if (stopReason === 'error' || stopReason === 'timeout') failAfterGrace();
        else if (stopReason === 'max_turns') fail(1, lastError ?? 'The run reached its turn limit.');
        // A reply cut short or refused is still a successful result to headless.
        else finish({ status: 'completed', exitCode: 0 });
        return;
      }
    }
  };

  const onExit = (info: RuntimeExitInfo) => {
    // Stopped by someone else, e.g. the app shutting down.
    if (info.reason === 'stopped') finish({ status: 'cancelled', exitCode: CANCELLED_EXIT_CODE });
    else fail(info.exitCode || 1, lastError ?? 'The CLI exited before the turn ended.');
  };

  const onCancel = () => {
    const interrupt = turnRunning;
    finish({ status: 'cancelled', exitCode: CANCELLED_EXIT_CODE });
    // A graceful close lets the CLI go on with its turn for a while; an interrupt halts the work now.
    // telemetry-exempt: best effort, the stop that follows ends the CLI either way.
    if (interrupt) void runtime.interrupt().catch((): void => undefined);
  };

  const unsubscribe: Array<() => void> = [];
  try {
    unsubscribe.push(runtime.onEvent(onEvent), runtime.onExit(onExit));
    cancelled.addEventListener('abort', onCancel, { once: true });
    // Opens the session, then sends the mission as its first prompt.
    runtime.start(mission).catch((err: unknown) => {
      // telemetry-exempt: the run's result carries the failure.
      if (opened) failAfterGrace(errorText(err));
      else fail(1, errorText(err));
    });
    const outcome = await finished;
    return result(outcome);
  } catch (err) {
    // telemetry-exempt: the run's result carries the failure.
    return result({ status: 'failed', exitCode: 1, error: errorText(err) });
  } finally {
    clearTimeout(graceTimer);
    cancelled.removeEventListener('abort', onCancel);
    try {
      await runtime.stop();
    } catch (err) {
      // telemetry-exempt: logged; the run's outcome is already known.
      appLog('core:chat', 'warn', 'Could not stop a one-shot chat run cleanly', { meta: { agentId, error: errorText(err) } });
    }
    for (const off of unsubscribe) off();
  }
}

/** Start a one-shot run. Throws only for a blank mission; every other failure is in the result. */
export function startChatOneShot(options: ChatOneShotOptions): ChatOneShotHandle {
  if (!options.mission.trim()) throw new Error('A one-shot chat run needs a mission');
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const { signal } = options;
  if (signal?.aborted) cancel();
  else signal?.addEventListener('abort', cancel, { once: true });
  const result = execute(options, controller.signal).finally(() => signal?.removeEventListener('abort', cancel));
  return { result, cancel };
}

/** Run one mission to its end and stop the agent. */
export async function runChatOneShot(options: ChatOneShotOptions): Promise<ChatOneShotResult> {
  return startChatOneShot(options).result;
}
