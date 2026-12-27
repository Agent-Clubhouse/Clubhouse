/**
 * Who may read what an action watches, and what a run shows them. Asked again at every step,
 * because rights change while an action waits, queues and runs.
 */
import { eventPhrase, type Action, type ActionOwner, type ActionRun, type ActionRunEvent, type ActionRunTrigger, type ActionTrigger } from '../../../shared/actions';
import { parseAgentAddress } from '../../../shared/agent-address';
import type { EngineDeps, PersistedWait } from './engine-ports';
import { agentSubject } from './event-occurrences';
import type { RemoteDeletionWitness } from './remote-deletion-witness';

/** The details only a group board event writes, for runs of a board watcher since deleted (#3672). */
const BOARD_DETAILS: ReadonlySet<string> = new Set((['group_project.message_posted', 'group_project.member_joined', 'group_project.member_left', 'group_project.board_idle'] as const)
  .map((kind) => `A group project ${eventPhrase(kind)}`));

export interface ReadRightsHost extends Pick<EngineDeps, 'facts' | 'rights'> {
  action(id: string): Action | undefined;
  /** The agent an owner's subscriptions tell. */
  subscriberOf(owner: ActionOwner): string | undefined;
}

export class ReadRights {
  private deletionWitnesses = new WeakMap<ActionRunTrigger | ActionRunEvent, RemoteDeletionWitness>();

  constructor(private readonly host: ReadRightsHost) {}

  /** Proof that a deleted agent of a paired computer was really deleted, for the checks on this trigger or event. */
  witness(subject: ActionRunTrigger | ActionRunEvent, proof: RemoteDeletionWitness | undefined): void {
    if (proof) this.deletionWitnesses.set(subject, proof);
  }

  canReadAgent(owner: ActionOwner, agentId: string): boolean {
    return this.host.rights.checkSource(owner, {
      kind: 'event', event: 'agent.turn_ended', source: { kind: 'agent', agentId },
    }) === null;
  }

  canWatchAgentActivity(reader: ActionOwner): boolean {
    return this.host.rights.checkSource(reader, { kind: 'event', event: 'agent.turn_ended', source: { kind: 'any' } }) === null;
  }

  canReadQuota(reader: ActionOwner): boolean {
    return this.host.rights.checkSource(reader, { kind: 'quota', provider: 'claude-code', windowKey: 'weekly', onLimitReached: true }) === null;
  }

  canReadDevices(reader: ActionOwner): boolean {
    return this.host.rights.checkSource(reader, { kind: 'event', event: 'device.online', source: { kind: 'device' } }) === null;
  }

  /**
   * An agent or the Dispatcher reads a board's activity only as the board read tools allow:
   * a current member on the group's host holding group_project.read, Ask first counting as no
   * (rights.ts). See Actions is no membership. People read everything, as before.
   */
  readsBoard(reader: ActionOwner, groupProjectId: string): boolean {
    if (reader.kind !== 'agent' && reader.kind !== 'dispatcher') return true;
    return !!groupProjectId && this.host.rights.checkSource(reader, {
      kind: 'event', event: 'group_project.message_posted', source: { kind: 'group_project', groupProjectId },
    }) === null;
  }

  // ── A run in history ──

  /** The runs this reader may see, without the parts it may not. */
  visibleRuns(reader: ActionOwner, runs: ActionRun[]): ActionRun[] {
    return runs.flatMap((stored) => {
      // A board's activity, and what it set off, only for a reader who may read that board now (#3672).
      if ((stored.trigger.kind === 'quota' || this.host.action(stored.actionId)?.trigger.kind === 'quota') && !this.canReadQuota(reader)) return [];
      const board = this.boardOfRun(stored);
      if (board !== undefined && !this.readsBoard(reader, board)) return [];
      const chain = stored.chain.filter((cause) => !this.hidesBoardCause(reader, cause));
      const run = chain.length === stored.chain.length ? stored : { ...stored, chain };
      if (run.externalSource === 'handoff_secret' && reader.kind !== 'user') return [];
      if (run.externalSource === 'annex_delivery' && reader.kind === 'agent'
        && (run.owner?.kind !== 'agent' || run.owner.agentId !== reader.agentId)) return [];
      if (run.trigger.sourceAgentId && this.host.rights.checkSource(reader, {
        kind: 'event', event: 'agent.quick_finished', source: { kind: 'agent', agentId: run.trigger.sourceAgentId },
      })) return [];
      if (run.trigger.device !== undefined && !this.canReadDevices(reader)) return [];
      // Redacted to an empty agent list when it was recorded (a refused manual run, a queued run
      // cancelled, a run cut short): it names no source. A person reads it, as on the person
      // surfaces, which list history without a reader. No other reader gets a row through an
      // empty list (#3672). `reader` is the caller's authenticated scope: the MCP and remote
      // readers are only ever an agent or the Dispatcher. Redacted event lists are unchanged.
      if (run.trigger.agentIds?.length === 0 && run.trigger.events === undefined) {
        if (reader.kind !== 'user') return [];
        const steps = run.steps.filter((step) => !step.agentId || this.readsAgentTurns(reader, step.agentId));
        return [steps.length === run.steps.length ? run : { ...run, steps }];
      }
      if (run.trigger.events !== undefined) {
        const events = run.trigger.events.filter((event) => this.readableEvent(reader, event));
        if (!events.length) return [];
        if (events.length === run.trigger.events.length) return [run];
        const { reason: _reason, ...rest } = run;
        const steps = run.steps.filter((step) => !step.agentId || this.readableEvent(reader, {
          at: run.startedAt, event: 'agent.turn_ended', source: { kind: 'agent', agentId: step.agentId }, detail: '',
        }));
        return [{ ...rest, steps, chain: [], trigger: { ...run.trigger, at: run.startedAt, events, detail: this.eventDetail(events) } }];
      }

      if (run.trigger.agentIds === undefined) return [run];
      if (!this.canWatchAgentActivity(reader)) return [];
      const canRead = (agentId: string) => this.readsAgentTurns(reader, agentId);
      const agentIds = run.trigger.agentIds.filter(canRead);
      if (!agentIds.length) return [];
      const partial = agentIds.length !== run.trigger.agentIds.length;
      const steps = partial ? run.steps.filter((step) => !step.agentId || canRead(step.agentId)) : run.steps;
      const { reason, ...rest } = run;
      return [{
        ...rest, steps, chain: partial ? [] : run.chain,
        ...(steps.length === run.steps.length && reason !== undefined && { reason }),
        trigger: {
          ...run.trigger, agentIds, ...(partial && { at: run.startedAt }),
          detail: this.turnDetail(agentIds, run.trigger.detail?.startsWith('Failed turns:'), run.trigger.detail?.startsWith('Finished quick runs:')),
        },
      }];
    });
  }

  /** Whether the reader may read that agent's turns: it still exists, and its source check passes. */
  private readsAgentTurns(reader: ActionOwner, agentId: string): boolean {
    return this.host.facts.agentExists(agentId) && this.canReadAgent(reader, agentId);
  }

  /**
   * The group board a run reports on (#3672): its Action's own source, or for an Action since
   * deleted, a run whose detail only a board event writes. '' when that board can't be known.
   */
  private boardOfRun(run: ActionRun): string | undefined {
    const action = this.host.action(run.actionId);
    if (action) return action.trigger.kind === 'event' && action.trigger.source.kind === 'group_project' ? action.trigger.source.groupProjectId : undefined;
    return run.trigger.detail !== undefined && BOARD_DETAILS.has(run.trigger.detail) ? '' : undefined;
  }

  /** A run's cause the reader may not see: a board watcher on a board it can't read. */
  private hidesBoardCause(reader: ActionOwner, actionId: string): boolean {
    const action = this.host.action(actionId);
    return !!action && action.trigger.kind === 'event' && action.trigger.source.kind === 'group_project'
      && !this.readsBoard(reader, action.trigger.source.groupProjectId);
  }

  private turnDetail(agentIds: string[], failed = false, quick = false): string {
    const names = agentIds.slice(0, 20).map((id) => agentSubject(this.host.facts, id).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim().slice(0, 80));
    const more = agentIds.length > names.length ? ` and ${agentIds.length - names.length} more agents` : '';
    const what = quick ? 'Finished quick runs' : failed ? 'Failed turns' : 'Finished turns';
    return `${what}: ${names.join(', ')}${more}`;
  }

  private eventDetail(events: ActionRunEvent[]): string {
    const details = events.slice(0, 20).map((event) => event.detail.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim().slice(0, 80));
    return `Events: ${details.join('; ')}${events.length > details.length ? ` and ${events.length - details.length} more events` : ''}`;
  }

  // ── What an action may act on now ──

  /**
   * A board watch whose owner isn't the group itself and may not read the board now:
   * not a current member on the host, or group_project.read isn't Allow (#3672).
   * Group-owned Actions keep their own checks and their recorded refusals.
   */
  refusedBoardWatch(action: Action, trigger: ActionTrigger = action.trigger): boolean {
    return trigger.kind === 'event' && trigger.source.kind === 'group_project' && action.owner.kind !== 'group_project'
      && this.host.rights.checkSource(action.owner, trigger) !== null;
  }

  /** Authorize before any live condition or worktree read, including legacy persisted waits. */
  canReadProjectWait(action: Action, wait: PersistedWait): boolean {
    const agentId = wait.agentId ?? wait.sourceAgentId;
    return action.trigger.kind !== 'event' || action.trigger.source.kind !== 'project'
      || !agentId || this.canReadAgent(action.owner, agentId);
  }

  readableTurnAgent(action: Action, agentId: string): boolean {
    const facts = this.host.facts;
    if (!facts.agentExists(agentId) || agentId === this.host.subscriberOf(action.owner)) return false;
    if (agentId === facts.dispatcherAgentId?.() || facts.isDispatcherOwnedAgent?.(agentId)) return false;
    return this.canReadAgent(action.owner, agentId);
  }

  readableEvent(owner: ActionOwner, event: ActionRunEvent): boolean {
    if (event.source.kind === 'agent' && event.event !== 'agent.deleted' && !this.host.facts.agentExists(event.source.agentId)) return false;
    return this.host.rights.checkSource(owner, { kind: 'event', event: event.event, source: event.source }, this.deletionWitnesses.get(event)) === null;
  }

  deletionWitnessFor(trigger: ActionRunTrigger): RemoteDeletionWitness | undefined {
    const witness = this.deletionWitnesses.get(trigger);
    if (witness) return witness;
    for (const event of trigger.events ?? []) {
      const value = this.deletionWitnesses.get(event);
      if (value) return value;
    }
    return undefined;
  }

  /** Rebuild details from current rights, including after a queued handoff or an async step. */
  readableTurnTrigger(action: Action, trigger: ActionRunTrigger): ActionRunTrigger | null {
    if (trigger.sourceAgentId && !this.canReadAgent(action.owner, trigger.sourceAgentId)) return null;
    if (action.trigger.kind === 'event' && action.trigger.source.kind === 'agent' && parseAgentAddress(action.trigger.source.agentId).machine
      && this.host.rights.checkSource(action.owner, action.trigger, this.deletionWitnessFor(trigger))) return null;
    if (this.refusedBoardWatch(action)) return null;
    if (action.trigger.kind === 'event' && action.trigger.source.kind === 'device'
      && this.host.rights.checkSource(action.owner, action.trigger)) return null;
    if (trigger.events !== undefined) {
      if (this.host.rights.checkSource(action.owner, action.trigger, this.deletionWitnessFor(trigger))) return null;
      const events = trigger.events.filter((event) => this.readableEvent(action.owner, event));
      return events.length ? { ...trigger, events, detail: this.eventDetail(events) } : null;
    }
    if (trigger.kind !== 'event' || action.trigger.kind !== 'event' || action.trigger.source.kind !== 'any') return trigger;
    if (this.host.rights.checkSource(action.owner, action.trigger)) return null;
    const agentIds = (trigger.agentIds ?? []).filter((id) => this.readableTurnAgent(action, id));
    return agentIds.length ? { ...trigger, agentIds, detail: this.turnDetail(agentIds, action.trigger.event === 'agent.turn_failed', action.trigger.event === 'agent.quick_finished') } : null;
  }

  redactedTrigger(trigger: ActionRunTrigger): ActionRunTrigger {
    return {
      kind: trigger.kind, at: trigger.at,
      ...(trigger.device !== undefined && { device: null }),
      ...(trigger.events !== undefined ? { events: [] } : trigger.device === undefined ? { agentIds: [] } : {}),
    };
  }
}
