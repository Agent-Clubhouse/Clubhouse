/**
 * The voice call summary helper: one short controller helper turn that reads
 * a redacted call transcript (given in its mission) and replies with a few
 * bounded characters of rich summary (dispatcher-voice-call-log.ts).
 *
 * It starts the way other controller helpers do (#4749): Smart routing
 * (`cli: "auto"`) at the minimum Auto level, under the controller's own
 * `agent.create` grant on its helpers, its running Access ceiling and launch
 * cap, and the controller-helper cap. The transcript is untrusted text, so,
 * like the Scribe judge, the helper runs only on a CLI verified to enforce a
 * read-only sandbox with approvals pinned to never, at Access `plan`; when
 * Auto has no such CLI it is refused before anything is created. The cap
 * check, Auto's choice and the creation run under the helper start lock, so
 * concurrent starts see each other. It is disposed of when its turn ends,
 * and on a timeout only after its spawn has settled and the process is
 * stopped. Any refusal or failure comes back as `{ ok: false }`, so the call
 * log keeps its "summary pending" marker and upkeep asks again later.
 */
import * as fsp from 'fs/promises';
import type { ChatEvent } from '../../../shared/chat';
import { assertExecutionPolicy, type ExecutionPolicy } from '../../../shared/execution-policy';
import type { OrchestratorId } from '../../orchestrators';
import * as agentConfig from '../agent-config';
import * as agentSystem from '../agent-system';
import { onChatEvent } from '../agent-runtime/chat-event-bus';
import * as grantCheck from '../clubhouse-mcp/grant-check';
import { currentHelperLoad, withStartLock } from '../clubhouse-mcp/tools/helper-tools';
import { commitAutoDecision, settleAutoDecision } from '../helper-auto-state';
import { AUTO_CLI, decideAutoPlan, planControllerHelperStart, startDecisionRecord, type StartPlan } from '../helper-routing';
import { appLog } from '../log-service';
import { checkControllerHelperLimitFor } from '../orchestration-policy';
import { defaultCheckJudgeExecutionPolicy, VERIFIED_READ_ONLY_SANDBOX_PROVIDERS } from '../scribe/scribe-judge';
import { recordHelperDecision, recordHelperSpawnResult } from '../../telemetry/helper-usage';
import type { HelperDecisionRecord, HelperSpawnResult } from '../../../shared/telemetry/helper-usage-contract';
import { getControllerHelperDir, getDispatcherHelpersPath, getDispatcherPath } from './dispatcher-paths';
import { getDispatcherAgentId } from './dispatcher-service';
import type { CallSummaryOutcome } from './dispatcher-voice-call-log';

const NS = 'core:dispatcher';
/** A summary is one short turn; a helper still going after this is stopped. */
export const CALL_SUMMARY_TIMEOUT_MS = 3 * 60_000;
/** After a timeout, how long to wait for a spawn still in progress before stopping and disposing anyway. */
export const CALL_SUMMARY_SPAWN_SETTLE_MS = 60_000;
/** The most reply text kept from the helper. */
const MAX_REPLY_CHARS = 8_000;
/** Read-only, never asking: the only way the summary helper runs. */
const SUMMARY_POLICY: ExecutionPolicy = { sandbox: 'read-only', approvalPolicy: 'never' };

/** The helper's reply text, from its streamed and final messages. */
class ReplyCollector {
  private readonly order: string[] = [];
  private readonly messages = new Map<string, string>();

  onEvent(event: ChatEvent): void {
    if (event.type !== 'agent_message_chunk' && event.type !== 'agent_message') return;
    if (event.data.subagentId) return;
    const id = event.data.messageId || '__default__';
    if (!this.messages.has(id)) {
      this.order.push(id);
      this.messages.set(id, '');
    }
    const text = event.data.text ?? '';
    const next = event.type === 'agent_message' ? text : (this.messages.get(id) ?? '') + text;
    this.messages.set(id, next.slice(0, MAX_REPLY_CHARS));
  }

  /** The last message: a model may think aloud first, then answer. */
  text(): string {
    for (let i = this.order.length - 1; i >= 0; i--) {
      const text = this.messages.get(this.order[i])?.trim();
      if (text) return text;
    }
    return '';
  }
}

function refused(reason: string): CallSummaryOutcome {
  return { ok: false, reason, ran: false };
}

function mayCreateHelpers(dispatcherId: string): boolean {
  const grant = grantCheck.callerGrants(dispatcherId).find((g) => g.action === 'agent.create' && g.target.kind === 'my_helpers');
  // The Dispatcher's defaults hold this grant; without it the user turned it off.
  return grant?.mode === 'allow';
}

/** Whether this CLI is verified to enforce the read-only, never-asking policy here. */
function enforcesReadOnly(provider: string | undefined): provider is string {
  if (!provider || !VERIFIED_READ_ONLY_SANDBOX_PROVIDERS.has(provider)) return false;
  try {
    assertExecutionPolicy(provider, 'chat', SUMMARY_POLICY);
    return true;
  } catch {
    // telemetry-exempt: the CLI can't take the policy; the caller refuses with sandbox_required
    return false;
  }
}

/** The plan with Auto's candidates cut to read-only CLIs, or null when none is left. */
function readOnlyPlan(plan: StartPlan): StartPlan | null {
  if (plan.pendingAuto) {
    const options = plan.pendingAuto.options.filter((o) => enforcesReadOnly(o.provider));
    return options.length ? { ...plan, pendingAuto: { ...plan.pendingAuto, options } } : null;
  }
  return enforcesReadOnly(plan.provider) ? plan : null;
}

async function disposeSummaryHelper(helperId: string, storePath: string): Promise<void> {
  try {
    if (agentSystem.isAgentRunning(helperId)) await agentSystem.killAgent(helperId, storePath);
  } catch {
    // telemetry-exempt: best-effort stop before disposal
  }
  try {
    await agentConfig.disposeHelper(storePath, helperId, { force: true });
  } catch {
    // telemetry-exempt: it may already be gone
  }
}

type Created =
  | { ok: true; helperId: string; plan: StartPlan; provider: string; decision: HelperDecisionRecord }
  | { ok: false; outcome: CallSummaryOutcome };

/** Under the start lock: the cap, Auto's choice and the creation, so concurrent starts count each other. */
async function createUnderLock(dispatcherId: string, candidate: StartPlan, name: string): Promise<Created> {
  return withStartLock(async (): Promise<Created> => {
    const limit = await checkControllerHelperLimitFor(dispatcherId, getDispatcherPath());
    if (limit.ok === false) return { ok: false, outcome: refused('controller_helper_cap') };
    let plan = candidate;
    if (plan.pendingAuto) {
      const decided = decideAutoPlan(plan, await currentHelperLoad(getDispatcherPath()));
      if (decided.ok === false) {
        if (decided.decision) recordHelperDecision(decided.decision);
        return { ok: false, outcome: refused(decided.code) };
      }
      if (!decided.plan) return { ok: false, outcome: refused('no_candidate') };
      plan = decided.plan;
    }
    const provider = plan.provider;
    const decision = plan.decision ?? startDecisionRecord(plan.routing, {
      ...(provider && { provider }), ...(plan.model && { model: plan.model }), ...(plan.effort && { effort: plan.effort }),
    });
    const refuse = (reason: string, result: HelperSpawnResult): Created => {
      settleAutoDecision(decision.decisionId, result);
      recordHelperDecision(decision);
      recordHelperSpawnResult({ decisionId: decision.decisionId, result });
      return { ok: false, outcome: refused(reason) };
    };
    // Auto chose among read-only CLIs only; checked again, since nothing else may run this helper.
    if (!enforcesReadOnly(provider)) return refuse('sandbox_required', 'creation_refused');
    let helperId: string;
    try {
      const handle = await agentConfig.beginDurableCreation(getDispatcherHelpersPath(), {
        name,
        color: 'gray',
        orchestrator: provider as OrchestratorId,
        ...(plan.model && { model: plan.model }),
        ...(plan.effort && { effort: plan.effort }),
        routing: plan.routing,
        access: 'plan',
        ...SUMMARY_POLICY,
        parentAgentId: dispatcherId,
        parentProjectPath: getDispatcherPath(),
        disposable: true,
        controllerHelper: true,
      }, { connectToDispatcher: false });
      helperId = (await handle.done).id;
    } catch (err) {
      // telemetry-exempt: returned as a refusal; the call log stays pending
      return refuse(err instanceof Error ? err.name : 'creation_failed', 'creation_refused');
    }
    commitAutoDecision(decision.decisionId, helperId);
    recordHelperDecision({ ...decision, helperId });
    return { ok: true, helperId, plan, provider, decision };
  });
}

export async function runCallSummaryHelper(request: { callId: string; prompt: string }): Promise<CallSummaryOutcome> {
  const dispatcherId = getDispatcherAgentId();
  if (!dispatcherId) return refused('dispatcher_off');
  if (!mayCreateHelpers(dispatcherId)) return refused('not_allowed');
  // The controller's running Access ceiling and launch cap must allow a read-only, never-asking helper.
  if (defaultCheckJudgeExecutionPolicy(dispatcherId).ok === false) return refused('execution_policy');

  // Smart routing at the smallest level the controller-helper path has. Planning reads quotas, so it runs outside the lock.
  const planned = await planControllerHelperStart({ cli: AUTO_CLI, autoLevel: 'minimum', orchestratorId: dispatcherId });
  if (planned.ok === false) {
    if (planned.decision) recordHelperDecision(planned.decision);
    return refused(planned.code);
  }
  if (!planned.plan) return refused('no_candidate');
  const candidate = readOnlyPlan(planned.plan);
  if (!candidate) return refused('sandbox_required');

  const name = `call-summary-${request.callId.replace(/[^A-Za-z0-9]/g, '').slice(-8) || 'voice'}`;
  const created = await createUnderLock(dispatcherId, candidate, name);
  if (created.ok === false) return created.outcome;
  const { helperId, plan, provider, decision } = created;
  const storePath = getDispatcherHelpersPath();
  const settle = (result: HelperSpawnResult) => {
    settleAutoDecision(decision.decisionId, result);
    recordHelperSpawnResult({ decisionId: decision.decisionId, helperId, result });
  };

  const collector = new ReplyCollector();
  let timedOut = false;
  let spawned = false;
  let disposed = false;
  let spawnTask: Promise<void> = Promise.resolve();
  try {
    const cwd = getControllerHelperDir(helperId);
    await fsp.mkdir(cwd, { recursive: true, mode: 0o700 });
    return await new Promise<CallSummaryOutcome>((resolve) => {
      let settled = false;
      const finish = (outcome: CallSummaryOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        resolve(outcome);
      };
      const unsubscribe = onChatEvent((event) => {
        if (event.agentId !== helperId) return;
        collector.onEvent(event);
        if (event.type === 'turn_ended') {
          const ok = event.data.stopReason === 'end_turn' || event.data.stopReason === 'max_tokens';
          finish(ok ? { ok: true, text: collector.text() } : { ok: false, reason: `turn_${event.data.stopReason}`, ran: true });
        } else if (event.type === 'session_ended') {
          const text = collector.text();
          finish(text ? { ok: true, text } : { ok: false, reason: `session_${event.data.reason}`, ran: true });
        }
      });
      const timer = setTimeout(() => {
        timedOut = true;
        finish({ ok: false, reason: 'timeout', ran: true });
      }, CALL_SUMMARY_TIMEOUT_MS);
      spawnTask = agentSystem.spawnAgent({
        agentId: helperId,
        projectPath: storePath,
        cwd,
        kind: 'durable',
        orchestrator: provider as OrchestratorId,
        ...(plan.model && { model: plan.model }),
        ...(plan.effort && { effort: plan.effort }),
        access: 'plan',
        freeAgentMode: false,
        ...SUMMARY_POLICY,
        mission: request.prompt,
      }).then(() => {
        spawned = true;
        // A start that finished after the timeout is not a start: it is stopped below.
        settle(timedOut ? 'cancelled' : 'started');
        // Later still, after the bounded wait gave up and the helper was disposed: stop it now.
        if (disposed) void agentSystem.killAgent(helperId, storePath).catch((): void => undefined);
      }, (err: unknown) => {
        settle(timedOut ? 'cancelled' : 'spawn_failed');
        finish({ ok: false, reason: err instanceof Error ? err.name : 'spawn_failed', ran: false });
      });
    });
  } catch (err) {
    // telemetry-exempt: returned as a failure; the call log stays pending
    appLog(NS, 'warn', 'Voice call summary helper failed', { meta: { kind: err instanceof Error ? err.name : typeof err } });
    return { ok: false, reason: 'error', ran: true };
  } finally {
    // Never dispose under a spawn still in flight: wait for it (bounded), stop what started, then dispose.
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([spawnTask, new Promise<void>((resolve) => { graceTimer = setTimeout(resolve, CALL_SUMMARY_SPAWN_SETTLE_MS); })]);
    clearTimeout(graceTimer);
    if (spawned) {
      try {
        await agentSystem.killAgent(helperId, storePath);
      } catch {
        // telemetry-exempt: it may have exited already
      }
    }
    disposed = true;
    await disposeSummaryHelper(helperId, storePath);
  }
}
