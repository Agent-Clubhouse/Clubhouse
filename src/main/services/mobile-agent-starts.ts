/**
 * Agents a phone or paired computer starts here: a new quick agent, or a saved one that is asleep. A start
 * is known by its agent until it settles, so that agent can't be started twice and a stop can call it off.
 */
import { accessLevelsFor, isAccessLevel, legacyFreeAgentMode } from '../../shared/agent-access';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { generateQuickAgentId } from '../../shared/agent-id';
import { generateQuickName } from '../../shared/name-generator';
import type { MobileCommand } from '../../shared/mobile-control';
import type { AgentExecutionMode, DurableAgentConfig, Project } from '../../shared/types';
import * as agentConfig from './agent-config';
import { resolveAgentConfigTarget } from './agent-config-reader';
import { providerNextWake, verifyProviderStartPreview } from './agent-provider-control';
import { getAgentRuntime } from './agent-runtime';
import { killAgent, resolveOrchestrator, spawnAgent } from './agent-system';
import { withAgentTransition } from './agent-transition';
import { getDefaultAccess, quickAgentAccess } from './free-agent-settings';
import { assertManagedProviderPlatform } from './managed-provider-platform';
import { MobileControlError } from './mobile-control';
import * as projectStore from './project-store';
import { providerStartReceipt } from './provider-start-receipt';
import * as ptyManager from './pty-manager';
import type { QuickAgentEntry } from './quick-agent-service';
import { captureReadOnlyAgentTargetWitness, captureReadOnlyProjectWitness } from './read-only-agent-target-witness';
import { hasSessionCaptureFailure } from './session-capture-barrier';

type Command<T extends MobileCommand['type']> = Extract<MobileCommand, { type: T }>;
interface Start { cancelled: boolean }

export interface MobileAgentStartsDeps {
  isRunning(agentId: string): boolean;
  executionMode(agentId: string): AgentExecutionMode;
  /** What a paired device may do here, in a form to compare. Undefined when it is not paired. */
  trustOf(fingerprint: string): string | undefined;
  quickStarting(entry: QuickAgentEntry): void;
  quickStarted(entry: QuickAgentEntry): void;
  quickFailed(agentId: string): void;
  savedStarted(projectId: string, agentId: string): void;
}

export class MobileAgentStarts {
  private readonly starts = new Map<string, Start>();

  constructor(private readonly deps: MobileAgentStartsDeps) {}

  private begin(agentId: string): Start {
    const start = { cancelled: false };
    this.starts.set(agentId, start);
    return start;
  }

  private finish(agentId: string, start: Start): void {
    if (this.starts.get(agentId) === start) this.starts.delete(agentId);
  }

  isStarting(agentId: string): boolean {
    return this.starts.has(agentId);
  }

  /** A start already under way stops its agent as soon as there is one. */
  cancel(agentId: string): void {
    const start = this.starts.get(agentId);
    if (start) start.cancelled = true;
  }

  cancelAll(): void {
    for (const start of this.starts.values()) start.cancelled = true;
  }

  async quick(command: Command<'agent.spawn'>, principal: string, assertAuthorized: () => void): Promise<unknown> {
    // A human quick run may use a registered parent's defaults/worktree, but
    // neither an arbitrary cwd nor that parent's model authority is delegated.
    const projectGeneration = projectStore.projectRegistryMutationState().generation;
    const configGeneration = agentConfig.agentConfigGeneration();
    const trust = () => principal && this.deps.trustOf(principal);
    const originalTrust = trust();
    let targetCurrent = () => true, accessCurrent = () => true;
    let starting: Start | undefined;
    const current = () => {
      assertAuthorized();
      const registry = projectStore.projectRegistryMutationState();
      if (principal && (!originalTrust || trust() !== originalTrust)) throw new MobileControlError('authorization_revoked', 403);
      if (registry.pending || registry.generation !== projectGeneration || agentConfig.agentConfigGeneration() !== configGeneration || !targetCurrent() || !accessCurrent()) throw new MobileControlError('selection_changed', 409);
      if (starting?.cancelled) throw new MobileControlError('start_cancelled', 409, 'failed');
    };
    current();
    const registered = await projectStore.peekProjectsChecked({ strict: true });
    current();
    if (!registered.readable) throw new MobileControlError('project_unavailable', 503);
    const project = registered.projects.find(project => project.id === command.projectId);
    if (!project) throw new MobileControlError('project_not_found', 404);
    const projectWitness = captureReadOnlyProjectWitness(project);
    targetCurrent = projectWitness.current;
    let parent: Awaited<ReturnType<typeof resolveAgentConfigTarget>> | undefined;
    if (command.parentAgentId !== undefined) {
      try { parent = await resolveAgentConfigTarget(command.parentAgentId, project.path, { strict: true }); }
      catch { throw new MobileControlError('parent_not_found', 404); /* telemetry-exempt: no other project/agent details in a refused selection. */ }
      current();
      if (parent.agent.id !== command.parentAgentId || parent.project.id !== project.id || parent.project.path !== project.path || isDisposedAgent(parent.agent)) throw new MobileControlError('parent_not_found', 404);
      const parentWitness = captureReadOnlyAgentTargetWitness(parent);
      targetCurrent = () => projectWitness.current() && parentWitness.current();
    }
    const provider = await resolveOrchestrator(project.path, command.orchestrator ?? parent?.agent.orchestrator ?? project.orchestrator);
    current();
    const orchestrator = provider.id;
    const defaults = parent?.agent.quickAgentDefaults;
    const hostDefault = getDefaultAccess();
    const parentSetsAccess = defaults && (isAccessLevel(defaults.access) || defaults.freeAgentMode !== undefined);
    const access = provider.getCapabilities().permissions !== true ? 'ask'
      : command.access ?? (parentSetsAccess ? quickAgentAccess(parent!.agent, project.path) : hostDefault);
    if (command.access !== undefined && (!accessLevelsFor(orchestrator).includes(command.access) || access !== command.access)) throw new MobileControlError('access_unavailable', 409);
    if (command.access === undefined && !parentSetsAccess) accessCurrent = () => getDefaultAccess() === hostDefault;
    const cwd = parent?.agent.worktreePath || project.path;
    const model = command.model && command.model !== 'default' ? command.model : defaults?.defaultModel || command.model;
    current();
    const id = generateQuickAgentId(), name = generateQuickName();
    const tracked: QuickAgentEntry = { id, name, kind: 'quick', status: 'starting', prompt: command.prompt,
      model: model ?? null, orchestrator, freeAgentMode: legacyFreeAgentMode(access), parentAgentId: parent?.agent.id ?? null, projectId: project.id, spawnedAt: Date.now() };
    this.deps.quickStarting(tracked);
    starting = this.begin(id);
    try {
      await spawnAgent({ agentId: id, projectPath: project.path, cwd, kind: 'quick', name,
        mission: command.prompt, model, orchestrator, access, freeAgentMode: legacyFreeAgentMode(access), interactive: true,
        ...(parent && { parentAgentId: parent.agent.id, systemPrompt: defaults?.systemPrompt }),
        quickOwner: { kind: 'user' }, chain: [], beforeCreate: current });
      if (starting.cancelled) {
        await killAgent(id, project.path, orchestrator);
        throw new MobileControlError('start_cancelled', 409, 'failed');
      }
      tracked.status = this.deps.isRunning(id) ? 'running' : 'sleeping';
      this.deps.quickStarted(tracked);
      return { agentId: id, name, state: tracked.status, executionMode: this.deps.executionMode(id) };
    } catch (err) {
      this.deps.quickFailed(id);
      throw err;
    } finally { this.finish(id, starting); }
  }

  async saved(
    command: Command<'agent.start'>, info: { project: Project; config: DurableAgentConfig }, principal: string, assertAuthorized: () => void,
  ): Promise<unknown> {
    const { project } = info;
    if (command.contractVersion === 2) assertManagedProviderPlatform();
    if (this.deps.isRunning(command.agentId) || this.isStarting(command.agentId)) throw new MobileControlError('agent_already_running');
    const start = async () => {
      const starting = this.begin(command.agentId);
      let verifiedNextWake: ReturnType<typeof providerNextWake> | null = null;
      let createdIdentity: string | undefined;
      let createdAt: string | undefined;
      let selectedForStart: string | null = null;
      const startReceipt = (completed: boolean) => {
        let running: boolean | null = null;
        let sameCreatedRuntime = false;
        let appSessionId: string | undefined;
        let nativeProviderSessionId: string | undefined;
        try {
          running = this.deps.isRunning(command.agentId);
          sameCreatedRuntime = !!createdIdentity && ptyManager.processIdentity(command.agentId) === createdIdentity;
          const runtime = sameCreatedRuntime ? getAgentRuntime(command.agentId) : undefined;
          appSessionId = runtime?.getSessionId?.(); nativeProviderSessionId = runtime?.getNativeSessionId?.();
        } catch { /* telemetry-exempt: observation failure stays unknown, never erases immutable creation evidence. */ }
        return providerStartReceipt({ agentId: command.agentId, commandId: command.commandId, hostEpoch: command.epoch,
          configured: verifiedNextWake, completed, created: !!createdIdentity, selectedProvider: selectedForStart,
          running, sameCreatedRuntime, appSessionId, nativeProviderSessionId, createdAt, observedAt: new Date(Date.now()).toISOString() });
      };
      try {
        const v2 = command.contractVersion === 2;
        const admission = v2 ? await verifyProviderStartPreview(project.path, command.agentId, command.expectedProvider!, command.expectedState!, command.expectedNextWake!,
          { key: `phone:provider-control-v2:${command.epoch}:${principal}`, assertAuthorized, assertCommitAuthorized: assertAuthorized })
          : null;
        const config = admission ? admission.config : command.expectedProvider !== undefined ? await agentConfig.getDurableConfig(project.path, command.agentId, { forLaunch: true }) : info.config;
        if (!config || isDisposedAgent(config)) throw new MobileControlError('agent_not_found', 404);
        if (command.expectedProvider !== undefined) {
          if (command.resume && hasSessionCaptureFailure(command.agentId)) throw new MobileControlError('session_capture_failed');
          const provider = await resolveOrchestrator(project.path, config.orchestrator);
          if (provider.id !== command.expectedProvider) throw new MobileControlError('stale_state');
          if (command.resume && (!command.expectedSessionId || command.expectedSessionId !== config.lastSessionId
            || config.sessionHistory?.find((entry) => entry.sessionId === command.expectedSessionId)?.orchestrator !== provider.id)) {
            throw new MobileControlError('resume_unverified');
          }
          assertAuthorized();
        }
        if (v2) { verifiedNextWake = providerNextWake(config, command.expectedProvider!); selectedForStart = command.expectedProvider!; }
        const resume = command.resume === true && !!config.lastSessionId;
        await spawnAgent({ agentId: config.id, projectPath: project.path, cwd: config.worktreePath || project.path,
          kind: 'durable', mission: command.message, model: config.model, orchestrator: config.orchestrator,
          freeAgentMode: config.freeAgentMode, resume, strictResume: command.expectedProvider !== undefined && resume, sessionId: resume ? config.lastSessionId : undefined,
          ...(v2 && { strictManagedDelivery: true, beforeCreate: () => { assertAuthorized(); admission!.assertBeforeCreate(); }, onRuntimeCreated: (identity: string) => { createdIdentity = identity; createdAt = new Date(Date.now()).toISOString(); } }) });
        if (starting.cancelled) {
          await killAgent(command.agentId, project.path, config.orchestrator);
          throw new MobileControlError('start_cancelled', 409, 'failed');
        }
        this.deps.savedStarted(project.id, config.id);
        return { agentId: config.id, executionMode: this.deps.executionMode(config.id), ...(v2 && { contract: startReceipt(true) }) };
      } catch (err) {
        if (!createdIdentity && err instanceof MobileControlError && err.code === 'managed_platform_unsupported') throw err;
        if (command.contractVersion === 2) {
          const code = err instanceof MobileControlError ? err.code : createdIdentity ? 'start_post_create_failed' : 'start_failed';
          throw new MobileControlError(code, err instanceof MobileControlError ? err.statusCode : 409, createdIdentity ? 'failed' : 'rejected', undefined, { contract: startReceipt(false) });
        }
        throw err;
      } finally { this.finish(command.agentId, starting); }
    };
    return command.expectedProvider !== undefined ? withAgentTransition(command.agentId, start) : start();
  }
}
