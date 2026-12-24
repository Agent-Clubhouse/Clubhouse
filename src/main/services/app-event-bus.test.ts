import { afterEach, describe, expect, it } from 'vitest';
import type { ChatEvent } from '../../shared/chat';
import {
  CHAIN_WINDOW_MS,
  forgetHookTurn,
  HOOK_TURN_STALE_MS,
  hookTurnState,
  hookWaitsElsewhere,
  hookWaitsOnSubagent,
  endOwnQuestions,
  isHookAsking,
  isHookWaiting,
  clearHookWait,
  holdHookWait,
  onAppEvent,
  publishAppEvent,
  publishFromChatEvent,
  publishFromHookEvent,
  resetAppEventBus,
  setAgentChain,
  turnOutcomeFromStopReason,
  type AppEvent,
} from './app-event-bus';

function collect(): AppEvent[] {
  const events: AppEvent[] = [];
  onAppEvent((e) => events.push(e));
  return events;
}

function chat(type: string, data: Record<string, unknown>): ChatEvent {
  return { v: 1, agentId: 'a1', sessionId: 's', seq: 1, ts: 1, type, data } as unknown as ChatEvent;
}

afterEach(() => resetAppEventBus());

describe('app event bus', () => {
  it('stamps and delivers events, and survives a failing listener', () => {
    onAppEvent(() => { throw new Error('boom'); });
    const events = collect();
    publishAppEvent({ type: 'app.started', at: 5 });
    expect(events).toEqual([{ type: 'app.started', at: 5 }]);
  });

  it('unsubscribes', () => {
    const events: AppEvent[] = [];
    const off = onAppEvent((e) => events.push(e));
    off();
    publishAppEvent({ type: 'app.started' });
    expect(events).toEqual([]);
  });

  it('attaches an agent chain within its window and not after', () => {
    const events = collect();
    setAgentChain('a1', ['act1'], 1000);
    publishAppEvent({ type: 'agent.awake', agentId: 'a1', at: 1000 + CHAIN_WINDOW_MS - 1 });
    publishAppEvent({ type: 'agent.awake', agentId: 'a2', at: 1001 });
    publishAppEvent({ type: 'agent.awake', agentId: 'a1', at: 1000 + CHAIN_WINDOW_MS + 1 });
    expect(events.map((e) => e.chain)).toEqual([['act1'], undefined, undefined]);
  });
});

describe('from chat events', () => {
  it('maps turns, waits, errors and compaction', () => {
    const events = collect();
    publishFromChatEvent(chat('turn_started', {}));
    publishFromChatEvent(chat('turn_ended', { stopReason: 'cancelled' }));
    publishFromChatEvent(chat('permission_request', {}));
    publishFromChatEvent(chat('question', {}));
    publishFromChatEvent(chat('error', { message: 'x', willRetry: true }));
    publishFromChatEvent(chat('error', { message: 'bad' }));
    publishFromChatEvent(chat('notice', { code: 'compaction_in_progress' }));
    publishFromChatEvent(chat('notice', { code: 'compacted' }));
    publishFromChatEvent(chat('agent_message', {}));
    expect(events.map((e) => e.type)).toEqual([
      'turn.started', 'turn.ended', 'agent.waiting', 'agent.waiting', 'agent.error', 'agent.compacted',
    ]);
    expect(events[1]).toMatchObject({ outcome: 'interrupted', via: 'chat' });
    expect(events[3]).toMatchObject({ reason: 'question' });
  });

  it('a message from the person ends the action chain on that agent', () => {
    const events = collect();
    setAgentChain('a1', ['act1']);
    publishFromChatEvent(chat('user_message', { source: 'user' }));
    publishAppEvent({ type: 'agent.awake', agentId: 'a1' });
    expect(events[0].chain).toBeUndefined();
  });

  it('maps stop reasons to outcomes', () => {
    expect(turnOutcomeFromStopReason('end_turn')).toBe('completed');
    expect(turnOutcomeFromStopReason('max_tokens')).toBe('completed');
    expect(turnOutcomeFromStopReason('error')).toBe('failed');
    expect(turnOutcomeFromStopReason('cancelled')).toBe('interrupted');
  });

  it('attaches bounded, secret-scrubbed pendingQuestion and pendingPermission summaries to agent.waiting (#4751)', () => {
    const events = collect();
    const token = 'ghp_1234567890abcdefghijklmnop';
    publishFromChatEvent(chat('question', {
      requestId: 'q-1',
      routedTo: { agentId: 'orch', name: 'Lead' },
      questions: [{
        id: 'q1',
        header: 'Auth',
        prompt: `Auth: Should we use ${token}?`,
        options: [{ id: 'a', label: 'Option A', description: 'Token: fresh token' }],
        multiSelect: true,
        allowFreeText: false,
      }],
    }));
    publishFromChatEvent(chat('permission_request', {
      requestId: 'p-1',
      title: 'Run Bash',
      toolName: 'Bash',
      description: `curl -H "Authorization: Bearer verysecrettoken123" https://example.com`,
      reason: { summary: 'Needs permission' },
      options: [{ optionId: 'allow_1', kind: 'allow_once', label: 'Allow' }],
    }));

    expect(events).toHaveLength(2);
    const qWait = events[0] as Extract<AppEvent, { type: 'agent.waiting' }> & { pendingQuestion?: Record<string, unknown> };
    expect(qWait.reason).toBe('question');
    expect(qWait.pendingQuestion).toMatchObject({
      routedTo: 'Lead',
      questions: [{
        header: 'Auth',
        options: [{ label: 'Option A', description: 'Token: fresh token' }],
        multiSelect: true,
        allowFreeText: false,
      }],
    });
    expect(JSON.stringify(qWait.pendingQuestion)).toContain('Auth: Should we use');
    expect(JSON.stringify(qWait.pendingQuestion)).not.toContain(token);
    expect(JSON.stringify(qWait.pendingQuestion)).not.toContain('q-1');

    const pWait = events[1] as Extract<AppEvent, { type: 'agent.waiting' }> & { pendingPermission?: Record<string, unknown> };
    expect(pWait.reason).toBe('permission');
    expect(pWait.pendingPermission).toMatchObject({
      title: 'Run Bash',
      toolName: 'Bash',
      reason: 'Needs permission',
    });
    expect(JSON.stringify(pWait.pendingPermission)).not.toContain('verysecrettoken123');
    expect(JSON.stringify(pWait.pendingPermission)).not.toContain('allow_1');
  });

  it('caps agent.waiting.pendingQuestion to <= 16 KiB UTF-8 even for a 10x20 multi-byte question event (#4751 M1)', () => {
    const events = collect();
    const bigQuestions = Array.from({ length: 10 }, (_, qi) => ({
      id: `q-${qi}`,
      header: `見出し${qi}-${'漢'.repeat(60)}`,
      prompt: `質問${qi}-${'漢'.repeat(300)}`,
      options: Array.from({ length: 20 }, (__, oi) => ({
        id: `opt-${qi}-${oi}`,
        label: `選択肢${oi}-${'字'.repeat(60)}`,
        description: `説明${oi}-${'語'.repeat(120)}`,
      })),
      multiSelect: false,
      allowFreeText: true,
    }));

    publishFromChatEvent(chat('question', {
      requestId: 'q-huge',
      questions: bigQuestions,
    }));

    expect(events).toHaveLength(1);
    const qWait = events[0] as Extract<AppEvent, { type: 'agent.waiting' }>;
    expect(qWait.pendingQuestion).toBeDefined();
    const bytes = Buffer.byteLength(JSON.stringify(qWait.pendingQuestion), 'utf8');
    expect(bytes).toBeLessThanOrEqual(16 * 1024);
    expect(qWait.pendingQuestion!.truncated).toBe(true);
    expect(qWait.pendingQuestion!.questions.length).toBeGreaterThanOrEqual(1);
    expect(
      (qWait.pendingQuestion!.questionsTruncated ?? 0) > 0
      || qWait.pendingQuestion!.questions.some((q) => (q.optionsTruncated ?? 0) > 0),
    ).toBe(true);
  });
});

describe('terminal turn state (#4647)', () => {
  const hook = (rawName: string, kind: 'notification' | 'pre_tool' | 'post_tool' | 'stop', at: number) =>
    publishFromHookEvent('a1', { kind, rawName }, at);

  it('is unknown before any hook, working from the prompt and idle at the end', () => {
    expect(hookTurnState('a1', 0)).toBe('unknown');
    hook('UserPromptSubmit', 'notification', 0);
    expect(hookTurnState('a1', 1)).toBe('working');
    hook('PreToolUse', 'pre_tool', 2);
    hook('PostToolUse', 'post_tool', 3);
    expect(hookTurnState('a1', 4)).toBe('working');
    hook('Stop', 'stop', 5);
    expect(hookTurnState('a1', 10 * HOOK_TURN_STALE_MS)).toBe('idle');
  });

  it('never calls a silent open turn idle', () => {
    hook('UserPromptSubmit', 'notification', 0);
    expect(hookTurnState('a1', HOOK_TURN_STALE_MS - 1)).toBe('working');
    expect(hookTurnState('a1', HOOK_TURN_STALE_MS)).toBe('unknown');
  });

  it('does not call an end idle for a CLI that has sent no prompt hook', () => {
    hook('PreToolUse', 'pre_tool', 0);
    expect(hookTurnState('a1', 1)).toBe('working');
    hook('Stop', 'stop', 2);
    expect(hookTurnState('a1', 3)).toBe('unknown');
  });

  it('forgets what the last process reported', () => {
    hook('UserPromptSubmit', 'notification', 0);
    hook('Stop', 'stop', 1);
    forgetHookTurn('a1');
    expect(hookTurnState('a1', 2)).toBe('unknown');
    hook('PreToolUse', 'pre_tool', 3);
    hook('Stop', 'stop', 4);
    expect(hookTurnState('a1', 5)).toBe('unknown');
  });
});

describe('from terminal hooks', () => {
  it('publishes one completed Copilot end per prompt, including text-only turns', () => {
    const events = collect();
    publishFromHookEvent('a1', { kind: 'notification', rawName: 'userPromptSubmitted' }, 0);
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'agentStop' }, 1);
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'agentStop' }, 2);
    publishFromHookEvent('a1', { kind: 'post_tool', rawName: 'postToolUse' }, 3);
    publishFromHookEvent('a1', { kind: 'pre_tool', rawName: 'preToolUse', toolName: 'AskUserQuestion' }, 10 * 60_000);
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'agentStop' }, 10 * 60_000);
    publishFromHookEvent('a1', { kind: 'notification', rawName: 'userPromptSubmitted' }, 10 * 60_000 + 1);
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'agentStop' }, 10 * 60_000 + 2);
    expect(events).toEqual([
      { type: 'turn.started', agentId: 'a1', via: 'hook', at: 0, prompt: true },
      { type: 'turn.ended', agentId: 'a1', via: 'hook', outcome: 'completed', at: 1 },
      { type: 'turn.started', agentId: 'a1', via: 'hook', at: 10 * 60_000 + 1, prompt: true },
      { type: 'turn.ended', agentId: 'a1', via: 'hook', outcome: 'completed', at: 10 * 60_000 + 2 },
    ]);
  });

  it('attributes an uncorrelated late Copilot stop to the current prompt boundary', () => {
    const events = collect();
    publishFromHookEvent('a1', { kind: 'notification', rawName: 'userPromptSubmitted' }, 0);
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'agentStop' }, 1);
    publishFromHookEvent('a1', { kind: 'notification', rawName: 'userPromptSubmitted' }, 2);
    // The old stop has no turn ID to distinguish it from the current turn's stop.
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'agentStop' }, 3);
    publishFromHookEvent('a1', { kind: 'pre_tool', rawName: 'preToolUse' }, 4);
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'agentStop' }, 5);
    expect(events.map((event) => [event.type, event.at])).toEqual([
      ['turn.started', 0], ['turn.ended', 1], ['turn.started', 2], ['turn.ended', 3],
    ]);
  });

  it('does not let child stops, errors, or session exits complete or re-arm a Copilot turn', () => {
    const events = collect();
    publishFromHookEvent('a1', { kind: 'notification', rawName: 'userPromptSubmitted' }, 0);
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'subagentStop' }, 1);
    publishFromHookEvent('a1', { kind: 'tool_error', rawName: 'errorOccurred' }, 2);
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'sessionEnd' }, 3);
    expect(events.map((e) => e.type)).toEqual(['turn.started']);
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'agentStop' }, 4);
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'sessionEnd' }, 5);
    publishFromHookEvent('a1', { kind: 'notification', rawName: 'sessionStart' }, 6);
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'agentStop' }, 7);
    expect(events.map((e) => e.type)).toEqual(['turn.started', 'turn.ended']);
  });

  it('keeps Copilot completion dedup local to the agent and clears it on process exit', () => {
    const events = collect();
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'agentStop' }, 0);
    publishFromHookEvent('a2', { kind: 'stop', rawName: 'agentStop' }, 1);
    forgetHookTurn('a1');
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'agentStop' }, 2);
    publishFromHookEvent('a2', { kind: 'stop', rawName: 'agentStop' }, 3);
    expect(events.map((e) => 'agentId' in e && e.agentId)).toEqual(['a1', 'a2', 'a1']);
  });

  it('starts a turn at a prompt hook or the first tool, and ends it at Stop', () => {
    const events = collect();
    publishFromHookEvent('a1', { kind: 'notification', rawName: 'UserPromptSubmit' }, 0);
    publishFromHookEvent('a1', { kind: 'pre_tool', rawName: 'PreToolUse' }, 1);
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'Stop' }, 2);
    publishFromHookEvent('a1', { kind: 'pre_tool', rawName: 'PreToolUse' }, 3);
    publishFromHookEvent('a1', { kind: 'post_tool', rawName: 'PostToolUse' }, 4);
    expect(events.map((e) => e.type)).toEqual(['turn.started', 'turn.ended', 'turn.started']);
    expect(events[1]).toMatchObject({ via: 'hook', outcome: 'completed' });
  });

  it('treats a long-silent turn as over (an interrupt runs no Stop hook)', () => {
    const events = collect();
    publishFromHookEvent('a1', { kind: 'pre_tool' }, 0);
    publishFromHookEvent('a1', { kind: 'pre_tool' }, 10 * 60_000);
    expect(events.map((e) => e.type)).toEqual(['turn.started', 'turn.started']);
  });

  it.each([
    ['Interrupt', 'interrupted'],
    ['StopFailure', 'failed'],
  ] as const)('ends a turn once at %s even if Stop follows', (rawName, outcome) => {
    const events = collect();
    publishFromHookEvent('a1', { kind: 'notification', rawName: 'UserPromptSubmit' }, 0);
    publishFromHookEvent('a1', { kind: 'stop', rawName, message: 'Provider detail' }, 1);
    publishFromHookEvent('a1', { kind: 'stop', rawName }, 2);
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'Stop' }, 3);
    expect(events.filter((event) => event.type === 'turn.ended')).toMatchObject([{ outcome }]);
    expect(events.filter((event) => event.type === 'agent.error')).toHaveLength(outcome === 'failed' ? 1 : 0);
  });

  it.each(['StopFailure', 'Interrupt'])('keeps the first completed ending when %s arrives later', (rawName) => {
    const events = collect();
    publishFromHookEvent('a1', { kind: 'notification', rawName: 'UserPromptSubmit', turnId: 'one' }, 0);
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'Stop', turnId: 'one' }, 1);
    publishFromHookEvent('a1', { kind: 'stop', rawName, turnId: 'one', message: 'late failure' }, 2);
    expect(events.map((event) => event.type)).toEqual(['turn.started', 'turn.ended']);
    expect(events[1]).toMatchObject({ outcome: 'completed', at: 1 });
  });

  it('deduplicates completion without a start and resets for the next process', () => {
    const events = collect();
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'Stop' });
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'Stop' });
    forgetHookTurn('a1');
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'Stop' });
    expect(events.map((event) => event.type)).toEqual(['turn.ended', 'turn.ended']);
  });

  it.each(['Stop', 'StopFailure', 'Interrupt'])('ignores a late %s from the previous identified turn', (rawName) => {
    const events = collect();
    publishFromHookEvent('a1', { kind: 'notification', rawName: 'UserPromptSubmit', turnId: 'old' }, 0);
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'Stop', turnId: 'old' }, 1);
    publishFromHookEvent('a1', { kind: 'notification', rawName: 'UserPromptSubmit', turnId: 'new' }, 2);
    publishFromHookEvent('a1', { kind: 'stop', rawName, turnId: 'old', message: 'old failure' }, 3);
    publishFromHookEvent('a1', { kind: 'post_tool', turnId: 'old' }, 4);
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'Stop', turnId: 'new' }, 5);
    publishFromHookEvent('a1', { kind: 'post_tool', turnId: 'old' }, 6);
    publishFromHookEvent('a1', { kind: 'stop', rawName, turnId: 'old' }, 7);
    expect(events.map((event) => [event.type, event.at])).toEqual([
      ['turn.started', 0], ['turn.ended', 1], ['turn.started', 2], ['turn.ended', 5],
    ]);
  });

  it('does not reopen an identified turn for duplicate prompts or late tools', () => {
    const events = collect();
    publishFromHookEvent('a1', { kind: 'notification', rawName: 'UserPromptSubmit', turnId: 'one' }, 0);
    publishFromHookEvent('a1', { kind: 'notification', rawName: 'UserPromptSubmit', turnId: 'one' }, 1);
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'Stop', turnId: 'one' }, 2);
    publishFromHookEvent('a1', { kind: 'post_tool', turnId: 'one' }, 3);
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'Stop', turnId: 'one' }, 4);
    publishFromHookEvent('a1', { kind: 'notification', rawName: 'UserPromptSubmit', turnId: 'two' }, 5);
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'Stop', turnId: 'two' }, 6);
    expect(events.map((event) => [event.type, event.at])).toEqual([
      ['turn.started', 0], ['turn.ended', 2], ['turn.started', 5], ['turn.ended', 6],
    ]);
  });

  it('publishes compaction without starting or ending a turn', () => {
    const events = collect();
    publishFromHookEvent('a1', { kind: 'notification', rawName: 'PostCompact' }, 1);
    expect(events).toEqual([{ type: 'agent.compacted', agentId: 'a1', at: 1 }]);
  });

  it('ignores session start, notifications, tool failures and Copilot’s session end', () => {
    const events = collect();
    publishFromHookEvent('a1', { kind: 'notification', rawName: 'SessionStart' });
    publishFromHookEvent('a1', { kind: 'notification', rawName: 'Notification' });
    publishFromHookEvent('a1', { kind: 'tool_error', rawName: 'PostToolUseFailure' });
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'sessionEnd' });
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'SessionEnd', outcome: 'failed' });
    expect(events).toEqual([]);
  });

  it('waits on you for permission requests and question tools', () => {
    const events = collect();
    publishFromHookEvent('a1', { kind: 'permission_request', rawName: 'PermissionRequest' }, 0);
    publishFromHookEvent('a1', { kind: 'pre_tool', toolName: 'AskUserQuestion' }, 1);
    expect(events.filter((e) => e.type === 'agent.waiting').map((e) => e.type === 'agent.waiting' && e.reason)).toEqual(['permission', 'question']);
  });
});

describe('whether a terminal agent still waits on you (#5482)', () => {
  const asks = () => publishFromHookEvent('a1', { kind: 'permission_request', rawName: 'PermissionRequest', toolName: 'Bash' });

  it('waits from a permission request or a question tool', () => {
    expect(isHookWaiting('a1')).toBe(false);
    asks();
    expect(isHookWaiting('a1')).toBe(true);
    publishFromHookEvent('a2', { kind: 'pre_tool', rawName: 'PreToolUse', toolName: 'AskUserQuestion' });
    expect(isHookWaiting('a2')).toBe(true);
  });

  it.each([
    { kind: 'post_tool', rawName: 'PostToolUse' },
    { kind: 'tool_error', rawName: 'PostToolUseFailure' },
    { kind: 'pre_tool', rawName: 'PreToolUse', toolName: 'Read' },
    { kind: 'stop', rawName: 'Stop' },
    { kind: 'notification', rawName: 'UserPromptSubmit' },
  ] as const)('stops waiting once the agent moves on ($rawName)', (facts) => {
    asks();
    publishFromHookEvent('a1', facts);
    expect(isHookWaiting('a1')).toBe(false);
  });

  it('keeps waiting while another tool finishes, or a subagent works', () => {
    publishFromHookEvent('a1', { kind: 'pre_tool', toolName: 'AskUserQuestion', toolUseId: 'q1' });
    publishFromHookEvent('a1', { kind: 'post_tool', toolName: 'Read', toolUseId: 'r1' });
    publishFromHookEvent('a1', { kind: 'pre_tool', toolName: 'Bash', toolUseId: 'b1', subagentId: 's1' });
    publishFromHookEvent('a1', { kind: 'permission_request', toolName: 'Bash', subagentId: 's1' });
    clearHookWait('a1', { toolName: 'Bash', subagentId: 's1' });
    publishFromHookEvent('a1', { kind: 'post_tool', toolName: 'Bash', toolUseId: 'b1', subagentId: 's1' });
    expect(isHookAsking('a1')).toBe(true);
    expect(hookWaitsElsewhere('a1', 's1')).toBe(true);
    expect(hookWaitsElsewhere('a1')).toBe(false);
    publishFromHookEvent('a1', { kind: 'post_tool', toolName: 'AskUserQuestion', toolUseId: 'q1' });
    expect(isHookWaiting('a1')).toBe(false);
    expect(hookWaitsElsewhere('a1', 's1')).toBe(false);
  });

  it('keeps a subagent\'s request through the end of the agent\'s turn and a new prompt, until its own hooks end it', () => {
    asks();
    publishFromHookEvent('a1', { kind: 'permission_request', toolName: 'Bash', subagentId: 's1' });
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'Stop' });
    publishFromHookEvent('a1', { kind: 'notification', rawName: 'UserPromptSubmit' });
    expect(hookWaitsOnSubagent('a1')).toBe(true);
    expect(hookWaitsElsewhere('a1')).toBe(true);
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'SubagentStop', subagentId: 's1' });
    expect(isHookWaiting('a1')).toBe(false);
  });

  it('waits at a subagent\'s deadline although the agent\'s turn ended meanwhile', () => {
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'Stop' }, 20);
    holdHookWait('a1', 10, { toolName: 'Bash' });
    expect(isHookWaiting('a1')).toBe(false);
    holdHookWait('a1', 10, { toolName: 'Bash', subagentId: 's1' });
    expect(isHookWaiting('a1')).toBe(true);
  });

  it('keeps waiting when a tool starts beside an open prompt', () => {
    asks();
    publishFromHookEvent('a1', { kind: 'pre_tool', toolName: 'Read', promptOpen: true });
    expect(isHookWaiting('a1')).toBe(true);
    publishFromHookEvent('a1', { kind: 'pre_tool', toolName: 'Read' });
    expect(isHookWaiting('a1')).toBe(false);
  });

  it('ends only the agent\'s own questions when their picker was closed', () => {
    asks();
    expect(endOwnQuestions('a1')).toBe(false);
    publishFromHookEvent('a1', { kind: 'pre_tool', toolName: 'AskUserQuestion', promptOpen: true });
    publishFromHookEvent('a1', { kind: 'pre_tool', toolName: 'AskUserQuestion', subagentId: 's1' });
    expect(endOwnQuestions('a1')).toBe(true);
    expect(isHookAsking('a1')).toBe(true);
    publishFromHookEvent('a1', { kind: 'post_tool', toolName: 'AskUserQuestion', subagentId: 's1' });
    expect(isHookAsking('a1')).toBe(false);
    expect(isHookWaiting('a1')).toBe(true);
  });

  it('does not take a permission request for a question', () => {
    asks();
    expect(isHookAsking('a1')).toBe(false);
  });

  it('keeps waiting through a notification and a subagent stopping', () => {
    asks();
    publishFromHookEvent('a1', { kind: 'notification', rawName: 'Notification' });
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'SubagentStop' });
    expect(isHookWaiting('a1')).toBe(true);
  });

  it('stops waiting when answered from Clubhouse or when the process ends', () => {
    asks();
    clearHookWait('a1');
    expect(isHookWaiting('a1')).toBe(false);
    asks();
    forgetHookTurn('a1');
    expect(isHookWaiting('a1')).toBe(false);
  });

  it('does not wait again when the turn that asked is over by its request\'s deadline (#5482)', () => {
    const request = { kind: 'permission_request', rawName: 'PermissionRequest', toolName: 'Bash' } as const;
    publishFromHookEvent('a1', request, 10);
    publishFromHookEvent('a1', { kind: 'stop', rawName: 'Stop' }, 20);
    holdHookWait('a1', 10);
    expect(isHookWaiting('a1')).toBe(false);
    // Nor once the next prompt is under way.
    publishFromHookEvent('a1', { kind: 'notification', rawName: 'UserPromptSubmit' }, 30);
    holdHookWait('a1', 10);
    expect(isHookWaiting('a1')).toBe(false);
    // A request asked since then, answered by neither, still counts.
    holdHookWait('a1', 40);
    expect(isHookWaiting('a1')).toBe(true);
  });
});
