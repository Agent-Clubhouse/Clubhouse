import { describe, expect, it } from 'vitest';
import type { Action, ActionOwner, ActionStep, ActionTrigger } from '../../../shared/actions';
import type { EngineFacts } from './engine-ports';
import { SaveChecks } from './save-checks';

const lead = { kind: 'agent', agentId: 'lead' } as const;
const notify: ActionStep = { kind: 'notify', text: 'hi' };
const quick = { kind: 'quick', projectId: 'p1', prompt: 'go' } as unknown as ActionStep;
const onBoard = { kind: 'event', event: 'group_project.message_posted', source: { kind: 'group_project', groupProjectId: 'g1' } } as ActionTrigger;
const about = (agentId: string, event = 'agent.turn_ended') => ({ kind: 'event', event, source: { kind: 'agent', agentId } }) as ActionTrigger;

function setUp(over: { owners?: ActionOwner[]; max?: number | null; ceiling?: 'full_access' | 'none'; refuseStep?: string } = {}) {
  const asked: string[] = [];
  const checks = new SaveChecks({
    facts: {
      agentExists: (id: string) => id === 'lead', projectName: (id: string) => (id === 'p1' ? 'web' : undefined),
      canonicalAgentReference: (id: string) => id.toLowerCase(), remoteMessageTarget: (id: string) => id.endsWith('online'),
    } as unknown as EngineFacts,
    rights: {
      checkSource: () => { asked.push('source'); return null; },
      checkStep: () => { asked.push('step'); return over.refuseStep ?? null; },
      maxActions: () => (over.max === undefined ? 2 : over.max),
      ...(over.ceiling && { quickCeiling: () => over.ceiling }),
    },
    now: () => 0,
    list: () => (over.owners ?? []).map((owner) => ({ owner }) as Action),
  });
  return { checks, asked };
}

describe('SaveChecks', () => {
  it('puts every agent reference into its canonical form', () => {
    const valid = setUp().checks.validInput({ trigger: about('LEAD'), steps: [{ kind: 'message', agentId: 'LEAD', text: 'hi' }] });
    expect(valid.trigger).toMatchObject({ source: { agentId: 'lead' } });
    expect(valid.steps).toMatchObject([{ agentId: 'lead' }]);
  });

  it('counts only the owner\'s own actions against its limit', () => {
    const others: ActionOwner[] = [{ kind: 'agent', agentId: 'pm' }, { kind: 'group_project', groupProjectId: 'g1' }, { kind: 'dispatcher' }];
    expect(() => setUp({ owners: [...others, lead] }).checks.checkCount(lead)).not.toThrow();
    expect(() => setUp({ owners: [...others, lead, lead] }).checks.checkCount(lead)).toThrow('2 actions already');
    const boards: ActionOwner[] = [{ kind: 'group_project', groupProjectId: 'g1' }, { kind: 'group_project', groupProjectId: 'g2' }];
    expect(() => setUp({ owners: boards }).checks.checkCount(boards[0])).not.toThrow();
    expect(() => setUp({ owners: [lead, lead, lead], max: null }).checks.checkCount(lead)).not.toThrow();
  });

  it.each<[string, ActionTrigger, ActionStep[], string | null]>([
    ['an agent that is here', about('lead'), [notify], null],
    ['an agent that is gone', about('old'), [notify], 'agents it names'],
    ['a deleted agent, when it waits for that', about('old', 'agent.deleted'), [notify], null],
    ['a project that is gone', { kind: 'event', event: 'agent.turn_ended', source: { kind: 'project', projectId: 'p2' } } as ActionTrigger, [notify], 'projects it names'],
    ['a message to an agent that is gone', about('lead'), [{ kind: 'message', agentId: 'old', text: 'hi' } as ActionStep], 'agents it names'],
  ])('checks that targets exist: %s', (_label, trigger, steps, error) => {
    const check = () => setUp().checks.checkTargets(trigger, steps);
    if (error) expect(check).toThrow(error);
    else expect(check).not.toThrow();
  });

  it('asks about what it watches before what it does', () => {
    const { checks, asked } = setUp({ refuseStep: 'No access' });
    expect(() => checks.checkRights(lead, about('lead'), [notify, notify])).toThrow('No access');
    expect(asked).toEqual(['source', 'step']);
  });

  it('lets only a person change a person\'s watcher on a group board', () => {
    const { checks } = setUp();
    const user = { kind: 'user' } as const;
    expect(() => checks.checkPersonBoardAuthor(user, [about('lead'), onBoard], lead)).toThrow('Only a person');
    expect(() => checks.checkPersonBoardAuthor(user, [onBoard], user)).not.toThrow();
    expect(() => checks.checkPersonBoardAuthor(user, [about('lead')], lead)).not.toThrow();
    expect(() => checks.checkPersonBoardAuthor(lead, [onBoard], lead)).not.toThrow();
  });

  it('lets an author start quick agents for a group only with Full access of its own', () => {
    expect(() => setUp().checks.checkGroupAuthor(lead, [quick])).toThrow('cannot authorize');
    expect(() => setUp({ ceiling: 'none' }).checks.checkGroupAuthor(lead, [notify, quick])).toThrow('cannot authorize');
    expect(setUp({ ceiling: 'none' }).checks.checkGroupAuthor(lead, [notify])).toBe('none');
    expect(setUp({ ceiling: 'full_access' }).checks.checkGroupAuthor(lead, [quick])).toBe('full_access');
    expect(() => setUp({ ceiling: 'full_access', refuseStep: 'No quick agents' }).checks.checkGroupAuthor(lead, [quick])).toThrow('No quick agents');
  });
});
