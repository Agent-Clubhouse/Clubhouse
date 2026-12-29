import { AsyncLocalStorage } from 'node:async_hooks';
import { FAILOVER_HEADROOM_PERCENT, QUOTA_FAILOVER_REASON, type FailoverProviderStep } from '../../../shared/actions';
import type { DispatcherRole } from '../../../shared/dispatcher-behavior';
import { errorText } from '../../../shared/error-text';
import { hasExecutionPolicy, executionPolicyReason } from '../../../shared/execution-policy';
import { antigravityGroupForModel } from '../../../shared/helper-routing';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import { quotaBars } from '../../../shared/quota-pace';
import type { AgentRuntime, PreservedQueuedMessage, QueueStopFreezeHandle, RuntimePendingSnapshot } from '../../../shared/chat';
import type { DurableAgentConfig, OrchestratorId, ProviderMoveProvenance } from '../../../shared/types';
import { getDurableConfig, updateDurableConfig } from '../agent-config';
import { DEFAULT_ORCHESTRATOR, agentRegistry, readProjectOrchestrator } from '../agent-registry';
import { getAgentRuntime } from '../agent-runtime';
import { resolveChatDriver } from '../agent-runtime/chat-drivers';
import { resolveLaunchRuntimePreference } from '../agent-runtime/launch-runtime-preference';
import { noteNextStartNotice } from '../agent-runtime/stale-session';
import {
  checkAvailability, isAgentRunning, isAgentStarting, isAgentStopping, killAgent, spawnAgent, waitForAgentStopped, type SpawnAgentParams, type SpawnOutcome,
} from '../agent-system';
import { agentTransitionBusy, withAgentTransition } from '../agent-transition';
import { setAgentChain } from '../app-event-bus';
import { knownAgent } from '../app-event-sources';
import { getDispatcherModels } from '../dispatcher/dispatcher-models';
import {
  dispatcherDisplayName, getDispatcherChatPath, getDispatcherPath, getDispatcherRoleAgent,
  isDispatcherEnabled, isDispatcherIdentityAgentId, withDispatcherQuotaProviderMove,
} from '../dispatcher/dispatcher-service';
import { agentAccess } from '../free-agent-settings';
import { logFailure } from '../log-failure';
import { appLog } from '../log-service';
import * as notifications from '../notification-service';
import { listPendingForAgent } from '../annex-permission-queue';
import { buildProviderMoveBootstrap, clearPreservedQueue, formatPreservedQueueChunk, MAX_PRESERVED_FILE_BYTES, readPreservedQueue, savePreservedQueue } from '../provider-move-bootstrap';
import { retireQueueInput, retryQueueRemoval } from '../provider-move-wake';
import { isProviderCoolingDownNow, peekProviderQuota } from '../provider-quota';
import { appendSettingsAudit, withSettingsSurface } from '../settings-audit';
import type { StepContext } from './engine-ports';
import { actionAuditActor } from './helper-auto-step';
import {
  failoverLedgerKey, PENDING_FAILOVER_INTERACTION, runFailover, type FailoverDeps, type FailoverTarget,
} from './quota-failover';

interface Target extends FailoverTarget {
  config: DurableAgentConfig;
  path: string;
  role?: DispatcherRole;
  runtime?: AgentRuntime;
  savedProvider: OrchestratorId;
}

function normalizeActiveModel(model: string | null | undefined): string | undefined {
  if (typeof model !== 'string') return undefined;
  const trimmed = model.trim();
  return trimmed && trimmed.toLowerCase() !== 'default' ? trimmed : undefined;
}

function controlEventModel(runtime: AgentRuntime | undefined): string | null | undefined {
  let model: string | null | undefined;
  for (const event of runtime?.getSessionControlEvents?.() ?? []) {
    if ((event.type === 'session_started' || event.type === 'session_info') && event.data.model !== undefined) {
      model = event.data.model;
    } else if (event.type === 'model_changed') {
      model = event.data.modelId;
    }
  }
  return model;
}

/**
 * Resolve the model a running chat agent is actually executing under.
 * Live signals (`pending.activeModel`, session control events, `registration.model`)
 * always win over saved config; an explicit `null` or `'default'` suppresses fallback.
 * Saved `config.model` is only used when no live signal was reported and the running
 * provider still matches the saved provider.
 */
function activeRunningModel(
  provider: OrchestratorId,
  savedProvider: OrchestratorId,
  savedModel: string | undefined,
  pending: RuntimePendingSnapshot | undefined,
  runtime: AgentRuntime | undefined,
  registration: { model?: string | null } | undefined,
): string | undefined {
  if (pending?.activeModel !== undefined) return normalizeActiveModel(pending.activeModel);
  const fromControls = controlEventModel(runtime);
  if (fromControls !== undefined) return normalizeActiveModel(fromControls);
  if (registration?.model !== undefined) return normalizeActiveModel(registration.model);
  return provider === savedProvider ? normalizeActiveModel(savedModel) : undefined;
}

/**
 * The name Claude's per-model quota windows use (`opus`) for a model a chat may
 * report as a full ID (`claude-opus-5-5[1m]`). Other providers' ids are kept.
 */
function quotaModel(provider: OrchestratorId, model: string): string {
  if (!providerDescriptor(provider)?.acceptsModelFamilyAliases) return model;
  return /^(?:claude-(?:\d+-)*)?(opus|sonnet|fable)(?=$|-|\[)/i.exec(model)?.[1] ?? model;
}

/** Whether the provider reports the limit this agent runs under as reached, so its turn can't go on. */
function providerCapped(provider: OrchestratorId, model: string | undefined): boolean {
  const quota = peekProviderQuota(provider, { now: Date.now(), ...(model && { model: quotaModel(provider, model) }) });
  if (quota.state !== 'exhausted') return false;
  // False means only some model groups are out, which stops this agent only when its own group is one of them.
  if (quota.unscopedLimitReached !== false) return true;
  const group = antigravityGroupForModel(model, quota.buckets);
  return !!group && !!quota.buckets?.some((bucket) => bucket.group === group && bucket.limitReached);
}

function pendingRefusal(id: string, provider: OrchestratorId, model: string | undefined, pending: RuntimePendingSnapshot | undefined): string | undefined {
  if (pending?.pendingPermissionIds.length || pending?.pendingQuestionIds.length || listPendingForAgent(id).length) return PENDING_FAILOVER_INTERACTION;
  if (!pending) return 'The running chat did not report its pending interactions.';
  if ((pending.inFlightToolCount ?? 0) > 0) return 'A tool call is still running. Try again once it finishes.';
  if (pending.hasActiveTurn && !providerCapped(provider, model)) return `It is in the middle of a turn and ${provider} has not reached its limit. Try again once it is idle.`;
  return undefined;
}

async function readTarget(id: string, path: string, role?: DispatcherRole, savedProvider?: string): Promise<Target | null> {
  const config = await getDurableConfig(path, id, { forLaunch: true });
  if (!config) return null;
  const saved = config.orchestrator ?? (savedProvider as OrchestratorId | undefined) ?? await readProjectOrchestrator(path) ?? DEFAULT_ORCHESTRATOR;
  const runtime = getAgentRuntime(id);
  const registration = agentRegistry.get(id);
  const running = isAgentRunning(id);
  const provider = registration?.orchestrator ?? saved;
  const preferred = resolveLaunchRuntimePreference(saved, config.runtimeMode);
  const pending = running && runtime?.kind === 'chat' ? runtime.getPendingSnapshot?.() : undefined;
  const activeModel = running && runtime?.kind === 'chat'
    ? activeRunningModel(provider, saved, config.model, pending, runtime, registration)
    : undefined;
  const refusal = config.providerTransition ? 'This agent has a verified provider transition. Use its provider controls to change it.'
    : config.parentAgentId ? 'Helper providers follow their own routing settings.'
      : config.providerMove?.bootstrapPending ? 'A previous provider handoff is waiting for the next wake.'
        : agentTransitionBusy(id) || isAgentStarting(id) || isAgentStopping(id) ? 'The agent is changing state. Try again once it settles.'
          : running ? (runtime?.kind !== 'chat' ? 'The running agent does not have a chat session.' : pendingRefusal(id, provider, activeModel, pending))
            : preferred.mode !== 'chat' ? 'The saved agent is configured for a terminal session.' : undefined;
  return { id, label: role ? `${dispatcherDisplayName(role)} (${role})` : config.name, path, role, config, provider, savedProvider: saved, runtime, running, access: agentAccess(config, path), refusal };
}

async function readTargets(step: FailoverProviderStep) {
  if (step.target.kind === 'agent') {
    const { agentId } = step.target;
    const agent = knownAgent(agentId);
    if (!agent || agent.quick || agent.controllerHelper || agent.scribe || isDispatcherIdentityAgentId(agentId)) {
      return { code: 'target_missing', detail: 'Choose a local durable chat agent or a Dispatcher role.' };
    }
    const target = await readTarget(agentId, agent.projectPath);
    return target ? [target] : { code: 'target_missing', detail: 'The durable agent is unavailable.' };
  }
  if (!isDispatcherEnabled()) return { code: 'dispatcher_off', detail: 'Turn on the Dispatcher in Settings > Dispatcher first.' };
  const role = step.target.role ?? 'both';
  if (role !== 'both' && !getDispatcherModels().byHand) {
    return { code: 'shared_dispatcher_provider', detail: 'The Dispatcher shares its provider across roles. Use both roles or enable Choose models yourself in Settings > Dispatcher first.' };
  }
  const roles: DispatcherRole[] = role === 'both' ? ['work', 'chat'] : [role];
  const targets: Target[] = [];
  for (const selected of roles) {
    const agent = getDispatcherRoleAgent(selected);
    const target = agent && await readTarget(agent.agentId, selected === 'chat' ? getDispatcherChatPath() : getDispatcherPath(), selected, agent.savedProvider ?? undefined);
    if (!target) return { code: 'target_missing', detail: `${dispatcherDisplayName(selected)} is unavailable.` };
    targets.push(target);
  }
  return targets;
}

function sameTarget(before: Target, after: DurableAgentConfig | null): boolean {
  return !!after && before.config.orchestrator === after.orchestrator
    && before.config.model === after.model
    && before.config.runtimeMode === after.runtimeMode && before.config.worktreePath === after.worktreePath
    && before.config.access === after.access && before.config.freeAgentMode === after.freeAgentMode
    && before.config.sandbox === after.sandbox && before.config.approvalPolicy === after.approvalPolicy
    && !after.providerTransition && !after.providerMove?.bootstrapPending;
}

function liveRefusal(target: Target, freeze?: QueueStopFreezeHandle): string | undefined {
  const runtime = getAgentRuntime(target.id);
  const registration = agentRegistry.get(target.id);
  if (isAgentRunning(target.id) !== target.running || (target.running && runtime !== target.runtime)
    || (target.running && registration?.orchestrator && registration.orchestrator !== target.provider)
    || isAgentStarting(target.id) || isAgentStopping(target.id)) {
    return 'The agent’s runtime changed before failover.';
  }
  if (!target.running) return undefined;
  const pending = freeze?.snapshot() ?? runtime?.getPendingSnapshot?.();
  const activeModel = activeRunningModel(target.provider, target.savedProvider, target.config.model, pending, runtime, registration);
  return pendingRefusal(target.id, target.provider, activeModel, pending);
}

async function candidateRefusal(provider: OrchestratorId, targets: Target[], headroom: number, now: number): Promise<string | null> {
  if (targets.some((target) => provider === target.savedProvider)) return 'already configured for a target';
  for (const target of targets) {
    const runtime = resolveLaunchRuntimePreference(provider, target.config.runtimeMode);
    if (runtime.mode !== 'chat' || !resolveChatDriver(provider, runtime.driver)) return 'no enabled chat driver';
    if (hasExecutionPolicy(target.config) && executionPolicyReason(provider, 'chat', target.config)) return 'cannot preserve the target’s sandbox and approval policy';
  }
  if (!(await checkAvailability(undefined, provider)).available) return 'unavailable on this computer';
  return quotaRefusal(provider, headroom, now);
}

function quotaRefusal(provider: OrchestratorId, headroom: number, now: number): string | null {
  const quota = peekProviderQuota(provider, { now });
  if (isProviderCoolingDownNow(provider, now, { anyPool: true })) return 'in provider cooldown';
  const windows = [...quotaBars(quota), ...(quota.buckets?.length ? [quota.weekly, quota.fiveHour].filter((window) => window != null) : [])];
  if (quota.state === 'exhausted' || windows.some((window) => window.limitReached)) return 'quota limit reached';
  if (windows.some((window) => window.usedPercent !== null && window.usedPercent > 100 - headroom)) return `less than ${headroom}% quota headroom`;
  return null;
}

/** An unread, stale or partly read limit doesn't rule a provider out, but nothing confirmed its headroom. */
function headroomNote(provider: OrchestratorId, now: number): string | undefined {
  const quota = peekProviderQuota(provider, { now });
  return quota.state === 'unknown' || quota.incompleteWindows?.length || quota.unreadableWindows?.length ? 'headroom unverified (quota unknown)' : undefined;
}

type Reserved = <T>(run: () => Promise<T>) => Promise<T>;

/** Hold each agent's lifecycle lease while calling its operations in the proper lease context. */
function reserveTargets<T>(targets: Target[], run: (leases: Map<string, Reserved>) => Promise<T>, leases = new Map<string, Reserved>()): Promise<T> {
  const target = targets[leases.size];
  if (!target) return run(leases);
  return withAgentTransition(target.id, () => {
    leases.set(target.id, AsyncLocalStorage.bind(<R>(operation: () => Promise<R>) => operation()));
    return reserveTargets(targets, run, leases);
  });
}

interface PreparedTarget {
  target: Target;
  move: ProviderMoveProvenance;
  freeze?: QueueStopFreezeHandle;
  priorQueue: PreservedQueuedMessage[];
  queueSaved: boolean;
  /** The stop got past its last safety check, so the agent may be down even if the stop then failed. */
  stopStarted: boolean;
  stopped: boolean;
}

/** An error as a sentence of the step's result. */
const sentence = (error: unknown): string => errorText(error).replace(/[^.!?]$/, '$&.');

/** Bookkeeping after an agent is running again. A failure is logged and never fails or stops the failover. */
async function afterStart(target: Target, what: string, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (error) {
    // telemetry-exempt: the running agent already has its handoff
    logFailure('core:actions', `Could not ${what} after quota failover`, error, { agentId: target.id });
  }
}

/** Say it in the agent's next session and as a desktop notification. Never throws. */
function tell(target: Target, title: string, code: string, message: string): void {
  try {
    noteNextStartNotice(target.id, { code, level: 'warn', message });
    const settings = notifications.getSettings();
    if (settings.enabled) notifications.sendNotification(title, message, !settings.playSound);
  } catch (error) {
    // telemetry-exempt: the step result carries the same message
    logFailure('core:actions', 'Could not show a quota failover notice', error, { agentId: target.id });
  }
}

async function migrate(
  targets: Target[], provider: OrchestratorId, step: FailoverProviderStep, ctx: StepContext, committed: Map<string, OrchestratorId>,
): Promise<string> {
  if (!ctx.failoverLedger) throw new Error('The failover history is unavailable.');
  const ledger = ctx.failoverLedger;
  const now = Date.now();
  return reserveTargets(targets, async (leases) => {
    const prepared: PreparedTarget[] = [];
    const authorize = () => {
      if ((step.target.kind === 'dispatcher' && !isDispatcherEnabled()) || (ctx.stillAllowed && !ctx.stillAllowed())) {
        throw new Error('Provider failover permission or target availability changed.');
      }
    };
    const assertSafe = (item: PreparedTarget) => {
      authorize();
      const refusal = liveRefusal(item.target, item.freeze);
      if (refusal) throw new Error(refusal);
    };
    const assertCandidateQuota = () => {
      const refusal = quotaRefusal(provider, step.minTargetHeadroomPercent ?? FAILOVER_HEADROOM_PERCENT, Date.now());
      if (refusal) throw new Error(`Fallback provider ${provider} is no longer eligible: ${refusal}.`);
    };
    const moveRecords = async () => {
      assertCandidateQuota();
      for (const item of prepared) assertSafe(item);
      for (const item of prepared) {
        const { target } = item;
        if (!target.running) continue;
        await killAgent(target.id, target.path, target.provider, 'agent_tool', {
          waitForExit: true, throwOnFailure: true, by: 'Quota failover Action',
          beforeStop: () => { item.stopStarted = false; assertSafe(item); item.stopStarted = true; },
        });
        item.stopped = await waitForAgentStopped(target.id);
        if (!item.stopped) throw new Error(`${target.label} did not stop cleanly. Its provider was not changed.`);
      }
      // Record cooldown durably before changing providers. A partial move or
      // crash can't immediately bounce either role back to a capped provider.
      for (const { target } of prepared) await ledger.record(failoverLedgerKey(target.id), target.provider, now);
      for (const { target, move } of prepared) {
        await leases.get(target.id)!(() => updateDurableConfig(target.path, target.id, {
          orchestrator: provider, model: 'default', effort: null, contextWindow: null, providerMove: move,
        }, () => {
          authorize();
          if (isAgentRunning(target.id)) throw new Error(`${target.label} began running before its provider could be saved.`);
        }));
        committed.set(target.id, provider);
        tell(target, 'Lossy summary handoff', QUOTA_FAILOVER_REASON, moveNotice(target, provider));
      }
    };

    /** Start an agent this step stopped, in chat, or throw. */
    const start = async (target: Target, ids: readonly string[], params: Partial<SpawnAgentParams>) => {
      let outcome: SpawnOutcome | undefined;
      setAgentChain(target.id, ctx.chain);
      try {
        await spawnAgent({
          agentId: target.id, projectPath: target.path, cwd: target.config.worktreePath || target.path,
          kind: 'durable', unattended: true, ...params, onOutcome: (result) => { outcome = result; },
        });
      } catch (error) {
        if ((error as { code?: unknown })?.code === 'chat_input_outcome_unknown') {
          await retireQueueInput(target.id, ids, 'unknown');
        }
        throw error;
      }
      if (outcome?.runtime !== 'chat') throw new Error(outcome?.failure ?? 'Chat did not start.');
      if (ids.length) await afterStart(target, 'clear the delivered queue', () => retireQueueInput(target.id, ids, 'confirmed'));
    };
    const restartMoved = async ({ target, move }: PreparedTarget) => {
      authorize();
      const bootstrap = await buildProviderMoveBootstrap(target.id, move, await readPreservedQueue(target.id, { strict: true }), { maxQueueChars: MAX_PRESERVED_FILE_BYTES });
      await leases.get(target.id)!(async () => {
        await start(target, bootstrap.deliveredQueuedIds, {
          orchestrator: provider, resume: false, providerMoveBootstrapHandled: true,
          mission: bootstrap.text, missionRouted: [{ text: bootstrap.routedSummary, fromClubhouse: true }],
          beforeCreate: () => { authorize(); assertCandidateQuota(); }, beforeInput: authorize,
        });
        await afterStart(target, 'record the delivered handoff', () => updateDurableConfig(target.path, target.id, { providerMove: { ...move, bootstrapPending: false } }));
      });
    };
    /** Put an agent back as it was: its original provider and session, with the queued work its stop took. */
    const restoreOriginal = async ({ target }: PreparedTarget) => {
      if (!await waitForAgentStopped(target.id)) throw new Error('It did not finish stopping.');
      // Read after the stop, which saves the session to resume.
      const sessionId = (await getDurableConfig(target.path, target.id, { forLaunch: true }))?.lastSessionId;
      // The saved file is bounded, so a budget above that bound delivers all of it at once.
      const queue = formatPreservedQueueChunk(await readPreservedQueue(target.id, { strict: true }), 2 * MAX_PRESERVED_FILE_BYTES);
      await leases.get(target.id)!(async () => {
        await start(target, queue.deliveredIds, {
          orchestrator: target.provider, resume: !!sessionId, sessionId,
          // Running on another provider than its saved one, as Auto does: the saved model isn't that provider's.
          ...(target.provider !== target.savedProvider && { autoFailoverSwitch: true }),
          ...(queue.text && {
            providerMoveBootstrapHandled: true,
            mission: queue.text,
            missionRouted: [{ text: `Delivering ${queue.deliveredIds.length} queued message(s) kept while a provider failover was undone.`, fromClubhouse: true }],
          }),
        });
      });
    };

    let failure: unknown;
    try {
      for (const target of targets) {
        if (!sameTarget(target, await getDurableConfig(target.path, target.id, { forLaunch: true }))) throw new Error(`${target.label} settings changed before failover.`);
        const freeze = target.running ? target.runtime?.freezeQueueForStop?.() : undefined;
        if (target.running && !freeze) throw new Error(`${target.label} cannot safely preserve its chat queue.`);
        const transcriptSessionId = target.runtime?.getSessionId?.() ?? target.config.lastSessionId;
        const previousModel = target.running
          ? activeRunningModel(target.provider, target.savedProvider, target.config.model, freeze?.snapshot(), target.runtime, agentRegistry.get(target.id))
          : normalizeActiveModel(target.config.model);
        const move: ProviderMoveProvenance = {
          previousProvider: target.provider, targetProvider: provider, reason: QUOTA_FAILOVER_REASON, movedAt: new Date(now).toISOString(),
          ...(previousModel && { previousModel }),
          ...(target.config.effort && { previousEffort: target.config.effort }),
          ...(transcriptSessionId && { transcriptSessionId }), bootstrapPending: true,
        };
        const item: PreparedTarget = { target, move, freeze, priorQueue: [], queueSaved: false, stopStarted: false, stopped: false };
        prepared.push(item);
        assertSafe(item);
        await retryQueueRemoval(target.id);
        const queued = freeze?.snapshot().queuedMessages ?? [];
        if (queued.length) {
          item.priorQueue = await readPreservedQueue(target.id, { strict: true });
          const messages = [...new Map([...item.priorQueue, ...queued].map((message) => [message.messageId, message])).values()];
          const count = await savePreservedQueue(target.id, messages);
          item.queueSaved = count > 0;
          if (count !== messages.length) throw new Error(`${target.label} has more queued work than can be preserved safely.`);
        }
      }
      if (step.target.kind === 'dispatcher') {
        await withDispatcherQuotaProviderMove(step.target.role ?? 'both', provider, targets.map((target) => target.id), moveRecords);
      } else await moveRecords();
    } catch (error) {
      // telemetry-exempt: thrown below once every stopped agent has been restarted
      failure = error;
    } finally {
      for (const item of prepared) {
        // Once a stop began, the saved copy may be the only one left.
        if (item.queueSaved && !item.stopStarted && item.target.runtime?.isRunning()) {
          try {
            if (item.priorQueue.length) await savePreservedQueue(item.target.id, item.priorQueue);
            else await clearPreservedQueue(item.target.id);
          } catch {
            // telemetry-exempt: the retained copy is recoverable if the queue file could not be restored
            appLog('core:actions', 'warn', 'Could not restore prior preserved queue after refused failover', { meta: { agentId: item.target.id } });
          }
        }
        item.freeze?.release(item.stopped);
      }
    }

    // Outside the Dispatcher's own queue, which each of its starts waits for. One role never holds up the other.
    const report = failure === undefined ? [] : [sentence(failure)];
    let failed = failure !== undefined;
    for (const item of prepared) {
      const { target } = item;
      const moved = committed.has(target.id);
      if (moved) report.push(moveNotice(target, provider));
      if (!item.stopStarted) continue;
      try {
        if (moved) await restartMoved(item);
        else {
          await restoreOriginal(item);
          report.push(`${target.label} was restarted on ${target.provider}.`);
        }
      } catch (error) {
        // telemetry-exempt: logged here and thrown below with every other role's result
        failed = true;
        const problem = (error as { code?: unknown })?.code === 'chat_input_outcome_unknown'
          ? `${target.label} delivery unknown. Check the agent before resending queued messages. ${sentence(error)}`
          : moved
          ? `${target.label} was moved but could not restart: ${sentence(error)} Its lossy handoff remains pending for its next wake.`
          : `${target.label} was not moved and could not be restarted on ${target.provider}: ${sentence(error)} Wake it to continue. Its queued messages are saved.`;
        report.push(problem);
        if (!moved) tell(target, 'Provider failover did not finish', 'quota_failover_rollback_failed', problem);
        logFailure('core:actions', moved ? 'Could not restart an agent after quota failover' : 'Could not restore an agent after a refused quota failover', error, { agentId: target.id });
      }
    }
    if (failed) throw new Error(report.join(' '));
    return report.join(' ');
  });
}

function moveNotice(target: Target, provider: OrchestratorId): string {
  return `A lossy summary handoff moved ${target.label} from ${target.provider} to ${provider}.`;
}

export async function auditQuotaFailoverRefusal(step: FailoverProviderStep, ctx: StepContext): Promise<void> {
  const targetId = step.target.kind === 'agent' ? step.target.agentId : undefined;
  await appendSettingsAudit({
    ...actionAuditActor(ctx), scope: targetId ? 'agent' : 'app', targetId, key: 'orchestrator', outcome: 'refused', code: 'rights_refused',
  });
  appLog('core:actions', 'warn', 'Quota provider failover permission refused', { meta: { actionId: ctx.action.id, targetId } });
}

export function quotaFailoverStep(step: FailoverProviderStep, ctx: StepContext, dryRun: boolean) {
  const committed = new Map<string, OrchestratorId>();
  const actor = actionAuditActor(ctx);
  const deps: FailoverDeps<Target> = {
    now: Date.now, targets: readTargets, candidateRefusal, candidateNote: headroomNote,
    migrate: (plan, step, ctx) => withSettingsSurface(actor.surface, actor.actorId, () => migrate(plan.targets, plan.provider, step, ctx, committed)),
    async audit(_step, ctx, plan, failure) {
      const code = failure?.code ?? QUOTA_FAILOVER_REASON;
      const targets = plan?.targets ?? [];
      for (const target of targets.length ? targets : [undefined]) {
        // A saved move stands even when another role, or its own restart, failed.
        const refused = !!failure && !(target && committed.has(target.id));
        await appendSettingsAudit({
          ...actor, scope: target?.role || step.target.kind === 'dispatcher' ? 'app' : 'agent',
          targetId: target?.id ?? (step.target.kind === 'agent' ? step.target.agentId : undefined),
          key: 'orchestrator', before: target?.provider, after: target ? committed.get(target.id) ?? target.provider : undefined,
          outcome: refused ? 'refused' : 'ok', code,
        });
      }
      appLog('core:actions', failure ? 'warn' : 'info', 'Quota provider failover action evaluated', {
        meta: { actionId: ctx.action.id, code, targets: targets.map(({ id, provider }) => ({ id, from: provider, to: committed.get(id) })) },
      });
    },
  };
  return runFailover(step, ctx, deps, dryRun);
}
