import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { existsSync } from 'node:fs';
import { app } from 'electron';
import { managedProviderPlatformCapability } from './managed-provider-platform';
import { ClaudeCodeProvider } from '../orchestrators/claude-code-provider';
import { CodexCliProvider } from '../orchestrators/codex-cli-provider';
import type { DurableAgentConfig } from '../../shared/types';
import { resolveOrchestrationPolicy } from '../../shared/orchestration-policy';
import { TERMINAL_CONTEXT_MESSAGE, TERMINAL_HELD_MESSAGE, TERMINAL_PENDING_MESSAGE } from '../../shared/provider-move-guidance';

const state = vi.hoisted(() => ({
  project: '',
  config: {} as DurableAgentConfig,
  disabled: [] as string[],
  runtime: 'terminal' as 'terminal' | 'chat',
  helpers: [] as Array<{ projectPath: string; config: DurableAgentConfig }>,
}));

vi.mock('./helper-index', () => ({
  listHelpersEverywhere: vi.fn(async () => state.helpers),
}));

vi.mock('./managed-agents', () => ({
  managedAgents: () => ({
    headContent: async (id: string) => ({
      entry: { name: id, source: { kind: 'library' }, headRevision: 1 },
      content: id === 'text' ? { kind: 'block', content: 'managed body' }
        : id === 'skill' ? { kind: 'skill', skillName: 'orch-skill', files: [] }
          : { kind: 'mcp', serverKey: 'clubhouse' },
      droppedEnvValues: [],
    }),
  }),
}));

vi.mock('./agent-config', () => ({
  getDurableConfig: async () => structuredClone(state.config),
  peekCachedDurableConfig: () => structuredClone(state.config),
  peekDurableConfigsChecked: async () => ({ readable: true, agents: [structuredClone(state.config)] }),
  flushAgentConfig: vi.fn(async () => {}),
  updateDurableConfig: vi.fn(async (_p, _id, update, check, precondition, onPersisted) => {
    await check?.();
    await precondition?.prepare();
    precondition?.check(state.config);
    const changed = (state.config.orchestrator || 'claude-code') !== update.orchestrator;
    if (changed) {
      for (const session of state.config.sessionHistory ?? []) session.orchestrator ??= state.config.orchestrator || 'claude-code';
      delete state.config.lastSessionId;
      delete state.config.providerTransition;
      delete state.config.model;
      delete state.config.effort;
      delete state.config.routing;
      delete state.config.contextWindow;
      if (update.providerMove === undefined) delete state.config.providerMove;
    }
    if (update.model !== undefined) {
      if ((update.model === 'default' ? undefined : update.model) !== state.config.model) {
        delete state.config.effort;
        delete state.config.routing;
      }
      if (update.model === 'default') delete state.config.model;
      else state.config.model = update.model;
    }
    if (update.effort !== undefined) {
      if (update.effort === null) delete state.config.effort;
      else state.config.effort = update.effort;
    }
    if (update.providerTransition === null) delete state.config.providerTransition;
    else if (update.providerTransition) state.config.providerTransition = update.providerTransition;
    if (update.providerMove === null) delete state.config.providerMove;
    else if (update.providerMove !== undefined) state.config.providerMove = update.providerMove;
    state.config.orchestrator = update.orchestrator;
    await fsp.writeFile(path.join(state.project, '.clubhouse', 'agents.json'), JSON.stringify([state.config]));
    onPersisted?.(structuredClone(state.config));
  }),
}));

vi.mock('./agent-system', () => ({
  resolveOrchestrator: async (_p: string, id = 'claude-code') => ({
    id,
    conventions: {
      configDir: id === 'copilot-cli' ? '.github' : id === 'antigravity-cli' ? '.agents' : id === 'codex-cli' ? '.codex' : '.claude',
      settingsFormat: id === 'codex-cli' ? 'toml' : 'json',
      legacyInstructionsFile: id === 'codex-cli' || id === 'antigravity-cli' ? 'AGENTS.md' : id === 'copilot-cli' ? 'copilot-instructions.md' : 'CLAUDE.md',
    },
    buildMcpArgs: () => [],
    acceptsModel: (model: string, list: import('../orchestrators/types').ModelList) => (
      id === 'codex-cli' ? CodexCliProvider.prototype.acceptsModel(model, list) : ClaudeCodeProvider.prototype.acceptsModel(model, list)
    ),
    peekModels: () => ({ source: 'live', via: 'handshake', fetchedAt: Date.now(), models: [{ id: 'gpt-5.4', label: 'GPT-5.4', isDefault: true, efforts: ['low', 'high'] }] }),
    listModels: async () => ({ source: 'live', via: 'handshake', fetchedAt: Date.now(), models: [{ id: 'gpt-5.4', label: 'GPT-5.4', isDefault: true, efforts: ['low', 'high'] }] }),
    getCapabilities: () => ({ permissions: true }),
    inspectInstructions: async (cwd: string) => {
      try { return await fsp.readFile(path.join(cwd, id === 'codex-cli' ? 'AGENTS.md' : 'CLAUDE.md'), 'utf8'); }
      catch { return ''; }
    },
  }),
  checkAvailability: async () => ({ available: true }),
  isAgentRunning: () => false,
  isAgentStopping: () => false,
  waitForAgentStopped: async () => true,
}));

vi.mock('./mobile-agents', () => ({ effectiveOrchestrators: () => [{ id: 'claude-code' }, { id: 'codex-cli' }, { id: 'antigravity-cli' }, { id: 'copilot-cli' }] }));
vi.mock('./agent-settings-service', () => ({ readProjectAgentDefaults: async () => ({}), readLaunchWrapper: async () => undefined }));
vi.mock('./free-agent-settings', () => ({ agentAccess: () => 'ask' }));
vi.mock('./chat-runtime-settings', () => ({
  isChatEnabled: () => true,
  getSettings: () => Object.fromEntries(['claude-code', 'codex-cli', 'copilot-cli', 'antigravity-cli'].map((id) => [id, { mode: state.runtime }])),
}));
vi.mock('./agent-runtime/chat-drivers', () => ({ resolveChatDriver: () => ({}) }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: (id: string) => (id === 'dispatcher' ? { projectPath: '/dispatcher' } : undefined), getAllRegistrations: () => new Map() } }));
vi.mock('./session-capture-barrier', () => ({ sessionCaptureFor: () => undefined, hasSessionCaptureFailure: () => false, noteSessionCaptureFailure: () => {} }));
vi.mock('./dispatcher/dispatcher-paths', () => ({ isDispatcherPath: (p: string) => p === '/dispatcher' }));
vi.mock('./dispatcher/dispatcher-models', () => ({ modelsChosenByHand: () => false }));
vi.mock('./clubhouse-mcp/dispatcher-gate', async (original) => ({ ...await original<typeof import('./clubhouse-mcp/dispatcher-gate')>(), isDispatcherAgent: () => true }));
vi.mock('./clubhouse-mcp/mcp-call-gate', async (original) => ({ ...await original<typeof import('./clubhouse-mcp/mcp-call-gate')>(), mcpCallAccess: () => 'open' }));
vi.mock('./clubhouse-mcp/binding-manager', () => ({
  bindingManager: { getBindingsForAgent: () => [{ targetId: 'worker-1', targetKind: 'agent', disabledTools: state.disabled }] },
}));
vi.mock('./persisted-bindings', () => ({ isBindingRemovedByUser: () => false }));
vi.mock('./dispatcher-connections', async (original) => ({
  ...await original<typeof import('./dispatcher-connections')>(),
  readAgentCensus: async () => ({
    registered: new Set([state.project]),
    unreadable: new Set<string>(),
    agents: new Map([[state.config.id, {
      projectPath: state.project,
      projectName: 'proj',
      agent: structuredClone(state.config),
      policy: resolveOrchestrationPolicy(state.config.orchestration),
    }]]),
  }),
}));
vi.mock('./agent-runtime/chat-transcript', async (original) => ({
  ...await original<typeof import('./agent-runtime/chat-transcript')>(),
  chatTranscriptHead: async () => ({ sessionId: 'sess-before-move', lastSeq: 10 }),
  readChatTranscript: async () => [],
}));
vi.mock('../telemetry/dispatcher-telemetry', () => ({ recordDispatcherControl: vi.fn(() => true), auditString: (s: string) => s }));
vi.mock('./project-store', () => ({ list: async () => [{ path: state.project, id: 'proj' }] }));
vi.mock('../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));

import { dispatcherProviderControl } from './dispatcher-provider-control';

describe.skipIf(!managedProviderPlatformCapability().supported)('Dispatcher v2 managed provider transition end-to-end (#4765)', () => {
  let root: string;
  let cwd: string;
  let restoreUserData: () => void;

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dispatcher-provider-v2-'));
    const userData = vi.spyOn(app, 'getPath').mockReturnValue(root);
    restoreUserData = () => userData.mockRestore();
    state.project = path.join(root, 'project');
    cwd = path.join(root, 'work');
    state.disabled = [];
    state.runtime = 'terminal';
    state.helpers = [];
    await fsp.mkdir(path.join(state.project, '.clubhouse'), { recursive: true });
    await fsp.mkdir(cwd, { recursive: true });
    await fsp.writeFile(path.join(cwd, 'CLAUDE.md'), 'managed body');
    state.config = {
      id: 'worker-1',
      name: 'Worker',
      color: 'indigo',
      createdAt: '2026-12-01T00:00:00Z',
      orchestrator: 'claude-code',
      runtimeMode: 'terminal',
      worktreePath: cwd,
      lastSessionId: 'claude-sess-1',
      sessionHistory: [{ sessionId: 'claude-sess-1', startedAt: '2026-12-01T00:00:00Z', lastActiveAt: '2026-12-01T00:00:00Z', orchestrator: 'claude-code' }],
      orchestration: { orchestrate: false, connectToDispatcher: true },
      managed: { version: 1, blocks: ['text'], skills: [], mcps: [] },
    };
    await fsp.writeFile(path.join(state.project, '.clubhouse', 'agents.json'), JSON.stringify([state.config]));
  });

  afterEach(async () => {
    restoreUserData();
    await fsp.rm(root, { recursive: true, force: true });
  });

  it.each([false, true])('prepares missing AGENTS.md and saves model/effort for a non-orchestrator managed agent (remote=%s)', async (remote) => {
    const recipient = remote ? { key: 'own:peer:worker-1', assertAuthorized: () => {}, ownDispatcher: true as const } : undefined;
    const request = { provider: 'codex-cli', contractVersion: 2, model: 'gpt-5.4', effort: 'high' };
    const before = structuredClone(state.config);
    const configFile = path.join(state.project, '.clubhouse', 'agents.json');
    const initial = await fsp.readFile(configFile);
    const blocked = await dispatcherProviderControl('dispatcher', 'worker-1', false, request, recipient);
    expect(blocked).toMatchObject({
      canSave: false, blocked: 'terminal_context_unverified', canMoveWithoutContext: true,
      message: 'Not moved. In Terminal view, Clubhouse can’t confirm the agent gets its saved context. If Chat is available, switch the agent’s View to Chat in its settings and try again. Or ask the Dispatcher to move it without saved context.',
    });
    await expect(dispatcherProviderControl('dispatcher', 'worker-1', true,
      { ...request, expectedState: blocked.expectedState }, recipient)).rejects.toMatchObject({ code: 'terminal_context_unverified' });
    expect(state.config).toEqual(before);
    expect(await fsp.readFile(configFile)).toEqual(initial);
    expect(existsSync(path.join(cwd, 'AGENTS.md'))).toBe(false);

    const preview = await dispatcherProviderControl(
      'dispatcher',
      'worker-1',
      false,
      { ...request, withoutContext: true },
      recipient,
    );
    expect(preview).toMatchObject({
      canSave: true,
      blocked: null,
      instructions: 'equivalent',
      instructionScope: 'managed_composition',
      managedPreparation: 'create',
      contract: {
        proposed: {
          provider: 'codex-cli',
          model: { value: 'gpt-5.4', source: 'agent' },
          effort: { value: 'high', source: 'agent' },
        },
      },
    });
    expect(existsSync(path.join(cwd, 'AGENTS.md'))).toBe(false);

    const changed = await dispatcherProviderControl(
      'dispatcher',
      'worker-1',
      true,
      {
        provider: 'codex-cli',
        expectedState: preview.expectedState,
        withoutContext: true,
        contractVersion: 2,
        model: 'gpt-5.4',
        effort: 'high',
        reason: 'quota_exhausted',
        resetsAt: '2026-12-06T05:00:00Z',
      },
      recipient,
    );
    expect(changed).toMatchObject({
      status: 'changed',
      savedProvider: 'codex-cli',
      nextStart: 'new_session',
      providerMove: {
        previousProvider: 'claude-code',
        targetProvider: 'codex-cli',
        reason: 'quota_exhausted',
        resetsAt: '2026-12-06T05:00:00Z',
      },
      contract: {
        saved: {
          provider: 'codex-cli',
          model: { value: 'gpt-5.4', source: 'agent' },
          effort: { value: 'high', source: 'agent' },
        },
        result: { status: 'changed', persisted: true, started: false },
      },
      nextWake: { state: 'ready', expectedState: expect.any(String) },
    });
    expect(await fsp.readFile(path.join(cwd, 'AGENTS.md'), 'utf8')).toBe('managed body');
    expect(state.config.orchestrator).toBe('codex-cli');
    expect(state.config.model).toBe('gpt-5.4');
    expect(state.config.effort).toBe('high');
    expect(state.config.sessionHistory).toHaveLength(1);
    expect(state.config.providerTransition).toMatchObject({ version: 2, agentId: 'worker-1', provider: 'codex-cli', delivery: 'read_only_managed' });
    expect(state.config.providerMove).toMatchObject({
      previousProvider: 'claude-code',
      targetProvider: 'codex-cli',
      reason: 'quota_exhausted',
      resetsAt: '2026-12-06T05:00:00Z',
    });

    for (const field of ['transcriptSessionId', 'handoffId', 'bootstrapPending']) {
      expect(state.config.providerMove).not.toHaveProperty(field);
      expect(changed).not.toHaveProperty(['providerMove', field]);
    }

    // Optional move-back once quota resets: preview surfaces existing provenance, change records move_back provenance.
    const backPreview = await dispatcherProviderControl(
      'dispatcher',
      'worker-1',
      false,
      { provider: 'claude-code', withoutContext: true },
      recipient,
    );
    expect(backPreview).toMatchObject({
      canSave: true,
      providerMove: { previousProvider: 'claude-code', targetProvider: 'codex-cli', reason: 'quota_exhausted', resetsAt: '2026-12-06T05:00:00Z' },
    });
    const movedBack = await dispatcherProviderControl(
      'dispatcher',
      'worker-1',
      true,
      { provider: 'claude-code', withoutContext: true, expectedState: backPreview.expectedState, reason: 'move_back' },
      recipient,
    );
    expect(movedBack).toMatchObject({
      status: 'changed',
      savedProvider: 'claude-code',
      providerMove: { previousProvider: 'codex-cli', targetProvider: 'claude-code', reason: 'move_back', previousModel: 'gpt-5.4', previousEffort: 'high' },
    });
    expect(state.config.providerMove).not.toHaveProperty('bootstrapPending');
  });

  const look = (args: Record<string, unknown>) => dispatcherProviderControl('dispatcher', 'worker-1', false, args);
  const apply = (args: Record<string, unknown>) => dispatcherProviderControl('dispatcher', 'worker-1', true, args);
  const save = () => fsp.writeFile(path.join(state.project, '.clubhouse', 'agents.json'), JSON.stringify([state.config]));
  /** An unmanaged agent whose instructions read the same from either CLI. */
  const unmanaged = async () => {
    delete state.config.managed;
    await fsp.writeFile(path.join(cwd, 'AGENTS.md'), 'managed body');
  };

  it('holds a Terminal move while a flag from a Chat move outlives a later Chat start, without consuming it', async () => {
    await unmanaged();
    state.runtime = 'chat';
    state.config.runtimeMode = 'chat';
    await save();
    const toChat = await look({ provider: 'codex-cli' });
    await apply({ provider: 'codex-cli', expectedState: toChat.expectedState, reason: 'manual' });
    expect(state.config.providerMove).toMatchObject({ targetProvider: 'codex-cli', bootstrapPending: true });

    // A start from the app records a session and leaves the flag as it was.
    state.config.lastSessionId = 'codex-sess-1';
    state.config.sessionHistory!.push({ sessionId: 'codex-sess-1', startedAt: '2026-12-02T00:00:00Z', lastActiveAt: '2026-12-02T00:00:00Z', orchestrator: 'codex-cli' });
    state.runtime = 'terminal';
    state.config.runtimeMode = 'terminal';
    await save();
    const before = structuredClone(state.config);

    for (const options of [{}, { withoutContext: true }]) {
      const preview = await look({ provider: 'claude-code', ...options });
      expect(preview).toMatchObject({ canSave: false, blocked: 'terminal_context_pending', canMoveWithoutContext: false, message: TERMINAL_PENDING_MESSAGE });
      await expect(apply({ provider: 'claude-code', expectedState: preview.expectedState, ...options }))
        .rejects.toMatchObject({ code: 'terminal_context_pending', detail: TERMINAL_PENDING_MESSAGE });
    }
    expect(state.config).toEqual(before);
  });

  it('records a bare opt-out over an earlier delivered move and never reports the earlier one as this change', async () => {
    const telemetry = await import('../telemetry/dispatcher-telemetry');
    const audit = () => vi.mocked(telemetry.recordDispatcherControl).mock.lastCall![0];
    await unmanaged();
    const earlier = {
      previousProvider: 'codex-cli' as const, targetProvider: 'claude-code' as const, reason: 'quota_exhausted', movedAt: '2026-12-01T00:00:00.000Z',
      resetsAt: '2026-12-02T00:00:00.000Z', handoffId: 'old-handoff', transcriptSessionId: 'old-session', bootstrapPending: false,
    };
    Object.assign(state.config, { model: 'old-model', effort: 'high', providerMove: structuredClone(earlier) });
    await save();

    const preview = await look({ provider: 'codex-cli', withoutContext: true });
    expect(preview).toMatchObject({ canSave: true, providerMove: earlier });
    const changed = await apply({ provider: 'codex-cli', expectedState: preview.expectedState, withoutContext: true });
    const recorded = { previousProvider: 'claude-code', targetProvider: 'codex-cli', reason: 'dispatcher_move', movedAt: expect.any(String), previousModel: 'old-model', previousEffort: 'high' };
    expect(changed.providerMove).toStrictEqual(recorded);
    expect(state.config.providerMove).toStrictEqual(recorded);
    expect(audit()).toMatchObject({ tool: 'change_provider', outcome: 'ok', before: { provider: 'claude-code' }, after: { provider: 'codex-cli' }, requested: { provider: 'codex-cli', withoutContext: true } });
    const saved = structuredClone(state.config.providerMove);

    // Already selected: the answer still shows the move on file, but this call moved nothing.
    const again = await look({ provider: 'codex-cli' });
    const unchanged = await apply({ provider: 'codex-cli', expectedState: again.expectedState });
    expect(unchanged).toMatchObject({ status: 'already_selected', providerMove: saved });
    expect(audit()).toMatchObject({ tool: 'change_provider', outcome: 'ok' });
    expect(audit()).not.toHaveProperty('before');
    expect(audit()).not.toHaveProperty('after');

    // A settings-only change records no move, so neither the answer nor the audit borrows the one on file.
    const tune = { provider: 'codex-cli', contractVersion: 2, effort: 'low' };
    const tuned = await look(tune);
    const applied = await apply({ ...tune, expectedState: tuned.expectedState });
    expect(applied).toMatchObject({ status: 'changed' });
    expect(applied.providerMove).toBeUndefined();
    expect(audit()).toMatchObject({ tool: 'change_provider', outcome: 'ok' });
    expect(audit()).not.toHaveProperty('before');
    expect(audit()).not.toHaveProperty('after');
    expect(state.config.providerMove).toStrictEqual(saved);
  });

  it('keeps the Dispatcher context default for a request from the controller computer', async () => {
    const recipient = { key: 'peer:controller:worker-1', assertAuthorized: vi.fn() };
    const request = { provider: 'codex-cli', contractVersion: 2 };
    const before = structuredClone(state.config);
    const preview = await dispatcherProviderControl('controller', 'worker-1', false, request, recipient);
    expect(preview).toMatchObject({ canSave: false, blocked: 'terminal_context_unverified',
      message: TERMINAL_CONTEXT_MESSAGE, canMoveWithoutContext: true });
    await expect(dispatcherProviderControl('controller', 'worker-1', true,
      { ...request, expectedState: preview.expectedState }, recipient))
      .rejects.toMatchObject({ code: 'terminal_context_unverified', detail: TERMINAL_CONTEXT_MESSAGE });
    expect(recipient.assertAuthorized).toHaveBeenCalled();
    expect(state.config).toEqual(before);
    expect(existsSync(path.join(cwd, 'AGENTS.md'))).toBe(false);
  });

  it('holds a Terminal move on a queue only a strict read refuses, leaving the file as it was', async () => {
    const { preserveQueuedMessagesForMove, readPreservedQueue } = await import('./provider-move-bootstrap');
    await preserveQueuedMessagesForMove('worker-1', [{ messageId: 'q1', source: 'user', queuedAt: 1, text: 'still waiting' }]);
    const found = (await fsp.readdir(root, { recursive: true })).filter((entry) => path.basename(entry) === 'preserved-queue.json');
    expect(found).toHaveLength(1);
    const file = path.join(root, found[0]);
    const corrupt = '{"version":1,"messages":[],"unexpected":true}';
    await fsp.writeFile(file, corrupt);
    expect(await readPreservedQueue('worker-1')).toEqual([]);
    const before = structuredClone(state.config);

    for (const options of [{}, { withoutContext: true }]) {
      const request = { provider: 'codex-cli', contractVersion: 2, ...options };
      const preview = await look(request);
      expect(preview).toMatchObject({ canSave: false, blocked: 'terminal_context_held', canMoveWithoutContext: false, message: TERMINAL_HELD_MESSAGE });
      await expect(apply({ ...request, expectedState: preview.expectedState }))
        .rejects.toMatchObject({ code: 'terminal_context_held', detail: TERMINAL_HELD_MESSAGE });
    }
    expect(await fsp.readFile(file, 'utf8')).toBe(corrupt);
    expect(state.config).toEqual(before);
    expect(existsSync(path.join(cwd, 'AGENTS.md'))).toBe(false);
  });

  it('moves a managed chat orchestrator with skills across claude-code -> codex-cli -> antigravity-cli -> copilot-cli with v2 model/effort selection (#5886)', async () => {
    state.runtime = 'chat';
    const wipFile = path.join(cwd, 'wip.ts');
    await fsp.writeFile(wipFile, 'export const keepMe = true;\n');
    state.config = {
      ...state.config,
      runtimeMode: 'chat',
      orchestration: { orchestrate: true, connectToDispatcher: true },
      managed: { version: 1, blocks: ['text'], skills: ['skill'], mcps: [] },
    };
    await fsp.writeFile(path.join(state.project, '.clubhouse', 'agents.json'), JSON.stringify([state.config]));

    const moves: Array<{ provider: string; model: string | null; effort: string | null }> = [
      { provider: 'codex-cli', model: 'gpt-5.4', effort: 'high' },
      { provider: 'antigravity-cli', model: 'gpt-5.4', effort: 'low' },
      { provider: 'copilot-cli', model: null, effort: null },
      { provider: 'claude-code', model: 'gpt-5.4', effort: 'high' },
    ];
    for (const step of moves) {
      const preview = await dispatcherProviderControl('dispatcher', 'worker-1', false, {
        provider: step.provider,
        contractVersion: 2,
        model: step.model,
        effort: step.effort,
      });
      expect(preview).toMatchObject({
        canSave: true,
        blocked: null,
        managedPreparation: 'deliver_on_wake',
        targetRuntime: 'chat',
      });
      const changed = await dispatcherProviderControl('dispatcher', 'worker-1', true, {
        provider: step.provider,
        expectedState: preview.expectedState,
        contractVersion: 2,
        model: step.model,
        effort: step.effort,
        reason: 'manual',
      });
      expect(changed).toMatchObject({
        status: 'changed',
        savedProvider: step.provider,
        nextStart: 'new_session',
        nextWake: { state: 'ready', expectedState: expect.any(String) },
        contract: {
          saved: {
            provider: step.provider,
            model: { value: step.model, source: step.model ? 'agent' : 'provider_default' },
            effort: { value: step.effort, source: step.effort ? 'agent' : 'provider_default' },
          },
        },
      });
      expect(state.config.lastSessionId).toBeUndefined();
      expect(state.config.sessionHistory).toHaveLength(1);
      expect(state.config.managed).toEqual({ version: 1, blocks: ['text'], skills: ['skill'], mcps: [] });
      expect(state.config.orchestration).toEqual({ orchestrate: true, connectToDispatcher: true });
    }
    expect(await fsp.readFile(wipFile, 'utf8')).toBe('export const keepMe = true;\n');
  });

  it('end-to-end handoff-gated v2 move: write handoff -> preview/change -> build wake bootstrap -> clear handoff (#5886)', async () => {
    const { writeMoveHandoff, readMoveHandoff, clearMoveHandoff } = await import('./provider-move-handoff');
    const { buildProviderMoveBootstrap } = await import('./provider-move-bootstrap');

    state.runtime = 'chat';
    state.config.runtimeMode = 'chat';
    state.config.managed = { version: 1, blocks: ['text'], skills: ['skill'], mcps: [] };
    state.config.orchestration = { orchestrate: true, connectToDispatcher: true };
    const wipFile = path.join(state.config.worktreePath!, 'in-flight.ts');
    await fsp.writeFile(wipFile, 'export const uncommittedWork = "preserved";\n', 'utf8');
    await fsp.writeFile(path.join(state.project, '.clubhouse', 'agents.json'), JSON.stringify([state.config]));

    await clearMoveHandoff('worker-1');
    try {
      // 1. Without a handoff on disk, requireHandoff blocks the switch.
      const blockedPreview = await dispatcherProviderControl('dispatcher', 'worker-1', false, {
        provider: 'codex-cli',
        contractVersion: 2,
        model: 'gpt-5.4',
        effort: 'high',
        requireHandoff: true,
      });
      expect(blockedPreview).toMatchObject({
        blocked: 'move_handoff_missing',
        canSave: false,
        moveHandoff: { present: false },
      });
      await expect(dispatcherProviderControl('dispatcher', 'worker-1', true, {
        provider: 'codex-cli',
        expectedState: blockedPreview.expectedState,
        contractVersion: 2,
        model: 'gpt-5.4',
        effort: 'high',
        requireHandoff: true,
      })).rejects.toMatchObject({ code: 'move_handoff_missing' });
      expect(state.config.orchestrator).toBe('claude-code');

      // 2. Agent writes its self-handoff with live helper inventory.
      state.helpers = [
        {
          projectPath: state.project,
          config: {
            id: 'helper-99',
            name: 'review-helper',
            color: 'teal',
            createdAt: '2026-12-16T00:00:00.000Z',
            parentAgentId: 'worker-1',
            orchestrator: 'claude-code',
            model: 'sonnet',
            branch: 'helper/review-99',
          },
        },
      ];
      const written = await writeMoveHandoff('worker-1', state.project, 'In-flight: Part 2 implementation ready for review.');
      expect(written.helperCount).toBe(1);

      // 3. Preview and apply with requireHandoff: true succeed and record handoffId + bootstrapPending.
      const preview = await dispatcherProviderControl('dispatcher', 'worker-1', false, {
        provider: 'codex-cli',
        contractVersion: 2,
        model: 'gpt-5.4',
        effort: 'high',
        requireHandoff: true,
      });
      expect(preview).toMatchObject({
        blocked: null,
        canSave: true,
        moveHandoff: { present: true, handoffId: written.handoff.handoffId, helperCount: 1 },
      });

      const changed = await dispatcherProviderControl('dispatcher', 'worker-1', true, {
        provider: 'codex-cli',
        expectedState: preview.expectedState,
        contractVersion: 2,
        model: 'gpt-5.4',
        effort: 'high',
        requireHandoff: true,
        reason: 'manual_handoff',
      });
      expect(changed).toMatchObject({
        status: 'changed',
        savedProvider: 'codex-cli',
        providerMove: {
          previousProvider: 'claude-code',
          targetProvider: 'codex-cli',
          handoffId: written.handoff.handoffId,
          bootstrapPending: true,
        },
      });
      expect(state.config.orchestrator).toBe('codex-cli');
      expect(state.config.lastSessionId).toBeUndefined();
      expect(state.config.sessionHistory).toHaveLength(1);
      expect(state.config.managed).toEqual({ version: 1, blocks: ['text'], skills: ['skill'], mcps: [] });
      expect(state.config.orchestration).toEqual({ orchestrate: true, connectToDispatcher: true });
      expect(await fsp.readFile(wipFile, 'utf8')).toBe('export const uncommittedWork = "preserved";\n');

      // 4. Wake bootstrap loads the written handoff + helper inventory from disk.
      const bootstrap = await buildProviderMoveBootstrap('worker-1', state.config.providerMove!);
      expect(bootstrap.handoffIncluded).toBe(true);
      expect(bootstrap.handoffId).toBe(written.handoff.handoffId);
      expect(bootstrap.text).toContain('In-flight: Part 2 implementation ready for review.');
      expect(bootstrap.text).toContain('review-helper (helper-99)');

      // 5. After confirmed wake delivery, handoff is cleared cleanly.
      await clearMoveHandoff('worker-1', written.handoff.handoffId);
      expect(await readMoveHandoff('worker-1')).toBeNull();
    } finally {
      await clearMoveHandoff('worker-1');
    }
  });
});
