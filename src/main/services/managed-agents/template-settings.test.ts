import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GrantChange, TemplateGrant } from '../../../shared/agent-grant-changes';
import type { ManagedTemplateSettings } from '../../../shared/managed-agents-types';
import type { DurableAgentConfig } from '../../../shared/types';

vi.mock('../agent-template-grants', () => ({
  carriedAgentGrants: vi.fn(),
}));

vi.mock('../free-agent-settings', () => ({
  agentAccess: vi.fn(),
  getDefaultAccess: vi.fn(),
  getPermissionMode: vi.fn(),
}));

import { carriedAgentGrants } from '../agent-template-grants';
import { agentAccess, getDefaultAccess, getPermissionMode } from '../free-agent-settings';
import { ManagedError } from './managed-errors';
import {
  checkTemplateSettings,
  flattenSettings,
  grantByKey,
  grantChangeLabel,
  labelerFor,
  settingLabel,
  settingsOf,
  templateSettingsToKeep,
} from './template-settings';

const baseAgent = (overrides: Partial<DurableAgentConfig> = {}): DurableAgentConfig => ({
  id: 'durable_1',
  name: 'Builder',
  color: 'indigo',
  createdAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

beforeEach(() => {
  vi.mocked(carriedAgentGrants).mockReturnValue([]);
  vi.mocked(agentAccess).mockReturnValue('ask');
  vi.mocked(getDefaultAccess).mockReturnValue('ask');
  vi.mocked(getPermissionMode).mockReturnValue('auto');
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('settingsOf', () => {
  it('reads carried grants, truthy agent fields, access, orchestration, idleSleep, and helperTemplateId', () => {
    const carried: GrantChange[] = [
      { action: 'agent.read', target: { kind: 'connected' }, mode: 'allow', by: 'user', at: '2026-01-01T00:00:00.000Z' },
    ];
    vi.mocked(carriedAgentGrants).mockReturnValue(carried);
    vi.mocked(agentAccess).mockReturnValue('auto_edit');

    const agent = baseAgent({
      orchestrator: 'codex-cli',
      model: 'gpt-6-luna',
      effort: 'high',
      contextWindow: '200000',
      sandbox: 'workspace-write',
      approvalPolicy: 'on-request',
      access: 'auto_edit',
      orchestration: { orchestrate: true, maxHelpers: 3 },
      idleSleep: 30,
      helperTemplateId: 'tpl-helper',
    });

    const result = settingsOf(agent, '/proj');
    expect(agentAccess).toHaveBeenCalledWith(agent, '/proj');
    expect(result).toEqual({
      grants: [{ action: 'agent.read', target: { kind: 'connected' }, mode: 'allow' }],
      orchestrator: 'codex-cli',
      model: 'gpt-6-luna',
      effort: 'high',
      contextWindow: '200000',
      sandbox: 'workspace-write',
      approvalPolicy: 'on-request',
      access: 'auto_edit',
      orchestration: { orchestrate: true, maxHelpers: 3 },
      idleSleep: 30,
      helperTemplateId: 'tpl-helper',
    });
    // Orchestration object is cloned.
    expect(result.orchestration).not.toBe(agent.orchestration);
  });

  it('omits empty/unset fields, uses explicit grants parameter, and recovers when carriedAgentGrants throws', () => {
    vi.mocked(carriedAgentGrants).mockImplementation(() => {
      throw new Error('corrupt grants file');
    });

    const minimal = baseAgent({ orchestration: {}, helperTemplateId: '' });
    const minimalResult = settingsOf(minimal);
    expect(minimalResult).toStrictEqual({});
    expect('idleSleep' in minimalResult).toBe(false);
    expect(agentAccess).not.toHaveBeenCalled();

    // Legacy freeAgentMode: true and freeAgentMode: false both trigger agentAccess without access field.
    vi.mocked(agentAccess).mockReturnValue('full_access');
    const legacy = baseAgent({ freeAgentMode: true, idleSleep: 'never' });
    expect(settingsOf(legacy, '/legacy', [])).toEqual({ access: 'full_access', idleSleep: 'never' });
    expect(agentAccess).toHaveBeenCalledWith(legacy, '/legacy');

    vi.mocked(agentAccess).mockClear();
    vi.mocked(agentAccess).mockReturnValue('ask');
    const legacyOff = baseAgent({ freeAgentMode: false });
    expect(settingsOf(legacyOff, '/legacy-off', [])).toStrictEqual({ access: 'ask' });
    expect(agentAccess).toHaveBeenCalledWith(legacyOff, '/legacy-off');

    // Explicit non-empty grants list skips carriedAgentGrants lookup and returns those exact stripped grants.
    vi.mocked(carriedAgentGrants).mockClear();
    const explicitGrants: GrantChange[] = [
      { action: 'agent.wake', target: { kind: 'connected' }, mode: 'ask', by: 'dispatcher', at: '2026-01-02T00:00:00.000Z' },
    ];
    expect(settingsOf(baseAgent(), '/proj', explicitGrants)).toStrictEqual({
      grants: [{ action: 'agent.wake', target: { kind: 'connected' }, mode: 'ask' }],
    });
    expect(carriedAgentGrants).not.toHaveBeenCalled();
  });
});

describe('templateSettingsToKeep', () => {
  it('keeps valid settings, reconciles access, and drops null/invalid/default-equivalent fields', () => {
    vi.mocked(getPermissionMode).mockReturnValue('skip-all');
    const kept = templateSettingsToKeep({
      orchestrator: 'codex-cli',
      model: 'gpt-6-luna',
      effort: null,
      contextWindow: null,
      idleSleep: 'inherit' as unknown as ManagedTemplateSettings['idleSleep'],
      helperTemplateId: '',
      sandbox: 'read-only',
      approvalPolicy: null,
      freeAgentMode: true,
      grants: [
        { action: 'agent.message', target: { kind: 'parent' }, mode: 'allow' }, // fixed -> dropped
        { action: 'agent.create', target: { kind: 'project', project: 'own' }, mode: 'allow' }, // helper control -> dropped
        { action: 'agent.read', target: { kind: 'connected' }, mode: null }, // null -> dropped
        { action: 'agent.wake', target: { kind: 'connected' }, mode: 'ask' },
      ],
    });

    expect(kept).toEqual({
      orchestrator: 'codex-cli',
      model: 'gpt-6-luna',
      sandbox: 'read-only',
      access: 'full_access',
      freeAgentMode: true,
      grants: [{ action: 'agent.wake', target: { kind: 'connected' }, mode: 'ask' }],
    });
  });

  it('keeps valid effort, contextWindow, idleSleep, approvalPolicy, and boundary-length helperTemplateId', () => {
    const id128 = 'a'.repeat(128);
    const kept = templateSettingsToKeep({
      effort: 'medium',
      contextWindow: 'long_context',
      idleSleep: 45,
      helperTemplateId: id128,
      sandbox: 'workspace-write',
      approvalPolicy: 'never',
    });
    expect(kept).toEqual({
      effort: 'medium',
      contextWindow: 'long_context',
      idleSleep: 45,
      helperTemplateId: id128,
      sandbox: 'workspace-write',
      approvalPolicy: 'never',
    });

    // Helper template id over 128 chars, empty contextWindow, and empty grants list are dropped without keys.
    expect(templateSettingsToKeep({ helperTemplateId: 'a'.repeat(129) })).toStrictEqual({});
    expect(templateSettingsToKeep({ contextWindow: '' })).toStrictEqual({});
    expect(templateSettingsToKeep({ grants: [] })).toStrictEqual({});
  });

  it('throws on invalid execution policy', () => {
    expect(() =>
      templateSettingsToKeep({ sandbox: 'invalid-sandbox' as ManagedTemplateSettings['sandbox'] }),
    ).toThrow('Unknown sandbox policy');
    expect(() =>
      templateSettingsToKeep({ approvalPolicy: 'bogus' as ManagedTemplateSettings['approvalPolicy'] }),
    ).toThrow('Unknown approval policy');
  });
});

describe('checkTemplateSettings', () => {
  it('returns empty object for null/undefined and rejects non-objects or arrays', () => {
    expect(checkTemplateSettings(undefined)).toEqual({});
    expect(checkTemplateSettings(null)).toEqual({});
    const badValues: unknown[] = ['string', 123, true, []];
    for (const bad of badValues) {
      expect(() => checkTemplateSettings(bad)).toThrow(ManagedError);
      expect(() => checkTemplateSettings(bad)).toThrow('settings must be an object.');
    }
  });

  it('validates orchestrator, model, contextWindow, effort, freeAgentMode, access, idleSleep, and helperTemplateId', () => {
    expect(
      checkTemplateSettings({
        orchestrator: 'a',
        model: 'm'.repeat(200),
        contextWindow: null,
        effort: null,
        freeAgentMode: false,
        access: 'ask',
        idleSleep: null,
        helperTemplateId: null,
        sandbox: null,
        approvalPolicy: null,
      }),
    ).toEqual({
      orchestrator: 'a',
      model: 'm'.repeat(200),
      access: 'ask',
      freeAgentMode: false,
    });

    expect(
      checkTemplateSettings({
        orchestrator: 'a' + 'b'.repeat(63),
        idleSleep: 'never',
        helperTemplateId: 'h'.repeat(128),
      }),
    ).toEqual({
      orchestrator: 'a' + 'b'.repeat(63),
      idleSleep: 'never',
      helperTemplateId: 'h'.repeat(128),
    });

    expect(checkTemplateSettings({ idleSleep: 15, effort: 'low', contextWindow: '200000' })).toEqual({
      idleSleep: 15,
      effort: 'low',
      contextWindow: '200000',
    });

    const invalidCases: Array<[Record<string, unknown>, RegExp]> = [
      [{ orchestrator: '' }, /CLI isn't a CLI id/],
      [{ orchestrator: '-bad' }, /CLI isn't a CLI id/],
      [{ orchestrator: 'BadUpper' }, /CLI isn't a CLI id/],
      [{ orchestrator: 'a'.repeat(65) }, /CLI isn't a CLI id/],
      [{ orchestrator: 123 }, /CLI isn't a CLI id/],
      [{ model: '' }, /model isn't a model id/],
      [{ model: 'm'.repeat(201) }, /model isn't a model id/],
      [{ model: 42 }, /model isn't a model id/],
      [{ contextWindow: '' }, /contextWindow must be/],
      [{ contextWindow: 200000 }, /contextWindow must be/],
      [{ effort: 'INVALID EFFORT' }, /effort isn't an effort level/],
      [{ effort: '' }, /effort isn't an effort level/],
      [{ freeAgentMode: 'yes' }, /freeAgentMode must be true or false/],
      [{ access: 'superuser' }, /access isn't one of/],
      [{ idleSleep: 0 }, /auto-sleep must be/],
      [{ idleSleep: -10 }, /auto-sleep must be/],
      [{ idleSleep: 1.5 }, /auto-sleep must be/],
      [{ idleSleep: 'inherit' }, /auto-sleep must be/],
      [{ helperTemplateId: 'h'.repeat(129) }, /helper template isn't a template id/],
      [{ helperTemplateId: 99 }, /helper template isn't a template id/],
      [{ orchestration: { unknownField: true } }, /orchestration is invalid/],
      [{ orchestration: 'not-obj' }, /orchestration is invalid/],
    ];

    for (const [input, pattern] of invalidCases) {
      expect(() => checkTemplateSettings(input)).toThrow(ManagedError);
      expect(() => checkTemplateSettings(input)).toThrow(pattern);
    }
  });

  it('accepts valid grants, connection.read null mode, and quietly dropped fixed/helper-control rows, while rejecting malformed grants', () => {
    const checked = checkTemplateSettings({
      grants: [
        { action: 'agent.read', target: { kind: 'connected' }, mode: 'allow' },
        { action: 'connection.read', target: { kind: 'self' }, mode: null },
        { action: 'agent.message', target: { kind: 'parent' }, mode: 'allow' },
        { action: 'agent.create', target: { kind: 'project', project: 'own' }, mode: 'ask' },
        { action: 'agent.dispose', target: { kind: 'my_helpers' }, mode: 'off' },
      ],
    });
    // Only the normal grant is kept; connection.read null, fixed, and helper control rows are dropped.
    expect(checked).toEqual({
      grants: [{ action: 'agent.read', target: { kind: 'connected' }, mode: 'allow' }],
    });

    // Non-connection.read null mode is refused.
    expect(() =>
      checkTemplateSettings({
        grants: [{ action: 'agent.read', target: { kind: 'connected' }, mode: null }],
      }),
    ).toThrow(/Clubhouse permissions/);

    // Non-array grants or malformed element (including alongside a valid grant) refused.
    expect(() => checkTemplateSettings({ grants: 'bad' })).toThrow(/Clubhouse permissions/);
    expect(() => checkTemplateSettings({ grants: [null] })).toThrow(/Clubhouse permissions/);
    expect(() =>
      checkTemplateSettings({
        grants: [
          { action: 'agent.read', target: { kind: 'connected' }, mode: 'allow' },
          { action: 'agent.read', target: { kind: 'connected' }, mode: 'bogus' },
        ],
      }),
    ).toThrow(/Clubhouse permissions/);
  });

  it('accepts valid orchestration patch and rejects invalid execution policy before field checks', () => {
    expect(checkTemplateSettings({ orchestration: { orchestrate: true, maxHelpers: 4 } })).toEqual({
      orchestration: { orchestrate: true, maxHelpers: 4 },
    });
    expect(() => checkTemplateSettings({ sandbox: 'nope', model: '' })).toThrow('Unknown sandbox policy');
  });
});

describe('flattenSettings, grantByKey, and grantChangeLabel', () => {
  it('flattens all scalar, orchestration, and non-null grant keys', () => {
    vi.mocked(getPermissionMode).mockReturnValue('auto');
    const grants: TemplateGrant[] = [
      { action: 'agent.read', target: { kind: 'connected' }, mode: 'allow' },
      { action: 'agent.wake', target: { kind: 'self' }, mode: null },
    ];
    const flat = flattenSettings({
      sandbox: 'workspace-write',
      approvalPolicy: 'on-request',
      orchestrator: 'codex-cli',
      model: 'gpt-6-luna',
      effort: 'high',
      contextWindow: '200000',
      freeAgentMode: true,
      orchestration: { orchestrate: true, maxHelpers: 2 },
      idleSleep: 30,
      helperTemplateId: 'tpl-1',
      grants,
    });

    expect(flat).toEqual({
      isolateMcps: true,
      sandbox: 'workspace-write',
      approvalPolicy: 'on-request',
      orchestrator: 'codex-cli',
      model: 'gpt-6-luna',
      effort: 'high',
      contextWindow: '200000',
      access: 'auto',
      'orchestration.orchestrate': true,
      'orchestration.maxHelpers': 2,
      idleSleep: 30,
      helperTemplateId: 'tpl-1',
      'grants.agent.read@connected': 'allow',
    });

    expect(grantByKey({ grants }, 'grants.agent.read@connected')).toEqual(grants[0]);
    expect(grantByKey({ grants }, 'grants.missing')).toBeUndefined();
    expect(grantByKey(undefined, 'grants.agent.read@connected')).toBeUndefined();
  });

  it('omits null/unset fields when flattening without leaving undefined keys', () => {
    const flat = flattenSettings({
      sandbox: null,
      approvalPolicy: null,
      effort: null,
      contextWindow: null,
      idleSleep: null,
      helperTemplateId: '',
    });
    expect(flat).toStrictEqual({ isolateMcps: true });
  });

  it('formats grantChangeLabel for known actions and falls back to raw action name', () => {
    expect(grantChangeLabel({ action: 'agent.message', target: { kind: 'connected' } })).toBe(
      'Clubhouse permission: Send messages and files (Connected agents)',
    );
    expect(
      grantChangeLabel({ action: 'custom.unknown' as TemplateGrant['action'], target: { kind: 'app' } }),
    ).toBe('Clubhouse permission: custom.unknown (The app)');
  });
});

describe('settingLabel and labelerFor', () => {
  it('formats unset, objects, and primitives via settingLabel', () => {
    expect(settingLabel(undefined)).toBe('unset');
    expect(settingLabel(null)).toBe('unset');
    expect(settingLabel({ a: 1 })).toBe('{"a":1}');
    expect(settingLabel([1, 2])).toBe('[1,2]');
    expect(settingLabel('sonnet')).toBe('sonnet');
    expect(settingLabel(true)).toBe('true');
    expect(settingLabel(42)).toBe('42');
  });

  it('formats all special setting keys and fallbacks via labelerFor', () => {
    vi.mocked(getDefaultAccess).mockReturnValue('auto_edit');
    const label = labelerFor((id) => (id === 'tpl-1' ? 'Reviewer Template' : undefined));

    // Unset special keys.
    expect(label('effort', undefined)).toBe('CLI default');
    expect(label('effort', null)).toBe('CLI default');
    expect(label('contextWindow', undefined)).toBe('CLI default');
    expect(label('idleSleep', null)).toBe('app default');
    expect(label('helperTemplateId', undefined)).toBe('app default');
    expect(label('access', undefined)).toBe('Auto-accept edits (Default access)');
    expect(label('access', null)).toBe('Auto-accept edits (Default access)');
    expect(label('model', undefined)).toBe('unset');

    // Set special keys.
    expect(label('helperTemplateId', 'tpl-1')).toBe('Reviewer Template');
    expect(label('helperTemplateId', 'tpl-missing')).toBe('tpl-missing');
    expect(labelerFor((id) => (id === 'tpl-empty' ? '' : undefined))('helperTemplateId', 'tpl-empty')).toBe('');
    expect(label('contextWindow', '200000')).toBe('200K (saved for next start)');
    expect(label('contextWindow', 'long_context')).toBe('Long context (saved for next start)');
    expect(label('idleSleep', 60)).toBe('60 min');
    expect(label('idleSleep', 'never')).toBe('never');
    expect(label('access', 'full_access')).toBe('Full access');
    expect(label('access', 'not-a-level')).toBe('not-a-level');

    // Grant keys.
    expect(label('grants.agent.read@connected', 'allow')).toBe('Allow');
    expect(label('grants.agent.read@connected', 'ask')).toBe('Ask first');
    expect(label('grants.agent.read@connected', 'off')).toBe('Off');
    expect(label('grants.agent.read@connected', null)).toBe('default');
    expect(label('grants.agent.read@connected', undefined)).toBe('default');
  });
});

it('keeps explicit isolation opt-outs through template validation and agent copies', () => {
  expect(checkTemplateSettings({ isolateMcps: false })).toEqual({ isolateMcps: false });
  expect(() => checkTemplateSettings({ isolateMcps: 'false' })).toThrow('Isolate MCPs must be true or false');
  const agent = { ...baseAgent(), managed: { version: 1 as const, blocks: [], skills: [], mcps: [] }, isolateMcps: false };
  expect(settingsOf(agent, undefined, [])).toHaveProperty('isolateMcps', false);
});
