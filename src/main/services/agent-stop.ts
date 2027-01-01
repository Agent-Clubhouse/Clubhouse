/** Stopping an agent, and waiting for its exit and the session id that exit saves. */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentRuntime } from '../../shared/chat';
import { OrchestratorId } from '../orchestrators';
import { agentKillRequested } from '../telemetry/agent-telemetry';
import { onAgentExit } from './agent-exit-broadcast';
import { agentRegistry, resolveOrchestrator, untrackAgent } from './agent-registry';
import { isAgentRunning } from './agent-running';
import { getAgentRuntime, isChatAgent } from './agent-runtime';
import { cancelChatStart } from './agent-runtime/chat-spawn';
import { noteKillRequest } from './agent-runtime/sleep-reason';
import * as headlessManager from './headless-manager';
import { logFailure } from './log-failure';
import { appLog } from './log-service';
import * as ptyManager from './pty-manager';
import { noteQuickAgentStop } from './quick-agent-events';
import { assertRemoteManagementAuthority, RemoteManagementAuthorityError } from './remote-management-authority';
import { sessionCaptureFor } from './session-capture-barrier';

/**
 * Wait for an agent that is stopping to exit, and for the session id its exit
 * captures, so a wake right after resumes the right session. Resolves true
 * once the agent has no live session, false if it is still alive after the
 * kill timeout.
 */
export async function waitForAgentStopped(agentId: string): Promise<boolean> {
  if (ptyManager.isRunning(agentId)) {
    // Registered before the check below can yield, so the exit can't slip past.
    const { exited } = waitForAgentExit(agentId);
    await settleKill(agentId, exited);
  } else {
    // Exited already; its session capture may still be in flight.
    while (sessionCaptureFor(agentId)) await sessionCaptureFor(agentId);
  }
  return !isAgentRunning(agentId);
}

/** Past gracefulKill's SIGKILL step (9s), so a timeout means the exit was lost. */
const KILL_WAIT_TIMEOUT_MS = 12_000;

export interface KillAgentOptions {
  /** Restart-only: retain the current runtime unless its provider confirms process exit. */
  confirmRestartExit?: boolean;
  /**
   * Resolve only once the PTY has exited and its session id is persisted.
   * For restarts that resume (runtime switch): without it the respawn reads
   * a stale lastSessionId, and replacing the live PTY drops its exit capture.
   */
  waitForExit?: boolean;
  /** Surface stop failures to callers that must not acknowledge or delete yet. */
  throwOnFailure?: boolean;
  /** Main-process override for a known plain shell, which uses exit, not /exit. */
  exitCommand?: string;
  /** For an agent_tool kill: the name of the agent that asked, shown as the sleep reason. */
  by?: string;
  /** The exit sent to a terminal quick agent after its turn finished: the run ended, nobody stopped it (#4447). */
  quickAutoExit?: boolean;
  /** Main-only, synchronous authorization fence before any stop and after asynchronous preparation. */
  beforeStop?: () => void;
  /** Recheck the stop's authority before each timed terminal escalation. */
  recheckBeforeEscalation?: boolean;
}

export async function killAgent(
  agentId: string,
  projectPath: string,
  orchestrator?: OrchestratorId,
  trigger: 'user' | 'agent_tool' = 'user',
  opts: KillAgentOptions = {},
): Promise<void> {
  // Asked again after every wait, right before the agent is touched.
  const assertMayStop = () => {
    assertRemoteManagementAuthority();
    opts.beforeStop?.();
  };
  assertMayStop();
  appLog('core:agent', 'info', 'Killing agent', { meta: { agentId, trigger, waitForExit: opts.waitForExit === true } });
  agentKillRequested(agentId, trigger);
  noteKillRequest(agentId, { trigger, ...(opts.by ? { by: opts.by } : {}) });
  // Headless finalization knows whether the process had already exited when
  // stop was requested. Do not turn a completed run with held pipes into a cancellation.
  // Nor is the exit sent after a finished turn a person's stop (#4447).
  if (!opts.quickAutoExit && agentRegistry.get(agentId)?.runtime !== 'headless' && !headlessManager.isHeadless(agentId)) noteQuickAgentStop(agentId);
  try {
    // A chat start in progress is cancelled (and its runtime stopped) here.
    const guard = opts.beforeStop ? { beforeStop: assertMayStop } : undefined;
    if (await cancelChatStart(agentId, { throwOnFailure: opts.throwOnFailure, confirmRestartExit: opts.confirmRestartExit, ...guard })) {
      // Cancellation has already broadcast the exit. A restart still needs its writes.
      if (opts.waitForExit) await sessionCaptureFor(agentId);
      return;
    }
    assertMayStop();
    const tracked = agentRegistry.get(agentId);

    if (tracked?.runtime === 'chat' || isChatAgent(agentId)) {
      const runtime = getAgentRuntime(agentId);
      assertMayStop();
      // Subscribe to this runtime before stop: an already-ending chat can
      // resolve stop before its onEnded cleanup registers sleep/history writes.
      const exit = opts.waitForExit && runtime ? originalChatExit(runtime) : undefined;
      try {
        if (opts.confirmRestartExit) {
          const result = await runtime?.stopForRestart?.();
          if (!result?.exitConfirmed) throw new Error('The agent process has not exited. Its queued messages are still held. Try Restart again.');
        } else if (opts.throwOnFailure) await runtime?.stop({ throwOnFailure: true, ...guard });
        else if (guard) await runtime?.stop(guard);
        else await runtime?.stop();
        if (exit) {
          const didExit = await settleKill(agentId, exit.exited);
          if (!didExit && opts.throwOnFailure) throw new Error('Timed out waiting for agent exit');
        }
      } finally { exit?.cancel(); }
      return;
    }
    if (opts.confirmRestartExit) throw new Error('This provider cannot confirm process exit for Restart. Its queued messages are still held.');
    if (tracked?.runtime === 'headless' || (!tracked && headlessManager.isHeadless(agentId))) {
      assertMayStop();
      const exited = opts.waitForExit && headlessManager.isHeadless(agentId) ? waitForAgentExit(agentId).exited : undefined;
      if (!exited) untrackAgent(agentId);
      headlessManager.kill(agentId);
      if (exited) {
        const didExit = await exited;
        if (didExit) untrackAgent(agentId);
        else if (opts.throwOnFailure) throw new Error('Timed out waiting for agent exit');
      }
      return;
    }
    const exitCmd = opts.exitCommand ?? (await resolveOrchestrator(projectPath, tracked?.orchestrator || orchestrator)).getExitCommand();
    assertMayStop();
    const exit = opts.waitForExit && ptyManager.isRunning(agentId) ? waitForAgentExit(agentId) : undefined;
    try {
      if (opts.recheckBeforeEscalation) {
        // Keep the originating review and remote authority for the timed follow-ups.
        const allowEscalation = AsyncLocalStorage.bind(() => {
          try {
            assertMayStop();
            return true;
          } catch (error) {
            // telemetry-exempt: return the original refusal to the waiting caller.
            exit?.fail(error);
            return false;
          }
        });
        ptyManager.gracefulKill(agentId, exitCmd, allowEscalation);
      } else ptyManager.gracefulKill(agentId, exitCmd);
      if (exit) {
        const didExit = await settleKill(agentId, exit.exited);
        if (!didExit && opts.throwOnFailure) throw new Error('Timed out waiting for agent exit');
      }
    } finally { exit?.cancel(); }
  } catch (err) {
    // Driver failures can include arguments, local paths and captured output.
    logFailure('core:agent', 'killAgent failed (process may already be dead)', new Error('Agent stop failed'), { agentId });
    if (opts.confirmRestartExit || opts.throwOnFailure || opts.beforeStop || err instanceof RemoteManagementAuthorityError) throw err;
  }
}

/** Original-instance chat notification; global broadcasts do not identify a runtime. */
function originalChatExit(runtime: AgentRuntime): { exited: Promise<boolean>; cancel(): void } {
  return waitForExit((exited) => runtime.onExit(exited));
}

function waitForAgentExit(agentId: string) {
  return waitForExit((exited) => onAgentExit((id) => { if (id === agentId) exited(); }));
}

/** True on exit, false on timeout or cancellation, or rejects with a stop refusal. */
function waitForExit(subscribe: (exited: () => void) => () => void) {
  let resolve!: (exited: boolean) => void;
  let reject!: (error: unknown) => void;
  const exited = new Promise<boolean>((done, failed) => { resolve = done; reject = failed; });
  let settled = false, off = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (settle: () => void) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    off();
    settle();
  };
  const cancel = () => finish(() => resolve(false));
  off = subscribe(() => finish(() => resolve(true)));
  if (settled) off(); else timer = setTimeout(cancel, KILL_WAIT_TIMEOUT_MS);
  return { exited, cancel, fail: (error: unknown) => finish(() => reject(error)) };
}

/** Await the PTY exit, then the session id it captured. */
async function settleKill(agentId: string, exited: Promise<boolean>): Promise<boolean> {
  const startedAt = Date.now();
  const didExit = await exited;
  // The exit callback runs in the same tick as the exit broadcast, so the
  // capture is registered by now.
  // A restart that resumes must wait for it, or it reads the previous lastSessionId.
  const capture = sessionCaptureFor(agentId);
  if (capture) await capture;
  appLog('core:agent', didExit ? 'info' : 'warn', didExit ? 'Agent exited after kill' : 'Timed out waiting for agent exit after kill', {
    meta: { agentId, waitedMs: Date.now() - startedAt, sessionCaptured: capture !== undefined },
  });
  return didExit;
}
