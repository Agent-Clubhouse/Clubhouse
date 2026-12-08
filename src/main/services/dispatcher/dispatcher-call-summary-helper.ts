/**
 * The voice call summary helper: one short controller helper turn that reads
 * a redacted call transcript (given in its mission) and replies with a few
 * hundred characters of summary (voice-call-log.ts).
 *
 * It starts the way other controller helpers do (#4749): Smart routing
 * (`cli: "auto"`) at the minimum Auto level, under the controller's own
 * `agent.create` grant on its helpers and the controller-helper cap, in the
 * dispatcher-helpers store, at the lowest Access with a read-only sandbox
 * where the CLI supports one. It is disposed of when its turn ends. Any
 * refusal or failure comes back as `{ ok: false }`, so the call log keeps its
 * "summary pending" marker and upkeep asks again later.
 */
import * as fsp from 'fs/promises';
import type { ChatEvent } from '../../../shared/chat';
import { assertExecutionPolicy, type ExecutionPolicy } from '../../../shared/execution-policy';
import type { OrchestratorId } from '../../orchestrators';
import * as agentConfig from '../agent-config';
import * as agentSystem from '../agent-system';
import { onChatEvent } from '../agent-runtime/chat-event-bus';
import * as grantCheck from '../clubhouse-mcp/grant-check';
import { currentHelperLoad } from '../clubhouse-mcp/tools/helper-tools';
import { commitAutoDecision, settleAutoDecision } from '../helper-auto-state';
import { AUTO_CLI, decideAutoPlan, planControllerHelperStart, startDecisionRecord } from '../helper-routing';
import { appLog } from '../log-service';
import { checkControllerHelperLimitFor } from '../orchestration-policy';
import { recordHelperDecision, recordHelperSpawnResult } from '../../telemetry/helper-usage';
import { getControllerHelperDir, getDispatcherHelpersPath, getDispatcherPath } from './dispatcher-paths';
import { getDispatcherAgentId } from './dispatcher-service';
import type { CallSummaryOutcome } from './dispatcher-voice-call-log';

const NS = 'core:dispatcher';
/** A summary is one short turn; a helper still going after this is stopped. */
export const CALL_SUMMARY_TIMEOUT_MS = 3 * 60_000;
/** The most reply text kept from the helper. */
const MAX_REPLY_CHARS = 8_000;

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

function mayCreateHelpers(dispatcherId: string): boolean {
  const grant = grantCheck.callerGrants(dispatcherId).find((g) => g.action === 'agent.create' && g.target.kind === 'my_helpers');
  // The Dispatcher's defaults hold this grant; without it the user turned it off.
  return grant?.mode === 'allow';
}

/** Read-only and no prompts where the CLI supports it; otherwise nothing beyond the lowest Access. */
function summaryExecutionPolicy(provider: string): ExecutionPolicy {
  const wanted: ExecutionPolicy = { sandbox: 'read-only', approvalPolicy: 'never' };
  try {
    assertExecutionPolicy(provider, 'chat', wanted);
    return wanted;
  } catch {
    // telemetry-exempt: this CLI has no such policy; Access 'plan' still applies
    return {};
  }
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

export async function runCallSummaryHelper(request: { callId: string; prompt: string }): Promise<CallSummaryOutcome> {
  const dispatcherId = getDispatcherAgentId();
  if (!dispatcherId) return { ok: false, reason: 'dispatcher_off' };
  if (!mayCreateHelpers(dispatcherId)) return { ok: false, reason: 'not_allowed' };
  const limit = await checkControllerHelperLimitFor(dispatcherId, getDispatcherPath());
  if (limit.ok === false) return { ok: false, reason: 'controller_helper_cap' };

  // Smart routing at the smallest level the controller-helper path has.
  const planned = await planControllerHelperStart({ cli: AUTO_CLI, autoLevel: 'minimum', orchestratorId: dispatcherId });
  if (planned.ok === false) {
    if (planned.decision) recordHelperDecision(planned.decision);
    return { ok: false, reason: planned.code };
  }
  let plan = planned.plan;
  if (plan?.pendingAuto) {
    const decided = decideAutoPlan(plan, await currentHelperLoad(getDispatcherPath()));
    if (decided.ok === false) {
      if (decided.decision) recordHelperDecision(decided.decision);
      return { ok: false, reason: decided.code };
    }
    plan = decided.plan;
  }
  const provider = plan?.provider;
  if (!plan || !provider) return { ok: false, reason: 'no_candidate' };
  const decision = plan.decision ?? startDecisionRecord(plan.routing, { provider, ...(plan.model && { model: plan.model }), ...(plan.effort && { effort: plan.effort }) });
  const settle = (result: 'creation_refused' | 'spawn_failed' | 'started', helperId?: string) => {
    settleAutoDecision(decision.decisionId, result);
    recordHelperSpawnResult({ decisionId: decision.decisionId, ...(helperId && { helperId }), result });
  };

  const storePath = getDispatcherHelpersPath();
  const policy = summaryExecutionPolicy(provider);
  let helperId: string;
  try {
    const handle = await agentConfig.beginDurableCreation(storePath, {
      name: `call-summary-${request.callId.replace(/[^A-Za-z0-9]/g, '').slice(-8) || 'voice'}`,
      color: 'gray',
      orchestrator: provider as OrchestratorId,
      ...(plan.model && { model: plan.model }),
      ...(plan.effort && { effort: plan.effort }),
      routing: plan.routing,
      access: 'plan',
      ...policy,
      parentAgentId: dispatcherId,
      parentProjectPath: getDispatcherPath(),
      disposable: true,
      controllerHelper: true,
    }, { connectToDispatcher: false });
    helperId = (await handle.done).id;
  } catch (err) {
    // telemetry-exempt: returned as a refusal; the call log stays pending
    settle('creation_refused');
    recordHelperDecision(decision);
    return { ok: false, reason: err instanceof Error ? err.name : 'creation_failed' };
  }
  commitAutoDecision(decision.decisionId, helperId);
  recordHelperDecision({ ...decision, helperId });

  const collector = new ReplyCollector();
  try {
    const cwd = getControllerHelperDir(helperId);
    await fsp.mkdir(cwd, { recursive: true, mode: 0o700 });
    const finished = await new Promise<CallSummaryOutcome>((resolve) => {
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
          finish(ok ? { ok: true, text: collector.text() } : { ok: false, reason: `turn_${event.data.stopReason}` });
        } else if (event.type === 'session_ended') {
          const text = collector.text();
          finish(text ? { ok: true, text } : { ok: false, reason: `session_${event.data.reason}` });
        }
      });
      const timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), CALL_SUMMARY_TIMEOUT_MS);
      agentSystem.spawnAgent({
        agentId: helperId,
        projectPath: storePath,
        cwd,
        kind: 'durable',
        orchestrator: provider as OrchestratorId,
        ...(plan!.model && { model: plan!.model }),
        ...(plan!.effort && { effort: plan!.effort }),
        access: 'plan',
        freeAgentMode: false,
        ...policy,
        mission: request.prompt,
      }).then(() => settle('started', helperId), (err: unknown) => {
        settle('spawn_failed', helperId);
        finish({ ok: false, reason: err instanceof Error ? err.name : 'spawn_failed' });
      });
    });
    return finished;
  } catch (err) {
    // telemetry-exempt: returned as a failure; the call log stays pending
    appLog(NS, 'warn', 'Voice call summary helper failed', { meta: { kind: err instanceof Error ? err.name : typeof err } });
    return { ok: false, reason: 'error' };
  } finally {
    await disposeSummaryHelper(helperId, storePath);
  }
}
