import { describe, expect, it, vi } from 'vitest';
import type { ManagedTemplate, ManagedTemplateChange, ManagedTemplateSettings } from '../../../shared/managed-agents-types';
import type { DurableAgentConfig } from '../../../shared/types';
import { getAgentGrantChanges } from '../agent-grants-store';
import type { MissedPush } from './missed-pushes';
import { describeSkipped, diffTemplates, planAgentPush, withEffortFollowingModel, withPushed } from './template-push';
import { labelerFor, settingsOf } from './template-settings';

vi.mock('../agent-grants-store', () => ({ getAgentGrantChanges: vi.fn() }));
vi.mock('../free-agent-settings', () => ({ agentAccess: (agent: DurableAgentConfig) => agent.access ?? 'ask', getDefaultAccess: () => 'ask', getPermissionMode: () => 'auto' }));

type Edited = Pick<ManagedTemplate, 'setup' | 'settings'>;
const template = (settings: ManagedTemplateSettings = {}, blocks: string[] = ['a']): Edited =>
  ({ setup: { version: 1, blocks, skills: [], mcps: [], updatedAt: '' }, settings }) as unknown as Edited;
const agent = (over: Partial<DurableAgentConfig> = {}, blocks: string[] = ['a']) =>
  ({ id: 'one', name: 'One', managed: { version: 1, blocks, skills: [], mcps: [], updatedAt: '' }, ...over }) as DurableAgentConfig;
const label = labelerFor(() => undefined);

function plan(current: Edited, next: Edited, to: DurableAgentConfig, missed: MissedPush[] = []) {
  const diff = diffTemplates(current, next, (id) => id.toUpperCase(), label);
  const changes = withEffortFollowingModel(diff, next.settings, label);
  return planAgentPush({ current, next, diff, changes, nameOf: (id) => id.toUpperCase(), label }, missed, to, '/p');
}
const keys = (changes: ManagedTemplateChange[]) => changes.map((c) => c.kind === 'setting' ? c.key : c.kind === 'order' ? 'order' : `${c.kind} ${c.id}`);

describe('planAgentPush', () => {
  it('previews opt-out as On to Off and restores the default when the opt-out is removed', () => {
    expect(diffTemplates(template(), template({ isolateMcps: true }), id => id, label)).toEqual([]);
    const disable = plan(template(), template({ isolateMcps: false }), agent());
    expect(disable.applicable).toEqual([{ kind: 'setting', key: 'isolateMcps', label: 'Isolate MCPs', from: 'On', to: 'Off' }]);
    expect(disable.settings).toEqual({ isolateMcps: false });
    expect(plan(template({ isolateMcps: false }), template(), agent({ isolateMcps: false })).settings).toEqual({ isolateMcps: true });
  });

  it('compares the template layer on push and carries the personal choice when saving a copy', () => {
    const grant = { action: 'agent.read', target: { kind: 'connected' }, mode: 'allow' } as const;
    const saved = vi.mocked(getAgentGrantChanges).mockImplementation(id => id === 'one' ? {
      template: [grant],
      changes: [{ ...grant, mode: 'ask', by: 'user' }, { action: 'grant.self.write', target: { kind: 'self' }, mode: 'allow' }],
    } : undefined);
    const next = template({ grants: [grant] });
    expect(plan(template(), next, agent()).applicable).toEqual([]);
    expect(settingsOf(agent()).grants).toEqual([{ ...grant, mode: 'ask' }]);
    expect(settingsOf(agent({ id: 'other' })).grants).toBeUndefined();

    saved.mockReturnValue(undefined);
    expect(plan(template(), next, agent()).applicable).toHaveLength(1);
    expect(settingsOf(agent()).grants).toBeUndefined();
  });

  it.each<[string, ManagedTemplateSettings, ManagedTemplateSettings, Partial<DurableAgentConfig>, string[], ManagedTemplateSettings]>([
    ['a new model takes the template\'s effort with it', { model: 'x', effort: 'high' }, { model: 'y', effort: 'high' }, { model: 'x', effort: 'low' }, ['model', 'effort'], { model: 'y', effort: 'high' }],
    ['a new model without an effort only resets the agent\'s', { model: 'x' }, { model: 'y' }, { model: 'x', effort: 'low' }, ['model', 'effort'], { model: 'y' }],
    ['an agent already on the new model keeps its effort', { model: 'x' }, { model: 'y' }, { model: 'y', effort: 'low' }, [], { model: 'y' }],
    ['an effort for another model than the agent runs is not sent', { model: 'x' }, { model: 'x', effort: 'high' }, { model: 'z', effort: 'low' }, [], {}],
    ['an effort taken out goes back to the default', { effort: 'high' }, {}, { effort: 'high' }, ['effort'], { effort: null }],
    ['a model taken out goes back to the default', { model: 'x' }, {}, { model: 'x' }, ['model'], { model: 'default' }],
    ['a CLI taken out is never unset', { orchestrator: 'codex-cli' }, {}, { orchestrator: 'codex-cli' }, ['orchestrator'], {}],
    ['an access level taken out goes back to the Default access', { access: 'auto' }, {}, { access: 'auto' }, ['access'], { access: 'ask' }],
  ])('%s', (_label, before, after, over, applicable, settings) => {
    const push = plan(template(before), template(after), agent(over));
    expect(keys(push.applicable)).toEqual(applicable);
    expect(push.settings).toEqual(settings);
  });

  const missed = (changes: MissedPush['changes']): MissedPush[] => [{ projectPath: '/p', agentId: 'one', changes }];

  it('offers again what an earlier push left this agent without, and nobody else\'s', () => {
    const saved = template({ model: 'y' }, ['a', 'b']);
    const left = missed([{ part: 'block', id: 'b', add: true }, { key: 'model', from: 'x', value: 'y' }]);
    const push = plan(saved, saved, agent({ model: 'x' }), left);
    expect(keys(push.applicable)).toEqual(['add b', 'model']);
    expect(push.settings).toEqual({ model: 'y' });
    expect(push.missed.changes).toEqual(left[0].changes);
    expect(plan(saved, saved, agent({ id: 'two', model: 'x' }), left).changes).toEqual([]);
  });

  it('drops a missed change once the template says something else, or the agent has it', () => {
    const left = missed([{ part: 'block', id: 'b', add: true }, { key: 'model', from: 'x', value: 'y' }]);
    const moved = template({ model: 'z' }, ['a']);
    expect(plan(moved, moved, agent({ model: 'x' }), left).changes).toEqual([]);
    const saved = template({ model: 'y' }, ['a', 'b']);
    expect(plan(saved, saved, agent({ model: 'y' }, ['a', 'b']), left).changes).toEqual([]);
  });
});

describe('withPushed', () => {
  it('adds and removes parts once each and leaves the agent\'s own parts and order', () => {
    const { changes } = plan(template({}, ['a', 'b']), template({}, ['b', 'c']), agent({}, ['own', 'a', 'b']));
    expect(withPushed(agent({}, ['own', 'a', 'b']).managed!, changes, []).blocks).toEqual(['own', 'b', 'c']);
    expect(withPushed(agent({}, ['c', 'b']).managed!, changes, []).blocks).toEqual(['c', 'b']);
  });
});

describe('describeSkipped', () => {
  it('says why a change does nothing to an agent', () => {
    const before = template({ model: 'x' }, ['a']);
    const after = template({ model: 'x', effort: 'high' }, ['a', 'b']);
    const other = agent({ model: 'z' }, ['a', 'b']);
    const { changes } = plan(before, after, other);
    expect(changes.map((c) => describeSkipped(c, other, changes, after.settings))).toEqual(['already has B', 'effort not applied: it runs another model']);
  });
});
