/**
 * How an app event becomes the event kinds a trigger can wait for, and whether a trigger's source
 * covers it. Reads facts, changes nothing.
 */
import { eventPhrase, type ActionEventKind, type ActionRunTrigger, type EventTrigger } from '../../../shared/actions';
import type { RemoteDeletionWitness } from './remote-deletion-witness';
import type { AppEvent } from '../app-event-bus';
import type { EngineFacts, PersistedWait } from './engine-ports';

/** One app event as the trigger kinds it can match. */
export interface Occurrence {
  deletionWitness?: RemoteDeletionWitness;
  kind: ActionEventKind;
  /** The agent it is about (for agent sources and per-agent waits). */
  agentId?: string;
  /** Queue identity only; never message content. */
  messageId?: string;
  device?: NonNullable<ActionRunTrigger['device']>;
  projectId?: string;
  groupProjectId?: string;
  topic?: string;
  branch?: string;
  /** Who joined or left a group project, for the re-check (#5627). */
  memberAddress?: string;
  /** The folder of a project added or removed (#5627). */
  projectPath?: string;
  /** The repo a git event was in (#5627). */
  repoPath?: string;
  /** For the history line: "release-lead goes to sleep". */
  subject: string;
  actionIds?: string[];
  /** A finished turn or commit replaces a no-progress deadline; a turn start keeps it. */
  progress?: boolean;
}

export function occurrenceDetail(occ: Occurrence): string {
  const branch = occ.branch === '*' ? 'many branches' : occ.branch;
  return `${occ.subject} ${eventPhrase(occ.kind)}${branch ? ` (${branch})` : ''}`;
}

export function delayMsOf(trigger: EventTrigger): number {
  return trigger.delaySeconds !== undefined ? trigger.delaySeconds * 1000 : (trigger.delayMinutes ?? 0) * 60_000;
}

export function agentSubject(facts: EngineFacts, agentId: string, fallbackName?: string): string {
  return facts.agentName(agentId) ?? fallbackName ?? 'An agent';
}

/** What an app event means for triggers: nothing, one kind, or several. */
export function occurrencesFor(event: AppEvent, f: EngineFacts): Occurrence[] {
  const agentOcc = (kind: ActionEventKind, agentId: string, name?: string): Occurrence => ({
    kind, agentId, projectId: f.agentProjectId(agentId), subject: agentSubject(f, agentId, name),
  });
  const noProgress = (agentId: string | undefined, progress = false): Occurrence[] =>
    agentId && f.agentExists(agentId) && f.isRunning(agentId)
      ? [{ ...agentOcc('agent.no_progress', agentId), progress }] : [];
  switch (event.type) {
    case 'agent.awake':
      return f.agentExists(event.agentId) ? [agentOcc('agent.woke', event.agentId), ...noProgress(event.agentId)] : [];
    case 'agent.asleep':
      return f.agentExists(event.agentId) ? [agentOcc('agent.slept', event.agentId)] : [];
    case 'agent.created':
    case 'agent.deleted':
      return [{ kind: event.type, agentId: event.agentId, projectId: f.projectIdForPath(event.projectPath), subject: agentSubject(f, event.agentId, event.name) }];
    case 'turn.started':
      return noProgress(event.agentId);
    case 'turn.ended': {
      if (!f.agentExists(event.agentId)) return [];
      const out = [agentOcc('agent.turn_ended', event.agentId), agentOcc('agent.idle', event.agentId), ...noProgress(event.agentId, true)];
      if (event.outcome === 'failed') out.push(agentOcc('agent.turn_failed', event.agentId));
      return out;
    }
    case 'agent.waiting':
    case 'agent.error':
    case 'agent.compacted':
      return f.agentExists(event.agentId) ? [agentOcc(event.type, event.agentId)] : [];
    case 'agent.quick_finished':
      return f.agentExists(event.agentId) ? [agentOcc('agent.quick_finished', event.agentId, event.name)] : [];
    case 'helper.finished':
      // "A helper finishes" is about the parent.
      return f.agentExists(event.parentAgentId) ? [agentOcc('helper.finished', event.parentAgentId)] : [];
    case 'group_project.message_posted':
      return [{ kind: event.type, groupProjectId: event.groupProjectId, topic: event.topic, subject: 'A group project' }, { kind: 'group_project.board_idle', groupProjectId: event.groupProjectId, subject: 'A group project' }];
    case 'group_project.member_joined':
    case 'group_project.member_left':
      return [{ kind: event.type, groupProjectId: event.groupProjectId, memberAddress: event.memberAddress, subject: 'A group project' }];
    case 'git.commit':
    case 'git.branch_switched':
    case 'git.remote_updated': {
      const owner = f.repoOwner(event.repoPath);
      const progress = event.type === 'git.commit' ? noProgress(event.agentId ?? owner.agentId, true) : [];
      if (!owner.projectId && !owner.agentId) return progress;
      const subject = owner.agentId ? `${agentSubject(f, owner.agentId)}’s worktree` : f.projectName(owner.projectId!) ?? 'A project';
      return [{ kind: event.type, agentId: owner.agentId, projectId: owner.projectId, branch: event.branch, repoPath: event.repoPath, subject }, ...progress];
    }
    case 'app.started':
      return [{ kind: 'app.started', subject: 'Clubhouse' }];
    case 'device.online':
    case 'device.offline':
      return [{ kind: event.type, device: event.device, subject: event.device.name }];
    case 'app.returned':
      return [{ kind: 'app.returned', subject: 'Clubhouse', actionIds: event.actionIds }];
    case 'project.added':
    case 'project.removed':
      return [{ kind: event.type, projectId: event.projectId, projectPath: event.projectPath, subject: f.projectName(event.projectId) ?? 'A project' }];
    default:
      return [];
  }
}

/** Whether what happened is about what the trigger watches. */
export function matchesSource(trigger: EventTrigger, occ: Occurrence): boolean {
  // A fetch that moved many branches arrives as one event with branch `*`
  // (#2955): it can't satisfy a filter for one branch.
  if (trigger.branch && occ.branch !== trigger.branch) return false;
  const src = trigger.source;
  if (src.kind === 'group_project') return occ.groupProjectId === src.groupProjectId && (!src.topic || src.topic === occ.topic);
  if (src.kind === 'device') return !!occ.device
    && (!src.deviceId || src.deviceId.toLowerCase() === occ.device.id.toLowerCase())
    && (!src.deviceKind || src.deviceKind === occ.device.kind);
  if (src.kind === 'app') return true;
  if (src.kind === 'any') return !!occ.agentId;
  if (src.kind === 'agent') return occ.agentId === src.agentId;
  return occ.projectId === src.projectId;
}

/**
 * The re-check fields for a new wait (#5627). A fetch that moved many branches (`*`) names no
 * branch to stay on, so it records none.
 */
export function recheckFields(kind: ActionEventKind, occ: Occurrence): Pick<PersistedWait, 'groupProjectId' | 'memberAddress' | 'projectId' | 'projectPath' | 'repoPath' | 'branch'> {
  switch (kind) {
    case 'group_project.member_joined':
    case 'group_project.member_left':
      return occ.groupProjectId && occ.memberAddress ? { groupProjectId: occ.groupProjectId, memberAddress: occ.memberAddress } : {};
    case 'project.added':
    case 'project.removed':
      return occ.projectId ? { projectId: occ.projectId, ...(occ.projectPath && { projectPath: occ.projectPath }) } : {};
    case 'git.branch_switched':
      return occ.repoPath && occ.branch && occ.branch !== '*' ? { repoPath: occ.repoPath, branch: occ.branch } : {};
    default:
      return {};
  }
}
