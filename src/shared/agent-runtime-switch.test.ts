import { describe, expect, it } from 'vitest';
import {
  isAgentRuntimeInfo, isRuntimeSwitchResult,
  type AgentRuntimeInfo, type AgentRuntimeSwitchResult,
} from './agent-runtime-switch';

const agentId = 'Agent-1';
const info: AgentRuntimeInfo = {
  version: 1, agentId, running: true, chat: false, chatAvailable: true, switchAvailable: false,
  runtime: 'terminal', nextRuntime: 'chat', sessionId: null,
};
const result: AgentRuntimeSwitchResult = {
  version: 1, agentId, runtime: 'chat', sessionId: 'session', resumed: true,
};

describe('isAgentRuntimeInfo', () => {
  it.each([
    ['terminal', 'chat', null],
    ['chat', 'terminal', 'session'],
    ['chat', 'chat', ''],
    ['terminal', 'terminal', ''],
  ])('accepts %s to %s with session %j', (runtime, nextRuntime, sessionId) => {
    expect(isAgentRuntimeInfo({ ...info, runtime, nextRuntime, sessionId }, agentId)).toBe(true);
  });

  it.each(['running', 'chat', 'chatAvailable', 'switchAvailable'])('requires a boolean %s', field => {
    expect(isAgentRuntimeInfo({ ...info, [field]: true }, agentId)).toBe(true);
    expect(isAgentRuntimeInfo({ ...info, [field]: false }, agentId)).toBe(true);
    for (const value of [0, 'false', undefined]) {
      expect(isAgentRuntimeInfo({ ...info, [field]: value }, agentId)).toBe(false);
    }
  });

  it('validates nextRuntime independently of runtime', () => {
    expect(isAgentRuntimeInfo({ ...info, nextRuntime: 'shell' }, agentId)).toBe(false);
  });
});

describe('isRuntimeSwitchResult', () => {
  it.each([
    ['chat', 'session', true],
    ['terminal', null, false],
    ['terminal', '', true],
  ])('accepts %s with session %j and resumed %s', (runtime, sessionId, resumed) => {
    expect(isRuntimeSwitchResult({ ...result, runtime, sessionId, resumed }, agentId)).toBe(true);
  });

  it.each([1, 'true', undefined])('rejects resumed %j', resumed => {
    expect(isRuntimeSwitchResult({ ...result, resumed }, agentId)).toBe(false);
  });
});

describe.each([
  { name: 'isAgentRuntimeInfo', check: isAgentRuntimeInfo, valid: info },
  { name: 'isRuntimeSwitchResult', check: isRuntimeSwitchResult, valid: result },
])('$name payload validation', ({ check, valid }) => {
  it.each([null, undefined, false, 0, 1, 'chat', {}])('rejects %j', value => {
    expect(check(value, agentId)).toBe(false);
  });

  it.each([2, '1', undefined])('rejects version %j', version => {
    expect(check({ ...valid, version }, agentId)).toBe(false);
  });

  it('requires an exact agent match', () => {
    expect(check(valid, agentId.toLowerCase())).toBe(false);
    expect(check({ ...valid, agentId: 42 }, '42')).toBe(false);
  });

  it.each(['shell', undefined])('rejects runtime %j', runtime => {
    expect(check({ ...valid, runtime }, agentId)).toBe(false);
  });

  it.each([123, undefined, {}])('rejects sessionId %j', sessionId => {
    expect(check({ ...valid, sessionId }, agentId)).toBe(false);
  });
});
