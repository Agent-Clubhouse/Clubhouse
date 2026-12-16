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
import { withSettingsSurface } from './settings-audit';
import { HELPER_UPDATE_WINDOW_MS } from './clubhouse-mcp/tools/helper-delivery';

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
afterEach(() => { vi.useRealTimers(); clearChatRuntimes(); _resetKeptAnswerDeliveryForTesting(); });

async function keptDecline(): Promise<void> {
  const r = recordGrantRequest('g', { kind: 'grant', agentId: 'a1', agentName: 'Ada', projectPath: '/p', actions: ['settings.app.write'], target: { kind: 'app' }, where: 'the app' });
  if (!r.ok) throw new Error('not recorded');
  expect(await withSettingsSurface('ui', undefined, () => answerGrantRequest(r.request.requestId, false))).toEqual({ ok: true });
  await settle();
}

it('a handshake before the session exists keeps the answer, and the finished start delivers it once', async () => {
  const r = recordGrantRequest('g', { kind: 'grant', agentId: 'a1', agentName: 'Ada', projectPath: '/p', actions: ['settings.app.write'], target: { kind: 'app' }, where: 'the app' });
  if (!r.ok) throw new Error('not recorded');
  expect(await withSettingsSurface('ui', undefined, () => answerGrantRequest(r.request.requestId, false))).toEqual({ ok: true });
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

it('a terminal agent gets it on the handshake, not when its start ends before the CLI is up', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await keptDecline();
  // A terminal runtime: the shell is up, so it counts as running, but the CLI command still waits.
  const sendMessage = vi.fn(async (..._args: unknown[]) => ({}));
  registerChatRuntime({ kind: 'pty', agentId: 'a1', isRunning: () => true, getState: () => 'running', onStateChange: () => () => {}, sendMessage } as never);

  publishAgentInputReady('a1');
  await vi.advanceTimersByTimeAsync(HELPER_UPDATE_WINDOW_MS * 2);
  expect(sendMessage).not.toHaveBeenCalled();

  emitAgentMcpConnected('a1');
  await vi.advanceTimersByTimeAsync(HELPER_UPDATE_WINDOW_MS * 2);
  expect(sendMessage).toHaveBeenCalledOnce();
  expect(sendMessage.mock.calls[0][0]).toMatch(/^\[Clubhouse\] While you weren't running, .*The user declined/);
});
