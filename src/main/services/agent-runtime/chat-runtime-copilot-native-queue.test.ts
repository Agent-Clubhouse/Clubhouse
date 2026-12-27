/**
 * The real Copilot SDK driver under the real chat runtime, with native queued
 * submissions (#5187) and model switches (#6308). The launch and SDK transport are in-process fakes: no CLI,
 * child process, socket, credential or network is used, and the SDK events are
 * synthetic recordings of what the CLI sends for a queued pair.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatEvent } from '../../../shared/chat';

const transcript: ChatEvent[] = [];
const fake = vi.hoisted(() => ({
  configs: [] as any[],
  sends: [] as Array<{ prompt: string; mode?: string }>,
  launch: vi.fn(),
  switchModel: vi.fn(),
}));
vi.mock('./chat-transcript', () => ({
  agentMediaDir: (agentId: string) => `/tmp/copilot-native-queue-test/${agentId}/media`,
  appendChatEvent: vi.fn(async (e: ChatEvent) => { transcript.push(e); }),
  readChatTranscript: vi.fn(async () => []),
}));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));
vi.mock('../../chat/copilot/launch', () => ({
  CopilotLaunchError: class extends Error {},
  launchCopilotServer: fake.launch,
}));
vi.mock('../../chat/copilot/sdk-loader', () => ({
  loadCopilotSdk: async () => ({
    RuntimeConnection: { forTcp: (host: string, port: number) => ({ kind: 'tcp', host, port }) },
    CopilotClient: class {
      start = async () => {};
      getStatus = async () => ({ version: 'fixture' });
      getAuthStatus = async () => ({ isAuthenticated: true });
      listModels = async () => [];
      createSession = async (config: unknown) => {
        fake.configs.push(config);
        return {
          sessionId: 'synthetic-copilot-session',
          switchModel: fake.switchModel,
          send: async (options: { prompt: string; mode?: string }) => { fake.sends.push(options); return `message-${fake.sends.length}`; },
          rpc: {
            mode: { set: async () => {} }, model: { getCurrent: async () => ({ modelId: 'fake' }) },
            commands: { list: async () => ({ commands: [{ name: 'model' }] }), invoke: async () => ({ kind: 'set-model', model: 'small' }) },
          },
          disconnect: async () => {},
        };
      };
      resumeSession = async () => { throw new Error('session not found'); };
      stop = async () => {};
      forceStop = async () => {};
    },
  }),
}));

import { CopilotSdkChatDriver } from '../../chat/copilot/driver';
import { ChatAgentRuntime } from './chat-runtime';
import { removeAllChatEventListeners } from './chat-event-bus';

async function flush(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((r) => setImmediate(r));
}

const AGENT = 'synthetic-copilot-agent';
let runtime: ChatAgentRuntime | undefined;

beforeEach(() => {
  transcript.length = 0;
  fake.configs.length = 0;
  fake.sends.length = 0;
  removeAllChatEventListeners();
  fake.launch.mockReset().mockImplementation(() => {
    let exit!: () => void;
    const exited = new Promise<void>((resolve) => { exit = resolve; });
    return { host: '127.0.0.1', port: 12345, connectionToken: 'fake', exited, kill: async () => exit(), stderrTail: () => '', exitCode: () => null };
  });
});

afterEach(async () => {
  await runtime?.stop();
  runtime = undefined;
  removeAllChatEventListeners();
});

async function open(options: { effort?: string; routeQuestion?: () => Promise<null> } = {}): Promise<ChatAgentRuntime> {
  const driver = new CopilotSdkChatDriver();
  let n = 0;
  const rt = new ChatAgentRuntime({
    agentId: AGENT, provider: 'copilot-cli', driverId: driver.id, cwd: '/synthetic', level: 'ask', idleTimeoutMs: 0,
    routeQuestion: options.routeQuestion,
    startSession: (resumeId) => driver.start({ agentId: AGENT, provider: 'copilot-cli', cwd: '/synthetic', binaryPath: 'installed-copilot', level: 'ask', resumeNativeSessionId: resumeId, effort: options.effort }),
    newId: () => `id-${++n}`,
    now: () => 1000,
  });
  runtime = rt;
  await rt.start();
  await flush();
  return rt;
}

/** A recorded SDK event, delivered the way the SDK's session callback delivers it. */
const sdk = (event: { type: string; data: Record<string, unknown> }) => fake.configs[0].events.onEvent(event);
const turns = () => transcript.flatMap((event): Array<Array<string | undefined>> => event.type === 'turn_started' ? [['turn_started', event.turnId, event.data.trigger]]
  : event.type === 'turn_ended' ? [['turn_ended', event.turnId]] : []);
const sentPrompts = () => fake.sends.map((send) => [send.prompt, send.mode]);

describe('Copilot model decisions under the chat runtime (#6308)', () => {
  it.each(['picker', '/model', 'startup'])('keeps %s decisions with the user across turn boundaries and settles exactly once', async source => {
    const target = source === 'startup' ? 'fake' : 'small';
    fake.switchModel.mockResolvedValueOnce({ status: 'confirmation_required' })
      .mockResolvedValueOnce({ status: 'applied', modelId: target });
    const routeQuestion = vi.fn(async (): Promise<null> => null);
    const rt = await open({ routeQuestion, effort: source === 'startup' ? 'high' : undefined });
    if (source === '/model') await rt.sendMessage('/model small', { source: 'user' });
    if (source === 'picker') {
      await rt.sendMessage('in progress', { source: 'user' });
      expect(await rt.setModel('small')).toMatchObject({ status: 'confirmation_required' });
      sdk({ type: 'session.idle', data: {} });
    }
    await flush();
    expect(rt.getState()).toBe('waiting_input');
    expect(routeQuestion).not.toHaveBeenCalled();
    expect(rt.getPendingAsks()?.questions).toMatchObject([{ userOnly: true }]);
    const question = rt.getPendingAsks()!.questions[0];
    expect(question.turnId).toBeUndefined();
    expect(transcript.some(e => e.type === 'model_changed')).toBe(false);
    await expect(rt.answerQuestion(question.requestId, { decision: 'wrong' })).rejects.toThrow(/Choose/);
    await rt.answerQuestion(question.requestId, { decision: 'compact' });
    await flush();
    expect(fake.switchModel).toHaveBeenCalledTimes(2);
    expect(transcript.filter(e => e.type === 'question_resolved')).toHaveLength(1);
    expect(transcript.filter(e => e.type === 'model_changed')).toMatchObject([{ data: { modelId: target } }]);
    expect(rt.getPendingAsks()?.questions).toEqual([]);
    expect(rt.getState()).toBe('idle');
    await expect(rt.answerQuestion(question.requestId, { decision: 'compact' })).rejects.toThrow(/already answered/);
  });

  it('retires a decision on session replacement, even for a repeat selection', async () => {
    fake.switchModel.mockResolvedValue({ status: 'confirmation_required' });
    const rt = await open();
    await rt.setModel('small');
    await flush();
    const old = rt.getPendingAsks()!.questions[0].requestId;
    await rt.clearContext();
    await rt.setModel('small');
    await flush();
    const current = rt.getPendingAsks()!.questions[0].requestId;
    expect(current).not.toBe(old);
    await expect(rt.answerQuestion(old, { decision: 'compact' })).rejects.toThrow(/already answered/);
    fake.switchModel.mockResolvedValueOnce({ status: 'cancelled' });
    await rt.answerQuestion(current, { decision: 'cancel' });
    await flush();
    expect(fake.switchModel.mock.calls).toEqual([['small', undefined], ['small', undefined], ['small', { compactionDecision: 'cancel' }]]);
    expect(rt.getState()).toBe('idle');
    expect(transcript.some(e => e.type === 'model_changed')).toBe(false);
  });
});

describe('Copilot native queued pair under the chat runtime (#5187)', () => {
  it('holds a client-queued item across the pair\'s turn boundaries and sends it once after the last queued turn ends', async () => {
    const rt = await open();
    await rt.sendMessage('first prompt', { source: 'user' });
    await flush();
    expect(sentPrompts()).toEqual([['first prompt', undefined]]);

    // The recorded CLI stream for the first turn passes through the driver's normalization.
    sdk({ type: 'assistant.message_delta', data: { messageId: 'synthetic-reply', deltaContent: 'Working' } });
    sdk({ type: 'assistant.message', data: { messageId: 'synthetic-reply', content: 'Working' } });
    await flush();
    expect(transcript.some((event) => event.type === 'agent_message_chunk')).toBe(true);
    expect(transcript.some((event) => event.type === 'agent_message')).toBe(true);

    const q1 = await rt.sendMessage('native queued one', { source: 'user', delivery: 'queued' });
    const q2 = await rt.sendMessage('native queued two', { source: 'user', delivery: 'queued' });
    expect([q1.delivery, q2.delivery]).toEqual(['queued', 'queued']);
    expect(sentPrompts()).toEqual([['first prompt', undefined], ['native queued one', 'enqueue'], ['native queued two', 'enqueue']]);
    const held = await rt.sendMessage('held action input', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-held-action' } });
    expect(held.delivery).toBe('queued');
    expect(rt.getQueueState().queuedMessageIds).toEqual([held.messageId]);
    expect(fake.sends).toHaveLength(3);

    // Premature-drain control: the first turn ends into the first queued turn with no idle
    // between, while the second queued submission has not started. Nothing is released.
    sdk({ type: 'user.message', data: { delivery: 'queued', content: 'native queued one' } });
    await flush();
    expect(turns()).toEqual([['turn_started', 'turn-1', 'prompt'], ['turn_ended', 'turn-1'], ['turn_started', 'turn-2', 'queued']]);
    expect(fake.sends).toHaveLength(3);
    expect(rt.getQueueState().queuedMessageIds).toEqual([held.messageId]);

    // The second queued turn starts; the pair's fences are now spent but a turn is running.
    sdk({ type: 'user.message', data: { delivery: 'queued', content: 'native queued two' } });
    await flush();
    expect(turns().slice(-2)).toEqual([['turn_ended', 'turn-2'], ['turn_started', 'turn-3', 'queued']]);
    expect(fake.sends).toHaveLength(3);
    expect(rt.getQueueState().queuedMessageIds).toEqual([held.messageId]);
    expect(rt.getPendingWorkDiagnostic().pendingTurnsCount).toBe(0);

    // The run goes idle once, after everything queued. Only now does the held item send.
    sdk({ type: 'session.idle', data: {} });
    await flush();
    expect(turns().slice(-2)).toEqual([['turn_ended', 'turn-3'], ['turn_started', 'turn-4', 'prompt']]);
    expect(sentPrompts().slice(3)).toEqual([[expect.stringContaining('held action input'), undefined]]);
    expect(fake.sends).toHaveLength(4);
    expect(rt.getQueueState().queuedMessageIds).toEqual([]);

    // Late-drain control: nothing further sends, and the delivered item is not sent twice.
    await flush();
    expect(fake.sends).toHaveLength(4);
    sdk({ type: 'session.idle', data: {} });
    await flush();
    expect(fake.sends).toHaveLength(4);
    expect(rt.getPendingWorkDiagnostic().pendingTurnsCount).toBe(0);
  });

  it('control: with no native queued pair outstanding, the held item sends as soon as the turn goes idle', async () => {
    const rt = await open();
    await rt.sendMessage('first prompt', { source: 'user' });
    await flush();
    const held = await rt.sendMessage('held action input', { source: 'action', delivery: 'queued', actionQueue: { actionId: 'synthetic-held-action' } });
    expect(held.delivery).toBe('queued');
    expect(fake.sends).toHaveLength(1);
    sdk({ type: 'session.idle', data: {} });
    await flush();
    expect(turns()).toEqual([['turn_started', 'turn-1', 'prompt'], ['turn_ended', 'turn-1'], ['turn_started', 'turn-2', 'prompt']]);
    expect(sentPrompts().slice(1)).toEqual([[expect.stringContaining('held action input'), undefined]]);
    expect(rt.getQueueState().queuedMessageIds).toEqual([]);
  });
});
