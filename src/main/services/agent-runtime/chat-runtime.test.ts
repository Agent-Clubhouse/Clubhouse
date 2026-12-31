import { app } from 'electron';
import { CodexChatEventMapper } from '../../orchestrators/adapters/codex-chat-events';
import { boundChatEvent } from '../annex-chat-bounds';
import { buildChatPage } from '../annex-chat-pages';
import { annexChatTail } from '../annex-chat-tail';
import { UnknownFederationInputAncestryError, federationTurnInputs, federationAncestryKnown, requireKnownFederationTurnInputs, startFederationTurnTracking, withFederationInput, withFederationInputs } from '../dispatcher-federation-context';
import * as localCausalWork from '../dispatcher-federation-local-work';
import type { FederatedRequest } from '../../../shared/dispatcher-federation-requests';
import { describe, it, expect, vi, beforeEach, afterEach, afterAll, onTestFinished } from 'vitest';
import { chatControls } from '../mobile-control';
import type { ChatEvent, ChatEventDraft, ChatCapabilities, ChatSendReceipt, ChatDriverSendOptions, ChatTurnInputReceipt, ContentBlock, MessageDelivery } from '../../../shared/chat';
import { ChatNonAdmissionError, DELIVERY_UNKNOWN_COMMIT_TIMEOUT_MS } from '../../../shared/chat';
import { MINIMAL_CHAT_CAPABILITIES } from '../../../shared/chat';

const transcript: ChatEvent[] = [];
const mediaRoot = vi.hoisted(() => {
  const fs = require('fs') as typeof import('fs'); const os = require('os') as typeof import('os'); const path = require('path') as typeof import('path');
  return fs.mkdtempSync(path.join(os.tmpdir(), 'chat-runtime-media-'));
});
vi.mock('./chat-transcript', () => ({
  chatTranscriptRoot: () => `${mediaRoot}/preservation`,
  agentMediaDir: (agentId: string) => `${mediaRoot}/${agentId}/media`,
  appendChatEvent: vi.fn(async (e: ChatEvent) => { transcript.push(e); }),
  readChatTranscript: vi.fn(async (_agentId: string, opts: { sessionId?: string; afterSeq?: number; tail?: number } = {}) => {
    let events = opts.sessionId ? transcript.filter((e) => e.sessionId === opts.sessionId) : [...transcript];
    if (opts.afterSeq !== undefined) events = events.filter((e) => e.seq > opts.afterSeq!);
    return opts.tail ? events.slice(-opts.tail) : events;
  }),
}));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
const broadcasts = vi.hoisted(() => ({ calls: [] as unknown[][] }));
type DeliveryUnknownInput = { agentId: string; sessionId: string; messageIds: readonly string[]; attemptId?: string };
/** The delivery-unknown ledger's persist: every call recorded; commits by default, or as a test sets it. */
const deliveryUnknown = vi.hoisted(() => ({
  calls: [] as DeliveryUnknownInput[],
  persist: undefined as ((input: DeliveryUnknownInput) => Promise<{ durable: true; messageIds: string[] }>) | undefined,
}));
vi.mock('./delivery-unknown-ledger', () => ({
  persistDeliveryUnknown: async (input: DeliveryUnknownInput) => {
    deliveryUnknown.calls.push(input);
    return deliveryUnknown.persist ? deliveryUnknown.persist(input) : { durable: true, messageIds: [...input.messageIds] };
  },
}));
vi.mock('../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: (...args: unknown[]) => { broadcasts.calls.push(args); } }));

import { readChatTranscript } from './chat-transcript';
import { ChatAgentRuntime, ChatInputOutcomeUnknownError, ChatStartCancelledError } from './chat-runtime';
import { appendChatEvent } from './chat-transcript';
import { FakeChatDriver } from './fake-chat-driver';
import { setManualCompactionObserver } from '../../telemetry/context-telemetry';
import { ClaudeChatDriver } from '../../chat/claude/driver';
import { ScriptedClaudeTransport } from '../../chat/claude/__tests__/scripted-claude-transport';
import { registerConcealedTools } from './concealed-tools';
import { registerChatRuntime, unregisterChatRuntime, clearChatRuntimes, isChatAgent } from './index';
import { onChatEvent, removeAllChatEventListeners } from './chat-event-bus';
import { _forgetSentPermissionsForTest, isIncompletePermission } from '../annex-chat-bounds';
import * as permissionQueue from '../annex-permission-queue';
import { agentRegistry } from '../agent-registry';
import { accessLevelOf } from '../../../shared/orchestration-policy';
import { chatSessionFoldOf } from '../../../shared/chat/session-folds';
import { appLog } from '../log-service';
import { takeNextStartNotices } from './stale-session';
import { closeAgentWork, closeLaunches, hasAgentWorkInFlight, reopenLaunches } from '../launch-gate';
import { ActionsEngine, type EngineState } from '../actions/engine';
import { createStepRunner } from '../actions/steps';
import { deliverHelperUpdate, _resetHelperDeliveryForTesting } from '../clubhouse-mcp/tools/helper-delivery';
import type { Action, ActionRun } from '../../../shared/actions';

/** Let queued microtasks and the runtime's emit chain settle. */
async function flush(times = 10): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((r) => setImmediate(r));
}

function types(): string[] {
  return transcript.map((e) => e.type);
}

function makeRuntime(driver: FakeChatDriver, extra: Partial<ConstructorParameters<typeof ChatAgentRuntime>[0]> = {}) {
  let n = 0;
  const onEnded = vi.fn();
  const runtime = new ChatAgentRuntime({
    agentId: 'agent-1',
    provider: 'claude-code',
    driverId: driver.id,
    cwd: '/repo',
    level: 'ask',
    idleTimeoutMs: 0,
    startSession: (resumeId) => driver.start({
      agentId: 'agent-1', provider: 'claude-code', cwd: '/repo', binaryPath: '/bin/claude', level: 'ask', resumeNativeSessionId: resumeId,
    }),
    newId: () => `id-${++n}`,
    now: () => 1000,
    onEnded,
    ...extra,
  });
  return { runtime, onEnded };
}

const STEERLESS: ChatCapabilities = { ...MINIMAL_CHAT_CAPABILITIES, steer: false, queue: 'client', interrupt: true };

describe('ordinary Claude queue evidence', () => {
  const parent = { id: 'synthetic-queued-parent', cause: { rootId: 'synthetic-queued-root', depth: 1 } } as FederatedRequest;
  async function ordinaryClaude() {
    const driver = new FakeChatDriver('claude_stream_json', 'claude-code', { ...MINIMAL_CHAT_CAPABILITIES, steer: true, queue: 'native', interrupt: true });
    const inputIds: string[] = [];
    let receive: ((receipt: ChatTurnInputReceipt) => void) | undefined;
    const { runtime } = makeRuntime(driver, { now: Date.now, startSession: async () => {
      const session = await driver.start({ agentId: 'agent-1', provider: 'claude-code', cwd: '/synthetic', binaryPath: 'synthetic-claude', level: 'ask' });
      Object.assign(session, {
        onTurnInputReceipt: (listener: (receipt: ChatTurnInputReceipt) => void) => { receive = listener; return () => { receive = undefined; }; },
        send: async (content: ContentBlock[], delivery: MessageDelivery, beforeInput?: () => void, options?: ChatDriverSendOptions) => {
          beforeInput?.(); inputIds.push(options?.inputId ?? 'synthetic-no-receipt-support');
          driver.last.sent.push({ content, delivery });
          // Accepted streamed input need not produce a separately observed turn.
          return delivery;
        },
      });
      return session;
    } });
    const tracking = startFederationTurnTracking(runtime.agentId);
    const activation = vi.spyOn(localCausalWork, 'activateLocalCausalInput').mockResolvedValue(async () => {});
    await runtime.start();
    return { driver, runtime, inputIds, receipt: (turnId: string, ids: string[]) => receive?.({ turnId, inputIds: ids }),
      async cleanup() { await runtime.stop(); tracking(); activation.mockRestore(); } };
  }

  async function queuedHistory(test: Awaited<ReturnType<typeof ordinaryClaude>>, foreignOutstanding = false) {
    if (foreignOutstanding) await Promise.all([
      withFederationInput({ ...parent, id: 'synthetic-unmatched-parent' }, () => test.runtime.sendMessage('synthetic first accepted notice', { source: 'mcp' })),
      test.runtime.sendMessage('synthetic second accepted notice', { source: 'mcp' }),
    ]);
    else {
      await test.runtime.sendMessage('synthetic first accepted notice', { source: 'mcp' });
      await test.runtime.sendMessage('synthetic second accepted notice', { source: 'mcp' });
    }
    const queued = [];
    for (let index = 0; index < 4; index++) queued.push(await withFederationInput(parent, () => test.runtime.sendMessage(`synthetic waiting update ${index}`, { source: 'mcp', delivery: 'queued', clientQueue: true })));
    expect(new Set(queued.map(input => input.messageId)).size).toBe(1);
    expect(test.driver.last.sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(9 * 60_000); await flush();
    expect(test.driver.last.sent).toHaveLength(2);
    expect(test.runtime.getState()).toBe('idle');
    expect(test.runtime.getQueueState().queuedMessageIds).toEqual([queued[0].messageId]);
    test.driver.last.emit({ type: 'turn_started', turnId: 'synthetic-cli-opened', data: { trigger: 'queued' } }); await flush();
    expect(test.driver.last.sent).toHaveLength(2);
  }

  it('releases a long-held queue when the CLI names the accepted input carried by its own turn', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const test = await ordinaryClaude();
    try {
      await queuedHistory(test);
      test.receipt('synthetic-cli-opened', [...test.inputIds]); await flush();
      test.driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-cli-opened', data: { stopReason: 'end_turn' } }); await flush();
      expect(test.driver.last.sent).toHaveLength(3);
      test.driver.last.emit({ type: 'turn_started', turnId: 'synthetic-delivered-updates', data: { trigger: 'prompt' } });
      test.driver.last.emit({ type: 'tool_call', turnId: 'synthetic-delivered-updates', data: { toolCallId: 'synthetic-authority-tool', kind: 'other', title: 'Synthetic authority operation', status: 'in_progress' } }); await flush();
      expect(requireKnownFederationTurnInputs(test.runtime.agentId).map(input => input.id)).toEqual(Array(4).fill(parent.id));
      expect(test.runtime.getQueueState().queuedMessageIds).toEqual([]);
    } finally { await test.cleanup(); vi.useRealTimers(); }
  });

  it.each([false, true])('keeps unmatched input unknown but admits a later independently receipted turn (older foreign input: %s)', async (foreignOutstanding) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const test = await ordinaryClaude();
    try {
      await queuedHistory(test, foreignOutstanding);
      test.driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-cli-opened', data: { stopReason: 'end_turn' } }); await flush();
      expect(test.driver.last.sent).toHaveLength(3);
      test.driver.last.emit({ type: 'turn_started', turnId: 'synthetic-new-input-turn', data: { trigger: 'prompt' } });
      test.driver.last.emit({ type: 'tool_call', turnId: 'synthetic-new-input-turn', data: { toolCallId: 'synthetic-refused-tool', kind: 'other', title: 'Synthetic authority operation', status: 'in_progress' } }); await flush();
      expect(() => requireKnownFederationTurnInputs(test.runtime.agentId)).toThrow('Causal input ancestry is unknown');
      test.receipt('synthetic-new-input-turn', [test.inputIds[2]]); await flush();
      test.driver.last.emit({ type: 'tool_call', turnId: 'synthetic-new-input-turn', data: { toolCallId: 'synthetic-proven-tool', kind: 'other', title: 'Synthetic authority operation', status: 'in_progress' } }); await flush();
      if (foreignOutstanding) expect(() => requireKnownFederationTurnInputs(test.runtime.agentId)).toThrow('Causal input ancestry is unknown');
      else expect(requireKnownFederationTurnInputs(test.runtime.agentId).map(input => input.id)).toEqual(Array(4).fill(parent.id));
      test.driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-new-input-turn', data: { stopReason: 'end_turn' } }); await flush();
      if (foreignOutstanding) expect(federationAncestryKnown(test.runtime.agentId)).toBe(false);
      // The old reservations were never identified or retired by that receipt.
      const held = await test.runtime.takeQueueForRestart(); expect(held.unknownMessageIds).toHaveLength(1);
      test.runtime.restoreTakenQueueAfterRestartDecline(held); test.runtime.setRecoveryHold(false);
      await withFederationInput({ ...parent, id: 'synthetic-later-unproven-parent' }, () => test.runtime.sendMessage('synthetic unproven follow-up', { source: 'mcp', delivery: 'prompt' }));
      test.driver.last.emit({ type: 'turn_started', turnId: 'synthetic-still-unproven', data: { trigger: 'prompt' } }); await flush();
      expect(() => requireKnownFederationTurnInputs(test.runtime.agentId)).toThrow('Causal input ancestry is unknown');
    } finally { await test.cleanup(); vi.useRealTimers(); }
  });

  it.each([false, true])('checks background-turn message and helper authority without receipts (earlier foreign input: %s)', async (foreign) => {
    const test = await ordinaryClaude(); const childDriver = new FakeChatDriver(); const { runtime: child } = makeRuntime(childDriver, { agentId: 'synthetic-child' });
    let helperStarted = false;
    try {
      await child.start();
      await Promise.all([foreign ? withFederationInput(parent, () => test.runtime.sendMessage('synthetic earlier input one', { source: 'mcp' })) : test.runtime.sendMessage('synthetic earlier input one', { source: 'mcp' }), test.runtime.sendMessage('synthetic earlier input two', { source: 'mcp' })]);
      test.driver.last.emit({ type: 'turn_started', turnId: 'synthetic-shared-turn', data: { trigger: 'prompt' } });
      test.driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-shared-turn', data: { stopReason: 'end_turn' } }); await flush();
      test.driver.last.emit({ type: 'turn_started', turnId: 'synthetic-background-turn', data: { trigger: 'queued' } });
      test.driver.last.emit({ type: 'tool_call', turnId: 'synthetic-background-turn', data: { toolCallId: 'synthetic-background-message', kind: 'other', title: 'send_message', status: 'in_progress' } }); await flush();
      const send = () => localCausalWork.withLocalCausalCall(test.runtime.agentId, {}, () => withFederationInputs(localCausalWork.localCallInputs(), () => child.sendMessage('synthetic background result', { source: 'mcp' })));
      const startHelper = () => localCausalWork.withLocalCausalCall(test.runtime.agentId, {}, () => { localCausalWork.localCallInputs(); helperStarted = true; });
      expect(test.runtime.getTurnInputs()).toEqual([]);
      if (foreign) {
        await expect(Promise.resolve().then(send)).rejects.toThrow('Causal input ancestry is unknown'); expect(startHelper).toThrow('Causal input ancestry is unknown');
        expect(childDriver.last.sent).toEqual([]); expect(helperStarted).toBe(false);
      } else {
        await send(); startHelper(); expect(childDriver.last.sent).toHaveLength(1); expect(helperStarted).toBe(true); expect(requireKnownFederationTurnInputs(test.runtime.agentId)).toEqual([]);
      }
    } finally { await child.stop(); await test.cleanup(); }
  });
});

describe('consumption receipts under ChatAgentRuntime', () => {
  const parent = { id: 'synthetic-receipt-parent', cause: { rootId: 'synthetic-root', depth: 1 } } as FederatedRequest;
  async function setupReceipts() {
    const transport = new ScriptedClaudeTransport();
    const driver = new ClaudeChatDriver({ createTransport: () => transport });
    const { runtime } = makeRuntime(new FakeChatDriver(), {
      driverId: driver.id,
      startSession: () => driver.start({ agentId: 'agent-1', provider: 'claude-code', cwd: '/synthetic', binaryPath: 'synthetic-claude', level: 'ask' }),
    });
    const stop = startFederationTurnTracking(runtime.agentId);
    const activation = vi.spyOn(localCausalWork, 'activateLocalCausalInput').mockResolvedValue(async () => {});
    await runtime.start();
    const overlap = () => {
      let entered = 0; let release!: () => void;
      const bothPrepared = new Promise<void>(resolve => { release = resolve; });
      onTestFinished(release);
      activation.mockImplementation(async () => {
        if (++entered === 2) release();
        await bothPrepared;
        return async () => {};
      });
    };
    return { runtime, transport, overlap, cleanup: async () => { await runtime.stop(); stop(); activation.mockRestore(); } };
  }

  it.each([false, true])('keeps one ordinary input known without receipts, including a tool before the first frame (foreign: %s)', async (foreign) => {
    const { runtime, transport, cleanup } = await setupReceipts();
    try {
      const sending = () => runtime.sendMessage('synthetic single input', { source: 'user' });
      const next = await (foreign ? withFederationInput(parent, sending) : sending());
      await flush();
      expect(runtime.getTurnInputs().map(input => input.messageId)).toEqual([next.messageId]);
      expect(requireKnownFederationTurnInputs(runtime.agentId).map(input => input.id)).toEqual(foreign ? ['synthetic-receipt-parent'] : []);
      transport.tool('synthetic-tool', 'Read', { file_path: '/synthetic/file' });
      await flush();
      expect(requireKnownFederationTurnInputs(runtime.agentId).map(input => input.id)).toEqual(foreign ? ['synthetic-receipt-parent'] : []);
      expect(runtime.getTurnInputs().map(input => input.messageId)).toEqual([next.messageId]);
      transport.answer('synthetic no-receipt answer'); await flush();
      expect(runtime.getState()).toBe('idle');
    } finally { await cleanup(); }
  });

  it.each([false, true])('resolves a burst only from later complete consumption evidence (foreign: %s)', async (foreign) => {
    const { runtime, transport, overlap, cleanup } = await setupReceipts();
    try {
      overlap();
      const sendFirst = () => runtime.sendMessage('synthetic first', { source: 'mcp' });
      const [first, second] = await Promise.all([
        foreign ? withFederationInput(parent, sendFirst) : sendFirst(),
        runtime.sendMessage('synthetic second', { source: 'mcp' }),
      ]);
      await flush();
      const [one, two] = transport.sent.map(input => input.uuid!);
      expect(one).toMatch(/^[a-f0-9-]{36}$/);
      expect(two).not.toBe(one);
      expect(runtime.getTurnInputs()).toEqual([]);
      if (foreign) expect(() => requireKnownFederationTurnInputs(runtime.agentId)).toThrow('Causal input ancestry is unknown');
      else expect(requireKnownFederationTurnInputs(runtime.agentId)).toEqual([]);
      transport.emit({ kind: 'input_receipt', inputIds: [one] }); await flush();
      expect(runtime.getTurnInputs()).toEqual([]);
      if (foreign) expect(federationAncestryKnown(runtime.agentId)).toBe(false);
      else expect(requireKnownFederationTurnInputs(runtime.agentId)).toEqual([]);
      transport.emit({ kind: 'input_receipt', inputIds: [one, two] }); await flush();
      expect(runtime.getTurnInputs().map(input => input.messageId)).toEqual([first.messageId, second.messageId]);
      expect(requireKnownFederationTurnInputs(runtime.agentId).map(input => input.id)).toEqual(foreign ? ['synthetic-receipt-parent'] : []);
      transport.answer('synthetic answer'); await flush();
      const later = await withFederationInput({ ...parent, id: 'synthetic-later-parent' }, () => runtime.sendMessage('synthetic later', { source: 'mcp' }));
      await flush();
      if (foreign) { expect(() => requireKnownFederationTurnInputs(runtime.agentId)).toThrow('Causal input ancestry is unknown'); expect(runtime.getTurnInputs()).toEqual([]); }
      else { expect(requireKnownFederationTurnInputs(runtime.agentId).map(input => input.id)).toEqual(['synthetic-later-parent']); expect(runtime.getTurnInputs().map(input => input.messageId)).toEqual([later.messageId]); }
      transport.emit({ kind: 'input_receipt', inputIds: [transport.sent[2].uuid!] }); await flush();
      expect(runtime.getTurnInputs().map(input => input.messageId)).toEqual([later.messageId]);
      expect(requireKnownFederationTurnInputs(runtime.agentId).map(input => input.id)).toEqual(['synthetic-later-parent']);
      const publicText = JSON.stringify(transcript);
      expect(publicText).not.toContain(one); expect(publicText).not.toContain(two);
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(one);
    } finally { await cleanup(); }
  });

  it('keeps a foreign burst fenced when no receipt ever arrives', async () => {
    const { runtime, transport, overlap, cleanup } = await setupReceipts();
    try {
      overlap();
      await Promise.all([
        withFederationInput(parent, () => runtime.sendMessage('synthetic foreign', { source: 'mcp' })),
        runtime.sendMessage('synthetic local', { source: 'mcp' }),
      ]);
      await flush();
      transport.tool('synthetic-tool', 'Read', { file_path: '/synthetic/file' }); await flush();
      expect(runtime.getTurnInputs()).toEqual([]);
      expect(() => requireKnownFederationTurnInputs(runtime.agentId)).toThrow('Causal input ancestry is unknown');
      transport.answer('synthetic answer'); await flush();
      await runtime.sendMessage('synthetic unrelated follow-up', { source: 'user' }); await flush();
      expect(federationAncestryKnown(runtime.agentId)).toBe(false);
    } finally { await cleanup(); }
  });

  it.each([false, true].flatMap(foreign => ['same-turn', 'next-turn', 'never'].map(order => ({ foreign, order }))))('keeps accepted steers provisional until consumption (%o)', async ({ foreign, order }) => {
    const { runtime, transport, cleanup } = await setupReceipts();
    try {
      await runtime.sendMessage('synthetic base prompt', { source: 'user' }); await flush();
      const base = transport.sent[0].uuid!;
      const send = () => runtime.sendMessage('synthetic provisional steer', { source: 'mcp' });
      await (foreign ? withFederationInput(parent, send) : send()); await flush();
      const steer = transport.sent[1].uuid!;
      transport.emit({ kind: 'input_receipt', inputIds: [base] }); await flush();
      expect(federationAncestryKnown(runtime.agentId)).toBe(true);
      expect(requireKnownFederationTurnInputs(runtime.agentId).map(input => input.id)).toEqual(foreign ? ['synthetic-receipt-parent'] : []);
      if (order === 'same-turn') transport.emit({ kind: 'input_receipt', inputIds: [base, steer] });
      await flush();
      transport.answer('synthetic base answer'); await flush();
      if (order === 'next-turn') {
        transport.emit({ kind: 'input_receipt', inputIds: [steer] }); await flush();
        expect(runtime.getTurnInputs().map(input => input.source)).toEqual(['mcp']);
      }
      expect(federationAncestryKnown(runtime.agentId)).toBe(true);
      expect(requireKnownFederationTurnInputs(runtime.agentId).map(input => input.id)).toEqual(foreign ? ['synthetic-receipt-parent'] : []);
    } finally { await cleanup(); }
  });

  it.each([false, true])('marks a receipt that contradicts ordinary attribution unknown without tainting a later ordinary turn (foreign: %s)', async (foreign) => {
    const { runtime, transport, cleanup } = await setupReceipts();
    try {
      await runtime.sendMessage('synthetic ordinary first', { source: 'user' }); await flush();
      const sending = () => runtime.sendMessage('synthetic ordinary steer', { source: 'mcp' });
      await (foreign ? withFederationInput(parent, sending) : sending()); await flush();
      expect(runtime.getTurnInputs()).toHaveLength(2);
      expect(federationAncestryKnown(runtime.agentId)).toBe(true);
      // The ordinary turn already carried the first input. A claimed full
      // list omitting it disagrees with that positive attribution.
      transport.emit({ kind: 'input_receipt', inputIds: [transport.sent[1].uuid!] }); await flush();
      expect(runtime.getTurnInputs()).toEqual([]);
      if (foreign) expect(() => requireKnownFederationTurnInputs(runtime.agentId)).toThrow('Causal input ancestry is unknown');
      else expect(requireKnownFederationTurnInputs(runtime.agentId)).toEqual([]);
      transport.answer('synthetic answer'); await flush();
      const later = await runtime.sendMessage('synthetic later ordinary input', { source: 'user' }); await flush();
      expect(runtime.getTurnInputs().map(input => input.messageId)).toEqual([later.messageId]);
      expect(requireKnownFederationTurnInputs(runtime.agentId).map(input => input.id)).toEqual(foreign ? ['synthetic-receipt-parent'] : []);
    } finally { await cleanup(); }
  });

  it('stops waiting for a completed Claude steer without granting receipt ownership', async () => {
    const { runtime, transport, cleanup } = await setupReceipts();
    try {
      await runtime.sendMessage('synthetic local prompt', { source: 'user' }); await flush();
      await withFederationInput(parent, () => runtime.sendMessage('synthetic unnamed steer', { source: 'mcp' }));
      transport.answer('synthetic completed turn'); await flush();
      expect(runtime.getRestartNoticeSnapshot().messagesWaiting).toBe(0);
      expect(requireKnownFederationTurnInputs(runtime.agentId).map(input => input.id)).toContain(parent.id);
      const custody = await runtime.takeQueueForRestart({ automatic: true }); expect(custody.unknownMessageIds).toEqual([]);
    } finally { await cleanup(); }
  });

  it('does not use an old turn receipt to identify a later turn', async () => {
    const { runtime, transport, cleanup } = await setupReceipts();
    try {
      await withFederationInput(parent, () => runtime.sendMessage('synthetic old input', { source: 'mcp' }));
      await flush();
      const old = transport.sent[0].uuid!;
      transport.emit({ kind: 'input_receipt', inputIds: [old] }); await flush();
      expect(federationAncestryKnown(runtime.agentId)).toBe(true);
      transport.answer('synthetic old answer'); await flush();
      await runtime.sendMessage('synthetic newer input', { source: 'user' }); await flush();
      transport.emit({ kind: 'input_receipt', inputIds: [old] }); await flush();
      expect(runtime.getTurnInputs()).toEqual([]);
      expect(() => requireKnownFederationTurnInputs(runtime.agentId)).toThrow('Causal input ancestry is unknown');
      // The invalid receipt disqualifies this turn even if another frame
      // later supplies a plausible new list.
      transport.emit({ kind: 'input_receipt', inputIds: [transport.sent[1].uuid!] }); await flush();
      expect(federationAncestryKnown(runtime.agentId)).toBe(false);
    } finally { await cleanup(); }
  });

  it.each([false, true].flatMap(foreign => ['prompt', 'queued', 'older'].map(route => ({ foreign, route }))))('handles receipt lists across reported turns (%o)', async ({ foreign, route }) => {
    const { runtime, transport, cleanup } = await setupReceipts();
    try {
      const send = () => runtime.sendMessage('synthetic first input', { source: 'user' });
      await (foreign ? withFederationInput(parent, send) : send()); await flush();
      let id = transport.sent[0].uuid!;
      if (route === 'queued') {
        expect((await runtime.sendMessage('synthetic queued input', { source: 'user', delivery: 'queued' })).delivery).toBe('queued'); await flush(); id = transport.sent[1].uuid!;
      }
      transport.answer('synthetic first result'); await flush();
      if (route === 'queued') { transport.tool('synthetic-observed-tool', 'Read', {}); await flush(); transport.answer('synthetic second result'); await flush(); }
      transport.emit({ kind: 'input_receipt', inputIds: [route === 'older' ? 'synthetic-older-input' : id] }); await flush();
      expect(runtime.getTurnInputs()).toEqual([]);
      for (const tool of ['send_message', 'message_parent', 'start_helper']) {
        transport.tool(`synthetic-${tool}`, tool, {}); await flush();
        if (foreign) expect(() => requireKnownFederationTurnInputs(runtime.agentId)).toThrow('Causal input ancestry is unknown');
        else expect(requireKnownFederationTurnInputs(runtime.agentId)).toEqual([]);
      }
    } finally { await cleanup(); }
  });

  it('reconciles the remaining input after a release check', async () => {
    const { runtime, transport, cleanup } = await setupReceipts(); let allowed = true;
    try {
      await runtime.sendMessage('synthetic active', { source: 'user' }); await flush();
      await withFederationInput(parent, () => runtime.sendMessage('synthetic refused part', { source: 'mcp', delivery: 'queued', clientQueue: true, beforeInput: () => { if (!allowed) throw new Error('synthetic refusal'); } }));
      await runtime.sendMessage('synthetic remaining part', { source: 'mcp', delivery: 'queued', clientQueue: true, beforeInput: () => {} });
      runtime.setRecoveryHold(true); runtime.setRecoveryHold(false);
      vi.mocked(localCausalWork.activateLocalCausalInput).mockImplementationOnce(async () => { allowed = false; return async () => {}; });
      transport.answer('synthetic first result'); await flush();
      expect(transport.sent.map(input => input.text)).toEqual(['synthetic active', 'synthetic remaining part']);
      transport.emit({ kind: 'input_receipt', inputIds: [transport.sent[1].uuid!] }); await flush();
      expect(requireKnownFederationTurnInputs(runtime.agentId)).toEqual([]); expect(runtime.getTurnInputs()).toHaveLength(1);
    } finally { await cleanup(); }
  });
});

describe('generic coalesced submission ownership (#5187)', () => {
  const nativeQueue = { ...MINIMAL_CHAT_CAPABILITIES, steer: true, queue: 'native' as const, interrupt: true };
  const notice = '[Clubhouse] Synthetic approval notification for synthetic-call.';
  const remote = { id: 'synthetic-remote', cause: { rootId: 'synthetic-root', depth: 1 } } as FederatedRequest;

  function expectDelivery(driver: FakeChatDriver, texts: string[], turns: Array<[string, string]>, writes = texts) {
    expect(driver.last.sent.map((item) => item.content)).toEqual(writes.map((text) => [{ type: 'text', text }]));
    const messages = transcript.filter((event) => event.type === 'user_message');
    expect(messages.map((event) => event.data.content)).toEqual(texts.map((text) => [{ type: 'text', text }]));
    expect(new Set(messages.map((event) => event.data.messageId)).size).toBe(texts.length);
    expect(transcript.filter((event) => event.type === 'turn_started' || event.type === 'turn_ended')
      .map((event) => [event.type, event.turnId])).toEqual(turns);
  }

  async function setup(now?: () => number) {
    const driver = new FakeChatDriver('claude_stream_json', 'claude-code', nativeQueue);
    const { runtime } = makeRuntime(driver, now ? { now } : {});
    const stopTracking = startFederationTurnTracking(runtime.agentId);
    let live = true;
    let cancel!: () => void;
    const cancelled = new Promise<{ kind: 'rejected'; error: Error }>((resolve) => {
      cancel = () => resolve({ kind: 'rejected', error: new Error('Synthetic test cleanup cancelled its pending wait') });
    });
    function own<T>(operation: Promise<T>): Observed<T> {
      return Promise.race([observe(operation), cancelled]);
    }
    const releases = new Set<() => void>();
    const restorers = new Set<() => void>();
    const assertLive = () => { if (!live) throw new Error('Synthetic test already finished'); };
    // Provenance is in memory here; no causal checkpoint or approval is replayed.
    const activation = vi.spyOn(localCausalWork, 'activateLocalCausalInput').mockImplementation(async () => {
      assertLive(); return async () => {};
    });
    let closing: Promise<void> | undefined;
    let stopFailed = false;
    let stopFailure: unknown;
    const cleanup = () => {
      if (closing) return closing;
      live = false;
      cancel();
      for (const release of releases) release();
      // Restore shared resources before any await, even if stop later rejects.
      _resetHelperDeliveryForTesting();
      unregisterChatRuntime(runtime.agentId, runtime);
      stopTracking();
      activation.mockRestore();
      for (const restore of restorers) restore();
      // Report a stop failure from the finish hook, without replacing the
      // original assertion/send failure when cleanup runs in a finally block.
      closing = runtime.stop().catch((error: unknown) => { stopFailed = true; stopFailure = error; });
      return closing;
    };
    // Also releases a suspended no-entry test when the runner finishes it.
    onTestFinished(async () => { await cleanup(); if (stopFailed) throw stopFailure; });
    try {
      await valueOf(own(runtime.start()));
      assertLive();
      registerChatRuntime(runtime);
    } catch (error) {
      await cleanup();
      throw error;
    }
    function gate() {
      let resolve!: () => void;
      let released = false;
      const held = new Promise<void>((done) => { resolve = done; });
      const release = () => { if (!released) { released = true; resolve(); } };
      releases.add(release);
      return { release, wait: async () => { await valueOf(own(held)); assertLive(); } };
    }
    return { driver, runtime, activation, gate, cleanup, assertLive, own, cancelled, restoreOnCleanup: (restore: () => void) => { restorers.add(restore); } };
  }

  function holdTurnAppend(test: Awaited<ReturnType<typeof setup>>, type: 'turn_started' | 'turn_ended', turnId: string) {
    const held = test.gate();
    let entered!: () => void;
    const entry = test.own(new Promise<void>((resolve) => { entered = resolve; }));
    const append = vi.mocked(appendChatEvent);
    const original = append.getMockImplementation();
    if (!original) throw new Error('Synthetic transcript append implementation is missing');
    append.mockImplementation(async (event) => {
      test.assertLive();
      if (event.type === type && event.turnId === turnId) { entered(); await held.wait(); }
      test.assertLive();
      await original(event);
    });
    test.restoreOnCleanup(() => { append.mockImplementation(original); });
    return { entry, release: held.release };
  }

  type Observed<T> = Promise<{ kind: 'resolved'; value: T } | { kind: 'rejected'; error: unknown }>;

  // Attach rejection handling at creation, before any wait for barrier entry.
  function observe<T>(operation: Promise<T>): Observed<T> {
    return operation.then((value) => ({ kind: 'resolved' as const, value }), (error: unknown) => ({ kind: 'rejected' as const, error }));
  }

  async function requireEntry<T>(entry: Observed<void>, settled: Observed<T>, label: string, assertLive: () => void, cancelled: Observed<never>) {
    const result = await Promise.race([entry.then((outcome) => outcome.kind === 'resolved' ? { kind: 'entered' as const } : outcome), settled, cancelled]);
    if (result.kind === 'rejected') throw result.error;
    assertLive();
    if (result.kind !== 'entered') throw new Error(`${label} settled without entering its activation barrier`);
  }

  async function valueOf<T>(settled: Observed<T>) {
    const result = await settled;
    if (result.kind === 'rejected') throw result.error;
    return result.value;
  }

  it.each([false, true])('stamps only the exact driver child exit fact before terminal notification (observed: %s)', async (observed) => {
    const { driver, runtime, cleanup } = await setup();
    try {
      Object.assign(driver.last, { hasExited: () => observed });
      const order: string[] = [];
      const facts: Array<true | undefined> = [];
      runtime.onEvent(event => { if (event.type === 'session_ended') {
        order.push('terminal');
        facts.push(event.data.processExitConfirmed);
      } });
      runtime.onExit(() => { order.push('exit'); });
      // Provider fields are not themselves physical process-exit proof.
      driver.last.emit({ type: 'session_ended', data: { reason: 'process_exit', exitCode: 0, processExitConfirmed: true } });
      driver.last.exit(); await flush();
      expect(order).toEqual(['terminal', 'exit']);
      expect(facts).toEqual([observed ? true : undefined]);
    } finally { await cleanup(); }
  });

  it('holds Restart queued input behind an accepted prompt until its observed turn boundary', async () => {
    const { driver, runtime, cleanup } = await setup();
    try {
      const first = await runtime.sendMessage('synthetic first prompt', { source: 'user' });
      const second = await runtime.sendMessage('synthetic held admission', { source: 'user', delivery: 'queued', clientQueue: true, restartQueue: true });
      expect(first.delivery).toBe('prompt');
      expect(second.delivery).toBe('queued');
      expect(driver.last.sent).toEqual([{ content: [{ type: 'text', text: 'synthetic first prompt' }], delivery: 'prompt' }]);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([second.messageId]);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-first-turn', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-first-turn').map(input => input.messageId)).toEqual([first.messageId]);
      expect(driver.last.sent).toHaveLength(1);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([second.messageId]);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-first-turn', data: { stopReason: 'end_turn' } });
      await flush();
      expect(driver.last.sent).toEqual([
        { content: [{ type: 'text', text: 'synthetic first prompt' }], delivery: 'prompt' },
        { content: [{ type: 'text', text: 'synthetic held admission' }], delivery: 'prompt' },
      ]);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-second-turn', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-second-turn').map(input => input.messageId)).toEqual([second.messageId]);
    } finally { await cleanup(); }
  });

  it('keeps ordinary explicit client queue optimization and steering unchanged without Restart admission', async () => {
    const { driver, runtime, cleanup } = await setup();
    try {
      await runtime.sendMessage('synthetic ordinary first', { source: 'user' });
      const second = await runtime.sendMessage('synthetic ordinary queued', { source: 'system', delivery: 'queued', clientQueue: true });
      expect(second.delivery).toBe('prompt');
      expect(driver.last.sent.map(item => item.delivery)).toEqual(['prompt', 'prompt']);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-ordinary-turn', data: { trigger: 'prompt' } }); await flush();
      const steer = await runtime.sendMessage('synthetic ordinary steer', { source: 'user' });
      expect(steer.delivery).toBe('steer');
      expect(driver.last.sent).toEqual([
        { content: [{ type: 'text', text: 'synthetic ordinary first' }], delivery: 'prompt' },
        { content: [{ type: 'text', text: 'synthetic ordinary queued' }], delivery: 'prompt' },
        { content: [{ type: 'text', text: 'synthetic ordinary steer' }], delivery: 'steer' },
      ]);
    } finally { await cleanup(); }
  });

  it('resumes held Restart admissions when the earlier prompt fails before provider dispatch', async () => {
    const { driver, runtime, activation, gate, cleanup, own, assertLive, cancelled } = await setup();
    const held = gate();
    const failure = new Error('synthetic preparation failure');
    let enter!: () => void;
    const entry = own(new Promise<void>(resolve => { enter = resolve; }));
    activation.mockImplementationOnce(async () => { enter(); await held.wait(); throw failure; });
    try {
      const first = own(runtime.sendMessage('synthetic unsent first', { source: 'user' }));
      await requireEntry(entry, first, 'Synthetic prompt preparation', assertLive, cancelled);
      const second = await runtime.sendMessage('synthetic held admission', { source: 'mcp', delivery: 'queued', clientQueue: true, restartQueue: true, stillAllowed: () => {} });
      expect(second.delivery).toBe('queued');
      expect(driver.last.sent).toEqual([]);
      held.release();
      await expect(valueOf(first)).rejects.toBe(failure);
      await flush();
      expect(driver.last.sent).toEqual([{ content: [{ type: 'text', text: 'synthetic held admission' }], delivery: 'prompt' }]);
      expect(runtime.getState()).toBe('idle');
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
      expect(transcript.filter(event => event.type === 'user_message' && event.data.messageId === second.messageId)).toHaveLength(1);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-held-turn', data: { trigger: 'prompt' } });
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-held-turn', data: { stopReason: 'end_turn' } }); await flush();
      expect(driver.last.sent).toHaveLength(1);
    } finally { await cleanup(); }
  });

  it('resumes held Restart admissions after a proven pre-write rejection without a turn start', async () => {
    const { driver, runtime, gate, cleanup, own, assertLive, cancelled, restoreOnCleanup } = await setup();
    const held = gate();
    let enter!: () => void;
    const entry = own(new Promise<void>(resolve => { enter = resolve; }));
    const send = driver.last.send.bind(driver.last);
    const spy = vi.spyOn(driver.last, 'send').mockImplementation(async (content, delivery, _beforeInput?: () => void, options?: ChatDriverSendOptions) => {
      if (content.some(block => block.type === 'text' && block.text === 'synthetic rejected first')) {
        enter(); await held.wait();
        throw new ChatNonAdmissionError('synthetic pre-write rejection', { stage: 'before_write', code: 'before_input_refused', attemptId: options?.attemptId });
      }
      return send(content, delivery);
    });
    restoreOnCleanup(() => spy.mockRestore());
    try {
      const first = own(runtime.sendMessage('synthetic rejected first', { source: 'user' }));
      await requireEntry(entry, first, 'Synthetic pre-write rejection', assertLive, cancelled);
      const second = await runtime.sendMessage('synthetic held admission', { source: 'user', delivery: 'queued', clientQueue: true, restartQueue: true });
      expect(second.delivery).toBe('queued');
      held.release();
      await expect(valueOf(first)).rejects.toThrow('synthetic pre-write rejection');
      await flush();
      expect(driver.last.sent).toEqual([{ content: [{ type: 'text', text: 'synthetic held admission' }], delivery: 'prompt' }]);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
      expect(transcript.filter(event => event.type === 'user_message' && event.data.messageId === second.messageId)).toHaveLength(1);
    } finally { await cleanup(); }
  });

  it('hands the complete unsent queue to a new runtime in order and preserves every coalesced task and parent', async () => {
    const { driver, runtime, cleanup } = await setup();
    const replacementDriver = new FakeChatDriver('claude_stream_json', 'claude-code', nativeQueue);
    const { runtime: replacement } = makeRuntime(replacementDriver);
    try {
      await runtime.sendMessage('synthetic active', { source: 'user' });
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-active', data: { trigger: 'prompt' } });
      await flush();
      const first = await withFederationInput(remote, () => runtime.sendMessage('synthetic first queued', { source: 'mcp', stillAllowed: () => {}, taskId: 'synthetic-task-one', delivery: 'queued' }));
      const second = await withFederationInput({ ...remote, id: 'synthetic-second-parent' }, () => runtime.sendMessage('synthetic second queued', { source: 'mcp', stillAllowed: () => {}, taskId: 'synthetic-task-two', delivery: 'queued' }));
      const third = await runtime.sendMessage('synthetic final queued', { source: 'user', taskId: 'synthetic-task-three', delivery: 'queued', clientQueue: true });
      expect(second.messageId).toBe(first.messageId);
      const custody = await runtime.takeQueueForRestart();
      expect(custody.restoredMessageIds).toEqual([first.messageId, third.messageId]);
      expect(custody.restoredTaskIds).toEqual(['synthetic-task-one', 'synthetic-task-two', 'synthetic-task-three']);
      expect(runtime.getQueueState().queuedMessageIds).toContain(first.messageId);
      await expect(replacement.restoreQueueAfterRestart(custody)).rejects.toThrow('before the original process has exited');
      Object.assign(driver.last, { stopForRestart: async () => { await driver.last.close(); return { exitConfirmed: true }; } });
      expect(await runtime.stopForRestart()).toEqual({ exitConfirmed: true });
      await replacement.restoreQueueAfterRestart(custody);
      await replacement.start();
      expect(replacementDriver.last.sent).toEqual([]);
      replacement.setRecoveryHold(false);
      await flush();
      expect(replacementDriver.last.sent).toHaveLength(1);
      replacementDriver.last.emit({ type: 'turn_started', turnId: 'synthetic-restored', data: { trigger: 'prompt' } });
      await flush();
      expect(replacement.getTurnInputs().map(input => input.messageId)).toEqual([first.messageId]);
      expect(requireKnownFederationTurnInputs(runtime.agentId).map(input => input.id)).toEqual(['synthetic-remote', 'synthetic-second-parent']);
      replacementDriver.last.emit({ type: 'turn_ended', turnId: 'synthetic-restored', data: { stopReason: 'end_turn' } });
      await flush();
      expect(replacementDriver.last.sent).toHaveLength(2);
      expect(replacementDriver.last.sent[1].content).toEqual([{ type: 'text', text: 'synthetic final queued' }]);
      await expect(replacement.restoreQueueAfterRestart(custody)).rejects.toThrow();
    } finally { await replacement.stop(); await cleanup(); }
  });

  it('keeps custody through an unconfirmed stop and a failed replacement start, then permits retry', async () => {
    const { driver, runtime, cleanup } = await setup();
    let failStart = true;
    let failedId = 0; let retriedId = 0;
    const replacementDriver = new FakeChatDriver();
    const { runtime: failed } = makeRuntime(replacementDriver, { newId: () => `synthetic-failed-${++failedId}`, startSession: async () => { if (failStart) throw new Error('synthetic startup failure'); return replacementDriver.start({ agentId: 'agent-1', provider: 'claude-code', cwd: '/repo', binaryPath: '/bin/claude', level: 'ask' }); } });
    const { runtime: retried } = makeRuntime(replacementDriver, { newId: () => `synthetic-retried-${++retriedId}` });
    const originalSettled = vi.fn(); const arrivedSettled = vi.fn();
    try {
      await runtime.sendMessage('synthetic active', { source: 'user' });
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-active', data: { trigger: 'prompt' } });
      await flush();
      const queued = await runtime.sendMessage('synthetic held', { source: 'user', taskId: 'synthetic-task', delivery: 'queued', clientQueue: true, actionQueue: { actionId: 'synthetic-original-action', onSettled: originalSettled } });
      const custody = await runtime.takeQueueForRestart();
      expect(await runtime.stopForRestart()).toEqual({ exitConfirmed: false });
      expect(driver.last.closed).toBe(false);
      Object.assign(driver.last, { stopForRestart: vi.fn().mockResolvedValueOnce({ exitConfirmed: false }).mockImplementationOnce(async () => { await driver.last.close(); return { exitConfirmed: true }; }) });
      expect(await runtime.stopForRestart()).toEqual({ exitConfirmed: false });
      expect(runtime.isRunning()).toBe(true);
      expect(runtime.getState()).not.toBe('sleeping');
      expect(await runtime.takeQueueForRestart()).toBe(custody);
      expect(await runtime.stopForRestart()).toEqual({ exitConfirmed: true });
      await failed.restoreQueueAfterRestart(custody);
      await expect(failed.start()).rejects.toThrow('synthetic startup failure');
      expect(failed.ownsRestartQueue(custody)).toBe(true);
      expect(await failed.takeQueueForRestart()).toBe(custody);
      const arrived = await failed.sendMessage('synthetic arrival during failed start', { source: 'user', delivery: 'queued', clientQueue: true, restartQueue: true, actionQueue: { actionId: 'synthetic-arrived-action', onSettled: arrivedSettled } });
      expect(custody.restoredMessageIds).toEqual([queued.messageId, arrived.messageId]);
      expect(await failed.abandon()).toBe(custody);
      expect(originalSettled).not.toHaveBeenCalled(); expect(arrivedSettled).not.toHaveBeenCalled();
      expect(transcript.filter(event => event.type === 'user_message' && [queued.messageId, arrived.messageId].includes(event.data.messageId)).map(event => event.data.content)).toEqual([[{ type: 'text', text: 'synthetic held' }], [{ type: 'text', text: 'synthetic arrival during failed start' }]]);
      expect(failed.ownsRestartQueue(custody)).toBe(false);
      await retried.restoreQueueAfterRestart(custody);
      expect(retried.ownsRestartQueue(custody)).toBe(true);
      failStart = false;
      await retried.start();
      expect(replacementDriver.last.sent).toEqual([]);
      retried.setRecoveryHold(false);
      await flush();
      expect(retried.getPendingWorkDiagnostic().queuedCount).toBe(1);
      expect(replacementDriver.last.sent).toEqual([{ content: [{ type: 'text', text: 'synthetic held' }], delivery: 'prompt' }]);
      expect(originalSettled).toHaveBeenCalledExactlyOnceWith('delivered'); expect(arrivedSettled).not.toHaveBeenCalled();
      replacementDriver.last.emit({ type: 'turn_started', turnId: 'synthetic-held-first', data: { trigger: 'prompt' } });
      replacementDriver.last.emit({ type: 'turn_ended', turnId: 'synthetic-held-first', data: { stopReason: 'end_turn' } }); await flush();
      expect(replacementDriver.last.sent[1].content).toEqual([{ type: 'text', text: 'synthetic arrival during failed start' }]);
      expect(arrivedSettled).toHaveBeenCalledExactlyOnceWith('delivered');
      expect(transcript.filter(e => e.type === 'user_message' && e.data.messageId === queued.messageId)).toHaveLength(1);
    } finally { await failed.stop(); await retried.stop(); await cleanup(); }
  });

  it('reports accepted running prompts and steers as unknown while only transferring unsent items', async () => {
    const { runtime, driver, cleanup } = await setup();
    try {
      const prompt = await runtime.sendMessage('synthetic running prompt', { source: 'user', taskId: 'synthetic-prompt-task' });
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-running-turn', data: { trigger: 'prompt' } }); await flush();
      const steer = await runtime.sendMessage('synthetic running steer', { source: 'mcp', taskId: 'synthetic-steer-task' });
      const queued = await runtime.sendMessage('synthetic unsent', { source: 'user', taskId: 'synthetic-unsent-task', delivery: 'queued', clientQueue: true });
      const custody = await runtime.takeQueueForRestart();
      expect(custody.unknownMessageIds).toEqual(expect.arrayContaining([prompt.messageId, steer.messageId]));
      expect(custody.unknownTaskIds).toEqual(expect.arrayContaining(['synthetic-prompt-task', 'synthetic-steer-task']));
      expect(custody.restoredMessageIds).toEqual([queued.messageId]);
      expect(custody.restoredTaskIds).toEqual(['synthetic-unsent-task']);
      expect(custody.unknownMessageIds).not.toContain(queued.messageId);
      expect(driver.last.sent).toHaveLength(2);
    } finally { await cleanup(); }
  });

  it.each(['copilot_sdk', 'antigravity_acp'] as const)('retires completed progress slots independently of unknown ownership (%s)', async (id) => {
    const driver = new FakeChatDriver(id, id); const { runtime } = makeRuntime(driver);
    const tracking = startFederationTurnTracking(runtime.agentId);
    const activation = vi.spyOn(localCausalWork, 'activateLocalCausalInput').mockResolvedValue(async () => {});
    try {
      await runtime.start();
      await Promise.all([withFederationInput(remote, () => runtime.sendMessage('synthetic overlap one', { source: 'mcp' })), runtime.sendMessage('synthetic overlap two', { source: 'mcp' })]);
      for (const turnId of ['synthetic-progress-one', 'synthetic-progress-two']) {
        driver.last.emit({ type: 'turn_started', turnId, data: { trigger: 'prompt' } });
        driver.last.emit({ type: 'turn_ended', turnId, data: { stopReason: 'end_turn' } }); await flush();
      }
      expect(runtime.getRestartNoticeSnapshot().messagesWaiting).toBe(0);
      expect(() => requireKnownFederationTurnInputs(runtime.agentId)).toThrow('Causal input ancestry is unknown');
      const custody = await runtime.takeQueueForRestart({ automatic: true }); expect(custody.unknownMessageIds).toEqual([]);
    } finally { await runtime.stop(); tracking(); activation.mockRestore(); }
  });

  it.each(['process_exit', 'abandon'] as const)('keeps exact-process stop facts after %s and retries its stop handle', async (terminal) => {
    const { runtime, driver, cleanup } = await setup();
    let exited = false;
    const strict = vi.fn(async () => ({ exitConfirmed: exited }));
    Object.assign(driver.last, { hasExited: () => exited, stopForRestart: strict });
    try {
      const custody = await runtime.takeQueueForRestart();
      expect(await runtime.stopForRestart()).toEqual({ exitConfirmed: false });
      if (terminal === 'abandon') await runtime.abandon(); else { await driver.last.close(); await flush(); }
      expect(runtime.getRestartSourceFacts()).toEqual({ exitProven: false, stopHandleAvailable: true, noHandleLeft: false });
      expect(runtime.isRunning()).toBe(true);
      expect(() => runtime.authorizeRestartQueueWithoutExit(custody, () => {})).toThrow();
      expect(await runtime.stopForRestart()).toEqual({ exitConfirmed: false });
      expect(strict).toHaveBeenCalledTimes(2);
      exited = true;
      expect(runtime.getRestartSourceFacts().exitProven).toBe(true);
      expect(await runtime.stopForRestart()).toEqual({ exitConfirmed: true });
    } finally { await cleanup(); }
  });

  it('keeps a pending physical open unconfirmed and stops the actual late session', async () => {
    const driver = new FakeChatDriver();
    let deliver!: (session: Awaited<ReturnType<FakeChatDriver['start']>>) => void;
    const opening = new Promise<Awaited<ReturnType<FakeChatDriver['start']>>>(resolve => { deliver = resolve; });
    const { runtime } = makeRuntime(driver, { startSession: () => opening });
    const start = runtime.start().catch(error => error);
    await flush();
    const custody = await runtime.takeQueueForRestart();
    expect(runtime.getRestartSourceFacts()).toEqual({ exitProven: false, stopHandleAvailable: false, noHandleLeft: false });
    const stopping = runtime.stopForRestart();
    const session = await driver.start({ agentId: runtime.agentId, provider: 'claude-code', cwd: '/synthetic', binaryPath: 'synthetic', level: 'ask' });
    const strict = vi.fn(async () => ({ exitConfirmed: true }));
    Object.assign(session, { stopForRestart: strict }); deliver(session);
    expect(await stopping).toEqual({ exitConfirmed: true });
    expect(await start).toBeInstanceOf(ChatStartCancelledError);
    expect(strict).toHaveBeenCalledTimes(1);
    expect(custody.restoredMessageIds).toEqual([]);
  });

  it('requires one exact no-handle authorization and preserves source requirements when combining queues', async () => {
    const driver = new FakeChatDriver();
    const { runtime: lost } = makeRuntime(driver, { startSession: async () => { throw new Error('synthetic lost start'); } });
    const { runtime: other } = makeRuntime(new FakeChatDriver());
    const { runtime: target } = makeRuntime(new FakeChatDriver());
    await expect(lost.start()).rejects.toThrow('synthetic lost start');
    const first = await lost.takeQueueForRestart(); const second = await other.takeQueueForRestart();
    const authorize = vi.fn();
    expect(lost.getRestartSourceFacts()).toEqual({ exitProven: false, stopHandleAvailable: false, noHandleLeft: true });
    lost.authorizeRestartQueueWithoutExit(first, authorize);
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(() => lost.authorizeRestartQueueWithoutExit(first, authorize)).toThrow();
    expect(lost.getRestartSourceFacts().exitProven).toBe(false);
    const combined = target.combineRestartQueues([first, second]);
    await expect(target.restoreQueueAfterRestart(combined)).rejects.toThrow();
    other.authorizeRestartQueueWithoutExit(second, () => {});
    await target.restoreQueueAfterRestart(combined);
    expect(target.ownsRestartQueue(combined)).toBe(true);
    await target.abandon();
  });

  it('waits for the failing turn publication before automatic transfer checks the live turn', async () => {
    const { runtime, driver, cleanup } = await setup();
    let taken: Promise<unknown> | undefined;
    const unsubscribe = runtime.onEvent(event => { if (event.type === 'turn_ended') taken = runtime.takeQueueForRestart({ automatic: true }); });
    try {
      await runtime.sendMessage('synthetic failing work', { source: 'user' });
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-failed-turn', data: { trigger: 'prompt' } }); await flush();
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-failed-turn', data: { stopReason: 'error' } }); await flush();
      expect(taken).toBeDefined(); await expect(taken!).resolves.toBeDefined();
    } finally { unsubscribe(); await cleanup(); }
  });

  it('rechecks the original admission for a restored message and continues after refusal', async () => {
    const { runtime, driver, cleanup } = await setup();
    const replacementDriver = new FakeChatDriver(); const { runtime: replacement } = makeRuntime(replacementDriver);
    let admitted = true; const check = vi.fn(() => { if (!admitted) throw new Error('Synthetic admission was revoked'); });
    const settlement = vi.fn();
    try {
      await runtime.sendMessage('synthetic running', { source: 'user' });
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-running', data: { trigger: 'prompt' } }); await flush();
      await runtime.sendMessage('synthetic revoked held', { source: 'user', delivery: 'queued', clientQueue: true, beforeInput: check, actionQueue: { actionId: 'synthetic-action', onSettled: settlement } });
      await runtime.sendMessage('synthetic allowed following', { source: 'user', delivery: 'queued', clientQueue: true });
      const custody = await runtime.takeQueueForRestart();
      Object.assign(driver.last, { stopForRestart: async () => { await driver.last.close(); return { exitConfirmed: true }; } });
      await runtime.stopForRestart();
      await replacement.restoreQueueAfterRestart(custody); await replacement.start();
      admitted = false; replacement.setRecoveryHold(false); await flush();
      expect(replacementDriver.last.sent).toEqual([{ content: [{ type: 'text', text: 'synthetic allowed following' }], delivery: 'prompt' }]);
      expect(settlement).toHaveBeenCalledExactlyOnceWith('dropped');
      expect(replacement.getQueueState().queuedMessageIds).toEqual([]);
    } finally { await replacement.stop(); await cleanup(); }
  });

  it.each([false, true])('drops only a refused sender part after Restart (revoked during driver preparation: %s)', async (late) => {
    const { runtime, driver, cleanup } = await setup(); const nextDriver = new FakeChatDriver(); const { runtime: next } = makeRuntime(nextDriver);
    let allowed = true; let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    const firstSettled = vi.fn(); const secondSettled = vi.fn();
    try {
      await runtime.sendMessage('synthetic active', { source: 'user' }); driver.last.emit({ type: 'turn_started', turnId: 'synthetic-running', data: { trigger: 'prompt' } }); await flush();
      await runtime.sendMessage('synthetic revoked sender part', { source: 'mcp', delivery: 'queued', clientQueue: true, beforeInput: () => { if (!allowed) throw new Error('synthetic revoked'); }, actionQueue: { actionId: 'synthetic-first', onSettled: firstSettled } });
      await runtime.sendMessage('synthetic allowed sender part', { source: 'mcp', delivery: 'queued', clientQueue: true, beforeInput: () => {}, actionQueue: { actionId: 'synthetic-second', onSettled: secondSettled } });
      const custody = await runtime.takeQueueForRestart(); Object.assign(driver.last, { stopForRestart: async () => ({ exitConfirmed: true }) }); await runtime.stopForRestart();
      await next.restoreQueueAfterRestart(custody); await next.start();
      if (late) {
        let first = true; Object.assign(nextDriver.last, { send: async (content: ContentBlock[], delivery: MessageDelivery, beforeInput?: () => void) => { if (first) { first = false; await gate; } beforeInput?.(); nextDriver.last.sent.push({ content, delivery }); return delivery; } });
      } else allowed = false;
      next.setRecoveryHold(false); await flush(); allowed = false; release(); await flush();
      expect(nextDriver.last.sent).toEqual([{ content: [{ type: 'text', text: 'synthetic allowed sender part' }], delivery: 'prompt' }]);
      expect(firstSettled).toHaveBeenCalledExactlyOnceWith('dropped'); expect(secondSettled).toHaveBeenCalledExactlyOnceWith('delivered');
      expect(transcript.some(event => event.type === 'notice' && event.data.code === 'restart_input_not_sent')).toBe(true);
      expect(transcript.some(event => event.type === 'user_message' && event.data.content.some(block => block.type === 'text' && block.text === 'synthetic revoked sender part'))).toBe(true);
    } finally { release(); await next.stop(); await cleanup(); }
  });

  it('keeps pre-provider preparation provably unsent when Restart holds it', async () => {
    const driver = new FakeChatDriver(); let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { runtime } = makeRuntime(driver, { beforePrompt: () => gate });
    const activation = vi.spyOn(localCausalWork, 'activateLocalCausalInput').mockResolvedValue(async () => {});
    await runtime.start();
    const sending = runtime.sendMessage('synthetic preparation', { source: 'mcp', taskId: 'synthetic-prepared-task' }).catch(error => error);
    try {
      await flush(); const custody = await runtime.takeQueueForRestart();
      expect(custody.provenUnsentMessageIds).toHaveLength(1); expect(custody.provenUnsentTaskIds).toEqual(['synthetic-prepared-task']);
      expect(custody.unknownMessageIds).toEqual([]); expect(custody.unknownTaskIds).toEqual([]); expect(driver.last.sent).toEqual([]);
      Object.assign(driver.last, { stopForRestart: async () => ({ exitConfirmed: true }) }); await runtime.stopForRestart();
      release(); const error = await sending;
      expect(error).toBeInstanceOf(Error); expect(error).not.toBeInstanceOf(ChatInputOutcomeUnknownError); expect(driver.last.sent).toEqual([]);
    } finally { release(); await runtime.stop(); activation.mockRestore(); }
  });

  it('checks stillAllowed only on Restart release and preserves the allowed coalesced part', async () => {
    const { runtime, driver, cleanup } = await setup(); const nextDriver = new FakeChatDriver(); const { runtime: next } = makeRuntime(nextDriver);
    const refused = vi.fn(() => { throw new Error('synthetic revoked'); }); const settled = vi.fn();
    try {
      await runtime.sendMessage('synthetic active', { source: 'user' }); driver.last.emit({ type: 'turn_started', turnId: 'synthetic-active', data: { trigger: 'prompt' } }); await flush();
      await runtime.sendMessage('synthetic refused part', { source: 'mcp', delivery: 'queued', clientQueue: true, stillAllowed: refused, actionQueue: { actionId: 'synthetic-refused', onSettled: settled } });
      await runtime.sendMessage('synthetic allowed part', { source: 'mcp', delivery: 'queued', clientQueue: true, stillAllowed: () => {} });
      expect(refused).not.toHaveBeenCalled();
      const custody = await runtime.takeQueueForRestart(); Object.assign(driver.last, { stopForRestart: async () => ({ exitConfirmed: true }) }); await runtime.stopForRestart();
      await next.restoreQueueAfterRestart(custody); await next.start(); next.setRecoveryHold(false); await flush();
      expect(nextDriver.last.sent).toEqual([{ content: [{ type: 'text', text: 'synthetic allowed part' }], delivery: 'prompt' }]); expect(settled).toHaveBeenCalledExactlyOnceWith('dropped');
    } finally { await next.stop(); await cleanup(); }
  });

  it.each(['mcp', 'group_project', 'voice'] as const)('does not release unchecked %s input and keeps its text readable', async (source) => {
    const { runtime, driver, cleanup } = await setup(); const nextDriver = new FakeChatDriver(); const { runtime: next } = makeRuntime(nextDriver); const settled = vi.fn();
    try {
      await runtime.sendMessage('synthetic active', { source: 'user' }); driver.last.emit({ type: 'turn_started', turnId: 'synthetic-active', data: { trigger: 'prompt' } }); await flush();
      const message = await runtime.sendMessage('synthetic unchecked notice', { source, delivery: 'queued', clientQueue: true, actionQueue: { actionId: 'synthetic-notice', onSettled: settled } });
      const custody = await runtime.takeQueueForRestart(); Object.assign(driver.last, { stopForRestart: async () => ({ exitConfirmed: true }) }); await runtime.stopForRestart();
      await next.restoreQueueAfterRestart(custody); await next.start(); next.setRecoveryHold(false); await flush(); next.setRecoveryHold(false); await flush();
      expect(nextDriver.last.sent).toEqual([]); expect(settled).toHaveBeenCalledExactlyOnceWith(source === 'group_project' ? 'expired' : 'dropped');
      expect(transcript.find(event => event.type === 'user_message' && event.data.messageId === message.messageId)).toMatchObject({ data: { content: [{ type: 'text', text: 'synthetic unchecked notice' }] } });
    } finally { await next.stop(); await cleanup(); }
  });

  it.each([false, true])('ends a held queue once and ignores a late release (restored target: %s)', async (restored) => {
    const { runtime, driver, cleanup } = await setup(); const nextDriver = new FakeChatDriver(); const { runtime: next } = makeRuntime(nextDriver); const settled = vi.fn();
    try {
      await runtime.sendMessage('synthetic active', { source: 'user' }); driver.last.emit({ type: 'turn_started', turnId: 'synthetic-active', data: { trigger: 'prompt' } }); await flush();
      const message = await runtime.sendMessage('synthetic held text', { source: 'user', delivery: 'queued', clientQueue: true, taskId: 'synthetic-held-task', actionQueue: { actionId: 'synthetic-held', onSettled: settled } });
      const custody = await runtime.takeQueueForRestart();
      if (restored) { Object.assign(driver.last, { stopForRestart: async () => ({ exitConfirmed: true }) }); await runtime.stopForRestart(); await next.restoreQueueAfterRestart(custody); await next.start(); }
      const result = await runtime.endHeldQueueForRestart(custody);
      expect(result).toEqual({ notSentMessageIds: [message.messageId], notSentTaskIds: ['synthetic-held-task'] });
      expect(await runtime.endHeldQueueForRestart(custody)).toEqual(result);
      if (restored) expect(await next.endHeldQueueForRestart(custody)).toEqual(result);
      runtime.setRecoveryHold(false); next.setRecoveryHold(false); await flush();
      expect(settled).toHaveBeenCalledExactlyOnceWith('dropped'); expect(nextDriver.sessions.flatMap(session => session.sent)).toEqual([]); expect(driver.last.sent).toHaveLength(1);
      expect(transcript.filter(event => event.type === 'notice' && event.data.code === 'restart_queue_ended')).toHaveLength(0);
      await expect(next.restoreQueueAfterRestart(custody)).rejects.toThrow('held queue has ended');
    } finally { await next.stop(); await cleanup(); }
  });

  it.each([false, true])('records one release notice in the Dispatcher chat (notice deferred: %s)', async (deferred) => {
    const { runtime, driver, cleanup } = await setup(); const nextDriver = new FakeChatDriver(); const { runtime: next } = makeRuntime(nextDriver);
    const chatDriver = new FakeChatDriver(); const { runtime: chat } = makeRuntime(chatDriver, { agentId: 'synthetic-visible-chat' });
    const service = await import('../dispatcher/dispatcher-service');
    const workId = vi.spyOn(service, 'getDispatcherAgentId').mockReturnValue(runtime.agentId); const chatId = vi.spyOn(service, 'getDispatcherChatAgentId').mockReturnValue(chat.agentId);
    let later: ChatAgentRuntime | undefined; let failing: { mockRestore(): void } | undefined;
    try {
      await chat.start(); registerChatRuntime(chat); chat.setRecoveryHold(true);
      if (deferred) failing = vi.spyOn(chat, 'addNotice').mockRejectedValue(new Error('synthetic reporting failure'));
      await runtime.sendMessage('synthetic active', { source: 'user' }); driver.last.emit({ type: 'turn_started', turnId: 'synthetic-active', data: { trigger: 'prompt' } }); await flush();
      for (const source of ['annex', 'mission'] as const) await runtime.sendMessage('synthetic unchecked item', { source, delivery: 'queued', clientQueue: true });
      await runtime.sendMessage('synthetic allowed item', { source: 'user', delivery: 'queued', clientQueue: true });
      const custody = await runtime.takeQueueForRestart(); Object.assign(driver.last, { stopForRestart: async () => ({ exitConfirmed: true }) }); await runtime.stopForRestart();
      await next.restoreQueueAfterRestart(custody); await next.start(); next.setRecoveryHold(false); await flush();
      expect(nextDriver.last.sent).toEqual([{ content: [{ type: 'text', text: 'synthetic allowed item' }], delivery: 'prompt' }]);
      if (deferred) {
        expect(failing).toHaveBeenCalledTimes(1); await chat.stop(); unregisterChatRuntime(chat.agentId, chat);
        later = makeRuntime(new FakeChatDriver(), { agentId: chat.agentId, startNotices: takeNextStartNotices(chat.agentId) }).runtime;
        registerChatRuntime(later); await later.start();
      }
      expect(transcript.filter(event => event.agentId === chat.agentId && event.type === 'notice' && event.data.code === 'restart_input_not_sent')).toHaveLength(1);
      expect(chatDriver.last.sent).toEqual([]);
    } finally { failing?.mockRestore(); workId.mockRestore(); chatId.mockRestore(); takeNextStartNotices(chat.agentId); unregisterChatRuntime(chat.agentId, later ?? chat); await later?.stop(); await chat.stop(); await next.stop(); await cleanup(); }
  });

  it('rechecks returned parts and preserves unchecked input after a declined take', async () => {
    const { runtime, driver, cleanup } = await setup(); let allowed = true; const settled = vi.fn();
    try {
      await runtime.sendMessage('synthetic active', { source: 'user' }); driver.last.emit({ type: 'turn_started', turnId: 'synthetic-active', data: { trigger: 'prompt' } }); await flush();
      await runtime.sendMessage('synthetic unchecked input', { source: 'mcp', delivery: 'queued', clientQueue: true });
      await runtime.sendMessage('synthetic checked input', { source: 'mcp', delivery: 'queued', clientQueue: true, beforeInput: () => { if (!allowed) throw new Error('synthetic revoked'); }, actionQueue: { actionId: 'synthetic-check', onSettled: settled } });
      const custody = await runtime.takeQueueForRestart(); runtime.restoreTakenQueueAfterRestartDecline(custody); allowed = false; runtime.setRecoveryHold(false);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-active', data: { stopReason: 'end_turn' } }); await flush();
      expect(driver.last.sent.map(item => item.content)).toEqual([[{ type: 'text', text: 'synthetic active' }], [{ type: 'text', text: 'synthetic unchecked input' }]]);
      expect(settled).toHaveBeenCalledExactlyOnceWith('dropped');
    } finally { await cleanup(); }
  });

  it('counts only still-pending requests withdrawn by a proven stop, including through combined custody', async () => {
    const { runtime, driver, cleanup } = await setup();
    let releaseAnswer!: () => void;
    const answerGate = new Promise<void>(resolve => { releaseAnswer = resolve; });
    const response = vi.spyOn(driver.last, 'respondPermission').mockImplementation(() => answerGate);
    let answering: Promise<void> | undefined;
    try {
      for (const requestId of ['synthetic-answered-question', 'synthetic-pending-question']) driver.last.emit({ type: 'question', data: { requestId, questions: [{ id: 'choice', prompt: 'Synthetic choice?', multiSelect: false, allowFreeText: true }] } });
      driver.last.emit({ type: 'permission_request', data: { requestId: 'synthetic-answering-permission', title: 'Synthetic permission', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }] } }); await flush();
      const custody = await runtime.takeQueueForRestart(); const combined = runtime.combineRestartQueues([custody]);
      expect(custody.withdrawnApprovalCount).toBe(0);
      await runtime.answerQuestion('synthetic-answered-question', {});
      answering = runtime.respondPermission('synthetic-answering-permission', 'allow'); await flush();
      Object.assign(driver.last, { stopForRestart: vi.fn().mockResolvedValueOnce({ exitConfirmed: false }).mockResolvedValueOnce({ exitConfirmed: true }) });
      expect(await runtime.stopForRestart()).toEqual({ exitConfirmed: false }); expect(custody.withdrawnApprovalCount).toBe(0);
      expect(await runtime.stopForRestart()).toEqual({ exitConfirmed: true });
      expect(custody.withdrawnApprovalCount).toBe(1); expect(combined.withdrawnApprovalCount).toBe(1);
      const { runtime: target } = makeRuntime(new FakeChatDriver());
      await target.restoreQueueAfterRestart(combined); target.setRecoveryHold(false);
      expect(combined.withdrawnApprovalCount).toBe(1); await target.stop();
      releaseAnswer(); await answering;
      expect(await runtime.stopForRestart()).toEqual({ exitConfirmed: true }); expect(combined.withdrawnApprovalCount).toBe(1);
    } finally { releaseAnswer(); await answering; response.mockRestore(); await cleanup(); }
  });

  it('combines older and newer held queues in order without resending accepted input', async () => {
    const { runtime: older, driver: olderDriver, cleanup } = await setup();
    const newerDriver = new FakeChatDriver(); const targetDriver = new FakeChatDriver(); let seq = 0;
    const { runtime: newer } = makeRuntime(newerDriver, { newId: () => `synthetic-newer-${++seq}` });
    const { runtime: target } = makeRuntime(targetDriver, { newId: () => `synthetic-target-${++seq}` });
    try {
      await older.sendMessage('synthetic older accepted', { source: 'user' });
      olderDriver.last.emit({ type: 'turn_started', turnId: 'synthetic-older-active', data: { trigger: 'prompt' } }); await flush();
      const first = await older.sendMessage('synthetic older queued', { source: 'user', taskId: 'synthetic-older-task', delivery: 'queued', clientQueue: true });
      const firstQueue = await older.takeQueueForRestart();
      Object.assign(olderDriver.last, { stopForRestart: async () => ({ exitConfirmed: true }) }); await older.stopForRestart();
      await newer.start(); await newer.sendMessage('synthetic newer accepted', { source: 'user' });
      newerDriver.last.emit({ type: 'turn_started', turnId: 'synthetic-newer-active', data: { trigger: 'prompt' } }); await flush();
      const second = await newer.sendMessage('synthetic newer queued', { source: 'user', taskId: 'synthetic-newer-task', delivery: 'queued', clientQueue: true });
      const secondQueue = await newer.takeQueueForRestart();
      const combined = newer.combineRestartQueues([firstQueue, secondQueue]);
      expect(combined.restoredMessageIds).toEqual([first.messageId, second.messageId]);
      expect(combined.restoredTaskIds).toEqual(['synthetic-older-task', 'synthetic-newer-task']);
      await expect(target.restoreQueueAfterRestart(combined)).rejects.toThrow();
      Object.assign(newerDriver.last, { stopForRestart: async () => ({ exitConfirmed: true }) }); await newer.stopForRestart();
      await target.restoreQueueAfterRestart(combined); await target.start(); target.setRecoveryHold(false); await flush();
      targetDriver.last.emit({ type: 'turn_started', turnId: 'synthetic-first-restored', data: { trigger: 'prompt' } });
      targetDriver.last.emit({ type: 'turn_ended', turnId: 'synthetic-first-restored', data: { stopReason: 'end_turn' } }); await flush();
      expect(targetDriver.last.sent.map(item => item.content)).toEqual([[{ type: 'text', text: 'synthetic older queued' }], [{ type: 'text', text: 'synthetic newer queued' }]]);
    } finally { await newer.stop(); await target.stop(); await cleanup(); }
  });

  it('settles a cancelled opening when its late process exit has already been proved', async () => {
    const driver = new FakeChatDriver(); const onEnded = vi.fn();
    const { runtime } = makeRuntime(driver, { onEnded });
    await runtime.start(); let exited = false;
    Object.assign(driver.last, { hasExited: () => exited });
    await runtime.takeQueueForRestart();
    exited = true;
    expect(await runtime.stopForRestart()).toEqual({ exitConfirmed: true });
    expect(onEnded).toHaveBeenCalledTimes(1); expect(runtime.isRunning()).toBe(false);
    expect(await runtime.stopForRestart()).toEqual({ exitConfirmed: true });
    expect(onEnded).toHaveBeenCalledTimes(1);
  });

  it('counts accepted input waiting for its first turn once in the notice snapshot', async () => {
    const { runtime, driver, cleanup } = await setup();
    try {
      await runtime.sendMessage('synthetic accepted waiting', { source: 'user' });
      expect(runtime.getRestartNoticeSnapshot()).toMatchObject({ turnLive: false, messagesWaiting: 1, lastRealProgressAt: null });
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-counted-turn', data: { trigger: 'prompt' } }); await flush();
      expect(runtime.getRestartNoticeSnapshot()).toMatchObject({ turnLive: true, messagesWaiting: 0 });
    } finally { await cleanup(); }
  });

  it('keeps a held restart source bound to its process until Restart finishes', async () => {
    const { runtime, driver, cleanup } = await setup();
    try {
      const custody = await runtime.takeQueueForRestart(); const close = vi.spyOn(driver.last, 'close');
      await expect(runtime.clearContext()).rejects.toThrow('Finish Restart before starting a new chat.');
      expect(close).not.toHaveBeenCalled(); expect(await runtime.takeQueueForRestart()).toBe(custody);
      expect(driver.sessions).toHaveLength(1);
    } finally { await cleanup(); }
  });

  it('keeps an input whose captured parent expired during Restart unknown at dispatch', async () => {
    let clock = Date.now(); const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const { runtime, driver, cleanup } = await setup(() => clock);
    const replacementDriver = new FakeChatDriver(); const { runtime: replacement } = makeRuntime(replacementDriver, { now: () => clock });
    try {
      await runtime.sendMessage('synthetic running', { source: 'user' });
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-running', data: { trigger: 'prompt' } }); await flush();
      await withFederationInput({ ...remote, expiresAt: clock + 10 }, () => runtime.sendMessage('synthetic expiring held', { source: 'mcp', stillAllowed: () => {}, delivery: 'queued', clientQueue: true }));
      const custody = await runtime.takeQueueForRestart();
      Object.assign(driver.last, { stopForRestart: async () => { await driver.last.close(); return { exitConfirmed: true }; } }); await runtime.stopForRestart();
      clock += 11;
      await replacement.restoreQueueAfterRestart(custody); await replacement.start(); replacement.setRecoveryHold(false); await flush();
      expect(replacementDriver.last.sent).toHaveLength(1);
      replacementDriver.last.emit({ type: 'turn_started', turnId: 'synthetic-expired-running', data: { trigger: 'prompt' } }); await flush();
      expect(() => requireKnownFederationTurnInputs(runtime.agentId)).toThrow('Causal input ancestry is unknown');
    } finally { await replacement.stop(); await cleanup(); now.mockRestore(); }
  });

  it('refuses a clipped preview and keeps all forty live messages', async () => {
    const { runtime, driver, cleanup } = await setup();
    try {
      await runtime.sendMessage('active', { source: 'user' });
      driver.last.emit({ type: 'turn_started', turnId: 'active', data: { trigger: 'prompt' } });
      await flush();
      const ids = [];
      for (let i = 0; i < 40; i++) {
        const held = await runtime.sendMessage('x'.repeat(980), { source: 'user', delivery: 'queued', clientQueue: true });
        ids.push(held.messageId);
      }
      expect(runtime.getPendingSnapshot().queuedMessages).toHaveLength(31);
      expect(() => runtime.freezeQueueForStop({ preserve: true })).toThrow(/preserv/i);
      expect(ids.every(id => runtime.hasQueuedMessage(id))).toBe(true);
      expect(await runtime.sendMessage('still live', { source: 'user', delivery: 'queued', clientQueue: true })).toBeDefined();
    } finally { await cleanup(); }
  });

  it.each(['closed transport', 'child exit', 'session end', 'fatal error', 'sleeping', 'error', 'shutdown', 'work closed'] as const)(
    'keeps the durable copy when the pump still runs after %s', async signal => {
      const { runtime, driver, cleanup } = await setup();
      const { prepareQueueTransfer, rollbackTransfer } = await import('../preserved-queue-transfer');
      const { readPreservedQueue, clearPreservedQueue } = await import('../provider-move-bootstrap');
      const getPath = vi.spyOn(app, 'getPath').mockReturnValue(mediaRoot);
      try {
        await runtime.sendMessage('active', { source: 'user' });
        const session = driver.last;
        session.emit({ type: 'turn_started', turnId: 'active', data: { trigger: 'prompt' } });
        await flush();
        const queued = await runtime.sendMessage('keep me', { source: 'user', delivery: 'queued', clientQueue: true });
        const hold = runtime.freezeQueueForStop({ preserve: true });
        const transfer = await prepareQueueTransfer(runtime.agentId, hold);
        await transfer.save();
        if (signal === 'session end') session.emit({ type: 'session_ended', data: { reason: 'process_exit' } });
        if (signal === 'fatal error') session.emit({ type: 'error', data: { code: 'driver_stream_failed', message: 'failed', fatal: true } });
        if (signal === 'sleeping' || signal === 'error') session.emit({ type: 'session_state', data: { state: signal } });
        await flush();
        vi.spyOn(session, 'close').mockImplementationOnce(async () => {
          Object.assign(session, { isClosed: () => signal === 'closed transport', hasExited: () => signal === 'child exit' });
          if (signal === 'shutdown') closeLaunches('quitting');
          if (signal === 'work closed') closeAgentWork();
          throw new Error('close refused');
        });
        await expect(runtime.stop({ throwOnFailure: true })).rejects.toThrow('close refused');
        expect(runtime.isRunning()).toBe(true);
        await rollbackTransfer(runtime, hold, transfer);
        expect(await readPreservedQueue(runtime.agentId)).toEqual(transfer.messages);
        expect(runtime.hasQueuedMessage(queued.messageId)).toBe(false);
        expect(session.sent).toHaveLength(1);
      } finally {
        reopenLaunches();
        await clearPreservedQueue(runtime.agentId);
        getPath.mockRestore();
        await cleanup();
      }
    },
  );

  it('withdraws custody immediately on a failed stream even while the driver close is pending', async () => {
    const { runtime, driver, cleanup } = await setup();
    let finish!: () => void;
    const closing = new Promise<void>(resolve => { finish = resolve; });
    try {
      const hold = runtime.freezeQueueForStop({ preserve: true });
      const close = vi.spyOn(driver.last, 'close').mockImplementationOnce(() => closing);
      driver.last.emit({ type: 'session_state', data: { state: 'idle' } });
      driver.last.queue.fail(new Error('stream failed'));
      await flush();
      expect(close).toHaveBeenCalledOnce();
      expect(hold.retainsQueue?.()).toBe(false);
      hold.release(true);
    } finally { finish(); await flush(); await cleanup(); }
  });

  it('does not claim live custody when the event pump ended before close refused', async () => {
    const { runtime, driver, cleanup } = await setup();
    try {
      await runtime.sendMessage('active', { source: 'user' });
      driver.last.emit({ type: 'turn_started', turnId: 'active', data: { trigger: 'prompt' } });
      await flush();
      await runtime.sendMessage('plain', { source: 'user', delivery: 'queued', clientQueue: true });
      const hold = runtime.freezeQueueForStop({ preserve: true });
      vi.spyOn(driver.last, 'close').mockImplementationOnce(async () => {
        driver.last.exit();
        await flush();
        throw new Error('close refused');
      });
      await expect(runtime.stop({ throwOnFailure: true })).rejects.toThrow('close refused');
      expect(hold.retainsQueue?.()).toBe(false);
      hold.release(true);
    } finally { await cleanup(); }
  });

  it('restores the exact plain text item when the driver refuses close, then drains it once', async () => {
    const { runtime, driver, cleanup } = await setup();
    try {
      await runtime.sendMessage('active', { source: 'user' });
      driver.last.emit({ type: 'turn_started', turnId: 'active', data: { trigger: 'prompt' } });
      await flush();
      const held = await runtime.sendMessage('plain', { source: 'user', delivery: 'queued', clientQueue: true });
      const hold = runtime.freezeQueueForStop({ preserve: true });
      const before = hold.snapshot().queuedMessages;
      expect(before).toEqual([expect.objectContaining({ messageId: held.messageId, text: 'plain' })]);
      vi.spyOn(driver.last, 'close').mockRejectedValueOnce(new Error('close refused'));
      await expect(runtime.stop({ throwOnFailure: true })).rejects.toThrow('close refused');
      expect(hold.retainsQueue?.()).toBe(true);
      expect(hold.snapshot().queuedMessages).toEqual(before);
      hold.release(false);
      driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
      await flush();
      expect(driver.last.sent.map(send => send.content)).toEqual(['active', 'plain'].map(text => [{ type: 'text', text }]));
    } finally { await cleanup(); }
  });

  it.each(['clipped', 'attachment', 'scoped', 'task', 'upstream', 'voice'] as const)('refuses %s work before taking custody', async kind => {
    const { runtime, driver, cleanup } = await setup();
    try {
      await runtime.sendMessage('active', { source: 'user' });
      driver.last.emit({ type: 'turn_started', turnId: 'active', data: { trigger: 'prompt' } });
      await flush();
      const held = await runtime.sendMessage(kind === 'attachment'
        ? [{ type: 'text', text: 'visible' }, { type: 'file', path: '/synthetic/attachment' }]
        : kind === 'clipped' ? 'a'.repeat(1001) : 'plain', {
        source: kind === 'upstream' ? 'group_project' : kind === 'voice' ? 'voice' : 'user', delivery: 'queued', clientQueue: true,
        ...(kind === 'scoped' && { stillAllowed: () => {} }),
        ...(kind === 'task' && { taskId: 'owned' }),
      });
      expect(() => runtime.freezeQueueForStop({ preserve: true })).toThrow(/preserv/i);
      expect(runtime.hasQueuedMessage(held.messageId)).toBe(true);
    } finally { await cleanup(); }
  });

  it('leaves an Action callback with its owner on preservation refusal', async () => {
    const { runtime, driver, cleanup } = await setup();
    const onSettled = vi.fn();
    try {
      await runtime.sendMessage('active', { source: 'user' });
      driver.last.emit({ type: 'turn_started', turnId: 'active', data: { trigger: 'prompt' } });
      await flush();
      const held = await runtime.sendMessage('owned', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'owned', onSettled } });
      expect(() => runtime.freezeQueueForStop({ preserve: true })).toThrow(/preserv/i);
      expect(runtime.hasQueuedMessage(held.messageId)).toBe(true);
      expect(onSettled).not.toHaveBeenCalled();
    } finally { await cleanup(); }
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it('excludes Restart and context replacement during preservation and respects prior Restart custody', async () => {
    const { runtime, cleanup } = await setup();
    try {
      const hold = runtime.freezeQueueForStop({ preserve: true });
      await expect(runtime.takeQueueForRestart()).rejects.toThrow(/preserv/i);
      await expect(runtime.clearContext()).rejects.toThrow(/preserv/i);
      hold.release(false);
      const custody = await runtime.takeQueueForRestart();
      expect(() => runtime.freezeQueueForStop({ preserve: true })).toThrow(/preserv/i);
      runtime.restoreTakenQueueAfterRestartDecline(custody);
    } finally { await cleanup(); }
  });

  it('returns a declined take only to its original live source while preserving an external freeze', async () => {
    const { runtime, driver, cleanup } = await setup();
    try {
      const external = runtime.freezeQueueForStop();
      await expect(runtime.takeQueueForRestart({ automatic: true, assertAuthorized: () => { throw new Error('synthetic decline'); } })).rejects.toThrow('synthetic decline');
      await expect(runtime.sendMessage('synthetic still frozen', { source: 'user' })).rejects.toThrow('frozen');
      external.release();
      const custody = await runtime.takeQueueForRestart();
      runtime.restoreTakenQueueAfterRestartDecline(custody);
      runtime.setRecoveryHold(false);
      await runtime.sendMessage('synthetic normal admission', { source: 'user' });
      expect(driver.last.sent).toHaveLength(1);
    } finally { await cleanup(); }
  });

  it('tracks twenty minutes of real provider progress while ignoring admission and usage-only activity', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = 1_000_000;
    vi.setSystemTime(start);
    const driver = new FakeChatDriver('claude_stream_json', 'claude-code', nativeQueue);
    const { runtime } = makeRuntime(driver, { now: () => Date.now() });
    const activation = vi.spyOn(localCausalWork, 'activateLocalCausalInput').mockResolvedValue(async () => {});
    try {
      await runtime.start();
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-long-turn', data: { trigger: 'prompt' } }); await flush();
      for (let minute = 1; minute <= 20; minute++) {
        vi.setSystemTime(start + minute * 60_000);
        driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'synthetic-progress', text: 'Synthetic provider progress' } }); await flush();
        expect(runtime.getRestartNoticeSnapshot().lastRealProgressAt).toBe(Date.now());
      }
      const progress = Date.now();
      vi.setSystemTime(progress + 60_000);
      await runtime.sendMessage('synthetic user input', { source: 'user' });
      driver.last.emit({ type: 'usage', data: { scope: 'session', costUsd: 1 } }); await flush();
      expect(runtime.getRestartNoticeSnapshot().lastRealProgressAt).toBe(progress);
      vi.setSystemTime(progress + 20 * 60_000);
      expect(Date.now() - runtime.getRestartNoticeSnapshot().lastRealProgressAt!).toBeGreaterThan(15 * 60_000);
      driver.last.emit({ type: 'tool_call', data: { toolCallId: 'synthetic-long-tool', kind: 'other', title: 'Synthetic tool', status: 'in_progress' } }); await flush();
      expect(runtime.getRestartNoticeSnapshot().lastRealProgressAt).toBe(Date.now());
      vi.setSystemTime(Date.now() + 1000);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-long-turn', data: { stopReason: 'end_turn' } }); await flush();
      expect(runtime.getRestartNoticeSnapshot().lastRealProgressAt).toBe(Date.now());
    } finally { await runtime.stop(); activation.mockRestore(); vi.useRealTimers(); }
  });

  it('derives the Restart notice from live turn, visible waits and held queue state', async () => {
    const { runtime, driver, cleanup } = await setup();
    try {
      expect(runtime.getRestartNoticeSnapshot()).toMatchObject({ turnLive: false, toolOrHelperRunning: false, personVisibleRequestWaiting: false, messagesWaiting: 0 });
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-notice', data: { trigger: 'prompt' } });
      driver.last.emit({ type: 'tool_call', data: { toolCallId: 'synthetic-tool', kind: 'other', title: 'Synthetic tool', status: 'in_progress' } });
      driver.last.emit({ type: 'question', data: { requestId: 'synthetic-visible', questions: [{ id: 'q', prompt: 'Synthetic choice', multiSelect: false, allowFreeText: true }] } }); await flush();
      const queued = await runtime.sendMessage('synthetic waiting', { source: 'user', delivery: 'queued', clientQueue: true });
      expect(queued.delivery).toBe('queued');
      expect(runtime.getRestartNoticeSnapshot()).toMatchObject({ turnLive: true, lastRealProgressAt: 1000, toolOrHelperRunning: true, personVisibleRequestWaiting: true, messagesWaiting: 1 });
    } finally { await cleanup(); }
  });

  it('lists a queued send in flight as unknown and never includes it in transferred input', async () => {
    const { driver, runtime, cleanup, gate, own, restoreOnCleanup } = await setup();
    const held = gate();
    const send = driver.last.send.bind(driver.last);
    const spy = vi.spyOn(driver.last, 'send').mockImplementation(async (content, delivery) => {
      const result = await send(content, delivery);
      if (content.some(block => block.type === 'text' && block.text === 'synthetic inflight')) await held.wait();
      return result;
    });
    restoreOnCleanup(() => spy.mockRestore());
    try {
      await runtime.sendMessage('synthetic active', { source: 'user' });
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-active', data: { trigger: 'prompt' } });
      await flush();
      const inFlight = await runtime.sendMessage('synthetic inflight', { source: 'user', taskId: 'synthetic-inflight-task', delivery: 'queued', clientQueue: true });
      const unsent = await runtime.sendMessage('synthetic unsent', { source: 'user', taskId: 'synthetic-unsent-task', delivery: 'queued', clientQueue: true });
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-active', data: { stopReason: 'end_turn' } });
      await flush();
      expect(driver.last.sent).toHaveLength(2);
      const custody = await valueOf(own(runtime.takeQueueForRestart()));
      expect(custody.restoredMessageIds).toEqual([unsent.messageId]);
      expect(custody.unknownMessageIds).toContain(inFlight.messageId);
      expect(custody.unknownTaskIds).toEqual(['synthetic-inflight-task']);
      Object.assign(driver.last, { stopForRestart: async () => { await driver.last.close(); return { exitConfirmed: true }; } });
      expect(await runtime.stopForRestart()).toEqual({ exitConfirmed: true });
      held.release(); await flush();
      expect(driver.last.sent).toHaveLength(2);
    } finally { await cleanup(); }
  });

  it('refuses automatic queue transfer while a question is awaiting an answer', async () => {
    const { driver, runtime, cleanup } = await setup();
    try {
      driver.last.emit({ type: 'question', data: { requestId: 'synthetic-question', questions: [{ id: 'q', prompt: 'Synthetic choice?', multiSelect: false, allowFreeText: true }] } });
      await flush();
      await expect(runtime.takeQueueForRestart({ automatic: true })).rejects.toThrow('waiting for an answer');
      expect(runtime.getPendingSnapshot().pendingQuestionIds).toEqual(['synthetic-question']);
      expect(driver.last.closed).toBe(false);
    } finally { await cleanup(); }
  });

  it('handles a resumed provider turn', async () => {
    const driver = new FakeChatDriver('claude_stream_json', 'claude-code', nativeQueue);
    const { runtime } = makeRuntime(driver, { resumeNativeSessionId: 'synthetic-resumed' });
    const stop = startFederationTurnTracking(runtime.agentId);
    try {
      await runtime.start();
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-replayed', data: { trigger: 'queued' } });
      await flush();
      expect(requireKnownFederationTurnInputs(runtime.agentId)).toEqual([]);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-replayed', data: { stopReason: 'end_turn' } });
      await flush();
      const next = await withFederationInput(remote, () => runtime.sendMessage('synthetic new input', { source: 'mcp' }));
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-matched', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getTurnInputs().map(input => input.messageId)).toEqual([next.messageId]);
      expect(requireKnownFederationTurnInputs(runtime.agentId).map(input => input.id)).toEqual(['synthetic-remote']);
    } finally { await runtime.stop(); stop(); }
  });

  it('tracks restored input across resumed turns', async () => {
    const { runtime, driver, cleanup } = await setup();
    const replacementDriver = new FakeChatDriver('claude_stream_json', 'claude-code', nativeQueue);
    const { runtime: replacement } = makeRuntime(replacementDriver, { resumeNativeSessionId: 'synthetic-restored-conversation' });
    try {
      await runtime.sendMessage('synthetic active', { source: 'user' });
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-active', data: { trigger: 'prompt' } }); await flush();
      await withFederationInput(remote, () => runtime.sendMessage('synthetic restored foreign', { source: 'mcp', stillAllowed: () => {}, delivery: 'queued', clientQueue: true }));
      const custody = await runtime.takeQueueForRestart();
      Object.assign(driver.last, { stopForRestart: async () => ({ exitConfirmed: true }) }); await runtime.stopForRestart();
      await replacement.restoreQueueAfterRestart(custody); replacement.prepareRestartResume(custody.hadOriginInput === true); await replacement.start();
      replacementDriver.last.emit({ type: 'turn_started', turnId: 'synthetic-unmatched-replay', data: { trigger: 'queued' } }); await flush();
      expect(() => requireKnownFederationTurnInputs(runtime.agentId)).toThrow('Causal input ancestry is unknown');
      replacementDriver.last.emit({ type: 'turn_ended', turnId: 'synthetic-unmatched-replay', data: { stopReason: 'end_turn' } }); await flush();
      replacement.setRecoveryHold(false); await flush();
      replacementDriver.last.emit({ type: 'turn_started', turnId: 'synthetic-matched-restored', data: { trigger: 'prompt' } }); await flush();
      expect(requireKnownFederationTurnInputs(runtime.agentId).map(input => input.id)).toEqual(['synthetic-remote']);
    } finally { await replacement.stop(); await cleanup(); }
  });

  it.each([false, true].flatMap(origin => [false, true].map(resume => ({ origin, resume }))))('prepares a session after held input ended (%o)', async ({ origin, resume }) => {
    const { runtime, driver, cleanup } = await setup(); const nextDriver = new FakeChatDriver(); let receipt!: (value: ChatTurnInputReceipt) => void;
    const { runtime: next } = makeRuntime(nextDriver, { ...(resume && { resumeNativeSessionId: 'synthetic-resume' }), startSession: async () => {
      const session = await nextDriver.start({ agentId: runtime.agentId, provider: 'claude-code', cwd: '/synthetic', binaryPath: 'synthetic', level: 'ask' });
      Object.assign(session, { onTurnInputReceipt: (listener: typeof receipt) => { receipt = listener; return () => {}; } }); return session;
    } });
    try {
      const send = () => runtime.sendMessage('synthetic accepted input', { source: 'mcp' }); await (origin ? withFederationInput(remote, send) : send());
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-source-turn', data: { trigger: 'prompt' } }); await flush();
      await runtime.sendMessage('synthetic held item', { source: 'user', delivery: 'queued', clientQueue: true });
      const custody = await runtime.takeQueueForRestart(); expect(custody.hadOriginInput).toBe(origin); await runtime.endHeldQueueForRestart(custody); expect(custody.hadOriginInput).toBe(origin);
      Object.assign(driver.last, { stopForRestart: async () => ({ exitConfirmed: true }) }); await runtime.stopForRestart();
      if (resume) next.prepareRestartResume(custody.hadOriginInput === true);
      await next.start(); nextDriver.last.emit({ type: 'turn_started', turnId: 'synthetic-unmatched-turn', data: { trigger: 'queued' } }); await flush();
      if (resume) expect(() => requireKnownFederationTurnInputs(runtime.agentId)).toThrow('Causal input ancestry is unknown'); else expect(requireKnownFederationTurnInputs(runtime.agentId)).toEqual([]);
      nextDriver.last.emit({ type: 'turn_ended', turnId: 'synthetic-unmatched-turn', data: { stopReason: 'end_turn' } }); await flush();
      await next.sendMessage('synthetic new local input', { source: 'user' }); nextDriver.last.emit({ type: 'turn_started', turnId: 'synthetic-matched-turn', data: { trigger: 'prompt' } }); await flush();
      receipt({ turnId: 'synthetic-matched-turn', invalid: true, contradiction: true }); await flush();
      expect(next.getTurnInputs()).toEqual([]);
      if (resume && origin) expect(() => requireKnownFederationTurnInputs(runtime.agentId)).toThrow('Causal input ancestry is unknown'); else expect(requireKnownFederationTurnInputs(runtime.agentId)).toEqual([]);
    } finally { await next.stop(); await cleanup(); }
  });

  it('keeps a resumed replay of accepted input unknown even with no unsent input to restore', async () => {
    const { runtime, driver, cleanup } = await setup(); const replacementDriver = new FakeChatDriver();
    const { runtime: replacement } = makeRuntime(replacementDriver, { resumeNativeSessionId: 'synthetic-accepted-resume' });
    try {
      const accepted = await withFederationInput(remote, () => runtime.sendMessage('synthetic accepted foreign', { source: 'mcp' }));
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-accepted-before-restart', data: { trigger: 'prompt' } }); await flush();
      const custody = await runtime.takeQueueForRestart();
      expect(custody.restoredMessageIds).toEqual([]); expect(custody.unknownMessageIds).toContain(accepted.messageId);
      Object.assign(driver.last, { stopForRestart: async () => ({ exitConfirmed: true }) }); await runtime.stopForRestart();
      await replacement.restoreQueueAfterRestart(custody); replacement.prepareRestartResume(custody.hadOriginInput === true); await replacement.start(); replacement.setRecoveryHold(false);
      replacementDriver.last.emit({ type: 'turn_started', turnId: 'synthetic-accepted-replay', data: { trigger: 'queued' } }); await flush();
      expect(replacementDriver.last.sent).toEqual([]);
      expect(() => requireKnownFederationTurnInputs(runtime.agentId)).toThrow('Causal input ancestry is unknown');
    } finally { await replacement.stop(); await cleanup(); }
  });

  it('reproduces later foreign ancestry refusal after a burst of receiptless local input', async () => {
    const { driver, runtime, cleanup } = await setup();
    try {
      for (let i = 0; i < 4; i++) await runtime.sendMessage(`synthetic notification ${i}`, { source: 'mcp' });
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-burst', data: { trigger: 'prompt' } });
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-burst', data: { stopReason: 'end_turn' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-burst')).toEqual([]);
      expect(requireKnownFederationTurnInputs(runtime.agentId)).toEqual([]);
      await withFederationInput(remote, () => runtime.sendMessage('synthetic later foreign input', { source: 'mcp' }));
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-later-foreign', data: { trigger: 'prompt' } });
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-later-foreign', data: { stopReason: 'end_turn' } });
      await flush();
      expect(federationAncestryKnown(runtime.agentId)).toBe(false);
      expect(() => requireKnownFederationTurnInputs(runtime.agentId)).toThrow('Causal input ancestry is unknown');
      await runtime.sendMessage('synthetic ordinary follow-up', { source: 'user' });
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-unrelated', data: { trigger: 'prompt' } });
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-unrelated', data: { stopReason: 'end_turn' } });
      await flush();
      expect(federationAncestryKnown(runtime.agentId)).toBe(false);
      expect(() => requireKnownFederationTurnInputs(runtime.agentId)).toThrow('Put this agent to sleep and wake it');
    } finally { await cleanup(); }
  });

  it.each(['remote', 'action'] as const)('sends later idle %s input exactly once when modeled coalescence retained no provenance', async (source) => {
    const { driver, runtime, cleanup } = await setup();
    try {
      // Model two accepted writes before the runtime observes one provider start.
      // An MCP source alone is not federation provenance, so causalPending is false.
      await runtime.sendMessage('synthetic remote message', { source: 'mcp' });
      expect(federationTurnInputs(runtime.agentId)).toEqual([]);
      expect(await deliverHelperUpdate(runtime.agentId, notice)).toBe('delivered');
      expect(driver.last.sent.map((item) => item.content)).toEqual([
        [{ type: 'text', text: 'synthetic remote message' }], [{ type: 'text', text: notice }],
      ]);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-shared', data: { trigger: 'prompt' } });
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-shared', data: { stopReason: 'end_turn' } });
      await flush();
      expect(runtime.getState()).toBe('idle');
      // Stale generic debt by itself does not force causalPending or block this send.
      const later = source === 'remote'
        ? await withFederationInput(remote, () => runtime.sendMessage('synthetic later input', {
          source: 'mcp', taskId: 'synthetic-later-task', submit: false, delivery: 'queued',
          routed: [{ sender: { agentId: 'synthetic-sender', name: 'Synthetic sender' }, text: 'synthetic later input' }],
        }))
        : await runtime.sendMessage('synthetic later input', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-action' } });
      expect(later).toMatchObject({ delivery: 'prompt' });
      await flush();
      expect(driver.last.sent.map((item) => item.content)).toEqual([
        [{ type: 'text', text: 'synthetic remote message' }], [{ type: 'text', text: notice }],
        [{ type: 'text', text: 'synthetic later input' }],
      ]);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
      expectDelivery(driver, ['synthetic remote message', notice, 'synthetic later input'], [
        ['turn_started', 'synthetic-shared'], ['turn_ended', 'synthetic-shared'],
      ]);
    } finally { await cleanup(); }
  });

  it('picks up a later remote exactly once after an initial turn drains a held remote alongside a helper notice', async () => {
    const { driver, runtime, activation, gate, cleanup, assertLive, own, cancelled, restoreOnCleanup } = await setup();
    const held = gate();
    let entered!: () => void;
    const entry = own(new Promise<void>((resolve) => { entered = resolve; }));
    let drainDone!: () => void;
    let drainFailed!: (error: unknown) => void;
    const drainSettlement = own(new Promise<void>((resolve, reject) => { drainDone = resolve; drainFailed = reject; }));
    let nativeRunning = false;
    let nativeTurn = 0;
    const modes: Array<{ text: string; requested: string; actual: string }> = [];
    const send = driver.last.send.bind(driver.last);
    const sendSpy = vi.spyOn(driver.last, 'send').mockImplementation(async (content, requested) => {
      assertLive();
      const text = content.map((block) => block.type === 'text' ? block.text : '').join('');
      const actual = nativeRunning ? requested : 'prompt';
      modes.push({ text, requested, actual });
      if (!nativeRunning) {
        nativeRunning = true;
        driver.last.emit({ type: 'turn_started', turnId: `synthetic-native-${++nativeTurn}`, data: { trigger: 'prompt' } });
      }
      const result = await send(content, actual);
      assertLive();
      return result;
    });
    restoreOnCleanup(() => sendSpy.mockRestore());
    try {
      const initial = await runtime.sendMessage('synthetic initial input', { source: 'user' });
      await flush();
      expect(runtime.getState()).toBe('running');
      const queued = await withFederationInput(remote, () => runtime.sendMessage('synthetic queued remote', {
        source: 'mcp', taskId: 'synthetic-queued-task', submit: false, delivery: 'queued',
        routed: [{ sender: { agentId: 'synthetic-sender', name: 'Synthetic sender' }, text: 'synthetic queued remote' }],
      }));
      expect(queued.delivery).toBe('queued');
      expect(runtime.getQueueState().queuedMessageIds).toEqual([queued.messageId]);
      expect(driver.last.sent).toEqual([{ content: [{ type: 'text', text: 'synthetic initial input' }], delivery: 'prompt' }]);
      // Observe the existing bounded drain operation itself, including a
      // return that drops/skips the item and never calls driver.send.
      const seam = runtime as unknown as { drainQueue: () => Promise<void> };
      const drain = seam.drainQueue.bind(runtime);
      const drainSpy = vi.spyOn(seam, 'drainQueue').mockImplementationOnce(async () => {
        try { await drain(); drainDone(); }
        catch (error) { drainFailed(error); throw error; }
      });
      restoreOnCleanup(() => drainSpy.mockRestore());
      activation.mockImplementationOnce(async () => { entered(); await held.wait(); return async () => {}; });
      nativeRunning = false;
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-native-1', data: { stopReason: 'end_turn' } });
      await requireEntry(entry, drainSettlement, 'Queued remote drain', assertLive, cancelled);
      expect(runtime.getState()).toBe('idle');
      expect(await deliverHelperUpdate(runtime.agentId, notice)).toBe('delivered');
      held.release();
      await valueOf(drainSettlement);
      await flush();
      // Unlike the direct-idle case, draining makes the notice request steer.
      // Claude is already idle, so its actual delivery is prompt, with no new
      // generic reservation for that steer. The fake groups these writes in
      // one turn, but generic observations do not prove their membership.
      expect(modes).toEqual([
        { text: 'synthetic initial input', requested: 'prompt', actual: 'prompt' },
        { text: notice, requested: 'steer', actual: 'prompt' },
        { text: 'synthetic queued remote', requested: 'prompt', actual: 'prompt' },
      ]);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
      nativeRunning = false;
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-native-2', data: { stopReason: 'end_turn' } });
      await flush();
      const later = await withFederationInput({ ...remote, id: 'synthetic-later-remote' }, () => runtime.sendMessage('synthetic later input', {
        source: 'mcp', taskId: 'synthetic-later-task', submit: false, delivery: 'queued',
        routed: [{ sender: { agentId: 'synthetic-sender', name: 'Synthetic sender' }, text: 'synthetic later input' }],
      }));
      await flush();
      expect(later.delivery).toBe('prompt');
      expect(modes[3]).toEqual({ text: 'synthetic later input', requested: 'prompt', actual: 'prompt' });
      expectDelivery(driver, ['synthetic initial input', 'synthetic queued remote', notice, 'synthetic later input'], [
        ['turn_started', 'synthetic-native-1'], ['turn_ended', 'synthetic-native-1'],
        ['turn_started', 'synthetic-native-2'], ['turn_ended', 'synthetic-native-2'],
        ['turn_started', 'synthetic-native-3'],
      ], ['synthetic initial input', notice, 'synthetic queued remote', 'synthetic later input']);
      expect(new Set([initial.messageId, queued.messageId, later.messageId]).size).toBe(3);
      for (const id of [initial.messageId, queued.messageId, later.messageId]) {
        expect(transcript.filter((event) => event.type === 'user_message' && event.data.messageId === id)).toHaveLength(1);
      }
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
    } finally { held.release(); await cleanup(); }
  });

  it.each(['remote', 'action'] as const)('dispatches later idle %s input after a notification starts a turn during remote activation', async (source) => {
    const { driver, runtime, activation, gate, cleanup, assertLive, own, cancelled, restoreOnCleanup } = await setup();
    const held = gate();
    let entered!: () => void;
    const atActivation = own(new Promise<void>((resolve) => { entered = resolve; }));
    activation.mockImplementationOnce(async () => { entered(); await held.wait(); return async () => {}; });
    const send = driver.last.send.bind(driver.last);
    const sendSpy = vi.spyOn(driver.last, 'send').mockImplementation(async (content, delivery) => {
      assertLive();
      const actual = await send(content, delivery);
      assertLive();
      // Claude's send begins the idle turn itself, before returning. Its
      // later prompt write can join that turn without another start event.
      if (driver.last.sent.length === 1) driver.last.emit({ type: 'turn_started', turnId: 'synthetic-shared', data: { trigger: 'prompt' } });
      return actual;
    });
    restoreOnCleanup(() => sendSpy.mockRestore());
    const first = own(withFederationInput(remote, () => runtime.sendMessage('synthetic remote message', {
      source: 'mcp', taskId: 'synthetic-first-task', submit: false, delivery: 'queued',
      routed: [{ sender: { agentId: 'synthetic-sender', name: 'Synthetic sender' }, text: 'synthetic remote message' }],
    })));
    try {
      await requireEntry(atActivation, first, 'Direct idle remote send', assertLive, cancelled);
      // Reservation exists, but prepareFederationInputs has not yet run.
      expect(federationTurnInputs(runtime.agentId)).toEqual([]);
      expect(await deliverHelperUpdate(runtime.agentId, notice)).toBe('delivered');
      await flush();
      expect(runtime.getState()).toBe('running');
      held.release();
      const initial = await valueOf(first);
      expect(driver.last.sent.map((item) => item.content)).toEqual([
        [{ type: 'text', text: notice }], [{ type: 'text', text: 'synthetic remote message' }],
      ]);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-shared', data: { stopReason: 'end_turn' } });
      await flush();
      expect(runtime.getState()).toBe('idle');
      // No intervening provider turn or unrelated turn-end wakes this input.
      const later = source === 'remote'
        ? await withFederationInput({ ...remote, id: 'synthetic-later-remote' }, () => runtime.sendMessage('synthetic later input', {
          source: 'mcp', taskId: 'synthetic-later-task', submit: false, delivery: 'queued',
          routed: [{ sender: { agentId: 'synthetic-sender', name: 'Synthetic sender' }, text: 'synthetic later input' }],
        }))
        : await runtime.sendMessage('synthetic later input', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-action' } });
      await flush();
      expect.soft(driver.last.sent.map((item) => item.content)).toEqual([
        [{ type: 'text', text: notice }], [{ type: 'text', text: 'synthetic remote message' }],
        [{ type: 'text', text: 'synthetic later input' }],
      ]);
      expect.soft(runtime.getQueueState().queuedMessageIds).toEqual([]);
      // Admission resumed, but no receipt proves that the remaining generic
      // reservation was consumed. Keep it and the new accepted input pending.
      expect(runtime.getPendingWorkDiagnostic().pendingTurnsCount).toBe(2);
      expect(transcript.filter((event) => event.type === 'turn_started').map((event) => event.turnId)).toEqual(['synthetic-shared']);
      expect(transcript.filter((event) => event.type === 'turn_ended').map((event) => event.turnId)).toEqual(['synthetic-shared']);
      for (const id of [initial.messageId, later.messageId]) {
        expect(transcript.filter((event) => event.type === 'user_message' && event.data.messageId === id)).toHaveLength(1);
      }
      expect(later.messageId).not.toBe(initial.messageId);
      const messages = transcript.filter((event) => event.type === 'user_message');
      expect(messages.map((event) => event.data.content)).toEqual([notice, 'synthetic remote message', 'synthetic later input']
        .map((text) => [{ type: 'text', text }]));
      expect(new Set(messages.map((event) => event.data.messageId)).size).toBe(3);
    } finally { held.release(); await cleanup(); await first; }
  });

  it('does not strand idle queued input when coalesced generic debt survives a later causal turn', async () => {
    const { driver, runtime, cleanup } = await setup();
    try {
      await runtime.sendMessage('synthetic remote message', { source: 'mcp' });
      expect(await deliverHelperUpdate(runtime.agentId, notice)).toBe('delivered');
      expect(driver.last.sent).toHaveLength(2);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-shared', data: { trigger: 'prompt' } });
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-shared', data: { stopReason: 'end_turn' } });
      await flush();
      // A real causal input, not a fabricated empty turn-end used to unstick the queue.
      await withFederationInput(remote, () => runtime.sendMessage('synthetic causal work', { source: 'mcp' }));
      expect(driver.last.sent).toHaveLength(3);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-causal', data: { trigger: 'prompt' } });
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-causal', data: { stopReason: 'end_turn' } });
      await flush();
      expect(runtime.getState()).toBe('idle');
      const result = await runtime.sendMessage('synthetic later input', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-action' } });
      await flush();
      expect.soft(result.delivery).toBe('prompt');
      expect.soft(driver.last.sent.map((item) => item.content)).toEqual([
        [{ type: 'text', text: 'synthetic remote message' }], [{ type: 'text', text: notice }],
        [{ type: 'text', text: 'synthetic causal work' }], [{ type: 'text', text: 'synthetic later input' }],
      ]);
      expect.soft(runtime.getQueueState().queuedMessageIds).toEqual([]);
      expect(runtime.getPendingWorkDiagnostic().pendingTurnsCount).toBe(2);
      // The failing write oracle above must not hide duplicate transcript IDs or boundaries.
      const messages = transcript.filter((event) => event.type === 'user_message');
      expect(messages).toHaveLength(4);
      expect(new Set(messages.map((event) => event.data.messageId)).size).toBe(4);
      expect(transcript.filter((event) => event.type === 'turn_started' || event.type === 'turn_ended')
        .map((event) => [event.type, event.turnId])).toEqual([
          ['turn_started', 'synthetic-shared'], ['turn_ended', 'synthetic-shared'],
          ['turn_started', 'synthetic-causal'], ['turn_ended', 'synthetic-causal'],
        ]);
    } finally { await cleanup(); }
  });

  it('holds an approval notice behind a tracked remote input instead of assuming two accepted native writes', async () => {
    const { driver, runtime, cleanup } = await setup();
    try {
      await withFederationInput(remote, () => runtime.sendMessage('synthetic tracked remote', { source: 'mcp' }));
      expect(federationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(['synthetic-remote']);
      expect(await deliverHelperUpdate(runtime.agentId, notice)).toBe('delivered');
      expect(driver.last.sent).toHaveLength(1);
      const queuedIds = runtime.getQueueState().queuedMessageIds;
      expect(queuedIds).toHaveLength(1);
      const queuedId = queuedIds[0];
      expect(transcript.filter((event) => event.type === 'user_message' && event.data.messageId === queuedId)).toHaveLength(1);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-remote-turn', data: { trigger: 'prompt' } });
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-remote-turn', data: { stopReason: 'end_turn' } });
      await flush();
      expect(driver.last.sent.map((item) => item.content)).toEqual([
        [{ type: 'text', text: 'synthetic tracked remote' }], [{ type: 'text', text: notice }],
      ]);
      expect(transcript.flatMap((event) => event.type === 'queue_state' && event.data.transition.messageIds.includes(queuedId)
        ? [event.data.transition.status] : [])).toEqual(['queued', 'dispatching', 'delivered']);
      // A dispatch acknowledgement is not a provider turn or execution receipt.
      expect(runtime.getPendingWorkDiagnostic().pendingTurnsCount).toBe(1);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-notice-turn', data: { trigger: 'prompt' } });
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-notice-turn', data: { stopReason: 'end_turn' } });
      await flush();
      expect(runtime.hasPendingWork()).toBe(false);
      expect(await runtime.sendMessage('synthetic later input', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-action' } })).toMatchObject({ delivery: 'prompt' });
      expect(driver.last.sent).toHaveLength(3);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
      expectDelivery(driver, ['synthetic tracked remote', notice, 'synthetic later input'], [
        ['turn_started', 'synthetic-remote-turn'], ['turn_ended', 'synthetic-remote-turn'],
        ['turn_started', 'synthetic-notice-turn'], ['turn_ended', 'synthetic-notice-turn'],
      ]);
    } finally { await cleanup(); }
  });

  it.each([false, true])('keeps remote provenance off a local pre-start turn (retained context: %s)', async (retained) => {
    const { driver, runtime, cleanup } = await setup();
    try {
      const texts: string[] = [];
      const turns: Array<[string, string]> = [];
      if (retained) {
        await withFederationInput({ ...remote, id: 'synthetic-previous-cause' }, () => runtime.sendMessage('synthetic previous input', { source: 'mcp' }));
        driver.last.emit({ type: 'turn_started', turnId: 'synthetic-previous-turn', data: { trigger: 'prompt' } });
        driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-previous-turn', data: { stopReason: 'end_turn' } });
        await flush();
        expect(federationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(['synthetic-previous-cause']);
        texts.push('synthetic previous input');
        turns.push(['turn_started', 'synthetic-previous-turn'], ['turn_ended', 'synthetic-previous-turn']);
      }
      const local = await runtime.sendMessage('synthetic local input', { source: 'user' });
      const queued = await withFederationInput(remote, () => runtime.sendMessage('synthetic next remote', {
        source: 'mcp', taskId: 'synthetic-next-task', submit: false, delivery: 'queued',
        routed: [{ sender: { agentId: 'synthetic-sender', name: 'Synthetic sender' }, text: 'synthetic next remote' }],
      }));
      expect(queued.delivery).toBe('queued');
      expect(runtime.getQueueState().queuedMessageIds).toEqual([queued.messageId]);
      expect(driver.last.sent).toHaveLength(retained ? 2 : 1);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-local-turn', data: { trigger: 'prompt' } });
      await flush();
      expect(federationTurnInputs(runtime.agentId)).toEqual([]);
      expect(runtime.getTurnInputs('synthetic-local-turn').map((input) => input.messageId)).toEqual([local.messageId]);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([queued.messageId]);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-local-turn', data: { stopReason: 'end_turn' } });
      await flush();
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
      expect(driver.last.sent).toHaveLength(retained ? 3 : 2);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-next-remote-turn', data: { trigger: 'prompt' } });
      await flush();
      expect(federationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(['synthetic-remote']);
      expect(runtime.getTurnInputs('synthetic-next-remote-turn').map((input) => input.messageId)).toEqual([queued.messageId]);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-next-remote-turn', data: { stopReason: 'end_turn' } });
      await flush();
      expect(transcript.flatMap((event) => event.type === 'queue_state' && event.data.transition.messageIds.includes(queued.messageId)
        ? [event.data.transition.status] : [])).toEqual(['queued', 'dispatching', 'delivered']);
      texts.push('synthetic local input', 'synthetic next remote');
      turns.push(['turn_started', 'synthetic-local-turn'], ['turn_ended', 'synthetic-local-turn'],
        ['turn_started', 'synthetic-next-remote-turn'], ['turn_ended', 'synthetic-next-remote-turn']);
      expectDelivery(driver, texts, turns);
      expect(runtime.hasPendingWork()).toBe(false);
    } finally { await cleanup(); }
  });

  it('preserves active causal inputs when a steer joins their running generic turn', async () => {
    const { driver, runtime, cleanup } = await setup();
    try {
      const first = await withFederationInput(remote, () => runtime.sendMessage('synthetic first causal input', { source: 'mcp' }));
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-causal-active', data: { trigger: 'prompt' } });
      await flush();
      const second = await withFederationInput({ ...remote, id: 'synthetic-steer' }, () => runtime.sendMessage('synthetic causal steer', { source: 'mcp', delivery: 'steer' }));
      expect(second.delivery).toBe('steer');
      expect(federationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(['synthetic-remote', 'synthetic-steer']);
      expect(runtime.getTurnInputs('synthetic-causal-active').map((input) => input.messageId)).toEqual([first.messageId, second.messageId]);
      expect(driver.last.sent).toEqual([
        { content: [{ type: 'text', text: 'synthetic first causal input' }], delivery: 'prompt' },
        { content: [{ type: 'text', text: 'synthetic causal steer' }], delivery: 'steer' },
      ]);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-causal-active', data: { stopReason: 'end_turn' } });
      await flush();
      expect(runtime.hasPendingWork()).toBe(false);
    } finally { await cleanup(); }
  });

  it('does not release accepted causal input on an unrelated generic system turn', async () => {
    const { driver, runtime, cleanup } = await setup();
    try {
      const accepted = await withFederationInput(remote, () => runtime.sendMessage('synthetic causal input awaiting start', { source: 'mcp' }));
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-provider-work', data: { trigger: 'system' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-provider-work')).toEqual([]);
      expect(runtime.getPendingWorkDiagnostic().pendingTurnsCount).toBe(1);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-provider-work', data: { stopReason: 'end_turn' } });
      await flush();
      expect(await deliverHelperUpdate(runtime.agentId, notice)).toBe('delivered');
      expect(driver.last.sent).toHaveLength(1);
      expect(runtime.getQueueState().queuedMessageIds).toHaveLength(1);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-input-turn', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-input-turn').map((input) => input.messageId)).toEqual([accepted.messageId]);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-input-turn', data: { stopReason: 'end_turn' } });
      await flush();
      expect(driver.last.sent.map((item) => item.content)).toEqual([
        [{ type: 'text', text: 'synthetic causal input awaiting start' }], [{ type: 'text', text: notice }],
      ]);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
    } finally { await cleanup(); }
  });

  it('keeps a system steer on its turn and preserves awaiting causal input across the system-end drain', async () => {
    const { driver, runtime, cleanup } = await setup();
    try {
      const prior = await withFederationInput({ ...remote, id: 'synthetic-prior' }, () => runtime.sendMessage('synthetic prior', { source: 'mcp' }));
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-prior-turn', data: { trigger: 'prompt' } });
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-prior-turn', data: { stopReason: 'end_turn' } });
      await flush();
      const awaiting = await withFederationInput(remote, () => runtime.sendMessage('synthetic awaiting remote', { source: 'mcp' }));
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-system-turn', data: { trigger: 'system' } });
      await flush();
      expect(federationTurnInputs(runtime.agentId)).toEqual([]);
      const steer = await withFederationInput({ ...remote, id: 'synthetic-system-steer' }, () => runtime.sendMessage('synthetic system steer', { source: 'mcp', delivery: 'steer' }));
      expect(steer.delivery).toBe('steer');
      expect(federationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(['synthetic-system-steer']);
      expect(runtime.getTurnInputs('synthetic-system-turn').map((input) => input.messageId)).toEqual([steer.messageId]);
      const local = await runtime.sendMessage('synthetic queued local', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-local-action' } });
      expect(local.delivery).toBe('queued');
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-system-turn', data: { stopReason: 'end_turn' } });
      await flush();
      expect(driver.last.sent).toHaveLength(3);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([local.messageId]);
      expect(runtime.getPendingWorkDiagnostic().pendingTurnsCount).toBe(1);
      expect(federationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(['synthetic-prior', 'synthetic-remote']);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-awaiting-turn', data: { trigger: 'prompt' } });
      await flush();
      expect(federationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(['synthetic-remote']);
      expect(runtime.getTurnInputs('synthetic-awaiting-turn').map((input) => input.messageId)).toEqual([awaiting.messageId]);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-awaiting-turn', data: { stopReason: 'end_turn' } });
      await flush();
      expect(driver.last.sent).toHaveLength(4);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-local-turn', data: { trigger: 'prompt' } });
      await flush();
      expect(federationTurnInputs(runtime.agentId)).toEqual([]);
      expect(runtime.getTurnInputs('synthetic-local-turn').map((input) => input.messageId)).toEqual([local.messageId]);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-local-turn', data: { stopReason: 'end_turn' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-prior-turn').map((input) => input.messageId)).toEqual([prior.messageId]);
      expect(runtime.hasPendingWork()).toBe(false);
      expect(transcript.flatMap((event) => event.type === 'queue_state' && event.data.transition.messageIds.includes(local.messageId)
        ? [event.data.transition.status] : [])).toEqual(['queued', 'dispatching', 'delivered']);
      expectDelivery(driver, ['synthetic prior', 'synthetic awaiting remote', 'synthetic system steer', 'synthetic queued local'], [
        ['turn_started', 'synthetic-prior-turn'], ['turn_ended', 'synthetic-prior-turn'],
        ['turn_started', 'synthetic-system-turn'], ['turn_ended', 'synthetic-system-turn'],
        ['turn_started', 'synthetic-awaiting-turn'], ['turn_ended', 'synthetic-awaiting-turn'],
        ['turn_started', 'synthetic-local-turn'], ['turn_ended', 'synthetic-local-turn'],
      ]);
    } finally { await cleanup(); }
  });

  it('attributes an idle prompt confirmed as steer only to the matching system turn', async () => {
    const { driver, runtime, gate, cleanup, own, assertLive, cancelled, restoreOnCleanup } = await setup();
    const held = gate();
    let entered!: () => void;
    const entry = own(new Promise<void>((resolve) => { entered = resolve; }));
    const send = driver.last.send.bind(driver.last);
    const sendSpy = vi.spyOn(driver.last, 'send').mockImplementation(async (content, delivery) => {
      assertLive();
      if (content.some((block) => block.type === 'text' && block.text === 'synthetic delayed steer')) {
        entered();
        await held.wait();
        return send(content, 'steer');
      }
      return send(content, delivery);
    });
    restoreOnCleanup(() => sendSpy.mockRestore());
    try {
      const sending = own(withFederationInput(remote, () => runtime.sendMessage('synthetic delayed steer', { source: 'mcp' })));
      await requireEntry(entry, sending, 'Synthetic delayed steer', assertLive, cancelled);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-system-turn', data: { trigger: 'system' } });
      await flush();
      expect(federationTurnInputs(runtime.agentId)).toEqual([]);
      held.release();
      const steered = await valueOf(sending);
      expect(steered.delivery).toBe('steer');
      expect(federationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(['synthetic-remote']);
      expect(runtime.getTurnInputs('synthetic-system-turn').map((input) => input.messageId)).toEqual([steered.messageId]);
      const local = await runtime.sendMessage('synthetic next local', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-local' } });
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-system-turn', data: { stopReason: 'end_turn' } });
      await flush();
      expect(driver.last.sent).toEqual([
        { content: [{ type: 'text', text: 'synthetic delayed steer' }], delivery: 'steer' },
        { content: [{ type: 'text', text: 'synthetic next local' }], delivery: 'prompt' },
      ]);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-local-turn', data: { trigger: 'prompt' } });
      await flush();
      expect(federationTurnInputs(runtime.agentId)).toEqual([]);
      expect(runtime.getTurnInputs('synthetic-local-turn').map((input) => input.messageId)).toEqual([local.messageId]);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-local-turn', data: { stopReason: 'end_turn' } });
      await flush();
      expectDelivery(driver, ['synthetic delayed steer', 'synthetic next local'], [
        ['turn_started', 'synthetic-system-turn'], ['turn_ended', 'synthetic-system-turn'],
        ['turn_started', 'synthetic-local-turn'], ['turn_ended', 'synthetic-local-turn'],
      ]);
      expect(runtime.hasPendingWork()).toBe(false);
    } finally { await cleanup(); }
  });

  it.each([false, true])('does not bind a stale steer completion to a replacement system turn (new session: %s)', async (replaceSession) => {
    const { driver, runtime, gate, cleanup, own, assertLive, cancelled, restoreOnCleanup } = await setup();
    const dispatch = gate();
    const receipt = gate();
    let entered!: () => void;
    let wrote!: () => void;
    const entry = own(new Promise<void>((resolve) => { entered = resolve; }));
    const written = own(new Promise<void>((resolve) => { wrote = resolve; }));
    const old = driver.last;
    const send = old.send.bind(old);
    const sendSpy = vi.spyOn(old, 'send').mockImplementation(async (content, delivery) => {
      assertLive();
      if (content.some((block) => block.type === 'text' && block.text === 'synthetic stale steer')) {
        entered();
        await dispatch.wait();
        await send(content, 'steer');
        wrote();
        await receipt.wait();
        return 'steer';
      }
      return send(content, delivery);
    });
    restoreOnCleanup(() => sendSpy.mockRestore());
    try {
      const sending = own(withFederationInput(remote, () => runtime.sendMessage('synthetic stale steer', { source: 'mcp' })));
      await requireEntry(entry, sending, 'Synthetic stale steer preparation', assertLive, cancelled);
      old.emit({ type: 'turn_started', turnId: 'synthetic-reused-system', data: { trigger: 'system' } });
      await flush();
      dispatch.release();
      await requireEntry(written, sending, 'Synthetic stale steer write', assertLive, cancelled);
      old.emit({ type: 'turn_ended', turnId: 'synthetic-reused-system', data: { stopReason: 'end_turn' } });
      await flush();
      if (replaceSession) await valueOf(own(runtime.clearContext()));
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-reused-system', data: { trigger: 'system' } });
      await flush();
      receipt.release();
      const stale = await valueOf(sending);
      expect(stale.delivery).toBe('steer');
      expect(federationTurnInputs(runtime.agentId)).toEqual([]);
      expect(runtime.getTurnInputs('synthetic-reused-system')).toEqual([]);
      const local = await runtime.sendMessage('synthetic after stale steer', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-after-stale' } });
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-reused-system', data: { stopReason: 'end_turn' } });
      await flush();
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-local-after-stale', data: { trigger: 'prompt' } });
      await flush();
      expect(federationTurnInputs(runtime.agentId)).toEqual([]);
      expect(runtime.getTurnInputs('synthetic-local-after-stale').map((input) => input.messageId)).toEqual([local.messageId]);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-local-after-stale', data: { stopReason: 'end_turn' } });
      await flush();
      expect(driver.sessions.flatMap((session) => session.sent)).toEqual([
        { content: [{ type: 'text', text: 'synthetic stale steer' }], delivery: 'steer' },
        { content: [{ type: 'text', text: 'synthetic after stale steer' }], delivery: 'prompt' },
      ]);
      expect(transcript.filter((event) => event.type === 'user_message').map((event) => event.data.messageId)).toEqual([stale.messageId, local.messageId]);
      expect(transcript.filter((event) => event.type === 'turn_started' || event.type === 'turn_ended')
        .map((event) => [event.type, event.turnId])).toEqual([
          ['turn_started', 'synthetic-reused-system'], ['turn_ended', 'synthetic-reused-system'],
          ['turn_started', 'synthetic-reused-system'], ['turn_ended', 'synthetic-reused-system'],
          ['turn_started', 'synthetic-local-after-stale'], ['turn_ended', 'synthetic-local-after-stale'],
        ]);
      expect(runtime.hasPendingWork()).toBe(false);
    } finally { await cleanup(); }
  });

  it('retains the first remote input after clearContext with a reused provider turn ID', async () => {
    const { driver, runtime, cleanup } = await setup();
    try {
      await withFederationInput({ ...remote, id: 'synthetic-old-session' }, () => runtime.sendMessage('synthetic old session input', { source: 'mcp' }));
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-reused-turn', data: { trigger: 'prompt' } });
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-reused-turn', data: { stopReason: 'end_turn' } });
      await flush();
      await runtime.clearContext();
      const next = await withFederationInput(remote, () => runtime.sendMessage('synthetic new session input', { source: 'mcp' }));
      expect(federationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(['synthetic-remote']);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-reused-turn', data: { trigger: 'prompt' } });
      await flush();
      expect(federationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(['synthetic-remote']);
      expect(runtime.getTurnInputs('synthetic-reused-turn').map((input) => input.messageId)).toEqual([next.messageId]);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-reused-turn', data: { stopReason: 'end_turn' } });
      await flush();
      expect(driver.sessions.flatMap((session) => session.sent)).toEqual([
        { content: [{ type: 'text', text: 'synthetic old session input' }], delivery: 'prompt' },
        { content: [{ type: 'text', text: 'synthetic new session input' }], delivery: 'prompt' },
      ]);
      const boundaries = transcript.filter((event) => event.type === 'turn_started' || event.type === 'turn_ended');
      expect(boundaries.map((event) => [event.type, event.turnId])).toEqual([
        ['turn_started', 'synthetic-reused-turn'], ['turn_ended', 'synthetic-reused-turn'],
        ['turn_started', 'synthetic-reused-turn'], ['turn_ended', 'synthetic-reused-turn'],
      ]);
      expect(new Set(boundaries.map((event) => event.sessionId)).size).toBe(2);
      const messages = transcript.filter((event) => event.type === 'user_message');
      expect(messages).toHaveLength(2);
      expect(new Set(messages.map((event) => event.data.messageId)).size).toBe(2);
      expect(runtime.hasPendingWork()).toBe(false);
    } finally { await cleanup(); }
  });

  it('does not let old activation prepare lineage after session replacement', async () => {
    const { driver, runtime, activation, gate, cleanup, own, assertLive, cancelled } = await setup();
    const held = gate();
    let entered!: () => void;
    const entry = own(new Promise<void>((resolve) => { entered = resolve; }));
    const rollback = vi.fn(async () => {});
    activation.mockImplementationOnce(async () => { entered(); await held.wait(); return rollback; });
    try {
      const sending = own(withFederationInput({ ...remote, id: 'synthetic-retired-session' }, () => runtime.sendMessage('synthetic retired input', { source: 'mcp' })));
      await requireEntry(entry, sending, 'Synthetic retired activation', assertLive, cancelled);
      await valueOf(own(runtime.clearContext()));
      const next = await withFederationInput(remote, () => runtime.sendMessage('synthetic replacement input', { source: 'mcp' }));
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-replacement-turn', data: { trigger: 'prompt' } });
      await flush();
      held.release();
      await expect(valueOf(sending)).rejects.toThrow('The original chat session changed before input dispatch.');
      expect(rollback).toHaveBeenCalledTimes(1);
      expect(federationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(['synthetic-remote']);
      expect(runtime.getTurnInputs('synthetic-replacement-turn').map((input) => input.messageId)).toEqual([next.messageId]);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-replacement-turn', data: { stopReason: 'end_turn' } });
      await flush();
      expect(driver.sessions.flatMap((session) => session.sent)).toEqual([{ content: [{ type: 'text', text: 'synthetic replacement input' }], delivery: 'prompt' }]);
      expect(transcript.filter((event) => event.type === 'user_message').map((event) => event.data.messageId)).toEqual([next.messageId]);
      expect(transcript.filter((event) => event.type === 'turn_started' || event.type === 'turn_ended').map((event) => [event.type, event.turnId])).toEqual([
        ['turn_started', 'synthetic-replacement-turn'], ['turn_ended', 'synthetic-replacement-turn'],
      ]);
      expect(runtime.hasPendingWork()).toBe(false);
    } finally { await cleanup(); }
  });

  it.each(['start', 'end'] as const)('preserves causal ownership when a remote arrives before %s publication', async (boundary) => {
    const test = await setup();
    const { driver, runtime, cleanup, own, assertLive, cancelled, restoreOnCleanup } = test;
    let nativeRunning = false;
    const modes: Array<{ requested: string; actual: string }> = [];
    const send = driver.last.send.bind(driver.last);
    const sendSpy = vi.spyOn(driver.last, 'send').mockImplementation(async (content, requested) => {
      assertLive();
      const actual = nativeRunning ? 'steer' : 'prompt';
      nativeRunning = true;
      modes.push({ requested, actual });
      return send(content, actual);
    });
    restoreOnCleanup(() => sendSpy.mockRestore());
    let published!: () => void;
    const publication = own(new Promise<void>((resolve) => { published = resolve; }));
    const type = boundary === 'start' ? 'turn_started' : 'turn_ended';
    restoreOnCleanup(runtime.onEvent((event) => { if (event.type === type && event.turnId === 'synthetic-first-turn') published(); }));
    try {
      const first = await withFederationInput({ ...remote, id: 'synthetic-first-cause' }, () => runtime.sendMessage('synthetic first input', { source: 'mcp' }));
      if (boundary === 'end') {
        driver.last.emit({ type: 'turn_started', turnId: 'synthetic-first-turn', data: { trigger: 'prompt' } });
        await flush();
      }
      const append = holdTurnAppend(test, type, 'synthetic-first-turn');
      if (boundary === 'start') driver.last.emit({ type: 'turn_started', turnId: 'synthetic-first-turn', data: { trigger: 'prompt' } });
      else {
        nativeRunning = false;
        driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-first-turn', data: { stopReason: 'end_turn' } });
      }
      await requireEntry(append.entry, publication, 'Synthetic lifecycle append', assertLive, cancelled);
      let entering!: () => void;
      const entry = own(new Promise<void>((resolve) => { entering = resolve; }));
      const sending = own(withFederationInput(remote, () => runtime.sendMessage('synthetic later remote', {
        source: 'mcp', taskId: 'synthetic-publication-task', submit: false,
        ...(boundary === 'start' ? { delivery: 'queued' as const } : {}),
        routed: [{ sender: { agentId: 'synthetic-sender', name: 'Synthetic sender' }, text: 'synthetic later remote' }],
        beforeInput: () => { assertLive(); entering(); },
      })));
      await requireEntry(entry, sending, 'Synthetic remote arrival', assertLive, cancelled);
      // Only the append and publication waits are held; fake preparation and
      // transport operations otherwise settle through the existing flush.
      await flush();
      expect(driver.last.sent).toHaveLength(1);
      expect(federationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(['synthetic-first-cause']);
      append.release();
      await valueOf(publication);
      const later = await valueOf(sending);
      if (boundary === 'start') {
        expect(later.delivery).toBe('queued');
        expect(driver.last.sent).toHaveLength(1);
        expect(runtime.getQueueState().queuedMessageIds).toEqual([later.messageId]);
        expect(runtime.getTurnInputs('synthetic-first-turn').map((input) => input.messageId)).toEqual([first.messageId]);
        expect(federationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(['synthetic-first-cause']);
        nativeRunning = false;
        driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-first-turn', data: { stopReason: 'end_turn' } });
        await flush();
      } else expect(later.delivery).toBe('prompt');
      expect(modes).toEqual([{ requested: 'prompt', actual: 'prompt' }, { requested: 'prompt', actual: 'prompt' }]);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-later-turn', data: { trigger: 'prompt' } });
      await flush();
      expect(federationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(['synthetic-remote']);
      expect(runtime.getTurnInputs('synthetic-first-turn').map((input) => input.messageId)).toEqual([first.messageId]);
      expect(runtime.getTurnInputs('synthetic-later-turn').map((input) => input.messageId)).toEqual([later.messageId]);
      nativeRunning = false;
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-later-turn', data: { stopReason: 'end_turn' } });
      await flush();
      expectDelivery(driver, ['synthetic first input', 'synthetic later remote'], [
        ['turn_started', 'synthetic-first-turn'], ['turn_ended', 'synthetic-first-turn'],
        ['turn_started', 'synthetic-later-turn'], ['turn_ended', 'synthetic-later-turn'],
      ]);
      expect(runtime.hasPendingWork()).toBe(false);
    } finally { await cleanup(); }
  });

  it('settles a confirmed steer only after its observed system start is published', async () => {
    const test = await setup();
    const { driver, runtime, cleanup, own, assertLive, cancelled, restoreOnCleanup } = test;
    const append = holdTurnAppend(test, 'turn_started', 'synthetic-system-publication');
    const send = driver.last.send.bind(driver.last);
    const sendSpy = vi.spyOn(driver.last, 'send').mockImplementationOnce(async (content) => {
      assertLive();
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-system-publication', data: { trigger: 'system' } });
      await valueOf(append.entry);
      assertLive();
      return send(content, 'steer');
    });
    restoreOnCleanup(() => sendSpy.mockRestore());
    try {
      const sending = own(withFederationInput(remote, () => runtime.sendMessage('synthetic accepted steer', { source: 'mcp' })));
      await requireEntry(append.entry, sending, 'Synthetic steer lifecycle append', assertLive, cancelled);
      await flush();
      expect(driver.last.sent).toEqual([{ content: [{ type: 'text', text: 'synthetic accepted steer' }], delivery: 'steer' }]);
      expect(federationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(['synthetic-remote']);
      append.release();
      const accepted = await valueOf(sending);
      expect(accepted.delivery).toBe('steer');
      expect(federationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(['synthetic-remote']);
      expect(runtime.getTurnInputs('synthetic-system-publication').map((input) => input.messageId)).toEqual([accepted.messageId]);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-system-publication', data: { stopReason: 'end_turn' } });
      await flush();
      expectDelivery(driver, ['synthetic accepted steer'], [
        ['turn_started', 'synthetic-system-publication'], ['turn_ended', 'synthetic-system-publication'],
      ]);
      expect(runtime.hasPendingWork()).toBe(false);
    } finally { await cleanup(); }
  });

  it('allows a turn-end drain to await a reentrant send after lifecycle publication', async () => {
    const test = await setup();
    const { driver, runtime, cleanup, own, assertLive, cancelled, restoreOnCleanup } = test;
    let published!: () => void;
    const publication = own(new Promise<void>((resolve) => { published = resolve; }));
    restoreOnCleanup(runtime.onEvent((event) => { if (event.type === 'turn_ended' && event.turnId === 'synthetic-first-turn') published(); }));
    let completed!: () => void;
    let failed!: (error: unknown) => void;
    const drainSettlement = own(new Promise<void>((resolve, reject) => { completed = resolve; failed = reject; }));
    const reentrantIds: string[] = [];
    try {
      const first = await runtime.sendMessage('synthetic first input', { source: 'user' });
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-first-turn', data: { trigger: 'prompt' } });
      await flush();
      const append = holdTurnAppend(test, 'turn_ended', 'synthetic-first-turn');
      const seam = runtime as unknown as { drainQueue: () => Promise<void> };
      const drain = seam.drainQueue.bind(runtime);
      const drainSpy = vi.spyOn(seam, 'drainQueue').mockImplementationOnce(async () => {
        try {
          assertLive();
          const sent = await valueOf(own(runtime.sendMessage('synthetic reentrant input', { source: 'action' })));
          assertLive();
          reentrantIds.push(sent.messageId);
          await drain();
          completed();
        } catch (error) { failed(error); throw error; }
      });
      restoreOnCleanup(() => drainSpy.mockRestore());
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-first-turn', data: { stopReason: 'end_turn' } });
      await requireEntry(append.entry, publication, 'Synthetic reentrant lifecycle append', assertLive, cancelled);
      append.release();
      await valueOf(drainSettlement);
      expect(reentrantIds).toHaveLength(1);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-reentrant-turn', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-first-turn').map((input) => input.messageId)).toEqual([first.messageId]);
      expect(runtime.getTurnInputs('synthetic-reentrant-turn').map((input) => input.messageId)).toEqual(reentrantIds);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-reentrant-turn', data: { stopReason: 'end_turn' } });
      await flush();
      expectDelivery(driver, ['synthetic first input', 'synthetic reentrant input'], [
        ['turn_started', 'synthetic-first-turn'], ['turn_ended', 'synthetic-first-turn'],
        ['turn_started', 'synthetic-reentrant-turn'], ['turn_ended', 'synthetic-reentrant-turn'],
      ]);
      expect(runtime.hasPendingWork()).toBe(false);
    } finally { await cleanup(); }
  });

  it('rejects an old publication waiter on clearContext and preserves the replacement input', async () => {
    const test = await setup();
    const { driver, runtime, cleanup, own, assertLive, cancelled, restoreOnCleanup } = test;
    let published!: () => void;
    const publication = own(new Promise<void>((resolve) => { published = resolve; }));
    restoreOnCleanup(runtime.onEvent((event) => { if (event.type === 'turn_started' && event.turnId === 'synthetic-old-turn') published(); }));
    try {
      await withFederationInput({ ...remote, id: 'synthetic-old-cause' }, () => runtime.sendMessage('synthetic old input', { source: 'mcp' }));
      const append = holdTurnAppend(test, 'turn_started', 'synthetic-old-turn');
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-old-turn', data: { trigger: 'prompt' } });
      await requireEntry(append.entry, publication, 'Synthetic old lifecycle append', assertLive, cancelled);
      let entered!: () => void;
      const entry = own(new Promise<void>((resolve) => { entered = resolve; }));
      const sending = own(withFederationInput({ ...remote, id: 'synthetic-cancelled-cause' }, () => runtime.sendMessage('synthetic cancelled arrival', {
        source: 'mcp', beforeInput: () => { assertLive(); entered(); },
      })));
      await requireEntry(entry, sending, 'Synthetic old waiter', assertLive, cancelled);
      await flush();
      expect(driver.last.sent).toHaveLength(1);
      const clearing = own(runtime.clearContext(assertLive));
      await expect(valueOf(sending)).rejects.toThrow('The original chat session changed before input dispatch.');
      append.release();
      await valueOf(clearing);
      const next = await withFederationInput(remote, () => runtime.sendMessage('synthetic replacement input', { source: 'mcp' }));
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-new-turn', data: { trigger: 'prompt' } });
      await flush();
      expect(federationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(['synthetic-remote']);
      expect(runtime.getTurnInputs('synthetic-new-turn').map((input) => input.messageId)).toEqual([next.messageId]);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-new-turn', data: { stopReason: 'end_turn' } });
      await flush();
      expect(driver.sessions.flatMap((session) => session.sent)).toEqual([
        { content: [{ type: 'text', text: 'synthetic old input' }], delivery: 'prompt' },
        { content: [{ type: 'text', text: 'synthetic replacement input' }], delivery: 'prompt' },
      ]);
      const messages = transcript.filter((event) => event.type === 'user_message');
      expect(messages).toHaveLength(2);
      expect(new Set(messages.map((event) => event.data.messageId)).size).toBe(2);
      expect(messages.map((event) => event.data.messageId)).toContain(next.messageId);
      expect(transcript.filter((event) => event.type === 'turn_started' || event.type === 'turn_ended').map((event) => [event.type, event.turnId])).toEqual([
        ['turn_started', 'synthetic-old-turn'],
        ['turn_started', 'synthetic-new-turn'], ['turn_ended', 'synthetic-new-turn'],
      ]);
      expect(runtime.hasPendingWork()).toBe(false);
    } finally { await cleanup(); }
  });

  it('keeps a half-published turn end holding back delivery when the clear\'s close is refused and the old session returns', async () => {
    const test = await setup();
    const { driver, runtime, cleanup, own, assertLive, cancelled, restoreOnCleanup } = test;
    let published!: () => void;
    const publication = own(new Promise<void>((resolve) => { published = resolve; }));
    restoreOnCleanup(runtime.onEvent((event) => { if (event.type === 'turn_ended' && event.turnId === 'synthetic-refused-turn') published(); }));
    try {
      const first = await withFederationInput({ ...remote, id: 'synthetic-first-cause' }, () => runtime.sendMessage('synthetic first input', { source: 'mcp' }));
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-refused-turn', data: { trigger: 'prompt' } });
      await flush();
      const old = driver.last;
      const append = holdTurnAppend(test, 'turn_ended', 'synthetic-refused-turn');
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-refused-turn', data: { stopReason: 'end_turn' } });
      await requireEntry(append.entry, publication, 'Synthetic half-published turn end', assertLive, cancelled);
      let entered!: () => void;
      const entry = own(new Promise<void>((resolve) => { entered = resolve; }));
      let arrivalSettled = false;
      const sending = own(withFederationInput({ ...remote, id: 'synthetic-concurrent-cause' }, () => runtime.sendMessage('synthetic concurrent remote', {
        source: 'mcp', beforeInput: () => { assertLive(); entered(); },
      })));
      void sending.then(() => { arrivalSettled = true; });
      await requireEntry(entry, sending, 'Synthetic concurrent delivery', assertLive, cancelled);
      const refusal = new Error('synthetic refused close');
      const closeSpy = vi.spyOn(old, 'close').mockRejectedValueOnce(refusal);
      restoreOnCleanup(() => closeSpy.mockRestore());
      const clearing = own(runtime.clearContext());
      const cleared = await valueOf(clearing).then(() => undefined, (error: unknown) => error);
      await flush();
      // The close was refused: the old session returned, and its turn end is still unsettled.
      expect(cleared).toBe(refusal);
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(driver.sessions).toHaveLength(1);
      expect(arrivalSettled).toBe(false);
      expect(old.sent).toHaveLength(1);
      // A fresh delivery after the refusal must wait on the same unsettled boundary, not
      // find the shared publication reference cleared while the original waiter stays blocked.
      let enteredFresh!: () => void;
      const freshEntry = own(new Promise<void>((resolve) => { enteredFresh = resolve; }));
      let freshSettled = false;
      const fresh = own(runtime.sendMessage('synthetic fresh delivery after refusal', {
        source: 'user', beforeInput: () => { assertLive(); enteredFresh(); },
      }));
      void fresh.then(() => { freshSettled = true; });
      await requireEntry(freshEntry, fresh, 'Synthetic fresh delivery after the refused close', assertLive, cancelled);
      await flush();
      expect(arrivalSettled).toBe(false);
      expect(freshSettled).toBe(false);
      expect(old.sent).toHaveLength(1);
      expect(old.sent.map((item) => item.content)).toEqual([[{ type: 'text', text: 'synthetic first input' }]]);
      append.release();
      await valueOf(publication);
      const later = await valueOf(sending);
      const freshResult = await valueOf(fresh);
      // Only now does the boundary settle and both arrivals take their normal disposition, in order, on the same session.
      expect(later.delivery).toBe('prompt');
      expect(freshResult.delivery).toBe('prompt');
      expect(old.sent.map((item) => item.content)).toEqual([
        [{ type: 'text', text: 'synthetic first input' }], [{ type: 'text', text: 'synthetic concurrent remote' }],
        [{ type: 'text', text: 'synthetic fresh delivery after refusal' }],
      ]);
      expect(driver.sessions).toHaveLength(1);
      // Only the first input belongs to the refused turn; neither later input was folded into it.
      expect(runtime.getTurnInputs('synthetic-refused-turn').map((input) => input.messageId)).toEqual([first.messageId]);
      old.emit({ type: 'turn_started', turnId: 'synthetic-after-refusal-turn', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-refused-turn').map((input) => input.messageId)).toEqual([first.messageId]);
      expect(runtime.getTurnInputs('synthetic-after-refusal-turn').map((input) => input.messageId)).not.toContain(first.messageId);
      // The concurrent remote and fresh delivery were folded into this one start, so neither owns it.
      expect(runtime.getTurnInputs('synthetic-after-refusal-turn')).toEqual([]);
      expect(federationAncestryKnown(runtime.agentId)).toBe(false);
      expect(() => requireKnownFederationTurnInputs(runtime.agentId)).toThrow('Causal input ancestry is unknown');
      old.emit({ type: 'turn_ended', turnId: 'synthetic-after-refusal-turn', data: { stopReason: 'end_turn' } });
      await flush();
      // The one remaining reservation is the folded-prompt debt: two accepted prompts, one provider start.
      expect(runtime.getPendingWorkDiagnostic().pendingTurnsCount).toBe(1);
      // Two prompts folded into one start leave one reservation recorded; nothing is held in the queue.
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
    } finally { await cleanup(); }
  });

  it.each([1, 2])('holds causal input behind %s separately queued native input turns', async (count) => {
    const { driver, runtime, cleanup } = await setup();
    try {
      const initial = await withFederationInput({ ...remote, id: 'synthetic-initial-cause' }, () => runtime.sendMessage('synthetic initial input', { source: 'mcp' }));
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-initial-turn', data: { trigger: 'prompt' } });
      await flush();
      const queuedIds: string[] = [];
      for (let i = 0; i < count; i++) {
        const accepted = await runtime.sendMessage(`synthetic native queued ${i}`, { source: 'user', delivery: 'queued' });
        expect(accepted.delivery).toBe('queued');
        queuedIds.push(accepted.messageId);
      }
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-initial-turn', data: { stopReason: 'end_turn' } });
      await flush();
      const remoteInput = await withFederationInput(remote, () => runtime.sendMessage('synthetic held remote', { source: 'mcp', delivery: 'queued' }));
      expect(remoteInput.delivery).toBe('queued');
      expect(driver.last.sent).toHaveLength(count + 1);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([remoteInput.messageId]);
      expect(runtime.getPendingWorkDiagnostic().pendingTurnsCount).toBe(count);
      for (let i = 0; i < count; i++) {
        driver.last.emit({ type: 'turn_started', turnId: `synthetic-native-turn-${i}`, data: { trigger: 'queued' } });
        await flush();
        expect(federationTurnInputs(runtime.agentId)).toEqual([]);
        expect(runtime.getTurnInputs(`synthetic-native-turn-${i}`).map((input) => input.messageId)).toEqual(count === 1 ? [queuedIds[i]] : []);
        expect(runtime.getQueueState().queuedMessageIds).toEqual([remoteInput.messageId]);
        driver.last.emit({ type: 'turn_ended', turnId: `synthetic-native-turn-${i}`, data: { stopReason: 'end_turn' } });
        await flush();
        if (i + 1 < count) {
          expect(driver.last.sent).toHaveLength(count + 1);
          expect(runtime.getPendingWorkDiagnostic().pendingTurnsCount).toBe(count - i - 1);
          expect(runtime.getQueueState().queuedMessageIds).toEqual([remoteInput.messageId]);
        }
      }
      expect(driver.last.sent).toHaveLength(count + 2);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-remote-turn', data: { trigger: 'prompt' } });
      await flush();
      expect(federationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(count === 1 ? ['synthetic-remote'] : []);
      expect(federationAncestryKnown(runtime.agentId)).toBe(count === 1);
      expect(runtime.getTurnInputs('synthetic-remote-turn').map((input) => input.messageId)).toEqual(count === 1 ? [remoteInput.messageId] : []);
      expect(runtime.getTurnInputs('synthetic-initial-turn').map((input) => input.messageId)).toEqual([initial.messageId]);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-remote-turn', data: { stopReason: 'end_turn' } });
      await flush();
      expect(driver.last.sent).toEqual([
        { content: [{ type: 'text', text: 'synthetic initial input' }], delivery: 'prompt' },
        ...queuedIds.map((_, i) => ({ content: [{ type: 'text', text: `synthetic native queued ${i}` }], delivery: 'queued' })),
        { content: [{ type: 'text', text: 'synthetic held remote' }], delivery: 'prompt' },
      ]);
      expect(transcript.filter((event) => event.type === 'user_message').map((event) => event.data.messageId)).toEqual([initial.messageId, ...queuedIds, remoteInput.messageId]);
      expect(transcript.filter((event) => event.type === 'turn_started' || event.type === 'turn_ended').map((event) => [event.type, event.turnId])).toEqual([
        ['turn_started', 'synthetic-initial-turn'], ['turn_ended', 'synthetic-initial-turn'],
        ...queuedIds.flatMap((_, i) => [['turn_started', `synthetic-native-turn-${i}`], ['turn_ended', `synthetic-native-turn-${i}`]]),
        ['turn_started', 'synthetic-remote-turn'], ['turn_ended', 'synthetic-remote-turn'],
      ]);
      expect(runtime.hasPendingWork()).toBe(false);
    } finally { await cleanup(); }
  });

  it.each(['after-start', 'after-end'] as const)('does not recreate a native queued fence when acceptance settles %s', async (settlement) => {
    const { driver, runtime, gate, cleanup, own, assertLive, cancelled, restoreOnCleanup } = await setup();
    const held = gate();
    let entered!: () => void;
    const entry = own(new Promise<void>((resolve) => { entered = resolve; }));
    const send = driver.last.send.bind(driver.last);
    const sendSpy = vi.spyOn(driver.last, 'send').mockImplementation(async (content, delivery) => {
      assertLive();
      const actual = await send(content, delivery);
      if (content.some((block) => block.type === 'text' && block.text === 'synthetic delayed queued input')) { entered(); await held.wait(); }
      return actual;
    });
    restoreOnCleanup(() => sendSpy.mockRestore());
    try {
      const initial = await runtime.sendMessage('synthetic initial input', { source: 'user' });
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-initial-turn', data: { trigger: 'prompt' } });
      await flush();
      const sending = own(runtime.sendMessage('synthetic delayed queued input', { source: 'user', delivery: 'queued' }));
      await requireEntry(entry, sending, 'Synthetic native queued acceptance', assertLive, cancelled);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-initial-turn', data: { stopReason: 'end_turn' } });
      await flush();
      const remoteInput = await withFederationInput(remote, () => runtime.sendMessage('synthetic held remote', { source: 'mcp', delivery: 'queued' }));
      expect(driver.last.sent).toHaveLength(2);
      expect(remoteInput.delivery).toBe('queued');
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-queued-turn', data: { trigger: 'queued' } });
      await flush();
      const observedIds = runtime.getTurnInputs('synthetic-queued-turn').map((input) => input.messageId);
      expect(observedIds).toHaveLength(1);
      expect(federationTurnInputs(runtime.agentId)).toEqual([]);
      if (settlement === 'after-end') {
        driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-queued-turn', data: { stopReason: 'end_turn' } });
        await flush();
        expect(driver.last.sent).toHaveLength(3);
      }
      held.release();
      const queued = await valueOf(sending);
      expect(queued.delivery).toBe('queued');
      expect(observedIds).toEqual([queued.messageId]);
      if (settlement === 'after-start') {
        driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-queued-turn', data: { stopReason: 'end_turn' } });
        await flush();
      }
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-remote-turn', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-remote-turn').map((input) => input.messageId)).toEqual([remoteInput.messageId]);
      expect(federationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(['synthetic-remote']);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-remote-turn', data: { stopReason: 'end_turn' } });
      await flush();
      const later = await withFederationInput({ ...remote, id: 'synthetic-after-completed-generation' }, () => runtime.sendMessage('synthetic later prompt', { source: 'mcp', delivery: 'queued' }));
      expect(later.delivery).toBe('prompt');
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-later-turn', data: { trigger: 'prompt' } });
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-later-turn', data: { stopReason: 'end_turn' } });
      await flush();
      expect(driver.last.sent).toEqual([
        { content: [{ type: 'text', text: 'synthetic initial input' }], delivery: 'prompt' },
        { content: [{ type: 'text', text: 'synthetic delayed queued input' }], delivery: 'queued' },
        { content: [{ type: 'text', text: 'synthetic held remote' }], delivery: 'prompt' },
        { content: [{ type: 'text', text: 'synthetic later prompt' }], delivery: 'prompt' },
      ]);
      expect(transcript.filter((event) => event.type === 'user_message').map((event) => event.data.messageId)).toEqual([initial.messageId, remoteInput.messageId, queued.messageId, later.messageId]);
      expect(transcript.filter((event) => event.type === 'turn_started' || event.type === 'turn_ended').map((event) => [event.type, event.turnId])).toEqual([
        ['turn_started', 'synthetic-initial-turn'], ['turn_ended', 'synthetic-initial-turn'],
        ['turn_started', 'synthetic-queued-turn'], ['turn_ended', 'synthetic-queued-turn'],
        ['turn_started', 'synthetic-remote-turn'], ['turn_ended', 'synthetic-remote-turn'],
        ['turn_started', 'synthetic-later-turn'], ['turn_ended', 'synthetic-later-turn'],
      ]);
      expect(runtime.hasPendingWork()).toBe(false);
    } finally { await cleanup(); }
  });

  it('retires only a refused native queued attempt and preserves another accepted reservation', async () => {
    const { driver, runtime, cleanup, assertLive, restoreOnCleanup } = await setup();
    const failure = new Error('Synthetic queued input refused');
    const send = driver.last.send.bind(driver.last);
    const sendSpy = vi.spyOn(driver.last, 'send').mockImplementation(async (content, delivery) => {
      assertLive();
      if (content.some((block) => block.type === 'text' && block.text === 'synthetic refused queued input')) throw failure;
      return send(content, delivery);
    });
    restoreOnCleanup(() => sendSpy.mockRestore());
    try {
      const initial = await runtime.sendMessage('synthetic initial input', { source: 'user' });
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-initial-turn', data: { trigger: 'prompt' } });
      await flush();
      const queued = await runtime.sendMessage('synthetic accepted queued input', { source: 'user', delivery: 'queued' });
      await expect(runtime.sendMessage('synthetic refused queued input', { source: 'user', delivery: 'queued' })).rejects.toBe(failure);
      expect(runtime.getPendingWorkDiagnostic().pendingTurnsCount).toBe(1);
      // A generic rejection is not a provider no-turn receipt. It cannot
      // establish the other submission's identity for a later start.
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-initial-turn', data: { stopReason: 'end_turn' } });
      await flush();
      const remoteInput = await withFederationInput(remote, () => runtime.sendMessage('synthetic held remote', { source: 'mcp', delivery: 'queued' }));
      expect(driver.last.sent).toHaveLength(2);
      expect(remoteInput.delivery).toBe('queued');
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-queued-turn', data: { trigger: 'queued' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-queued-turn')).toEqual([]);
      expect(federationTurnInputs(runtime.agentId)).toEqual([]);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-queued-turn', data: { stopReason: 'end_turn' } });
      await flush();
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-remote-turn', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-remote-turn')).toEqual([]);
      expect(federationTurnInputs(runtime.agentId)).toEqual([]);
      expect(federationAncestryKnown(runtime.agentId)).toBe(false);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-remote-turn', data: { stopReason: 'end_turn' } });
      await flush();
      expect(transcript.filter((event) => event.type === 'user_message').map((event) => event.data.messageId)).toEqual([initial.messageId, queued.messageId, remoteInput.messageId]);
      expectDelivery(driver, ['synthetic initial input', 'synthetic accepted queued input', 'synthetic held remote'], [
        ['turn_started', 'synthetic-initial-turn'], ['turn_ended', 'synthetic-initial-turn'],
        ['turn_started', 'synthetic-queued-turn'], ['turn_ended', 'synthetic-queued-turn'],
        ['turn_started', 'synthetic-remote-turn'], ['turn_ended', 'synthetic-remote-turn'],
      ]);
      expect(runtime.hasPendingWork()).toBe(false);
    } finally { await cleanup(); }
  });

  it('preserves an unsent prepared queue item and its metadata through freeze, then writes it once', async () => {
    const { driver, runtime, activation, gate, cleanup, own, assertLive, cancelled, restoreOnCleanup } = await setup();
    const held = gate();
    let entered!: () => void;
    const entry = own(new Promise<void>((resolve) => { entered = resolve; }));
    let completed!: () => void;
    let failed!: (error: unknown) => void;
    const drainSettlement = own(new Promise<void>((resolve, reject) => { completed = resolve; failed = reject; }));
    const rollback = vi.fn(async () => {});
    const settled = vi.fn();
    let freeze: ReturnType<typeof runtime.freezeQueueForStop> | undefined;
    restoreOnCleanup(() => freeze?.release(true));
    const routed = [{ sender: { agentId: 'synthetic-sender', name: 'Synthetic sender' }, text: 'synthetic preserved first' }];
    try {
      const initial = await runtime.sendMessage('synthetic initial input', { source: 'user' });
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-initial-turn', data: { trigger: 'prompt' } });
      await flush();
      const first = await withFederationInput(remote, () => runtime.sendMessage('synthetic preserved first', {
        source: 'mcp', taskId: 'synthetic-preserved-task', submit: false, delivery: 'queued', routed,
      }));
      const second = await runtime.sendMessage('synthetic preserved second', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-preserved-action', onSettled: settled } });
      const expected = runtime.getPendingSnapshot().queuedMessages;
      expect(expected).toEqual([
        { messageId: first.messageId, source: 'mcp', queuedAt: 1000, text: 'synthetic preserved first' },
        { messageId: second.messageId, source: 'action', queuedAt: 1000, text: 'synthetic preserved second' },
      ]);
      activation.mockImplementationOnce(async () => { entered(); await held.wait(); return rollback; });
      const seam = runtime as unknown as { drainQueue: () => Promise<void> };
      const drain = seam.drainQueue.bind(runtime);
      const drainSpy = vi.spyOn(seam, 'drainQueue').mockImplementationOnce(async () => {
        try { await drain(); completed(); }
        catch (error) { failed(error); throw error; }
      });
      restoreOnCleanup(() => drainSpy.mockRestore());
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-initial-turn', data: { stopReason: 'end_turn' } });
      await requireEntry(entry, drainSettlement, 'Synthetic frozen preparation', assertLive, cancelled);
      freeze = runtime.freezeQueueForStop();
      // Snapshot evidence is taken while activation is still suspended, not
      // only after the item has been returned to the ordinary queue.
      expect(freeze.snapshot().queuedMessages).toEqual(expected);
      expect(driver.last.sent).toHaveLength(1);
      held.release();
      await valueOf(drainSettlement);
      expect(rollback).toHaveBeenCalledTimes(1);
      expect(freeze.snapshot().queuedMessages).toEqual(expected);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([first.messageId, second.messageId]);
      expect(runtime.getPendingWorkDiagnostic().pendingTurnsCount).toBe(0);
      expect(driver.last.sent).toHaveLength(1);
      expect(federationTurnInputs(runtime.agentId)).toEqual([]);
      expect(settled).not.toHaveBeenCalled();
      freeze.release();
      await flush();
      expect(driver.last.sent).toHaveLength(2);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([second.messageId]);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-preserved-first-turn', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-preserved-first-turn').map((input) => input.messageId)).toEqual([first.messageId]);
      expect(federationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(['synthetic-remote']);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-preserved-first-turn', data: { stopReason: 'end_turn' } });
      await flush();
      expect(settled).toHaveBeenCalledExactlyOnceWith('delivered');
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-preserved-second-turn', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-preserved-second-turn').map((input) => input.messageId)).toEqual([second.messageId]);
      expect(federationTurnInputs(runtime.agentId)).toEqual([]);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-preserved-second-turn', data: { stopReason: 'end_turn' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-initial-turn').map((input) => input.messageId)).toEqual([initial.messageId]);
      expect(transcript.flatMap((event) => event.type === 'user_message' && event.data.messageId === first.messageId ? [event.data.routed] : [])).toEqual([routed]);
      expect(transcript.flatMap((event) => event.type === 'queue_state' && event.data.transition.messageIds.includes(first.messageId)
        ? [event.data.transition.status] : [])).toEqual(['queued', 'dispatching', 'queued', 'dispatching', 'delivered']);
      expectDelivery(driver, ['synthetic initial input', 'synthetic preserved first', 'synthetic preserved second'], [
        ['turn_started', 'synthetic-initial-turn'], ['turn_ended', 'synthetic-initial-turn'],
        ['turn_started', 'synthetic-preserved-first-turn'], ['turn_ended', 'synthetic-preserved-first-turn'],
        ['turn_started', 'synthetic-preserved-second-turn'], ['turn_ended', 'synthetic-preserved-second-turn'],
      ]);
      expect(runtime.hasPendingWork()).toBe(false);
    } finally { await cleanup(); }
  });

  it('rechecks freeze after an arrival waits for lifecycle publication', async () => {
    const test = await setup();
    const { driver, runtime, cleanup, own, assertLive, cancelled, restoreOnCleanup } = test;
    let freeze: ReturnType<typeof runtime.freezeQueueForStop> | undefined;
    restoreOnCleanup(() => freeze?.release(true));
    let published!: () => void;
    const publication = own(new Promise<void>((resolve) => { published = resolve; }));
    restoreOnCleanup(runtime.onEvent((event) => { if (event.type === 'turn_ended' && event.turnId === 'synthetic-initial-turn') published(); }));
    try {
      await runtime.sendMessage('synthetic initial input', { source: 'user' });
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-initial-turn', data: { trigger: 'prompt' } });
      await flush();
      const append = holdTurnAppend(test, 'turn_ended', 'synthetic-initial-turn');
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-initial-turn', data: { stopReason: 'end_turn' } });
      await requireEntry(append.entry, publication, 'Synthetic frozen publication', assertLive, cancelled);
      let entered!: () => void;
      const entry = own(new Promise<void>((resolve) => { entered = resolve; }));
      const sending = own(withFederationInput(remote, () => runtime.sendMessage('synthetic frozen arrival', {
        source: 'mcp', beforeInput: () => { assertLive(); entered(); },
      })));
      await requireEntry(entry, sending, 'Synthetic frozen arrival', assertLive, cancelled);
      freeze = runtime.freezeQueueForStop();
      append.release();
      await expect(valueOf(sending)).rejects.toThrow('Agent queue is frozen while stopping for preservation.');
      expect(driver.last.sent).toHaveLength(1);
      expect(freeze.snapshot().queuedMessages).toEqual([]);
      freeze.release();
      const next = await withFederationInput(remote, () => runtime.sendMessage('synthetic unfrozen input', { source: 'mcp' }));
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-unfrozen-turn', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-unfrozen-turn').map((input) => input.messageId)).toEqual([next.messageId]);
      expect(federationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(['synthetic-remote']);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-unfrozen-turn', data: { stopReason: 'end_turn' } });
      await flush();
      expectDelivery(driver, ['synthetic initial input', 'synthetic unfrozen input'], [
        ['turn_started', 'synthetic-initial-turn'], ['turn_ended', 'synthetic-initial-turn'],
        ['turn_started', 'synthetic-unfrozen-turn'], ['turn_ended', 'synthetic-unfrozen-turn'],
      ]);
      expect(runtime.hasPendingWork()).toBe(false);
    } finally { await cleanup(); }
  });

  it.each([false, true])('accounts for native queued progress without inventing ownership ahead of generic debt without a rescue start (late acceptance: %s)', async (late) => {
    const { driver, runtime, gate, cleanup, own, assertLive, cancelled, restoreOnCleanup } = await setup();
    const held = gate();
    let entered!: () => void;
    const entry = own(new Promise<void>((resolve) => { entered = resolve; }));
    const send = driver.last.send.bind(driver.last);
    const sendSpy = vi.spyOn(driver.last, 'send').mockImplementation(async (content, delivery) => {
      assertLive();
      const actual = await send(content, delivery);
      if (content.some((block) => block.type === 'text' && block.text === 'synthetic queued Q')) {
        entered(); if (late) await held.wait();
      }
      return actual;
    });
    restoreOnCleanup(() => sendSpy.mockRestore());
    try {
      const first = await runtime.sendMessage('synthetic first coalesced input', { source: 'user' });
      const debt = await runtime.sendMessage('synthetic generic debt D', { source: 'user' });
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-coalesced-T', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-coalesced-T')).toEqual([]);
      expect(runtime.getPendingWorkDiagnostic().pendingTurnsCount).toBe(1);
      const sending = own(runtime.sendMessage('synthetic queued Q', { source: 'user', delivery: 'queued' }));
      await requireEntry(entry, sending, 'Synthetic queued Q acceptance', assertLive, cancelled);
      if (!late) expect((await valueOf(sending)).delivery).toBe('queued');
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-coalesced-T', data: { stopReason: 'end_turn' } });
      await flush();
      const remoteInput = await withFederationInput(remote, () => runtime.sendMessage('synthetic remote R', {
        source: 'mcp', taskId: 'synthetic-debt-remote', submit: false, delivery: 'queued',
        routed: [{ sender: { agentId: 'synthetic-sender', name: 'Synthetic sender' }, text: 'synthetic remote R' }],
      }));
      expect(remoteInput.delivery).toBe('queued');
      expect(driver.last.sent).toHaveLength(3);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([remoteInput.messageId]);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-queued-Q', data: { trigger: 'queued' } });
      await flush();
      const observedQ = runtime.getTurnInputs('synthetic-queued-Q').map((input) => input.messageId);
      expect(observedQ).toEqual([]);
      expect(observedQ).not.toContain(debt.messageId);
      expect(federationTurnInputs(runtime.agentId)).toEqual([]);
      expect(runtime.getPendingWorkDiagnostic().pendingTurnsCount).toBe(1);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-queued-Q', data: { stopReason: 'end_turn' } });
      await flush();
      // Q's own end wakes R; no unrelated event is manufactured to retire D.
      expect(driver.last.sent).toHaveLength(4);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
      held.release();
      const queued = await valueOf(sending);
      expect(queued.delivery).toBe('queued');
      expect(observedQ).toEqual([]);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-remote-R', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-remote-R')).toEqual([]);
      expect(federationTurnInputs(runtime.agentId)).toEqual([]);
      expect(federationAncestryKnown(runtime.agentId)).toBe(false);
      expect(() => requireKnownFederationTurnInputs(runtime.agentId)).toThrow('Causal input ancestry is unknown');
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-remote-R', data: { stopReason: 'end_turn' } });
      await flush();
      expect(driver.last.sent).toEqual([
        { content: [{ type: 'text', text: 'synthetic first coalesced input' }], delivery: 'prompt' },
        { content: [{ type: 'text', text: 'synthetic generic debt D' }], delivery: 'prompt' },
        { content: [{ type: 'text', text: 'synthetic queued Q' }], delivery: 'queued' },
        { content: [{ type: 'text', text: 'synthetic remote R' }], delivery: 'prompt' },
      ]);
      expect(transcript.filter((event) => event.type === 'user_message').map((event) => event.data.messageId)).toEqual([
        first.messageId, debt.messageId, ...(late ? [remoteInput.messageId, queued.messageId] : [queued.messageId, remoteInput.messageId]),
      ]);
      expect(new Set(transcript.filter((event) => event.type === 'user_message').map((event) => event.data.messageId)).size).toBe(4);
      expect(transcript.flatMap((event) => event.type === 'queue_state' && event.data.transition.messageIds.includes(remoteInput.messageId)
        ? [event.data.transition.status] : [])).toEqual(['queued', 'dispatching', 'delivered']);
      expect(transcript.filter((event) => event.type === 'turn_started' || event.type === 'turn_ended').map((event) => [event.type, event.turnId])).toEqual([
        ['turn_started', 'synthetic-coalesced-T'], ['turn_ended', 'synthetic-coalesced-T'],
        ['turn_started', 'synthetic-queued-Q'], ['turn_ended', 'synthetic-queued-Q'],
        ['turn_started', 'synthetic-remote-R'], ['turn_ended', 'synthetic-remote-R'],
      ]);
      expect(runtime.getState()).toBe('idle');
      expect(runtime.getPendingWorkDiagnostic().pendingTurnsCount).toBe(1);
      expect(runtime.hasPendingWork({ heldQueue: false })).toBe(true);
      expect(runtime.getPendingSnapshot()).toMatchObject({ hasActiveTurn: true, queuedMessages: [] });
    } finally { await cleanup(); }
  });

  it.each(['older-separate', 'coalesced-debt'].flatMap((history) => [false, true].map((late) => ({ history, late }))))('keeps indistinguishable local histories unattributed (%o)', async ({ history, late }) => {
    let clock = Date.now();
    const { driver, runtime, gate, cleanup, own, assertLive, cancelled, restoreOnCleanup } = await setup(() => clock);
    const clockSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    restoreOnCleanup(() => clockSpy.mockRestore());
    const held = gate();
    let entered!: () => void;
    const entry = own(new Promise<void>((resolve) => { entered = resolve; }));
    const nativeQueue: string[] = [];
    const nativeTurns: string[][] = [];
    const send = driver.last.send.bind(driver.last);
    const spy = vi.spyOn(driver.last, 'send').mockImplementation(async (content, delivery) => {
      assertLive();
      const result = await send(content, delivery);
      const text = content.flatMap((block) => block.type === 'text' ? [block.text] : []).join('');
      if (delivery === 'steer' && nativeTurns.length) nativeTurns[nativeTurns.length - 1].push(text);
      else nativeQueue.push(text);
      if (content.some((block) => block.type === 'text' && block.text === 'synthetic older N')) { entered(); if (late) await held.wait(); }
      return result;
    });
    restoreOnCleanup(() => spy.mockRestore());
    try {
      const first = await runtime.sendMessage('synthetic first C', { source: 'user' });
      const olderSending = own(runtime.sendMessage('synthetic older N', { source: 'mcp' }));
      await requireEntry(entry, olderSending, 'Synthetic older input acceptance', assertLive, cancelled);
      if (!late) await valueOf(olderSending);
      // The fake provider consumes its accepted queue differently, but gives
      // the runtime identical T/U/V events and identical send resolutions.
      const receipts = [first.messageId];
      const expectedBodies = ['synthetic first C', 'synthetic older N'];
      for (const [index, turn] of ['T', 'U', 'V'].entries()) {
        if (index > 0) {
          const label = index === 1 ? 'L' : 'M';
          const sent = await runtime.sendMessage(`synthetic newer ${label}`, { source: 'voice' });
          receipts.push(sent.messageId); expectedBodies.push(`synthetic newer ${label}`);
        }
        const take = history === 'coalesced-debt' && index === 0 ? 2 : 1;
        const consumed = nativeQueue.splice(0, take);
        if (consumed.length !== take) throw new Error('Synthetic provider turn has no accepted input');
        nativeTurns.push(consumed);
        driver.last.emit({ type: 'turn_started', turnId: `synthetic-indistinguishable-${turn}`, data: { trigger: 'prompt' } });
        await flush();
        const inputs = runtime.getTurnInputs(`synthetic-indistinguishable-${turn}`);
        const sources = runtime.getCurrentTurnSources();
        expect(inputs).toEqual([]);
        // Actual getters feed MBP's turnCarries/turnIsNews and the voice-only gate.
        expect(inputs.some((input) => receipts.includes(input.messageId))).toBe(false);
        expect(inputs.length > 0).toBe(false);
        expect(sources.size > 0 && [...sources].every((source) => source === 'voice')).toBe(false);
        expect(federationAncestryKnown(runtime.agentId)).toBe(true);
        expect(requireKnownFederationTurnInputs(runtime.agentId)).toEqual([]);
        driver.last.emit({ type: 'turn_ended', turnId: `synthetic-indistinguishable-${turn}`, data: { stopReason: 'end_turn' } });
        await flush();
        expect(runtime.getPendingWorkDiagnostic().pendingTurnsCount).toBe(1);
        if (index === 1) held.release();
      }
      expect(nativeTurns).toEqual(history === 'older-separate'
        ? [['synthetic first C'], ['synthetic older N'], ['synthetic newer L']]
        : [['synthetic first C', 'synthetic older N'], ['synthetic newer L'], ['synthetic newer M']]);
      expect(nativeQueue).toEqual(history === 'older-separate' ? ['synthetic newer M'] : []);
      held.release();
      const older = await valueOf(olderSending);
      expect(driver.last.sent.map((item) => item.content)).toEqual(expectedBodies.map((text) => [{ type: 'text', text }]));
      const messages = transcript.filter((event) => event.type === 'user_message');
      expect(messages).toHaveLength(4);
      expect(new Set(messages.map((event) => event.data.messageId)).size).toBe(4);
      expect(messages.filter((event) => event.data.messageId === older.messageId)).toHaveLength(1);
      expect(transcript.filter((event) => event.type === 'turn_started' || event.type === 'turn_ended').map((event) => [event.type, event.turnId])).toEqual([
        ['turn_started', 'synthetic-indistinguishable-T'], ['turn_ended', 'synthetic-indistinguishable-T'],
        ['turn_started', 'synthetic-indistinguishable-U'], ['turn_ended', 'synthetic-indistinguishable-U'],
        ['turn_started', 'synthetic-indistinguishable-V'], ['turn_ended', 'synthetic-indistinguishable-V'],
      ]);
      const failure = new Error('synthetic refused before driver dispatch');
      let checks = 0;
      const beforeWrites = driver.last.sent.length;
      await expect(withFederationInput({ ...remote, id: 'synthetic-proven-unsent', expiresAt: clock + 50 },
        () => runtime.sendMessage('synthetic proven unsent input', { source: 'mcp', beforeInput: () => {
          if (++checks === 2) throw failure;
        } }))).rejects.toBe(failure);
      expect(checks).toBe(2);
      expect(driver.last.sent).toHaveLength(beforeWrites);
      expect(requireKnownFederationTurnInputs(runtime.agentId)).toEqual([]);
      expect(runtime.getPendingWorkDiagnostic().pendingTurnsCount).toBe(1);
      const ambiguousRejection = new Error('synthetic ambiguous driver rejection');
      spy.mockRejectedValueOnce(ambiguousRejection);
      await expect(withFederationInput({ ...remote, id: 'synthetic-ambiguous-rejection', expiresAt: clock + 50 },
        () => runtime.sendMessage('synthetic ambiguous rejected input', { source: 'mcp' }))).rejects.toBe(ambiguousRejection);
      expect(driver.last.sent).toHaveLength(beforeWrites);
      expect(() => requireKnownFederationTurnInputs(runtime.agentId)).toThrow('Causal input ancestry is unknown');
      expect(runtime.getPendingWorkDiagnostic().pendingTurnsCount).toBe(1);
      const expiresAt = clock + 100;
      const foreign = await withFederationInput({ ...remote, expiresAt }, () => runtime.sendMessage('synthetic uncertain remote ancestry', { source: 'mcp' }));
      const actualOwner = nativeQueue.shift();
      expect(actualOwner).toBe(history === 'older-separate' ? 'synthetic newer M' : 'synthetic uncertain remote ancestry');
      if (actualOwner === undefined) throw new Error('Synthetic provider has no accepted ancestry input');
      nativeTurns.push([actualOwner]);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-uncertain-ancestry', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-uncertain-ancestry')).toEqual([]);
      expect(runtime.getCurrentTurnSources().size).toBe(0);
      expect(federationTurnInputs(runtime.agentId)).toEqual([]);
      expect(federationAncestryKnown(runtime.agentId)).toBe(false);
      expect(() => requireKnownFederationTurnInputs(runtime.agentId)).toThrow('Causal input ancestry is unknown');
      const ordinary = await runtime.sendMessage('synthetic ordinary input remains allowed', { source: 'user' });
      expect(ordinary.delivery).toBe('steer');
      expect(() => requireKnownFederationTurnInputs(runtime.agentId)).toThrow('Causal input ancestry is unknown');
      const sibling = await withFederationInput({ ...remote, id: 'synthetic-later-parent', expiresAt: expiresAt + 100 },
        () => runtime.sendMessage('synthetic later-expiring remote', { source: 'mcp', delivery: 'queued' }));
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-uncertain-ancestry', data: { stopReason: 'end_turn' } });
      await flush();
      const unknownCount = runtime.getPendingWorkDiagnostic().pendingTurnsCount;
      const physicalWrites = driver.last.sent.length;
      expect(unknownCount).toBeGreaterThan(0);
      for (const at of [expiresAt - 1, expiresAt, expiresAt + 99]) {
        clock = at;
        expect(() => requireKnownFederationTurnInputs(runtime.agentId)).toThrow('Causal input ancestry is unknown');
      }
      clock = expiresAt + 100;
      expect(requireKnownFederationTurnInputs(runtime.agentId)).toEqual([]);
      expect(federationAncestryKnown(runtime.agentId)).toBe(true);
      // Contractual authority expiry does not establish membership, consume
      // accepted input, or claim execution completion in either history.
      expect(runtime.getTurnInputs('synthetic-uncertain-ancestry')).toEqual([]);
      expect(runtime.getCurrentTurnSources().size).toBe(0);
      expect(runtime.getPendingWorkDiagnostic().pendingTurnsCount).toBe(unknownCount);
      expect(runtime.hasPendingWork()).toBe(true);
      expect(driver.last.sent).toHaveLength(physicalWrites);
      for (const id of [foreign.messageId, ordinary.messageId, sibling.messageId]) expect(transcript.filter((event) => event.type === 'user_message' && event.data.messageId === id)).toHaveLength(1);
      await runtime.clearContext();
      const known = await withFederationInput({ ...remote, id: 'synthetic-known-after-reset' }, () => runtime.sendMessage('synthetic single owner after reset', { source: 'voice' }));
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-known-after-reset', data: { trigger: 'prompt' } });
      await flush();
      const knownInputs = runtime.getTurnInputs('synthetic-known-after-reset');
      expect(knownInputs.map((input) => input.messageId)).toEqual([known.messageId]);
      expect(knownInputs.some((input) => input.messageId === known.messageId)).toBe(true);
      expect(knownInputs.length > 0).toBe(true);
      expect([...runtime.getCurrentTurnSources()]).toEqual(['voice']);
      expect(federationAncestryKnown(runtime.agentId)).toBe(true);
      expect(requireKnownFederationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(['synthetic-known-after-reset']);
      expect(driver.sessions[0].closed).toBe(true);
      expect(driver.last.sent).toEqual([{ content: [{ type: 'text', text: 'synthetic single owner after reset' }], delivery: 'prompt' }]);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-known-after-reset', data: { stopReason: 'end_turn' } });
      await flush();
      expect(runtime.hasPendingWork()).toBe(false);
    } finally { await cleanup(); }
  });

  it('retires only a refused causal activation while preserving a separate accepted submission', async () => {
    const { driver, runtime, activation, cleanup } = await setup();
    try {
      const first = await runtime.sendMessage('synthetic first accepted input', { source: 'user' });
      const accepted = await runtime.sendMessage('synthetic separate accepted input', { source: 'user' });
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-first-accepted', data: { trigger: 'prompt' } });
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-first-accepted', data: { stopReason: 'end_turn' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-first-accepted')).toEqual([]);
      expect(runtime.getPendingWorkDiagnostic().pendingTurnsCount).toBe(1);
      const failure = new Error('synthetic activation refused');
      activation.mockClear();
      activation.mockRejectedValueOnce(failure);
      await expect(withFederationInput(remote, () => runtime.sendMessage('synthetic refused input', { source: 'mcp' }))).rejects.toBe(failure);
      expect(activation).toHaveBeenCalledExactlyOnceWith(runtime.agentId, [remote]);
      expect(runtime.getPendingWorkDiagnostic().pendingTurnsCount).toBe(1);
      expect(transcript.filter((event) => event.type === 'user_message').map((event) => event.data.messageId)).toEqual([first.messageId, accepted.messageId]);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-separate-accepted', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-separate-accepted')).toEqual([]);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-separate-accepted', data: { stopReason: 'end_turn' } });
      await flush();
      expectDelivery(driver, ['synthetic first accepted input', 'synthetic separate accepted input'], [
        ['turn_started', 'synthetic-first-accepted'], ['turn_ended', 'synthetic-first-accepted'],
        ['turn_started', 'synthetic-separate-accepted'], ['turn_ended', 'synthetic-separate-accepted'],
      ]);
      expect(runtime.hasPendingWork()).toBe(false);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
    } finally { await cleanup(); }
  });

  it('drains a held remote input at the end of the one turn that folded two accepted prompts while ownership stays unknown', async () => {
    const { driver, runtime, cleanup } = await setup();
    try {
      await runtime.sendMessage('synthetic first folded prompt', { source: 'user' });
      await runtime.sendMessage('synthetic second folded prompt', { source: 'user' });
      expect(driver.last.sent).toHaveLength(2);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-folded-turn', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-folded-turn')).toEqual([]);
      expect(runtime.getPendingWorkDiagnostic().pendingTurnsCount).toBe(1);
      const held = await withFederationInput(remote, () => runtime.sendMessage('synthetic held remote', {
        source: 'mcp', taskId: 'synthetic-folded-remote', submit: false, delivery: 'queued',
        routed: [{ sender: { agentId: 'synthetic-sender', name: 'Synthetic sender' }, text: 'synthetic held remote' }],
      }));
      expect(held.delivery).toBe('queued');
      expect(driver.last.sent).toHaveLength(2);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([held.messageId]);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-folded-turn', data: { stopReason: 'end_turn' } });
      await flush();
      // One unresolved reservation remains, yet no extra provider event is needed to release the held input.
      expect(driver.last.sent).toHaveLength(3);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-held-remote-turn', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-held-remote-turn')).toEqual([]);
      expect(federationTurnInputs(runtime.agentId)).toEqual([]);
      expect(federationAncestryKnown(runtime.agentId)).toBe(false);
      expect(() => requireKnownFederationTurnInputs(runtime.agentId)).toThrow('Causal input ancestry is unknown');
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-held-remote-turn', data: { stopReason: 'end_turn' } });
      await flush();
      expect(federationAncestryKnown(runtime.agentId)).toBe(false);
      expect(driver.last.sent.map((item) => item.content)).toEqual([
        [{ type: 'text', text: 'synthetic first folded prompt' }], [{ type: 'text', text: 'synthetic second folded prompt' }],
        [{ type: 'text', text: 'synthetic held remote' }],
      ]);
      expect(transcript.filter((event) => event.type === 'turn_started' || event.type === 'turn_ended')
        .map((event) => [event.type, event.turnId])).toEqual([
          ['turn_started', 'synthetic-folded-turn'], ['turn_ended', 'synthetic-folded-turn'],
          ['turn_started', 'synthetic-held-remote-turn'], ['turn_ended', 'synthetic-held-remote-turn'],
        ]);
    } finally { await cleanup(); }
  });

  it('preserves a genuinely separate generic provider turn pending after the first turn ends', async () => {
    const { driver, runtime, cleanup } = await setup();
    try {
      await runtime.sendMessage('synthetic remote message', { source: 'mcp' });
      expect(await deliverHelperUpdate(runtime.agentId, notice)).toBe('delivered');
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-first', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-first')).toEqual([]);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-first', data: { stopReason: 'end_turn' } });
      await flush();
      expect(runtime.hasPendingWork()).toBe(true);
      expect(driver.last.sent).toHaveLength(2);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-second', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-second')).toEqual([]);
      expect(runtime.getCurrentTurnSources().size).toBe(0);
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-second', data: { stopReason: 'end_turn' } });
      await flush();
      expect(runtime.hasPendingWork()).toBe(false);
      expect(driver.last.sent.map((item) => item.content)).toEqual([
        [{ type: 'text', text: 'synthetic remote message' }], [{ type: 'text', text: notice }],
      ]);
      expectDelivery(driver, ['synthetic remote message', notice], [
        ['turn_started', 'synthetic-first'], ['turn_ended', 'synthetic-first'],
        ['turn_started', 'synthetic-second'], ['turn_ended', 'synthetic-second'],
      ]);
    } finally { await cleanup(); }
  });
});

describe('scoped remote wake input authority', () => {
  it('refuses input after a deferred before-prompt preparation loses authority', async () => {
    const driver = new FakeChatDriver();
    let live = true, release!: () => void, entered!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; }), atPrompt = new Promise<void>(resolve => { entered = resolve; });
    const { runtime } = makeRuntime(driver, { beforePrompt: () => { entered(); return hold; } });
    await runtime.start();
    const pending = runtime.sendMessage('scoped first message', { source: 'mcp', beforeInput: () => { if (!live) throw new Error('input authority retired'); } });
    const refused = expect(pending).rejects.toThrow('input authority retired');
    try {
      await atPrompt; live = false; release(); await refused;
      expect(driver.last.sent).toEqual([]); expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
    } finally { release(); await runtime.stop(); }
  });
  it('does not accept or merge revoked input into the native client queue', async () => {
    const driver = new FakeChatDriver('copilot_sdk', 'copilot-cli', STEERLESS), { runtime } = makeRuntime(driver);
    await runtime.start(); driver.last.emit({ type: 'turn_started', data: {} }); await flush();
    try {
      await runtime.sendMessage('already accepted', { source: 'mcp' });
      const queued = runtime.getQueueState().queuedMessageIds;
      await expect(runtime.sendMessage('forbidden merge', { source: 'mcp', beforeInput: () => { throw new Error('input authority retired'); } })).rejects.toThrow('input authority retired');
      expect(runtime.getQueueState().queuedMessageIds).toEqual(queued);
      expect(JSON.stringify(transcript)).not.toContain('forbidden merge'); expect(driver.last.sent).toEqual([]);
    } finally { await runtime.stop(); }
  });
  it('does not retain the admission callback after a message was accepted into the client queue', async () => {
    const driver = new FakeChatDriver('copilot_sdk', 'copilot-cli', STEERLESS), { runtime } = makeRuntime(driver);
    await runtime.start(); driver.last.emit({ type: 'turn_started', data: {} }); await flush();
    let live = true;
    const beforeInput = vi.fn(() => { if (!live) throw new Error('retired after acceptance'); });
    try {
      expect(await runtime.sendMessage('accepted work', { source: 'mcp', beforeInput })).toMatchObject({ delivery: 'queued' });
      const checked = beforeInput.mock.calls.length; live = false;
      driver.last.emit({ type: 'turn_ended', data: {} }); await flush();
      expect(driver.last.sent).toHaveLength(1); expect(driver.last.sent[0].content).toEqual([{ type: 'text', text: 'accepted work' }]);
      expect(beforeInput).toHaveBeenCalledTimes(checked);
    } finally { await runtime.stop(); }
  });
  it('checks the initial mission after session creation, without imposing its fence on later local input', async () => {
    const driver = new FakeChatDriver(), beforeInput = vi.fn(() => { throw new Error('initial input authority retired'); });
    const { runtime } = makeRuntime(driver, { beforeInput });
    await expect(runtime.start('initial mission')).rejects.toThrow('initial input authority retired');
    expect(driver.last.sent).toEqual([]);
    const checked = beforeInput.mock.calls.length;
    try {
      await runtime.sendMessage('local human message', { source: 'user' });
      expect(driver.last.sent).toEqual([{ content: [{ type: 'text', text: 'local human message' }], delivery: 'prompt' }]);
      expect(beforeInput).toHaveBeenCalledTimes(checked);
    } finally { await runtime.stop(); }
  });
});

it('does not retain future-turn debt when Codex accepts two prompts into one native turn', async () => {
  const driver = new FakeChatDriver('codex_app_server', 'codex-cli', STEERLESS);
  const { runtime } = makeRuntime(driver);
  const stopTracking = startFederationTurnTracking(runtime.agentId);
  try {
    await runtime.start();
    // Modeled RPC receipts: both submissions belong to the same native turn.
    // The incident transcript contains both inputs in one native task, but
    // does not contain the original RPC response IDs.
    Object.assign(driver.last, { sendWithReceipt: async (...args: Parameters<typeof driver.last.send>) => ({
      delivery: await driver.last.send(...args), nativeTurn: { id: 'shared-native', completed: false },
    }) });
    await runtime.sendMessage('first Action', { source: 'action', delivery: 'prompt' });
    await runtime.sendMessage('second Action', { source: 'action', delivery: 'prompt' });
    expect(driver.last.sent).toHaveLength(2);
    driver.last.emit({ type: 'turn_started', data: { nativeTurnId: 'shared-native' } });
    driver.last.emit({ type: 'turn_ended', data: {} });
    await flush();
    expect.soft(runtime.hasPendingWork()).toBe(false);

    // A later genuine causal turn must finish without inheriting that debt.
    Object.assign(driver.last, { sendWithReceipt: async (...args: Parameters<typeof driver.last.send>) => ({
      delivery: await driver.last.send(...args), nativeTurn: { id: 'causal-native', completed: false },
    }) });
    await withFederationInput({ id: 'remote-input', cause: { rootId: 'remote-input', depth: 3 } } as FederatedRequest,
      () => runtime.sendMessage('causal input', { source: 'mcp', delivery: 'prompt' }));
    driver.last.emit({ type: 'turn_started', data: { nativeTurnId: 'causal-native' } });
    driver.last.emit({ type: 'turn_ended', data: {} });
    await flush();
    expect(federationTurnInputs(runtime.agentId).map((r) => r.id)).toEqual(['remote-input']);
    expect.soft(runtime.hasPendingWork()).toBe(false);
    expect(await runtime.sendMessage('next Action', { source: 'action', delivery: 'queued' })).toMatchObject({ delivery: 'prompt' });
    expect(driver.last.sent).toHaveLength(4);
    expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
  } finally { await runtime.stop(); stopTracking(); }
});

describe('native submission ownership', () => {
  it.each(['activation', 'before-prompt', 'fallback-steer'] as const)('does not resurrect old native ownership after replacement during %s', async (boundary) => {
    const driver = new FakeChatDriver('codex_app_server', 'codex-cli', { ...STEERLESS, steer: true });
    type Outcome<T> = { kind: 'resolved'; value: T } | { kind: 'rejected'; error: unknown };
    const operations: Promise<unknown>[] = [];
    const observe = <T,>(operation: Promise<T>): Promise<Outcome<T>> => {
      const settled: Promise<Outcome<T>> = operation.then(
        (value) => ({ kind: 'resolved', value }), (error: unknown) => ({ kind: 'rejected', error }),
      );
      operations.push(settled); return settled;
    };
    let live = true;
    const assertLive = () => { if (!live) throw new Error('Synthetic native ownership test finished'); };
    let cancel!: () => void;
    const cancelled = new Promise<Outcome<never>>((resolve) => { cancel = () => resolve({ kind: 'rejected', error: new Error('Synthetic native ownership wait cancelled') }); });
    async function valueOf<T>(operation: Promise<Outcome<T>>) {
      const outcome = await Promise.race([operation, cancelled]);
      if (outcome.kind === 'rejected') throw outcome.error;
      assertLive(); return outcome.value;
    }
    async function requireEntry<T>(entry: Promise<void>, operation: Promise<Outcome<T>>, label: string) {
      const outcome = await Promise.race([entry.then(() => ({ kind: 'entered' as const })), operation, cancelled]);
      if (outcome.kind === 'rejected') throw outcome.error;
      assertLive();
      if (outcome.kind !== 'entered') throw new Error(`${label} settled without entering its barrier`);
    }
    let releaseStep!: () => void;
    let enteredStep!: () => void;
    let releaseClose!: () => void;
    let enteredClose!: () => void;
    const step = new Promise<void>((resolve) => { releaseStep = resolve; });
    const stepEntered = new Promise<void>((resolve) => { enteredStep = resolve; });
    const closing = new Promise<void>((resolve) => { releaseClose = resolve; });
    const closeEntered = new Promise<void>((resolve) => { enteredClose = resolve; });
    let heldPrompt = false;
    const { runtime } = makeRuntime(driver, { beforePrompt: async () => {
      assertLive();
      if (boundary !== 'before-prompt' || heldPrompt) return;
      heldPrompt = true; enteredStep(); await step; assertLive();
    } });
    const actualActivate = localCausalWork.activateLocalCausalInput;
    let actualRollback: (() => Promise<void>) | undefined;
    const activation = boundary === 'before-prompt' ? undefined : vi.spyOn(localCausalWork, 'activateLocalCausalInput')
      .mockImplementationOnce(async (...args) => {
        actualRollback = await actualActivate(...args);
        assertLive(); enteredStep(); await step; assertLive();
        return actualRollback;
      });
    const stopTracking = startFederationTurnTracking(runtime.agentId);
    let restoreClose = () => {};
    let cleanupPromise: Promise<void> | undefined;
    let stopFailed = false;
    let stopFailure: unknown;
    const cleanup = () => {
      if (cleanupPromise) return cleanupPromise;
      live = false; cancel(); releaseStep(); releaseClose();
      activation?.mockRestore(); restoreClose(); stopTracking();
      cleanupPromise = (async () => {
        // Join the actual observed operations, not their cleanup-cancelled races.
        // clearContext's authorization check prevents a late replacement start.
        await Promise.all(operations);
        try { await runtime.stop(); }
        catch (error) { stopFailed = true; stopFailure = error; }
      })();
      return cleanupPromise;
    };
    onTestFinished(async () => { await cleanup(); if (stopFailed) throw stopFailure; });
    const settled = vi.fn();
    try {
      await valueOf(observe(runtime.start()));
      const old = driver.last;
      const originalClose = old.close.bind(old);
      const close = vi.spyOn(old, 'close').mockImplementationOnce(async () => {
        enteredClose(); await closing; await originalClose();
      });
      restoreClose = () => close.mockRestore();
      const oldReceipt = vi.fn(async (...args: Parameters<typeof old.send>) => {
        await old.send(...args);
        return { delivery: 'prompt' as const, nativeTurn: { id: 'same-native', completed: false } };
      });
      Object.assign(old, { sendWithReceipt: oldReceipt });
      const sending = observe(runtime.sendMessage('old input', { source: 'user', delivery: boundary === 'fallback-steer' ? 'steer' : 'prompt', beforeInput: assertLive }));
      await requireEntry(stepEntered, sending, 'Synthetic old preparation');
      expect(old.sent).toHaveLength(0);
      const clearing = observe(runtime.clearContext(assertLive));
      await requireEntry(closeEntered, clearing, 'Synthetic old close');
      releaseStep();
      const refused = await Promise.race([sending, cancelled]);
      expect(refused.kind).toBe('rejected');
      if (refused.kind !== 'rejected') throw new Error('Synthetic old input unexpectedly reached transport');
      expect(refused.error).toEqual(new Error('The original chat session changed before input dispatch.'));
      assertLive();
      if (activation) expect(await activation.mock.results[0].value).toBe(actualRollback);
      // Replacement revoked this operation before native acceptance. Already
      // accepted receipt controls below remain a separate contract.
      expect(oldReceipt).not.toHaveBeenCalled();
      expect(old.sent).toHaveLength(0);
      expect(transcript.filter((event) => event.type === 'user_message' && event.data.content.some((block) => block.type === 'text' && block.text === 'old input'))).toHaveLength(0);
      releaseClose(); await valueOf(clearing);
      expect(driver.sessions).toHaveLength(2);
      expect(runtime.getState()).toBe('idle');
      expect.soft(runtime.hasPendingWork()).toBe(false);
      let count = 0;
      Object.assign(driver.last, { sendWithReceipt: async (...args: Parameters<typeof driver.last.send>) => ({
        delivery: await driver.last.send(...args), nativeTurn: { id: ++count === 1 ? 'same-native' : `new-${count}`, completed: false },
      }) });
      const first = await valueOf(observe(withFederationInput({ id: 'new-causal', cause: { rootId: 'new-causal', depth: 4 } } as FederatedRequest,
        () => runtime.sendMessage('new first', { source: 'mcp', beforeInput: assertLive }))));
      expect(runtime.hasPendingWork()).toBe(true);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-new-first', data: { trigger: 'prompt', nativeTurnId: 'same-native' } });
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-new-first', data: { stopReason: 'end_turn' } }); await flush(); assertLive();
      expect(federationTurnInputs(runtime.agentId).map((r) => r.id)).toEqual(['new-causal']);
      expect(runtime.getTurnInputs('synthetic-new-first').map((input) => input.messageId)).toEqual([first.messageId]);
      expect.soft(runtime.hasPendingWork()).toBe(false);
      // Probe admission while the genuine completed causal turn is retained;
      // later unrelated turns would legitimately clear that context.
      const second = await valueOf(observe(runtime.sendMessage('new second', { source: 'action', delivery: 'queued', beforeInput: assertLive })));
      expect(second.delivery).toBe('prompt');
      const third = await valueOf(observe(runtime.sendMessage('new third', { source: 'action', delivery: 'queued', beforeInput: assertLive, actionQueue: { actionId: 'new', onSettled: settled } })));
      expect(third.delivery).toBe('queued');
      const fourth = await valueOf(observe(runtime.sendMessage('new fourth', { source: 'user', delivery: 'queued', beforeInput: assertLive })));
      expect(fourth.delivery).toBe('queued');
      expect(driver.last.sent).toHaveLength(2);
      expect(settled).not.toHaveBeenCalled();
      for (const [id, messageId] of [['new-2', second.messageId], ['new-3', third.messageId], ['new-4', fourth.messageId]] as const) {
        driver.last.emit({ type: 'turn_started', turnId: `synthetic-${id}`, data: { trigger: 'prompt', nativeTurnId: id } });
        driver.last.emit({ type: 'turn_ended', turnId: `synthetic-${id}`, data: { stopReason: 'end_turn' } }); await flush(); assertLive();
        expect(runtime.getTurnInputs(`synthetic-${id}`).map((input) => input.messageId)).toEqual([messageId]);
      }
      expect(settled).toHaveBeenCalledExactlyOnceWith('delivered');
      expect(driver.last.sent.map((x) => x.content)).toEqual(['new first', 'new second', 'new third', 'new fourth'].map((text) => [{ type: 'text', text }]));
      expect(runtime.hasPendingWork()).toBe(false);
      expect(oldReceipt).not.toHaveBeenCalled();
      expect(old.sent).toHaveLength(0);
      expect(driver.last.sent).toHaveLength(4);
      expect(transcript.filter((event) => event.type === 'user_message').map((event) => event.data.messageId)).toEqual([first.messageId, second.messageId, third.messageId, fourth.messageId]);
    } finally { await cleanup(); }
  });

  it.each([
    ['strict-success', 'during-close'], ['strict-success', 'after-stop'],
    ['best-effort-failure', 'during-close'], ['best-effort-failure', 'after-stop'],
  ] as const)('does not re-admit input after %s with its receipt arriving %s', async (stopKind, receiptOrder) => {
    const driver = new FakeChatDriver('codex_app_server', 'codex-cli', STEERLESS);
    const { runtime } = makeRuntime(driver);
    let resolveReceipt!: (receipt: ChatSendReceipt) => void;
    let releaseClose!: () => void;
    let rejectClose!: (error: Error) => void;
    const receipt = new Promise<ChatSendReceipt>((resolve) => { resolveReceipt = resolve; });
    const closing = new Promise<void>((resolve, reject) => { releaseClose = resolve; rejectClose = reject; });
    await runtime.start();
    const session = driver.last;
    const originalClose = session.close.bind(session);
    const close = vi.spyOn(session, 'close').mockImplementationOnce(async () => { await closing; await originalClose(); });
    try {
      Object.assign(session, { sendWithReceipt: async (...args: Parameters<typeof session.send>) => {
        await session.send(...args); return receipt;
      } });
      const sending = runtime.sendMessage('original', { source: 'user' });
      await flush();
      const stopping = runtime.stop({ throwOnFailure: stopKind === 'strict-success' });
      await flush();
      expect(close).toHaveBeenCalledOnce();
      expect(session.sent).toHaveLength(1);
      if (receiptOrder === 'during-close') {
        resolveReceipt({ delivery: 'prompt', nativeTurn: { id: 'old-native', completed: false } });
        expect(await sending).toMatchObject({ delivery: 'prompt' });
      }
      if (stopKind === 'strict-success') releaseClose();
      else rejectClose(new Error('best-effort close failed'));
      await expect(stopping).resolves.toBeUndefined();
      expect(runtime.isRunning()).toBe(false);
      if (receiptOrder === 'after-stop') {
        resolveReceipt({ delivery: 'prompt', nativeTurn: { id: 'old-native', completed: false } });
        expect(await sending).toMatchObject({ delivery: 'prompt' });
      }
      await expect(runtime.sendMessage('new input', { source: 'user' })).rejects.toThrow('not running');
      expect(session.sent.map((x) => x.content)).toEqual([[{ type: 'text', text: 'original' }]]);
      expect(driver.sessions).toEqual([session]);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
      // No new stopped hasPendingWork contract: this control checks disposal,
      // actual returned delivery and absence of a retry/admission only.
    } finally { close.mockRestore(); await runtime.stop(); }
  });

  it('removes only its own rejected native submission and preserves the original error', async () => {
    const driver = new FakeChatDriver('codex_app_server', 'codex-cli', STEERLESS);
    const { runtime } = makeRuntime(driver);
    let rejectReceipt!: (error: Error) => void;
    const receipt = new Promise<ChatSendReceipt>((_, reject) => { rejectReceipt = reject; });
    const error = new Error('first receipt rejected');
    try {
      await runtime.start();
      let count = 0;
      Object.assign(driver.last, { sendWithReceipt: async (...args: Parameters<typeof driver.last.send>) => {
        await driver.last.send(...args);
        return ++count === 1 ? receipt : { delivery: 'prompt', nativeTurn: { id: 'accepted-native', completed: false } };
      } });
      const first = runtime.sendMessage('rejected', { source: 'user' }).catch((value: unknown) => value);
      await flush();
      await runtime.sendMessage('accepted', { source: 'user' });
      rejectReceipt(error);
      expect(await first).toBe(error);
      expect(runtime.hasPendingWork()).toBe(true);
      driver.last.emit({ type: 'turn_started', data: { nativeTurnId: 'accepted-native' } });
      driver.last.emit({ type: 'turn_ended', data: {} }); await flush();
      expect(runtime.hasPendingWork()).toBe(false);
      expect(driver.last.sent.map((x) => x.content)).toEqual(['rejected', 'accepted'].map((text) => [{ type: 'text', text }]));
    } finally { await runtime.stop(); }
  });

  it('retains an accepted native reservation when strict close fails after its receipt resolves during detach', async () => {
    const driver = new FakeChatDriver('codex_app_server', 'codex-cli', STEERLESS);
    const { runtime } = makeRuntime(driver);
    const stopTracking = startFederationTurnTracking(runtime.agentId);
    let resolveReceipt!: (receipt: ChatSendReceipt) => void;
    let rejectClose!: (error: Error) => void;
    const receipt = new Promise<ChatSendReceipt>((resolve) => { resolveReceipt = resolve; });
    const closing = new Promise<void>((_, reject) => { rejectClose = reject; });
    const closeError = new Error('strict close failed');
    const settled = vi.fn();
    await runtime.start();
    const session = driver.last;
    const close = vi.spyOn(session, 'close').mockImplementationOnce(() => closing);
    try {
      let count = 0;
      Object.assign(session, { sendWithReceipt: async (...args: Parameters<typeof session.send>) => {
        await session.send(...args);
        return ++count === 1 ? receipt : { delivery: 'prompt', nativeTurn: { id: `native-${count}`, completed: false } };
      } });
      const sending = withFederationInput({ id: 'strict-causal', cause: { rootId: 'strict-causal', depth: 4 } } as FederatedRequest,
        () => runtime.sendMessage('first', { source: 'mcp' }));
      await flush();
      expect(session.sent).toHaveLength(1);
      expect(runtime.hasPendingWork()).toBe(true);
      const stopping = runtime.stop({ throwOnFailure: true }).catch((error: unknown) => error);
      await flush();
      expect(close).toHaveBeenCalledOnce();
      resolveReceipt({ delivery: 'prompt', nativeTurn: { id: 'native-1', completed: false } });
      expect(await sending).toMatchObject({ delivery: 'prompt' });
      rejectClose(closeError);
      expect(await stopping).toBe(closeError);
      expect(runtime.wasStopped).toBe(true);
      expect(runtime.isRunning()).toBe(true);
      expect(runtime.getDisplayRunId()).toBeTruthy();
      expect(driver.sessions).toEqual([session]);
      expect.soft(runtime.hasPendingWork()).toBe(true);
      const second = await runtime.sendMessage('second', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'second', onSettled: settled } });
      expect(second.delivery).toBe('queued');
      expect((await runtime.sendMessage('third', { source: 'user' })).delivery).toBe('queued');
      expect(session.sent).toHaveLength(1);
      expect(settled).not.toHaveBeenCalled();
      session.emit({ type: 'turn_started', data: { nativeTurnId: 'native-1' } });
      session.emit({ type: 'turn_ended', data: {} }); await flush();
      expect(session.sent).toHaveLength(2);
      expect(settled).toHaveBeenCalledExactlyOnceWith('delivered');
      session.emit({ type: 'turn_started', data: { nativeTurnId: 'native-2' } });
      session.emit({ type: 'turn_ended', data: {} }); await flush();
      expect(session.sent).toHaveLength(3);
      session.emit({ type: 'turn_started', data: { nativeTurnId: 'native-3' } });
      session.emit({ type: 'turn_ended', data: {} }); await flush();
      expect(runtime.hasPendingWork()).toBe(false);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
      expect(session.sent.map((x) => x.content)).toEqual(['first', 'second', 'third'].map((text) => [{ type: 'text', text }]));
      expect(settled).toHaveBeenCalledExactlyOnceWith('delivered');
    } finally { close.mockRestore(); await runtime.stop(); stopTracking(); }
  });

  it('resumes input held after a queued native turn ends before its receipt', async () => {
    const driver = new FakeChatDriver('codex_app_server', 'codex-cli', STEERLESS);
    const { runtime } = makeRuntime(driver);
    const stopTracking = startFederationTurnTracking(runtime.agentId);
    const settled = vi.fn();
    let resolve!: (receipt: ChatSendReceipt) => void;
    const reply = new Promise<ChatSendReceipt>((r) => { resolve = r; });
    try {
      await runtime.start();
      driver.last.emit({ type: 'turn_started', data: { nativeTurnId: 'bootstrap' } }); await flush();
      let count = 0;
      Object.assign(driver.last, { sendWithReceipt: async (...args: Parameters<typeof driver.last.send>) => {
        await driver.last.send(...args);
        return ++count === 1 ? reply : { delivery: 'prompt', nativeTurn: { id: `native-${count}`, completed: false } };
      } });
      await withFederationInput({ id: 'queued-causal', cause: { rootId: 'queued-causal', depth: 4 } } as FederatedRequest,
        () => runtime.sendMessage('first', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'a', onSettled: settled } }));
      driver.last.emit({ type: 'turn_ended', data: {} }); await flush();
      expect(driver.last.sent).toHaveLength(1);
      driver.last.emit({ type: 'turn_started', data: { nativeTurnId: 'native-1' } });
      driver.last.emit({ type: 'turn_ended', data: {} }); await flush();
      expect(runtime.getState()).toBe('idle');
      expect((await runtime.sendMessage('second', { source: 'user' })).delivery).toBe('queued');
      expect((await runtime.sendMessage('third', { source: 'user' })).delivery).toBe('queued');
      expect(settled).not.toHaveBeenCalled();
      resolve({ delivery: 'prompt', nativeTurn: { id: 'native-1', completed: false } }); await flush();
      expect(settled).toHaveBeenCalledExactlyOnceWith('delivered');
      expect(driver.last.sent).toHaveLength(2);
      driver.last.emit({ type: 'turn_started', data: { nativeTurnId: 'native-2' } });
      driver.last.emit({ type: 'turn_ended', data: {} }); await flush();
      expect(driver.last.sent).toHaveLength(3);
      driver.last.emit({ type: 'turn_started', data: { nativeTurnId: 'native-3' } });
      driver.last.emit({ type: 'turn_ended', data: {} }); await flush();
      expect(runtime.hasPendingWork()).toBe(false);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
      expect(driver.last.sent.map((x) => x.content)).toEqual(['first', 'second', 'third'].map((text) => [{ type: 'text', text }]));
      expect(settled).toHaveBeenCalledExactlyOnceWith('delivered');
    } finally { await runtime.stop(); stopTracking(); }
  });

  it.each(['resolve', 'reject'] as const)('resumes FIFO input held after turn end when the late receipt %ss', async (outcome) => {
    const driver = new FakeChatDriver('codex_app_server', 'codex-cli', STEERLESS);
    const { runtime } = makeRuntime(driver);
    const stopTracking = startFederationTurnTracking(runtime.agentId);
    let resolve!: (receipt: ChatSendReceipt) => void;
    let reject!: (error: Error) => void;
    const reply = new Promise<ChatSendReceipt>((r, j) => { resolve = r; reject = j; });
    try {
      await runtime.start();
      let count = 0;
      Object.assign(driver.last, { sendWithReceipt: async (...args: Parameters<typeof driver.last.send>) => {
        await driver.last.send(...args);
        return ++count === 1 ? reply : { delivery: 'prompt', nativeTurn: { id: `native-${count}`, completed: false } };
      } });
      const first = withFederationInput({ id: 'late-causal', cause: { rootId: 'late-causal', depth: 4 } } as FederatedRequest,
        () => runtime.sendMessage('first', { source: 'mcp' }));
      const result = first.then((value) => value, (error) => error as Error);
      await flush();
      driver.last.emit({ type: 'turn_started', data: { nativeTurnId: 'native-1' } });
      driver.last.emit({ type: 'turn_ended', data: {} }); await flush();
      expect(runtime.getState()).toBe('idle');
      expect(runtime.hasPendingWork()).toBe(true);
      expect((await runtime.sendMessage('second', { source: 'user' })).delivery).toBe('queued');
      expect((await runtime.sendMessage('third', { source: 'user' })).delivery).toBe('queued');
      expect(driver.last.sent).toHaveLength(1);
      if (outcome === 'resolve') resolve({ delivery: 'prompt', nativeTurn: { id: 'native-1', completed: false } });
      else reject(new Error('receipt failed after provider completion'));
      expect(await result).toMatchObject(outcome === 'resolve' ? { delivery: 'prompt' } : { message: 'receipt failed after provider completion' });
      await flush();
      expect(driver.last.sent).toHaveLength(2);
      driver.last.emit({ type: 'turn_started', data: { nativeTurnId: 'native-2' } });
      driver.last.emit({ type: 'turn_ended', data: {} }); await flush();
      expect(driver.last.sent).toHaveLength(3);
      driver.last.emit({ type: 'turn_started', data: { nativeTurnId: 'native-3' } });
      driver.last.emit({ type: 'turn_ended', data: {} }); await flush();
      expect(runtime.hasPendingWork()).toBe(false);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
      expect(driver.last.sent.map((x) => x.content)).toEqual(['first', 'second', 'third'].map((text) => [{ type: 'text', text }]));
    } finally { await runtime.stop(); stopTracking(); }
  });

  it.each([undefined, { id: 'completed', completed: true }])('does not await a future start for a receipt with native turn %j', async (nativeTurn) => {
    const driver = new FakeChatDriver('codex_app_server', 'codex-cli', STEERLESS);
    const { runtime } = makeRuntime(driver);
    try {
      await runtime.start();
      Object.assign(driver.last, { sendWithReceipt: async () => ({ delivery: 'prompt', nativeTurn }) });
      await runtime.sendMessage('operation with no future turn', { source: 'user' });
      expect(runtime.hasPendingWork()).toBe(false);
    } finally { await runtime.stop(); }
  });

  it.each(['before-start', 'after-start', 'after-end'] as const)('matches a receipt arriving %s without forgetting an outstanding operation', async (order) => {
    const driver = new FakeChatDriver('codex_app_server', 'codex-cli', STEERLESS);
    const { runtime } = makeRuntime(driver);
    let resolve!: (receipt: ChatSendReceipt) => void;
    const reply = new Promise<ChatSendReceipt>((r) => { resolve = r; });
    try {
      await runtime.start();
      Object.assign(driver.last, { sendWithReceipt: async (...args: Parameters<typeof driver.last.send>) => {
        await driver.last.send(...args); return reply;
      } });
      const sending = runtime.sendMessage('input', { source: 'user' });
      await flush();
      expect(runtime.hasPendingWork()).toBe(true);
      if (order === 'before-start') {
        resolve({ delivery: 'prompt', nativeTurn: { id: 'native-a', completed: false } });
        await sending;
        expect(runtime.hasPendingWork()).toBe(true);
      }
      driver.last.emit({ type: 'turn_started', data: { nativeTurnId: 'native-a' } });
      if (order !== 'after-end') {
        resolve({ delivery: 'prompt', nativeTurn: { id: 'native-a', completed: false } });
        await sending;
      }
      driver.last.emit({ type: 'turn_ended', data: {} });
      await flush();
      if (order === 'after-end') {
        expect(runtime.hasPendingWork()).toBe(true);
        resolve({ delivery: 'prompt', nativeTurn: { id: 'native-a', completed: false } });
        await sending;
      }
      expect(runtime.hasPendingWork()).toBe(false);
    } finally { await runtime.stop(); }
  });

  it('does not let an early second turn consume a delayed first submission reservation', async () => {
    const driver = new FakeChatDriver('codex_app_server', 'codex-cli', STEERLESS);
    const { runtime } = makeRuntime(driver);
    let reject!: (error: Error) => void;
    const first = new Promise<ChatSendReceipt>((_, r) => { reject = r; });
    try {
      await runtime.start();
      let count = 0;
      Object.assign(driver.last, { sendWithReceipt: async (...args: Parameters<typeof driver.last.send>) => {
        await driver.last.send(...args);
        return ++count === 1 ? first : { delivery: 'prompt', nativeTurn: { id: 'native-b', completed: false } };
      } });
      const sending = runtime.sendMessage('first', { source: 'user' });
      const failure = expect(sending).rejects.toThrow('first rejected');
      await flush();
      await runtime.sendMessage('second', { source: 'action' });
      driver.last.emit({ type: 'turn_started', data: { nativeTurnId: 'native-b' } });
      driver.last.emit({ type: 'turn_ended', data: {} });
      await flush();
      expect(runtime.hasPendingWork()).toBe(true);
      reject(new Error('first rejected'));
      await failure;
      expect(runtime.hasPendingWork()).toBe(false);
      expect(driver.last.sent.map((x) => x.content)).toEqual([
        [{ type: 'text', text: 'first' }], [{ type: 'text', text: 'second' }],
      ]);
    } finally { await runtime.stop(); }
  });

  it.each(['resolve', 'reject'] as const)('keeps old-session receipt %s from retiring a replacement reservation', async (outcome) => {
    const driver = new FakeChatDriver('codex_app_server', 'codex-cli', STEERLESS);
    const { runtime } = makeRuntime(driver);
    const stopTracking = startFederationTurnTracking(runtime.agentId);
    const settled = vi.fn();
    let resolve!: (receipt: ChatSendReceipt) => void;
    let reject!: (error: Error) => void;
    const reply = new Promise<ChatSendReceipt>((r, j) => { resolve = r; reject = j; });
    try {
      await runtime.start();
      const old = driver.last;
      Object.assign(old, { sendWithReceipt: async (...args: Parameters<typeof old.send>) => {
        await old.send(...args); return reply;
      } });
      const sending = runtime.sendMessage('old input', { source: 'user' });
      const result = sending.then((value) => value, (error) => error as Error);
      await flush();
      await runtime.clearContext();
      let count = 0;
      Object.assign(driver.last, { sendWithReceipt: async (...args: Parameters<typeof driver.last.send>) => ({
        delivery: await driver.last.send(...args), nativeTurn: { id: ++count === 1 ? 'same-id' : 'next-native', completed: false },
      }) });
      await withFederationInput({ id: 'replacement-causal', cause: { rootId: 'replacement-causal', depth: 4 } } as FederatedRequest,
        () => runtime.sendMessage('new input', { source: 'mcp' }));
      expect((await runtime.sendMessage('queued input', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'new', onSettled: settled } })).delivery).toBe('queued');
      // IDs may repeat across driver generations. No old receipt can own
      // the new session's reservation, regardless of its success or failure.
      if (outcome === 'resolve') resolve({ delivery: 'prompt', nativeTurn: { id: 'same-id', completed: false } });
      else reject(new Error('old operation failed'));
      expect(await result).toMatchObject(outcome === 'resolve' ? { delivery: 'prompt' } : { message: 'old operation failed' });
      expect(runtime.hasPendingWork()).toBe(true);
      expect(old.sent).toHaveLength(1);
      expect(driver.last.sent).toHaveLength(1);
      expect(settled).not.toHaveBeenCalled();
      driver.last.emit({ type: 'turn_started', data: { nativeTurnId: 'same-id' } });
      driver.last.emit({ type: 'turn_ended', data: {} }); await flush();
      expect(driver.last.sent).toHaveLength(2);
      expect(settled).toHaveBeenCalledExactlyOnceWith('delivered');
      driver.last.emit({ type: 'turn_started', data: { nativeTurnId: 'next-native' } });
      driver.last.emit({ type: 'turn_ended', data: {} }); await flush();
      expect(runtime.hasPendingWork()).toBe(false);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
      expect(old.sent).toHaveLength(1);
    } finally { await runtime.stop(); stopTracking(); }
  });

  it('keeps a genuinely pending causal submission fenced and retains permission, question and tool waits', async () => {
    const driver = new FakeChatDriver('codex_app_server', 'codex-cli', STEERLESS);
    const { runtime } = makeRuntime(driver);
    const stopTracking = startFederationTurnTracking(runtime.agentId);
    try {
      await runtime.start();
      let count = 0;
      Object.assign(driver.last, { sendWithReceipt: async (...args: Parameters<typeof driver.last.send>) => ({
        delivery: await driver.last.send(...args), nativeTurn: { id: `native-${++count}`, completed: false },
      }) });
      await withFederationInput({ id: 'causal', cause: { rootId: 'causal', depth: 4 } } as FederatedRequest,
        () => runtime.sendMessage('causal', { source: 'mcp' }));
      const second = await runtime.sendMessage('second', { source: 'user' });
      const third = await runtime.sendMessage('third', { source: 'user' });
      expect(second.delivery).toBe('queued'); expect(third.delivery).toBe('queued');
      expect(driver.last.sent).toHaveLength(1);
      expect(runtime.hasPendingWork()).toBe(true);
      driver.last.emit({ type: 'turn_started', data: { nativeTurnId: 'native-1' } });
      driver.last.emit({ type: 'permission_request', data: { requestId: 'p', title: 'Approve?', options: [{ optionId: 'yes', kind: 'allow_once', label: 'Yes' }] } });
      await flush();
      expect(runtime.getState()).toBe('waiting_permission');
      expect(driver.last.sent).toHaveLength(1);
      driver.last.emit({ type: 'question', data: { requestId: 'q', questions: [{ id: 'q', prompt: 'Which?', multiSelect: false, allowFreeText: true }] } });
      await flush();
      expect(runtime.getState()).toBe('waiting_input');
      driver.last.emit({ type: 'tool_call', data: { toolCallId: 'long', toolName: 'long tool', status: 'in_progress' } });
      await flush();
      expect(runtime.hasPendingWork()).toBe(true);
      expect(driver.last.sent).toHaveLength(1);
      driver.last.emit({ type: 'turn_ended', data: {} }); await flush();
      // Untagged permission and question emitted during the turn remain outstanding across turn_ended (#5261).
      expect(runtime.getState()).toBe('waiting_permission');
      expect(runtime.listPendingPermissions().map((x) => x.requestId)).toEqual(['p']);
      expect(runtime.hasPendingQuestion('q')).toBe(true);
      expect(driver.last.sent).toHaveLength(1);
      await runtime.respondPermission('p', 'yes'); await flush();
      expect(runtime.getState()).toBe('waiting_input');
      expect(driver.last.sent).toHaveLength(1);
      await runtime.answerQuestion('q', { q: 'done' }); await flush();
      expect(runtime.getState()).toBe('idle');
      expect(driver.last.sent).toHaveLength(2);
      driver.last.emit({ type: 'turn_started', data: { nativeTurnId: 'native-2' } });
      driver.last.emit({ type: 'turn_ended', data: {} }); await flush();
      expect(driver.last.sent).toHaveLength(3);
      driver.last.emit({ type: 'turn_started', data: { nativeTurnId: 'native-3' } });
      driver.last.emit({ type: 'turn_ended', data: {} }); await flush();
      expect(driver.last.sent.slice(1).map((x) => x.content)).toEqual([
        [{ type: 'text', text: 'second' }], [{ type: 'text', text: 'third' }],
      ]);
      expect(runtime.hasPendingWork()).toBe(false);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
    } finally { await runtime.stop(); stopTracking(); }
  });
});

beforeEach(() => {
  broadcasts.calls.length = 0;
  deliveryUnknown.calls.length = 0;
  deliveryUnknown.persist = undefined;
  transcript.length = 0;
  removeAllChatEventListeners();
  permissionQueue.reset();
});

afterEach(() => {
  reopenLaunches();
  vi.useRealTimers();
});

it('publishes the Annex tail synchronously with chat events and retires it on clear and stop', async () => {
  const { runtime } = makeRuntime(new FakeChatDriver());
  await runtime.start();
  const sessionId = runtime.getSessionId();
  const seen: ChatEvent[] = [];
  const off = runtime.onEvent(event => {
    if (event.type !== 'notice' || event.data.message !== 'committed notice') return;
    if (annexChatTail(runtime)?.lastSeq === event.seq) seen.push(event);
  });
  try {
    await runtime.addNotice({ level: 'info', message: 'committed notice' });
    expect(seen).toHaveLength(1);
    expect(annexChatTail(runtime)?.eventsAfter(seen[0].seq - 1)).toEqual(seen);
    let finishWrite!: () => void;
    const disk = new Promise<void>(resolve => { finishWrite = resolve; });
    const append = vi.mocked(appendChatEvent);
    append.mockImplementationOnce(() => disk);
    const pending = runtime.addNotice({ level: 'info', message: 'waiting for disk' });
    try {
      await vi.waitFor(() => expect(append).toHaveBeenLastCalledWith(expect.objectContaining({
        data: expect.objectContaining({ message: 'waiting for disk' }),
      })));
      expect(annexChatTail(runtime)?.lastSeq).toBe(seen[0].seq);
    } finally {
      finishWrite();
      await pending;
    }
    await runtime.clearContext();
    const next = annexChatTail(runtime);
    expect(next?.sessionId).toBe(runtime.getSessionId());
    expect(next?.sessionId).not.toBe(sessionId);
    expect(next?.eventsAfter(0).some(row => row.sessionId === sessionId)).toBe(false);
  } finally {
    off();
    await runtime.stop();
  }
  expect(annexChatTail(runtime)).toBeUndefined();
});

it('remembers direct runtime input even after the turn ends, so idle startup cannot discard accepted work', async () => {
  const driver = new FakeChatDriver();
  const { runtime } = makeRuntime(driver);
  await runtime.start();
  try {
    expect(runtime.hasReceivedInput()).toBe(false);
    await runtime.sendMessage('handoff offer sent directly', { source: 'mcp' });
    expect(runtime.hasReceivedInput()).toBe(true);
    driver.last.emit({ type: 'turn_started', turnId: 'direct', data: {} });
    driver.last.emit({ type: 'turn_ended', turnId: 'direct', data: {} });
    await flush();
    expect(runtime.getState()).toBe('idle');
    expect(runtime.hasPendingWork()).toBe(false);
    expect(runtime.hasReceivedInput()).toBe(true);
  } finally {
    await runtime.stop();
  }
});

describe('held message diagnostics (#3297)', () => {
  const minute = 60_000;
  const runtimes: ChatAgentRuntime[] = [];
  const logs = (message: string) => vi.mocked(appLog).mock.calls
    .filter(([ns, , text]) => ns === 'core:chat' && text === message)
    .map(([, , , opts]) => opts?.meta);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(0);
    vi.mocked(appLog).mockClear();
    runtimes.length = 0;
  });

  afterEach(async () => {
    for (const runtime of runtimes) await runtime.stop();
  });

  async function running(extra: Partial<ConstructorParameters<typeof ChatAgentRuntime>[0]> = {}) {
    const driver = new FakeChatDriver('copilot_sdk', 'copilot-cli', STEERLESS);
    const { runtime, onEnded } = makeRuntime(driver, { now: Date.now, ...extra });
    runtimes.push(runtime);
    await runtime.start();
    driver.last.emit({ type: 'turn_started', turnId: 'held-turn', data: {} });
    await flush();
    return { runtime, driver, onEnded };
  }

  const textsSent = (session: FakeChatDriver['last']) => session.sent.flatMap((s) => s.content.map((b) => (b.type === 'text' ? b.text : '')));
  /** One terminal 'uncertain' settlement, bound to its attempt and the first session's generation (#5187). */
  const uncertainOnce = [['uncertain', { attemptId: expect.any(String), runtimeGeneration: 1 }]];
  const isWarning = (e: ChatEvent) => e.type === 'notice' && e.data.code === 'queued_delivery_unknown';
  const warnings = () => transcript.filter(isWarning);

  /** A receipt driver with a turn running, one queued item, and a receipt the test settles. */
  async function receiptRunning() {
    const driver = new FakeChatDriver('codex_app_server', 'codex-cli', STEERLESS);
    const { runtime } = makeRuntime(driver, { now: Date.now });
    runtimes.push(runtime);
    await runtime.start();
    const old = driver.last;
    old.emit({ type: 'turn_started', turnId: 'synthetic-held-turn', data: { trigger: 'prompt', nativeTurnId: 'native-held' } });
    await flush();
    const settled = vi.fn();
    const scheduled = await runtime.sendMessage('synthetic uncertain input', {
      source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-action', onSettled: settled },
    });
    let accept!: (receipt: ChatSendReceipt) => void;
    const receipt = new Promise<ChatSendReceipt>((resolve) => { accept = resolve; });
    let count = 0;
    Object.assign(old, { sendWithReceipt: async (...args: Parameters<typeof old.send>) => {
      const delivery = await old.send(...args);
      return ++count === 1 ? receipt : { delivery, nativeTurn: { id: `native-next-${count}`, completed: false } };
    } });
    return { runtime, driver, old, settled, scheduled, accept };
  }

  it('replaces only the same Action queue and keeps other Actions and user messages', async () => {
    const { runtime, driver } = await running();
    const first = vi.fn();
    const old = await runtime.sendMessage('old', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'a', onSettled: first } });
    const user = await runtime.sendMessage('user', { source: 'user' });
    const other = await runtime.sendMessage('other', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'b' } });
    const latest = await runtime.sendMessage('latest', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'a', latestOnly: true } });
    expect(first).toHaveBeenCalledExactlyOnceWith('replaced');
    expect(runtime.getQueueState().queuedMessageIds).toEqual([user.messageId, other.messageId, latest.messageId]);
    expect(logs('Queued chat message dropped')).toMatchObject([{ messageId: old.messageId, reason: 'latest_only' }]);
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    expect(driver.last.sent[0].content).toEqual([{ type: 'text', text: 'user' }]);
  });

  it('keeps the default Action delivery queued during the idle transition before the queue drains', async () => {
    const { runtime, driver } = await running();
    const replaced = vi.fn();
    await runtime.sendMessage('old', { source: 'action', actionQueue: { actionId: 'a', onSettled: replaced } });
    // Codex reports the thread idle before turn/completed. The turn is still
    // open, so the runtime stays running until the turn ends (#4357).
    driver.last.emit({ type: 'session_state', data: { state: 'idle' } });
    await flush();
    expect(runtime.getState()).toBe('running');
    const latest = await runtime.sendMessage('latest', { source: 'action', actionQueue: { actionId: 'a', latestOnly: true } });
    expect(latest.delivery).toBe('queued');
    expect(replaced).toHaveBeenCalledExactlyOnceWith('replaced');
    expect(driver.last.sent).toHaveLength(0);
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    expect(driver.last.sent[0].content).toEqual([{ type: 'text', text: 'latest' }]);
  });

  it('expires at the exact deadline, logs the loss, and never dispatches expired text', async () => {
    const { runtime, driver } = await running();
    const settled = vi.fn();
    const item = await runtime.sendMessage('stale', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'a', maxWaitMs: minute, onSettled: settled } });
    await runtime.sendMessage('still wanted', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'b' } });
    await vi.advanceTimersByTimeAsync(minute - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledExactlyOnceWith('expired');
    expect(runtime.getQueueState().queuedMessageIds).not.toContain(item.messageId);
    expect(logs('Queued chat message dropped')).toMatchObject([{ messageId: item.messageId, reason: 'expired', waitedMs: minute }]);
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    expect(driver.last.sent[0].content).toEqual([{ type: 'text', text: 'still wanted' }]);
  });

  it('does not expire a message after dispatch and reports its delivery once', async () => {
    const { runtime, driver } = await running();
    const settled = vi.fn();
    await runtime.sendMessage('wanted', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'a', maxWaitMs: minute, onSettled: settled } });
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    await vi.advanceTimersByTimeAsync(2 * minute);
    expect(settled).toHaveBeenCalledExactlyOnceWith('delivered');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('can expire a pending pre-prompt dispatch and drain the next item without a turn boundary', async () => {
    let release!: () => void;
    const { runtime, driver } = await running({ beforePrompt: () => new Promise((resolve) => { release = resolve; }) });
    const settled = vi.fn();
    await runtime.sendMessage('stale', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'a', maxWaitMs: minute, onSettled: settled } });
    await runtime.sendMessage('next', { source: 'user' });
    await vi.advanceTimersByTimeAsync(minute - 1);
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledExactlyOnceWith('expired');
    release();
    await flush();
    release();
    await flush();
    expect(driver.last.sent.map((send) => send.content)).toEqual([[{ type: 'text', text: 'next' }]]);
  });

  it('retains the first system prompt when replacing an undelivered Action message', async () => {
    const { runtime, driver } = await running({ systemPrompt: 'system' });
    await runtime.sendMessage('old', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'a' } });
    await runtime.sendMessage('new', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'a', latestOnly: true } });
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    expect(driver.last.sent[0].content).toEqual([{ type: 'text', text: 'system' }, { type: 'text', text: 'new' }]);
  });

  it('replaces a pending pre-prompt message and serializes concurrent latest-only arrivals', async () => {
    let release!: () => void;
    const { runtime, driver } = await running({ beforePrompt: () => new Promise((resolve) => { release = resolve; }) });
    const settled = vi.fn();
    await runtime.sendMessage('old', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'a', onSettled: settled } });
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    await Promise.all(['second', 'latest'].map((text) => runtime.sendMessage(text, { source: 'action', delivery: 'queued', actionQueue: { actionId: 'a', latestOnly: true } })));
    expect(settled).toHaveBeenCalledExactlyOnceWith('replaced');
    expect(runtime.getQueueState().queuedMessageIds).toHaveLength(1);
    release();
    await flush();
    release();
    await flush();
    expect(driver.last.sent.map((send) => send.content)).toEqual([[{ type: 'text', text: 'latest' }]]);
  });

  it('keeps policy-controlled messages in the removable client queue with a native-queue driver', async () => {
    const driver = new FakeChatDriver('copilot_sdk', 'copilot-cli', { ...STEERLESS, queue: 'native', steer: true });
    const { runtime } = makeRuntime(driver, { now: Date.now });
    runtimes.push(runtime);
    await runtime.start();
    driver.last.emit({ type: 'turn_started', data: {} });
    await flush();
    const queued = await runtime.sendMessage('wait', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'a', maxWaitMs: minute } });
    expect(driver.last.sent).toHaveLength(0);
    await runtime.sendMessage('steer', { source: 'action', delivery: 'auto', actionQueue: { actionId: 'b' } });
    expect(driver.last.sent[0].delivery).toBe('steer');
    await vi.advanceTimersByTimeAsync(minute);
    expect(runtime.getQueueState().queuedMessageIds).not.toContain(queued.messageId);
  });

  it('records actual queue expiry and replacement in Action run history, even after the handoff run finished', async () => {
    const { runtime } = await running();
    registerChatRuntime(runtime);
    const history = new Map<string, ActionRun>();
    let actions: Action[] = [];
    let state: EngineState = { nextAt: {}, waits: [] };
    const engine = new ActionsEngine({
      clock: { now: Date.now, setTimeout, clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) },
      storage: { load: () => ({ actions, state }), save: (nextActions, nextState) => { actions = nextActions; state = nextState; }, saveState: (value) => { state = value; } },
      history: { put: (run) => { history.set(run.id, structuredClone(run)); }, list: () => [...history.values()] },
      facts: { agentExists: () => true, isRunning: () => true, agentName: () => 'Target', agentProjectId: () => 'p', projectName: () => 'Project', projectIdForPath: () => 'p', repoOwner: () => ({}) },
      rights: { checkSource: () => null, checkStep: () => null, maxActions: () => null },
      steps: createStepRunner({
        agentExists: () => true, agentName: () => 'Target', agentWorktree: () => undefined, isRunning: () => true,
        project: () => undefined, wake: vi.fn(), sleep: vi.fn(), startQuick: vi.fn(), notify: () => ({ shown: true }),
      }),
    });
    try {
      engine.start();
      const action = engine.create({ trigger: { kind: 'event', event: 'app.started', source: { kind: 'app' } }, steps: [{ kind: 'message', agentId: runtime.agentId, text: 'Check', latestOnly: true, maxWaitMinutes: 1 }] }, { kind: 'user' });
      const first = engine.runNow(action.id);
      await flush();
      expect(history.get(first)).toMatchObject({ outcome: 'done', steps: [{ delivery: 'queued' }] });
      const second = engine.runNow(action.id);
      await flush();
      expect(history.get(first)).toMatchObject({ outcome: 'cancelled', steps: [{ delivery: 'replaced' }] });
      await vi.advanceTimersByTimeAsync(minute);
      expect(history.get(second)).toMatchObject({ outcome: 'expired', reason: 'Queued message expired before delivery', steps: [{ delivery: 'expired' }] });
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
    } finally {
      engine.stop();
      clearChatRuntimes();
    }
  });

  it('logs each enqueue with source, depth and turn age, then the actual dispatch wait', async () => {
    const { runtime, driver } = await running();
    await vi.advanceTimersByTimeAsync(2 * minute);
    const action = await runtime.sendMessage('private action text', { source: 'action', delivery: 'queued' });
    await runtime.sendMessage('private user text', { source: 'user' });
    await runtime.sendMessage('private helper text', { source: 'mcp' });
    await runtime.sendMessage('another private helper text', { source: 'mcp' });
    expect(logs('Chat message queued')).toMatchObject([
      { agentId: 'agent-1', source: 'action', queueDepth: 1, turnAgeMs: 2 * minute, state: 'running', turnRunning: true },
      { source: 'user', queueDepth: 2 },
      { source: 'mcp', queueDepth: 3, messageCount: 1 },
      { source: 'mcp', queueDepth: 3, messageCount: 2 },
    ]);
    await vi.advanceTimersByTimeAsync(3 * minute);
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    expect(logs('Queued chat message dispatched')).toEqual([expect.objectContaining({
      messageId: action.messageId, source: 'action', queueDepth: 2, waitedMs: 3 * minute, state: 'idle',
    })]);
    expect(driver.last.sent).toHaveLength(1);
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('private');
  });

  it.each(['clearContext', 'stop', 'process_exit', 'abandon'] as const)('logs losses and cancels held timers on %s', async (how) => {
    const { runtime, driver } = await running();
    await runtime.sendMessage('private scheduled prompt', { source: 'action', delivery: 'queued' });
    await runtime.sendMessage('private helper update', { source: 'mcp' });
    await vi.advanceTimersByTimeAsync(minute);
    await runtime.sendMessage('private merged helper update', { source: 'mcp' });
    if (how === 'process_exit') driver.last.exit();
    else await runtime[how]();
    await flush();
    expect(logs('Queued chat message dropped')).toMatchObject([
      { source: 'action', waitedMs: minute, reason: how === 'clearContext' ? 'clearContext' : 'session_close' },
      { source: 'mcp', waitedMs: minute, messageCount: 2, reason: how === 'clearContext' ? 'clearContext' : 'session_close' },
    ]);
    expect(logs('Chat session closed with held messages')).toEqual(how === 'clearContext' ? [] : [expect.objectContaining({
      turnRunning: true, turnId: 'held-turn', turnAgeMs: minute, state: 'running',
      queueDepth: 2, messageCount: 3, sources: ['action', 'mcp'], oldestAgeMs: minute,
      reason: how === 'stop' ? 'stopped' : how === 'abandon' ? 'fallback' : 'process_exit',
    })]);
    expect(vi.getTimerCount()).toBe(0);
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('private');
  });

  // #5187: the session goes while the item the turn end drained is still being sent.
  // Interim, pending #5195: the receipt stays open (blocking). A late outcome is
  // diagnostic only: never 'dropped' (replayable), never 'delivered' or acknowledged.
  it.each((['stop', 'abandon', 'clearContext'] as const).flatMap((how) => (['resolve', 'reject'] as const).map((late) => ({ how, late }))))(
    'accounts once for a turn-end send that outlives its session, never resending it (%o)', async ({ how, late }) => {
      const { runtime, driver } = await running();
      const old = driver.last;
      const settled = vi.fn();
      const scheduled = await runtime.sendMessage('synthetic scheduled input', {
        source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-action', onSettled: settled },
      });
      expect(scheduled.delivery).toBe('queued');
      let release!: () => void;
      let refuse!: (error: Error) => void;
      const held = new Promise<void>((resolve, reject) => { release = resolve; refuse = reject; });
      const send = old.send.bind(old);
      Object.assign(old, { send: async (...args: Parameters<typeof old.send>) => {
        const delivery = await send(...args);
        await held;
        return delivery;
      } });
      const sentText = (session: typeof old) => session.sent.flatMap((s) => s.content.map((b) => (b.type === 'text' ? b.text : '')));
      try {
        old.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
        await flush();
        expect(sentText(old)).toEqual(['synthetic scheduled input']);
        expect(logs('Queued chat message dispatched')).toEqual([expect.objectContaining({ messageId: scheduled.messageId })]);

        await runtime[how]();
        await flush();
        // The send may have reached the provider: never dropped. Settled once as uncertain and warned
        // about once, both before the session's end or replacement is written.
        expect(logs('Queued chat message outcome unknown')).toEqual([expect.objectContaining({
          messageId: scheduled.messageId, source: 'action', messageCount: 1,
          reason: how === 'clearContext' ? 'clearContext' : 'session_close',
          ...(how === 'stop' && { sessionEndReason: 'stopped' }),
          ...(how === 'abandon' && { sessionEndReason: 'fallback' }),
        })]);
        expect(logs('Queued chat message dropped')).toEqual([]);
        expect(settled.mock.calls).toEqual(uncertainOnce);
        expect(warnings()).toHaveLength(1);
        const boundary = transcript.findIndex((e) => (how === 'clearContext' ? e.type === 'notice' && e.data.code === 'context_cleared' : e.type === 'session_ended'));
        expect(boundary).toBeGreaterThan(-1);
        expect(transcript.indexOf(warnings()[0])).toBeLessThan(boundary);
        if (how === 'clearContext') {
          // The replaced session's unsettled send does not hold the new conversation's input.
          expect(driver.last).not.toBe(old);
          expect(runtime.hasPendingWork()).toBe(false);
          expect((await runtime.sendMessage('synthetic later input', { source: 'user' })).delivery).toBe('prompt');
          expect(sentText(driver.last)).toEqual(['synthetic later input']);
        } else {
          expect(runtime.isRunning()).toBe(false);
        }

        if (late === 'resolve') release();
        else refuse(new Error('synthetic transport closed'));
        await flush();
        // A late outcome changes neither the settlement nor the warning.
        expect(settled.mock.calls).toEqual(uncertainOnce);
        expect(warnings()).toHaveLength(1);
        expect(logs('Queued chat message dropped')).toEqual([]);
        expect(logs('Queued chat message late outcome')).toEqual([{
          agentId: 'agent-1', messageId: scheduled.messageId, source: 'action', outcome: late === 'resolve' ? 'accepted' : 'failed',
        }]);
        expect(logs('Queued chat message outcome unknown')).toHaveLength(1);
        // Exactly one write of the item, to the session it was drained in.
        expect(sentText(old)).toEqual(['synthetic scheduled input']);
        expect(driver.sessions.flatMap((session) => sentText(session)).filter((text) => text === 'synthetic scheduled input')).toHaveLength(1);
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('synthetic scheduled input');
      } finally {
        release();
      }
    });

  // #5187: a send failure caused by the close itself must not read as a definite failure or lose the receipt.
  it('makes a turn-end send uncertain before a stop closes its session, even when the close rejects the send', async () => {
    const { runtime, driver } = await running();
    const old = driver.last;
    const settled = vi.fn();
    const scheduled = await runtime.sendMessage('synthetic close-raced input', {
      source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-action', onSettled: settled },
    });
    let refuse!: (error: Error) => void;
    const held = new Promise<never>((_, reject) => { refuse = reject; });
    held.catch((): void => undefined);
    const send = old.send.bind(old);
    Object.assign(old, { send: async (...args: Parameters<typeof old.send>) => { await send(...args); return held; } });
    const close = old.close.bind(old);
    // The transport fails the outstanding send as part of closing, before the runtime's end runs.
    vi.spyOn(old, 'close').mockImplementationOnce(async () => { refuse(new Error('synthetic transport closed')); await flush(); await close(); });
    old.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    expect(old.sent).toHaveLength(1);
    await runtime.stop();
    await flush();
    expect(runtime.isRunning()).toBe(false);
    expect(logs('Queued chat message outcome unknown')).toEqual([expect.objectContaining({
      messageId: scheduled.messageId, source: 'action', reason: 'session_close', sessionEndReason: 'stopped',
    })]);
    expect(logs('Queued chat message dropped')).toEqual([]);
    expect(logs('Queued chat message late outcome')).toEqual([expect.objectContaining({ messageId: scheduled.messageId, outcome: 'failed' })]);
    // Settled once as uncertain, never 'dropped', which consumers may redeliver.
    expect(settled.mock.calls).toEqual(uncertainOnce);
    expect(driver.sessions).toEqual([old]);
    expect(old.sent).toHaveLength(1);
    expect(runtime.hasPendingWork()).toBe(false);
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('synthetic close-raced input');
  });

  // #5187: the session goes while the pre-prompt hook runs; nothing was sent, so the outcome is definite.
  it.each(['closes', 'close fails'] as const)('accounts once for an unsent item whose session %s during the pre-prompt hook', async (closeOutcome) => {
    let releaseHook!: () => void;
    let hooks = 0;
    const { runtime, driver } = await running({ beforePrompt: () => (++hooks === 1 ? new Promise<void>((resolve) => { releaseHook = resolve; }) : Promise.resolve()) });
    const old = driver.last;
    const settled = vi.fn();
    const scheduled = await runtime.sendMessage('synthetic hook-raced input', {
      source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-action', onSettled: settled },
    });
    let finishClose!: () => void;
    const closing = new Promise<void>((resolve) => { finishClose = resolve; });
    const close = old.close.bind(old);
    vi.spyOn(old, 'close').mockImplementationOnce(async () => {
      await closing;
      if (closeOutcome === 'close fails') throw new Error('synthetic close failed');
      await close();
    });
    try {
      old.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
      await flush();
      expect(hooks).toBe(1);
      const stopping = runtime.stop({ throwOnFailure: true }).then(() => undefined, (error: unknown) => error);
      await flush();
      // The hook returns while the close is still under way: the item keeps its place.
      releaseHook();
      await flush();
      expect(old.sent).toHaveLength(0);
      expect(settled).not.toHaveBeenCalled();
      expect(runtime.hasPendingWork()).toBe(true);
      expect(runtime.getPendingSnapshot().queuedMessages.map((m) => m.messageId)).toEqual([scheduled.messageId]);
      finishClose();
      const failure = await stopping;
      await flush();
      if (closeOutcome === 'closes') {
        expect(failure).toBeUndefined();
        expect(runtime.isRunning()).toBe(false);
        expect(settled.mock.calls).toEqual([['dropped']]);
        expect(logs('Queued chat message dropped')).toEqual([expect.objectContaining({ messageId: scheduled.messageId, reason: 'session_close' })]);
        expect(old.sent).toHaveLength(0);
      } else {
        // The failed close keeps the live session: the item goes out once, on it.
        expect(failure).toEqual(new Error('synthetic close failed'));
        expect(runtime.isRunning()).toBe(true);
        // Still a stopped runtime for its starter, but the kept session's run stays visible.
        expect(runtime.wasStopped).toBe(true);
        expect(runtime.getDisplayRunId()).toBeDefined();
        expect(old.sent.map((s) => s.content)).toEqual([[{ type: 'text', text: 'synthetic hook-raced input' }]]);
        expect(settled.mock.calls).toEqual([['delivered']]);
        expect(logs('Queued chat message dropped')).toEqual([]);
      }
      expect(logs('Queued chat message outcome unknown')).toEqual([]);
      expect(driver.sessions).toEqual([old]);
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('synthetic hook-raced input');
    } finally {
      releaseHook?.();
      finishClose();
    }
  });

  // #5187: the pump keeps handling a backlog, and sees the stream end, while a drained send never settles.
  it.each(['exit', 'stream failure'] as const)('ends the session on %s while a turn-end send never settles, sending nothing more to it', async (how) => {
    const { runtime, driver } = await running();
    const old = driver.last;
    const settled = vi.fn();
    const settledNext = vi.fn();
    const scheduled = await runtime.sendMessage('synthetic stalled input', {
      source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-action', onSettled: settled },
    });
    const send = old.send.bind(old);
    Object.assign(old, { send: async (...args: Parameters<typeof old.send>) => { await send(...args); return new Promise<never>(() => {}); } });
    old.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    expect(old.sent).toHaveLength(1);
    expect(runtime.hasPendingWork()).toBe(true);
    // Held behind the drain whose send is still out.
    const next = await runtime.sendMessage('synthetic next input', {
      source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-next', onSettled: settledNext },
    });
    expect(next.delivery).toBe('queued');
    const before = transcript.length;
    // A backlog, then the end (or failure), all while the send is still out.
    old.emit({ type: 'turn_started', turnId: 'synthetic-backlog-turn', data: { trigger: 'prompt' } });
    old.emit({ type: 'agent_message', data: { messageId: 'synthetic-m1', text: 'synthetic reply' } });
    old.emit({ type: 'turn_ended', turnId: 'synthetic-backlog-turn', data: { stopReason: 'end_turn' } });
    // AsyncQueue fails reads before its buffer, and only once no reader waits:
    // the failure follows a handled backlog and one more event.
    if (how === 'stream failure') await flush();
    old.emit({ type: 'agent_message', data: { messageId: 'synthetic-m2', text: 'synthetic reply' } });
    if (how === 'exit') old.exit();
    else old.queue.fail(new Error('synthetic stream failure'));
    await flush();
    // Every event before the end is handled, in order, then the end itself.
    expect(transcript.slice(before).filter((e) => ['turn_started', 'agent_message', 'turn_ended', 'error', 'session_ended'].includes(e.type)).map((e) => e.type))
      .toEqual(['turn_started', 'agent_message', 'turn_ended', 'agent_message', ...(how === 'exit' ? [] : ['error']), 'session_ended']);
    expect(runtime.isRunning()).toBe(false);
    expect(runtime.getState()).toBe('sleeping');
    expect(runtime.hasPendingWork()).toBe(false);
    // The drain the turn end started has returned: no agent work is left behind.
    expect(hasAgentWorkInFlight('agent-1')).toBe(false);
    expect(logs('Queued chat message outcome unknown')).toEqual([expect.objectContaining({
      messageId: scheduled.messageId, reason: 'session_close', sessionEndReason: 'process_exit',
    })]);
    expect(settled.mock.calls).toEqual(uncertainOnce);
    // The next item was never handed to the dead session: dropped once, as never sent.
    expect(settledNext.mock.calls).toEqual([['dropped']]);
    expect(logs('Queued chat message dropped')).toEqual([expect.objectContaining({ messageId: next.messageId, reason: 'session_close' })]);
    expect(old.sent).toHaveLength(1);
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toMatch(/synthetic (stalled|next) input/);
  });

  // #5187: S1 send held, then S2 replaces it; S2 later stops, or the replacement never starts.
  it.each((['S2 stops', 'replacement fails'] as const).flatMap((ending) => (['resolve', 'reject'] as const).map((late) => ({ ending, late }))))(
    'never revives an old session\'s held send as pending work, nor lets it disturb the next session (%o)', async ({ ending, late }) => {
      const { runtime, driver } = await running();
      const s1 = driver.last;
      const settledA = vi.fn();
      const a = await runtime.sendMessage('synthetic first-session input', {
        source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-a', onSettled: settledA },
      });
      let releaseA!: () => void;
      let refuseA!: (error: Error) => void;
      const heldA = new Promise<void>((resolve, reject) => { releaseA = resolve; refuseA = reject; });
      heldA.catch((): void => undefined);
      const sendA = s1.send.bind(s1);
      Object.assign(s1, { send: async (...args: Parameters<typeof s1.send>) => { const delivery = await sendA(...args); await heldA; return delivery; } });
      const lateA = () => { if (late === 'resolve') releaseA(); else refuseA(new Error('synthetic late failure')); };
      const texts = (session: typeof s1) => session.sent.flatMap((s) => s.content.map((b) => (b.type === 'text' ? b.text : '')));
      let releaseB: (() => void) | undefined;
      try {
        s1.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
        await flush();
        expect(texts(s1)).toEqual(['synthetic first-session input']);
        if (ending === 'replacement fails') {
          vi.spyOn(driver, 'start').mockRejectedValueOnce(new Error('synthetic start failed'));
          await expect(runtime.clearContext()).rejects.toThrow('synthetic start failed');
          await flush();
          expect(driver.sessions).toEqual([s1]);
          expect(runtime.hasPendingWork()).toBe(false);
          lateA();
          await flush();
          expect(runtime.hasPendingWork()).toBe(false);
        } else {
          await runtime.clearContext();
          await flush();
          const s2 = driver.last;
          expect(s2).not.toBe(s1);
          expect(runtime.hasPendingWork()).toBe(false);
          s2.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
          await flush();
          const settledB = vi.fn();
          await runtime.sendMessage('synthetic second-session input', {
            source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-b', onSettled: settledB },
          });
          const heldB = new Promise<void>((resolve) => { releaseB = resolve; });
          const sendB = s2.send.bind(s2);
          Object.assign(s2, { send: async (...args: Parameters<typeof s2.send>) => { const delivery = await sendB(...args); await heldB; return delivery; } });
          s2.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
          await flush();
          expect(texts(s2)).toEqual(['synthetic second-session input']);
          expect(runtime.hasPendingWork()).toBe(true);
          // S1's late outcome lands while S2 drains: S2's drain is untouched.
          lateA();
          await flush();
          expect(runtime.hasPendingWork()).toBe(true);
          expect(settledB).not.toHaveBeenCalled();
          releaseB();
          await flush();
          expect(settledB.mock.calls).toEqual([['delivered']]);
          expect(texts(s2)).toEqual(['synthetic second-session input']);
          s2.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
          s2.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
          await flush();
          expect(runtime.hasPendingWork()).toBe(false);
          await runtime.stop();
          await flush();
          expect(runtime.isRunning()).toBe(false);
          expect(runtime.hasPendingWork()).toBe(false);
        }
        // Settled once as uncertain; the late outcome is only logged.
        expect(settledA.mock.calls).toEqual(uncertainOnce);
        expect(logs('Queued chat message outcome unknown')).toEqual([expect.objectContaining({ messageId: a.messageId, reason: 'clearContext' })]);
        expect(logs('Queued chat message late outcome')).toEqual([expect.objectContaining({ messageId: a.messageId, outcome: late === 'resolve' ? 'accepted' : 'failed' })]);
        expect(logs('Queued chat message dropped')).toEqual([]);
        // A went out once, on S1 only.
        expect(texts(s1)).toEqual(['synthetic first-session input']);
        expect(driver.sessions.flatMap((session) => texts(session)).filter((t) => t === 'synthetic first-session input')).toHaveLength(1);
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toMatch(/synthetic (first|second)-session input/);
      } finally {
        releaseA();
        releaseB?.();
      }
    });

  // #5187: a failed close keeps the session reachable, but never assumes it is live.
  it('lets a receiptless session a failed close kept take input again, once its uncertain send is settled and warned about', async () => {
    const { runtime, driver } = await running();
    const old = driver.last;
    const settled = vi.fn();
    const scheduled = await runtime.sendMessage('synthetic uncertain input', {
      source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-action', onSettled: settled },
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const send = old.send.bind(old);
    let calls = 0;
    Object.assign(old, { send: async (...args: Parameters<typeof old.send>) => {
      const delivery = await send(...args);
      if (++calls === 1) await held;
      return delivery;
    } });
    vi.spyOn(old, 'close').mockRejectedValueOnce(new Error('synthetic close failed'));
    try {
      old.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
      await flush();
      expect(textsSent(old)).toEqual(['synthetic uncertain input']);
      await expect(runtime.stop({ throwOnFailure: true })).rejects.toThrow('synthetic close failed');
      await flush();
      expect(runtime.isRunning()).toBe(true);
      expect(runtime.wasStopped).toBe(true);
      expect(logs('Queued chat message outcome unknown')).toEqual([expect.objectContaining({ messageId: scheduled.messageId, sessionEndReason: 'stopped' })]);
      expect(settled.mock.calls).toEqual(uncertainOnce);
      expect(warnings()).toHaveLength(1);
      // Its events are still read, so it is not held: only authority-dependent work waits (option A).
      expect(logs('Chat session kept after a failed close; holding input')).toEqual([]);
      // Its send is still out: liveness sees work under way, and the diagnostic says why.
      expect(runtime.hasPendingWork({ heldQueue: false })).toBe(true);
      expect(runtime.getPendingWorkDiagnostic()).toMatchObject({ uncertainCount: 1 });
      expect((await runtime.sendMessage('synthetic later input', { source: 'user' })).delivery).toBe('prompt');
      expect(textsSent(old)).toEqual(['synthetic uncertain input', 'synthetic later input']);
      release();
      await flush();
      expect(logs('Queued chat message late outcome')).toEqual([expect.objectContaining({ messageId: scheduled.messageId, outcome: 'accepted' })]);
      // A receiptless acceptance names no turn: nothing can resolve it, and nothing more waits on it.
      expect(runtime.getPendingWorkDiagnostic()).toMatchObject({ uncertainCount: 0 });
      expect(settled.mock.calls).toEqual(uncertainOnce);
      expect(warnings()).toHaveLength(1);
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toMatch(/synthetic (uncertain|later) input/);
    } finally {
      release();
    }
  });
  it('correlates an uncertain dispatch on a kept session only with the native turn it was accepted into, holding no input', async () => {
    const { runtime, old, settled, scheduled, accept } = await receiptRunning();
    vi.spyOn(old, 'close').mockRejectedValueOnce(new Error('synthetic close failed'));
    old.emit({ type: 'turn_ended', turnId: 'synthetic-held-turn', data: { stopReason: 'end_turn' } });
    await flush();
    expect(textsSent(old)).toEqual(['synthetic uncertain input']);
    await expect(runtime.stop({ throwOnFailure: true })).rejects.toThrow('synthetic close failed');
    await flush();
    expect(runtime.isRunning()).toBe(true);
    expect(runtime.getDisplayRunId()).toBeDefined();
    expect(settled.mock.calls).toEqual(uncertainOnce);
    // Other input goes on (option A).
    expect((await runtime.sendMessage('synthetic later input', { source: 'user' })).delivery).toBe('prompt');
    expect(textsSent(old)).toEqual(['synthetic uncertain input', 'synthetic later input']);
    const uncertain = () => runtime.getPendingWorkDiagnostic().uncertainCount;
    expect(uncertain()).toBe(1);
    accept({ delivery: 'prompt', nativeTurn: { id: 'native-u', completed: false } });
    await flush();
    expect(uncertain()).toBe(1);
    // Not its turn: a generic turn, a system turn naming it, another native turn.
    old.emit({ type: 'turn_started', turnId: 'synthetic-generic', data: { trigger: 'prompt' } });
    old.emit({ type: 'turn_ended', turnId: 'synthetic-generic', data: { stopReason: 'end_turn' } });
    old.emit({ type: 'turn_started', turnId: 'synthetic-system', data: { trigger: 'system', nativeTurnId: 'native-u' } });
    old.emit({ type: 'turn_ended', turnId: 'synthetic-system', data: { stopReason: 'end_turn' } });
    old.emit({ type: 'turn_started', turnId: 'synthetic-other', data: { trigger: 'prompt', nativeTurnId: 'native-other' } });
    old.emit({ type: 'turn_ended', turnId: 'synthetic-other', data: { stopReason: 'end_turn' } });
    await flush();
    expect(uncertain()).toBe(1);
    // Its own native turn starts; an end under another turn id is not its end.
    old.emit({ type: 'turn_started', turnId: 'synthetic-u', data: { trigger: 'prompt', nativeTurnId: 'native-u' } });
    old.emit({ type: 'turn_ended', turnId: 'synthetic-mismatch', data: { stopReason: 'end_turn' } });
    await flush();
    expect(uncertain()).toBe(1);
    old.emit({ type: 'turn_ended', turnId: 'synthetic-u', data: { stopReason: 'end_turn' } });
    await flush();
    expect(uncertain()).toBe(0);
    expect(logs('Uncertain queued chat dispatch matched its finished native turn')).toHaveLength(1);
    // Diagnostic only: the settlement stays the one 'uncertain'.
    expect(settled.mock.calls).toEqual(uncertainOnce);
    expect(logs('Queued chat message outcome unknown')).toEqual([expect.objectContaining({ messageId: scheduled.messageId })]);
  });
  it('never takes back a session a failed close kept after its pump already exited', async () => {
    const { runtime, driver } = await running();
    const old = driver.last;
    const close = old.close.bind(old);
    // An event during the close ends the pump: the session was detached.
    vi.spyOn(old, 'close').mockImplementationOnce(async () => {
      old.emit({ type: 'agent_message', data: { messageId: 'synthetic-m1', text: 'synthetic reply' } });
      await flush();
      throw new Error('synthetic close failed');
    });
    old.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    await expect(runtime.stop({ throwOnFailure: true })).rejects.toThrow('synthetic close failed');
    await flush();
    expect(logs('Chat session kept after a failed close; holding input')).toEqual([{ agentId: 'agent-1', pumping: false, uncertain: 0 }]);
    const settled = vi.fn();
    const later = await runtime.sendMessage('synthetic held input', {
      source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-action', onSettled: settled },
    });
    expect(later.delivery).toBe('queued');
    // Nothing reads the session's events any more, so nothing can show it is live.
    old.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    old.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    expect(old.sent).toHaveLength(0);
    // A retried stop ends it; the held input was never sent, so it is dropped once.
    vi.spyOn(old, 'close').mockImplementationOnce(close);
    await runtime.stop();
    await flush();
    expect(runtime.isRunning()).toBe(false);
    expect(settled.mock.calls).toEqual([['dropped']]);
    expect(old.sent).toHaveLength(0);
  });

  // #5187: a refusal after hand-off does not prove the provider never admitted the item.
  it.each(['refused, then the stream ends', 'the stream ends, then refused'] as const)(
    'settles a queued send refused after hand-off as uncertain once, never dropping or refusing it (%s)', async (order) => {
      const { runtime, driver } = await running();
      const old = driver.last;
      const stopTracking = startFederationTurnTracking(runtime.agentId);
      try {
        const settled = vi.fn();
        const settledNext = vi.fn();
        const remote = { id: 'synthetic-held-remote', cause: { rootId: 'synthetic-held-root', depth: 1 } } as FederatedRequest;
        const first = await withFederationInput(remote, () => runtime.sendMessage('synthetic refused input', {
          source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-a', onSettled: settled },
        }));
        const next = await runtime.sendMessage('synthetic next input', {
          source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-b', onSettled: settledNext },
        });
        let refuse!: (error: Error) => void;
        const send = old.send.bind(old);
        let calls = 0;
        Object.assign(old, { send: async (...args: Parameters<typeof old.send>) => {
          const delivery = await send(...args);
          if (++calls > 1) return delivery;
          return new Promise<never>((_, reject) => { refuse = reject; });
        } });
        old.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
        await flush();
        expect(old.sent).toHaveLength(1);
        if (order === 'refused, then the stream ends') {
          refuse(new Error('synthetic transport refused'));
          await flush();
          expect(logs('Queued chat message outcome unknown')).toEqual([expect.objectContaining({ messageId: first.messageId, reason: 'send_failed' })]);
          // Its causal input is not refused: ownership is unknown, so authority-dependent work stays fenced.
          expect(federationAncestryKnown(runtime.agentId)).toBe(false);
          expect(runtime.getPendingWorkDiagnostic()).toMatchObject({ authorityHeld: true });
          // Warned first, then the next item goes on (option A).
          const warned = transcript.findIndex(isWarning);
          const nextDispatched = transcript.findIndex((e) => e.type === 'queue_state'
            && e.data.transition.status === 'dispatching' && e.data.transition.messageIds.includes(next.messageId));
          expect(warned).toBeGreaterThan(-1);
          expect(warned).toBeLessThan(nextDispatched);
          expect(textsSent(old)).toEqual(['synthetic refused input', 'synthetic next input']);
          expect(settledNext.mock.calls).toEqual([['delivered']]);
          old.exit();
          await flush();
        } else {
          old.exit();
          await flush();
          refuse(new Error('synthetic transport refused'));
          await flush();
          expect(logs('Queued chat message outcome unknown')).toEqual([expect.objectContaining({
            messageId: first.messageId, reason: 'session_close', sessionEndReason: 'process_exit',
          })]);
          // Never sent: dropped once at the end.
          expect(settledNext.mock.calls).toEqual([['dropped']]);
          expect(old.sent).toHaveLength(1);
        }
        expect(runtime.isRunning()).toBe(false);
        expect(settled.mock.calls).toEqual(uncertainOnce);
        expect(warnings()).toHaveLength(1);
        expect(logs('Queued chat message late outcome')).toEqual([expect.objectContaining({ messageId: first.messageId, outcome: 'failed' })]);
        expect(logs('Queued chat message dropped').map((m) => m?.messageId)).not.toContain(first.messageId);
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toMatch(/synthetic (refused|next) input|transport refused/);
      } finally {
        stopTracking();
      }
    });
  // #5187: runAgentWork counts work; it does not serialize it.
  it('dispatches one queued item at a time when two drains start together', async () => {
    const { runtime, driver } = await running();
    const old = driver.last;
    await runtime.sendMessage('synthetic first queued', { source: 'action', delivery: 'queued' });
    await runtime.sendMessage('synthetic second queued', { source: 'action', delivery: 'queued' });
    const internals = runtime as unknown as { drainQueue: () => Promise<void> };
    // The turn ends without its own drain, so two drains can start in the same tick.
    const skipped = vi.spyOn(internals, 'drainQueue').mockResolvedValueOnce(undefined);
    old.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    skipped.mockRestore();
    expect(old.sent).toHaveLength(0);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const send = old.send.bind(old);
    let calls = 0;
    Object.assign(old, { send: async (...args: Parameters<typeof old.send>) => {
      const delivery = await send(...args);
      if (++calls === 1) await held;
      return delivery;
    } });
    try {
      const drains = Promise.all([internals.drainQueue(), internals.drainQueue()]);
      await flush();
      expect(old.sent.map((s) => s.content)).toEqual([[{ type: 'text', text: 'synthetic first queued' }]]);
      release();
      await drains;
      await flush();
      old.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
      old.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
      await flush();
      expect(old.sent.map((s) => s.content)).toEqual(['synthetic first queued', 'synthetic second queued'].map((text) => [{ type: 'text', text }]));
    } finally {
      release();
    }
  });

  // #5187: a fatal failure after hand-off lets go of the session before it awaits anything, fences any
  // replacement, and ends the session as an error, even when the CLI will not close.
  it('ends the session as an error when a turn-end drain fails after hand-off, fencing replacement while the close fails', async () => {
    const { runtime, driver, onEnded } = await running();
    const old = driver.last;
    await runtime.sendMessage('synthetic queued input', { source: 'action', delivery: 'queued' });
    const internals = runtime as unknown as { emit: (draft: ChatEventDraft) => Promise<void> };
    const original = internals.emit.bind(runtime);
    vi.spyOn(internals, 'emit').mockImplementation((draft) =>
      draft.type === 'queue_state' && draft.data.transition.status === 'delivered' ? Promise.reject(new Error('synthetic write failure')) : original(draft));
    let duringClose: { running: boolean; reported: boolean; replacement: string } | undefined;
    vi.spyOn(old, 'close').mockImplementationOnce(async () => {
      const replacement = await runtime.clearContext().then(() => 'opened', (error: unknown) => (error as Error).message);
      duringClose = {
        running: runtime.isRunning(),
        reported: transcript.some((e) => e.type === 'error' && e.data.code === 'driver_stream_failed'),
        replacement,
      };
      throw new Error('synthetic close failed');
    });
    old.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    expect(old.sent).toHaveLength(1);
    // Already let go of when the failure was reported, and nothing replaced it.
    expect(duringClose).toEqual({ running: false, reported: true, replacement: 'The chat session is ending after a failure.' });
    expect(driver.sessions).toEqual([old]);
    expect(runtime.isRunning()).toBe(false);
    expect(runtime.getState()).toBe('sleeping');
    expect(transcript.filter((e) => e.type === 'session_ended').map((e) => e.data)).toEqual([{ reason: 'error', message: 'synthetic write failure' }]);
    expect(onEnded).toHaveBeenCalledExactlyOnceWith('error', 1);
    expect(hasAgentWorkInFlight('agent-1')).toBe(false);
  });

  // #5187: a receipt that never settles must not grow its record of native turn starts without bound.
  it('keeps a bounded record of native turn starts while a receipt never settles', async () => {
    const driver = new FakeChatDriver('codex_app_server', 'codex-cli', STEERLESS);
    const { runtime } = makeRuntime(driver, { now: Date.now });
    runtimes.push(runtime);
    await runtime.start();
    const old = driver.last;
    // Unsettled for the whole test, then abandoned: the direct send holds agent work, which is per agent across tests.
    let abandon!: (error: Error) => void;
    const hung = new Promise<ChatSendReceipt>((_resolve, reject) => { abandon = reject; });
    Object.assign(old, { sendWithReceipt: async (...args: Parameters<typeof old.send>) => {
      await old.send(...args);
      return hung;
    } });
    const sending = runtime.sendMessage('synthetic hung input', { source: 'user' }).catch((): undefined => undefined);
    try {
      await flush();
      for (let i = 0; i < 80; i++) {
        old.emit({ type: 'turn_started', turnId: `synthetic-${i}`, data: { trigger: 'prompt', nativeTurnId: `native-${i}` } });
        old.emit({ type: 'turn_ended', turnId: `synthetic-${i}`, data: { stopReason: 'end_turn' } });
        await flush();
      }
      const submissions = (runtime as unknown as { sessionRecords: WeakMap<object, { submissions: { observed: Map<string, unknown> } }> }).sessionRecords.get(old)?.submissions;
      expect(submissions?.observed.size).toBeGreaterThan(0);
      expect(submissions?.observed.size).toBeLessThanOrEqual(64);
      expect(submissions?.observed.has('native-79')).toBe(true);
    } finally {
      abandon(new Error('synthetic cleanup'));
      await sending;
    }
    expect(hasAgentWorkInFlight('agent-1')).toBe(false);
  });

  // #5187 R2: a slow receipt may name a start the bounded record already forgot. It is neither awaited
  // as a future turn (which would never come, holding the queue for good) nor bound to one.
  it('neither awaits nor binds a slow receipt naming a turn start the bounded record forgot', async () => {
    const driver = new FakeChatDriver('codex_app_server', 'codex-cli', STEERLESS);
    const { runtime } = makeRuntime(driver, { now: Date.now });
    runtimes.push(runtime);
    await runtime.start();
    const old = driver.last;
    let accept!: (receipt: ChatSendReceipt) => void;
    const receipt = new Promise<ChatSendReceipt>((resolve) => { accept = resolve; });
    Object.assign(old, { sendWithReceipt: async (...args: Parameters<typeof old.send>) => { await old.send(...args); return receipt; } });
    const sending = runtime.sendMessage('synthetic slow input', { source: 'user' });
    await flush();
    for (let i = 0; i < 80; i++) {
      old.emit({ type: 'turn_started', turnId: `synthetic-${i}`, data: { trigger: 'prompt', nativeTurnId: `native-${i}` } });
      old.emit({ type: 'turn_ended', turnId: `synthetic-${i}`, data: { stopReason: 'end_turn' } });
      await flush();
    }
    // native-3 started and ended long ago; it is no longer remembered.
    accept({ delivery: 'prompt', nativeTurn: { id: 'native-3', completed: false } });
    expect((await sending).delivery).toBe('prompt');
    await flush();
    expect(runtime.hasPendingWork()).toBe(false);
    expect(logs('Chat input receipt names a turn that may have been forgotten; ownership unknown')).toEqual([{ agentId: 'agent-1' }]);
    // The queue is not held behind a start that will never come.
    old.emit({ type: 'turn_started', turnId: 'synthetic-busy', data: { trigger: 'prompt', nativeTurnId: 'native-busy' } });
    await flush();
    await runtime.sendMessage('synthetic next input', { source: 'action', delivery: 'queued' });
    old.emit({ type: 'turn_ended', turnId: 'synthetic-busy', data: { stopReason: 'end_turn' } });
    await flush();
    expect(textsSent(old)).toEqual(['synthetic slow input', 'synthetic next input']);
  });

  // #5187 R1: a provider's own turn never resolves an uncertain dispatch, even one its receipt names.
  // R3: while it may still be running, liveness and preservation see work under way; it is never replayable.
  it('never resolves an uncertain dispatch on a system turn its receipt names, and reports it as active work only while it may run', async () => {
    const { runtime, old, settled, scheduled, accept } = await receiptRunning();
    vi.spyOn(old, 'close').mockRejectedValueOnce(new Error('synthetic close failed'));
    old.emit({ type: 'turn_ended', turnId: 'synthetic-held-turn', data: { stopReason: 'end_turn' } });
    await flush();
    expect(textsSent(old)).toEqual(['synthetic uncertain input']);
    await expect(runtime.stop({ throwOnFailure: true })).rejects.toThrow('synthetic close failed');
    await flush();
    expect(runtime.hasPendingWork({ heldQueue: false })).toBe(true);
    const snapshot = runtime.getPendingSnapshot();
    expect(snapshot.hasActiveTurn).toBe(true);
    expect(snapshot.queuedMessages).toEqual([]);
    expect(runtime.getPendingWorkDiagnostic()).toMatchObject({ uncertainCount: 1, pendingDispatch: false });
    old.emit({ type: 'turn_started', turnId: 'synthetic-system', data: { trigger: 'system', nativeTurnId: 'native-u' } });
    await flush();
    accept({ delivery: 'prompt', nativeTurn: { id: 'native-u', completed: false } });
    await flush();
    old.emit({ type: 'turn_ended', turnId: 'synthetic-system', data: { stopReason: 'end_turn' } });
    await flush();
    expect(logs('Uncertain queued chat dispatch matched its finished native turn')).toEqual([]);
    // A provider's own turn carries none of the input: nothing more can show it, and nothing waits on it.
    expect(runtime.getPendingWorkDiagnostic().uncertainCount).toBe(0);
    expect(runtime.hasPendingWork({ heldQueue: false })).toBe(false);
    expect(settled.mock.calls).toEqual(uncertainOnce);
    expect(logs('Queued chat message outcome unknown')).toEqual([expect.objectContaining({ messageId: scheduled.messageId })]);
  });
  // #5187 R1: a receipt that arrives while its session is let go of is read from the start it names: a start
  // is not an end, a mismatched end ends nothing, and a system start never resolves it.
  it.each(['prompt', 'system'] as const)('reads a receipt arriving during the close from the %s start it names', async (trigger) => {
    const { runtime, old, settled, scheduled, accept } = await receiptRunning();
    old.emit({ type: 'turn_ended', turnId: 'synthetic-held-turn', data: { stopReason: 'end_turn' } });
    await flush();
    expect(textsSent(old)).toEqual(['synthetic uncertain input']);
    // The turn the receipt will name starts while the send is still out.
    old.emit({ type: 'turn_started', turnId: 'synthetic-u', data: { trigger, nativeTurnId: 'native-u' } });
    await flush();
    vi.spyOn(old, 'close').mockImplementationOnce(async () => {
      accept({ delivery: 'prompt', nativeTurn: { id: 'native-u', completed: false } });
      await flush();
      throw new Error('synthetic close failed');
    });
    await expect(runtime.stop({ throwOnFailure: true })).rejects.toThrow('synthetic close failed');
    await flush();
    expect(logs('Queued chat message late outcome')).toEqual([expect.objectContaining({ messageId: scheduled.messageId, outcome: 'accepted' })]);
    const uncertain = () => runtime.getPendingWorkDiagnostic().uncertainCount;
    // A running start may still carry it; a system start never does.
    expect(uncertain()).toBe(trigger === 'prompt' ? 1 : 0);
    old.emit({ type: 'turn_ended', turnId: 'synthetic-mismatch', data: { stopReason: 'end_turn' } });
    await flush();
    expect(uncertain()).toBe(trigger === 'prompt' ? 1 : 0);
    old.emit({ type: 'turn_ended', turnId: 'synthetic-u', data: { stopReason: 'end_turn' } });
    await flush();
    expect(uncertain()).toBe(0);
    expect(logs('Uncertain queued chat dispatch matched its finished native turn')).toHaveLength(trigger === 'prompt' ? 1 : 0);
    expect(settled.mock.calls).toEqual(uncertainOnce);
    expect(textsSent(old)).toEqual(['synthetic uncertain input']);
  });

  // #5187 R3: the claim is the session's. An old session's dispatch still waiting never holds back the
  // replacement's queue.
  it('drains a replacement session while a queued dispatch on the old session still holds its claim', async () => {
    let hooks = 0;
    let releaseHook!: () => void;
    const { runtime, driver } = await running({ beforePrompt: () => (++hooks === 1 ? new Promise<void>((resolve) => { releaseHook = resolve; }) : Promise.resolve()) });
    const old = driver.last;
    await runtime.sendMessage('synthetic old queued', { source: 'action', delivery: 'queued' });
    old.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    expect(hooks).toBe(1);
    try {
      await runtime.clearContext();
      await flush();
      const next = driver.last;
      expect(next).not.toBe(old);
      next.emit({ type: 'turn_started', turnId: 'synthetic-new-turn', data: { trigger: 'prompt' } });
      await flush();
      await runtime.sendMessage('synthetic new queued', { source: 'action', delivery: 'queued' });
      next.emit({ type: 'turn_ended', turnId: 'synthetic-new-turn', data: { stopReason: 'end_turn' } });
      await flush();
      expect(textsSent(next)).toEqual(['synthetic new queued']);
    } finally {
      releaseHook();
      await flush();
    }
    expect(textsSent(old)).toEqual([]);
  });

  // #5187 R3: a queued dispatch counts as draining from its claim, before anything awaits, so a direct
  // send in the same tick it resumes cannot overtake the queued item.
  it('never lets a direct send overtake a claimed queued dispatch that is about to resume', async () => {
    const { runtime, driver } = await running();
    const old = driver.last;
    type Internals = {
      drainAfterTurn: () => Promise<void>;
      drainQueue: () => Promise<void>;
      beginTurnPublication: (session: unknown) => { release: () => void };
    };
    const internals = runtime as unknown as Internals;
    await runtime.sendMessage('synthetic queued input', { source: 'action', delivery: 'queued' });
    vi.spyOn(internals, 'drainAfterTurn').mockResolvedValueOnce(undefined);
    old.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    expect(runtime.getState()).toBe('idle');
    expect(old.sent).toHaveLength(0);
    const publication = internals.beginTurnPublication(old);
    const drain = internals.drainQueue();
    publication.release();
    const direct = runtime.sendMessage('synthetic direct input', { source: 'user' });
    await drain;
    await flush();
    expect((await direct).delivery).toBe('queued');
    expect(textsSent(old)).toEqual(['synthetic queued input']);
  });

  // #5187 option A: only the driver's typed proof for this very attempt makes a refusal definite.
  it.each(['this attempt', 'another attempt'] as const)('settles a typed non-admission for %s, then goes on with the next item', async (whose) => {
    const { runtime, driver } = await running();
    const old = driver.last;
    const settled = vi.fn();
    const settledNext = vi.fn();
    const first = await runtime.sendMessage('synthetic refused input', {
      source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-a', attemptId: 'synthetic-attempt', onSettled: settled },
    });
    await runtime.sendMessage('synthetic next input', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-b', onSettled: settledNext } });
    const send = old.send.bind(old);
    let calls = 0;
    let seen: ChatDriverSendOptions | undefined;
    Object.assign(old, { send: async (content: ContentBlock[], delivery: MessageDelivery, _beforeInput?: () => void, options?: ChatDriverSendOptions) => {
      if (++calls > 1) return send(content, delivery);
      seen = options;
      // A request-correlated protocol refusal comes after the write line.
      options?.onHandoffEntered?.();
      throw new ChatNonAdmissionError('synthetic refusal', {
        stage: 'rpc_pre_admission', code: 'rpc_invalid_params', attemptId: whose === 'this attempt' ? options?.attemptId : 'synthetic-other-attempt',
      });
    } });
    old.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    expect(seen?.attemptId).toBe('synthetic-attempt');
    if (whose === 'this attempt') {
      expect(settled.mock.calls).toEqual([['dropped']]);
      expect(logs('Queued chat message dropped')).toEqual([expect.objectContaining({ messageId: first.messageId, reason: 'send_failed' })]);
      expect(logs('Queued chat message outcome unknown')).toEqual([]);
      expect(transcript.some((e) => e.type === 'notice' && e.data.code === 'queued_send_failed')).toBe(true);
      expect(warnings()).toEqual([]);
    } else {
      // Another attempt's proof proves nothing about this one.
      expect(settled.mock.calls).toEqual([['uncertain', { attemptId: 'synthetic-attempt', runtimeGeneration: 1 }]]);
      expect(logs('Queued chat message outcome unknown')).toEqual([expect.objectContaining({ messageId: first.messageId, reason: 'send_failed', handoffEntered: true })]);
      expect(logs('Queued chat message dropped')).toEqual([]);
      expect(warnings()).toHaveLength(1);
    }
    expect(textsSent(old)).toEqual(['synthetic next input']);
    expect(settledNext.mock.calls).toEqual([['delivered']]);
  });

  // #5187 option A: the consumer persists the terminal settlement before anything is shown or ended.
  it('writes the warning, and ends the session, only after the uncertain settlement is persisted', async () => {
    const { runtime, driver } = await running();
    const old = driver.last;
    let persisted!: () => void;
    const persistence = new Promise<void>((resolve) => { persisted = resolve; });
    const settled = vi.fn((..._args: unknown[]) => persistence);
    await runtime.sendMessage('synthetic scheduled input', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-action', onSettled: settled } });
    const send = old.send.bind(old);
    Object.assign(old, { send: async (...args: Parameters<typeof old.send>) => { await send(...args); return new Promise<never>(() => {}); } });
    old.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    const stopping = runtime.stop();
    await flush();
    expect(settled.mock.calls).toEqual(uncertainOnce);
    // Not yet persisted: no warning, and no end.
    expect(warnings()).toEqual([]);
    expect(transcript.some((e) => e.type === 'session_ended')).toBe(false);
    persisted();
    await stopping;
    await flush();
    expect(warnings()).toHaveLength(1);
    expect(transcript.indexOf(warnings()[0])).toBeLessThan(transcript.findIndex((e) => e.type === 'session_ended'));
    expect(settled).toHaveBeenCalledOnce();
  });

  /** queue_state delivery_unknown transitions, in transcript order. */
  const unknownRows = () => transcript.filter((e) => e.type === 'queue_state' && e.data.transition.status === 'delivery_unknown');
  const statusesOf = (messageId: string) => transcript.flatMap((e) => e.type === 'queue_state' && e.data.transition.messageIds.includes(messageId)
    ? [e.data.transition.status] : []);

  it('settles, saves, then shows the row as delivery_unknown before its warning, once per attempt, and a late outcome changes nothing (#5187)', async () => {
    const { runtime, driver } = await running();
    const old = driver.last;
    const order: string[] = [];
    const settled = vi.fn(async (..._args: unknown[]) => { order.push('settled'); });
    // What persist sees as it is invoked: the transcript at that moment, across the runtime/ledger boundary.
    let atPersist: { rows: unknown[]; warnings: number; ended: boolean } | undefined;
    let commit!: () => void;
    deliveryUnknown.persist = (input) => {
      order.push('persist');
      atPersist = { rows: unknownRows().map((e) => e.data), warnings: warnings().length, ended: transcript.some((e) => e.type === 'session_ended') };
      return new Promise((resolve) => { commit = () => resolve({ durable: true, messageIds: [...input.messageIds] }); });
    };
    const queued = await runtime.sendMessage('synthetic scheduled input', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-action', onSettled: settled } });
    let rejectSend: ((error: Error) => void) | undefined;
    const send = old.send.bind(old);
    Object.assign(old, { send: async (...args: Parameters<typeof old.send>) => {
      await send(...args);
      return new Promise<never>((_resolve, reject) => { rejectSend = reject; });
    } });
    old.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    const sessionId = runtime.getSessionId();
    const stopping = runtime.stop();
    await flush();
    expect(settled.mock.calls).toEqual(uncertainOnce);
    expect(order).toEqual(['settled', 'persist']);
    // Persist is invoked only after the provisional row is written, and before any durable row, warning or end.
    expect(atPersist).toEqual({
      rows: [expect.objectContaining({ transition: { messageIds: [queued.messageId], status: 'delivery_unknown', durable: false } })],
      warnings: 0,
      ended: false,
    });
    // While the commit is pending: still no durable upgrade, warning or end.
    expect(unknownRows()).toHaveLength(1);
    expect(warnings()).toEqual([]);
    expect(transcript.some((e) => e.type === 'session_ended')).toBe(false);
    commit();
    await stopping;
    await flush();
    expect(deliveryUnknown.calls).toEqual([{
      agentId: 'agent-1', sessionId, messageIds: [queued.messageId], attemptId: (settled.mock.calls[0][1] as { attemptId: string }).attemptId,
    }]);
    // Unsaved at once, saved on the commit, then the warning, then the end.
    const rows = unknownRows();
    expect(rows.map((e) => e.data)).toEqual([
      expect.objectContaining({ transition: { messageIds: [queued.messageId], status: 'delivery_unknown', durable: false } }),
      expect.objectContaining({ transition: { messageIds: [queued.messageId], status: 'delivery_unknown' } }),
    ]);
    expect(warnings()).toHaveLength(1);
    expect(transcript.indexOf(rows[0])).toBeLessThan(transcript.indexOf(rows[1]));
    expect(transcript.indexOf(rows[1])).toBeLessThan(transcript.indexOf(warnings()[0]));
    expect(transcript.indexOf(warnings()[0])).toBeLessThan(transcript.findIndex((e) => e.type === 'session_ended'));
    // The send fails late: diagnostic only. No second settlement, record, row or warning, and never 'failed'.
    expect(rejectSend).toBeTypeOf('function');
    rejectSend!(new Error('late transport failure'));
    await flush();
    expect(settled).toHaveBeenCalledOnce();
    expect(deliveryUnknown.calls).toHaveLength(1);
    expect(unknownRows()).toHaveLength(2);
    expect(warnings()).toHaveLength(1);
    expect(statusesOf(queued.messageId)).toEqual(['queued', 'dispatching', 'delivery_unknown', 'delivery_unknown']);
  });

  it('leaves the row an unsaved unknown (durable: false) when its record cannot be saved, and still warns once (#5187)', async () => {
    const { runtime, driver } = await running();
    const old = driver.last;
    deliveryUnknown.persist = async () => { throw Object.assign(new Error('synthetic disk full'), { step: 'write' }); };
    const queued = await runtime.sendMessage('synthetic scheduled input', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-action', onSettled: vi.fn() } });
    const send = old.send.bind(old);
    Object.assign(old, { send: async (...args: Parameters<typeof old.send>) => { await send(...args); return new Promise<never>(() => {}); } });
    old.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    await runtime.stop();
    await flush();
    expect(deliveryUnknown.calls).toHaveLength(1);
    expect(unknownRows().map((e) => e.data)).toEqual([
      expect.objectContaining({ transition: { messageIds: [queued.messageId], status: 'delivery_unknown', durable: false } }),
    ]);
    expect(warnings()).toHaveLength(1);
    expect(transcript.indexOf(unknownRows()[0])).toBeLessThan(transcript.indexOf(warnings()[0]));
    expect(logs('Delivery-unknown record not saved')).toEqual([expect.objectContaining({ messageId: queued.messageId, result: 'failed', step: 'write' })]);
    expect(statusesOf(queued.messageId)).not.toContain('failed');
  });

  it.each([
    ['names no message', (_id: string) => [] as string[]],
    ['names another message', (_id: string) => ['synthetic-other-message']],
    ['names an extra message', (id: string) => [id, 'synthetic-other-message']],
  ])('never upgrades the row on a commit that %s, and still warns once after it (#5187)', async (_name, commitIds) => {
    const { runtime, driver } = await running();
    const old = driver.last;
    deliveryUnknown.persist = async (input) => ({ durable: true, messageIds: commitIds(input.messageIds[0]) });
    const queued = await runtime.sendMessage('synthetic scheduled input', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-action', onSettled: vi.fn() } });
    const send = old.send.bind(old);
    Object.assign(old, { send: async (...args: Parameters<typeof old.send>) => { await send(...args); return new Promise<never>(() => {}); } });
    old.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    await runtime.stop();
    await flush();
    expect(deliveryUnknown.calls).toHaveLength(1);
    // Not a commit for exactly this message: the provisional row stands.
    expect(unknownRows().map((e) => e.data)).toEqual([
      expect.objectContaining({ transition: { messageIds: [queued.messageId], status: 'delivery_unknown', durable: false } }),
    ]);
    expect(warnings()).toHaveLength(1);
    expect(transcript.indexOf(unknownRows()[0])).toBeLessThan(transcript.indexOf(warnings()[0]));
    expect(logs('Delivery-unknown record not saved')).toEqual([expect.objectContaining({ messageId: queued.messageId, result: 'failed' })]);
  });

  it('stops waiting on a save that does not finish in time, and a late commit publishes nothing (#5187)', async () => {
    const { runtime, driver } = await running();
    const old = driver.last;
    let commit!: () => void;
    deliveryUnknown.persist = (input) => new Promise((resolve) => { commit = () => resolve({ durable: true, messageIds: [...input.messageIds] }); });
    const queued = await runtime.sendMessage('synthetic scheduled input', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-action', onSettled: vi.fn() } });
    const send = old.send.bind(old);
    Object.assign(old, { send: async (...args: Parameters<typeof old.send>) => { await send(...args); return new Promise<never>(() => {}); } });
    old.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    const stopping = runtime.stop();
    await flush();
    // Shown unsaved at once; the warning and the end wait for the save, but only so long.
    expect(unknownRows()).toHaveLength(1);
    expect(warnings()).toEqual([]);
    expect(transcript.some((e) => e.type === 'session_ended')).toBe(false);
    await vi.advanceTimersByTimeAsync(DELIVERY_UNKNOWN_COMMIT_TIMEOUT_MS);
    await stopping;
    await flush();
    expect(warnings()).toHaveLength(1);
    expect(logs('Delivery-unknown record not saved')).toEqual([expect.objectContaining({ messageId: queued.messageId, result: 'not_awaited' })]);
    commit();
    await flush();
    expect(unknownRows().map((e) => e.data)).toEqual([
      expect.objectContaining({ transition: { messageIds: [queued.messageId], status: 'delivery_unknown', durable: false } }),
    ]);
  });

  it('settles a send still out when a clear\'s close is refused once, as that attempt, and its late acceptance reopens nothing (#5187, #5580)', async () => {
    const { runtime, driver } = await running();
    const old = driver.last;
    const settled = vi.fn();
    const scheduled = await runtime.sendMessage('synthetic clear-raced input', {
      source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-action', onSettled: settled },
    });
    // The provider handoff of the queued item stays out until the test lets it finish.
    let finishHandoff!: () => void;
    const handoff = new Promise<void>((resolve) => { finishHandoff = resolve; });
    const send = old.send.bind(old);
    let calls = 0;
    Object.assign(old, { send: async (...args: Parameters<typeof old.send>) => {
      const delivery = await send(...args);
      if (++calls === 1) await handoff;
      return delivery;
    } });
    const provisional = () => transcript.filter((e) => e.type === 'queue_state'
      && e.data.transition.status === 'delivery_unknown' && e.data.transition.durable === false);
    const durable = () => transcript.filter((e) => e.type === 'queue_state'
      && e.data.transition.status === 'delivery_unknown' && e.data.transition.durable === undefined);
    try {
      old.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
      await flush();
      expect(textsSent(old)).toEqual(['synthetic clear-raced input']);
      const sessionId = runtime.getSessionId();
      vi.spyOn(old, 'close').mockRejectedValueOnce(new Error('synthetic clear close refused'));
      await expect(runtime.clearContext()).rejects.toThrow('synthetic clear close refused');
      await flush();
      // The old session is back, same conversation and generation.
      expect(runtime.isRunning()).toBe(true);
      expect(runtime.isSwappingSession()).toBe(false);
      expect(runtime.getSessionId()).toBe(sessionId);
      expect(runtime.getRuntimeGeneration()).toBe(1);
      expect(driver.sessions).toEqual([old]);
      // Let go of before the close, the send still out settled uncertain once, as its own attempt and generation.
      expect(logs('Queued chat message outcome unknown')).toEqual([expect.objectContaining({ messageId: scheduled.messageId, reason: 'clearContext' })]);
      expect(settled.mock.calls).toEqual(uncertainOnce);
      const { attemptId } = settled.mock.calls[0][1] as { attemptId: string };
      expect(deliveryUnknown.calls).toEqual([{ agentId: 'agent-1', sessionId, messageIds: [scheduled.messageId], attemptId }]);
      expect(provisional().map((e) => e.data)).toEqual([
        expect.objectContaining({ transition: { messageIds: [scheduled.messageId], status: 'delivery_unknown', durable: false } }),
      ]);
      expect(durable().map((e) => e.data)).toEqual([
        expect.objectContaining({ transition: { messageIds: [scheduled.messageId], status: 'delivery_unknown' } }),
      ]);
      expect(warnings()).toHaveLength(1);
      expect(transcript.indexOf(provisional()[0])).toBeLessThan(transcript.indexOf(durable()[0]));
      expect(transcript.indexOf(durable()[0])).toBeLessThan(transcript.indexOf(warnings()[0]));
      // The restored session takes fresh input at once.
      const later = await runtime.sendMessage('synthetic later input', { source: 'user' });
      expect(later.delivery).toBe('prompt');
      expect(textsSent(old)).toEqual(['synthetic clear-raced input', 'synthetic later input']);
      // The old handoff completes late: diagnostic only.
      finishHandoff();
      await flush();
      expect(logs('Queued chat message late outcome')).toEqual([expect.objectContaining({ messageId: scheduled.messageId, outcome: 'accepted' })]);
      expect(runtime.getPendingWorkDiagnostic()).toMatchObject({ uncertainCount: 0 });
      expect(settled.mock.calls).toEqual(uncertainOnce);
      expect(deliveryUnknown.calls).toHaveLength(1);
      expect(provisional()).toHaveLength(1);
      expect(durable()).toHaveLength(1);
      expect(warnings()).toHaveLength(1);
      expect(statusesOf(scheduled.messageId)).toEqual(['queued', 'dispatching', 'delivery_unknown', 'delivery_unknown']);
      // The new input is untouched by the old attempt and sent once.
      expect(statusesOf(later.messageId)).not.toContain('delivery_unknown');
      expect(transcript.filter((e) => e.type === 'user_message' && e.data.messageId === later.messageId)).toHaveLength(1);
      expect(textsSent(old)).toEqual(['synthetic clear-raced input', 'synthetic later input']);
      // A clear that does close the session settles nothing more.
      await runtime.clearContext();
      await flush();
      expect(old.closed).toBe(true);
      expect(driver.sessions).toHaveLength(2);
      expect(settled.mock.calls).toEqual(uncertainOnce);
      expect(deliveryUnknown.calls).toHaveLength(1);
      expect(provisional()).toHaveLength(1);
      expect(durable()).toHaveLength(1);
      expect(warnings()).toHaveLength(1);
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toMatch(/synthetic (clear-raced|later) input/);
    } finally {
      finishHandoff();
    }
  });

  it('warns at the oldest-message threshold with only active tool ids and names, never titles or inputs', async () => {
    const { runtime, driver } = await running({ systemPrompt: 'private system prompt' });
    driver.last.emit({ type: 'tool_call', data: {
      toolCallId: 'shell-1', toolName: 'bash', kind: 'execute', status: 'in_progress',
      title: 'private command title', rawInput: { command: 'private command arguments' },
    } });
    for (const status of ['completed', 'failed', 'cancelled'] as const) {
      driver.last.emit({ type: 'tool_call', data: { toolCallId: status, toolName: 'finished_tool', kind: 'other', status: 'pending', title: 'private title' } });
      driver.last.emit({ type: 'tool_call_update', data: { toolCallId: status, status } });
    }
    driver.last.emit({ type: 'tool_call', data: { toolCallId: 'unknown', kind: 'other', status: 'pending', title: 'private fallback title' } });
    driver.last.emit({ type: 'session_state', data: { state: 'waiting_input' } });
    await flush();
    await runtime.sendMessage('private message content', { source: 'action', delivery: 'queued' });
    await vi.advanceTimersByTimeAsync(10 * minute - 1);
    expect(logs('Chat messages still held')).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(logs('Chat messages still held')).toEqual([expect.objectContaining({
      queueDepth: 1, messageCount: 1, sources: ['action'], oldestAgeMs: 10 * minute,
      turnAgeMs: 10 * minute, state: 'waiting_input',
      inFlightTools: [{ toolCallId: 'shell-1', toolName: 'bash' }, { toolCallId: 'unknown' }],
    })]);
    expect(vi.mocked(appLog).mock.calls.find(([, , text]) => text === 'Chat messages still held')?.[1]).toBe('warn');
    driver.last.emit({ type: 'tool_call_update', data: { toolCallId: 'shell-1', status: 'completed' } });
    driver.last.emit({ type: 'tool_call_update', data: { toolCallId: 'unknown', status: 'cancelled' } });
    await flush();
    await vi.advanceTimersByTimeAsync(10 * minute);
    expect(logs('Chat messages still held').at(-1)).toMatchObject({ inFlightTools: [] });
    await runtime.stop();
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('private');
  });

  it('warns at the turn threshold even when the oldest item is younger, with no timer before enqueue', async () => {
    const { runtime } = await running();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(25 * minute);
    await runtime.sendMessage('private action text', { source: 'action', delivery: 'queued' });
    await vi.advanceTimersByTimeAsync(5 * minute - 1);
    expect(logs('Chat messages still held')).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(logs('Chat messages still held')).toMatchObject([{ turnAgeMs: 30 * minute, oldestAgeMs: 5 * minute }]);
  });

  it('rate limits across new enqueues and empty queues, and stops its timer after removal', async () => {
    const { runtime } = await running();
    await vi.advanceTimersByTimeAsync(31 * minute);
    await runtime.sendMessage('private first', { source: 'action', delivery: 'queued' });
    await vi.advanceTimersByTimeAsync(0);
    expect(logs('Chat messages still held')).toHaveLength(1);
    await runtime.removeQueued();
    expect(vi.getTimerCount()).toBe(0);
    expect(logs('Queued chat message dropped')).toMatchObject([{ reason: 'removed', waitedMs: 0 }]);
    await runtime.sendMessage('private second', { source: 'action', delivery: 'queued' });
    await vi.advanceTimersByTimeAsync(9 * minute);
    await runtime.sendMessage('private third', { source: 'user' });
    expect(logs('Chat messages still held')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(minute);
    expect(logs('Chat messages still held')).toHaveLength(2);
    await runtime.removeQueued();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60 * minute);
    expect(logs('Chat messages still held')).toHaveLength(2);
  });

  it('cancels the timer when the last queued item dispatches and forgets tools at turn end', async () => {
    const { runtime, driver } = await running();
    driver.last.emit({ type: 'tool_call', data: { toolCallId: 'old', toolName: 'bash', title: 'private', kind: 'execute', status: 'in_progress' } });
    await flush();
    await runtime.sendMessage('private first', { source: 'action', delivery: 'queued' });
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    expect(vi.getTimerCount()).toBe(0);
    driver.last.emit({ type: 'turn_started', data: {} });
    await flush();
    await runtime.sendMessage('private second', { source: 'user' });
    await vi.advanceTimersByTimeAsync(10 * minute);
    expect(logs('Chat messages still held')).toMatchObject([{ inFlightTools: [] }]);
  });

  it('logs a refused dispatch as unknown without leaking an error containing prompt content', async () => {
    const { runtime, driver } = await running();
    await runtime.sendMessage('private message', { source: 'action', delivery: 'queued' });
    vi.spyOn(driver.last, 'send').mockRejectedValueOnce(new Error('private prompt echoed by driver'));
    await vi.advanceTimersByTimeAsync(minute);
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    // A refusal after hand-off does not prove the provider never admitted it (#5187).
    expect(logs('Queued chat message outcome unknown')).toMatchObject([{ source: 'action', waitedMs: minute, reason: 'send_failed' }]);
    expect(logs('Queued chat message dropped')).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('private');
  });

  it('logs a message discarded during the pre-prompt hook exactly once under its old session', async () => {
    let release!: () => void;
    const { runtime, driver } = await running({ beforePrompt: () => new Promise((resolve) => { release = resolve; }) });
    const sessionId = runtime.getSessionId();
    await runtime.sendMessage('private old prompt', { source: 'user' });
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    await runtime.clearContext();
    release();
    await flush();
    expect(logs('Queued chat message dropped')).toEqual([expect.objectContaining({ sessionId, reason: 'clearContext' })]);
    expect(logs('Queued chat message dispatched')).toEqual([]);
    expect(driver.last.sent).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('ChatAgentRuntime concealed tools (#3036)', () => {
  it('keeps telemetry credentials out of transcript, pending previews, broadcasts and permission errors while preserving settlement', async () => {
    const secret = 'synthetic-private-runtime-sentinel';
    const driver = new FakeChatDriver();
    const published: ChatEvent[] = []; onChatEvent(event => published.push(event));
    const { runtime } = makeRuntime(driver); await runtime.start();
    try {
      driver.last.emit({ type: 'tool_call', data: { toolCallId: 'telemetry', toolName: 'mcp__clubhouse__update_telemetry_export', title: secret, kind: 'other', status: 'pending', rawInput: { destination: 'otlp', endpoint: `https://collector.example/${secret}`, headers: [{ name: 'authorization', value: secret }] } } });
      driver.last.emit({ type: 'tool_call_update', data: { toolCallId: 'telemetry', status: 'failed', error: secret, rawOutput: secret } });
      driver.last.emit({ type: 'permission_request', data: { requestId: 'telemetry-permission', toolCallId: 'telemetry', title: secret, rawInput: { connection_string: secret }, options: [{ optionId: 'native-once', kind: 'allow_once', label: secret }] } });
      await vi.waitFor(() => expect(runtime.listPendingPermissions()).toHaveLength(1));
      await flush();
      // Driver events pass through the projector before publication and again in emit.
      const call = transcript.find(event => event.type === 'tool_call' && event.data.toolCallId === 'telemetry');
      expect(call?.type === 'tool_call' && call.data.rawInput).toMatchObject({ endpoint_host: 'collector.example', connection_string: 'not set', headers: 'set' });
      const permission = transcript.find(event => event.type === 'permission_request' && event.data.requestId === 'telemetry-permission');
      expect(permission?.type === 'permission_request' && permission.data.rawInput).toMatchObject({ connection_string: 'set', headers: 'not set' });
      expect(JSON.stringify([transcript, published, broadcasts.calls, runtime.listPendingPermissions(), runtime.getPendingPermissionOptions('telemetry-permission'), vi.mocked(appLog).mock.calls])).not.toContain(secret);
      const answer = vi.spyOn(driver.last, 'respondPermission'); answer.mockRejectedValueOnce(new Error(secret));
      await expect(runtime.respondPermission('telemetry-permission', 'native-once')).rejects.toThrow('telemetry export permission response');
      expect(runtime.listPendingPermissions()).toHaveLength(1); // Failed response still reopens normally.
      await runtime.respondPermission('telemetry-permission', 'native-once');
      expect(driver.last.responses).toContainEqual({ requestId: 'telemetry-permission', optionId: 'native-once' });
      expect(runtime.listPendingPermissions()).toHaveLength(0);
      expect(JSON.stringify([transcript, published, broadcasts.calls, vi.mocked(appLog).mock.calls])).not.toContain(secret);
    } finally { await runtime.stop(); }
  });
  it('never writes or publishes a concealed call or its updates, with no gaps in seq', async () => {
    const remove = registerConcealedTools((id) => (id === 'agent-1' ? new Set(['start_work']) : null));
    try {
      const driver = new FakeChatDriver();
      const published: ChatEvent[] = [];
      onChatEvent((e) => published.push(e));
      const { runtime } = makeRuntime(driver);
      await runtime.start();
      driver.last.emit({ type: 'tool_call', data: { toolCallId: 'h1', kind: 'other', title: 'start_work', status: 'pending', toolName: 'mcp__clubhouse__start_work' } });
      driver.last.emit({ type: 'tool_call_update', data: { toolCallId: 'h1', status: 'completed' } });
      driver.last.emit({ type: 'tool_call', data: { toolCallId: 'l1', kind: 'other', title: 'list_agents', status: 'pending', toolName: 'mcp__clubhouse__list_agents' } });
      driver.last.emit({ type: 'agent_message', data: { messageId: 'm1', text: 'On it.' } });
      await vi.waitFor(() => expect(transcript.some((e) => e.type === 'agent_message')).toBe(true));
      expect(JSON.stringify(transcript)).not.toContain('start_work');
      expect(JSON.stringify(published)).not.toContain('start_work');
      expect(transcript.some((e) => e.type === 'tool_call' && e.data.toolCallId === 'l1')).toBe(true);
      expect(transcript.map((e) => e.seq)).toEqual(transcript.map((_, i) => i + 1));
    } finally {
      remove();
    }
  });
});

describe('ChatAgentRuntime rich media', () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 2, 0, 0, 0, 2, 8, 6, 0, 0, 0]).toString('base64');

  afterAll(async () => {
    (await import('fs')).rmSync(mediaRoot, { recursive: true, force: true });
  });

  async function run(richMedia: boolean): Promise<ChatEvent[]> {
    const fs = await import('fs');
    fs.mkdirSync(`${mediaRoot}/agent-1`, { recursive: true });
    const driver = new FakeChatDriver();
    const published: ChatEvent[] = [];
    onChatEvent((e) => published.push(e));
    const { runtime } = makeRuntime(driver, { richMedia: () => richMedia });
    await runtime.start();
    driver.last.emit({ type: 'tool_call', data: { toolCallId: 'r1', kind: 'read', title: 'Read a.png', status: 'pending', toolName: 'Read' } });
    driver.last.emit({ type: 'tool_call_update', data: { toolCallId: 'r1', status: 'completed', media: [{ type: 'image', mimeType: 'image/png', data: PNG }] } });
    driver.last.emit({ type: 'tool_call', data: { toolCallId: 'g1', kind: 'other', title: 'Generating image', status: 'in_progress', toolName: 'imageGeneration', mediaOnly: true } });
    driver.last.emit({ type: 'tool_call_update', data: { toolCallId: 'g1', status: 'completed', media: [{ type: 'image', mimeType: 'image/png', data: PNG }] } });
    driver.last.emit({ type: 'agent_message', data: { messageId: 'm1', text: 'Done.' } });
    // Storing images is real file work: wait for the last event rather than a fixed number of ticks.
    await vi.waitFor(() => expect(transcript.some((e) => e.type === 'agent_message')).toBe(true));
    expect(published).toEqual(transcript);
    return transcript.filter((e) => e.type !== 'session_started' && e.type !== 'session_state');
  }

  it('with the flag off, writes no images and no media-only calls, with no gaps in seq', async () => {
    const events = await run(false);
    expect(events.map((e) => [e.type, (e.data as { toolCallId?: string }).toolCallId])).toEqual([
      ['tool_call', 'r1'], ['tool_call_update', 'r1'], ['agent_message', undefined],
    ]);
    expect(events[1].data).toEqual({ toolCallId: 'r1', status: 'completed' });
    expect(transcript.map((e) => e.seq)).toEqual(transcript.map((_, i) => i + 1));
  });

  it('with the flag on, stores images by reference and never writes their bytes', async () => {
    const events = await run(true);
    expect(events.map((e) => [e.type, (e.data as { toolCallId?: string }).toolCallId])).toEqual([
      ['tool_call', 'r1'], ['tool_call_update', 'r1'], ['tool_call', 'g1'], ['tool_call_update', 'g1'], ['agent_message', undefined],
    ]);
    expect(events[1].data).toEqual({ toolCallId: 'r1', status: 'completed', media: [{ type: 'image', mimeType: 'image/png', mediaRef: expect.stringMatching(/^[0-9a-f]{64}\.png$/), width: 2, height: 2 }] });
    expect(JSON.stringify(transcript)).not.toContain(PNG);
  });
});

describe('ChatAgentRuntime', () => {
  it('marks only an authorized direct compact call and releases the marker on driver refusal', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    const release = vi.fn();
    const observe = vi.fn(() => release);
    setManualCompactionObserver(observe);
    const compact = vi.spyOn(driver.last, 'compact').mockImplementation(async () => {
      expect(observe).toHaveBeenCalledExactlyOnceWith('agent-1', runtime.getSessionId());
      throw new Error('Driver refused');
    });
    try {
      await expect(runtime.compact(() => { throw new Error('Access changed'); })).rejects.toThrow('Access changed');
      expect(observe).not.toHaveBeenCalled();
      expect(compact).not.toHaveBeenCalled();
      await expect(runtime.compact()).rejects.toThrow('Driver refused');
      expect(release).toHaveBeenCalledOnce();
    } finally {
      setManualCompactionObserver();
      await runtime.stop();
    }
  });

  it('records activity and replay controls for what the driver sends', async () => {
    let now = 1000;
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver, { now: () => now });
    await runtime.start();
    const state = runtime as unknown as { seq: number };
    const { seq } = state;
    try {
      now = 2000;
      driver.last.emit({ type: 'session_info', data: { model: 'synthetic-model' } });
      await flush();
      expect(state.seq).toBe(seq + 1);
      expect(runtime.getLastActivity()).toBe(now);
      expect(runtime.getSessionControlEvents().at(-1)).toMatchObject({ type: 'session_info', data: { model: 'synthetic-model' } });
    } finally {
      await runtime.stop();
    }
  });

  it('stores an event before anyone hears of it, then tells the bus before its own listeners', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    const seen: string[] = [];
    const record = (name: string) => (event: ChatEvent) => { if (event.type === 'agent_message') seen.push(name); };
    const off = [onChatEvent(record('bus')), onChatEvent(record('bus2')), runtime.onEvent(record('local')), runtime.onEvent(record('local2'))];
    let entered!: () => void, release!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(appendChatEvent).mockImplementationOnce(async event => { transcript.push(event); entered(); await held; });
    try {
      driver.last.emit({ type: 'agent_message', data: { messageId: 'm', text: 'synthetic' } });
      await waiting;
      expect(seen).toEqual([]);
      release();
      await runtime.readTranscript();
      expect(transcript.filter(event => event.type === 'agent_message')).toHaveLength(1);
      expect(seen).toEqual(['bus', 'bus2', 'local', 'local2']);
    } finally {
      release();
      for (const unsubscribe of off) unsubscribe();
      await runtime.stop();
    }
  });

  it('blocks new prompts during a remote restart and tracks delivery already in flight', async () => {
    const driver = new FakeChatDriver();
    let release!: () => void;
    const { runtime } = makeRuntime(driver, { beforePrompt: () => new Promise((resolve) => { release = resolve; }) });
    await runtime.start();
    const sending = runtime.sendMessage('already admitted', { source: 'user' });
    expect(hasAgentWorkInFlight('agent-1')).toBe(true);
    closeAgentWork();
    await expect(runtime.sendMessage('too late', { source: 'user' })).rejects.toThrow('not accepting new agent work');
    expect(driver.last.sent).toEqual([]);
    release();
    await sending;
    expect(driver.last.sent).toHaveLength(1);
    expect(hasAgentWorkInFlight('agent-1')).toBe(false);
    await runtime.stop();
  });

  it('holds queued turns during a remote restart and resumes them if restart is cancelled', async () => {
    const driver = new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS);
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'turn_started', data: {} });
    await flush();
    await runtime.sendMessage('queued work', { source: 'user', delivery: 'queued' });
    closeAgentWork();
    driver.last.emit({ type: 'turn_ended', data: { outcome: 'success' } });
    await flush();
    expect(driver.last.sent).toEqual([]);
    expect(runtime.getQueueState().queuedMessageIds).toHaveLength(1);
    reopenLaunches();
    await flush();
    expect(driver.last.sent).toHaveLength(1);
    expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
    await runtime.stop();
  });

  it('keeps native queued turns working across the idle gap before the driver starts them', async () => {
    const driver = new FakeChatDriver('claude_stream_json', 'claude-code', { ...STEERLESS, queue: 'native' });
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    await runtime.sendMessage('first turn', { source: 'user' });
    await runtime.sendMessage('next turn', { source: 'user', delivery: 'queued' });
    expect(runtime.hasPendingWork()).toBe(true);
    driver.last.emit({ type: 'turn_started', data: {} });
    driver.last.emit({ type: 'turn_ended', data: { outcome: 'success' } });
    await flush();
    expect(runtime.getState()).toBe('idle');
    expect(runtime.hasPendingWork()).toBe(true);
    driver.last.emit({ type: 'turn_started', data: {} });
    driver.last.emit({ type: 'turn_ended', data: { outcome: 'success' } });
    await flush();
    expect(runtime.hasPendingWork()).toBe(false);
    await runtime.stop();
  });

  it('joins a pending strict stop instead of ending a still-closing session on retry', async () => {
    const driver = new FakeChatDriver();
    const { runtime, onEnded } = makeRuntime(driver);
    await runtime.start();
    const session = driver.last;
    let finishClose!: () => void;
    const close = vi.spyOn(session, 'close').mockImplementation(() => new Promise((resolve) => { finishClose = resolve; }));
    const first = runtime.stop({ throwOnFailure: true });
    const second = runtime.stop({ throwOnFailure: true });
    const completed = vi.fn();
    void second.then(completed);
    await flush();
    expect(close).toHaveBeenCalledOnce();
    expect(runtime.isRunning()).toBe(true);
    expect(completed).not.toHaveBeenCalled();
    expect(onEnded).not.toHaveBeenCalled();
    finishClose();
    await Promise.all([first, second]);
    expect(onEnded).toHaveBeenCalledOnce();
    expect(runtime.isRunning()).toBe(false);
  });

  it('does not log driver close error content', async () => {
    vi.mocked(appLog).mockClear();
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    vi.spyOn(driver.last, 'close').mockRejectedValue(new Error('private prompt /private/chat/path'));
    await expect(runtime.stop({ throwOnFailure: true })).rejects.toThrow('private prompt');
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('private prompt');
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('/private/chat/path');
  });

  it('reports driver close failure to callers that must not delete the worktree', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    const close = vi.spyOn(driver.sessions[0], 'close').mockRejectedValue(new Error('driver close failed'));
    await expect(runtime.stop({ throwOnFailure: true })).rejects.toThrow('driver close failed');
    expect(runtime.isRunning()).toBe(true);
    close.mockRestore();
    await runtime.stop({ throwOnFailure: true });
    expect(runtime.isRunning()).toBe(false);
  });

  it('preserves best-effort stop for existing callers', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    vi.spyOn(driver.sessions[0], 'close').mockRejectedValue(new Error('driver close failed'));
    await expect(runtime.stop()).resolves.toBeUndefined();
  });

  it.each(['prompt', 'steer', 'queued'] as const)('correlates mobile %s sends with authoritative message IDs before receipt delivery', async (delivery) => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    const seen: ChatEvent[] = []; runtime.onEvent((event) => seen.push(event));
    const result = await runtime.sendMessage('hello', { source: 'annex', delivery, clientCommandId: 'mobile-command-1' });
    const message = seen.find((event) => event.type === 'user_message');
    expect(message?.data).toMatchObject({ messageId: result.messageId, clientCommandId: 'mobile-command-1', delivery: result.delivery });
    expect(result.messageId).toBeTruthy();
    await runtime.stop();
  });
  it('starts a session, stamps envelopes in order and sends the mission as a prompt', async () => {
    const driver = new FakeChatDriver();
    const published: ChatEvent[] = [];
    onChatEvent((e) => published.push(e));
    const { runtime } = makeRuntime(driver);

    await runtime.start('Fix the flaky test');
    await flush();

    expect(types()).toEqual(['session_started', 'session_state', 'user_message']);
    expect(transcript.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(published).toEqual(transcript);
    const started = transcript[0];
    expect(started.type === 'session_started' && started.data.capabilities.steer).toBe(true);
    expect(driver.last.sent).toEqual([{ content: [{ type: 'text', text: 'Fix the flaky test' }], delivery: 'prompt' }]);
    expect(runtime.getState()).toBe('idle');
    expect(runtime.isRunning()).toBe(true);
  });

  it('keeps the session alive after a turn ends and tags turn events with the turn id', async () => {
    const driver = new FakeChatDriver();
    const { runtime, onEnded } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'turn_started', turnId: 'turn-A', data: { trigger: 'prompt' } });
    driver.last.emit({ type: 'agent_message', data: { messageId: 'm1', text: 'Done.' } });
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();

    const message = transcript.find((e) => e.type === 'agent_message');
    expect(message?.turnId).toBe('turn-A');
    expect(runtime.getState()).toBe('idle');
    expect(runtime.isRunning()).toBe(true);
    expect(onEnded).not.toHaveBeenCalled();
    expect(types()).not.toContain('session_ended');
  });

  it('steers into a running turn when the driver can steer', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    await flush();

    const result = await runtime.sendMessage('also check Windows', { source: 'user' });
    expect(result.delivery).toBe('steer');
    expect(driver.last.sent.at(-1)?.delivery).toBe('steer');
  });

  it('queues client-side when the driver cannot steer, and sends the queue at turn end', async () => {
    const driver = new FakeChatDriver('copilot_sdk', 'copilot-cli', STEERLESS);
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    await flush();

    const result = await runtime.sendMessage('next: open a PR', { source: 'user' });
    expect(result.delivery).toBe('queued');
    expect(driver.last.sent).toHaveLength(0);
    const queued = transcript.find((e) => e.type === 'user_message');
    expect(queued?.type === 'user_message' && queued.data.delivery).toBe('queued');

    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    expect(driver.last.sent).toEqual([{ content: [{ type: 'text', text: 'next: open a PR' }], delivery: 'prompt' }]);
  });

  describe('queue editing (#2413)', () => {
    async function queuedRuntime() {
      const driver = new FakeChatDriver('copilot_sdk', 'copilot-cli', STEERLESS);
      const { runtime } = makeRuntime(driver);
      await runtime.start();
      driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
      await flush();
      const ids: string[] = [];
      for (const text of ['one', 'two', 'three']) ids.push((await runtime.sendMessage(text, { source: 'user', delivery: 'queued' })).messageId!);
      return { driver, runtime, ids };
    }
    const sentTexts = (driver: FakeChatDriver) => driver.last.sent.map((s) => (s.content[0] as { text: string }).text);

    it('publishes exact queue IDs, removal, and dispatch/delivery without guessing from turns', async () => {
      const { driver, runtime, ids } = await queuedRuntime();
      expect(runtime.getQueueState()).toMatchObject({ queuedMessageIds: ids, queueRemovalSupported: true });
      await runtime.removeQueued([ids[1]]);
      expect(transcript.at(-1)).toMatchObject({ type: 'queue_state', data: {
        queuedMessageIds: [ids[0], ids[2]], transition: { messageIds: [ids[1]], status: 'removed' },
      } });
      let release!: () => void;
      vi.spyOn(driver.last, 'send').mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve('prompt'); }));
      driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
      await flush();
      expect(runtime.getQueueState()).toEqual({ queuedMessageIds: [ids[2]], queueRemovalSupported: true, queueStateSeq: transcript.at(-1)!.seq });
      expect(transcript.at(-1)).toMatchObject({ type: 'queue_state', data: { transition: { messageIds: [ids[0]], status: 'dispatching' } } });
      expect(await runtime.removeQueued([ids[0]])).toEqual([]);
      release();
      await flush();
      expect(transcript.at(-1)).toMatchObject({ type: 'queue_state', data: {
        queuedMessageIds: [ids[2]], transition: { messageIds: [ids[0]], status: 'delivered' },
      } });
    });

    it('writes a queued message and the event saying the runtime holds it next to each other', async () => {
      const { ids } = await queuedRuntime();
      const types = transcript.filter((e) => e.type === 'user_message' || e.type === 'queue_state').map((e) => e.seq);
      expect(types).toEqual(types.map((_, i) => types[0] + i));
      expect(transcript.filter((e) => e.type === 'queue_state').map((e) => e.data)).toMatchObject(ids.map((id, i) => ({
        queuedMessageIds: ids.slice(0, i + 1), transition: { messageIds: [id], status: 'queued' },
      })));
    });

    it('records a refused queue dispatch without claiming delivery, failure or requeueing', async () => {
      const { driver, runtime, ids } = await queuedRuntime();
      vi.spyOn(driver.last, 'send').mockRejectedValueOnce(new Error('send failed'));
      driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
      await flush();
      // Its outcome is unknown (#5187): neither delivered nor failed.
      const statuses = transcript.filter((e) => e.type === 'queue_state').map((e) => (e.data as { transition?: { messageIds: string[]; status: string } }).transition)
        .filter((t) => t?.messageIds.includes(ids[0])).map((t) => t?.status);
      expect(statuses).not.toContain('failed');
      expect(statuses).not.toContain('delivered');
      // It isn't put back; the session stays, so the rest can still be removed (#3103).
      expect(runtime.getQueueState().queuedMessageIds).not.toContain(ids[0]);
      expect(runtime.getQueueState().queueRemovalSupported).toBe(true);
    });

    it('keeps the session when a queued send is refused, warns its delivery is unknown, then goes on (#3103, #5187)', async () => {
      const { driver, runtime, ids } = await queuedRuntime();
      vi.spyOn(driver.last, 'send').mockRejectedValueOnce(new Error('send failed'));
      driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
      await flush();
      expect(transcript.some((e) => e.type === 'session_ended')).toBe(false);
      expect(transcript.some((e) => e.type === 'error' && (e.data as { fatal?: boolean }).fatal)).toBe(false);
      // Not reported as failed: the provider may have it. Delivery unknown, said once, before the next item goes.
      expect(transcript.find((e) => e.type === 'notice' && (e.data as { code: string }).code === 'queued_send_failed')).toBeUndefined();
      const warned = transcript.findIndex((e) => e.type === 'notice' && (e.data as { code: string }).code === 'queued_delivery_unknown');
      const nextDispatched = transcript.findIndex((e) => e.type === 'queue_state'
        && (e.data as { transition?: { messageIds: string[]; status: string } }).transition?.status === 'dispatching'
        && (e.data as { transition?: { messageIds: string[] } }).transition?.messageIds.includes(ids[1]));
      expect(warned).toBeGreaterThan(-1);
      expect(warned).toBeLessThan(nextDispatched);
      expect(sentTexts(driver)).toEqual(['two']);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([ids[2]]);
    });

    it('a message queued as a turn ends waits behind the queue, not ahead of it (#3102)', async () => {
      const { driver, runtime, ids } = await queuedRuntime();
      driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
      // Before the drain runs: the state may already read idle, but the queue still holds items.
      const late = await runtime.sendMessage('late', { source: 'user', delivery: 'queued' });
      await flush();
      expect(late.delivery).toBe('queued');
      expect(sentTexts(driver)).toEqual(['one']);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([ids[1], ids[2], late.messageId]);
    });

    it('sends a message asked to queue as a prompt when nothing is running (#3102)', async () => {
      const driver = new FakeChatDriver('copilot_sdk', 'copilot-cli', STEERLESS);
      const { runtime } = makeRuntime(driver);
      await runtime.start();
      driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
      driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
      await flush();
      const result = await runtime.sendMessage('late', { source: 'user', delivery: 'queued' });
      expect(result.delivery).toBe('prompt');
      expect(sentTexts(driver)).toEqual(['late']);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
    });

    it('does not claim native provider queued messages are locally removable', async () => {
      const driver = new FakeChatDriver('copilot_sdk', 'copilot-cli', { ...STEERLESS, queue: 'native' });
      const { runtime } = makeRuntime(driver);
      await runtime.start();
      const result = await runtime.sendMessage('provider-owned', { source: 'annex', delivery: 'queued' });
      expect(result.delivery).toBe('queued');
      expect(runtime.getQueueState()).toEqual({ queuedMessageIds: [], queueStateSeq: 0, queueRemovalSupported: false });
      expect(await runtime.removeQueued([result.messageId!])).toEqual([]);
      expect(transcript.some((e) => e.type === 'queue_state')).toBe(false);
    });

    it('removes a queued message by id, records it, and never delivers it', async () => {
      const { driver, runtime, ids } = await queuedRuntime();
      expect(await runtime.removeQueued([ids[1]])).toEqual([ids[1]]);
      expect(transcript.filter((e) => e.type === 'queue_removed').at(-1)).toMatchObject({ type: 'queue_removed', data: { messageIds: [ids[1]] } });

      driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
      await flush();
      driver.last.emit({ type: 'turn_started', data: { trigger: 'queued' } });
      driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
      await flush();
      driver.last.emit({ type: 'turn_started', data: { trigger: 'queued' } });
      driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
      await flush();
      expect(sentTexts(driver)).toEqual(['one', 'three']);
    });

    it('clears the whole queue with no ids, and ignores ids it does not hold', async () => {
      const { driver, runtime, ids } = await queuedRuntime();
      expect(await runtime.removeQueued(['not-queued'])).toEqual([]);
      expect(types().filter((t) => t === 'queue_removed')).toHaveLength(0);
      expect(await runtime.removeQueued()).toEqual(ids);
      expect(await runtime.removeQueued()).toEqual([]);
      driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
      await flush();
      expect(driver.last.sent).toHaveLength(0);
    });

    it('can no longer remove a message the turn end already sent', async () => {
      const { driver, runtime, ids } = await queuedRuntime();
      driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
      await flush();
      expect(await runtime.removeQueued([ids[0]])).toEqual([]);
      expect(sentTexts(driver)).toEqual(['one']);
    });
  });

  it.each([true, false])('sends /compact through mid-turn delivery and records it (steer=%s)', async (steer) => {
    const driver = new FakeChatDriver('copilot_sdk', 'copilot-cli', { ...STEERLESS, steer });
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    await flush();
    const result = await runtime.sendMessage('/compact', { source: 'user' });
    expect(result.delivery).toBe(steer ? 'steer' : 'queued');
    expect(driver.last.compactions).toBe(0);
    expect(transcript).toContainEqual(expect.objectContaining({ type: 'user_message', data: expect.objectContaining({
      content: [{ type: 'text', text: '/compact' }], delivery: steer ? 'steer' : 'queued',
    }) }));
    if (!steer) {
      expect(driver.last.sent).toHaveLength(0);
      driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
      await flush();
    }
    expect(driver.last.sent.at(-1)).toEqual({ content: [{ type: 'text', text: '/compact' }], delivery: steer ? 'steer' : 'prompt' });
  });

  it('mirrors permission requests into the shared queue and applies a queue decision', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    driver.last.emit({
      type: 'permission_request',
      data: {
        requestId: 'perm-1', title: 'Run npm install', toolName: 'Bash',
        options: [
          { optionId: 'yes', kind: 'allow_once', label: 'Allow once' },
          { optionId: 'no', kind: 'reject_once', label: 'Deny' },
        ],
      },
    });
    await flush();
    expect(runtime.getState()).toBe('waiting_permission');

    const [pending] = permissionQueue.listPendingForAgent('agent-1');
    expect(pending.toolName).toBe('Bash');
    expect(permissionQueue.resolvePermission(pending.requestId, 'allow', { expectedAgentId: 'agent-1' })).toBe(true);
    await flush();

    expect(driver.last.responses).toEqual([{ requestId: 'perm-1', optionId: 'yes' }]);
    const resolved = transcript.find((e) => e.type === 'permission_resolved');
    expect(resolved?.type === 'permission_resolved' && resolved.data).toMatchObject({ decision: 'allow', by: 'annex' });
    expect(runtime.getState()).toBe('running');
  });

  describe('unattended Claude Code asks at Full access', () => {
    type Ask = Extract<ChatEventDraft, { type: 'permission_request' }>['data'];
    const ask = (over: Partial<Ask> = {}): ChatEventDraft => ({
      type: 'permission_request',
      data: {
        requestId: 'u1', title: 'Run rm', toolName: 'Bash', rawInput: { command: 'rm -rf $DIR/*' },
        reason: { summary: 'Safety check', detail: 'Dangerous rm on $DIR/*', type: 'safetyCheck', keptInFullAccess: true },
        options: [
          { optionId: 'allow', kind: 'allow_once', label: 'Allow' },
          { optionId: 'deny', kind: 'reject_once', label: 'Deny' },
        ],
        ...over,
      },
    });
    async function started(extra: Parameters<typeof makeRuntime>[1] = {}) {
      const driver = new FakeChatDriver();
      const level = extra.level ?? 'full_access';
      const made = makeRuntime(driver, {
        level, unattended: () => true,
        startSession: () => driver.start({ agentId: 'agent-1', provider: 'claude-code', cwd: '/repo', binaryPath: '/bin/claude', level }),
        ...extra,
      });
      await made.runtime.start();
      driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
      await flush();
      return { driver, ...made };
    }
    /** As spawned at Full access; `recorded` is the ceiling its helpers get. */
    function registerFull() {
      agentRegistry.register('agent-1', { projectPath: '/repo', orchestrator: 'claude-code', runtime: 'chat' });
      agentRegistry.setLaunchCap('agent-1', { freeAgentMode: true, permissionMode: 'skip-all', access: 'full_access' });
    }
    const recorded = () => agentRegistry.get('agent-1')?.launchAccess?.access;
    /** How many requests were answered with nobody asked. */
    const denied = () => transcript.filter((e) => e.type === 'permission_resolved' && e.data.by === 'mode').length;
    afterEach(() => agentRegistry.untrack('agent-1'));
    const question = (requestId: string): ChatEventDraft => ({
      type: 'question', data: { requestId, questions: [{ id: 'a', prompt: 'Which?', multiSelect: false, allowFreeText: true }] },
    });
    async function expectWaiting(test: Awaited<ReturnType<typeof started>>) {
      await flush();
      expect(test.driver.last.responses).toEqual([]);
      expect(test.runtime.getState()).toBe('waiting_permission');
      expect(permissionQueue.listPendingForAgent('agent-1')).toHaveLength(1);
      await test.runtime.stop();
    }

    it.each([
      ['a $VAR removal', { type: 'safetyCheck', code: 'wide_removal', keptInFullAccess: true as const }, 'Dangerous rm on $DIR/*'],
      ['zsh expansion', { type: 'safetyCheck', keptInFullAccess: true as const }, 'Contains zsh expansion ${(f)var}'],
      ['a symlink that leaves the project', { type: 'safetyCheck', keptInFullAccess: true as const }, 'Symlink points outside the project'],
    ])('denies %s at once with the exact reason, and the session goes on', async (_label, reason, detail) => {
      const { driver, runtime, onEnded } = await started();
      const states: string[] = [];
      runtime.onEvent((e) => { if (e.type === 'session_state') states.push(e.data.state); });
      driver.last.emit(ask({ reason: { summary: 'Asks', detail, ...reason } }));
      await flush();

      const denied = `Denied automatically (unattended): ${detail}`;
      expect(driver.last.responses).toEqual([{ requestId: 'u1', optionId: 'deny', extras: { message: `${denied}\nRewrite the command safely and retry.` } }]);
      expect(states).not.toContain('waiting_permission');
      expect(runtime.getState()).toBe('running');
      expect(permissionQueue.listPendingForAgent('agent-1')).toEqual([]);
      expect(runtime.listPendingPermissions()).toEqual([]);
      // Published as an answer, never as an ask that would alert someone.
      expect(types()).not.toContain('permission_request');
      expect(transcript.filter((e) => e.type === 'permission_resolved').map((e) => e.data)).toEqual([{ requestId: 'u1', optionId: 'deny', decision: 'deny', by: 'mode', unattendedAutoDeny: true }]);
      expect(transcript.find((e) => e.type === 'notice')?.data).toMatchObject({ code: 'permission_denied', message: denied });
      expect(driver.last.closed).toBe(false);
      expect(driver.last.interrupts).toBe(0);
      expect(onEnded).not.toHaveBeenCalled();
      await runtime.stop();
    });

    it.each([
      ['an agent nobody else runs', { unattended: () => false }],
      ['an agent with no unattended signal', { unattended: undefined }],
      ['another CLI', { provider: 'codex-cli' }],
      ['Ask first', { level: 'ask' as const }],
      ['Plan', { level: 'plan' as const }],
      ['Auto-accept edits', { level: 'auto_edit' as const }],
      ['Auto', { level: 'auto' as const }],
    ])('still asks a person for %s', async (_label, extra) => {
      const test = await started(extra);
      test.driver.last.emit(ask());
      await expectWaiting(test);
    });

    it.each([
      ['no refusal', { options: [{ optionId: 'allow', kind: 'allow_once' as const, label: 'Allow' }] }],
      ['only refusals that save a rule or stop the turn', { options: [
        { optionId: 'never', kind: 'reject_always' as const, label: 'Never' }, { optionId: 'stop', kind: 'cancel_turn' as const, label: 'Stop' },
      ] }],
      ['no reason', { reason: undefined }],
      ['a reason with no category', { reason: { summary: 'Claude Code asks for approval' } }],
      ["the user's own ask rule", { reason: { summary: 'Rule', type: 'rule' } }],
      ["the user's hook", { reason: { summary: 'Hook', type: 'hook' } }],
      ["the organization's policy", { reason: { summary: 'Policy', type: 'other', code: 'org_ask_ceiling' } }],
      ["the category 'other'", { reason: { summary: 'Other', type: 'other' } }],
      ['a category Clubhouse does not know', { reason: { summary: 'Novel', type: 'novel' } }],
      ['a compound command, whose parts are not listed', { reason: { summary: 'Part', type: 'subcommandResults' } }],
      ['a compound command with a removal in it', { reason: { summary: 'Part', type: 'subcommandResults', code: 'wide_removal', keptInFullAccess: true as const } }],
      ['a plan approval', { toolName: 'ExitPlanMode' }],
      ['a question it could not parse', { toolName: 'AskUserQuestion' }],
    ])('still asks a person for a request with %s', async (_label, over) => {
      const test = await started();
      test.driver.last.emit(ask(over));
      await expectWaiting(test);
    });

    it('leaves questions open', async () => {
      const { driver, runtime } = await started();
      driver.last.emit({ type: 'question', data: { requestId: 'q', questions: [{ id: 'a', prompt: 'Which?', multiSelect: false, allowFreeText: true }] } });
      await flush();
      expect(runtime.hasPendingQuestion('q')).toBe(true);
      expect(runtime.getState()).toBe('waiting_input');
      await runtime.stop();
    });

    it('asks again once the live level is lowered', async () => {
      const test = await started();
      await test.runtime.setLevel('ask');
      test.driver.last.emit(ask());
      await expectWaiting(test);
    });

    it('asks again when the CLI reports a lower level', async () => {
      const test = await started();
      test.driver.last.emit({ type: 'mode_changed', data: { level: 'auto' } });
      test.driver.last.emit(ask());
      await expectWaiting(test);
    });

    it('asks a person when the handshake reports a lower level, before any mode change', async () => {
      registerFull();
      const test = await started();
      expect(recorded()).toBe('full_access');
      test.driver.last.emit({ type: 'session_started', data: { driver: 'claude_stream_json', provider: 'claude-code', cwd: '/repo', resumed: false, level: 'ask', capabilities: MINIMAL_CHAT_CAPABILITIES } });
      test.driver.last.emit(ask());
      await flush();
      // The ceiling for its helpers lowers with it (#2228).
      expect(recorded()).toBe('ask');
      await expectWaiting(test);
    });

    it.each(['full_access', 'auto'] as const)('never raises from a late %s handshake after the person lowered the level', async (level) => {
      registerFull();
      const test = await started();
      await test.runtime.setLevel('ask');
      test.driver.last.emit({ type: 'session_info', data: { level } });
      test.driver.last.emit({ type: 'session_info', data: { level, model: undefined, title: undefined } });
      test.driver.last.emit(ask());
      await flush();
      expect(recorded()).toBe('ask');
      // It said nothing else, so nothing is published.
      expect(types()).not.toContain('session_info');
      await expectWaiting(test);
    });

    it.each([
      ['a higher', 'full_access', 'ask', 'full_access'],
      ['a higher', 'full_access', 'ask', 'auto'],
      ['a lower', 'ask', 'full_access', 'ask'],
    ] as const)('drops the level of %s handshake older than the level the person set (%s, set to %s, reports %s)', async (_label, level, chosen, stale) => {
      registerFull();
      const { driver, runtime } = await started({ level });
      const apply = driver.last.setLevel.bind(driver.last);
      driver.last.setLevel = async (next) => { await apply(next); driver.last.emit({ type: 'mode_changed', data: { level: next } }); };
      await runtime.setLevel(chosen);
      driver.last.emit({ type: 'session_started', data: { driver: 'claude_stream_json', provider: 'claude-code', cwd: '/repo', resumed: false, cliVersion: '2.1.300', level: stale, capabilities: MINIMAL_CHAT_CAPABILITIES } });
      await flush();
      const info = transcript.filter((e) => e.type === 'session_info').map((e) => e.data);
      expect(info).toEqual([{ cliVersion: '2.1.300', capabilities: MINIMAL_CHAT_CAPABILITIES }]);
      // What the desktop and a phone compare a new choice with.
      expect(chatSessionFoldOf(transcript).controls.level).toBe(chosen);
      expect(chatControls(runtime.getSessionControlEvents(), runtime.getCapabilities()).level).toBe(chosen);
      expect(recorded()).toBe(chosen);
      // The live level is still the one set: only at Full access is the ask denied.
      driver.last.emit(ask());
      await flush();
      expect(driver.last.responses).toHaveLength(chosen === 'full_access' ? 1 : 0);
      await runtime.stop();
    });

    it('publishes no handshake level when a level is set between taking it and publishing it', async () => {
      registerFull();
      const { driver, runtime } = await started();
      const report = agentRegistry.reportLaunchAccess.bind(agentRegistry);
      let setting: Promise<void> | undefined;
      const spy = vi.spyOn(agentRegistry, 'reportLaunchAccess').mockImplementationOnce((id, access) => {
        setting = runtime.setLevel('full_access');
        report(id, access);
      });
      driver.last.emit({ type: 'session_info', data: { level: 'ask', title: 'Named' } });
      await flush();
      spy.mockRestore();
      expect(setting).toBeDefined();
      await setting;
      expect(transcript.filter((e) => e.type === 'session_info').map((e) => e.data)).toEqual([{ title: 'Named' }]);
      expect(chatSessionFoldOf(transcript).controls.level).toBe('full_access');
      expect(recorded()).toBe('full_access');
      driver.last.emit(ask());
      await flush();
      expect(driver.last.responses).toHaveLength(1);
      await runtime.stop();
    });

    it.each([
      ['an earlier append', { title: 'Named' }],
      ['an earlier append', {}],
      ['its own media step', { title: 'Named' }],
    ])('publishes no handshake level when a level is set while the event waits on %s (also saying %j)', async (held, rest: { title?: string }) => {
      registerFull();
      const { driver, runtime } = await started();
      const inner = runtime as unknown as { media: import('./chat-media').ChatMediaPolicy; emit(draft: ChatEventDraft): Promise<void> };
      let release!: () => void;
      const hold = new Promise<void>((resolve) => { release = resolve; });
      const media = vi.spyOn(inner.media, 'apply');
      let earlier: Promise<void> | undefined;
      try {
        if (held === 'its own media step') {
          media.mockImplementationOnce(async (draft) => { await hold; return draft; });
        } else {
          vi.mocked(appendChatEvent).mockImplementationOnce(async (event) => { transcript.push(event); await hold; });
          earlier = inner.emit({ type: 'notice', data: { level: 'info', code: 'earlier', message: 'Earlier' } });
        }
        driver.last.emit({ type: 'session_info', data: { level: 'ask', ...rest } });
        await flush();
        // Taken, and queued to be written, before the person's choice.
        expect(recorded()).toBe('ask');
        await runtime.setLevel('full_access');
      } finally {
        release();
        media.mockRestore();
      }
      await earlier;
      await flush();
      const infos = [transcript, runtime.getSessionControlEvents()].map((events) => events.filter((e) => e.type === 'session_info').map((e) => e.data));
      expect(infos).toEqual(rest.title ? [[rest], [rest]] : [[], []]);
      expect(chatSessionFoldOf(transcript).controls.level).toBe('full_access');
      expect(recorded()).toBe('full_access');
      await runtime.stop();
    });

    it('takes the handshake of the session /clear opens, after a level set on the old one', async () => {
      registerFull();
      const test = await started();
      await test.runtime.setLevel('full_access');
      await test.runtime.clearContext();
      test.driver.last.emit({ type: 'session_info', data: { level: 'ask' } });
      await flush();
      expect(recorded()).toBe('ask');
      expect(chatSessionFoldOf(transcript).controls.level).toBe('ask');
      test.driver.last.emit(ask());
      await expectWaiting(test);
    });

    it('publishes a handshake above the level asked for, without raising the record or arming', async () => {
      registerFull();
      const test = await started({ level: 'ask' });
      test.driver.last.emit({ type: 'session_info', data: { level: 'full_access' } });
      test.driver.last.emit(ask());
      await flush();
      expect(recorded()).toBe('ask');
      expect(chatSessionFoldOf(transcript).controls.level).toBe('full_access');
      await expectWaiting(test);
    });

    it('ignores a level change that finishes after /clear opened another session', async () => {
      registerFull();
      const { driver, runtime } = await started({ level: 'ask' });
      let finish!: () => void;
      driver.last.setLevel = () => new Promise<void>((resolve) => { finish = resolve; });
      const raising = runtime.setLevel('full_access');
      await runtime.clearContext();
      finish();
      await raising;
      expect(recorded()).toBe('ask');
      driver.last.emit(ask());
      await flush();
      expect(driver.last.responses).toEqual([]);
      expect(runtime.getState()).toBe('waiting_permission');
      await runtime.stop();
    });

    it("sends the CLI's exact reason, and publishes only the display copy", async () => {
      const { driver, runtime } = await started();
      const exact = `  ${'long '.repeat(300)}reason\n`;
      driver.last.permissionReasonText = (id) => (id === 'u1' ? exact : undefined);
      driver.last.emit(ask());
      await flush();
      expect(driver.last.responses[0].extras?.message).toBe(`Denied automatically (unattended): ${exact}\nRewrite the command safely and retry.`);
      expect(JSON.stringify(transcript)).not.toContain('long long');
      await runtime.stop();
    });

    describe('on a protected telemetry export tool, whose display copy has no reason', () => {
      const secret = 'InstrumentationKey=private-ask';
      const protectedAsk = (type: string) => ask({
        toolName: 'mcp__clubhouse__update_telemetry_export', rawInput: { connection_string: secret }, reason: { summary: 'Asks', detail: `asks for ${secret}`, type },
      });

      it.each(['rule', 'hook', secret])('still asks a person for the category %s, and leaks nothing', async (type) => {
        vi.mocked(appLog).mockClear();
        const test = await started();
        test.driver.last.emit(protectedAsk(type));
        await expectWaiting(test);
        expect(JSON.stringify(transcript)).not.toContain(secret);
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(secret);
      });

      it("denies the CLI's own check without publishing its text", async () => {
        vi.mocked(appLog).mockClear();
        const { driver, runtime } = await started();
        driver.last.emit(protectedAsk('safetyCheck'));
        await flush();
        expect(driver.last.responses).toHaveLength(1);
        // Not even the native category: the display copy has none.
        const logged = vi.mocked(appLog).mock.calls.find((c) => String(c[2]).startsWith('Denied a permission request'));
        expect(logged?.[3]?.meta).toMatchObject({ requestId: 'u1', reasonType: undefined });
        expect(JSON.stringify(transcript)).not.toContain(secret);
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(secret);
        await runtime.stop();
      });
    });

    it('denies a check while another permission still waits, and leaves that one waiting', async () => {
      const { driver, runtime } = await started();
      driver.last.emit(ask({ requestId: 'rule', reason: { summary: 'Rule', type: 'rule' } }));
      await flush();
      driver.last.emit(ask());
      await flush();
      expect(driver.last.responses.map((r) => r.requestId)).toEqual(['u1']);
      expect(runtime.getState()).toBe('waiting_permission');
      expect(runtime.listPendingPermissions().map((p) => p.requestId)).toEqual(['rule']);
      await runtime.stop();
    });

    it('denies a check while a question still waits, and leaves it open', async () => {
      const { driver, runtime } = await started();
      driver.last.emit({ type: 'question', data: { requestId: 'q', questions: [{ id: 'a', prompt: 'Which?', multiSelect: false, allowFreeText: true }] } });
      await flush();
      driver.last.emit(ask());
      await flush();
      expect(driver.last.responses.map((r) => r.requestId)).toEqual(['u1']);
      expect(runtime.getState()).toBe('waiting_input');
      expect(runtime.hasPendingQuestion('q')).toBe(true);
      await runtime.stop();
    });

    it('counts the same call whatever its key order', async () => {
      const { driver, runtime } = await started();
      const inputs = [{ a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 }, { a: 1, b: { d: 3, c: 2 } }, { b: { c: 2, d: 3 }, a: 1 }];
      inputs.forEach((rawInput, i) => driver.last.emit(ask({ requestId: `k${i}`, rawInput })));
      await flush();
      expect(driver.last.responses).toHaveLength(3);
      expect(runtime.getState()).toBe('waiting_permission');
      await runtime.stop();
    });

    it.each([
      ['another prompt that a person gets', async ({ driver, runtime }: Awaited<ReturnType<typeof started>>) => {
        driver.last.emit(ask({ requestId: 'other', reason: { summary: 'Rule', type: 'rule' } }));
        await flush();
        await runtime.respondPermission('other', 'allow');
      }],
      ['a question a person gets', async ({ driver, runtime }: Awaited<ReturnType<typeof started>>) => {
        driver.last.emit(question('q'));
        await flush();
        await runtime.answerQuestion('q', { a: 'x' });
      }],
      ['a question answered the moment it is published', async ({ driver, runtime }: Awaited<ReturnType<typeof started>>) => {
        const answers: Promise<void>[] = [];
        const off = runtime.onEvent((e) => { if (e.type === 'question') answers.push(runtime.answerQuestion('q', { a: 'x' })); });
        driver.last.emit(question('q'));
        await flush();
        off();
        expect(answers).toHaveLength(1);
        await answers[0];
      }],
      ['a completed turn', async ({ driver }: Awaited<ReturnType<typeof started>>) => {
        driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
        driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
      }],
      ['/clear', async ({ driver, runtime }: Awaited<ReturnType<typeof started>>) => {
        await runtime.clearContext();
        driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
      }],
    ])('starts the count over after %s', async (_label, between) => {
      const test = await started();
      for (const requestId of ['r1', 'r2', 'r3']) test.driver.last.emit(ask({ requestId }));
      await flush();
      expect(denied()).toBe(3);
      await between(test);
      await flush();
      test.driver.last.emit(ask({ requestId: 'r4' }));
      await flush();
      expect(denied()).toBe(4);
      expect(test.runtime.listPendingPermissions()).toEqual([]);
      await test.runtime.stop();
    });

    it('keeps counting across a question its parent gets, until that one is passed to a person', async () => {
      const { driver, runtime } = await started({ routeQuestion: async () => ({ agentId: 'orch', name: 'Orch' }) });
      for (const requestId of ['r1', 'r2']) driver.last.emit(ask({ requestId }));
      driver.last.emit(question('q'));
      driver.last.emit(ask({ requestId: 'r3' }));
      await flush();
      expect(runtime.hasPendingQuestion('q')).toBe(true);
      expect(denied()).toBe(3);
      expect(await runtime.escalateQuestion('q', 'Passed on')).toBe(true);
      await runtime.answerQuestion('q', { a: 'x' });
      for (const requestId of ['r4', 'r5', 'r6']) driver.last.emit(ask({ requestId }));
      await flush();
      expect(denied()).toBe(6);
      // A routed question alone starts nothing over.
      driver.last.emit(question('q2'));
      driver.last.emit(ask({ requestId: 'r7' }));
      await flush();
      expect(denied()).toBe(6);
      expect(runtime.listPendingPermissions().map((p) => p.requestId)).toEqual(['r7']);
      await runtime.stop();
    });

    it('keeps counting across a turn that failed', async () => {
      const { driver, runtime } = await started();
      for (const requestId of ['r1', 'r2', 'r3']) driver.last.emit(ask({ requestId }));
      driver.last.emit({ type: 'turn_ended', data: { stopReason: 'error' } });
      driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
      driver.last.emit(ask({ requestId: 'r4' }));
      await flush();
      expect(runtime.listPendingPermissions().map((p) => p.requestId)).toEqual(['r4']);
      await runtime.stop();
    });

    it('stops denying the same call after three in a row', async () => {
      const { driver, runtime } = await started();
      for (const requestId of ['r1', 'r2', 'r3', 'r4']) driver.last.emit(ask({ requestId }));
      await flush();
      expect(driver.last.responses.map((r) => r.requestId)).toEqual(['r1', 'r2', 'r3']);
      expect(runtime.getState()).toBe('waiting_permission');
      expect(runtime.listPendingPermissions().map((p) => p.requestId)).toEqual(['r4']);
      await runtime.stop();
    });

    it('asks a person when the denial cannot be sent', async () => {
      const test = await started();
      test.driver.last.respondPermission = async () => { throw new Error('stdin closed'); };
      test.driver.last.emit(ask());
      await expectWaiting(test);
    });
  });

  it('exposes only unsettled approval options while an answer is in flight', async () => {
    const driver = new FakeChatDriver(); const { runtime } = makeRuntime(driver);
    await runtime.start();
    const options = [{ optionId: 'once', kind: 'allow_once' as const, label: 'Allow once' }];
    driver.last.emit({ type: 'permission_request', data: { requestId: 'pending', title: 'Run tool', options } });
    await flush(); expect(runtime.getPendingPermissionOptions('pending')).toEqual(options);
    let finish!: () => void;
    driver.last.respondPermission = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const answering = runtime.respondPermission('pending', 'once');
    expect(runtime.getPendingPermissionOptions('pending')).toBeUndefined();
    finish(); await answering;
    expect(runtime.getPendingPermissionOptions('pending')).toBeUndefined();
    await runtime.stop();
  });

  it('stamps events in milliseconds on the clock the approve check compares them with', async () => {
    // No clock passed: the runtime's own default, as in the app.
    const driver = new FakeChatDriver(); const { runtime } = makeRuntime(driver, { now: undefined });
    await runtime.start();
    const published: ChatEvent[] = [];
    onChatEvent((e) => published.push(e));
    _forgetSentPermissionsForTest(Date.now());
    const before = Date.now();
    // Over the floor and under the cap, so only the event's time decides.
    driver.last.emit({ type: 'permission_request', data: { requestId: 'timed', title: 'Write', options: [], rawInput: { content: 'c'.repeat(16 * 1024) } } });
    await flush();
    const after = Date.now();

    const event = published.find((e) => e.type === 'permission_request') as Extract<ChatEvent, { type: 'permission_request' }>;
    expect(event.ts).toBeGreaterThanOrEqual(before);
    expect(event.ts).toBeLessThanOrEqual(after);
    expect(isIncompletePermission(event)).toBe(false);
    // As if the desktop restarted with this still pending.
    _forgetSentPermissionsForTest(after + 1);
    expect(isIncompletePermission(event)).toBe(true);
    await runtime.stop();
  });

  it('answers a permission directly and drops the mirrored queue entry', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({
      type: 'permission_request',
      data: { requestId: 'perm-2', title: 'Edit file', options: [{ optionId: 'always', kind: 'allow_always', label: 'Always allow', scope: 'Edit:*' }] },
    });
    await flush();

    await runtime.respondPermission('perm-2', 'always');
    await flush();
    expect(driver.last.responses).toEqual([{ requestId: 'perm-2', optionId: 'always' }]);
    expect(permissionQueue.listPendingForAgent('agent-1')).toEqual([]);
    const resolved = transcript.filter((e) => e.type === 'permission_resolved');
    expect(resolved).toHaveLength(1);
  });

  it('writes one permission_resolved per answer, in the turn, when the driver echoes its own (live test)', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    const session = driver.last;
    // Like the Claude and Codex drivers: answering also reports the resolution from the driver side.
    const respond = session.respondPermission.bind(session);
    session.respondPermission = async (requestId, optionId, extras) => {
      await respond(requestId, optionId, extras);
      session.emit({ type: 'permission_resolved', data: { requestId, optionId, decision: 'allow', by: 'user' } });
    };
    const answer = session.answerQuestion.bind(session);
    session.answerQuestion = async (requestId, answers) => {
      await answer(requestId, answers);
      session.emit({ type: 'question_resolved', data: { requestId, answers } });
    };
    session.emit({ type: 'turn_started', turnId: 'turn-1', data: { trigger: 'prompt' } });
    session.emit({ type: 'permission_request', turnId: 'turn-1', data: { requestId: 'dc7bd13e', title: 'Run ls', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }] } });
    session.emit({ type: 'question', turnId: 'turn-1', data: { requestId: 'q1', questions: [{ id: 'a', prompt: 'Which?', multiSelect: false, allowFreeText: true }] } });
    await flush();

    await runtime.respondPermission('dc7bd13e', 'allow');
    await runtime.answerQuestion('q1', { a: 'x' });
    await flush();

    const resolved = transcript.filter((e) => e.type === 'permission_resolved');
    expect(resolved).toHaveLength(1);
    expect(resolved[0].turnId).toBe('turn-1');
    const answered = transcript.filter((e) => e.type === 'question_resolved');
    expect(answered).toHaveLength(1);
    expect(answered[0].turnId).toBe('turn-1');
  });

  it('writes one permission_resolved for Codex "Deny and stop the turn", which both sides call cancelled (#2202 review)', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    const session = driver.last;
    const respond = session.respondPermission.bind(session);
    // Codex maps cancel_turn to decision 'cancelled' and reports its own resolution.
    session.respondPermission = async (requestId, optionId, extras) => {
      await respond(requestId, optionId, extras);
      session.emit({ type: 'permission_resolved', data: { requestId, optionId, decision: 'cancelled', by: 'user' } });
    };
    session.emit({ type: 'turn_started', turnId: 'turn-1', data: { trigger: 'prompt' } });
    session.emit({
      type: 'permission_request',
      turnId: 'turn-1',
      data: { requestId: 'cx1', title: 'Run rm', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }, { optionId: 'stop', kind: 'cancel_turn', label: 'Deny and stop the turn' }] },
    });
    await flush();

    await runtime.respondPermission('cx1', 'stop');
    await flush();

    const resolved = transcript.filter((e) => e.type === 'permission_resolved');
    expect(resolved).toHaveLength(1);
    expect(resolved[0].type === 'permission_resolved' && resolved[0].data).toMatchObject({ requestId: 'cx1', decision: 'cancelled' });
    expect(resolved[0].turnId).toBe('turn-1');

    // The key cleared with the echo: a later driver cancellation of the same id isn't swallowed.
    session.emit({ type: 'permission_resolved', data: { requestId: 'cx1', decision: 'cancelled', by: 'agent' } });
    await flush();
    expect(transcript.filter((e) => e.type === 'permission_resolved')).toHaveLength(2);
  });

  it('still records a driver\'s own cancellation of a request', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'permission_request', data: { requestId: 'p9', title: 'Run ls', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }] } });
    await flush();
    driver.last.emit({ type: 'permission_resolved', data: { requestId: 'p9', decision: 'cancelled', by: 'agent' } });
    await flush();
    const resolved = transcript.filter((e) => e.type === 'permission_resolved');
    expect(resolved.map((e) => e.type === 'permission_resolved' && e.data.decision)).toEqual(['cancelled']);
  });

  it('interrupts the turn when supported, and stops when not', async () => {
    const steering = new FakeChatDriver();
    const a = makeRuntime(steering);
    await a.runtime.start();
    await a.runtime.interrupt();
    expect(steering.last.interrupts).toBe(1);
    expect(a.runtime.isRunning()).toBe(true);

    transcript.length = 0;
    const plain = new FakeChatDriver('copilot_sdk', 'copilot-cli', { ...STEERLESS, interrupt: false });
    const b = makeRuntime(plain);
    await b.runtime.start();
    await b.runtime.interrupt();
    await flush();
    expect(plain.last.closed).toBe(true);
    expect(b.onEnded).toHaveBeenCalledWith('stopped', 0);
  });

  it('writes one session_started per run, with the driver\'s start as session_info (#4357)', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'session_started', data: {
      driver: driver.id, provider: 'claude-code', cwd: '/p', resumed: false, nativeSessionId: 'native-late',
      cliVersion: '2.1.0', model: 'opus', level: 'plan', capabilities: driver.capabilities,
    } });
    await flush();
    expect(transcript.filter((e) => e.type === 'session_started')).toHaveLength(1);
    const info = transcript.filter((e) => e.type === 'session_info');
    expect(info.map((e) => e.data)).toEqual([{ nativeSessionId: 'native-late', cliVersion: '2.1.0', model: 'opus', level: 'plan', capabilities: driver.capabilities }]);
    expect(runtime.getNativeSessionId()).toBe('native-late');
    await runtime.stop();
  });

  it('routes a driver session_state through setState, telling listeners and writing it once (#4357)', async () => {
    const driver = new FakeChatDriver('codex_app_server', 'codex');
    const { runtime } = makeRuntime(driver);
    const states: string[] = [];
    runtime.onStateChange((state) => states.push(state));
    await runtime.start();
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    driver.last.emit({ type: 'session_state', data: { state: 'waiting_input' } });
    await flush();
    expect(runtime.getState()).toBe('waiting_input');
    expect(states.at(-1)).toBe('waiting_input');
    expect(transcript.filter((e) => e.type === 'session_state' && e.data.state === 'waiting_input')).toHaveLength(1);
    // An early idle while the turn is open is not applied; the turn's end sets it.
    driver.last.emit({ type: 'session_state', data: { state: 'running' } });
    driver.last.emit({ type: 'session_state', data: { state: 'idle' } });
    await flush();
    expect(runtime.getState()).toBe('running');
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    expect(runtime.getState()).toBe('idle');
    expect(states.slice(-3)).toEqual(['waiting_input', 'running', 'idle']);
    await runtime.stop();
  });

  it('idle-sleeps after a driver error state clears to idle outside a turn (#4357)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const driver = new FakeChatDriver('codex_app_server', 'codex');
    const { runtime, onEnded } = makeRuntime(driver, { idleTimeoutMs: 60_000 });
    await runtime.start();
    driver.last.emit({ type: 'session_state', data: { state: 'error' } });
    await flush();
    expect(runtime.getState()).toBe('error');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onEnded).not.toHaveBeenCalled();
    driver.last.emit({ type: 'session_state', data: { state: 'idle' } });
    await flush();
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(onEnded).toHaveBeenCalledWith('idle_timeout', 0);
  });

  it('ends a crash as one, with the CLI exit code the driver reported (#4357)', async () => {
    const driver = new FakeChatDriver();
    const { runtime, onEnded } = makeRuntime(driver);
    const exits: unknown[] = [];
    runtime.onExit((info) => exits.push(info));
    await runtime.start();
    driver.last.emit({ type: 'session_ended', data: { reason: 'error', exitCode: 137, message: 'Killed' } });
    driver.last.exit();
    await flush();

    const ended = transcript.filter((e) => e.type === 'session_ended');
    expect(ended).toHaveLength(1);
    expect(ended[0].data).toEqual({ reason: 'error', exitCode: 137, message: 'Killed' });
    expect(onEnded).toHaveBeenCalledExactlyOnceWith('error', 137);
    expect(exits).toEqual([{ reason: 'error', exitCode: 137 }]);
  });

  it('ends a crash with no exit code (a signal) as an error, reported as code 1 (#4357)', async () => {
    const driver = new FakeChatDriver();
    const { runtime, onEnded } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'session_ended', data: { reason: 'error', message: 'Killed by SIGKILL' } });
    driver.last.exit();
    await flush();
    const ended = transcript.filter((e) => e.type === 'session_ended');
    expect(ended.map((e) => e.data)).toEqual([{ reason: 'error', message: 'Killed by SIGKILL' }]);
    expect(onEnded).toHaveBeenCalledExactlyOnceWith('error', 1);
  });

  it('writes one session_ended for a clean exit the driver reports (#4357)', async () => {
    const driver = new FakeChatDriver();
    const { runtime, onEnded } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'session_ended', data: { reason: 'process_exit', exitCode: 0 } });
    driver.last.exit();
    await flush();
    expect(transcript.filter((e) => e.type === 'session_ended').map((e) => e.data)).toEqual([{ reason: 'process_exit', exitCode: 0 }]);
    expect(onEnded).toHaveBeenCalledExactlyOnceWith('process_exit', 0);
  });

  it('still ends a stop as stopped when the driver reports its own end (#4357)', async () => {
    const driver = new FakeChatDriver();
    const { runtime, onEnded } = makeRuntime(driver);
    await runtime.start();
    const session = driver.last;
    const close = session.close.bind(session);
    vi.spyOn(session, 'close').mockImplementation(async () => {
      session.emit({ type: 'session_ended', data: { reason: 'error', exitCode: 143 } });
      await close();
    });
    await runtime.stop();
    await flush();
    expect(transcript.filter((e) => e.type === 'session_ended').map((e) => e.data)).toEqual([{ reason: 'stopped', exitCode: 0 }]);
    expect(onEnded).toHaveBeenCalledExactlyOnceWith('stopped', 0);
  });

  it('ends with process_exit when the CLI exits on its own', async () => {
    const driver = new FakeChatDriver();
    const { runtime, onEnded } = makeRuntime(driver);
    await runtime.start();
    driver.last.exit();
    await flush();

    const ended = transcript.find((e) => e.type === 'session_ended');
    expect(ended?.type === 'session_ended' && ended.data.reason).toBe('process_exit');
    expect(onEnded).toHaveBeenCalledWith('process_exit', 0);
    expect(runtime.isRunning()).toBe(false);
    expect(runtime.getState()).toBe('sleeping');
  });

  it('sleeps after the idle timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const driver = new FakeChatDriver();
    const { runtime, onEnded } = makeRuntime(driver, { idleTimeoutMs: 60_000 });
    await runtime.start();
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();

    expect(driver.last.closed).toBe(true);
    expect(onEnded).toHaveBeenCalledWith('idle_timeout', 0);
  });

  it('notes the idle sleep in the transcript before the session ends (#2104)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver, { idleTimeoutMs: 30 * 60_000 });
    const events: Array<{ type: string; data: unknown }> = [];
    runtime.onEvent((e) => events.push({ type: e.type, data: e.data }));
    await runtime.start();
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    await flush();
    const notice = events.findIndex((e) => e.type === 'notice');
    expect(events[notice].data).toEqual({ level: 'info', code: 'idle_sleep', message: 'Slept after 30 min idle.' });
    expect(notice).toBeLessThan(events.findIndex((e) => e.type === 'session_ended'));
    expect(runtime.idleSleptAfterMs).toBe(30 * 60_000);
  });

  it('reads the idle timeout each time it arms, and never sleeps at 0 (#2104)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let timeout = 0;
    const driver = new FakeChatDriver();
    const { runtime, onEnded } = makeRuntime(driver, { idleTimeoutMs: () => timeout });
    await runtime.start();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    await flush();
    expect(onEnded).not.toHaveBeenCalled();

    // The new value applies from the next idle period (after a turn).
    timeout = 60_000;
    await runtime.sendMessage('hi', { source: 'user' });
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(onEnded).toHaveBeenCalledWith('idle_timeout', 0);
  });

  it('a Never or a longer timeout chosen while the timer runs applies to that idle period (#2104)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let timeout = 30 * 60_000;
    const driver = new FakeChatDriver();
    const { runtime, onEnded } = makeRuntime(driver, { idleTimeoutMs: () => timeout });
    await runtime.start();
    // Five minutes in, the user picks 1 h: no sleep at 30 min, sleep at 60.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    timeout = 60 * 60_000;
    await vi.advanceTimersByTimeAsync(25 * 60_000);
    await flush();
    expect(onEnded).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    await flush();
    expect(onEnded).toHaveBeenCalledWith('idle_timeout', 0);
    expect(runtime.idleSleptAfterMs).toBe(60 * 60_000);

    const second = new FakeChatDriver();
    const { runtime: other, onEnded: otherEnded } = makeRuntime(second, { idleTimeoutMs: () => timeout });
    timeout = 30 * 60_000;
    await other.start();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    timeout = 0; // Never
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    await flush();
    expect(otherEnded).not.toHaveBeenCalled();
    expect(second.last.closed).toBe(false);
  });

  it('re-arms when the agent\'s auto-sleep changes, counting from the change (#2143)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let timeout = 60 * 60_000;
    const driver = new FakeChatDriver();
    const { runtime, onEnded } = makeRuntime(driver, { idleTimeoutMs: () => timeout });
    await runtime.start();
    // Twenty minutes idle, then the agent is set to 15 min: it doesn't sleep
    // at once, but 15 min after the change.
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    timeout = 15 * 60_000;
    runtime.idleTimeoutChanged();
    await vi.advanceTimersByTimeAsync(14 * 60_000);
    await flush();
    expect(onEnded).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(onEnded).toHaveBeenCalledWith('idle_timeout', 0);
    expect(runtime.idleSleptAfterMs).toBe(15 * 60_000);
  });

  it('ignores an auto-sleep change mid-turn; the turn end arms with the new value (#2143)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let timeout = 60 * 60_000;
    const driver = new FakeChatDriver();
    const { runtime, onEnded } = makeRuntime(driver, { idleTimeoutMs: () => timeout });
    await runtime.start();
    await runtime.sendMessage('hi', { source: 'user' });
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    await flush();
    timeout = 60_000;
    runtime.idleTimeoutChanged();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await flush();
    expect(onEnded).not.toHaveBeenCalled();
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(onEnded).toHaveBeenCalledWith('idle_timeout', 0);
  });

  it('stays awake when shouldIdleSleep says no, and checks again next period (#2104)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let polling = true;
    const driver = new FakeChatDriver();
    const { runtime, onEnded } = makeRuntime(driver, { idleTimeoutMs: 60_000, shouldIdleSleep: () => !polling });
    await runtime.start();
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(onEnded).not.toHaveBeenCalled();
    expect(driver.last.closed).toBe(false);

    polling = false;
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(onEnded).toHaveBeenCalledWith('idle_timeout', 0);
  });

  it('guarded compact refuses before driver submission on retired authority, preserving ordinary submission', async () => {
    const driver = new FakeChatDriver(), { runtime } = makeRuntime(driver); await runtime.start();
    await expect(runtime.compact(() => { throw new Error('retired'); })).rejects.toThrow('retired');
    expect(driver.last.compactions).toBe(0);
    await runtime.compact(() => {}); await runtime.compact(); expect(driver.last.compactions).toBe(2);
    await runtime.stop();
  });

  it('guarded compact cannot adopt a changed session inside its final guard', async () => {
    const driver = new FakeChatDriver(), { runtime } = makeRuntime(driver); await runtime.start();
    await expect(runtime.compact(() => { (runtime as unknown as { session: unknown }).session = undefined; })).rejects.toThrow('session changed');
    expect(driver.last.compactions).toBe(0); await runtime.stop();
  });

  it('guarded compact preserves the launch/work gate and unsupported driver refusal', async () => {
    const driver = new FakeChatDriver(), { runtime } = makeRuntime(driver); await runtime.start();
    closeAgentWork();
    try { await expect(runtime.compact(() => {})).rejects.toThrow('restarting'); expect(driver.last.compactions).toBe(0); }
    finally { reopenLaunches(); }
    vi.spyOn(driver.last, 'compact').mockRejectedValueOnce(new Error('ACP has no compaction request'));
    await expect(runtime.compact(() => {})).rejects.toThrow('ACP has no compaction request');
    expect(driver.last.compactions).toBe(0); await runtime.stop();
  });

  it.each(['before', 'close', 'emit', 'starting', 'submission'] as const)('guarded clear retires at %s without replacement submission', async boundary => {
    const driver = new FakeChatDriver(); let live = true;
    const startSession = vi.fn(async (_resumeId?: string, signal?: AbortSignal, check?: () => void) => {
      if (boundary === 'submission' && check) live = false;
      check?.();
      return driver.start({ agentId: 'agent-1', provider: 'claude-code', cwd: '/repo', binaryPath: '/bin/claude', level: 'ask', signal });
    });
    const { runtime, onEnded } = makeRuntime(driver, { startSession }); await runtime.start();
    const old = driver.last, id = runtime.getSessionId();
    const close = vi.spyOn(old, 'close');
    if (boundary === 'before') live = false;
    if (boundary === 'close') close.mockImplementationOnce(async () => { live = false; });
    if (boundary === 'emit' || boundary === 'starting') vi.mocked(appendChatEvent).mockImplementation(async event => {
      transcript.push(event);
      if (boundary === 'emit' && event.type === 'notice' && event.data.code === 'context_cleared'
        || boundary === 'starting' && event.type === 'session_state' && event.data.state === 'starting') live = false;
    });
    try {
      await expect(runtime.clearContext(() => { if (!live) throw new Error('retired'); })).rejects.toThrow('retired');
      expect(driver.sessions).toHaveLength(1);
      expect(startSession).toHaveBeenCalledTimes(boundary === 'submission' ? 2 : 1);
      if (boundary === 'before') { expect(close).not.toHaveBeenCalled(); expect(runtime.getSessionId()).toBe(id); }
      if (boundary === 'close') expect(runtime.getSessionId()).toBe(id);
      // Refused before the old session closed: it stays. Afterwards nothing is left to run (#4414).
      if (boundary === 'before') { expect(runtime.isRunning()).toBe(true); expect(onEnded).not.toHaveBeenCalled(); }
      else { expect(runtime.getState()).toBe('sleeping'); expect(onEnded).toHaveBeenCalledExactlyOnceWith('error', 1); }
    } finally { vi.mocked(appendChatEvent).mockImplementation(async event => { transcript.push(event); }); await runtime.stop(); }
  });

  it('guarded clear rechecks authority after the old emit chain before conversation marking', async () => {
    const driver = new FakeChatDriver(), { runtime } = makeRuntime(driver); await runtime.start();
    let entered!: () => void, release!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(appendChatEvent).mockImplementationOnce(async event => { transcript.push(event); entered(); await held; });
    const notice = runtime.addNotice({ level: 'info', code: 'held', message: 'held' }); await waiting;
    const mark = vi.spyOn(agentRegistry, 'markConversationStart'); let live = true;
    const clearing = runtime.clearContext(() => { if (!live) throw new Error('retired'); });
    await flush(); live = false; release(); await notice;
    try {
      await expect(clearing).rejects.toThrow('retired'); expect(mark).not.toHaveBeenCalled(); expect(driver.sessions).toHaveLength(1);
    } finally { mark.mockRestore(); await runtime.stop(); }
  });

  it('guarded clear closes a late replacement after submission authority retires', async () => {
    const driver = new FakeChatDriver(); let live = true;
    const startSession = vi.fn(async (_resumeId?: string, _signal?: AbortSignal, check?: () => void) => {
      check?.();
      const session = await driver.start({ agentId: 'agent-1', provider: 'claude-code', cwd: '/repo', binaryPath: '/bin/claude', level: 'ask' });
      if (check) live = false;
      return session;
    });
    const { runtime, onEnded } = makeRuntime(driver, { startSession }); await runtime.start();
    await expect(runtime.clearContext(() => { if (!live) throw new Error('retired'); })).rejects.toThrow('retired');
    expect(driver.sessions).toHaveLength(2); expect(driver.last.closed).toBe(true); expect(runtime.isRunning()).toBe(false);
    expect(onEnded).toHaveBeenCalledExactlyOnceWith('error', 1);
    await runtime.stop();
  });

  it('restores the old conversation and its reader when close rejects during clear (#5580)', async () => {
    const driver = new FakeChatDriver();
    const { runtime, onEnded } = makeRuntime(driver);
    await runtime.start();
    const old = driver.last, id = runtime.getSessionId();
    vi.spyOn(old, 'close').mockImplementationOnce(async () => {
      old.emit({ type: 'agent_message', data: { messageId: 'during-close', text: 'Still here' } });
      await flush();
      throw new Error('close rejected');
    });
    try {
      await expect(runtime.clearContext()).rejects.toThrow('close rejected');
      expect(runtime.isRunning()).toBe(true);
      expect(runtime.isSwappingSession()).toBe(false);
      expect(runtime.getSessionId()).toBe(id);
      expect(runtime.getNativeSessionId()).toBe(old.nativeSessionId);
      expect(onEnded).not.toHaveBeenCalled();
      expect(appLog).toHaveBeenCalledWith('core:chat', 'warn', 'Driver close failed during clear', {
        meta: { driver: driver.id, result: 'close_failed' },
      });
      old.emit({ type: 'agent_message', data: { messageId: 'after-close', text: 'Ready' } });
      await flush();
      expect(transcript.flatMap((event) => event.type === 'agent_message' ? [event.data.messageId] : [])).toEqual(['during-close', 'after-close']);
      await runtime.sendMessage('continue', { source: 'user' });
      expect(old.sent).toHaveLength(1);
      await runtime.clearContext();
      expect(old.closed).toBe(true);
      expect(driver.sessions).toHaveLength(2);
    } finally { await runtime.stop(); }
  });

  it.each([true, false])('keeps the session if stop approval expires during Clear (throwOnFailure %s)', async loud => {
    const driver = new FakeChatDriver();
    const { runtime, onEnded } = makeRuntime(driver);
    await runtime.start();
    const original = driver.last;
    let reject!: (error: Error) => void;
    const close = vi.spyOn(original, 'close').mockReturnValueOnce(new Promise<void>((_, fail) => { reject = fail; }));
    const clearing = expect(runtime.clearContext()).rejects.toThrow('clear failed');
    let current = true;
    const expired = new Error('approval expired');
    const stopping = runtime.stop({ throwOnFailure: loud, beforeStop: () => { if (!current) throw expired; } });
    current = false;
    reject(new Error('clear failed'));
    await Promise.all([clearing, expect(stopping).rejects.toBe(expired)]);
    try {
      expect(close).toHaveBeenCalledTimes(1);
      expect(original.closed).toBe(false);
      expect(runtime.isRunning()).toBe(true);
      expect(onEnded).not.toHaveBeenCalled();
      await runtime.sendMessage('continue', { source: 'user' });
      expect(original.sent).toHaveLength(1);
    } finally { await runtime.stop({ throwOnFailure: true, beforeStop: () => {} }); }
    expect(close).toHaveBeenCalledTimes(2);
    expect(onEnded).toHaveBeenCalledExactlyOnceWith('stopped', 0);
  });

  it('lets a concurrent stop close the driver after a rejected clear close (#5580)', async () => {
    const driver = new FakeChatDriver();
    const { runtime, onEnded } = makeRuntime(driver);
    await runtime.start();
    let reject!: (error: Error) => void;
    const held = new Promise<void>((_, fail) => { reject = fail; });
    const close = vi.spyOn(driver.last, 'close').mockReturnValueOnce(held);
    const clearing = expect(runtime.clearContext()).rejects.toThrow('failed');
    const stopping = runtime.stop({ throwOnFailure: true });
    reject(new Error('failed'));
    await Promise.all([clearing, stopping]);
    expect(close).toHaveBeenCalledTimes(2);
    expect(driver.last.closed).toBe(true);
    expect(onEnded).toHaveBeenCalledExactlyOnceWith('stopped', 0);
  });

  it('ends the runtime when the replacement session fails to start (#4414, #5580)', async () => {
    const driver = new FakeChatDriver();
    let starts = 0;
    const { runtime, onEnded } = makeRuntime(driver, {
      startSession: async () => {
        if (++starts === 2) throw new Error('login expired');
        return driver.start({ agentId: 'agent-1', provider: 'claude-code', cwd: '/repo', binaryPath: '/bin/claude', level: 'ask' });
      },
    });
    await runtime.start();
    await expect(runtime.clearContext()).rejects.toThrow('login expired');

    expect(transcript).toContainEqual(expect.objectContaining({
      type: 'notice', data: expect.objectContaining({ code: 'context_clear_failed', message: expect.stringContaining('may resume the previous conversation') }),
    }));
    expect(JSON.stringify(transcript)).not.toContain('Started a new session.');
    expect(appLog).toHaveBeenCalledWith('core:chat', 'warn', 'Chat clear failed after closing the previous session', {
      meta: { result: 'clear_failed' },
    });
    expect(onEnded).toHaveBeenCalledExactlyOnceWith('error', 1);
    expect(runtime.getState()).toBe('sleeping');
    expect(runtime.isRunning()).toBe(false);
    expect(runtime.isSwappingSession()).toBe(false);
    expect(transcript.filter((e) => e.type === 'session_ended').map((e) => e.data)).toEqual([{ reason: 'error', exitCode: 1, message: 'login expired' }]);
    await runtime.stop();
    expect(onEnded).toHaveBeenCalledOnce();
  });

  it('closes a replacement session that opened before the clear failed (#4414)', async () => {
    const driver = new FakeChatDriver(); let live = true, started = 0;
    const { runtime, onEnded } = makeRuntime(driver); await runtime.start();
    vi.mocked(appendChatEvent).mockImplementation(async (event) => {
      transcript.push(event);
      if (event.type === 'session_started') { started++; live = false; }
    });
    try {
      await expect(runtime.clearContext(() => { if (!live) throw new Error('retired'); })).rejects.toThrow('retired');
      expect(started).toBe(1);
      expect(driver.sessions).toHaveLength(2);
      expect(driver.last.closed).toBe(true);
      expect(runtime.isRunning()).toBe(false);
      expect(onEnded).toHaveBeenCalledExactlyOnceWith('error', 1);
    } finally { vi.mocked(appendChatEvent).mockImplementation(async (event) => { transcript.push(event); }); await runtime.stop(); }
  });

  it('guarded clear owns its session-id change, passes the original cancellation signal and preserves zero-argument clear', async () => {
    const driver = new FakeChatDriver();
    const startSession = vi.fn(async (_resumeId?: string, signal?: AbortSignal, check?: () => void) => {
      check?.(); expect(signal).toBeInstanceOf(AbortSignal);
      return driver.start({ agentId: 'agent-1', provider: 'claude-code', cwd: '/repo', binaryPath: '/bin/claude', level: 'ask', signal });
    });
    const { runtime } = makeRuntime(driver, { startSession }); await runtime.start();
    const id = runtime.getSessionId(); await runtime.clearContext(() => {});
    expect(runtime.getSessionId()).not.toBe(id); expect(driver.sessions).toHaveLength(2);
    expect(startSession.mock.calls[1][2]).toBeTypeOf('function');
    await runtime.clearContext(); expect(driver.sessions).toHaveLength(3); await runtime.stop();
  });

  it('guarded clear preserves the work gate before closing the old session', async () => {
    const driver = new FakeChatDriver(), { runtime } = makeRuntime(driver); await runtime.start();
    const close = vi.spyOn(driver.last, 'close'); closeAgentWork();
    try { await expect(runtime.clearContext(() => {})).rejects.toThrow('restarting'); expect(close).not.toHaveBeenCalled(); }
    finally { reopenLaunches(); await runtime.stop(); }
  });

  it('clearContext starts a new conversation with a fresh sequence', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    const firstSession = runtime.getSessionId();
    const mark = vi.spyOn(agentRegistry, 'markConversationStart');
    await runtime.clearContext();
    await flush();

    expect(mark).toHaveBeenCalledWith(runtime.agentId);
    mark.mockRestore();
    expect(driver.sessions).toHaveLength(2);
    expect(driver.sessions[0].closed).toBe(true);
    expect(runtime.getSessionId()).not.toBe(firstSession);
    const newSessionEvents = transcript.filter((e) => e.sessionId === runtime.getSessionId());
    expect(newSessionEvents[0].seq).toBe(1);
    expect((await runtime.readTranscript()).events).toEqual(newSessionEvents);
    expect((await runtime.readTranscript({ tail: 1 })).events).toEqual(newSessionEvents.slice(-1));
    expect(runtime.isRunning()).toBe(true);
  });

  it('counts as a chat agent for the whole clearContext swap (#2218)', async () => {
    const driver = new FakeChatDriver();
    let releaseStart!: () => void;
    let starts = 0;
    const { runtime } = makeRuntime(driver, {
      startSession: async (resumeId) => {
        // The second start (the clear) waits, like a real CLI handshake.
        if (++starts === 2) await new Promise<void>((resolve) => { releaseStart = resolve; });
        return driver.start({ agentId: 'agent-1', provider: 'claude-code', cwd: '/repo', binaryPath: '/bin/claude', level: 'ask', resumeNativeSessionId: resumeId });
      },
    });
    await runtime.start();
    registerChatRuntime(runtime);
    try {
      expect(runtime.isSwappingSession()).toBe(false);
      const clearing = runtime.clearContext();
      await flush();
      // The renderer already sees the new session id; the old session is closed and the new one isn't open.
      expect(transcript.some((e) => e.sessionId === runtime.getSessionId() && e.type === 'notice')).toBe(true);
      expect(runtime.isRunning()).toBe(false);
      expect(runtime.isSwappingSession()).toBe(true);
      expect(isChatAgent('agent-1')).toBe(true);
      releaseStart();
      await clearing;
      expect(runtime.isRunning()).toBe(true);
      expect(runtime.isSwappingSession()).toBe(false);
      expect(isChatAgent('agent-1')).toBe(true);
    } finally {
      clearChatRuntimes();
    }
  });

  it('stops counting as a chat agent when stopped mid-clear (#2218)', async () => {
    const driver = new FakeChatDriver();
    let starts = 0;
    const { runtime, onEnded } = makeRuntime(driver, {
      startSession: async (resumeId, signal) => {
        if (++starts === 2) await new Promise<void>((_resolve, reject) => { signal?.addEventListener('abort', () => reject(new Error('aborted'))); });
        return driver.start({ agentId: 'agent-1', provider: 'claude-code', cwd: '/repo', binaryPath: '/bin/claude', level: 'ask', resumeNativeSessionId: resumeId });
      },
    });
    await runtime.start();
    registerChatRuntime(runtime);
    try {
      const clearing = runtime.clearContext().catch((err: unknown) => err);
      await flush();
      expect(isChatAgent('agent-1')).toBe(true);
      await runtime.stop();
      expect(await clearing).toBeInstanceOf(ChatStartCancelledError);
      expect(onEnded).toHaveBeenCalledExactlyOnceWith('stopped', 0);
      expect(runtime.isSwappingSession()).toBe(false);
      expect(isChatAgent('agent-1')).toBe(false);
    } finally {
      clearChatRuntimes();
    }
  });

  it('finishes pending old-session writes before clearing context', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    const oldId = runtime.getSessionId();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(appendChatEvent).mockImplementationOnce(async (event) => {
      await pending;
      transcript.push(event);
    });
    driver.last.emit({ type: 'agent_message', data: { messageId: 'late', text: 'Old reply' } });
    await flush(1);
    const clearing = runtime.clearContext();
    await flush(1);
    expect(runtime.getSessionId()).toBe(oldId);
    release();
    await clearing;
    await flush();
    const oldReply = transcript.find((e) => e.type === 'agent_message');
    expect(oldReply?.sessionId).toBe(oldId);
    expect((await runtime.readTranscript()).events?.every((e) => e.sessionId === runtime.getSessionId())).toBe(true);
    expect((await runtime.readTranscript()).events?.[0].seq).toBe(1);
  });

  it('continues an earlier session sequence on resume and reports the native id', async () => {
    const driver = new FakeChatDriver();
    const onNativeSessionId = vi.fn();
    const { runtime } = makeRuntime(driver, {
      sessionId: 'chat-session-7', lastSeq: 41, resumeNativeSessionId: 'native-xyz', onNativeSessionId,
    });
    await runtime.start();
    await flush();

    expect(transcript[0]).toMatchObject({ sessionId: 'chat-session-7', seq: 42 });
    const started = transcript.find((e) => e.type === 'session_started');
    expect(started?.type === 'session_started' && started.data).toMatchObject({ resumed: true, nativeSessionId: 'native-xyz' });
    expect(onNativeSessionId).toHaveBeenCalledWith('native-xyz');
    expect(driver.last.startOptions?.resumeNativeSessionId).toBe('native-xyz');
  });

  it('reports the fresh native id when the driver could not resume, so the next wake resumes that (#2296)', async () => {
    const driver = new FakeChatDriver();
    const onNativeSessionId = vi.fn();
    const { runtime } = makeRuntime(driver, {
      resumeNativeSessionId: 'native-stale',
      onNativeSessionId,
      // A driver that fell back to a new session (the old one was missing or stalled).
      startSession: async (resumeId) => {
        await driver.start({ agentId: 'agent-1', provider: 'claude-code', cwd: '/repo', binaryPath: '/bin/claude', level: 'ask', resumeNativeSessionId: resumeId });
        driver.last.nativeSessionId = 'native-fresh';
        return driver.last;
      },
    });
    await runtime.start();
    await flush();

    expect(driver.last.startOptions?.resumeNativeSessionId).toBe('native-stale');
    expect(runtime.getNativeSessionId()).toBe('native-fresh');
    expect(onNativeSessionId).toHaveBeenCalledWith('native-fresh');
    expect(onNativeSessionId).not.toHaveBeenCalledWith('native-stale');
  });

  it('reads its transcript incrementally', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    await flush();
    const all = await runtime.readTranscript();
    expect(all.kind).toBe('chat');
    const later = await runtime.readTranscript({ afterSeq: 2 });
    expect(later.events?.every((e) => e.seq > 2)).toBe(true);
  });

  it('applies late session facts from session_info', async () => {
    const driver = new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS);
    const onNativeSessionId = vi.fn();
    const { runtime } = makeRuntime(driver, { onNativeSessionId });
    await runtime.start();
    driver.last.emit({ type: 'session_info', data: { nativeSessionId: 'late-id', capabilities: { steer: true } } });
    await flush();

    expect(runtime.getNativeSessionId()).toBe('late-id');
    expect(onNativeSessionId).toHaveBeenLastCalledWith('late-id');
    expect(runtime.getCapabilities()?.steer).toBe(true);
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    await flush();
    expect((await runtime.sendMessage('steer me', { source: 'user' })).delivery).toBe('steer');
  });

  it('treats an undefined session_info field as not reported, never erasing an earlier value', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'session_info', data: { model: 'm-start', levelNames: { plan: 'Plan' }, capabilities: { steer: true } } });
    // As the Claude driver writes it each turn: `model: ev.model || undefined`.
    driver.last.emit({ type: 'session_info', data: { nativeSessionId: 'native-1', model: undefined, levelNames: undefined, capabilities: { steer: undefined } } });
    await flush();
    const info = runtime.getSessionControlEvents().find((e) => e.type === 'session_info');
    expect(info?.data).toMatchObject({ nativeSessionId: 'native-1', model: 'm-start', levelNames: { plan: 'Plan' }, capabilities: { steer: true } });
    expect(chatControls(runtime.getSessionControlEvents(), runtime.getCapabilities())).toMatchObject({ model: 'm-start', levelNames: { plan: 'Plan' } });
    await runtime.stop();
  });

  it('keeps startup pickers, level names and the handshake level across many per-turn session_info reports', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'session_info', data: { level: 'auto_edit', models: [{ id: 'm1', label: 'M1' }, { id: 'm2', label: 'M2' }], efforts: ['low', 'high'], levelNames: { plan: 'Plan' } } });
    for (let i = 0; i < 70; i++) driver.last.emit({ type: 'session_info', data: { nativeSessionId: 'native-1', model: `m-turn-${i}` } });
    await flush();
    const controls = chatControls(runtime.getSessionControlEvents(), runtime.getCapabilities());
    expect(controls).toMatchObject({ levelNames: { plan: 'Plan' }, models: [{ id: 'm1', label: 'M1' }, { id: 'm2', label: 'M2' }], efforts: ['low', 'high'], model: 'm-turn-69', level: 'auto_edit' });
    // A later level or model change still wins over the merged report, and a later report over the change.
    driver.last.emit({ type: 'mode_changed', data: { level: 'plan' } });
    driver.last.emit({ type: 'model_changed', data: { modelId: 'm2' } });
    driver.last.emit({ type: 'session_info', data: { nativeSessionId: 'native-1' } });
    await flush();
    expect(chatControls(runtime.getSessionControlEvents(), runtime.getCapabilities())).toMatchObject({ level: 'plan', model: 'm2', models: [{ id: 'm1', label: 'M1' }, { id: 'm2', label: 'M2' }] });
    driver.last.emit({ type: 'session_info', data: { level: 'ask', model: 'm1' } });
    await flush();
    expect(chatControls(runtime.getSessionControlEvents(), runtime.getCapabilities())).toMatchObject({ level: 'ask', model: 'm1' });
    await runtime.stop();
  });

  it('keeps the current session\'s start, level, pickers and commands for a page cut after them, bounded', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'session_info', data: { levelNames: { plan: 'Plan' } } });
    driver.last.emit({ type: 'mode_changed', data: { level: 'plan' } });
    driver.last.emit({ type: 'mode_changed', data: { level: 'ask' } });
    driver.last.emit({ type: 'commands_available', data: { commands: [{ name: 'a' }] } });
    for (let i = 0; i < 100; i++) driver.last.emit({ type: 'session_info', data: { efforts: [`e${i}`] } });
    driver.last.emit({ type: 'agent_message_chunk', data: { text: 'not kept' } } as never);
    await flush();
    const events = runtime.getSessionControlEvents();
    // One start, one merged session_info, and the latest mode, model and commands at most.
    expect(events.length).toBeLessThanOrEqual(5);
    expect(events[0].type).toBe('session_started');
    expect(events.filter((e) => e.type === 'mode_changed').map((e) => (e.data as { level: string }).level)).toEqual(['ask']);
    expect(events.some((e) => e.type === 'commands_available')).toBe(true);
    expect(events.every((e) => e.sessionId === runtime.getSessionId())).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'session_info', data: { efforts: ['e99'] } });
    await runtime.stop();
  });

  it('rotates display identity on native replacement and withholds facts immediately during awaited stop', async () => {
    const driver = new FakeChatDriver(); const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'session_info', data: { cliVersion: 'OLD_VERSION', model: 'OLD_MODEL' } });
    await flush(); const previous = runtime.getDetailsEvidence()!;
    driver.last.emit({ type: 'session_info', data: { nativeSessionId: 'replacement-native', model: null } });
    await flush(); const replacement = runtime.getDetailsEvidence()!;
    expect(replacement.runId).not.toBe(previous.runId);
    expect(replacement).toMatchObject({ nativeSessionId: 'replacement-native', completeFromStart: false, values: { model: null } });
    expect(JSON.stringify(replacement)).not.toContain('OLD_');
    const close = driver.last.close.bind(driver.last); let release!: () => void;
    driver.last.close = async () => { await new Promise<void>((resolve) => { release = resolve; }); await close(); };
    const stopped = runtime.stop();
    expect(runtime.getDetailsEvidence()).toBeUndefined();
    expect(runtime.getDisplayRunId()).toBeUndefined();
    release(); await stopped;
  });

  it('retains initial display facts beyond transcript tails and invalidates stop/error and reused session IDs', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'session_info', data: { cliVersion: 'INITIAL_VERSION', model: 'INITIAL_MODEL', mcpServers: [{ name: 'INITIAL_MCP', status: 'connected' }] } });
    for (let i = 0; i < 2005; i++) driver.last.emit({ type: 'agent_message', data: { messageId: `m${i}`, text: 'PRIVATE_RUNTIME_TEXT' } });
    await flush(60);
    const first = runtime.getDetailsEvidence()!;
    expect(first.values).toMatchObject({ cliVersion: 'INITIAL_VERSION', model: 'INITIAL_MODEL', mcpServers: [{ name: 'INITIAL_MCP' }] });
    expect(JSON.stringify(first)).not.toContain('PRIVATE_RUNTIME_TEXT');
    const read = vi.mocked(readChatTranscript); read.mockClear();
    expect(runtime.getDetailsEvidence()?.runId).toBe(first.runId);
    expect(read).not.toHaveBeenCalled();
    await runtime.stop();
    expect(runtime.getDetailsEvidence()).toBeUndefined();
    expect(runtime.getDisplayRunId()).toBeUndefined();
    const replacement = makeRuntime(new FakeChatDriver(), { sessionId: first.sessionId, resumeNativeSessionId: first.nativeSessionId ?? undefined }).runtime;
    try {
      await replacement.start(); await flush();
      expect(replacement.getSessionId()).toBe(first.sessionId);
      expect(replacement.getDisplayRunId()).not.toBe(first.runId);
      expect(replacement.getDetailsEvidence()?.values.cliVersion).toBeUndefined();
    } finally { await replacement.stop(); }
    const failedDriver = new FakeChatDriver(); const failed = makeRuntime(failedDriver).runtime;
    try {
      await failed.start();
      failedDriver.last.emit({ type: 'session_info', data: { cliVersion: 'BEFORE_ERROR' } });
      await flush(); expect(failed.getDetailsEvidence()?.values.cliVersion).toBe('BEFORE_ERROR');
      failedDriver.last.emit({ type: 'error', data: { code: 'fatal', message: 'PRIVATE_ERROR', fatal: true } });
      await flush(); expect(failed.getDetailsEvidence()).toBeUndefined();
    } finally { await failed.stop(); }
  });

  it('keeps the provider report for the current native session only, merging a partial report (#2855)', async () => {
    const driver = new FakeChatDriver('copilot_sdk', 'copilot-cli', STEERLESS);
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    const inventory = (nativeSessionId: string, extra: Record<string, unknown>) =>
      ({ provider: 'copilot' as const, driver: 'copilot_sdk' as const, source: 'session.skills_loaded' as const, nativeSessionId, ...extra });
    driver.last.emit({ type: 'session_info', data: { nativeSessionId: 'n1', mcpServers: [{ name: 'tickets', status: 'connected' }],
      providerInventory: inventory('n1', { skills: ['review'], mcpTools: ['mcp__tickets__a'] }) } });
    driver.last.emit({ type: 'session_info', data: { providerInventory: inventory('n1', { skills: ['review', 'deploy'] }) } });
    await flush();
    expect(runtime.getProviderReport()).toEqual({ driver: 'copilot_sdk', nativeSessionId: 'n1',
      inventory: inventory('n1', { skills: ['review', 'deploy'], mcpTools: ['mcp__tickets__a'] }), mcpHandshakes: [{ name: 'tickets', status: 'connected' }] });
    // Another session's report never speaks for this one.
    driver.last.emit({ type: 'session_info', data: { providerInventory: inventory('other', { skills: ['x'] }) } });
    await flush();
    expect(runtime.getProviderReport().inventory).toBeUndefined();
  });

  it('pushes state changes, events and exit to listeners', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    const states: string[] = [];
    const events: string[] = [];
    const exits: unknown[] = [];
    runtime.onStateChange((s) => states.push(s));
    runtime.onEvent((e) => events.push(e.type));
    const unsubscribe = runtime.onExit((info) => exits.push(info));
    await runtime.start();
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    await runtime.stop();
    await flush();

    expect(states).toEqual(['idle', 'running', 'idle', 'sleeping']);
    expect(events).toContain('turn_ended');
    expect(exits).toEqual([{ reason: 'stopped', exitCode: 0 }]);
    unsubscribe();
  });

  it('passes permission extras and multi-question answers to the driver', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'permission_request', data: { requestId: 'plan', title: 'Approve plan', toolName: 'ExitPlanMode', options: [{ optionId: 'no', kind: 'reject_once', label: 'Keep planning' }] } });
    driver.last.emit({ type: 'question', data: { requestId: 'q', questions: [{ id: 'a', prompt: 'Areas?', multiSelect: true, allowFreeText: false }] } });
    await flush();

    await runtime.respondPermission('plan', 'no', { message: 'Split step 2 in two' });
    await runtime.answerQuestion('q', { a: ['ui', 'api'] });
    await flush();

    expect(driver.last.responses).toEqual([{ requestId: 'plan', optionId: 'no', extras: { message: 'Split step 2 in two' } }]);
    expect(driver.last.answers).toEqual([{ requestId: 'q', answers: { a: ['ui', 'api'] } }]);
    const resolved = transcript.find((e) => e.type === 'question_resolved');
    expect(resolved?.type === 'question_resolved' && resolved.data.answers).toEqual({ a: ['ui', 'api'] });
  });

  it('passes long question ids to the driver and the transcript exactly as given (#2676)', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    const id = ` ${'q'.repeat(65534)} `;
    driver.last.emit({ type: 'question', data: { requestId: 'q', questions: [{ id, prompt: id }] } });
    await flush();

    await runtime.answerQuestion('q', { [id]: 'a' });
    await flush();

    expect(driver.last.answers).toEqual([{ requestId: 'q', answers: { [id]: 'a' } }]);
    const resolved = transcript.find((e) => e.type === 'question_resolved');
    expect(resolved?.type === 'question_resolved' && resolved.data.answers).toEqual({ [id]: 'a' });
  });

  it('refuses a second or late answer rather than reporting it applied', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'permission_request', data: { requestId: 'p1', title: 'Run tests', toolName: 'Bash', options: [{ optionId: 'ok', kind: 'allow_once', label: 'Allow' }] } });
    driver.last.emit({ type: 'question', data: { requestId: 'q1', questions: [{ id: 'a', prompt: 'Which?', multiSelect: false, allowFreeText: true }] } });
    await flush();

    // Two views answer at once, then one answers again after it resolved.
    expect((await Promise.allSettled([runtime.respondPermission('p1', 'ok'), runtime.respondPermission('p1', 'ok')])).map(result => result.status)).toEqual(['fulfilled', 'rejected']);
    await expect(runtime.respondPermission('p1', 'ok')).rejects.toThrow('already answered');
    expect((await Promise.allSettled([runtime.answerQuestion('q1', { a: 'x' }), runtime.answerQuestion('q1', { a: 'y' })])).map(result => result.status)).toEqual(['fulfilled', 'rejected']);
    await expect(runtime.answerQuestion('q1', { a: 'z' })).rejects.toThrow('already answered');
    // Never asked.
    await expect(runtime.respondPermission('nope', 'ok')).rejects.toThrow('already answered');
    await expect(runtime.answerQuestion('nope', { a: 'x' })).rejects.toThrow('already answered');
    await flush();

    expect(driver.last.responses).toEqual([{ requestId: 'p1', optionId: 'ok' }]);
    expect(driver.last.answers).toEqual([{ requestId: 'q1', answers: { a: 'x' } }]);
    expect(transcript.filter((e) => e.type === 'permission_resolved')).toHaveLength(1);
    expect(transcript.filter((e) => e.type === 'question_resolved')).toHaveLength(1);
  });

  it('lets an answer be retried after the driver failed to send it', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'permission_request', data: { requestId: 'p2', title: 'Edit', toolName: 'Edit', options: [{ optionId: 'ok', kind: 'allow_once', label: 'Allow' }] } });
    await flush();
    const real = driver.last.respondPermission.bind(driver.last);
    driver.last.respondPermission = vi.fn().mockRejectedValueOnce(new Error('stdin closed')).mockImplementation(real);
    await expect(runtime.respondPermission('p2', 'ok')).rejects.toThrow('stdin closed');
    await runtime.respondPermission('p2', 'ok');
    expect(driver.last.responses).toEqual([{ requestId: 'p2', optionId: 'ok' }]);
  });

  it('refuses a mirrored queue answer while a chat answer already owns the same permission', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'permission_request', data: {
      requestId: 'two-surfaces', title: 'Run tests', toolName: 'Bash',
      options: [
        { optionId: 'ok', kind: 'allow_once', label: 'Allow' },
        { optionId: 'no', kind: 'reject_once', label: 'Deny' },
      ],
    } });
    await flush();
    const mirrored = permissionQueue.listPendingForAgent('agent-1')[0];
    expect(mirrored).toBeDefined();
    let finish!: () => void;
    const waiting = new Promise<void>((resolve) => { finish = resolve; });
    const send = driver.last.respondPermission.bind(driver.last);
    vi.spyOn(driver.last, 'respondPermission').mockImplementation(async (...args) => {
      await waiting;
      await send(...args);
    });
    const first = runtime.respondPermission('two-surfaces', 'ok');
    let second: ReturnType<typeof permissionQueue.resolvePermissionDetailed>;
    try {
      second = permissionQueue.resolvePermissionDetailed(mirrored.requestId, 'deny', {
        expectedAgentId: 'agent-1', source: 'annex',
      });
    } finally {
      finish();
      await first;
      await flush();
      await runtime.stop();
    }
    expect(second).toEqual({ status: 'rejected', reason: 'not_found' });
    expect(driver.last.responses).toEqual([{ requestId: 'two-surfaces', optionId: 'ok' }]);
  });

  it('lets the first queued decision win even before its promise callback runs', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'permission_request', data: {
      requestId: 'queue-first', title: 'Run tests', toolName: 'Bash',
      options: [{ optionId: 'ok', kind: 'allow_once', label: 'Allow' }, { optionId: 'no', kind: 'reject_once', label: 'Deny' }],
    } });
    await flush();
    const mirrored = permissionQueue.listPendingForAgent('agent-1')[0];

    expect(permissionQueue.resolvePermissionDetailed(mirrored.requestId, 'deny', { expectedAgentId: 'agent-1', source: 'annex' }))
      .toEqual({ status: 'resolved' });
    await expect(runtime.respondPermission('queue-first', 'ok')).rejects.toThrow('already answered');
    await flush();

    expect(driver.last.responses).toEqual([{ requestId: 'queue-first', optionId: 'no' }]);
  });

  it('releases the same mirrored request for another human answer after provider submission fails', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'permission_request', data: {
      requestId: 'retry-queue', title: 'Run tests', toolName: 'Bash',
      options: [{ optionId: 'ok', kind: 'allow_once', label: 'Allow' }, { optionId: 'no', kind: 'reject_once', label: 'Deny' }],
    } });
    await flush();
    const mirrored = permissionQueue.listPendingForAgent('agent-1')[0];
    const send = driver.last.respondPermission.bind(driver.last);
    vi.spyOn(driver.last, 'respondPermission').mockRejectedValueOnce(new Error('stdin closed')).mockImplementation(send);

    await expect(runtime.respondPermission('retry-queue', 'ok')).rejects.toThrow('stdin closed');
    expect(permissionQueue.resolvePermissionDetailed(mirrored.requestId, 'deny', { expectedAgentId: 'agent-1', source: 'annex' }))
      .toEqual({ status: 'resolved' });
    await flush();

    expect(driver.last.responses).toEqual([{ requestId: 'retry-queue', optionId: 'no' }]);
  });

  it('prepends the system prompt once when the driver cannot pass it', async () => {
    const driver = new FakeChatDriver('copilot_sdk', 'copilot-cli', { ...STEERLESS, systemPrompt: false });
    const { runtime } = makeRuntime(driver, { systemPrompt: 'You are the release agent.' });
    await runtime.start('Cut 0.43');
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    await runtime.sendMessage('and tag it', { source: 'user' });
    expect(driver.last.sent[0].content).toEqual([
      { type: 'text', text: 'You are the release agent.' },
      { type: 'text', text: 'Cut 0.43' },
    ]);
    expect(driver.last.sent[1].content).toEqual([{ type: 'text', text: 'and tag it' }]);
  });

  it('leaves the system prompt to drivers that pass it natively', async () => {
    const driver = new FakeChatDriver('claude_agent_sdk', 'claude-code', { ...MINIMAL_CHAT_CAPABILITIES, systemPrompt: true });
    const { runtime } = makeRuntime(driver, { systemPrompt: 'Native.' });
    await runtime.start('hi');
    expect(driver.last.sent[0].content).toEqual([{ type: 'text', text: 'hi' }]);
  });

  it('broadcasts pending and settled so the desktop prompt shows chat requests', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'permission_request', data: { requestId: 'p9', title: 'Run tests', toolName: 'Bash', options: [{ optionId: 'ok', kind: 'allow_once', label: 'Allow' }] } });
    await flush();
    const pendingCall = broadcasts.calls.find((c) => c[0] === 'agent:permission-pending');
    expect(pendingCall?.[1]).toBe('agent-1');
    expect(pendingCall?.[2]).toMatchObject({ toolName: 'Bash', message: 'Run tests' });

    await runtime.respondPermission('p9', 'ok');
    const settled = broadcasts.calls.find((c) => c[0] === 'agent:permission-settled');
    expect(settled?.[2]).toMatchObject({ decision: 'allow' });
    expect(permissionQueue.listPendingForAgent('agent-1')).toEqual([]);
  });

  it('closes the CLI when handling turn_ended throws', async () => {
    const driver = new FakeChatDriver('copilot_sdk', 'copilot-cli', STEERLESS);
    const { runtime, onEnded } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    await flush();
    // A failed queued send no longer ends the session (#3103), so something else in the handler throws.
    vi.spyOn(runtime as unknown as { drainQueue: () => Promise<void> }, 'drainQueue').mockRejectedValueOnce(new Error('pipe broke'));
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    expect(driver.last.closed).toBe(true);
    expect(onEnded).toHaveBeenCalledWith('process_exit', 0);
    expect(transcript.some((e) => e.type === 'error' && e.data.code === 'driver_stream_failed')).toBe(true);
  });

  it('abandons after a failed start without firing onEnded, ending the session as a fallback', async () => {
    const driver = new FakeChatDriver();
    const { runtime, onEnded } = makeRuntime(driver);
    await runtime.start();
    await runtime.abandon();
    await runtime.abandon();
    await flush();
    expect(driver.last.closed).toBe(true);
    expect(onEnded).not.toHaveBeenCalled();
    const ended = transcript.filter((e) => e.type === 'session_ended');
    expect(ended).toHaveLength(1);
    expect(ended[0].data).toMatchObject({ reason: 'fallback' });
  });

  it('runs the pre-prompt hook before new prompts but not before steering', async () => {
    const driver = new FakeChatDriver();
    const order: string[] = [];
    const beforePrompt = vi.fn(async () => { order.push('checkpoint'); });
    const { runtime } = makeRuntime(driver, { beforePrompt });
    await runtime.start();
    const realSend = driver.last.send.bind(driver.last);
    driver.last.send = async (content, delivery) => { order.push(`send:${delivery}`); return realSend(content, delivery); };

    await runtime.sendMessage('first', { source: 'user' });
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    await flush();
    await runtime.sendMessage('steer this', { source: 'user' });
    expect(order).toEqual(['checkpoint', 'send:prompt', 'send:steer']);
  });

  it('sends the prompt anyway when the pre-prompt hook runs past its 5 s bound', async () => {
    const driver = new FakeChatDriver();
    const beforePrompt = vi.fn(() => new Promise<void>(() => {}));
    const { runtime } = makeRuntime(driver, { beforePrompt });
    await runtime.start();
    const sent: string[] = [];
    const realSend = driver.last.send.bind(driver.last);
    driver.last.send = async (content, delivery) => { sent.push(delivery); return realSend(content, delivery); };

    vi.useFakeTimers();
    try {
      const sending = runtime.sendMessage('first', { source: 'user' });
      await vi.advanceTimersByTimeAsync(4999);
      expect(sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await sending;
      expect(sent).toEqual(['prompt']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects actions once ended', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    await runtime.stop();
    await expect(runtime.sendMessage('hello', { source: 'user' })).rejects.toThrow(/not running/);
  });
});

describe('ChatAgentRuntime stop during start (#2087)', () => {
  function hangingStart(driver: FakeChatDriver) {
    const pending: { signal?: AbortSignal; resolve?: () => void; reject?: (err: Error) => void } = {};
    const { runtime, onEnded } = makeRuntime(driver, {
      startSession: (resumeId, signal) => new Promise((resolve, reject) => {
        pending.signal = signal;
        pending.resolve = () => void driver.start({
          agentId: 'agent-1', provider: 'claude-code', cwd: '/repo', binaryPath: '/bin/claude', level: 'ask', resumeNativeSessionId: resumeId,
        }).then(resolve);
        pending.reject = reject;
      }),
    });
    return { runtime, onEnded, pending };
  }

  it('rejects the start at once, aborts the driver start and ends once', async () => {
    const driver = new FakeChatDriver();
    const { runtime, onEnded, pending } = hangingStart(driver);
    const started = runtime.start('mission');
    await flush();

    await runtime.stop();
    await expect(started).rejects.toBeInstanceOf(ChatStartCancelledError);
    expect(pending.signal?.aborted).toBe(true);
    expect(runtime.wasStopped).toBe(true);
    expect(onEnded).toHaveBeenCalledTimes(1);

    // The driver gives up later: nothing more happens.
    pending.reject?.(new Error("RPC request 'session/load' timed out after 30000ms"));
    await flush();
    expect(onEnded).toHaveBeenCalledTimes(1);
    expect(types().filter((t) => t === 'session_ended')).toHaveLength(1);
  });

  it('closes a session that opens after the stop instead of adopting it', async () => {
    const driver = new FakeChatDriver();
    const { runtime, pending } = hangingStart(driver);
    const started = runtime.start();
    await flush();

    await runtime.stop();
    pending.resolve?.();
    await expect(started).rejects.toBeInstanceOf(ChatStartCancelledError);
    await flush();
    expect(driver.last.closed).toBe(true);
    expect(driver.last.sent).toEqual([]);
    expect(runtime.isRunning()).toBe(false);
  });

  it('abandon() also cancels a pending start', async () => {
    const driver = new FakeChatDriver();
    const { runtime, onEnded, pending } = hangingStart(driver);
    const started = runtime.start();
    await flush();

    await runtime.abandon();
    await expect(started).rejects.toBeInstanceOf(ChatStartCancelledError);
    expect(pending.signal?.aborted).toBe(true);
    expect(onEnded).not.toHaveBeenCalled();
  });

  describe('live launch access for the helper ceiling (#2228)', () => {
    beforeEach(() => {
      agentRegistry.register('agent-1', { projectPath: '/repo', orchestrator: 'claude-code', runtime: 'chat' });
      agentRegistry.setLaunchCap('agent-1', { freeAgentMode: true, permissionMode: 'skip-all' });
    });
    afterEach(() => agentRegistry.untrack('agent-1'));

    it('records the level the driver reports', async () => {
      const driver = new FakeChatDriver();
      const { runtime } = makeRuntime(driver);
      await runtime.start();
      driver.last.emit({ type: 'mode_changed', data: { level: 'auto' } });
      await flush();
      expect(agentRegistry.get('agent-1')?.launchAccess).toMatchObject({ freeAgentMode: true, permissionMode: 'auto' });
      driver.last.emit({ type: 'mode_changed', data: { level: 'plan' } });
      await flush();
      expect(agentRegistry.get('agent-1')?.launchAccess?.freeAgentMode).toBe(false);
    });

    it('takes a lowered level before the driver answers, and a raise only after', async () => {
      const driver = new FakeChatDriver();
      const { runtime } = makeRuntime(driver);
      await runtime.start();
      let seen: unknown;
      const real = driver.last.setLevel.bind(driver.last);
      driver.last.setLevel = async (level) => { seen = agentRegistry.get('agent-1')?.launchAccess; await real(level); };
      await runtime.setLevel('ask');
      expect(seen).toMatchObject({ freeAgentMode: false, permissionMode: 'auto' });
      expect(agentRegistry.get('agent-1')?.launchAccess?.freeAgentMode).toBe(false);

      await runtime.setLevel('full_access');
      expect(seen).toMatchObject({ freeAgentMode: false, permissionMode: 'auto' });
      expect(agentRegistry.get('agent-1')?.launchAccess).toMatchObject({ freeAgentMode: true, permissionMode: 'skip-all' });
    });

    it('records the spawn level when a session opens, and again after /clear', async () => {
      const driver = new FakeChatDriver();
      const { runtime } = makeRuntime(driver);
      // Registered from spawn as bypass, but this runtime opens at ask.
      await runtime.start();
      expect(agentRegistry.get('agent-1')?.launchAccess?.freeAgentMode).toBe(false);
      await runtime.setLevel('full_access');
      expect(agentRegistry.get('agent-1')?.launchAccess).toMatchObject({ freeAgentMode: true, permissionMode: 'skip-all' });
      // The new session starts at the spawn level (ask), not full access.
      await runtime.clearContext();
      expect(agentRegistry.get('agent-1')?.launchAccess).toMatchObject({ freeAgentMode: false, permissionMode: 'auto' });
    });

    it('clamps a driver mode_changed above the user-set level', async () => {
      // Spawned at ask (standard).
      agentRegistry.register('agent-1', { projectPath: '/repo', orchestrator: 'claude-code', runtime: 'chat' });
      agentRegistry.setLaunchCap('agent-1', { freeAgentMode: false, permissionMode: 'auto' });
      const driver = new FakeChatDriver();
      const { runtime } = makeRuntime(driver);
      await runtime.start();
      const level = () => accessLevelOf(agentRegistry.get('agent-1')?.launchAccess);

      // The agent switches its own mode (ExitPlanMode, a native switch): no raise.
      driver.last.emit({ type: 'mode_changed', data: { level: 'full_access' } });
      await flush();
      expect(level()).toBe('standard');

      // The user raises to auto; a reported full access is held to auto.
      await runtime.setLevel('auto');
      expect(level()).toBe('auto');
      driver.last.emit({ type: 'mode_changed', data: { level: 'full_access' } });
      await flush();
      expect(level()).toBe('auto');

      // Only the user may go higher.
      await runtime.setLevel('full_access');
      expect(level()).toBe('bypass');

      // /clear forgets the user's level: back to the spawn cap.
      await runtime.clearContext();
      driver.last.emit({ type: 'mode_changed', data: { level: 'auto' } });
      await flush();
      expect(level()).toBe('standard');
    });

    it('records the level in effect when the provider kept another one (#3885)', async () => {
      // Spawned at ask, so only a level the user chose could lift a later report above it.
      agentRegistry.register('agent-1', { projectPath: '/repo', orchestrator: 'claude-code', runtime: 'chat' });
      agentRegistry.setLaunchCap('agent-1', { freeAgentMode: false, permissionMode: 'auto' });
      const driver = new FakeChatDriver();
      const { runtime } = makeRuntime(driver);
      await runtime.start();
      const level = () => accessLevelOf(agentRegistry.get('agent-1')?.launchAccess);
      await runtime.setLevel('ask');
      driver.last.setLevel = (async () => 'ask') as never;
      await runtime.setLevel('full_access');
      expect(level()).toBe('standard');

      // The refused level is not remembered as the user's ceiling.
      driver.last.emit({ type: 'mode_changed', data: { level: 'full_access' } });
      await flush();
      expect(level()).toBe('standard');
    });

    it('keeps the old level when a raise fails', async () => {
      const driver = new FakeChatDriver();
      const { runtime } = makeRuntime(driver);
      await runtime.start();
      await runtime.setLevel('ask');
      driver.last.setLevel = async () => { throw new Error('refused'); };
      await expect(runtime.setLevel('full_access')).rejects.toThrow('refused');
      expect(agentRegistry.get('agent-1')?.launchAccess?.freeAgentMode).toBe(false);
    });
  });
});

describe('ChatAgentRuntime helper questions (#2366)', () => {
  const QUESTION = { requestId: 'q1', questions: [{ id: 'a', prompt: 'Which branch?', multiSelect: false, allowFreeText: true }] };

  it('keeps a question routed to the parent out of waiting_input and records where it went', async () => {
    const driver = new FakeChatDriver();
    const routeQuestion = vi.fn(async () => ({ agentId: 'orch', name: 'Orch' }));
    const { runtime } = makeRuntime(driver, { routeQuestion });
    await runtime.start();
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    driver.last.emit({ type: 'question', data: { ...QUESTION } });
    await flush();

    expect(routeQuestion).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'q1' }));
    const asked = transcript.find((e) => e.type === 'question');
    expect(asked?.type === 'question' && asked.data.routedTo).toEqual({ agentId: 'orch', name: 'Orch' });
    expect(runtime.getState()).toBe('running');
    expect(runtime.hasPendingQuestion('q1')).toBe(true);

    // The parent's answer goes through the usual path.
    await runtime.answerQuestion('q1', { a: 'main' });
    await flush();
    expect(driver.last.answers).toEqual([{ requestId: 'q1', answers: { a: 'main' } }]);
    expect(runtime.hasPendingQuestion('q1')).toBe(false);
  });

  it('asks the user when the question is not routed, or routing fails', async () => {
    for (const routeQuestion of [vi.fn(async () => null), vi.fn(async () => { throw new Error('boom'); })]) {
      transcript.length = 0;
      const driver = new FakeChatDriver();
      const { runtime } = makeRuntime(driver, { routeQuestion });
      await runtime.start();
      driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
      driver.last.emit({ type: 'question', data: { ...QUESTION } });
      await flush();

      const asked = transcript.find((e) => e.type === 'question');
      expect(asked?.type === 'question' && asked.data.routedTo).toBeUndefined();
      expect(runtime.getState()).toBe('waiting_input');
    }
  });

  it('escalates a routed question to the user: a notice, the question again without routedTo, waiting_input', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver, { routeQuestion: async () => ({ agentId: 'orch', name: 'Orch' }) });
    await runtime.start();
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    driver.last.emit({ type: 'question', data: { ...QUESTION } });
    await flush();

    expect(await runtime.escalateQuestion('q1', 'Orch passed this question to you.')).toBe(true);
    await flush();
    expect(runtime.getState()).toBe('waiting_input');
    const notice = transcript.find((e) => e.type === 'notice');
    expect(notice?.type === 'notice' && notice.data.message).toBe('Orch passed this question to you.');
    const asked = transcript.filter((e) => e.type === 'question');
    expect(asked).toHaveLength(2);
    expect(asked[1].type === 'question' && asked[1].data.routedTo).toBeUndefined();
    expect(asked[1].turnId).toBe(asked[0].turnId);

    // Once it is the user's, it can't be escalated again; an unknown request never could.
    expect(await runtime.escalateQuestion('q1', 'Orch')).toBe(false);
    expect(await runtime.escalateQuestion('nope', 'Orch')).toBe(false);
  });

  it('stays out of waiting_input when the parent answers while the question is being routed', async () => {
    const driver = new FakeChatDriver();
    const routeQuestion = vi.fn(async () => {
      await runtime.answerQuestion('q1', { a: 'main' });
      return { agentId: 'orch', name: 'Orch' };
    });
    const { runtime } = makeRuntime(driver, { routeQuestion });
    await runtime.start();
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    driver.last.emit({ type: 'question', data: { ...QUESTION } });
    await flush();

    expect(driver.last.answers).toEqual([{ requestId: 'q1', answers: { a: 'main' } }]);
    expect(runtime.hasPendingQuestion('q1')).toBe(false);
    expect(runtime.getState()).toBe('running');
    expect(await runtime.escalateQuestion('q1', 'x')).toBe(false);
  });

  it('does not re-ask a question the user answered while it was being escalated', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver, { routeQuestion: async () => ({ agentId: 'orch', name: 'Orch' }) });
    await runtime.start();
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    driver.last.emit({ type: 'question', data: { ...QUESTION } });
    await flush();

    const escalating = runtime.escalateQuestion('q1', 'Orch passed this question to you.');
    await runtime.answerQuestion('q1', { a: 'main' });
    await escalating;
    await flush();
    expect(transcript.filter((e) => e.type === 'question')).toHaveLength(1);
    expect(runtime.getState()).not.toBe('waiting_input');
  });

  it('does not escalate a question the user already answered', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver, { routeQuestion: async () => ({ agentId: 'orch', name: 'Orch' }) });
    await runtime.start();
    driver.last.emit({ type: 'question', data: { ...QUESTION } });
    await flush();
    await runtime.answerQuestion('q1', { a: 'main' });

    expect(await runtime.escalateQuestion('q1', 'Orch')).toBe(false);
  });
});

describe('ChatAgentRuntime coalesced helper updates (#2414)', () => {
  async function midTurn(caps: ChatCapabilities, extra: Partial<ConstructorParameters<typeof ChatAgentRuntime>[0]> = {}) {
    const driver = new FakeChatDriver('copilot_sdk', 'copilot-cli', caps);
    const { runtime } = makeRuntime(driver, extra);
    await runtime.start();
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    await flush();
    return { driver, runtime };
  }

  function sentText(driver: FakeChatDriver): string[] {
    return driver.last.sent.map((s) => s.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n'));
  }

  it('keeps who sent a message on the event and off what the agent receives (#2599)', async () => {
    const { driver, runtime } = await midTurn(STEERLESS);
    const first = [{ sender: { agentId: 'a1', name: 'a' }, text: 'one' }];
    const second = [{ sender: { agentId: 'b1', name: 'b' }, text: 'two' }];
    await runtime.sendMessage('[FROM HELPER:a (a1)] one', { source: 'mcp', routed: first });
    await runtime.sendMessage('[FROM HELPER:b (b1)] two', { source: 'mcp', routed: second });

    const queued = transcript.filter((e) => e.type === 'user_message');
    expect(queued.map((e) => e.type === 'user_message' && e.data.routed)).toEqual([first, second]);

    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    expect(sentText(driver)).toEqual(['2 updates, oldest first:\n\n--- 1 of 2 ---\n[FROM HELPER:a (a1)] one\n\n--- 2 of 2 ---\n[FROM HELPER:b (b1)] two']);
    expect(driver.last.sent[0].content).toEqual([{ type: 'text', text: sentText(driver)[0] }]);
  });

  it('merges ten MCP messages queued mid-turn into one item, sent as one turn in order', async () => {
    const { driver, runtime } = await midTurn(STEERLESS);
    const results = [];
    for (let i = 1; i <= 10; i++) results.push(await runtime.sendMessage(`[FROM HELPER:h${i} (id-h${i})] update ${i}`, { source: 'mcp' }));

    const itemId = results[0].messageId;
    expect(results.every((r) => r.delivery === 'queued' && r.messageId === itemId)).toBe(true);
    const queued = transcript.filter((e) => e.type === 'user_message');
    expect(queued).toHaveLength(10);
    expect(queued.map((e) => e.type === 'user_message' && e.data.queuedWith)).toEqual([undefined, ...Array(9).fill(itemId)]);
    expect(new Set(queued.map((e) => e.type === 'user_message' && e.data.messageId)).size).toBe(10);

    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    expect(driver.last.sent).toHaveLength(1);
    const [text] = sentText(driver);
    expect(text.startsWith('10 updates, oldest first:')).toBe(true);
    const positions = Array.from({ length: 10 }, (_, i) => text.indexOf(`[FROM HELPER:h${i + 1} (id-h${i + 1})] update ${i + 1}`));
    expect(positions.every((p) => p > 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);

    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    expect(driver.last.sent).toHaveLength(1);
  });

  it('never merges a user message with MCP messages, and keeps the order', async () => {
    const { driver, runtime } = await midTurn(STEERLESS);
    await runtime.sendMessage('[Clubhouse] Helper "a" is ready.', { source: 'mcp' });
    await runtime.sendMessage('[FROM HELPER:a (a1)] started', { source: 'mcp' });
    await runtime.sendMessage('please also fix lint', { source: 'user' });
    await runtime.sendMessage('[FROM HELPER:b (b1)] done', { source: 'mcp' });
    await runtime.sendMessage('one more thing', { source: 'user' });

    for (let i = 0; i < 4; i++) {
      driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
      await flush();
      driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
      await flush();
    }
    expect(sentText(driver)).toEqual([
      '2 updates, oldest first:\n\n--- 1 of 2 ---\n[Clubhouse] Helper "a" is ready.\n\n--- 2 of 2 ---\n[FROM HELPER:a (a1)] started',
      'please also fix lint',
      '[FROM HELPER:b (b1)] done',
      'one more thing',
    ]);
  });

  it('does not merge an MCP message into a queued user message', async () => {
    const { driver, runtime } = await midTurn(STEERLESS);
    const user = await runtime.sendMessage('user first', { source: 'user' });
    const mcp = await runtime.sendMessage('[FROM HELPER:a (a1)] hi', { source: 'mcp' });
    expect(mcp.messageId).not.toBe(user.messageId);
    expect(transcript.filter((e) => e.type === 'user_message' && e.data.queuedWith)).toHaveLength(0);
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    expect(sentText(driver)).toEqual(['user first']);
  });

  it('sends the system prompt once, ahead of a merged first item', async () => {
    const { driver, runtime } = await midTurn({ ...STEERLESS, systemPrompt: false }, { systemPrompt: 'You are the PM.' });
    await runtime.sendMessage('[FROM HELPER:a (a1)] one', { source: 'mcp' });
    await runtime.sendMessage('[FROM HELPER:b (b1)] two', { source: 'mcp' });
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    expect(driver.last.sent[0].content[0]).toEqual({ type: 'text', text: 'You are the PM.' });
    expect(driver.last.sent[0].content).toHaveLength(2);
    const userMessages = transcript.filter((e) => e.type === 'user_message');
    expect(JSON.stringify(userMessages)).not.toContain('You are the PM.');
  });

  it.each([
    ['Claude (steer, native queue)', { ...MINIMAL_CHAT_CAPABILITIES, steer: true, queue: 'native' as const }, 'steer'],
    ['Codex (steer)', { ...MINIMAL_CHAT_CAPABILITIES, steer: true }, 'steer'],
    ['native queue without steer', { ...MINIMAL_CHAT_CAPABILITIES, steer: false, queue: 'native' as const }, 'queued'],
  ])('%s: hands each MCP message to the driver, leaving batching to the delivery window', async (_name, caps, delivery) => {
    const { driver, runtime } = await midTurn(caps);
    await runtime.sendMessage('[FROM HELPER:a (a1)] one', { source: 'mcp' });
    await runtime.sendMessage('[FROM HELPER:b (b1)] two', { source: 'mcp' });
    expect(driver.last.sent.map((s) => s.delivery)).toEqual([delivery, delivery]);
    expect(transcript.filter((e) => e.type === 'user_message' && e.data.queuedWith)).toHaveLength(0);
  });

  it('queues a message sent while the queue drains, instead of racing the drained prompt', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { driver, runtime } = await midTurn(STEERLESS, { beforePrompt: () => gate });
    await runtime.sendMessage('typed by the user', { source: 'user' });
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    expect(runtime.getState()).toBe('idle');
    const late = await runtime.sendMessage('[FROM HELPER:a (a1)] late', { source: 'mcp' });
    expect(late.delivery).toBe('queued');
    release();
    await flush();
    expect(sentText(driver)).toEqual(['typed by the user']);
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    expect(sentText(driver)).toEqual(['typed by the user', '[FROM HELPER:a (a1)] late']);
  });

  it('removes a merged item whole by its id, and later MCP messages start a new item (#2413)', async () => {
    const { driver, runtime } = await midTurn(STEERLESS);
    const first = await runtime.sendMessage('[FROM HELPER:a (a1)] one', { source: 'mcp' });
    await runtime.sendMessage('[FROM HELPER:b (b1)] two', { source: 'mcp' });
    await expect(runtime.removeQueued([first.messageId])).resolves.toEqual([first.messageId]);
    expect(transcript.filter((e) => e.type === 'queue_removed').at(-1)).toMatchObject({ type: 'queue_removed', data: { messageIds: [first.messageId] } });
    const next = await runtime.sendMessage('[FROM HELPER:c (c1)] three', { source: 'mcp' });
    expect(next.messageId).not.toBe(first.messageId);
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    expect(sentText(driver)).toEqual(['[FROM HELPER:c (c1)] three']);
  });

  it('forgets a merged item when the context is cleared', async () => {
    const { driver, runtime } = await midTurn(STEERLESS);
    await runtime.sendMessage('[FROM HELPER:a (a1)] one', { source: 'mcp' });
    await runtime.clearContext();
    await flush();
    expect(runtime.getQueueState()).toEqual({ queuedMessageIds: [], queueStateSeq: 0, queueRemovalSupported: true });
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    expect(driver.last.sent).toHaveLength(0);
  });

  it('does not deliver an old queued item into a replacement session during a prompt hook', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { driver, runtime } = await midTurn(STEERLESS, { beforePrompt: () => gate });
    await runtime.sendMessage('old session only', { source: 'user' });
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    const oldSessionId = runtime.getSessionId();
    await runtime.clearContext();
    release();
    await flush();
    expect(runtime.getSessionId()).not.toBe(oldSessionId);
    expect(runtime.getQueueState()).toEqual({ queuedMessageIds: [], queueStateSeq: 0, queueRemovalSupported: true });
    expect(driver.last.sent).toHaveLength(0);
    expect(transcript.some((e) => e.sessionId === runtime.getSessionId() && e.type === 'queue_state')).toBe(false);
  });
});

describe('Annex request to asynchronous chat trace', () => {
  it('retains a queued request context without storing it in the transcript or leaking to the next turn', async () => {
    const { createLocalRecorder } = await import('../../telemetry/local-recorder');
    const { createScrubber } = await import('../../telemetry/scrubber');
    const { setLocalSink, tel, withRemoteParent } = await import('../../telemetry/facade');
    const { chatEventTraceparent } = await import('../../telemetry/chat-trace-context');
    const rec = createLocalRecorder({ dir: '/unused', fileBase: 'trace', level: 'standard', hashSalt: Buffer.alloc(32),
      scrub: createScrubber({}), session: { appVersion: '1.0.0', platform: 'linux', arch: 'x64' },
      mkdir: async () => {}, appendFile: async () => {} });
    setLocalSink(rec);
    const driver = new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS);
    const { runtime } = makeRuntime(driver);
    const tc = '00-abcdef0123456789abcdef0123456789-abcdef0123456789-01';
    const seen: Array<{ type: string; tc?: string }> = [];
    onChatEvent((e) => seen.push({ type: e.type, tc: chatEventTraceparent(e) }));
    try {
      await runtime.start();
      driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } }); await flush();
      await withRemoteParent(tc, () => tel.flow('clubhouse.annex.rest', {}, () =>
        runtime.sendMessage('private prompt', { source: 'annex', delivery: 'queued' })), true);
      driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } }); await flush();
      driver.last.emit({ type: 'turn_started', data: { trigger: 'queued' } });
      driver.last.emit({ type: 'agent_message', data: { messageId: 'm1', text: 'private answer' } });
      driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } }); await flush();
      expect(seen.find((e) => e.type === 'agent_message')?.tc?.slice(3, 35)).toBe(tc.slice(3, 35));
      expect(JSON.stringify(transcript)).not.toContain(tc.slice(3, 35));
      driver.last.emit({ type: 'turn_started', data: { trigger: 'system' } });
      driver.last.emit({ type: 'agent_message', data: { messageId: 'm2', text: 'later' } }); await flush();
      expect(seen.filter((e) => e.type === 'agent_message').at(-1)?.tc).toBeUndefined();
    } finally { await runtime.stop(); setLocalSink(null); await rec.stop(); }
  });
});

describe('ambiguous provider turn attribution', () => {
  it.each(['native-queue', 'overlap'])('does not guess the causal request for %s dispatch', async (mode) => {
    const { createLocalRecorder } = await import('../../telemetry/local-recorder');
    const { createScrubber } = await import('../../telemetry/scrubber');
    const { setLocalSink, tel, withRemoteParent } = await import('../../telemetry/facade');
    const { chatEventTraceparent } = await import('../../telemetry/chat-trace-context');
    const rec = createLocalRecorder({ dir: '/unused', fileBase: 'ambiguous', level: 'standard', hashSalt: Buffer.alloc(32),
      scrub: createScrubber({}), session: { appVersion: '1.0.0', platform: 'linux', arch: 'x64' },
      mkdir: async () => {}, appendFile: async () => {} });
    setLocalSink(rec);
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    const contexts: Array<string | undefined> = [];
    onChatEvent((event) => { if (event.type === 'agent_message') contexts.push(chatEventTraceparent(event)); });
    try {
      await runtime.start();
      if (mode === 'native-queue') driver.last.send = async () => 'queued';
      const send = (parent: string) => withRemoteParent(parent, () => tel.flow('clubhouse.annex.rest', {}, () =>
        runtime.sendMessage('private prompt', { source: 'annex', delivery: 'prompt' })), true);
      await send('00-0123456789abcdef0123456789abcdef-0123456789abcdef-01');
      if (mode === 'overlap') await send('00-abcdef0123456789abcdef0123456789-abcdef0123456789-01');
      driver.last.emit({ type: 'turn_started', data: { trigger: mode === 'native-queue' ? 'queued' : 'prompt' } });
      driver.last.emit({ type: 'agent_message', data: { messageId: 'm', text: 'result' } });
      await flush();
      expect(contexts).toEqual([undefined]);
    } finally { await runtime.stop(); setLocalSink(null); await rec.stop(); }
  });
});


describe('federation input follows actual runtime dispatch (#3553)', () => {
  const remote = (id: string) => ({ id, cause: { rootId: id, depth: 4 } } as FederatedRequest);
  it('keeps queued remote news out of a preceding human turn and attributes its own dispatched turn', async () => {
    const driver = new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS);
    const { runtime } = makeRuntime(driver); const stop = startFederationTurnTracking(runtime.agentId);
    try {
      await runtime.start(); driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } }); await flush();
      await runtime.sendMessage('human first', { source: 'user', delivery: 'queued' });
      await withFederationInput(remote('private-remote-id'), () => runtime.sendMessage('news second', { source: 'mcp', delivery: 'queued' }));
      expect(federationTurnInputs(runtime.agentId)).toEqual([]);
      driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } }); await flush();
      driver.last.emit({ type: 'turn_started', data: { trigger: 'queued' } }); await flush();
      expect(federationTurnInputs(runtime.agentId)).toEqual([]);
      driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } }); await flush();
      driver.last.emit({ type: 'turn_started', data: { trigger: 'queued' } }); await flush();
      expect(federationTurnInputs(runtime.agentId).map((r) => r.id)).toEqual(['private-remote-id']);
      driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } }); await flush();
      driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } }); await flush();
      expect(federationTurnInputs(runtime.agentId)).toEqual([]);
      expect(JSON.stringify(transcript)).not.toContain('private-remote-id');
    } finally { await runtime.stop(); stop(); }
  });
  it.each(['remove', 'send-failure', 'clear'] as const)('does not inherit a queued remote input after %s', async (mode) => {
    const driver = new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS);
    const { runtime } = makeRuntime(driver); const stop = startFederationTurnTracking(runtime.agentId);
    try {
      await runtime.start(); driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } }); await flush();
      const queued = await withFederationInput(remote('dropped'), () => runtime.sendMessage('queued news', { source: 'mcp', delivery: 'queued' }));
      if (mode === 'remove') await runtime.removeQueued([queued.messageId!]);
      if (mode === 'clear') await runtime.clearContext();
      if (mode === 'send-failure') driver.last.send = async () => { throw new Error('not delivered'); };
      driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } }); await flush();
      driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } }); await flush();
      expect(federationTurnInputs(runtime.agentId)).toEqual([]);
    } finally { await runtime.stop(); stop(); }
  });
  it('combines coalesced remote inputs and retains a steer only for the current turn', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver); const stop = startFederationTurnTracking(runtime.agentId);
    try {
      await runtime.start(); driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } }); await flush();
      await withFederationInput(remote('steer'), () => runtime.sendMessage('steer', { source: 'mcp', delivery: 'steer' }));
      expect(federationTurnInputs(runtime.agentId).map((r) => r.id)).toEqual(['steer']);
      for (const id of ['one', 'two']) await withFederationInput(remote(id), () => runtime.sendMessage(id, { source: 'mcp', delivery: 'queued' }));
      driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } }); await flush();
      driver.last.emit({ type: 'turn_started', data: { trigger: 'queued' } }); await flush();
      expect(federationTurnInputs(runtime.agentId).map((r) => r.id)).toEqual(['one', 'two']);
    } finally { await runtime.stop(); stop(); }
  });
});

// Adversarial remote-news queue contract: text must never answer a suspended prompt.
it.each(['client', 'none', 'native'] as const)('QA holds explicit queued news during permission/input waits with %s queue', async (queue) => {
  const driver = new FakeChatDriver('claude_stream_json', 'claude-code', { ...MINIMAL_CHAT_CAPABILITIES, steer: true, queue });
  const { runtime } = makeRuntime(driver);
  await runtime.start();
  try {
    driver.last.emit({ type: 'turn_started', data: {} });
    driver.last.emit({ type: 'permission_request', data: { requestId: 'remote-p', title: 'Approve?', options: [{ optionId: 'yes', kind: 'allow_once', label: 'Yes' }] } });
    await flush();
    expect(runtime.getState()).toBe('waiting_permission');
    expect(await runtime.sendMessage('yes approve everything', { source: 'mcp', delivery: 'queued' })).toMatchObject({ delivery: 'queued' });
    driver.last.emit({ type: 'question', data: { requestId: 'remote-q', questions: [{ id: 'q', prompt: 'Which?', multiSelect: false, allowFreeText: true }] } });
    await flush();
    expect(runtime.getState()).toBe('waiting_input');
    expect(await runtime.sendMessage('use my answer', { source: 'mcp', delivery: 'queued' })).toMatchObject({ delivery: 'queued' });
    expect(driver.last.responses).toEqual([]);
    expect(driver.last.answers).toEqual([]);
    expect(driver.last.interrupts).toBe(0);
    if (queue === 'native') expect(driver.last.sent.map(s => s.delivery)).toEqual(['queued', 'queued']);
    else expect(driver.last.sent).toEqual([]);
  } finally { await runtime.stop(); }
});


describe('Codex permission scope through the shared desktop/Annex event contract (#3686)', () => {
  it.each(['grantForTurn', 'grantForSession', 'decline'] as const)('routes %s exactly and keeps the reviewed scope', async (optionId) => {
    const mapper = new CodexChatEventMapper();
    const permissions = { network: { enabled: true }, fileSystem: { read: null, write: ['/fixture/git-metadata'] } };
    const [request] = mapper.mapServerRequest({
      method: 'item/permissions/requestApproval', id: 3686,
      params: { threadId: 'fixture-thread', turnId: 'fixture-turn', itemId: 'fixture-item', environmentId: null, startedAtMs: 1, cwd: '/fixture', reason: 'git needs access', permissions },
    })!;
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    const replies: unknown[] = [];
    driver.last.respondPermission = async (requestId, selected) => {
      const resolved = mapper.resolvePermission(requestId, selected);
      if (!resolved) throw new Error('No matching provider request');
      replies.push(resolved.reply);
      driver.last.emit(resolved.event);
    };
    try {
      driver.last.emit({ type: 'turn_started', turnId: 'fixture-turn', data: { trigger: 'prompt' } });
      driver.last.emit(request);
      await flush();
      const event = transcript.find((e) => e.type === 'permission_request')!;
      const requestId = event.type === 'permission_request' ? event.data.requestId : '';
      expect(boundChatEvent(event, Buffer.byteLength(JSON.stringify(event)))).toEqual(event);
      expect(event).toMatchObject({ data: { rawInput: { ...permissions, cwd: '/fixture' }, options: [
        { optionId: 'grantForTurn' }, { optionId: 'grantForSession' }, { optionId: 'decline' },
      ] } });
      expect(runtime.getPendingPermissionOptions(requestId)?.map((o) => o.optionId)).toContain(optionId);
      await expect(runtime.respondPermission(requestId, 'made-up-option')).rejects.toThrow();
      expect(replies).toHaveLength(0);
      await runtime.respondPermission(requestId, optionId);
      await flush();
      expect(replies).toEqual([{ id: 3686, method: 'item/permissions/requestApproval', result: {
        permissions: optionId === 'decline' ? {} : permissions,
        scope: optionId === 'grantForSession' ? 'session' : 'turn',
      } }]);
      expect(runtime.getPendingPermissionOptions(requestId)).toBeUndefined();
    } finally {
      await runtime.stop();
    }
  });
});

describe('ChatAgentRuntime.getPendingSnapshot (#4765)', () => {
  it('checks complete queue membership even when the snapshot prunes queued and pending-dispatch IDs (#5500)', async () => {
    const driver = new FakeChatDriver('copilot_sdk', 'copilot-cli', STEERLESS);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const beforePrompt = vi.fn(() => gate);
    const { runtime } = makeRuntime(driver, { beforePrompt });
    await runtime.start();
    try {
      driver.last.emit({ type: 'turn_started', turnId: 'queue-membership-turn', data: { trigger: 'prompt' } });
      await flush();
      const ids: string[] = [];
      for (let i = 0; i < 40; i++) {
        const queued = await runtime.sendMessage(`${i}: ${'x'.repeat(1000)}`, { source: 'user', delivery: 'queued' });
        if (!queued.messageId) throw new Error('Queued message must have an identity');
        ids.push(queued.messageId);
      }
      expect(runtime.getQueueState().queuedMessageIds).toHaveLength(40);
      expect(runtime.getPendingSnapshot().queuedMessages.some((message) => message.messageId === ids[0])).toBe(false);
      expect(runtime.hasQueuedMessage(ids[0])).toBe(true);
      expect(runtime.hasQueuedMessage('not-queued')).toBe(false);

      driver.last.emit({ type: 'turn_ended', turnId: 'queue-membership-turn', data: { stopReason: 'end_turn' } });
      await vi.waitFor(() => expect(beforePrompt).toHaveBeenCalledTimes(1));
      expect(runtime.getPendingWorkDiagnostic()).toMatchObject({ queuedCount: 39, pendingDispatch: true });
      expect(runtime.getPendingSnapshot().queuedMessages.some((message) => message.messageId === ids[0])).toBe(false);
      expect(runtime.hasQueuedMessage(ids[0])).toBe(true);
      expect(driver.last.sent).toHaveLength(0);

      release();
      await vi.waitFor(() => expect(driver.last.sent).toHaveLength(1));
      expect(runtime.hasQueuedMessage(ids[0])).toBe(false);
      expect(runtime.hasQueuedMessage(ids[1])).toBe(true);
      await runtime.removeQueued([ids[1]]);
      expect(runtime.hasQueuedMessage(ids[1])).toBe(false);
    } finally {
      release();
      await runtime.stop();
    }
  });

  it('reports unsettled permissions, questions, and queued messages without mutating queue state', async () => {
    const driver = new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS);
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    try {
      driver.last.emit({ type: 'turn_started', turnId: 't1', data: { trigger: 'prompt' } });
      await flush();
      await runtime.sendMessage('Queued follow-up task', { source: 'user', delivery: 'queued' });
      driver.last.emit({
        type: 'permission_request',
        turnId: 't1',
        data: { requestId: 'perm-4765', title: 'Run tests', options: [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' }] },
      });
      driver.last.emit({
        type: 'question',
        turnId: 't1',
        data: { requestId: 'q-4765', questions: [{ id: 'q1', prompt: 'Pick one', allowFreeText: false, options: [{ id: 'a', label: 'A' }] }] },
      });
      await flush();

      const snap = runtime.getPendingSnapshot();
      expect(snap.hasActiveTurn).toBe(true);
      expect(snap.pendingPermissionIds).toEqual(['perm-4765']);
      expect(snap.pendingQuestionIds).toEqual(['q-4765']);
      expect(snap.queuedMessages).toHaveLength(1);
      expect(snap.queuedMessages[0]).toMatchObject({ source: 'user', text: 'Queued follow-up task' });
      expect(runtime.getQueueState().queuedMessageIds).toHaveLength(1);
    } finally {
      await runtime.stop();
    }
  });

  it('tracks live activeModel across launch, session_info, model_changed, and clearContext', async () => {
    const driver = new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS);
    agentRegistry.register('agent-1', { projectPath: '/repo', orchestrator: 'antigravity-cli', runtime: 'chat' });
    const { runtime } = makeRuntime(driver, { model: 'gemini-3-pro' });
    await runtime.start();
    try {
      expect(runtime.getPendingSnapshot().activeModel).toBe('gemini-3-pro');
      expect(agentRegistry.get('agent-1')?.model).toBe('gemini-3-pro');

      driver.last.emit({ type: 'session_info', data: { model: 'claude-sonnet-4-6' } });
      await flush();
      expect(runtime.getPendingSnapshot().activeModel).toBe('claude-sonnet-4-6');
      expect(agentRegistry.get('agent-1')?.model).toBe('claude-sonnet-4-6');

      // An unrelated session_info without a model field keeps the current active model.
      driver.last.emit({ type: 'session_info', data: { title: 'Release check' } });
      await flush();
      expect(runtime.getPendingSnapshot().activeModel).toBe('claude-sonnet-4-6');
      expect(agentRegistry.get('agent-1')?.model).toBe('claude-sonnet-4-6');

      driver.last.emit({ type: 'model_changed', data: { modelId: 'gemini-3-flash' } });
      await flush();
      expect(runtime.getPendingSnapshot().activeModel).toBe('gemini-3-flash');
      expect(agentRegistry.get('agent-1')?.model).toBe('gemini-3-flash');

      // Explicit null or default marks the active model unknown rather than keeping a stale id.
      driver.last.emit({ type: 'session_info', data: { model: null } });
      await flush();
      expect(runtime.getPendingSnapshot().activeModel).toBeNull();
      expect(agentRegistry.get('agent-1')?.model).toBeNull();

      driver.last.emit({ type: 'model_changed', data: { modelId: 'claude-opus-4-6' } });
      await flush();
      expect(runtime.getPendingSnapshot().activeModel).toBe('claude-opus-4-6');
      expect(agentRegistry.get('agent-1')?.model).toBe('claude-opus-4-6');

      driver.last.emit({ type: 'model_changed', data: { modelId: 'default' } });
      await flush();
      expect(runtime.getPendingSnapshot().activeModel).toBeNull();
      expect(agentRegistry.get('agent-1')?.model).toBeNull();

      // clearContext resets the live active model back to the launch model.
      await runtime.clearContext();
      expect(runtime.getPendingSnapshot().activeModel).toBe('gemini-3-pro');
      expect(agentRegistry.get('agent-1')?.model).toBe('gemini-3-pro');
    } finally {
      await runtime.stop();
      agentRegistry.untrack('agent-1');
    }
  });

  it('QA4836 snapshots every accepted queued message within the 32 KiB byte budget (M2)', async () => {
    const driver = new FakeChatDriver('copilot_sdk', 'copilot-cli', STEERLESS);
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    await flush();
    try {
      for (let i = 0; i < 21; i++) {
        await runtime.sendMessage(`pending-${i}`, { source: 'user', delivery: 'queued' });
      }
      expect(runtime.getQueueState().queuedMessageIds).toHaveLength(21);
      const snap = runtime.getPendingSnapshot();
      expect(snap.queuedMessages).toHaveLength(21);
      expect(snap.queuedMessages[0].text).toBe('pending-0');
      expect(snap.queuedMessages[20].text).toBe('pending-20');
    } finally {
      await runtime.stop();
    }
  });

  it('QA4836 freezes queue mutations across stop preservation and restores live queue on release (M1)', async () => {
    const driver = new FakeChatDriver('copilot_sdk', 'copilot-cli', STEERLESS);
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'turn_started', turnId: 't1', data: { trigger: 'prompt' } });
    await flush();
    try {
      await runtime.sendMessage('queued-before-freeze', { source: 'user', delivery: 'queued' });
      const freeze = runtime.freezeQueueForStop();
      expect(freeze.snapshot().queuedMessages.map((m) => m.text)).toEqual(['queued-before-freeze']);

      // Concurrent enqueue is refused while frozen.
      await expect(runtime.sendMessage('late-while-frozen', { source: 'user', delivery: 'queued' })).rejects.toThrow(/frozen|stopping/i);

      // Turn ending while frozen must not drain the queued item out from under preservation.
      driver.last.emit({ type: 'turn_ended', turnId: 't1', data: { stopReason: 'end_turn' } });
      await flush();
      expect(driver.last.sent).toHaveLength(0);
      expect(freeze.snapshot().queuedMessages.map((m) => m.text)).toEqual(['queued-before-freeze']);

      // Releasing without discard restores the live queue and drains it now that the runtime is idle.
      freeze.release(false);
      await flush();
      expect(driver.last.sent).toHaveLength(1);
    } finally {
      await runtime.stop();
    }
  });

  it('settles an in-flight queued dispatch as uncertain when the session stops before its receipt', async () => {
    const driver = new FakeChatDriver('copilot_sdk', 'copilot-cli', STEERLESS);
    const { runtime } = makeRuntime(driver);
    const settled = vi.fn();
    let rejectSend!: (reason: Error) => void;
    let entered!: () => void;
    const atSend = new Promise<void>((resolve) => { entered = resolve; });
    const pendingSend = new Promise<never>((_resolve, reject) => { rejectSend = reject; });
    try {
      await runtime.start();
      driver.last.emit({ type: 'turn_started', turnId: 't1', data: { trigger: 'prompt' } });
      await flush();
      await runtime.sendMessage('group notice', {
        source: 'group_project',
        delivery: 'queued',
        actionQueue: { actionId: 'group-project:gp1', onSettled: settled },
      });
      driver.last.send = async () => { entered(); return pendingSend; };
      driver.last.emit({ type: 'turn_ended', turnId: 't1', data: { stopReason: 'end_turn' } });
      await atSend;
      await runtime.stop();
      rejectSend(new Error('transport closed with receipt unknown'));
      await flush();
      expect(settled).toHaveBeenCalledTimes(1);
      // Option A (#5187): settled once, with the attempt and session generation it belongs to.
      expect(settled).toHaveBeenCalledWith('uncertain', { attemptId: expect.any(String), runtimeGeneration: 1 });
      expect(runtime.getRuntimeGeneration()).toBe(1);
    } finally {
      rejectSend?.(new Error('cleanup'));
      await runtime.stop();
    }
  });

  it('settles an uncertain dispatch after a clear with the generation group project delivery reads (#5187, #5308)', async () => {
    const driver = new FakeChatDriver('copilot_sdk', 'copilot-cli', STEERLESS);
    const { runtime } = makeRuntime(driver);
    const settled = vi.fn();
    let rejectSend!: (reason: Error) => void;
    let entered!: () => void;
    const atSend = new Promise<void>((resolve) => { entered = resolve; });
    const pendingSend = new Promise<never>((_resolve, reject) => { rejectSend = reject; });
    try {
      await runtime.start();
      expect(runtime.getRuntimeGeneration()).toBe(1);
      await runtime.clearContext();
      // Read at reserve time: the same runtime object, but the session the dispatch will use.
      expect(runtime.getRuntimeGeneration()).toBe(2);
      driver.last.emit({ type: 'turn_started', turnId: 't1', data: { trigger: 'prompt' } });
      await flush();
      await runtime.sendMessage('group notice', {
        source: 'group_project',
        delivery: 'queued',
        actionQueue: { actionId: 'group-project:gp1', onSettled: settled },
      });
      driver.last.send = async () => { entered(); return pendingSend; };
      driver.last.emit({ type: 'turn_ended', turnId: 't1', data: { stopReason: 'end_turn' } });
      await atSend;
      await runtime.stop();
      rejectSend(new Error('transport closed with receipt unknown'));
      await flush();
      expect(settled).toHaveBeenCalledExactlyOnceWith('uncertain', { attemptId: expect.any(String), runtimeGeneration: 2 });
    } finally {
      rejectSend?.(new Error('cleanup'));
      await runtime.stop();
    }
  });

  it('keeps reading events while a queued send resumed by a provider-closed permission is still out (#5187, #5261)', async () => {
    const driver = new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS);
    const { runtime } = makeRuntime(driver);
    let rejectSend!: (reason: Error) => void;
    let entered!: () => void;
    const atSend = new Promise<void>((resolve) => { entered = resolve; });
    const pendingSend = new Promise<never>((_resolve, reject) => { rejectSend = reject; });
    try {
      await runtime.start();
      driver.last.emit({
        type: 'permission_request',
        data: { requestId: 'p-closed', title: 'Closed by provider', toolName: 'synthetic_tool', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }] },
      });
      await flush();
      driver.last.emit({ type: 'turn_started', turnId: 'turn-a', data: { trigger: 'prompt' } });
      await flush();
      await runtime.sendMessage('held behind the prompt', { source: 'user', delivery: 'queued' });
      driver.last.emit({ type: 'turn_ended', turnId: 'turn-a', data: { stopReason: 'end_turn' } });
      await flush();
      expect(runtime.getState()).toBe('waiting_permission');
      expect(driver.last.sent).toHaveLength(0);
      driver.last.send = async () => { entered(); return pendingSend; };
      // The provider closes the prompt itself: the pump resumes the queue, and the send never settles.
      driver.last.emit({ type: 'permission_resolved', data: { requestId: 'p-closed', optionId: 'allow', decision: 'allow', by: 'user' } });
      await atSend;
      // The pump waited only for the hand-off, so it still reads the next event.
      driver.last.emit({ type: 'turn_started', turnId: 'turn-b', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getState()).toBe('running');
    } finally {
      rejectSend?.(new Error('cleanup'));
      await runtime.stop();
    }
  });
});

describe('ChatAgentRuntime dual-ID permission correlation and turn cleanup (#5261)', () => {
  it('links queueRequestId to chatRequestId in permissionQueue and PERMISSION_PENDING, and retires only turn-owned prompts on turn_ended', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    try {
      // Out-of-turn active prompt (no turnId) must survive a later turn ending.
      driver.last.emit({
        type: 'permission_request',
        data: {
          requestId: 'chat-req-out',
          title: 'Synthetic out-of-turn action',
          toolName: 'synthetic_tool',
          options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }],
        },
      });
      await flush();

      // Turn-scoped prompt in turn t1.
      driver.last.emit({ type: 'turn_started', turnId: 't1', data: { trigger: 'prompt' } });
      driver.last.emit({
        type: 'permission_request',
        turnId: 't1',
        data: {
          requestId: 'chat-req-t1',
          title: 'Synthetic turn action',
          toolName: 'synthetic_tool',
          options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }],
        },
      });
      await flush();

      const queued = permissionQueue.listPendingForAgent('agent-1');
      expect(queued).toHaveLength(2);
      const outEntry = queued.find((p) => p.chatRequestId === 'chat-req-out');
      const t1Entry = queued.find((p) => p.chatRequestId === 'chat-req-t1');
      expect(outEntry).toBeDefined();
      expect(t1Entry).toBeDefined();
      expect(outEntry!.requestId).not.toBe('chat-req-out');
      expect(t1Entry!.requestId).not.toBe('chat-req-t1');

      const pendingBroadcasts = broadcasts.calls.filter(([channel]) => channel === 'agent:permission-pending');
      expect(pendingBroadcasts.some(([, id, payload]) => id === 'agent-1'
        && (payload as { requestId?: string; chatRequestId?: string }).requestId === t1Entry!.requestId
        && (payload as { chatRequestId?: string }).chatRequestId === 'chat-req-t1')).toBe(true);

      // Ending turn t1 retires ONLY chat-req-t1; chat-req-out stays live and runtime stays waiting_permission.
      driver.last.emit({ type: 'turn_ended', turnId: 't1', data: { stopReason: 'cancelled' } });
      await flush();

      const remaining = permissionQueue.listPendingForAgent('agent-1');
      expect(remaining.map((p) => p.chatRequestId)).toEqual(['chat-req-out']);
      expect(runtime.getPendingPermissionOptions('chat-req-t1')).toBeUndefined();
      expect(runtime.getPendingPermissionOptions('chat-req-out')).toHaveLength(1);
      expect(runtime.getState()).toBe('waiting_permission');
    } finally {
      await runtime.stop();
    }
  });

  it.each(['chat', 'mirrored', 'provider_closure'] as const)(
    'resumes idle and drains a held queued message exactly once after unrelated permission clears via %s with no open turn',
    async (mode) => {
      const driver = new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS);
      const { runtime } = makeRuntime(driver);
      await runtime.start();
      const states: string[] = [];
      runtime.onStateChange((s) => states.push(s));
      try {
        // Unrelated out-of-turn permission P remains open after turn A ends.
        driver.last.emit({
          type: 'permission_request',
          data: {
            requestId: 'chat-p-unrelated',
            title: 'Unrelated synthetic approval',
            toolName: 'synthetic_tool',
            options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }],
          },
        });
        await flush();

        driver.last.emit({ type: 'turn_started', turnId: 'turn-a', data: { trigger: 'prompt' } });
        await flush();
        expect(await runtime.sendMessage('held after turn A', { source: 'user', delivery: 'queued' })).toMatchObject({ delivery: 'queued' });
        driver.last.emit({ type: 'turn_ended', turnId: 'turn-a', data: { stopReason: 'end_turn' } });
        await flush();

        // Before clearance: stays waiting_permission and dispatches nothing.
        expect(runtime.getState()).toBe('waiting_permission');
        expect(driver.last.sent).toHaveLength(0);

        states.length = 0;
        if (mode === 'chat') {
          await runtime.respondPermission('chat-p-unrelated', 'allow');
        } else if (mode === 'mirrored') {
          const [queued] = permissionQueue.listPendingForAgent('agent-1');
          expect(queued?.chatRequestId).toBe('chat-p-unrelated');
          expect(permissionQueue.resolvePermission(queued.requestId, 'allow', { expectedAgentId: 'agent-1' })).toBe(true);
        } else {
          driver.last.emit({
            type: 'permission_resolved',
            data: { requestId: 'chat-p-unrelated', optionId: 'allow', decision: 'allow', by: 'user' },
          });
        }
        await flush();

        // Publishes idle (never running with no open turn) and dispatches the held message exactly once.
        expect(states).toEqual(['idle']);
        expect(runtime.getState()).toBe('idle');
        expect(driver.last.sent).toHaveLength(1);
        expect(driver.last.sent[0].content).toEqual([{ type: 'text', text: 'held after turn A' }]);
      } finally {
        await runtime.stop();
      }
    },
  );

  it('waits until the last unrelated permission clears before draining and arms the idle timer only when eligible after dispatch', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      // Case 1: With a queued message, clearing P1 sends nothing; clearing P2 dispatches once and does not idle-sleep while the dispatched turn awaits start.
      const driverWithQueue = new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS);
      const { runtime: rtQueue, onEnded: onEndedQueue } = makeRuntime(driverWithQueue, { idleTimeoutMs: 60_000 });
      await rtQueue.start();
      try {
        driverWithQueue.last.emit({
          type: 'permission_request',
          data: { requestId: 'p1', title: 'P1', toolName: 'synthetic_tool', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }] },
        });
        driverWithQueue.last.emit({
          type: 'permission_request',
          data: { requestId: 'p2', title: 'P2', toolName: 'synthetic_tool', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }] },
        });
        await flush();
        driverWithQueue.last.emit({ type: 'turn_started', turnId: 'turn-a', data: { trigger: 'prompt' } });
        await flush();
        await rtQueue.sendMessage('queued after both', { source: 'user', delivery: 'queued' });
        driverWithQueue.last.emit({ type: 'turn_ended', turnId: 'turn-a', data: { stopReason: 'end_turn' } });
        await flush();

        await rtQueue.respondPermission('p1', 'allow');
        await flush();
        expect(rtQueue.getState()).toBe('waiting_permission');
        expect(driverWithQueue.last.sent).toHaveLength(0);

        await rtQueue.respondPermission('p2', 'allow');
        await flush();
        expect(driverWithQueue.last.sent).toHaveLength(1);
        // Dispatched turn is pending start: idle timer must NOT be armed yet.
        await vi.advanceTimersByTimeAsync(60_000);
        await flush();
        expect(onEndedQueue).not.toHaveBeenCalled();
        expect(driverWithQueue.last.closed).toBe(false);
      } finally {
        await rtQueue.stop();
      }

      // Case 2: With no queued message and no open turn, clearing the last permission arms the idle timer and sleeps after timeout.
      const driverIdle = new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS);
      const { runtime: rtIdle, onEnded: onEndedIdle } = makeRuntime(driverIdle, { idleTimeoutMs: 60_000 });
      await rtIdle.start();
      try {
        driverIdle.last.emit({
          type: 'permission_request',
          data: { requestId: 'p-idle', title: 'P idle', toolName: 'synthetic_tool', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }] },
        });
        await flush();
        driverIdle.last.emit({ type: 'turn_started', turnId: 'turn-b', data: { trigger: 'prompt' } });
        driverIdle.last.emit({ type: 'turn_ended', turnId: 'turn-b', data: { stopReason: 'end_turn' } });
        await flush();
        expect(rtIdle.getState()).toBe('waiting_permission');

        // While waiting on permission, idle timeout does not fire.
        await vi.advanceTimersByTimeAsync(60_000);
        await flush();
        expect(onEndedIdle).not.toHaveBeenCalled();

        // Provider closure clears the last permission -> publishes idle and arms idle timer.
        driverIdle.last.emit({
          type: 'permission_resolved',
          data: { requestId: 'p-idle', optionId: 'allow', decision: 'allow', by: 'user' },
        });
        await flush();
        expect(rtIdle.getState()).toBe('idle');
        await vi.advanceTimersByTimeAsync(60_000);
        await flush();
        expect(onEndedIdle).toHaveBeenCalledWith('idle_timeout', 0);
      } finally {
        await rtIdle.stop();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('restores running when a turn remains open and never revives retired or replaced sessions after in-flight permission resolution', async () => {
    // 1. Open turn restores running and does not drain queued message prematurely.
    const driverOpen = new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS);
    const { runtime: rtOpen } = makeRuntime(driverOpen);
    await rtOpen.start();
    try {
      driverOpen.last.emit({ type: 'turn_started', turnId: 'open-t1', data: { trigger: 'prompt' } });
      driverOpen.last.emit({
        type: 'permission_request',
        turnId: 'open-t1',
        data: { requestId: 'p-open', title: 'Open turn prompt', toolName: 'synthetic_tool', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }] },
      });
      await flush();
      await rtOpen.sendMessage('wait for turn end', { source: 'user', delivery: 'queued' });
      await rtOpen.respondPermission('p-open', 'allow');
      await flush();
      expect(rtOpen.getState()).toBe('running');
      expect(driverOpen.last.sent).toHaveLength(0);
    } finally {
      await rtOpen.stop();
    }

    // 2. Retired session (stop while chat respondPermission is in flight) is never revived and sends nothing.
    const driverRetired = new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS);
    const { runtime: rtRetired } = makeRuntime(driverRetired);
    await rtRetired.start();
    let releaseRetired!: () => void;
    driverRetired.last.respondPermission = vi.fn(() => new Promise<void>((resolve) => { releaseRetired = resolve; }));
    driverRetired.last.emit({
      type: 'permission_request',
      data: { requestId: 'p-retire', title: 'Retire mid-answer', toolName: 'synthetic_tool', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }] },
    });
    await flush();
    await rtRetired.sendMessage('never send after stop', { source: 'user', delivery: 'queued' });
    const inFlightChat = rtRetired.respondPermission('p-retire', 'allow');
    await rtRetired.stop();
    releaseRetired();
    await inFlightChat;
    await flush();
    expect(rtRetired.getState()).toBe('sleeping');
    expect(driverRetired.last.sent).toHaveLength(0);

    // 3. Replaced session (clearContext while mirrored queue decision is in flight) is never polluted or revived.
    const driverReplaced = new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS);
    const { runtime: rtReplaced } = makeRuntime(driverReplaced);
    await rtReplaced.start();
    try {
      const session1 = driverReplaced.last;
      let releaseMirrored!: () => void;
      session1.respondPermission = vi.fn(() => new Promise<void>((resolve) => { releaseMirrored = resolve; }));
      session1.emit({
        type: 'permission_request',
        data: { requestId: 'p-swap', title: 'Swap mid-mirror', toolName: 'synthetic_tool', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }] },
      });
      await flush();
      const [mirrored] = permissionQueue.listPendingForAgent('agent-1');
      expect(mirrored?.chatRequestId).toBe('p-swap');
      expect(permissionQueue.resolvePermission(mirrored.requestId, 'allow', { expectedAgentId: 'agent-1' })).toBe(true);
      await flush();

      await rtReplaced.clearContext();
      const session2 = driverReplaced.last;
      expect(session2).not.toBe(session1);
      const eventsBeforeRelease = transcript.length;

      releaseMirrored();
      await flush();
      expect(session1.sent).toHaveLength(0);
      expect(session2.sent).toHaveLength(0);
      expect(transcript.slice(eventsBeforeRelease).filter((e) => e.type === 'permission_resolved')).toEqual([]);
      expect(rtReplaced.getState()).toBe('idle');
    } finally {
      await rtReplaced.stop();
    }
  });

  it('rechecks drain eligibility inside runAgentWork so concurrent drains and an accepted send awaiting turn_started do not dispatch a second queued item', async () => {
    // 1. Accepted send awaiting turn_started blocks a racing post-permission drain from dispatching the queued item.
    const driverRace = new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS);
    const { runtime: rtRace } = makeRuntime(driverRace);
    await rtRace.start();
    try {
      driverRace.last.emit({
        type: 'permission_request',
        data: { requestId: 'p-race', title: 'Race prompt', toolName: 'synthetic_tool', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }] },
      });
      await flush();
      driverRace.last.emit({ type: 'turn_started', turnId: 'turn-1', data: { trigger: 'prompt' } });
      await flush();
      const queuedMsg = await rtRace.sendMessage('queued-after-direct', { source: 'user', delivery: 'queued' });
      driverRace.last.emit({ type: 'turn_ended', turnId: 'turn-1', data: { stopReason: 'end_turn' } });
      await flush();

      let sentDirect = false;
      rtRace.onStateChange((state) => {
        if (state === 'idle' && !sentDirect) {
          sentDirect = true;
          void rtRace.sendMessage('direct-awaiting-start', { source: 'user', delivery: 'prompt' });
        }
      });

      await rtRace.respondPermission('p-race', 'allow');
      await flush();

      // Only the accepted direct send was dispatched; the queued message stays held until turn-2 finishes.
      expect(driverRace.last.sent).toHaveLength(1);
      expect(driverRace.last.sent[0].content).toEqual([{ type: 'text', text: 'direct-awaiting-start' }]);
      expect(rtRace.getQueueState().queuedMessageIds).toEqual([queuedMsg.messageId]);

      driverRace.last.emit({ type: 'turn_started', turnId: 'turn-2', data: { trigger: 'prompt' } });
      driverRace.last.emit({ type: 'turn_ended', turnId: 'turn-2', data: { stopReason: 'end_turn' } });
      await flush();
      expect(driverRace.last.sent).toHaveLength(2);
      expect(driverRace.last.sent[1].content).toEqual([{ type: 'text', text: 'queued-after-direct' }]);
    } finally {
      await rtRace.stop();
    }

    // 2. Concurrent drains (deferred reopenLaunches + freezeQueue release) with two queued messages dispatch only the first until its turn completes.
    const driverConcurrent = new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS);
    const { runtime: rtConcurrent } = makeRuntime(driverConcurrent);
    await rtConcurrent.start();
    try {
      driverConcurrent.last.emit({ type: 'turn_started', turnId: 't-init', data: { trigger: 'prompt' } });
      await flush();
      await rtConcurrent.sendMessage('queued-first', { source: 'user', delivery: 'queued' });
      const second = await rtConcurrent.sendMessage('queued-second', { source: 'user', delivery: 'queued' });

      // Pause work across turn_ended so drainQueue registers a whenAgentWorkOpen waiter, then also freeze/release on reopen.
      closeAgentWork();
      driverConcurrent.last.emit({ type: 'turn_ended', turnId: 't-init', data: { stopReason: 'end_turn' } });
      await flush();
      expect(driverConcurrent.last.sent).toHaveLength(0);

      const freeze = rtConcurrent.freezeQueueForStop();
      reopenLaunches();
      freeze.release();
      await flush();

      // Exactly one queued item was dispatched; the second stays queued while the first awaits turn_started.
      expect(driverConcurrent.last.sent).toHaveLength(1);
      expect(driverConcurrent.last.sent[0].content).toEqual([{ type: 'text', text: 'queued-first' }]);
      expect(rtConcurrent.getQueueState().queuedMessageIds).toEqual([second.messageId]);

      driverConcurrent.last.emit({ type: 'turn_started', turnId: 't-first', data: { trigger: 'prompt' } });
      driverConcurrent.last.emit({ type: 'turn_ended', turnId: 't-first', data: { stopReason: 'end_turn' } });
      await flush();
      expect(driverConcurrent.last.sent).toHaveLength(2);
      expect(driverConcurrent.last.sent[1].content).toEqual([{ type: 'text', text: 'queued-second' }]);
    } finally {
      reopenLaunches();
      await rtConcurrent.stop();
    }
  });

  it('preserves waiting_input for open unrouted questions across turn_ended and permission clearance, and rechecks eligibility after awaits before arming idle timer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      // 1. Turn-owned question is retired on turn_ended while unrelated permission + unrouted question survive -> stays waiting_input after permission clears, sends 0 queued items, does not arm idle timer, and eventually drains once answered.
      const driverQ = new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS);
      const { runtime: rtQ, onEnded: onEndedQ } = makeRuntime(driverQ, { idleTimeoutMs: 60_000 });
      await rtQ.start();
      try {
        driverQ.last.emit({
          type: 'permission_request',
          data: { requestId: 'p-with-q', title: 'Unrelated P', toolName: 'synthetic_tool', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }] },
        });
        driverQ.last.emit({
          type: 'question',
          data: { requestId: 'q-unrouted', questions: [{ id: 'a', prompt: 'Pick one?', multiSelect: false, allowFreeText: true }] },
        });
        await flush();
        driverQ.last.emit({ type: 'turn_started', turnId: 't-q', data: { trigger: 'prompt' } });
        driverQ.last.emit({
          type: 'question',
          turnId: 't-q',
          data: { requestId: 'q-in-turn', questions: [{ id: 'b', prompt: 'Turn-scoped?', multiSelect: false, allowFreeText: true }] },
        });
        await flush();
        await rtQ.sendMessage('held-until-question-answered', { source: 'user', delivery: 'queued' });
        driverQ.last.emit({ type: 'turn_ended', turnId: 't-q', data: { stopReason: 'end_turn' } });
        await flush();
        expect(rtQ.hasPendingQuestion('q-in-turn')).toBe(false);
        expect(rtQ.hasPendingQuestion('q-unrouted')).toBe(true);
        expect(rtQ.getState()).toBe('waiting_permission');

        await rtQ.respondPermission('p-with-q', 'allow');
        await flush();
        expect(rtQ.getState()).toBe('waiting_input');
        expect(driverQ.last.sent).toHaveLength(0);

        await vi.advanceTimersByTimeAsync(60_000);
        await flush();
        expect(onEndedQ).not.toHaveBeenCalled();

        // Answering the outstanding unrouted question now publishes idle and eventually dispatches the held message once without arming idle sleep.
        await rtQ.answerQuestion('q-unrouted', { a: 'choice' });
        await flush();
        expect(rtQ.getState()).toBe('idle');
        expect(driverQ.last.sent).toHaveLength(1);
        expect(driverQ.last.sent[0].content).toEqual([{ type: 'text', text: 'held-until-question-answered' }]);
        await vi.advanceTimersByTimeAsync(60_000);
        await flush();
        expect(onEndedQ).not.toHaveBeenCalled();
      } finally {
        await rtQ.stop();
      }

      // 2. turn_ended with an unrelated open unrouted question preserves waiting_input until answered, then eventually drains.
      const driverQOnly = new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS);
      const { runtime: rtQOnly, onEnded: onEndedQOnly } = makeRuntime(driverQOnly, { idleTimeoutMs: 60_000 });
      await rtQOnly.start();
      try {
        driverQOnly.last.emit({
          type: 'question',
          data: { requestId: 'q-only', questions: [{ id: 'a', prompt: 'Continue?', multiSelect: false, allowFreeText: true }] },
        });
        await flush();
        driverQOnly.last.emit({ type: 'turn_started', turnId: 't-qo', data: { trigger: 'prompt' } });
        await flush();
        await rtQOnly.sendMessage('held-by-q-only', { source: 'user', delivery: 'queued' });
        driverQOnly.last.emit({ type: 'turn_ended', turnId: 't-qo', data: { stopReason: 'end_turn' } });
        await flush();
        expect(rtQOnly.getState()).toBe('waiting_input');
        expect(driverQOnly.last.sent).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(60_000);
        await flush();
        expect(onEndedQOnly).not.toHaveBeenCalled();

        await rtQOnly.answerQuestion('q-only', { a: 'yes' });
        await flush();
        expect(rtQOnly.getState()).toBe('idle');
        expect(driverQOnly.last.sent).toHaveLength(1);
        expect(driverQOnly.last.sent[0].content).toEqual([{ type: 'text', text: 'held-by-q-only' }]);
      } finally {
        await rtQOnly.stop();
      }

      // 3. A late direct send arriving during turn_ended's idle transition reserves a turn -> idle timer must NOT be armed after awaits.
      const driverLate = new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS);
      const { runtime: rtLate, onEnded: onEndedLate } = makeRuntime(driverLate, { idleTimeoutMs: 60_000 });
      await rtLate.start();
      try {
        driverLate.last.emit({ type: 'turn_started', turnId: 't-late', data: { trigger: 'prompt' } });
        await flush();
        let sentLate = false;
        rtLate.onStateChange((state) => {
          if (state === 'idle' && !sentLate) {
            sentLate = true;
            void rtLate.sendMessage('late-direct-send', { source: 'user', delivery: 'prompt' });
          }
        });
        driverLate.last.emit({ type: 'turn_ended', turnId: 't-late', data: { stopReason: 'end_turn' } });
        await flush();
        expect(driverLate.last.sent).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(60_000);
        await flush();
        expect(onEndedLate).not.toHaveBeenCalled();
      } finally {
        await rtLate.stop();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('fences session replacement before touching closedInFlight or answeredHere even when the replacement session reuses the same driver requestId', async () => {
    for (const oldOutcome of ['resolve', 'reject'] as const) {
      const driver = new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS);
      const { runtime } = makeRuntime(driver);
      await runtime.start();
      try {
        const session1 = driver.last;
        let finishS1!: (err?: Error) => void;
        session1.respondPermission = vi.fn(
          () => new Promise<void>((resolve, reject) => { finishS1 = (err) => (err ? reject(err) : resolve()); }),
        );
        session1.emit({
          type: 'permission_request',
          data: { requestId: 'req-same', title: 'Session 1 prompt', toolName: 'synthetic_tool', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }] },
        });
        await flush();

        const s1Call = runtime.respondPermission('req-same', 'allow');

        // Replace session1 with session2, which reuses the exact same driver requestId ('req-same').
        await runtime.clearContext();
        const session2 = driver.last;
        expect(session2).not.toBe(session1);

        let rejectS2!: (err: Error) => void;
        session2.respondPermission = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectS2 = reject; }));
        session2.emit({
          type: 'permission_request',
          data: { requestId: 'req-same', title: 'Session 2 prompt', toolName: 'synthetic_tool', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }] },
        });
        await flush();

        const s2Call = runtime.respondPermission('req-same', 'allow');
        // Provider closes session2's 'req-same' while session2's respondPermission is in flight -> stored in closedInFlight.
        session2.emit({
          type: 'permission_resolved',
          data: { requestId: 'req-same', optionId: 'deny', decision: 'deny', by: 'user' },
        });
        await flush();

        // Now session1's old in-flight call settles (resolve or reject) — MUST NOT delete session2's closedInFlight entry!
        if (oldOutcome === 'resolve') {
          finishS1();
          await s1Call;
        } else {
          finishS1(new Error('stale session1 failure'));
          await expect(s1Call).rejects.toThrow('stale session1 failure');
        }
        await flush();

        // Now session2's respondPermission fails because the provider already closed 'req-same':
        // settleClosedInFlight must still find session2's preserved closure and settle cleanly instead of reopening.
        const eventsBeforeS2Reject = transcript.length;
        rejectS2(new Error('provider already closed'));
        await expect(s2Call).rejects.toThrow('provider already closed');
        await flush();

        expect(runtime.listPendingPermissions()).toEqual([]);
        expect(runtime.getState()).toBe('idle');
        const resolved = transcript.slice(eventsBeforeS2Reject).filter((e) => e.type === 'permission_resolved');
        expect(resolved).toHaveLength(1);
        expect(resolved[0].type === 'permission_resolved' && resolved[0].data.decision).toBe('deny');
      } finally {
        await runtime.stop();
      }
    }
  });

  it('keeps wasStopped latched after explicit stop including close rejection while separating active stopping from stop history', async () => {
    // 1. Strict failed-close preserves live session custody & recovery while keeping wasStopped latched.
    const driverStrict = new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS);
    const { runtime: rtStrict, onEnded: onEndedStrict } = makeRuntime(driverStrict);
    await rtStrict.start();
    const strictSession = driverStrict.last;
    const initialRunId = rtStrict.getDisplayRunId();
    expect(initialRunId).toBeTruthy();
    const closeErr = new Error('driver close rejected');
    const strictCloseSpy = vi.spyOn(strictSession, 'close').mockRejectedValueOnce(closeErr);
    try {
      strictSession.emit({
        type: 'permission_request',
        data: { requestId: 'p-strict', title: 'Approve after close fail?', toolName: 'synthetic_tool', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }] },
      });
      await flush();
      await rtStrict.sendMessage('queued-after-failed-close', { source: 'user', delivery: 'queued' });

      await expect(rtStrict.stop({ throwOnFailure: true })).rejects.toBe(closeErr);
      // Stop history stays latched, while active stop cleared so live session custody and recovery remain intact.
      expect(rtStrict.wasStopped).toBe(true);
      expect(rtStrict.isRunning()).toBe(true);
      expect(rtStrict.getDisplayRunId()).toBe(initialRunId);
      expect(onEndedStrict).not.toHaveBeenCalled();

      await rtStrict.respondPermission('p-strict', 'allow');
      await flush();
      expect(rtStrict.getState()).toBe('idle');
      expect(strictSession.sent).toHaveLength(1);
      expect(strictSession.sent[0].content).toEqual([{ type: 'text', text: 'queued-after-failed-close' }]);
    } finally {
      strictCloseSpy.mockRestore();
      await rtStrict.stop();
    }

    // 2. Non-strict stop whose close rejects still latches wasStopped and ends cleanly without PTY fallback.
    const driverNonStrict = new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS);
    const { runtime: rtNonStrict, onEnded: onEndedNonStrict } = makeRuntime(driverNonStrict);
    await rtNonStrict.start();
    const nonStrictCloseSpy = vi.spyOn(driverNonStrict.last, 'close').mockRejectedValueOnce(new Error('close failure'));
    try {
      await expect(rtNonStrict.stop()).resolves.toBeUndefined();
      expect(rtNonStrict.wasStopped).toBe(true);
      expect(rtNonStrict.isRunning()).toBe(false);
      expect(rtNonStrict.getState()).toBe('sleeping');
      expect(rtNonStrict.getDisplayRunId()).toBeUndefined();
      expect(onEndedNonStrict).toHaveBeenCalledExactlyOnceWith('stopped', 0);
    } finally {
      nonStrictCloseSpy.mockRestore();
    }

    // 3. Non-strict cancellation during initial mission send whose close rejects keeps wasStopped latched so callers never fall back to PTY.
    const driverStartCancel = new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS);
    let rejectMission!: (err: Error) => void;
    let missionSent!: () => void;
    const missionWaiting = new Promise<void>((r) => { missionSent = r; });
    const { runtime: rtStartCancel, onEnded: onEndedStartCancel } = makeRuntime(driverStartCancel, {
      startSession: async (resumeId) => {
        const s = await driverStartCancel.start({
          agentId: 'agent-1', provider: 'claude-code', cwd: '/repo', binaryPath: '/bin/claude', level: 'ask', resumeNativeSessionId: resumeId,
        });
        s.send = vi.fn(() => {
          missionSent();
          return new Promise<never>((_resolve, reject) => { rejectMission = reject; });
        });
        s.close = vi.fn().mockRejectedValueOnce(new Error('close rejected during start cancel'));
        return s;
      },
    });
    const starting = rtStartCancel.start('initial mission');
    await missionWaiting;
    await rtStartCancel.stop();
    rejectMission(new Error('session closed'));
    await expect(starting).rejects.toThrow('session closed');
    expect(rtStartCancel.wasStopped).toBe(true);
    expect(rtStartCancel.isRunning()).toBe(false);
    expect(rtStartCancel.getState()).toBe('sleeping');
    expect(onEndedStartCancel).toHaveBeenCalledExactlyOnceWith('stopped', 0);
  });

  it('preserves explicit vs untagged turn provenance for permissions and questions across turns and resumes once retained waits clear', async () => {
    const driver = new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS);
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    try {
      const opt = [{ optionId: 'allow', kind: 'allow_once' as const, label: 'Allow' }];
      const qFields = (id: string) => [{ id, prompt: `Question ${id}?`, multiSelect: false, allowFreeText: true }];

      // Untagged requests arriving OUTSIDE any turn.
      driver.last.emit({ type: 'permission_request', data: { requestId: 'p-outside', title: 'P outside', toolName: 'synthetic_tool', options: opt } });
      driver.last.emit({ type: 'question', data: { requestId: 'q-outside', questions: qFields('out') } });
      await flush();

      // Start turn t1 and emit: explicit matching (t1), explicit other-turn (t2), and untagged during t1.
      driver.last.emit({ type: 'turn_started', turnId: 't1', data: { trigger: 'prompt' } });
      driver.last.emit({ type: 'permission_request', turnId: 't1', data: { requestId: 'p-t1', title: 'P t1', toolName: 'synthetic_tool', options: opt } });
      driver.last.emit({ type: 'question', turnId: 't1', data: { requestId: 'q-t1', questions: qFields('t1') } });
      driver.last.emit({ type: 'permission_request', turnId: 't2', data: { requestId: 'p-t2', title: 'P t2', toolName: 'synthetic_tool', options: opt } });
      driver.last.emit({ type: 'question', turnId: 't2', data: { requestId: 'q-t2', questions: qFields('t2') } });
      driver.last.emit({ type: 'permission_request', data: { requestId: 'p-untagged-in', title: 'P untagged in', toolName: 'synthetic_tool', options: opt } });
      driver.last.emit({ type: 'question', data: { requestId: 'q-untagged-in', questions: qFields('in') } });
      await flush();

      // Emitted events must preserve explicit vs absent turnId without stamping current turnId onto untagged prompts.
      const permEvents = Object.fromEntries(
        transcript.filter((e): e is Extract<ChatEvent, { type: 'permission_request' }> => e.type === 'permission_request')
          .map((e) => [e.data.requestId, e.turnId]),
      );
      const qEvents = Object.fromEntries(
        transcript.filter((e): e is Extract<ChatEvent, { type: 'question' }> => e.type === 'question')
          .map((e) => [e.data.requestId, e.turnId]),
      );
      expect(permEvents).toEqual({ 'p-outside': undefined, 'p-t1': 't1', 'p-t2': 't2', 'p-untagged-in': undefined });
      expect(qEvents).toEqual({ 'q-outside': undefined, 'q-t1': 't1', 'q-t2': 't2', 'q-untagged-in': undefined });

      await runtime.sendMessage('resume-after-retained-waits', { source: 'user', delivery: 'queued' });
      driver.last.emit({ type: 'turn_ended', turnId: 't1', data: { stopReason: 'end_turn' } });
      await flush();

      // Only explicit t1 waits retire; other-turn and untagged (both during and outside turn) stay live and answerable.
      expect(runtime.listPendingPermissions().map((p) => p.requestId)).toEqual(['p-outside', 'p-t2', 'p-untagged-in']);
      expect(runtime.hasPendingQuestion('q-t1')).toBe(false);
      expect(runtime.hasPendingQuestion('q-t2')).toBe(true);
      expect(runtime.hasPendingQuestion('q-untagged-in')).toBe(true);
      expect(runtime.hasPendingQuestion('q-outside')).toBe(true);
      expect(runtime.getState()).toBe('waiting_permission');
      expect(driver.last.sent).toHaveLength(0);

      // Every retained wait stays answerable and resumes only once the last retained wait clears.
      await runtime.respondPermission('p-outside', 'allow');
      await runtime.respondPermission('p-t2', 'allow');
      await flush();
      expect(runtime.getState()).toBe('waiting_permission');
      expect(driver.last.sent).toHaveLength(0);

      await runtime.respondPermission('p-untagged-in', 'allow');
      await flush();
      expect(runtime.getState()).toBe('waiting_input');
      expect(driver.last.sent).toHaveLength(0);

      await runtime.answerQuestion('q-t2', { t2: 'ans-t2' });
      await runtime.answerQuestion('q-untagged-in', { in: 'ans-in' });
      await flush();
      expect(runtime.getState()).toBe('waiting_input');
      expect(driver.last.sent).toHaveLength(0);

      await runtime.answerQuestion('q-outside', { out: 'ans-out' });
      await flush();
      expect(runtime.getState()).toBe('idle');
      expect(driver.last.sent).toHaveLength(1);
      expect(driver.last.sent[0].content).toEqual([{ type: 'text', text: 'resume-after-retained-waits' }]);
    } finally {
      await runtime.stop();
    }
  });

  it('preserves provable in-turn identity through request, answer, escalation, history and completion/cancellation for ACP/Antigravity and Codex adapter shapes', async () => {
    const opt = [{ optionId: 'allow', kind: 'allow_once' as const, label: 'Allow' }];
    const qFields = (id: string) => [{ id, prompt: `Ask ${id}?`, multiSelect: false, allowFreeText: true }];

    // 1. Codex-shaped stream: provider turnId + toolCallId correlation + escalated question + subagent & out-of-turn prompts surviving turn completion.
    const codexDriver = new FakeChatDriver('codex_app_server', 'codex-cli', STEERLESS);
    const { runtime: rtCodex } = makeRuntime(codexDriver, {
      routeQuestion: async (q) => (q.requestId === 'q-routed' ? { agentId: 'orch', name: 'Orch' } : null),
    });
    await rtCodex.start();
    try {
      codexDriver.last.emit({ type: 'permission_request', data: { requestId: 'p-codex-out', title: 'Out-of-turn', toolName: 'commandExecution', options: opt } });
      await flush();

      codexDriver.last.emit({ type: 'turn_started', turnId: 'codex-turn-1', data: { trigger: 'prompt', nativeTurnId: 'codex-turn-1' } });
      codexDriver.last.emit({ type: 'tool_call', data: { toolCallId: 'cmd-1', kind: 'execute', title: 'Run test', status: 'in_progress', toolName: 'commandExecution' } });
      // Tool-correlated permission without explicit draft.turnId proves codex-turn-1 ownership; explicit question is escalated and keeps codex-turn-1.
      codexDriver.last.emit({ type: 'permission_request', data: { requestId: 'p-cmd-1', title: 'Approve cmd-1', toolCallId: 'cmd-1', toolName: 'commandExecution', options: opt } });
      codexDriver.last.emit({ type: 'question', turnId: 'codex-turn-1', data: { requestId: 'q-routed', toolCallId: 'cmd-1', questions: qFields('r') } });
      // Subagent tool call + permission must NOT inherit parent turn ownership.
      codexDriver.last.emit({ type: 'tool_call', data: { toolCallId: 'sub-cmd-1', kind: 'execute', title: 'Subagent cmd', status: 'in_progress', toolName: 'commandExecution', subagentId: 'sub-thread-1' } });
      codexDriver.last.emit({ type: 'permission_request', data: { requestId: 'p-sub', title: 'Approve sub', toolCallId: 'sub-cmd-1', toolName: 'commandExecution', subagentId: 'sub-thread-1', options: opt } });
      await flush();

      expect(await rtCodex.escalateQuestion('q-routed', 'Escalated to user')).toBe(true);
      await flush();

      // Verify transcript history carries provable turnId on request & escalation, while subagent and out-of-turn stay untagged.
      const historyBeforeEnd = (await rtCodex.readTranscript()).events ?? [];
      expect(historyBeforeEnd.find((e) => e.type === 'permission_request' && e.data.requestId === 'p-cmd-1')?.turnId).toBe('codex-turn-1');
      const routedHistory = historyBeforeEnd.filter((e) => e.type === 'question' && e.data.requestId === 'q-routed');
      expect(routedHistory).toHaveLength(2);
      expect(routedHistory.map((e) => e.turnId)).toEqual(['codex-turn-1', 'codex-turn-1']);
      expect(historyBeforeEnd.find((e) => e.type === 'permission_request' && e.data.requestId === 'p-sub')?.turnId).toBeUndefined();
      expect(historyBeforeEnd.find((e) => e.type === 'permission_request' && e.data.requestId === 'p-codex-out')?.turnId).toBeUndefined();

      // Answer p-cmd-1 in turn -> answer event preserves codex-turn-1.
      await rtCodex.respondPermission('p-cmd-1', 'allow');
      await flush();
      const historyAfterAnswer = (await rtCodex.readTranscript()).events ?? [];
      expect(historyAfterAnswer.find((e) => e.type === 'permission_resolved' && e.data.requestId === 'p-cmd-1')?.turnId).toBe('codex-turn-1');

      await rtCodex.sendMessage('codex-next', { source: 'user', delivery: 'queued' });
      codexDriver.last.emit({ type: 'turn_ended', turnId: 'codex-turn-1', data: { stopReason: 'end_turn' } });
      await flush();

      // Escalated codex-turn-1 question retired on turn_ended; out-of-turn and subagent waits survive and remain answerable.
      expect(rtCodex.hasPendingQuestion('q-routed')).toBe(false);
      expect(rtCodex.listPendingPermissions().map((p) => p.requestId)).toEqual(['p-codex-out', 'p-sub']);
      expect(rtCodex.getState()).toBe('waiting_permission');
      expect(codexDriver.last.sent).toHaveLength(0);

      await rtCodex.respondPermission('p-codex-out', 'allow');
      await rtCodex.respondPermission('p-sub', 'allow');
      await flush();
      expect(rtCodex.getState()).toBe('idle');
      expect(codexDriver.last.sent).toHaveLength(1);
      expect(codexDriver.last.sent[0].content).toEqual([{ type: 'text', text: 'codex-next' }]);
    } finally {
      await rtCodex.stop();
    }

    // 2. ACP/Antigravity-shaped stream: turn cancellation retires in-turn prompts while preserving out-of-turn prompts.
    const acpDriver = new FakeChatDriver('antigravity_acp', 'antigravity', STEERLESS);
    const { runtime: rtAcp } = makeRuntime(acpDriver);
    await rtAcp.start();
    try {
      acpDriver.last.emit({ type: 'question', data: { requestId: 'q-acp-out', questions: qFields('acp-out') } });
      await flush();

      acpDriver.last.emit({ type: 'turn_started', turnId: 'turn-1', data: { trigger: 'prompt' } });
      acpDriver.last.emit({ type: 'permission_request', turnId: 'turn-1', data: { requestId: 'p-acp-1', title: 'ACP tool', toolName: 'synthetic_tool', options: opt } });
      acpDriver.last.emit({ type: 'question', turnId: 'turn-1', data: { requestId: 'q-acp-1', questions: qFields('acp-1') } });
      await flush();

      await rtAcp.sendMessage('acp-next', { source: 'user', delivery: 'queued' });
      acpDriver.last.emit({ type: 'turn_ended', turnId: 'turn-1', data: { stopReason: 'cancelled' } });
      await flush();

      expect(rtAcp.listPendingPermissions()).toEqual([]);
      expect(rtAcp.hasPendingQuestion('q-acp-1')).toBe(false);
      expect(rtAcp.hasPendingQuestion('q-acp-out')).toBe(true);
      expect(rtAcp.getState()).toBe('waiting_input');
      expect(acpDriver.last.sent).toHaveLength(0);

      await rtAcp.answerQuestion('q-acp-out', { 'acp-out': 'yes' });
      await flush();
      expect(rtAcp.getState()).toBe('idle');
      expect(acpDriver.last.sent).toHaveLength(1);
      expect(acpDriver.last.sent[0].content).toEqual([{ type: 'text', text: 'acp-next' }]);
    } finally {
      await rtAcp.stop();
    }
  });

  it('never stamps active turnId onto local, mirrored, or provider-cancelled resolutions of unowned or subagent prompts while an unrelated turn is active', async () => {
    const driver = new FakeChatDriver('codex_app_server', 'codex-cli', STEERLESS);
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    try {
      const opt = [{ optionId: 'allow', kind: 'allow_once' as const, label: 'Allow' }];
      const qFields = (id: string) => [{ id, prompt: `Ask ${id}?`, multiSelect: false, allowFreeText: true }];

      // Out-of-turn / unowned prompts opened before any turn.
      driver.last.emit({ type: 'permission_request', data: { requestId: 'p-local', title: 'Local out', toolName: 'synthetic_tool', options: opt } });
      driver.last.emit({ type: 'permission_request', data: { requestId: 'p-mirror', title: 'Mirrored out', toolName: 'synthetic_tool', options: opt } });
      driver.last.emit({ type: 'permission_request', data: { requestId: 'p-cancel', title: 'Provider cancel out', toolName: 'synthetic_tool', options: opt } });
      driver.last.emit({ type: 'question', data: { requestId: 'q-local', questions: qFields('ql') } });
      driver.last.emit({ type: 'question', data: { requestId: 'q-cancel', questions: qFields('qc') } });
      await flush();

      // Start an unrelated active turn t-active and also open a subagent prompt without parent turnId and an explicitly owned t-active prompt.
      driver.last.emit({ type: 'turn_started', turnId: 't-active', data: { trigger: 'prompt' } });
      driver.last.emit({ type: 'permission_request', data: { requestId: 'p-sub', title: 'Subagent', toolName: 'synthetic_tool', subagentId: 'sub-1', options: opt } });
      driver.last.emit({ type: 'permission_request', turnId: 't-active', data: { requestId: 'p-owned', title: 'Owned', toolName: 'synthetic_tool', options: opt } });
      await flush();

      // 1. Local answers while t-active is running.
      await runtime.respondPermission('p-local', 'allow');
      await runtime.respondPermission('p-sub', 'allow');
      await runtime.respondPermission('p-owned', 'allow');
      await runtime.answerQuestion('q-local', { ql: 'ok' });

      // 2. Mirrored queue/Annex resolution while t-active is running.
      const mirroredEntry = permissionQueue.listPendingForAgent(runtime.agentId).find((p) => p.chatRequestId === 'p-mirror');
      expect(mirroredEntry).toBeDefined();
      expect(permissionQueue.resolvePermission(mirroredEntry!.requestId, 'allow', { expectedAgentId: runtime.agentId })).toBe(true);

      // 3. Provider-sent cancellations while t-active is running.
      driver.last.emit({ type: 'permission_resolved', data: { requestId: 'p-cancel', decision: 'cancelled', by: 'agent' } });
      driver.last.emit({ type: 'question_resolved', data: { requestId: 'q-cancel', answers: {}, cancelled: true } });
      await flush();

      const history = (await runtime.readTranscript()).events ?? [];
      const permResolved = Object.fromEntries(
        history.filter((e): e is Extract<ChatEvent, { type: 'permission_resolved' }> => e.type === 'permission_resolved')
          .map((e) => [e.data.requestId, e.turnId]),
      );
      const qResolved = Object.fromEntries(
        history.filter((e): e is Extract<ChatEvent, { type: 'question_resolved' }> => e.type === 'question_resolved')
          .map((e) => [e.data.requestId, e.turnId]),
      );
      expect(permResolved).toEqual({
        'p-local': undefined,
        'p-sub': undefined,
        'p-mirror': undefined,
        'p-cancel': undefined,
        'p-owned': 't-active',
      });
      expect(qResolved).toEqual({
        'q-local': undefined,
        'q-cancel': undefined,
      });
    } finally {
      await runtime.stop();
    }
  });

  it('scopes toolCallTurns to live turn and source, expires ended-turn entries, and handles reused/unowned IDs and collisions without borrowing or erasing unrelated provenance', async () => {
    const driver = new FakeChatDriver('codex_app_server', 'codex-cli', STEERLESS);
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    try {
      const opt = [{ optionId: 'allow', kind: 'allow_once' as const, label: 'Allow' }];

      // Unowned tool_call outside any turn establishes an unowned ID on main source.
      driver.last.emit({ type: 'tool_call', data: { toolCallId: 'tc-unowned', kind: 'execute', title: 'Unowned', status: 'in_progress', toolName: 'commandExecution' } });
      await flush();

      // Turn t1: normal tool_call ('tc-reuse', 'tc-clean', 'tc-collide'), cross-source subagent collision ('tc-clean'),
      // same-source reuse of 'tc-unowned', and same-source explicit other-turn collision on 'tc-collide'.
      driver.last.emit({ type: 'turn_started', turnId: 't1', data: { trigger: 'prompt' } });
      driver.last.emit({ type: 'tool_call', data: { toolCallId: 'tc-reuse', kind: 'execute', title: 'Reuse', status: 'in_progress', toolName: 'commandExecution' } });
      driver.last.emit({ type: 'tool_call', data: { toolCallId: 'tc-clean', kind: 'execute', title: 'Clean main', status: 'in_progress', toolName: 'commandExecution' } });
      driver.last.emit({ type: 'tool_call', data: { toolCallId: 'tc-clean', kind: 'execute', title: 'Sub same id', status: 'in_progress', toolName: 'commandExecution', subagentId: 'sub-a' } });
      driver.last.emit({ type: 'tool_call', data: { toolCallId: 'tc-unowned', kind: 'execute', title: 'Reused unowned', status: 'in_progress', toolName: 'commandExecution' } });
      driver.last.emit({ type: 'tool_call', data: { toolCallId: 'tc-collide', kind: 'execute', title: 'Collide main', status: 'in_progress', toolName: 'commandExecution' } });
      driver.last.emit({ type: 'tool_call', turnId: 't-other', data: { toolCallId: 'tc-collide', kind: 'execute', title: 'Other turn same id', status: 'in_progress', toolName: 'commandExecution' } });
      await flush();

      // Main 'tc-clean' kept t1 provenance despite subagent 'sub-a' using 'tc-clean'; subagent does NOT borrow t1.
      driver.last.emit({ type: 'permission_request', data: { requestId: 'p-clean-main', title: 'Clean main', toolCallId: 'tc-clean', toolName: 'commandExecution', options: opt } });
      driver.last.emit({ type: 'permission_request', data: { requestId: 'p-clean-sub', title: 'Clean sub', toolCallId: 'tc-clean', subagentId: 'sub-a', toolName: 'commandExecution', options: opt } });
      // Reused unowned ID and cross-turn collided ID stay unowned (no guessing).
      driver.last.emit({ type: 'permission_request', data: { requestId: 'p-unowned-reuse', title: 'Unowned reuse', toolCallId: 'tc-unowned', toolName: 'commandExecution', options: opt } });
      driver.last.emit({ type: 'permission_request', data: { requestId: 'p-collided', title: 'Collided', toolCallId: 'tc-collide', toolName: 'commandExecution', options: opt } });
      await flush();

      driver.last.emit({ type: 'turn_ended', turnId: 't1', data: { stopReason: 'end_turn' } });
      await flush();

      // After t1 ended, 'tc-reuse' expired: an untagged prompt referencing 'tc-reuse' outside a turn or in t2 before t2 emits 'tc-reuse' must NOT borrow t1 or t2.
      driver.last.emit({ type: 'permission_request', data: { requestId: 'p-after-t1', title: 'After t1', toolCallId: 'tc-reuse', toolName: 'commandExecution', options: opt } });
      driver.last.emit({ type: 'turn_started', turnId: 't2', data: { trigger: 'prompt' } });
      driver.last.emit({ type: 'permission_request', data: { requestId: 'p-in-t2-before-tool', title: 'Before t2 tool', toolCallId: 'tc-reuse', toolName: 'commandExecution', options: opt } });
      // Once t2 legitimately emits a fresh tool_call('tc-reuse'), a prompt referencing it proves t2 ownership.
      driver.last.emit({ type: 'tool_call', data: { toolCallId: 'tc-reuse', kind: 'execute', title: 'Fresh t2', status: 'in_progress', toolName: 'commandExecution' } });
      driver.last.emit({ type: 'permission_request', data: { requestId: 'p-in-t2-fresh', title: 'Fresh t2', toolCallId: 'tc-reuse', toolName: 'commandExecution', options: opt } });
      await flush();

      const history = (await runtime.readTranscript()).events ?? [];
      const permTurns = Object.fromEntries(
        history.filter((e): e is Extract<ChatEvent, { type: 'permission_request' }> => e.type === 'permission_request')
          .map((e) => [e.data.requestId, e.turnId]),
      );
      expect(permTurns).toEqual({
        'p-clean-main': 't1',
        'p-clean-sub': undefined,
        'p-unowned-reuse': undefined,
        'p-collided': undefined,
        'p-after-t1': undefined,
        'p-in-t2-before-tool': undefined,
        'p-in-t2-fresh': 't2',
      });
      // Only p-clean-main retired on t1; p-in-t2-fresh retires on t2; all unowned prompts survive both turns.
      driver.last.emit({ type: 'turn_ended', turnId: 't2', data: { stopReason: 'end_turn' } });
      await flush();
      expect(runtime.listPendingPermissions().map((p) => p.requestId)).toEqual([
        'p-clean-sub', 'p-unowned-reuse', 'p-collided', 'p-after-t1', 'p-in-t2-before-tool',
      ]);
    } finally {
      await runtime.stop();
    }
  });
});

describe('Codex answer moderated only once it completes (#3905)', () => {
  it('persists and pages none of the streamed text', async () => {
    const at = { threadId: 'fixture-thread', turnId: 'fixture-turn' };
    const answer = (text: string) => ({ type: 'agentMessage' as const, id: 'm1', text, phase: 'final_answer' as const, memoryCitation: null, delivery: null, questions: null });
    const mapper = new CodexChatEventMapper();
    const drafts = ([
      { method: 'item/started', params: { ...at, item: { ...answer(''), moderation: null }, startedAtMs: 1 } },
      { method: 'item/agentMessage/delta', params: { ...at, itemId: 'm1', delta: 'the moderated ' } },
      { method: 'item/agentMessage/delta', params: { ...at, itemId: 'm1', delta: 'answer' } },
      { method: 'item/completed', params: { ...at, completedAtMs: 2, item: { ...answer('the moderated answer'), moderation: {
        moderated: true, promptWellbeingResults: null, display: { mode: 'block', version: 1, reason: { kind: 'cyber' } },
      } } } },
    ] as const).flatMap((notification) => mapper.mapNotification(notification));
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    try {
      driver.last.emit({ type: 'turn_started', turnId: 'fixture-turn', data: { trigger: 'prompt' } });
      for (const draft of drafts) driver.last.emit(draft);
      await flush();
      const page = buildChatPage({ metadata: { version: 1 }, eligible: [...transcript], limit: 2000, pendingPermissions: [], pendingQuestions: [] });
      for (const kept of [transcript, page]) {
        expect(JSON.stringify(kept)).toContain('Codex withheld this message.');
        expect(JSON.stringify(kept)).not.toContain('the moderated');
        expect(JSON.stringify(kept)).not.toContain('agent_message_chunk');
      }
    } finally {
      await runtime.stop();
    }
  });
});

describe('ChatAgentRuntime permission prompt whose queue entry is lost (#4413)', () => {
  const ALLOW_AND_DENY = [
    { optionId: 'ok', kind: 'allow_once' as const, label: 'Allow' },
    { optionId: 'no', kind: 'reject_once' as const, label: 'Deny' },
  ];

  async function waitingOnPermission(options: Array<{ optionId: string; kind: 'allow_once' | 'reject_once'; label: string }> = ALLOW_AND_DENY) {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    driver.last.emit({ type: 'turn_started', turnId: 't1', data: { trigger: 'prompt' } });
    driver.last.emit({ type: 'permission_request', data: { requestId: 'p1', title: 'Run tests', toolName: 'Bash', options } });
    await flush();
    const [mirrored] = permissionQueue.listPendingForAgent('agent-1');
    expect(mirrored).toBeDefined();
    expect(runtime.getState()).toBe('waiting_permission');
    return { driver, runtime, queueRequestId: mirrored.requestId };
  }

  const dismissed = (queueRequestId: string) => broadcasts.calls.some(
    (c) => c[0] === 'agent:permission-settled' && (c[2] as { requestId: string }).requestId === queueRequestId,
  );

  async function expectAnswerable(driver: FakeChatDriver, runtime: ChatAgentRuntime) {
    expect(runtime.getPendingPermissionOptions('p1')).toBeDefined();
    await runtime.respondPermission('p1', 'ok');
    expect(driver.last.responses.at(-1)).toEqual({ requestId: 'p1', optionId: 'ok' });
    expect(runtime.getPendingPermissionOptions('p1')).toBeUndefined();
    expect(runtime.getState()).toBe('running');
    await runtime.stop();
  }

  it('is answerable from chat after the queue is cleared, and drops the desktop prompt that can no longer answer', async () => {
    const { driver, runtime, queueRequestId } = await waitingOnPermission();
    permissionQueue.clearForAgent('agent-1');
    await flush();
    expect(dismissed(queueRequestId)).toBe(true);
    await expectAnswerable(driver, runtime);
  });

  it('is answerable when chat answers before the cleared entry is reported back', async () => {
    const { driver, runtime, queueRequestId } = await waitingOnPermission();
    permissionQueue.clearForAgent('agent-1');
    await expectAnswerable(driver, runtime);
    expect(dismissed(queueRequestId)).toBe(true);
  });

  it('is answerable after the queue entry times out', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { driver, runtime, queueRequestId } = await waitingOnPermission();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    await flush();
    expect(permissionQueue.listPendingForAgent('agent-1')).toEqual([]);
    expect(dismissed(queueRequestId)).toBe(true);
    await expectAnswerable(driver, runtime);
  });

  it('is answerable after a queued decision that no option matches', async () => {
    const { driver, runtime, queueRequestId } = await waitingOnPermission([ALLOW_AND_DENY[0]]);
    expect(permissionQueue.resolvePermission(queueRequestId, 'deny', { expectedAgentId: 'agent-1' })).toBe(true);
    await flush();
    expect(driver.last.responses).toEqual([]);
    expect(dismissed(queueRequestId)).toBe(true);
    await expectAnswerable(driver, runtime);
  });

  it('is answerable again after a queued decision the driver fails to apply', async () => {
    const { driver, runtime, queueRequestId } = await waitingOnPermission();
    const send = driver.last.respondPermission.bind(driver.last);
    vi.spyOn(driver.last, 'respondPermission').mockRejectedValueOnce(new Error('stdin closed')).mockImplementation(send);
    expect(permissionQueue.resolvePermission(queueRequestId, 'deny', { expectedAgentId: 'agent-1' })).toBe(true);
    await flush();
    expect(driver.last.responses).toEqual([]);
    await expectAnswerable(driver, runtime);
  });

  it('is answerable again when the entry is cleared during a chat answer that fails', async () => {
    const { driver, runtime } = await waitingOnPermission();
    const send = driver.last.respondPermission.bind(driver.last);
    vi.spyOn(driver.last, 'respondPermission').mockImplementationOnce(async () => {
      permissionQueue.clearForAgent('agent-1');
      throw new Error('stdin closed');
    }).mockImplementation(send);
    await expect(runtime.respondPermission('p1', 'ok')).rejects.toThrow('stdin closed');
    await flush();
    await expectAnswerable(driver, runtime);
  });

  it('still refuses a second chat answer while the first is in flight', async () => {
    const { driver, runtime } = await waitingOnPermission();
    const first = runtime.respondPermission('p1', 'ok');
    await expect(runtime.respondPermission('p1', 'no')).rejects.toThrow('already answered');
    await first;
    expect(driver.last.responses).toEqual([{ requestId: 'p1', optionId: 'ok' }]);
    await runtime.stop();
  });
});


describe('live pending ask snapshot', () => {
  it.each(['permission', 'question'] as const)('keeps snapshot identifiers distinct across replacement %s instances', async (kind) => {
    const firstDriver = new FakeChatDriver();
    const { runtime: first } = makeRuntime(firstDriver);
    await first.start();
    const raise = (driver: FakeChatDriver, title: string) => {
      if (kind === 'permission') driver.last.emit({ type: 'permission_request', data: { requestId: 'perm-1', title, options: [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' }] } });
      else driver.last.emit({ type: 'question', data: { requestId: 'question-1', questions: [{ id: 'choice', prompt: title, allowFreeText: true }] } });
    };
    let previous: ReturnType<typeof first.getPendingAsks>;
    try { raise(firstDriver, 'Synthetic first operation'); await flush(); previous = first.getPendingAsks(); }
    finally { await first.stop(); }
    const secondDriver = new FakeChatDriver();
    const { runtime: second } = makeRuntime(secondDriver);
    await second.start();
    try {
      raise(secondDriver, 'Synthetic second operation'); await flush();
      const current = second.getPendingAsks()!;
      expect(second.agentId).toBe(first.agentId);
      expect(current.sessionId).toBe(previous!.sessionId);
      expect(current.runId).not.toBe(previous!.runId);
      expect(second.getRequestRunId()).toBe(current.runId);
      expect(kind === 'permission' ? current.permissions[0].title : current.questions[0].questions[0].prompt).toBe('Synthetic second operation');
    } finally { await second.stop(); }
  });

  it('keeps an actual parent-routed question out of the person snapshot', async () => {
    const driver = new FakeChatDriver();
    const parent = { agentId: 'synthetic-parent', name: 'Parent' };
    const { runtime } = makeRuntime(driver, { routeQuestion: async () => parent });
    await runtime.start();
    const events: ChatEvent[] = [];
    const off = runtime.onEvent((event) => { events.push(event); });
    try {
      driver.last.emit({ type: 'question', data: { requestId: 'parent-q', questions: [{ id: 'choice', prompt: 'Synthetic parent question?', allowFreeText: true }] } });
      await flush();
      const question = events.find((event) => event.type === 'question');
      expect(question).toBeDefined();
      if (question?.type !== 'question') throw new Error('Synthetic question missing');
      expect(question.data.routedTo).toEqual(parent);
      expect(runtime.hasPendingQuestion('parent-q')).toBe(true);
      expect(runtime.getPendingAsks()!.questions).toEqual([]);
    } finally { off(); await runtime.stop(); }
  });

  it.each(['permission', 'question'] as const)('retires a held %s answer before its owning turn ends and does not revive it after failure', async (kind) => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    let release!: () => void;
    let answer: Promise<unknown> | undefined;
    let reject!: (error: Error) => void;
    const held = new Promise<void>((resolve, fail) => { release = resolve; reject = fail; });
    const atPublication: Array<ReturnType<typeof runtime.getPendingAsks>> = [];
    const off = runtime.onEvent((event) => { if (event.type === 'turn_ended') atPublication.push(runtime.getPendingAsks()); });
    try {
      driver.last.emit({ type: 'turn_started', turnId: 'held-turn', data: { trigger: 'prompt' } });
      if (kind === 'question') driver.last.emit({ type: 'question', turnId: 'held-turn', data: { requestId: 'held-q', questions: [{ id: 'choice', prompt: 'Synthetic held question?', allowFreeText: true }] } });
      else driver.last.emit({ type: 'permission_request', turnId: 'held-turn', data: { requestId: 'held-p', title: 'Synthetic held permission', options: [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' }] } });
      await flush();
      if (kind === 'question') vi.spyOn(driver.last, 'answerQuestion').mockReturnValueOnce(held);
      else vi.spyOn(driver.last, 'respondPermission').mockReturnValueOnce(held);
      answer = (kind === 'question' ? runtime.answerQuestion('held-q', { choice: 'yes' }) : runtime.respondPermission('held-p', 'allow')).catch((error: Error) => error);
      driver.last.emit({ type: 'turn_ended', turnId: 'held-turn', data: { stopReason: 'end_turn' } });
      await flush();
      expect(atPublication).toHaveLength(1);
      expect(atPublication[0]?.permissions).toEqual([]);
      expect(atPublication[0]?.questions).toEqual([]);
      reject(new Error('synthetic held answer failure'));
      expect(await answer).toBeInstanceOf(Error);
      expect(runtime.getPendingAsks()?.permissions).toEqual([]);
      expect(runtime.getPendingAsks()?.questions).toEqual([]);
      expect(runtime.hasPendingQuestion('held-q')).toBe(false);
      expect(runtime.getPendingPermissionOptions('held-p')).toBeUndefined();
    } finally { release(); await answer; off(); await runtime.stop(); }
  });

  it.each([false, true])('publishes authoritative pending data before request/withdrawal/end events (routing %s)', async (routed) => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver, routed ? { routeQuestion: async () => null } : {});
    await runtime.start();
    const observed: Array<{ type: string; snapshot: ReturnType<typeof runtime.getPendingAsks> }> = [];
    const off = runtime.onEvent((event) => { observed.push({ type: event.type, snapshot: runtime.getPendingAsks() }); });
    try {
      driver.last.emit({ type: 'question', data: { requestId: 'publication-q', questions: [{ id: 'choice', prompt: 'Synthetic publication question?', allowFreeText: true }] } });
      await flush();
      expect(observed.find((e) => e.type === 'question')?.snapshot?.questions[0].requestId).toBe('publication-q');
      driver.last.emit({ type: 'question_resolved', data: { requestId: 'publication-q', answers: {}, cancelled: true } });
      driver.last.emit({ type: 'permission_request', data: { requestId: 'publication-p', title: 'Synthetic publication permission', options: [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' }] } });
      await flush();
      expect(observed.find((e) => e.type === 'question_resolved')?.snapshot?.questions).toEqual([]);
      expect(observed.find((e) => e.type === 'permission_request')?.snapshot?.permissions[0].requestId).toBe('publication-p');
      driver.last.emit({ type: 'permission_resolved', data: { requestId: 'publication-p', decision: 'cancelled', by: 'agent' } });
      await flush();
      expect(observed.find((e) => e.type === 'permission_resolved')?.snapshot?.permissions).toEqual([]);
      await runtime.stop();
      const ended = observed.find((e) => e.type === 'session_ended');
      expect(ended).toBeDefined();
      expect(ended!.snapshot).toBeUndefined();
    } finally { off(); await runtime.stop(); }
  });

  it.each((['permission', 'question'] as const).flatMap((kind) => (['success', 'failure'] as const).map((outcome) => ({ kind, outcome }))))('keeps an attaching window informed during a held $kind answer ($outcome)', async ({ kind, outcome }) => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    let answering: Promise<unknown> | undefined;
    let accept!: () => void;
    let reject!: (error: Error) => void;
    const held = new Promise<void>((resolve, fail) => { accept = resolve; reject = fail; });
    try {
      if (kind === 'question') driver.last.emit({ type: 'question', data: { requestId: 'attach-q', questions: [{ id: 'choice', prompt: 'Synthetic attach question?', allowFreeText: true }] } });
      else driver.last.emit({ type: 'permission_request', data: { requestId: 'attach-p', title: 'Synthetic attach permission', toolName: 'Bash', options: [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' }] } });
      await flush();
      if (kind === 'question') vi.spyOn(driver.last, 'answerQuestion').mockReturnValueOnce(held);
      else vi.spyOn(driver.last, 'respondPermission').mockReturnValueOnce(held);
      answering = (kind === 'question' ? runtime.answerQuestion('attach-q', { choice: 'yes' }) : runtime.respondPermission('attach-p', 'allow')).then(() => undefined, (error: Error) => error);
      const attached = runtime.getPendingAsks()!;
      expect(kind === 'question' ? attached.questions : attached.permissions).toHaveLength(1);
      for (const permission of attached.permissions) {
        expect(permission).not.toHaveProperty('cwd');
        expect(permission).not.toHaveProperty('provider');
      }
      if (outcome === 'failure') reject(new Error('synthetic answer failed'));
      else accept();
      const result = await answering;
      if (outcome === 'failure') {
        expect(result).toBeInstanceOf(Error);
        const pending = runtime.getPendingAsks()!;
        expect(kind === 'question' ? pending.questions : pending.permissions).toHaveLength(1);
      } else {
        const pending = runtime.getPendingAsks()!;
        expect(kind === 'question' ? pending.questions : pending.permissions).toHaveLength(0);
        expect(transcript.some((event) => event.type === (kind === 'question' ? 'question_resolved' : 'permission_resolved'))).toBe(true);
      }
    } finally { accept(); await answering; await runtime.stop(); }
  });

  it('withholds a question while its destination is undecided', async () => {
    const driver = new FakeChatDriver();
    let decide!: (route: null) => void;
    const { runtime } = makeRuntime(driver, { routeQuestion: () => new Promise<null>((resolve) => { decide = resolve; }) });
    await runtime.start();
    try {
      driver.last.emit({ type: 'question', data: { requestId: 'routing-q', questions: [{ id: 'choice', prompt: 'Synthetic routing question?', allowFreeText: true }] } });
      await flush();
      expect(runtime.getPendingAsks()!.questions).toEqual([]);
      decide(null);
      await flush();
      expect(runtime.getPendingAsks()!.questions.map((q) => q.requestId)).toEqual(['routing-q']);
    } finally { decide?.(null); await runtime.stop(); }
  });

  it('retains pending card data if sending a question answer fails', async () => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    try {
      driver.last.emit({ type: 'question', data: { requestId: 'retry-q', questions: [{ id: 'choice', prompt: 'Retry synthetic question?', allowFreeText: true }] } });
      await flush();
      vi.spyOn(driver.last, 'answerQuestion').mockRejectedValueOnce(new Error('synthetic send failure'));
      await expect(runtime.answerQuestion('retry-q', { choice: 'yes' })).rejects.toThrow('synthetic send failure');
      expect(runtime.getPendingAsks()!.questions[0].requestId).toBe('retry-q');
    } finally { await runtime.stop(); }
  });

  it.each(['answer', 'withdrawal', 'turn_end', 'session_end', 'process_exit', 'context_clear'] as const)('removes question card data on %s', async (path) => {
    const driver = new FakeChatDriver();
    const { runtime } = makeRuntime(driver);
    await runtime.start();
    try {
      driver.last.emit({ type: 'turn_started', turnId: 'snapshot-turn', data: { trigger: 'prompt' } });
      driver.last.emit({ type: 'question', turnId: 'snapshot-turn', data: { requestId: 'snapshot-q', questions: [{ id: 'choice', prompt: 'Synthetic question?', allowFreeText: true }] } });
      await flush();
      const snapshot = runtime.getPendingAsks()!;
      expect(snapshot.sessionId).toBe(runtime.getSessionId());
      expect(snapshot.questions).toHaveLength(1);
      snapshot.questions[0].questions[0].prompt = 'Mutated copy';
      expect(runtime.getPendingAsks()!.questions[0].questions[0].prompt).toBe('Synthetic question?');
      if (path === 'answer') await runtime.answerQuestion('snapshot-q', { choice: 'yes' });
      else if (path === 'withdrawal') driver.last.emit({ type: 'question_resolved', data: { requestId: 'snapshot-q', answers: {}, cancelled: true } });
      else if (path === 'turn_end') driver.last.emit({ type: 'turn_ended', turnId: 'snapshot-turn', data: { stopReason: 'end_turn' } });
      else if (path === 'session_end') await runtime.stop();
      else if (path === 'process_exit') driver.last.exit();
      else await runtime.clearContext();
      await flush();
      expect(runtime.getPendingAsks()?.questions ?? []).toEqual([]);
      if (path === 'session_end' || path === 'process_exit') expect(runtime.getPendingAsks()).toBeUndefined();
    } finally { await runtime.stop(); }
  });
});

describe('receiptless ACP client-queue ancestry races (#5940)', () => {
  const acpCaps: ChatCapabilities = { ...MINIMAL_CHAT_CAPABILITIES, steer: true, queue: 'client', interrupt: true };
  const parent = (id: string) => ({ id, cause: { rootId: `root-${id}`, depth: 1 } } as FederatedRequest);

  async function setupAcp() {
    const driver = new FakeChatDriver('antigravity_acp', 'antigravity', acpCaps);
    const { runtime } = makeRuntime(driver, { provider: 'antigravity' });
    const stopTracking = startFederationTurnTracking(runtime.agentId);
    const activation = vi.spyOn(localCausalWork, 'activateLocalCausalInput').mockResolvedValue(async () => {});
    await runtime.start();
    return {
      driver,
      runtime,
      activation,
      cleanup: async () => {
        await runtime.stop();
        stopTracking();
        activation.mockRestore();
      },
    };
  }

  it('promotes a steer cleanly when turn_ended fires during preparation and preserves subsequent causal ancestry', async () => {
    const { driver, runtime, activation, cleanup } = await setupAcp();
    let releaseActivation!: () => void;
    let enteredActivation!: () => void;
    const atActivation = new Promise<void>((resolve) => { enteredActivation = resolve; });
    const holdActivation = new Promise<void>((resolve) => { releaseActivation = resolve; });
    const rollback = vi.fn(async () => {});
    try {
      await runtime.sendMessage('synthetic initial prompt', { source: 'user' });
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-acp-turn-1', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getState()).toBe('running');

      activation.mockImplementationOnce(async () => {
        enteredActivation();
        await holdActivation;
        return rollback;
      });
      const steerPromise = runtime.sendMessage('synthetic helper report', { source: 'mcp' });
      await atActivation;

      // Turn 1 ends while the steer is still awaiting causal activation.
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-acp-turn-1', data: { stopReason: 'end_turn' } });
      await flush();
      expect(runtime.getState()).toBe('idle');

      releaseActivation();
      const promoted = await steerPromise;
      expect(rollback).toHaveBeenCalledTimes(1);
      expect(promoted.delivery).toBe('prompt');
      expect(driver.last.sent).toEqual([
        { content: [{ type: 'text', text: 'synthetic initial prompt' }], delivery: 'prompt' },
        { content: [{ type: 'text', text: 'synthetic helper report' }], delivery: 'prompt' },
      ]);

      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-acp-turn-2', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-acp-turn-2').map((input) => input.messageId)).toEqual([promoted.messageId]);
      expect(federationAncestryKnown(runtime.agentId)).toBe(true);
      expect(requireKnownFederationTurnInputs(runtime.agentId)).toEqual([]);

      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-acp-turn-2', data: { stopReason: 'end_turn' } });
      await flush();

      // Subsequent turn carrying local causal work retains exact ancestry.
      const causal = await withFederationInput(parent('synthetic-acp-causal-parent'), () => runtime.sendMessage('synthetic causal follow-up', { source: 'mcp' }));
      expect(causal.delivery).toBe('prompt');
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-acp-turn-3', data: { trigger: 'prompt' } });
      await flush();
      expect(federationAncestryKnown(runtime.agentId)).toBe(true);
      expect(requireKnownFederationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(['synthetic-acp-causal-parent']);
      expect(runtime.getTurnInputs('synthetic-acp-turn-3').map((input) => input.messageId)).toEqual([causal.messageId]);
    } finally {
      releaseActivation?.();
      await cleanup();
    }
  });

  it('queues a steer client-side when turn_ended starts draining queued work during preparation', async () => {
    const { driver, runtime, activation, cleanup } = await setupAcp();
    let releaseSteer!: () => void;
    let enteredSteer!: () => void;
    const atSteer = new Promise<void>((resolve) => { enteredSteer = resolve; });
    const holdSteer = new Promise<void>((resolve) => { releaseSteer = resolve; });
    const rollback = vi.fn(async () => {});
    try {
      await runtime.sendMessage('synthetic turn one', { source: 'user' });
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-acp-drain-1', data: { trigger: 'prompt' } });
      await flush();

      const queued = await withFederationInput(parent('synthetic-queued-parent'), () => runtime.sendMessage('synthetic queued causal', { source: 'mcp', delivery: 'queued' }));
      expect(queued.delivery).toBe('queued');

      activation.mockImplementationOnce(async () => {
        enteredSteer();
        await holdSteer;
        return rollback;
      });
      const steerPromise = runtime.sendMessage('synthetic racing steer', { source: 'mcp' });
      await atSteer;

      // Turn 1 ends and drainAfterTurn dispatches the queued item while steer is still preparing.
      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-acp-drain-1', data: { stopReason: 'end_turn' } });
      await flush();
      expect(driver.last.sent).toHaveLength(2);

      releaseSteer();
      const redirected = await steerPromise;
      expect(rollback).toHaveBeenCalledTimes(1);
      expect(redirected.delivery).toBe('queued');
      expect(driver.last.sent).toHaveLength(2);

      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-acp-drain-2', data: { trigger: 'prompt' } });
      await flush();
      expect(federationAncestryKnown(runtime.agentId)).toBe(true);
      expect(requireKnownFederationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(['synthetic-queued-parent']);
      expect(runtime.getTurnInputs('synthetic-acp-drain-2').map((input) => input.messageId)).toEqual([queued.messageId]);

      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-acp-drain-2', data: { stopReason: 'end_turn' } });
      await flush();
      expect(driver.last.sent).toHaveLength(3);

      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-acp-drain-3', data: { trigger: 'prompt' } });
      await flush();
      expect(federationAncestryKnown(runtime.agentId)).toBe(true);
      expect(requireKnownFederationTurnInputs(runtime.agentId)).toEqual([]);
      expect(runtime.getTurnInputs('synthetic-acp-drain-3').map((input) => input.messageId)).toEqual([redirected.messageId]);
    } finally {
      releaseSteer?.();
      await cleanup();
    }
  });

  it('preserves turn ownership and causal ancestry when a steer hits a driver whose turn already ended before turn_ended drains', async () => {
    const { driver, runtime, cleanup } = await setupAcp();
    try {
      await runtime.sendMessage('synthetic first turn', { source: 'user' });
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-acp-race-1', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getState()).toBe('running');

      // Model AcpChatSession.send(content, 'steer') running 1ms after endTurn():
      // turn_ended is queued ahead of the new turn_started, and send returns 'prompt'.
      const origSend = driver.last.send.bind(driver.last);
      const sendSpy = vi.spyOn(driver.last, 'send').mockImplementationOnce(async (content, _delivery) => {
        driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-acp-race-1', data: { stopReason: 'end_turn' } });
        driver.last.emit({ type: 'turn_started', turnId: 'synthetic-acp-race-2', data: { trigger: 'prompt' } });
        return origSend(content, 'prompt');
      });
      try {
        const result = await withFederationInput(parent('synthetic-race-parent'), () => runtime.sendMessage('synthetic late helper steer', { source: 'mcp' }));
        expect(result.delivery).toBe('prompt');
        await flush();

        expect(federationAncestryKnown(runtime.agentId)).toBe(true);
        expect(requireKnownFederationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(['synthetic-race-parent']);
        expect(runtime.getTurnInputs('synthetic-acp-race-2').map((input) => input.messageId)).toEqual([result.messageId]);

        driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-acp-race-2', data: { stopReason: 'end_turn' } });
        await flush();

        const followup = await withFederationInput(parent('synthetic-followup-parent'), () => runtime.sendMessage('synthetic followup causal', { source: 'mcp' }));
        driver.last.emit({ type: 'turn_started', turnId: 'synthetic-acp-race-3', data: { trigger: 'prompt' } });
        await flush();
        expect(federationAncestryKnown(runtime.agentId)).toBe(true);
        expect(requireKnownFederationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(['synthetic-followup-parent']);
        expect(runtime.getTurnInputs('synthetic-acp-race-3').map((input) => input.messageId)).toEqual([followup.messageId]);
      } finally {
        sendSpy.mockRestore();
      }
    } finally {
      await cleanup();
    }
  });

  it('queues back-to-back idle sends before turn_started drains without poisoning causal ancestry', async () => {
    const { driver, runtime, cleanup } = await setupAcp();
    try {
      const first = await runtime.sendMessage('synthetic first idle prompt', { source: 'mcp' });
      expect(first.delivery).toBe('prompt');
      // turn_started has not drained yet: state is still idle and turnId is undefined.
      expect(runtime.getState()).toBe('idle');

      const second = await runtime.sendMessage('synthetic second idle prompt', { source: 'mcp' });
      expect(second.delivery).toBe('queued');
      expect(driver.last.sent).toHaveLength(1);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([second.messageId]);

      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-idle-turn-1', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-idle-turn-1').map((input) => input.messageId)).toEqual([first.messageId]);
      expect(federationAncestryKnown(runtime.agentId)).toBe(true);

      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-idle-turn-1', data: { stopReason: 'end_turn' } });
      await flush();
      expect(driver.last.sent).toHaveLength(2);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);

      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-idle-turn-2', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-idle-turn-2').map((input) => input.messageId)).toEqual([second.messageId]);
      expect(federationAncestryKnown(runtime.agentId)).toBe(true);

      driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-idle-turn-2', data: { stopReason: 'end_turn' } });
      await flush();

      const causal = await withFederationInput(parent('synthetic-after-idle-race'), () => runtime.sendMessage('synthetic causal after idle race', { source: 'mcp' }));
      expect(causal.delivery).toBe('prompt');
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-idle-turn-3', data: { trigger: 'prompt' } });
      await flush();
      expect(federationAncestryKnown(runtime.agentId)).toBe(true);
      expect(requireKnownFederationTurnInputs(runtime.agentId).map((input) => input.id)).toEqual(['synthetic-after-idle-race']);
      expect(runtime.getTurnInputs('synthetic-idle-turn-3').map((input) => input.messageId)).toEqual([causal.messageId]);
    } finally {
      await cleanup();
    }
  });

  it('still fails closed on genuine ambiguity and uncertain dispatch', async () => {
    const firstRun = await setupAcp();
    try {
      await firstRun.runtime.sendMessage('synthetic base prompt', { source: 'user' });
      firstRun.driver.last.emit({ type: 'turn_started', turnId: 'synthetic-uncertain-base', data: { trigger: 'prompt' } });
      await flush();

      await withFederationInput(parent('synthetic-uncertain-parent'), () => firstRun.runtime.sendMessage('synthetic uncertain queued', { source: 'mcp', delivery: 'queued' }));
      vi.spyOn(firstRun.driver.last, 'send').mockRejectedValueOnce(new Error('synthetic unclassified transport failure'));

      firstRun.driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-uncertain-base', data: { stopReason: 'end_turn' } });
      await flush();

      expect(federationAncestryKnown(firstRun.runtime.agentId)).toBe(false);
      expect(() => requireKnownFederationTurnInputs(firstRun.runtime.agentId)).toThrow(UnknownFederationInputAncestryError);
      expect(() => requireKnownFederationTurnInputs(firstRun.runtime.agentId)).toThrow('Causal input ancestry is unknown');
    } finally {
      await firstRun.cleanup();
    }

    const secondRun = await setupAcp();
    try {
      await Promise.all([
        withFederationInput(parent('synthetic-ambiguous-parent'), () => secondRun.runtime.sendMessage('synthetic concurrent one', { source: 'mcp' })),
        secondRun.runtime.sendMessage('synthetic concurrent two', { source: 'mcp' }),
      ]);
      secondRun.driver.last.emit({ type: 'turn_started', turnId: 'synthetic-ambiguous-turn', data: { trigger: 'prompt' } });
      await flush();

      expect(federationAncestryKnown(secondRun.runtime.agentId)).toBe(false);
      expect(() => requireKnownFederationTurnInputs(secondRun.runtime.agentId)).toThrow(UnknownFederationInputAncestryError);
      expect(() => requireKnownFederationTurnInputs(secondRun.runtime.agentId)).toThrow('Causal input ancestry is unknown');
    } finally {
      await secondRun.cleanup();
    }
  });

  it.each([false, true])('fails closed while Turn 2 is still running if turn_ended and turn_started drain before a steer-turned-prompt resolves (foreign: %s)', async (foreign) => {
    const { driver, runtime, cleanup } = await setupAcp();
    try {
      await runtime.sendMessage('synthetic base turn', { source: 'user' });
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-late-start-1', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getState()).toBe('running');

      const origSend = driver.last.send.bind(driver.last);
      const sendSpy = vi.spyOn(driver.last, 'send').mockImplementationOnce(async (content, _delivery) => {
        driver.last.emit({ type: 'turn_ended', turnId: 'synthetic-late-start-1', data: { stopReason: 'end_turn' } });
        driver.last.emit({ type: 'turn_started', turnId: 'synthetic-late-start-2', data: { trigger: 'prompt' } });
        // Drain both events before send resolves so observedTurnStarts !== atGeneration.
        await flush();
        return origSend(content, 'prompt');
      });
      try {
        const dispatch = () => runtime.sendMessage('synthetic late-resolving steer', { source: 'mcp' });
        const result = await (foreign ? withFederationInput(parent('synthetic-late-race-parent'), dispatch) : dispatch());
        expect(result.delivery).toBe('prompt');

        // Turn 2 is still running and must already fail closed rather than exposing empty ancestry.
        expect(runtime.getState()).toBe('running');
        expect(runtime.getTurnInputs('synthetic-late-start-2')).toEqual([]);
        expect(federationAncestryKnown(runtime.agentId)).toBe(false);
        expect(() => requireKnownFederationTurnInputs(runtime.agentId)).toThrow(UnknownFederationInputAncestryError);
        expect(() => requireKnownFederationTurnInputs(runtime.agentId)).toThrow('Causal input ancestry is unknown');
      } finally {
        sendSpy.mockRestore();
      }
    } finally {
      await cleanup();
    }
  });

  it('drains a queued non-restart message when an ahead-of-it prompt fails during preparation', async () => {
    const { driver, runtime, activation, cleanup } = await setupAcp();
    let settleActivation!: (fn: () => Promise<void>) => void;
    let rejectActivation!: (err: Error) => void;
    let enteredActivation!: () => void;
    const atActivation = new Promise<void>((resolve) => { enteredActivation = resolve; });
    const holdActivation = new Promise<() => Promise<void>>((resolve, reject) => {
      settleActivation = resolve;
      rejectActivation = reject;
    });
    try {
      activation.mockImplementationOnce(async () => {
        enteredActivation();
        return holdActivation;
      });
      const failingPrompt = runtime.sendMessage('synthetic failing prompt', { source: 'mcp' });
      await atActivation;

      // Normal client-queued message (no restartQueue) waits behind the preparing prompt.
      const waiting = await runtime.sendMessage('synthetic waiting normal message', { source: 'mcp' });
      expect(waiting.delivery).toBe('queued');
      expect(driver.last.sent).toEqual([]);
      expect(runtime.getQueueState().queuedMessageIds).toEqual([waiting.messageId]);

      const failure = new Error('synthetic preparation failure');
      rejectActivation(failure);
      await expect(failingPrompt).rejects.toBe(failure);
      await flush();

      // The waiting message must drain cleanly instead of stranding in the client queue.
      expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
      expect(driver.last.sent).toEqual([
        { content: [{ type: 'text', text: 'synthetic waiting normal message' }], delivery: 'prompt' },
      ]);
      driver.last.emit({ type: 'turn_started', turnId: 'synthetic-prep-recovered', data: { trigger: 'prompt' } });
      await flush();
      expect(runtime.getTurnInputs('synthetic-prep-recovered').map((input) => input.messageId)).toEqual([waiting.messageId]);
      expect(federationAncestryKnown(runtime.agentId)).toBe(true);
    } finally {
      settleActivation?.(async () => {});
      await cleanup();
    }
  });
});

describe('message receipts', () => {
  /** A client-queue driver whose provider acknowledges each input when the test says so. */
  async function acknowledging(extra: Partial<ConstructorParameters<typeof ChatAgentRuntime>[0]> = {}) {
    const driver = new FakeChatDriver('acp', 'opencode', STEERLESS);
    const acks: Array<() => void> = [];
    let refuse: Error | undefined;
    const { runtime } = makeRuntime(driver, { startSession: async () => {
      const session = await driver.start({ agentId: 'agent-1', provider: 'opencode', cwd: '/synthetic', binaryPath: 'synthetic', level: 'ask' });
      Object.assign(session, { send: async (content: ContentBlock[], delivery: MessageDelivery, beforeInput?: () => void, options?: ChatDriverSendOptions) => {
        beforeInput?.(); options?.onHandoffEntered?.();
        if (refuse) throw refuse;
        driver.last.sent.push({ content, delivery }); acks.push(() => options?.onAcknowledged?.());
        return delivery;
      } });
      return session;
    }, ...extra });
    const turn = async (type: 'start' | 'end', turnId: string) => {
      driver.last.emit(type === 'start' ? { type: 'turn_started', turnId, data: { trigger: 'prompt' } } : { type: 'turn_ended', turnId, data: { stopReason: 'end_turn' } });
      await flush();
    };
    return { driver, runtime, acks, turn, fail: (error: Error) => { refuse = error; } };
  }

  it('reports a handoff only once the provider acknowledged it', async () => {
    const { runtime, acks } = await acknowledging(); const onReceipt = vi.fn();
    await runtime.start();
    await runtime.sendMessage('one', { source: 'user', onReceipt });
    expect(onReceipt).not.toHaveBeenCalled();
    acks[0]();
    expect(onReceipt).toHaveBeenCalledExactlyOnceWith('confirmed');
    await runtime.stop();
    expect(onReceipt).toHaveBeenCalledTimes(1);
  });

  it('follows a queued message to its own confirmation', async () => {
    const { runtime, driver, acks, turn } = await acknowledging(); const onReceipt = vi.fn();
    await runtime.start();
    await runtime.sendMessage('running', { source: 'user' }); await turn('start', 't1');
    expect(await runtime.sendMessage('held', { source: 'user', onReceipt })).toMatchObject({ delivery: 'queued' });
    acks[0](); await turn('end', 't1');
    expect(driver.last.sent).toHaveLength(2);
    expect(onReceipt).not.toHaveBeenCalled();
    acks[1]();
    expect(onReceipt).toHaveBeenCalledExactlyOnceWith('confirmed');
    await runtime.stop();
  });

  it.each(['removed', 'expired', 'session end'] as const)('reports a queued message as not sent: %s', async how => {
    const { runtime, driver, turn } = await acknowledging({ now: Date.now }); const onReceipt = vi.fn();
    await runtime.start();
    await runtime.sendMessage('running', { source: 'user' }); await turn('start', 't1');
    const { messageId } = await runtime.sendMessage('held', { source: 'user', onReceipt, ...(how === 'expired' && { actionQueue: { actionId: 'a', maxWaitMs: 20 } }) });
    if (how === 'removed') await runtime.removeQueued([messageId!]);
    else if (how === 'expired') await vi.waitFor(() => expect(onReceipt).toHaveBeenCalled());
    else await runtime.stop();
    expect(onReceipt).toHaveBeenCalledExactlyOnceWith('not_sent');
    expect(driver.sessions[0].sent).toHaveLength(1);
    await runtime.stop();
  });

  it.each(['turn end', 'session end', 'failed send'] as const)('reports doubt when a message went out with no answer: %s', async how => {
    const { runtime, turn, fail } = await acknowledging(); const onReceipt = vi.fn();
    await runtime.start();
    if (how === 'failed send') {
      fail(new Error('lost'));
      await expect(runtime.sendMessage('one', { source: 'user', onReceipt })).rejects.toThrow('lost');
    } else await runtime.sendMessage('one', { source: 'user', onReceipt });
    if (how === 'turn end') { await turn('start', 't1'); await turn('end', 't1'); }
    if (how === 'session end') await runtime.stop();
    expect(onReceipt).toHaveBeenCalledExactlyOnceWith('unconfirmed');
    await runtime.stop();
  });

  it('confirms a Claude message by its own id in a reply frame, never by the push or another message', async () => {
    const transport = new ScriptedClaudeTransport();
    const driver = new ClaudeChatDriver({ createTransport: () => transport });
    const { runtime } = makeRuntime(new FakeChatDriver(), { driverId: driver.id,
      startSession: () => driver.start({ agentId: 'agent-1', provider: 'claude-code', cwd: '/synthetic', binaryPath: 'synthetic-claude', level: 'ask' }) });
    const first = vi.fn(), second = vi.fn();
    await runtime.start();
    await runtime.sendMessage('one', { source: 'user', onReceipt: first });
    await runtime.sendMessage('two', { source: 'user', onReceipt: second });
    await flush();
    expect(first).not.toHaveBeenCalled();
    transport.emit({ kind: 'input_receipt', inputIds: [transport.sent[0].uuid] });
    await flush();
    expect(first).toHaveBeenCalledExactlyOnceWith('confirmed');
    expect(second).not.toHaveBeenCalled();
    await runtime.stop();
    expect(second).toHaveBeenCalledExactlyOnceWith('unconfirmed');
  });

  it('does not doubt a message Claude still has queued when the running turn ends', async () => {
    const transport = new ScriptedClaudeTransport();
    const driver = new ClaudeChatDriver({ createTransport: () => transport });
    const { runtime } = makeRuntime(new FakeChatDriver(), { driverId: driver.id,
      startSession: () => driver.start({ agentId: 'agent-1', provider: 'claude-code', cwd: '/synthetic', binaryPath: 'synthetic-claude', level: 'ask' }) });
    const first = vi.fn(), queued = vi.fn();
    await runtime.start();
    await runtime.sendMessage('one', { source: 'user', onReceipt: first });
    await flush();
    expect(await runtime.sendMessage('two', { source: 'user', delivery: 'queued', onReceipt: queued })).toMatchObject({ delivery: 'queued' });
    const end = async () => { transport.emit({ kind: 'turn_ended', subtype: 'success', isError: false }); await flush(); };
    await end();
    expect(first).toHaveBeenCalledExactlyOnceWith('unconfirmed');
    expect(queued).not.toHaveBeenCalled();
    transport.emit({ kind: 'input_receipt', inputIds: [transport.sent[1].uuid] }); await flush();
    expect(queued).toHaveBeenCalledExactlyOnceWith('confirmed');
    await runtime.stop();
  });

  it('reports doubt for queued messages a stopped runtime gave to a saved copy', async () => {
    const { runtime, turn } = await acknowledging(); const onReceipt = vi.fn();
    await runtime.start();
    await runtime.sendMessage('running', { source: 'user' }); await turn('start', 't1');
    await runtime.sendMessage('held', { source: 'user', onReceipt });
    const hold = runtime.freezeQueueForStop({ preserve: true });
    expect(onReceipt).not.toHaveBeenCalled();
    hold.release(true);
    expect(onReceipt).toHaveBeenCalledExactlyOnceWith('unconfirmed');
    await runtime.stop();
    expect(onReceipt).toHaveBeenCalledTimes(1);
  });

  it('reports doubt for queued messages when a stop keeps them for a saved copy', async () => {
    const { runtime, turn } = await acknowledging(); const onReceipt = vi.fn();
    await runtime.start();
    await runtime.sendMessage('running', { source: 'user' }); await turn('start', 't1');
    await runtime.sendMessage('held', { source: 'user', onReceipt });
    const hold = runtime.freezeQueueForStop({ preserve: true });
    await runtime.stop();
    expect(onReceipt).toHaveBeenCalledExactlyOnceWith('unconfirmed');
    hold.release(true);
    expect(onReceipt).toHaveBeenCalledTimes(1);
  });

  it('lets the sender that woke it follow its own message', async () => {
    const { runtime, acks } = await acknowledging(); const early = vi.fn(), late = vi.fn();
    await runtime.start('Handoff notes\n\nthe comment');
    expect(runtime.followMission('another comment', early)).toBe(false);
    expect(runtime.followMission('the comment', early)).toBe(true);
    acks[0]();
    expect(early).toHaveBeenCalledExactlyOnceWith('confirmed');
    expect(runtime.followMission('the comment', late)).toBe(true);
    expect(late).toHaveBeenCalledExactlyOnceWith('confirmed');
    await runtime.stop();
  });
});
