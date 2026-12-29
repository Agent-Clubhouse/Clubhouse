import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fixture from '../../../specs/fixtures/quota-actions-and-failover.json';
import type { AccessLevel } from '../../shared/agent-access';
import type { Action, ActionRun, FailoverProviderStep, HelperAutoRuleStep, QuotaTrigger } from '../../shared/actions';
import type { ChatEvent, PreservedQueuedMessage, RuntimePendingSnapshot, RuntimeTranscriptPageOptions } from '../../shared/chat';
import type { HelperAutoRule } from '../../shared/helper-auto-rules';
import type { QuotaView, QuotaWindow } from '../../shared/helper-routing';
import type { DurableAgentConfig, DurableConfigUpdates, OrchestratorId } from '../../shared/types';
import type { SpawnAgentParams } from '../services/agent-spawn-request';
import type { KillAgentOptions } from '../services/agent-stop';

const h = vi.hoisted(() => ({
  agents: new Map<string, {
    config: DurableAgentConfig;
    running: boolean;
    pending: RuntimePendingSnapshot;
    runtime: object;
  }>(),
  files: new Map<string, string>(),
  events: [] as ChatEvent[],
  quota: new Map<string, Partial<QuotaView>>(),
  rules: [] as HelperAutoRule[],
  stop: vi.fn<(id: string, path: string, provider: OrchestratorId, trigger: string, options: KillAgentOptions) => Promise<void>>(),
  spawn: vi.fn<(params: SpawnAgentParams) => Promise<void>>(),
  update: vi.fn<(path: string, id: string, updates: DurableConfigUpdates, beforeCommit?: () => void) => Promise<void>>(),
  notice: vi.fn(),
  audit: vi.fn(),
  logFailure: vi.fn(),
  remoteCaller: undefined as { agentId: string; machineId: string } | undefined,
}));

vi.mock('../services/agent-config', () => ({
  getDurableConfig: async (_path: string, id: string) => structuredClone(h.agents.get(id)?.config ?? null),
  updateDurableConfig: h.update,
}));
vi.mock('../services/agent-registry', () => ({
  DEFAULT_ORCHESTRATOR: 'claude-code',
  agentRegistry: { get: (id: string) => h.agents.get(id)?.running ? { projectPath: '/project', orchestrator: h.agents.get(id)?.config.orchestrator } : undefined },
  readProjectOrchestrator: async () => undefined,
}));
vi.mock('../services/agent-system', () => ({
  isAgentRunning: (id: string) => !!h.agents.get(id)?.running,
  isAgentStarting: () => false,
  isAgentStopping: () => false,
  checkAvailability: async () => ({ available: true }),
  killAgent: h.stop, waitForAgentStopped: async (id: string) => !h.agents.get(id)?.running, spawnAgent: h.spawn,
}));
vi.mock('../services/app-event-sources', () => ({ knownAgent: (id: string) => h.agents.has(id) ? { projectPath: '/project' } : undefined }));
vi.mock('../services/agent-runtime', () => ({ getAgentRuntime: (id: string) => h.agents.get(id)?.running ? h.agents.get(id)?.runtime : undefined }));
vi.mock('../services/agent-runtime/chat-drivers', () => ({ resolveChatDriver: () => ({ id: 'chat' }) }));
vi.mock('../services/agent-runtime/launch-runtime-preference', () => ({ resolveLaunchRuntimePreference: () => ({ mode: 'chat' }) }));
vi.mock('../services/agent-runtime/stale-session', () => ({ noteNextStartNotice: h.notice }));
vi.mock('../services/annex-permission-queue', () => ({ listPendingForAgent: () => [] }));
vi.mock('../services/dispatcher/dispatcher-models', () => ({ getDispatcherModels: () => ({ byHand: false }) }));
vi.mock('../services/dispatcher/dispatcher-service', () => ({
  isDispatcherEnabled: () => true, isDispatcherIdentityAgentId: () => false,
  getDispatcherPath: () => '/dispatcher', getDispatcherChatPath: () => '/chat',
  dispatcherDisplayName: () => 'Dispatcher',
  getDispatcherRoleAgent: (role: string) => ({ agentId: `dispatcher-${role}` }),
  withDispatcherQuotaProviderMove: async (_role: unknown, _provider: unknown, _ids: unknown, move: () => Promise<void>) => move(),
}));
vi.mock('../services/free-agent-settings', () => ({ agentAccess: (config: DurableAgentConfig) => config.access ?? 'ask' }));
vi.mock('../services/log-failure', () => ({ logFailure: h.logFailure }));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../services/notification-service', () => ({ getSettings: () => ({ enabled: true }), sendNotification: vi.fn() }));
vi.mock('../services/provider-quota', () => ({
  isProviderCoolingDownNow: () => false,
  peekProviderQuota: (provider: string) => h.quota.get(provider) ?? { state: 'known', weekly: { usedPercent: 20, resetsAt: null } },
}));
vi.mock('../services/settings-audit', () => ({
  appendSettingsAudit: h.audit, withSettingsSurface: (_surface: unknown, _actor: unknown, run: () => unknown) => run(),
}));
vi.mock('../services/helper-routing-settings', () => ({ emitChanged: vi.fn() }));
vi.mock('../services/orchestration-settings', () => ({
  peekHelperAutoRules: () => structuredClone(h.rules),
  transformHelperAutoRules: async (transform: (rules: HelperAutoRule[]) => HelperAutoRule[]) => {
    h.rules = transform(structuredClone(h.rules));
  },
}));
vi.mock('../services/agent-owned-file', () => ({
  isSafeAgentId: (id: string) => !!id && id !== '.' && id !== '..' && !/[\\/\0]/.test(id),
  agentOwnedFile: (file: string) => ({
    read: async (id: string) => h.files.get(`${id}/${file}`) ?? null,
    write: async (id: string, text: string) => { h.files.set(`${id}/${file}`, text); },
    remove: async (id: string, _matches: unknown, options?: { commit?: (apply: () => void) => void }) => {
      const apply = () => { h.files.delete(`${id}/${file}`); };
      if (options?.commit) options.commit(apply);
      else apply();
    },
  }),
}));
vi.mock('../services/agent-runtime/chat-transcript', () => ({
  chatTranscriptHead: async (id: string) => {
    const own = h.events.filter(event => event.agentId === id);
    const last = own[own.length - 1];
    return { sessionId: last?.sessionId ?? null, lastSeq: last?.seq ?? 0 };
  },
  listChatSessions: async (id: string) => {
    const ids = [...new Set(h.events.filter(event => event.agentId === id).map(event => event.sessionId))];
    return ids.map(sessionId => ({ sessionId, startedAt: 0, lastActiveAt: 0, lastSeq: 0 }));
  },
  readChatTranscript: async (id: string, options: { sessionId?: string } = {}) =>
    h.events.filter(event => event.agentId === id && (!options.sessionId || event.sessionId === options.sessionId)),
  readChatTranscriptPage: async (id: string, options: RuntimeTranscriptPageOptions) => {
    const matching = h.events.filter(event => event.agentId === id && (!options.sessionId || event.sessionId === options.sessionId));
    const eligible = matching
      .map(event => options.shown ? options.shown(event) : event)
      .filter((event): event is ChatEvent => !!event && (options.beforeSeq === undefined || event.seq < options.beforeSeq));
    return {
      sessionId: options.sessionId ?? null,
      lastSeq: matching[matching.length - 1]?.seq,
      events: eligible.slice(-(options.limit + 1)),
    };
  },
  transcriptPath: () => '',
}));
vi.mock('../services/annex-agent-calls', async (original) => ({
  ...await original<typeof import('../services/annex-agent-calls')>(),
  currentRemoteCaller: () => h.remoteCaller as ReturnType<typeof import('../services/annex-agent-calls').currentRemoteCaller>,
}));
vi.mock('../services/clubhouse-mcp/mcp-call-gate', async (original) => ({
  ...await original<typeof import('../services/clubhouse-mcp/mcp-call-gate')>(),
  mcpCallAccess: () => 'open',
}));
vi.mock('../services/git-service', () => ({}));
vi.mock('../services/clubhouse-owned-files', () => ({}));
vi.mock('../services/helper-activity', () => ({}));
vi.mock('../services/helper-index', () => ({}));
vi.mock('../services/project-store', () => ({}));

import { resetAppEventBus } from '../services/app-event-bus';
import { ActionsEngine, type EngineState } from '../services/actions/engine';
import type { FailoverLedgerEntry, StepContext } from '../services/actions/engine-ports';
import { helperAutoStep } from '../services/actions/helper-auto-step';
import { quotaFailoverStep } from '../services/actions/quota-failover-host';
import { createGrantRights } from '../services/actions/rights';
import { createStepRunner } from '../services/actions/steps';
import {
  buildProviderMoveBootstrap,
  buildProviderMoveProvenance,
  preserveQueuedMessagesForMove,
  readPreservedQueue,
  savePreservedQueue,
} from '../services/provider-move-bootstrap';
import { callTool, _resetForTesting as resetToolRegistry } from '../services/clubhouse-mcp/tool-registry';
import { setMcpCaller, setMcpCallerQuick, _resetMcpCallGateForTesting } from '../services/clubhouse-mcp/mcp-call-gate';
import { _resetDispatcherGateForTesting } from '../services/clubhouse-mcp/dispatcher-gate';
import { registerMoveHandoffTools } from '../services/clubhouse-mcp/tools/move-handoff-tools';

const start = 1_800_000_000_000;
const minutes = (count: number) => count * 60_000;
const durable = 'release-lead';
const work = 'dispatcher-work';
const chat = 'dispatcher-chat';
const source = 'claude-code';
const fallback = 'codex-cli';
const quotaProvider = 'antigravity-cli';
const group = 'Gemini Models';
const user = { kind: 'user' } as const;
const trigger: QuotaTrigger = {
  kind: 'quota', provider: quotaProvider, windowKey: `bucket:${group}|weekly|Weekly limit`, thresholdPercent: 90,
};
const notify = { kind: 'notify', text: 'Check the quota' } as const;
const expire: HelperAutoRuleStep = { kind: 'helper_auto_rule', operation: 'expire_provider', provider: fallback };
const move: FailoverProviderStep = {
  kind: 'failover_provider', target: { kind: 'agent', agentId: durable }, fallbackProviders: [fallback], allowLossyHandoff: true,
};
const both: FailoverProviderStep = { ...move, target: { kind: 'dispatcher', role: 'both' } };
const engines: ActionsEngine[] = [];
const unconfirmed = new Set<string>();
const agent = (id: string) => h.agents.get(id)!;
const queue = (id: string, text: string): PreservedQueuedMessage[] => [{ messageId: `${id}-queued`, source: 'user', queuedAt: start, text }];
const reading = (group: string, usedPercent: number, asOf: number, resetsAt: number): QuotaWindow =>
  ({ name: 'agy_bucket', group, bucket: 'Weekly limit', window: 'weekly', usedPercent, asOf, resetsAt });

function addAgent(id: string, text = '', overrides: Partial<DurableAgentConfig> = {}) {
  const pending: RuntimePendingSnapshot = {
    pendingPermissionIds: [], pendingQuestionIds: [], queuedMessages: text ? queue(id, text) : [],
    hasActiveTurn: false, inFlightToolCount: 0,
  };
  h.agents.set(id, {
    running: true, pending,
    config: { id, name: id, color: 'blue', createdAt: new Date(start).toISOString(), orchestrator: source, access: 'ask', lastSessionId: `${id}-session`, ...overrides },
    runtime: {
      kind: 'chat', isRunning: () => agent(id).running,
      getPendingSnapshot: () => agent(id).pending,
      freezeQueueForStop: () => ({ snapshot: () => agent(id).pending, retainsQueue: () => agent(id).running && !unconfirmed.has(id), release: vi.fn() }),
      getSessionId: () => `${id}-session`,
    },
  });
}

async function stop(id: string, _path: string, _provider: OrchestratorId, _trigger: string, options: KillAgentOptions) {
  options.beforeStop?.();
  agent(id).running = false;
}

async function spawn(params: SpawnAgentParams) {
  params.beforeCreate?.();
  agent(params.agentId).running = true;
  params.onOutcome?.({ runtime: 'chat', resumed: !!params.resume });
}

async function update(_path: string, id: string, updates: DurableConfigUpdates, beforeCommit?: () => void) {
  beforeCommit?.();
  Object.assign(agent(id).config, updates);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(start);
  resetAppEventBus();
  unconfirmed.clear();
  h.agents.clear();
  h.files.clear();
  h.quota.clear();
  h.rules = [];
  h.events = [];
  h.remoteCaller = undefined;
  resetToolRegistry();
  _resetMcpCallGateForTesting();
  _resetDispatcherGateForTesting();
  h.stop.mockImplementation(stop);
  h.update.mockImplementation(update);
  h.spawn.mockImplementation(spawn);
});

afterEach(() => {
  engines.splice(0).forEach(engine => engine.stop());
  vi.useRealTimers();
});

function harness(staleMinutes = 15) {
  let windows: QuotaWindow[] = [];
  let saved = { actions: [] as Action[], state: { nextAt: {}, waits: [] } as EngineState };
  const runs = new Map<string, ActionRun>();
  const storageWrite = vi.fn();
  const show = vi.fn(() => ({ shown: true }));
  const isRunning = (id: string) => h.agents.get(id)?.running ?? false;
  const agentExists = (id: string) => h.agents.has(id);
  const agentName = (id: string) => h.agents.get(id)?.config.name;
  const steps = createStepRunner({
    notify: show, helperAutoRule: helperAutoStep, failoverProvider: quotaFailoverStep,
    agentExists, isRunning, agentName, agentWorktree: () => undefined, project: () => undefined,
    wake: vi.fn(), sleep: vi.fn(), startQuick: vi.fn(),
  });
  let id = 0;
  function open() {
    const engine = new ActionsEngine({
      clock: { now: Date.now, setTimeout, clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>) },
      storage: {
        load: () => structuredClone(saved),
        save: (actions, state) => { storageWrite(); saved = structuredClone({ actions, state }); },
        saveState: state => { storageWrite(); saved.state = structuredClone(state); },
      },
      history: {
        put: run => { runs.set(run.id, structuredClone(run)); },
        list: actionId => [...runs.values()].filter(run => !actionId || run.actionId === actionId),
      },
      facts: {
        quota: { windows: () => windows, staleMs: minutes(staleMinutes) },
        agentExists, isRunning, agentName, agentProjectId: () => 'project',
        projectName: () => 'Release', projectIdForPath: () => 'project', repoOwner: () => ({}),
      },
      steps,
      rights: createGrantRights({
        agentName, parentOf: () => undefined, isConnected: () => false,
        agentProjectId: () => 'project', dispatcherAgentId: () => undefined,
        canStartAgents: () => false, agentAccess: () => 'ask', grantsOf: () => [],
        agentProjectPath: () => '/project', projectPath: () => '/project',
      }),
      newId: () => String(++id),
    });
    engine.start();
    engines.push(engine);
    return engine;
  }
  const readings = (values: QuotaWindow[]) => { windows = values; };
  return { open, show, readings, storageWrite };
}

function context(): StepContext {
  const entries = new Map<string, FailoverLedgerEntry>();
  return {
    action: { id: 'action', owner: user, name: 'Fail over', trigger, steps: [], overlap: 'skip', enabled: true, createdAt: start, updatedAt: start },
    chain: [], runId: 'run',
    failoverLedger: {
      get: id => entries.get(id),
      record: async (id, provider, now) => {
        entries.set(id, { lastFailoverAt: now, recentProviders: [...(entries.get(id)?.recentProviders ?? []), { provider, at: now }] });
      },
    },
  };
}

it('binds every quota Action and failover safety scenario to a named fixture', () => {
  const features = ['quota-actions', 'quota-failover-safety'];
  const titles = features.flatMap(name => Array.from(
    readFileSync(`specs/${name}.feature`, 'utf8').matchAll(/^ {2}Scenario: (.+)$/gm), ([, title]) => title,
  ));
  expect(Object.values(fixture).map(entry => entry.scenario)).toEqual(titles);
});

it(fixture.selectedBucket.scenario, async () => {
  const { inputs, expected } = fixture.selectedBucket;
  const test = harness(expected.staleMinutes);
  const engine = test.open();
  const action = engine.create({ trigger: { ...trigger, thresholdPercent: expected.threshold }, steps: [notify] }, user);
  for (const sample of inputs.readings) {
    test.readings([reading(sample.group, sample.used, start - minutes(sample.ageMinutes), start + minutes(sample.resetMinutes))]);
    engine.handleQuotaSignal(quotaProvider);
    expect(test.show).toHaveBeenCalledTimes(sample.runs);
  }
  await vi.waitFor(() => expect(engine.history(action.id)).toMatchObject([
    { outcome: 'done', trigger: { kind: 'quota', detail: expect.stringContaining(expected.group) } },
  ]));
});

it(fixture.rearm.scenario, async () => {
  const { inputs, expected } = fixture.rearm;
  const test = harness();
  let engine = test.open();
  const action = engine.create({
    trigger: { ...trigger, thresholdPercent: inputs.threshold, rearmPercent: inputs.rearm, cooldownMinutes: inputs.cooldownMinutes },
    steps: [notify],
  }, user);
  for (const [index, sample] of inputs.readings.entries()) {
    vi.setSystemTime(start + minutes(sample.elapsedMinutes));
    if (index === expected.restartBeforeReading) {
      engine.stop();
      engine = test.open();
    }
    test.readings([reading(group, sample.used, Date.now(), start + minutes(sample.resetMinutes))]);
    engine.handleQuotaSignal(quotaProvider);
    await vi.waitFor(() => expect(engine.history(action.id).filter(run => run.outcome === 'done')).toHaveLength(sample.runs));
    expect(engine.history(action.id)).toHaveLength(sample.runs);
  }
});

it(fixture.rules.scenario, async () => {
  const { inputs, expected } = fixture.rules;
  h.rules = inputs.rules.map(rule => ({
    id: rule.id, provider: rule.provider as HelperAutoRule['provider'], startMs: start + minutes(rule.startOffset),
    endMs: start + minutes(rule.endOffset), zone: 'UTC', createdAtMs: start,
  }));
  const originalOther = structuredClone(h.rules[2]);
  const test = harness();
  const engine = test.open();
  const action = engine.create({ trigger, steps: [expire] }, user);
  test.readings([reading(group, 90, start, start + minutes(60))]);
  engine.handleQuotaSignal(quotaProvider);
  await vi.waitFor(() => expect(engine.history(action.id)).toMatchObject([
    { outcome: 'done', steps: [{ detail: expect.stringContaining(`${expected.detail}: ${expected.affected.join(', ')}`) }] },
  ]));
  expect(h.rules.map(rule => rule.id)).toEqual(expected.remaining);
  expect(h.rules[0].endMs).toBe(start);
  expect(h.rules[1]).toEqual(originalOther);
});

it(fixture.optIn.scenario, () => {
  const { inputs, expected } = fixture.optIn;
  addAgent(durable);
  const engine = harness().open();
  const original = structuredClone(agent(durable).config);
  expect(() => engine.create({ trigger, steps: [{ ...move, allowLossyHandoff: inputs.allowLossyHandoff }] }, user)).toThrow(expected.reason);
  expect(engine.list()).toEqual([]);
  expect(agent(durable).config).toEqual(original);
  expect(h.notice).not.toHaveBeenCalled();
  expect(h.stop).not.toHaveBeenCalled();
});

it(fixture.handoff.scenario, async () => {
  const { inputs, expected } = fixture.handoff;
  addAgent(durable, inputs.queued);
  h.events = [{
    v: 2, agentId: durable, sessionId: `${durable}-session`, seq: 1, ts: start, type: 'agent_message',
    data: { messageId: 'previous', text: `Found ${inputs.credential} in logs.` },
  }] as ChatEvent[];
  const test = harness();
  const engine = test.open();
  const action = engine.create({ trigger, steps: [{ ...move, cooldownMinutes: inputs.cooldownMinutes }] }, user);
  test.readings([reading(group, 90, start, start + minutes(60))]);
  engine.handleQuotaSignal(quotaProvider);
  await vi.waitFor(() => expect(engine.history(action.id)).toMatchObject([{ outcome: 'done' }]));
  expect(h.notice).toHaveBeenCalledWith(durable, expect.objectContaining({ message: expect.stringContaining(expected.notice) }));
  expect(h.spawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: durable, orchestrator: expected.provider, resume: false }));
  const mission = h.spawn.mock.calls[0][0].mission!;
  expect(mission).toContain(expected.redaction);
  expect(mission).not.toContain(inputs.credential);
  expect(mission).toContain(inputs.queued);
  expect(mission.split('## Preserved Queued Messages')[0].length).toBeLessThanOrEqual(expected.excerptMaxChars);
  expect(await readPreservedQueue(durable)).toEqual([]);

  const reverse = engine.create({ trigger, steps: [{ ...move, fallbackProviders: [source], cooldownMinutes: inputs.cooldownMinutes }] }, user);
  const cooledRun = engine.runNow(reverse.id);
  await vi.waitFor(() => expect(engine.history(reverse.id).find(run => run.id === cooledRun)).toMatchObject({
    outcome: 'failed', steps: [{ detail: expect.stringContaining(expected.cooldown) }],
  }));
  vi.setSystemTime(start + minutes(inputs.cooldownMinutes + 1));
  const recentRun = engine.runNow(reverse.id);
  await vi.waitFor(() => expect(engine.history(reverse.id).find(run => run.id === recentRun)).toMatchObject({
    outcome: 'failed', steps: [{ detail: expect.stringContaining(expected.recent) }],
  }));
  expect(h.spawn).toHaveBeenCalledTimes(1);
  expect(agent(durable).config.orchestrator).toBe(expected.provider);
});

it(fixture.activeTurn.scenario, async () => {
  const { inputs, expected } = fixture.activeTurn;
  addAgent(durable, inputs.queued);
  agent(durable).pending.hasActiveTurn = true;
  h.quota.set(source, { state: 'near_limit', weekly: { usedPercent: inputs.usage, resetsAt: null } });
  const before = structuredClone(agent(durable).config);
  expect(await quotaFailoverStep(move, context(), false)).toMatchObject({
    outcome: 'failed', detail: expect.stringContaining(expected.reason),
  });
  expect(agent(durable)).toMatchObject({ running: true, config: { ...before, orchestrator: expected.provider }, pending: { queuedMessages: queue(durable, inputs.queued) } });
  expect(h.stop).not.toHaveBeenCalled();
});

it(fixture.candidates.scenario, async () => {
  const { inputs, expected } = fixture.candidates;
  addAgent(durable, '', { access: inputs.access as AccessLevel });
  h.quota.set(fallback, { state: 'known', weekly: { usedPercent: inputs.usage, resetsAt: null } });
  const result = await quotaFailoverStep({
    ...move, fallbackProviders: ['copilot-cli', fallback], minTargetHeadroomPercent: inputs.headroom,
  }, context(), false);
  expect(result.outcome).toBe('failed');
  for (const reason of expected.reasons) expect(result.detail).toContain(reason);
  expect(agent(durable).config.orchestrator).toBe(source);
  expect(h.stop).not.toHaveBeenCalled();
});

it(fixture.preview.scenario, async () => {
  const { inputs, expected } = fixture.preview;
  addAgent(durable, inputs.queued);
  h.quota.set(fallback, { state: 'unknown' });
  h.rules = [{ id: inputs.ruleId, provider: fallback, startMs: start - minutes(5), endMs: start + minutes(5), zone: 'UTC', createdAtMs: start }];
  const test = harness();
  const engine = test.open();
  const action = engine.create({ trigger, steps: [expire, move] }, user);
  test.readings([reading(group, inputs.usage, start, start + minutes(60))]);
  const before = structuredClone({ config: agent(durable).config, pending: agent(durable).pending, rules: h.rules });
  test.storageWrite.mockClear();
  const preview = await engine.dryRun(action.id);
  expect(preview).toMatchObject({
    trigger: { wouldFire: true },
    steps: [{ outcome: 'done', preview: { affectedRuleIds: [inputs.ruleId] } }, { outcome: 'done', preview: { selectedProvider: expected.provider } }],
  });
  expect(preview.steps[1].detail).toContain(expected.headroom);
  expect(preview.steps[1].detail).toContain(expected.restart);
  expect({ config: agent(durable).config, pending: agent(durable).pending, rules: h.rules }).toEqual(before);
  expect(engine.history(action.id)).toEqual([]);
  for (const spy of [test.storageWrite, h.stop, h.update, h.spawn, h.notice, h.audit]) expect(spy).not.toHaveBeenCalled();
  expect(h.files.size).toBe(0);

  engine.handleQuotaSignal(quotaProvider);
  await vi.waitFor(() => expect(engine.history(action.id)).toMatchObject([{ outcome: 'done', trigger: { kind: 'quota' } }]));
  expect(h.rules[0].endMs).toBe(start);
  expect(agent(durable).config.orchestrator).toBe(expected.provider);
});

it(fixture.cappedGroup.scenario, async () => {
  const { inputs, expected } = fixture.cappedGroup;
  addAgent(durable, inputs.queued, { orchestrator: quotaProvider, model: inputs.model });
  agent(durable).pending.hasActiveTurn = true;
  function cap(group: string) {
    h.quota.set(quotaProvider, { state: 'exhausted', unscopedLimitReached: false, buckets: [
      { group, bucket: 'Weekly limit', window: 'weekly', usedPercent: 100, resetsAt: null, limitReached: true },
    ] });
  }
  cap(inputs.otherGroup);
  const ctx = context();
  expect(await quotaFailoverStep(move, ctx, false)).toMatchObject({ outcome: 'failed', detail: expect.stringContaining(expected.refusal) });
  expect(h.stop).not.toHaveBeenCalled();
  cap(inputs.modelGroup);
  expect(await quotaFailoverStep(move, ctx, false)).toMatchObject({ outcome: 'done' });
  expect(h.spawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    orchestrator: expected.destination, resume: false, mission: expect.stringContaining(inputs.queued),
  }));
});

it(fixture.pending.scenario, async () => {
  const { inputs, expected } = fixture.pending;
  addAgent(durable, inputs.queued);
  h.quota.set(source, { state: 'exhausted' });
  const pending = agent(durable).pending;
  pending.hasActiveTurn = true;
  const original = structuredClone(agent(durable).config);
  const ctx = context();
  pending.pendingPermissionIds = [inputs.permission];
  expect(await quotaFailoverStep(move, ctx, false)).toMatchObject({ outcome: 'failed', detail: expect.stringContaining(expected.decision) });
  pending.pendingPermissionIds = [];
  pending.pendingQuestionIds = [inputs.question];
  expect(await quotaFailoverStep(move, ctx, false)).toMatchObject({ outcome: 'failed', detail: expect.stringContaining(expected.decision) });
  pending.pendingQuestionIds = [];
  pending.inFlightToolCount = 1;
  expect(await quotaFailoverStep(move, ctx, false)).toMatchObject({ outcome: 'failed', detail: expect.stringContaining(expected.tool) });
  expect(agent(durable)).toMatchObject({ running: true, config: original, pending: { queuedMessages: queue(durable, inputs.queued) } });
  expect(h.stop).not.toHaveBeenCalled();
  expect(h.update).not.toHaveBeenCalled();
});

it(fixture.shared.scenario, async () => {
  const { inputs, expected } = fixture.shared;
  addAgent(work);
  addAgent(chat);
  const step: FailoverProviderStep = { ...move, target: { kind: 'dispatcher', role: inputs.role as 'work' } };
  const ctx = context();
  for (const dryRun of [true, false]) {
    expect(await quotaFailoverStep(step, ctx, dryRun)).toMatchObject({ outcome: 'failed', detail: expect.stringContaining(expected.reason) });
  }
  expect(h.stop).not.toHaveBeenCalled();
  expect(h.update).not.toHaveBeenCalled();
  expect(h.spawn).not.toHaveBeenCalled();
});

it(fixture.both.scenario, async () => {
  const { inputs, expected } = fixture.both;
  addAgent(work, inputs.work);
  addAgent(chat, inputs.chat);
  h.events = [
    { agentId: work, text: inputs.workTranscript },
    { agentId: chat, text: inputs.chatTranscript },
  ].map(({ agentId, text }): ChatEvent => ({
    v: 2, agentId, sessionId: `${agentId}-session`, seq: 1, ts: start, type: 'agent_message',
    data: { messageId: `${agentId}-previous`, text },
  }));
  expect(await quotaFailoverStep(both, context(), false)).toMatchObject({ outcome: expected.outcome });
  expect(h.stop.mock.calls.map(([id]) => id)).toEqual([work, chat]);
  expect(Math.max(...h.stop.mock.invocationCallOrder)).toBeLessThan(Math.min(...h.update.mock.invocationCallOrder));
  await expectRole(work, inputs.work, expected.work);
  await expectRole(chat, inputs.chat, expected.chat);
  const missions = new Map(h.spawn.mock.calls.map(([params]) => [params.agentId, params.mission]));
  expect(missions.get(work)).toContain(inputs.workTranscript);
  expect(missions.get(work)).not.toContain(inputs.chatTranscript);
  expect(missions.get(chat)).toContain(inputs.chatTranscript);
  expect(missions.get(chat)).not.toContain(inputs.workTranscript);
});

async function expectRole(id: string, message: string, result: string) {
  const calls = h.spawn.mock.calls.map(([params]) => params).filter(params => params.agentId === id);
  const fresh = result === 'fresh' || result === 'pending';
  const resumed = result === 'resume' || result === 'saved';
  expect(agent(id).config.orchestrator).toBe(fresh ? fallback : source);
  expect(agent(id).running).toBe(result !== 'pending' && result !== 'saved');
  expect(agent(id).config.providerMove?.bootstrapPending).toBe(fresh ? result === 'pending' : undefined);
  expect(await readPreservedQueue(id)).toEqual(['pending', 'saved', 'stillRunning'].includes(result) ? queue(id, message) : []);
  if (result === 'untouched' || result === 'stillRunning') {
    expect(calls).toEqual([]);
    expect(agent(id).pending.queuedMessages).toEqual(queue(id, message));
    return;
  }
  expect(calls).toEqual([expect.objectContaining({
    orchestrator: fresh ? fallback : source, resume: resumed, mission: expect.stringContaining(message),
    ...(resumed && { sessionId: `${id}-session` }),
  })]);
  const otherId = id === work ? chat : work;
  expect(calls[0].mission).not.toContain(agent(otherId).pending.queuedMessages[0].text);
}

it.each(fixture.stopTimeout.inputs.variants)(`${fixture.stopTimeout.scenario} (chat exited: $exited)`, async variant => {
  const { inputs, expected } = fixture.stopTimeout;
  addAgent(work, inputs.work);
  addAgent(chat, inputs.chat);
  h.stop.mockImplementation(async (id, path, provider, cause, options) => {
    if (id !== chat || variant.exited) await stop(id, path, provider, cause, options);
    else { options.beforeStop?.(); unconfirmed.add(id); }
    if (id === chat) throw new Error(inputs.error);
  });
  const result = await quotaFailoverStep(both, context(), false);
  expect(result).toMatchObject({ outcome: expected.outcome, detail: expect.stringContaining(variant.reason) });
  expect(result.detail).toContain(inputs.error);
  expect(h.update).not.toHaveBeenCalled();
  await expectRole(work, inputs.work, expected.work);
  await expectRole(chat, inputs.chat, variant.chatResult);
});

it.each([fixture.stopRefusal, fixture.firstWrite, fixture.secondWrite, fixture.movedRestart, fixture.rollbackRestart])(
  '$scenario', async ({ inputs, expected }) => {
    addAgent(work, inputs.work);
    addAgent(chat, inputs.chat);
    if (inputs.stage === 'chat-stop') {
      h.stop.mockImplementation(async (id, path, provider, cause, options) => {
        if (id === chat) agent(id).pending.pendingPermissionIds = ['new-permission'];
        return stop(id, path, provider, cause, options);
      });
    }
    h.update.mockImplementation(async (path, id, updates, beforeCommit) => {
      if ((id === work && (inputs.stage === 'work-write' || inputs.stage === 'rollback-restart')) ||
          (id === chat && inputs.stage === 'chat-write')) throw new Error('disk full');
      return update(path, id, updates, beforeCommit);
    });
    h.spawn.mockImplementation(async params => {
      if (params.agentId === work && ['moved-restart', 'rollback-restart'].includes(inputs.stage)) throw new Error('CLI failed');
      return spawn(params);
    });
    const result = await quotaFailoverStep(both, context(), false);
    expect(result).toMatchObject({ outcome: expected.outcome, detail: expect.stringContaining(expected.reason) });
    await expectRole(work, inputs.work, expected.work);
    await expectRole(chat, inputs.chat, expected.chat);
    if (inputs.stage === 'chat-write') {
      expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ targetId: work, after: fallback, outcome: 'ok' }));
      expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ targetId: chat, after: source, outcome: 'refused' }));
    }
    if (inputs.stage === 'rollback-restart') {
      expect(h.notice).toHaveBeenCalledWith(work, expect.objectContaining({ message: expect.stringContaining('queued messages are saved') }));
    }
  },
);

it(fixture.unifiedHandoff.scenario, async () => {
  const { inputs, expected } = fixture.unifiedHandoff;
  addAgent(durable);

  // Explicit opt-in consent remains required on Quota Actions.
  const engine = harness().open();
  expect(() => engine.create({ trigger, steps: [{ ...move, allowLossyHandoff: false }] }, user)).toThrow(expected.consentReason);

  // Prior queued messages are merged once in order and credential-redacted.
  await savePreservedQueue(durable, [
    { messageId: 'q-prior', source: 'user', queuedAt: start, text: inputs.priorQueued },
  ]);
  const merged = await preserveQueuedMessagesForMove(durable, [
    { messageId: 'q-prior', source: 'user', queuedAt: start, text: 'Duplicate should be skipped' },
    { messageId: 'q-new', source: 'mcp', queuedAt: start + 10, text: `${inputs.newQueued} ${inputs.credential}\x07\x1b[31m` },
  ], { strictCount: true });
  expect(merged.savedCount).toBe(2);
  expect(merged.totalCount).toBe(2);

  const savedQueue = await readPreservedQueue(durable);
  expect(savedQueue.map(m => m.messageId)).toEqual(expected.mergedIds);
  expect(savedQueue[1].text).not.toContain(inputs.credential);
  expect(savedQueue[1].text).not.toContain('\x07');

  // Shared provenance + bounded bootstrap redacts transcript secrets and points to read_move_transcript.
  const sessionId = `${durable}-session`;
  h.events = Array.from({ length: 6 }, (_, i) => ({
    v: 2, agentId: durable, sessionId, seq: i + 1, ts: start + i * 1000, type: 'agent_message',
    data: { messageId: `m-${i}`, text: `Turn ${i + 1} token ${inputs.credential} ${'x'.repeat(240)}` },
  })) as ChatEvent[];

  const provenance = buildProviderMoveProvenance({
    previousProvider: source,
    targetProvider: fallback,
    reason: 'quota_failover',
    movedAt: start,
    previousModel: 'default',
    transcriptSessionId: sessionId,
  });
  expect('previousModel' in provenance).toBe(false);

  const bootstrap = await buildProviderMoveBootstrap(durable, provenance, savedQueue, { maxChars: inputs.maxChars });
  const excerptPart = bootstrap.text.split('## Preserved Queued Messages')[0].trimEnd();
  expect(excerptPart.length).toBeLessThanOrEqual(inputs.maxChars);
  expect(bootstrap.text).toContain(expected.pointer);
  expect(bootstrap.text).not.toContain(inputs.credential);
  expect(bootstrap.text).toContain(inputs.priorQueued);
  expect(bootstrap.text).toContain(inputs.newQueued);
});

it(fixture.wakeTranscriptRead.scenario, async () => {
  const { inputs, expected } = fixture.wakeTranscriptRead;
  const priorSession = `${durable}-prior`;
  const otherAgent = 'other-agent';
  const otherSession = `${otherAgent}-session`;
  const moveProvenance = buildProviderMoveProvenance({
    previousProvider: source,
    targetProvider: fallback,
    reason: 'quota_failover',
    movedAt: start,
    transcriptSessionId: priorSession,
    bootstrapPending: false,
  });
  addAgent(durable, '', { orchestrator: fallback, providerMove: moveProvenance });
  await savePreservedQueue(durable, [{ messageId: 'keep-q', source: 'user', queuedAt: start, text: 'Wait for review' }]);

  h.events = [
    { v: 2, agentId: durable, sessionId: priorSession, seq: 1, ts: start, type: 'user_message', data: { source: 'user', content: [{ type: 'text', text: `${inputs.turns[0]} ${inputs.credential}` }] } },
    { v: 2, agentId: durable, sessionId: priorSession, seq: 2, ts: start + 1000, type: 'agent_message', data: { messageId: 'a1', text: inputs.turns[1] } },
    { v: 2, agentId: durable, sessionId: priorSession, seq: 3, ts: start + 2000, type: 'user_message', data: { source: 'user', content: [{ type: 'text', text: inputs.turns[2] }] } },
    { v: 2, agentId: otherAgent, sessionId: otherSession, seq: 1, ts: start, type: 'user_message', data: { source: 'user', content: [{ type: 'text', text: inputs.otherAgentText }] } },
  ] as ChatEvent[];

  registerMoveHandoffTools();
  setMcpCaller(durable, '/project', {});

  // Page 1 (newest 2 items).
  const firstRes = await callTool(durable, 'read_move_transcript', { limit: inputs.pageLimit });
  expect(firstRes.isError).toBeFalsy();
  const page1 = JSON.parse(firstRes.content[0].text!) as {
    sessionId: string | null;
    items: Array<{ seq: number; kind: string; text: string }>;
    hasMore: boolean;
    nextBeforeSeq: number | null;
  };
  expect(page1.sessionId).toBe(priorSession);
  expect(page1.items.map(i => i.seq)).toEqual([2, 3]);
  expect(page1.hasMore).toBe(true);
  expect(page1.nextBeforeSeq).toBe(2);

  // Page 2 (older remaining item, redacted).
  const secondRes = await callTool(durable, 'read_move_transcript', { beforeSeq: page1.nextBeforeSeq!, limit: inputs.pageLimit });
  expect(secondRes.isError).toBeFalsy();
  const page2 = JSON.parse(secondRes.content[0].text!) as typeof page1;
  expect(page2.items.map(i => i.seq)).toEqual([1]);
  expect(page2.items[0].text).toContain(inputs.turns[0]);
  expect(page2.items[0].text).not.toContain(inputs.credential);
  expect(page2.hasMore).toBe(false);
  expect(page2.nextBeforeSeq).toBeNull();
  expect(page1.items.length + page2.items.length).toBe(expected.totalItems);

  // Read-only: providerMove and preserved queue remain untouched.
  expect(agent(durable).config.providerMove).toEqual(moveProvenance);
  expect((await readPreservedQueue(durable)).map(m => m.messageId)).toEqual(['keep-q']);
  expect(h.update).not.toHaveBeenCalled();

  // Foreign session request never leaks another agent's transcript.
  const foreignRes = await callTool(durable, 'read_move_transcript', { sessionId: otherSession });
  expect(foreignRes.isError).toBeFalsy();
  const foreignPage = JSON.parse(foreignRes.content[0].text!) as typeof page1;
  expect(foreignPage.items).toEqual([]);
  expect(foreignRes.content[0].text).not.toContain(inputs.otherAgentText);

  // Remote caller is refused.
  h.remoteCaller = { agentId: 'remote-1', machineId: 'peer-1' };
  const remoteRes = await callTool(durable, 'read_move_transcript', {});
  expect(remoteRes.isError).toBe(true);
  expect(remoteRes.content[0].text).toContain(expected.remoteRefusal);
  h.remoteCaller = undefined;

  // Quick agent caller is refused.
  setMcpCallerQuick('quick-1', '/project');
  const quickRes = await callTool('quick-1', 'read_move_transcript', {});
  expect(quickRes.isError).toBe(true);
});
