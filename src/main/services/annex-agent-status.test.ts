import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentDetailedStatus, AgentHookEvent } from '../../shared/types';
import {
  agentLastActivity, detailedStatusCache, getAgentExecutionMode, getDetailedStatus, hookEventToDetailedStatus,
  isAgentRunning, lastActivityAt, noteAgentActivity,
} from './annex-agent-status';

const runtime = vi.hoisted(() => ({
  pty: vi.fn(), headless: vi.fn(), chat: vi.fn(), get: vi.fn(), prompt: vi.fn(),
}));
vi.mock('./pty-manager', () => ({ isRunning: runtime.pty }));
vi.mock('./agent-system', () => ({ isHeadlessAgent: runtime.headless }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: runtime.get, isChatAgent: runtime.chat }));
vi.mock('./terminal-prompt-state', () => ({ terminalPromptState: { get: runtime.prompt } }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
});
afterEach(() => {
  agentLastActivity.clear();
  detailedStatusCache.clear();
  vi.useRealTimers();
});

describe('Annex agent status', () => {
  it.each([
    [false, false, false, false, 'pty'],
    [true, false, false, true, 'pty'],
    [false, true, false, true, 'headless'],
    [false, false, true, true, 'chat'],
    [true, true, true, true, 'chat'],
  ] as const)('reports pty=%s, headless=%s, chat=%s', (pty, headless, chat, running, mode) => {
    runtime.pty.mockImplementation((id: string) => id === 'a' && pty);
    runtime.headless.mockImplementation((id: string) => id === 'a' && headless);
    runtime.chat.mockImplementation((id: string) => id === 'a' && chat);
    expect(isAgentRunning('a')).toBe(running);
    expect(getAgentExecutionMode('a')).toBe(mode);
    expect(isAgentRunning('b')).toBe(false);
  });

  it.each([
    [{ kind: 'pre_tool', toolVerb: 'Editing', toolName: 'Edit' }, 'working', 'Editing'],
    [{ kind: 'pre_tool', toolVerb: '' }, 'working', 'Working'],
    [{ kind: 'post_tool' }, 'idle', 'Thinking'],
    [{ kind: 'tool_error', toolName: 'Read' }, 'tool_error', 'Read failed'],
    [{ kind: 'tool_error' }, 'tool_error', 'Tool failed'],
    [{ kind: 'stop' }, 'idle', 'Idle'],
    [{ kind: 'notification', message: 'Done' }, 'idle', 'Done'],
    [{ kind: 'notification', message: '' }, 'idle', 'Notification'],
    [{ kind: 'permission_request', permissionReason: 'Allow?' }, 'needs_permission', 'Allow?'],
    [{ kind: 'permission_request', permissionReason: '' }, 'needs_permission', 'Needs permission'],
    [{ kind: 'permission_resolved' }, 'idle', 'Thinking'],
    [{ kind: 'future_event' as AgentHookEvent['kind'] }, 'idle', 'Idle'],
  ] satisfies [Omit<AgentHookEvent, 'timestamp'>, string, string][])('translates %j', (event, state, message) => {
    const hook: AgentHookEvent = { ...event, timestamp: 42 };
    expect(hookEventToDetailedStatus(hook)).toEqual({
      state, message, timestamp: 42, toolName: hook.toolName,
    });
  });

  it('prefers the terminal state over tool metadata', () => {
    expect(hookEventToDetailedStatus({ kind: 'pre_tool', toolName: 'Read', terminalState: 'idle', timestamp: 15 }))
      .toStrictEqual({ state: 'idle', message: 'Idle', timestamp: 15 });
  });

  it('keeps tool activity through 30 seconds and then drops it from the reply and cache', () => {
    const reading: AgentDetailedStatus = { state: 'working', message: 'Reading', timestamp: 70_000 };
    detailedStatusCache.set('a', reading);
    expect(getDetailedStatus('a')).toEqual(reading);
    vi.advanceTimersByTime(1);
    expect(getDetailedStatus('a')).toBeNull();
    expect(detailedStatusCache.has('a')).toBe(false);
  });

  it.each(['needs_permission', 'waiting_input'] as const)('retains old %s waits', state => {
    const wait = { state, message: 'Continue?', timestamp: 1 };
    detailedStatusCache.set('a', wait);
    expect(getDetailedStatus('a')).toEqual(wait);
  });

  it('exposes a pending terminal question as a permission wait before chat status', () => {
    const prompt = { state: 'waiting_input', message: 'Confirm', timestamp: 4 };
    runtime.prompt.mockReturnValue(prompt);
    expect(getDetailedStatus('a', 'running')).toEqual({ ...prompt, state: 'needs_permission' });
    expect(prompt.state).toBe('waiting_input');
    expect(runtime.get).not.toHaveBeenCalled();
  });

  it('keeps current tool detail and falls back to the chat turn start when the tool goes stale', () => {
    runtime.get.mockReturnValue({ kind: 'chat', isRunning: () => true, getState: () => 'running', getTurnStartedAt: () => 60_000 });
    const reading: AgentDetailedStatus = { state: 'working', message: 'Reading', timestamp: 80_000 };
    detailedStatusCache.set('a', reading);
    expect(getDetailedStatus('a')).toEqual(reading);
    vi.advanceTimersByTime(10_001);
    expect(getDetailedStatus('a')).toEqual({ state: 'working', message: 'Working', timestamp: 60_000 });
  });

  it('reports a turn_started event before the runtime leaves idle', () => {
    runtime.get.mockReturnValue({ kind: 'chat', isRunning: () => true, getState: () => 'idle' });
    expect(getDetailedStatus('a', 'running')).toEqual({ state: 'working', message: 'Working', timestamp: 100_000 });
    expect(getDetailedStatus('a')).toBeNull();
  });

  it.each([['pty', true], ['chat', false]] as const)('ignores chat events for %s with running=%s', (kind, running) => {
    runtime.get.mockReturnValue({ kind, isRunning: () => running });
    expect(getDetailedStatus('a', 'running')).toBeNull();
  });

  it('records monotone activity independently for each agent', () => {
    expect(noteAgentActivity('a')).toBe(100_000);
    expect(noteAgentActivity('a', 1)).toBe(100_000);
    expect(lastActivityAt('a', 12)).toBe(100_000);
    expect(lastActivityAt('b', 12)).toBe(12);
    expect(lastActivityAt('b', '1970-01-01T00:00:01Z')).toBe(1_000);
    expect(lastActivityAt('b', 'unknown')).toBe(0);
    expect(noteAgentActivity('b', -1)).toBe(0);
    expect(lastActivityAt('b', 12)).toBe(0);
  });
});
