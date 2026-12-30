import { managedProviderPlatformCapability } from './managed-provider-platform';
import { ClaudeCodeProvider } from '../orchestrators/claude-code-provider';
import { CodexCliProvider } from '../orchestrators/codex-cli-provider';
import { setGrantedSkills } from './managed-agents/delivery';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { existsSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { ChatRuntimeSettings } from '../../shared/chat';
import { RUNTIME_PREFERENCE_CASES } from './dispatcher/__fixtures__/runtime-preference-cases';
import { agentRegistry } from './agent-registry';
import { agentTransitionGeneration, withAgentActivity, withAgentTransition } from './agent-transition';
import { changeAgentProvider, previewAgentProvider, verifyProviderStartPreview } from './agent-provider-control';
import { TERMINAL_CONTEXT_MESSAGE, TERMINAL_HELD_MESSAGE, TERMINAL_PENDING_MESSAGE, TERMINAL_PHONE_MESSAGE, TERMINAL_UNREADABLE_MESSAGE } from '../../shared/provider-move-guidance';
const w = vi.hoisted(() => ({ defaults: {} as any, wrapper: undefined as any, config: {} as any, peers: [] as any[], missingPart: false, readFailed: false, aliasAllowed: true, syntheticCodexAlias: false, beforeAck: undefined as undefined | (() => void), afterWrite: undefined as undefined | (() => void), catalogEfforts: ['high', 'low'] as string[], inventoryReadable: true, available: true, instructions: 'same', blockContent: 'same', runtime: 'terminal', running: false, beforeEffect: undefined as undefined | (() => void), commitFailed: false, revision: 1, captureFailed: false, beforeCommit: undefined as undefined | (() => void), beforeAvailability: undefined as undefined | (() => void), handoff: null as import('./provider-move-handoff').ProviderMoveHandoff | null, onHandoffRead: undefined as undefined | (() => void), queue: [] as import('../../shared/chat').PreservedQueuedMessage[], queueUnreadable: false, onQueueRead: undefined as undefined | (() => void) }));
vi.mock('./provider-move-handoff', async (original) => ({
  ...await original<typeof import('./provider-move-handoff')>(),
  readMoveHandoff: vi.fn(async (agentId: string) => { w.onHandoffRead?.(); return w.handoff && w.handoff.agentId === agentId ? structuredClone(w.handoff) : null; }),
}));
vi.mock('./provider-move-bootstrap', () => ({
  readPreservedQueue: vi.fn(async () => { w.onQueueRead?.(); if (w.queueUnreadable) throw new Error('unreadable queue'); return structuredClone(w.queue); }),
}));
vi.mock('./managed-agents', () => ({ managedAgents: () => ({ headContent: async (id: string) => w.missingPart && id === 'missing-part' ? null : ({ entry: { name: id, source: { kind: 'library' }, headRevision: w.revision }, content: id === 'text' ? { kind: 'block', content: w.blockContent } : id === 'skill' ? { kind: 'skill', skillName: 'my-skill', files: [] } : { kind: 'mcp', serverKey: 'clubhouse' }, droppedEnvValues: [] }) }) }));
vi.mock('./agent-config', () => ({
  getDurableConfig: async () => { if (w.readFailed) throw new Error('postcommit saved read failed'); return w.config; },
  peekCachedDurableConfig: () => w.config,
  peekDurableConfigsChecked: async () => ({ readable: w.inventoryReadable, agents: [w.config, ...w.peers] }),
  flushAgentConfig: vi.fn(async () => {}),
  updateDurableConfig: vi.fn(async (_p, _id, update, check, precondition, onPersisted) => { w.beforeCommit?.(); await check?.(); await precondition?.prepare(); w.beforeEffect?.(); precondition?.check(w.config); if (w.commitFailed) throw new Error('disk full'); const changed = (w.config.orchestrator || w.defaults.orchestrator || 'claude-code') !== update.orchestrator; if (changed) { for (const session of w.config.sessionHistory ?? []) session.orchestrator ??= w.config.orchestrator || 'claude-code'; delete w.config.lastSessionId; delete w.config.providerTransition; delete w.config.model; delete w.config.effort; delete w.config.routing; delete w.config.contextWindow; if (update.providerMove === undefined) delete w.config.providerMove; } if (update.model !== undefined) { if ((update.model === 'default' ? undefined : update.model) !== w.config.model) { delete w.config.effort; delete w.config.routing; } if (update.model === 'default') delete w.config.model; else w.config.model = update.model; } if (update.effort !== undefined) { if (update.effort === null) delete w.config.effort; else w.config.effort = update.effort; } if (update.providerTransition === null) delete w.config.providerTransition; else if (update.providerTransition) w.config.providerTransition = update.providerTransition; if (update.providerMove === null) delete w.config.providerMove; else if (update.providerMove !== undefined) w.config.providerMove = update.providerMove; w.config.orchestrator = update.orchestrator; w.beforeAck?.(); onPersisted?.(structuredClone(w.config)); w.afterWrite?.(); }),
}));
vi.mock('./agent-system', () => ({
  resolveOrchestrator: async (_p: string, id = w.defaults.orchestrator || 'claude-code') => ({ id, conventions: { configDir: id === 'copilot-cli' ? '.github' : id === 'antigravity-cli' ? '.agents' : id === 'codex-cli' ? '.codex' : '.claude', settingsFormat: id === 'codex-cli' ? 'toml' : 'json', legacyInstructionsFile: id === 'codex-cli' || id === 'antigravity-cli' ? 'AGENTS.md' : id === 'copilot-cli' ? 'copilot-instructions.md' : 'CLAUDE.md' }, buildMcpArgs: () => [], acceptsModel: (model: string, list: import('../orchestrators/types').ModelList) => w.aliasAllowed && (id === 'codex-cli' && !w.syntheticCodexAlias ? CodexCliProvider.prototype.acceptsModel(model, list) : ClaudeCodeProvider.prototype.acceptsModel(model, list)), peekModels: () => ({ source: 'live', via: 'handshake', fetchedAt: Date.now(), models: [{ id: 'fixture-model', label: 'Fixture', isDefault: true, efforts: w.catalogEfforts }, { id: 'externally-selected-model', label: 'Another valid model', efforts: w.catalogEfforts }] }), listModels: async () => ({ source: 'live', via: 'handshake', fetchedAt: Date.now(), models: [{ id: 'fixture-model', label: 'Fixture', isDefault: true, efforts: w.catalogEfforts }, { id: 'externally-selected-model', label: 'Another valid model', efforts: w.catalogEfforts }] }), getCapabilities: () => ({ permissions: true }), inspectInstructions: async () => id === 'codex-cli' || id === 'antigravity-cli' ? w.instructions : 'same' }),
  checkAvailability: async () => { w.beforeAvailability?.(); return { available: w.available }; },
  isAgentRunning: () => w.running, isAgentStopping: () => false,
  waitForAgentStopped: async () => !w.running,
}));
vi.mock('./mobile-agents', () => ({ effectiveOrchestrators: () => [{ id: 'claude-code' }, { id: 'codex-cli' }, { id: 'antigravity-cli' }, { id: 'copilot-cli' }] }));
vi.mock('./agent-settings-service', () => ({ readProjectAgentDefaults: async () => w.defaults, readLaunchWrapper: async () => w.wrapper }));
vi.mock('./free-agent-settings');
/** Chat on/off, the per-CLI settings (unset: every CLI at `w.runtime`) and whether a driver is registered. */
const chat = vi.hoisted(() => ({ enabled: true, providerRuntime: undefined as ChatRuntimeSettings | undefined, driver: true, driverLookups: [] as unknown[][] }));
vi.mock('./chat-runtime-settings', () => ({
  isChatEnabled: () => chat.enabled,
  getSettings: () => chat.providerRuntime ?? Object.fromEntries(['claude-code', 'codex-cli', 'copilot-cli', 'antigravity-cli'].map((id) => [id, { mode: w.runtime }])),
}));
vi.mock('./agent-runtime/chat-drivers', () => ({ resolveChatDriver: (...args: unknown[]) => { chat.driverLookups.push(args); return chat.driver ? {} : undefined; } }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: vi.fn(() => undefined), getAllRegistrations: () => new Map() } }));
vi.mock('./session-capture-barrier', () => ({ sessionCaptureFor: () => undefined, hasSessionCaptureFailure: () => w.captureFailed, noteSessionCaptureFailure: () => { w.captureFailed = true; } }));
// Choose models yourself (#3191): the Dispatcher's folder, and whether its models are chosen by hand.
const dispatcherModels = vi.hoisted(() => ({ byHand: false }));
vi.mock('./dispatcher/dispatcher-paths', () => ({ isDispatcherPath: (p: string) => p === '/dispatcher' }));
vi.mock('./dispatcher/dispatcher-models', () => ({ modelsChosenByHand: () => dispatcherModels.byHand }));
import { flushAgentConfig, updateDurableConfig } from './agent-config';
import { readPreservedQueue } from './provider-move-bootstrap';
const actor = { key: 'phone:paired', assertAuthorized: () => {}, assertCommitAuthorized: () => {} };
const preview = () => previewAgentProvider('/fixture', 'a', 'codex-cli', actor);
beforeEach(() => {
  w.config = { id: 'a', name: 'Agent', orchestrator: 'claude-code', lastSessionId: 'claude-native', sessionHistory: [{ sessionId: 'claude-native', orchestrator: 'claude-code' }], worktreePath: '/fixture/work', orchestration: { control: 'hands-off' }, mcpIds: ['workiq'] };
  w.readFailed = false; w.wrapper = undefined; w.peers = []; w.missingPart = false; w.aliasAllowed = true; w.syntheticCodexAlias = false; w.beforeAck = undefined; w.afterWrite = undefined; w.catalogEfforts = ['high', 'low']; w.inventoryReadable = true; w.beforeEffect = undefined; w.commitFailed = false; w.revision = 1; w.defaults = {}; w.beforeCommit = undefined; w.runtime = 'terminal'; w.captureFailed = false; w.available = true; w.instructions = 'same'; w.blockContent = 'same'; w.running = false; w.beforeAvailability = undefined; w.handoff = null; w.onHandoffRead = undefined; w.queue = []; w.queueUnreadable = false; w.onQueueRead = undefined;
  vi.mocked(updateDurableConfig).mockClear(); vi.mocked(readPreservedQueue).mockClear(); vi.mocked(agentRegistry.get).mockReturnValue(undefined);
  dispatcherModels.byHand = false;
  chat.enabled = true; chat.providerRuntime = undefined; chat.driver = true; chat.driverLookups = [];
});
describe('guided provider control', () => {
  it.each([false, true])('keeps the v1 recipient final mutation fence (retired=%s)', async (retired) => {
    let admitted = true;
    const recipient = { key: 'recipient:original', assertAuthorized: () => {}, assertLegacyCommitAuthorized: () => {
      if (!admitted) throw new Error('original recipient retired');
    } };
    const original = structuredClone(w.config);
    const p = await previewAgentProvider('/fixture', 'a', 'codex-cli', recipient);
    w.beforeEffect = () => { admitted = !retired; };
    const result = changeAgentProvider('/fixture', 'a', 'codex-cli', p.expectedState, recipient);
    if (retired) {
      await expect(result).rejects.toThrow('original recipient retired');
      expect(w.config).toEqual(original);
    } else {
      await expect(result).resolves.toMatchObject({ status: 'changed' });
      expect(w.config.orchestrator).toBe('codex-cli');
    }
    expect(updateDurableConfig).toHaveBeenCalledWith('/fixture', 'a', { orchestrator: 'codex-cli' }, expect.any(Function),
      { prepare: expect.any(Function), check: expect.any(Function) });
  });

  // Independent QA3731 regression, copied with attribution from qa-provider-apply-v2.
  it.skipIf(!managedProviderPlatformCapability().supported)('QA3731 newly granted skill at Apply mutation must refuse and retain native preparation', async () => {
    const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'qa3731-grant-'));
    let granted = false;
    const reset = setGrantedSkills(() => granted ? ['builtin-skill-prepare-handoff'] : []);
    const project = path.join(cwd, '.project');
    await fsp.mkdir(path.join(project, '.clubhouse'), { recursive: true });
    try {
      await fsp.writeFile(path.join(cwd, 'CLAUDE.md'), 'same');
      w.config.worktreePath = cwd; w.config.managed = { version: 1, blocks: ['text'], skills: [], mcps: [] };
      await fsp.writeFile(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([w.config]));
      const selection = { contractVersion: 2 as const };
      const p = await previewAgentProvider(project, 'a', 'codex-cli', actor, undefined, selection);
      expect(p.blocked).toBeNull();
      w.beforeEffect = () => { granted = true; };
      await expect(changeAgentProvider(project, 'a', 'codex-cli', p.expectedState, actor, selection)).rejects.toMatchObject({ code: 'managed_preparation_retained', extra: { transition: { savedUnchanged: true, persisted: false, nativePreparation: 'may_remain' } } });
      expect(w.config.orchestrator).toBe('claude-code');
      expect(existsSync(path.join(cwd, 'AGENTS.md'))).toBe(true);
    } finally { reset(); await fsp.rm(cwd, { recursive: true, force: true }); }
  });

  it('preserves identity/history/policy and writes only provider; never starts', async () => {
    const p = await preview();
    expect(p).toMatchObject({ canSave: true, activeProvider: null, contextTransferred: false, nextStart: 'new_session' });
    const original = structuredClone(w.config);
    expect(await changeAgentProvider('/fixture', 'a', 'codex-cli', p.expectedState, actor)).toMatchObject({ status: 'changed', state: 'sleeping' });
    expect(updateDurableConfig).toHaveBeenCalledWith('/fixture', 'a', { orchestrator: 'codex-cli' }, expect.any(Function));
    expect(w.config).toEqual({ ...original, orchestrator: 'codex-cli', lastSessionId: undefined });
  });
  it.skipIf(!managedProviderPlatformCapability().supported)('previews equivalent managed instructions before generating an absent target (#3731)', async () => {
    const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'provider-apply-'));
    try {
      await fsp.writeFile(path.join(cwd, 'CLAUDE.md'), 'same');
      w.config.worktreePath = cwd;
      w.config.managed = { version: 1, blocks: ['text'], skills: [], mcps: [] };
      w.instructions = '';
      const p = await previewAgentProvider('/fixture', 'a', 'codex-cli', actor, undefined, { contractVersion: 2 });
      expect(p).toMatchObject({ canSave: true, instructions: 'equivalent', instructionScope: 'managed_composition' });
      await expect(fsp.stat(path.join(cwd, 'AGENTS.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await fsp.rm(cwd, { recursive: true, force: true }); }
  });
  it('keeps v1 native preview behavior and does not add a v2 receipt implicitly', async () => {
    w.config.managed = { version: 1, blocks: ['text'], skills: [], mcps: [] }; w.instructions = '';
    const p = await preview();
    expect(p).toMatchObject({ blocked: 'instructions_not_equivalent', instructionScope: 'native_primary_only' });
    expect(p).not.toHaveProperty('contract');
  });
  it('notifies actor.onCommitted with the acknowledged snapshot before post-commit nextWake verification (#4765)', async () => {
    const events: string[] = [];
    const selection = { contractVersion: 2 as const, model: { kind: 'selected' as const, id: 'fixture-model' }, effort: 'high' };
    const observedActor = {
      ...actor,
      onCommitted: (committed: { model?: string; effort?: string }) => { events.push(`committed:${committed.model}:${committed.effort}`); },
      assertAuthorized: () => { events.push('authorized'); },
    };
    const p = await previewAgentProvider('/fixture', 'a', 'claude-code', observedActor, undefined, selection);
    events.length = 0;
    await changeAgentProvider('/fixture', 'a', 'claude-code', p.expectedState, observedActor, selection);
    const committedIdx = events.indexOf('committed:fixture-model:high');
    expect(committedIdx).toBeGreaterThan(-1);
    expect(events.slice(committedIdx + 1)).toContain('authorized');
  });
  it('previews explicit next-wake resets and persists chosen model/effort on the same provider', async () => {
    const selection = { contractVersion: 2 as const, model: { kind: 'selected' as const, id: 'fixture-model' }, effort: 'high' };
    const p = await previewAgentProvider('/fixture', 'a', 'claude-code', actor, undefined, selection);
    expect(p.contract).toMatchObject({ result: { status: 'preview', persisted: false, started: false }, proposed: { model: { value: 'fixture-model', source: 'agent' }, effort: { value: 'high', source: 'agent' } } });
    const result = await changeAgentProvider('/fixture', 'a', 'claude-code', p.expectedState, actor, selection);
    expect(result.contract).toMatchObject({ saved: p.contract!.proposed, result: { status: 'changed', persisted: true, started: false } });
    expect(w.config.lastSessionId).toBe('claude-native');
    const omitted = await previewAgentProvider('/fixture', 'a', 'claude-code', actor, undefined, { contractVersion: 2, model: undefined, effort: undefined });
    expect(omitted.contract!.proposed).toEqual(result.contract!.saved);
    const unchanged = await changeAgentProvider('/fixture', 'a', 'claude-code', omitted.expectedState, actor, { contractVersion: 2 });
    expect(unchanged.contract!.result).toEqual({ status: 'already_selected', persisted: true, started: false });
    const clear = { contractVersion: 2 as const, model: { kind: 'provider_default' as const }, effort: null };
    const c = await previewAgentProvider('/fixture', 'a', 'claude-code', actor, undefined, clear);
    expect(c.contract!.proposed).toMatchObject({ model: { value: null, source: 'provider_default' }, effort: { value: null, source: 'provider_default' } });
    expect((await changeAgentProvider('/fixture', 'a', 'claude-code', c.expectedState, actor, clear)).contract!.saved).toEqual(c.contract!.proposed);
  });
  it('binds v2 selection/version/target and defaults into preview authorization', async () => {
    const selection = { contractVersion: 2 as const, model: { kind: 'selected' as const, id: 'fixture-model' }, effort: 'high' };
    const p = await previewAgentProvider('/fixture', 'a', 'codex-cli', actor, undefined, selection);
    await expect(changeAgentProvider('/fixture', 'a', 'codex-cli', p.expectedState, actor, { ...selection, effort: 'low' })).rejects.toMatchObject({ code: 'stale_state' });
    await expect(changeAgentProvider('/fixture', 'a', 'codex-cli', p.expectedState, actor)).rejects.toMatchObject({ code: 'stale_state' });
    w.defaults = { commandPrefix: 'changed' };
    await expect(changeAgentProvider('/fixture', 'a', 'codex-cli', p.expectedState, actor, selection)).rejects.toMatchObject({ code: 'stale_state' });
    expect(updateDurableConfig).not.toHaveBeenCalled();
  });
  it.skipIf(!managedProviderPlatformCapability().supported)('commits managed native preparation and marker together, retaining history/settings and reporting preparation after rejected apply', async () => {
    const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'provider-transaction-'));
    const project = path.join(cwd, '.project');
    await fsp.mkdir(path.join(project, '.clubhouse'), { recursive: true });
    try {
      await fsp.writeFile(path.join(cwd, 'CLAUDE.md'), 'same');
      w.config.worktreePath = cwd; w.config.managed = { version: 1, blocks: ['text'], skills: [], mcps: [] }; w.instructions = '';
      await fsp.writeFile(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([w.config]));
      const selection = { contractVersion: 2 as const };
      const p = await previewAgentProvider(project, 'a', 'codex-cli', actor, undefined, selection);
      const original = structuredClone(w.config);
      w.commitFailed = true;
      await expect(changeAgentProvider(project, 'a', 'codex-cli', p.expectedState, actor, selection)).rejects.toMatchObject({ code: 'managed_preparation_retained', extra: { transition: { persisted: false, savedUnchanged: true } } });
      expect(w.config).toEqual(original); expect(existsSync(path.join(cwd, 'AGENTS.md'))).toBe(true);
      await fsp.unlink(path.join(cwd, 'AGENTS.md'));
      w.commitFailed = false;
      // Actor is revoked exactly after the target bytes are prepared.
      const revocable = { key: actor.key, assertAuthorized: () => { if (existsSync(path.join(cwd, 'AGENTS.md'))) throw new Error('revoked'); }, assertCommitAuthorized: () => { if (existsSync(path.join(cwd, 'AGENTS.md'))) throw new Error('revoked'); } };
      await expect(changeAgentProvider(project, 'a', 'codex-cli', p.expectedState, revocable, selection)).rejects.toMatchObject({ code: 'managed_preparation_retained' });
      expect(w.config).toEqual(original); expect(existsSync(path.join(cwd, 'AGENTS.md'))).toBe(true);
      await fsp.unlink(path.join(cwd, 'AGENTS.md'));
      const done = await changeAgentProvider(project, 'a', 'codex-cli', p.expectedState, actor, selection);
      expect(done.contract!.saved).toEqual(done.contract!.proposed);
      expect(done).toMatchObject({ status: 'changed', nextStart: 'new_session' });
      expect(w.config).toMatchObject({ managed: original.managed, sessionHistory: original.sessionHistory, orchestration: original.orchestration,
        providerTransition: { version: 2, agentId: 'a', provider: 'codex-cli', delivery: 'read_only_managed' } });
      expect(await fsp.readFile(path.join(cwd, 'AGENTS.md'), 'utf8')).toBe('same');
    } finally { await fsp.rm(cwd, { recursive: true, force: true }); }
  });
  it.skipIf(!managedProviderPlatformCapability().supported)('carries original start evidence and excludes only lastSleep bookkeeping', async () => {
    const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'original-provider-witness-'));
    const project = path.join(cwd, '.project'); await fsp.mkdir(path.join(project, '.clubhouse'), { recursive: true });
    try {
      await fsp.writeFile(path.join(cwd, 'CLAUDE.md'), 'same');
      w.config.worktreePath = cwd; w.config.runtimeMode = 'terminal'; w.config.managed = { version: 1, blocks: ['text'], skills: [], mcps: [] };
      await fsp.writeFile(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([w.config]));
      const p = await previewAgentProvider(project, 'a', 'codex-cli', actor, undefined, { contractVersion: 2 });
      await changeAgentProvider(project, 'a', 'codex-cli', p.expectedState, actor, { contractVersion: 2 });
      // Persist the mocked writer's result; agent-config.test covers the real durable writer.
      await fsp.writeFile(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([w.config]));
      const saved = await previewAgentProvider(project, 'a', 'codex-cli', actor, undefined, { contractVersion: 2 });
      const admission = await verifyProviderStartPreview(project, 'a', 'codex-cli', saved.expectedState, saved.contract!.saved, actor);
      const original = structuredClone(w.config);
      for (const patch of [
        { orchestrator: 'claude-code' }, { model: 'changed' }, { effort: 'low' }, { runtimeMode: 'chat' },
        { access: 'full_access' }, { sandbox: 'danger-full-access' }, { approvalPolicy: 'never' },
        { lastSessionId: 'changed-native' }, { sessionHistory: [] }, { quarantinedSessionIds: ['native'] },
        { managed: { version: 1, blocks: [], skills: [], mcps: [] } },
        { providerTransition: { ...original.providerTransition, nativeFingerprint: 'f'.repeat(64) } },
      ]) {
        w.config = { ...structuredClone(original), ...patch };
        expect(admission.assertBeforeCreate, JSON.stringify(Object.keys(patch))).toThrow('stale_state');
      }
      w.config = structuredClone(original); w.config.lastSleep = { reason: 'user', at: 'changed bookkeeping only' };
      await fsp.writeFile(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([w.config]));
      expect(admission.assertBeforeCreate).not.toThrow();
      w.catalogEfforts.push('new-valid-offering'); expect(admission.assertBeforeCreate).toThrow('stale_state'); w.catalogEfforts.pop();
      await fsp.writeFile(path.join(project, '.clubhouse', 'settings.json'), JSON.stringify({ agentDefaults: { testCommand: 'new generation with same nullable model/effort' } }));
      expect(admission.assertBeforeCreate).toThrow('stale_state');
    } finally { await fsp.rm(cwd, { recursive: true, force: true }); }
  });
  it.skipIf(!managedProviderPlatformCapability().supported)('refuses a newly shared workspace at the actual Apply mutation boundary', async () => {
    const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'provider-isolation-'));
    const project = path.join(cwd, '.project'); await fsp.mkdir(path.join(project, '.clubhouse'), { recursive: true });
    try {
      await fsp.writeFile(path.join(cwd, 'CLAUDE.md'), 'same');
      w.config.worktreePath = cwd; w.config.managed = { version: 1, blocks: ['text'], skills: [], mcps: [] };
      await fsp.writeFile(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([w.config]));
      const p = await previewAgentProvider(project, 'a', 'codex-cli', actor, undefined, { contractVersion: 2 });
      const original = structuredClone(w.config);
      w.beforeEffect = () => writeFileSync(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([w.config, { ...w.config, id: 'new-peer' }]));
      await expect(changeAgentProvider(project, 'a', 'codex-cli', p.expectedState, actor, { contractVersion: 2 })).rejects.toMatchObject({ code: 'managed_preparation_retained', extra: { transition: { savedUnchanged: true, persisted: false, nativePreparation: 'may_remain' } } });
      expect(w.config).toEqual(original); expect(await fsp.readFile(path.join(cwd, 'AGENTS.md'), 'utf8')).toBe('same');
    } finally { await fsp.rm(cwd, { recursive: true, force: true }); }
  });
  it('preserves verified Apply acknowledgment when the postcommit saved read fails', async () => {
    const selection = { contractVersion: 2 as const, model: { kind: 'selected' as const, id: 'fixture-model' }, effort: 'high' };
    const p = await previewAgentProvider('/fixture', 'a', 'claude-code', actor, undefined, selection);
    w.afterWrite = () => { w.readFailed = true; };
    await expect(changeAgentProvider('/fixture', 'a', 'claude-code', p.expectedState, actor, selection)).resolves.toMatchObject({ status: 'changed',
      contract: { saved: { model: { value: 'fixture-model', source: 'agent' }, effort: { value: 'high', source: 'agent' } }, result: { persisted: true, started: false } },
      nextWake: { state: 'blocked', code: 'next_wake_unverified' } });
    expect(w.config.model).toBe('fixture-model');
  });
  it.each(['claude-code', undefined])('refuses to label an acknowledged provider %s with the requested provider', async (acknowledgedProvider) => {
    w.config.orchestrator = 'codex-cli';
    const selection = { contractVersion: 2 as const, model: { kind: 'selected' as const, id: 'fixture-model' }, effort: 'high' };
    const p = await previewAgentProvider('/fixture', 'a', 'codex-cli', actor, undefined, selection);
    w.beforeAck = () => { if (acknowledgedProvider) w.config.orchestrator = acknowledgedProvider; else delete w.config.orchestrator; };
    await expect(changeAgentProvider('/fixture', 'a', 'codex-cli', p.expectedState, actor, selection)).rejects.toMatchObject({ code: 'apply_committed_state_conflict', extra: { transition: { status: 'committed_state_conflict', persisted: true, requestedSelectionSaved: false, savedProvider: acknowledgedProvider ?? null, nextWake: 'fresh_read_and_review_required' } } });
  });
  it.each([
    { name: 'model value', original: { model: 'fixture-model', effort: 'low' }, selection: { model: { kind: 'selected', id: 'fixture-model' }, effort: 'high' }, ack: { model: 'externally-selected-model' } },
    { name: 'model source', original: { model: 'fixture-model', effort: 'low' }, selection: { model: { kind: 'selected', id: 'fixture-model' }, effort: 'high' }, ack: { model: undefined } },
    { name: 'effort value', original: { model: 'fixture-model', effort: 'high' }, selection: { model: { kind: 'selected', id: 'fixture-model' }, effort: 'high' }, ack: { effort: 'low' } },
    { name: 'effort source', original: { model: 'fixture-model', effort: 'high' }, selection: { model: { kind: 'selected', id: 'fixture-model' }, effort: 'high' }, ack: { effort: undefined } },
    { name: 'context reset', original: {}, selection: { model: { kind: 'provider_default' }, effort: null }, ack: { contextWindow: 'external-context' } },
    { name: 'routing reset', original: { model: 'old-model', routing: { reason: 'old' } }, selection: { model: { kind: 'selected', id: 'fixture-model' }, effort: 'high' }, ack: { routing: { reason: 'external' } } },
    { name: 'resume pointer preservation', original: {}, selection: { model: { kind: 'provider_default' }, effort: null }, ack: { lastSessionId: 'external-native' } },
    { name: 'history retention', original: {}, selection: { model: { kind: 'selected', id: 'fixture-model' }, effort: 'high' }, ack: { sessionHistory: [] } },
  ])('refuses acknowledged lost reviewed $name intent', async ({ original, selection, ack }) => {
    Object.assign(w.config, original);
    w.config.orchestrator = 'codex-cli';
    const chosen = { ...selection, contractVersion: 2 } as any;
    const p = await previewAgentProvider('/fixture', 'a', 'codex-cli', actor, undefined, chosen);
    w.beforeAck = () => { for (const [key, value] of Object.entries(ack)) { if (value === undefined) delete w.config[key]; else w.config[key] = value; } };
    await expect(changeAgentProvider('/fixture', 'a', 'codex-cli', p.expectedState, actor, chosen)).rejects.toMatchObject({ code: 'apply_committed_state_conflict', extra: { transition: { persisted: true, requestedSelectionSaved: false, nextWake: 'fresh_read_and_review_required' } } });
  });
  it('previews the actual reset of legacy stored default model effort and routing', async () => {
    w.config.model = 'default'; w.config.effort = 'high'; w.config.routing = { reason: 'legacy-default' };
    const chosen = { contractVersion: 2 as const, model: { kind: 'provider_default' as const } };
    const p = await previewAgentProvider('/fixture', 'a', 'claude-code', actor, undefined, chosen);
    expect(p.contract!.proposed.effort).toEqual({ value: null, source: 'provider_default' });
    expect(p.settingsReset).toEqual(expect.arrayContaining(['model', 'effort', 'routing']));
    const result = await changeAgentProvider('/fixture', 'a', 'claude-code', p.expectedState, actor, chosen);
    expect(result.contract!.saved).toEqual(p.contract!.proposed);
  });
  it('preserves legacy stored default when selection is omitted', async () => {
    w.config.model = 'default'; w.config.effort = 'high'; w.config.routing = { reason: 'legacy-default' };
    const before = structuredClone(w.config); const chosen = { contractVersion: 2 as const };
    const p = await previewAgentProvider('/fixture', 'a', 'claude-code', actor, undefined, chosen);
    expect(p.blocked).toBeNull(); expect(p.settingsReset).toEqual([]);
    expect(p.contract!.proposed).toEqual(p.contract!.saved);
    expect(await changeAgentProvider('/fixture', 'a', 'claude-code', p.expectedState, actor, chosen)).toMatchObject({ status: 'already_selected' });
    expect(w.config).toEqual(before); expect(updateDurableConfig).not.toHaveBeenCalled();
  });
  it('does not grandfather an unsupported concrete model, new effort or explicit selected default', async () => {
    w.config.model = 'not-in-current-catalog';
    expect((await previewAgentProvider('/fixture', 'a', 'claude-code', actor, undefined, { contractVersion: 2 })).blocked).toBe('model_not_offered');
    w.config.model = 'default'; w.catalogEfforts = ['low'];
    expect((await previewAgentProvider('/fixture', 'a', 'claude-code', actor, undefined, { contractVersion: 2, effort: 'high' })).blocked).toBe('effort_not_offered');
    await expect(previewAgentProvider('/fixture', 'a', 'claude-code', actor, undefined, { contractVersion: 2, model: { kind: 'selected', id: 'default' } })).rejects.toMatchObject({ code: 'invalid_selection' });
    expect(w.config.model).toBe('default'); expect(updateDurableConfig).not.toHaveBeenCalled();
  });
  it('keeps an explicitly selected effort after the legacy default-model reset', async () => {
    w.config.model = 'default'; w.config.effort = 'high'; w.config.routing = { reason: 'legacy-default' };
    const chosen = { contractVersion: 2 as const, model: { kind: 'provider_default' as const }, effort: 'high' };
    const p = await previewAgentProvider('/fixture', 'a', 'claude-code', actor, undefined, chosen);
    expect(p.contract!.proposed.effort).toEqual({ value: 'high', source: 'agent' }); expect(p.settingsReset).toContain('routing');
    const result = await changeAgentProvider('/fixture', 'a', 'claude-code', p.expectedState, actor, chosen);
    expect(result.contract!.saved).toEqual(p.contract!.proposed); expect(w.config.model).toBeUndefined(); expect(w.config.effort).toBe('high');
  });
  it('accepts equal normalized provider-default semantics in an acknowledged snapshot', async () => {
    w.config.orchestrator = 'codex-cli'; w.config.model = 'fixture-model';
    const chosen = { contractVersion: 2 as const, model: { kind: 'provider_default' as const }, effort: null };
    const p = await previewAgentProvider('/fixture', 'a', 'codex-cli', actor, undefined, chosen);
    w.beforeAck = () => { w.config.model = 'default'; };
    const result = await changeAgentProvider('/fixture', 'a', 'codex-cli', p.expectedState, actor, chosen);
    expect(result.contract).toMatchObject({ saved: p.contract!.proposed, result: { persisted: true } });
  });
  it.skipIf(!managedProviderPlatformCapability().supported).each([
    ['lastSessionId', 'external-native', 'resumePointer'], ['contextWindow', 'external-context', 'contextWindow'],
    ['routing', { reason: 'external' }, 'routing'], ['sessionHistory', [], 'history'],
    ['providerTransition', undefined, 'managedTransition'],
  ])('refuses acknowledged managed %s reset/retention drift after preparing native instructions', async (key, value, conflict) => {
    const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'reviewed-reset-'));
    const project = path.join(cwd, '.project'); await fsp.mkdir(path.join(project, '.clubhouse'), { recursive: true });
    try {
      await fsp.writeFile(path.join(cwd, 'CLAUDE.md'), 'same');
      w.config.worktreePath = cwd; w.config.runtimeMode = 'terminal'; w.config.model = 'old-model'; w.config.effort = 'low';
      w.config.contextWindow = 'old-context'; w.config.routing = { reason: 'old' };
      w.config.managed = { version: 1, blocks: ['text'], skills: [], mcps: [] };
      await fsp.writeFile(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([w.config]));
      const chosen = { contractVersion: 2 as const };
      const p = await previewAgentProvider(project, 'a', 'codex-cli', actor, undefined, chosen);
      expect(p.settingsReset).toEqual(expect.arrayContaining(['model', 'effort', 'contextWindow', 'routing', 'resumePointer']));
      w.beforeAck = () => { if (value === undefined) delete w.config[key as string]; else w.config[key as string] = value; };
      await expect(changeAgentProvider(project, 'a', 'codex-cli', p.expectedState, actor, chosen)).rejects.toMatchObject({ code: 'apply_committed_state_conflict', extra: { transition: { persisted: true, conflicts: expect.arrayContaining([conflict]), nextWake: 'fresh_read_and_review_required' } } });
      expect(w.config.orchestrator).toBe('codex-cli'); expect(await fsp.readFile(path.join(cwd, 'AGENTS.md'), 'utf8')).toBe('same');
    } finally { await fsp.rm(cwd, { recursive: true, force: true }); }
  });
  it.each([false, true])('previews inherited same-provider managed=%s no-op versus required marker write', async (managed) => {
    const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'inherited-provider-'));
    const project = path.join(cwd, '.project'); await fsp.mkdir(path.join(project, '.clubhouse'), { recursive: true });
    try {
      await fsp.writeFile(path.join(cwd, 'AGENTS.md'), 'same');
      delete w.config.orchestrator; delete w.config.lastSessionId;
      w.defaults = { orchestrator: 'codex-cli' }; w.config.worktreePath = cwd; w.config.runtimeMode = 'terminal'; w.config.model = 'fixture-model';
      if (managed) w.config.managed = { version: 1, blocks: ['text'], skills: [], mcps: [] };
      await fsp.writeFile(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([w.config]));
      const chosen = { contractVersion: 2 as const };
      if (managed && !managedProviderPlatformCapability().supported) { await expect(previewAgentProvider(project, 'a', 'codex-cli', actor, undefined, chosen)).rejects.toMatchObject({ code: 'managed_platform_unsupported' }); return; }
      const p = await previewAgentProvider(project, 'a', 'codex-cli', actor, undefined, chosen);
      expect(p.contract).toMatchObject({ current: { provider: 'codex-cli', providerOverride: null }, proposed: { providerOverride: managed ? 'codex-cli' : null } });
      const result = await changeAgentProvider(project, 'a', 'codex-cli', p.expectedState, actor, chosen);
      expect(result.status).toBe(managed ? 'changed' : 'already_selected');
      expect(result.contract!.saved).toEqual(p.contract!.proposed);
      expect(w.config.model).toBe('fixture-model');
      if (!managed) expect(updateDurableConfig).not.toHaveBeenCalled();
    } finally { await fsp.rm(cwd, { recursive: true, force: true }); }
  });
  it('retains the committed snapshot when settings change after acknowledgment and issues no wake token', async () => {
    const selection = { contractVersion: 2 as const, model: { kind: 'selected' as const, id: 'fixture-model' }, effort: 'high' };
    const p = await previewAgentProvider('/fixture', 'a', 'claude-code', actor, undefined, selection);
    w.afterWrite = () => { w.config.effort = 'low'; };
    const result = await changeAgentProvider('/fixture', 'a', 'claude-code', p.expectedState, actor, selection);
    expect(result).toMatchObject({ status: 'changed', contract: { saved: { effort: { value: 'high', source: 'agent' } }, result: { persisted: true } }, nextWake: { state: 'blocked', code: 'stale_state' } });
    expect(result.nextWake).not.toHaveProperty('expectedState');
    expect(w.config.effort).toBe('low');
  });
  it('does not turn a post-acknowledgment observer failure into a failed save', async () => {
    const selection = { contractVersion: 2 as const, effort: 'high' };
    const p = await previewAgentProvider('/fixture', 'a', 'claude-code', actor, undefined, selection);
    w.afterWrite = () => { throw new Error('observer failed'); };
    await expect(changeAgentProvider('/fixture', 'a', 'claude-code', p.expectedState, actor, selection)).resolves.toMatchObject({ status: 'changed', contract: { result: { persisted: true, started: false } }, nextWake: { state: 'blocked', code: 'next_wake_unverified' } });
  });
  it.each(['policy', 'catalog'])('refuses alias %s drift at the final configuration mutation', async (drift) => {
    const chosen = { contractVersion: 2 as const, model: { kind: 'selected' as const, id: 'fixture-model[1m]' }, effort: 'high' };
    const p = await previewAgentProvider('/fixture', 'a', 'claude-code', actor, undefined, chosen);
    expect(p.blocked).toBeNull(); const before = structuredClone(w.config);
    w.beforeEffect = () => { if (drift === 'policy') w.aliasAllowed = false; else w.catalogEfforts = ['low']; };
    await expect(changeAgentProvider('/fixture', 'a', 'claude-code', p.expectedState, actor, chosen)).rejects.toMatchObject({ code: 'stale_state' });
    expect(w.config).toEqual(before);
  });
  it('refuses unproven Codex aliases before Apply even if a synthetic predicate authorizes the string', async () => {
    w.config.orchestrator = 'codex-cli'; w.syntheticCodexAlias = true;
    const chosen = { contractVersion: 2 as const, model: { kind: 'selected' as const, id: 'fixture-model[1m]' }, effort: 'high' };
    const before = structuredClone(w.config);
    const p = await previewAgentProvider('/fixture', 'a', 'codex-cli', actor, undefined, chosen);
    expect(p.blocked).toBe('model_not_offered');
    await expect(changeAgentProvider('/fixture', 'a', 'codex-cli', p.expectedState, actor, chosen)).rejects.toMatchObject({ code: 'model_not_offered' });
    expect(w.config).toEqual(before); expect(updateDurableConfig).not.toHaveBeenCalled();
  });
  it.each(['preview', 'apply', 'start'])('refuses managed Windows %s with stale/forged support before any history flush or write', async (operation) => {
    w.config.managed = { version: 1, blocks: [], skills: [], mcps: [] };
    const before = structuredClone(w.config); const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    vi.mocked(flushAgentConfig).mockClear();
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      const request = operation === 'preview' ? previewAgentProvider('/fixture', 'a', 'codex-cli', actor, undefined, { contractVersion: 2 })
        : operation === 'apply' ? changeAgentProvider('/fixture', 'a', 'codex-cli', 'previous-posix-token', actor, { contractVersion: 2 })
          : verifyProviderStartPreview('/fixture', 'a', 'codex-cli', 'previous-posix-token', { provider: 'codex-cli', providerOverride: 'codex-cli', model: { value: null, source: 'provider_default' }, effort: { value: null, source: 'provider_default' } }, actor);
      await expect(request).rejects.toMatchObject({ code: 'managed_platform_unsupported', statusCode: 409, outcome: 'rejected' });
      expect(flushAgentConfig).not.toHaveBeenCalled(); expect(updateDurableConfig).not.toHaveBeenCalled(); expect(w.config).toEqual(before);
    } finally { Object.defineProperty(process, 'platform', platform); }
  });
  it('preserves unmanaged same-provider editing and exact v1 preview on Windows', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      const choice = { contractVersion: 2 as const, model: { kind: 'selected' as const, id: 'fixture-model' }, effort: 'high' };
      const p = await previewAgentProvider('/fixture', 'a', 'claude-code', actor, undefined, choice);
      const saved = await changeAgentProvider('/fixture', 'a', 'claude-code', p.expectedState, actor, choice);
      expect(saved.contract!.saved.model.value).toBe('fixture-model'); expect(w.config.effort).toBe('high');
      const mutation = vi.mocked(updateDurableConfig).mock.calls.at(-1)![4]!;
      const authority = vi.spyOn(actor, 'assertCommitAuthorized');
      try {
        expect(() => mutation.check({ ...w.config, managed: { version: 1, blocks: [], skills: [], mcps: [] } })).toThrow('managed_platform_unsupported');
        expect(authority).not.toHaveBeenCalled();
      } finally { authority.mockRestore(); }
      w.config.managed = { version: 1, blocks: [], skills: [], mcps: [] };
      expect((await preview()).contract).toBeUndefined();
    } finally { Object.defineProperty(process, 'platform', platform); }
  });
  it('rechecks authorization at the synchronous configuration mutation boundary', async () => {
    let revoked = false;
    const caller = { ...actor, assertCommitAuthorized: () => { if (revoked) throw new Error('revoked at effect'); } };
    const selection = { contractVersion: 2 as const, model: { kind: 'selected' as const, id: 'fixture-model' }, effort: 'high' };
    const p = await previewAgentProvider('/fixture', 'a', 'claude-code', caller, undefined, selection);
    w.beforeEffect = () => { revoked = true; };
    await expect(changeAgentProvider('/fixture', 'a', 'claude-code', p.expectedState, caller, selection)).rejects.toThrow('revoked at effect');
    expect(w.config).toMatchObject({ orchestrator: 'claude-code', lastSessionId: 'claude-native' });
    expect(w.config.model).toBeUndefined();
  });
  it('rejects stale configuration and a token belonging to another caller', async () => {
    const p = await preview(); w.config.model = 'changed';
    await expect(changeAgentProvider('/fixture', 'a', 'codex-cli', p.expectedState, actor)).rejects.toMatchObject({ code: 'stale_state' });
    delete w.config.model;
    await expect(changeAgentProvider('/fixture', 'a', 'codex-cli', p.expectedState, { ...actor, key: 'phone:other' })).rejects.toMatchObject({ code: 'stale_state' });
    expect(updateDurableConfig).not.toHaveBeenCalled();
  });
  it('refuses unavailable provider, instruction mismatch and a live agent', async () => {
    w.available = false; expect(await preview()).toMatchObject({ canSave: false, blocked: 'orchestrator_unavailable' });
    w.available = true; w.instructions = 'different'; expect(await preview()).toMatchObject({ blocked: 'instructions_not_equivalent' });
    w.instructions = 'same'; w.running = true; expect(await preview()).toMatchObject({ blocked: 'agent_running' });
    expect(updateDurableConfig).not.toHaveBeenCalled();
  });
  it('blocks a plain agent on the project\'s legacy permission rules, never a managed one (#3245)', async () => {
    w.defaults = { permissions: { allow: ['Bash(git:*)'] } };
    expect(await preview()).toMatchObject({ canSave: false, blocked: 'incompatible_permissions' });
    w.config.managed = { version: 1, blocks: [], skills: [], mcps: [] };
    expect(await preview()).toMatchObject({ canSave: true, blocked: null });
  });
  it('blocks saving after a failed capture even though the process has stopped', async () => {
    w.captureFailed = true;
    const p = await preview();
    expect(p).toMatchObject({ state: 'sleeping', canSave: false, blocked: 'session_capture_failed' });
    await expect(changeAgentProvider('/fixture', 'a', 'codex-cli', p.expectedState, actor)).rejects.toMatchObject({ code: 'session_capture_failed' });
    expect(updateDurableConfig).not.toHaveBeenCalled();
  });
  it('rechecks authorization after async capability checks', async () => {
    let revoked = false;
    w.beforeAvailability = () => { revoked = true; };
    await expect(previewAgentProvider('/fixture', 'a', 'codex-cli', { key: 'phone', assertAuthorized: () => { if (revoked) throw new Error('revoked'); } })).rejects.toThrow('revoked');
  });
  it('rechecks runtime after config preflight, immediately before mutation', async () => {
    const p = await preview();
    w.beforeCommit = () => { w.runtime = 'chat'; };
    await expect(changeAgentProvider('/fixture', 'a', 'codex-cli', p.expectedState, actor)).rejects.toMatchObject({ code: 'stale_state' });
    expect(w.config.orchestrator).toBe('claude-code');
  });
  it('rejects a preview after the target runtime changes', async () => {
    const p = await preview(); w.runtime = 'chat';
    await expect(changeAgentProvider('/fixture', 'a', 'codex-cli', p.expectedState, actor)).rejects.toMatchObject({ code: 'stale_state' });
    expect(updateDurableConfig).not.toHaveBeenCalled();
  });
  it('detects an intervening lifecycle even if the saved config did not change', async () => {
    const p = await preview(); await withAgentActivity('a', async () => {});
    await expect(changeAgentProvider('/fixture', 'a', 'codex-cli', p.expectedState, actor)).rejects.toMatchObject({ code: 'stale_state' });
  });
  it('blocks previewing a managed switch to Antigravity when rendered instructions exceed 24,000 bytes (#5893)', async () => {
    w.config.orchestrator = 'codex-cli';
    w.config.managed = { version: 1, blocks: ['text'], skills: [], mcps: [] };
    w.blockContent = 'a'.repeat(24_000);
    const fits = await previewAgentProvider('/fixture', 'a', 'antigravity-cli', actor);
    expect(fits).toMatchObject({ canSave: true, blocked: null, instructions: 'equivalent' });

    // 12,001 two-byte characters = 24,002 bytes > 24,000 bytes.
    w.blockContent = 'é'.repeat(12_001);
    const tooLarge = await previewAgentProvider('/fixture', 'a', 'antigravity-cli', actor);
    expect(tooLarge).toMatchObject({ canSave: false, blocked: 'antigravity_instructions_too_large' });
    await expect(changeAgentProvider('/fixture', 'a', 'antigravity-cli', tooLarge.expectedState, actor)).rejects.toMatchObject({ code: 'antigravity_instructions_too_large' });
    expect(updateDurableConfig).not.toHaveBeenCalled();

    // Editing the managed block over the limit between preview and apply invalidates expectedState.
    await expect(changeAgentProvider('/fixture', 'a', 'antigravity-cli', fits.expectedState, actor)).rejects.toMatchObject({ code: 'stale_state' });
    expect(updateDurableConfig).not.toHaveBeenCalled();

    // V2 managed preview also surfaces antigravity_instructions_too_large before saving.
    if (managedProviderPlatformCapability().supported) {
      const v2TooLarge = await previewAgentProvider('/fixture', 'a', 'antigravity-cli', actor, undefined, { contractVersion: 2 });
      expect(v2TooLarge).toMatchObject({ canSave: false, blocked: 'antigravity_instructions_too_large' });
    }

    // Back within the limit: switch saves cleanly.
    w.blockContent = 'a'.repeat(15_000);
    const ok = await previewAgentProvider('/fixture', 'a', 'antigravity-cli', actor);
    expect(ok).toMatchObject({ canSave: true, blocked: null });
    await expect(changeAgentProvider('/fixture', 'a', 'antigravity-cli', ok.expectedState, actor)).resolves.toMatchObject({ status: 'changed', savedProvider: 'antigravity-cli' });
  });
  it('does not apply the managed Antigravity byte-limit check to unmanaged/plain agents (#5893)', async () => {
    w.config.orchestrator = 'codex-cli';
    delete w.config.managed;
    w.blockContent = 'é'.repeat(12_001);
    const p = await previewAgentProvider('/fixture', 'a', 'antigravity-cli', actor);
    expect(p).toMatchObject({ canSave: true, blocked: null });
  });

  it.skipIf(!managedProviderPlatformCapability().supported)('moves a managed chat orchestrator across all 4 providers with v2 model/effort selection while preserving identity, setup, history, and uncommitted files (#5886)', async () => {
    const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'managed-chat-move-'));
    const project = path.join(cwd, '.project');
    await fsp.mkdir(path.join(project, '.clubhouse'), { recursive: true });
    try {
      const wipPath = path.join(cwd, 'wip.ts');
      await fsp.writeFile(wipPath, 'export const uncommitted = 1;\n');
      w.runtime = 'chat';
      w.config = {
        id: 'a',
        name: 'Orchestrator',
        color: 'indigo',
        orchestrator: 'claude-code',
        runtimeMode: 'chat',
        model: 'old-claude-model',
        effort: 'low',
        lastSessionId: 'claude-native',
        sessionHistory: [{ sessionId: 'claude-native', orchestrator: 'claude-code' }],
        worktreePath: cwd,
        orchestration: { orchestrate: true, connectToDispatcher: true, control: 'hands-off' },
        mcpIds: ['workiq'],
        managed: { version: 1, blocks: ['text'], skills: ['skill'], mcps: [] },
      };
      const originalIdentity = { id: w.config.id, name: w.config.name, color: w.config.color, managed: structuredClone(w.config.managed), orchestration: structuredClone(w.config.orchestration), mcpIds: [...w.config.mcpIds] };
      await fsp.writeFile(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([w.config]));

      const hops: Array<{ provider: string; selection: Parameters<typeof previewAgentProvider>[5]; expectedModel: string | null; expectedEffort: string | null }> = [
        { provider: 'codex-cli', selection: { contractVersion: 2, model: { kind: 'selected', id: 'fixture-model' }, effort: 'high' }, expectedModel: 'fixture-model', expectedEffort: 'high' },
        { provider: 'antigravity-cli', selection: { contractVersion: 2, model: { kind: 'selected', id: 'externally-selected-model' }, effort: 'low' }, expectedModel: 'externally-selected-model', expectedEffort: 'low' },
        { provider: 'copilot-cli', selection: { contractVersion: 2, model: { kind: 'provider_default' }, effort: null }, expectedModel: null, expectedEffort: null },
        { provider: 'claude-code', selection: { contractVersion: 2, model: { kind: 'selected', id: 'fixture-model' }, effort: 'high' }, expectedModel: 'fixture-model', expectedEffort: 'high' },
      ];

      for (const hop of hops) {
        const prev = await previewAgentProvider(project, 'a', hop.provider, actor, undefined, hop.selection);
        expect(prev).toMatchObject({
          canSave: true,
          blocked: null,
          instructions: 'equivalent',
          instructionScope: 'managed_composition',
          managedPreparation: 'deliver_on_wake',
          targetRuntime: 'chat',
          delivery: { nativeInstructions: 'delivered_on_wake', skills: 'delivered_on_wake', nextWake: 'managed_delivery_at_wake', loaded: false },
        });
        const moved = await changeAgentProvider(project, 'a', hop.provider, prev.expectedState, actor, hop.selection);
        await fsp.writeFile(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([w.config]));
        expect(moved).toMatchObject({
          status: 'changed',
          savedProvider: hop.provider,
          nextStart: 'new_session',
          contract: {
            saved: {
              provider: hop.provider,
              model: { value: hop.expectedModel, source: hop.expectedModel ? 'agent' : 'provider_default' },
              effort: { value: hop.expectedEffort, source: hop.expectedEffort ? 'agent' : 'provider_default' },
            },
            result: { status: 'changed', persisted: true, started: false },
          },
        });
        expect(w.config.lastSessionId).toBeUndefined();
        expect(w.config.providerTransition).toBeUndefined();
        expect(w.config.sessionHistory).toEqual([{ sessionId: 'claude-native', orchestrator: 'claude-code' }]);
        expect(w.config).toMatchObject(originalIdentity);
      }

      // Verify v2 start admission works for managed_at_wake and tolerates deliverForSpawn writing instructions before create.
      const wakePreview = await previewAgentProvider(project, 'a', 'claude-code', actor, undefined, { contractVersion: 2 });
      const admission = await verifyProviderStartPreview(project, 'a', 'claude-code', wakePreview.expectedState, wakePreview.contract!.saved, actor);
      await fsp.writeFile(path.join(cwd, 'CLAUDE.md'), 'delivered at wake');
      expect(() => admission.assertBeforeCreate()).not.toThrow();

      // Uncommitted worktree file was never touched or discarded across all 4 moves.
      expect(await fsp.readFile(wipPath, 'utf8')).toBe('export const uncommitted = 1;\n');
    } finally {
      await fsp.rm(cwd, { recursive: true, force: true });
    }
  });

  it.skipIf(!managedProviderPlatformCapability().supported)('keeps Antigravity byte limit, launchWrapper, commandPrefix, missing parts, agentFile/agentSource, workspace isolation, and stale expectedState fail-closed on managed_at_wake moves (#5886)', async () => {
    const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'managed-chat-guards-'));
    const project = path.join(cwd, '.project');
    await fsp.mkdir(path.join(project, '.clubhouse'), { recursive: true });
    try {
      w.runtime = 'chat';
      w.config.worktreePath = cwd;
      w.config.runtimeMode = 'chat';
      w.config.managed = { version: 1, blocks: ['text'], skills: ['skill'], mcps: [] };
      await fsp.writeFile(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([w.config]));
      const selection = { contractVersion: 2 as const, model: { kind: 'selected' as const, id: 'fixture-model' }, effort: 'high' };

      // 1. Antigravity 24,000-byte limit
      w.blockContent = 'é'.repeat(12_001);
      const tooLarge = await previewAgentProvider(project, 'a', 'antigravity-cli', actor, undefined, selection);
      expect(tooLarge).toMatchObject({ canSave: false, blocked: 'antigravity_instructions_too_large' });
      await expect(changeAgentProvider(project, 'a', 'antigravity-cli', tooLarge.expectedState, actor, selection)).rejects.toMatchObject({ code: 'antigravity_instructions_too_large' });
      w.blockContent = 'same';

      // 2. Missing managed part
      w.missingPart = true;
      w.config.managed = { version: 1, blocks: ['missing-part'], skills: ['skill'], mcps: [] };
      expect(await previewAgentProvider(project, 'a', 'copilot-cli', actor, undefined, selection)).toMatchObject({ canSave: false, blocked: 'managed_parts_missing' });
      w.missingPart = false;
      w.config.managed = { version: 1, blocks: ['text'], skills: ['skill'], mcps: [] };

      // 3. launchWrapper / commandPrefix
      w.wrapper = { binary: 'wrap' };
      expect(await previewAgentProvider(project, 'a', 'copilot-cli', actor, undefined, selection)).toMatchObject({ canSave: false, blocked: 'managed_delivery_unsupported' });
      w.wrapper = undefined;
      w.defaults = { commandPrefix: 'source .env' };
      expect(await previewAgentProvider(project, 'a', 'copilot-cli', actor, undefined, selection)).toMatchObject({ canSave: false, blocked: 'managed_delivery_unsupported' });
      w.defaults = {};

      // 4. agentFile / agentSource
      w.config.agentFile = 'custom.md';
      expect(await previewAgentProvider(project, 'a', 'copilot-cli', actor, undefined, selection)).toMatchObject({ canSave: false, blocked: 'managed_delivery_unsupported' });
      delete w.config.agentFile;
      w.config.agentSource = '~/agent';
      expect(await previewAgentProvider(project, 'a', 'copilot-cli', actor, undefined, selection)).toMatchObject({ canSave: false, blocked: 'managed_delivery_unsupported' });
      delete w.config.agentSource;

      // 5. Shared workspace
      w.peers = [{ ...w.config, id: 'peer-agent' }];
      expect(await previewAgentProvider(project, 'a', 'copilot-cli', actor, undefined, selection)).toMatchObject({ canSave: false, blocked: 'managed_workspace_shared' });
      w.peers = [];

      // 6. Stale expectedState
      const ok = await previewAgentProvider(project, 'a', 'copilot-cli', actor, undefined, selection);
      expect(ok).toMatchObject({ canSave: true, blocked: null });
      w.blockContent = 'edited after preview';
      await expect(changeAgentProvider(project, 'a', 'copilot-cli', ok.expectedState, actor, selection)).rejects.toMatchObject({ code: 'stale_state' });
      expect(updateDurableConfig).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(cwd, { recursive: true, force: true });
    }
  });

  it.skipIf(!managedProviderPlatformCapability().supported)('moves a managed terminal agent without skills from copilot-cli to codex-cli with nextWake ready (#5886)', async () => {
    const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'copilot-to-codex-'));
    const project = path.join(cwd, '.project');
    await fsp.mkdir(path.join(project, '.clubhouse'), { recursive: true });
    try {
      await fsp.mkdir(path.join(cwd, '.github'), { recursive: true });
      await fsp.writeFile(path.join(cwd, '.github', 'copilot-instructions.md'), 'same');
      w.runtime = 'terminal';
      w.config.orchestrator = 'copilot-cli';
      w.config.runtimeMode = 'terminal';
      w.config.worktreePath = cwd;
      w.config.managed = { version: 1, blocks: ['text'], skills: [], mcps: [] };
      await fsp.writeFile(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([w.config]));

      const prev = await previewAgentProvider(project, 'a', 'codex-cli', actor, undefined, { contractVersion: 2 });
      expect(prev).toMatchObject({ canSave: true, blocked: null, managedPreparation: 'create' });
      const changed = await changeAgentProvider(project, 'a', 'codex-cli', prev.expectedState, actor, { contractVersion: 2 });
      await fsp.writeFile(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([w.config]));
      expect(changed).toMatchObject({ status: 'changed', savedProvider: 'codex-cli', nextWake: { state: 'ready', expectedState: expect.any(String) } });
      expect(w.config.providerTransition).toMatchObject({ version: 2, provider: 'codex-cli', delivery: 'read_only_managed' });

      const wakePreview = await previewAgentProvider(project, 'a', 'codex-cli', actor, undefined, { contractVersion: 2 });
      const admission = await verifyProviderStartPreview(project, 'a', 'codex-cli', wakePreview.expectedState, wakePreview.contract!.saved, actor);
      expect(() => admission.assertBeforeCreate()).not.toThrow();
    } finally {
      await fsp.rm(cwd, { recursive: true, force: true });
    }
  });

  it.skipIf(!managedProviderPlatformCapability().supported)('refuses v2 start for an obsolete read_only_managed marker on a managed_at_wake agent until reviewed Apply clears it (#5886)', async () => {
    const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'obsolete-marker-clear-'));
    const project = path.join(cwd, '.project');
    await fsp.mkdir(path.join(project, '.clubhouse'), { recursive: true });
    try {
      await fsp.writeFile(path.join(cwd, 'CLAUDE.md'), 'same');
      w.runtime = 'terminal';
      w.config.orchestrator = 'claude-code';
      w.config.runtimeMode = 'terminal';
      w.config.worktreePath = cwd;
      w.config.managed = { version: 1, blocks: ['text'], skills: [], mcps: [] };
      await fsp.writeFile(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([w.config]));

      const initial = await previewAgentProvider(project, 'a', 'codex-cli', actor, undefined, { contractVersion: 2 });
      await changeAgentProvider(project, 'a', 'codex-cli', initial.expectedState, actor, { contractVersion: 2 });
      expect(w.config.providerTransition).toMatchObject({ version: 2, provider: 'codex-cli', delivery: 'read_only_managed' });

      // Agent switches to chat while retaining the obsolete read_only_managed marker.
      w.runtime = 'chat';
      w.config.runtimeMode = 'chat';
      await fsp.writeFile(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([w.config]));

      const proposal = await previewAgentProvider(project, 'a', 'codex-cli', actor, undefined, { contractVersion: 2 });
      expect(proposal).toMatchObject({ canSave: true, blocked: null, managedPreparation: 'deliver_on_wake' });
      await expect(verifyProviderStartPreview(project, 'a', 'codex-cli', proposal.expectedState, proposal.contract!.saved, actor)).rejects.toMatchObject({ code: 'managed_transition_stale' });

      // Explicit reviewed Apply clears the obsolete marker and makes nextWake ready.
      const cleared = await changeAgentProvider(project, 'a', 'codex-cli', proposal.expectedState, actor, { contractVersion: 2 });
      await fsp.writeFile(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([w.config]));
      expect(cleared).toMatchObject({ status: 'changed', savedProvider: 'codex-cli', nextWake: { state: 'ready', expectedState: expect.any(String) } });
      expect(w.config.providerTransition).toBeUndefined();

      const freshWake = await previewAgentProvider(project, 'a', 'codex-cli', actor, undefined, { contractVersion: 2 });
      const admission = await verifyProviderStartPreview(project, 'a', 'codex-cli', freshWake.expectedState, freshWake.contract!.saved, actor);
      expect(() => admission.assertBeforeCreate()).not.toThrow();
    } finally {
      await fsp.rm(cwd, { recursive: true, force: true });
    }
  });
});
describe('transition reservation', () => {
  it('refuses a competing start/write until the reservation finishes', async () => {
    let release!: () => void; let entered!: () => void;
    const ready = new Promise<void>((r) => { entered = r; });
    const active = withAgentTransition('b', async () => { entered(); await new Promise<void>((r) => { release = r; }); });
    await ready;
    await expect(withAgentActivity('b', async () => {})).rejects.toMatchObject({ code: 'agent_transition_busy' });
    release(); await active;
    await expect(withAgentActivity('b', async () => 'ok')).resolves.toBe('ok');
  });
  it('refuses a transition while an earlier write/start is in flight', async () => {
    let release!: () => void;
    const active = withAgentActivity('c', () => new Promise<void>((r) => { release = r; }));
    await expect(withAgentTransition('c', async () => {})).rejects.toMatchObject({ code: 'agent_transition_busy' });
    release(); await active;
  });
  it('refuses the Dispatcher while its models are chosen by hand, pointing to Settings, and writes nothing (QA L1)', async () => {
    dispatcherModels.byHand = true;
    for (const call of [
      () => previewAgentProvider('/dispatcher', 'a', 'codex-cli', actor),
      () => changeAgentProvider('/dispatcher', 'a', 'codex-cli', 'any', actor),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: 'dispatcher_models_by_hand', detail: expect.stringContaining('Settings > Dispatcher') });
    }
    expect(updateDurableConfig).not.toHaveBeenCalled();
    // Any other agent, or the Dispatcher with the switch off, previews as before.
    expect(await preview()).toMatchObject({ canSave: true });
    dispatcherModels.byHand = false;
    expect(await previewAgentProvider('/dispatcher', 'a', 'codex-cli', actor)).toMatchObject({ canSave: true });
  });
});

describe('handoff-gated provider moves (#5886)', () => {
  const sampleHandoff = (overrides: Partial<import('./provider-move-handoff').ProviderMoveHandoff> = {}): import('./provider-move-handoff').ProviderMoveHandoff => ({
    version: 1,
    handoffId: 'handoff-1',
    agentId: 'a',
    projectPath: '/fixture',
    writtenAt: '2026-12-16T12:00:00.000Z',
    fromProvider: 'claude-code',
    summary: 'In flight: finishing provider move handoff tests.',
    worktree: { branch: 'feat/move', head: 'abc1234', dirtyFiles: 2 },
    helpers: [
      {
        helperId: 'h1',
        name: 'impl-helper',
        project: 'Fixture',
        status: 'sleeping',
        branch: 'helper/b1',
        provider: 'codex-cli',
        model: 'gpt-5.4',
        dirty: 1,
        ahead: 1,
        behind: 0,
      },
    ],
    digest: '1'.repeat(64),
    ...overrides,
  });

  it('omits moveHandoff when absent and unrequested, reports present:false when required, and reports metadata when written', async () => {
    w.runtime = 'chat';
    const bare = await previewAgentProvider('/fixture', 'a', 'codex-cli', actor);
    expect(bare.canSave).toBe(true);
    expect('moveHandoff' in bare).toBe(false);

    const required = await previewAgentProvider('/fixture', 'a', 'codex-cli', actor, undefined, {}, undefined, { requireHandoff: true });
    expect(required).toMatchObject({ blocked: 'move_handoff_missing', canSave: false, moveHandoff: { present: false } });

    w.handoff = sampleHandoff({ handoffId: 'handoff-present' });
    const present = await previewAgentProvider('/fixture', 'a', 'codex-cli', actor);
    expect(present).toMatchObject({ canSave: true, moveHandoff: { present: true, handoffId: 'handoff-present', helperCount: 1 } });
  });

  it('blocks preview and change with move_handoff_missing when requireHandoff is true and no handoff was written', async () => {
    const p = await previewAgentProvider('/fixture', 'a', 'codex-cli', actor, undefined, {}, undefined, { requireHandoff: true });
    expect(p).toMatchObject({
      blocked: 'move_handoff_missing',
      canSave: false,
      moveHandoff: { present: false },
    });

    await expect(
      changeAgentProvider('/fixture', 'a', 'codex-cli', p.expectedState, actor, {}, { requireHandoff: true }),
    ).rejects.toMatchObject({ code: 'move_handoff_missing' });
    expect(updateDurableConfig).not.toHaveBeenCalled();
    expect(w.config.orchestrator).toBe('claude-code');
  });

  it('blocks with move_handoff_missing when a specific handoffId does not match what is on disk', async () => {
    w.handoff = sampleHandoff({ handoffId: 'handoff-actual' });
    const p = await previewAgentProvider('/fixture', 'a', 'codex-cli', actor, undefined, {}, undefined, { handoffId: 'handoff-expected' });
    expect(p).toMatchObject({
      blocked: 'move_handoff_missing',
      canSave: false,
      moveHandoff: { present: true, handoffId: 'handoff-actual', helperCount: 1 },
    });
    await expect(
      changeAgentProvider('/fixture', 'a', 'codex-cli', p.expectedState, actor, {}, { handoffId: 'handoff-expected' }),
    ).rejects.toMatchObject({ code: 'move_handoff_missing' });
    expect(updateDurableConfig).not.toHaveBeenCalled();
  });

  it('binds handoffId and digest into expectedState and fails with stale_state when handoff disappears or changes between preview and apply', async () => {
    w.runtime = 'chat';
    w.handoff = sampleHandoff({ handoffId: 'handoff-1', digest: 'a'.repeat(64) });
    const p = await previewAgentProvider('/fixture', 'a', 'codex-cli', actor, undefined, {}, undefined, { requireHandoff: true });
    expect(p).toMatchObject({
      blocked: null,
      canSave: true,
      moveHandoff: {
        present: true,
        handoffId: 'handoff-1',
        writtenAt: '2026-12-16T12:00:00.000Z',
        helperCount: 1,
        summaryBytes: Buffer.byteLength(w.handoff.summary, 'utf8'),
      },
    });

    // Deleted between preview and apply -> fails closed with stale_state.
    w.handoff = null;
    await expect(
      changeAgentProvider('/fixture', 'a', 'codex-cli', p.expectedState, actor, {}, { requireHandoff: true }),
    ).rejects.toMatchObject({ code: 'stale_state' });
    expect(updateDurableConfig).not.toHaveBeenCalled();

    // Modified / different digest between preview and apply -> fails closed with stale_state.
    w.handoff = sampleHandoff({ handoffId: 'handoff-1', digest: 'b'.repeat(64) });
    await expect(
      changeAgentProvider('/fixture', 'a', 'codex-cli', p.expectedState, actor, {}, { requireHandoff: true }),
    ).rejects.toMatchObject({ code: 'stale_state' });
    expect(updateDurableConfig).not.toHaveBeenCalled();

    // Omitting requireHandoff on apply when preview required it -> fails closed with stale_state.
    w.handoff = sampleHandoff({ handoffId: 'handoff-1', digest: 'a'.repeat(64) });
    await expect(
      changeAgentProvider('/fixture', 'a', 'codex-cli', p.expectedState, actor, {}, {}),
    ).rejects.toMatchObject({ code: 'stale_state' });
    expect(updateDurableConfig).not.toHaveBeenCalled();
  });

  it('persists handoffId and bootstrapPending on providerMove while preserving identity, history, and orchestration', async () => {
    w.runtime = 'chat';
    w.handoff = sampleHandoff({ handoffId: 'handoff-ready', digest: 'c'.repeat(64) });
    const p = await previewAgentProvider('/fixture', 'a', 'codex-cli', actor, undefined, {}, undefined, { requireHandoff: true });
    expect(p.canSave).toBe(true);

    const changed = await changeAgentProvider('/fixture', 'a', 'codex-cli', p.expectedState, actor, {}, {
      requireHandoff: true,
      reason: 'manual_handoff',
      bootstrap: false,
    });
    expect(changed).toMatchObject({
      status: 'changed',
      savedProvider: 'codex-cli',
      providerMove: {
        previousProvider: 'claude-code',
        targetProvider: 'codex-cli',
        reason: 'manual_handoff',
        handoffId: 'handoff-ready',
        bootstrapPending: true,
      },
    });
    expect(w.config.providerMove).toMatchObject({
      handoffId: 'handoff-ready',
      bootstrapPending: true,
    });
    expect(w.config.lastSessionId).toBeUndefined();
    expect(w.config.sessionHistory).toEqual([{ sessionId: 'claude-native', orchestrator: 'claude-code' }]);
    expect(w.config.orchestration).toEqual({ control: 'hands-off' });
    expect(w.config.mcpIds).toEqual(['workiq']);
  });
});

describe('Terminal moves without verified saved context (#6815)', () => {
  const handoff: import('./provider-move-handoff').ProviderMoveHandoff = {
    version: 1, handoffId: 'handoff-1', agentId: 'a', projectPath: '/fixture', writtenAt: '2026-12-16T12:00:00.000Z',
    fromProvider: 'claude-code', summary: 'In flight.', helpers: [], digest: '1'.repeat(64),
  };
  const queued = { messageId: 'q1', source: 'user' as const, queuedAt: 1, text: 'still waiting' };
  const pending = { previousProvider: 'codex-cli' as const, targetProvider: 'claude-code' as const, reason: 'dispatcher_move', movedAt: '2026-12-01T00:00:00.000Z', bootstrapPending: true };
  const dispatcher = { ...actor, key: 'dispatcher:d:a:[]', defaultMoveContext: true };
  const optOut = { withoutContext: true };
  const look = (who: Parameters<typeof previewAgentProvider>[3] = actor, options?: Parameters<typeof previewAgentProvider>[7], provider = 'codex-cli') =>
    previewAgentProvider('/fixture', 'a', provider, who, undefined, {}, undefined, options);
  const move = (token: string, who: Parameters<typeof previewAgentProvider>[3] = actor, options?: Parameters<typeof changeAgentProvider>[6], provider = 'codex-cli') =>
    changeAgentProvider('/fixture', 'a', provider, token, who, {}, options);
  const unverified = { canSave: false, blocked: 'terminal_context_unverified', message: TERMINAL_CONTEXT_MESSAGE, canMoveWithoutContext: true };
  const held = { canSave: false, blocked: 'terminal_context_held', message: TERMINAL_HELD_MESSAGE, canMoveWithoutContext: false };
  const unconfirmed = { canSave: false, blocked: 'terminal_context_pending', message: TERMINAL_PENDING_MESSAGE, canMoveWithoutContext: false };
  const onPhone = { canSave: false, blocked: 'terminal_context_phone', message: TERMINAL_PHONE_MESSAGE, canMoveWithoutContext: false };
  const delivered = { ...pending, reason: 'quota', resetsAt: '2026-12-02T00:00:00.000Z', handoffId: 'old-handoff', transcriptSessionId: 'old-session', bootstrapPending: false };

  it.each([
    { name: 'a phone with a handoff on disk', saved: handoff, who: actor, options: undefined, refused: onPhone },
    { name: 'a phone with a required handoff', saved: handoff, who: actor, options: { requireHandoff: true }, refused: onPhone },
    { name: 'a phone with a named handoff', saved: handoff, who: actor, options: { handoffId: 'handoff-1' }, refused: onPhone },
    { name: 'the Dispatcher default', saved: null, who: dispatcher, options: undefined, refused: unverified },
    { name: 'the Dispatcher with a handoff', saved: handoff, who: dispatcher, options: undefined, refused: unverified },
  ])('refuses preview and change for $name, keeping everything saved', async ({ saved, who, options, refused }) => {
    w.handoff = saved && structuredClone(saved);
    const before = structuredClone(w.config);
    const p = await look(who, options);
    expect(p).toMatchObject(refused);
    for (const extra of [undefined, { reason: 'quota' }, { bootstrap: false }, { bootstrap: true }]) {
      await expect(move(p.expectedState, who, { ...options, ...extra })).rejects.toMatchObject({ code: refused.blocked, detail: refused.message });
    }
    expect(updateDurableConfig).not.toHaveBeenCalled();
    expect(w.config).toEqual(before);
    expect(w.handoff).toEqual(saved);
  });

  it('refuses a caller without the default whose change would still queue a bootstrap', async () => {
    const p = await look();
    expect(p).toMatchObject({ canSave: true, blocked: null });
    expect(p).not.toHaveProperty('message');
    for (const options of [{ reason: 'quota' }, { bootstrap: true }]) {
      await expect(move(p.expectedState, actor, options)).rejects.toMatchObject({ code: 'terminal_context_unverified' });
    }
    expect(updateDurableConfig).not.toHaveBeenCalled();
  });

  it('keeps a direct bootstrap:false save with nothing saved or waiting as it was', async () => {
    const p = await look();
    const result = await move(p.expectedState, actor, { bootstrap: false, transcriptSessionId: 'sess-1' });
    expect(result).toMatchObject({ status: 'changed', savedProvider: 'codex-cli' });
    expect(w.config.providerMove).toMatchObject({ targetProvider: 'codex-cli', transcriptSessionId: 'sess-1' });
    expect(w.config.providerMove).not.toHaveProperty('bootstrapPending');
  });

  it.each([
    { name: 'phone', who: actor, saved: null },
    { name: 'phone with a handoff', who: actor, saved: handoff },
    { name: 'Dispatcher', who: dispatcher, saved: null },
    { name: 'Dispatcher with a handoff', who: dispatcher, saved: handoff },
  ])('saves an explicit $name opt-out without queuing or referencing context', async ({ who, saved }) => {
    w.handoff = saved && structuredClone(saved);
    const p = await look(who, optOut);
    expect(p).toMatchObject({ canSave: true, blocked: null, targetRuntime: 'terminal', contextTransferred: false });
    expect(p).not.toHaveProperty('message');
    const result = await move(p.expectedState, who, { withoutContext: true, reason: 'quota', bootstrap: false, transcriptSessionId: 'sess-1' });
    expect(result).toMatchObject({ status: 'changed', savedProvider: 'codex-cli' });
    expect(w.config.providerMove).toEqual({ previousProvider: 'claude-code', targetProvider: 'codex-cli', reason: 'quota', movedAt: expect.any(String) });
    expect(w.handoff).toEqual(saved);
    expect(w.config.sessionHistory).toEqual([{ sessionId: 'claude-native', orchestrator: 'claude-code' }]);
  });

  it('records no move for a bare opt-out without the default, and answers with no earlier one', async () => {
    w.handoff = structuredClone(handoff);
    w.config.providerMove = structuredClone(delivered);
    const p = await look(actor, optOut);
    const result = await move(p.expectedState, actor, optOut);
    expect(result).toMatchObject({ status: 'changed' });
    expect(result.providerMove).toBeUndefined();
    expect(updateDurableConfig).toHaveBeenCalledWith('/fixture', 'a', { orchestrator: 'codex-cli' }, expect.any(Function));
    expect(w.config.providerMove).toBeUndefined();
    expect(w.handoff).toEqual(handoff);
  });

  it('answers a plain phone move with no earlier move and no new one', async () => {
    w.config.providerMove = structuredClone(delivered);
    const p = await look();
    expect(p).toMatchObject({ canSave: true, blocked: null, providerMove: delivered });
    const result = await move(p.expectedState);
    expect(result).toMatchObject({ status: 'changed' });
    expect(result.providerMove).toBeUndefined();
    expect(updateDurableConfig).toHaveBeenCalledWith('/fixture', 'a', { orchestrator: 'codex-cli' }, expect.any(Function));
    expect(w.config.providerMove).toBeUndefined();
  });

  it('records a default caller’s bare opt-out in place of an earlier delivered move', async () => {
    w.handoff = structuredClone(handoff);
    Object.assign(w.config, { model: 'fixture-model', effort: 'high', providerMove: structuredClone(delivered) });
    const p = await look(dispatcher, optOut);
    const result = await move(p.expectedState, dispatcher, optOut);
    const recorded = { previousProvider: 'claude-code', targetProvider: 'codex-cli', reason: 'dispatcher_move', movedAt: expect.any(String), previousModel: 'fixture-model', previousEffort: 'high' };
    expect(result.providerMove).toStrictEqual(recorded);
    expect(w.config.providerMove).toStrictEqual(recorded);
    expect(w.config.providerMove!.movedAt).not.toBe(delivered.movedAt);
    expect(w.handoff).toEqual(handoff);
  });

  it('gives each Terminal decision its own token', async () => {
    const tokens: string[] = [];
    const see = async (blocked: string | null, who: Parameters<typeof previewAgentProvider>[3] = dispatcher, options?: typeof optOut) => {
      const p = await look(who, options);
      expect(p.blocked).toBe(blocked);
      tokens.push(p.expectedState);
    };
    await see('terminal_context_unverified');
    await see(null, dispatcher, optOut);
    w.queue = [structuredClone(queued)];
    await see('terminal_context_held', dispatcher, optOut);
    w.config.providerMove = structuredClone(pending);
    await see('terminal_context_pending', dispatcher, optOut);
    w.queue = []; delete w.config.providerMove; w.handoff = structuredClone(handoff);
    await see('terminal_context_phone', actor);
    await see(null, actor, optOut);
    expect(new Set(tokens).size).toBe(tokens.length);
  });

  it.each([actor, dispatcher])('binds the opt-out into the preview of $key', async (who) => {
    const plain = await look(who);
    const without = await look(who, optOut);
    expect(without.expectedState).not.toBe(plain.expectedState);
    await expect(move(plain.expectedState, who, optOut)).rejects.toMatchObject({ code: 'stale_state' });
    await expect(move(without.expectedState, who)).rejects.toMatchObject({ code: 'stale_state' });
    await expect(move(without.expectedState, who, { bootstrap: false })).rejects.toMatchObject({ code: 'stale_state' });
    expect(updateDurableConfig).not.toHaveBeenCalled();
  });

  it('refuses a handoff that changed after an opt-out preview', async () => {
    w.handoff = structuredClone(handoff);
    const p = await look(actor, optOut);
    w.handoff = { ...structuredClone(handoff), digest: '2'.repeat(64) };
    await expect(move(p.expectedState, actor, optOut)).rejects.toMatchObject({ code: 'stale_state' });
    expect(updateDurableConfig).not.toHaveBeenCalled();
  });

  it.each([
    { requireHandoff: true }, { handoffId: 'handoff-1' }, { bootstrap: true },
  ])('rejects opting out together with %o before any side effect', async (conflict) => {
    w.handoff = structuredClone(handoff);
    vi.mocked(flushAgentConfig).mockClear();
    const options = { ...conflict, withoutContext: true };
    if (!('bootstrap' in conflict)) await expect(look(actor, options)).rejects.toMatchObject({ code: 'invalid_args' });
    await expect(move('any', actor, options)).rejects.toMatchObject({ code: 'invalid_args' });
    expect(flushAgentConfig).not.toHaveBeenCalled();
    expect(updateDurableConfig).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'the same provider', provider: 'claude-code', runtime: 'terminal' },
    { name: 'a Chat target', provider: 'codex-cli', runtime: 'chat' },
  ])('rejects the Terminal opt-out for $name', async ({ provider, runtime }) => {
    w.runtime = runtime;
    await expect(look(actor, optOut, provider)).rejects.toMatchObject({ code: 'terminal_context_option_unavailable' });
    await expect(move('any', actor, optOut, provider)).rejects.toMatchObject({ code: 'terminal_context_option_unavailable' });
    expect(updateDurableConfig).not.toHaveBeenCalled();
  });

  describe.each([
    { name: 'a pending bootstrap flag', refused: unconfirmed, hold: () => { w.config.providerMove = structuredClone(pending); } },
    { name: 'a pending bootstrap flag and a saved queue', refused: unconfirmed, hold: () => { w.config.providerMove = structuredClone(pending); w.queue = [structuredClone(queued)]; } },
    { name: 'a saved queue', refused: held, hold: () => { w.queue = [structuredClone(queued)]; } },
    { name: 'an unreadable queue', refused: held, hold: () => { w.queueUnreadable = true; } },
  ])('with $name', ({ hold, refused }) => {
    it.each([
      { name: 'phone', who: actor, options: undefined },
      { name: 'phone opt-out', who: actor, options: optOut },
      { name: 'Dispatcher', who: dispatcher, options: undefined },
      { name: 'Dispatcher opt-out', who: dispatcher, options: optOut },
    ])('holds a $name Terminal move', async ({ who, options }) => {
      hold(); w.handoff = structuredClone(handoff);
      const before = structuredClone(w.config); const queue = structuredClone(w.queue);
      const p = await look(who, options);
      expect(p).toMatchObject(refused);
      await expect(move(p.expectedState, who, options)).rejects.toMatchObject({ code: refused.blocked, detail: refused.message });
      await expect(move(p.expectedState, who, { ...options, bootstrap: false })).rejects.toMatchObject({ code: refused.blocked });
      expect(updateDurableConfig).not.toHaveBeenCalled();
      expect(w.config).toEqual(before); expect(w.queue).toEqual(queue); expect(w.handoff).toEqual(handoff);
    });

    it('leaves Chat and same-provider moves alone and does not read the queue for them', async () => {
      hold();
      await expect(look(dispatcher, undefined, 'claude-code')).resolves.toMatchObject({ canSave: true, blocked: null });
      w.runtime = 'chat';
      await expect(look(dispatcher)).resolves.toMatchObject({ canSave: true, blocked: null });
      expect(readPreservedQueue).not.toHaveBeenCalled();
    });
  });

  it('keeps carrying a handoff on a Dispatcher Chat move', async () => {
    w.runtime = 'chat'; w.handoff = structuredClone(handoff);
    const p = await look(dispatcher);
    await move(p.expectedState, dispatcher, { bootstrap: true, transcriptSessionId: 'sess-1' });
    expect(w.config.providerMove).toMatchObject({ handoffId: 'handoff-1', transcriptSessionId: 'sess-1', bootstrapPending: true });
  });

  it('refuses a queue saved between preview and change', async () => {
    const p = await look(actor, optOut);
    w.queue = [structuredClone(queued)];
    await expect(move(p.expectedState, actor, optOut)).rejects.toMatchObject({ code: 'stale_state' });
    expect(updateDurableConfig).not.toHaveBeenCalled();
  });

  // The change reads the queue for its own preview, its last preview, and once more before writing.
  it.each([2, 3])('refuses a queue saved by queue read %i of the change', async (read) => {
    const p = await look();
    let reads = 0;
    w.onQueueRead = () => { if (++reads === read) w.queue = [structuredClone(queued)]; };
    await expect(move(p.expectedState)).rejects.toMatchObject({ code: 'stale_state' });
    expect(reads).toBe(read);
    expect(w.config.orchestrator).toBe('claude-code');
  });

  it('refuses a handoff it cannot check, even on a phone or with a deliberate opt-out', async () => {
    w.onHandoffRead = () => { throw new Error('/private/details'); };
    const before = structuredClone(w.config);
    for (const who of [actor, dispatcher]) {
      const options = who === actor ? undefined : optOut;
      const preview = await look(who, options);
      expect(preview).toMatchObject({ canSave: false, blocked: 'terminal_context_unreadable',
        message: TERMINAL_UNREADABLE_MESSAGE, canMoveWithoutContext: false });
      await expect(move(preview.expectedState, who, options)).rejects.toMatchObject({
        code: 'terminal_context_unreadable', detail: TERMINAL_UNREADABLE_MESSAGE,
      });
      expect(JSON.stringify(preview)).not.toContain('/private/details');
    }
    expect(updateDurableConfig).not.toHaveBeenCalled();
    expect(w.config).toEqual(before);
  });

  it.each([2, 5])('refuses a Terminal move if handoff check %i becomes unreadable', async at => {
    const p = await look();
    let reads = 0;
    w.onHandoffRead = () => { if (++reads === at) throw new Error('read failed'); };
    await expect(move(p.expectedState)).rejects.toMatchObject({ code: 'stale_state' });
    expect(w.config.orchestrator).toBe('claude-code');
  });

  it('refuses a handoff written after the last preview of the change', async () => {
    const p = await look();
    let reads = 0;
    // Two reads in each of the change's previews; the fifth is the one before writing.
    w.onHandoffRead = () => { if (++reads === 5) w.handoff = structuredClone(handoff); };
    await expect(move(p.expectedState)).rejects.toMatchObject({ code: 'stale_state' });
    expect(reads).toBe(5);
    expect(w.config.orchestrator).toBe('claude-code');
    expect(w.handoff).toEqual(handoff);
  });

  it('keeps every other refusal and authority check when opting out', async () => {
    w.queue = [structuredClone(queued)];
    await expect(look(actor, { requireHandoff: true })).resolves.toMatchObject({ blocked: 'move_handoff_missing' });
    w.running = true;
    const busy = await look(actor, optOut);
    expect(busy).toMatchObject({ blocked: 'agent_running' });
    expect(busy).not.toHaveProperty('message');
    await expect(move(busy.expectedState, actor, optOut)).rejects.toMatchObject({ code: 'agent_running' });
    w.running = false; w.queue = []; w.defaults = { permissions: { allow: ['Bash(git:*)'] } };
    const rules = await look(actor, optOut);
    await expect(move(rules.expectedState, actor, optOut)).rejects.toMatchObject({ code: 'incompatible_permissions' });
    w.defaults = {};
    const p = await look(actor, optOut);
    await expect(move(p.expectedState, { ...actor, key: 'phone:other' }, optOut)).rejects.toMatchObject({ code: 'stale_state' });
    await expect(move(p.expectedState, { ...actor, assertAuthorized: () => { throw new Error('revoked'); } }, optOut)).rejects.toThrow('revoked');
    expect(updateDurableConfig).not.toHaveBeenCalled();
  });

  it.skipIf(!managedProviderPlatformCapability().supported)('refuses a managed v2 Terminal move before preparing files, then saves the reviewed opt-out', async () => {
    const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'terminal-context-'));
    const project = path.join(cwd, '.project');
    await fsp.mkdir(path.join(project, '.clubhouse'), { recursive: true });
    try {
      await fsp.writeFile(path.join(cwd, 'CLAUDE.md'), 'same');
      w.config.worktreePath = cwd; w.config.managed = { version: 1, blocks: ['text'], skills: [], mcps: [] };
      await fsp.writeFile(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([w.config]));
      w.handoff = structuredClone(handoff);
      const selection = { contractVersion: 2 as const };
      const before = structuredClone(w.config);
      const refused = await previewAgentProvider(project, 'a', 'codex-cli', dispatcher, undefined, selection);
      expect(refused).toMatchObject(unverified);
      await expect(changeAgentProvider(project, 'a', 'codex-cli', refused.expectedState, dispatcher, selection, { reason: 'quota' })).rejects.toMatchObject({ code: 'terminal_context_unverified' });
      w.queue = [structuredClone(queued)];
      const waiting = await previewAgentProvider(project, 'a', 'codex-cli', dispatcher, undefined, selection, undefined, optOut);
      expect(waiting).toMatchObject(held);
      await expect(changeAgentProvider(project, 'a', 'codex-cli', waiting.expectedState, dispatcher, selection, optOut)).rejects.toMatchObject({ code: 'terminal_context_held' });
      expect(existsSync(path.join(cwd, 'AGENTS.md'))).toBe(false);
      expect(updateDurableConfig).not.toHaveBeenCalled(); expect(w.config).toEqual(before);
      w.queue = [];
      const p = await previewAgentProvider(project, 'a', 'codex-cli', dispatcher, undefined, selection, undefined, optOut);
      expect(p).toMatchObject({ canSave: true, blocked: null });
      const saved = await changeAgentProvider(project, 'a', 'codex-cli', p.expectedState, dispatcher, selection, optOut);
      expect(saved).toMatchObject({ status: 'changed', savedProvider: 'codex-cli' });
      expect(w.config.providerTransition).toMatchObject({ provider: 'codex-cli' });
      expect(w.config.providerMove).toStrictEqual({ previousProvider: 'claude-code', targetProvider: 'codex-cli', reason: 'dispatcher_move', movedAt: expect.any(String) });
      expect(w.handoff).toEqual(handoff);
    } finally { await fsp.rm(cwd, { recursive: true, force: true }); }
  });
});

describe('runtime preference through resolveLaunchPlan (#5462)', () => {
  const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  /** The v1 token spelled out, with the preference passed in, so any change to its shape or key order shows. */
  const v1Token = (provider: string, mode: { mode: string; driver?: string }, blocked: string | null) => sha([
    actor.key, '/fixture', w.config, agentTransitionGeneration('a'), provider, 'claude-code', 'sleeping',
    w.defaults, mode, w.config.access ?? 'ask', sha(['same', 'same']), blocked,
  ]);

  it.each(RUNTIME_PREFERENCE_CASES)('keeps the preference, block and token: $name', async ({ provider, runtimeMode, chatEnabled, providerRuntime, mode, driver }) => {
    chat.enabled = chatEnabled; chat.providerRuntime = providerRuntime;
    if (runtimeMode) w.config.runtimeMode = runtimeMode;
    const expected = { mode, ...(driver && { driver }) };
    for (const registered of [true, false]) {
      chat.driver = registered; chat.driverLookups = [];
      const blocked = mode === 'chat' && !registered ? 'incompatible_runtime' : null;

      const v1 = await previewAgentProvider('/fixture', 'a', provider, actor);
      expect(v1).toMatchObject({ targetRuntime: mode, blocked, canSave: blocked === null });
      expect(v1.expectedState).toBe(v1Token(provider, expected, blocked));
      expect(chat.driverLookups).toEqual(mode === 'chat' ? [[provider, driver]] : []);

      const v2 = await previewAgentProvider('/fixture', 'a', provider, actor, undefined, { contractVersion: 2 });
      expect(JSON.stringify(v2.runtime)).toBe(JSON.stringify(expected));
      expect(v2.runtime).toStrictEqual(expected);
      if (blocked) expect(v2.blocked).toBe(blocked);
    }
    expect(updateDurableConfig).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'chat', enabled: true, setting: 'chat' as const, blocked: null },
    { name: 'the terminal setting', enabled: true, setting: 'terminal' as const, blocked: 'incompatible_permissions' },
    { name: 'Chat off', enabled: false, setting: 'chat' as const, blocked: 'incompatible_permissions' },
  ])('checks Plan on Codex against the levels of $name', async ({ enabled, setting, blocked }) => {
    chat.enabled = enabled; chat.providerRuntime = { 'codex-cli': { mode: setting } };
    w.config.access = 'plan';
    const p = await preview();
    expect(p.blocked).toBe(blocked);
    expect(p.expectedState).toBe(v1Token('codex-cli', { mode: enabled ? setting : 'terminal' }, blocked));
  });

  it.each([
    { name: 'commits while the driver is unchanged', next: 'claude_agent_sdk' as const, stale: false },
    { name: 'refuses when only the driver changed', next: undefined, stale: true },
  ])('$name at the final fence', async ({ next, stale }) => {
    chat.providerRuntime = { 'claude-code': { mode: 'chat', driver: 'claude_agent_sdk' } };
    const selection = { contractVersion: 2 as const, model: { kind: 'selected' as const, id: 'fixture-model' } };
    const p = await previewAgentProvider('/fixture', 'a', 'claude-code', actor, undefined, selection);
    expect(p).toMatchObject({ blocked: null, runtime: { mode: 'chat', driver: 'claude_agent_sdk' } });
    w.beforeEffect = () => { chat.providerRuntime = { 'claude-code': { mode: 'chat', driver: next } }; };
    const result = changeAgentProvider('/fixture', 'a', 'claude-code', p.expectedState, actor, selection);
    if (stale) {
      await expect(result).rejects.toMatchObject({ code: 'stale_state' });
      expect(w.config.model).toBeUndefined();
    } else {
      await expect(result).resolves.toMatchObject({ status: 'changed' });
      expect(w.config.model).toBe('fixture-model');
    }
  });
});
