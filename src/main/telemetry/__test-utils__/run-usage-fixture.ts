/**
 * Test helper: one agent run whose usage is easy to count wrong (#5471). A
 * resumed Codex session with a subagent and running totals, one turn whose end
 * is delivered twice, and one turn that reports nothing. The session is left open.
 */
import type { ChatEventType } from '../../../shared/chat/events';

export interface FixtureEvent {
  type: ChatEventType;
  data: unknown;
  turnId?: string;
}

const firstTurnEnd: FixtureEvent = { type: 'turn_ended', data: { stopReason: 'end_turn', durationMs: 25, usage: { input: 100, cachedInput: 80, output: 10 } }, turnId: 't1' };

export const RUN_USAGE_FIXTURE: readonly FixtureEvent[] = [
  { type: 'session_started', data: { driver: 'codex_app_server', provider: 'codex-cli', cwd: '/w', resumed: true, model: 'gpt-6.1-terra', capabilities: {} } },
  { type: 'turn_started', data: { trigger: 'prompt' }, turnId: 't1' },
  { type: 'usage', data: { scope: 'turn', coverage: 'main', tokens: { input: 100, cachedInput: 80, output: 10 } }, turnId: 't1' },
  { type: 'usage', data: { scope: 'session', threadId: 'main', coverage: 'main', tokens: { input: 9_100, output: 910 } }, turnId: 't1' },
  { type: 'subagent', data: { subagentId: 'sub' }, turnId: 't1' },
  { type: 'usage', data: { scope: 'session', threadId: 'sub', subagentId: 'sub', coverage: 'main', tokens: { input: 40, output: 4 } }, turnId: 't1' },
  firstTurnEnd,
  firstTurnEnd,
  { type: 'turn_started', data: { trigger: 'prompt' }, turnId: 't2' },
  { type: 'usage', data: { scope: 'session', threadId: 'main', coverage: 'main', tokens: { input: 9_300, output: 930 } }, turnId: 't2' },
  { type: 'turn_ended', data: { stopReason: 'end_turn', durationMs: 30, usage: { input: 200, output: 20, reasoning: 0 } }, turnId: 't2' },
  { type: 'turn_started', data: { trigger: 'prompt' }, turnId: 't3' },
  { type: 'turn_ended', data: { stopReason: 'end_turn', durationMs: 5 }, turnId: 't3' },
];
