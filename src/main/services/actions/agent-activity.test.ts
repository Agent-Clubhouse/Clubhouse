import { describe, expect, it } from 'vitest';
import type { Action, ActionEventKind } from '../../../shared/actions';
import type { AppEvent, AppEventInput } from '../app-event-bus';
import { AgentActivity } from './agent-activity';
import type { EngineFacts, PersistedWait } from './engine-ports';

function setUp(facts: Partial<EngineFacts> = {}) {
  const at = { now: 1000, started: true, canRead: true };
  const activity = new AgentActivity({
    facts: { agentExists: () => true, isRunning: () => true, agentName: () => 'Lead', repoOwner: () => ({}), projectIdForPath: () => undefined, ...facts } as unknown as EngineFacts,
    now: () => at.now, started: () => at.started, canReadAgent: () => at.canRead,
  });
  const note = (event: AppEventInput) => activity.note({ at: at.now, ...event } as AppEvent);
  return { activity, note, at };
}
const action = (event: ActionEventKind) => ({ trigger: { kind: 'event', event, source: { kind: 'any' } } }) as Action;
const wait = (over: Partial<PersistedWait> = {}): PersistedWait => ({ actionId: 'a', agentId: 'lead', startedAt: 500, dueAt: 2000, chain: [], detail: '', ...over });
const phone = { id: 'd', name: 'Phone', kind: 'phone' as const };
const holds = (event: ActionEventKind, facts: Partial<EngineFacts>, over?: Partial<PersistedWait>) => setUp(facts).activity.conditionHolds(action(event), wait(over));

describe('conditionHolds', () => {
  const member = { groupProjectId: 'g', memberAddress: 'm' };
  const project = { projectId: 'p', projectPath: '/p' };
  it.each<[string, ActionEventKind, Partial<EngineFacts>, Partial<PersistedWait>, boolean]>([
    ['a device still away', 'device.offline', { deviceOnline: () => false }, { device: phone }, true],
    ['a device whose presence is unknown', 'device.offline', { deviceOnline: (): undefined => undefined }, { device: phone }, false],
    ['a message still queued', 'agent.message_queued', { isMessageStillQueued: () => true }, { messageId: 'm' }, true],
    ['a message nobody can vouch for', 'agent.message_queued', { isMessageStillQueued: (): undefined => undefined }, { messageId: 'm' }, false],
    ['an agent created and still there', 'agent.created', {}, {}, true],
    ['a deleted agent that is back', 'agent.deleted', {}, {}, false],
    ['an idle agent that slept because it was idle', 'agent.idle', { isRunning: () => false, sleepReason: () => 'idle' }, {}, true],
    ['an idle agent asleep for a reason not known', 'agent.idle', { isRunning: () => false }, {}, false],
    ['someone who joined and is still a member', 'group_project.member_joined', { isGroupMember: () => true }, member, true],
    ['someone who joined and left again', 'group_project.member_joined', { isGroupMember: () => false }, member, false],
    ['someone who left and came back', 'group_project.member_left', { isGroupMember: () => true }, member, false],
    ['a membership that can\'t be told', 'group_project.member_left', { isGroupMember: (): undefined => undefined }, member, true],
    ['a wait saved before members were named', 'group_project.member_left', { isGroupMember: () => true }, {}, true],
    ['a removed project whose folder is back under a new id', 'project.removed', { projectExists: () => false, projectIdForPath: () => 'new' }, project, false],
    ['a removed project', 'project.removed', { projectExists: () => false }, project, true],
    ['something that happened and stays so', 'git.commit', {}, {}, true],
  ])('for %s', (_label, event, facts, over, expected) => {
    expect(holds(event, facts, over)).toBe(expected);
  });

  it('ends an idle wait on a turn that started after it', () => {
    const { activity, note, at } = setUp();
    expect(activity.conditionHolds(action('agent.idle'), wait())).toBe(true);
    at.now = 600;
    note({ type: 'turn.started', agentId: 'lead', via: 'chat' });
    expect(activity.conditionHolds(action('agent.idle'), wait())).toBe(false);
  });
});

describe('keepsFirstDeadline', () => {
  const occ = (kind: ActionEventKind) => ({ kind, subject: 'x' });
  it('keeps it while a reported sleep has held since before the wait, and not after a wake in between', () => {
    const { activity, note, at } = setUp({ isRunning: () => false });
    const keeps = () => activity.keepsFirstDeadline(action('agent.slept'), wait(), occ('agent.slept'));
    expect(keeps()).toBe(false);
    at.now = 400;
    note({ type: 'agent.asleep', agentId: 'lead' });
    expect(keeps()).toBe(true);
    at.now = 700;
    note({ type: 'agent.asleep', agentId: 'lead' });
    expect(keeps()).toBe(true);
    note({ type: 'agent.awake', agentId: 'lead' });
    note({ type: 'agent.asleep', agentId: 'lead' });
    expect(keeps()).toBe(false);
  });

  it('counts a state found on arming from then, unless an event already said', () => {
    const { activity, note, at } = setUp({ isRunning: () => false });
    const keeps = (startedAt: number) => activity.keepsFirstDeadline(action('agent.slept'), wait({ startedAt }), occ('agent.slept'));
    at.now = 500;
    activity.noteHeld('agent.slept', 'lead');
    expect([keeps(499), keeps(500)]).toEqual([false, true]);
    at.now = 900;
    activity.noteHeld('agent.slept', 'lead');
    expect(keeps(500)).toBe(true);
    note({ type: 'agent.awake', agentId: 'lead' });
    activity.noteHeld('agent.slept', 'lead');
    expect(keeps(2000)).toBe(false);
  });

  it('restarts on finished work but not on a turn start, and always on something that just happens', () => {
    const { activity } = setUp();
    const keeps = (kind: ActionEventKind, progress?: boolean) => activity.keepsFirstDeadline(action(kind), wait(), { ...occ(kind), progress });
    expect([keeps('agent.no_progress', false), keeps('agent.no_progress', true), keeps('git.commit'), keeps('agent.turn_ended')]).toEqual([true, false, false, false]);
  });
});

describe('alert text', () => {
  const quiet = (activity: AgentActivity, event: ActionEventKind) =>
    activity.quietSummary('lead', { kind: 'event', event, source: { kind: 'any' }, delayMinutes: 5 }, 1000);

  it('says how long it has been quiet, and counts a commit only for no progress', () => {
    const { activity, note, at } = setUp({ repoOwner: () => ({ agentId: 'lead' }) });
    note({ type: 'turn.ended', agentId: 'lead', via: 'chat', outcome: 'completed' });
    note({ type: 'git.commit', repoPath: '/p', branch: 'main' });
    at.now = 1000 + 60_000;
    expect(quiet(activity, 'agent.idle')).toBe('Lead (lead) has been quiet for 6m (idle; trigger: agent.idle). Last observed: turn.ended.');
    expect(quiet(activity, 'agent.no_progress')).toBe('Lead (lead) has been quiet for 6m (no progress; trigger: agent.no_progress). Last observed: git.commit.');
    activity.clear();
    expect(quiet(activity, 'agent.idle')).toBe('Lead (lead) has been quiet for 6m (idle; trigger: agent.idle).');
  });

  const question = { questions: [{ prompt: 'Which one?', options: [{ label: 'A' }, { label: 'B' }] }] };
  async function asked(over: Partial<EngineFacts> = {}) {
    const test = setUp({ isWaiting: () => true, ...over });
    test.note({ type: 'agent.waiting', agentId: 'lead', via: 'chat', reason: 'question', pendingQuestion: question } as unknown as AppEventInput);
    return { ...test, summary: await test.activity.stallSummary({ kind: 'user' }, 'lead', 'Quiet.') };
  }

  it('adds the open question, and withdraws it once it is answered, unreadable, or the engine stops', async () => {
    const first = await asked();
    expect(first.summary.summary).toBe('Quiet. Pending question: Which one? Options: A | B');
    expect(first.summary.admission?.()).toBe(true);
    first.at.canRead = false;
    expect(first.summary.admission?.()).toBe(false);
    first.at.canRead = true;
    first.at.started = false;
    expect(first.summary.admission?.()).toBe(false);
    first.at.started = true;
    first.note({ type: 'turn.ended', agentId: 'lead', via: 'chat', outcome: 'completed' });
    expect(first.summary.admission?.()).toBe(false);
  });

  it('says only that it is quiet when nothing waits or its own check has lapsed, and falls back to the event when the transcript fails', async () => {
    expect((await asked({ isWaiting: () => false })).summary).toEqual({ summary: 'Quiet.' });
    expect((await asked({ stallAdmission: () => () => false })).summary).toEqual({ summary: 'Quiet.' });
    expect((await asked({ pendingStallSummary: () => Promise.reject(new Error('unreadable')) })).summary.summary).toContain('Which one?');
  });
});
