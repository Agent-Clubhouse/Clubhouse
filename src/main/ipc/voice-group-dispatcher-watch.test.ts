/**
 * The group call is told to check this computer's Dispatcher when it is
 * turned off or stops, and its chat agent exiting (#5189).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  changed: [] as Array<(state: { enabled: boolean; running: boolean }) => void>,
  exits: [] as Array<(agentId: string, code: number) => void>,
  checked: vi.fn(async () => undefined),
}));

vi.mock('../services/dispatcher/dispatcher-service', () => ({
  onDispatcherChanged: (fn: (state: { enabled: boolean; running: boolean }) => void) => { h.changed.push(fn); return () => { h.changed.splice(h.changed.indexOf(fn), 1); }; },
  getDispatcherChatAgentId: () => 'chat-1',
}));
vi.mock('../services/agent-exit-broadcast', () => ({
  onAgentExit: (fn: (agentId: string, code: number) => void) => { h.exits.push(fn); return () => { h.exits.splice(h.exits.indexOf(fn), 1); }; },
}));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));

import { registerGroupDispatcherCheck } from '../services/voice/group/group-call-lifecycle';
import { _unwatchDispatcherForGroupCallsForTesting, watchDispatcherForGroupCalls } from './voice-group-dispatcher-watch';

const settle = async (): Promise<void> => { await vi.waitFor(() => undefined); for (let i = 0; i < 20; i++) await Promise.resolve(); };

beforeEach(() => {
  _unwatchDispatcherForGroupCallsForTesting();
  h.checked.mockClear();
  registerGroupDispatcherCheck(h.checked);
  watchDispatcherForGroupCalls();
});

describe('watchDispatcherForGroupCalls', () => {
  it('needs no group service until a desktop or phone loads it', async () => {
    registerGroupDispatcherCheck(undefined);
    h.changed[0]({ enabled: false, running: false });
    h.exits[0]('chat-1', 0);
    await settle();
    expect(h.checked).not.toHaveBeenCalled();
    registerGroupDispatcherCheck(h.checked);
    h.exits[0]('chat-1', 0);
    await settle();
    expect(h.checked).toHaveBeenCalledTimes(1);
  });

  it('installs once', () => {
    watchDispatcherForGroupCalls();
    expect(h.changed).toHaveLength(1);
    expect(h.exits).toHaveLength(1);
  });

  it('checks the call when the Dispatcher is turned off or stops, not on other changes', async () => {
    h.changed[0]({ enabled: true, running: true });
    await settle();
    expect(h.checked).not.toHaveBeenCalled();
    h.changed[0]({ enabled: false, running: true });
    await settle();
    expect(h.checked).toHaveBeenCalledTimes(1);
    h.changed[0]({ enabled: true, running: false });
    await settle();
    expect(h.checked).toHaveBeenCalledTimes(2);
  });

  it('checks the call when the Dispatcher\'s chat exits, not when another agent does', async () => {
    h.exits[0]('agent-x', 0);
    await settle();
    expect(h.checked).not.toHaveBeenCalled();
    h.exits[0]('chat-1', 0);
    await settle();
    expect(h.checked).toHaveBeenCalledTimes(1);
  });
});
