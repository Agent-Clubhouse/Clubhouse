import { describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig, DurableConfigUpdates } from '../../shared/types';

vi.mock('./free-agent-settings');

import { applyIdentity, applyUpdates, assertValidUpdates, type ContextWindowPreflight } from './agent-record-update';

function record(over: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return { id: 'durable_1_a', name: 'bold-elk', color: 'indigo', createdAt: '2026-01-01T00:00:00Z', orchestrator: 'claude-code', ...over } as DurableAgentConfig;
}

function apply(agent: DurableAgentConfig, updates: DurableConfigUpdates, preflight: ContextWindowPreflight = {}): string[] {
  const writtenFields = new Set<string>();
  applyUpdates(agent, updates, { projectPath: '/p', preflight, writtenFields });
  return [...writtenFields].sort();
}

describe('changing the CLI', () => {
  const chosen = () => record({
    model: 'opus', effort: 'high', contextWindow: '1m', lastSessionId: 's1',
    routing: { mode: 'auto' } as never, providerTransition: { version: 2 } as never,
    providerMove: { from: 'codex-cli' } as never,
    sessionHistory: [{ sessionId: 's0' }, { sessionId: 's1', orchestrator: 'codex-cli' }] as never,
  });

  it('clears everything that was chosen for the old one, and says which fields it touched', () => {
    const agent = chosen();
    const written = apply(agent, { orchestrator: 'codex-cli' });
    expect(agent.orchestrator).toBe('codex-cli');
    for (const key of ['model', 'effort', 'contextWindow', 'lastSessionId', 'providerMove', 'providerTransition', 'routing']) expect(agent).not.toHaveProperty(key);
    expect(agent.contextWindowNotice).toContain('another CLI');
    expect(written).toEqual(['contextWindow', 'contextWindowNotice', 'effort', 'lastSessionId', 'model', 'providerMove', 'providerTransition', 'routing']);
  });

  it('marks the old sessions that did not say whose they were', () => {
    const agent = chosen();
    apply(agent, { orchestrator: 'copilot-cli' });
    expect(agent.sessionHistory!.map((session) => session.orchestrator)).toEqual(['claude-code', 'codex-cli']);
  });

  it('keeps a model, effort and context choice sent with it', () => {
    const agent = chosen();
    const written = apply(agent, { orchestrator: 'codex-cli', model: 'gpt-5', effort: 'low', contextWindow: '200k' });
    expect(agent).toMatchObject({ model: 'gpt-5', effort: 'low', contextWindow: '200k' });
    expect(agent).not.toHaveProperty('contextWindowNotice');
    expect(written).not.toContain('model');
  });

  it('changes nothing else when the CLI is the one it has', () => {
    const agent = chosen();
    expect(apply(agent, { orchestrator: 'claude-code' })).toEqual([]);
    expect(agent).toEqual(chosen());
  });

  it('compares with the project CLI when the agent has none of its own', () => {
    const agent = record({ orchestrator: undefined, lastSessionId: 's1' });
    apply(agent, { orchestrator: 'claude-code' }, { projectCli: 'claude-code' });
    expect(agent).toMatchObject({ orchestrator: 'claude-code', lastSessionId: 's1' });
  });
});

describe('changing the model', () => {
  it('clears an effort checked against the old model, but not one sent with the new', () => {
    const agent = record({ model: 'opus', effort: 'high' });
    expect(apply(agent, { model: 'haiku' })).toEqual(['effort', 'routing']);
    expect(agent).not.toHaveProperty('effort');
    apply(agent, { model: 'opus', effort: 'medium' });
    expect(agent).toMatchObject({ model: 'opus', effort: 'medium' });
  });

  it('keeps the effort when the model is the same, and stores no "default"', () => {
    const agent = record({ model: 'opus', effort: 'high' });
    apply(agent, { model: 'opus' });
    expect(agent.effort).toBe('high');
    apply(agent, { model: 'default' });
    expect(agent).not.toHaveProperty('model');
  });

  it('drops a context choice the new model does not offer, but not one changed since it was checked', () => {
    const refused = { refused: { value: '1m', message: 'not on haiku' } };
    const agent = record({ contextWindow: '1m' });
    expect(apply(agent, { model: 'haiku' }, refused)).toEqual(expect.arrayContaining(['contextWindow', 'contextWindowNotice']));
    expect(agent).not.toHaveProperty('contextWindow');
    expect(agent.contextWindowNotice).toBe('not on haiku');

    const changed = record({ contextWindow: '200k' });
    apply(changed, { model: 'haiku' }, refused);
    expect(changed.contextWindow).toBe('200k');
  });
});

describe('access', () => {
  it('writes the older on/off beside the level', () => {
    const agent = record();
    expect(apply(agent, { access: 'full_access' })).toEqual(['access', 'freeAgentMode']);
    expect(agent).toMatchObject({ access: 'full_access', freeAgentMode: true });
    apply(agent, { access: 'ask' });
    expect(agent.access).toBe('ask');
    expect(agent).not.toHaveProperty('freeAgentMode');
  });

  it('moves to the nearest level when an older phone turns it on or off', () => {
    const agent = record();
    apply(agent, { freeAgentMode: true });
    expect(agent).toMatchObject({ access: 'full_access', freeAgentMode: true });
    apply(agent, { freeAgentMode: false });
    expect(agent.access).toBe('ask');
    expect(agent).not.toHaveProperty('freeAgentMode');
  });

  it('leaves an agent saved before levels as it was when an older phone changes nothing', () => {
    const agent = record({ freeAgentMode: true });
    expect(apply(agent, { freeAgentMode: true })).toEqual([]);
    expect(agent).toEqual(record({ freeAgentMode: true }));
  });

  it("becomes a helper's new ceiling", () => {
    const helper = record({ parentAgentId: 'durable_0_p', requestedAccess: 'bypass' });
    expect(apply(helper, { access: 'ask' })).toContain('requestedAccess');
    expect(helper.requestedAccess).toBe('standard');
  });
});

describe('the other fields', () => {
  it('never resumes a quarantined session', () => {
    const agent = record({ lastSessionId: 'good', quarantinedSessionIds: ['bad'] });
    apply(agent, { lastSessionId: 'bad' });
    expect(agent.lastSessionId).toBe('good');
    apply(agent, { lastSessionId: null });
    expect(agent).not.toHaveProperty('lastSessionId');
  });

  it('drops a field that was emptied, and leaves one that was not mentioned', () => {
    const agent = record({ mission: 'tests', buildCommand: 'make', mcpIds: ['a'], runtimeMode: 'chat' });
    apply(agent, { mission: '', mcpIds: [], runtimeMode: 'bogus' as never });
    expect(agent).toEqual(record({ buildCommand: 'make' }));
  });

  it('clears with null, and stores no auto-sleep that is only the default', () => {
    const agent = record({ sandbox: 'read-only', approvalPolicy: 'never', idleSleep: 'never', mcpConfigs: { a: {} } } as never);
    apply(agent, { sandbox: null, approvalPolicy: null, idleSleep: 'inherit', mcpConfigs: {} });
    expect(agent).toEqual(record());
    apply(agent, { idleSleep: 'never' });
    expect(agent.idleSleep).toBe('never');
  });

  it('keeps its own copy of an object it was given', () => {
    const agent = record();
    const move = { from: 'codex-cli' };
    apply(agent, { providerMove: move as never });
    move.from = 'changed';
    expect(agent.providerMove).toEqual({ from: 'codex-cli' });
  });
});

describe('identity', () => {
  it('drops an image when an emoji is chosen, and only then', () => {
    const agent = record({ icon: 'a.png' });
    applyIdentity(agent, { name: 'new', emoji: null });
    expect(agent).toMatchObject({ name: 'new', icon: 'a.png' });
    applyIdentity(agent, { emoji: '🦊' });
    expect(agent.emoji).toBe('🦊');
    expect(agent).not.toHaveProperty('icon');
  });
});

describe('assertValidUpdates', () => {
  it.each([
    ['effort', { effort: 'HIGH!' }],
    ['helperTemplateId', { helperTemplateId: 'x'.repeat(129) }],
    ['sandbox', { sandbox: 'nope' }],
    ['approvalPolicy', { approvalPolicy: 'nope' }],
    ['autoRouting', { autoRouting: 'nope' }],
  ])('names %s as the field it refuses', (field, updates) => {
    expect(() => assertValidUpdates(updates as never)).toThrow(expect.objectContaining({ field }));
  });

  it('lets every field be cleared', () => {
    expect(() => assertValidUpdates({ effort: null, helperTemplateId: null, sandbox: null, approvalPolicy: null, autoRouting: null })).not.toThrow();
  });
});
