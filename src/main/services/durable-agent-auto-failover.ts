/**
 * Safe-point Auto provider failover coordinator for running durable agents (#4766, PR 2).
 *
 * Watches token-free quota signals (provider-quota.ts) and chat lifecycle events
 * (chat-event-bus.ts). Zero background polling and zero model calls.
 *
 * Fail-closed safety invariants:
 * - Only acts on local durable chat agents that explicitly opted in (`autoRouting.enabled === true`
 *   and `autoRouting.paused !== true`). Never touches helpers, Dispatcher, remote agents, or PTYs.
 * - Switches ONLY at verified safe points: `turn_boundary`, `idle`, or `stalled_on_quota`, AND
 *   only when pending permissions === 0, pending questions === 0, and in-flight tools === 0.
 * - NEVER auto-answers or cancels approvals: only a human click answers them.
 * - Preserves queued messages via #4836's freeze + `savePreservedQueue` before stopping, and
 *   bootstraps the new provider session via #4836's deterministic `buildProviderMoveBootstrap`.
 * - Never overwrites or deletes saved `orchestrator`, `model`, `effort`, `contextWindow`, or
 *   legacy config fields.
 * - Reuses per-agent switch cooldowns and hysteresis from PR 1 to prevent flapping.
 */

import {
  evaluateAutoFailoverSafePoint,
  formatAutoSwitchNotice,
  normalizeDurableAgentAutoRouting,
} from '../../shared/agent-auto-routing';
import { isDisposedAgent } from '../../shared/agent-helpers';
import type { ChatEvent } from '../../shared/chat';
import type { ProviderMoveProvenance } from '../../shared/types';
import { durableAgentAutoSwitched } from '../telemetry/feature-events';
import { getDurableConfig, updateDurableConfig } from './agent-config';
import { agentRegistry } from './agent-registry';
import { getAgentRuntime } from './agent-runtime';
import { onChatEvent } from './agent-runtime/chat-event-bus';
import { noteNextStartNotice, takeNextStartNotices } from './agent-runtime/stale-session';
import { killAgent, spawnAgent, waitForAgentStopped, type SpawnOutcome } from './agent-system';
import { isDispatcherPath } from './dispatcher/dispatcher-paths';
import { isDispatcherIdentityAgentId } from './dispatcher/dispatcher-service';
import { noteDurableAgentAutoSwitch, resolveDurableAgentWakeProvider } from './durable-agent-auto-routing';
import { appLog } from './log-service';
import { onProviderQuotaSignal, type ProviderQuotaSignal } from './provider-quota';
import {
  buildProviderMoveBootstrap,
  removePreservedQueueMessages,
  savePreservedQueue,
} from './provider-move-bootstrap';

export interface DurableAutoFailoverOptions {
  now?: () => number;
}

interface FailoverTrigger {
  atTurnBoundary?: boolean;
  stalledOnQuota?: boolean;
}

const inProgress = new Set<string>();
const pendingFailoverCheck = new Set<string>();
const stalledOnQuotaAgents = new Set<string>();

let stopHandle: (() => void) | null = null;
let nowFn: () => number = () => Date.now();

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : 'unknown';
}

async function evaluateAgentFailover(agentId: string, trigger: FailoverTrigger): Promise<void> {
  if (inProgress.has(agentId)) return;

  const reg = agentRegistry.get(agentId);
  if (!reg || reg.runtime !== 'chat' || !reg.orchestrator) return;
  if (isDispatcherIdentityAgentId(agentId) || isDispatcherPath(reg.projectPath)) return;

  const runtime = getAgentRuntime(agentId);
  if (!runtime || runtime.kind !== 'chat' || !runtime.isRunning()) return;

  const config = await getDurableConfig(reg.projectPath, agentId, { forLaunch: true }).catch((): null => null);
  if (!config || isDisposedAgent(config) || config.parentAgentId || config.providerTransition) return;

  const autoConfig = normalizeDurableAgentAutoRouting(config.autoRouting);
  if (!autoConfig || autoConfig.enabled !== true || autoConfig.paused === true) return;

  const initialPending = runtime.getPendingSnapshot?.();
  if (!initialPending) return;

  const isQuotaStalled = trigger.stalledOnQuota === true || stalledOnQuotaAgents.has(agentId);
  const initialSafe = evaluateAutoFailoverSafePoint({
    runtimeKind: runtime.kind,
    runtimeState: runtime.getState(),
    pendingPermissionsCount: initialPending.pendingPermissionIds.length,
    pendingQuestionsCount: initialPending.pendingQuestionIds.length,
    hasActiveTurn: initialPending.hasActiveTurn,
    inFlightToolsCount: initialPending.inFlightToolCount ?? 0,
    atTurnBoundary: trigger.atTurnBoundary,
    stalledOnQuota: isQuotaStalled,
  });
  if (initialSafe.safe === false) {
    pendingFailoverCheck.add(agentId);
    appLog('core:agent', 'debug', 'Durable agent Auto failover deferred until safe point', {
      meta: { agentId, provider: reg.orchestrator, unsafeReason: initialSafe.reason },
    });
    return;
  }

  inProgress.add(agentId);
  try {
    const now = nowFn();
    const selection = await resolveDurableAgentWakeProvider({
      agentId,
      projectPath: reg.projectPath,
      config,
      currentProvider: reg.orchestrator,
      now,
    });
    if (selection.action !== 'switch' || selection.provider === reg.orchestrator) {
      pendingFailoverCheck.delete(agentId);
      if (selection.reason !== 'switch_cooldown') stalledOnQuotaAgents.delete(agentId);
      return;
    }

    // Re-read config and freeze queue across atomic safe-point re-verification -> save -> stop.
    const freshConfig = await getDurableConfig(reg.projectPath, agentId, { forLaunch: true }).catch((): null => null);
    const freshAuto = normalizeDurableAgentAutoRouting(freshConfig?.autoRouting);
    const liveReg = agentRegistry.get(agentId);
    const liveRuntime = getAgentRuntime(agentId);
    const freeze = liveRuntime?.kind === 'chat' ? liveRuntime.freezeQueueForStop?.() : undefined;
    let freezeReleased = false;
    const releaseFreeze = (discard: boolean) => {
      if (freezeReleased) return;
      freezeReleased = true;
      freeze?.release(discard);
    };

    try {
      if (
        !freshConfig
        || isDisposedAgent(freshConfig)
        || freshConfig.parentAgentId
        || freshConfig.providerTransition
        || !freshAuto
        || freshAuto.enabled !== true
        || freshAuto.paused === true
        || !liveReg
        || liveReg.runtime !== 'chat'
        || liveReg.orchestrator !== reg.orchestrator
        || !liveRuntime
        || liveRuntime.kind !== 'chat'
        || !liveRuntime.isRunning()
      ) {
        releaseFreeze(false);
        return;
      }

      const frozenPending = freeze ? freeze.snapshot() : liveRuntime.getPendingSnapshot?.();
      if (!frozenPending) {
        releaseFreeze(false);
        return;
      }

      const recheck = evaluateAutoFailoverSafePoint({
        runtimeKind: liveRuntime.kind,
        runtimeState: liveRuntime.getState(),
        pendingPermissionsCount: frozenPending.pendingPermissionIds.length,
        pendingQuestionsCount: frozenPending.pendingQuestionIds.length,
        hasActiveTurn: frozenPending.hasActiveTurn,
        inFlightToolsCount: frozenPending.inFlightToolCount ?? 0,
        atTurnBoundary: trigger.atTurnBoundary,
        stalledOnQuota: isQuotaStalled,
      });
      if (!recheck.safe) {
        releaseFreeze(false);
        pendingFailoverCheck.add(agentId);
        durableAgentAutoSwitched({
          fromProvider: reg.orchestrator,
          toProvider: selection.provider,
          reason: selection.reason,
          safePoint: initialSafe.safePoint,
          level: selection.level,
          outcome: 'deferred_unsafe',
          policyVersion: selection.policyVersion,
        });
        return;
      }

      const queued = frozenPending.queuedMessages;
      if (queued.length > 0) {
        try {
          const savedCount = await savePreservedQueue(agentId, queued);
          if (savedCount === 0) throw new Error('Preserved queue save returned 0');
        } catch (err) {
          releaseFreeze(false);
          appLog('core:agent', 'error', 'Durable agent Auto failover aborted: could not preserve queued work', {
            meta: { agentId, queuedCount: queued.length, error: errorName(err) },
          });
          durableAgentAutoSwitched({
            fromProvider: reg.orchestrator,
            toProvider: selection.provider,
            reason: selection.reason,
            safePoint: recheck.safePoint,
            level: selection.level,
            outcome: 'failed',
            policyVersion: selection.policyVersion,
          });
          return;
        }
      }

      const transcriptSessionId = liveRuntime.getSessionId?.();
      const switchedAt = new Date(now).toISOString();
      const provenance: ProviderMoveProvenance = {
        previousProvider: reg.orchestrator,
        targetProvider: selection.provider,
        reason: `auto_failover:${selection.reason}`,
        movedAt: switchedAt,
        ...(freshConfig.model && freshConfig.model !== 'default' && { previousModel: freshConfig.model }),
        ...(freshConfig.effort && { previousEffort: freshConfig.effort }),
        ...(transcriptSessionId && { transcriptSessionId }),
        bootstrapPending: true,
      };

      // Persist pending providerMove bookkeeping BEFORE stopping the runtime so any post-stop
      // failure leaves recovery state intact for the next wake without touching pinned config.
      try {
        await updateDurableConfig(reg.projectPath, agentId, { providerMove: provenance });
      } catch (err) {
        releaseFreeze(false);
        appLog('core:agent', 'error', 'Durable agent Auto failover aborted: could not persist pending providerMove', {
          meta: {
            agentId,
            fromProvider: reg.orchestrator,
            toProvider: selection.provider,
            error: errorName(err),
          },
        });
        durableAgentAutoSwitched({
          fromProvider: reg.orchestrator,
          toProvider: selection.provider,
          reason: selection.reason,
          safePoint: recheck.safePoint,
          level: selection.level,
          outcome: 'failed',
          policyVersion: selection.policyVersion,
        });
        return;
      }

      await killAgent(agentId, reg.projectPath, reg.orchestrator, 'agent_tool', {
        waitForExit: true,
        by: 'Auto routing',
      });
      releaseFreeze(true);

      const recordPostKillFailure = (stage: string, err?: unknown): void => {
        const priorNotices = takeNextStartNotices(agentId);
        for (const notice of priorNotices) {
          if (notice.code !== 'auto_provider_switched') noteNextStartNotice(agentId, notice);
        }
        noteNextStartNotice(agentId, {
          level: 'warn',
          code: 'auto_provider_switch_failed',
          message: queued.length > 0
            ? `Auto provider switch from ${reg.orchestrator} to ${selection.provider} failed. Your ${queued.length} queued message${queued.length === 1 ? '' : 's'} will be delivered on the next wake.`
            : `Auto provider switch from ${reg.orchestrator} to ${selection.provider} failed. Queued work and session context will be delivered on the next wake.`,
        });
        appLog('core:agent', 'warn', 'Durable agent Auto failover failed after stop; queued work and bootstrap will be delivered on the next wake', {
          meta: {
            agentId,
            fromProvider: reg.orchestrator,
            toProvider: selection.provider,
            reason: selection.reason,
            safePoint: recheck.safePoint,
            stage,
            preservedQueuedCount: queued.length,
            ...(err !== undefined && { error: errorName(err) }),
          },
        });
        durableAgentAutoSwitched({
          fromProvider: reg.orchestrator,
          toProvider: selection.provider,
          reason: selection.reason,
          safePoint: recheck.safePoint,
          level: selection.level,
          outcome: 'failed',
          policyVersion: selection.policyVersion,
        });
      };

      let stopped: boolean;
      try {
        stopped = await waitForAgentStopped(agentId);
      } catch (err) {
        recordPostKillFailure('wait_for_stop', err);
        return;
      }
      if (!stopped) {
        recordPostKillFailure('wait_for_stop');
        return;
      }

      let bootstrap: Awaited<ReturnType<typeof buildProviderMoveBootstrap>>;
      try {
        bootstrap = await buildProviderMoveBootstrap(agentId, provenance, queued);
      } catch (err) {
        recordPostKillFailure('build_bootstrap', err);
        return;
      }

      noteNextStartNotice(agentId, {
        level: 'info',
        code: 'auto_provider_switched',
        message: formatAutoSwitchNotice({
          fromProvider: reg.orchestrator,
          toProvider: selection.provider,
          reason: selection.reason,
          safePoint: recheck.safePoint,
          bootstrapped: true,
        }),
      });

      const targetModel = selection.model && selection.model !== 'default' ? selection.model : undefined;
      const targetEffort = selection.effort || undefined;

      let spawnOutcome: SpawnOutcome | undefined;
      try {
        await spawnAgent({
          agentId,
          projectPath: reg.projectPath,
          cwd: freshConfig.worktreePath || reg.projectPath,
          kind: 'durable',
          orchestrator: selection.provider,
          model: targetModel,
          effort: targetEffort,
          freeAgentMode: freshConfig.freeAgentMode,
          resume: false,
          sessionId: undefined,
          mission: bootstrap.text,
          missionRouted: [{ fromClubhouse: true, text: bootstrap.routedSummary }],
          autoFailoverSwitch: true,
          onOutcome: (outcome) => { spawnOutcome = outcome; },
        });
      } catch (err) {
        recordPostKillFailure('spawn', err);
        return;
      }

      if (spawnOutcome?.runtime === 'not_started') {
        recordPostKillFailure('spawn_not_started');
        return;
      }

      // Clear one-shot bootstrapPending flag and record switch provenance only after spawn succeeded,
      // without touching pinned provider/model/effort.
      await updateDurableConfig(reg.projectPath, agentId, {
        providerMove: { ...provenance, bootstrapPending: false },
        lastAutoSwitch: {
          fromProvider: reg.orchestrator,
          toProvider: selection.provider,
          reason: selection.reason,
          safePoint: recheck.safePoint,
          switchedAt,
          level: selection.level,
          bootstrapped: true,
          ...(queued.length > 0 && { preservedQueuedCount: queued.length }),
        },
      }).catch((err: unknown) => {
        // telemetry-exempt: spawn already succeeded; log metadata only.
        appLog('core:agent', 'warn', 'Could not clear providerMove.bootstrapPending after Auto failover', {
          meta: { agentId, error: errorName(err) },
        });
      });

      if (bootstrap.deliveredQueuedIds.length > 0) {
        await removePreservedQueueMessages(agentId, bootstrap.deliveredQueuedIds).catch((err: unknown) => {
          // telemetry-exempt: best-effort cleanup after delivery.
          appLog('core:agent', 'warn', 'Could not clear delivered preserved queue after Auto failover', {
            meta: { agentId, error: errorName(err) },
          });
        });
      }

      noteDurableAgentAutoSwitch(agentId, now);
      pendingFailoverCheck.delete(agentId);
      stalledOnQuotaAgents.delete(agentId);

      durableAgentAutoSwitched({
        fromProvider: reg.orchestrator,
        toProvider: selection.provider,
        reason: selection.reason,
        safePoint: recheck.safePoint,
        level: selection.level,
        outcome: 'switched',
        policyVersion: selection.policyVersion,
      });
      appLog('core:agent', 'info', 'Durable agent Auto failover switched provider at safe point', {
        meta: {
          agentId,
          fromProvider: reg.orchestrator,
          toProvider: selection.provider,
          reason: selection.reason,
          safePoint: recheck.safePoint,
          level: selection.level,
          policyVersion: selection.policyVersion,
          bootstrapped: true,
          preservedQueuedCount: queued.length,
        },
      });
    } finally {
      releaseFreeze(false);
    }
  } catch (err) {
    // telemetry-exempt: logged without prompts/secrets.
    appLog('core:agent', 'warn', 'Durable agent Auto failover failed', {
      meta: { agentId, error: errorName(err) },
    });
  } finally {
    inProgress.delete(agentId);
  }
}

function handleQuotaSignal(signal: ProviderQuotaSignal): void {
  if (signal.kind === 'runtime_rate_limited') {
    stalledOnQuotaAgents.add(signal.agentId);
    void evaluateAgentFailover(signal.agentId, { stalledOnQuota: true });
    return;
  }
  for (const [agentId, reg] of agentRegistry.getAllRegistrations()) {
    if (reg.runtime !== 'chat' || !reg.orchestrator) continue;
    if (isDispatcherIdentityAgentId(agentId) || isDispatcherPath(reg.projectPath)) continue;
    void evaluateAgentFailover(agentId, {});
  }
}

function handleChatEvent(event: ChatEvent): void {
  if (event.type === 'session_ended') {
    pendingFailoverCheck.delete(event.agentId);
    stalledOnQuotaAgents.delete(event.agentId);
    return;
  }
  if (event.type === 'turn_ended') {
    void evaluateAgentFailover(event.agentId, { atTurnBoundary: true });
    return;
  }
  if (
    event.type === 'session_state'
    && event.data.state === 'idle'
    && (pendingFailoverCheck.has(event.agentId) || stalledOnQuotaAgents.has(event.agentId))
  ) {
    void evaluateAgentFailover(event.agentId, {});
  }
}

/** Start reactive safe-point Auto failover for opted-in local durable chat agents. */
export function startDurableAgentAutoFailover(opts: DurableAutoFailoverOptions = {}): () => void {
  stopDurableAgentAutoFailover();
  nowFn = opts.now ?? (() => Date.now());
  const stopQuota = onProviderQuotaSignal(handleQuotaSignal);
  const stopChat = onChatEvent(handleChatEvent);
  stopHandle = () => {
    stopQuota();
    stopChat();
    stopHandle = null;
  };
  return stopHandle;
}

export function stopDurableAgentAutoFailover(): void {
  stopHandle?.();
  stopHandle = null;
}

export function _resetDurableAgentAutoFailoverForTesting(): void {
  stopDurableAgentAutoFailover();
  inProgress.clear();
  pendingFailoverCheck.clear();
  stalledOnQuotaAgents.clear();
  nowFn = () => Date.now();
}
