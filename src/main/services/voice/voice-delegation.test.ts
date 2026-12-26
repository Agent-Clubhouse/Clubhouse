import { describe, expect, it } from 'vitest';
import {
  DELEGATED_TOPICS, DELEGATION_SCOPE, DELEGATION_TOOL_CALL_RULE, END_CALL_INSTRUCTION, HANG_UP_RULE, LOCAL_ANSWER_RULE,
  delegationToolDescription, delegationToolInstruction, voiceDelegationTool,
} from './voice-delegation';

describe('voice delegation', () => {
  const description = delegationToolDescription();

  it('reserves greetings and small talk for the voice and delegates uncertain requests', () => {
    expect(DELEGATION_SCOPE).toContain('Answer greetings and small talk directly. Delegate everything else');
    expect(DELEGATION_SCOPE).toContain('When unsure, delegate');
    expect(description).toContain('everything but greetings and small talk');
    expect(description).toContain('When unsure, call it');
    expect(DELEGATED_TOPICS).toContain('status, any project (this one or another)');
    expect(DELEGATED_TOPICS).toContain('agents and helpers, work items');
    expect(DELEGATED_TOPICS).toContain('routing or starting work');
    expect(DELEGATED_TOPICS).toContain('adding a project or an agent');
    expect(DELEGATED_TOPICS).toContain('tools, files, memory or Clubhouse');
    expect(DELEGATION_SCOPE).toContain(DELEGATED_TOPICS);
    expect(description).toContain(DELEGATED_TOPICS);
  });

  it('binds delegation to the named tool and acts without asking for another transcript', () => {
    const instruction = delegationToolInstruction('route_request');
    expect(instruction).toContain('To delegate, call route_request');
    expect(instruction).toContain('every rule here about delegating means calling route_request');
    expect(DELEGATION_TOOL_CALL_RULE).toContain('as soon as they ask, without offering to first');
    expect(DELEGATION_TOOL_CALL_RULE).toContain('Never ask them to repeat, rephrase or summarize');
    expect(DELEGATION_TOOL_CALL_RULE).toContain('takes no arguments and already has what they said');
    for (const text of [instruction, description]) {
      expect(text).toContain(DELEGATION_TOOL_CALL_RULE);
      expect(text).toContain('speak what comes back briefly, as your own answer');
    }
  });

  it('delegates goodbyes and speaks only the returned words', () => {
    expect(HANG_UP_RULE).toContain('even after thanks or other closing words, delegate it at once');
    expect(HANG_UP_RULE).toContain('Clubhouse ends the call');
    expect(HANG_UP_RULE).toContain('Never ask them yourself whether to hang up');
    expect(description).toContain(HANG_UP_RULE);
    expect(END_CALL_INSTRUCTION).toContain(HANG_UP_RULE);
    expect(END_CALL_INSTRUCTION).toContain('call control request even when there is no work request');
    expect(END_CALL_INSTRUCTION).toContain('say exactly those words and nothing more');
    expect(END_CALL_INSTRUCTION).toContain('delegate their answer too; never invent their confirmation');
  });

  it('distinguishes local yes/no answers from replies to delegated questions', () => {
    expect(LOCAL_ANSWER_RULE).toContain('plain yes, no or okay');
    expect(LOCAL_ANSWER_RULE).toContain('handle it yourself and never delegate it');
    expect(LOCAL_ANSWER_RULE).toContain('Delegate a reply to a question that came back from a delegation');
    expect(LOCAL_ANSWER_RULE).toContain('and any reply that is itself a request');
    expect(description).toContain(LOCAL_ANSWER_RULE);
  });

  it('publishes a frozen tool requiring no arguments', () => {
    const tool = voiceDelegationTool('route_request');
    expect(tool).toEqual({ name: 'route_request', description, parameters: { type: 'object', properties: {} } });
    expect(Object.isFrozen(tool)).toBe(true);
    expect(Object.isFrozen(tool.parameters)).toBe(true);
    expect(Object.isFrozen(tool.parameters.properties)).toBe(true);
  });
});
