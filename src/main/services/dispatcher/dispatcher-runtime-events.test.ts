import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentRuntime, ChatEvent } from '../../../shared/chat';
import { publishChatEvent, removeAllChatEventListeners } from '../agent-runtime/chat-event-bus';
import { onDispatcherRuntimeEvent } from './dispatcher-runtime-events';
import { _resetDispatcherProcessExitsForTesting, getDispatcherProcessLoss, noteDispatcherProcessExit } from './dispatcher-process-exits';

const h = vi.hoisted(() => ({ runtime: undefined as AgentRuntime | undefined }));
vi.mock('../agent-runtime', () => ({ getAgentRuntime: () => h.runtime }));
afterEach(() => { removeAllChatEventListeners(); h.runtime = undefined; _resetDispatcherProcessExitsForTesting(); });
const event = (type: ChatEvent['type'], data: unknown) => ({ agentId: 'work', sessionId: 's', seq: 1, ts: 1, type, data } as ChatEvent);

describe('main-only Dispatcher runtime observation', () => {
  it('passes on the matching agents\' events, including the end of a session, until released', () => {
    h.runtime = { getSessionId: () => 's' } as unknown as AgentRuntime;
    const listener = vi.fn(noteDispatcherProcessExit);
    const off = onDispatcherRuntimeEvent((id) => id === 'work', listener);
    const live = event('turn_started', { trigger: 'prompt' });
    publishChatEvent(live);
    publishChatEvent({ ...live, agentId: 'other' });
    expect(listener).toHaveBeenCalledExactlyOnceWith(live);
    publishChatEvent(event('session_ended', { reason: 'error', processExitConfirmed: true }));
    expect(getDispatcherProcessLoss('work')).toEqual({ sessionId: 's', confirmed: true });
    off();
    publishChatEvent(live);
    expect(listener).toHaveBeenCalledTimes(2);
  });
  it('does not accept an event of a replaced session', () => {
    h.runtime = { getSessionId: () => 'newer' } as unknown as AgentRuntime;
    const listener = vi.fn();
    onDispatcherRuntimeEvent(() => true, listener);
    publishChatEvent(event('session_ended', { reason: 'error', processExitConfirmed: true }));
    expect(listener).not.toHaveBeenCalled();
  });
  it('never infers physical exit from an exit code, and clears a launch fact at a new start', () => {
    noteDispatcherProcessExit(event('session_ended', { reason: 'process_exit', exitCode: 0 }));
    expect(getDispatcherProcessLoss('work')?.confirmed).toBe(false);
    noteDispatcherProcessExit(event('session_ended', { reason: 'error', processExitConfirmed: true }));
    expect(getDispatcherProcessLoss('work')?.confirmed).toBe(true);
    noteDispatcherProcessExit(event('session_started', {}));
    expect(getDispatcherProcessLoss('work')).toBeUndefined();
  });
});
