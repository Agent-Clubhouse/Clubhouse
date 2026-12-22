import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatEvent } from '../../../shared/chat';
import type { DurableAgentConfig, HelperDisposeChecks } from '../../../shared/types';
import type { AppEvent } from '../app-event-bus';
import type { LedgerEntry } from '../../telemetry/helper-decision-ledger';
import { publishChatEvent } from '../agent-runtime/chat-event-bus';
import { subscribeRunUsage, type RunUsageEvent } from '../agent-runtime/run-usage-meter';
import {
  DEFAULT_RING_CAPACITY,
  MAX_ERROR_CHARS,
  MAX_HANDOFF_NOTE_CHARS,
  MAX_ID_CHARS,
  MAX_READ_LIMIT,
  MAX_REGISTRATIONS,
  MAX_TARGETS_PER_REGISTRATION,
  MAX_TRANSCRIPT_LINE_CHARS,
  MAX_TRANSCRIPT_TAIL_LINES,
  MAX_TRANSCRIPT_TOTAL_CHARS,
  ScribeEventCollector,
  type ScribeCollectorDeps,
  type ScribeHelperSnapshotEvent,
  type ScribeTarget,
} from './event-collector';

/** Meter subscriptions of the test, its collectors' and the app's own. */
const meterStops: Array<() => void> = [];

interface Harness {
  collector: ScribeEventCollector;
  deps: ScribeCollectorDeps;
  appListeners: Set<(event: AppEvent) => void>;
  chatListeners: Set<(usage: RunUsageEvent) => void>;
  projectListeners: Set<() => void>;
  emitApp: (event: AppEvent) => void;
  emitChat: (event: ChatEvent) => void;
  setNow: (ms: number) => void;
  advance: (ms: number) => void;
  configs: Map<string, DurableAgentConfig>;
  known: Map<string, { projectPath: string; name?: string; parentAgentId?: string; quick?: boolean }>;
  registrations: Map<string, { projectPath: string; orchestrator: string; runtime: 'chat' | 'pty' | 'headless'; registeredAt?: number }>;
  ledger: Map<string, LedgerEntry>;
  projects: Array<{ id: string; path: string }>;
  transcripts: Map<string, ChatEvent[]>;
  disposeChecks: Map<string, HelperDisposeChecks | Error>;
  getDisposeChecksSpy: ReturnType<typeof vi.fn>;
  readTranscriptSpy: ReturnType<typeof vi.fn>;
  listProjectsSpy: ReturnType<typeof vi.fn>;
}

function makeHarness(opts: { machineId?: string | null; ringCapacity?: number } = {}): Harness {
  let now = 1_700_000_000_000;
  const appListeners = new Set<(event: AppEvent) => void>();
  const chatListeners = new Set<(usage: RunUsageEvent) => void>();
  const projectListeners = new Set<() => void>();
  const configs = new Map<string, DurableAgentConfig>();
  const known = new Map<string, { projectPath: string; name?: string; parentAgentId?: string; quick?: boolean }>();
  const registrations = new Map<string, { projectPath: string; orchestrator: string; runtime: 'chat' | 'pty' | 'headless'; registeredAt?: number }>();
  const ledger = new Map<string, LedgerEntry>();
  const projects: Array<{ id: string; path: string }> = [
    { id: 'proj-1', path: '/repo/one' },
    { id: 'proj-2', path: '/repo/two' },
  ];
  const transcripts = new Map<string, ChatEvent[]>();
  const disposeChecks = new Map<string, HelperDisposeChecks | Error>();

  const getDisposeChecksSpy = vi.fn(async (_projectPath: string, agentId: string): Promise<HelperDisposeChecks> => {
    const res = disposeChecks.get(agentId);
    if (res instanceof Error) throw res;
    return res ?? { dirty: 0, unpushed: 0, unmerged: 0 };
  });
  const readTranscriptSpy = vi.fn(async (agentId: string, _tail: number): Promise<ChatEvent[]> => {
    return transcripts.get(agentId) ?? [];
  });
  const listProjectsSpy = vi.fn(async () => [...projects]);

  const deps: ScribeCollectorDeps = {
    now: () => now,
    machineId: () => ('machineId' in opts ? opts.machineId ?? 'local' : 'aa:bb:cc:dd'),
    onAppEvent: (listener) => {
      appListeners.add(listener);
      return () => { appListeners.delete(listener); };
    },
    subscribeRunUsage: (listener) => {
      chatListeners.add(listener);
      const stop = subscribeRunUsage(listener);
      const off = () => { chatListeners.delete(listener); stop(); };
      meterStops.push(off);
      return off;
    },
    onProjectsChanged: (listener) => {
      projectListeners.add(listener);
      return () => { projectListeners.delete(listener); };
    },
    listProjects: listProjectsSpy,
    projectPathKey: (p) => p,
    knownAgent: (id) => known.get(id),
    getRegistration: (id) => {
      const reg = registrations.get(id);
      if (!reg) return undefined;
      return { projectPath: reg.projectPath, orchestrator: reg.orchestrator, runtime: reg.runtime };
    },
    registeredAt: (id) => registrations.get(id)?.registeredAt ?? null,
    peekDurableConfig: (_projectPath, id) => configs.get(id) ?? null,
    getLedgerEntry: (id) => ledger.get(id),
    getChatDriver: (id) => (registrations.get(id)?.runtime === 'chat' ? 'claude_agent_sdk' : undefined),
    getDisposeChecks: getDisposeChecksSpy,
    transcriptExists: (id) => transcripts.has(id),
    readChatTranscriptTail: readTranscriptSpy,
  };

  const collector = new ScribeEventCollector(deps, { ringCapacity: opts.ringCapacity });

  const emitApp = (event: AppEvent) => {
    for (const listener of [...appListeners]) listener(event);
  };
  const emitChat = (event: ChatEvent) => publishChatEvent(event);

  return {
    collector,
    deps,
    appListeners,
    chatListeners,
    projectListeners,
    emitApp,
    emitChat,
    setNow: (ms) => { now = ms; },
    advance: (ms) => { now += ms; },
    configs,
    known,
    registrations,
    ledger,
    projects,
    transcripts,
    disposeChecks,
    getDisposeChecksSpy,
    readTranscriptSpy,
    listProjectsSpy,
  };
}

function durableConfig(id: string, over: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return {
    id,
    name: id,
    color: 'blue',
    createdAt: '2026-12-05T10:00:00.000Z',
    orchestrator: 'claude-code',
    model: 'claude-sonnet-4-5',
    ...over,
  };
}

function makeChatEvent<T extends ChatEvent['type']>(
  agentId: string,
  sessionId: string,
  seq: number,
  ts: number,
  type: T,
  data: Extract<ChatEvent, { type: T }>['data'],
  turnId?: string,
): Extract<ChatEvent, { type: T }> {
  return {
    agentId,
    sessionId,
    seq,
    ts,
    type,
    data,
    ...(turnId !== undefined ? { turnId } : {}),
  } as Extract<ChatEvent, { type: T }>;
}

describe('ScribeEventCollector (#4752 PR 1)', () => {
  beforeEach(() => {
    // The app's own usage listeners keep the meter measuring from launch, before any scribe registers.
    meterStops.push(subscribeRunUsage(() => {}));
  });

  afterEach(() => {
    for (const stop of meterStops.splice(0)) stop();
    vi.restoreAllMocks();
  });

  describe('zero-overhead conditional collection', () => {
    it('subscribes to nothing, performs zero polling, and writes zero events when nothing is registered', async () => {
      const h = makeHarness();
      h.known.set('a1', { projectPath: '/repo/one', name: 'Alpha' });

      expect(h.collector.hasActiveRegistrations()).toBe(false);
      expect(h.appListeners.size).toBe(0);
      expect(h.chatListeners.size).toBe(0);
      expect(h.projectListeners.size).toBe(0);
      expect(h.listProjectsSpy).not.toHaveBeenCalled();

      h.emitApp({ type: 'agent.awake', agentId: 'a1', at: 1000 });
      h.emitApp({ type: 'turn.ended', agentId: 'a1', via: 'chat', outcome: 'completed', at: 2000 });
      const snap = await h.collector.captureHelperSnapshotBeforeDispose(
        '/repo/one',
        durableConfig('h1', { parentAgentId: 'a1' }),
        { dirty: 0, unpushed: 0, unmerged: 0 },
      );

      expect(snap).toBeNull();
      expect(h.getDisposeChecksSpy).not.toHaveBeenCalled();
      expect(h.readTranscriptSpy).not.toHaveBeenCalled();
      expect(h.collector.readEvents()).toEqual({
        events: [],
        cursor: 0,
        latestSeq: 0,
        oldestSeq: null,
        hasMore: false,
        gapDetected: false,
      });
    });

    it('detaches all listeners as soon as the last registration is unregistered while preserving already-collected events', () => {
      const h = makeHarness();
      h.known.set('a1', { projectPath: '/repo/one', name: 'Alpha' });

      const unreg = h.collector.registerTargets('scribe-1', [{ kind: 'agent', agentId: 'a1' }]);
      expect(h.collector.hasActiveRegistrations()).toBe(true);
      expect(h.appListeners.size).toBe(1);
      expect(h.chatListeners.size).toBe(1);

      h.emitApp({ type: 'agent.awake', agentId: 'a1', at: 1000 });
      expect(h.collector.readEvents().events).toHaveLength(1);

      unreg();
      expect(h.collector.hasActiveRegistrations()).toBe(false);
      expect(h.appListeners.size).toBe(0);
      expect(h.chatListeners.size).toBe(0);
      expect(h.projectListeners.size).toBe(0);

      h.emitApp({ type: 'turn.ended', agentId: 'a1', via: 'chat', outcome: 'completed', at: 2000 });
      expect(h.collector.readEvents().events).toHaveLength(1);
    });

    it('treats an empty target list as a no-op / unregister', () => {
      const h = makeHarness();
      const unreg = h.collector.registerTargets('scribe-empty', []);
      expect(h.collector.hasActiveRegistrations()).toBe(false);
      expect(h.appListeners.size).toBe(0);
      unreg();

      h.collector.registerTargets('scribe-1', [{ kind: 'all_readable' }]);
      expect(h.collector.hasActiveRegistrations()).toBe(true);
      h.collector.registerTargets('scribe-1', []);
      expect(h.collector.hasActiveRegistrations()).toBe(false);
      expect(h.appListeners.size).toBe(0);
    });
  });

  describe('registration API and target matching', () => {
    it('collects only for covered agent, project, machine, and all_readable targets', async () => {
      const h = makeHarness({ machineId: 'AA:BB:CC:DD' });
      h.known.set('a1', { projectPath: '/repo/one', name: 'Alpha' });
      h.known.set('a2', { projectPath: '/repo/two', name: 'Beta' });
      h.known.set('a3', { projectPath: '/repo/two', name: 'Gamma' });

      h.collector.registerTargets('scribe-agent', [{ kind: 'agent', agentId: 'a1' }], 'scribe');
      h.collector.registerTargets('rule-proj', [{ kind: 'project', projectId: 'proj-2' }], 'inactivity_rule');
      h.collector.registerTargets('scribe-remote-only', [{ kind: 'machine', machineId: 'ff:ee:dd:cc' }], 'scribe');
      await Promise.resolve();

      h.emitApp({ type: 'agent.awake', agentId: 'a1', at: 100 });
      h.emitApp({ type: 'agent.awake', agentId: 'a2', at: 200 });
      h.emitApp({ type: 'agent.awake', agentId: 'untracked', at: 300 });

      const { events } = h.collector.readEvents();
      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({
        agentId: 'a1',
        projectId: 'proj-1',
        machineId: 'aa:bb:cc:dd',
        matchedRegistrationIds: ['scribe-agent'],
      });
      expect(events[1]).toMatchObject({
        agentId: 'a2',
        projectId: 'proj-2',
        machineId: 'aa:bb:cc:dd',
        matchedRegistrationIds: ['rule-proj'],
      });
    });

    it('matches machine targets case-insensitively and routes helper.finished to parent agent watchers', async () => {
      const h = makeHarness({ machineId: 'AA:BB:CC' });
      h.known.set('orch-1', { projectPath: '/repo/one' });
      h.known.set('helper-1', { projectPath: '/repo/one', parentAgentId: 'orch-1' });

      h.collector.registerTargets('watch-parent', [{ kind: 'agent', agentId: 'orch-1', machineId: 'aa:bb:cc' }]);
      h.collector.registerTargets('watch-machine', [{ kind: 'machine', machineId: 'aa:bb:cc' }]);
      await Promise.resolve();

      h.emitApp({ type: 'helper.finished', agentId: 'helper-1', parentAgentId: 'orch-1', projectPath: '/repo/one', at: 500 });

      const { events } = h.collector.readEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'helper.finished',
        agentId: 'helper-1',
        parentAgentId: 'orch-1',
        projectId: 'proj-1',
        matchedRegistrationIds: ['watch-parent', 'watch-machine'],
      });
    });

    it('bounds registration count, target count per registration, and identifier lengths', () => {
      const h = makeHarness();
      const hugeTargets: ScribeTarget[] = Array.from({ length: MAX_TARGETS_PER_REGISTRATION + 20 }, (_, i) => ({
        kind: 'agent',
        agentId: `agent-${i}-${'x'.repeat(MAX_ID_CHARS + 50)}`,
      }));
      h.collector.registerTargets(`reg-${'r'.repeat(MAX_ID_CHARS + 50)}`, hugeTargets);
      const list = h.collector.listRegistrations();
      expect(list).toHaveLength(1);
      expect(list[0].id.length).toBeLessThanOrEqual(MAX_ID_CHARS);
      expect(list[0].targets).toHaveLength(MAX_TARGETS_PER_REGISTRATION);
      const firstTarget = list[0].targets[0];
      expect(firstTarget.kind === 'agent' && firstTarget.agentId.length).toBeLessThanOrEqual(MAX_ID_CHARS);

      for (let i = 0; i < MAX_REGISTRATIONS + 10; i++) {
        h.collector.registerTargets(`r-${i}`, [{ kind: 'all_readable' }]);
      }
      expect(h.collector.listRegistrations().length).toBeLessThanOrEqual(MAX_REGISTRATIONS);
    });
  });

  describe('app-event-bus normalization', () => {
    it('normalizes all 11 subscribed app-event-bus event types and ignores unrelated bus events', async () => {
      const h = makeHarness();
      h.known.set('a1', { projectPath: '/repo/one', name: 'Alpha' });
      h.known.set('h1', { projectPath: '/repo/one', name: 'HelperOne', parentAgentId: 'a1' });
      h.collector.registerTargets('scribe-all', [{ kind: 'all_readable' }]);
      await Promise.resolve();

      h.emitApp({ type: 'agent.created', agentId: 'a1', projectPath: '/repo/one', name: 'Alpha', at: 1 });
      h.emitApp({ type: 'agent.awake', agentId: 'a1', at: 2 });
      h.emitApp({ type: 'turn.started', agentId: 'a1', via: 'chat', at: 3 });
      h.emitApp({
        type: 'agent.waiting',
        agentId: 'a1',
        via: 'chat',
        reason: 'question',
        pendingQuestion: {
          questions: [{ prompt: 'Which branch?', multiSelect: false, allowFreeText: true }],
        },
        at: 4,
      });
      h.emitApp({
        type: 'agent.waiting',
        agentId: 'a1',
        via: 'chat',
        reason: 'permission',
        pendingPermission: { title: 'Run npm test', toolName: 'Bash' },
        at: 5,
      });
      h.emitApp({ type: 'agent.compacted', agentId: 'a1', at: 6 });
      h.emitApp({ type: 'agent.error', agentId: 'a1', via: 'chat', message: 'API failed with sk-secret1234567890abcdef', at: 7 });
      h.emitApp({ type: 'turn.ended', agentId: 'a1', via: 'chat', outcome: 'failed', at: 8 });
      h.emitApp({ type: 'helper.finished', agentId: 'h1', parentAgentId: 'a1', projectPath: '/repo/one', at: 9 });
      h.emitApp({
        type: 'agent.quick_finished',
        agentId: 'q1',
        name: 'QuickLint',
        owner: { kind: 'user' },
        parentAgentId: 'a1',
        projectPath: '/repo/one',
        durationMs: 4200,
        outcome: 'completed',
        at: 10,
      });
      h.emitApp({ type: 'agent.asleep', agentId: 'a1', exitCode: 0, at: 11 });
      h.emitApp({ type: 'agent.deleted', agentId: 'a1', projectPath: '/repo/one', name: 'Alpha', at: 12 });

      // Unrelated bus events remain ignored.
      h.emitApp({ type: 'app.started', at: 13 });
      h.emitApp({ type: 'actions.changed', at: 14 });

      const { events } = h.collector.readEvents();
      expect(events.map((e) => e.type)).toEqual([
        'agent.created',
        'agent.awake',
        'turn.started',
        'agent.waiting',
        'agent.waiting',
        'agent.compacted',
        'agent.error',
        'turn.ended',
        'helper.finished',
        'agent.quick_finished',
        'agent.asleep',
        'agent.deleted',
      ]);

      const errEvt = events.find((e) => e.type === 'agent.error');
      expect(errEvt?.type === 'agent.error' && errEvt.message).not.toContain('sk-secret1234567890abcdef');
      expect(errEvt?.type === 'agent.error' && errEvt.message).toContain('<redacted>');

      const turnEnd = events.find((e) => e.type === 'turn.ended');
      expect(turnEnd?.type === 'turn.ended' && turnEnd.outcome).toBe('failed');

      const waitingQ = events.find((e) => e.type === 'agent.waiting' && e.reason === 'question');
      expect(waitingQ?.type === 'agent.waiting' && waitingQ.pendingQuestion?.questions[0]?.prompt).toBe('Which branch?');

      const quick = events.find((e) => e.type === 'agent.quick_finished');
      expect(quick).toMatchObject({
        type: 'agent.quick_finished',
        agentId: 'q1',
        parentAgentId: 'a1',
        projectId: 'proj-1',
        durationMs: 4200,
        outcome: 'completed',
      });
    });
  });

  describe('host-stamped metadata and RunUsageTracker integration', () => {
    it('stamps authoritative provider, model, canonicalModelId, effort, contextWindow, routingMode, routingReason, and null for unreported usage figures', async () => {
      const h = makeHarness();
      h.known.set('h1', { projectPath: '/repo/one', name: 'Helper', parentAgentId: 'orch-1' });
      h.registrations.set('h1', { projectPath: '/repo/one', orchestrator: 'claude-code', runtime: 'chat', registeredAt: 1000 });
      h.configs.set('h1', durableConfig('h1', {
        parentAgentId: 'orch-1',
        orchestrator: 'claude-code',
        model: 'claude-sonnet-4-5',
        effort: 'high',
        contextWindow: '200000',
        routing: {
          mode: 'auto',
          balanced: true,
          decidedAt: '2026-12-05T10:00:00.000Z',
          policyVersion: 2,
          requested: { provider: 'auto', model: null, effort: null, difficulty: 'medium' },
          resolved: { provider: 'claude-code', model: 'claude-sonnet-4-5', effort: 'high', difficulty: 'medium' },
          source: { provider: 'auto', model: 'builtin_mapping', effort: 'builtin_mapping' },
          reason: 'lower_pressure',
          fallback: 'none',
          context: { status: 'applied' },
        },
      }));
      h.ledger.set('h1', {
        helperId: 'h1',
        decisionId: 'dec-1',
        decidedAtMs: 900,
        touchedMs: 900,
        mode: 'auto',
        policyVersion: 2,
        provider: 'claude-code',
        model: 'claude-sonnet-4-5',
        effort: 'high',
        difficulty: 'medium',
        calibration: { revision: 'rev-1', model: 'anthropic/claude-sonnet-4-5-20250929' },
      });

      h.collector.registerTargets('scribe-1', [{ kind: 'agent', agentId: 'h1' }]);
      await Promise.resolve();

      h.emitChat(makeChatEvent('h1', 'sess-1', 1, 1000, 'session_started', {
        driver: 'claude_agent_sdk',
        provider: 'claude-code',
        cwd: '/repo/one',
        resumed: false,
        model: 'claude-sonnet-4-5',
        capabilities: {} as never,
      }));
      h.emitChat(makeChatEvent('h1', 'sess-1', 2, 1050, 'session_info', {
        effort: 'high',
        contextLimits: { effectiveTokens: 200_000, compactAtTokens: 160_000, reservedTokens: 20_000 },
      }));
      h.emitChat(makeChatEvent('h1', 'sess-1', 3, 1100, 'turn_started', { trigger: 'prompt' }, 'turn-1'));
      h.emitApp({ type: 'turn.started', agentId: 'h1', via: 'chat', at: 1100 });
      h.emitChat(makeChatEvent('h1', 'sess-1', 4, 1500, 'usage', {
        scope: 'turn',
        coverage: 'main',
        tokens: { input: 1200, output: 0 }, // 0 is reported zero; cachedInput/cacheWrite/reasoning are unreported!
        context: { used: 45_000, size: 200_000 },
      }, 'turn-1'));
      // App events published before the collector hears of the chat event are filled in afterwards.
      h.emitApp({ type: 'turn.ended', agentId: 'h1', via: 'chat', outcome: 'completed', at: 2000 });
      h.emitApp({ type: 'helper.finished', agentId: 'h1', parentAgentId: 'orch-1', projectPath: '/repo/one', at: 2000 });
      h.emitChat(makeChatEvent('h1', 'sess-1', 5, 2000, 'turn_ended', {
        stopReason: 'end_turn',
        durationMs: 900,
      }, 'turn-1'));

      const { events } = h.collector.readEvents();
      const turnEnd = events.find((e) => e.type === 'turn.ended');
      expect(turnEnd).toBeDefined();
      expect(turnEnd?.metadata).toEqual({
        provider: 'claude-code',
        model: 'claude-sonnet-4-5',
        canonicalModelId: 'anthropic/claude-sonnet-4-5-20250929',
        effort: 'high',
        contextWindow: {
          choice: '200000',
          usableTokens: 200_000,
          compactAtTokens: 160_000,
          usedTokens: 45_000,
        },
        routingMode: 'auto',
        routingReason: 'lower_pressure',
      });
      // Unreported figures MUST be null, never 0; reported 0 MUST stay 0.
      expect(turnEnd?.type === 'turn.ended' && turnEnd.usage).toEqual({
        input: 1200,
        cachedInput: null,
        cacheWrite: null,
        output: 0,
        reasoning: null,
        source: 'provider_turn',
        dedup: 'turn_id',
        scope: 'main',
        completeness: 'complete',
        durationMs: 900,
      });

      const helperFinished = events.find((e) => e.type === 'helper.finished');
      expect(helperFinished?.type === 'helper.finished' && helperFinished.usage.input).toBe(1200);
      expect(helperFinished?.type === 'helper.finished' && helperFinished.usage.reasoning).toBeNull();
    });

    it('clears effort to null on model_changed without effort and ignores self-reported agent text', async () => {
      const h = makeHarness();
      h.known.set('a1', { projectPath: '/repo/one' });
      h.registrations.set('a1', { projectPath: '/repo/one', orchestrator: 'codex-cli', runtime: 'chat', registeredAt: 1000 });
      h.configs.set('a1', durableConfig('a1', { orchestrator: 'codex-cli', model: 'gpt-5', effort: 'high' }));

      h.collector.registerTargets('scribe-1', [{ kind: 'agent', agentId: 'a1' }]);
      await Promise.resolve();

      h.emitChat(makeChatEvent('a1', 'sess-1', 1, 1000, 'session_started', {
        driver: 'codex_app_server',
        provider: 'codex-cli',
        cwd: '/repo/one',
        resumed: false,
        model: 'gpt-5',
        capabilities: {} as never,
      }));
      // Self-reported model claim in agent message text must NEVER influence host metadata.
      h.emitChat(makeChatEvent('a1', 'sess-1', 2, 1100, 'agent_message', {
        messageId: 'm1',
        text: 'I am running on fake-model-999 with effort ultra',
      }));
      // Provider reroute without effort clears effort instead of carrying stale 'high'.
      h.emitChat(makeChatEvent('a1', 'sess-1', 3, 1200, 'model_changed', {
        modelId: 'gpt-5-mini',
      }));
      h.emitApp({ type: 'turn.ended', agentId: 'a1', via: 'chat', outcome: 'completed', at: 1500 });

      const { events } = h.collector.readEvents();
      expect(events).toHaveLength(1);
      expect(events[0].metadata.model).toBe('gpt-5-mini');
      expect(events[0].metadata.effort).toBeNull();
      expect(events[0].metadata.provider).toBe('codex-cli');
      // Turn had no usage reported -> all figures null, never 0.
      expect(events[0].type === 'turn.ended' && events[0].usage).toMatchObject({
        input: null,
        cachedInput: null,
        cacheWrite: null,
        output: null,
        reasoning: null,
        completeness: 'none',
      });
    });
  });

  describe('turn usage in the order the app publishes it', () => {
    const session = { driver: 'claude_agent_sdk', provider: 'claude-code', cwd: '/repo/one', resumed: false, capabilities: {} as never } as const;

    async function watched(): Promise<Harness> {
      const h = makeHarness();
      h.known.set('h1', { projectPath: '/repo/one', parentAgentId: 'orch-1' });
      h.registrations.set('h1', { projectPath: '/repo/one', orchestrator: 'claude-code', runtime: 'chat', registeredAt: 500 });
      h.collector.registerTargets('scribe-1', [{ kind: 'all_readable' }]);
      await Promise.resolve();
      h.emitChat(makeChatEvent('h1', 'sess-1', 1, 1000, 'session_started', session));
      return h;
    }
    const usages = (h: Harness) => h.collector.readEvents().events.flatMap((e) =>
      (e.type === 'turn.ended' || e.type === 'helper.finished' ? [[e.type, e.usage.input]] : []));

    // The meter hears turn_ended first, then helper.finished and turn.ended follow, stamped with their own time.
    it.each([{ delayMs: 0 }, { delayMs: 3 }])('gives turn.ended its usage and helper.finished none, $delayMs ms after the chat event', async ({ delayMs }) => {
      const h = await watched();
      for (const [turnId, input, at] of [['t1', 10, 2000], ['t2', 20, 3000]] as const) {
        h.emitChat(makeChatEvent('h1', 'sess-1', 2, at - 500, 'turn_started', { trigger: 'prompt' }, turnId));
        h.emitChat(makeChatEvent('h1', 'sess-1', 3, at, 'turn_ended', { stopReason: 'end_turn', usage: { input, output: 1 } }, turnId));
        h.emitApp({ type: 'helper.finished', agentId: 'h1', parentAgentId: 'orch-1', projectPath: '/repo/one', at: at + delayMs });
        h.emitApp({ type: 'turn.ended', agentId: 'h1', via: 'chat', outcome: 'completed', at: at + delayMs });
      }
      expect(usages(h)).toEqual([['helper.finished', null], ['turn.ended', 10], ['helper.finished', null], ['turn.ended', 20]]);
    });

    it('never gives a turn the usage of the one before it', async () => {
      const h = await watched();
      h.emitChat(makeChatEvent('h1', 'sess-1', 2, 1500, 'turn_started', { trigger: 'prompt' }, 't1'));
      h.emitChat(makeChatEvent('h1', 'sess-1', 3, 2000, 'turn_ended', { stopReason: 'end_turn', usage: { input: 10, output: 1 } }, 't1'));
      h.emitChat(makeChatEvent('h1', 'sess-1', 4, 2500, 'turn_started', { trigger: 'prompt' }, 't2'));
      h.emitApp({ type: 'turn.ended', agentId: 'h1', via: 'chat', outcome: 'completed', at: 3000 });
      expect(usages(h)).toEqual([['turn.ended', null]]);
      h.emitChat(makeChatEvent('h1', 'sess-1', 5, 3000, 'turn_ended', { stopReason: 'end_turn', usage: { input: 20, output: 1 } }, 't2'));
      expect(usages(h)).toEqual([['turn.ended', 20]]);
    });

    it('closes with the running total of the session a failed context clear left', async () => {
      const h = await watched();
      h.emitChat(makeChatEvent('h1', 'sess-1', 2, 2000, 'usage', { scope: 'session', coverage: 'inclusive', tokens: { input: 700, output: 70 } }));
      // The replacement session never started, but its end is published.
      h.emitChat(makeChatEvent('h1', 'sess-2', 1, 2500, 'session_ended', { reason: 'error' }));
      h.emitApp({ type: 'agent.asleep', agentId: 'h1', exitCode: 1, at: 2600 });
      await h.collector.flushPendingSnapshots();
      const asleep = h.collector.readEvents({ types: ['agent.asleep'] }).events[0];
      expect(asleep?.type === 'agent.asleep' && asleep.usage).toMatchObject({ input: 700, output: 70, scope: 'inclusive' });
      expect(h.collector.readEvents({ types: ['helper.snapshot'] }).events).toEqual([expect.objectContaining({ reason: 'error' })]);
    });

    it('reports no usage for a chat that fell back to the terminal', async () => {
      const h = await watched();
      h.emitChat(makeChatEvent('h1', 'sess-1', 2, 2000, 'usage', { scope: 'session', coverage: 'inclusive', tokens: { input: 700, output: 70 } }));
      h.emitChat(makeChatEvent('h1', 'sess-1', 3, 2500, 'session_ended', { reason: 'fallback' }));
      h.emitApp({ type: 'agent.asleep', agentId: 'h1', exitCode: 0, at: 2600 });
      const asleep = h.collector.readEvents({ types: ['agent.asleep'] }).events[0];
      expect(asleep?.type === 'agent.asleep' && asleep.usage).toBeNull();
      await h.collector.flushPendingSnapshots();
    });
  });

  describe('bounded in-memory ring and read API', () => {
    it('evicts oldest events FIFO, reports gapDetected, and supports filtered cursor pagination', async () => {
      const h = makeHarness({ ringCapacity: 5 });
      h.known.set('a1', { projectPath: '/repo/one' });
      h.known.set('a2', { projectPath: '/repo/two' });
      h.collector.registerTargets('s1', [{ kind: 'agent', agentId: 'a1' }]);
      h.collector.registerTargets('s2', [{ kind: 'agent', agentId: 'a2' }]);
      await Promise.resolve();

      for (let i = 1; i <= 8; i++) {
        h.emitApp({ type: 'agent.compacted', agentId: i % 2 === 1 ? 'a1' : 'a2', at: i * 100 });
      }

      const all = h.collector.readEvents();
      expect(all.events.map((e) => e.seq)).toEqual([4, 5, 6, 7, 8]);
      expect(all.oldestSeq).toBe(4);
      expect(all.latestSeq).toBe(8);
      expect(all.gapDetected).toBe(false);

      const gapped = h.collector.readEvents({ afterSeq: 1 });
      expect(gapped.gapDetected).toBe(true);
      expect(gapped.events.map((e) => e.seq)).toEqual([4, 5, 6, 7, 8]);

      const page1 = h.collector.readEvents({ afterSeq: 3, registrationId: 's1', limit: 1 });
      expect(page1.gapDetected).toBe(false);
      expect(page1.events.map((e) => e.seq)).toEqual([5]);
      expect(page1.hasMore).toBe(true);
      expect(page1.cursor).toBe(5);

      const page2 = h.collector.readEvents({ afterSeq: page1.cursor, registrationId: 's1', limit: 10 });
      expect(page2.events.map((e) => e.seq)).toEqual([7]);
      expect(page2.hasMore).toBe(false);
      expect(page2.cursor).toBe(7);

      expect(DEFAULT_RING_CAPACITY).toBeGreaterThanOrEqual(500);
      expect(MAX_READ_LIMIT).toBeLessThanOrEqual(1000);
    });
  });

  describe('pre-sleep and pre-dispose helper snapshots', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('captures a scrubbed, bounded pre-dispose snapshot with disposeChecks, handoff, host metadata, and chat transcript tail', async () => {
      const h = makeHarness();
      h.setNow(10_000);
      h.known.set('h1', { projectPath: '/repo/one', name: 'HelperOne', parentAgentId: 'orch-1' });
      h.registrations.set('h1', { projectPath: '/repo/one', orchestrator: 'claude-code', runtime: 'chat', registeredAt: 2_500 });
      const helperCfg = durableConfig('h1', {
        name: 'HelperOne',
        parentAgentId: 'orch-1',
        orchestrator: 'claude-code',
        model: 'claude-sonnet-4-5',
        effort: 'medium',
        contextWindow: '200000',
        handoff: {
          how: 'pushed',
          note: 'Pushed PR with token ghp_1234567890abcdefghij1234567890',
          at: '2026-12-05T10:05:00.000Z',
        },
        routing: {
          mode: 'preset',
          balanced: false,
          decidedAt: '2026-12-05T10:00:00.000Z',
          policyVersion: 2,
          requested: { provider: 'claude-code', model: null, effort: null, difficulty: 'medium' },
          resolved: { provider: 'claude-code', model: 'claude-sonnet-4-5', effort: 'medium', difficulty: 'medium' },
          source: { provider: 'request', model: 'builtin_mapping', effort: 'builtin_mapping' },
          reason: 'preset_on_cli',
          fallback: 'none',
          context: { status: 'applied' },
        },
      });
      h.configs.set('h1', helperCfg);
      h.transcripts.set('h1', [
        makeChatEvent('h1', 's1', 1, 3000, 'agent_message', {
          messageId: 'm1',
          text: 'Completed work. Auth header Bearer superSecretBearerToken999\nDB_PASSWORD=topsecretvalue',
        }),
      ]);

      h.collector.registerTargets('scribe-orch', [{ kind: 'agent', agentId: 'orch-1' }]);
      await Promise.resolve();

      const snap = await h.collector.captureHelperSnapshotBeforeDispose(
        '/repo/one',
        helperCfg,
        { dirty: 0, unpushed: 1, unmerged: 2 },
      );

      expect(snap).not.toBeNull();
      expect(snap).toMatchObject({
        type: 'helper.snapshot',
        agentId: 'h1',
        parentAgentId: 'orch-1',
        projectId: 'proj-1',
        machineId: 'aa:bb:cc:dd',
        reason: 'dispose',
        durationMs: 7_500,
        disposeChecks: { dirty: 0, unpushed: 1, unmerged: 2, error: null },
        transcriptUnavailable: false,
        metadata: {
          provider: 'claude-code',
          model: 'claude-sonnet-4-5',
          effort: 'medium',
          routingMode: 'preset',
          routingReason: 'preset_on_cli',
        },
      });
      expect(snap!.handoff?.how).toBe('pushed');
      expect(snap!.handoff?.note).not.toContain('ghp_1234567890abcdefghij1234567890');
      expect(snap!.handoff?.note).toContain('<redacted>');
      expect(snap!.transcriptTail.join('\n')).not.toContain('superSecretBearerToken999');
      expect(snap!.transcriptTail.join('\n')).not.toContain('topsecretvalue');
      expect(snap!.transcriptTail.join('\n')).toContain('<redacted>');

      // Also stored in the ring for later slices to read.
      const read = h.collector.readEvents({ types: ['helper.snapshot'] });
      expect(read.events).toHaveLength(1);
      expect(read.events[0]).toEqual(snap);
    });

    it('captures pre-sleep/exit/error snapshots on helper agent.asleep and marks terminal helpers transcriptUnavailable: true', async () => {
      const h = makeHarness();
      h.setNow(20_000);
      h.known.set('h-pty', { projectPath: '/repo/one', name: 'PtyHelper', parentAgentId: 'orch-1' });
      h.registrations.set('h-pty', { projectPath: '/repo/one', orchestrator: 'claude-code', runtime: 'pty', registeredAt: 15_000 });
      h.configs.set('h-pty', durableConfig('h-pty', { name: 'PtyHelper', parentAgentId: 'orch-1', runtimeMode: 'terminal' }));
      h.disposeChecks.set('h-pty', { dirty: 2, unpushed: 0, unmerged: 1 });

      h.collector.registerTargets('scribe-all', [{ kind: 'all_readable' }]);
      await Promise.resolve();

      h.emitApp({ type: 'agent.awake', agentId: 'h-pty', at: 15_000 });
      // Simulate real exit: untrack happens before recordSleep & agent.asleep.
      h.registrations.delete('h-pty');
      h.collector.noteAgentSleepInfo('h-pty', '/repo/one', { reason: 'agent', by: 'orch-1', at: '2026-12-05T10:00:20.000Z' });
      h.emitApp({ type: 'agent.asleep', agentId: 'h-pty', exitCode: 0, at: 20_000 });
      await h.collector.flushPendingSnapshots();

      const snaps = h.collector.readEvents({ types: ['helper.snapshot'] }).events as ScribeHelperSnapshotEvent[];
      expect(snaps).toHaveLength(1);
      expect(snaps[0]).toMatchObject({
        type: 'helper.snapshot',
        agentId: 'h-pty',
        parentAgentId: 'orch-1',
        reason: 'sleep',
        runtime: 'pty',
        durationMs: 5_000,
        disposeChecks: { dirty: 2, unpushed: 0, unmerged: 1, error: null },
        transcriptUnavailable: true,
        transcriptTail: [],
      });

      // Now test error exit reason & non-helper skipping.
      h.known.set('h-err', { projectPath: '/repo/one', name: 'ErrHelper', parentAgentId: 'orch-1' });
      h.configs.set('h-err', durableConfig('h-err', { name: 'ErrHelper', parentAgentId: 'orch-1' }));
      h.known.set('regular-1', { projectPath: '/repo/one', name: 'RegularAgent' });
      h.configs.set('regular-1', durableConfig('regular-1'));

      h.collector.noteAgentSleepInfo('h-err', '/repo/one', { reason: 'crashed', exitCode: 1, at: '2026-12-05T10:01:00.000Z' });
      h.emitApp({ type: 'agent.asleep', agentId: 'h-err', exitCode: 1, at: 25_000 });
      h.emitApp({ type: 'agent.asleep', agentId: 'regular-1', exitCode: 0, at: 25_100 });
      await h.collector.flushPendingSnapshots();

      const allSnaps = h.collector.readEvents({ types: ['helper.snapshot'] }).events as ScribeHelperSnapshotEvent[];
      expect(allSnaps).toHaveLength(2);
      expect(allSnaps[1]).toMatchObject({
        agentId: 'h-err',
        reason: 'error',
      });
    });

    it('bounds oversized error messages, handoff notes, and transcript tails without throwing on disposeCheck errors', async () => {
      const h = makeHarness();
      h.known.set('h-big', { projectPath: '/repo/one', name: 'BigHelper', parentAgentId: 'orch-1' });
      const bigCfg = durableConfig('h-big', {
        name: 'BigHelper',
        parentAgentId: 'orch-1',
        handoff: {
          how: 'copied',
          note: 'n'.repeat(MAX_HANDOFF_NOTE_CHARS + 500),
          at: '2026-12-05T10:00:00.000Z',
        },
      });
      h.configs.set('h-big', bigCfg);
      h.disposeChecks.set('h-big', new Error(`git failed with https://user:secretpass@example.com/repo ${'e'.repeat(MAX_ERROR_CHARS + 200)}`));
      const manyLines = Array.from({ length: MAX_TRANSCRIPT_TAIL_LINES + 25 }, (_, i) => `line-${i}-${'z'.repeat(MAX_TRANSCRIPT_LINE_CHARS + 100)}`).join('\n');
      h.transcripts.set('h-big', [
        makeChatEvent('h-big', 's1', 1, 1000, 'agent_message', { messageId: 'm1', text: manyLines }),
      ]);

      h.collector.registerTargets('scribe-1', [{ kind: 'all_readable' }]);
      await Promise.resolve();

      h.emitApp({ type: 'agent.error', agentId: 'h-big', via: 'chat', message: 'x'.repeat(MAX_ERROR_CHARS + 300), at: 1000 });
      h.emitApp({ type: 'agent.asleep', agentId: 'h-big', exitCode: 0, at: 2000 });
      await h.collector.flushPendingSnapshots();

      const errEvent = h.collector.readEvents({ types: ['agent.error'] }).events[0];
      expect(errEvent?.type === 'agent.error' && errEvent.message.length).toBeLessThanOrEqual(MAX_ERROR_CHARS + 32);
      expect(errEvent?.type === 'agent.error' && errEvent.messageTruncated).toBe(true);

      const snap = h.collector.readEvents({ types: ['helper.snapshot'] }).events[0] as ScribeHelperSnapshotEvent;
      expect(snap.reason).toBe('exit');
      expect(snap.handoff?.note.length).toBeLessThanOrEqual(MAX_HANDOFF_NOTE_CHARS + 32);
      expect(snap.handoff?.noteTruncated).toBe(true);
      expect(snap.disposeChecks.dirty).toBeNull();
      expect(snap.disposeChecks.error).not.toContain('secretpass');
      expect(snap.disposeChecks.error).toContain('<redacted>');
      expect(snap.disposeChecks.error!.length).toBeLessThanOrEqual(MAX_ERROR_CHARS + 32);
      expect(snap.transcriptTail.length).toBeLessThanOrEqual(MAX_TRANSCRIPT_TAIL_LINES);
      for (const line of snap.transcriptTail) {
        expect(line.length).toBeLessThanOrEqual(MAX_TRANSCRIPT_LINE_CHARS + 32);
      }
      expect(snap.transcriptTail.join('\n').length).toBeLessThanOrEqual(MAX_TRANSCRIPT_TOTAL_CHARS + 64);
      expect(snap.transcriptTruncated).toBe(true);
    });

    it('tracks mid-session turns when a scribe registers after session start and isolates failing subscribers', async () => {
      const h = makeHarness();
      h.known.set('a-mid', { projectPath: '/repo/one', name: 'MidAgent' });
      h.registrations.set('a-mid', { projectPath: '/repo/one', orchestrator: 'claude-code', runtime: 'chat', registeredAt: 500 });
      h.configs.set('a-mid', durableConfig('a-mid', { orchestrator: 'claude-code', model: 'claude-opus-4-5', effort: 'high' }));

      // The session and its turn began before any scribe registered: only the meter saw them.
      h.emitChat(makeChatEvent('a-mid', 'sess-mid', 1, 600, 'session_started', {
        driver: 'claude_agent_sdk', provider: 'claude-code', cwd: '/repo/one', resumed: false, capabilities: {} as never,
      }));
      h.emitChat(makeChatEvent('a-mid', 'sess-mid', 2, 1500, 'turn_started', { trigger: 'prompt' }, 'turn-mid'));
      h.collector.registerTargets('scribe-mid', [{ kind: 'agent', agentId: 'a-mid' }]);
      await Promise.resolve();

      const seen: number[] = [];
      h.collector.onCollectedEvent(() => {
        throw new Error('subscriber bug');
      });
      h.collector.onCollectedEvent((evt) => {
        seen.push(evt.seq);
      });

      h.emitChat(makeChatEvent('a-mid', 'sess-mid', 10, 2000, 'usage', {
        scope: 'turn',
        coverage: 'main',
        tokens: { input: 500 }, // output unreported -> null & partial
      }, 'turn-mid'));
      h.emitChat(makeChatEvent('a-mid', 'sess-mid', 11, 2500, 'turn_ended', {
        stopReason: 'end_turn',
        durationMs: 500,
      }, 'turn-mid'));
      h.emitApp({ type: 'turn.ended', agentId: 'a-mid', via: 'chat', outcome: 'completed', at: 2500 });

      expect(seen).toEqual([1]);
      const evt = h.collector.readEvents().events[0];
      expect(evt?.type === 'turn.ended' && evt.usage).toEqual({
        input: 500,
        cachedInput: null,
        cacheWrite: null,
        output: null,
        reasoning: null,
        source: 'provider_turn',
        dedup: 'turn_id',
        scope: 'main',
        completeness: 'partial',
        durationMs: 500,
      });
      expect(evt?.metadata).toMatchObject({
        provider: 'claude-code',
        model: 'claude-opus-4-5',
        effort: 'high',
      });
    });
  });
});
