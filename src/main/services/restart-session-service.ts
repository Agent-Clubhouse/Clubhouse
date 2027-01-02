import { isChatAgentMidTurn } from './agent-runtime/chat-busy';
import { app } from 'electron';
import { isAccessLevel } from '../../shared/agent-access';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { appLog } from './log-service';
import { logFailure } from './log-failure';
import { agentRegistry, type AgentRegistration } from './agent-registry';
import { peekHookSessionId } from './hook-session-ids';
import * as ptyManager from './pty-manager';
import * as headlessManager from './headless-manager';
import { getAgentRuntime } from './agent-runtime';
import { getProvider, isSessionCapable, supportsAutoResumeAfterUpdate } from '../orchestrators';
import { pathExists } from './fs-utils';
import type { AgentKind, RestartSessionEntry, RestartSessionState, LiveAgentInfo, FreeAgentPermissionMode, ResumeStrategy } from '../../shared/types';
import type { ChatPendingWorkDiagnostic } from '../../shared/chat';
import * as freeAgentSettings from './free-agent-settings';
import { getDurableConfig } from './agent-config';
import { isAssistantAgent } from '../../shared/assistant-utils';
import { isDispatcherChatPath, isDispatcherCoordinatorPath } from './dispatcher/dispatcher-paths';
import { agentWorkOpen, hasAgentWorkInFlight, launchesOpen } from './launch-gate';

const SCHEMA_VERSION = 1;
const STALENESS_THRESHOLD_MS = 24 * 60 * 60 * 1000; // 24 hours
const STATE_FILENAME = 'restart-session-state.json';
// Wake reuses the agent ID, but creates a new registration.
const stoppedForUpdate = new WeakSet<AgentRegistration>();

export function markAgentStoppedForUpdate(agentId: string): () => void {
  const registration = agentRegistry.get(agentId);
  if (registration) stoppedForUpdate.add(registration);
  return () => {
    if (registration) stoppedForUpdate.delete(registration);
  };
}

function getStatePath(): string {
  return path.join(app.getPath('userData'), STATE_FILENAME);
}

export async function captureSessionState(
  agentNames: Map<string, string>,
  agentMeta?: Map<string, { kind: AgentKind; mission?: string; model?: string; worktreePath?: string; permissionMode?: FreeAgentPermissionMode }>,
  options: { only?: (agentId: string, reg: AgentRegistration) => boolean } = {},
): Promise<void> {
  const all = agentRegistry.getAllRegistrations();
  const sessions: RestartSessionEntry[] = [];

  for (const [agentId, reg] of all) {
    if (stoppedForUpdate.has(reg)) continue;
    if (options.only && !options.only(agentId, reg)) continue;
    if (reg.runtime !== 'pty' && reg.runtime !== 'chat') continue;
    const provider = getProvider(reg.orchestrator);
    if (!provider) continue;

    const meta = agentMeta?.get(agentId);
    // The renderer can miss a live chat agent during restart. Resolve durable
    // identity before session discovery so lookup and resume use the same cwd.
    let config: Awaited<ReturnType<typeof getDurableConfig>>;
    try {
      config = await getDurableConfig(reg.projectPath, agentId);
    } catch {
      // telemetry-exempt: a missing durable config resumes from the registered project path
      config = null;
    }
    const worktreePath = meta?.worktreePath || config?.worktreePath;
    const cwd = worktreePath || reg.projectPath;
    const suppliedName = agentNames.get(agentId);
    const agentName = suppliedName && suppliedName !== agentId
      ? suppliedName : config?.name || suppliedName || agentId;

    let sessionId: string | null = null;
    // Whether the agent ever started a CLI session (#2074): true with an id,
    // false when we know there is none (resume would have nothing to continue,
    // so the agent is spawned fresh with its mission), undefined when we can't tell.
    let sessionStarted: boolean | undefined;
    const runtime = getAgentRuntime(agentId);
    if (reg.runtime === 'chat' && runtime?.kind === 'chat' && runtime.isRunning?.() === false && runtime.getState?.() !== 'starting') {
      continue;
    }
    if (reg.runtime === 'chat' || runtime?.kind === 'chat') {
      // Chat runtimes know their native session id exactly; resume re-enters chat.
      sessionId = runtime?.kind === 'chat' ? (runtime.getNativeSessionId() ?? null) : null;
      // No id yet means the session never initialized
      sessionStarted = sessionId !== null;
    } else if (isSessionCapable(provider)) {
      // Preferred: scrape the id the CLI printed into its own terminal.
      const buffer = ptyManager.getBuffer(agentId);
      sessionId = provider.extractSessionId(buffer);

      // Fallback: ask the provider what it has on disk for this directory.
      // Not every CLI prints an id — Codex's TUI doesn't — and without one the
      // resume degrades to "most recent session here", which picks the wrong
      // conversation whenever two agents share a working directory (any agent
      // with worktrees disabled). The newest recorded session for this cwd is
      // this agent's, because it is the one that was just running in it. An id
      // this run's hooks reported comes first, once it is on disk.
      if (!sessionId) {
        try {
          const hooked = peekHookSessionId(agentId, provider.id, reg.nonce);
          const recorded = await provider.listSessions(cwd, { fresh: true });
          const own = recorded.find((session) => session.sessionId === hooked) ?? recorded[0];
          if (own) sessionId = own.sessionId;
          // Nothing on disk for this directory while it was running: it never started one
          else sessionStarted = false;
        } catch (err) {
          // telemetry-exempt: logged; resume falls back to the most recent session
          appLog('update:session-resume', 'warn', 'Session lookup failed; will resume the most recent session', {
            meta: { agentId, cwd, error: err instanceof Error ? err.message : String(err) },
          });
        }
      }
    }

    const canResume = resumeStrategyFor(reg.orchestrator) === 'auto';
    const executionPolicy = config ?? reg.launchCap;

    // Capture the permission mode the agent was running with.
    // Prefer per-agent meta (future-proofing), fall back to project-level setting.
    const permissionMode = meta?.permissionMode ?? freeAgentSettings.getPermissionMode(reg.projectPath);

    // A stop can arrive while session discovery is awaiting disk I/O.
    if (stoppedForUpdate.has(reg)) continue;
    sessions.push({
      agentId,
      agentName,
      projectPath: reg.projectPath,
      orchestrator: reg.orchestrator,
      sessionId,
      sessionStarted: sessionId ? true : sessionStarted,
      resumeStrategy: canResume ? 'auto' : 'manual',
      worktreePath,
      kind: meta?.kind || (!config && agentId.startsWith('quick_') ? 'quick' : 'durable'),
      // For display after the restart only. The resume queue must not send it
      // to the resumed CLI, which would run it again as a new turn (#2074).
      mission: meta?.mission,
      model: meta?.model,
      permissionMode,
      ...(executionPolicy?.sandbox && { sandbox: executionPolicy.sandbox }),
      ...(executionPolicy?.approvalPolicy && { approvalPolicy: executionPolicy.approvalPolicy }),
      freeAgentMode: config?.freeAgentMode,
      // Only a level someone saved: an agent from before #2761 resumes from the legacy pair, exactly as before.
      ...(isAccessLevel(config?.access) ? { access: config.access } : {}),
    });
  }

  // A filtered capture with nothing to resume leaves no file behind.
  if (options.only && sessions.length === 0) {
    await silentUnlink(getStatePath());
    return;
  }
  const statePath = getStatePath();
  await fsp.mkdir(path.dirname(statePath), { recursive: true });
  const state: RestartSessionState = {
    version: SCHEMA_VERSION,
    capturedAt: new Date().toISOString(),
    appVersion: app.getVersion(),
    // A previous row can be stopped while a later row awaits discovery.
    sessions: sessions.filter((session) => !stoppedForUpdate.has(all.get(session.agentId)!)),
  };

  await fsp.writeFile(statePath, JSON.stringify(state, null, 2), 'utf-8');
  appLog('update:session-resume', 'info', `Captured ${state.sessions.length} sessions for resume`, {
    meta: { sessionCount: state.sessions.length, agentIds: state.sessions.map((s) => s.agentId) },
  });
}

/**
 * Before the app restart (Settings > Experimental, a paired computer's
 * Restart Clubhouse): record the Dispatcher chats that are awake, so the
 * window wakes them again after the relaunch, as it does after an update
 * restart (#5641). A sleeping one isn't recorded and stays asleep. Its hidden
 * controller is never handed to a window; it resumes at its next hand-off.
 * Nothing is recorded or cleared once launches have closed for a shutdown.
 */
export async function captureAwakeDispatchersForRestart(): Promise<void> {
  // Once a shutdown has begun (another restart, the update restart, a quit) its
  // agents are stopping: finding none awake must not clear the record it wrote.
  if (!launchesOpen()) return;
  return captureSessionState(new Map(), undefined, {
    only: (agentId, reg) => isDispatcherChatPath(reg.projectPath)
      && (reg.runtime !== 'chat' || getAgentRuntime(agentId)?.isRunning() === true),
  });
}

export async function loadPendingResume(): Promise<RestartSessionState | null> {
  const statePath = getStatePath();

  let raw: string;
  try {
    raw = await fsp.readFile(statePath, 'utf-8');
  } catch {
    // telemetry-exempt: no saved restart state means nothing to resume
    return null;
  }

  let state: RestartSessionState;
  try {
    state = JSON.parse(raw);
  } catch {
    // telemetry-exempt: logged; corrupt restart state is deleted and nothing is resumed
    appLog('update:session-resume', 'warn', 'Corrupt restart-session-state.json, deleting');
    await silentUnlink(statePath);
    return null;
  }

  if (state.version !== SCHEMA_VERSION) {
    appLog('update:session-resume', 'info', `Schema version mismatch (got ${state.version}, want ${SCHEMA_VERSION}), discarding`);
    await silentUnlink(statePath);
    return null;
  }

  const age = Date.now() - new Date(state.capturedAt).getTime();
  if (age > STALENESS_THRESHOLD_MS) {
    appLog('update:session-resume', 'info', `Restart state too old (${Math.round(age / 3600000)}h), discarding`);
    await silentUnlink(statePath);
    return null;
  }

  // Filter out assistant agents and sessions with missing project directories
  const validSessions: RestartSessionEntry[] = [];
  for (const session of state.sessions) {
    if (isAssistantAgent(session.agentId)) continue;
    // The Dispatcher's hidden agent (#3036) is never handed to a window, which would list it.
    // It resumes its last session at its next hand-off.
    if (isDispatcherCoordinatorPath(session.projectPath)) {
      appLog('update:session-resume', 'info', 'Skipping resume for the Dispatcher; it resumes when next needed', { meta: { agentId: session.agentId } });
      continue;
    }
    const dirExists = await pathExists(session.worktreePath || session.projectPath);
    if (dirExists) {
      if (isDispatcherChatPath(session.projectPath) && (!session.agentName || session.agentName === session.agentId)) {
        try {
          const config = await getDurableConfig(session.projectPath, session.agentId);
          session.agentName = config?.name && config.name !== session.agentId ? config.name : 'Dispatcher';
        } catch (err) {
          // telemetry-exempt: the lookup failure is recorded in the update log.
          appLog('update:session-resume', 'warn', 'Could not look up the Dispatcher chat name', {
            meta: { agentId: session.agentId, error: err instanceof Error ? err.message : String(err) },
          });
          session.agentName = 'Dispatcher';
        }
      }
      validSessions.push(session);
    } else {
      appLog('update:session-resume', 'warn', `Skipping resume for ${session.agentId} — directory missing: ${session.worktreePath || session.projectPath}`);
    }
  }
  state.sessions = validSessions;

  appLog('update:session-resume', 'info', `Loaded ${state.sessions.length} pending resumes`);
  return state;
}

export async function clearPendingResume(): Promise<void> {
  await silentUnlink(getStatePath());
}

async function silentUnlink(filePath: string): Promise<void> {
  try {
    await fsp.unlink(filePath);
  } catch (err) {
    // telemetry-exempt: a missing state file is expected; unexpected unlink failures are logged.
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      logFailure('update:session-resume', 'Failed to remove restart session state file', err);
    }
  }
}

/**
 * Whether an agent can be brought back automatically after an update restart.
 *
 * Session resume is a provider capability, not a property of one orchestrator:
 * an agent is auto-resumable exactly when its provider can enumerate and resume
 * sessions.  Both the pre-restart badge and the capture path read this, so the
 * two can't drift — they previously did, with the badge hardcoded to Claude
 * Code while the capture already marked Codex auto.
 */
function resumeStrategyFor(orchestrator: string): ResumeStrategy {
  const provider = getProvider(orchestrator);
  if (!provider) return 'manual';
  return supportsAutoResumeAfterUpdate(provider) ? 'auto' : 'manual';
}

/**
 * Every live agent the update restart stops (#2053): terminals, chat sessions
 * and headless runs. Chat agents resume like terminals; a headless run ends
 * with the restart and isn't resumed.
 */
export function getLiveAgentsForUpdate(options: {
  includePendingWork?: boolean;
  onWorkingChatDiagnostic?: (agentId: string, diag: ChatPendingWorkDiagnostic) => void;
} = {}): LiveAgentInfo[] {
  const all = agentRegistry.getAllRegistrations();
  const result: LiveAgentInfo[] = [];
  const now = Date.now();
  const WORKING_THRESHOLD_MS = 5000;

  for (const [agentId, reg] of all) {
    const dispatcherRole = isDispatcherCoordinatorPath(reg.projectPath) ? 'work' as const
      : isDispatcherChatPath(reg.projectPath) ? 'chat' as const : undefined;
    const base = { agentId, projectPath: reg.projectPath, orchestrator: reg.orchestrator, runtime: reg.runtime, ...(dispatcherRole && { dispatcherRole }) };
    const pendingWork = options.includePendingWork && hasAgentWorkInFlight(agentId);
    if (reg.runtime === 'pty') {
      const lastActivity = ptyManager.getLastActivity(agentId);
      const isWorking = !!pendingWork || lastActivity !== null && (now - lastActivity) < WORKING_THRESHOLD_MS;
      result.push({ ...base, isWorking, lastActivity, resumeStrategy: resumeStrategyFor(reg.orchestrator) });
    } else if (reg.runtime === 'chat') {
      const runtime = getAgentRuntime(agentId);
      if (!runtime || !runtime.isRunning() && !pendingWork) continue;
      // Once a restart closes agent work, a held message can't be sent; shutdown drops it.
      // Counting it would refuse Restart now after the interrupt (#4703).
      const heldQueue = agentWorkOpen();
      const queued = options.includePendingWork && (runtime.hasPendingWork?.({ heldQueue })
        ?? (heldQueue && !!runtime.getQueueState?.().queuedMessageIds.length));
      const isWorking = !!pendingWork || !!queued || isChatAgentMidTurn(runtime.getState());
      if (isWorking && options.onWorkingChatDiagnostic) {
        try {
          const diag = runtime.getPendingWorkDiagnostic?.();
          if (diag) options.onWorkingChatDiagnostic(agentId, diag);
        } catch {
          // telemetry-exempt: optional idle-wait diagnostic must never disrupt working-agent enumeration.
        }
      }
      result.push({ ...base, isWorking, lastActivity: null, resumeStrategy: resumeStrategyFor(reg.orchestrator) });
    } else if (reg.runtime === 'headless') {
      if (!headlessManager.isHeadless(agentId)) continue;
      result.push({ ...base, isWorking: true, lastActivity: null, resumeStrategy: 'manual' });
    }
  }

  return result;
}
