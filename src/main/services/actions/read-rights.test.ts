import { describe, expect, it } from 'vitest';
import type { Action, ActionOwner, ActionRun, ActionTrigger } from '../../../shared/actions';
import type { EngineFacts } from './engine-ports';
import { ReadRights } from './read-rights';

const user = { kind: 'user' } as const;
const pm = { kind: 'agent', agentId: 'pm' } as const;
const dispatcher = { kind: 'dispatcher' } as const;

/** Rights where an owner may watch only the sources named: `agent:lead`, `board:g1`, `any`, `device`. */
function setUp(allowed: string[] = [], actions: Action[] = []) {
  const key = (t: ActionTrigger) => t.kind !== 'event' ? 'none' : t.source.kind === 'agent' ? `agent:${t.source.agentId}`
    : t.source.kind === 'group_project' ? `board:${t.source.groupProjectId}` : t.source.kind;
  const gone = new Set<string>();
  const proofs: unknown[] = [];
  const reads = new ReadRights({
    facts: {
      agentExists: (id: string) => !gone.has(id), agentName: (id: string) => id.toUpperCase(),
      dispatcherAgentId: () => 'navi', isDispatcherOwnedAgent: (id: string) => id === 'navi-helper',
    } as unknown as EngineFacts,
    rights: {
      checkStep: () => null, maxActions: () => null,
      checkSource: (owner: ActionOwner, trigger, proof) => {
        proofs.push(proof);
        return owner.kind === 'user' || allowed.includes(key(trigger)) ? null : 'No access';
      },
    },
    action: (id) => actions.find((a) => a.id === id),
    subscriberOf: (owner) => (owner.kind === 'agent' ? owner.agentId : undefined),
  });
  return { reads, gone, proofs };
}

const run = (over: Partial<ActionRun> = {}): ActionRun => ({
  id: 'r1', actionId: 'a1', owner: user, trigger: { kind: 'manual', at: 5 }, chain: [], startedAt: 10, outcome: 'done', steps: [], ...over,
});
const step = (agentId?: string) => ({ kind: 'message' as const, outcome: 'done' as const, detail: `to ${agentId}`, ...(agentId && { agentId }) });
const watching = (trigger: Partial<Extract<ActionTrigger, { kind: 'event' }>>, over: Partial<Action> = {}) =>
  ({ id: 'w1', owner: pm, trigger: { kind: 'event', event: 'agent.turn_ended', ...trigger }, ...over }) as Action;

describe('visibleRuns', () => {
  it('shows a secret hand-off receipt only to a person', () => {
    const { reads } = setUp(['any', 'device']);
    const receipt = run({ externalSource: 'handoff_secret' });
    expect(reads.visibleRuns(user, [receipt])).toEqual([receipt]);
    expect([pm, dispatcher].flatMap((reader) => reads.visibleRuns(reader, [receipt]))).toEqual([]);
  });

  it('shows another agent\'s message receipt to a person and the Dispatcher, not to an agent', () => {
    const { reads } = setUp();
    const mine = run({ externalSource: 'annex_delivery', owner: pm });
    const theirs = run({ externalSource: 'annex_delivery', owner: { kind: 'agent', agentId: 'lead' } });
    expect(reads.visibleRuns(pm, [mine, theirs])).toEqual([mine]);
    expect(reads.visibleRuns(dispatcher, [mine, theirs])).toEqual([mine, theirs]);
    expect(reads.visibleRuns(user, [mine, theirs])).toEqual([mine, theirs]);
  });

  it('leaves agents the reader may not read out of a grouped run, with their steps, its causes and its reason', () => {
    const { reads } = setUp(['any', 'agent:lead']);
    const stored = run({ trigger: { kind: 'event', at: 5, agentIds: ['lead', 'other'], detail: 'Failed turns: LEAD, OTHER' }, steps: [step('lead'), step('other'), step()], chain: ['cause'], reason: 'About other' });
    const [seen] = reads.visibleRuns(pm, [stored]);
    expect(seen).toEqual({ ...stored, reason: undefined, chain: [], steps: [step('lead'), step()], trigger: { kind: 'event', at: 10, agentIds: ['lead'], detail: 'Failed turns: LEAD' } });
    expect('reason' in seen).toBe(false);
    // Whoever may watch agents' activity, but none of these agents, gets nothing.
    expect(setUp(['any']).reads.visibleRuns(pm, [stored])).toEqual([]);
    expect(stored.trigger.agentIds).toEqual(['lead', 'other']);
  });

  it('hides grouped turns from a reader without the activity grant, whichever agents it may read', () => {
    const { reads } = setUp(['agent:lead']);
    expect(reads.visibleRuns(pm, [run({ trigger: { kind: 'event', at: 5, agentIds: ['lead'] } })])).toEqual([]);
  });

  it('shows a redacted run only to a person, without steps for agents that are gone', () => {
    const { reads, gone } = setUp(['any', 'agent:lead']);
    gone.add('old');
    const redacted = run({ trigger: { kind: 'manual', at: 5, agentIds: [] }, steps: [step('lead'), step('old')] });
    expect(reads.visibleRuns(user, [redacted])[0].steps).toEqual([step('lead')]);
    expect(reads.visibleRuns(pm, [redacted])).toEqual([]);
  });

  it('takes a board run for unreadable once its action is gone, and leaves out a cause on a hidden board', () => {
    const board = watching({ event: 'group_project.message_posted', source: { kind: 'group_project', groupProjectId: 'g1' } });
    const posted = { kind: 'event' as const, at: 5, detail: 'A group project gets a message' };
    const onBoard = run({ actionId: 'w1', trigger: posted });
    const caused = run({ chain: ['w1', 'other'] });
    const allowed = setUp(['board:g1'], [board]).reads;
    expect(allowed.visibleRuns(pm, [onBoard, caused])).toEqual([onBoard, caused]);
    // Its action is gone, so nothing says which board it was: hidden even from who may read g1.
    const deleted = setUp(['board:g1']).reads;
    expect(deleted.visibleRuns(pm, [onBoard])).toEqual([]);
    expect(deleted.visibleRuns(user, [onBoard])).toEqual([onBoard]);
    const refused = setUp([], [board]).reads;
    expect(refused.visibleRuns(pm, [onBoard, caused])).toEqual([{ ...caused, chain: ['other'] }]);
    expect(refused.visibleRuns(user, [onBoard, caused])).toEqual([onBoard, caused]);
  });
});


describe('what an action may act on now', () => {
  it('never counts its own subscriber, the Dispatcher or the Dispatcher\'s helpers among readable agents', () => {
    const { reads, gone } = setUp(['agent:pm', 'agent:lead', 'agent:navi', 'agent:navi-helper', 'agent:old']);
    gone.add('old');
    const action = watching({ source: { kind: 'any' } });
    expect(['pm', 'lead', 'navi', 'navi-helper', 'old', 'unreadable'].filter((id) => reads.readableTurnAgent(action, id))).toEqual(['lead']);
  });

  it('refuses a board watch its owner may not read, but leaves a group its own watch', () => {
    const { reads } = setUp();
    const source = { kind: 'group_project', groupProjectId: 'g1' } as const;
    expect(reads.refusedBoardWatch(watching({ source }))).toBe(true);
    expect(reads.refusedBoardWatch(watching({ source }, { owner: { kind: 'group_project', groupProjectId: 'g1' } }))).toBe(false);
    expect(reads.refusedBoardWatch(watching({ source: { kind: 'any' } }))).toBe(false);
  });

  it('checks an event about a deleted remote agent with the proof kept for it, on its own or in a group', () => {
    const { reads, proofs } = setUp(['agent:remote']);
    const proof = { target: 'remote' } as unknown as Parameters<typeof reads.witness>[1];
    const event = { at: 1, event: 'agent.deleted', source: { kind: 'agent', agentId: 'remote' }, detail: 'x' } as const;
    reads.witness(event, proof);
    expect(reads.readableEvent(pm, event)).toBe(true);
    expect(proofs.pop()).toBe(proof);
    const trigger = { kind: 'event', at: 1, events: [event] } as const;
    expect(reads.deletionWitnessFor({ ...trigger, events: [event] })).toBe(proof);
    expect(reads.deletionWitnessFor({ kind: 'event', at: 1 })).toBeUndefined();
  });

  it.each([
    [{ kind: 'event', at: 5, detail: 'secret', sourceAgentId: 'lead' }, { kind: 'event', at: 5, agentIds: [] }],
    [{ kind: 'event', at: 5, detail: 'secret', events: [{ detail: 'secret' }] }, { kind: 'event', at: 5, events: [] }],
    [{ kind: 'event', at: 5, detail: 'secret', device: { id: 'd', name: 'secret', kind: 'phone' } }, { kind: 'event', at: 5, device: null }],
  ])('redacts a trigger to when and what kind', (trigger, expected) => {
    expect(setUp().reads.redactedTrigger(trigger as Parameters<ReadRights['redactedTrigger']>[0])).toEqual(expected);
  });
});
