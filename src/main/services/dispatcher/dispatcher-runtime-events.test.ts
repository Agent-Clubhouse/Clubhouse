import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentRuntime, ChatEvent } from '../../../shared/chat';
import { captureInstallationOutput, publishChatEvent, removeAllChatEventListeners } from '../agent-runtime/chat-event-bus';
import { onDispatcherRuntimeEvent } from './dispatcher-runtime-events';
import { _resetDispatcherProcessExitsForTesting, getDispatcherProcessLoss, noteDispatcherProcessExit } from './dispatcher-process-exits';

const h = vi.hoisted(() => ({ runtime: undefined as AgentRuntime | undefined }));
vi.mock('../agent-runtime', () => ({ getAgentRuntime: () => h.runtime }));
afterEach(() => { removeAllChatEventListeners(); h.runtime = undefined; _resetDispatcherProcessExitsForTesting(); });
const event = (type: ChatEvent['type'], data: unknown) => ({ agentId: 'work', sessionId: 's', seq: 1, ts: 1, type, data } as ChatEvent);
function fixture() {
  const events = new Set<(e: ChatEvent) => void>();
  const exits = new Set<() => void>();
  const rt = { getSessionId: () => 's',
    onEvent: (listener: (e: ChatEvent) => void) => { events.add(listener); return () => { events.delete(listener); }; },
    onExit: (listener: () => void) => { exits.add(listener); return () => { exits.delete(listener); }; },
  } as unknown as AgentRuntime;
  h.runtime = rt;
  let stale = false;
  const origin = { agentId: 'work', sessionId: 's', generation: 1, isRuntime: (candidate: unknown) => candidate === rt, stale: () => stale };
  return { rt, origin, events, exits, retire: () => { stale = true; } };
}

describe('main-only Dispatcher runtime observation', () => {
  it('observes current installation output, and only its terminal fact after retirement', () => {
    const f = fixture(), listener = vi.fn(noteDispatcherProcessExit);
    const off = onDispatcherRuntimeEvent((id) => id === 'work', listener);
    const live = event('turn_started', { trigger: 'prompt' });
    const captured = captureInstallationOutput(f.origin);
    publishChatEvent(live, f.origin.stale, captured);
    expect(listener).toHaveBeenCalledExactlyOnceWith(live);
    f.retire();
    for (const deliver of f.events) deliver(event('agent_message_chunk', { messageId: 'old', text: 'retired output' }));
    expect(listener).toHaveBeenCalledTimes(1);
    const ended = event('session_ended', { reason: 'error', processExitConfirmed: true });
    for (const deliver of f.events) deliver(ended);
    expect(getDispatcherProcessLoss('work')).toEqual({ sessionId: 's', confirmed: true });
    h.runtime = undefined;
    for (const deliver of [...f.exits]) deliver();
    expect(f.events.size).toBe(0); expect(f.exits.size).toBe(0);
    off();
  });
  it('does not accept a stale installation or a terminal fact from a replaced runtime', () => {
    const f = fixture(), listener = vi.fn();
    const off = onDispatcherRuntimeEvent(() => true, listener);
    const captured = captureInstallationOutput(f.origin);
    f.retire(); publishChatEvent(event('turn_started', {}), f.origin.stale, captured);
    h.runtime = {} as AgentRuntime;
    for (const deliver of f.events) deliver(event('session_ended', { reason: 'error', processExitConfirmed: true }));
    expect(listener).not.toHaveBeenCalled(); off();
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
