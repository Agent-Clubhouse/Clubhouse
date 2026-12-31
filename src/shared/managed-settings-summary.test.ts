import { describe, expect, it } from 'vitest';
import { managedSettingsSummary } from './managed-settings-summary';

const value = (rows: ReturnType<typeof managedSettingsSummary>, key: string) => rows.find((r) => r.key === key)?.value;

describe('managedSettingsSummary', () => {
  it('says what the CLI decides when nothing is set, and leaves helpers out while it works alone', () => {
    const rows = managedSettingsSummary({});
    expect(rows.map((r) => [r.label, r.value])).toEqual([
      ['CLI', 'The project\'s CLI'],
      ['Model', 'CLI default'],
      ['Effort', 'CLI default'],
      ['Context (saved)', 'CLI default'],
      ['Access', 'Ask first'],
      ['Isolate MCPs', 'On'],
      ['Orchestration', 'Off'],
      ['Dispatcher', 'Not connected'],
    ]);
  });

  it('describes helpers: the limit, how they are picked, approvals and the template', () => {
    const rows = managedSettingsSummary({
      cliName: 'Codex', model: 'gpt-5', effort: 'xhigh', access: 'auto',
      orchestration: { orchestrate: true, maxHelpers: 2, autoHelpers: false, control: 'ask-before-start', connectToDispatcher: false },
      helperTemplateName: 'Quality Assurance',
    });
    expect(value(rows, 'access')).toBe('Auto');
    expect(value(rows, 'helpers')).toBe('Up to 2 at once, fixed selection, asks before starting');
    expect(value(rows, 'helperTemplate')).toBe('Quality Assurance');
    expect(value(rows, 'dispatcher')).toBe('Not connected');
    expect(managedSettingsSummary({ orchestration: { orchestrate: true } }).find((r) => r.key === 'helpers')!.value)
      .toBe('Up to 5 at once, selection from the app setting, no approvals');
  });

  it('leaves the Dispatcher out for a helper, which talks only to its orchestrator', () => {
    const rows = managedSettingsSummary({ orchestration: { connectToDispatcher: true }, helper: true });
    expect(value(rows, 'dispatcher')).toBeUndefined();
  });

  it('says where Access starts lower than saved, and that a helper never starts above its orchestrator (#3004)', () => {
    expect(value(managedSettingsSummary({ access: 'auto', accessStartsAt: { level: 'ask', runtime: 'terminal' } }), 'access')).toBe('Auto, starts at Ask first in the terminal');
    expect(value(managedSettingsSummary({ access: 'auto', accessStartsAt: { level: 'ask', runtime: 'chat' } }), 'access')).toBe('Auto, starts at Ask first in chat');
    expect(value(managedSettingsSummary({ access: 'full_access', helper: true }), 'access')).toBe('Full access, never above its orchestrator');
  });
});

it('labels desired Context without claiming provider activation (#4273)', () => {
  expect(managedSettingsSummary({ contextWindow: 'long_context' })).toContainEqual({ key: 'contextWindow', label: 'Context (saved)', value: 'Long context; checked at next start' });
});
