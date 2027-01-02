/**
 * The app's one shutdown (#2053): quit, the update restart and the app
 * restart all run it before the process ends. The update and restart paths
 * end with app.exit(), which skips before-quit, so they await it directly.
 *
 * 1. Close launches (and on quit, stop timers and servers).
 * 2. Cancel chat starts and let spawns already past the gate settle.
 * 3. Stop every runtime together: terminals, chat sessions, headless runs.
 * 4. Finish session ids, chat transcripts, checkpoints and config writes.
 * 5. Restore the MCP and hooks config agents changed.
 *
 * Every step is bounded, and the whole run is capped at SHUTDOWN_DEADLINE_MS
 * with time kept back for the restore. A failure, timeout or skipped step is
 * logged with its name and the next step runs.
 */
import { createShutdownCoordinator, ShutdownTimeoutError, type ShutdownCoordinator, type ShutdownTask } from '../shutdown-guard';
import { appLog } from './log-service';
import { flushRegisteredPersistBarriers } from './persist-barrier';
import { closeLaunches, reopenLaunches } from './launch-gate';
import * as ptyManager from './pty-manager';
import * as headlessManager from './headless-manager';
import { cancelAllChatStarts, stopAllChatAgents } from './agent-runtime/chat-spawn';
import { whenSpawnsSettled } from './agent-system';
import { flushAllTranscripts } from './agent-runtime/chat-transcript';
import { whenCheckpointsIdle } from './agent-runtime/checkpoint-tracker';
import { whenSessionCapturesSettled } from './session-capture-barrier';
import { flushAllAgentConfigs } from './agent-config';
import { groupProjectHost } from './group-project-host';
import { restoreAll } from './config-pipeline';
import { stopAnnexVoice } from './annex-voice-lifecycle';
import { shutdownCompleted, shutdownStarted, shutdownStep } from '../telemetry/lifecycle';
import { errorText } from '../../shared/error-text';

/** Past each driver's own close grace (Copilot: 5s to detach, then 5s to stop). */
const CHAT_STOP_TIMEOUT_MS = 10_000;
/** killAll sends the exit command and SIGKILLs after 2s. */
const PTY_STOP_TIMEOUT_MS = 5_000;
/** headlessManager.stopAll is bounded at 7s itself. */
const HEADLESS_STOP_TIMEOUT_MS = 8_000;
/** Paired-device voice calls: the broker bounds each cleanup step at 5 s. */
const VOICE_STOP_TIMEOUT_MS = 8_000;
const PERSIST_TIMEOUT_MS = 5_000;
const RESTORE_TIMEOUT_MS = 5_000;
const SPAWN_DRAIN_TIMEOUT_MS = 3_000;
/** The whole shutdown, quit's update hand-off included. Each step's own timeout still applies. */
const SHUTDOWN_DEADLINE_MS = 25_000;
/** Always left for the config restore, so agents' MCP entries never outlive the app. */
const RESTORE_RESERVE_MS = 3_000;

export type ShutdownReason = 'quit' | 'update' | 'restart';

let beginHook: (() => void) | undefined;
let reason: ShutdownReason = 'quit';

/**
 * Timers and servers to stop when a quit begins. Set once at startup. Not run
 * for the update and app restarts: app.exit() ends them, and an update that
 * fails to apply leaves the app running with them.
 */
export function setShutdownBegin(hook: () => void): void {
  beginHook = hook;
}

function task(step: ShutdownTask['step'], label: string, run: ShutdownTask['run'], timeoutMs: number): ShutdownTask {
  return { step, label, run, timeoutMs };
}

const coordinator: ShutdownCoordinator = createShutdownCoordinator({
  plan: () => ({
    begin: () => {
      closeLaunches(reason === 'quit' ? 'quitting' : 'restarting');
      appLog('core:shutdown', 'info', 'Shutting down: stopping agents, saving sessions, restoring configs', { meta: { reason } });
      if (reason === 'quit') beginHook?.();
    },
    drain: [
      task('spawn_drain', 'let spawns in progress settle', async () => {
        // A chat start can spend seconds in its driver probe; cancel it rather than wait.
        await cancelAllChatStarts();
        await whenSpawnsSettled();
      }, SPAWN_DRAIN_TIMEOUT_MS),
    ],
    stop: [
      task('pty_kill_all', 'kill PTY sessions', () => ptyManager.killAll(), PTY_STOP_TIMEOUT_MS),
      task('chat_stop', 'stop chat sessions', stopAllChatAgents, CHAT_STOP_TIMEOUT_MS),
      task('headless_stop', 'stop headless runs', () => headlessManager.stopAll(), HEADLESS_STOP_TIMEOUT_MS),
      task('voice_stop', 'end paired-device voice calls', stopAnnexVoice, VOICE_STOP_TIMEOUT_MS),
    ],
    persist: [
      // Session ids first: they are config writes the flush below must include.
      task('session_capture', 'save session ids', whenSessionCapturesSettled, PERSIST_TIMEOUT_MS),
      task('transcript_flush', 'flush chat transcripts', flushAllTranscripts, PERSIST_TIMEOUT_MS),
      task('checkpoint_drain', 'finish checkpoints', whenCheckpointsIdle, PERSIST_TIMEOUT_MS),
      task('agent_config_flush', 'flush agent configs', flushAllAgentConfigs, PERSIST_TIMEOUT_MS),
      task('group_project_flush', 'flush group projects', () => groupProjectHost.flushRegistry(), PERSIST_TIMEOUT_MS),
      task('bulletin_flush', 'flush bulletin boards', () => groupProjectHost.flushBoards(), PERSIST_TIMEOUT_MS),
      task('pending_writes', 'flush pending store writes', async (budgetMs = PERSIST_TIMEOUT_MS) => {
        const { timedOut } = await flushRegisteredPersistBarriers(budgetMs);
        if (timedOut.length > 0) {
          appLog('core:shutdown', 'warn', 'Timed out waiting for pending store writes', { meta: { timedOut } });
          throw new ShutdownTimeoutError('flush pending store writes', budgetMs);
        }
      }, PERSIST_TIMEOUT_MS),
    ],
    restore: [
      task('config_restore', 'restore agent configs', () => restoreAll(), RESTORE_TIMEOUT_MS),
    ],
  }),
  telemetry: { started: () => shutdownStarted(), step: shutdownStep, completed: () => shutdownCompleted() },
  onCleanupError: (operation, error) => {
    appLog('core:shutdown', 'error', `Failed to ${operation}: ${errorText(error)}`);
  },
  deadlineMs: SHUTDOWN_DEADLINE_MS,
  restoreReserveMs: RESTORE_RESERVE_MS,
});

let quitRequested = false;

/**
 * Run the shutdown, or join the one already running. `after` runs last,
 * inside the shutdown span (quit applies a pending update there).
 */
export function runAppShutdown(why: ShutdownReason, after?: ShutdownTask[], beforeStop?: () => void): Promise<void> {
  if (!coordinator.started) reason = why;
  if (why === 'quit') quitRequested = true;
  return coordinator.run(after, beforeStop ? () => { if (!quitRequested) beforeStop(); } : undefined);
}

/**
 * The app didn't end after all (an update that failed to apply, the dev
 * restart): accept launches again so agents can be woken. They stay asleep
 * until then.
 */
export function cancelAppShutdown(): void {
  // A quit is on its way out: the app isn't staying after all.
  if (quitRequested) return;
  // A run still in progress has callers inside it; they'd be cut loose.
  if (!coordinator.reset()) return;
  reopenLaunches();
}

/** For tests: a fresh app. */
export function resetAppShutdownForTests(): void {
  quitRequested = false;
  coordinator.reset();
  reopenLaunches();
}
