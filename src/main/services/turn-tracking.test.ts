import { describe, expect, it, onTestFinished } from 'vitest';
import { CHAT_CONTRACT_VERSION, MINIMAL_CHAT_CAPABILITIES, type ChatEventDraft } from '../../shared/chat';
import { publishChatEvent } from './agent-runtime/chat-event-bus';
import { publishAppEvent } from './app-event-bus';
import { trackAgentTurns } from './turn-tracking';

const agentId = 'tracked';
const sessionStarted: ChatEventDraft = {
  type: 'session_started',
  data: { driver: 'codex_app_server', provider: 'codex', cwd: '.', resumed: false, capabilities: MINIMAL_CHAT_CAPABILITIES },
};
const start = (turnId?: string, trigger: 'prompt' | 'queued' | 'system' = 'prompt'): ChatEventDraft =>
  ({ type: 'turn_started', turnId, data: { trigger } });
const end = (turnId?: string): ChatEventDraft => ({ type: 'turn_ended', turnId, data: { stopReason: 'end_turn' } });
const notice = (code: string): ChatEventDraft => ({ type: 'notice', data: { level: 'info', code, message: code } });

function listen({ observeSystem = true } = {}) {
  let session: string | undefined;
  let seq = 0;
  const calls: [string, (string | boolean)?][] = [];
  const stop = trackAgentTurns(agentId, {
    sessionId: () => session,
    ownSession(id) { session = id; calls.push(['own', id]); },
    startSystem: () => calls.push(['startSystem']),
    endSystem: () => calls.push(['endSystem']),
    end: () => calls.push(['end']),
    clear() { session = undefined; calls.push(['clear']); },
  }, {
    systemTurn: observeSystem ? () => calls.push(['systemTurn']) : undefined,
    chatTurn: id => calls.push(['chatTurn', id]),
    hookTurn: prompt => calls.push(['hookTurn', prompt]),
    deleted: () => calls.push(['deleted']),
  });
  onTestFinished(stop);
  return {
    takeCalls: () => calls.splice(0), stop,
    setSession(id: string) { session = id; },
    chat(event: ChatEventDraft, sessionId = 's', from = agentId) {
      publishChatEvent({ ...event, v: CHAT_CONTRACT_VERSION, agentId: from, sessionId, seq: ++seq, ts: seq });
    },
  };
}

function appTurn(via: 'chat' | 'hook' | 'headless') {
  publishAppEvent({ type: 'turn.started', via, agentId });
  publishAppEvent({ type: 'turn.ended', via, agentId, outcome: 'completed' });
}

describe('trackAgentTurns', () => {
  it('filters both buses by agent and stops listening to both', () => {
    const { chat, takeCalls, stop } = listen();
    chat(start('foreign'), 's', 'other');
    publishAppEvent({ type: 'agent.asleep', agentId: 'other' });
    publishAppEvent({ type: 'app.started' });
    expect(takeCalls()).toStrictEqual([]);

    stop();
    chat(start('late'));
    appTurn('hook');
    expect(takeCalls()).toStrictEqual([]);
  });

  it('owns the session before announcing a turn and only ends its latest turn once', () => {
    const { chat, takeCalls } = listen();
    chat(start('old', 'system'));
    chat(start('new', 'queued'));
    chat(end('old'));
    expect(takeCalls()).toStrictEqual([
      ['own', 's'], ['startSystem'], ['systemTurn'], ['own', 's'], ['chatTurn', 'new'],
    ]);
    chat(end('new'));
    chat(end('new'));
    expect(takeCalls()).toStrictEqual([['end']]);
  });

  it('retains an open turn on a repeated session start and drops it on a switch', () => {
    const { chat, takeCalls, setSession } = listen();
    chat(start('a'));
    chat(sessionStarted);
    chat(end('a'));
    expect(takeCalls()).toStrictEqual([['own', 's'], ['chatTurn', 'a'], ['own', 's'], ['end']]);

    chat(start('b'));
    chat(sessionStarted, 'next');
    setSession('s');
    chat(end('b'));
    expect(takeCalls()).toStrictEqual([['own', 's'], ['chatTurn', 'b'], ['own', 'next']]);
  });

  it('requires both the context and the tracked turn to belong to the ending session', () => {
    const { chat, takeCalls, setSession } = listen();
    chat(start('same', 'system'));
    setSession('other');
    chat(end('same'));
    chat(end('same'), 'other');
    expect(takeCalls()).toStrictEqual([['own', 's'], ['startSystem'], ['systemTurn']]);
    setSession('s');
    chat(end('same'));
    chat(end('same'));
    expect(takeCalls()).toStrictEqual([['endSystem']]);
  });

  it('ignores chat echoes but accepts hooks during ordinary chat, including turns without an id', () => {
    const { chat, takeCalls } = listen();
    chat(start());
    appTurn('chat');
    expect(takeCalls()).toStrictEqual([['own', 's'], ['chatTurn', undefined]]);
    publishAppEvent({ type: 'turn.started', via: 'hook', agentId, prompt: true });
    appTurn('hook');
    chat(end());
    expect(takeCalls()).toStrictEqual([
      ['hookTurn', true], ['hookTurn', false], ['end'], ['end'],
    ]);
  });

  it('suppresses hooks only for current system work even without a systemTurn callback', () => {
    const { chat, takeCalls, setSession } = listen({ observeSystem: false });
    chat(start('a', 'system'));
    appTurn('hook');
    expect(takeCalls()).toStrictEqual([['own', 's'], ['startSystem']]);
    setSession('other');
    appTurn('hook');
    setSession('s');
    chat(end('a'));
    appTurn('headless');
    expect(takeCalls()).toStrictEqual([['hookTurn', false], ['end'], ['endSystem'], ['hookTurn', false], ['end']]);
  });

  it.each([
    { type: 'session_ended', data: { reason: 'stopped' } },
    { type: 'session_state', data: { state: 'error' } },
  ] satisfies ChatEventDraft[])('clears on $type only for a matching or unowned session', event => {
    const { chat, takeCalls, setSession } = listen();
    chat(start('a'));
    chat(event, 'stale');
    chat({ type: 'session_state', data: { state: 'idle' } });
    chat(notice('fallback'));
    expect(takeCalls()).toStrictEqual([['own', 's'], ['chatTurn', 'a']]);
    chat(event);
    chat(event, 'other');
    setSession('s');
    chat(end('a'));
    expect(takeCalls()).toStrictEqual([['clear'], ['clear']]);
  });

  it('clears even across sessions for a context_cleared notice', () => {
    const { chat, takeCalls, setSession } = listen();
    chat(start('a'));
    chat(notice('context_cleared'), 'other');
    setSession('s');
    chat(end('a'));
    expect(takeCalls()).toStrictEqual([['own', 's'], ['chatTurn', 'a'], ['clear']]);
  });

  it('still reports deletion and forgets system work on sleep', () => {
    const { chat, takeCalls, setSession } = listen();
    chat(start('a', 'system'));
    publishAppEvent({ type: 'agent.deleted', agentId, projectPath: '.' });
    publishAppEvent({ type: 'agent.asleep', agentId });
    setSession('s');
    chat(end('a'));
    expect(takeCalls()).toStrictEqual([['own', 's'], ['startSystem'], ['systemTurn'], ['deleted'], ['clear']]);
  });
});
