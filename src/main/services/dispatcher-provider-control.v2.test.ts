import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { existsSync } from 'node:fs';
import { managedProviderPlatformCapability } from './managed-provider-platform';
import { ClaudeCodeProvider } from '../orchestrators/claude-code-provider';
import { CodexCliProvider } from '../orchestrators/codex-cli-provider';
import type { DurableAgentConfig } from '../../shared/types';
import { resolveOrchestrationPolicy } from '../../shared/orchestration-policy';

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
  resolveRuntimeMode: () => ({ mode: state.runtime }),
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

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dispatcher-provider-v2-'));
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
    await fsp.rm(root, { recursive: true, force: true });
  });

  it.each([false, true])('prepares missing AGENTS.md and saves model/effort for a non-orchestrator managed agent (remote=%s)', async (remote) => {
    const recipient = remote ? { key: 'own:peer:worker-1', assertAuthorized: () => {}, ownDispatcher: true as const } : undefined;
    const preview = await dispatcherProviderControl(
      'dispatcher',
      'worker-1',
      false,
      { provider: 'codex-cli', contractVersion: 2, model: 'gpt-5.4', effort: 'high' },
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
        transcriptSessionId: 'sess-before-move',
        bootstrapPending: true,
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
      transcriptSessionId: 'sess-before-move',
      bootstrapPending: true,
    });

    // Optional move-back once quota resets: preview surfaces existing provenance, change records move_back provenance.
    const backPreview = await dispatcherProviderControl(
      'dispatcher',
      'worker-1',
      false,
      { provider: 'claude-code' },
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
      { provider: 'claude-code', expectedState: backPreview.expectedState, reason: 'move_back' },
      recipient,
    );
    expect(movedBack).toMatchObject({
      status: 'changed',
      savedProvider: 'claude-code',
      providerMove: { previousProvider: 'codex-cli', targetProvider: 'claude-code', reason: 'move_back', previousModel: 'gpt-5.4', previousEffort: 'high', bootstrapPending: true },
    });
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
