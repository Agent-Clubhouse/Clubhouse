import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../voice/voice-credentials', () => ({ isVoiceEnabled: () => true, resolveVoiceKey: () => null }));

vi.mock('../../plugin-manifest-registry', () => ({ getManifest: () => ({ permissions: ['mcp.tools'] }) }));
vi.mock('../../dispatcher/dispatcher-settings', async (original) => ({
  ...await original<typeof import('../../dispatcher/dispatcher-settings')>(), isDispatcherEnabled: () => true,
}));
vi.mock('../mcp-call-gate', async (original) => ({ ...await original<typeof import('../mcp-call-gate')>(), mcpCallAccess: () => 'open' }));

import { callTool, getScopedToolList, _resetForTesting } from '../tool-registry';
import { setMcpCaller, _resetMcpCallGateForTesting } from '../mcp-call-gate';
import { setDispatcherAgent, setDispatcherChatAgent, _resetDispatcherGateForTesting } from '../dispatcher-gate';
import { registerVoiceContextTools } from './voice-context-tools';
import { requestVoiceCallContext, VOICE_CONTEXT_WAIT_MS } from '../../voice/voice-call-context';

let cancel: () => void;
let callId: string;
let background: Promise<string>;

beforeEach(async () => {
  vi.useFakeTimers();
  _resetForTesting(); _resetMcpCallGateForTesting(); _resetDispatcherGateForTesting();
  registerVoiceContextTools();
  for (const id of ['chat', 'controller', 'ordinary']) setMcpCaller(id, '/fixture', {});
  setDispatcherChatAgent('chat', true);
  setDispatcherAgent('controller', true);
  const request = requestVoiceCallContext({ sendCallContextRequest: (text) => ({ cancel() {}, sent: (async () => {
    callId = text.match(/Call id: ([^.]+)\./)![1];
    return { kind: 'sent' as const };
  })() }) });
  cancel = request.cancel;
  background = request.background;
  await vi.advanceTimersByTimeAsync(0);
});
afterEach(() => { cancel(); vi.useRealTimers(); });

const write = (id: string, text = 'Topic: a review', caller = 'controller') => callTool(caller, 'voice_call_context', { callId: id, text });

describe('voice_call_context tool', () => {
  it('is offered and callable only by the Dispatcher controller, even with stale lists', async () => {
    expect(getScopedToolList('controller').map((tool) => tool.name)).toContain('voice_call_context');
    for (const caller of ['ordinary', 'chat']) {
      expect(getScopedToolList(caller).map((tool) => tool.name)).not.toContain('voice_call_context');
      expect((await write(callId, 'unauthorized', caller)).isError).toBe(true);
    }
    expect((await write(callId)).isError).toBeFalsy();
    expect(await background).toContain('Topic: a review');
    expect((await write(callId)).isError).toBe(true);
  });

  it('refuses invalid arguments and wrong ids without consuming the matching slot', async () => {
    for (const args of [{}, { callId, text: '' }, { callId, text: 1 }, { callId, text: 'x', approval: true }]) {
      expect((await callTool('controller', 'voice_call_context', args)).isError).toBe(true);
    }
    expect((await write('different-call')).isError).toBe(true);
    expect((await write(callId)).isError).toBeFalsy();
  });

  it('refuses after timeout or cancellation', async () => {
    await vi.advanceTimersByTimeAsync(VOICE_CONTEXT_WAIT_MS);
    expect(await background).toBe('');
    expect((await write(callId)).isError).toBe(true);
  });

  it('refuses once controller loses its Dispatcher identity', async () => {
    setDispatcherAgent('controller', false);
    expect((await write(callId)).isError).toBe(true);
  });
});
