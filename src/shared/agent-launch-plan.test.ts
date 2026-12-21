import { describe, expect, it, vi } from 'vitest';

const saved = vi.hoisted(() => ({ chatEnabled: true, providerRuntime: {} as Record<string, unknown> }));

vi.mock('../main/services/settings-store', () => ({
  createSettingsStore: () => ({ get: () => saved.providerRuntime, save: vi.fn(), update: vi.fn() }),
}));
vi.mock('../main/services/experimental-settings', () => ({
  isGraduatedFeatureOn: () => saved.chatEnabled,
  readGraduatedFlagForDisplay: vi.fn(),
}));
vi.mock('../main/services/display-settings', () => ({
  readDisplaySettings: vi.fn(),
  ownDisplayValue: vi.fn(),
  displayInput: vi.fn(),
  agentDisplayInput: vi.fn(),
}));

import { resolveRuntimeMode } from '../main/services/chat-runtime-settings';
import { savedAccess, type AccessLevel } from './agent-access';
import {
  resolveLaunchOrchestrator, resolveLaunchPlan, resolveRuntimeModePure,
  type LaunchFacts, type LaunchRecord, type LaunchRequest, type LaunchSettings,
} from './agent-launch-plan';
import type { AgentRuntimeMode, ChatRuntimeSettings } from './chat';
import { resolveHelperAccess } from './orchestration-policy';
import type { LaunchWrapperConfig } from './types';

const PROVIDERS = ['claude-code', 'codex-cli', 'copilot-cli', 'antigravity-cli'] as const;
const LEVELS: readonly AccessLevel[] = ['plan', 'ask', 'auto_edit', 'auto', 'full_access'];
const WRAPPER: LaunchWrapperConfig = { binary: 'wrap', separator: '--', orchestratorMap: { 'claude-code': { subcommand: 'claude' } } };
const MANAGED = {} as NonNullable<LaunchRecord['managed']>;
const TRANSITION_RECORD: LaunchRecord = {
  id: 'agent-1', orchestrator: 'codex-cli', worktreePath: '/work', managed: MANAGED, runtimeMode: 'terminal',
  providerTransition: {
    version: 2, provider: 'codex-cli', agentId: 'agent-1', delivery: 'read_only_managed', composition: 'c', nativeFingerprint: 'n',
  },
};
const STRICT_RECORD: LaunchRecord = { managed: MANAGED, worktreePath: '/work' };
const admitted = (provider: string): LaunchFacts => ({ managedAdmission: { admitted: true, provider } });

function settings(request: Partial<LaunchRequest> = {}, rest: Partial<Omit<LaunchSettings, 'request'>> = {}): LaunchSettings {
  return {
    request: { kind: 'durable', ...request },
    chatEnabled: true,
    providerRuntime: {},
    legacyPermissionMode: 'skip-all',
    ...rest,
  };
}

function leveled(level: AccessLevel): LaunchRecord {
  return { access: level, freeAgentMode: level === 'auto' || level === 'full_access' };
}

describe('resolveRuntimeModePure matches resolveRuntimeMode', () => {
  const overrides: readonly (AgentRuntimeMode | undefined)[] = [undefined, 'chat', 'terminal'];
  const preferences: ChatRuntimeSettings[] = [
    {},
    ...PROVIDERS.map((id): ChatRuntimeSettings => ({ [id]: { mode: 'terminal' } })),
    ...PROVIDERS.map((id): ChatRuntimeSettings => ({ [id]: { mode: 'chat', driver: 'claude_stream_json' } })),
  ];

  it.each([true, false])('with chat enabled=%s', (chatEnabled) => {
    for (const providerRuntime of preferences) {
      saved.chatEnabled = chatEnabled;
      saved.providerRuntime = providerRuntime;
      for (const provider of [...PROVIDERS, 'unknown-cli']) {
        for (const override of overrides) {
          expect(resolveRuntimeModePure(provider, override, { chatEnabled, providerRuntime }))
            .toEqual(resolveRuntimeMode(provider, override));
        }
      }
    }
  });
});

describe('access by CLI, level and runtime', () => {
  // [saved level, what chat runs, what the terminal runs]
  const table: Record<(typeof PROVIDERS)[number], readonly [AccessLevel, AccessLevel, AccessLevel][]> = {
    'claude-code': LEVELS.map((level): [AccessLevel, AccessLevel, AccessLevel] => [level, level, level]),
    'codex-cli': [
      ['plan', 'plan', 'ask'], ['ask', 'ask', 'ask'], ['auto_edit', 'auto_edit', 'ask'],
      ['auto', 'auto', 'auto'], ['full_access', 'full_access', 'full_access'],
    ],
    'copilot-cli': [
      ['plan', 'plan', 'ask'], ['ask', 'ask', 'ask'], ['auto_edit', 'auto_edit', 'ask'],
      ['auto', 'ask', 'ask'], ['full_access', 'full_access', 'full_access'],
    ],
    'antigravity-cli': [
      ['plan', 'plan', 'plan'], ['ask', 'ask', 'ask'], ['auto_edit', 'auto_edit', 'auto_edit'],
      ['auto', 'ask', 'auto_edit'], ['full_access', 'full_access', 'full_access'],
    ],
  };
  const rows = PROVIDERS.flatMap((provider) => table[provider].map(([level, chat, terminal]) => ({ provider, level, chat, terminal })));

  it.each(rows)('$provider at $level', ({ provider, level, chat, terminal }) => {
    const inChat = resolveLaunchPlan({ ...leveled(level), orchestrator: provider, runtimeMode: 'chat' }, settings());
    expect(inChat.access.requested).toBe(level);
    expect(inChat.access.effective).toBe(chat);
    expect(inChat.access.clampedByRuntime).toBe(chat !== level);
    // Antigravity's chat fails to start at a level it lacks.
    expect(inChat.refusal).toBe(provider === 'antigravity-cli' && level === 'auto' ? 'chat_start_failed' : undefined);

    const inTerminal = resolveLaunchPlan({ ...leveled(level), orchestrator: provider, runtimeMode: 'terminal' }, settings());
    expect(inTerminal.refusal).toBeUndefined();
    expect(inTerminal.runtime.process).toBe('pty');
    expect(inTerminal.access.effective).toBe(terminal);
    expect(inTerminal.access.source).toBe(terminal === level ? 'record' : 'runtime_clamp');
    expect(inTerminal.access.freeAgentMode).toBe(terminal === 'auto' || terminal === 'full_access');
  });

  const legacy = [
    { freeAgentMode: true, mode: 'skip-all', level: 'full_access' },
    { freeAgentMode: true, mode: 'auto', level: 'auto' },
    { freeAgentMode: false, mode: 'skip-all', level: 'ask' },
  ] as const;

  it.each(legacy)('a record saved before levels (on=$freeAgentMode, $mode) starts as before', ({ freeAgentMode, mode, level }) => {
    for (const provider of ['claude-code', 'codex-cli', 'copilot-cli']) {
      for (const runtimeMode of ['chat', 'terminal'] as const) {
        const plan = resolveLaunchPlan({ orchestrator: provider, runtimeMode, freeAgentMode }, settings({}, { legacyPermissionMode: mode }));
        expect(plan.access.requested).toBe(savedAccess({ freeAgentMode }, mode));
        expect(plan.access.legacyRecord).toBe(true);
        expect(plan.access.permissionMode).toBe(freeAgentMode ? mode : 'skip-all');
        if (runtimeMode === 'terminal') expect(plan.access.effective).toBe(level);
      }
    }
  });

  it('refuses a legacy Auto record on an Antigravity terminal, which is not clamped', () => {
    const plan = resolveLaunchPlan(
      { orchestrator: 'antigravity-cli', runtimeMode: 'terminal', freeAgentMode: true },
      settings({}, { legacyPermissionMode: 'auto' }),
    );
    expect(plan.refusal).toBe('access_unavailable');
  });

  it.each([
    { name: 'an explicit level wins', request: { access: 'plan' }, level: 'plan', source: 'override' },
    { name: 'legacy off lowers', request: { freeAgentMode: false }, level: 'ask', source: 'override' },
    { name: 'legacy on keeps a level already on', request: { freeAgentMode: true }, level: 'auto', source: 'record' },
    { name: 'a restart mode wins', request: { freeAgentMode: true, permissionMode: 'skip-all' }, level: 'full_access', source: 'override' },
  ] as const)('$name', ({ request, level, source }) => {
    const plan = resolveLaunchPlan(leveled('auto'), settings(request));
    expect(plan.access.requested).toBe(level);
    expect(plan.access.source).toBe(source);
  });

  it('starts a quick agent at Ask first and never reads a record for it', () => {
    const plan = resolveLaunchPlan(leveled('full_access'), settings({ kind: 'quick' }));
    expect(plan.access).toMatchObject({ requested: 'ask', effective: 'ask', source: 'default', legacyRecord: false });
  });
});

describe('helper ceiling', () => {
  const full = resolveHelperAccess({ freeAgentMode: true, permissionMode: 'skip-all', access: 'full_access' }, 'same', 'claude-code');
  const auto = resolveHelperAccess({ freeAgentMode: true, permissionMode: 'auto', access: 'auto' }, 'same', 'claude-code');
  const helper = (record: LaunchRecord): LaunchRecord => ({ parentAgentId: 'parent', ...record });

  it.each([
    { name: "lowers to the orchestrator's level", record: leveled('full_access'), policy: auto, level: 'auto', capped: true },
    { name: 'never raises Plan', record: leveled('plan'), policy: full, level: 'plan', capped: false },
    { name: 'caps at the requested access', record: { freeAgentMode: true, requestedAccess: 'auto' } as LaunchRecord, policy: full, level: 'auto', capped: true },
    { name: 'falls to Ask first when the orchestrator cannot be resolved', record: leveled('full_access'), policy: undefined, level: 'ask', capped: true },
  ] as const)('$name', ({ record, policy, level, capped }) => {
    const plan = resolveLaunchPlan(helper(record), settings(), { helperPolicy: policy });
    expect(plan.access.effective).toBe(level);
    expect(plan.access.cappedByHelper).toBe(capped);
    if (capped) expect(plan.access.source).toBe('helper_ceiling');
  });

  it('refuses a terminal CLI with no level at or under the ceiling', () => {
    const plan = resolveLaunchPlan(
      helper({ ...leveled('plan'), orchestrator: 'codex-cli', runtimeMode: 'terminal' }), settings(), { helperPolicy: full },
    );
    expect(plan.refusal).toBe('access_above_terminal_ceiling');
    expect(plan.runtime.process).toBe('none');
  });
});

describe('unreadable config', () => {
  it('refuses the start and reports nothing above Ask first', () => {
    const plan = resolveLaunchPlan(leveled('full_access'), settings(), { configUnreadable: true });
    expect(plan.refusal).toBe('config_unreadable');
    expect(plan.access).toMatchObject({
      requested: 'ask', effective: 'ask', freeAgentMode: false, permissionMode: 'auto', configUnreadable: true, source: 'fallback',
    });
  });
});

describe('runtime', () => {
  interface Case {
    name: string;
    record?: LaunchRecord;
    request?: Partial<LaunchRequest>;
    rest?: Partial<Omit<LaunchSettings, 'request'>>;
    facts?: LaunchFacts;
    expected: Record<string, unknown>;
    refusal?: string;
  }
  const cases: Case[] = [
    { name: 'durable default', expected: { mode: 'chat', willUseChat: true, process: 'chat', source: 'default' } },
    { name: 'quick default stays in the terminal', request: { kind: 'quick' }, expected: { willUseChat: false, process: 'pty', fallbackReason: 'kind' } },
    { name: 'quick started from a phone', request: { kind: 'quick', interactive: true }, expected: { willUseChat: true, process: 'chat' } },
    { name: 'quick headless project', request: { kind: 'quick' }, rest: { quickSpawnMode: 'headless' }, expected: { process: 'headless', fallbackReason: 'kind' } },
    { name: 'interactive quick ignores headless mode', request: { kind: 'quick', interactive: true }, rest: { quickSpawnMode: 'headless', chatEnabled: false }, expected: { process: 'pty', fallbackReason: 'chat_disabled' } },
    { name: 'unattended quick runs headless', request: { kind: 'quick', headless: true }, expected: { process: 'headless' } },
    { name: 'unattended quick without headless', request: { kind: 'quick', headless: true }, facts: { headlessCapable: false }, expected: { process: 'none' }, refusal: 'headless_unavailable' },
    { name: 'chat flag off', record: { runtimeMode: 'chat' }, rest: { chatEnabled: false }, expected: { mode: 'terminal', process: 'pty', fallbackReason: 'chat_disabled', source: 'chat_disabled' } },
    { name: 'provider set to terminal', rest: { providerRuntime: { 'claude-code': { mode: 'terminal' } } }, expected: { mode: 'terminal', process: 'pty', source: 'provider_setting' } },
    { name: 'agent override wins', record: { runtimeMode: 'chat' }, rest: { providerRuntime: { 'claude-code': { mode: 'terminal' } } }, expected: { mode: 'chat', willUseChat: true, source: 'record' } },
    { name: 'no chat driver', facts: { chatCandidates: [] }, expected: { process: 'pty', fallbackReason: 'no_driver' } },
    { name: 'no CLI binary', facts: { cliBinary: 'lookup_failed' }, expected: { process: 'pty', fallbackReason: 'binary_missing' } },
    { name: 'no binary lookup, explicit-failure CLI', record: { orchestrator: 'antigravity-cli' }, facts: { cliBinary: 'no_lookup' }, expected: { process: 'pty', fallbackReason: 'binary_missing' } },
    { name: 'failed lookup, explicit failure', record: { orchestrator: 'antigravity-cli' }, facts: { cliBinary: 'lookup_failed' }, expected: { process: 'none', fallbackReason: 'binary_missing' }, refusal: 'chat_start_failed' },
    { name: 'CLI unavailable', facts: { cliAvailable: false }, expected: { process: 'none' }, refusal: 'cli_unavailable' },
  ];

  it.each(cases)('$name', ({ record, request, rest, facts, expected, refusal }) => {
    const plan = resolveLaunchPlan(record, settings(request, rest), facts);
    expect(plan.runtime).toMatchObject(expected);
    expect(plan.refusal).toBe(refusal);
  });
});

describe('managed lanes', () => {
  interface Case {
    name: string;
    record: LaunchRecord;
    request?: Partial<LaunchRequest>;
    rest?: Partial<Omit<LaunchSettings, 'request'>>;
    facts?: LaunchFacts;
    refusal?: string;
  }
  const codex = admitted('codex-cli');
  const claude = admitted('claude-code');
  const strict = { strictManagedDelivery: true };
  const transition = (extra: LaunchRecord): LaunchRecord => ({ ...TRANSITION_RECORD, ...extra });
  const cases: Case[] = [
    { name: 'admits a verified transition', record: TRANSITION_RECORD, facts: codex },
    { name: 'refuses a transition nobody verified', record: TRANSITION_RECORD, refusal: 'managed_admission_unverified' },
    { name: 'refuses an empty marker', record: { providerTransition: {} as LaunchRecord['providerTransition'], runtimeMode: 'terminal' }, facts: claude, refusal: 'managed_transition_stale' },
    { name: 'refuses a marker for another agent', record: transition({ id: 'agent-2' }), facts: codex, refusal: 'managed_transition_stale' },
    { name: 'refuses a marker without a managed setup', record: transition({ managed: undefined }), facts: codex, refusal: 'managed_transition_stale' },
    { name: 'refuses a start on another CLI', record: TRANSITION_RECORD, request: { orchestrator: 'claude-code' }, facts: claude, refusal: 'managed_transition_stale' },
    { name: 'refuses a saved context choice', record: transition({ contextWindow: 'long' }), facts: codex, refusal: 'managed_delivery_unsupported' },
    { name: 'refuses the lane set to chat', record: transition({ runtimeMode: 'chat' }), facts: codex, refusal: 'managed_requires_terminal' },
    { name: 'carries a native-input refusal', record: TRANSITION_RECORD, facts: { managedAdmission: { admitted: false, refusal: 'native_input_unisolated' } }, refusal: 'native_input_unisolated' },
    { name: 'admits strict delivery', record: STRICT_RECORD, request: strict, facts: claude },
    { name: 'carries an unisolated worktree', record: STRICT_RECORD, request: strict, facts: { managedAdmission: { admitted: false, refusal: 'managed_delivery_unsupported' } }, refusal: 'managed_delivery_unsupported' },
    { name: 'refuses strict delivery without a worktree', record: { managed: MANAGED }, request: strict, facts: claude, refusal: 'managed_workspace_unsupported' },
    { name: 'never falls back under strict delivery', record: STRICT_RECORD, request: strict, facts: { ...claude, chatCandidates: [] }, refusal: 'managed_no_terminal_fallback' },
    { name: 'refuses a system prompt', record: STRICT_RECORD, request: { ...strict, systemPrompt: 'x' }, facts: claude, refusal: 'managed_delivery_unsupported' },
    { name: 'refuses an agent file', record: STRICT_RECORD, request: { ...strict, agentFile: 'x' }, facts: claude, refusal: 'managed_delivery_unsupported' },
    { name: 'refuses a saved agent source', record: { ...STRICT_RECORD, agentSource: '/x' }, request: strict, facts: claude, refusal: 'managed_delivery_unsupported' },
    { name: 'refuses another model', record: STRICT_RECORD, request: { ...strict, model: 'x' }, facts: claude, refusal: 'managed_transition_stale' },
    { name: 'refuses another effort', record: STRICT_RECORD, request: { ...strict, effort: 'low' }, facts: claude, refusal: 'managed_transition_stale' },
    { name: 'refuses a command prefix', record: STRICT_RECORD, request: strict, rest: { commandPrefix: 'source .env' }, facts: claude, refusal: 'managed_delivery_unsupported' },
    { name: 'refuses a wrapper', record: STRICT_RECORD, request: strict, rest: { launchWrapper: WRAPPER }, facts: claude, refusal: 'managed_delivery_unsupported' },
  ];

  it.each(cases)('$name', ({ record, request, rest, facts, refusal }) => {
    expect(resolveLaunchPlan(record, settings(request, rest), facts).refusal).toBe(refusal);
  });
});

describe('marked and guided resumes', () => {
  const admittedCodex = admitted('codex-cli');

  it.each([
    { name: 'unchecked', resumeVerified: undefined, refusal: 'resume_unverified', runner: 'none' },
    { name: 'not verified', resumeVerified: false, refusal: 'resume_unverified', runner: 'none' },
    { name: 'verified', resumeVerified: true, refusal: undefined, runner: 'pty' },
  ])('a $name marked resume', ({ resumeVerified, refusal, runner }) => {
    const plan = resolveLaunchPlan(TRANSITION_RECORD, settings({ resume: true }), { ...admittedCodex, resumeVerified });
    expect(plan.refusal).toBe(refusal);
    expect(plan.runtime.process).toBe(runner);
  });

  it('refuses before managed admission is looked at', () => {
    const plan = resolveLaunchPlan(TRANSITION_RECORD, settings({ resume: true }));
    expect(plan.refusal).toBe('resume_unverified');
  });

  it('reports an unsupported platform ahead of an unverified resume', () => {
    const plan = resolveLaunchPlan(TRANSITION_RECORD, settings({ resume: true }), {
      managedAdmission: { admitted: false, refusal: 'managed_platform_unsupported' }, resumeVerified: false,
    });
    expect(plan.refusal).toBe('managed_platform_unsupported');
  });

  it('verifies a guided resume of an unmarked agent', () => {
    expect(resolveLaunchPlan({}, settings({ resume: true, strictResume: true })).refusal).toBe('resume_unverified');
    expect(resolveLaunchPlan({}, settings({ resume: true })).refusal).toBeUndefined();
  });

  it.each([
    'managed_platform_unsupported', 'managed_parts_missing', 'plugin_projection_blocked',
    'model_not_offered', 'effort_not_offered', 'resume_unverified',
    'stale_state', 'model_catalog_unavailable', 'model_catalog_fallback', 'model_catalog_stale',
    'model_alias_unverified',
  ] as const)('carries the guard refusal %s', (refusal) => {
    const plan = resolveLaunchPlan(TRANSITION_RECORD, settings(), { managedAdmission: { admitted: false, refusal } });
    expect(plan.refusal).toBe(refusal);
  });
});

describe('chat admission and outcomes', () => {
  const candidates = ['claude_agent_sdk', 'claude_stream_json'] as const;

  it('separates a start not tried from a confirmed one', () => {
    const untried = resolveLaunchPlan({}, settings(), { chatCandidates: candidates });
    expect(untried.runtime).toMatchObject({ willUseChat: true, chatStart: 'unprobed', selectedDriver: 'claude_agent_sdk' });
    const started = resolveLaunchPlan({}, settings(), {
      chatCandidates: candidates, chatOutcome: { started: true, driver: 'claude_stream_json' },
    });
    expect(started.runtime).toMatchObject({ chatStart: 'confirmed', selectedDriver: 'claude_stream_json' });
  });

  it('falls back to the terminal, and clamps there, when the start failed', () => {
    const plan = resolveLaunchPlan(
      { ...leveled('auto_edit'), orchestrator: 'codex-cli' }, settings(),
      { chatOutcome: { started: false, reason: 'handshake_failed' } },
    );
    expect(plan.runtime).toMatchObject({ willUseChat: false, process: 'pty', fallbackReason: 'handshake_failed' });
    expect(plan.access.effective).toBe('ask');
  });

  it('does not fall back for a CLI whose chat fails explicitly', () => {
    const plan = resolveLaunchPlan(
      { orchestrator: 'antigravity-cli' }, settings(), { chatOutcome: { started: false, reason: 'login_required' } },
    );
    expect(plan.refusal).toBe('chat_start_failed');
  });

  it('falls back with the policy kept when a probe read no version', () => {
    const record: LaunchRecord = { orchestrator: 'codex-cli', sandbox: 'read-only' };
    const unprobed = resolveLaunchPlan(record, settings());
    expect(unprobed.runtime).toMatchObject({ process: 'chat', chatStart: 'unprobed' });
    const unverified = resolveLaunchPlan(record, settings(), { chatCliVersion: null });
    expect(unverified.refusal).toBeUndefined();
    expect(unverified.runtime).toMatchObject({ willUseChat: false, process: 'pty', fallbackReason: 'start_failed' });
    expect(unverified.executionPolicy.sandbox).toEqual({ value: 'read-only', source: 'record' });
  });

  it('refuses Copilot chat over leftover terminal hooks', () => {
    const plan = resolveLaunchPlan({ orchestrator: 'copilot-cli' }, settings(), { copilotTerminalHooks: true });
    expect(plan.refusal).toBe('chat_hooks_conflict');
  });

  it.each([
    { version: '0.162.0', runner: 'pty', fallbackReason: 'start_failed' },
    { version: '0.163.0', runner: 'chat', fallbackReason: undefined },
  ])('gates a sandbox on Codex chat $version', ({ version, runner, fallbackReason }) => {
    const plan = resolveLaunchPlan({ orchestrator: 'codex-cli', sandbox: 'read-only' }, settings(), { chatCliVersion: version });
    expect(plan.runtime.process).toBe(runner);
    expect(plan.runtime.fallbackReason).toBe(fallbackReason);
  });
});

describe('headless command', () => {
  const quick: Partial<LaunchRequest> = { kind: 'quick' };
  const headlessProject: Partial<Omit<LaunchSettings, 'request'>> = { quickSpawnMode: 'headless', mode: 'spawn' };

  it('opens a terminal when a spawn has no mission', () => {
    expect(resolveLaunchPlan(undefined, settings(quick, headlessProject)).runtime.process).toBe('pty');
    expect(resolveLaunchPlan(undefined, settings({ ...quick, mission: 'go' }, headlessProject)).runtime.process).toBe('headless');
  });

  it('follows the command-level fact', () => {
    const declined = { headlessCommandEligible: false };
    expect(resolveLaunchPlan(undefined, settings({ ...quick, mission: 'go' }, headlessProject), declined).runtime.process).toBe('pty');
    expect(resolveLaunchPlan(undefined, settings({ ...quick, headless: true }), declined).refusal).toBe('headless_unavailable');
  });

  it('does not check a resume for a quick headless run', () => {
    const plan = resolveLaunchPlan(undefined, settings(
      { ...quick, orchestrator: 'codex-cli', sandbox: 'read-only', resume: true }, { quickSpawnMode: 'headless' },
    ));
    expect(plan.refusal).toBeUndefined();
    expect(plan.runtime.process).toBe('headless');
  });
});

describe('preview and spawn', () => {
  const record: LaunchRecord = { orchestrator: 'codex-cli' };

  it.each([
    { mode: undefined, request: undefined, value: 'codex-cli', source: 'record' },
    { mode: 'preview', request: undefined, value: 'codex-cli', source: 'record' },
    { mode: 'spawn', request: undefined, value: 'copilot-cli', source: 'project' },
    { mode: 'spawn', request: 'codex-cli', value: 'codex-cli', source: 'override' },
  ] as const)('$mode with request $request', ({ mode, request, value, source }) => {
    const plan = resolveLaunchPlan(record, settings({ orchestrator: request }, { mode, projectOrchestrator: 'copilot-cli' }));
    expect(plan.orchestrator).toEqual({ value, source });
  });

  it('falls to the app default in a spawn with no project CLI', () => {
    expect(resolveLaunchPlan(record, settings({}, { mode: 'spawn' })).orchestrator).toEqual({ value: 'claude-code', source: 'default' });
  });
});

describe('forwarded context choice and agent source', () => {
  it.each([
    { name: 'a quick agent', record: { contextWindow: 'saved' }, request: { kind: 'quick', contextWindow: 'asked' }, value: 'asked' },
    { name: 'no saved choice', record: {}, request: { contextWindow: 'asked' }, value: 'asked' },
    { name: 'a saved choice', record: { contextWindow: 'saved' }, request: { contextWindow: 'asked' }, value: 'saved' },
  ] as const)('forwards the right choice for $name', ({ record, request, value }) => {
    expect(resolveLaunchPlan(record, settings(request)).contextWindow.value).toBe(value);
  });

  it.each(['refused', 'unavailable'] as const)('reports a %s context choice', (contextWindowCheck) => {
    const plan = resolveLaunchPlan({ contextWindow: 'long' }, settings(), { contextWindowCheck });
    expect(plan.contextWindow).toEqual({ value: undefined, source: 'default', applied: false, dropped: contextWindowCheck });
  });

  it('keeps the raw agent source beside what the terminal is given', () => {
    const record: LaunchRecord = { runtimeMode: 'terminal', agentSource: '~/agents' };
    const plan = resolveLaunchPlan(record, settings(), { expandedAgentSource: '/home/me/agents' });
    expect(plan.agentSource).toMatchObject({ value: '~/agents', needsHomeExpansion: true, forwarded: '/home/me/agents' });
    expect(resolveLaunchPlan(record, settings()).agentSource.forwarded).toBeUndefined();
    expect(resolveLaunchPlan({ ...record, agentSource: '/abs' }, settings()).agentSource.forwarded).toBe('/abs');
  });
});

describe('execution policy', () => {
  it.each([
    { name: 'codex chat keeps it', provider: 'codex-cli', runtimeMode: 'chat', approvalPolicy: 'untrusted', refusal: undefined },
    { name: 'codex terminal cannot ask for untrusted', provider: 'codex-cli', runtimeMode: 'terminal', approvalPolicy: 'untrusted', refusal: 'execution_policy' },
    { name: 'another CLI refuses it', provider: 'claude-code', runtimeMode: 'chat', approvalPolicy: 'never', refusal: 'execution_policy' },
  ] as const)('$name', ({ provider, runtimeMode, approvalPolicy, refusal }) => {
    const plan = resolveLaunchPlan({ orchestrator: provider, runtimeMode, approvalPolicy }, settings());
    expect(plan.refusal).toBe(refusal);
    expect(plan.executionPolicy.approvalPolicy).toEqual({ value: approvalPolicy, source: 'record' });
  });

  it('checks the saved policy before a request overrides it', () => {
    const record = { orchestrator: 'codex-cli', sandbox: 'everything' } as unknown as LaunchRecord;
    expect(resolveLaunchPlan(record, settings({ sandbox: 'read-only' })).refusal).toBe('saved_execution_policy_invalid');
  });

  it.each([null, 'everything'])('refuses a requested sandbox of %s', (sandbox) => {
    const request = { sandbox } as unknown as Partial<LaunchRequest>;
    expect(resolveLaunchPlan({ orchestrator: 'codex-cli' }, settings(request)).refusal).toBe('execution_policy_invalid');
  });

  it('takes the request, except on resume where the saved boundary wins', () => {
    const record: LaunchRecord = { orchestrator: 'codex-cli' };
    expect(resolveLaunchPlan(record, settings({ sandbox: 'read-only' })).executionPolicy.sandbox)
      .toEqual({ value: 'read-only', source: 'override' });
    expect(resolveLaunchPlan(record, settings({ sandbox: 'read-only', resume: true })).executionPolicy.sandbox)
      .toEqual({ value: undefined, source: 'default' });
  });

  it("gives a helper its running orchestrator's boundary", () => {
    const plan = resolveLaunchPlan(
      { orchestrator: 'codex-cli', parentAgentId: 'parent' }, settings(), { parentExecutionPolicy: { sandbox: 'read-only' } },
    );
    expect(plan.executionPolicy.sandbox).toEqual({ value: 'read-only', source: 'parent' });
  });
});

describe('CLI, model, effort, context and agent file', () => {
  const record: LaunchRecord = {
    orchestrator: 'codex-cli', model: 'saved-model', effort: 'high', contextWindow: 'long',
    agentFile: 'saved-agent', agentSource: '~/saved', runtimeMode: 'terminal',
  };

  it.each([
    { name: 'request', record, request: 'copilot-cli', project: 'codex-cli', value: 'copilot-cli', source: 'override' },
    { name: 'record', record, request: undefined, project: 'copilot-cli', value: 'codex-cli', source: 'record' },
    { name: 'project', record: {}, request: undefined, project: 'copilot-cli', value: 'copilot-cli', source: 'project' },
    { name: 'app default', record: {}, request: undefined, project: undefined, value: 'claude-code', source: 'default' },
  ])('takes the CLI from the $name', ({ record: agent, request, project, value, source }) => {
    expect(resolveLaunchOrchestrator(agent, { request: { kind: 'durable', orchestrator: request }, projectOrchestrator: project }))
      .toEqual({ value, source });
  });

  it('reads the saved values', () => {
    const plan = resolveLaunchPlan(record, settings());
    expect(plan.model).toEqual({ value: 'saved-model', source: 'record' });
    expect(plan.effort).toEqual({ value: 'high', source: 'record', applied: true });
    expect(plan.contextWindow).toEqual({ value: 'long', source: 'record', applied: true });
    expect(plan.agentFile).toEqual({ value: 'saved-agent', source: 'record', applied: true });
    expect(plan.agentSource).toEqual({ value: '~/saved', source: 'record', applied: true, needsHomeExpansion: true });
  });

  it('lets the request win, except over a saved effort', () => {
    const plan = resolveLaunchPlan(record, settings({ model: 'asked', effort: 'low', agentFile: 'other', agentSource: '/other' }));
    expect(plan.model).toEqual({ value: 'asked', source: 'override' });
    expect(plan.effort).toMatchObject({ value: 'high', source: 'record' });
    expect(plan.agentFile).toMatchObject({ value: 'other', source: 'override' });
    expect(plan.agentSource).toMatchObject({ value: '/other', source: 'override' });
  });

  it('ignores an invalid saved effort', () => {
    const plan = resolveLaunchPlan({ effort: 'Not Valid' }, settings());
    expect(plan.effort).toEqual({ value: undefined, source: 'default', applied: false });
  });

  it('does not give chat the agent file', () => {
    const plan = resolveLaunchPlan({ ...record, runtimeMode: 'chat' }, settings());
    expect(plan.agentFile).toMatchObject({ value: 'saved-agent', applied: false });
    expect(plan.effort.applied).toBe(true);
  });

  it.each([
    { name: 'a durable Auto switch', reroute: { kind: 'durable_auto' }, context: undefined },
    { name: 'a helper moved to another CLI', reroute: { kind: 'helper_auto', cliChanged: true }, context: undefined },
    { name: 'a helper re-routed on its CLI', reroute: { kind: 'helper_auto', cliChanged: false }, context: 'long' },
  ] as const)('leaves saved choices behind after $name', ({ reroute, context }) => {
    const plan = resolveLaunchPlan(record, settings(), { reroute });
    expect(plan.model.value).toBeUndefined();
    expect(plan.effort.value).toBeUndefined();
    expect(plan.contextWindow.value).toBe(context);
  });

});

describe('launch wrapper MCPs', () => {
  const project = { launchWrapper: WRAPPER, defaultMcps: ['project-mcp'], projectMcpConfigs: { 'project-mcp': { flag: 'p' } } };
  const record: LaunchRecord = { runtimeMode: 'terminal', mcpIds: ['own'], mcpConfigs: { own: { flag: 'a' } } };

  it("prefers the agent's selection to the project's", () => {
    const plan = resolveLaunchPlan(record, settings({}, project));
    expect(plan.mcp).toEqual({
      enabled: true, source: 'wrapper',
      mcpIds: { value: ['own'], source: 'record' },
      mcpConfigs: { value: { own: { flag: 'a' } }, source: 'record' },
    });
  });

  it('uses the project selection for a quick agent', () => {
    const plan = resolveLaunchPlan(record, settings({ kind: 'quick' }, project));
    expect(plan.mcp.mcpIds).toEqual({ value: ['project-mcp'], source: 'project' });
    expect(plan.mcp.mcpConfigs.source).toBe('project');
  });

  it.each([
    { name: 'chat', agent: { ...record, runtimeMode: 'chat' } as LaunchRecord, rest: project, facts: {} },
    { name: 'a wrapper that fails validation', agent: record, rest: project, facts: { wrapperValid: false } },
    { name: 'no wrapper', agent: record, rest: {}, facts: {} },
    { name: 'a CLI the wrapper does not map', agent: { ...record, orchestrator: 'codex-cli' } as LaunchRecord, rest: project, facts: {} },
  ])('is off for $name', ({ agent, rest, facts }) => {
    const plan = resolveLaunchPlan(agent, settings({}, rest), facts);
    expect(plan.mcp).toMatchObject({ enabled: false, source: 'none' });
  });
});

/** Where a display reader that derives a value itself would differ from the start. */
describe('known drift from existing readers', () => {
  it('Copilot chat at Auto asks first, not the nearest lower level a picker shows', () => {
    const plan = resolveLaunchPlan({ ...leveled('auto'), orchestrator: 'copilot-cli' }, settings());
    expect(plan.access.effective).toBe('ask');
  });

  it('a helper starts below the saved level its settings show', () => {
    const plan = resolveLaunchPlan({ ...leveled('full_access'), parentAgentId: 'parent' }, settings());
    expect(savedAccess(leveled('full_access'), 'skip-all')).toBe('full_access');
    expect(plan.access.effective).toBe('ask');
  });
});
