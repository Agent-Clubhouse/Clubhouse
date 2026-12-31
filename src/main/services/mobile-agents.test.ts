import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './__test-utils__/mock-registry-resolver';
import { skipFsync } from '../../../test/skip-fsync';
import type { ManagedTemplate } from '../../shared/managed-agents-types';
import type { DurableAgentConfig } from '../../shared/types';

const managedTest = vi.hoisted(() => ({ service: null as import('./managed-agents/service').ManagedAgentsService | null, templates: [] as ManagedTemplate[], agents: new Map<string, DurableAgentConfig>() }));
vi.mock('./managed-agents', () => ({ managedAgents: () => managedTest.service ?? ({
  listTemplates: async () => managedTest.templates,
  setupFromTemplate: async (id: string) => {
    const template = managedTest.templates.find((t) => t.id === id);
    if (!template) {
      const { ManagedError } = await import('./managed-agents/service');
      throw new ManagedError('not_found');
    }
    return { setup: { version: 1, ...template.setup, templateId: id }, settings: template.settings };
  },
  saveSetup: async (_p: string, id: string, setup: DurableAgentConfig['managed']) => { managedTest.agents.get(id)!.managed = { version: 1, ...setup! }; },
}) }));
vi.mock('./agent-config', () => ({
  createDurable: vi.fn(async (_p, name, color, model, _wt, orchestrator, access, _branch, _mcps, _worktree, options) => {
    const config = { id: 'managed_new', name, color, model, orchestrator, access, ...(options?.contextWindow && { contextWindow: options.contextWindow }), createdAt: 'now', worktreePath: `/work/app/.clubhouse/agents/${name}`, branch: `${name}/standby` };
    managedTest.agents.set(config.id, config);
    return config;
  }),
  deleteDurable: vi.fn(async () => {}),
  peekCachedDurableConfig: vi.fn((_root, id) => managedTest.agents.get(id) ?? null),
  flushAgentConfig: vi.fn(async () => undefined),
  peekDurableConfigsChecked: vi.fn(async () => ({ readable: true, agents: [...managedTest.agents.values()] })),
  updateDurableConfig: vi.fn(async () => undefined),
  updateDurable: vi.fn(async () => undefined),
  getDurableConfig: vi.fn(async (_p, id) => managedTest.agents.get(id) ?? null),
}));
vi.mock('./agent-creation', async (importOriginal) => ({
  ...await importOriginal<typeof import('./agent-creation')>(),
  startDurableCreation: vi.fn(),
}));
const creationContextOptions = vi.hoisted(() => vi.fn(async () => ({ configurable: false, state: 'unsupported', label: 'Context', reason: 'This CLI has no context setting.' } as import('../../shared/context-window').ContextWindowOptions)));
const getModelOptions = vi.hoisted(() => vi.fn(async (id?: string, _opts?: unknown) => (id === 'codex-cli' ? [] : [{ id: 'default', label: 'Default' }, { id: 'opus', label: 'Opus' }])));
vi.mock('./agent-system', () => ({
  spawnAgent: vi.fn(), killAgent: vi.fn(),
  getAvailableOrchestrators: vi.fn(),
  checkAvailability: vi.fn(async () => ({ available: true })),
  resolveOrchestrator: vi.fn(async (_path: string, id?: string) => ({
    id: id ?? 'claude-code',
    checkAvailability: async () => ({ available: true }),
    getModelOptions: (opts?: unknown) => getModelOptions(id, opts),
    getContextWindowOptions: creationContextOptions,
  })),
}));
vi.mock('./dispatcher/dispatcher-settings', () => ({ dispatcherEnablement: vi.fn(() => ({ savedOn: false, enabled: false, reason: 'switch_off' })) }));
// Choose models yourself (#3191): off unless a test turns it on.
const modelsByHand = vi.hoisted(() => ({ on: false }));
vi.mock('./dispatcher/dispatcher-models', () => ({ modelsChosenByHand: () => modelsByHand.on }));
const setDispatcherModels = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock('./dispatcher/dispatcher-service', () => ({ setDispatcherModels }));
vi.mock('./agent-settings-service', () => ({
  readProjectAgentDefaults: vi.fn(async () => ({})),
  readMcpCatalog: vi.fn(async () => [{ id: 'ado', name: 'Azure DevOps', description: 'Work items', args: [{ name: 'org' }] }]),
  readDefaultMcps: vi.fn(async () => ['ado']),
}));
vi.mock('./orchestrator-settings', () => ({ getSettings: vi.fn(() => ({ enabled: ['claude-code', 'codex-cli'] })) }));
vi.mock('./chat-idle-settings', () => ({ chatIdleSettings: { getSettings: () => ({ idleTimeoutMinutes: 30 }) } }));
vi.mock('./chat-runtime-settings', () => ({
  isChatEnabled: vi.fn(() => true),
  getSettings: vi.fn(() => ({})),
  readRuntimeModeForDisplay: vi.fn((_provider: string, override?: string) => ({ state: 'ok', value: { mode: override ?? 'chat' }, inputs: [] })),
}));
vi.mock('./agent-runtime/chat-drivers', () => ({ resolveChatDriver: vi.fn((provider: string) => (provider === 'claude-code' ? {} : undefined)) }));
vi.mock('./agent-runtime', () => ({ isChatAgent: vi.fn(() => false), getAgentRuntime: vi.fn(() => undefined) }));
vi.mock('./git-service', () => ({ isInsideGitRepo: vi.fn(async () => true) }));
vi.mock('./annex-git-read', () => ({ readBranchChanges: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./free-agent-settings');
vi.mock('./orchestration-settings', () => ({
  getAutoHelpers: vi.fn(() => false), getGlobalHelperCap: vi.fn(() => 8) }));
vi.mock('./orchestration-policy', async () => {
  const shared = await import('../../shared/orchestration-policy');
  return {
    OrchestrationPolicyChangedError: class extends Error {},
    resolveOrchestrationPolicies: vi.fn(async (_path: string, agents: DurableAgentConfig[]) =>
      new Map(agents.map((a) => [a.id, shared.resolveOrchestrationPolicy(a.orchestration)]))),
    setOrchestrationPolicy: vi.fn(async () => ({ ok: true, message: 'Saved' })),
  };
});

import * as agentConfig from './agent-config';
import { startDurableCreation } from './agent-creation';
import { checkAvailability, getAvailableOrchestrators, resolveOrchestrator } from './agent-system';
import { dispatcherEnablement } from './dispatcher/dispatcher-settings';
import { readProjectAgentDefaults } from './agent-settings-service';
import { getSettings as getChatRuntimeSettings, isChatEnabled } from './chat-runtime-settings';
import { resolveChatDriver } from './agent-runtime/chat-drivers';
import { isChatAgent } from './agent-runtime';
import { isInsideGitRepo } from './git-service';
import { readBranchChanges } from './annex-git-read';
import { MobileControlError } from './mobile-control';
import { setOrchestrationPolicy, OrchestrationPolicyChangedError } from './orchestration-policy';
import * as orchestrationSettings from './orchestration-settings';
import { invalidateProviderAvailabilityDisplay } from './provider-availability-display';
import { getSettings as getOrchestratorSettings } from './orchestrator-settings';
import { clearMobileSettingsCaches } from './mobile-settings-cache';
import { buildAgentDetails, buildAgentSettings, buildAgentSettingsOptions, buildCreateOptions, createMobileAgent, maxHelpersCap, mobileExecutionPolicyFacts, updateMobileAgent, updateMobileDispatcher } from './mobile-agents';

const project = { id: 'p1', path: '/work/app' };
const orchestrator = (id: string, permissions = true) => ({ id, displayName: id, shortName: id.slice(0, 2), capabilities: { permissions } });
const agent = (extra: Partial<DurableAgentConfig> = {}): DurableAgentConfig =>
  ({ id: 'durable_1', name: 'brave-otter', color: 'indigo', createdAt: '2026-01-01', worktreePath: '/work/app/.clubhouse/agents/brave-otter', ...extra });
const allow = () => {};
async function refusal(promise: Promise<unknown>) {
  try { await promise; } catch (e) { return e as MobileControlError; }
  throw new Error('expected a refusal');
}

beforeEach(() => {
  invalidateProviderAvailabilityDisplay();
  vi.clearAllMocks();
  managedTest.service = null;
  managedTest.templates = [];
  managedTest.agents.clear();
  vi.mocked(getAvailableOrchestrators).mockReturnValue([orchestrator('claude-code'), orchestrator('codex-cli', false), orchestrator('copilot-cli')] as never);
  vi.mocked(startDurableCreation).mockImplementation(async (_path, params) => ({
    agentId: 'durable_new',
    config: { id: 'durable_new', name: params.name, color: params.color, createdAt: 'now', branch: `${params.name}/standby`, worktreePath: `/work/app/.clubhouse/agents/${params.name}`, creation: { state: 'creating', startedAt: 'now' } },
    done: Promise.resolve('ready'),
  }) as never);
});

describe('create options', () => {
  it('keeps settings availability warm without caching changed model choices', async () => {
    vi.mocked(checkAvailability).mockResolvedValue({ available: true });
    const directProbe = vi.fn(async () => ({ available: true }));
    const models = vi.fn(async () => [{ id: 'default', label: 'Default' }]);
    const claude = { checkAvailability: directProbe, getModelOptions: models };
    const codex = { checkAvailability: directProbe, getModelOptions: models };
    const resolver = vi.mocked(resolveOrchestrator);
    for (const provider of [claude, claude, codex, codex, claude, claude, codex, codex]) {
      resolver.mockResolvedValueOnce(provider as never);
    }
    const first = await buildAgentSettingsOptions(project.path);
    expect(first.orchestrators[0].models).toEqual([{ id: 'default', label: 'Default' }]);
    models.mockResolvedValue([{ id: 'new-model', label: 'New model' }]);
    const second = await buildAgentSettingsOptions(project.path);
    expect(second.orchestrators[0].models).toEqual([{ id: 'new-model', label: 'New model' }]);
    expect(models).toHaveBeenCalledTimes(4);
    expect(checkAvailability).toHaveBeenCalledTimes(2);
    expect(checkAvailability).toHaveBeenCalledWith(project.path, 'claude-code');
    expect(checkAvailability).toHaveBeenCalledWith(project.path, 'codex-cli');
    expect(directProbe).not.toHaveBeenCalled();
  });

  describe('kept warm for the settings page', () => {
    beforeEach(() => clearMobileSettingsCaches());

    it('serves one project’s lists again without asking the CLIs, until asked to refresh', async () => {
      const first = await buildAgentSettingsOptions(project.path, { refresh: false });
      const asked = getModelOptions.mock.calls.length;
      expect(asked).toBeGreaterThan(0);
      getModelOptions.mockImplementation(async () => [{ id: 'new-model', label: 'New model' }]);
      expect(await buildAgentSettingsOptions(project.path, { refresh: false })).toEqual(first);
      expect(getModelOptions).toHaveBeenCalledTimes(asked);
      const refreshed = await buildAgentSettingsOptions(project.path, { refresh: true });
      expect(refreshed.orchestrators[0].models.map((model) => model.id)).toEqual(['new-model']);
      // And a refresh is what the next page gets.
      expect(await buildAgentSettingsOptions(project.path, { refresh: false })).toEqual(refreshed);
    });

    it('asks each CLI again whether it is there for a refresh, past the short memory of that', async () => {
      invalidateProviderAvailabilityDisplay();
      const provider = { checkAvailability: vi.fn(async () => ({ available: true })), getModelOptions };
      vi.mocked(resolveOrchestrator).mockResolvedValue(provider as never);
      vi.mocked(getOrchestratorSettings).mockReturnValue({ enabled: ['claude-code'] });
      vi.mocked(checkAvailability).mockResolvedValue({ available: false, error: 'Not found' });
      expect((await buildAgentSettingsOptions(project.path, { refresh: false })).orchestrators[0].available).toBe(false);
      vi.mocked(checkAvailability).mockResolvedValue({ available: true });
      expect((await buildAgentSettingsOptions(project.path, { refresh: true })).orchestrators[0].available).toBe(true);
      expect(checkAvailability).toHaveBeenCalledTimes(2);
    });

    it('never answers for another project, or for a CLI since turned off', async () => {
      await buildAgentSettingsOptions(project.path, { refresh: false });
      const asked = getModelOptions.mock.calls.length;
      await buildAgentSettingsOptions('/work/other', { refresh: false });
      expect(getModelOptions.mock.calls.length).toBeGreaterThan(asked);
      vi.mocked(getOrchestratorSettings).mockReturnValue({ enabled: ['claude-code'] });
      expect((await buildAgentSettingsOptions(project.path, { refresh: false })).orchestrators.map((o) => o.id)).toEqual(['claude-code']);
    });
  });

  it('shows an unresolved provider as unavailable without invoking a probe', async () => {
    vi.mocked(resolveOrchestrator).mockResolvedValueOnce(undefined);
    const options = await buildAgentSettingsOptions(project.path);
    expect(options.orchestrators[0]).toMatchObject({ available: false, unavailableReason: 'Unknown orchestrator: claude-code' });
    expect(checkAvailability).not.toHaveBeenCalledWith(project.path, 'claude-code');
  });

  it('lists the enabled orchestrators with availability, permissions, chat and models', async () => {
    vi.mocked(checkAvailability).mockImplementation(async (_p, id) => (id === 'codex-cli' ? { available: false, error: 'Codex not found' } : { available: true }));
    const options = await buildCreateOptions(project);
    expect(options.orchestrators.map(o => ({ ...o, models: o.models.map(({ contextWindow: _context, ...model }) => model) }))).toEqual([
      { id: 'claude-code', displayName: 'claude-code', shortName: 'cl', available: true, permissions: true, accessLevels: ['plan', 'ask', 'auto_edit', 'auto', 'full_access'], chat: true, models: [{ id: 'default', label: 'Default' }, { id: 'opus', label: 'Opus' }] },
      { id: 'codex-cli', displayName: 'codex-cli', shortName: 'co', available: false, unavailableReason: 'Codex not found', permissions: false, accessLevels: ['ask'], chat: false, models: [{ id: 'default', label: 'Default' }] },
    ]);
    expect(options).toMatchObject({
      projectId: 'p1', personas: [], isGitRepo: true,
      mcp: { catalog: [{ id: 'ado', name: 'Azure DevOps', description: 'Work items' }], defaults: ['ado'] },
      defaults: { orchestrator: 'claude-code', color: 'indigo', model: 'default', useWorktree: true, access: 'ask' },
      freeAgentMode: { allowed: true },
    });
    expect(options.orchestrators[0].models[0].contextWindow).toMatchObject({ configurable: false, state: 'unsupported' });
    expect(options.accessLevels.map((l) => l.id)).toEqual(['plan', 'ask', 'auto_edit', 'auto', 'full_access']);
    expect(options.accessLevels[3]).toEqual({ id: 'auto', label: 'Auto', description: 'A check decides what needs your approval. It can be wrong.' });
    expect(options.colors).toContainEqual({ id: 'rose', label: 'Rose', hex: '#f43f5e' });
    expect(options.suggestedName).toMatch(/^[a-z]+-[a-z]+$/);
  });
  it('offers every enabled orchestrator, whatever an old saved profileId says (#2749)', async () => {
    vi.mocked(readProjectAgentDefaults).mockResolvedValue({ profileId: 'work' } as never);
    expect((await buildCreateOptions(project)).orchestrators.map((o) => o.id)).toEqual(['claude-code', 'codex-cli']);
    vi.mocked(readProjectAgentDefaults).mockResolvedValue({});
  });
  it('offers no worktree outside a git repo', async () => {
    vi.mocked(isInsideGitRepo).mockResolvedValueOnce(false);
    expect(await buildCreateOptions(project)).toMatchObject({ isGitRepo: false, defaults: { useWorktree: false } });
  });
});

describe('agent.create', () => {
  const create = (extra = {}) => ({ projectId: 'p1', name: 'brave-otter', color: 'indigo', ...extra });

  it('starts a durable creation with the New agent page defaults and returns the receipt', async () => {
    const result = await createMobileAgent(project, create(), allow);
    expect(startDurableCreation).toHaveBeenCalledWith('/work/app', expect.objectContaining({ name: 'brave-otter', color: 'indigo', useWorktree: true, orchestrator: 'claude-code' }));
    const params = vi.mocked(startDurableCreation).mock.calls[0][1];
    expect(params.freeAgentMode).toBeUndefined();
    expect(params.model).toBeUndefined();
    expect(result).toEqual({ agentId: 'durable_new', projectId: 'p1', name: 'brave-otter', branch: 'brave-otter/standby', worktreePath: '/work/app/.clubhouse/agents/brave-otter', state: 'creating' });
  });
  it('copies no legacy agent defaults (#3245)', async () => {
    const { readProjectAgentDefaults } = await import('./agent-settings-service');
    vi.mocked(readProjectAgentDefaults).mockResolvedValueOnce({ instructions: 'Use pnpm.' });
    const result = await createMobileAgent(project, create(), allow);
    expect(result).toMatchObject({ agentId: 'durable_new' });
    expect(result).not.toHaveProperty('legacyDefaults');
    expect(vi.mocked(startDurableCreation).mock.calls[0][2]).toBeUndefined();
  });
  it('passes the model, MCP servers and branch through, with no persona and nothing injected', async () => {
    await createMobileAgent(project, create({ model: 'opus', mcpIds: ['ado'], branchName: 'feat/otter', branchFrom: 'main' }), allow);
    const call = vi.mocked(startDurableCreation).mock.calls[0];
    expect(call[1]).toMatchObject({ model: 'opus', mcpIds: ['ado'], branchName: 'feat/otter', branchFrom: 'main' });
    expect(call[1]).not.toHaveProperty('persona');
    expect(call[2]).toBeUndefined();
  });
  it('refuses any persona with 409 managed_agent, before creating anything (#2901)', async () => {
    for (const persona of ['qa', 'pirate', 'dispatcher']) {
      expect(await refusal(createMobileAgent(project, create({ persona }), allow))).toMatchObject({
        code: 'managed_agent', statusCode: 409, detail: expect.stringContaining('Personas were retired'),
      });
    }
    expect(startDurableCreation).not.toHaveBeenCalled();
  });
  it('creates the agent when persona is null or left out: nothing to refuse (#2901)', async () => {
    for (const persona of [null, undefined]) await createMobileAgent(project, create({ persona }) as never, allow);
    expect(startDurableCreation).toHaveBeenCalledTimes(2);
    for (const call of vi.mocked(startDurableCreation).mock.calls) expect(call[1]).not.toHaveProperty('persona');
  });
  it('refuses a name that cannot be a folder and branch, with the reason', async () => {
    const err = await refusal(createMobileAgent(project, create({ name: 'my agent' }), allow));
    expect(err).toMatchObject({ code: 'invalid_name', statusCode: 400 });
    expect(err.detail).toBeTruthy();
    expect((await refusal(createMobileAgent(project, create({ branchName: 'bad..branch' }), allow))).code).toBe('invalid_branch_name');
    expect((await refusal(createMobileAgent(project, create({ folderName: 'a/b' }), allow))).code).toBe('invalid_folder_name');
    // Without a worktree the name is only a label.
    await createMobileAgent(project, create({ name: 'My Agent', useWorktree: false }), allow);
    expect(startDurableCreation).toHaveBeenCalledTimes(1);
  });
  it('refuses options the desktop would not offer', async () => {
    expect((await refusal(createMobileAgent(project, create({ color: '#ff0000' }), allow))).code).toBe('invalid_color');
    expect((await refusal(createMobileAgent(project, create({ orchestrator: 'gemini' }), allow))).code).toBe('orchestrator_unavailable');
    expect((await refusal(createMobileAgent(project, create({ mcpIds: ['kusto'] }), allow))).code).toBe('unknown_mcp');
    expect((await refusal(createMobileAgent(project, create({ useWorktree: false, branchName: 'x' }), allow))).code).toBe('worktree_options_require_worktree');
    vi.mocked(isInsideGitRepo).mockResolvedValueOnce(false);
    expect((await refusal(createMobileAgent(project, create({ useWorktree: true }), allow))).code).toBe('not_git_repo');
    expect(startDurableCreation).not.toHaveBeenCalled();
  });
  it('reports a refusal from agent-config, and rechecks authorization first', async () => {
    vi.mocked(startDurableCreation).mockRejectedValueOnce(new Error('A branch named brave-otter/standby already exists'));
    expect(await refusal(createMobileAgent(project, create(), allow))).toMatchObject({ code: 'create_refused', detail: 'A branch named brave-otter/standby already exists' });
    const revoked = () => { throw new MobileControlError('authorization_revoked', 403); };
    expect((await refusal(createMobileAgent(project, create(), revoked))).code).toBe('authorization_revoked');
    expect(startDurableCreation).toHaveBeenCalledTimes(1);
  });
});

describe('Free Agent Mode from a phone (#2462)', () => {
  const create = (extra = {}) => ({ projectId: 'p1', name: 'brave-otter', color: 'indigo', ...extra });
  const live = { live: undefined, assertAuthorized: allow };

  it('creates a free agent on a CLI with permission support', async () => {
    await createMobileAgent(project, create({ freeAgentMode: true }), allow);
    expect(vi.mocked(startDurableCreation).mock.calls[0][1].freeAgentMode).toBe(true);
  });
  it('refuses it on a CLI that sets access itself, as the New agent page does', async () => {
    expect(await refusal(createMobileAgent(project, create({ orchestrator: 'codex-cli', freeAgentMode: true }), allow))).toMatchObject({ code: 'free_agent_mode_unavailable', statusCode: 409 });
    expect(startDurableCreation).not.toHaveBeenCalled();
    await createMobileAgent(project, create({ orchestrator: 'codex-cli', freeAgentMode: false }), allow);
  });
  it('turns it on and off while the agent sleeps', async () => {
    await updateMobileAgent(project, agent(), { agentId: 'durable_1', freeAgentMode: true }, live);
    await updateMobileAgent(project, agent({ freeAgentMode: true }), { agentId: 'durable_1', freeAgentMode: false }, live);
    expect(vi.mocked(agentConfig.updateDurableConfig).mock.calls.map((c) => c[2])).toEqual([{ freeAgentMode: true }, { freeAgentMode: false }]);
  });
  it('is a spawn setting: refused while the agent runs, and on a CLI without permission support', async () => {
    expect((await refusal(updateMobileAgent(project, agent(), { agentId: 'durable_1', freeAgentMode: true }, { live: 'running', assertAuthorized: allow }))).code).toBe('agent_running');
    expect((await refusal(updateMobileAgent(project, agent({ orchestrator: 'codex-cli' }), { agentId: 'durable_1', freeAgentMode: true }, live))).code).toBe('free_agent_mode_unavailable');
    await updateMobileAgent(project, agent({ orchestrator: 'codex-cli', freeAgentMode: true }), { agentId: 'durable_1', freeAgentMode: false }, live);
    expect(agentConfig.updateDurableConfig).toHaveBeenCalledTimes(1);
  });
  it('reads as never editable on a CLI without permission support', async () => {
    expect((await buildAgentSettings(project, agent({ orchestrator: 'codex-cli' }), undefined)).settings.freeAgentMode).toEqual({ value: false, editable: 'never' });
  });
  it('refuses persona and Clubhouse mode, with words, and writes nothing (#2901)', async () => {
    const managed = agent({ managed: { version: 1, blocks: [], skills: [], mcps: [] } });
    for (const cfg of [managed, agent()]) {
      for (const change of [{ clubhouseMode: true }, { clubhouseMode: false }]) {
        expect(await refusal(updateMobileAgent(project, cfg, { agentId: 'durable_1', freeAgentMode: true, ...change }, live))).toMatchObject({
          code: 'managed_agent', statusCode: 409, detail: expect.stringContaining('Clubhouse Mode was retired'),
        });
      }
    }
    expect(await refusal(updateMobileAgent(project, managed, { agentId: 'durable_1', freeAgentMode: true, persona: 'qa' }, live))).toMatchObject({
      code: 'managed_agent', statusCode: 409, detail: expect.stringContaining('Personas were retired'),
    });
    expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled();
    // Its other settings still change.
    await updateMobileAgent(project, managed, { agentId: 'durable_1', freeAgentMode: true }, live);
    expect(agentConfig.updateDurableConfig).toHaveBeenCalledWith(project.path, 'durable_1', { freeAgentMode: true });
  });
});

describe('saved Access from a phone (#3207)', () => {
  const create = (extra = {}) => ({ projectId: 'p1', name: 'brave-otter', color: 'indigo', ...extra });
  const live = { live: undefined, assertAuthorized: allow };
  const levels = (a: { choices: Array<{ id: string }> }) => a.choices.map((c) => c.id);

  it('reads the saved level, its choices for the CLI and runtime, what it starts at and the Default access', async () => {
    const access = (await buildAgentSettings(project, agent({ access: 'auto_edit' }), undefined)).settings.access;
    expect(access).toEqual({
      value: 'auto_edit', editable: 'sleeping', startsAt: 'auto_edit', default: 'ask', applies: 'next_start',
      choices: [
        { id: 'plan', label: 'Plan', description: 'Reads and plans. Makes no changes.' },
        { id: 'ask', label: 'Ask first', description: 'Asks before edits and commands.' },
        { id: 'auto_edit', label: 'Auto-accept edits', description: 'Makes file edits without asking. Asks before commands.' },
        { id: 'auto', label: 'Auto', description: 'A check decides what needs your approval. It can be wrong.' },
        { id: 'full_access', label: 'Full access', description: 'Runs everything without asking.' },
      ],
    });
  });
  it('tells Auto from Full access, where freeAgentMode reads true for both', async () => {
    const auto = (await buildAgentSettings(project, agent({ access: 'auto', freeAgentMode: true }), undefined)).settings;
    const full = (await buildAgentSettings(project, agent({ access: 'full_access', freeAgentMode: true }), undefined)).settings;
    expect([auto.freeAgentMode.value, auto.access.value]).toEqual([true, 'auto']);
    expect([full.freeAgentMode.value, full.access.value]).toEqual([true, 'full_access']);
  });
  it('reads an agent saved before Access from its legacy flag, and a later legacy change over a stale level', async () => {
    expect((await buildAgentSettings(project, agent(), undefined)).settings.access.value).toBe('ask');
    // The old app mode is skip-all by default, so a legacy on reads as Full access.
    expect((await buildAgentSettings(project, agent({ freeAgentMode: true }), undefined)).settings.access.value).toBe('full_access');
    // An older phone turned the flag off after the level was saved: the flag wins.
    expect((await buildAgentSettings(project, agent({ access: 'auto' }), undefined)).settings.access.value).toBe('ask');
  });
  it('offers only the levels the runtime can start at, and says where a saved level starts instead', async () => {
    const terminal = (await buildAgentSettings(project, agent({ orchestrator: 'copilot-cli', runtimeMode: 'terminal', access: 'auto', freeAgentMode: true }), undefined)).settings.access;
    expect(levels(terminal)).toEqual(['ask', 'full_access']);
    expect(terminal).toMatchObject({ value: 'auto', startsAt: 'ask' });
  });
  it('offers the levels either runtime has when no runtime is saved, or Chat is off, as the desktop\'s agent settings do', async () => {
    // Copilot: chat has Plan, Ask first, Auto-accept edits and Full access; its terminal only Ask first and Full access.
    const unsaved = (await buildAgentSettings(project, agent({ orchestrator: 'copilot-cli', access: 'auto_edit' }), undefined)).settings.access;
    expect(levels(unsaved)).toEqual(['plan', 'ask', 'auto_edit', 'full_access']);
    // Where it really starts follows the runtime it starts in (a terminal here: Copilot has no chat driver in these tests).
    expect(unsaved.startsAt).toBe('ask');
    vi.mocked(isChatEnabled).mockReturnValue(false);
    try {
      const chatOff = (await buildAgentSettings(project, agent({ orchestrator: 'copilot-cli', runtimeMode: 'terminal' }), undefined)).settings.access;
      expect(levels(chatOff)).toEqual(['plan', 'ask', 'auto_edit', 'full_access']);
      // And agent.update takes what is offered.
      await updateMobileAgent(project, agent({ orchestrator: 'copilot-cli', runtimeMode: 'terminal' }), { agentId: 'durable_1', access: 'plan' }, live);
      expect(agentConfig.updateDurableConfig).toHaveBeenCalledWith(project.path, 'durable_1', { access: 'plan' });
    } finally {
      vi.mocked(isChatEnabled).mockReturnValue(true);
    }
  });
  it('reads as never editable, with only Ask first, on a CLI that sets access itself', async () => {
    const access = (await buildAgentSettings(project, agent({ orchestrator: 'codex-cli' }), undefined)).settings.access;
    expect(access).toMatchObject({ value: 'ask', editable: 'never', startsAt: 'ask' });
    expect(levels(access)).toEqual(['ask']);
  });
  it('is editable at any time on the Dispatcher', async () => {
    const access = (await buildAgentSettings(project, agent({ access: 'full_access', freeAgentMode: true }), 'running', { dispatcher: true })).settings.access;
    expect(access).toMatchObject({ value: 'full_access', editable: 'always' });
  });

  it('creates an agent at a level, which wins over freeAgentMode beside it', async () => {
    await createMobileAgent(project, create({ access: 'auto_edit', freeAgentMode: true }), allow);
    const params = vi.mocked(startDurableCreation).mock.calls[0][1];
    expect(params.access).toBe('auto_edit');
    expect(params.freeAgentMode).toBeUndefined();
  });
  it('leaves the level out on create when neither is sent, so the Default access applies', async () => {
    await createMobileAgent(project, create(), allow);
    expect(vi.mocked(startDurableCreation).mock.calls[0][1]).not.toHaveProperty('access');
  });
  it('refuses a level the CLI has no way to start at, before creating anything', async () => {
    expect(await refusal(createMobileAgent(project, create({ orchestrator: 'codex-cli', access: 'auto' }), allow))).toMatchObject({
      code: 'access_unavailable', statusCode: 409, detail: "Auto isn't a level codex-cli can start at.",
    });
    expect(startDurableCreation).not.toHaveBeenCalled();
    await createMobileAgent(project, create({ orchestrator: 'codex-cli', access: 'ask' }), allow);
    expect(startDurableCreation).toHaveBeenCalledTimes(1);
  });

  it('saves a level while the agent sleeps, and drops a legacy flag sent beside it', async () => {
    const result = await updateMobileAgent(project, agent(), { agentId: 'durable_1', access: 'plan', freeAgentMode: true }, live);
    expect(agentConfig.updateDurableConfig).toHaveBeenCalledWith(project.path, 'durable_1', { access: 'plan' });
    expect(result.settings.access).toMatchObject({ applies: 'next_start' });
  });
  it('is a spawn setting: refused while the agent runs, and nothing is saved', async () => {
    expect(await refusal(updateMobileAgent(project, agent(), { agentId: 'durable_1', access: 'auto' }, { live: 'running', assertAuthorized: allow }))).toMatchObject({ code: 'agent_running' });
    expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled();
  });
  it('checks the level against the CLI and runtime it will start on, in the same command too', async () => {
    expect(await refusal(updateMobileAgent(project, agent({ orchestrator: 'copilot-cli', runtimeMode: 'terminal' }), { agentId: 'durable_1', access: 'auto' }, live))).toMatchObject({ code: 'access_unavailable' });
    // The new CLI in the same command decides, not the saved one.
    expect(await refusal(updateMobileAgent(project, agent({ access: 'auto', freeAgentMode: true }), { agentId: 'durable_1', orchestrator: 'codex-cli', access: 'auto' }, live))).toMatchObject({ code: 'provider_change_requires_preview' });
    expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled();
    await updateMobileAgent(project, agent({ orchestrator: 'copilot-cli', runtimeMode: 'terminal' }), { agentId: 'durable_1', access: 'full_access' }, live);
    expect(agentConfig.updateDurableConfig).toHaveBeenCalledWith(project.path, 'durable_1', { access: 'full_access' });
  });
  it('keeps a saved level the runtime lacks when it is sent back unchanged', async () => {
    const cfg = agent({ orchestrator: 'copilot-cli', runtimeMode: 'terminal', access: 'auto', freeAgentMode: true });
    await updateMobileAgent(project, cfg, { agentId: 'durable_1', access: 'auto', idleSleep: 30 }, live);
    expect(agentConfig.updateDurableConfig).toHaveBeenCalledWith(project.path, 'durable_1', { access: 'auto', idleSleep: 30 });
  });
  it('changes the Dispatcher\'s level at any time, with the same checks', async () => {
    await updateMobileDispatcher(project, agent({ orchestrator: 'claude-code' }), { agentId: 'durable_1', access: 'auto' }, { live: 'running', assertAuthorized: allow });
    expect(agentConfig.updateDurableConfig).toHaveBeenCalledWith(project.path, 'durable_1', { access: 'auto' });
    expect(await refusal(updateMobileDispatcher(project, agent({ orchestrator: 'codex-cli' }), { agentId: 'durable_1', access: 'full_access' }, { live: undefined, assertAuthorized: allow }))).toMatchObject({ code: 'access_unavailable' });
  });
});

describe('agent settings', () => {
  it('names a helper\'s parent, and leaves it out for a top-level agent', async () => {
    expect(await buildAgentSettings(project, agent({ parentAgentId: 'durable_parent' }), undefined)).toMatchObject({ parentAgentId: 'durable_parent' });
    expect(await buildAgentSettings(project, agent(), undefined)).not.toHaveProperty('parentAgentId');
  });

  it('reads each setting with when it can change, persona always null (#2901)', async () => {
    const result = await buildAgentSettings(project, agent({ idleSleep: 60, persona: 'qa', model: 'opus', freeAgentMode: true }), undefined);
    expect(result).toEqual({
      agentId: 'durable_1', projectId: 'p1', state: 'sleeping', sleeping: true,
      settings: {
        name: { value: 'brave-otter', editable: 'always' },
        color: { value: 'indigo', editable: 'sleeping' },
        emoji: { value: null, editable: 'sleeping' },
        hasImageIcon: false,
        orchestrator: { value: null, editable: 'sleeping', resolved: 'claude-code', changeStartsNewSession: false },
        model: { value: 'opus', editable: 'sleeping' },
        runtime: { value: 'default', editable: 'sleeping', resolved: 'chat' },
        persona: { value: null, editable: 'never' },
        clubhouseMode: { value: null, editable: 'never', projectEnabled: false },
        freeAgentMode: { value: true, editable: 'sleeping' },
        access: expect.objectContaining({ value: 'full_access', editable: 'sleeping', startsAt: 'full_access', default: 'ask', applies: 'next_start' }),
        idleSleep: { value: 60, editable: 'always', minutes: 60, source: 'agent', applies: true },
        contextWindow: expect.objectContaining({ value: null, configurable: false, editable: 'never', kind: null, applies: ['launch', 'resume'] }),
      },
      orchestration: {
        orchestrate: false, access: 'same', control: 'hands-off', maxHelpers: 5, crossProjectHelpers: false, connectToDispatcher: false, autoHelpers: null, autoHelpersEffective: false, mcpEnabled: true,
        sources: { orchestrate: 'default', access: 'default', control: 'default', maxHelpers: 'default', crossProjectHelpers: 'default', connectToDispatcher: 'default', autoHelpers: 'default' },
        maxHelpersCap: 8, controls: ['hands-off', 'ask-before-start', 'ask-everything'], accessLevels: ['same', 'standard', 'auto', 'bypass'],
      },
    });
  });
  it('has no Clubhouse Mode switch for any agent: Clubhouse Mode was retired (#2901)', async () => {
    for (const cfg of [agent({ managed: { version: 1, blocks: [], skills: [], mcps: [] } }), agent()]) {
      const result = await buildAgentSettings(project, cfg, 'sleeping');
      expect(result.settings.clubhouseMode).toEqual({ value: null, editable: 'never', projectEnabled: false });
      expect(result.settings.persona).toEqual({ value: null, editable: 'never' });
    }
  });
  it('resolves inherited auto-sleep from the app setting, and runtime from the live agent', async () => {
    const result = await buildAgentSettings(project, agent({ orchestrator: 'codex-cli' }), 'running');
    expect(result).toMatchObject({ state: 'running', sleeping: false });
    expect(result.settings).toMatchObject({
      runtime: { value: 'default', editable: 'never', resolved: 'terminal' },
      clubhouseMode: { value: null, editable: 'never', projectEnabled: false },
      idleSleep: { value: 'inherit', minutes: 30, source: 'app', applies: false },
    });
    vi.mocked(isChatAgent).mockReturnValueOnce(true);
    expect((await buildAgentSettings(project, agent(), 'running')).settings.runtime.resolved).toBe('chat');
  });
  it('reports creating and failed agents', async () => {
    expect(await buildAgentSettings(project, agent({ creation: { state: 'creating', startedAt: 'now' } }), undefined)).toMatchObject({ state: 'creating', sleeping: false });
    expect(await buildAgentSettings(project, agent({ creation: { state: 'failed', startedAt: 'now' } }), undefined)).toMatchObject({ state: 'failed', sleeping: true });
  });
  it('offers the auto-sleep choices and the app timeout with the create options', async () => {
    const options = await buildAgentSettingsOptions('/work/app');
    expect(options.idleSleep).toEqual({ minutes: [15, 30, 60, 240], appMinutes: 30 });
    expect(options.orchestrators.map((o) => o.id)).toEqual(['claude-code', 'codex-cli']);
  });
});

describe('agent details', () => {
  it('sends the branch, worktree, MCP servers and a count-only summary of the branch changes', async () => {
    vi.mocked(readBranchChanges).mockResolvedValueOnce({
      status: 200,
      body: {
        available: true, branch: 'brave-otter/standby', base: 'main', ahead: 2, uncommitted: 1,
        files: [
          { path: 'src/a.ts', status: 'modified', additions: 10, deletions: 4 },
          { path: 'src/b.ts', status: 'added', additions: 5, deletions: 0 },
        ],
      },
    });
    const result = await buildAgentDetails(project, agent({ branch: 'brave-otter/standby', mcpIds: ['github', 'linear'] }));
    expect(readBranchChanges).toHaveBeenCalledWith('/work/app/.clubhouse/agents/brave-otter', undefined, true, '/work/app');
    expect(result).toEqual({
      branch: 'brave-otter/standby',
      worktreePath: '/work/app/.clubhouse/agents/brave-otter',
      worktree: '.clubhouse/agents/brave-otter',
      mcpIds: ['github', 'linear'],
      changes: { available: true, base: 'main', noBase: false, files: 2, additions: 15, deletions: 4, ahead: 2, uncommitted: 1 },
    });
  });
  it('reads the project folder without a worktree, and keeps a worktree outside the project whole', async () => {
    vi.mocked(readBranchChanges).mockResolvedValueOnce({ status: 200, body: { available: false, files: [] } });
    const plain = await buildAgentDetails(project, agent({ worktreePath: undefined }));
    expect(readBranchChanges).toHaveBeenCalledWith('/work/app', undefined, true, '/work/app');
    expect(plain).toMatchObject({ branch: null, worktreePath: null, worktree: null, mcpIds: [],
      changes: { available: false, base: null, files: 0, ahead: null, uncommitted: null } });
    vi.mocked(readBranchChanges).mockResolvedValueOnce({ status: 200, body: { available: true, noBase: true, files: [] } });
    const elsewhere = await buildAgentDetails(project, agent({ worktreePath: '/elsewhere/brave-otter' }));
    expect(elsewhere).toMatchObject({ worktree: '/elsewhere/brave-otter', changes: { noBase: true } });
  });
  it('leaves changes out while the agent is created or when git fails', async () => {
    expect((await buildAgentDetails(project, agent({ creation: { state: 'creating', startedAt: 'now' } }))).changes).toBeNull();
    expect(readBranchChanges).not.toHaveBeenCalled();
    vi.mocked(readBranchChanges).mockRejectedValueOnce(new Error('git missing'));
    expect((await buildAgentDetails(project, agent())).changes).toBeNull();
  });
});

describe('agent.update', () => {
  const live = { live: undefined, assertAuthorized: allow };

  it('requires a settings review to turn off isolation for a running managed agent', async () => {
    const config = agent({ managed: { version: 1, blocks: [], skills: [], mcps: [] } });
    expect((await buildAgentSettings(project, config, 'running')).settings.isolateMcps).toEqual({ value: true, editable: 'always' });
    await expect(updateMobileAgent(project, config, { agentId: config.id, isolateMcps: false }, { ...live, live: 'running' }))
      .rejects.toMatchObject({ code: 'mcp_isolation_review_required' });
    await expect(updateMobileAgent(project, agent(), { agentId: config.id, isolateMcps: false }, live))
      .rejects.toMatchObject({ code: 'managed_agent_required' });
    expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled();
  });

  it('saves spawn settings through updateDurableConfig and identity through updateDurable', async () => {
    vi.mocked(agentConfig.getDurableConfig).mockResolvedValueOnce(agent({ name: 'calm-otter', model: 'opus', idleSleep: 'never' }));
    const result = await updateMobileAgent(project, agent(), { agentId: 'durable_1', name: ' calm-otter ', color: 'rose', emoji: '🦦',
      orchestrator: 'claude-code', model: 'opus', runtime: 'terminal', idleSleep: 'never' }, live);
    expect(agentConfig.updateDurableConfig).toHaveBeenCalledWith('/work/app', 'durable_1',
      { model: 'opus', runtimeMode: 'terminal', idleSleep: 'never' });
    expect(agentConfig.updateDurable).toHaveBeenCalledWith('/work/app', 'durable_1', { name: 'calm-otter', color: 'rose', emoji: '🦦' });
    expect(result.settings).toMatchObject({ name: { value: 'calm-otter' }, model: { value: 'opus' }, idleSleep: { value: 'never', minutes: 0 } });
  });
  it.each([undefined, 'running', 'starting'] as const)('renames at live state %s through the existing identity writer without restarting or changing spawn/session fields', async live => {
    const current = agent({ model: 'opus', branch: 'keep/standby', lastSessionId: 'keep-session' });
    const saved = { ...current, name: 'calm-otter' };
    vi.mocked(agentConfig.getDurableConfig).mockResolvedValueOnce(saved);
    const authorized = vi.fn();
    const result = await updateMobileAgent(project, current, { agentId: current.id, name: ' calm-otter ' }, { live, assertAuthorized: authorized });
    expect(authorized).toHaveBeenCalled();
    expect(agentConfig.updateDurable).toHaveBeenCalledExactlyOnceWith(project.path, current.id, { name: 'calm-otter' });
    expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled();
    expect(result.settings.name).toEqual({ value: 'calm-otter', editable: 'always' });
    expect(result.state).toBe(live ?? 'sleeping');
    expect(saved).toMatchObject({ branch: 'keep/standby', lastSessionId: 'keep-session', worktreePath: current.worktreePath, model: 'opus' });
    expect(current.name).toBe('brave-otter');
  });
  it.each(['running', 'starting'] as const)('keeps mixed spawn changes atomic and existing name validation while %s', async live => {
    for (const command of [{ name: 'calm-otter', model: 'opus' }, { name: 'calm-otter', color: 'rose' }]) {
      expect(await refusal(updateMobileAgent(project, agent(), { agentId: 'durable_1', ...command }, { live, assertAuthorized: allow }))).toMatchObject({ code: 'agent_running' });
    }
    expect(await refusal(updateMobileAgent(project, agent(), { agentId: 'durable_1', name: '  ' }, { live, assertAuthorized: allow }))).toMatchObject({ code: 'invalid_name' });
    expect(agentConfig.updateDurable).not.toHaveBeenCalled(); expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled();
  });
  it('keeps the existing original-authority check after asynchronous provider resolution', async () => {
    let authorized = true;
    const { resolveOrchestrator } = await import('./agent-system');
    vi.mocked(resolveOrchestrator).mockImplementationOnce(async () => { authorized = false; return { id: 'claude-code' } as never; });
    await expect(updateMobileAgent(project, agent(), { agentId: 'durable_1', name: 'calm-otter' }, { live: 'running', assertAuthorized: () => { if (!authorized) throw new Error('revoked'); } })).rejects.toThrow('revoked');
    expect(agentConfig.updateDurable).not.toHaveBeenCalled();
  });
  it('keeps rename independent of a concurrent transition to running', async () => {
    let state: 'running' | undefined;
    const { resolveOrchestrator } = await import('./agent-system');
    vi.mocked(resolveOrchestrator).mockImplementationOnce(async () => { state = 'running'; return { id: 'claude-code' } as never; });
    await updateMobileAgent(project, agent(), { agentId: 'durable_1', name: 'calm-otter' }, { live: undefined, liveState: () => state, assertAuthorized: allow });
    expect(state).toBe('running');
    expect(agentConfig.updateDurable).toHaveBeenCalledWith(project.path, 'durable_1', { name: 'calm-otter' });
    expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled();
  });

  it('refuses generic provider writes that bypass guided preview and stopped-capture checks', async () => {
    const original = agent({ orchestrator: 'claude-code', lastSessionId: 'keep', managed: { version: 1, blocks: [], skills: [], mcps: [] } });
    expect(await refusal(updateMobileAgent(project, original, { agentId: original.id, orchestrator: 'codex-cli' }, live)))
      .toMatchObject({ code: 'provider_change_requires_preview' });
    expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled();
    expect(original.lastSessionId).toBe('keep');
  });
  it('says a new CLI starts a new session, before and after the change (#2593)', async () => {
    const withSession = agent({ orchestrator: 'claude-code', lastSessionId: 's1' });
    expect((await buildAgentSettings(project, withSession, undefined)).settings.orchestrator.changeStartsNewSession).toBe(true);
    expect((await buildAgentSettings(project, agent(), undefined)).settings.orchestrator.changeStartsNewSession).toBe(false);

    expect(await refusal(updateMobileAgent(project, withSession, { agentId: 'durable_1', orchestrator: 'codex-cli' }, live))).toMatchObject({ code: 'provider_change_requires_preview' });
    expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled();
    expect(withSession.lastSessionId).toBe('s1');
  });
  it('keeps an inherited same-provider selection inherited', async () => {
    await updateMobileAgent(project, agent(), { agentId: 'durable_1', orchestrator: 'claude-code' }, live);
    expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled();
  });
  it('clears with null, default and inherit', async () => {
    await updateMobileAgent(project, agent(), { agentId: 'durable_1', emoji: null, runtime: 'default', model: 'default', idleSleep: 'inherit' }, live);
    expect(agentConfig.updateDurableConfig).toHaveBeenCalledWith('/work/app', 'durable_1',
      { model: 'default', runtimeMode: null, idleSleep: null });
    expect(agentConfig.updateDurable).toHaveBeenCalledWith('/work/app', 'durable_1', { emoji: null });
  });
  it('changes auto-sleep while the agent runs, but nothing read at spawn', async () => {
    const running = { live: 'running' as const, assertAuthorized: allow };
    await updateMobileAgent(project, agent(), { agentId: 'durable_1', idleSleep: 15 }, running);
    expect(agentConfig.updateDurableConfig).toHaveBeenCalledWith('/work/app', 'durable_1', { idleSleep: 15 });
    // As annex-server passes it: the whole command, with its version, epoch and id.
    const command = { version: 1, epoch: 'e', commandId: 'c', type: 'agent.update', agentId: 'durable_1', idleSleep: 30 } as const;
    await updateMobileAgent(project, agent(), command, running);
    expect(agentConfig.updateDurableConfig).toHaveBeenLastCalledWith('/work/app', 'durable_1', { idleSleep: 30 });
    for (const change of [{ model: 'opus' }, { color: 'rose' }, { idleSleep: 15 as const, model: 'opus' }]) {
      const err = await refusal(updateMobileAgent(project, agent(), { agentId: 'durable_1', ...change }, running));
      expect(err).toMatchObject({ code: 'agent_running', statusCode: 409, detail: 'Sleep the agent to change these' });
    }
    expect((await refusal(updateMobileAgent(project, agent(), { agentId: 'durable_1', model: 'opus' }, { live: 'starting', assertAuthorized: allow }))).code).toBe('agent_running');
    expect(agentConfig.updateDurableConfig).toHaveBeenCalledTimes(2);
  });
  it('refuses changes the desktop would not allow, before writing anything', async () => {
    const refuse = async (change: object, cfg = agent()) => (await refusal(updateMobileAgent(project, cfg, { agentId: 'durable_1', idleSleep: 30, ...change }, live))).code;
    expect(await refuse({ name: 'two words' })).toBe('invalid_name');
    expect(await refuse({ name: '   ' })).toBe('invalid_name');
    expect(await refuse({ color: 'plaid' })).toBe('invalid_color');
    expect(await refuse({ orchestrator: 'gemini' })).toBe('orchestrator_unavailable');
    expect(await refuse({ orchestrator: 'codex-cli', runtime: 'chat' })).toBe('provider_change_requires_preview');
    // Personas were retired (#2901): any persona is refused. Clearing one (null) is a no-op, tested below.
    for (const persona of ['qa', 'pirate', 'dispatcher']) expect(await refuse({ persona })).toBe('managed_agent');
    expect(await refuse({ persona: 'qa' }, agent({ persona: 'qa' }))).toBe('managed_agent');
    expect(await refuse({ clubhouseMode: false })).toBe('managed_agent');
    expect(await refuse({}, agent({ creation: { state: 'creating', startedAt: 'now' } }))).toBe('agent_creating');
    vi.mocked(isChatEnabled).mockReturnValueOnce(false);
    expect(await refuse({ runtime: 'chat' })).toBe('runtime_unavailable');
    expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled();
    expect(agentConfig.updateDurable).not.toHaveBeenCalled();
  });
  it('takes persona: null as a no-op, asleep or awake, and saves the rest (#2901)', async () => {
    const result = await updateMobileAgent(project, agent({ persona: 'qa' }), { agentId: 'durable_1', persona: null }, live);
    expect(result.settings.persona).toEqual({ value: null, editable: 'never' });
    expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled();
    expect(agentConfig.updateDurable).not.toHaveBeenCalled();
    await updateMobileAgent(project, agent(), { agentId: 'durable_1', persona: null, idleSleep: 30 }, live);
    expect(agentConfig.updateDurableConfig).toHaveBeenCalledWith('/work/app', 'durable_1', { idleSleep: 30 });
    // Not a spawn setting while it runs, since it changes nothing.
    await updateMobileAgent(project, agent(), { agentId: 'durable_1', persona: null, idleSleep: 15 }, { live: 'running', assertAuthorized: allow });
    expect(agentConfig.updateDurableConfig).toHaveBeenLastCalledWith('/work/app', 'durable_1', { idleSleep: 15 });
    // A managed agent too.
    const managed = agent({ managed: { version: 1, blocks: [], skills: [], mcps: [] } });
    await updateMobileAgent(project, managed, { agentId: 'durable_1', persona: null, freeAgentMode: true }, live);
    expect(agentConfig.updateDurableConfig).toHaveBeenLastCalledWith('/work/app', 'durable_1', { freeAgentMode: true });
  });
  it('lets an agent without a worktree keep a free-form name', async () => {
    await updateMobileAgent(project, agent({ worktreePath: undefined }), { agentId: 'durable_1', name: 'Release notes' }, live);
    expect(agentConfig.updateDurable).toHaveBeenCalledWith('/work/app', 'durable_1', { name: 'Release notes' });
  });
  it('rechecks authorization before writing', async () => {
    const revoked = () => { throw new MobileControlError('authorization_revoked', 403); };
    expect((await refusal(updateMobileAgent(project, agent(), { agentId: 'durable_1', idleSleep: 30 }, { live: undefined, assertAuthorized: revoked }))).code).toBe('authorization_revoked');
    expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled();
  });
});

describe('orchestration policy from a phone (#2228)', () => {
  beforeEach(() => { vi.mocked(agentConfig.getDurableConfig).mockResolvedValue(null); });

  it('shows the resolved policy, which fields the agent overrides, and the choices', async () => {
    const { orchestration } = await buildAgentSettings(project, agent({ orchestration: { orchestrate: true, control: 'ask-everything' } }), undefined);
    expect(orchestration).toMatchObject({
      orchestrate: true, control: 'ask-everything', access: 'same', maxHelpers: 5, maxHelpersCap: 8,
      sources: { orchestrate: 'agent', control: 'agent', access: 'default', maxHelpers: 'default' },
    });
  });

  it('caps the helper limit at the hard limit even when the app-wide cap is higher', async () => {
    vi.mocked(orchestrationSettings.getGlobalHelperCap).mockReturnValueOnce(500);
    expect(maxHelpersCap()).toBe(100);
  });

  it('writes a partial patch through the desktop service, while the agent runs too', async () => {
    await updateMobileAgent(project, agent(), { agentId: 'durable_1', orchestration: { orchestrate: true, maxHelpers: 8, control: 'ask-before-start', access: 'auto' } }, { live: 'running', assertAuthorized: allow });
    expect(setOrchestrationPolicy).toHaveBeenCalledWith('/work/app', 'durable_1', { orchestrate: true, maxHelpers: 8, control: 'ask-before-start', access: 'auto' }, { surface: 'mobile' });
    expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled();
  });

  it('clears a field with null, and every override with a null object', async () => {
    await updateMobileAgent(project, agent(), { agentId: 'durable_1', orchestration: { control: null } }, { live: undefined, assertAuthorized: allow });
    expect(setOrchestrationPolicy).toHaveBeenLastCalledWith('/work/app', 'durable_1', { control: null }, { surface: 'mobile' });
    await updateMobileAgent(project, agent(), { agentId: 'durable_1', orchestration: null }, { live: undefined, assertAuthorized: allow });
    expect(setOrchestrationPolicy).toHaveBeenLastCalledWith('/work/app', 'durable_1',
      { orchestrate: null, access: null, control: null, maxHelpers: null, crossProjectHelpers: null, connectToDispatcher: null, autoHelpers: null }, { surface: 'mobile' });
  });

  it('refuses invalid fields with the reason, before writing anything', async () => {
    const update = (orchestration: unknown) => refusal(updateMobileAgent(project, agent(), { agentId: 'durable_1', name: 'calm-otter', orchestration } as never, { live: undefined, assertAuthorized: allow }));
    expect(await update({ maxHelpers: 9 })).toMatchObject({ code: 'invalid_orchestration', statusCode: 400, detail: 'maxHelpers must be a whole number from 1 to 8' });
    expect(await update({ maxHelpers: 0 })).toMatchObject({ code: 'invalid_orchestration', detail: 'maxHelpers must be a whole number from 1 to 8' });
    expect(await update({ maxHelpers: 2.5 })).toMatchObject({ code: 'invalid_orchestration' });
    expect(await update({ control: 'yolo' })).toMatchObject({ code: 'invalid_orchestration', detail: 'control must be one of hands-off, ask-before-start, ask-everything' });
    expect(await update({ access: 'root' })).toMatchObject({ code: 'invalid_orchestration', detail: 'access must be one of same, standard, auto, bypass' });
    expect(await update({ orchestrate: 'yes' })).toMatchObject({ code: 'invalid_orchestration', detail: 'orchestrate must be a boolean' });
    expect(await update({ instructions: 'x' })).toMatchObject({ code: 'invalid_orchestration', detail: 'Unknown orchestration policy field: instructions' });
    expect(await update({})).toMatchObject({ code: 'invalid_orchestration' });
    expect(setOrchestrationPolicy).not.toHaveBeenCalled();
    expect(agentConfig.updateDurable).not.toHaveBeenCalled();
  });

  it('refuses turning orchestration off while helpers are live, and writes nothing else', async () => {
    vi.mocked(setOrchestrationPolicy).mockResolvedValueOnce({ ok: false, message: 'brave-otter has 2 helper(s). Choose whether to keep or dispose them first.', needsHelperChoice: { helperIds: ['h1', 'h2'] } });
    const err = await refusal(updateMobileAgent(project, agent(), { agentId: 'durable_1', idleSleep: 30, orchestration: { orchestrate: false } }, { live: undefined, assertAuthorized: allow }));
    expect(err).toMatchObject({ code: 'orchestration_has_helpers', statusCode: 409, detail: expect.stringContaining('2 helper(s)') });
    expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled();
  });

  it('sets the policy on a new agent, and refuses a bad one before creating it', async () => {
    const create = { projectId: 'p1', name: 'calm-otter', color: 'indigo' };
    await createMobileAgent(project, { ...create, orchestration: { orchestrate: true, maxHelpers: 4 } }, allow);
    expect(setOrchestrationPolicy).toHaveBeenCalledWith('/work/app', 'durable_new', { orchestrate: true, maxHelpers: 4 }, { surface: 'mobile' });
    vi.mocked(startDurableCreation).mockClear();
    expect(await refusal(createMobileAgent(project, { ...create, orchestration: { control: 'nope' } } as never, allow))).toMatchObject({ code: 'invalid_orchestration' });
    expect(await refusal(createMobileAgent(project, { ...create, orchestration: { control: null } } as never, allow))).toMatchObject({ code: 'invalid_orchestration' });
    expect(await refusal(createMobileAgent(project, { ...create, orchestration: { maxHelpers: 50 } }, allow))).toMatchObject({ code: 'invalid_orchestration' });
    expect(startDurableCreation).not.toHaveBeenCalled();
  });
});

describe('cross-project helpers and Connect to Dispatcher (#2512, #2534)', () => {
  beforeEach(() => { vi.mocked(agentConfig.getDurableConfig).mockResolvedValue(null); });

  it('shows both with where they come from', async () => {
    const { orchestration } = await buildAgentSettings(project, agent({ orchestration: { orchestrate: true, crossProjectHelpers: true } }), undefined);
    expect(orchestration).toMatchObject({
      // Unset, it follows orchestrate (#2578).
      crossProjectHelpers: true, connectToDispatcher: true,
      sources: { crossProjectHelpers: 'agent', connectToDispatcher: 'default' },
    });
  });

  it('writes both, and turns Connect to Dispatcher on only while the Dispatcher is on', async () => {
    await updateMobileAgent(project, agent(), { agentId: 'durable_1', orchestration: { crossProjectHelpers: true, connectToDispatcher: false } }, { live: undefined, assertAuthorized: allow });
    expect(setOrchestrationPolicy).toHaveBeenLastCalledWith('/work/app', 'durable_1', { crossProjectHelpers: true, connectToDispatcher: false }, { surface: 'mobile' });
    vi.mocked(setOrchestrationPolicy).mockClear();
    const off = await refusal(updateMobileAgent(project, agent(), { agentId: 'durable_1', orchestration: { connectToDispatcher: true } }, { live: undefined, assertAuthorized: allow }));
    expect(off).toMatchObject({ code: 'dispatcher_off', statusCode: 409 });
    expect(await refusal(createMobileAgent(project, { projectId: 'p1', name: 'calm-otter', color: 'indigo', orchestration: { connectToDispatcher: true } }, allow)))
      .toMatchObject({ code: 'dispatcher_off' });
    expect(setOrchestrationPolicy).not.toHaveBeenCalled();
    vi.mocked(dispatcherEnablement).mockReturnValue({ savedOn: true, enabled: true, reason: null });
    await updateMobileAgent(project, agent(), { agentId: 'durable_1', orchestration: { connectToDispatcher: true } }, { live: undefined, assertAuthorized: allow });
    expect(setOrchestrationPolicy).toHaveBeenLastCalledWith('/work/app', 'durable_1', { connectToDispatcher: true }, { surface: 'mobile' });
    vi.mocked(dispatcherEnablement).mockReturnValue({ savedOn: false, enabled: false, reason: 'switch_off' });
  });
});

describe('the Clubhouse MCP always runs', () => {
  beforeEach(() => {
    vi.mocked(agentConfig.getDurableConfig).mockResolvedValue(null);
    vi.mocked(setOrchestrationPolicy).mockClear();
  });

  const legacyOff = { mcpOverride: false } as never;

  it('shows mcpEnabled true and the switches as saved, whatever an old mcpOverride says', async () => {
    const { orchestration } = await buildAgentSettings(project, agent({ ...(legacyOff as object), orchestration: { orchestrate: true, crossProjectHelpers: true } }), undefined);
    expect(orchestration).toMatchObject({ mcpEnabled: true, orchestrate: true, crossProjectHelpers: true, sources: { orchestrate: 'agent' } });
    expect(orchestration).not.toHaveProperty('mcpReportOnly');
  });

  it('takes turning a switch on, whatever an old mcpOverride says', async () => {
    await updateMobileAgent(project, agent(legacyOff), { agentId: 'durable_1', orchestration: { orchestrate: true } } as never, { live: undefined, assertAuthorized: allow });
    expect(setOrchestrationPolicy).toHaveBeenLastCalledWith('/work/app', 'durable_1', { orchestrate: true }, { surface: 'mobile' });
  });
});

describe('model options (#2569)', () => {
  it('list the CLI\'s own login, with no env override, as GET_MODEL_OPTIONS does', async () => {
    await buildAgentSettingsOptions('/work/app');
    expect(getModelOptions).toHaveBeenCalledWith('claude-code', undefined);
  });
});

describe('the Dispatcher from a phone (#2533)', () => {
  const folder = { id: '__dispatcher__', path: '/Users/me/.clubhouse/dispatcher' };
  const dispatcherAgent = (extra: Partial<DurableAgentConfig> = {}): DurableAgentConfig =>
    ({ id: 'durable_d', name: 'Dispatcher', color: 'indigo', createdAt: '2026-01-01', orchestrator: 'claude-code', freeAgentMode: true, ...extra });
  const update = (command: Record<string, unknown>, live: 'running' | undefined = undefined, config = dispatcherAgent()) =>
    updateMobileDispatcher(folder, config, { agentId: 'durable_d', ...command }, { live, assertAuthorized: allow });

  beforeEach(() => {
    vi.mocked(agentConfig.getDurableConfig).mockResolvedValue(null);
    modelsByHand.on = false;
    setDispatcherModels.mockClear();
  });

  it('reads Settings > Dispatcher: CLI, model, runtime and Free agent mode at any time, the rest never, no orchestration', async () => {
    const settings = await buildAgentSettings(folder, dispatcherAgent(), 'running', { dispatcher: true });
    expect(settings).toMatchObject({ isDispatcher: true, orchestration: null, state: 'running' });
    expect(settings.settings).toMatchObject({
      name: { editable: 'never' }, color: { editable: 'never' }, emoji: { editable: 'never' }, persona: { editable: 'never' },
      clubhouseMode: { editable: 'never', value: null }, orchestrator: { editable: 'always' }, model: { editable: 'always' },
      runtime: { editable: 'always' }, freeAgentMode: { editable: 'always' }, idleSleep: { editable: 'always' },
    });
    expect((await buildAgentSettings(project, agent(), undefined))).not.toHaveProperty('isDispatcher');
  });

  it('lists the settings Settings > Dispatcher no longer honors, by whether the models are chosen by hand (#3206)', async () => {
    expect((await buildAgentSettings(folder, dispatcherAgent(), undefined, { dispatcher: true })).notHonored).toEqual([
      { setting: 'model', reason: 'behavior' }, { setting: 'contextWindow', reason: 'behavior' },
      { setting: 'runtime', reason: 'not_offered' }, { setting: 'freeAgentMode', reason: 'not_offered' }, { setting: 'access', reason: 'not_offered' },
    ]);
    modelsByHand.on = true;
    try {
      // CLI, model and context are the pick for talking with you, so they stay.
      expect((await buildAgentSettings(folder, dispatcherAgent(), undefined, { dispatcher: true })).notHonored?.map((n) => n.setting)).toEqual(['runtime', 'freeAgentMode', 'access']);
    } finally {
      modelsByHand.on = false;
    }
    expect(await buildAgentSettings(project, agent(), undefined)).not.toHaveProperty('notHonored');
  });

  it('reads the same with a config from before #2901 that still has persona: dispatcher', async () => {
    const settings = await buildAgentSettings(folder, dispatcherAgent({ persona: 'dispatcher' }), undefined, { dispatcher: true });
    expect(settings).toMatchObject({ isDispatcher: true, orchestration: null });
    expect(settings.settings.persona).toEqual({ value: null, editable: 'never' });
  });

  it('has no changes to show: its folder is no git repo', async () => {
    expect((await buildAgentDetails(folder, dispatcherAgent(), { dispatcher: true })).changes).toBeNull();
    expect(readBranchChanges).not.toHaveBeenCalled();
  });

  it('changes CLI, model, runtime, Free agent mode and auto-sleep, also while it runs', async () => {
    await update({ model: 'opus', runtime: 'terminal', freeAgentMode: false, idleSleep: 30 }, 'running');
    expect(agentConfig.updateDurableConfig).toHaveBeenCalledWith(folder.path, 'durable_d', { model: 'opus', runtimeMode: 'terminal', freeAgentMode: false, idleSleep: 30 });
    expect(agentConfig.updateDurable).not.toHaveBeenCalled();
  });

  it('requires guided preview for a cross-provider Dispatcher change outside the by-hand workflow', async () => {
    expect(await refusal(update({ orchestrator: 'codex-cli' }))).toMatchObject({ code: 'provider_change_requires_preview' });
    expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled();
  });

  it('refuses what Settings > Dispatcher does not offer, before writing anything', async () => {
    for (const command of [{ name: 'Boss' }, { color: 'rose' }, { emoji: '🧭' }, { persona: 'qa' }, { persona: null }, { clubhouseMode: true }, { orchestration: { orchestrate: true } }, { orchestration: null }]) {
      expect(await refusal(update({ idleSleep: 30, ...command }))).toMatchObject({ code: 'dispatcher_locked', statusCode: 409 });
    }
    expect(await refusal(update({ model: 'gpt-9' }))).toMatchObject({ code: 'invalid_model', statusCode: 400 });
    expect(await refusal(update({ orchestrator: 'unknown-cli' }))).toMatchObject({ code: 'orchestrator_unavailable' });
    expect(await refusal(update({ orchestrator: 'codex-cli', freeAgentMode: true }))).toMatchObject({ code: 'provider_change_requires_preview' });
    expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled();
  });

  it('saves a CLI, model or context change as the pick for talking with you while the models are chosen by hand (#3191)', async () => {
    modelsByHand.on = true;
    await update({ orchestrator: 'codex-cli', idleSleep: 30 });
    expect(setDispatcherModels).toHaveBeenLastCalledWith({ role: 'chat', provider: 'codex-cli' });
    // What isn't a pick is saved on the record as before.
    expect(agentConfig.updateDurableConfig).toHaveBeenLastCalledWith(folder.path, 'durable_d', { idleSleep: 30 });
    vi.mocked(agentConfig.updateDurableConfig).mockClear();
    await update({ model: 'opus' }, 'running');
    expect(setDispatcherModels).toHaveBeenLastCalledWith({ role: 'chat', model: 'opus' });
    expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled();
    // Still checked against the CLI's list first.
    expect(await refusal(update({ model: 'gpt-9' }))).toMatchObject({ code: 'invalid_model' });
    expect(setDispatcherModels).toHaveBeenCalledTimes(2);
  });

  it('writes nothing when the pick is refused, and answers with the phone\'s codes (QA L8)', async () => {
    modelsByHand.on = true;
    setDispatcherModels.mockRejectedValueOnce(new Error('Its record refused the pick.'));
    expect(await refusal(update({ model: 'opus', idleSleep: 30, runtime: 'terminal' }))).toMatchObject({ code: 'invalid_model', statusCode: 400, detail: 'Its record refused the pick.' });
    setDispatcherModels.mockRejectedValueOnce(new Error('300K isn’t offered for this model.'));
    expect(await refusal(update({ contextWindow: '300000', idleSleep: 30 }))).toMatchObject({ code: 'invalid_context_window', statusCode: 400 });
    expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled();
  });

  it('keeps its current CLI choosable after it was turned off for new agents', async () => {
    vi.mocked(getAvailableOrchestrators).mockReturnValue([orchestrator('codex-cli', false)] as never);
    await update({ orchestrator: 'claude-code' }, undefined, dispatcherAgent({ orchestrator: undefined }));
    expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled();
  });
});


describe('managed agent.create v1', () => {
  const command = { projectId: 'p1', name: 'managed-otter', color: 'emerald', managed: true };
  const template = (extra = {}): ManagedTemplate => ({
    id: 'tpl', name: 'Lead', description: 'Coordinates work', builtin: false, updatedAt: 'now',
    setup: { blocks: ['identity'], skills: ['build'], mcps: ['clubhouse'] },
    settings: { orchestrator: 'claude-code', model: 'opus', access: 'plan' }, ...extra,
  });

  it('lists only listed templates, Built-in first, with stable order and only fixed settings', async () => {
    managedTest.templates = [template({ id: 'user-b' }), template({ id: 'builtin-b', builtin: true, settings: {} }), template({ id: 'retired', retired: true }), template({ id: 'user-a', settings: { model: 'default' } }), template({ id: 'builtin-a', builtin: true })];
    expect((await buildCreateOptions(project)).managed).toEqual({ defaultOn: true, templates: [
      { id: 'builtin-b', name: 'Lead', description: 'Coordinates work', builtin: true },
      { id: 'builtin-a', name: 'Lead', description: 'Coordinates work', builtin: true, orchestrator: 'claude-code', model: 'opus', access: 'plan' },
      { id: 'user-b', name: 'Lead', description: 'Coordinates work', builtin: false, orchestrator: 'claude-code', model: 'opus', access: 'plan' },
      { id: 'user-a', name: 'Lead', description: 'Coordinates work', builtin: false, model: 'default' },
    ] });
  });

  it.each([{}, { orchestrator: 'codex-cli', model: 'gpt-5' }])('produces the desktop template setup/config with runtime overrides %j', async (overrides) => {
    managedTest.templates = [template()];
    const { createManagedAgent } = await import('./managed-agents/agents');
    const desktop = structuredClone(await createManagedAgent(project.path, { name: command.name, color: command.color, templateId: 'tpl', settings: overrides }));
    const result = await createMobileAgent(project, { ...command, templateId: 'tpl', ...overrides }, allow);
    expect(managedTest.agents.get(result.agentId)).toEqual(desktop);
    expect(desktop.managed).toEqual({ version: 1, ...template().setup, templateId: 'tpl' });
    expect(desktop).toMatchObject({ orchestrator: 'claude-code', model: 'opus', access: 'plan', ...overrides });
    expect(startDurableCreation).not.toHaveBeenCalled();
  });

  it('uses the desktop blank seed, keeps legacy values and never copies legacy defaults', async () => {
    const { createManagedAgent } = await import('./managed-agents/agents');
    const desktop = structuredClone(await createManagedAgent(project.path, { name: command.name, color: command.color }));
    vi.mocked(readProjectAgentDefaults).mockResolvedValueOnce({ instructions: 'Use pnpm.' });
    const result = await createMobileAgent(project, { ...command, blank: true }, allow);
    expect(managedTest.agents.get(result.agentId)).toEqual(desktop);
    expect(desktop.managed).toEqual({ version: 1, blocks: ['builtin-block-identity'], skills: [], mcps: ['builtin-mcp-clubhouse'] });
    expect(vi.mocked(agentConfig.createDurable).mock.lastCall).toHaveLength(7);
    vi.mocked(readProjectAgentDefaults).mockResolvedValue({});
  });

  it.each([
    [{ templateId: 'tpl', blank: true }, 'invalid_managed_selection', 400],
    [{}, 'invalid_managed_selection', 400],
    [{ blank: false }, 'invalid_managed_selection', 400],
    [{ managed: false, templateId: 'tpl' }, 'managed_required', 400],
    [{ managed: undefined, blank: true }, 'managed_required', 400],
    [{ templateId: 'missing' }, 'template_not_found', 404],
    ...['useWorktree', 'mcpIds', 'branchName', 'branchFrom', 'folderName', 'freeAgentMode', 'access', 'orchestration'].map((key) => [{ blank: true, [key]: false }, 'managed_options_conflict', 400]),
  ])('refuses managed combination %j with %s', async (extra, code, statusCode) => {
    expect(await refusal(createMobileAgent(project, { ...command, ...extra }, allow))).toMatchObject({ code, statusCode, detail: expect.any(String) });
    expect(agentConfig.createDurable).not.toHaveBeenCalled();
    expect(startDurableCreation).not.toHaveBeenCalled();
  });

  it('returns template_not_found when a listed template was removed while the sheet was open', async () => {
    managedTest.templates = [template()];
    expect((await buildCreateOptions(project)).managed.templates).toHaveLength(1);
    managedTest.templates = [];
    expect(await refusal(createMobileAgent(project, { ...command, templateId: 'tpl' }, allow))).toMatchObject({ code: 'template_not_found', statusCode: 404 });
    expect(agentConfig.createDurable).not.toHaveBeenCalled();
  });

  it('rechecks authorization after preparation and preserves persona refusal', async () => {
    const revoked = () => { throw new MobileControlError('authorization_revoked', 403); };
    expect(await refusal(createMobileAgent(project, { ...command, blank: true }, revoked))).toMatchObject({ code: 'authorization_revoked', statusCode: 403 });
    expect(await refusal(createMobileAgent(project, { ...command, blank: true, persona: 'qa' }, allow))).toMatchObject({ code: 'managed_agent', statusCode: 409 });
    expect(agentConfig.createDurable).not.toHaveBeenCalled();
  });
});


it('mobile and desktop create identical managed configs using the real library, including blank (#3538)', async () => {
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const { createAssetCatalogStore } = await import('./asset-catalog/store');
  const { createManagedStateStore } = await import('./managed-agents/state-store');
  const { createManagedAgentsService } = await import('./managed-agents/service');
  const { createManagedAgent } = await import('./managed-agents/agents');
  const { withSettingsSurface } = await import('./settings-audit');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mobile-managed-create-'));
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-15T20:00:00.000Z'));
  const user = <T>(fn: () => T) => withSettingsSurface('ui', undefined, fn);
  // Parts and the library are written for real; only the per-write fsync (several ms each on hosted Windows) is skipped.
  const fsync = await skipFsync();
  try {
    const service = createManagedAgentsService({
      catalog: createAssetCatalogStore({ dir: path.join(dir, 'catalog') }),
      state: createManagedStateStore(path.join(dir, 'state')),
      listProjects: async () => [], listAgents: async () => [...managedTest.agents.values()],
      getAgent: async (_p, id) => managedTest.agents.get(id) ?? null,
      setManagedSetup: async (_p, id, setup) => { managedTest.agents.get(id)!.managed = setup!; },
      isRunning: () => false,
    });
    managedTest.service = service;
    await service.ensureBuiltins();
    const template = await user(() => service.saveTemplate({ name: 'Lead', description: 'Real template',
      setup: { blocks: ['builtin-block-identity'], skills: [], mcps: ['builtin-mcp-clubhouse'] },
      settings: { orchestrator: 'claude-code', model: 'opus', access: 'plan', effort: 'high', idleSleep: 'never' },
    }));
    vi.mocked(agentConfig.updateDurableConfig).mockImplementation(async (_p, id, updates) => { Object.assign(managedTest.agents.get(id)!, updates); });
    for (const variant of [{ templateId: template.id }, { templateId: template.id, orchestrator: 'codex-cli', model: 'gpt-5' }, { blank: true }] as const) {
      const identity = { name: 'managed-otter', color: 'emerald' };
      const settings = { ...('orchestrator' in variant && { orchestrator: variant.orchestrator }), ...('model' in variant && { model: variant.model }) };
      const desktop = structuredClone(await user(() => createManagedAgent(project.path, { ...identity, ...('templateId' in variant && { templateId: variant.templateId }), settings })));
      const result = await user(() => createMobileAgent(project, { projectId: project.id, ...identity, managed: true, ...variant }, allow));
      expect(managedTest.agents.get(result.agentId)).toEqual(desktop);
      if ('templateId' in variant) expect(desktop).toMatchObject({ effort: 'high', idleSleep: 'never', access: 'plan', managed: { templateId: template.id } });
      else expect(desktop.managed).toMatchObject({ version: 1, blocks: ['builtin-block-identity'], skills: [], mcps: ['builtin-mcp-clubhouse'] });
      expect(vi.mocked(agentConfig.createDurable).mock.lastCall).toEqual([project.path, identity.name, identity.color, desktop.model, true, desktop.orchestrator, desktop.access]);
      expect(desktop).toMatchObject({ worktreePath: '/work/app/.clubhouse/agents/managed-otter', branch: 'managed-otter/standby' });
    }
    expect(startDurableCreation).not.toHaveBeenCalled();
  } finally {
    fsync.restore();
    vi.useRealTimers();
    managedTest.service = null;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// Native store/registration and mixed-effect proof lives in mobile-execution-policy-native.test.
describe('PHONE16 mobile service guarded acceptance', () => {
  const live = { live: undefined, assertAuthorized: allow };
  function setup(overrides: Partial<DurableAgentConfig> = {}) {
    const original = agent({ orchestrator: 'codex-cli', sandbox: 'read-only', approvalPolicy: 'never', ...overrides });
    const saved = structuredClone(original); managedTest.agents.set(original.id, saved);
    let accepted = false;
    const policy = { original, facts: { provider: 'codex-cli', runtime: 'terminal' as const }, assertAuthorized: vi.fn(),
      precondition: { prepare: vi.fn(async () => {}), check: vi.fn(() => { accepted = true; }) }, accepted: () => accepted, release: vi.fn(async () => {}) };
    vi.mocked(agentConfig.updateDurableConfig).mockImplementation(async (_root, _id, updates, _before, guard, _persisted, identity) => {
      await guard?.prepare(); guard?.check(saved);
      for (const [key, value] of Object.entries(updates)) { if (value === null) delete (saved as unknown as Record<string, unknown>)[key]; else Object.assign(saved, { [key]: value }); }
      Object.assign(saved, identity);
    });
    return { original, saved, policy };
  }
  it('commits and reads back a paired MCP opt-out for a running managed agent', async () => {
    const { original, saved, policy } = setup({ managed: { version: 1, blocks: [], skills: [], mcps: [] } });
    const result = await updateMobileAgent(project, original, { agentId: original.id, isolateMcps: false }, { ...live, live: 'running', policy });
    expect(result.settings.isolateMcps).toEqual({ value: false, editable: 'always' });
    expect(saved.isolateMcps).toBe(false);
    expect(policy.precondition.check).toHaveBeenCalledOnce();
    expect(agentConfig.flushAgentConfig).toHaveBeenCalledOnce();
    expect(policy.assertAuthorized).toHaveBeenCalled();
  });
  it.each([false, true])('confirms mobile native settings after deterministic cache eviction (orchestration=%s)', async orchestration => {
    const { original, saved, policy } = setup();
    const accept = (guard?: import('./agent-config').ManagedSetupCommitPrecondition) => {
      guard?.accepted?.(structuredClone(saved));
      vi.mocked(agentConfig.peekCachedDurableConfig).mockReturnValue(null);
    };
    if (orchestration) vi.mocked(setOrchestrationPolicy).mockImplementationOnce(async (_root, _id, patch, options) => {
      await options?.agentPrecondition?.prepare(); options?.agentPrecondition?.check(saved);
      Object.assign(saved, options?.settingsUpdates, options?.identityUpdates, { orchestration: patch });
      accept(options?.agentPrecondition); return { ok: true, message: 'Saved' };
    });
    else {
      const write = vi.mocked(agentConfig.updateDurableConfig).getMockImplementation()!;
      vi.mocked(agentConfig.updateDurableConfig).mockImplementationOnce(async (...args) => { await write(...args); accept(args[4]); });
    }
    const result = await updateMobileAgent(project, original, { agentId: original.id, sandbox: 'workspace-write', name: 'human-named', ...(orchestration && { orchestration: { maxHelpers: 2 } }) }, { ...live, policy });
    expect(result.settings).toMatchObject({ name: { value: 'human-named' } });
    expect(agentConfig.flushAgentConfig).toHaveBeenCalledOnce();
    expect(agentConfig.peekDurableConfigsChecked).toHaveBeenCalledWith(project.path, { strict: true });
    expect(saved).toMatchObject({ sandbox: 'workspace-write', name: 'human-named' });
    expect(policy.assertAuthorized).toHaveBeenCalled();
  });
  it('keeps evicted-cache confirmation unknown when the accepted patch is absent from the primary', async () => {
    const { original, saved, policy } = setup();
    vi.mocked(agentConfig.updateDurableConfig).mockImplementationOnce(async (_root, _id, updates, _before, guard, _persisted, identity) => {
      await guard?.prepare(); guard?.check(saved); Object.assign(saved, updates, identity);
      guard?.accepted?.(structuredClone(saved));
      vi.mocked(agentConfig.peekCachedDurableConfig).mockReturnValue(null);
      vi.mocked(agentConfig.peekDurableConfigsChecked).mockResolvedValueOnce({ readable: true, agents: [{ ...saved, name: 'not-saved' }] });
    });
    await expect(updateMobileAgent(project, original, { agentId: original.id, sandbox: 'workspace-write', name: 'human-named' }, { ...live, policy }))
      .rejects.toMatchObject({ code: 'execution_policy_outcome_unknown' });
    expect(agentConfig.peekDurableConfigsChecked).toHaveBeenCalledWith(project.path, { strict: true });
  });
  it('keeps confirmation unknown without an acceptance receipt or a cached row', async () => {
    const { original, policy } = setup();
    vi.mocked(agentConfig.peekCachedDurableConfig).mockReturnValue(null);
    await expect(updateMobileAgent(project, original, { agentId: original.id, sandbox: 'workspace-write' }, { ...live, policy }))
      .rejects.toMatchObject({ code: 'execution_policy_outcome_unknown' });
  });
  it('puts mixed identity, Access and axis in one guarded call, retaining an omitted axis', async () => {
    const { original, saved, policy } = setup();
    await updateMobileAgent(project, original, { agentId: original.id, sandbox: 'workspace-write', name: 'human-named', access: 'ask' }, { ...live, policy });
    expect(agentConfig.updateDurableConfig).toHaveBeenCalledExactlyOnceWith(project.path, original.id, { sandbox: 'workspace-write', access: 'ask' }, undefined, expect.any(Object), undefined, { name: 'human-named' });
    expect(saved).toMatchObject({ sandbox: 'workspace-write', approvalPolicy: 'never', name: 'human-named', access: 'ask' });
    expect(agentConfig.updateDurable).not.toHaveBeenCalled(); expect(policy.precondition.check).toHaveBeenCalledOnce();
  });
  it.each([false, true])('ordinary running locks; managed next-start permits axes (managed %s)', async managed => {
    const { original, policy } = setup(managed ? { managed: { version: 1, blocks: [], skills: [], mcps: [] } } : {});
    const work = updateMobileAgent(project, original, { agentId: original.id, approvalPolicy: null }, { live: 'running', assertAuthorized: allow, policy });
    if (managed) { await work; expect(agentConfig.updateDurableConfig).toHaveBeenCalledOnce(); }
    else { await expect(work).rejects.toMatchObject({ code: 'execution_policy_unavailable' }); expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled(); }
  });
  it('rechecks an ordinary agent becoming awake during native preparation before any cache mutation', async () => {
    const { original, saved, policy } = setup(); let awake = false;
    policy.precondition.prepare.mockImplementation(async () => { awake = true; });
    await expect(updateMobileAgent(project, original, { agentId: original.id, sandbox: null, name: 'Never' }, { ...live, policy, liveState: () => awake ? 'running' : undefined })).rejects.toMatchObject({ code: 'agent_running' });
    expect(saved).toEqual(original); expect(policy.accepted()).toBe(false); expect(agentConfig.updateDurable).not.toHaveBeenCalled();
  });
  it('validates every mixed field before a write and refuses an unreadable runtime instead of defaulting', async () => {
    const { original, policy } = setup();
    await expect(updateMobileAgent(project, original, { agentId: original.id, sandbox: null, color: 'invented' }, { ...live, policy })).rejects.toMatchObject({ code: 'invalid_color' });
    const runtime = await import('./chat-runtime-settings'); vi.mocked(runtime.readRuntimeModeForDisplay).mockReturnValueOnce({ state: 'unavailable', inputs: [] });
    await expect(updateMobileAgent(project, original, { agentId: original.id, sandbox: null, name: 'Never' }, { ...live, policy })).rejects.toMatchObject({ code: 'execution_policy_unavailable' });
    expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled(); expect(agentConfig.updateDurable).not.toHaveBeenCalled();
  });
  it('calls the existing orchestration service once with all guarded fields instead of separate writes', async () => {
    const { original, saved, policy } = setup();
    vi.mocked(setOrchestrationPolicy).mockImplementationOnce(async (_path, _id, _patch, options) => {
      await options?.agentPrecondition?.prepare(); options?.agentPrecondition?.check(saved);
      Object.assign(saved, options?.settingsUpdates, options?.identityUpdates); return { ok: true, message: 'Saved' };
    });
    await updateMobileAgent(project, original, { agentId: original.id, sandbox: 'workspace-write', name: 'Together', orchestration: { maxHelpers: 2 } }, { ...live, policy });
    expect(setOrchestrationPolicy).toHaveBeenCalledExactlyOnceWith(project.path, original.id, { maxHelpers: 2 }, expect.objectContaining({ settingsUpdates: { sandbox: 'workspace-write' }, identityUpdates: { name: 'Together' }, agentPrecondition: expect.any(Object), surface: 'mobile' }));
    expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled(); expect(agentConfig.updateDurable).not.toHaveBeenCalled();
  });
  it('keeps a post-acceptance flush failure indeterminate and does not issue a second write', async () => {
    const { original, saved, policy } = setup(); vi.mocked(agentConfig.flushAgentConfig).mockRejectedValueOnce(new Error('inert disk failure'));
    await expect(updateMobileAgent(project, original, { agentId: original.id, sandbox: null }, { ...live, policy })).rejects.toMatchObject({ code: 'execution_policy_outcome_unknown', outcome: 'failed' });
    expect(saved).not.toHaveProperty('sandbox'); expect(agentConfig.updateDurableConfig).toHaveBeenCalledOnce(); expect(agentConfig.updateDurable).not.toHaveBeenCalled();
  });
  it('never confirms an unchanged axis when a mixed identity remained only in cache after a silent flush failure', async () => {
    const { original, saved, policy } = setup();
    vi.mocked(agentConfig.peekDurableConfigsChecked).mockResolvedValueOnce({ readable: true, agents: [structuredClone(original)] });
    await expect(updateMobileAgent(project, original, { agentId: original.id, sandbox: 'read-only', name: 'cache-only' }, { ...live, policy })).rejects.toMatchObject({ code: 'execution_policy_outcome_unknown', outcome: 'failed' });
    expect(saved.name).toBe('cache-only'); expect(agentConfig.updateDurableConfig).toHaveBeenCalledOnce();
  });
  describe('strict primary confirmation after the flush', () => {
    const patch = { sandbox: 'workspace-write', name: 'human-named', access: 'ask' } as const;
    const primaryRow = (saved: DurableAgentConfig, change: Partial<DurableAgentConfig> | ((row: Record<string, unknown>) => void)) => {
      const row = structuredClone(saved) as unknown as Record<string, unknown>;
      if (typeof change === 'function') change(row); else Object.assign(row, change);
      vi.mocked(agentConfig.peekDurableConfigsChecked).mockResolvedValueOnce({ readable: true, agents: [row as unknown as DurableAgentConfig] });
    };
    const unknown = { code: 'execution_policy_outcome_unknown', outcome: 'failed' };
    it('confirms when only unrelated session and history fields differ in the flushed primary', async () => {
      const { original, saved, policy } = setup();
      const drift = { lastSessionId: 'session-written-meanwhile', sessionHistory: [{ id: 's1', startedAt: 'now' }], lastActiveAt: 'later' };
      // The mocked update applies the patch to `saved`; the primary then also carries drift the cache never saw.
      vi.mocked(agentConfig.updateDurableConfig).mockImplementationOnce(async (_r, _i, updates, _b, guard, _p, identity) => {
        await guard?.prepare(); guard?.check(saved); Object.assign(saved, updates, identity);
        primaryRow(saved, drift as unknown as Partial<DurableAgentConfig>);
      });
      const result = await updateMobileAgent(project, original, { agentId: original.id, ...patch }, { ...live, policy });
      expect(result.settings).toMatchObject({ name: { value: 'human-named' } });
      expect(agentConfig.updateDurableConfig).toHaveBeenCalledOnce();
    });
    it.each([
      ['an axis', { sandbox: 'read-only' }],
      ['an identity field', { name: 'brave-otter' }],
      ['Access', { access: undefined }],
    ])('reports unknown when %s of the patch is not in the flushed primary', async (_label, revert) => {
      const { original, saved, policy } = setup({ access: 'auto' });
      vi.mocked(agentConfig.updateDurableConfig).mockImplementationOnce(async (_r, _i, updates, _b, guard, _p, identity) => {
        await guard?.prepare(); guard?.check(saved); Object.assign(saved, updates, identity);
        primaryRow(saved, { ...revert, lastSessionId: 'unrelated-drift' } as Partial<DurableAgentConfig>);
      });
      await expect(updateMobileAgent(project, original, { agentId: original.id, ...patch }, { ...live, policy })).rejects.toMatchObject(unknown);
      expect(agentConfig.updateDurableConfig).toHaveBeenCalledOnce();
    });
    it('reports unknown when a patched orchestration policy is not in the flushed primary', async () => {
      const { original, saved, policy } = setup();
      vi.mocked(setOrchestrationPolicy).mockImplementationOnce(async (_path, _id, _patch, options) => {
        await options?.agentPrecondition?.prepare(); options?.agentPrecondition?.check(saved);
        Object.assign(saved, options?.settingsUpdates, options?.identityUpdates, { orchestration: { maxHelpers: 2 } });
        primaryRow(saved, row => { delete row.orchestration; });
        return { ok: true, message: 'Saved' };
      });
      await expect(updateMobileAgent(project, original, { agentId: original.id, sandbox: 'workspace-write', name: 'Together', orchestration: { maxHelpers: 2 } }, { ...live, policy })).rejects.toMatchObject(unknown);
    });
    it.each([
      ['contextWindow the model change cleared', { contextWindow: '1m' }],
      ['effort the model change cleared', { effort: 'high' }],
    ])('reports unknown when a model change leaves %s in the flushed primary', async (_label, stale) => {
      const { original, saved, policy } = setup({ model: 'opus', contextWindow: '1m', effort: 'high' } as Partial<DurableAgentConfig>);
      vi.mocked(agentConfig.updateDurableConfig).mockImplementationOnce(async (_r, _i, updates, _b, guard, _p, identity) => {
        await guard?.prepare(); guard?.check(saved); Object.assign(saved, updates, identity);
        // What a model change does to the record (agent-config.ts): the old choices are cleared, with a notice.
        delete saved.effort; delete saved.contextWindow; saved.contextWindowNotice = 'Cleared the saved context choice.';
        primaryRow(saved, { ...stale, contextWindowNotice: saved.contextWindowNotice } as Partial<DurableAgentConfig>);
      });
      await expect(updateMobileAgent(project, original, { agentId: original.id, sandbox: 'workspace-write', model: 'sonnet' }, { ...live, policy })).rejects.toMatchObject(unknown);
    });
    it.each([['id', { id: 'durable_replaced' }], ['createdAt', { createdAt: '2027-01-01' }]])('reports unknown when the primary row has a different %s', async (_label, change) => {
      const { original, saved, policy } = setup();
      vi.mocked(agentConfig.updateDurableConfig).mockImplementationOnce(async (_r, _i, updates, _b, guard, _p, identity) => {
        await guard?.prepare(); guard?.check(saved); Object.assign(saved, updates, identity);
        primaryRow(saved, change);
      });
      await expect(updateMobileAgent(project, original, { agentId: original.id, ...patch }, { ...live, policy })).rejects.toMatchObject(unknown);
    });
    it('reports unknown when the patch reached only the dirty cache and the primary still holds the original', async () => {
      const { original, saved, policy } = setup();
      vi.mocked(agentConfig.updateDurableConfig).mockImplementationOnce(async (_r, _i, updates, _b, guard, _p, identity) => {
        await guard?.prepare(); guard?.check(saved); Object.assign(saved, updates, identity);
        primaryRow(saved, { ...structuredClone(original) });
      });
      await expect(updateMobileAgent(project, original, { agentId: original.id, sandbox: 'workspace-write' }, { ...live, policy })).rejects.toMatchObject(unknown);
    });
  });
  it('offers policy facts only for the read route that issues an original-state handle', async () => {
    const config = agent({ orchestrator: 'codex-cli' });
    expect(await buildAgentSettings(project, config, undefined)).not.toHaveProperty('executionPolicy');
    expect(await buildAgentSettings(project, config, undefined, { policyRead: true })).toMatchObject({ executionPolicy: { version: 1, provider: 'codex-cli', runtime: 'terminal' } });
  });
  it('keeps ordinary reads and update responses independent of stored policy validation', async () => {
    const config = agent({ orchestrator: 'codex-cli', sandbox: 'invalid-saved-axis' as never });
    const ordinary = await buildAgentSettings(project, config, undefined);
    expect(ordinary.settings).not.toHaveProperty('sandbox'); expect(ordinary.settings).not.toHaveProperty('approvalPolicy');
    await expect(buildAgentSettings(project, config, undefined, { policyRead: true })).rejects.toThrow();
    const { original, policy } = setup();
    const result = await updateMobileAgent(project, original, { agentId: original.id, sandbox: null }, { ...live, policy });
    expect(result.settings).not.toHaveProperty('sandbox'); expect(result.settings).not.toHaveProperty('approvalPolicy');
  });
  it('keeps legacy non-policy updates working without validating or rewriting stored axes', async () => {
    const { original, saved, policy } = setup({ sandbox: 'invalid-saved-axis' as never });
    const result = await updateMobileAgent(project, original, { agentId: original.id, idleSleep: 30 }, live);
    expect(saved.sandbox).toBe('invalid-saved-axis'); expect(saved.idleSleep).toBe(30);
    expect(result.settings).not.toHaveProperty('sandbox'); expect(result).not.toHaveProperty('executionPolicy');
    expect(policy.precondition.check).not.toHaveBeenCalled();
  });
  it('does not offer independent Codex policy reads for other providers', async () => {
    for (const orchestrator of ['claude-code', 'copilot-cli'] as const) {
      const result = await buildAgentSettings(project, agent({ orchestrator }), undefined, { policyRead: true });
      expect(result).not.toHaveProperty('executionPolicy'); expect(result.settings).not.toHaveProperty('sandbox');
    }
  });
  it('rejects a policy replacement before mixed native acceptance with no partial mutation', async () => {
    const { original, saved, policy } = setup();
    vi.mocked(setOrchestrationPolicy).mockRejectedValueOnce(new OrchestrationPolicyChangedError('Changed before acceptance'));
    await expect(updateMobileAgent(project, original, { agentId: original.id, sandbox: null, name: 'Never', orchestration: { maxHelpers: 2 } }, { ...live, policy }))
      .rejects.toMatchObject({ code: 'orchestration_stale', outcome: 'rejected', statusCode: 409 });
    expect(saved).toEqual(original); expect(policy.precondition.check).not.toHaveBeenCalled();
    expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled(); expect(agentConfig.updateDurable).not.toHaveBeenCalled();
  });
  it('Dispatcher advertises no policy capability and refuses forced policy fields without mutation', async () => {
    const config = agent(); expect(await buildAgentSettings(project, config, 'running', { dispatcher: true })).not.toHaveProperty('executionPolicy');
    await expect(updateMobileDispatcher(project, config, { agentId: config.id, sandbox: null }, live)).rejects.toMatchObject({ code: 'execution_policy_unavailable' });
    expect(agentConfig.updateDurableConfig).not.toHaveBeenCalled(); expect(setDispatcherModels).not.toHaveBeenCalled();
  });
});


it('propagates the canonical Access flush failure before any completed host readback (#4259 B1)', async () => {
  vi.mocked(agentConfig.updateDurableConfig).mockRejectedValueOnce(new Error('synthetic disk full from flushAgentConfig'));
  const reads = vi.mocked(agentConfig.getDurableConfig).mock.calls.length;
  await expect(updateMobileAgent(project, agent(), { agentId: 'durable_1', access: 'plan' }, { live: undefined, assertAuthorized: allow })).rejects.toThrow('synthetic disk full');
  expect(agentConfig.getDurableConfig).toHaveBeenCalledTimes(reads);
});

it('managed mobile creation persists exact catalog Context before first wake and reports only saved evidence (#4273)', async () => {
  const offered = { configurable: true as const, kind: 'tier' as const, label: 'Context', description: 'Tier', defaultLabel: 'CLI default', choices: [{ id: 'long_context', label: 'Long context' }], defaultTokens: null, maxTokens: null, costNote: '', applies: ['launch', 'resume'] as const };
  creationContextOptions.mockResolvedValueOnce({ ...offered, applies: [...offered.applies] }).mockResolvedValueOnce({ ...offered, applies: [...offered.applies] });
  const result = await createMobileAgent(project, { projectId: project.id, name: 'context-mobile', color: 'indigo', managed: true, blank: true, orchestrator: 'claude-code', model: 'exact', contextWindow: 'long_context' }, allow);
  expect(managedTest.agents.get(result.agentId)?.contextWindow).toBe('long_context');
  expect(result).toMatchObject({ state: 'sleeping', contextWindow: { savedDesired: 'long_context', launchRequested: null, runtimeEffectiveTokens: null, activation: 'not_confirmed' } });
  expect(startDurableCreation).not.toHaveBeenCalled();
});

it('mobile creation refuses an unconfirmed Context rather than creating at a fallback (#4273)', async () => {
  creationContextOptions.mockResolvedValueOnce({ configurable: false, state: 'unavailable', label: 'Context', reason: 'login catalog unavailable' });
  expect(await refusal(createMobileAgent(project, { projectId: project.id, name: 'context-unavailable', color: 'indigo', managed: true, blank: true, orchestrator: 'claude-code', model: 'exact', contextWindow: 'long_context' }, allow))).toMatchObject({ code: 'create_refused', detail: expect.stringContaining('login catalog unavailable') });
  expect(agentConfig.createDurable).not.toHaveBeenCalled();
});

it('persists an existing sleeping phone target Context without starting it and retains the next-wake tier (#4297)', async () => {
  const fs = await import('fs/promises'), os = await import('os'), path = await import('path');
  const native = await vi.importActual<typeof import('./agent-config')>('./agent-config');
  const system = await import('./agent-system');
  const { contextWindowForLaunch } = await import('./context-window');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'context-phone-'));
  const primary = path.join(root, '.clubhouse', 'agents.json');
  const current = agent({ orchestrator: 'copilot-cli', model: 'opus', worktreePath: root });
  const offered = { configurable: true, kind: 'tier', label: 'Context', description: 'Tier', defaultLabel: 'CLI default', choices: [{ id: 'long_context', label: 'Long context' }], defaultTokens: null, maxTokens: null, costNote: '', applies: ['launch', 'resume'] };
  creationContextOptions.mockResolvedValue(offered as never);
  await fs.mkdir(path.dirname(primary), { recursive: true });
  await fs.writeFile(primary, JSON.stringify([current]));
  vi.mocked(agentConfig.updateDurableConfig).mockImplementationOnce(native.updateDurableConfig);
  vi.mocked(agentConfig.getDurableConfig).mockImplementationOnce(native.getDurableConfig);
  try {
    await updateMobileAgent({ id: 'p', path: root }, current, { agentId: current.id, contextWindow: 'long_context' }, { live: undefined, assertAuthorized: allow });
    const saved = JSON.parse(await fs.readFile(primary, 'utf8'))[0];
    expect(saved.contextWindow).toBe('long_context');
    expect(startDurableCreation).not.toHaveBeenCalled();
    expect(system.spawnAgent).not.toHaveBeenCalled(); expect(system.killAgent).not.toHaveBeenCalled();
    expect(await contextWindowForLaunch(root, saved.orchestrator, saved.id, saved.model, saved.contextWindow)).toEqual({ value: 'long_context' });
  } finally { native.clearAgentConfigCache(); await fs.rm(root, { recursive: true, force: true }); }
});

describe('runtime preference (#5462)', () => {
  const restore = vi.mocked(resolveChatDriver).getMockImplementation()!;
  afterEach(() => {
    vi.mocked(isChatEnabled).mockReturnValue(true);
    vi.mocked(getChatRuntimeSettings).mockReturnValue({});
    vi.mocked(resolveChatDriver).mockImplementation(restore);
  });

  it('gives a phone the same runtime across Chat on and off, CLI settings, agent overrides and missing drivers', async () => {
    const settings = [undefined, { mode: 'chat' as const }, { mode: 'terminal' as const }, { mode: 'chat' as const, driver: 'claude_agent_sdk' as const }];
    for (const orchestrator of ['claude-code', 'codex-cli', 'copilot-cli', 'antigravity-cli']) {
      for (const runtimeMode of [undefined, 'chat' as const, 'terminal' as const]) {
        for (const enabled of [true, false]) {
          for (const setting of settings) {
            for (const registered of [true, false]) {
              vi.mocked(isChatEnabled).mockReturnValue(enabled);
              vi.mocked(getChatRuntimeSettings).mockReturnValue(setting ? { [orchestrator]: setting } : {});
              vi.mocked(resolveChatDriver).mockClear().mockImplementation(() => (registered ? {} as never : undefined));
              const config = agent({ orchestrator, runtimeMode });
              const label = JSON.stringify({ orchestrator, runtimeMode, enabled, setting, registered });

              const { runtime } = (await buildAgentSettings(project, config, undefined, { passiveContext: true })).settings;
              const facts = mobileExecutionPolicyFacts(config, orchestrator);

              const chat = enabled && (runtimeMode ?? setting?.mode ?? 'chat') === 'chat' && registered;
              const resolved = chat ? 'chat' : 'terminal';
              // As sent: the keys and their order too.
              expect(JSON.stringify(runtime), label).toBe(JSON.stringify({ value: runtimeMode ?? 'default', editable: enabled && registered ? 'sleeping' : 'never', resolved }));
              expect(facts.runtime, label).toBe(resolved);
              // Copilot's one driver wins over a saved one; with Chat off no driver is looked up.
              const driver = orchestrator === 'copilot-cli' ? 'copilot_sdk' : setting && 'driver' in setting ? setting.driver : undefined;
              const lookups = vi.mocked(resolveChatDriver).mock.calls;
              expect(lookups.length > 0, label).toBe(enabled);
              for (const lookup of lookups) expect(lookup, label).toEqual([orchestrator, driver]);
            }
          }
        }
      }
    }
  });
});
