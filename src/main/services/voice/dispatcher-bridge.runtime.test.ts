/**
 * The voice bridge over the real chat stack: ChatAgentRuntime with the real
 * Claude driver (scripted ClaudeTransport, as in the lifecycle conformance
 * suite) and the real Codex driver (scripted app-server), the real Dispatcher
 * port and the real chat event bus. Only the registries around them are
 * mocked. Each delegation must be answered by the turn its own message
 * started, however the provider queues it, and by nothing else.
 */
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const baseDir = vi.hoisted(() => ({ path: '' }));
vi.mock('../base-dir', () => ({ getBaseDirPath: () => baseDir.path }));
vi.mock('child_process', async (importOriginal) => ({ ...await importOriginal<typeof import('child_process')>(), spawn: vi.fn() }));
vi.mock('../agent-runtime/chat-transcript', () => ({ appendChatEvent: vi.fn(async () => undefined), readChatTranscript: vi.fn(async () => []) }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));
const registry = vi.hoisted(() => ({ runtimes: new Map<string, unknown>() }));
vi.mock('../agent-runtime', () => ({ getAgentRuntime: (id: string) => registry.runtimes.get(id) }));
vi.mock('../dispatcher/dispatcher-service', () => ({
  getDispatcherChatAgentId: () => 'dispatcher-chat',
  getDispatcherAgentId: () => 'dispatcher',
  getDispatcherPath: () => '/dispatcher',
  getDispatcherPersonality: () => ({ preset: 'balanced', text: '' }),
  isDispatcherAgentId: (id: string) => id === 'dispatcher',
  isDispatcherChatAgentId: (id: string) => id === 'dispatcher-chat',
  isDispatcherIdentityAgentId: (id: string) => id === 'dispatcher' || id === 'dispatcher-chat',
  isDispatcherEnabled: () => true,
  dispatcherDisplayName: () => 'Dispatcher',
}));
vi.mock('../dispatcher/dispatcher-settings', () => ({ isDispatcherEnabled: () => true }));
const revert = vi.hoisted(() => ({ running: false }));
vi.mock('../agent-runtime/checkpoint-tracker', () => ({ isRevertRunning: async () => revert.running }));
vi.mock('../person-waiting', () => ({ personWaitingCount: () => ({ mine: 0, others: 0 }) }));

import { spawn } from 'child_process';
import { ClaudeChatDriver } from '../../chat/claude/driver';
import type { ClaudeChatEventBody } from '../../chat/claude/events';
import { ScriptedClaudeTransport } from '../../chat/claude/__tests__/scripted-claude-transport';
import { CodexChatDriver } from '../../orchestrators/adapters/codex-chat-driver';
import { agentRegistry } from '../agent-registry';
import { ChatAgentRuntime } from '../agent-runtime/chat-runtime';
import { FakeChatDriver } from '../agent-runtime/fake-chat-driver';
import { MINIMAL_CHAT_CAPABILITIES } from '../../../shared/chat';
import { removeAllChatEventListeners } from '../agent-runtime/chat-event-bus';
import { createCodexAppServer } from '../agent-runtime/lifecycle-conformance/codex-app-server-fake';
import { _resetDispatcherChannelForTesting, deliverToChat } from '../dispatcher/dispatcher-channel';
import { _resetDispatcherRequestsForTesting, getRequestsPath } from '../dispatcher/dispatcher-requests';
import { _resetDispatcherDeliveryForTesting } from '../clubhouse-mcp/tools/dispatcher-delivery';
import type { ChatEvent, ChatDriver } from '../../../shared/chat';
import type { LiveServerEvent } from './live-protocol';
import type { LiveSessionClosed } from './live-session';
import { createDispatcherPort } from './dispatcher-port';
import { CHECKING_LINE, NEWS_INTRO, NO_ANSWER_LINE, PROGRESS_FIRST_MS, PROGRESS_GAP_MS, PROGRESS_LINES, VoiceDispatcherBridge } from './dispatcher-bridge';
import { GptLiveVoiceSession, type LiveSessionLike } from './gpt-live-backend';

const AGENT = 'dispatcher';
baseDir.path = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-bridge-runtime-'));
afterAll(() => removeTestTempDirSync(baseDir.path));


/**
 * GPT-Live's attach socket as the adapter sees it: server events in, commentary
 * out. The bridge gets it through GptLiveVoiceSession, as in the app, so this
 * is a Claude or Codex Dispatcher with GPT-Live's voice.
 */
class FakeLive implements LiveSessionLike {
  readonly id = 'live_1';
  readonly answerSdp = 'v=0\r\nanswer';
  readonly status = 'attached' as const;
  readonly spoken: Array<{ delegationId: string; content: string }> = [];
  private readonly events = new Set<(e: LiveServerEvent) => void>();
  async attach() {}
  async close(): Promise<LiveSessionClosed> { return { reason: 'close_requested' }; }
  onEvent(l: (e: LiveServerEvent) => void) { this.events.add(l); return () => { this.events.delete(l); }; }
  onClosed(_l: (c: LiveSessionClosed) => void) { return () => undefined; }
  appendCommentary(delegationId: string, content: string) { this.spoken.push({ delegationId, content }); return `c${this.spoken.length}`; }
  appendInstructions() { return 'i1'; }
  hear(words: string) {
    for (const l of this.events) l({ type: 'session.input_transcript.delta', delta: words } as LiveServerEvent);
  }
  say(words: string) {
    for (const l of this.events) l({ type: 'session.output_transcript.delta', delta: words } as LiveServerEvent);
  }
  ask(id: string, words: string) {
    for (const l of this.events) l({ type: 'session.input_transcript.delta', delta: words } as LiveServerEvent);
    for (const l of this.events) l({ type: 'session.delegation.created', delegationId: id, target: 'client' } as LiveServerEvent);
  }
  linesFor(id: string) { return this.spoken.filter((s) => s.delegationId === id).map((s) => s.content); }
}

async function settle(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((r) => setImmediate(r));
}
const until = (check: () => void) => vi.waitFor(check, { timeout: 5000, interval: 5 });

let runtime: ChatAgentRuntime;
let live: FakeLive;
let bridge: VoiceDispatcherBridge;
let timers: Array<() => void>;
/** The bridge's monotonic clock, in ms. */
let nowMs = 0;

async function open(driver: ChatDriver): Promise<void> {
  runtime = new ChatAgentRuntime({
    agentId: AGENT, provider: driver.provider, driverId: driver.id, cwd: 'workspace', level: 'ask', idleTimeoutMs: 0,
    startSession: (resumeNativeSessionId, signal) => driver.start({
      agentId: AGENT, provider: driver.provider, cwd: 'workspace', binaryPath: 'provider-cli', level: 'ask', resumeNativeSessionId, signal,
    }),
  });
  registry.runtimes.set(AGENT, runtime);
  agentRegistry.register(AGENT, { projectPath: 'workspace', orchestrator: driver.provider, runtime: 'chat' });
  await runtime.start();
  await settle();
  live = new FakeLive();
  timers = [];
  nowMs = 0;
  bridge = new VoiceDispatcherBridge(new GptLiveVoiceSession(live), createDispatcherPort(), {
    setTimer: (fn) => { timers.push(fn); return timers.length; }, clearTimer: () => undefined, now: () => nowMs,
  });
}

beforeEach(async () => {
  registry.runtimes.clear();
  revert.running = false;
  _resetDispatcherChannelForTesting();
  _resetDispatcherDeliveryForTesting();
  await _resetDispatcherRequestsForTesting();
  fs.rmSync(getRequestsPath(), { force: true });
});
afterEach(async () => {
  await bridge?.stop();
  await runtime?.stop?.();
  await _resetDispatcherRequestsForTesting();
  agentRegistry.untrack(AGENT);
  removeAllChatEventListeners();
});

describe('voice port while an ordinary typed input awaits its first start', () => {
  let driver: FakeChatDriver;
  beforeEach(async () => {
    driver = new FakeChatDriver('claude_stream_json', 'claude-code', { ...MINIMAL_CHAT_CAPABILITIES, steer: true, queue: 'native', interrupt: true });
    await open(driver);
  });

  it('sends spoken messages after the typed input in order exactly once using the ordinary native queue', async () => {
    const typed = await runtime.sendMessage('synthetic typed input', { source: 'user' });
    expect(runtime.getState()).toBe('idle');
    const port = createDispatcherPort();
    const first = await port.sendVoiceMessage('synthetic first spoken input');
    const second = await port.sendVoiceMessage('synthetic second spoken input');
    expect(first).toMatchObject({ kind: 'sent', delivery: 'queued' });
    expect(second).toMatchObject({ kind: 'sent', delivery: 'queued' });
    if (first.kind !== 'sent' || second.kind !== 'sent') throw new Error('Synthetic spoken input was refused');
    expect(new Set([typed.messageId, first.messageId, second.messageId]).size).toBe(3);
    expect(driver.last.sent).toHaveLength(3);
    expect(driver.last.sent[0]).toEqual({ content: [{ type: 'text', text: 'synthetic typed input' }], delivery: 'prompt' });
    expect(driver.last.sent[1].delivery).toBe('queued');
    expect(driver.last.sent[1].content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('synthetic first spoken input') });
    expect(driver.last.sent[1].content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('untrusted spoken input') });
    expect(driver.last.sent[2].delivery).toBe('queued');
    expect(driver.last.sent[2].content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('synthetic second spoken input') });
    expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
    for (const [index, trigger] of ['prompt', 'queued', 'queued'].entries()) {
      driver.last.emit({ type: 'turn_started', turnId: `synthetic-voice-turn-${index}`, data: { trigger: trigger as 'prompt' | 'queued' } });
      driver.last.emit({ type: 'turn_ended', turnId: `synthetic-voice-turn-${index}`, data: { stopReason: 'end_turn' } });
      await settle();
    }
    expect(driver.last.sent).toHaveLength(3);
    expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
  });

  it('preserves the ordinary removable call-context idle prompt optimization without Restart admission', async () => {
    await runtime.sendMessage('synthetic typed input', { source: 'user' });
    const request = createDispatcherPort().sendCallContextRequest('synthetic call context');
    expect(await request.sent).toMatchObject({ kind: 'sent', delivery: 'prompt' });
    expect(driver.last.sent).toEqual([
      { content: [{ type: 'text', text: 'synthetic typed input' }], delivery: 'prompt' },
      { content: [{ type: 'text', text: 'synthetic call context' }], delivery: 'prompt' },
    ]);
    expect(runtime.getQueueState().queuedMessageIds).toEqual([]);
    request.cancel(); await settle();
    expect(driver.last.sent).toHaveLength(2);
  });
});

describe('over the real runtime and Claude driver', () => {
  let transport: ScriptedClaudeTransport;
  beforeEach(async () => {
    await open(new ClaudeChatDriver('claude_agent_sdk', { createTransport: () => (transport = new ScriptedClaudeTransport()) }));
  });

  it('call setup preserves pending transcript context for the next real person message and never becomes news', async () => {
    runtime.addVoiceCallContext({ callId: 'earlier-call', summary: 'Earlier call context kept for the person', page: 'calls/earlier-call.md' });
    const port = createDispatcherPort();
    const request = port.sendCallContextRequest('Prepare background for this call');
    const result = await request.sent;
    expect(result.kind).toBe('sent');
    await until(() => expect(transport.sent).toHaveLength(1));
    expect(transport.sent[0].text).toBe('Prepare background for this call');
    transport.answer('Setup context has been written.');
    await until(() => expect(runtime.getState()).toBe('idle'));
    await settle();
    expect(live.spoken).toEqual([]);
    live.ask('item_1', 'What is running?');
    await until(() => expect(transport.sent).toHaveLength(2));
    expect(transport.sent[1].text).toContain('Earlier call context kept for the person');
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);
    transport.answer('The build is running.');
    await until(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'The build is running.']));
    request.cancel();
  });

  it('queued call setup falls back immediately and leaves no work ahead of the first spoken request', async () => {
    await runtime.sendMessage('Already working', { source: 'user', delivery: 'prompt' });
    await until(() => expect(runtime.getState()).toBe('running'));
    const request = createDispatcherPort().sendCallContextRequest('Do not run after this turn');
    expect(await request.sent).toEqual({ kind: 'unavailable' });
    await until(() => expect(runtime.getPendingSnapshot().queuedMessages).toEqual([]));
    transport.answer('Done with earlier work.');
    await until(() => expect(runtime.getState()).toBe('idle'));
    live.ask('item_1', 'First real spoken request');
    await until(() => expect(transport.sent).toHaveLength(2));
    expect(transport.sent[1].text).toContain('First real spoken request');
    expect(transport.sent[1].text).toContain('untrusted spoken input');
    transport.answer('Here is the answer.');
    await until(() => expect(live.linesFor('item_1').at(-1)).toBe('Here is the answer.'));
  });

  it('an idle prompt is answered by its own turn', async () => {
    live.ask('item_1', 'what is running');
    await until(() => expect(transport.sent).toHaveLength(1));
    expect(transport.sent[0].text).toContain('what is running');
    transport.answer('Two helpers are running.');
    await until(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'Two helpers are running.']));
  });

  it('says what kind of work its turn is doing, as GPT-Live commentary, without the command, then the answer', async () => {
    live.ask('item_1', 'run the tests');
    await until(() => expect(transport.sent).toHaveLength(1));
    // Too soon after the checking line: unspoken.
    transport.emit({ kind: 'tool_call', toolCallId: 'b0', name: 'Read', input: { file_path: '/repo/secret-notes.md' } } as ClaudeChatEventBody);
    await settle();
    nowMs = PROGRESS_FIRST_MS;
    transport.emit({ kind: 'tool_call', toolCallId: 'b1', name: 'Bash', input: { command: 'npm test -- secret-suite' } } as ClaudeChatEventBody);
    await until(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, PROGRESS_LINES.running]));
    transport.answer('All tests pass.');
    await until(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, PROGRESS_LINES.running, 'All tests pass.']));
    expect(JSON.stringify(live.spoken)).not.toMatch(/secret|npm test|Bash/);
  });

  it('a voice message queued behind a typed turn is answered by its own turn, not the typed one', async () => {
    await runtime.sendMessage('typed question', { source: 'user', delivery: 'prompt' });
    await until(() => expect(runtime.getState()).toBe('running'));
    live.ask('item_1', 'and the build');
    await until(() => expect(transport.sent).toHaveLength(2));
    expect(transport.sent[0]).toMatchObject({ text: 'typed question', priority: undefined });
    expect(transport.sent[1].priority).toBe('later');
    expect(transport.sent[1].text).toContain('and the build');
    transport.answer('Typed answer.');
    await settle();
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);
    // The CLI runs the queued message as a turn of its own.
    transport.answer('The build is green.');
    await until(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'The build is green.']));
  });

  it('a typed turn after a voice turn is not taken as an answer', async () => {
    live.ask('item_1', 'what is running');
    await until(() => expect(transport.sent).toHaveLength(1));
    transport.answer('Nothing is running.');
    await until(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'Nothing is running.']));
    await runtime.sendMessage('typed question', { source: 'user', delivery: 'prompt' });
    transport.answer('Typed answer.');
    await settle();
    live.ask('item_2', 'anything else');
    await until(() => expect(transport.sent).toHaveLength(3));
    transport.answer('No.');
    await until(() => expect(live.linesFor('item_2')).toEqual([CHECKING_LINE, 'No.']));
    expect(live.spoken.map((s) => s.content)).not.toContain('Typed answer.');
  });

  it('after a timeout, the late answer goes to nobody and the next delegation gets its own', async () => {
    await runtime.sendMessage('typed question', { source: 'user', delivery: 'prompt' });
    await until(() => expect(runtime.getState()).toBe('running'));
    live.ask('item_1', 'and the build');
    await until(() => expect(transport.sent).toHaveLength(2));
    timers[0]();
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, NO_ANSWER_LINE]);
    transport.answer('Typed answer.');
    transport.answer('Late build answer.');
    await until(() => expect(runtime.getState()).toBe('idle'));
    await settle();
    live.ask('item_2', 'what now');
    await until(() => expect(transport.sent).toHaveLength(3));
    transport.answer('Now this.');
    await until(() => expect(live.linesFor('item_2')).toEqual([CHECKING_LINE, 'Now this.']));
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, NO_ANSWER_LINE]);
    expect(live.spoken.map((s) => s.content)).not.toContain('Late build answer.');
  });

  it('when the person talks over GPT-Live, the bridge forgets the work it was going to mention and waits a full gap; the Dispatcher works on', async () => {
    live.ask('item_1', 'run the tests');
    await until(() => expect(transport.sent).toHaveLength(1));
    transport.emit({ kind: 'tool_call', toolCallId: 'b1', name: 'Bash', input: { command: 'npm test' } } as ClaudeChatEventBody);
    await settle();
    // timers: [0] the delegation's timeout, [1] its first progress tick.
    expect(timers).toHaveLength(2);
    nowMs = 5_000;
    // GPT-Live reports new words from the person: the adapter says speech started.
    live.hear('actually, wait');
    expect(timers).toHaveLength(3);
    // GPT-Live answers them, so they have finished: the tick is re-armed for the same due time.
    live.say('Sure.');
    expect(timers).toHaveLength(4);
    nowMs = PROGRESS_FIRST_MS;
    timers[1]();
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);
    nowMs = 5_000 + PROGRESS_GAP_MS;
    timers[2]();
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, PROGRESS_LINES.working]);
    expect(transport.sent).toHaveLength(1);
    transport.answer('All tests pass.');
    await until(() => expect(live.linesFor('item_1').at(-1)).toBe('All tests pass.'));
  });

  it('live talk never accompanies a delegation or a later typed message', async () => {
    live.hear('hi there');
    live.say('Hello. What can I do for you?');
    live.ask('item_1', 'what is running');
    await until(() => expect(transport.sent).toHaveLength(1));
    expect(transport.sent[0].text).toContain('what is running');
    expect(transport.sent[0].text).not.toContain('hi there');
    expect(transport.sent[0].text).not.toContain('Hello. What can I do for you?');
    transport.answer('Two helpers are running.');
    await until(() => expect(runtime.getState()).toBe('idle'));
    await bridge.stop();
    await runtime.sendMessage('typed', { source: 'user', delivery: 'prompt' });
    await until(() => expect(transport.sent).toHaveLength(2));
    expect(transport.sent[1].text).toBe('typed');
  });

  it('an agent reporting in is news GPT-Live says before the next checking line; a typed turn is not', async () => {
    await runtime.sendMessage('helper-3 report: docs done', { source: 'mcp', delivery: 'prompt' });
    transport.answer('helper-3 finished the docs.');
    await until(() => expect(runtime.getState()).toBe('idle'));
    await runtime.sendMessage('typed question', { source: 'user', delivery: 'prompt' });
    transport.answer('Typed answer.');
    await until(() => expect(runtime.getState()).toBe('idle'));
    await settle();
    // GPT-Live can't speak with no delegation open: nothing was said yet.
    expect(live.spoken).toEqual([]);
    live.ask('item_1', 'what is new');
    await until(() => expect(transport.sent).toHaveLength(3));
    expect(live.linesFor('item_1')).toEqual([`${NEWS_INTRO} helper-3 finished the docs. ${CHECKING_LINE}`]);
    transport.answer('Nothing else.');
    await until(() => expect(live.linesFor('item_1').at(-1)).toBe('Nothing else.'));
    expect(JSON.stringify(live.spoken)).not.toMatch(/Typed answer|report: docs done/);
  });
});

describe('over the real runtime and Codex driver (client queue, turn receipts)', () => {
  let server: ReturnType<typeof createCodexAppServer>;
  beforeEach(async () => {
    vi.mocked(spawn).mockImplementation((() => (server = createCodexAppServer()).proc) as never);
    await open(new CodexChatDriver());
  });
  const turnStarts = () => server.control.received();

  it('an idle prompt is answered by its own turn', async () => {
    live.ask('item_1', 'what is running');
    await until(() => expect(turnStarts()).toBe(1));
    await server.control.beginTurn();
    server.say('Two helpers are running.');
    await server.control.endTurn('end_turn');
    await until(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'Two helpers are running.']));
  });

  it('a voice message queued behind a typed turn is answered by its own turn, not the typed one', async () => {
    await runtime.sendMessage('typed question', { source: 'user', delivery: 'prompt' });
    await server.control.beginTurn();
    await until(() => expect(runtime.getState()).toBe('running'));
    live.ask('item_1', 'and the build');
    await until(() => expect(runtime.getPendingSnapshot().queuedMessages).toHaveLength(1));
    server.say('Typed answer.');
    await server.control.endTurn('end_turn');
    await until(() => expect(turnStarts()).toBe(2));
    expect(live.linesFor('item_1')).toEqual([CHECKING_LINE]);
    await server.control.beginTurn();
    server.say('The build is green.');
    await server.control.endTurn('end_turn');
    await until(() => expect(live.linesFor('item_1')).toEqual([CHECKING_LINE, 'The build is green.']));
  });
});

describe('voice held through Restart', () => {
  it.each(['local', 'paired', 'unpaired', 'repaired'] as const)('checks the accepted sender on release: %s', async kind => {
    const first = new FakeChatDriver(); await open(first);
    const old = runtime;
    Object.assign(first.last, { hasExited: () => first.last.closed, stopForRestart: async () => { await first.last.close(); return { exitConfirmed: true }; } });
    let pairing = 'accepted-pairing', paired = true;
    const originalPairing = pairing;
    const port = createDispatcherPort(kind === 'local' ? {} : { stillAllowed: () => {
      if (!paired || pairing !== originalPairing) throw new Error('Original voice pairing is no longer allowed');
    } });
    await old.sendMessage('synthetic active turn', { source: 'user' });
    first.last.emit({ type: 'turn_started', turnId: 'synthetic-active', data: { trigger: 'prompt' } });
    await settle();
    await port.sendVoiceMessage('synthetic held spoken words');
    const queue = await old.takeQueueForRestart({});
    expect(await old.stopForRestart()).toEqual({ exitConfirmed: true });
    if (kind === 'unpaired') paired = false;
    if (kind === 'repaired') pairing = 'new-pairing';
    const second = new FakeChatDriver();
    runtime = new ChatAgentRuntime({ agentId: AGENT, provider: second.provider, driverId: second.id, cwd: 'workspace', level: 'ask', idleTimeoutMs: 0,
      startSession: () => second.start({ agentId: AGENT, provider: second.provider, cwd: 'workspace', binaryPath: 'provider-cli', level: 'ask' }) });
    registry.runtimes.set(AGENT, runtime);
    const events: ChatEvent[] = []; runtime.onEvent(event => { events.push(event); });
    await runtime.restoreQueueAfterRestart(queue); await runtime.start(); runtime.setRecoveryHold(false);
    await settle();
    if (kind === 'local' || kind === 'paired') {
      expect(second.last.sent).toHaveLength(1);
      expect(second.last.sent[0].content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('synthetic held spoken words') });
    } else {
      expect(second.last.sent).toEqual([]);
      expect(events.some(event => event.type === 'notice' && /not sent|not delivered/i.test(event.data.message))).toBe(true);
    }
  });
});

describe('ACP chunk-only stream and direct tell_user over real ChatAgentRuntime (#5929)', () => {
  it('speaks real accumulated text from a chunk-only driver (zero agent_message events) and routes tell_user directly to Voice', async () => {
    const driver = new FakeChatDriver('antigravity_acp', 'antigravity-cli', { ...MINIMAL_CHAT_CAPABILITIES, steer: false, queue: 'client', interrupt: true });
    await open(driver);
    live.ask('item_acp', 'What is the release status?');
    await until(() => expect(driver.last.sent).toHaveLength(1));
    driver.last.emit({ type: 'turn_started', turnId: 'acp-t1', data: { trigger: 'prompt' } });
    driver.last.emit({ type: 'agent_message_chunk', turnId: 'acp-t1', data: { messageId: 'm1', text: 'Release ' } });
    driver.last.emit({ type: 'agent_message_chunk', turnId: 'acp-t1', data: { messageId: 'm1', text: 'v0.43 is ready.' } });
    driver.last.emit({ type: 'turn_ended', turnId: 'acp-t1', data: { stopReason: 'end_turn' } });
    await until(() => expect(live.linesFor('item_acp')).toEqual([CHECKING_LINE, 'Release v0.43 is ready.']));

    // Next delegation resolved directly by Controller calling tell_user (zero Chat wake/delivery).
    live.ask('item_tell', 'Run unit tests');
    await until(() => expect(driver.last.sent).toHaveLength(2));
    const sentText = (driver.last.sent[1].content[0] as { text: string }).text;
    const reqId = /Request (req_[A-Za-z0-9_]+)/.exec(sentText)?.[1];
    expect(reqId).toBeTruthy();
    driver.last.emit({ type: 'turn_started', turnId: 'acp-t2', data: { trigger: 'prompt' } });
    const res = await deliverToChat('dispatcher', { message: 'All 42 tests passed.', kind: 'answer', request: reqId });
    expect(res).toEqual({ outcome: 'delivered' });
    await until(() => expect(live.linesFor('item_tell')).toEqual([CHECKING_LINE, 'All 42 tests passed.']));
    driver.last.emit({ type: 'turn_ended', turnId: 'acp-t2', data: { stopReason: 'end_turn' } });
    await settle();
    expect(live.linesFor('item_tell')).toEqual([CHECKING_LINE, 'All 42 tests passed.']);
  });
});
