/**
 * What agents and devices have been doing in this app session, as far as events say: whether a
 * state a trigger waits on still holds, and what an alert about a quiet agent may say.
 */
import type { Action, ActionEventKind, ActionOwner, EventTrigger } from '../../../shared/actions';
import { parseAgentAddress } from '../../../shared/agent-address';
import { scrubInteractionText, scrubStructuredDetail } from '../agent-runtime/pending-interaction-summary';
import type { AppEvent } from '../app-event-bus';
import type { EngineFacts, PersistedWait, StallDeliverySummary, StallPendingSummary } from './engine-ports';
import { delayMsOf, type Occurrence } from './event-occurrences';

// actionMessage applies its tighter 1700-character envelope.
const MAX_ALERT_SUMMARY_CHARS = 2000;
function stallText(text: string, limit: number, structured = false): string {
  const scrub = structured ? scrubStructuredDetail : scrubInteractionText;
  const clean = scrub(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');
  return clean.length <= limit ? clean : `${clean.slice(0, limit - 12)}…[truncated]`;
}

export interface AgentActivityHost {
  facts: EngineFacts;
  now(): number;
  /** Whether the engine runs: a stopped one tells nothing. */
  started(): boolean;
  canReadAgent(owner: ActionOwner, agentId: string): boolean;
}

export class AgentActivity {
  /** When each agent last started a turn, for the idle re-check. */
  private lastTurnStart = new Map<string, number>();
  /**
   * This session's awake/asleep state per agent and online/offline state per device, and since when
   * (#5501). Unknown after a relaunch, so the first report then restarts a wait, as before.
   */
  private stateSince = new Map<string, { value: string; at: number }>();
  /** When each agent's last turn ended in this session: with lastTurnStart, whether it is idle now (#5504). */
  private lastTurnEnd = new Map<string, number>();
  private lastAgentEvent = new Map<string, string>();
  /** Includes repo-owner commits for the opt-in trigger, without changing existing idle summaries. */
  private lastNoProgressEvent = new Map<string, string>();
  private waitingSummaries = new Map<string, StallPendingSummary>();

  constructor(private readonly host: AgentActivityHost) {}

  /** Keep what an event says, before anything reacts to it. */
  note(event: AppEvent): void {
    const next = event.type === 'agent.awake' || event.type === 'agent.asleep' ? { key: `agent:${event.agentId}`, value: event.type }
      : event.type === 'device.online' || event.type === 'device.offline' ? { key: `device:${event.device.id}`, value: event.type }
        : undefined;
    if (next && this.stateSince.get(next.key)?.value !== next.value) this.stateSince.set(next.key, { value: next.value, at: this.host.now() });
    if ('agentId' in event && typeof event.agentId === 'string') {
      this.lastAgentEvent.set(event.agentId, event.type);
      this.lastNoProgressEvent.set(event.agentId, event.type);
      if (event.type === 'agent.waiting') {
        this.waitingSummaries.set(event.agentId, {
          ...(event.pendingQuestion && { pendingQuestion: event.pendingQuestion }),
          ...(event.pendingPermission && { pendingPermission: event.pendingPermission }),
        });
      } else if (event.type === 'turn.started' || event.type === 'turn.ended' || event.type === 'agent.asleep' || event.type === 'agent.deleted') {
        this.waitingSummaries.delete(event.agentId);
      }
    }
    if (event.type === 'git.commit') {
      const agentId = event.agentId ?? this.host.facts.repoOwner(event.repoPath).agentId;
      if (agentId) this.lastNoProgressEvent.set(agentId, event.type);
    }
    if (event.type === 'turn.ended') this.lastTurnEnd.set(event.agentId, event.at);
    if (event.type === 'turn.started') this.lastTurnStart.set(event.agentId, event.at);
  }

  /**
   * An agent found asleep or awake when nothing was seen this session counts from now, so a
   * repeated report keeps that countdown's deadline (#5501) rather than restarting it.
   */
  noteHeld(kind: ActionEventKind, agentId: string): void {
    if (kind !== 'agent.slept' && kind !== 'agent.woke') return;
    const key = `agent:${agentId}`;
    if (!this.stateSince.has(key)) this.stateSince.set(key, { value: kind === 'agent.slept' ? 'agent.asleep' : 'agent.awake', at: this.host.now() });
  }

  /** The engine stops: a restart must not repeat an old question or event in an alert. */
  clear(): void {
    this.waitingSummaries.clear();
    this.lastAgentEvent.clear();
  }

  /** Whether an agent is in the state an event kind reports, right now. False when it can't be told. */
  agentStateHoldsNow(kind: ActionEventKind, agentId: string): boolean {
    const f = this.host.facts;
    switch (kind) {
      case 'agent.slept': return parseAgentAddress(agentId).machine && f.remoteSleeping ? f.remoteSleeping(agentId) : !f.isRunning(agentId);
      case 'agent.woke':
      case 'agent.no_progress': return f.isRunning(agentId);
      case 'agent.waiting': return f.isWaiting?.(agentId) === true;
      case 'agent.idle': {
        if (parseAgentAddress(agentId).machine) return f.remoteIdle?.(agentId) === true;
        // #5506's idle: running, or asleep only because it went idle. And only if a turn ended in this
        // session after the last one started, so an agent asleep since launch arms after its next turn.
        const ended = this.lastTurnEnd.get(agentId);
        return (f.isRunning(agentId) || f.sleepReason?.(agentId) === 'idle')
          && ended !== undefined && ended >= (this.lastTurnStart.get(agentId) ?? 0);
      }
      default: return false;
    }
  }

  /**
   * Whether a delayed trigger's condition still holds when its wait ends. Every
   * event kind is listed, so a new one has to choose. The rest fire on what
   * happened. Group membership and project add or remove are checked against
   * what the wait recorded (#5627); a branch switch is read from git, outside
   * this synchronous check (see finishWait). A quiet board needs no check: a new
   * post restarts its wait.
   */
  conditionHolds(action: Action, wait: PersistedWait): boolean {
    if (action.trigger.kind !== 'event') return false;
    const f = this.host.facts;
    const agentId = wait.agentId;
    const kind = action.trigger.event;
    switch (kind) {
      case 'device.online': return !!wait.device && f.deviceOnline?.(wait.device.id) === true;
      case 'device.offline': return !!wait.device && f.deviceOnline?.(wait.device.id) === false;
      case 'agent.message_queued': return !!agentId && !!wait.messageId && f.agentExists(agentId)
        && f.isMessageStillQueued?.(agentId, wait.messageId) === true;
      case 'agent.no_progress': return !!agentId && f.agentExists(agentId) && f.isRunning(agentId);
      case 'agent.slept':
      case 'agent.woke':
      case 'agent.waiting': return !!agentId && this.agentStateHoldsNow(kind, agentId);
      // Still idle: no newer turn, and running or asleep only because it was idle (an automatic idle
      // sleep keeps e.g. the Dispatcher's idle upkeep). A Stop, another agent's sleep, a crash, an
      // exit or a deletion ends it; so does a sleep whose reason isn't known, as after a restart (#5506).
      case 'agent.idle': return !!agentId && f.agentExists(agentId)
        && (!parseAgentAddress(agentId).machine || f.remoteIdle?.(agentId) === true)
        && (this.lastTurnStart.get(agentId) ?? 0) <= wait.startedAt
        && (f.isRunning(agentId) || f.sleepReason?.(agentId) === 'idle');
      case 'agent.created': return !!agentId && f.agentExists(agentId);
      case 'agent.deleted': return !!agentId && !f.agentExists(agentId);
      case 'agent.turn_ended':
      case 'agent.turn_failed':
      case 'agent.error':
      case 'agent.compacted':
      case 'agent.quick_finished':
      case 'helper.finished':
      case 'group_project.message_posted':
      case 'group_project.board_idle':
      case 'git.commit':
      case 'git.branch_switched':
      case 'git.remote_updated':
      case 'app.started':
      case 'app.returned':
        return true;
      // Still a member after a join, still gone after a leave. A wait saved before #5627 names no
      // member, and a membership that can't be told now is no evidence it changed: both fire.
      case 'group_project.member_joined':
      case 'group_project.member_left': {
        if (!wait.groupProjectId || !wait.memberAddress) return true;
        const member = f.isGroupMember?.(wait.groupProjectId, wait.memberAddress);
        return member === undefined || member === (kind === 'group_project.member_joined');
      }
      // Still listed after an add; after a remove, neither the project nor its folder is back
      // (adding the folder again makes a new project id). Older waits name no project and fire.
      case 'project.added':
      case 'project.removed': {
        if (!wait.projectId || !f.projectExists) return true;
        if (kind === 'project.added') return f.projectExists(wait.projectId);
        return !f.projectExists(wait.projectId) && !(wait.projectPath && f.projectIdForPath(wait.projectPath));
      }
    }
    // Without strictNullChecks a missing case would fall through unnoticed; this makes it a type error.
    const unhandled: never = kind;
    return unhandled;
  }

  /**
   * A repeated report of a state that has held since its wait began keeps the first deadline, so
   * repeats can't postpone the run (#5501). Event-like kinds (turns, errors, posts, git, app and
   * project events) restart the wait on each one, as a trailing debounce. No-progress waits keep
   * the first deadline on turn starts and repeated wakes; only finished turns and commits reset it.
   */
  keepsFirstDeadline(action: Action, wait: PersistedWait, occ: Occurrence): boolean {
    if (action.trigger.kind !== 'event') return false;
    const kind = action.trigger.event;
    const heldSince = (key: string, value: string) => {
      const since = this.stateSince.get(key);
      return !!since && since.value === value && since.at <= wait.startedAt;
    };
    switch (kind) {
      case 'agent.message_queued':
        return true;
      case 'agent.no_progress':
        return !occ.progress && this.conditionHolds(action, wait);
      // A new turn already drops an idle wait. Nothing reports the end of a wait on you, so its
      // current state decides.
      case 'agent.idle':
      case 'agent.waiting':
        return this.conditionHolds(action, wait);
      case 'agent.slept':
      case 'agent.woke':
        return !!wait.agentId && heldSince(`agent:${wait.agentId}`, kind === 'agent.slept' ? 'agent.asleep' : 'agent.awake')
          && this.conditionHolds(action, wait);
      case 'device.online':
      case 'device.offline':
        return !!wait.device && heldSince(`device:${wait.device.id}`, kind) && this.conditionHolds(action, wait);
      default:
        return false;
    }
  }

  /** One line on how long an agent has been quiet, for the alert its wait sends. */
  quietSummary(agentId: string, trigger: EventTrigger, dueAt: number): string {
    const delay = delayMsOf(trigger);
    // #5505 moves dueAt across sleep while startedAt stays fixed. Recover active elapsed
    // from the remaining countdown, including ordinary timer lateness, without saved fields.
    const quietMs = Math.max(0, delay + this.host.now() - dueAt);
    const id = stallText(agentId, 200);
    const name = this.host.facts.agentName(agentId);
    const who = name ? `${stallText(name, 200)} (${id})` : id;
    const context = trigger.event === 'agent.waiting' ? 'waiting on user input or permission' : trigger.event === 'agent.no_progress' ? 'no progress' : 'idle';
    const last = (trigger.event === 'agent.no_progress' ? this.lastNoProgressEvent : this.lastAgentEvent).get(agentId);
    return `${who} has been quiet for ${Math.floor(quietMs / 60_000)}m (${context}; trigger: ${trigger.event}).${last ? ` Last observed: ${last}.` : ''}`;
  }

  async stallSummary(owner: ActionOwner, agentId: string, summary: string): Promise<StallDeliverySummary> {
    const allowed = () => this.host.started() && this.host.canReadAgent(owner, agentId) && this.host.facts.isWaiting?.(agentId) === true;
    if (!allowed()) return { summary };
    const sourceCurrent = this.host.facts.stallAdmission?.(agentId) ?? (() => true);
    const cached = this.waitingSummaries.get(agentId);
    let pending: StallPendingSummary | undefined;
    try {
      pending = await this.host.facts.pendingStallSummary?.(agentId);
    } catch {
      // telemetry-exempt: a transcript failure keeps the generic alert and still-waiting cached fallback.
    }
    // The transcript read may cross a permission change or a resolved question.
    if (!allowed() || !sourceCurrent()) return { summary };
    pending ??= this.waitingSummaries.get(agentId);
    const question = pending?.pendingQuestion?.questions[0];
    const permission = pending?.pendingPermission;
    const admission = question || permission ? () => allowed() && sourceCurrent() && this.waitingSummaries.get(agentId) === cached : undefined;
    if (question) {
      summary += ` Pending question: ${question.header ? `${stallText(question.header, 200)}: ` : ''}${stallText(question.prompt, 1000)}`;
      if (question.options?.length) summary += ` Options: ${question.options.slice(0, 4).map((option) => stallText(option.label, 200)).join(' | ')}`;
    } else if (permission) {
      summary += ` Pending permission: ${stallText(permission.title, 300, true)}${permission.detail ? ` — ${stallText(permission.detail, 600, true)}` : ''}`;
    }
    return { summary: stallText(summary, MAX_ALERT_SUMMARY_CHARS), ...(admission && { admission }) };
  }
}
