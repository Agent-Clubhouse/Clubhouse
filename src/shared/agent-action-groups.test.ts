import { describe, expect, it } from 'vitest';
import type { Action, ActionEventSource, EventTrigger } from './actions';
import {
  ACTION_OUTCOMES,
  ACTION_RELATIONSHIPS,
  agentActionGroups,
  isActionLastRun,
  isActionRunTime,
  isRemoteActionRow,
} from './agent-action-groups';

function action(id: string, fields: Partial<Action>): Action {
  return {
    id, name: id, enabled: true, overlap: 'skip', owner: { kind: 'user' },
    trigger: { kind: 'once', at: 1 }, steps: [{ kind: 'notify', text: 'hello' }],
    createdAt: 0, updatedAt: 0, ...fields,
  };
}

function event(source: ActionEventSource): EventTrigger {
  return { kind: 'event', event: 'agent.turn_ended', source };
}

describe('agentActionGroups', () => {
  const agentId = 'agent-1';
  const projectId = 'project-1';
  const quick = { kind: 'quick', projectId, prompt: 'check' } as const;
  const agent = { kind: 'agent', agentId } as const;

  it('keeps list order and lets one action appear once in each applicable group', () => {
    const all = action('all', {
      steps: [{ kind: 'wake', agentId }, { kind: 'message', agentId, text: 'hi' }],
      trigger: event(agent), owner: agent,
    });
    const targeted = action('quick', { steps: [{ ...quick, worktreeAgentId: agentId }] });
    const project = action('project', { trigger: event({ kind: 'project', projectId }) });
    const owned = action('owned', { owner: agent, enabled: false });
    expect(agentActionGroups([owned, targeted, all, project], agentId, projectId)).toStrictEqual({
      targeting: [targeted, all], triggeredBy: [all, project], owned: [owned, all],
    });
  });

  it('matches later steps but ignores other agents and project-root quick steps', () => {
    const other = { kind: 'agent', agentId: 'other' } as const;
    const later = action('later', {
      steps: [{ kind: 'wake', agentId: 'other' }, { kind: 'sleep', agentId }],
    });
    const unrelated = action('unrelated', {
      steps: [quick, { ...quick, worktreeAgentId: 'other' }, { kind: 'wake', agentId: 'other' }],
      trigger: event(other), owner: other,
    });
    const otherProject = action('elsewhere', { trigger: event({ kind: 'project', projectId: 'other' }) });
    expect(agentActionGroups([unrelated, later, otherProject], agentId, projectId)).toStrictEqual({
      targeting: [later], triggeredBy: [], owned: [],
    });
  });

  it('ignores unrelated source and owner kinds even when they carry matching IDs', () => {
    const source = { kind: 'any', agentId, projectId } as const;
    const owner = { kind: 'user', agentId } as const;
    const unrelated = action('unrelated', { trigger: event(source), owner });
    const once = { kind: 'once', at: 1, source: agent } as const;
    const scheduled = action('scheduled', { trigger: once });
    expect(agentActionGroups([unrelated, scheduled], agentId, projectId)).toStrictEqual({
      targeting: [], triggeredBy: [], owned: [],
    });
  });

  it.each(['', undefined])('requires a nonempty project ID for project events (%s)', selected => {
    const direct = action('direct', { trigger: event(agent) });
    const project = action('project', { trigger: event({ kind: 'project', projectId: '' }) });
    expect(agentActionGroups([project, direct], agentId, selected).triggeredBy).toStrictEqual([direct]);
  });
});

describe('remote action records', () => {
  const maxDate = 8_640_000_000_000_000;
  const row = { group: 'targeting', enabled: false, description: 'Wake agent' };

  it('accepts each relationship and outcome in its wire spelling', () => {
    const groups = ['owned', 'targeting', 'triggered-by', 'dispatcher'];
    const outcomes = ['running', 'done', 'failed', 'cancelled', 'skipped', 'throttled', 'expired', 'uncertain'];
    expect(ACTION_RELATIONSHIPS).toStrictEqual(groups);
    expect(ACTION_OUTCOMES).toStrictEqual(outcomes);
    for (const group of groups) expect(isRemoteActionRow({ ...row, group })).toBe(true);
    for (const outcome of outcomes) expect(isActionLastRun({ outcome })).toBe(true);
  });

  it('accepts nonnegative integer timestamps only within the Date range', () => {
    expect(isActionRunTime(0)).toBe(true);
    expect(isActionRunTime(maxDate)).toBe(true);
    expect(Number.isSafeInteger(maxDate + 1)).toBe(true);
    for (const invalid of [maxDate + 1, -1, 1.5, NaN, Infinity, '1', null]) {
      expect(isActionRunTime(invalid)).toBe(false);
    }
  });

  it('requires a known outcome and validates the optional start time in a closed record', () => {
    expect(isActionLastRun({ outcome: 'done', startedAt: maxDate })).toBe(true);
    expect(isActionLastRun({ outcome: 'done', startedAt: maxDate + 1 })).toBe(false);
    expect(isActionLastRun({ outcome: 'done', startedAt: null })).toBe(false);
    expect(isActionLastRun({ outcome: 'done', endedAt: 2 })).toBe(false);
    expect(isActionLastRun({ outcome: 'success' })).toBe(false);
    expect(isActionLastRun({ startedAt: 1 })).toBe(false);
  });

  it('checks group, enabled, description and the nested last run, rejecting extra fields', () => {
    expect(isRemoteActionRow({ ...row, enabled: true, lastRun: { outcome: 'running', startedAt: 0 } })).toBe(true);
    expect(isRemoteActionRow({ ...row, description: '' })).toBe(true);
    expect(isRemoteActionRow({ ...row, description: 'x'.repeat(2048) })).toBe(true);
    expect(isRemoteActionRow({ ...row, description: 'x'.repeat(2049) })).toBe(false);
    expect(isRemoteActionRow({ ...row, group: 'triggeredBy' })).toBe(false);
    expect(isRemoteActionRow({ ...row, enabled: 1 })).toBe(false);
    expect(isRemoteActionRow({ group: row.group, description: row.description })).toBe(false);
    expect(isRemoteActionRow({ group: row.group, enabled: row.enabled })).toBe(false);
    expect(isRemoteActionRow({ enabled: row.enabled, description: row.description })).toBe(false);
    expect(isRemoteActionRow({ ...row, lastRun: { outcome: 'done', extra: true } })).toBe(false);
    expect(isRemoteActionRow({ ...row, lastRun: null })).toBe(false);
    expect(isRemoteActionRow({ ...row, extra: true })).toBe(false);
  });
});
