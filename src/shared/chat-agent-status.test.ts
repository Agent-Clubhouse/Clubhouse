import { describe, expect, it, vi } from 'vitest';
import { chatDetailedStatus, isMidTurn, isQuestionStatus, QUESTION_STATUS_MESSAGE, type ChatStatus } from './chat-agent-status';
import type { AgentDetailedStatus } from './types';

const thinking: AgentDetailedStatus = { state: 'idle', message: 'Thinking', timestamp: 10 };
const working: AgentDetailedStatus = { state: 'working', message: 'Reading', toolName: 'Read', timestamp: 20 };
const permission: AgentDetailedStatus = { state: 'needs_permission', message: 'Run command?', toolName: 'Bash', timestamp: 30 };

function during(state: ChatStatus['state'], detailed?: AgentDetailedStatus, turnStartedAt: number | null = 15) {
  return chatDetailedStatus({ status: 'running' }, detailed, { state, turnStartedAt });
}

describe('hook status predicates', () => {
  it('recognizes only idle Thinking as a gap between tool calls', () => {
    expect(isMidTurn(thinking)).toBe(true);
    expect(isMidTurn({ ...thinking, message: 'Idle' })).toBe(false);
    expect(isMidTurn({ ...thinking, state: 'working' })).toBe(false);
    expect(isMidTurn(undefined)).toBe(false);
  });

  it('requires a permission event with either the chat message or the terminal question tool', () => {
    expect(QUESTION_STATUS_MESSAGE).toBe('Has a question');
    expect(isQuestionStatus({ ...permission, message: 'Has a question' })).toBe(true);
    expect(isQuestionStatus({ ...permission, toolName: 'AskUserQuestion' })).toBe(true);
    expect(isQuestionStatus(permission)).toBe(false);
    expect(isQuestionStatus({ state: 'needs_permission', message: 'Waiting' })).toBe(false);
    expect(isQuestionStatus({ ...working, message: 'Has a question', toolName: 'AskUserQuestion' })).toBe(false);
    expect(isQuestionStatus(undefined)).toBe(false);
  });
});

describe('chatDetailedStatus', () => {
  it('leaves the hook alone outside a live, informative chat session', () => {
    expect(chatDetailedStatus({ status: 'sleeping' }, working, { state: 'idle', turnStartedAt: 1 })).toBe(working);
    expect(chatDetailedStatus({ status: 'running' }, working, undefined)).toBe(working);
    for (const state of [null, 'starting', 'sleeping', 'error'] as const) {
      expect(during(state, working)).toBe(working);
    }
  });

  it('keeps useful live detail during a turn and replaces a stale prompt', () => {
    const failure: AgentDetailedStatus = { ...working, state: 'tool_error', message: 'File missing' };
    for (const hook of [working, failure, thinking]) expect(during('running', hook)).toBe(hook);
    expect(during('running', permission)).toStrictEqual({ state: 'working', message: 'Working', timestamp: 30 });
  });

  it('uses the newest available timestamp or the clock when neither timestamp is set', () => {
    vi.spyOn(Date, 'now').mockReturnValue(100);
    expect(during('running', undefined, 40)?.timestamp).toBe(40);
    expect(during('running', permission, null)?.timestamp).toBe(30);
    expect(during('running', undefined, null)?.timestamp).toBe(100);
    expect(during('running', { ...permission, timestamp: 0 }, 0)?.timestamp).toBe(100);
  });

  it('keeps an existing permission prompt or carries the active tool into a new one', () => {
    expect(during('waiting_permission', permission)).toBe(permission);
    expect(during('waiting_permission', working, 40)).toStrictEqual({
      state: 'needs_permission', message: 'Needs permission', toolName: 'Read', timestamp: 40,
    });
  });

  it('replaces even a live permission prompt with a question and drops its tool', () => {
    expect(during('waiting_input', permission)).toStrictEqual({
      state: 'needs_permission', message: 'Has a question', timestamp: 30,
    });
  });

  it('leaves idle detail alone unless it still says Thinking or reports activity', () => {
    const done: AgentDetailedStatus = { ...thinking, message: 'Done' };
    expect(during('idle')).toBeUndefined();
    expect(during('idle', done)).toBe(done);
    for (const hook of [thinking, working]) {
      expect(during('idle', hook, 50)).toStrictEqual({ state: 'idle', message: 'Idle', timestamp: hook.timestamp });
    }
  });
});
