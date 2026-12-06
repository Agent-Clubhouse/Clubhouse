import { isDeepStrictEqual } from 'node:util';
import type { DurableAgentConfig, Project } from '../../shared/types';
import type { AgentRuntime } from '../../shared/chat';
import type { AgentSessionResumeResult } from '../../shared/agent-session-resume';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { isSessionCapable, type OrchestratorId } from '../orchestrators';
import * as configStore from './agent-config';
import { agentRegistry, resolveOrchestrator } from './agent-registry';
import { getAgentRuntime } from './agent-runtime';
import { isAgentRunning, listSessions, spawnAgent, waitForAgentStopped } from './agent-system';
import { processIdentity } from './pty-manager';
import { hasSessionCaptureFailure, sessionCaptureFor } from './session-capture-barrier';
import { AgentResumeError, AgentTransitionError, withAgentTransition } from './agent-transition';

export class AgentSessionResumeError extends Error {
  constructor(readonly code: string, message: string, readonly status = 409) { super(message); }
}
const fail = (code: string, message: string, status = 409): never => { throw new AgentSessionResumeError(code, message, status); };
const identity = (id: string): AgentRuntime | string | undefined => {
  const runtime = getAgentRuntime(id);
  return runtime?.kind === 'chat' ? runtime : processIdentity(id);
};
export const validSelectedSessionId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 1024
  && id !== '.' && id !== '..' && !/[\\/]/.test(id) && !Array.from(id).some((character) => character.charCodeAt(0) < 32);
async function configFor(project: Project, agentId: string): Promise<DurableAgentConfig> {
  const config = await configStore.getDurableConfig(project.path, agentId, { forLaunch: true });
  if (!config || isDisposedAgent(config)) return fail('agent_not_found', 'This durable agent is no longer available.', 404);
  return structuredClone(config);
}
const withoutSleep = (value: Readonly<DurableAgentConfig> | null | undefined) => { if (!value) return value; const copy = { ...value }; delete copy.lastSleep; return copy; };

/** The cache entry was dropped between loading it and a synchronous fence: not a change, but nothing to compare (#4781). */
class SessionResumeConfigUnloadedError extends AgentSessionResumeError {
  constructor(message = 'Agent settings were reloaded from disk while resuming the session, so they could not be checked. Nothing was started.') {
    super('stale_state', message);
  }
}

const RELOAD_RETRIES = 3;

async function loadedConfig(projectPath: string, agentId: string): Promise<Readonly<DurableAgentConfig> | null> {
  const cached = configStore.peekCachedDurableConfig(projectPath, agentId);
  if (cached) return cached;
  await configStore.initializeDurableProject(projectPath);
  return configStore.peekCachedDurableConfig(projectPath, agentId);
}

function sameConfig(project: Project, agentId: string, pinned: DurableAgentConfig): void {
  const current = configStore.peekCachedDurableConfig(project.path, agentId);
  if (!current) throw new SessionResumeConfigUnloadedError();
  if (!isDeepStrictEqual(withoutSleep(current), withoutSleep(pinned))) fail('stale_state', 'Agent settings changed. Read its sessions again before starting.');
}

async function sameLoadedConfig(project: Project, agentId: string, pinned: DurableAgentConfig, afterReload: () => void): Promise<void> {
  const current = await loadedConfig(project.path, agentId);
  afterReload();
  if (!current) throw new SessionResumeConfigUnloadedError('The agent’s saved settings could not be loaded for the session resume. Nothing was started.');
  if (!isDeepStrictEqual(withoutSleep(current), withoutSleep(pinned))) fail('stale_state', 'Agent settings changed. Read its sessions again before starting.');
}

/** Passive session reads verify current launch records without requiring a loaded mutable cache. */
async function sameSavedConfig(project: Project, agentId: string, pinned: DurableAgentConfig, assertAuthorized: () => void): Promise<void> {
  const current = await configFor(project, agentId);
  assertAuthorized();
  if (!isDeepStrictEqual(withoutSleep(current), withoutSleep(pinned))) fail('stale_state', 'Agent settings changed. Read its sessions again before starting.');
}

/** Same history/name/quarantine rows as the local picker, under this target's saved CLI only. */
export async function listAgentResumeSessions(project: Project, agentId: string, assertAuthorized: () => void = () => {}, expectedProvider?: string) {
  assertAuthorized();
  const config = await configFor(project, agentId);
  const provider = await resolveOrchestrator(project.path, config.orchestrator);
  await sameSavedConfig(project, agentId, config, assertAuthorized);
  if (expectedProvider && provider.id !== expectedProvider) fail('provider_changed', 'The saved CLI changed. Read this agent again before listing sessions.');
  const sessions = await listSessions(project.path, agentId, provider.id);
  await sameSavedConfig(project, agentId, config, assertAuthorized);
  return sessions;
}

/** A human-selected row may resume only this sleeping agent, never an arbitrary session or path. */
export async function resumeSelectedAgentSession(project: Project, agentId: string, sessionId: string, message?: string, assertAuthorized: () => void = () => {}): Promise<AgentSessionResumeResult> {
  if (!validSelectedSessionId(sessionId)) return fail('invalid_session', 'Choose a session from this agent’s history.', 400);
  if (message !== undefined && (typeof message !== 'string' || Buffer.byteLength(message) > 64 * 1024)) return fail('invalid_message', 'The task must be text of at most 64 KiB.', 400);
  return withAgentTransition(agentId, async () => {
    const original = identity(agentId);
    const assertSleeping = (candidate?: AgentRuntime) => {
      assertAuthorized();
      const current = identity(agentId);
      if (isAgentRunning(agentId) || (candidate ? current !== candidate || candidate.isRunning() : current !== original)) fail('agent_not_sleeping', 'The agent started or changed while this request was being prepared. Nothing else was started.');
    };
    assertSleeping();
    if (!(await waitForAgentStopped(agentId))) return fail('agent_not_sleeping', 'The previous agent process has not stopped. Nothing was started.');
    while (sessionCaptureFor(agentId)) await sessionCaptureFor(agentId);
    assertSleeping();
    const config = await configFor(project, agentId);
    const provider = await resolveOrchestrator(project.path, config.orchestrator);
    await sameLoadedConfig(project, agentId, config, assertSleeping);
    const listed = await listSessions(project.path, agentId, provider.id);
    await sameLoadedConfig(project, agentId, config, assertSleeping);
    let selected = listed.find((row) => row.sessionId === sessionId);
    if (!selected) return fail('session_not_found', 'That session is no longer in this agent’s history. Refresh the list.', 404);
    const blocked = selected.blocked === true;
    const previousEntry = config.sessionHistory?.find((entry) => entry.sessionId === sessionId);
    const assertCaptureReady = () => { if (!blocked && hasSessionCaptureFailure(agentId)) fail('session_capture_failed', 'The previous CLI session could not be saved. Nothing was started. Check the host before waking this agent.'); };
    assertCaptureReady();
    if (!blocked) {
      if (!isSessionCapable(provider)) return fail('session_unavailable', 'This CLI does not expose verifiable session history.');
      if (previousEntry?.orchestrator && previousEntry.orchestrator !== provider.id) return fail('provider_changed', 'That session belongs to a different CLI. Nothing was started.');
      // A newly discovered/legacy row needs positive current-provider evidence before adding provenance.
      if (previousEntry?.orchestrator !== provider.id) {
        const native = await provider.listSessions(config.worktreePath || project.path, { fresh: true });
        await sameLoadedConfig(project, agentId, config, assertSleeping);
        if (!native.some((row) => row.sessionId === sessionId)) return fail('session_unverified', 'The host could not verify this session in the selected CLI. Nothing was started.');
      }
    }
    const currentRows = await listSessions(project.path, agentId, provider.id);
    await sameLoadedConfig(project, agentId, config, assertSleeping);
    selected = currentRows.find((row) => row.sessionId === sessionId);
    if (!selected || (selected.blocked === true) !== blocked) return fail('stale_state', 'That session changed. Refresh its history before starting.');
    if (!blocked) {
      for (let reloads = 0; ;) {
        try {
          await configStore.addSessionEntry(project.path, agentId, { sessionId, startedAt: selected.startedAt, lastActiveAt: selected.lastActiveAt,
            ...(selected.friendlyName && { friendlyName: selected.friendlyName }), orchestrator: provider.id as OrchestratorId }, () => { assertSleeping(); assertCaptureReady(); sameConfig(project, agentId, config); });
          break;
        } catch (error) {
          if (error instanceof SessionResumeConfigUnloadedError && ++reloads < RELOAD_RETRIES) {
            await sameLoadedConfig(project, agentId, config, () => { assertSleeping(); assertCaptureReady(); });
            continue;
          }
          throw error;
        }
      }
      await configStore.flushAgentConfig(project.path);
    }
    const prepared = await configFor(project, agentId);
    assertSleeping();
    const withoutSessionBookkeeping = (value: DurableAgentConfig) => { const copy = { ...value }; delete copy.sessionHistory; delete copy.lastSessionId; delete copy.lastSleep; return copy; };
    if (!isDeepStrictEqual(withoutSessionBookkeeping(prepared), withoutSessionBookkeeping(config))
      || !blocked && (prepared.lastSessionId !== sessionId || prepared.sessionHistory?.find((row) => row.sessionId === sessionId)?.orchestrator !== provider.id)) {
      return fail('stale_state', 'The agent’s session selection or CLI changed. Nothing was started.');
    }
    let createdChat: AgentRuntime | undefined;
    let createdTerminal: string | undefined;
    const beforeCreate = (candidate?: AgentRuntime) => { assertSleeping(candidate); assertCaptureReady(); sameConfig(project, agentId, prepared); createdChat = candidate; };
    for (let reloads = 0; ;) {
      await sameLoadedConfig(project, agentId, prepared, () => { assertSleeping(); assertCaptureReady(); });
      try {
        beforeCreate();
        await spawnAgent({ agentId, projectPath: project.path, cwd: prepared.worktreePath || project.path, kind: 'durable',
          model: prepared.model, orchestrator: provider.id, freeAgentMode: prepared.freeAgentMode, mission: message,
          resume: !blocked, strictResume: !blocked, sessionId: blocked ? undefined : sessionId,
          beforeCreate, onRuntimeCreated: (created) => { createdTerminal = created; } });
        break;
      } catch (error) {
        if (error instanceof SessionResumeConfigUnloadedError && ++reloads < RELOAD_RETRIES) continue;
        throw error;
      }
    }
    assertAuthorized();
    const actual = identity(agentId);
    const expected = actual && typeof actual !== 'string' && actual.kind === 'chat' ? createdChat : createdTerminal;
    if (!isAgentRunning(agentId) || !actual || actual !== expected || (!blocked && typeof actual !== 'string' && actual.getNativeSessionId?.() !== sessionId) || agentRegistry.get(agentId)?.orchestrator !== provider.id) {
      return fail('session_not_started', 'The host could not confirm the selected start. Check the agent before trying again.');
    }
    return { version: 1 as const, agentId, sessionId: blocked ? null : sessionId, resumed: !blocked, started: true as const };
  }).catch((error: unknown) => {
    if (error instanceof AgentTransitionError) throw new AgentSessionResumeError(error.code, 'Another agent change is in progress. Nothing was changed by this request.');
    if (error instanceof AgentResumeError) throw new AgentSessionResumeError(error.code, 'The selected session could not be resumed. No fresh session was substituted. Check the agent before trying again.');
    throw error;
  });
}
