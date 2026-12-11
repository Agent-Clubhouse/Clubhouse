/** Resume through the same guarded lifecycle used by wake_agent. */
import { randomUUID } from 'crypto';
import { isLocalGroupPost } from './group-project-local-origin';
import { parseAgentAddress, formatAgentAddress } from '../../shared/agent-address';
import { decideGrant } from './clubhouse-mcp/grant-check';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import { findDurableAgentConfig, wakeWiredAgent, type WakeAdmissionContext } from './clubhouse-mcp/tools/agent-lifecycle';
import { groupProjectHost } from './group-project-host';
import { groupProjectMay } from './group-project-roles';
import { getAgentRuntime } from './agent-runtime';
import { releaseWake, reserveWake, wakeBudgetAvailable } from './group-project-notification-store';
import { appLog } from './log-service';
import type { GroupProject } from '../../shared/group-project-types';
import { isChatNonAdmissionError, type RoutedMessagePart } from '../../shared/chat';

/** Why a group wake held its notice: safe to log, never message content. */
export type GroupWakeHold =
  | 'group_missing' | 'grant_off' | 'policy_hold' | 'not_member' | 'group_changed' | 'check_failed'
  | 'runtime_running' | 'another_start' | 'no_resumable_session' | 'wake_budget' | 'not_delivered';

/** Classified wake result so the delivery ledger distinguishes pre-write refusal from ambiguous failure. */
export interface GroupWakeOutcome {
  delivered: boolean;
  outcome: 'delivered' | 'pre_write_refused' | 'ambiguous';
  reason?: GroupWakeHold;
}

export interface GroupWakeOptions {
  attemptId?: string;
  allPostIds?: string[];
}

const WAKE_REFUSED = 'The group project wake was refused before the agent could be woken: its membership, wake or deliver grant, or wake policy changed, or another start is running. The notice stays unread.';
const INPUT_REFUSED = 'The group project wake was refused before its first input: its membership, wake or deliver grant, or wake policy changed, or another start is running. The notice stays unread.';

/**
 * Wake a sleeping member for a direct notice (#3698).
 *
 * Admission is checked asynchronously before anything starts and
 * synchronously at every boundary the lifecycle exposes (creation, first
 * input, later chunks). The synchronous check reads a snapshot taken by the
 * last asynchronous check; a group record or membership change after it fails
 * closed until a recheck admits it again. The runtime this wake created is not
 * "another start" (#5115); any other running runtime is.
 *
 * Budget: one reservation per attempt. A wake its own admission refused
 * before any input reached the agent returns its reservation; a start that
 * failed for another reason keeps it, so a failing provider cannot be retried
 * without limit. Either way the notice stays unread (held by the caller) and
 * nothing here retries: only a later direct post tries again.
 */
export async function wakeForGroupPost(group: string, agent: string, name: string, text: string, routed: RoutedMessagePart[], senders: Array<string | undefined>, messageIds: string[] = []): Promise<boolean> {
  return (await wakeForGroupPostWithOutcome(group, agent, name, text, routed, senders, messageIds)).delivered;
}

export async function wakeForGroupPostWithOutcome(
  group: string,
  agent: string,
  name: string,
  text: string,
  routed: RoutedMessagePart[],
  senders: Array<string | undefined>,
  messageIds: string[] = [],
  options?: GroupWakeOptions,
): Promise<GroupWakeOutcome> {
  // Correlation for the stages below: ids only, never the notice text.
  const traceIds = options?.allPostIds?.length ? options.allPostIds : messageIds;
  const trace = {
    groupProjectId: group,
    agentId: agent,
    wakeId: `gpw_${randomUUID().slice(0, 8)}`,
    ...(options?.attemptId ? { attemptId: options.attemptId } : {}),
    postIds: traceIds.slice(0, 20),
  };
  const stage = (step: string, extra: Record<string, unknown> = {}) =>
    appLog('core:group-project', 'info', `Group wake: ${step}`, { meta: { ...trace, stage: step, ...extra } });
  const held = (
    reason: GroupWakeHold,
    outcome: 'pre_write_refused' | 'ambiguous',
    extra: Record<string, unknown> = {},
  ): GroupWakeOutcome => {
    stage('held', { reason, ...extra });
    return { delivered: false, outcome, reason };
  };

  const policyRefusal = (gp: GroupProject): GroupWakeHold | undefined =>
    !groupProjectMay(gp, 'deliver') || !groupProjectMay(gp, 'wake') ? 'grant_off'
      : wakeHoldReason(gp, senders, messageIds) ? 'policy_hold' : undefined;
  const isBound = () => bindingManager.getBindingsForAgent(agent).some((b) => b.targetKind === 'group-project' && b.targetId === group);

  // The last admitted snapshot, and the change generation it reflects.
  let snapshot: GroupProject | undefined;
  let bound = false;
  let generation = 0;
  let admittedGeneration = -1;
  let refused: GroupWakeHold | undefined;
  const recheck = async (): Promise<GroupWakeHold | undefined> => {
    const at = generation;
    try {
      const gp = await groupProjectHost.get(group);
      const reason = !gp ? 'group_missing' : policyRefusal(gp)
        ?? (!(await groupProjectHost.resolveMembers(group)).some((m) => groupProjectHost.localAgentId(gp, m.address) === agent) ? 'not_member' : undefined);
      if (reason) return (refused ??= reason);
      if (at === generation) { snapshot = gp!; bound = isBound(); admittedGeneration = at; }
      return refused;
    } catch {
      // telemetry-exempt: a failed recheck refuses this wake; the notice stays unread and the hold is logged.
      return (refused ??= 'check_failed');
    }
  };
  /** Synchronous: the lifecycle calls this at creation and immediately before each input. */
  const admitNow = (context?: WakeAdmissionContext): GroupWakeHold | undefined => {
    if (refused) return refused;
    if (admittedGeneration !== generation || !snapshot) return 'group_changed';
    const runtime = getAgentRuntime(agent);
    if (runtime?.isRunning() && !context?.ownsRuntime(runtime)) return context ? 'another_start' : 'runtime_running';
    return policyRefusal(snapshot) ?? (bound && !isBound() ? 'not_member' : undefined);
  };
  const offChange = groupProjectHost.onChange((change) => {
    if (change.groupProjectId !== group || change.part === 'board') return;
    generation++;
    if (change.part === 'deleted') refused ??= 'group_missing';
    else void recheck();
  });

  try {
    stage('post_accepted');
    const before = (await recheck()) ?? admitNow();
    if (before) return held(before, 'pre_write_refused');
    const durable = await findDurableAgentConfig(agent);
    // A missing session must not turn a direct notice into a fresh task.
    if (!durable?.agentConfig.lastSessionId) return held('no_resumable_session', 'pre_write_refused');
    const reservedAt = Date.now();
    if (!(await reserveWake(agent, reservedAt))) return held('wake_budget', 'pre_write_refused');
    stage('wake_admitted');

    let refusedAt: { reason: GroupWakeHold; stage: string; beforeFirstInput: boolean } | undefined;
    let inputChecks = 0;
    let nonAdmissionError = false;
    const refuse = (reason: GroupWakeHold, at: string, beforeFirstInput: boolean) => {
      refusedAt ??= { reason, stage: at, beforeFirstInput };
    };
    let delivered = false;
    try {
      const result = await wakeWiredAgent({
        taskId: `group-project:${group}`, callerId: group, targetId: agent, targetName: name,
        mission: text, missionRouted: routed, locate: async () => {
          const latest = await findDurableAgentConfig(agent);
          return latest?.agentConfig.lastSessionId ? latest : null;
        },
        // Synchronous admission closes the race with an independently started turn.
        admission: (_location, context) => {
          if (context?.stage === 'input') {
            inputChecks++;
            if (inputChecks === 1) {
              const runtime = getAgentRuntime(agent);
              if (runtime?.isRunning() && context.ownsRuntime(runtime)) stage('provider_opened');
            }
          }
          const reason = admitNow(context);
          const beforeFirstInput = context?.stage !== 'input' || inputChecks <= 1;
          if (reason) refuse(reason, context?.stage ?? 'wake', beforeFirstInput);
          return !reason;
        },
        authorize: async () => {
          const reason = (await recheck()) ?? admitNow();
          if (reason) { refuse(reason, 'authorize', true); throw new Error('Group project wake permission or membership changed.'); }
        },
        refusal: { wake: WAKE_REFUSED, input: INPUT_REFUSED },
      });
      delivered = !result.isError && result.content.some((c) => c.type === 'text' && (() => {
        try { return JSON.parse(c.text).messageDelivered === true; } catch {
          // telemetry-exempt: non-JSON lifecycle refusals are held, never acknowledged
          return false;
        }
      })());
    } catch (err) {
      // telemetry-exempt: a thrown refusal holds the notice like a returned one; the hold is logged below.
      if (isChatNonAdmissionError(err, options?.attemptId)) nonAdmissionError = true;
      delivered = false;
    }
    if (delivered) { stage('first_input_accepted'); return { delivered: true, outcome: 'delivered' }; }
    if (refusedAt) {
      // Refused by its own admission before any input reached the agent: the attempt did not use the wake.
      const refunded = refusedAt.beforeFirstInput ? await releaseWake(agent, reservedAt).catch(() => false) : false;
      return held(
        refusedAt.reason,
        refusedAt.beforeFirstInput ? 'pre_write_refused' : 'ambiguous',
        { refusedAt: refusedAt.stage, refunded },
      );
    }
    if (nonAdmissionError) {
      const refunded = await releaseWake(agent, reservedAt).catch(() => false);
      return held('not_delivered', 'pre_write_refused', { refunded });
    }
    return held('not_delivered', 'ambiguous', { refunded: false });
  } finally {
    offChange();
  }
}

/** Receiving-computer preflight; Allow is required because remote requests cannot ask. */
export function wakeHoldReason(gp: GroupProject, senders: Array<string | undefined>, messageIds: string[] = []): string | undefined {
  if (!groupProjectMay(gp, 'wake')) return 'The group project wake grant is Off; the notice stays unread.';
  for (const [index, sender] of senders.entries()) {
    if (messageIds[index] && isLocalGroupPost(gp.id, messageIds[index])) continue;
    if (!sender) { if (gp.network?.role === 'replica' || gp.scope?.reach === 'network') return 'The sender computer is unknown; the notice stays unread.'; continue; }
    if (groupProjectHost.localAgentId(gp, sender)) continue;
    const parsed = parseAgentAddress(sender);
    const address = formatAgentAddress({ agentId: parsed.agentId, machine: parsed.machine ?? gp.host?.machine ?? undefined });
    if (decideGrant(address, 'group_project.lead', { kind: 'group_project', groupRole: 'member', groupProjectId: gp.id }).outcome !== 'allow') return 'Remote wake needs an Allow grant for group_project.lead on the receiving computer; the notice stays unread.';
  }
  return undefined;
}

/** A preflight only: offline recipients recheck their own policy when their board catches up. */
export async function groupPostWakePreflight(group: string, sender: string, topic: string, mentioned: Set<string>): Promise<Array<{ address: string; reason: string }>> {
  const gp = await groupProjectHost.get(group);
  if (!gp) return [];
  const held: Array<{ address: string; reason: string }> = [];
  const senderAddress = groupProjectHost.addressOf(gp, sender);
  for (const member of await groupProjectHost.resolveMembers(group)) {
    if (member.address === senderAddress) continue;
    const inbox = await groupProjectHost.inboxFor(group, member.name, member.address);
    if (topic !== inbox && !mentioned.has(member.address)) continue;
    if (!groupProjectHost.localAgentId(gp, member.address)) {
      held.push({ address: member.address, reason: 'Wake is pending the receiving computer’s board sync and Allow check; an offline host keeps the notice unread.' });
      continue;
    }
    const local = groupProjectHost.localAgentId(gp, member.address)!;
    if (getAgentRuntime(local)?.isRunning()) continue;
    const reason = wakeHoldReason(gp, [senderAddress])
      ?? (!(await wakeBudgetAvailable(local)) ? 'The recipient wake limit (3 per 10 minutes) is reached; the notice stays unread.' : undefined)
      ?? (!(await findDurableAgentConfig(local))?.agentConfig.lastSessionId ? 'No durable session can be resumed; the notice stays unread.' : undefined);
    if (reason) held.push({ address: member.address, reason });
  }
  return held;
}
