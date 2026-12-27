import { AsyncLocalStorage } from 'node:async_hooks';
import { FAILOVER_HEADROOM_PERCENT, QUOTA_FAILOVER_REASON, type FailoverProviderStep } from '../../../shared/actions';
import type { DispatcherRole } from '../../../shared/dispatcher-behavior';
import { hasExecutionPolicy, executionPolicyReason } from '../../../shared/execution-policy';
import { quotaBars } from '../../../shared/quota-pace';
import type { AgentRuntime, PreservedQueuedMessage, QueueStopFreezeHandle, RuntimePendingSnapshot } from '../../../shared/chat';
import type { DurableAgentConfig, OrchestratorId, ProviderMoveProvenance } from '../../../shared/types';
import { getDurableConfig, updateDurableConfig } from '../agent-config';
import { DEFAULT_ORCHESTRATOR, agentRegistry, readProjectOrchestrator } from '../agent-registry';
import { getAgentRuntime } from '../agent-runtime';
import { resolveChatDriver } from '../agent-runtime/chat-drivers';
import { resolveLaunchRuntimePreference } from '../agent-runtime/launch-runtime-preference';
import { noteNextStartNotice } from '../agent-runtime/stale-session';
import { checkAvailability, isAgentRunning, isAgentStarting, isAgentStopping, killAgent, spawnAgent, waitForAgentStopped } from '../agent-system';
import { agentTransitionBusy, withAgentTransition } from '../agent-transition';
import { setAgentChain } from '../app-event-bus';
import { knownAgent } from '../app-event-sources';
import { getDispatcherModels } from '../dispatcher/dispatcher-models';
import {
  dispatcherDisplayName, getDispatcherChatPath, getDispatcherPath, getDispatcherRoleAgent,
  isDispatcherEnabled, isDispatcherIdentityAgentId, withDispatcherQuotaProviderMove,
} from '../dispatcher/dispatcher-service';
import { agentAccess } from '../free-agent-settings';
import { appLog } from '../log-service';
import * as notifications from '../notification-service';
import { listPendingForAgent } from '../annex-permission-queue';
import { buildProviderMoveBootstrap, clearPreservedQueue, readPreservedQueue, removePreservedQueueMessages, savePreservedQueue } from '../provider-move-bootstrap';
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

function pendingRefusal(id: string, pending: RuntimePendingSnapshot | undefined): string | undefined {
  if (pending?.pendingPermissionIds.length || pending?.pendingQuestionIds.length || listPendingForAgent(id).length) return PENDING_FAILOVER_INTERACTION;
  if (!pending) return 'The running chat did not report its pending interactions.';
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
  const refusal = config.providerTransition ? 'This agent has a verified provider transition. Use its provider controls to change it.'
    : config.parentAgentId ? 'Helper providers follow their own routing settings.'
      : config.providerMove?.bootstrapPending ? 'A previous provider handoff is waiting for the next wake.'
        : agentTransitionBusy(id) || isAgentStarting(id) || isAgentStopping(id) ? 'The agent is changing state. Try again once it settles.'
          : running ? (runtime?.kind !== 'chat' ? 'The running agent does not have a chat session.' : pendingRefusal(id, runtime.getPendingSnapshot?.()))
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
    if (!target) return { code: 'target_missing', detail: `The Dispatcher ${selected} role is unavailable.` };
    targets.push(target);
  }
  return targets;
}

function sameTarget(before: Target, after: DurableAgentConfig | null): boolean {
  return !!after && before.config.orchestrator === after.orchestrator
    && before.config.runtimeMode === after.runtimeMode && before.config.worktreePath === after.worktreePath
    && before.config.access === after.access && before.config.freeAgentMode === after.freeAgentMode
    && before.config.sandbox === after.sandbox && before.config.approvalPolicy === after.approvalPolicy
    && !after.providerTransition && !after.providerMove?.bootstrapPending;
}

function liveRefusal(target: Target, freeze?: QueueStopFreezeHandle): string | undefined {
  const runtime = getAgentRuntime(target.id);
  if (isAgentRunning(target.id) !== target.running || (target.running && runtime !== target.runtime) || isAgentStarting(target.id) || isAgentStopping(target.id)) {
    return 'The agent’s runtime changed before failover.';
  }
  return target.running ? pendingRefusal(target.id, freeze?.snapshot() ?? runtime?.getPendingSnapshot?.()) : undefined;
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
  if (isProviderCoolingDownNow(provider, now)) return 'in provider cooldown';
  const windows = [...quotaBars(quota), ...(quota.buckets?.length ? [quota.weekly, quota.fiveHour].filter((window) => window != null) : [])];
  if (quota.state === 'exhausted' || windows.some((window) => window.limitReached)) return 'quota limit reached';
  if (windows.some((window) => window.usedPercent !== null && window.usedPercent > 100 - headroom)) return `less than ${headroom}% quota headroom`;
  return null;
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
  stopped: boolean;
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
          waitForExit: true, throwOnFailure: true, by: 'Quota failover Action', beforeStop: () => assertSafe(item),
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
        noteNextStartNotice(target.id, { code: QUOTA_FAILOVER_REASON, level: 'warn', message: moveNotice(target, provider) });
        const settings = notifications.getSettings();
        if (settings.enabled) notifications.sendNotification('Lossy summary handoff', moveNotice(target, provider), !settings.playSound);
      }
    };

    try {
      for (const target of targets) {
        if (!sameTarget(target, await getDurableConfig(target.path, target.id, { forLaunch: true }))) throw new Error(`${target.label} settings changed before failover.`);
        const freeze = target.running ? target.runtime?.freezeQueueForStop?.() : undefined;
        if (target.running && !freeze) throw new Error(`${target.label} cannot safely preserve its chat queue.`);
        const transcriptSessionId = target.runtime?.getSessionId?.() ?? target.config.lastSessionId;
        const move: ProviderMoveProvenance = {
          previousProvider: target.provider, targetProvider: provider, reason: QUOTA_FAILOVER_REASON, movedAt: new Date(now).toISOString(),
          ...(target.config.model && { previousModel: target.config.model }),
          ...(target.config.effort && { previousEffort: target.config.effort }),
          ...(transcriptSessionId && { transcriptSessionId }), bootstrapPending: true,
        };
        const item: PreparedTarget = { target, move, freeze, priorQueue: [], queueSaved: false, stopped: false };
        prepared.push(item);
        assertSafe(item);
        const queued = freeze?.snapshot().queuedMessages ?? [];
        if (queued.length) {
          item.priorQueue = await readPreservedQueue(target.id);
          const messages = [...new Map([...item.priorQueue, ...queued].map((message) => [message.messageId, message])).values()];
          const count = await savePreservedQueue(target.id, messages);
          item.queueSaved = count > 0;
          if (count !== messages.length) throw new Error(`${target.label} has more queued work than can be preserved safely.`);
        }
      }
      if (step.target.kind === 'dispatcher') {
        await withDispatcherQuotaProviderMove(step.target.role ?? 'both', provider, targets.map((target) => target.id), moveRecords);
      } else await moveRecords();

      for (const { target, move, stopped } of prepared) {
        if (!stopped) continue;
        authorize();
        const bootstrap = await buildProviderMoveBootstrap(target.id, move, await readPreservedQueue(target.id));
        await leases.get(target.id)!(async () => {
          let started = false;
          setAgentChain(target.id, ctx.chain);
          await spawnAgent({
            agentId: target.id, projectPath: target.path, cwd: target.config.worktreePath || target.path,
            kind: 'durable', orchestrator: provider, resume: false, unattended: true,
            mission: bootstrap.text, missionRouted: [{ text: bootstrap.routedSummary, fromClubhouse: true }],
            beforeCreate: () => { authorize(); assertCandidateQuota(); }, beforeInput: authorize,
            onOutcome: (outcome) => { started = outcome.runtime === 'chat'; },
          });
          if (!started) throw new Error(`${target.label} was moved but could not restart. Its lossy handoff remains pending for its next wake.`);
          await removePreservedQueueMessages(target.id, bootstrap.deliveredQueuedIds);
          await updateDurableConfig(target.path, target.id, { providerMove: { ...move, bootstrapPending: false } });
        });
      }
    } finally {
      for (const item of prepared) {
        if (item.queueSaved && !item.stopped && item.target.runtime?.isRunning()) {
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
    return targets.map((target) => moveNotice(target, provider)).join(' ');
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
    now: Date.now, targets: readTargets, candidateRefusal,
    migrate: (plan, step, ctx) => withSettingsSurface(actor.surface, actor.actorId, () => migrate(plan.targets, plan.provider, step, ctx, committed)),
    async audit(_step, ctx, plan, failure) {
      const code = failure?.code ?? 'quota_failover_action';
      const targets = plan?.targets ?? [];
      for (const target of targets.length ? targets : [undefined]) {
        await appendSettingsAudit({
          ...actor, scope: target?.role || step.target.kind === 'dispatcher' ? 'app' : 'agent',
          targetId: target?.id ?? (step.target.kind === 'agent' ? step.target.agentId : undefined),
          key: 'orchestrator', before: target?.provider, after: target ? committed.get(target.id) ?? target.provider : undefined,
          outcome: failure ? 'refused' : 'ok', code,
        });
      }
      appLog('core:actions', failure ? 'warn' : 'info', 'Quota provider failover action evaluated', {
        meta: { actionId: ctx.action.id, code, targets: targets.map(({ id, provider }) => ({ id, from: provider, to: committed.get(id) })) },
      });
    },
  };
  return runFailover(step, ctx, deps, dryRun);
}
