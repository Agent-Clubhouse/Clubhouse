import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/clubhouse-test' },
  BrowserWindow: { getAllWindows: () => [] },
}));

// The agent system as the real wake path (agent-lifecycle) uses it.
const system = vi.hoisted(() => ({
  isAgentRunning: vi.fn(),
  isAgentStopping: vi.fn(),
  waitForAgentStopped: vi.fn(),
  killAgent: vi.fn(),
  spawnAgent: vi.fn(),
}));
vi.mock('../../agent-system', () => system);

const mocks = vi.hoisted(() => ({
  registryGet: vi.fn(),
  getAgentRuntime: vi.fn(),
  sendMessage: vi.fn(),
  deliverNow: vi.fn(),
  getDurableConfig: vi.fn(),
  listProjects: vi.fn(),
  broadcast: vi.fn(),
  decideGrant: vi.fn(),
  askFirst: vi.fn(),
  dispatcherEnabled: true,
  budgetBlocked: false,
  chatMode: true,
  providerRuntime: {} as Record<string, { mode: 'chat' | 'terminal'; driver?: string }>,
  resolveChatDriver: vi.fn((_provider: string, _driver?: string) => ({})),
  bindings: [] as Array<{ targetId: string; disabledTools?: string[] }>,
  senderRegistration: { projectPath: '/synthetic-sender', runtime: 'chat' },
}));
vi.mock('../../dispatcher/dispatcher-idle-conversation', () => ({ prepareWorkAfterInactivity: vi.fn(async () => false) }));
vi.mock('../../dispatcher/dispatcher-recovery-budget', () => ({ dispatcherRecoveryBudget: { blocked: () => mocks.budgetBlocked } }));
vi.mock('../../chat-runtime-settings', () => ({ isChatEnabled: () => mocks.chatMode, getSettings: () => mocks.providerRuntime }));
vi.mock('../../agent-runtime/chat-drivers', () => ({ resolveChatDriver: mocks.resolveChatDriver }));
vi.mock('../../agent-registry', () => ({ agentRegistry: { get: mocks.registryGet, setUserLaunchAccess: vi.fn(), reportLaunchAccess: vi.fn() } }));
vi.mock('../../agent-runtime', () => ({ getAgentRuntime: mocks.getAgentRuntime }));
vi.mock('../../agent-runtime/chat-transcript', () => ({ appendChatEvent: vi.fn(async () => {}), readChatTranscript: vi.fn(async () => []) }));
vi.mock('../../agent-runtime/checkpoint-tracker', () => ({ BUSY_STATES: new Set(['running']) }));
vi.mock('./helper-delivery', () => ({ deliverNow: mocks.deliverNow }));
vi.mock('../../helper-index', () => ({ listHelpersEverywhere: vi.fn(async () => []) }));
vi.mock('../../agent-config', () => ({ getDurableConfig: mocks.getDurableConfig, listDurable: vi.fn(async () => []) }));
vi.mock('../../project-store', () => ({ list: mocks.listProjects }));
vi.mock('../../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: mocks.broadcast }));
vi.mock('../binding-manager', () => ({ bindingManager: { getBindingsForAgent: (id: string) => id === 'sender' ? mocks.bindings : [] } }));
vi.mock('../../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../grant-check', () => ({
  decideGrant: mocks.decideGrant,
  connectionToolOff: (connection: { disabledTools?: readonly string[] } | undefined, tool: string) => !!connection?.disabledTools?.includes(tool),
}));
vi.mock('../ask-first', () => ({ askFirst: mocks.askFirst }));
vi.mock('../../dispatcher/dispatcher-service', () => ({
  getDispatcherAgentId: () => 'disp',
  dispatcherDisplayName: () => 'Dispatcher',
  getDispatcherPath: () => '/home/.clubhouse/dispatcher',
  isDispatcherAgentId: (id: string) => id === 'disp',
  isDispatcherIdentityAgentId: (id: string) => id === 'disp' || id === 'disp-chat',
  isDispatcherEnabled: () => mocks.dispatcherEnabled,
}));

import { prepareWorkAfterInactivity } from '../../dispatcher/dispatcher-idle-conversation';
import { freezeDispatcherAdmissions, holdDispatcherUntilRestart, noteDispatcherProcessStopped } from './dispatcher-delivery-hold';
import { IPC } from '../../../../shared/ipc-channels';
import { registerAgentTools } from './agent-tools';
import * as toolRegistry from '../tool-registry';
import {
  wakeDispatcher, deliverToDispatcher, dispatcherInboxId, holdDispatcherDeliveries, isDispatcherTarget, sleepingDispatcherHint, _resetDispatcherDeliveryForTesting,
  type DispatcherDeliveryRequest,
} from './dispatcher-delivery';
import { RUNTIME_PREFERENCE_CASES } from '../../dispatcher/__fixtures__/runtime-preference-cases';
import { clearAgentMessages, findInInbox } from '../../dispatcher/dispatcher-news-inbox';
import { AgentStoppingError } from '../../agent-runtime/agent-stopping';
import { ChatAgentRuntime, ChatInputOutcomeUnknownError } from '../../agent-runtime/chat-runtime';
import { FakeChatDriver } from '../../agent-runtime/fake-chat-driver';
import { captureFederationInputs, captureKnownFederationTurnInputs, prepareFederationInput, requireKnownFederationTurnInputs, startFederationTurnTracking, withFederationInput } from '../../dispatcher-federation-context';
import { publishChatEvent } from '../../agent-runtime/chat-event-bus';
import { CHAT_CONTRACT_VERSION } from '../../../../shared/chat';
import * as localCausalWork from '../../dispatcher-federation-local-work';
import type { FederatedRequest } from '../../../../shared/dispatcher-federation-requests';
import type { ContentBlock, MessageDelivery, RuntimeSendOptions } from '../../../../shared/chat';
import { ActionsEngine, type StepContext } from '../../actions/engine';

const DISPATCHER_PATH = '/home/.clubhouse/dispatcher';

function request(overrides: Partial<DispatcherDeliveryRequest> = {}): DispatcherDeliveryRequest {
  return {
    senderId: 'sender', targetId: 'disp', targetName: 'Dispatcher',
    text: '[TASK:t1] [FROM:webapp-lead@shop] checkout is fixed',
    routed: [{ sender: { agentId: 'sender', name: 'webapp-lead' }, text: 'checkout is fixed' }],
    taskId: 't1', submit: true, toolName: 'clubhouse__dispatcher_send_message', args: { message: 'checkout is fixed' },
    ...overrides,
  };
}

describe('messages to the Dispatcher (#3037)', () => {
  /** Whether the Dispatcher has a live session. */
  let running: boolean;

  beforeEach(() => {
    vi.clearAllMocks();
    _resetDispatcherDeliveryForTesting();
    clearAgentMessages();
    mocks.dispatcherEnabled = true;
    mocks.budgetBlocked = false;
    mocks.chatMode = true;
    mocks.providerRuntime = {};
    mocks.resolveChatDriver.mockReturnValue({});
    mocks.bindings = [{ targetId: 'disp' }];
    running = false;
    system.isAgentRunning.mockImplementation((id: string) => id === 'disp' && running);
    system.isAgentStopping.mockReturnValue(false);
    system.waitForAgentStopped.mockResolvedValue(true);
    system.spawnAgent.mockImplementation(async () => { running = true; });
    mocks.registryGet.mockImplementation((id: string) => (id === 'sender' ? mocks.senderRegistration : id === 'disp' && running ? { projectPath: DISPATCHER_PATH, runtime: 'chat' } : undefined));
    mocks.sendMessage.mockResolvedValue({ delivery: 'prompt' });
    mocks.getAgentRuntime.mockReturnValue({ agentId: 'disp', kind: 'chat', sendMessage: mocks.sendMessage, isRunning: () => true, getState: () => 'idle', hasPendingWork: () => false, hasReceivedInput: () => false });
    mocks.deliverNow.mockResolvedValue('delivered');
    mocks.listProjects.mockResolvedValue([]);
    mocks.getDurableConfig.mockImplementation(async (dir: string, id: string) => (dir === DISPATCHER_PATH && id === 'disp'
      ? { id: 'disp', name: 'Dispatcher', model: 'sonnet', orchestrator: 'claude-code', freeAgentMode: true, lastSessionId: 's-1' }
      : null));
    mocks.decideGrant.mockReturnValue({ outcome: 'allow' });
  });

  describe('Actions pending-summary input fences (#5508)', () => {
    async function pendingAction(source: 'agent' | 'project', includePending = true) {
      let readable = true;
      let waiting = true;
      let now = 10_000;
      let tick = () => {};
      let capture!: (context: StepContext) => void;
      const captured = new Promise<StepContext>((resolve) => { capture = resolve; });
      const engine = new ActionsEngine({
        clock: { now: () => now, setTimeout: (fn) => { tick = fn; return 0; }, clearTimeout: () => {} },
        storage: { load: () => ({ actions: [], state: { nextAt: {}, waits: [] } }), saveActions: () => {}, saveState: () => {} },
        history: { put: () => {}, list: () => [] },
        facts: {
          agentExists: () => true, isRunning: () => true, isWaiting: () => waiting,
          agentName: (id) => id, agentProjectId: () => 'project', projectName: () => 'Project',
          projectIdForPath: () => 'project', repoOwner: () => ({}),
          pendingStallSummary: async () => includePending ? { pendingQuestion: { questions: [{ prompt: 'private pending question', multiSelect: false, allowFreeText: true }] } } : {},
        },
        rights: {
          checkSource: (_owner, trigger) => trigger.kind === 'event' && trigger.source.kind === 'agent' && !readable ? 'agent.read revoked' : null,
          checkStep: () => null, maxActions: () => null,
        },
        steps: { run: async (_step, context) => { await context.stallSummary?.(); capture(context); return { kind: 'message', outcome: 'done', detail: 'captured' }; } },
      });
      engine.start();
      engine.create({ trigger: { kind: 'event', event: 'agent.waiting', delaySeconds: 1,
        source: source === 'agent' ? { kind: 'agent', agentId: 'watched' } : { kind: 'project', projectId: 'project' } },
        steps: [{ kind: 'message', agentId: 'disp', text: 'Triage' }] }, { kind: 'agent', agentId: 'owner' });
      engine.handleEvent({ type: 'agent.waiting', agentId: 'watched', via: 'chat', reason: 'question', at: now });
      now += 1000;
      tick();
      const context = await captured;
      const { summary: text, admission } = await context.stallSummary!();
      const stillAllowed = () => { if (!admission?.()) throw new Error('Pending interaction no longer readable or waiting'); };
      return {
        engine, admission, stillAllowed,
        request: request({ fromAction: true, text, routed: [{ fromClubhouse: true, text }],
          ...(admission && { admission, wakeBeforeSend: true as const, messageOptions: { stillAllowed, delivery: 'queued' as const, clientQueue: true as const, restartQueue: true as const } }),
        }),
        revoke: () => { readable = false; }, resolve: () => { waiting = false; },
      };
    }

    it.each(['agent', 'project'] as const)('refuses a %s Action after agent.read is lost behind another real Dispatcher delivery', async (source) => {
      running = true;
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      vi.mocked(mocks.sendMessage).mockImplementationOnce(() => held.then(() => ({ delivery: 'prompt' as const })));
      const first = deliverToDispatcher(request({ text: 'first delivery' }));
      await vi.waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(1));
      const action = await pendingAction(source);
      try {
        expect(action.request.text).toContain('private pending question');
        const second = deliverToDispatcher(action.request);
        action.revoke();
        release();
        await first;
        await expect(second).resolves.toMatchObject({ delivered: false });
        expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
      } finally { release(); action.engine.stop(); }
    });

    it.each(['revoke', 'resolve'] as const)('refuses pending text after %s during real prepareInactive', async (change) => {
      running = true;
      let release!: () => void;
      const held = new Promise<boolean>((resolve) => { release = () => resolve(false); });
      vi.mocked(prepareWorkAfterInactivity).mockImplementationOnce(() => held);
      const action = await pendingAction('project');
      try {
        const delivery = deliverToDispatcher(action.request);
        await vi.waitFor(() => expect(prepareWorkAfterInactivity).toHaveBeenCalled());
        action[change]();
        release();
        await expect(delivery).resolves.toMatchObject({ delivered: false });
        expect(mocks.sendMessage).not.toHaveBeenCalled();
      } finally { release(); action.engine.stop(); }
    });

    it('does not pass pending text into a sleeping Dispatcher mission and fences wake configuration I/O', async () => {
      const action = await pendingAction('project');
      mocks.getDurableConfig.mockImplementationOnce(async (dir: string, id: string) => {
        action.resolve();
        return dir === DISPATCHER_PATH && id === 'disp'
          ? { id: 'disp', name: 'Dispatcher', model: 'sonnet', orchestrator: 'claude-code', freeAgentMode: true, lastSessionId: 's-1' }
          : null;
      });
      try {
        await expect(deliverToDispatcher(action.request)).resolves.toMatchObject({ delivered: false });
        expect(system.spawnAgent).not.toHaveBeenCalled();
        expect(mocks.sendMessage).not.toHaveBeenCalled();
      } finally { action.engine.stop(); }
    });

    it('delivers a generic stall to a sleeping Dispatcher as its ordinary wake mission', async () => {
      const action = await pendingAction('project', false);
      try {
        expect(action.request).not.toHaveProperty('admission');
        expect(action.request).not.toHaveProperty('wakeBeforeSend');
        expect(action.request).not.toHaveProperty('messageOptions');
        await expect(deliverToDispatcher(action.request)).resolves.toMatchObject({ delivered: true, woke: true });
        expect(system.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({ mission: expect.stringContaining('watched (watched) has been quiet') }));
        expect(mocks.sendMessage).not.toHaveBeenCalled();
      } finally { action.engine.stop(); }
    });

    it('rechecks a pending Action when a real Dispatcher restart admission hold releases', async () => {
      running = true;
      const action = await pendingAction('project');
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const hold = holdDispatcherDeliveries('disp', () => held);
      try {
        const delivery = deliverToDispatcher(action.request);
        action.revoke();
        release();
        await hold;
        await expect(delivery).resolves.toMatchObject({ delivered: false });
        expect(mocks.sendMessage).not.toHaveBeenCalled();
      } finally { release(); await hold; action.engine.stop(); }
    });

    it('drops pending text when it resolves in the real runtime next-turn queue', async () => {
      running = true;
      const driver = new FakeChatDriver();
      const runtime = new ChatAgentRuntime({ agentId: 'disp', provider: 'claude-code', driverId: driver.id, cwd: DISPATCHER_PATH, level: 'ask', idleTimeoutMs: 0,
        startSession: () => driver.start({ agentId: 'disp', provider: 'claude-code', cwd: DISPATCHER_PATH, binaryPath: '/synthetic', level: 'ask' }) });
      const action = await pendingAction('project');
      try {
        await runtime.start();
        vi.mocked(mocks.getAgentRuntime).mockReturnValue(runtime);
        await runtime.sendMessage('existing turn', { source: 'user' });
        driver.last.emit({ type: 'turn_started', turnId: 'busy', data: { trigger: 'prompt' } });
        await vi.waitFor(() => expect(runtime.getState()).toBe('running'));
        await expect(deliverToDispatcher(action.request)).resolves.toMatchObject({ delivered: true, delivery: 'queued' });
        expect(driver.last.sent).toHaveLength(1);
        expect(runtime.getPendingSnapshot().queuedMessages).toHaveLength(1);
        action.resolve();
        driver.last.emit({ type: 'turn_ended', turnId: 'busy', data: { stopReason: 'end_turn' } });
        await vi.waitFor(() => expect(runtime.getPendingSnapshot().queuedMessages).toHaveLength(0));
        expect(driver.last.sent).toEqual([{ content: [{ type: 'text', text: 'existing turn' }], delivery: 'prompt' }]);
      } finally { action.engine.stop(); await runtime.stop(); }
    });
  });

  describe('holding deliveries while the controller restarts (#3818)', () => {
    it.each(['message', 'wake'])('a held message keeps the origin it was sent with', async (kind) => {
      running = kind === 'message';
      const tracking = startFederationTurnTracking('sender'); let seq = 0;
      const emit = (draft: import('../../../../shared/chat').ChatEventDraft) => publishChatEvent({ v: CHAT_CONTRACT_VERSION, agentId: 'sender', sessionId: 'synthetic-source', seq: ++seq, ts: seq, ...draft });
      const old = { id: 'synthetic-original-origin', cause: { rootId: 'synthetic-root', depth: 1 } } as FederatedRequest;
      prepareFederationInput('sender', old)?.accepted('prompt'); emit({ type: 'turn_started', turnId: 'synthetic-original-turn', data: { trigger: 'prompt' } });
      const capture = vi.spyOn(localCausalWork, 'localCausalInputs').mockImplementation(async () => { const read = captureKnownFederationTurnInputs('sender'); await Promise.resolve(); return read(); });
      let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
      const hold = holdDispatcherDeliveries('disp', () => gate); const origins: string[][] = [];
      mocks.sendMessage.mockImplementation(async () => { origins.push(captureFederationInputs().map(input => input.id)); return { delivery: 'prompt' }; });
      system.spawnAgent.mockImplementation(async () => { origins.push(captureFederationInputs().map(input => input.id)); running = true; });
      try {
        const sent = localCausalWork.withLocalCausalCall('sender', {}, () => kind === 'message' ? deliverToDispatcher(request()) : wakeDispatcher({ callerId: 'sender', targetId: 'disp', targetName: 'Dispatcher', mission: 'synthetic wake mission', taskId: 'synthetic-wake' }));
        await vi.waitFor(() => expect(capture).toHaveBeenCalled()); await Promise.resolve();
        emit({ type: 'turn_ended', turnId: 'synthetic-original-turn', data: { stopReason: 'end_turn' } }); prepareFederationInput('sender', { ...old, id: 'synthetic-later-origin' })?.accepted('prompt'); emit({ type: 'turn_started', turnId: 'synthetic-later-turn', data: { trigger: 'prompt' } });
        release(); await hold; await sent;
        expect(origins).toEqual([[old.id]]);
      } finally { release(); await hold; capture.mockRestore(); tracking(); }
    });

    it('settles a hung direct send only after proven exit, releases two producer messages in order, and ignores its late reply', async () => {
      running = true;
      const oldDriver = new FakeChatDriver(); const nextDriver = new FakeChatDriver();
      const make = (driver: FakeChatDriver) => new ChatAgentRuntime({ agentId: 'disp', provider: 'claude-code', driverId: driver.id, cwd: DISPATCHER_PATH, level: 'ask', idleTimeoutMs: 0,
        startSession: () => driver.start({ agentId: 'disp', provider: 'claude-code', cwd: DISPATCHER_PATH, binaryPath: '/synthetic', level: 'ask' }) });
      const old = make(oldDriver); const next = make(nextDriver); let current = old;
      const tracking = startFederationTurnTracking('disp');
      const activation = vi.spyOn(localCausalWork, 'activateLocalCausalInput').mockResolvedValue(async () => {});
      const flush = async () => { for (let index = 0; index < 12; index++) await new Promise(resolve => setImmediate(resolve)); };
      let lateReply!: (delivery: MessageDelivery) => void; let confirm!: () => void;
      const pending = new Promise<MessageDelivery>(resolve => { lateReply = resolve; });
      const confirmation = new Promise<void>(resolve => { confirm = resolve; });
      let firstOutcome: unknown; let firstFinished = false; let unconfirmed = false;
      const origin = (id: string) => ({ id, cause: { rootId: 'synthetic-root', depth: 1 } } as FederatedRequest);
      mocks.getAgentRuntime.mockImplementation(() => current);
      let recovery: Promise<void> | undefined;
      try {
        await old.start();
        Object.assign(oldDriver.last, { send: async (content: ContentBlock[], delivery: MessageDelivery) => { oldDriver.last.sent.push({ content, delivery }); return pending; },
          stopForRestart: vi.fn().mockResolvedValueOnce({ exitConfirmed: false }).mockResolvedValueOnce({ exitConfirmed: true }) });
        const first = withFederationInput(origin('synthetic-first-origin'), () => deliverToDispatcher(request({ text: 'synthetic in-flight A', taskId: 'synthetic-task-A' })))
          .then(result => { firstOutcome = result; firstFinished = true; }, error => { firstOutcome = error; firstFinished = true; });
        await vi.waitFor(() => expect(oldDriver.last.sent).toHaveLength(1));
        const second = withFederationInput(origin('synthetic-second-origin'), () => deliverToDispatcher(request({ text: 'synthetic held B', taskId: 'synthetic-task-B' })))
          .then(result => ({ result }), error => ({ error }));
        const third = withFederationInput(origin('synthetic-third-origin'), () => deliverToDispatcher(request({ text: 'synthetic held C', taskId: 'synthetic-task-C' })))
          .then(result => ({ result }), error => ({ error }));
        recovery = holdDispatcherDeliveries('disp', async () => {
          const custody = await old.takeQueueForRestart();
          expect(custody.unknownTaskIds).toEqual(['synthetic-task-A']);
          expect(await old.stopForRestart()).toEqual({ exitConfirmed: false }); unconfirmed = true;
          await confirmation;
          expect(await old.stopForRestart()).toEqual({ exitConfirmed: true });
          await next.restoreQueueAfterRestart(custody); await next.start(); current = next; next.setRecoveryHold(false);
        });
        await vi.waitFor(() => expect(unconfirmed).toBe(true));
        expect(firstFinished).toBe(false); expect(nextDriver.sessions).toHaveLength(0); expect(oldDriver.last.sent).toHaveLength(1);
        confirm(); await recovery;
        await vi.waitFor(() => expect(firstFinished).toBe(true));
        await first;
        expect(firstOutcome).toBeInstanceOf(ChatInputOutcomeUnknownError);
        expect(firstOutcome).toMatchObject({ code: 'chat_input_outcome_unknown', message: expect.stringContaining('Delivery unknown') });
        const waiting = await Promise.all([second, third]); await flush();
        expect(waiting).toEqual([{ result: expect.objectContaining({ delivered: true }) }, { result: expect.objectContaining({ delivered: true }) }]);
        expect(nextDriver.last.sent.map(item => item.content)).toEqual([[{ type: 'text', text: 'synthetic held B' }]]);
        nextDriver.last.emit({ type: 'turn_started', turnId: 'synthetic-second-turn', data: { trigger: 'prompt' } }); await flush();
        expect(requireKnownFederationTurnInputs('disp').map(input => input.id)).toEqual(['synthetic-second-origin']);
        nextDriver.last.emit({ type: 'turn_ended', turnId: 'synthetic-second-turn', data: { stopReason: 'end_turn' } }); await flush();
        nextDriver.last.emit({ type: 'turn_started', turnId: 'synthetic-third-turn', data: { trigger: 'prompt' } }); await flush();
        lateReply('prompt'); await flush();
        expect(nextDriver.last.sent.map(item => item.content)).toEqual([[{ type: 'text', text: 'synthetic held B' }], [{ type: 'text', text: 'synthetic held C' }]]);
        expect(oldDriver.last.sent).toHaveLength(1); expect(firstOutcome).toBeInstanceOf(ChatInputOutcomeUnknownError);
        expect(requireKnownFederationTurnInputs('disp').map(input => input.id)).toEqual(['synthetic-third-origin']);
      } finally { confirm(); lateReply('prompt'); await recovery?.catch(() => {}); await old.stop(); await next.stop(); tracking(); activation.mockRestore(); }
    });

    it('enters recovery despite an unresponsive send, then admits waiting local and remote news once in order', async () => {
      running = true;
      let settleOld!: () => void;
      const gate = new Promise<void>((resolve) => { settleOld = resolve; });
      mocks.sendMessage.mockImplementationOnce(() => gate.then(() => ({ delivery: 'prompt' as const })));
      const first = deliverToDispatcher(request({ text: 'old in flight' }));
      await vi.waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(1));
      let release!: () => void;
      const recovering = new Promise<void>((resolve) => { release = resolve; });
      const entered = vi.fn();
      const hold = holdDispatcherDeliveries('disp', async () => { entered(); await recovering; settleOld(); });
      const local = deliverToDispatcher(request({ text: 'queued local', taskId: 'local' }));
      const remote = deliverToDispatcher(request({ text: 'queued remote', taskId: 'remote', wakeAsReceiver: true, queueRemoteNews: true }));
      await vi.waitFor(() => expect(entered).toHaveBeenCalledTimes(1));
      expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
      release();
      await Promise.all([hold, first, local, remote]);
      expect(mocks.sendMessage.mock.calls.map(([text]) => text)).toEqual(['old in flight', 'queued local', 'queued remote']);
    });
    /** A hold whose `fn` runs until released, recording when it starts. */
    function held(order: string[], ending: 'resolve' | 'throw') {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const hold = holdDispatcherDeliveries('disp', async () => {
        order.push('hold');
        await gate;
        order.push('release');
        if (ending === 'throw') throw new Error('stop failed');
        return 'stopped';
      });
      return { hold, release };
    }

    it('a message sent during the hold waits for it, and is delivered once it ends', async () => {
      running = true;
      const order: string[] = [];
      mocks.sendMessage.mockImplementation(async () => { order.push('delivered'); return { delivery: 'prompt' }; });
      const { hold, release } = held(order, 'resolve');
      const delivery = deliverToDispatcher(request());
      for (let i = 0; i < 16; i++) await Promise.resolve();
      expect(mocks.sendMessage).not.toHaveBeenCalled();
      release();
      await expect(hold).resolves.toBe('stopped');
      await expect(delivery).resolves.toEqual({ delivered: true, woke: false, delivery: 'prompt' });
      expect(order).toEqual(['hold', 'release', 'delivered']);
    });

    it('a hold that throws rejects to its caller, and the waiting message is still delivered after it', async () => {
      running = true;
      const order: string[] = [];
      mocks.sendMessage.mockImplementation(async () => { order.push('delivered'); return { delivery: 'prompt' }; });
      const { hold, release } = held(order, 'throw');
      const delivery = deliverToDispatcher(request());
      release();
      await expect(hold).rejects.toThrow('stop failed');
      await expect(delivery).resolves.toEqual({ delivered: true, woke: false, delivery: 'prompt' });
      expect(order).toEqual(['hold', 'release', 'delivered']);
    });

    it('a wake asked for during the hold runs after it: a controller stopped inside it starts again', async () => {
      running = true;
      const order: string[] = [];
      system.spawnAgent.mockImplementation(async () => { order.push('spawn'); running = true; });
      const hold = holdDispatcherDeliveries('disp', async () => { order.push('stop'); running = false; });
      const wake = wakeDispatcher({ callerId: 'disp', targetId: 'disp', targetName: 'Dispatcher' });
      await hold;
      expect((await wake).isError).toBeFalsy();
      expect(order).toEqual(['stop', 'spawn']);
    });
  });

  it('refuses deliveries while Restart is needed without keeping them for a later Restart', async () => {
    holdDispatcherUntilRestart('disp');
    const results = await Promise.all([deliverToDispatcher(request({ text: 'first refused' })), deliverToDispatcher(request({ text: 'second refused' }))]);
    expect(results).toEqual(Array(2).fill({ delivered: false, text: 'The Dispatcher needs Restart. This message was not delivered.' }));
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    await holdDispatcherDeliveries('disp', async () => { running = true; });
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    await deliverToDispatcher(request({ text: 'synthetic new admission' }));
    expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith('synthetic new admission', expect.anything());
  });

  it('refuses a waiting producer promptly when Restart becomes needed, without refusing already submitted input', async () => {
    running = true; let finish!: () => void;
    mocks.sendMessage.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }).then(() => ({ delivery: 'prompt' as const })));
    const submitted = deliverToDispatcher(request({ text: 'synthetic submitted' }));
    await vi.waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(1));
    const waiting = deliverToDispatcher(request({ text: 'synthetic waiting' }));
    holdDispatcherUntilRestart('disp');
    await expect(waiting).resolves.toMatchObject({ delivered: false, text: expect.stringContaining('needs Restart') });
    await expect(deliverToDispatcher(request({ text: 'synthetic newly refused' }))).resolves.toMatchObject({ delivered: false, text: expect.stringContaining('needs Restart') });
    finish(); await expect(submitted).resolves.toMatchObject({ delivered: true });
    await holdDispatcherDeliveries('disp', async () => {});
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('waits for a temporary recovery check before selecting the runtime for delivery', async () => {
    running = true;
    const delivery = deliverToDispatcher(request({ text: 'synthetic check-held delivery' }));
    const release = freezeDispatcherAdmissions('disp');
    await Promise.resolve(); await Promise.resolve();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    release(); await delivery;
    expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith('synthetic check-held delivery', expect.not.objectContaining({ restartQueue: true }));
  });

  it('knows the Dispatcher, and delivers to the Dispatcher agent itself today', () => {
    expect(isDispatcherTarget('disp')).toBe(true);
    expect(isDispatcherTarget('peer')).toBe(false);
    expect(dispatcherInboxId('disp')).toBe('disp');
  });

  it('refuses deliveries and wakes while the saved automatic recovery budget is blocked', async () => {
    mocks.budgetBlocked = true;
    await expect(deliverToDispatcher(request({ text: 'blocked message' }))).resolves.toEqual({ delivered: false, text: 'The Dispatcher needs Restart. This message was not delivered.' });
    await expect(wakeDispatcher({ callerId: 'disp', targetId: 'disp', targetName: 'Dispatcher' })).resolves.toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringContaining('needs Restart') }] });
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(system.spawnAgent).not.toHaveBeenCalled();
  });

  it('handles quiet-day rollover admission revocation cleanly and continues delivery after non-fatal rollover errors', async () => {
    running = true;
    let allowed = true;
    vi.mocked(prepareWorkAfterInactivity).mockImplementationOnce(async (_id, _task, _queued, deps) => {
      allowed = false;
      deps?.assertAdmission?.();
      return false;
    });
    await expect(deliverToDispatcher(request({ text: 'revoked during rollover', admission: () => allowed }))).resolves.toEqual({
      delivered: false,
      text: 'The connection was revoked before delivery.',
    });
    expect(mocks.sendMessage).not.toHaveBeenCalled();

    vi.mocked(prepareWorkAfterInactivity).mockRejectedValueOnce(new Error('Transient rollover error'));
    await expect(deliverToDispatcher(request({ text: 'still delivered after skipped rollover' }))).resolves.toEqual({ delivered: true, woke: false, delivery: 'prompt' });
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1);

    vi.mocked(prepareWorkAfterInactivity).mockImplementationOnce(async () => {
      holdDispatcherUntilRestart('disp');
      throw new Error('Rollover failed and latched hold');
    });
    await expect(deliverToDispatcher(request({ text: 'refused when rollover latched restart hold' }))).resolves.toEqual({
      delivered: false,
      text: 'The Dispatcher needs Restart. This message was not delivered.',
    });
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1);

    // Even if prepareWorkAfterInactivity returns cleanly after a post-stop hold latched, deliver() must refuse.
    _resetDispatcherDeliveryForTesting();
    running = true;
    vi.mocked(prepareWorkAfterInactivity).mockImplementationOnce(async () => {
      holdDispatcherUntilRestart('disp');
      return false;
    });
    await expect(deliverToDispatcher(request({ text: 'refused after non-throwing rollover hold' }))).resolves.toEqual({
      delivered: false,
      text: 'The Dispatcher needs Restart. This message was not delivered.',
    });
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
  });

  describe.each([false, true])('shared runtime delivery (wakeBeforeSend: %s)', (wakeBeforeSend) => {
    function directRequest(overrides: Partial<DispatcherDeliveryRequest> = {}) {
      running = !wakeBeforeSend;
      return request({ ...(wakeBeforeSend && { wakeBeforeSend: true }), ...overrides });
    }

    it('preserves runtime options, result metadata and the retained input admission fence', async () => {
      let allowed = true;
      const admission = vi.fn(() => allowed);
      const stillAllowed = vi.fn();
      const actionQueue = { actionId: 'shared-action', latestOnly: true, maxWaitMs: 1000, onSettled: vi.fn() };
      const req = directRequest({ fromAction: true, admission, submit: false,
        messageOptions: { source: 'voice', delivery: 'auto', actionQueue, stillAllowed, clientQueue: true, restartQueue: true },
      });
      mocks.sendMessage.mockImplementationOnce(async (_text: string, options: RuntimeSendOptions) => {
        options.beforeInput?.();
        return { delivery: 'queued', messageId: 'shared-message' };
      });
      await expect(deliverToDispatcher(req)).resolves.toEqual({
        delivered: true, woke: wakeBeforeSend, delivery: 'queued', messageId: 'shared-message',
      });
      expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith(req.text, {
        taskId: req.taskId, submit: false, routed: req.routed, source: 'voice', delivery: 'auto',
        actionQueue, stillAllowed, clientQueue: true, restartQueue: true, beforeInput: expect.any(Function),
      });
      expect(admission).toHaveBeenCalled();
      allowed = false;
      const beforeInput = mocks.sendMessage.mock.calls[0][1].beforeInput as () => void;
      expect(beforeInput).toThrow('The controller connection was revoked before delivery.');
      expect(system.spawnAgent).toHaveBeenCalledTimes(wakeBeforeSend ? 1 : 0);
      if (wakeBeforeSend) expect(system.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({ mission: undefined }));
    });

    it('keeps ordinary Actions without an admission callback free of an input fence', async () => {
      const req = directRequest({ fromAction: true });
      await expect(deliverToDispatcher(req)).resolves.toEqual({ delivered: true, woke: wakeBeforeSend, delivery: 'prompt' });
      expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith(req.text, {
        taskId: req.taskId, submit: req.submit, routed: req.routed, source: 'mcp',
      });
    });

    it('propagates stopping to the existing caller boundary and leaves the next admission usable', async () => {
      const req = directRequest();
      mocks.sendMessage.mockRejectedValueOnce(new AgentStoppingError('disp'));
      await expect(deliverToDispatcher(req)).rejects.toMatchObject({
        name: 'AgentStoppingError', code: 'agent_stopping', agentId: 'disp',
        message: 'The agent is shutting down, so the message was not delivered.',
      });
      expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
      expect(system.waitForAgentStopped).not.toHaveBeenCalled();
      expect(findInInbox('sender')).toBeNull();
      await expect(deliverToDispatcher(request())).resolves.toEqual({ delivered: true, woke: false, delivery: 'prompt' });
      expect(mocks.sendMessage).toHaveBeenCalledTimes(2);
      expect(system.spawnAgent).toHaveBeenCalledTimes(wakeBeforeSend ? 1 : 0);
    });

    it('refuses a selected runtime that stopped after the registry check without sending or retrying', async () => {
      const req = directRequest();
      const isRunning = vi.fn(() => false);
      mocks.getAgentRuntime.mockReturnValue({ agentId: 'disp', kind: 'chat', isRunning,
        getState: () => 'idle', sendMessage: mocks.sendMessage,
      });
      await expect(deliverToDispatcher(req)).resolves.toEqual({ delivered: false, text: "Dispatcher's runtime does not support input." });
      expect(isRunning).toHaveBeenCalledTimes(1);
      expect(mocks.getAgentRuntime).toHaveBeenCalledTimes(1);
      expect(mocks.sendMessage).not.toHaveBeenCalled();
      expect(system.waitForAgentStopped).not.toHaveBeenCalled();
      expect(system.spawnAgent).toHaveBeenCalledTimes(wakeBeforeSend ? 1 : 0);
      expect(findInInbox('sender')).toBeNull();
    });

    it('propagates an ordinary send error unchanged and lets the next delivery continue', async () => {
      const req = directRequest();
      const error = new Error('shared-runtime pipe closed');
      mocks.sendMessage.mockRejectedValueOnce(error);
      await expect(deliverToDispatcher(req)).rejects.toBe(error);
      expect(findInInbox('sender')).toBeNull();
      await expect(deliverToDispatcher(request())).resolves.toEqual({ delivered: true, woke: false, delivery: 'prompt' });
      expect(mocks.sendMessage).toHaveBeenCalledTimes(2);
    });
  });

  it('delivers to a running Dispatcher without waking it', async () => {
    running = true;
    const req = request({ submit: false });
    await expect(deliverToDispatcher(req)).resolves.toEqual({ delivered: true, woke: false, delivery: 'prompt' });
    expect(mocks.sendMessage).toHaveBeenCalledWith(req.text, { source: 'mcp', taskId: 't1', submit: false, routed: req.routed, beforeInput: expect.any(Function) });
    expect(system.spawnAgent).not.toHaveBeenCalled();
    expect(mocks.decideGrant).toHaveBeenCalledWith('sender', 'agent.message', expect.anything());
    expect(prepareWorkAfterInactivity).toHaveBeenCalledWith('disp', 't1', false, expect.objectContaining({ assertAdmission: expect.any(Function) }));
  });

  it.each(['connection', 'permission'].flatMap(withdrawal => [false, true].map(asleep => ({ withdrawal, asleep }))))('refuses a local admission withdrawn during Restart and lets the next delivery continue (%o)', async ({ withdrawal, asleep }) => {
    running = true;
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const hold = holdDispatcherDeliveries('disp', () => barrier);
    const delivery = deliverToDispatcher(request({ text: 'synthetic withdrawn' }));
    if (withdrawal === 'connection') mocks.bindings = [];
    else mocks.decideGrant.mockReturnValue({ outcome: 'deny' });
    if (asleep) running = false;
    release(); await hold;
    await expect(delivery).resolves.toEqual({ delivered: false, text: 'The connection or message permission changed before delivery.' });
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(system.spawnAgent).not.toHaveBeenCalled();
    running = true;
    mocks.bindings = [{ targetId: 'disp' }]; mocks.decideGrant.mockReturnValue({ outcome: 'allow' });
    await expect(deliverToDispatcher(request({ text: 'synthetic next' }))).resolves.toEqual({ delivered: true, woke: false, delivery: 'prompt' });
    expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith('synthetic next', expect.anything());
  });

  it.each(['asleep-sender', 'restarted-sender', 'action', 'action-revoked', 'action-unchecked', 'ask-approved', 'ask-new'] as const)('checks current release authority by sender id (%s)', async (mode) => {
    running = true;
    if (mode === 'ask-approved') mocks.decideGrant.mockReturnValue({ outcome: 'ask' });
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    const hold = holdDispatcherDeliveries('disp', async () => { await gate; noteDispatcherProcessStopped('disp'); });
    const sent = deliverToDispatcher(request({ ...(mode.startsWith('action') && { fromAction: true, ...(mode !== 'action-unchecked' && { messageOptions: { stillAllowed: () => { if (mode === 'action-revoked') throw new Error('synthetic Action revoked'); } } }) }) }));
    const prior = mocks.registryGet.getMockImplementation()!;
    mocks.registryGet.mockImplementation((id: string) => id === 'sender' ? mode === 'asleep-sender' || mode === 'action' ? undefined : { projectPath: '/synthetic-new-launch' } : prior(id));
    if (mode === 'action') mocks.bindings = [];
    if (mode === 'action-revoked' || mode === 'action-unchecked') running = false;
    if (mode === 'ask-new') mocks.decideGrant.mockReturnValue({ outcome: 'ask' });
    release(); await hold;
    const refused = mode === 'ask-new' || mode === 'action-revoked' || mode === 'action-unchecked';
    await expect(sent).resolves.toMatchObject({ delivered: !refused });
    expect(mocks.sendMessage).toHaveBeenCalledTimes(refused ? 0 : 1);
    expect(system.spawnAgent).not.toHaveBeenCalled();
  });

  it('releases an unchanged admission after a hold without a stop', async () => {
    running = true; let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    const hold = holdDispatcherDeliveries('disp', () => gate);
    const sent = deliverToDispatcher(request({ fromAction: true })); release(); await hold;
    await expect(sent).resolves.toMatchObject({ delivered: true });
    expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith(request().text, expect.not.objectContaining({ restartQueue: true }));
  });

  it.each([false, true].flatMap(awake => ['allow', 'wire', 'disabled', 'wake', 'message', 'no-message', 'ask-kept', 'ask-new'].map(mode => ({ awake, mode }))))('checks a held wake at release (%o)', async ({ awake, mode }) => {
    running = awake; let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    let wake: 'allow' | 'ask' | 'refuse' = mode === 'ask-kept' ? 'ask' : 'allow'; let message: 'allow' | 'ask' | 'refuse' = wake;
    mocks.decideGrant.mockImplementation((_id: string, action: string) => ({ outcome: action === 'agent.wake' ? wake : message }));
    const hold = holdDispatcherDeliveries('disp', () => gate);
    const sent = wakeDispatcher({ callerId: 'sender', targetId: 'disp', targetName: 'Dispatcher', ...(mode !== 'no-message' && { mission: 'synthetic held mission' }) });
    if (mode === 'wire') mocks.bindings = [];
    if (mode === 'disabled') mocks.bindings[0].disabledTools = ['wake_agent'];
    if (mode === 'wake') wake = 'refuse';
    if (mode === 'message' || mode === 'no-message') message = 'refuse';
    if (mode === 'ask-new') { wake = 'ask'; message = 'ask'; }
    release(); await hold;
    const result = await sent; const allowed = ['allow', 'no-message', 'ask-kept'].includes(mode);
    expect(!!result.isError).toBe(!allowed);
    expect(system.spawnAgent).toHaveBeenCalledTimes(!awake && allowed ? 1 : 0);
    expect(mocks.deliverNow).toHaveBeenCalledTimes(awake && allowed && mode !== 'no-message' ? 1 : 0);
    if (allowed && mode !== 'no-message') {
      const beforeInput = awake ? mocks.deliverNow.mock.calls[0][4] : system.spawnAgent.mock.calls[0][0].beforeInput;
      expect(beforeInput).toBeTypeOf('function'); wake = 'refuse'; expect(beforeInput).toThrow();
    }
  });

  it.each(['connection', 'permission', 'receiver-admission'] as const)('retains the original admission check for a runtime queue transferred by Restart (%s)', async (withdrawal) => {
    running = true; let receiverAllowed = true;
    await deliverToDispatcher(request({ ...(withdrawal === 'receiver-admission' && { wakeAsReceiver: true, queueRemoteNews: true, admission: () => receiverAllowed }) }));
    const beforeInput = mocks.sendMessage.mock.calls[0][1].beforeInput as () => void;
    expect(beforeInput).toBeTypeOf('function');
    if (withdrawal === 'connection') mocks.bindings = [];
    if (withdrawal === 'permission') mocks.decideGrant.mockReturnValue({ outcome: 'deny' });
    receiverAllowed = false;
    expect(beforeInput).toThrow(/revoked|changed/);
  });

  it('passes Action queue and steer policies through the shared Dispatcher delivery path', async () => {
    running = true;
    const actionQueue = { actionId: 'a', latestOnly: true, maxWaitMs: 60000, onSettled: vi.fn() };
    const req = request({ fromAction: true, messageOptions: { actionQueue } });
    await deliverToDispatcher(req);
    expect(mocks.sendMessage).toHaveBeenLastCalledWith(req.text, expect.objectContaining({ source: 'action', delivery: 'queued', actionQueue }));
    await deliverToDispatcher({ ...req, messageOptions: { delivery: 'auto', actionQueue } });
    expect(mocks.sendMessage).toHaveBeenLastCalledWith(req.text, expect.objectContaining({ source: 'action', delivery: 'auto', actionQueue }));
  });

  it('notes the agent that sent it, so the group chat can name it (#3043)', async () => {
    running = true;
    await deliverToDispatcher(request());
    expect(findInInbox('webapp-lead')).toEqual({ agentId: 'sender', name: 'webapp-lead' });
    expect(findInInbox('sender')).toEqual({ agentId: 'sender', name: 'webapp-lead' });
  });

  it('notes nothing from the Dispatcher\'s own chat, or from a message that wasn\'t delivered', async () => {
    running = true;
    await deliverToDispatcher(request({ senderId: 'disp-chat', routed: [{ sender: { agentId: 'disp-chat', name: 'Conversation' }, text: 'wake it' }] }));
    expect(findInInbox('disp-chat')).toBeNull();
    mocks.dispatcherEnabled = false;
    running = false;
    await deliverToDispatcher(request());
    expect(findInInbox('sender')).toBeNull();
  });

  it('wakes a sleeping Dispatcher from its own folder, resuming its session, with the message as its first prompt', async () => {
    const req = request();
    await expect(deliverToDispatcher(req)).resolves.toEqual({ delivered: true, woke: true });
    expect(mocks.decideGrant).toHaveBeenCalledWith('sender', 'agent.wake', { kind: 'agent', relations: ['connected'], isDispatcher: true });
    expect(mocks.getDurableConfig).toHaveBeenCalledWith(DISPATCHER_PATH, 'disp', { forLaunch: true });
    expect(mocks.listProjects).not.toHaveBeenCalled();
    expect(system.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({
      agentId: 'disp', projectPath: DISPATCHER_PATH, cwd: DISPATCHER_PATH, kind: 'durable',
      mission: req.text, missionRouted: req.routed, resume: true, sessionId: 's-1', orchestrator: 'claude-code', freeAgentMode: true,
    }));
    expect(mocks.broadcast).toHaveBeenCalledWith(IPC.AGENT.AGENT_WAKING, 'disp');
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('an agent send_message command wakes the sleeping controller and delivers its tagged message (#3465)', async () => {
    const commands = vi.spyOn(toolRegistry, 'registerToolTemplate').mockImplementation(() => {});
    registerAgentTools();
    const [, , , sendMessage] = commands.mock.calls.find(([, nameSuffix]) => nameSuffix === 'send_message')!;
    mocks.getDurableConfig.mockResolvedValue({ id: 'disp', name: 'Dispatcher', orchestrator: 'claude-code', freeAgentMode: true });
    const result = await sendMessage('disp', 'sender', { message: 'cold launch message', task_id: 'cold1' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('was asleep and was woken to take it') });
    expect(system.spawnAgent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      agentId: 'disp', projectPath: DISPATCHER_PATH, resume: false,
      mission: '[TASK:cold1] [FROM:sender] cold launch message',
      missionRouted: [{ sender: { agentId: 'sender', name: 'sender' }, text: 'cold launch message' }],
    }));
    expect(mocks.listProjects).not.toHaveBeenCalled();
  });

  it('an explicit idle wake uses its own folder and serializes a message arriving during startup (#3465)', async () => {
    let finish!: () => void;
    system.spawnAgent.mockImplementation(() => new Promise<void>((resolve) => { finish = () => { running = true; resolve(); }; }));
    const waking = wakeDispatcher({ callerId: 'sender', targetId: 'disp', targetName: 'Dispatcher' });
    const delivery = deliverToDispatcher(request());
    await vi.waitFor(() => expect(system.spawnAgent).toHaveBeenCalled());
    expect(system.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({ projectPath: DISPATCHER_PATH, mission: undefined }));
    finish();
    expect((await waking).isError).toBeFalsy();
    await expect(delivery).resolves.toEqual({ delivered: true, woke: false, delivery: 'prompt' });
    expect(mocks.sendMessage).toHaveBeenCalledWith(request().text, expect.objectContaining({ routed: request().routed }));
    expect(system.spawnAgent).toHaveBeenCalledTimes(1);
  });

  it('explicit wake respects Dispatcher Off (#3465)', async () => {
    mocks.dispatcherEnabled = false;
    expect((await wakeDispatcher({ callerId: 'sender', targetId: 'disp', targetName: 'Dispatcher' })).isError).toBe(true);
    expect(system.spawnAgent).not.toHaveBeenCalled();
  });

  it.each([false, true])('moves an untouched idle controller when Chat changes from %s without a prompt', async (initialChat) => {
    mocks.chatMode = initialChat;
    let registration: { projectPath: string; orchestrator: string; runtime: string } | undefined;
    mocks.registryGet.mockImplementation(() => registration);
    system.spawnAgent.mockImplementation(async () => {
      running = true;
      registration = { projectPath: DISPATCHER_PATH, orchestrator: 'claude-code', runtime: mocks.chatMode ? 'chat' : 'pty' };
    });
    system.killAgent.mockImplementation(async () => { running = false; registration = undefined; });
    const req = { callerId: 'disp', targetId: 'disp', targetName: 'Dispatcher' };
    await wakeDispatcher(req);
    mocks.chatMode = !initialChat;
    await wakeDispatcher(req, { refreshRuntime: true });
    expect(system.killAgent).toHaveBeenCalledExactlyOnceWith('disp', DISPATCHER_PATH, 'claude-code', 'user', { waitForExit: true, throwOnFailure: true, beforeStop: expect.any(Function) });
    expect(registration?.runtime).toBe(initialChat ? 'pty' : 'chat');
    expect(system.spawnAgent).toHaveBeenCalledTimes(2);
    for (const [params] of system.spawnAgent.mock.calls) expect(params.mission).toBeUndefined();
    // Other flag changes leave this session alone.
    await wakeDispatcher(req, { refreshRuntime: true });
    expect(system.spawnAgent).toHaveBeenCalledTimes(2);
  });

  it.each(RUNTIME_PREFERENCE_CASES)('requests the runtime of the saved preference: $name (#5462)', async ({ provider, runtimeMode, chatEnabled, providerRuntime, mode, driver }) => {
    mocks.getDurableConfig.mockResolvedValue({ id: 'disp', name: 'Dispatcher', orchestrator: provider, runtimeMode });
    const registration = { projectPath: DISPATCHER_PATH, orchestrator: provider, runtime: 'pty' };
    mocks.registryGet.mockImplementation(() => running ? registration : undefined);
    const req = { callerId: 'disp', targetId: 'disp', targetName: 'Dispatcher' };
    mocks.chatMode = false;
    expect((await wakeDispatcher(req)).isError).toBeFalsy();
    mocks.chatMode = chatEnabled;
    mocks.providerRuntime = providerRuntime;
    await wakeDispatcher(req, { refreshRuntime: true });
    expect(mocks.resolveChatDriver).toHaveBeenLastCalledWith(provider, driver);
    // The idle terminal session only moves when Chat is now wanted.
    expect(system.killAgent.mock.calls.map((call) => call[2])).toEqual(mode === 'chat' ? [provider] : []);
  });

  it('a settings change never starts an asleep controller (#5660)', async () => {
    const req = { callerId: 'disp', targetId: 'disp', targetName: 'Dispatcher' };
    for (const chat of [false, true]) {
      mocks.chatMode = chat;
      expect((await wakeDispatcher(req, { refreshRuntime: true })).isError).toBeFalsy();
    }
    expect(system.spawnAgent).not.toHaveBeenCalled();
    expect(system.killAgent).not.toHaveBeenCalled();
    // Real demand still wakes it.
    await wakeDispatcher(req);
    expect(system.spawnAgent).toHaveBeenCalledTimes(1);
  });

  it('does not restart a controller that has accepted work when Chat changes', async () => {
    const registration = { projectPath: DISPATCHER_PATH, orchestrator: 'claude-code', runtime: 'pty' };
    mocks.registryGet.mockImplementation(() => running ? registration : undefined);
    const req = { callerId: 'disp', targetId: 'disp', targetName: 'Dispatcher' };
    await wakeDispatcher(req);
    await deliverToDispatcher(request());
    await wakeDispatcher(req, { refreshRuntime: true });
    expect(system.killAgent).not.toHaveBeenCalled();
    expect(system.spawnAgent).toHaveBeenCalledTimes(1);
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('holds a message until the idle controller has moved into Chat', async () => {
    let registration: { projectPath: string; orchestrator: string; runtime: string } | undefined;
    mocks.chatMode = false;
    mocks.registryGet.mockImplementation(() => registration);
    system.spawnAgent.mockImplementation(async () => {
      running = true;
      registration = { projectPath: DISPATCHER_PATH, orchestrator: 'claude-code', runtime: mocks.chatMode ? 'chat' : 'pty' };
    });
    const req = { callerId: 'disp', targetId: 'disp', targetName: 'Dispatcher' };
    await wakeDispatcher(req);
    let finishStop!: () => void;
    system.killAgent.mockImplementation(() => new Promise<void>((resolve) => {
      finishStop = () => { running = false; registration = undefined; resolve(); };
    }));
    mocks.chatMode = true;
    const refresh = wakeDispatcher(req, { refreshRuntime: true });
    await vi.waitFor(() => expect(system.killAgent).toHaveBeenCalled());
    const delivery = deliverToDispatcher(request());
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    finishStop();
    await refresh;
    await expect(delivery).resolves.toEqual({ delivered: true, woke: false, delivery: 'prompt' });
    expect(registration?.runtime).toBe('chat');
    expect(system.spawnAgent).toHaveBeenCalledTimes(2);
    expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith(request().text, expect.objectContaining({ routed: request().routed }));
  });

  it('does not churn an untouched controller after a terminal fallback', async () => {
    const registration = { projectPath: DISPATCHER_PATH, orchestrator: 'claude-code', runtime: 'pty' };
    mocks.registryGet.mockImplementation(() => running ? registration : undefined);
    const req = { callerId: 'disp', targetId: 'disp', targetName: 'Dispatcher' };
    await wakeDispatcher(req); // Chat requested, terminal actually chosen.
    await wakeDispatcher(req, { refreshRuntime: true });
    await wakeDispatcher(req, { refreshRuntime: true });
    expect(system.killAgent).not.toHaveBeenCalled();
    expect(system.spawnAgent).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('preserves direct real-runtime handoff input (arrives during stop preparation: %s)', async (duringStop) => {
    const driver = new FakeChatDriver();
    const runtime = new ChatAgentRuntime({ agentId: 'disp', provider: 'claude-code', driverId: driver.id, cwd: DISPATCHER_PATH, level: 'ask', idleTimeoutMs: 0,
      startSession: () => driver.start({ agentId: 'disp', provider: 'claude-code', cwd: DISPATCHER_PATH, binaryPath: '/fake', level: 'ask' }),
    });
    const registration = { projectPath: DISPATCHER_PATH, orchestrator: 'claude-code', runtime: 'chat' };
    mocks.registryGet.mockImplementation(() => running ? registration : undefined);
    mocks.getAgentRuntime.mockReturnValue(runtime);
    system.spawnAgent.mockImplementation(async () => { running = true; await runtime.start(); });
    const req = { callerId: 'disp', targetId: 'disp', targetName: 'Dispatcher' };
    try {
      await wakeDispatcher(req);
      expect(runtime.hasReceivedInput()).toBe(false);
      // handoff-host/Annex bypass deliverToDispatcher and call this directly.
      if (duringStop) {
        system.killAgent.mockImplementation(async (_id, _dir, _provider, _trigger, opts) => {
          await runtime.sendMessage('handoff offer', { source: 'mcp' });
          opts.beforeStop();
          throw new Error('A touched controller must never reach the stop side effect');
        });
      } else {
        await runtime.sendMessage('handoff offer', { source: 'mcp' });
      }
      mocks.chatMode = false;
      await wakeDispatcher(req, { refreshRuntime: true });
      expect(driver.last.sent).toHaveLength(1);
      expect(system.killAgent).toHaveBeenCalledTimes(duringStop ? 1 : 0);
      expect(system.spawnAgent).toHaveBeenCalledTimes(1);
      expect(driver.last.closed).toBe(false);
    } finally {
      await runtime.stop();
    }
  });

  it('keeps the idle marker when stopping fails so a later setting change can retry', async () => {
    mocks.chatMode = false;
    const registration = { projectPath: DISPATCHER_PATH, orchestrator: 'claude-code', runtime: 'pty' };
    mocks.registryGet.mockImplementation(() => running ? registration : undefined);
    const req = { callerId: 'disp', targetId: 'disp', targetName: 'Dispatcher' };
    await wakeDispatcher(req);
    mocks.chatMode = true;
    system.killAgent.mockRejectedValueOnce(new Error('stop failed'));
    await expect(wakeDispatcher(req, { refreshRuntime: true })).rejects.toThrow('stop failed');
    system.killAgent.mockImplementation(async () => { running = false; });
    await wakeDispatcher(req, { refreshRuntime: true });
    expect(system.killAgent).toHaveBeenCalledTimes(2);
    expect(system.spawnAgent).toHaveBeenCalledTimes(2);
  });

  it('an action (#3042): the Dispatcher’s own subscription wakes it with no grant check', async () => {
    const req = request({ senderId: 'disp', fromAction: true, toolName: 'action', args: { actionId: 'act-1' } });
    await expect(deliverToDispatcher(req)).resolves.toEqual({ delivered: true, woke: true });
    expect(mocks.decideGrant).not.toHaveBeenCalled();
    expect(system.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'disp', mission: req.text }));
  });

  it('an action (#3042): an agent’s action follows that agent’s wake grant, and never parks an Ask first request', async () => {
    mocks.decideGrant.mockReturnValue({ outcome: 'ask' });
    const asked = await deliverToDispatcher(request({ senderId: 'lead', fromAction: true, toolName: 'action', args: { actionId: 'act-1' } }));
    expect(mocks.decideGrant).toHaveBeenCalledWith('lead', 'agent.wake', expect.anything());
    expect(asked).toMatchObject({ delivered: false });
    if (!asked.delivered) expect(asked.text).toContain('waking it asks the user first');
    expect(mocks.askFirst).not.toHaveBeenCalled();
    expect(system.spawnAgent).not.toHaveBeenCalled();
    mocks.decideGrant.mockReturnValue({ outcome: 'refuse' });
    expect(await deliverToDispatcher(request({ senderId: 'lead', fromAction: true }))).toMatchObject({ delivered: false });
    expect(system.spawnAgent).not.toHaveBeenCalled();
  });

  it('scrubs a planted Dispatcher mission in wake-failure logs, keeping the caller error (#1919)', async () => {
    const marker = 'DISPATCHER-WAKE-PRIVATE-1919';
    const { appLog } = await import('../../log-service');
    system.spawnAgent.mockRejectedValue(new Error(`spawn failed: ${marker}`));
    const result = await deliverToDispatcher(request({ text: marker }));
    expect(result).toMatchObject({ delivered: false, text: expect.stringContaining(marker) });
    const log = vi.mocked(appLog).mock.calls.find((c) => c[2] === 'send_message: the Dispatcher could not be woken');
    expect(log?.[3]?.meta?.error).toContain(`<redacted: ${marker.length} chars>`);
    expect(JSON.stringify(log)).not.toContain(marker);
  });

  it('tells the sender clearly when the Dispatcher fails to start', async () => {
    system.spawnAgent.mockRejectedValue(new Error('claude CLI not found'));
    const result = await deliverToDispatcher(request());
    expect(result.delivered).toBe(false);
    if (result.delivered) return;
    expect(result.text).toContain('Dispatcher is asleep and could not be started, so the message was not delivered.');
    expect(result.text).toContain('claude CLI not found');
    expect(mocks.broadcast).toHaveBeenCalledWith(IPC.AGENT.AGENT_WAKE_FAILED, 'disp', 'claude CLI not found');
  });

  it('says so when the Dispatcher\'s record is missing', async () => {
    mocks.getDurableConfig.mockResolvedValue(null);
    const result = await deliverToDispatcher(request());
    expect(result).toMatchObject({ delivered: false });
    if (!result.delivered) expect(result.text).toContain('could not be started');
  });

  it('wakes nothing for a sender whose permission to wake it is off', async () => {
    mocks.decideGrant.mockReturnValue({ outcome: 'refuse', reason: 'no_grant' });
    const result = await deliverToDispatcher(request());
    expect(result).toMatchObject({ delivered: false });
    if (!result.delivered) expect(result.text).toContain('you don\'t have the Clubhouse permission to wake it (agent.wake on the Dispatcher)');
    expect(system.spawnAgent).not.toHaveBeenCalled();
  });

  it('asks the user first when the permission is Ask first, and wakes once they allow the call', async () => {
    mocks.decideGrant.mockReturnValue({ outcome: 'ask', grant: { action: 'agent.wake', target: { kind: 'connected', onlyDispatcher: true }, mode: 'ask' } });
    mocks.askFirst.mockResolvedValueOnce({ kind: 'asked', text: 'Not done yet: this needs the user\'s approval.' });
    const req = request();
    const asked = await deliverToDispatcher(req);
    expect(asked).toEqual({ delivered: false, text: 'Dispatcher is asleep, so the message was not delivered. Not done yet: this needs the user\'s approval.' });
    expect(mocks.askFirst).toHaveBeenCalledWith('sender', req.toolName, req.args, [{ action: 'agent.wake', where: 'the Dispatcher' }]);
    expect(system.spawnAgent).not.toHaveBeenCalled();

    mocks.askFirst.mockResolvedValueOnce({ kind: 'approved' });
    await expect(deliverToDispatcher(req)).resolves.toEqual({ delivered: true, woke: true });
    expect(system.spawnAgent).toHaveBeenCalledTimes(1);
  });

  it('wakes nothing while the Dispatcher is turned off', async () => {
    mocks.dispatcherEnabled = false;
    const result = await deliverToDispatcher(request());
    expect(result).toMatchObject({ delivered: false });
    if (!result.delivered) expect(result.text).toContain('turned off');
    expect(system.spawnAgent).not.toHaveBeenCalled();
  });

  it('waits for a Dispatcher that is shutting down, then wakes a new session for the message', async () => {
    running = true;
    system.isAgentStopping.mockImplementation(() => running);
    system.waitForAgentStopped.mockImplementation(async () => { running = false; return true; });
    await expect(deliverToDispatcher(request())).resolves.toEqual({ delivered: true, woke: true });
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(system.spawnAgent).toHaveBeenCalledTimes(1);
  });

  it('reports a Dispatcher still shutting down as undelivered', async () => {
    running = true;
    system.isAgentStopping.mockReturnValue(true);
    system.waitForAgentStopped.mockResolvedValue(false);
    const result = await deliverToDispatcher(request());
    expect(result).toMatchObject({ delivered: false });
    if (!result.delivered) expect(result.text).toContain('shutting down right now');
  });

  it('delivers a second message that arrives during the wake to the woken session', async () => {
    let finishSpawn!: () => void;
    system.spawnAgent.mockImplementation(() => new Promise<void>((resolve) => { finishSpawn = () => { running = true; resolve(); }; }));
    const first = deliverToDispatcher(request());
    const second = deliverToDispatcher(request({ taskId: 't2', text: 'second' }));
    await vi.waitFor(() => expect(system.spawnAgent).toHaveBeenCalled());
    finishSpawn();
    await expect(first).resolves.toEqual({ delivered: true, woke: true });
    await expect(second).resolves.toEqual({ delivered: true, woke: false, delivery: 'prompt' });
    expect(system.spawnAgent).toHaveBeenCalledTimes(1);
    expect(mocks.sendMessage).toHaveBeenCalledWith('second', expect.objectContaining({ taskId: 't2' }));
  });

  it('a failed delivery doesn\'t hold up the next one', async () => {
    running = true;
    mocks.sendMessage.mockRejectedValueOnce(new Error('pipe closed'));
    await expect(deliverToDispatcher(request())).rejects.toThrow('pipe closed');
    await expect(deliverToDispatcher(request())).resolves.toEqual({ delivered: true, woke: false, delivery: 'prompt' });
  });

  it('get_status tells each sender what a message would do', () => {
    mocks.decideGrant.mockReturnValue({ outcome: 'allow' });
    expect(sleepingDispatcherHint('sender')).toContain('send_message wakes it');
    mocks.decideGrant.mockReturnValue({ outcome: 'ask' });
    expect(sleepingDispatcherHint('sender')).toContain('asks the user');
    mocks.decideGrant.mockReturnValue({ outcome: 'refuse' });
    expect(sleepingDispatcherHint('sender')).toContain('don\'t have the Clubhouse permission to wake it');
  });

  it('wakes an asleep controller idle before sending when wakeBeforeSend is set, preserving source voice and returning messageId (#5929)', async () => {
    system.spawnAgent.mockImplementationOnce(async () => { running = true; });
    mocks.sendMessage.mockResolvedValueOnce({ delivery: 'prompt', messageId: 'msg-voice-wake' });
    const result = await deliverToDispatcher(request({
      senderId: 'disp',
      text: 'Check build status',
      wakeBeforeSend: true,
      messageOptions: { source: 'voice', delivery: 'auto' },
    }));
    expect(system.spawnAgent).toHaveBeenCalledTimes(1);
    expect(system.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'disp', mission: undefined }));
    expect(mocks.sendMessage).toHaveBeenCalledWith('Check build status', expect.objectContaining({ source: 'voice', delivery: 'auto' }));
    expect(result).toEqual({ delivered: true, woke: true, delivery: 'prompt', messageId: 'msg-voice-wake' });
  });

  it('refuses an idle wake on wakeBeforeSend when messageOptions.stillAllowed throws (revoked paired device) (#5929)', async () => {
    const revoked = vi.fn(() => { throw new Error('Device was revoked'); });
    const result = await deliverToDispatcher(request({
      senderId: 'disp',
      text: 'Check build status',
      wakeBeforeSend: true,
      messageOptions: { source: 'voice', delivery: 'auto', stillAllowed: revoked },
    }));
    expect(revoked).toHaveBeenCalledTimes(1);
    expect(system.spawnAgent).not.toHaveBeenCalled();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(result).toMatchObject({ delivered: false });
  });
});
