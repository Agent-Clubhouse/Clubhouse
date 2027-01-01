/** An agent's CLI sessions: which one a terminal run ended on, whether the CLI still has it, and the list to resume from. */
import { isSessionCapable, OrchestratorId, OrchestratorProvider } from '../orchestrators';
import {
  recordResumeOutcome, recordSessionCapture, recordStaleSessionCleared, type SessionCaptureResult, type SessionCaptureSource,
  type SessionResumeResult, type SessionStaleReason,
} from '../telemetry/session-telemetry';
import { addSessionEntry } from './agent-config';
import { resolveOrchestrator } from './agent-registry';
import { clearStaleResume, isSessionNotFound, type StaleResumeReason } from './agent-runtime/stale-session';
import type { SpawnAgentParams } from './agent-spawn-request';
import { takeHookSessionId } from './hook-session-ids';
import { logFailure } from './log-failure';
import { appLog } from './log-service';
import { removedProfileStateDirs } from './provider-profiles-removed';
import { noteSessionCaptureFailure, noteSessionCaptureOutcome } from './session-capture-barrier';
import { recordTerminalRunUsage } from './terminal-usage';

/** A resume that exits non-zero this soon on its own, without printing a session id, never got going. */
const RESUME_EARLY_EXIT_MS = 10_000;
/** How much of the exit buffer to search for the CLI's "no such session" error. */
const RESUME_ERROR_TAIL = 2_000;

/**
 * Record the CLI session a durable agent's terminal run ended on, so the next
 * wake can resume it. Only an id the CLI actually reported is saved (#2086):
 * the one it printed, the one its own store recorded for this run (Codex
 * prints none, #2132), or the one it was resumed with when it exited cleanly.
 * A resume that failed (the CLI said the session is gone, or it quit right
 * away on its own) clears the resume id instead, so the next wake starts fresh.
 * Resolves once the config write, if any, is done.
 */
export async function captureSession(
  params: SpawnAgentParams,
  provider: OrchestratorProvider,
  agentId: string,
  { exitCode, buffer, killed, spawnedAt, assignedId }: { exitCode: number; buffer?: string; killed: boolean; spawnedAt: number; assignedId?: string },
): Promise<void> {
  noteSessionCaptureOutcome(agentId, null);
  const resumedId = params.resume ? params.sessionId : undefined;
  // Only a resume that quit on its own with an error can have failed to resume.
  const failedResume = !!resumedId && exitCode !== 0 && !killed;
  // Telemetry (#2305): the run's capture outcome, and its resume outcome if it resumed.
  let resumeResult: SessionResumeResult = 'resumed';
  let rejected: SessionCaptureResult | undefined;
  let source: SessionCaptureSource = 'none';
  const record = (result: SessionCaptureResult) =>
    recordSessionCapture({ orchestrator: provider.id, agentId, runtime: 'pty', result, source, exitCode });
  // The run's own session and bounds, for its usage line (terminal-usage.ts).
  let usageSessionId: string | undefined;
  // One read of the clock for the run's end. The run's start is the spawn time the caller took, not a
  // duration worked out from a second read (#6792): a clock that moves between reads would move the start.
  const exitedAt = Date.now();
  const runMs = exitedAt - spawnedAt;
  try {
    // The tail only: a long session's own conversation may mention such errors.
    if (failedResume && isSessionNotFound(buffer?.slice(-RESUME_ERROR_TAIL))) {
      appLog('core:agent', 'warn', 'Resume failed: the CLI has no such session', {
        meta: { agentId, sessionId: resumedId, exitCode },
      });
      resumeResult = 'failed_not_found';
      record('resume_failed_no_session');
      return await clearResume(params.projectPath, provider.id, agentId, resumedId, 'exit_not_found');
    }
    // Never save an id the CLI's own store doesn't have (#2156): a scraped UUID
    // can come from the conversation text, and a clean exit doesn't prove the
    // resumed id existed. undefined (can't tell) keeps the id.
    // `assigned`: the run's own id, which the CLI may simply not have created yet; not a bad id.
    const exists = async (id: string | null, assigned = false): Promise<string | null> => {
      if (id && await inSessionStore(provider, id) === false) {
        appLog('core:agent', 'warn', 'Ignoring a session id the CLI store does not have', { meta: { agentId, sessionId: id } });
        if (!assigned) rejected = 'ignored_not_in_store';
        return null;
      }
      return id;
    };
    // A scraped UUID must also be this agent's session, where the CLI can say
    // so: the conversation can mention a real session from another cwd.
    const scraped = async (id: string | null): Promise<string | null> => {
      if (!id || !isSessionCapable(provider) || !provider.hasSessionForCwd) return exists(id);
      const ours = await provider.hasSessionForCwd(id, params.cwd).catch((): undefined => undefined);
      if (ours === false) {
        appLog('core:agent', 'warn', 'Ignoring a scraped session id that is not this agent\'s', { meta: { agentId, sessionId: id } });
        rejected = 'ignored_foreign';
        return null;
      }
      return id;
    };
    // The id Clubhouse gave a fresh session (Copilot's --session-id) is the
    // run's own; it's checked too, as the CLI may have quit before creating it.
    let sessionId: string | null = assignedId ? await exists(assignedId, true) : null;
    if (sessionId) source = 'assigned';
    const hooked = takeHookSessionId(agentId, provider.id, spawnedAt);
    if (!sessionId && buffer && isSessionCapable(provider)) {
      sessionId = await scraped(provider.extractSessionId(buffer));
      if (sessionId) source = 'output_scrape';
    }
    // An id the CLI's own hooks reported during this run (Antigravity, #3795; Claude, when it was stopped before
    // it printed one). After the printed one, which is newer when the person started a new conversation in the run.
    if (!sessionId && hooked) {
      sessionId = await exists(hooked);
      if (sessionId) source = 'provider_reported';
    }
    // A resume that failed wrote no session of its own, so there's nothing to look up.
    if (!sessionId && !failedResume && isSessionCapable(provider) && provider.findRunSession) {
      const endedAt = Date.now();
      sessionId = await provider.findRunSession({ cwd: params.cwd, startedAt: spawnedAt, endedAt, resumedId });
      if (sessionId) source = 'run_store';
    }
    if (!sessionId && resumedId && exitCode === 0) {
      sessionId = await exists(resumedId);
      if (sessionId) source = 'resumed_id';
    }
    if (!sessionId) {
      if (failedResume && runMs < RESUME_EARLY_EXIT_MS) {
        appLog('core:agent', 'warn', 'Resume failed: the CLI exited right away', {
          meta: { agentId, sessionId: resumedId, exitCode, runMs },
        });
        resumeResult = 'failed_early_exit';
        record('resume_failed_early_exit');
        return await clearResume(params.projectPath, provider.id, agentId, resumedId, 'exit_early');
      }
      appLog('core:agent', 'info', 'No session ID on exit; keeping the previous one', {
        meta: { agentId, exitCode, resumedSessionId: resumedId ?? null },
      });
      // A rejected id is still the previous one kept, but it's the signal of a made-up id (#2086).
      record(rejected ?? 'kept_previous');
      return undefined;
    }
    const capturedId = sessionId;
    usageSessionId = capturedId;
    const now = new Date().toISOString();
    return await addSessionEntry(params.projectPath, agentId, {
      sessionId: capturedId,
      startedAt: now,
      lastActiveAt: now,
      orchestrator: provider.id,
    }).then(() => {
      appLog('core:agent', 'info', 'Captured session ID on exit', {
        meta: { agentId, sessionId: capturedId, exitCode },
      });
      noteSessionCaptureOutcome(agentId, capturedId);
      record('captured');
    }).catch((entryErr) => {
      logFailure('core:agent', 'Failed to persist session entry', entryErr, { agentId, sessionId: capturedId });
      noteSessionCaptureFailure(agentId);
      record('persist_failed');
    });
  } catch (err) {
    // telemetry-exempt: best-effort bookkeeping on exit; logged and recorded as capture_failed.
    logFailure('core:agent', 'Failed to capture session ID', err, { agentId });
    noteSessionCaptureFailure(agentId);
    record('capture_failed');
    return undefined;
  } finally {
    if (resumedId) recordResumeOutcome(provider.id, agentId, resumeResult, 'pty');
    // Not awaited: reading the CLI's session file never holds up the exit.
    void recordTerminalRunUsage({ agentId, provider, cwd: params.cwd, nativeSessionId: usageSessionId, captureSource: source, startedAt: spawnedAt, endedAt: exitedAt, exitCode });
  }
}

/** Whether the CLI's store has this session; undefined when the CLI can't say. */
export async function inSessionStore(provider: OrchestratorProvider, sessionId: string): Promise<boolean | undefined> {
  if (!isSessionCapable(provider) || !provider.hasSession) return undefined;
  return provider.hasSession(sessionId).catch((): undefined => undefined);
}

/**
 * Whether `sessionId` may be in a removed provider profile's store (#2749): the
 * CLAUDE_CONFIG_DIR, CODEX_HOME or COPILOT_HOME a saved profile gave this
 * provider, read-only. "Can't tell" counts as yes, so nothing is erased on a guess.
 */
export async function inRemovedProfileStore(provider: OrchestratorProvider, sessionId: string): Promise<boolean> {
  if (!isSessionCapable(provider) || !provider.hasSessionInStore) return false;
  for (const dir of await removedProfileStateDirs(provider.id)) {
    if (await provider.hasSessionInStore(sessionId, dir).catch((): undefined => undefined) !== false) return true;
  }
  return false;
}

/**
 * Clear a dead resume id (#2113). `reason` is where it was found dead; only a
 * resume that quit right away is `exited_early` to the user.
 */
export async function clearResume(projectPath: string, orchestrator: string, agentId: string, sessionId: string, reason: SessionStaleReason): Promise<void> {
  const userReason: StaleResumeReason = reason === 'exit_early' ? 'exited_early' : 'not_found';
  try {
    if (await clearStaleResume(projectPath, agentId, sessionId, userReason)) recordStaleSessionCleared(orchestrator, agentId, reason);
  } catch (err) {
    // telemetry-exempt: best-effort bookkeeping on exit; logged, and the next wake still works.
    logFailure('core:agent', 'Failed to clear stale resume id', err, { agentId, sessionId });
  }
}

/**
 * List available sessions for a durable agent.
 * Merges provider-discovered sessions with Clubhouse-tracked history.
 */
export async function listSessions(
  projectPath: string,
  agentId: string,
  orchestratorId?: OrchestratorId,
): Promise<Array<{ sessionId: string; startedAt: string; lastActiveAt: string; friendlyName?: string; blocked?: boolean }>> {
  const { getDurableConfig, getSessionHistory } = await import('./agent-config');
  const config = await getDurableConfig(projectPath, agentId);
  if (!config) return [];

  const provider = await resolveOrchestrator(projectPath, orchestratorId || config.orchestrator);
  const cwd = config.worktreePath || projectPath;

  // Get Clubhouse-tracked session history (includes friendly names)
  const clubhouseHistory = await getSessionHistory(projectPath, agentId);
  const nameMap = new Map(
    clubhouseHistory
      .filter((s: { friendlyName?: string }) => s.friendlyName)
      .map((s: { sessionId: string; friendlyName?: string }) => [s.sessionId, s.friendlyName!])
  );

  // Try to get provider-discovered sessions
  let providerSessions: Array<{ sessionId: string; startedAt: string; lastActiveAt: string }> = [];
  if (isSessionCapable(provider)) {
    try {
      providerSessions = await provider.listSessions(cwd);
    } catch (err) {
      // telemetry-exempt: logged via logFailure; listing falls back to Clubhouse-recorded sessions
      logFailure('core:agent', 'Failed to list provider sessions', err, { agentId });
    }
  }

  // Merge: provider sessions take priority for timestamps, Clubhouse adds names
  const merged = new Map<string, { sessionId: string; startedAt: string; lastActiveAt: string; friendlyName?: string }>();

  // Add provider sessions first
  for (const s of providerSessions) {
    merged.set(s.sessionId, { ...s, friendlyName: nameMap.get(s.sessionId) });
  }

  // Add Clubhouse-only sessions (not found by provider), except ones the
  // CLI's store says don't exist: those were saved by earlier builds that
  // recorded made-up or wrong ids (#2086, #2156), or are in the store of a
  // removed provider profile (#2749). They stay in the saved history: listing
  // a sleeping agent's sessions never rewrites it.
  for (const s of clubhouseHistory) {
    if (merged.has(s.sessionId)) continue;
    // Another CLI's session: not this one's to offer (#2593).
    if (s.orchestrator && s.orchestrator !== provider.id) continue;
    if (await inSessionStore(provider, s.sessionId) === false) continue;
    merged.set(s.sessionId, s);
  }

  // Sort by most recently active. A quarantined session (#3240) is listed, marked: choosing it starts fresh.
  const quarantined = new Set(config.quarantinedSessionIds ?? []);
  const result = Array.from(merged.values(), (s) => (quarantined.has(s.sessionId) ? { ...s, blocked: true } : s));
  result.sort((a, b) => new Date(b.lastActiveAt).getTime() - new Date(a.lastActiveAt).getTime());
  return result;
}
