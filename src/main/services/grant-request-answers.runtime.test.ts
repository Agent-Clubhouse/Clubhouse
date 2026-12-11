/**
 * #4442 through the real delivery path: an agent whose MCP handshake comes
 * before its chat session exists (Antigravity's start waits for it) still gets
 * a kept answer once its start has finished.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { clearChatRuntimes, registerChatRuntime } from './agent-runtime';
import { emitAgentMcpConnected } from './clubhouse-mcp/connection-events';
import { publishAgentInputReady } from './agent-input-ready';
import { _resetKeptAnswerDeliveryForTesting, answerGrantRequest } from './grant-request-answers';
import { recordGrantRequest, _resetGrantRequestsForTesting } from './grant-requests';

/** A chat runtime that is registered but has no session until `open()`. */
function startingChat(agentId: string) {
  let session = false;
  const sendMessage = vi.fn(async (..._args: unknown[]) => ({}));
  const runtime = {
    kind: 'chat', agentId,
    isRunning: () => session,
    getState: () => (session ? 'idle' : 'starting'),
    onStateChange: () => () => {},
    sendMessage,
  };
  return { runtime, sendMessage, open: () => { session = true; } };
}

const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

beforeEach(() => {
  _resetGrantRequestsForTesting();
  _resetKeptAnswerDeliveryForTesting();
  clearChatRuntimes();
});
afterEach(() => { clearChatRuntimes(); _resetKeptAnswerDeliveryForTesting(); });

it('a handshake before the session exists keeps the answer, and the finished start delivers it once', async () => {
  const r = recordGrantRequest('g', { kind: 'grant', agentId: 'a1', agentName: 'Ada', projectPath: '/p', actions: ['settings.app.write'], target: { kind: 'app' }, where: 'the app' });
  if (!r.ok) throw new Error('not recorded');
  expect(await answerGrantRequest(r.request.requestId, false)).toEqual({ ok: true });
  await settle();

  // The agent wakes: its chat runtime registers, and the handshake comes before openSession.
  const chat = startingChat('a1');
  registerChatRuntime(chat.runtime as never);
  emitAgentMcpConnected('a1');
  await settle();
  expect(chat.sendMessage).not.toHaveBeenCalled();

  chat.open();
  publishAgentInputReady('a1');
  await settle();
  expect(chat.sendMessage).toHaveBeenCalledOnce();
  expect(chat.sendMessage.mock.calls[0][0]).toMatch(/^\[Clubhouse\] While you weren't running, .*The user declined/);
  expect(chat.sendMessage.mock.calls[0][1]).toMatchObject({ source: 'mcp' });

  emitAgentMcpConnected('a1');
  publishAgentInputReady('a1');
  await settle();
  expect(chat.sendMessage).toHaveBeenCalledOnce();
});
