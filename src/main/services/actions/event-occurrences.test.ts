import { describe, expect, it } from 'vitest';
import type { EventTrigger } from '../../../shared/actions';
import type { AppEvent, AppEventInput } from '../app-event-bus';
import type { EngineFacts } from './engine-ports';
import { matchesSource, occurrenceDetail, occurrencesFor, recheckFields, type Occurrence } from './event-occurrences';

const names: Record<string, string> = { lead: 'release-lead', pm: 'pm' };
const facts = {
  agentExists: (id: string) => id in names,
  isRunning: (id: string) => id === 'lead',
  agentName: (id: string) => names[id],
  agentProjectId: () => 'p1',
  projectName: (id: string) => (id === 'p1' ? 'web' : undefined),
  projectIdForPath: (path: string) => (path === '/p1' ? 'p1' : undefined),
  repoOwner: (repo: string) => repo === '/p1' ? { projectId: 'p1' } : repo === '/p1/lead' ? { projectId: 'p1', agentId: 'lead' } : {},
} as unknown as EngineFacts;

const occ = (event: AppEventInput) => occurrencesFor({ at: 1, ...event } as AppEvent, facts);
/** "kind: what history says", with the agent a source would match on. */
const shown = (event: AppEventInput) => occ(event).map((o) => `${o.kind} [${o.agentId ?? o.projectId ?? o.groupProjectId ?? '-'}] ${occurrenceDetail(o)}`);
const phone = { id: 'Phone-1', name: 'My phone', kind: 'phone' as const };

describe('occurrencesFor', () => {
  it.each<[string, AppEventInput, string[]]>([
    ['a running agent woke', { type: 'agent.awake', agentId: 'lead' }, ['agent.woke [lead] release-lead', 'agent.no_progress [lead] release-lead']],
    ['an agent that is not running yet woke', { type: 'agent.awake', agentId: 'pm' }, ['agent.woke [pm] pm']],
    ['an agent slept', { type: 'agent.asleep', agentId: 'lead' }, ['agent.slept [lead] release-lead']],
    ['a deleted agent, by the name it had', { type: 'agent.deleted', agentId: 'gone', name: 'old', projectPath: '/p1' }, ['agent.deleted [gone] old']],
    ['a turn started', { type: 'turn.started', agentId: 'lead', via: 'chat' }, ['agent.no_progress [lead] release-lead']],
    ['a turn ended', { type: 'turn.ended', agentId: 'pm', via: 'chat', outcome: 'completed' }, ['agent.turn_ended [pm] pm', 'agent.idle [pm] pm']],
    ['a turn failed', { type: 'turn.ended', agentId: 'lead', via: 'chat', outcome: 'failed' },
      ['agent.turn_ended [lead] release-lead', 'agent.idle [lead] release-lead', 'agent.no_progress [lead] release-lead', 'agent.turn_failed [lead] release-lead']],
    ['a helper finished, about its parent', { type: 'helper.finished', agentId: 'gone', parentAgentId: 'pm', projectPath: '/p1' }, ['helper.finished [pm] pm']],
    ['a post on a board', { type: 'group_project.message_posted', groupProjectId: 'g1', topic: 'general' }, ['group_project.message_posted [g1] A group project', 'group_project.board_idle [g1] A group project']],
    ['a commit in an agent worktree', { type: 'git.commit', repoPath: '/p1/lead', branch: 'fix' }, ['git.commit [lead] release-lead’s worktree', 'agent.no_progress [lead] release-lead']],
    ['a commit in a project folder by an agent', { type: 'git.commit', repoPath: '/p1', branch: 'fix', agentId: 'lead' }, ['git.commit [p1] web', 'agent.no_progress [lead] release-lead']],
    ['a commit in a folder nobody owns, by an agent', { type: 'git.commit', repoPath: '/x', branch: 'fix', agentId: 'lead' }, ['agent.no_progress [lead] release-lead']],
    ['a branch switch by an agent is no progress of its own', { type: 'git.branch_switched', repoPath: '/p1', branch: 'fix', agentId: 'lead' }, ['git.branch_switched [p1] web']],
    ['a project added', { type: 'project.added', projectId: 'p9', projectPath: '/p9' }, ['project.added [p9] A project']],
    ['a device', { type: 'device.offline', device: phone }, ['device.offline [-] My phone']],
    ['nothing a trigger waits for', { type: 'actions.changed' }, []],
  ])('reads %s', (_label, event, expected) => {
    const got = shown(event);
    expect(got).toHaveLength(expected.length);
    got.forEach((line, i) => expect(line.startsWith(expected[i])).toBe(true));
  });

  it.each<AppEventInput>([
    { type: 'agent.awake', agentId: 'gone' }, { type: 'agent.asleep', agentId: 'gone' }, { type: 'turn.started', agentId: 'gone', via: 'chat' },
    { type: 'turn.ended', agentId: 'gone', via: 'chat', outcome: 'failed' }, { type: 'agent.compacted', agentId: 'gone' },
    { type: 'agent.error', agentId: 'gone', via: 'hook', message: 'x' }, { type: 'helper.finished', agentId: 'lead', parentAgentId: 'gone', projectPath: '/p1' },
  ])('says nothing about an agent that is gone ($type)', (event) => {
    expect(occ(event)).toEqual([]);
  });

  it('counts a finished turn and a commit as progress, and a start or a wake as none', () => {
    const progress = (event: AppEventInput) => occ(event).find((o) => o.kind === 'agent.no_progress')?.progress;
    expect(progress({ type: 'turn.ended', agentId: 'lead', via: 'chat', outcome: 'completed' })).toBe(true);
    expect(progress({ type: 'git.commit', repoPath: '/p1/lead', branch: 'fix' })).toBe(true);
    expect(progress({ type: 'turn.started', agentId: 'lead', via: 'chat' })).toBe(false);
    expect(progress({ type: 'agent.awake', agentId: 'lead' })).toBe(false);
  });

  it('names one branch, or says there were many', () => {
    expect(shown({ type: 'git.remote_updated', repoPath: '/p1', branch: 'main', remote: 'origin' })[0]).toMatch(/ \(main\)$/);
    expect(shown({ type: 'git.remote_updated', repoPath: '/p1', branch: '*', remote: 'origin' })[0]).toMatch(/ \(many branches\)$/);
  });
});

describe('matchesSource', () => {
  const on = (source: EventTrigger['source'], over: Partial<EventTrigger> = {}) => ({ kind: 'event', event: 'agent.idle', source, ...over }) as EventTrigger;
  const agent: Occurrence = { kind: 'agent.idle', agentId: 'lead', projectId: 'p1', subject: 'x' };
  const device: Occurrence = { kind: 'device.offline', device: phone, subject: 'x' };
  const post: Occurrence = { kind: 'group_project.message_posted', groupProjectId: 'g1', topic: 'general', subject: 'x' };
  it.each<[string, EventTrigger, Occurrence, boolean]>([
    ['the agent', on({ kind: 'agent', agentId: 'lead' }), agent, true],
    ['another agent', on({ kind: 'agent', agentId: 'pm' }), agent, false],
    ['its project', on({ kind: 'project', projectId: 'p1' }), agent, true],
    ['another project', on({ kind: 'project', projectId: 'p2' }), agent, false],
    ['any agent', on({ kind: 'any' }), agent, true],
    ['any agent, for something about no agent', on({ kind: 'any' }), post, false],
    ['the board', on({ kind: 'group_project', groupProjectId: 'g1' }), post, true],
    ['another topic of the board', on({ kind: 'group_project', groupProjectId: 'g1', topic: 'release' }), post, false],
    ['the device, whatever the case of its id', on({ kind: 'device', deviceId: 'PHONE-1' }), device, true],
    ['another kind of device', on({ kind: 'device', deviceKind: 'computer' }), device, false],
    ['a device, for something about an agent', on({ kind: 'device' }), agent, false],
    ['one branch, when it moved', on({ kind: 'agent', agentId: 'lead' }, { branch: 'main' }), { ...agent, branch: 'main' }, true],
    ['one branch, when many moved', on({ kind: 'agent', agentId: 'lead' }, { branch: 'main' }), { ...agent, branch: '*' }, false],
  ])('for %s: %#', (_label, trigger, occurrence, expected) => {
    expect(matchesSource(trigger, occurrence)).toBe(expected);
  });
});

describe('recheckFields', () => {
  const all = { subject: 'x', groupProjectId: 'g1', memberAddress: 'm', projectId: 'p1', projectPath: '/p1', repoPath: '/p1', branch: 'main' };
  it('keeps only what the re-check of that kind reads', () => {
    expect(recheckFields('group_project.member_left', { kind: 'group_project.member_left', ...all })).toEqual({ groupProjectId: 'g1', memberAddress: 'm' });
    expect(recheckFields('project.removed', { kind: 'project.removed', ...all })).toEqual({ projectId: 'p1', projectPath: '/p1' });
    expect(recheckFields('git.branch_switched', { kind: 'git.branch_switched', ...all })).toEqual({ repoPath: '/p1', branch: 'main' });
    expect(recheckFields('git.commit', { kind: 'git.commit', ...all })).toEqual({});
  });
  it('records no branch when many moved, and no member when none is named', () => {
    expect(recheckFields('git.branch_switched', { kind: 'git.branch_switched', ...all, branch: '*' })).toEqual({});
    expect(recheckFields('group_project.member_left', { kind: 'group_project.member_left', ...all, memberAddress: undefined })).toEqual({});
  });
});
