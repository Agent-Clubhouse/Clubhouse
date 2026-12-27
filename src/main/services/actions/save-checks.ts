/**
 * What an action has to pass before it is saved or turned on: a valid definition, targets that
 * exist, and an owner and author who may have it. Each throws an ActionError when it doesn't.
 */
import { ActionError, assertActionInput, type Action, type ActionOwner, type ActionStep, type ActionTrigger } from '../../../shared/actions';
import { parseAgentAddress } from '../../../shared/agent-address';
import type { EngineDeps } from './engine-ports';

/** Whether two owners are the same person, Dispatcher, agent or Clubhouse. */
function sameOwner(a: ActionOwner, b: ActionOwner): boolean {
  if (a.kind === 'agent' || b.kind === 'agent') return a.kind === 'agent' && b.kind === 'agent' && a.agentId === b.agentId;
  if (a.kind === 'group_project' || b.kind === 'group_project') return a.kind === 'group_project' && b.kind === 'group_project' && a.groupProjectId === b.groupProjectId;
  return a.kind === b.kind;
}

export interface SaveChecksHost extends Pick<EngineDeps, 'facts' | 'rights'> {
  now(): number;
  list(): Action[];
}

export class SaveChecks {
  constructor(private readonly host: SaveChecksHost) {}

  /** The checked input, with every agent reference in its canonical form. */
  validInput(input: unknown) {
    const valid = assertActionInput(input, this.host.now());
    const canonical = this.host.facts.canonicalAgentReference;
    if (canonical) {
      if (valid.trigger.kind === 'event' && valid.trigger.source.kind === 'agent') valid.trigger.source.agentId = canonical(valid.trigger.source.agentId);
      for (const step of valid.steps) {
        if ('agentId' in step) step.agentId = canonical(step.agentId);
        if (step.kind === 'failover_provider' && step.target.kind === 'agent') step.target.agentId = canonical(step.target.agentId);
        if (step.kind === 'quick' && step.worktreeAgentId) step.worktreeAgentId = canonical(step.worktreeAgentId);
      }
    }
    return valid;
  }

  /** Checked before the targets exist, so a refusal reads the same either way. */
  checkRights(owner: ActionOwner, trigger: ActionTrigger, steps: ActionStep[]): void {
    const reason = this.refusal(owner, trigger, steps);
    if (reason) throw new ActionError('not_allowed', reason);
  }

  /** Privileged steps and quota sources cannot borrow the action owner's grants. */
  checkSensitiveAuthor(author: ActionOwner, trigger: ActionTrigger, steps: ActionStep[]): void {
    const source = trigger.kind === 'quota' ? this.host.rights.checkSource(author, trigger) : null;
    if (source) throw new ActionError('not_allowed', source);
    for (const step of steps) {
      const reason = this.sensitiveStepRefusal(author, step);
      if (reason) throw new ActionError('not_allowed', reason);
    }
  }

  sensitiveStepRefusal(author: ActionOwner, step: ActionStep): string | null {
    if (step.kind !== 'notify_dispatcher' && step.kind !== 'helper_auto_rule' && step.kind !== 'failover_provider') return null;
    return this.host.rights.checkStep(author, step);
  }

  /** Why the owner may not have this trigger and these steps, or null. */
  private refusal(owner: ActionOwner, trigger: ActionTrigger, steps: ActionStep[]): string | null {
    const source = this.host.rights.checkSource(owner, trigger);
    if (source) return source;
    for (const step of steps) {
      const reason = this.host.rights.checkStep(owner, step);
      if (reason) return reason;
    }
    return null;
  }

  /** The agents and projects an action names must exist when it is saved. */
  checkTargets(trigger: Action['trigger'], steps: ActionStep[]): void {
    const f = this.host.facts;
    const agent = (id: string) => {
      if (!f.agentExists(id)) throw new ActionError('invalid_input', 'One of the agents it names isn’t in Clubhouse.');
    };
    const project = (id: string) => {
      if (!f.projectName(id)) throw new ActionError('invalid_input', 'One of the projects it names isn’t in Clubhouse.');
    };
    if (trigger.kind === 'event') {
      // A "when X is deleted" trigger may name an agent that is about to go.
      if (trigger.source.kind === 'agent' && trigger.event !== 'agent.deleted') agent(trigger.source.agentId);
      if (trigger.source.kind === 'project') project(trigger.source.projectId);
    }
    for (const s of steps) {
      if (s.kind === 'quick') {
        project(s.projectId);
        if (s.worktreeAgentId) agent(s.worktreeAgentId);
      } else if (s.kind === 'message' && parseAgentAddress(s.agentId).machine) {
        if (!f.remoteMessageTarget?.(s.agentId)) throw new ActionError('invalid_input', 'The remote message target is offline, unknown, or unsupported.');
      } else if (s.kind === 'failover_provider' && s.target.kind === 'agent') {
        agent(s.target.agentId);
        if (this.host.facts.isQuickAgent?.(s.target.agentId) || this.host.facts.isDispatcherOwnedAgent?.(s.target.agentId)) {
          throw new ActionError('invalid_input', 'Choose a local durable chat agent or the Dispatcher role target.');
        }
      } else if ('agentId' in s) agent(s.agentId);
    }
  }

  checkCount(owner: ActionOwner): void {
    const max = this.host.rights.maxActions(owner);
    if (max === null) return;
    const count = this.host.list().filter((a) => sameOwner(a.owner, owner)).length;
    if (count >= max) throw new ActionError('not_allowed', `That’s ${max} actions already, the most this owner can have. Delete one first.`);
  }

  /**
   * A person's watcher on a group board is made, edited and turned on only by a person
   * (#3672). An agent or the Dispatcher passes itself as the author, so it can't use a
   * person's reach to watch a board it can't read. Turning one off needs no one.
   */
  checkPersonBoardAuthor(owner: ActionOwner, triggers: ActionTrigger[], author: ActionOwner): void {
    if (owner.kind !== 'user' || author.kind === 'user') return;
    if (triggers.some((t) => t.kind === 'event' && t.source.kind === 'group_project')) {
      throw new ActionError('not_allowed', 'Only a person can change a watcher a person set up on a group board.');
    }
  }

  checkGroupAuthor(author: ActionOwner, steps: ActionStep[]): 'full_access' | 'none' {
    const ceiling = this.host.rights.quickCeiling?.(author) ?? 'none';
    for (const step of steps) if (step.kind === 'quick') {
      const reason = this.host.rights.checkStep(author, step);
      if (reason) throw new ActionError('not_allowed', reason);
      if (ceiling !== 'full_access') throw new ActionError('not_allowed', 'The author cannot authorize Full access quick agents.');
    }
    return ceiling;
  }
}
