/** Starting an agent, from its saved settings to a running CLI in chat, headless or in a terminal. */
import { randomUUID } from 'crypto';
import * as path from 'path';
import { ACCESS_LEVELS, accessFromLegacy, accessLabel, type AccessLevel, legacyLaunchFor, quickToolsForAccess, startableAccess } from '../../shared/agent-access';
import { QUOTA_FAILOVER_REASON } from '../../shared/actions/types';
import { type DurableAgentAutoSelectionResult, formatAutoSwitchNotice } from '../../shared/agent-auto-routing';
import { isDisposedAgent, isEffortValue } from '../../shared/agent-helpers';
import type { AgentRuntime, PreservedQueuedMessage } from '../../shared/chat';
import { claudeMcpToolPrefix } from '../../shared/chat/provider-inventory';
import { assertExecutionPolicy, helperExecutionPolicy, validateStoredExecutionPolicy } from '../../shared/execution-policy';
import { IPC } from '../../shared/ipc-channels';
import { lowerFiveLevel } from '../../shared/orchestration-policy';
import { providerDescriptor } from '../../shared/providers/descriptors';
import { pickFields } from '../../shared/records';
import type { DurableAgentConfig, FreeAgentPermissionMode, LaunchWrapperConfig } from '../../shared/types';
import { isHeadlessCapable, isHookCapable, OrchestratorId, OrchestratorProvider } from '../orchestrators';
import { AntigravityMcpConfigError } from '../orchestrators/antigravity/mcp-config';
import { readCopilotHooksConfig } from '../orchestrators/copilot-hooks-config';
import { noteSpawnKind } from '../telemetry/agent-telemetry';
import { tagError, tel, withErrorType } from '../telemetry/facade';
import { durableAgentAutoSwitched } from '../telemetry/feature-events';
import { recordResumeOutcome } from '../telemetry/session-telemetry';
import { recordChatStart, type SpawnFacts } from '../telemetry/spawn-telemetry';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { getShellEnvironment, waitForShellEnvironment } from '../util/shell';
import { getDurableConfig, initializeDurableProject, updateDurableConfig } from './agent-config';
import { broadcastAgentExit } from './agent-exit-broadcast';
import { type HelperGrant, saveHelperGrant } from './helper-granted-level';
import { announceAwake, assertDispatcherCanStart, capHelperLaunch, prepareMcpBridge, runtimePreference, unverifiedPolicyError } from './agent-launch-checks';
import { agentSpawnEnv, mcpLaunchArgs, refuseAntigravityMcpCollisions, resolveCommandPrefix, wrapLaunch } from './agent-launch-command';
import { agentRegistry, type LaunchAccess, readProjectOrchestrator, resolveOrchestrator, untrackAgent } from './agent-registry';
import { isAgentRunning } from './agent-running';
import { getAgentRuntime } from './agent-runtime';
import { announceChatStartFailure, type ChatStartFacts, type ChatStartResult, tryStartChatAgent } from './agent-runtime/chat-spawn';
import { takeKillRequest } from './agent-runtime/sleep-reason';
import { isSessionNotFound, noteNextStartNotice, takeChatStartFailure } from './agent-runtime/stale-session';
import { clearResume, inRemovedProfileStore, inSessionStore } from './agent-sessions';
import { readDefaultMcps, readLaunchWrapper, readMcpConfigs } from './agent-settings-service';
import { type FreshStartReason, spawnAccess, type SpawnAgentParams, type SpawnOutcome, withAutoWakeReroute, withDispatcherStartModel } from './agent-spawn-request';
import { AgentStart } from './agent-start';
import { spawnPtyAgent } from './agent-terminal-start';
import { AgentResumeError } from './agent-transition';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import { waitReady as waitMcpBridgeReady } from './clubhouse-mcp/bridge-server';
import { isDispatcherAgent, isTrackedDispatcherChat, syncDispatcherGate } from './clubhouse-mcp/dispatcher-gate';
import { injectClubhouseMcp, quickClaudeMcpConfig } from './clubhouse-mcp/injection';
import { setMcpCaller, setMcpCallerQuick } from './clubhouse-mcp/mcp-call-gate';
import * as configPipeline from './config-pipeline';
import { contextWindowForLaunch } from './context-window';
import { loadsAllToolsUpFront, preapprovedClubhouseToolsFor } from './dispatcher/dispatcher-internal-tools';
import { isDispatcherChatPath, isDispatcherCoordinatorPath, isDispatcherPath } from './dispatcher/dispatcher-paths';
import { noteDurableAgentAutoSwitch, resolveDurableAgentWakeProvider } from './durable-agent-auto-routing';
import * as freeAgentSettings from './free-agent-settings';
import { registerGroupWake } from './group-wake-registration';
import * as headlessManager from './headless-manager';
import * as headlessSettings from './headless-settings';
import { isHelperSpawning } from './helper-activity';
import { findParent } from './helper-index';
import { assertLaunchesOpen } from './launch-gate';
import { logFailure } from './log-failure';
import { appLog } from './log-service';
import type { QuickManagedLaunch } from './managed-agents/delivery';
import { buildMcpIsolation } from './mcp-isolation';
import { isManagedStartRefused } from './managed-agents/start-refused';
import { assertManagedProviderPlatform } from './managed-provider-platform';
import { managedProviderStartGuard, usesReadOnlyManagedLane } from './managed-provider-transition';
import { MobileControlError } from './mobile-control';
import { assertWorkspaceConfigPath, isCopilotWorkspaceMcpPath, UnsafeWorkspaceConfigError } from './workspace-config-path';
import { syncOrchestrationGate } from './orchestration-policy';
import * as orchestratorSettings from './orchestrator-settings';
import { getProviderRecovery, noteProviderRecovery } from './provider-recovery';
import * as ptyManager from './pty-manager';
import { trackSessionCapture } from './session-capture-barrier';
import { noteQuickAgentRuntime, type QuickAgentRun } from './quick-agent-events';
import { outsideRemoteManagementCall } from './remote-management-authority';
import { cleanupStaleJsonInTomlConfigs, stripLegacyClubhouseBridgeToml } from './toml-config-cleanup';

/** Shown when a wake asks to resume a quarantined session (#3240). */
export const RESUME_BLOCKED_NOTICE = "That session kept failing every turn, so it isn't resumed. A new session started instead.";

/**
 * One start of an agent, step by step. `run` lists the steps in the order they must happen; the fields
 * are what one step settles for the ones after it. `params` is the request as the steps have changed it.
 */
export class AgentLaunch {
  private readonly inParams: SpawnAgentParams;
  private params: SpawnAgentParams;
  private firstConfig: DurableAgentConfig | null = null;
  private moveWake?: {
    move: NonNullable<DurableAgentConfig['providerMove']>;
    deliveredIds: string[];
    /** Saved messages that did not fit in the summary. */
    rest: PreservedQueuedMessage[];
  };
  private assertReadOnlyManaged?: () => void;
  private strictManagedAtWake = false;
  private strictManagedSelectedProvider?: OrchestratorId;
  private durableAutoSwitched: boolean;
  private freshAutoDecision?: Extract<DurableAgentAutoSelectionResult, { action: 'switch' }>;
  private freshAutoFromProvider: OrchestratorId | null = null;
  private helperAutoSwitched = false;
  private helperCliChanged = false;
  private helperWakeDecisionId?: string;
  private helperWakeProvider?: OrchestratorId;
  private provider: OrchestratorProvider;
  private commandPrefix?: string;
  private spawnRegistration: ReturnType<typeof registerGroupWake>;
  private quickManaged: QuickManagedLaunch | null = null;
  private quickTools?: string[];
  private allowedTools?: string[];
  private wrapperConfig?: LaunchWrapperConfig;
  private resolvedMcpIds: string[] = [];
  private resolvedMcpConfigs: Record<string, Record<string, string>> = {};
  private durableConfig?: Awaited<ReturnType<typeof getDurableConfig>>;
  private legacyRecord: boolean;
  private permissionMode?: FreeAgentPermissionMode;
  private defaultQuickTools?: string[];
  // Why a requested resume became a new session, for the caller (#4619).
  private freshReason?: FreshStartReason;
  private spawnMode: ReturnType<typeof headlessSettings.getSpawnMode>;
  /** What to remember of this start once the helper is up (#6894). */
  private helperGrant?: HelperGrant;
  private readonly chatFacts: ChatStartFacts = { attempts: [] };
  private chatContext: { orchestrator: string; resume: boolean };
  private nativeSubagentsOff: boolean;
  private launchExtraArgs: string[];
  private preapprovedClubhouseTools: ReturnType<typeof preapprovedClubhouseToolsFor>;
  private loadAllTools: boolean;
  private terminalFallback?: string;
  private recoveryAttempt?: string;
  private helperWakeSettled = false;
  private chatStartRuntime?: AgentRuntime;
  private chatStartMs?: number;

  constructor(private readonly start: AgentStart, private readonly facts: SpawnFacts, private readonly quickRun?: QuickAgentRun) {
    this.inParams = start.request;
    this.params = start.request;
  }

  async run(): Promise<void> {
    assertDispatcherCanStart(this.params);
    // Early in startup the shell environment may still be loading. Wait here,
    // ahead of the CLI lookups that would block on their own read (#1638).
    const envLoading = waitForShellEnvironment();
    if (envLoading) await envLoading;
    await this.readSavedConfig();
    await this.checkManagedStart();
    await this.initializeSavedConfig();
    await this.prepareProviderMoveWake();
    await this.prepareDispatcher();
    await this.autoRouteDurable();
    await this.rerouteHelper();
    await this.chooseProvider();
    this.register();
    try {
      await this.prepareFolder();
      await this.buildFromTemplate();
      await this.readLaunchSetup();
      await this.resolveAccess();
      await this.openGates();
      await this.checkResume();
      await this.forgetLastRun();
      if (await this.startInChat()) return;
      if (await this.startHeadless()) return;
      await this.startInTerminal();
    } catch (err) {
      if ((err as { code?: unknown })?.code === 'chat_input_outcome_unknown') {
        await this.settleHelperWake('cancelled', err);
        if (this.chatStartRuntime && getAgentRuntime(this.params.agentId) === this.chatStartRuntime && !this.chatStartRuntime.isRunning()) untrackAgent(this.params.agentId);
        await this.dropAttemptedQueue(err);
        throw err;
      }
      await this.settleHelperWake('spawn_failed', err);
      if (this.recoveryAttempt && agentRegistry.get(this.params.agentId) === this.spawnRegistration) noteProviderRecovery(this.params.agentId, this.recoveryAttempt, ptyManager.isRunning(this.params.agentId) ? 'terminal_ready' : 'terminal_failed');
      if (!this.params.beforeCreate || (agentRegistry.get(this.params.agentId) === this.spawnRegistration
        && !isAgentRunning(this.params.agentId) && getAgentRuntime(this.params.agentId)?.kind !== 'chat')) untrackAgent(this.params.agentId);
      throw err;
    }
  }

  /**
   * The first wake after a quota Action or a failed Auto switch, whoever asks for it, starts a new session with
   * the summary and the preserved queue ahead of the caller's own mission. A strict resume names its session, so
   * it is left alone. A quota Action's handoff runs on its target; a failed Auto switch keeps the saved provider.
   */
  private async prepareProviderMoveWake(): Promise<void> {
    const move = this.firstConfig?.providerMove;
    const { providerMoveBootstrapHandled, autoFailoverSwitch, strictResume, mission, missionRouted } = this.params;
    if (providerMoveBootstrapHandled || autoFailoverSwitch || strictResume || !move?.bootstrapPending) return;
    const quotaMove = move.reason === QUOTA_FAILOVER_REASON && move.targetProvider === this.firstConfig?.orchestrator;
    if (!quotaMove && !(typeof move.reason === 'string' && move.reason.startsWith('auto_failover:'))) return;
    const { buildProviderMoveBootstrap, readPreservedQueue } = await import('./provider-move-bootstrap');
    const queued = await readPreservedQueue(this.params.agentId);
    const incompleteSwitchOn = quotaMove ? undefined
      : (await resolveOrchestrator(this.params.projectPath, this.params.orchestrator ?? this.firstConfig?.orchestrator)).id;
    const bootstrap = incompleteSwitchOn
      ? await buildProviderMoveBootstrap(this.params.agentId, move, queued, { incompleteSwitchOn })
      : await buildProviderMoveBootstrap(this.params.agentId, move, queued);
    const delivered = new Set(bootstrap.deliveredQueuedIds);
    this.moveWake = { move, deliveredIds: bootstrap.deliveredQueuedIds, rest: queued.filter((m) => !delivered.has(m.messageId)) };
    this.params = {
      ...this.params,
      ...(quotaMove && { orchestrator: move.targetProvider }),
      resume: false,
      sessionId: undefined,
      mission: mission ? `${bootstrap.text}\n\n---\n\n${mission}` : bootstrap.text,
      // Chat shows these parts in place of the text, so a mission without parts of its own needs one.
      missionRouted: [{ fromClubhouse: true, text: bootstrap.routedSummary }, ...(missionRouted ?? (mission ? [{ text: mission }] : []))],
    };
  }

  private async settleMoveWake(): Promise<void> {
    if (!this.moveWake) return;
    const { move, deliveredIds } = this.moveWake;
    const { agentId, projectPath } = this.params;
    try {
      const { removePreservedQueueMessages } = await import('./provider-move-bootstrap');
      await removePreservedQueueMessages(agentId, deliveredIds);
      // Anything the session did not take keeps the handoff pending, so the next wake delivers it.
      if (await this.sendQueueRest()) return;
      await updateDurableConfig(projectPath, agentId, { providerMove: { ...move, bootstrapPending: false } });
    } catch (err) {
      // telemetry-exempt: the running agent already received the handoff; log failed bookkeeping.
      logFailure('core:agent', 'Could not record completion of the provider handoff', err, { agentId });
    }
  }

  /** Sends what did not fit in the summary, part by part. Returns how many messages are still unsent. */
  private async sendQueueRest(): Promise<number> {
    let rest = this.moveWake?.rest ?? [];
    if (!rest.length) return 0;
    const { agentId, beforeInput } = this.params;
    const { formatPreservedQueueChunk, removePreservedQueueMessages } = await import('./provider-move-bootstrap');
    const { deliverNow } = await import('./clubhouse-mcp/tools/helper-delivery');
    const { mayHaveLanded } = await import('./agent-runtime/terminal-input-guard');
    const drop = async (ids: string[]) => {
      const removal = removePreservedQueueMessages(agentId, ids);
      trackSessionCapture(agentId, removal.then(() => {}));
      try {
        await removal;
      } catch (err) {
        noteNextStartNotice(agentId, { level: 'warn', code: 'preserved_queue_not_cleared', message: 'Some saved messages were sent but could not be cleared, so they may be sent again.' });
        throw err;
      }
    };
    while (rest.length) {
      const chunk = formatPreservedQueueChunk(rest);
      if (!chunk.deliveredIds.length) break;
      const sent = new Set(chunk.deliveredIds);
      try {
        const status = await deliverNow(agentId, chunk.text,
          [{ fromClubhouse: true, text: `Delivering ${chunk.deliveredIds.length} additional preserved queued message(s).` }], undefined, beforeInput);
        if (status !== 'delivered') break;
      } catch (err) {
        // telemetry-exempt: logged below; the session is running and unsent messages stay saved.
        // A part that may have been accepted is dropped, never sent again.
        if (mayHaveLanded(err)) {
          await drop(chunk.deliveredIds);
          rest = rest.filter((m) => !sent.has(m.messageId));
        }
        logFailure('core:agent', 'Could not send the rest of the saved queue', err, { agentId });
        break;
      }
      await drop(chunk.deliveredIds);
      rest = rest.filter((m) => !sent.has(m.messageId));
    }
    return rest.length;
  }

  /** The first prompt may have been accepted, so the queued messages it carried are never sent again. */
  private async dropAttemptedQueue(cause: unknown): Promise<void> {
    if (!this.moveWake?.deliveredIds.length) return;
    const { agentId } = this.params;
    const { removePreservedQueueMessages } = await import('./provider-move-bootstrap');
    const removal = removePreservedQueueMessages(agentId, this.moveWake.deliveredIds);
    // Quit waits for this write, so a later wake cannot replay the messages.
    trackSessionCapture(agentId, removal.then(() => {}));
    try {
      await removal;
    } catch (error) {
      const message = cause instanceof Error ? cause.message : String(cause);
      throw Object.assign(new Error(`${message} The saved queue could not be updated; do not wake this agent again until the storage error is fixed.`),
        { code: 'chat_input_outcome_unknown', preservedQueueRemovalFailed: true, cause: error });
    }
  }

  private async readSavedConfig(): Promise<void> {
    // An agent still being created has no worktree yet, and a failed one never
    // will (#2226): refuse before anything touches its folder.
    // Read once here; the managed delivery step below uses the same read.
    if (this.params.kind === 'durable') {
      let creation: DurableAgentConfig['creation'];
      try {
        this.firstConfig = await getDurableConfig(this.params.projectPath, this.params.agentId, { forLaunch: true });
        if (this.firstConfig) validateStoredExecutionPolicy(this.firstConfig);
        creation = this.firstConfig?.creation;
      } catch (err) {
        throw unverifiedPolicyError(this.params.agentId, 'Could not verify the saved execution settings; refusing to start the agent', err);
      }
      if (creation) {
        throw tagError(new Error(creation.state === 'creating'
          ? 'This agent is still being created. Start it once it is ready.'
          : `This agent could not be created: ${creation.reason ?? 'unknown reason'} Delete it and create it again.`), 'cwd_invalid');
      }
    }
  }

  /** A managed agent that is changing provider, or a strict start of one, starts only from exactly what was saved and checked. */
  private async checkManagedStart(): Promise<void> {
    if (this.firstConfig?.providerTransition || (this.params.strictManagedDelivery && this.firstConfig?.managed)) assertManagedProviderPlatform();
    // Refuse strict resume before initialization, delivery, or any fallback can
    // discard the native pointer. A marked terminal additionally needs positive
    // evidence that its provider's native store still has that session.
    if (this.params.kind === 'durable' && this.params.resume && (this.params.strictResume || this.firstConfig?.providerTransition)) {
      const selected = await resolveOrchestrator(this.params.projectPath, this.params.orchestrator ?? this.firstConfig?.orchestrator);
      if (!this.params.sessionId || this.params.sessionId !== this.firstConfig?.lastSessionId
        || this.firstConfig?.quarantinedSessionIds?.includes(this.params.sessionId)
        || this.firstConfig?.sessionHistory?.find((session) => session.sessionId === this.params.sessionId)?.orchestrator !== selected.id) throw new AgentResumeError('resume_unverified');
      if (this.firstConfig.providerTransition) {
        if (await inSessionStore(selected, this.params.sessionId) !== true) throw new AgentResumeError('resume_unverified');
      }
    }
    if (this.firstConfig?.providerTransition || (this.params.strictManagedDelivery && this.firstConfig?.managed)) {
      if (this.params.systemPrompt || this.params.agentFile || this.params.agentSource || this.firstConfig?.agentFile || this.firstConfig?.agentSource) throw new MobileControlError('managed_delivery_unsupported');
      if ((this.params.model !== undefined && this.params.model !== this.firstConfig?.model)
        || (this.params.effort !== undefined && this.params.effort !== this.firstConfig?.effort)) throw new MobileControlError('managed_transition_stale');
      const selected = await resolveOrchestrator(this.params.projectPath, this.params.orchestrator ?? this.firstConfig?.orchestrator);
      if (this.firstConfig?.providerTransition) {
        const { peekCachedDurableConfig } = await import('./agent-config');
        this.assertReadOnlyManaged = await managedProviderStartGuard(this.params.projectPath, this.firstConfig, selected, this.params.cwd,
          () => peekCachedDurableConfig(this.params.projectPath, this.params.agentId));
        const beforeCreate = this.params.beforeCreate;
        this.params = { ...this.params, strictResume: this.params.resume === true || this.params.strictResume, beforeCreate: (runtime) => { this.assertReadOnlyManaged!(); beforeCreate?.(runtime); } };
        this.assertReadOnlyManaged();
      } else {
        const isolatedWorktree = !!this.firstConfig?.worktreePath
          && path.resolve(this.params.cwd) === path.resolve(this.firstConfig.worktreePath)
          && path.resolve(this.firstConfig.worktreePath) !== path.resolve(this.params.projectPath);
        const readOnlyExpected = !!this.firstConfig && usesReadOnlyManagedLane(this.firstConfig, selected);
        if (!isolatedWorktree || readOnlyExpected) throw new MobileControlError('managed_delivery_unsupported');
        this.strictManagedAtWake = true;
        this.strictManagedSelectedProvider = selected.id;
        this.params = { ...this.params, strictResume: this.params.resume === true || this.params.strictResume };
      }
    }
  }

  private async initializeSavedConfig(): Promise<void> {
    if (this.firstConfig) {
      // A verified lifecycle may initialize healthy records; strict/passive reads never do.
      try {
        await initializeDurableProject(this.params.projectPath);
        const initialized = await getDurableConfig(this.params.projectPath, this.params.agentId, { forLaunch: true });
        if (!initialized) throw new Error('The saved agent identity changed during initialization. Reload it before starting.');
        this.firstConfig = initialized;
      } catch (err) {
        throw unverifiedPolicyError(this.params.agentId, 'Could not initialize verified agent settings', err);
      }
    }
  }

  private async prepareDispatcher(): Promise<void> {
    if (this.params.kind === 'durable' && isDispatcherPath(this.params.projectPath)) {
      // Either of the Dispatcher's agents starts with its memory as it is now (#3036).
      // Loaded here: dispatcher-service imports agent-system, which imports this module.
      try {
        const { prepareDispatcherSessionStart } = await import('./dispatcher/dispatcher-service');
        // Its Behavior's model (#3045), or the model and provider chosen for it (#3191), win over what the caller last saw.
        const behaviorModel = await prepareDispatcherSessionStart(this.params.projectPath, this.params.agentId);
        this.params = withDispatcherStartModel(this.params, behaviorModel);
      } catch (err) {
        // telemetry-exempt: logged; it starts with the instructions file it already has
        logFailure('core:agent', 'Could not refresh the Dispatcher\'s instructions before its start', err, { agentId: this.params.agentId });
      }
    }
  }

  private async autoRouteDurable(): Promise<void> {
    // Opt-in durable-agent Auto routing (#4766): runs only on fresh durable wakes
    // when explicitly enabled, never for helpers, Dispatcher, resumes, guarded v2
    // transitions, or pending providerMove bootstraps. Never mutates saved config.
    this.durableAutoSwitched = this.params.autoFailoverSwitch === true;
    const isFreshDurableAutoWake = this.params.kind === 'durable'
      && !this.params.autoFailoverSwitch
      && !!this.firstConfig
      && !isDispatcherPath(this.params.projectPath)
      && !this.firstConfig.parentAgentId
      && !this.firstConfig.providerTransition
      && !this.params.strictManagedDelivery
      && !this.firstConfig.providerMove?.bootstrapPending
      && !this.params.strictResume
      && (!this.params.resume || !this.params.sessionId)
      && (this.params.orchestrator === undefined || this.params.orchestrator === this.firstConfig.orchestrator)
      && this.firstConfig.autoRouting?.enabled === true
      && this.firstConfig.autoRouting.paused !== true;
    if (isFreshDurableAutoWake && this.firstConfig) {
      const currentResolved = await resolveOrchestrator(this.params.projectPath, this.params.orchestrator ?? this.firstConfig.orchestrator)
        .then((p) => p.id)
        .catch((): OrchestratorId | null => (this.params.orchestrator ?? this.firstConfig.orchestrator ?? null));
      const autoDecision = await resolveDurableAgentWakeProvider({
        agentId: this.params.agentId,
        projectPath: this.params.projectPath,
        config: this.firstConfig,
        currentProvider: currentResolved,
        ...(this.params.model !== undefined && { runningModel: this.params.model }),
      });
      if (autoDecision.action === 'switch') {
        const cliChanged = autoDecision.provider !== currentResolved;
        this.params = withAutoWakeReroute(this.params, { ...autoDecision, cliChanged });
        if (!cliChanged) {
          this.params = { ...this.params, resume: false, sessionId: undefined };
        }
        this.durableAutoSwitched = true;
        this.freshAutoDecision = autoDecision;
        this.freshAutoFromProvider = currentResolved;
        if (currentResolved) {
          noteNextStartNotice(this.params.agentId, {
            level: 'info',
            code: 'auto_provider_switched',
            message: formatAutoSwitchNotice({
              fromProvider: currentResolved,
              toProvider: autoDecision.provider,
              reason: autoDecision.reason,
              safePoint: 'fresh_wake',
              bootstrapped: false,
              ...(autoDecision.pool && { toPool: autoDecision.pool }),
              ...(!cliChanged && autoDecision.model && autoDecision.model !== 'default' && { toModel: autoDecision.model }),
            }),
          });
        }
        appLog('core:agent', 'info', 'Durable agent Auto routing selected provider on fresh wake', {
          meta: {
            agentId: this.params.agentId,
            fromProvider: currentResolved,
            toProvider: autoDecision.provider,
            ...(autoDecision.pool && { toPool: autoDecision.pool }),
            level: autoDecision.level,
            reason: autoDecision.reason,
            policyVersion: autoDecision.policyVersion,
          },
        });
      }
    }
  }

  private async rerouteHelper(): Promise<void> {
    // Auto-routed helpers re-evaluate Smart routing on wake when woken directly
    // (e.g. UI wake, wake_agent, Action) rather than through start_helper or wake_helper.
    const isAutoHelperWake = this.params.kind === 'durable'
      && !this.params.helperRoutingResolved
      && !this.params.autoFailoverSwitch
      && !isAgentRunning(this.params.agentId)
      && !isHelperSpawning(this.params.agentId)
      && !!this.firstConfig
      && !!this.firstConfig.parentAgentId
      && this.firstConfig.routing?.mode === 'auto'
      && !isDisposedAgent(this.firstConfig)
      && !this.firstConfig.providerTransition
      && !this.params.strictManagedDelivery
      && !this.params.strictResume
      && (this.params.orchestrator === undefined || this.params.orchestrator === this.firstConfig.orchestrator);
    if (isAutoHelperWake && this.firstConfig) {
      try {
        const parent = await findParent(this.params.projectPath, this.firstConfig);
        if (!parent) {
          appLog('core:agent', 'warn', 'Auto helper wake re-routing skipped: orchestrator not found; falling back to saved choice', {
            meta: { agentId: this.params.agentId, orchestratorId: this.firstConfig.parentAgentId },
          });
        } else {
          const { rerouteAutoHelperOnWake } = await import('./clubhouse-mcp/tools/helper-tools');
          const reroute = await rerouteAutoHelperOnWake({
            helperPath: this.params.projectPath,
            helper: this.firstConfig,
            parentProjectPath: parent.projectPath,
            parent: parent.config,
          });
          if (reroute.rerouted && reroute.provider) {
            this.params = withAutoWakeReroute(this.params, { ...reroute, provider: reroute.provider });
            this.helperAutoSwitched = true;
            this.helperCliChanged = reroute.cliChanged === true;
            this.helperWakeDecisionId = reroute.decisionId;
            this.helperWakeProvider = reroute.provider;
            this.firstConfig = {
              ...this.firstConfig,
              orchestrator: reroute.provider,
              model: reroute.model,
              effort: reroute.effort,
              ...(reroute.routing && { routing: reroute.routing }),
              ...(reroute.cliChanged && { lastSessionId: undefined, contextWindow: undefined }),
            };
          }
        }
      } catch (err) {
        // telemetry-exempt: logged; never fail a wake solely because re-routing failed.
        logFailure('core:agent', 'Auto helper wake re-routing failed; falling back to saved choice', err, { agentId: this.params.agentId });
      }
    }
  }

  /** The CLI it runs on, checked for being there before anything is started. */
  private async chooseProvider(): Promise<void> {
    try {
      this.provider = await tel.step('clubhouse.provider.resolve', () =>
        withErrorType('orchestrator_unknown', () => resolveOrchestrator(this.params.projectPath, this.params.orchestrator)),
      );
      this.facts.orchestrator = this.provider.id;
      if (providerDescriptor(this.provider.id)?.experimental && orchestratorSettings.isAntigravityHeldOff()) {
        throw tagError(new Error('Antigravity CLI is off. Turn it on in Settings > Agents & CLIs to start this agent.'), 'preflight_failed');
      }
      if (this.assertReadOnlyManaged && this.provider.id !== this.firstConfig?.providerTransition?.provider) throw new MobileControlError('managed_transition_stale');
      if (this.strictManagedAtWake && this.provider.id !== this.strictManagedSelectedProvider) throw new MobileControlError('managed_transition_stale');
      if (!this.params.orchestrator) {
        // An agent with no CLI of its own runs on its project's "Agents run on" (#2975).
        appLog('core:agent', 'info', 'Agent has no CLI of its own, so it starts on the project default', {
          meta: { agentId: this.params.agentId, providerId: this.provider.id, projectDefault: (await readProjectOrchestrator(this.params.projectPath)) ?? null },
        });
      }

      // Copilot discovers repository hooks in every runtime, even with the Clubhouse hook server off.
      if (providerDescriptor(this.provider.id)?.terminalOnlyHooks) await readCopilotHooksConfig(this.params.cwd);

      // Read project-level command prefix for shell environment setup
      this.commandPrefix = await resolveCommandPrefix(this.params.projectPath);
      if ((this.assertReadOnlyManaged || this.strictManagedAtWake) && this.commandPrefix) throw new MobileControlError('managed_delivery_unsupported');

      // Pre-flight: verify the orchestrator CLI is available before spawning.
      // This catches missing binaries and auth issues early with clear errors,
      // rather than letting the PTY start and exit immediately.
      await tel.step('clubhouse.provider.check_availability', async () => {
        const availability = await this.provider.checkAvailability();
        if (!availability.available) {
          const msg = availability.error || `${this.provider.displayName} CLI is not available`;
          appLog('core:agent', 'error', `Pre-flight check failed for ${this.provider.id}`, {
            meta: { agentId: this.params.agentId, error: msg },
          });
          throw tagError(new Error(msg), 'preflight_failed');
        }
      });
    } catch (err) {
      await this.settleHelperWake('spawn_failed', err);
      throw err;
    }
  }

  private register(): void {
    const nextRegistration = { projectPath: this.params.projectPath, cwd: this.params.cwd, orchestrator: this.provider.id as OrchestratorId, runtime: 'pty' as const };
    this.spawnRegistration = registerGroupWake(this.params.groupWakeRegistration, nextRegistration, () => {
      agentRegistry.register(this.params.agentId, nextRegistration);
      return agentRegistry.get(this.params.agentId)!;
    }, record => { if (agentRegistry.get(this.params.agentId) === record) agentRegistry.untrack(this.params.agentId); });
  }

  /** What must be in its folder before the CLI starts: clean config files, and a managed agent's setup. */
  private async prepareFolder(): Promise<void> {
    if (this.strictManagedAtWake && await readLaunchWrapper(this.params.projectPath, { strict: true })) {
      throw new MobileControlError('managed_delivery_unsupported');
    }
    // Clean up stale JSON in TOML config files (e.g. Codex .codex/config.toml)
    // This handles files created before TOML-aware guards were added.
    if (this.provider.conventions.settingsFormat === 'toml' && !this.assertReadOnlyManaged) {
      const { conventions } = this.provider;
      const hooksPath = isHookCapable(this.provider) && this.provider.buildHookArgs ? configPipeline.getHooksConfigPath(this.provider, this.params.cwd) : null;
      if (this.params.kind === 'quick') {
        assertWorkspaceConfigPath(this.params.cwd, path.join(this.params.cwd, conventions.mcpConfigFile));
        assertWorkspaceConfigPath(this.params.cwd, path.join(this.params.cwd, conventions.configDir, conventions.localSettingsFile));
        if (hooksPath) assertWorkspaceConfigPath(this.params.cwd, hooksPath);
      }
      try {
        await cleanupStaleJsonInTomlConfigs(this.params.cwd, this.provider.conventions);
        await stripLegacyClubhouseBridgeToml(this.params.cwd, this.provider.conventions);
        // Every Codex start, whatever the runtime or hook setting: hook entries an
        // older Clubhouse wrote, and a .codex folder that leaves empty (#1728).
        if (hooksPath) await configPipeline.stripClubhouseHooksFromFile(hooksPath,
          ...(this.params.kind === 'quick' ? [{ workspace: this.params.cwd }] as const : [] as const));
      } catch (err) {
        // telemetry-exempt: logFailure records the cleanup failure with the agent id.
        logFailure('core:agent', 'TOML config cleanup failed, continuing spawn', err, { agentId: this.params.agentId });
      }
    }

    // Clubhouse-managed agents (#2896): write the agent's setup into its folder
    // before every start.
    if (this.params.kind === 'durable') {
      const config = this.firstConfig;
      if (config?.managed && !this.assertReadOnlyManaged) {
        try {
          const { deliverForSpawn } = await import('./managed-agents');
          await tel.step('clubhouse.agent.materialize', () =>
            withErrorType('materialize_failed', () => deliverForSpawn(this.params.projectPath, config, this.provider)),
          );
        } catch (err) {
          const errorMessage = err instanceof Error ? err.message : String(err);
          // A refusal (#3792) or strict v2 managed delivery stops the start: the old files would be wrong, not just stale.
          const refused = this.strictManagedAtWake || isManagedStartRefused(err);
          appLog('core:agent', 'warn', refused ? 'Managed setup delivery refused, not spawning' : 'Managed setup delivery failed, continuing spawn', {
            meta: { agentId: this.params.agentId, error: errorMessage },
          });
          broadcastToAllWindows(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, this.params.agentId, errorMessage);
          if (refused) throw err;
        }
      } else if (config?.managed && this.assertReadOnlyManaged) {
        // Read-only managed transition lane skips delivery writes, but still enforces read-only native-input admission (#6004).
        const { inspectNativeInputs } = await import('./managed-agents/native-preflight');
        const { ManagedStartRefused } = await import('./managed-agents/start-refused');
        const preflight = await inspectNativeInputs(config.worktreePath || this.params.cwd, this.provider.id);
        if (preflight.findings.length > 0) {
          const refusal = new ManagedStartRefused(
            'native_input_unisolated',
            preflight.refusalMessage ?? 'Managed launch refused because unreviewed native executable inputs are present in the worktree.',
          );
          appLog('core:agent', 'warn', 'Managed read-only lane native preflight refused, not spawning', {
            meta: { agentId: this.params.agentId, provider: this.provider.id, findings: preflight.findings.length },
          });
          broadcastToAllWindows(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, this.params.agentId, refusal.message);
          throw refusal;
        }
      }
    }
  }

  private async buildFromTemplate(): Promise<void> {
    // A quick agent built from a template (#2893, D25): its instructions lead
    // the system prompt. A template that can't be read fails the start, since
    // the person chose it.
    if (this.params.kind === 'quick' && this.params.managedTemplate) {
      const template = this.params.managedTemplate;
      const { quickLaunchFor } = await import('./managed-agents');
      this.quickManaged = await tel.step('clubhouse.agent.materialize', () =>
        withErrorType('materialize_failed', () => quickLaunchFor(this.params.projectPath, this.params.cwd, this.params.agentId, template, this.provider)),
      );
      const instructions = this.quickManaged.instructions;
      this.params = { ...this.params, systemPrompt: [instructions, this.params.systemPrompt].filter(Boolean).join('\n\n') };
    }
  }

  private async readLaunchSetup(): Promise<void> {
    this.quickTools = this.params.kind === 'quick' ? this.provider.getDefaultPermissions('quick') : undefined;
    this.allowedTools = this.params.allowedTools ?? this.quickTools;

    // Resolve launch wrapper config (if any)
    this.wrapperConfig = await readLaunchWrapper(this.params.projectPath);
    if ((this.assertReadOnlyManaged || this.strictManagedAtWake) && this.wrapperConfig) throw new MobileControlError('managed_delivery_unsupported');
    if (this.wrapperConfig) {
      const config = this.params.kind === 'durable' ? await getDurableConfig(this.params.projectPath, this.params.agentId, { forLaunch: true }) : null;
      this.resolvedMcpIds = config?.mcpIds || await readDefaultMcps(this.params.projectPath);
      this.resolvedMcpConfigs = config?.mcpConfigs || await readMcpConfigs(this.params.projectPath);
    }
  }

  /** The access it starts at: what was asked or saved, never above a helper's orchestrator. Everything after this uses these values. */
  private async resolveAccess(): Promise<void> {
    // The old free agent permission mode, frozen since #2761: it turns a legacy
    // on/off into a level, and is what a CLI that reads it with Free Agent Mode
    // off (Copilot) still gets, so those start exactly as before.
    const projectMode = freeAgentSettings.getPermissionMode(this.params.projectPath);

    // For durable agents, fall back to stored config for flags that callers may
    // not pass (e.g. session resume after app update only carries a subset of
    // fields).  This ensures access, model and the agent file are
    // honoured even when the resume path doesn't explicitly provide them.
    if (this.params.kind === 'durable') {
      try {
        this.durableConfig = await getDurableConfig(this.params.projectPath, this.params.agentId, { forLaunch: true });
        if (this.durableConfig) {
          validateStoredExecutionPolicy(this.durableConfig);
          if (this.params.resume || (this.params.sandbox === undefined && this.durableConfig.sandbox !== undefined)) this.params = { ...this.params, sandbox: this.durableConfig.sandbox };
          if (this.params.resume || (this.params.approvalPolicy === undefined && this.durableConfig.approvalPolicy !== undefined)) this.params = { ...this.params, approvalPolicy: this.durableConfig.approvalPolicy };
          if (!this.durableAutoSwitched && !this.helperAutoSwitched) {
            if (this.params.model === undefined && this.durableConfig.model) this.params = { ...this.params, model: this.durableConfig.model };
            if (isEffortValue(this.durableConfig.effort)) this.params = { ...this.params, effort: this.durableConfig.effort };
          }
          if (this.params.agentFile === undefined && this.durableConfig.agentFile) this.params = { ...this.params, agentFile: this.durableConfig.agentFile };
          if (this.params.agentSource === undefined && this.durableConfig.agentSource) this.params = { ...this.params, agentSource: this.durableConfig.agentSource };
        }
      } catch (err) {
        throw unverifiedPolicyError(this.params.agentId, 'Could not verify the saved execution settings; refusing to start the agent', err);
      }
    }
    assertExecutionPolicy(this.provider.id, 'chat', this.params);
    // A failed read cannot prove that the agent has no saved restriction.
    // An agent saved before #2761 that nobody has given a level yet starts exactly
    // as before: below Free Agent Mode with the old mode, which Copilot reads,
    // and at any level the CLI took before. Everything else starts at its level:
    // below Free Agent Mode with the mode at auto, and clamped to the levels the
    // CLI has (below, once the runtime is known).
    const resolved = this.start.capture({
      config: this.durableConfig ? { access: this.durableConfig.access, freeAgentMode: this.durableConfig.freeAgentMode } : undefined,
      mode: projectMode, quickTools: this.quickTools ?? [], provider: this.provider.id, accessFor: spawnAccess,
    });
    this.legacyRecord = resolved.legacyRecord;
    let { access, launch } = resolved;
    // A disposed helper keeps its row but has no worktree to run in (#2224).
    if (isDisposedAgent(this.durableConfig)) {
      throw tagError(new Error(`${this.durableConfig?.name ?? 'This agent'} was deleted and can't be started`), 'preflight_failed');
    }
    // A helper never starts above its orchestrator's ceiling, whoever wakes it.
    if (this.params.kind === 'durable' && this.durableConfig?.parentAgentId) {
      const capped = await capHelperLaunch(this.params.projectPath, this.params.agentId, { ...this.durableConfig, parentAgentId: this.durableConfig.parentAgentId }, this.provider.id, launch, access);
      if (capped.freeAgentMode !== launch.freeAgentMode || capped.permissionMode !== launch.permissionMode) {
        // Only ever lower: a level below the cap (Plan) stays.
        access = lowerFiveLevel(access, accessFromLegacy(capped.freeAgentMode, capped.permissionMode));
        launch = { freeAgentMode: capped.freeAgentMode, permissionMode: capped.permissionMode };
      }
      // Never above its orchestrator's five-level level, nor what start_helper asked (#3000).
      access = lowerFiveLevel(access, capped.ceilingAccess);
      const parentPolicy = (isAgentRunning(this.durableConfig.parentAgentId) ? agentRegistry.get(this.durableConfig.parentAgentId)?.launchCap : undefined)
        ?? capped.heldPolicy;
      try {
        this.params = { ...this.params, ...helperExecutionPolicy(this.params, parentPolicy, capped.ceilingAccess) };
        assertExecutionPolicy(this.provider.id, 'chat', this.params);
      } catch (error) {
        throw tagError(error instanceof Error ? error : new Error(String(error)), 'preflight_failed');
      }
      this.helperGrant = capped.grant && { ...capped.grant, access };
    }
    this.params = { ...this.params, access, freeAgentMode: launch.freeAgentMode, permissionMode: launch.permissionMode };
    this.permissionMode = launch.permissionMode;
    // Every spawn retries a bridge that failed at app start; only a helper waits for it.
    await prepareMcpBridge(this.durableConfig);
    // The final launch access, the ceiling for this agent's helpers (#2228).
    // Every runtime below starts with exactly these values.
    agentRegistry.setLaunchCap(this.params.agentId, { freeAgentMode: launch.freeAgentMode, permissionMode: this.permissionMode, access,
      ...(this.params.sandbox && { sandbox: this.params.sandbox }), ...(this.params.approvalPolicy && { approvalPolicy: this.params.approvalPolicy }),
    });
    // A quick agent's default tools follow its level (#3007): at Plan or Ask first nothing that
    // edits or runs commands is pre-allowed, so the level picked is the level it gets. Copilot
    // runs a terminal quick agent one-shot (-p), where it can't ask: its defaults stay, as
    // they're the only way it gets anything done.
    this.defaultQuickTools = this.params.kind === 'quick' && !this.params.allowedTools ? this.allowedTools : undefined;
    this.filterQuickTools(access);
  }

  /** What must be set before its first tool call can arrive. */
  private async openGates(): Promise<void> {
    // The orchestration tools are listed from this gate (#2228); set it before the MCP connects.
    if (this.params.kind === 'durable') await syncOrchestrationGate(this.params.projectPath, this.params.agentId);
    // Likewise the Dispatcher's tools (#2536), only for the Dispatcher.
    await syncDispatcherGate(this.params.projectPath, this.params.agentId);
    // Before the nonce, which the bridge needs, so no tool call can come first.
    // Its config was read above.
    if (this.params.kind !== 'durable') setMcpCallerQuick(this.params.agentId, this.params.projectPath);
    else setMcpCaller(this.params.agentId, this.params.projectPath, this.durableConfig);
    this.facts.model = this.params.model;
    agentRegistry.setModel?.(this.params.agentId, this.params.model ?? null);
    if (this.params.kind === 'durable' && this.durableConfig?.contextWindow && !this.durableAutoSwitched && !this.helperCliChanged) {
      const { value, notice } = await contextWindowForLaunch(this.params.projectPath, this.provider.id, this.params.agentId, this.params.model, this.durableConfig.contextWindow);
      this.params = { ...this.params, contextWindow: value, contextWindowNotice: notice };
    }
  }

  /** Whether the session it was asked to resume can be; if not, it starts fresh and says why. */
  private async checkResume(): Promise<void> {
    // The user woke it fresh although it has a session to resume.
    if (this.params.kind === 'durable' && !this.params.resume && this.durableConfig?.lastSessionId) {
      recordResumeOutcome(this.provider.id, this.params.agentId, 'fresh_user');
    }
    // A session that kept failing every turn (#3240) is never resumed, whichever wake path asked.
    if (this.params.kind === 'durable' && this.params.resume && this.params.sessionId && this.durableConfig?.quarantinedSessionIds?.includes(this.params.sessionId)) {
      if (this.params.strictResume) throw new AgentResumeError('resume_unverified');
      appLog('core:agent', 'warn', 'Not resuming a quarantined session; starting fresh', { meta: { agentId: this.params.agentId, sessionId: this.params.sessionId } });
      // Said in the new session's chat, or by the terminal's start below.
      noteNextStartNotice(this.params.agentId, { level: 'warn', code: 'resume_blocked', message: RESUME_BLOCKED_NOTICE });
      this.params = { ...this.params, resume: false, sessionId: undefined };
      this.freshReason = 'session_quarantined';
    }
    // A saved id the CLI's own store doesn't have (Codex agents saved made-up
    // ids before #2113, #2132), or another CLI's session (#2593; Claude Code has
    // no store check, so it would be asked and quit): start fresh instead of
    // resuming nothing.
    if (this.params.kind === 'durable' && this.params.resume && this.params.sessionId) {
      const madeBy = this.durableConfig?.sessionHistory?.find((s) => s.sessionId === this.params.sessionId)?.orchestrator;
      const differentCli = (!!madeBy && madeBy !== this.provider.id)
        || (!madeBy && !!this.durableConfig?.orchestrator && this.durableConfig.orchestrator !== this.provider.id);
      const exists = differentCli ? false : await inSessionStore(this.provider, this.params.sessionId);
      // A session a removed provider profile saved under its own config folder
      // (#2749): the CLI can't resume it from here, but it stays in history, and
      // resumes again if Clubhouse is started with that folder's variable set.
      const inRemovedProfile = exists !== true && !differentCli
        && await inRemovedProfileStore(this.provider, this.params.sessionId);
      if (this.params.strictResume && (exists === false || inRemovedProfile || madeBy !== this.provider.id)) throw new AgentResumeError('resume_unverified');
      if (inRemovedProfile) {
        appLog('core:agent', 'warn', 'Saved session is in a removed provider profile\'s store; starting fresh and keeping it in history', {
          meta: { agentId: this.params.agentId, sessionId: this.params.sessionId },
        });
        recordResumeOutcome(this.provider.id, this.params.agentId, 'fresh_not_found');
        this.params = { ...this.params, resume: false, sessionId: undefined };
        this.freshReason = 'session_in_removed_profile';
      } else if (exists === false) {
        appLog('core:agent', 'warn', 'Saved session is gone from the CLI store; starting fresh', {
          meta: { agentId: this.params.agentId, sessionId: this.params.sessionId },
        });
        await clearResume(this.params.projectPath, this.provider.id, this.params.agentId, this.params.sessionId, 'store_missing');
        recordResumeOutcome(this.provider.id, this.params.agentId, 'fresh_not_found');
        this.params = { ...this.params, resume: false, sessionId: undefined };
        this.freshReason = 'session_not_found';
      }
    }
  }

  /** What the last run left behind must not label this one. */
  private async forgetLastRun(): Promise<void> {
    this.spawnMode = headlessSettings.getSpawnMode(this.params.projectPath);
    this.chatContext = { orchestrator: this.facts.orchestrator, resume: !!this.params.resume };
    takeChatStartFailure(this.params.agentId);
    // A kill that never produced an exit (the agent wasn't running) mustn't label this run's.
    takeKillRequest(this.params.agentId);
    // The last sleep's reason describes the previous run, not this one: drop it
    // before the run can end and record its own (#2104).
    if (this.params.kind === 'durable' && this.durableConfig?.lastSleep && !this.params.strictResume) {
      try {
        await updateDurableConfig(this.params.projectPath, this.params.agentId, { lastSleep: null });
      } catch (err) {
        // telemetry-exempt: a stale reason on the card is cosmetic; the wake goes on.
        logFailure('core:agent', 'Failed to clear the last sleep reason', err, { agentId: this.params.agentId });
      }
    }
  }

  /** What every runtime below is started with. */
  private settleLaunchOptions(): void {
    // The Dispatcher acts through the Clubhouse MCP, never by driving the app's windows (#3185).
    const desktopControlOff = isDispatcherPath(this.params.projectPath) ? this.provider.desktopControlOffArgs?.() ?? [] : [];
    // Helpers report with message_parent and the Dispatcher delegates through Clubhouse: the CLI's own
    // sub-agents would reach no one in Clubhouse, or run outside its grants (#3781).
    this.nativeSubagentsOff = isDispatcherPath(this.params.projectPath) || !!(this.params.parentAgentId || this.durableConfig?.parentAgentId);
    this.launchExtraArgs = [...desktopControlOff, ...(this.nativeSubagentsOff ? this.provider.nativeSubagentsOffArgs?.() ?? [] : [])];
    // The Dispatcher's own internal tools skip the CLI's check; Clubhouse's grants still apply (#3578, #5929).
    // Each role checks its folder and its agent id both, as the gate checked above: no other agent in either folder gets them.
    this.preapprovedClubhouseTools = preapprovedClubhouseToolsFor(
      this.params.kind,
      isDispatcherChatPath(this.params.projectPath) && isTrackedDispatcherChat(this.params.agentId),
      isDispatcherCoordinatorPath(this.params.projectPath) && isDispatcherAgent(this.params.agentId),
    );
    if (this.preapprovedClubhouseTools && providerDescriptor(this.provider.id)?.supportsPreapprovedClubhouseTools) {
      this.allowedTools = [...(this.allowedTools ?? []), ...this.preapprovedClubhouseTools.map((tool) => `${claudeMcpToolPrefix('clubhouse')}${tool}`)];
    }
    // The Dispatcher sees every tool it holds, up to 120; Copilot's tool search hides ones already loaded (#3615).
    this.loadAllTools = loadsAllToolsUpFront(this.params.kind, isDispatcherPath(this.params.projectPath));
  }

  /** Starts it in chat if its CLI is set to that. True when the start is over, started or not; false when the terminal or a headless run takes it. */
  private async startInChat(): Promise<boolean> {
    // Again here and before each runtime start below: a spawn can pass the
    // entry check, then reach its runtime after shutdown began (#2053), or
    // after the Dispatcher was turned off while it prepared (#3110).
    assertLaunchesOpen();
    assertDispatcherCanStart(this.params);
    this.settleLaunchOptions();
    let chatStart = await this.startChat(this.params);

    // Chat couldn't resume because the session is gone: don't let anything
    // retry the same dead id (#2086). The chat runtime still works, so start a
    // fresh chat session before falling back to a fresh terminal. Without this,
    // waking a chat agent whose session expired (from the app or a phone)
    // silently lands it in the terminal.
    if (chatStart !== 'chat' && chatStart !== 'cancelled') {
      const chatFailure = takeChatStartFailure(this.params.agentId);
      if (this.params.strictResume && this.params.resume && runtimePreference(this.provider.id, this.durableConfig?.runtimeMode).mode === 'chat') throw new AgentResumeError('resume_failed');
      if (this.params.kind === 'durable' && this.params.resume && this.params.sessionId && isSessionNotFound(chatFailure)) {
        await clearResume(this.params.projectPath, this.provider.id, this.params.agentId, this.params.sessionId, 'chat_not_found');
        this.params = { ...this.params, resume: false, sessionId: undefined };
        this.freshReason = 'session_not_found';
        assertLaunchesOpen();
        assertDispatcherCanStart(this.params);
        chatStart = await this.startChat(this.params);
        recordResumeOutcome(this.provider.id, this.params.agentId, 'fresh_not_found', chatStart === 'chat' ? 'chat' : 'pty');
      }
    }
    // Killed, or replaced by a newer start for this agent: that one owns the
    // agent now, so this spawn opens nothing (in particular no terminal).
    if (chatStart === 'cancelled') {
      await this.settleHelperWake('cancelled');
      this.reportOutcome('not_started', { notStarted: 'cancelled' });
      return true;
    }
    if (chatStart === 'failed') {
      // No terminal (#3785): the agent shows why chat didn't start, its
      // composer keeps what was typed, and the person picks Retry or the terminal.
      await this.settleHelperWake('spawn_failed', new Error(this.chatFacts.failure ?? "Chat didn't start."));
      untrackAgent(this.params.agentId);
      broadcastAgentExit(this.params.agentId, 1);
      announceChatStartFailure(this.params.agentId, this.chatFacts, this.params);
      this.reportOutcome('not_started', { notStarted: 'start_failed', failure: this.chatFacts.failure ?? "Chat didn't start." });
      if (this.strictManagedAtWake) throw new MobileControlError('chat_start_failed');
      return true;
    }
    if (chatStart === 'chat') {
      await this.settleMoveWake();
      await this.rememberHelperGrant();
      await this.settleHelperWake('started');
      this.noteAutoSwitch();
      this.facts.runtime = 'chat';
      announceAwake(this.params.agentId);
      // A driver that opened a new session although a resume was asked for didn't resume.
      this.reportOutcome('chat', { resumed: !!this.params.resume && this.chatFacts.resumeHonored !== false });
      return true;
    }
    if (this.strictManagedAtWake && runtimePreference(this.provider.id, this.durableConfig?.runtimeMode).mode === 'chat') {
      throw new MobileControlError('managed_delivery_unsupported');
    }
    // Its runtime is chat, but chat didn't take it: say why with the terminal start (#4619).
    this.terminalFallback = this.params.kind === 'durable' && runtimePreference(this.provider.id, this.durableConfig?.runtimeMode).mode === 'chat'
      ? this.chatFacts.terminalReason ?? this.chatFacts.reason ?? 'chat did not start'
      : undefined;

    if (this.firstConfig?.providerMove?.bootstrapPending && this.firstConfig.providerMove.reason === QUOTA_FAILOVER_REASON) {
      throw new Error('The quota handoff requires a supported chat session. Its summary and queue are still pending.');
    }
    this.recoveryAttempt = getProviderRecovery(this.params.agentId)?.attemptId;
    return false;
  }

  /** A quick agent run without a window. True when it started that way. */
  private async startHeadless(): Promise<boolean> {
    // Try headless path for quick agents when enabled
    const unattended = this.params.kind === 'quick' && !!this.params.headless && !this.params.interactive;
    if ((this.spawnMode === 'headless' || unattended) && this.params.kind === 'quick' && !this.params.interactive && isHeadlessCapable(this.provider)) {
      const headlessResult = await this.provider.buildHeadlessCommand({
        cwd: this.params.cwd,
        model: this.params.model,
        mission: this.params.mission,
        systemPrompt: this.params.systemPrompt,
        allowedTools: this.allowedTools,
        agentId: this.params.agentId,
        noSessionPersistence: this.provider.getCapabilities().headlessSessionPersistence !== 'native-only',
        ...(this.provider.getCapabilities().headlessClubhouseTools === false && {
          requiresClubhouseTools: this.params.requiresClubhouseTools !== false || !!this.params.parentAgentId || !!this.durableConfig?.parentAgentId,
        }),
        freeAgentMode: this.params.freeAgentMode,
        // A headless run can't ask, so it runs on its own: below Full access at
        // Auto, where a check decides, never skipping every prompt (#2761).
        permissionMode: legacyLaunchFor(this.params.access ?? 'auto').permissionMode,
        access: this.params.access,
        ...(this.params.sandbox && { sandbox: this.params.sandbox }),
        ...(this.params.approvalPolicy && { approvalPolicy: this.params.approvalPolicy }),
        ...(this.nativeSubagentsOff && { noNativeSubagents: true }),
      });

      if (headlessResult) {
        agentRegistry.setRuntime(this.params.agentId, 'headless');
        this.facts.runtime = 'headless';
        let { binary: headlessBin, args: headlessArgs } = headlessResult;
        const isolateMcps = this.quickManaged?.isolateMcps === true;
        const runMcp = this.quickManaged && providerDescriptor(this.provider.id)?.mcpIsolation === 'strict_config'
          ? quickClaudeMcpConfig(this.params.agentId, this.quickManaged.servers) : undefined;
        const mcpConfigPath = runMcp?.file ?? path.join(this.params.cwd, this.provider.conventions.mcpConfigFile || '.mcp.json');
        const isolation = await buildMcpIsolation(this.provider.id, {
          isolateMcps, managedServerNames: Object.keys(this.quickManaged?.servers ?? {}),
          env: { ...(isolateMcps ? getShellEnvironment() : {}), ...headlessResult.env, ...this.wrapperConfig?.env }, cwd: this.params.cwd, mcpConfigPath,
        });
        // Providers with confirmed headless MCP get the bridge as a terminal
        // quick agent does: in the folder's MCP config (snapshot
        // first, restored on exit), which Claude reads, and in the launch flags
        // for CLIs that take MCP servers only that way (Codex, Copilot).
        const mcpPort = this.provider.getCapabilities().headlessClubhouseTools === false ? 0 : await waitMcpBridgeReady().catch(() => 0);
        if (providerDescriptor(this.provider.id)?.managedMcpMergeModel === 'shared_user_file') await refuseAntigravityMcpCollisions(this.params.projectPath, undefined, this.quickManaged);
        if (isolateMcps && mcpPort <= 0) throw new MobileControlError('managed_mcp_unavailable');
        // Not for a TOML CLI (Codex): the launch flags below are its only path (#1728).
        if (!runMcp && mcpPort > 0 && this.provider.conventions.settingsFormat !== 'toml' && !isCopilotWorkspaceMcpPath(mcpConfigPath)) {
          assertWorkspaceConfigPath(this.params.cwd, mcpConfigPath);
          await configPipeline.snapshotFile(this.params.agentId, mcpConfigPath, this.params.cwd);
          await tel.step('clubhouse.mcp.inject', () =>
            injectClubhouseMcp(this.params.cwd, this.params.agentId, mcpPort, this.provider.conventions)).catch((err) => {
            // Antigravity refused its config (#3793): launching would run an unintended MCP setup.
            if (err instanceof AntigravityMcpConfigError || err instanceof UnsafeWorkspaceConfigError) throw err;
            if (isolateMcps) throw new MobileControlError('managed_mcp_unavailable');
            logFailure('core:mcp', 'MCP bridge injection skipped', err, { agentId: this.params.agentId });
          });
        }
        // A quick agent's template servers (D25) and the bridge, as the terminal path
        // passes them. Only CLIs with launch flags have template servers here
        // (quickLaunchFor empties them otherwise), and their headless commands take
        // options after the prompt.
        const mcpConfigArgs = runMcp && !isolateMcps ? ['--mcp-config', mcpConfigPath] : [];
        headlessArgs = [...isolation.extraArgs, ...mcpConfigArgs, ...headlessArgs, ...mcpLaunchArgs(this.provider, this.params.agentId, mcpPort, this.quickManaged?.servers, isolateMcps)];
        const wrapped = wrapLaunch(this.wrapperConfig, this.provider, this.params.agentId, headlessBin, headlessArgs, this.resolvedMcpIds, this.resolvedMcpConfigs);
        ({ binary: headlessBin, args: headlessArgs } = wrapped);
        this.facts.wrapperApplied = wrapped.applied;
        // Its own nonce and identity, as a terminal quick agent gets: headless
        // Claude reads the worktree's MCP config (the parent's, for a quick
        // agent), and the bridge there takes both from this env (#2222).
        const nonce = randomUUID();
        agentRegistry.setNonce(this.params.agentId, nonce);
        if (isolation.limitationNote) {
          broadcastToAllWindows(IPC.CHAT.RUNTIME_NOTICE, this.params.agentId, {
            level: 'warn', code: 'mcp_isolation_unavailable', message: isolation.limitationNote,
          });
        }
        const spawnEnv = agentSpawnEnv({ ...headlessResult.env, ...wrapped.env, ...isolation.env }, this.params.agentId, nonce, mcpPort);
        noteSpawnKind(this.params.agentId, this.params.kind);
        const cleanupRunMcp = () => runMcp?.cleanup().catch((err) => {
          logFailure('core:mcp', 'Could not remove the quick run MCP file', err, { agentId: this.params.agentId });
        });
        try {
          assertLaunchesOpen();
          await runMcp?.write(mcpPort > 0);
          await tel.step('clubhouse.headless.spawn', () => outsideRemoteManagementCall(() => headlessManager.spawnHeadless(
            this.params.agentId,
            this.params.cwd,
            headlessBin,
            headlessArgs,
            spawnEnv,
            headlessResult.outputKind || 'stream-json',
            (exitAgentId) => outsideRemoteManagementCall(() => {
              configPipeline.restoreForAgent(exitAgentId);
              if (this.params.kind !== 'durable') bindingManager.unbindAgent(exitAgentId);
              untrackAgent(exitAgentId);
              takeKillRequest(exitAgentId);
            }),
            this.commandPrefix,
            headlessResult.createEventNormalizer,
            // The caller's fence, after the spawn's own awaits and just before the process starts (#3613).
            runMcp ? () => { assertLaunchesOpen(); this.params.beforeCreate?.(); } : this.params.beforeCreate,
            this.quickRun ? this.observeQuickRuntime : undefined,
            { provider: this.provider.id, ...(this.params.model && { model: this.params.model }), ...(this.params.effort && { effort: this.params.effort }),
              ...(headlessResult.processGroup && { processGroup: true }),
              ...(headlessResult.requireSuccessfulResult && { requireSuccessfulResult: true }),
              ...(runMcp && { onRunExit: () => { void cleanupRunMcp(); } }) },
          )));
        } catch (err) {
          await cleanupRunMcp();
          throw err;
        }
        this.facts.noPid = !headlessManager.hasPid(this.params.agentId);
        announceAwake(this.params.agentId);
        this.reportOutcome('headless');
        return true;
      }
    }

    if (unattended) {
      throw new Error(`${this.provider.displayName} can’t run without a window, so this quick agent can’t start unattended.`);
    }
    return false;
  }

  private async startInTerminal(): Promise<void> {
    // Fall back to PTY mode
    this.facts.runtime = 'pty';
    // A terminal agent starts at the nearest level its CLI has a start flag for (#2761).
    if (!this.legacyRecord && this.params.access) {
      const startable = startableAccess(this.params.access, this.provider.id, 'terminal');
      // A helper never starts above its ceiling (#3000): a CLI with no start mode at or under it
      // (Plan, on Codex or Copilot in a terminal) can't run it, rather than run it at Ask first.
      if (this.durableConfig?.parentAgentId && ACCESS_LEVELS.indexOf(startable) > ACCESS_LEVELS.indexOf(this.params.access)) {
        throw tagError(new Error(`${this.provider.displayName} can't start at ${accessLabel(this.params.access)} in a terminal, and this helper can't go higher. Start it in chat, or on a CLI with that level.`), 'preflight_failed');
      }
      if (startable !== this.params.access) {
        const lowered = legacyLaunchFor(startable, 'auto');
        appLog('core:agent', 'info', 'Started a terminal agent at the nearest level its CLI has', {
          meta: { agentId: this.params.agentId, provider: this.provider.id, saved: this.params.access, level: startable },
        });
        this.params = { ...this.params, access: startable, freeAgentMode: lowered.freeAgentMode, permissionMode: lowered.permissionMode };
        // The tools follow the level it really starts at.
        this.filterQuickTools(startable);
        agentRegistry.reportLaunchAccess(this.params.agentId, { ...lowered, access: startable });
      }
    }
    await spawnPtyAgent(this.nativeSubagentsOff ? { ...this.params, nativeSubagentsOff: this.nativeSubagentsOff } : this.params, this.provider, this.allowedTools, this.commandPrefix, this.wrapperConfig, this.resolvedMcpIds, this.resolvedMcpConfigs, this.facts, this.quickManaged,
      this.quickRun ? (identity) => this.observeQuickRuntime(() => !!identity && ptyManager.processIdentity(this.params.agentId) === identity) : undefined, this.recoveryAttempt);
    await this.settleMoveWake();
    this.noteAutoSwitch();
    await this.rememberHelperGrant();
    await this.settleHelperWake('started');
    announceAwake(this.params.agentId);
    this.reportOutcome('terminal', { ...(this.terminalFallback && { terminalFallback: this.terminalFallback }) });
  }

  private reportOutcome(runtime: SpawnOutcome['runtime'], extra: Partial<Pick<SpawnOutcome, 'resumed' | 'terminalFallback' | 'notStarted' | 'failure'>> = {}): void {
    this.start.notStarted = runtime === 'not_started';
    const launchAccess: LaunchAccess | undefined = runtime !== 'not_started' && this.params.freeAgentMode !== undefined
      ? { freeAgentMode: this.params.freeAgentMode, ...pickFields(this.params, ['permissionMode', 'access']) }
      : undefined;
    try {
      this.inParams.onOutcome?.({
        ...extra,
        runtime,
        resumed: runtime === 'not_started' ? false : extra.resumed ?? !!this.params.resume,
        ...(this.freshReason && { freshReason: this.freshReason }),
      });
    } catch { /* telemetry-exempt: a report callback never affects the started runtime. */ }
    if (launchAccess) {
      try {
        this.inParams.onLaunchAccess?.(launchAccess);
      } catch { /* telemetry-exempt: a launch-access callback never affects the started runtime. */ }
    }
  }

  /** Once the helper is up: what a running orchestrator started it with, for a wake while it isn't (#6894). */
  private async rememberHelperGrant(): Promise<void> {
    if (this.helperGrant) await saveHelperGrant(this.params.agentId, this.helperGrant);
  }

  private noteAutoSwitch(): void {
    if (this.durableAutoSwitched && !this.params.autoFailoverSwitch) noteDurableAgentAutoSwitch(this.params.agentId);
    if (this.freshAutoDecision) {
      durableAgentAutoSwitched({
        fromProvider: this.freshAutoFromProvider,
        toProvider: this.freshAutoDecision.provider,
        reason: this.freshAutoDecision.reason,
        safePoint: 'fresh_wake',
        level: this.freshAutoDecision.level,
        outcome: 'switched',
        policyVersion: this.freshAutoDecision.policyVersion,
      });
    }
  }

  private async settleHelperWake(result: 'started' | 'spawn_failed' | 'cancelled', error?: unknown): Promise<void> {
    if (!this.helperWakeDecisionId || this.helperWakeSettled) return;
    this.helperWakeSettled = true;
    try {
      const { settleAutoHelperWake } = await import('./clubhouse-mcp/tools/helper-tools');
      await settleAutoHelperWake({
        decisionId: this.helperWakeDecisionId,
        helperId: this.params.agentId,
        provider: this.helperWakeProvider,
        result,
        ...(error !== undefined && { error }),
      });
    } catch (err) {
      // telemetry-exempt: logged; settling a wake decision never replaces the spawn outcome.
      logFailure('core:agent', 'Could not settle Auto helper wake decision', err, { agentId: this.params.agentId });
    }
  }

  private readonly observeQuickRuntime = (isCurrent: () => boolean): void => {
    if (this.quickRun) noteQuickAgentRuntime(this.quickRun, this.spawnRegistration, () => agentRegistry.get(this.params.agentId) === this.spawnRegistration && isCurrent());
  };

  private filterQuickTools(level: AccessLevel): void {
    if (this.defaultQuickTools && !providerDescriptor(this.provider.id)?.omitsQuickDefaultAllowedTools) this.allowedTools = quickToolsForAccess(this.defaultQuickTools, level);
  }

  private async startChat(p: SpawnAgentParams): Promise<ChatStartResult> {
    try {
      const result = await withErrorType('chat_start_failed', () => tryStartChatAgent({
        ...pickFields(p, ['agentId', 'projectPath', 'cwd', 'kind', 'model', 'contextWindow', 'contextWindowNotice', 'effort',
          'mission', 'missionRouted', 'systemPrompt', 'freeAgentMode', 'access', 'sandbox', 'approvalPolicy',
          'resume', 'strictResume', 'sessionId', 'interactive', 'beforeCreate', 'prepareRestartCandidate']),
        permissionMode: this.permissionMode,
        ...(this.quickManaged && { quickManaged: this.quickManaged }),
        ...(this.strictManagedAtWake && { strictManagedMcp: true }),
        ...(p.unattended === true && { unattended: true }),
        ...(this.launchExtraArgs.length > 0 && { extraArgs: this.launchExtraArgs }),
        ...(this.preapprovedClubhouseTools && { preapprovedClubhouseTools: this.preapprovedClubhouseTools }),
        ...(this.loadAllTools && { loadAllTools: this.loadAllTools }),
        observeCandidate: runtime => { this.chatStartRuntime = runtime; },
        ...(p.beforeInput && { beforeInput: p.beforeInput }),
        ...(this.quickRun && { observeStarted: (runtime: NonNullable<ReturnType<typeof getAgentRuntime>>) => this.observeQuickRuntime(() => getAgentRuntime(p.agentId) === runtime) }),
      }, this.provider, this.commandPrefix, this.durableConfig, () => { this.chatStartMs = Date.now(); }, this.chatFacts));
      recordChatStart(this.chatStartMs, result, this.chatFacts, result === 'failed' ? { ...this.chatContext, noTerminalFallback: true } : this.chatContext);
      return result;
    } catch (err) {
      recordChatStart(this.chatStartMs, 'failed', this.chatFacts, this.chatContext);
      throw err;
    }
  }
}
