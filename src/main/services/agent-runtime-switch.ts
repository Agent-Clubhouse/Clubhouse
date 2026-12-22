import { runtimeSwitchErrorDetails } from './agent-runtime-switch-errors';
import { isDeepStrictEqual } from 'node:util';
import type { Project, DurableAgentConfig, OrchestratorId } from '../../shared/types';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { resolveLaunchPlan } from '../../shared/agent-launch-plan';
import type { AgentRuntime } from '../../shared/chat';
import type { AgentRuntimeInfo, AgentRuntimeSwitchResult, RuntimeMode } from '../../shared/agent-runtime-switch';
import * as agentConfig from './agent-config';
import { agentRegistry, resolveOrchestrator } from './agent-registry';
import { getAgentRuntime, resolveChatDriver } from './agent-runtime';
import { isAgentRunning, killAgent, spawnAgent } from './agent-system';
import { getSettings as getChatRuntimeSettings, isChatEnabled } from './chat-runtime-settings';
import { withAgentTransition } from './agent-transition';
import { processIdentity } from './pty-manager';
import { hasSessionCaptureFailure, noteSessionCaptureFailure, sessionCaptureFor, sessionCaptureOutcome } from './session-capture-barrier';

export class RuntimeSwitchError extends Error {
  constructor(readonly code: string, message: string, readonly status = 409) { super(message); }
}
const fail = (code: string, message: string, status = 409): never => { throw new RuntimeSwitchError(code, message, status); };
const identity = (agentId: string): AgentRuntime | string | undefined => {
  const runtime = getAgentRuntime(agentId);
  return runtime?.kind === 'chat' ? runtime : processIdentity(agentId);
};
const currentMode = (agentId: string): RuntimeMode => getAgentRuntime(agentId)?.kind === 'chat' ? 'chat' : 'terminal';
/** The launch plan's Chat / CLI preference, and whether the host has a driver for it (#5462).
 * Plan refusals aren't weighed here, so only the runtime override goes in and only the preference is read. */
function chatPreference(providerId: OrchestratorId, runtimeMode: RuntimeMode | undefined): { mode: RuntimeMode; chatAvailable: boolean } {
  const chatEnabled = isChatEnabled();
  const { runtime } = resolveLaunchPlan({ runtimeMode }, {
    request: { kind: 'durable', orchestrator: providerId },
    chatEnabled,
    providerRuntime: chatEnabled ? getChatRuntimeSettings() : {}, // Not read with Chat off.
    legacyPermissionMode: 'auto', // Only decides access, which isn't read here.
  });
  return { mode: runtime.mode, chatAvailable: chatEnabled && !!resolveChatDriver(providerId, runtime.driver) };
}
async function configFor(project: Project, agentId: string): Promise<DurableAgentConfig> {
  const config = await agentConfig.getDurableConfig(project.path, agentId, { forLaunch: true });
  if (!config || isDisposedAgent(config)) return fail('agent_not_found', 'This durable agent is no longer available.', 404);
  return structuredClone(config);
}
const withoutSleep = (value: Readonly<DurableAgentConfig>) => { const snapshot = { ...value }; delete snapshot.lastSleep; return snapshot; };

/** The cache entry was dropped between loading it and a synchronous fence: not a change, but nothing to compare (#4781). */
class RuntimeSwitchConfigUnloadedError extends RuntimeSwitchError {
  constructor(message = 'Agent settings were reloaded from disk during the runtime switch, so they could not be checked. Nothing was stopped.') {
    super('stale_state', message);
  }
}

const RELOAD_RETRIES = 3;

async function loadedConfig(projectPath: string, agentId: string): Promise<Readonly<DurableAgentConfig> | null> {
  const cached = agentConfig.peekCachedDurableConfig(projectPath, agentId);
  if (cached) return cached;
  await agentConfig.initializeDurableProject(projectPath);
  return agentConfig.peekCachedDurableConfig(projectPath, agentId);
}

function sameConfig(project: Project, agentId: string, pinned: DurableAgentConfig, unloadedMessage?: string): void {
  const current = agentConfig.peekCachedDurableConfig(project.path, agentId);
  if (!current) throw new RuntimeSwitchConfigUnloadedError(unloadedMessage);
  if (!isDeepStrictEqual(withoutSleep(current), withoutSleep(pinned))) fail('stale_state', 'Agent settings changed. Refresh before switching.');
}

async function sameLoadedConfig(project: Project, agentId: string, pinned: DurableAgentConfig, afterReload: () => void, unloadedMessage?: string): Promise<void> {
  const current = await loadedConfig(project.path, agentId);
  afterReload();
  if (!current) throw new RuntimeSwitchConfigUnloadedError(unloadedMessage ?? 'The agent’s saved settings could not be loaded for the runtime switch. Nothing was stopped.');
  if (!isDeepStrictEqual(withoutSleep(current), withoutSleep(pinned))) fail('stale_state', 'Agent settings changed. Refresh before switching.');
}

/** Host preference and live registry evidence; never infer the host flag from a controller. */
export async function readAgentRuntimeInfo(project: Project, agentId: string, assertAuthorized: () => void = () => {}): Promise<AgentRuntimeInfo> {
  assertAuthorized();
  const config = await configFor(project, agentId);
  const provider = await resolveOrchestrator(project.path, config.orchestrator);
  assertAuthorized();
  const runtime = getAgentRuntime(agentId);
  const running = isAgentRunning(agentId);
  const chat = running && runtime?.kind === 'chat';
  const { mode, chatAvailable } = chatPreference(provider.id, config.runtimeMode);
  const nextRuntime = mode === 'chat' && chatAvailable ? 'chat' : 'terminal';
  return { version: 1, agentId, running, chat, chatAvailable,
    switchAvailable: running && !hasSessionCaptureFailure(agentId) && (runtime?.kind !== 'chat' || !!runtime.getNativeSessionId?.()) && !!identity(agentId) && (!agentRegistry.get(agentId) || agentRegistry.get(agentId)?.orchestrator === provider.id),
    runtime: running ? currentMode(agentId) : nextRuntime, nextRuntime, sessionId: runtime?.getSessionId?.() ?? null };
}

/** The same runtime-only transition for the local UI and paired controller UI.
 * It owns no generic restart behavior: preserve native context, wait for exit bookkeeping, then resume. */
export async function switchDurableAgentRuntime(project: Project, agentId: string, mode: RuntimeMode, assertAuthorized: () => void = () => {}, expectedRuntime?: RuntimeMode): Promise<AgentRuntimeSwitchResult> {
  if (mode !== 'chat' && mode !== 'terminal' || expectedRuntime !== undefined && expectedRuntime !== 'chat' && expectedRuntime !== 'terminal') return fail('invalid_runtime', 'Choose Chat or Terminal.', 400);
  return withAgentTransition(agentId, async () => {
    assertAuthorized();
    const original = identity(agentId);
    const originalProvider = agentRegistry.get(agentId)?.orchestrator;
    const assertOriginal = () => {
      assertAuthorized();
      if (!original || !isAgentRunning(agentId) || identity(agentId) !== original) fail('stale_state', 'The running agent changed. A replacement was not switched.');
      if (expectedRuntime && currentMode(agentId) !== expectedRuntime) fail('stale_state', 'The runtime changed. Refresh before switching.');
    };
    assertOriginal();
    const config = await configFor(project, agentId); // Strict policy read before any settings write.
    const provider = await resolveOrchestrator(project.path, config.orchestrator);
    await sameLoadedConfig(project, agentId, config, assertOriginal);
    if (originalProvider && originalProvider !== provider.id) return fail('provider_changed', 'The saved CLI differs from the running CLI. Check Settings before switching.');
    if (mode === 'chat' && !chatPreference(provider.id, mode).chatAvailable) return fail('chat_unavailable', 'Chat is not available for this CLI on the host.');
    if (currentMode(agentId) === mode) return { version: 1 as const, agentId, runtime: mode, resumed: false, sessionId: getAgentRuntime(agentId)?.getSessionId?.() ?? null };
    const captureBefore = sessionCaptureOutcome(agentId);
    let nativeBeforeStop: string | undefined;
    const assertSessionReady = () => {
      if (hasSessionCaptureFailure(agentId)) fail('session_capture_failed', 'A CLI session could not be saved. The running agent was not stopped. Check the host before switching.');
      if (typeof original !== 'string' && original?.kind === 'chat' && !original.getNativeSessionId?.()) fail('session_capture_missing', 'The current CLI session cannot yet be verified. The running agent was not stopped.');
    };
    assertSessionReady();
    for (let reloads = 0; ;) {
      try {
        await agentConfig.updateDurableConfig(project.path, agentId, { runtimeMode: mode }, () => { assertOriginal(); sameConfig(project, agentId, config); assertSessionReady(); });
        break;
      } catch (error) {
        if (error instanceof RuntimeSwitchConfigUnloadedError && ++reloads < RELOAD_RETRIES) {
          await sameLoadedConfig(project, agentId, config, () => { assertOriginal(); assertSessionReady(); });
          continue;
        }
        throw error;
      }
    }
    await agentConfig.flushAgentConfig(project.path);
    const prepared = await configFor(project, agentId);
    const beforeStop = () => { assertOriginal(); sameConfig(project, agentId, prepared); assertSessionReady(); nativeBeforeStop = typeof original === 'string' ? undefined : original?.getNativeSessionId?.(); };
    try {
      for (let reloads = 0; ;) {
        await sameLoadedConfig(project, agentId, prepared, () => { assertOriginal(); assertSessionReady(); });
        try {
          beforeStop();
          await killAgent(agentId, project.path, provider.id, 'user', { waitForExit: true, throwOnFailure: true, beforeStop });
          break;
        } catch (error) {
          if (error instanceof RuntimeSwitchConfigUnloadedError && ++reloads < RELOAD_RETRIES) continue;
          throw error;
        }
      }
    } catch (error) {
      // Restore only this switch's preference while its original runtime still owns the agent.
      if (isAgentRunning(agentId) && identity(agentId) === original) {
        try {
          await loadedConfig(project.path, agentId);
          await agentConfig.updateDurableConfig(project.path, agentId, { runtimeMode: config.runtimeMode ?? null }, () => { assertOriginal(); sameConfig(project, agentId, prepared); });
          await agentConfig.flushAgentConfig(project.path);
        } catch {
          throw error;
        }
      }
      throw error;
    }
    const assertStopped = (candidate?: AgentRuntime) => {
      assertAuthorized();
      const current = identity(agentId);
      if (isAgentRunning(agentId) || (candidate && (current !== candidate || candidate.isRunning())) || (!candidate && current && current !== original)) fail('stale_state', 'The previous runtime did not stop, or another runtime replaced it. Nothing was started.');
    };
    assertStopped();
    while (sessionCaptureFor(agentId)) await sessionCaptureFor(agentId);
    try { await agentConfig.flushAgentConfig(project.path); }
    catch { noteSessionCaptureFailure(agentId); throw new RuntimeSwitchError('session_capture_failed', 'The previous CLI session could not be saved. Nothing was restarted. Check the host before waking this agent.'); }
    if (hasSessionCaptureFailure(agentId)) return fail('session_capture_failed', 'The previous CLI session could not be saved. Nothing was restarted. Check the host before waking this agent.');
    const saved = await configFor(project, agentId); // Read the session id persisted by the completed exit.
    assertStopped();
    if (saved.createdAt !== config.createdAt || saved.runtimeMode !== mode || saved.orchestrator !== prepared.orchestrator) return fail('stale_state', 'Agent configuration changed while stopping. Nothing was started.');
    const captured = sessionCaptureOutcome(agentId);
    const verified = typeof original === 'string'
      ? captured !== captureBefore && !!captured?.sessionId && captured.sessionId === saved.lastSessionId
      : !!nativeBeforeStop && nativeBeforeStop === saved.lastSessionId;
    if (!verified || !saved.lastSessionId) return fail('session_capture_missing', 'The previous CLI session could not be verified. Nothing was restarted. Check the host before waking this agent.');
    const unloadedBeforeStart = 'Agent settings were reloaded from disk during the runtime switch, so they could not be checked. Nothing was started.';
    let createdChat: AgentRuntime | undefined;
    let createdTerminal: string | undefined;
    const beforeCreate = (candidate?: AgentRuntime) => { assertStopped(candidate); sameConfig(project, agentId, saved, unloadedBeforeStart); createdChat = candidate; };
    await sameLoadedConfig(project, agentId, saved, assertStopped, 'The agent’s saved settings could not be loaded for the runtime switch. Nothing was started.');
    beforeCreate();
    await spawnAgent({ agentId, projectPath: project.path, cwd: saved.worktreePath || project.path, kind: 'durable',
      model: saved.model, orchestrator: provider.id, freeAgentMode: saved.freeAgentMode,
      resume: true, strictResume: true, sessionId: saved.lastSessionId, beforeCreate, onRuntimeCreated: (value) => { createdTerminal = value; } });
    assertAuthorized();
    const started = identity(agentId);
    if (!isAgentRunning(agentId) || !started || started === original || started !== (mode === 'chat' ? createdChat : createdTerminal) || currentMode(agentId) !== mode) return fail('runtime_not_started', 'The requested runtime did not start. Check the host before trying again.');
    return { version: 1 as const, agentId, runtime: mode, resumed: true, sessionId: getAgentRuntime(agentId)?.getSessionId?.() ?? null };
  }).catch((error: unknown) => {
    const details = runtimeSwitchErrorDetails(error);
    if (details) throw new RuntimeSwitchError(details.code, details.message, details.status);
    throw error;
  });
}
