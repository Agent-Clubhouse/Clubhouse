import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../voice/voice-credentials', () => ({ isVoiceEnabled: () => true, resolveVoiceKey: () => null }));

vi.mock('../../plugin-manifest-registry', () => ({ getManifest: () => ({ permissions: ['mcp.tools'] }) }));
vi.mock('../../dispatcher/dispatcher-settings', async (original) => ({
  ...await original<typeof import('../../dispatcher/dispatcher-settings')>(), isDispatcherEnabled: () => true,
}));
vi.mock('../mcp-call-gate', async (original) => ({ ...await original<typeof import('../mcp-call-gate')>(), mcpCallAccess: () => 'open' }));
// The chat's saved grant changes, per agent id: what a person set in its Permissions.
const grantChanges = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../../agent-grants-store', async (original) => ({
  ...await original<typeof import('../../agent-grants-store')>(), getAgentGrantChanges: (id: string) => grantChanges.get(id),
}));
// Clubhouse's own Ask first: the request is placed and the call waits for the person.
const ask = vi.hoisted(() => ({ askFirst: vi.fn() }));
vi.mock('../ask-first', async (original) => ({ ...await original<typeof import('../ask-first')>(), askFirst: ask.askFirst }));

import { callTool, getScopedToolList, _resetForTesting } from '../tool-registry';
import { setMcpCaller, _resetMcpCallGateForTesting } from '../mcp-call-gate';
import { setDispatcherAgent, setDispatcherChatAgent, _resetDispatcherGateForTesting } from '../dispatcher-gate';
import { registerVoiceOfferTools, VOICE_OFFER_REFUSED } from './voice-offer-tools';
import { _resetGroupOfferSourcesForTesting, setGroupOfferSource, type GroupOfferLeg } from '../../voice/group/group-offer';

let bound: Mock<(ok: boolean) => boolean>;
const leg = (dispatcher = 'chat', ok = true): GroupOfferLeg => ({ dispatcherId: () => dispatcher, offerFloor: () => bound(ok) });

beforeEach(() => {
  _resetForTesting(); _resetMcpCallGateForTesting(); _resetDispatcherGateForTesting(); _resetGroupOfferSourcesForTesting();
  registerVoiceOfferTools();
  for (const id of ['chat', 'controller', 'ordinary']) setMcpCaller(id, '/fixture', {});
  setDispatcherChatAgent('chat', true);
  setDispatcherAgent('controller', true);
  bound = vi.fn((ok: boolean) => ok);
  grantChanges.clear();
  ask.askFirst.mockReset().mockResolvedValue({ kind: 'asked', text: 'Asked the user first.', created: true });
});
afterEach(() => { _resetGroupOfferSourcesForTesting(); });

const offer = (caller = 'chat', args: Record<string, unknown> = {}) => callTool(caller, 'voice_offer_floor', args);

describe('voice_offer_floor tool', () => {
  it('is offered and callable only by the Dispatcher chat, even with stale lists', async () => {
    setGroupOfferSource('group', () => [leg()]);
    expect(getScopedToolList('chat').map((tool) => tool.name)).toContain('voice_offer_floor');
    for (const caller of ['ordinary', 'controller']) {
      expect(getScopedToolList(caller).map((tool) => tool.name)).not.toContain('voice_offer_floor');
      expect((await offer(caller)).isError).toBe(true);
    }
    expect(bound).not.toHaveBeenCalled();
    expect((await offer()).isError).toBeFalsy();
    expect(bound).toHaveBeenCalledTimes(1);
  });

  it('takes no call, agent, host, target or text: any argument is refused without binding', async () => {
    setGroupOfferSource('group', () => [leg()]);
    for (const args of [{ callId: 'c1' }, { agentId: 'chat' }, { host: 'h' }, { target: 'b' }, { text: 'go' }]) {
      const result = await offer('chat', args);
      expect(result.isError).toBe(true);
    }
    expect(bound).not.toHaveBeenCalled();
  });

  it('every refusal reads the same: no leg, two legs, another Dispatcher\'s leg, nothing to bind', async () => {
    const texts: string[] = [];
    const refused = async () => {
      const result = await offer();
      expect(result.isError).toBe(true);
      texts.push(result.content[0].text as string);
    };
    await refused();
    setGroupOfferSource('group', () => [leg()]);
    setGroupOfferSource('broker', () => [leg()]);
    await refused();
    setGroupOfferSource('broker', null);
    setGroupOfferSource('group', () => [leg('someone-else')]);
    await refused();
    setGroupOfferSource('group', () => [leg('chat', false)]);
    await refused();
    expect(new Set(texts)).toEqual(new Set([VOICE_OFFER_REFUSED]));
  });

  // The CLI's preapproval (DISPATCHER_PREAPPROVED_VISIBLE_TOOLS) skips only the CLI's ask; these run in callTool.
  it('a person\'s Off for the chat messaging itself refuses through the registry, without asking or binding', async () => {
    setGroupOfferSource('group', () => [leg()]);
    grantChanges.set('chat', { changes: [{ action: 'agent.message', target: { kind: 'self' }, mode: 'off' }] });
    const result = await offer();
    expect(result.isError).toBe(true);
    expect(ask.askFirst).not.toHaveBeenCalled();
    expect(bound).not.toHaveBeenCalled();
  });

  it('an Ask-first grant still asks the person and waits; nothing answers it and nothing binds', async () => {
    setGroupOfferSource('group', () => [leg()]);
    grantChanges.set('chat', { changes: [{ action: 'agent.message', target: { kind: 'self' }, mode: 'ask' }] });
    const result = await offer();
    expect(result.isError).toBe(true);
    expect(ask.askFirst).toHaveBeenCalledTimes(1);
    expect(ask.askFirst.mock.calls[0].slice(0, 2)).toEqual(['chat', 'voice_offer_floor']);
    expect(bound).not.toHaveBeenCalled();
  });

  it('with the default grant the call runs without any ask', async () => {
    setGroupOfferSource('group', () => [leg()]);
    expect((await offer()).isError).toBeFalsy();
    expect(ask.askFirst).not.toHaveBeenCalled();
    expect(bound).toHaveBeenCalledTimes(1);
  });
});
