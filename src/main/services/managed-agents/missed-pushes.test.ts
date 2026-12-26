import { describe, expect, it } from 'vitest';
import { forgetTemplateMisses, readMissedPushes, replaceMissed, type MissedPush } from './missed-pushes';

const target = { projectPath: '/work', agentId: 'one' };
const human: MissedPush = { ...target, changes: [{ part: 'block', id: 'guide', add: true }] };
const agent: MissedPush = { ...target, byAgent: true, changes: [{ part: 'skill', id: 'lint', add: false }] };

describe('replaceMissed', () => {
  it('replaces only agent-authored misses on an agent push, appending retries after untouched entries', () => {
    const other = { ...agent, agentId: 'two' };
    const retry: MissedPush = { ...agent, changes: [{ key: 'model', from: 'x', value: 'y' }] };
    const state = { unapplied: { editor: [agent, human, other], reviewer: [agent] } };

    replaceMissed(state, 'editor', [target], true, [retry]);

    expect(state.unapplied).toStrictEqual({ editor: [human, other, retry], reviewer: [agent] });
  });

  it('clears both sources on a human push only where both project and agent match', () => {
    const otherProject = { ...agent, projectPath: '/elsewhere' };
    const otherAgent = { ...human, agentId: 'two' };
    const state = { unapplied: { editor: [human, otherProject, agent, otherAgent] } };

    replaceMissed(state, 'editor', [target], false);

    expect(state.unapplied).toStrictEqual({ editor: [otherProject, otherAgent] });
  });

  it('stores and clears a batch of targets without losing a sibling template', () => {
    const state = {};
    const second = { ...agent, agentId: 'two' };
    const batch = [human, second];
    replaceMissed(state, 'editor', batch, false, batch);
    replaceMissed(state, 'reviewer', [target], false, [agent]);
    expect(state).toStrictEqual({ unapplied: { editor: batch, reviewer: [agent] } });
    replaceMissed(state, 'editor', batch, false);
    expect(state).toStrictEqual({ unapplied: { reviewer: [agent] } });
    replaceMissed(state, 'reviewer', [target], true);
    expect(state).toStrictEqual({});
  });
});

describe('forgetTemplateMisses', () => {
  it('prunes only the forgotten template until none remain, then tolerates another removal', () => {
    const state = { unapplied: { editor: [human], reviewer: [agent] } };
    forgetTemplateMisses(state, 'reviewer');
    expect(state).toStrictEqual({ unapplied: { editor: [human] } });
    forgetTemplateMisses(state, 'editor');
    expect(state).toStrictEqual({});
    forgetTemplateMisses(state, 'editor');
    expect(state).toStrictEqual({});
  });
});

describe('readMissedPushes', () => {
  it('requires a record of lists and skips broken entries and templates with no usable changes', () => {
    const empty: MissedPush = { ...target, changes: [] };
    expect(readMissedPushes(null)).toStrictEqual({});
    expect(readMissedPushes([[human]])).toStrictEqual({});
    expect(readMissedPushes({
      singleton: human,
      empty: [empty, { ...target, changes: [null, {}] }],
      editor: [null, { ...agent, agentId: 1 }, { ...human, projectPath: false }, { ...target, changes: {} }, agent],
    })).toStrictEqual({ editor: [agent] });
  });

  it('keeps valid part operations and falsy setting values in push order', () => {
    const changes: MissedPush['changes'] = [
      ...human.changes, ...agent.changes, { part: 'mcp', id: 'tools', add: true },
      { key: 'effort', from: 'high', value: null },
      { key: 'auto', from: 'on', value: false },
      { key: 'limit', from: '5', value: 0 },
    ];
    const invalid = [
      { part: 'plugin', id: 'p', add: true }, { part: 'block', id: 1, add: true },
      { part: 'skill', id: 's', add: 'yes' }, { key: 'model', from: 'x' },
      { key: 1, from: 'x', value: 'y' }, { key: 'model', from: 1, value: 'y' },
    ];
    expect(readMissedPushes({ editor: [{ ...target, changes: [...invalid, ...changes] }] }))
      .toStrictEqual({ editor: [{ ...target, changes }] });
  });

  it('keeps only explicit agent provenance and normalized grants, omitting empty grants', () => {
    const grant = { action: 'agent.read', target: { kind: 'connected' }, mode: 'off' };
    const fixed = { action: 'agent.message', target: { kind: 'parent' }, mode: 'off' };
    expect(readMissedPushes({ editor: [
      { ...human, byAgent: 'true', grants: [fixed, { ...grant, mode: null }], extra: 'ignored' },
      { ...agent, grants: [null, { ...grant, mode: 'ask' }, { ...grant, by: 'self' }] },
    ] })).toStrictEqual({ editor: [human, { ...agent, grants: [grant] }] });
  });
});
