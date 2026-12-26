import { describe, expect, it } from 'vitest';
import {
  CHAT_DRIVER_IDS, COPILOT_SDK_FLAG, MINIMAL_CHAT_CAPABILITIES,
  PERMISSION_LEVEL_LABELS, PERMISSION_LEVELS, savedChatDriver, switchNote,
} from './capabilities';

describe('chat settings and driver defaults', () => {
  it('recognizes historical transport IDs but ignores the retired launch choice', () => {
    expect(CHAT_DRIVER_IDS.map(driver => [driver, savedChatDriver(driver)])).toEqual([
      ['claude_agent_sdk', 'claude_agent_sdk'],
      ['claude_stream_json', undefined],
      ['codex_app_server', 'codex_app_server'],
      ['copilot_sdk', 'copilot_sdk'],
      ['antigravity_acp', 'antigravity_acp'],
    ]);
    expect(COPILOT_SDK_FLAG).toBe('copilotSdk');
    expect(savedChatDriver(undefined)).toBeUndefined();
  });

  it('presents the permission ladder from least to most permissive', () => {
    expect(PERMISSION_LEVELS.map(level => [level, PERMISSION_LEVEL_LABELS[level]])).toEqual([
      ['plan', 'Plan'], ['ask', 'Ask first'], ['auto_edit', 'Auto-accept edits'],
      ['auto', 'Auto'], ['full_access', 'Full access'],
    ]);
  });

  it('starts with client queuing, terminal login and no optional driver support', () => {
    expect(Object.isFrozen(MINIMAL_CHAT_CAPABILITIES)).toBe(true);
    expect(MINIMAL_CHAT_CAPABILITIES).toStrictEqual({
      steer: false, queue: 'client', interrupt: false, resume: 'none',
      planApproval: false, questions: false, subagents: 'none', usage: 'none',
      limits: false, images: false, slashCommands: false,
      modelSwitch: 'none', effortSwitch: 'none', liveLevels: [], login: 'terminal', systemPrompt: false,
    });
  });
});

describe('switchNote', () => {
  it.each([
    ['live', 'live', undefined],
    ['none', 'live', undefined],
    ['per_turn', 'per_turn', 'Applies from the next message.'],
    ['restart', 'none', 'Applies the next time the agent starts.'],
    ['none', 'per_turn', 'Effort applies from the next message.'],
    ['live', 'restart', 'Model changes apply now; effort changes the next time the agent starts.'],
    ['per_turn', 'live', 'Model changes apply from the next message; effort changes now.'],
    ['restart', 'per_turn', 'Model changes apply the next time the agent starts; effort changes from the next message.'],
  ])('explains model %s and effort %s', (model, effort, expected) => {
    expect(switchNote(model, effort)).toBe(expected);
  });
});
