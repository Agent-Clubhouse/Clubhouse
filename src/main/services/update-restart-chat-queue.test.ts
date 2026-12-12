/**
 * #4703: a remote "Restart now" closes agent work, interrupts each working
 * agent, then checks nothing is still working before shutdown. A chat agent
 * whose queued message is held by the closed work gate cannot start it, so it
 * must not read as working, or the restart is refused after the interrupt.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MINIMAL_CHAT_CAPABILITIES, type ChatCapabilities } from '../../shared/chat';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '1.0.0' } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-runtime/chat-transcript', () => ({
  agentMediaDir: (agentId: string) => `/tmp/${agentId}/media`,
  appendChatEvent: vi.fn(async () => {}),
  readChatTranscript: vi.fn(async () => []),
}));
vi.mock('../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: () => {} }));

import { ChatAgentRuntime } from './agent-runtime/chat-runtime';
import { FakeChatDriver } from './agent-runtime/fake-chat-driver';
import { clearChatRuntimes, registerChatRuntime } from './agent-runtime';
import { agentRegistry } from './agent-registry';
import { closeAgentWork, reopenLaunches } from './launch-gate';
import { getLiveAgentsForUpdate } from './restart-session-service';

const STEERLESS: ChatCapabilities = { ...MINIMAL_CHAT_CAPABILITIES, steer: false, queue: 'client', interrupt: true };

async function flush(times = 10): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((r) => setImmediate(r));
}

function makeRuntime(driver: FakeChatDriver) {
  let n = 0;
  return new ChatAgentRuntime({
    agentId: 'chat-1', provider: 'claude-code', driverId: driver.id, cwd: '/repo', level: 'ask', idleTimeoutMs: 0,
    startSession: (resumeId) => driver.start({
      agentId: 'chat-1', provider: 'claude-code', cwd: '/repo', binaryPath: '/bin/claude', level: 'ask', resumeNativeSessionId: resumeId,
    }),
    newId: () => `id-${++n}`,
    now: () => 1000,
  });
}

const working = () => getLiveAgentsForUpdate({ includePendingWork: true }).find((a) => a.agentId === 'chat-1')?.isWorking;

describe('update restart: chat agents with held queued messages (#4703)', () => {
  let runtime: ChatAgentRuntime;
  let driver: FakeChatDriver;

  beforeEach(async () => {
    driver = new FakeChatDriver('claude_stream_json', 'claude-code', STEERLESS);
    runtime = makeRuntime(driver);
    await runtime.start();
    agentRegistry.register('chat-1', { projectPath: '/repo', orchestrator: 'claude-code', runtime: 'chat' });
    registerChatRuntime(runtime);
  });

  afterEach(async () => {
    reopenLaunches();
    await runtime.stop();
    clearChatRuntimes();
    agentRegistry.untrack('chat-1');
  });

  it('reads idle once the interrupted turn ends, though a queued message is held for the restart', async () => {
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    await flush();
    await runtime.sendMessage('queued work', { source: 'user', delivery: 'queued' });
    expect(working()).toBe(true);

    // Restart now: work closes, then the interrupt ends the turn.
    closeAgentWork();
    expect(working()).toBe(true);
    await runtime.interrupt();
    expect(driver.last.interrupts).toBe(1);
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'cancelled' } });
    await flush();

    // The message is still held, unsent, and can't start while work is closed.
    expect(runtime.getQueueState().queuedMessageIds).toHaveLength(1);
    expect(driver.last.sent).toEqual([]);
    expect(working()).toBe(false);
  });

  it('still counts the held message as work while agent work is open (Restart when idle waits for it)', async () => {
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    await flush();
    await runtime.sendMessage('queued work', { source: 'user', delivery: 'queued' });
    closeAgentWork();
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    // A cancelled restart reopens work; the held message drains and is work again.
    reopenLaunches();
    await flush();
    expect(driver.last.sent).toHaveLength(1);
    expect(working()).toBe(true);
  });

  it('counts a message the CLI accepted before its turn starts only with pending work (the desktop gate asks for it)', async () => {
    await runtime.sendMessage('new work', { source: 'user' });
    await flush();
    expect(driver.last.sent).toHaveLength(1);
    // No turn_started yet: the state still reads idle, so only pending work shows it.
    expect(runtime.getState()).toBe('idle');
    expect(getLiveAgentsForUpdate().find((a) => a.agentId === 'chat-1')?.isWorking).toBe(false);
    expect(working()).toBe(true);
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    expect(working()).toBe(false);
  });

  it('still counts a turn that runs after work closed', async () => {
    closeAgentWork();
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    await flush();
    expect(working()).toBe(true);
  });
});
