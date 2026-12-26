import { describe, expect, it } from 'vitest';
import type { OrchestrationPolicy } from '../../shared/orchestration-policy';
import { projectOrchestrationAgentFieldsForDisplay, resolveAgentOrchestrationDisplay } from './orchestration-agent-fields';

type Field = keyof OrchestrationPolicy;
const defaults: OrchestrationPolicy = {
  orchestrate: false, access: 'same', control: 'hands-off', maxHelpers: 5,
  crossProjectHelpers: false, connectToDispatcher: false, autoHelpers: false,
};
const keys = Object.keys(defaults) as Field[];

function expectDisplay(
  agent: Parameters<typeof resolveAgentOrchestrationDisplay>[0],
  { saved = {}, inherited = {}, unavailable = [] }: {
    saved?: Partial<OrchestrationPolicy>;
    inherited?: Partial<OrchestrationPolicy>;
    unavailable?: Field[];
  } = {},
) {
  const values = { ...defaults, ...saved, ...inherited };
  const policySources = Object.fromEntries(keys.map(key => [key, key in saved ? 'agent' : 'default']));
  const fields = Object.fromEntries(keys.map(key => {
    const inputs = [{ field: `Agent orchestration ${key}`, source: 'agent', observedAt: expect.any(Number) }];
    return [key, unavailable.includes(key)
      ? { state: 'unavailable', inputs }
      : { state: 'ok', value: values[key], inputs }];
  }));
  const sources = Object.fromEntries(keys.filter(key => !unavailable.includes(key)).map(key => [key, policySources[key]]));

  const before = Date.now();
  const resolved = resolveAgentOrchestrationDisplay(agent);
  const projected = projectOrchestrationAgentFieldsForDisplay(agent);
  const after = Date.now();
  expect(resolved).toStrictEqual({ policy: { ...values, sources: policySources }, fields, sources });
  expect(projected).toStrictEqual({ fields, sources });
  for (const display of [resolved, projected]) {
    for (const key of keys) {
      const { observedAt } = display.fields[key].inputs[0];
      expect(observedAt).toBeGreaterThanOrEqual(before);
      expect(observedAt).toBeLessThanOrEqual(after);
    }
  }
}

describe('agent orchestration display and projection', () => {
  it('shows default values and sources when orchestration is absent', () => {
    expectDisplay({});
  });

  it('retains explicit fields, even false values and a dispatcher override', () => {
    const saved: OrchestrationPolicy = {
      orchestrate: true, access: 'standard', control: 'ask-everything', maxHelpers: 2,
      crossProjectHelpers: true, connectToDispatcher: false, autoHelpers: true,
    };
    expectDisplay({ orchestration: saved }, { saved });
  });

  it.each([null, 'invalid', 42, []])('hides all fields for non-record %j', orchestration => {
    expectDisplay({ orchestration }, { unavailable: keys });
  });

  it('shows only the forced dispatcher default for a helper with unreadable configuration', () => {
    expectDisplay({ parentAgentId: 'parent', orchestration: false }, {
      unavailable: keys.filter(key => key !== 'connectToDispatcher'),
    });
  });

  it('hides invalid fields individually and preserves their valid siblings', () => {
    const saved = { autoHelpers: true, crossProjectHelpers: false };
    expectDisplay({ orchestration: { ...saved, maxHelpers: 0, access: 'unknown' } }, {
      saved, unavailable: ['maxHelpers', 'access'],
    });
  });

  it('hides a null dispatcher value instead of presenting the inherited fallback', () => {
    const saved = { orchestrate: true };
    expectDisplay({ orchestration: { ...saved, connectToDispatcher: null } }, {
      saved, inherited: { connectToDispatcher: true }, unavailable: ['connectToDispatcher'],
    });
  });

  it('treats an empty parent id as a non-helper and inherits the orchestrate setting', () => {
    const saved = { orchestrate: true };
    expectDisplay({ parentAgentId: '', orchestration: saved }, {
      saved, inherited: { connectToDispatcher: true },
    });
  });

  it('forces the default disconnected state for a helper even with an explicit connection', () => {
    const saved = { orchestrate: true };
    expectDisplay({ parentAgentId: 'parent', orchestration: { ...saved, connectToDispatcher: true } }, { saved });
  });

  it.each([null, 123])('hides even an explicit connection when parent id %j leaves the role unknown', parentAgentId => {
    const saved = { connectToDispatcher: true };
    expectDisplay({ parentAgentId, orchestration: saved }, { saved, unavailable: ['connectToDispatcher'] });
  });

  it('hides a dispatcher default that depends on invalid orchestrate', () => {
    expectDisplay({ orchestration: { orchestrate: 'yes' } }, {
      unavailable: ['orchestrate', 'connectToDispatcher'],
    });
  });

  it('keeps an explicit dispatcher value independent of invalid orchestrate', () => {
    const saved = { connectToDispatcher: true };
    expectDisplay({ orchestration: { ...saved, orchestrate: 'yes' } }, { saved, unavailable: ['orchestrate'] });
  });
});
