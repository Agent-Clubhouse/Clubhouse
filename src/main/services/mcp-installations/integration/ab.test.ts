import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import type { ChatEvent } from '../../../../shared/chat';
import { ClaudeChatDriver } from '../../../chat/claude/driver';
import { ClaudeSdkTransport } from '../../../chat/claude/sdk-transport';
import { onChatEvent, type InstallationOutput } from '../../agent-runtime/chat-event-bus';
import { ChatAgentRuntime } from '../../agent-runtime/chat-runtime';
import { appendChatEvent, readChatTranscript } from '../../agent-runtime/chat-transcript';
import { carryInstallation } from '../launch-plan';
import { fixture } from './synthetic-provider';
import { pause, pins } from './synthetic-service';

vi.mock('../../agent-runtime/chat-transcript', () => ({
  appendChatEvent: vi.fn(), readChatTranscript: vi.fn(), agentMediaDir: () => 'fixture',
}));
vi.mock('../../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));
vi.mock('../../../chat/claude/spawn', () => ({
  buildClaudeEnv: () => ({}), spawnClaude: () => { throw new Error('Unexpected child'); },
}));
// Isolate the boot-scoped delivery registry even when test files share a worker.
vi.mock('../launch-plan', async importOriginal => {
  const actual = await importOriginal<typeof import('../launch-plan')>();
  return { ...actual, installationDelivery: new actual.InstallationDelivery() };
});

describe('per-agent MCP installations with a simulated provider', () => {
  it.each([false, true])('isolates the same tool and call ID across sessions (distinct paths = %s)', async distinct => {
    const { a, b, start, service } = await fixture(distinct);
    expect(service.clients.size).toBe(2);
    expect(a.state.family).not.toBe(b.state.family);
    expect(a.target.pins.resource === b.target.pins.resource).toBe(!distinct);
    const first = start(a);
    const second = start(b);
    await Promise.all([first.opened, second.opened]);
    expect(await first.invoke(0, second.session)).toBe(false);
    expect(service.dispatches).toHaveLength(0);
    expect(await Promise.all([first.invoke(1), second.invoke(1)])).toEqual([true, true]);
    expect(await first.invoke(1)).toBe(false);
    expect(service.effects).toEqual([a.target.agentRef, b.target.agentRef]);

    const survivor = b.state;
    a.deny();
    expect((await a.revoke()).revocation).toBe('confirmed');
    expect((await a.verify()).identity).toBe('stale');
    expect(await first.invoke(2)).toBe(false);
    expect(() => start(a)).toThrow();
    expect(b.state).toEqual(survivor);
    expect(await b.refresh()).toBe('updated');
    expect(b.state.family).toBe(survivor.family);
    expect((await b.verify()).identity).toBe('match');
    expect(await second.invoke(2)).toBe(true);
    expect(service.effects).toEqual([a.target.agentRef, b.target.agentRef, b.target.agentRef]);
    expect(service.challengesAccepted).toEqual(expect.arrayContaining([pins.registration, pins.attest, pins.revoke]));
    second.close();
    await Promise.all([first.done, second.done]);
  });

  it('accepts an overlapping signing key without new consent and rejects a signed wrong agent', async () => {
    const { a, b, service, start } = await fixture();
    const version = a.state;
    service.rotateKeys();
    service.time++;
    expect((await a.verify()).identity).toBe('match');
    expect(service.discoveries).toBe(2);
    expect(service.clients.size).toBe(2);
    expect(a.state).toEqual(version);
    service.swapAgent = b.target.agentRef;
    expect((await a.verify()).identity).toBe('mismatch');
    expect(() => start(a)).toThrow();
    expect(service.dispatches).toHaveLength(0);
  });

  it('keeps a declined revoke pending until due and retries only the same target with fresh proofs', async () => {
    const { a, b, service } = await fixture();
    service.defer = true;
    b.deny();
    expect((await b.revoke()).revocation).toBe('unconfirmed');
    expect(service.revoked.size).toBe(0);
    const initialPosts = service.revokePosts;
    expect(initialPosts).toBe(2);
    expect((await b.revoke()).revocation).toBe('unconfirmed');
    expect(service.attempts).toHaveLength(1);
    expect(service.revokePosts).toBe(initialPosts);
    service.time += 30;
    expect(await a.refresh()).toBe('updated');
    service.time += 30;
    service.defer = false;
    expect((await b.revoke()).revocation).toBe('confirmed');
    const duePosts = service.revokePosts;
    expect(duePosts - initialPosts).toBe(2);
    expect((await b.revoke()).revocation).toBe('confirmed');
    expect(service.revokePosts).toBe(duePosts);
    expect(service.attempts).toHaveLength(2);
    const [first, second] = service.attempts;
    for (const key of ['request_id', 'family_id', 'installation_id', 'generation', 'jkt', 'resource', 'agent_id']) {
      expect(first[key] === second[key]).toBe(true);
    }
    for (const key of ['nonce', 'jti', 'proofId']) expect(first[key] === second[key]).toBe(false);
    expect((await a.verify()).identity).toBe('match');
  });

  it.each(['incomplete', 'corrupted'])('does not confirm or replay a %s receipt', async fault => {
    const { a, service } = await fixture();
    service.omitDescendants = fault === 'incomplete';
    service.corruptReceipt = fault === 'corrupted';
    a.deny();
    expect((await a.revoke()).revocation).toBe('unconfirmed');
    expect(service.revoked.size).toBe(1);
    const initialPosts = service.revokePosts;
    expect(initialPosts).toBe(2);
    expect((await a.revoke()).revocation).toBe('unconfirmed');
    expect(service.revokePosts).toBe(initialPosts);
    expect(service.attempts).toHaveLength(1);
  });
});

it('carries a signed nested call into Claude chat and fences publication after admission is withdrawn', async () => {
  const { a, service, start, reads, observations, shutdown } = await fixture();
  const query = start(a, true, 'signed');
  const driver = new ClaudeChatDriver('claude_agent_sdk', {
    createTransport: (_, opts) => new ClaudeSdkTransport(opts, async () => query.provider),
  });
  const options = {
    agentId: query.plan.agentId, provider: driver.provider, cwd: 'project', level: 'ask' as const,
    binaryPath: 'fixture', ...carryInstallation(query.plan),
  };
  const runtime = new ChatAgentRuntime({
    ...options, driverId: driver.id, idleTimeoutMs: 0, installationOwnsOutput: query.plan.ownsOutput,
    onEnded: vi.fn(),
    startSession: (_, signal) => driver.start({ ...options, signal }),
  });
  const history: ChatEvent[] = [];
  const published: ChatEvent[] = [];
  const local: ChatEvent[] = [];
  const late: ChatEvent[] = [];
  const origins: InstallationOutput[] = [];
  const fallback = vi.fn();
  const completed = (event: ChatEvent) => event.type === 'tool_call_update' && event.data.status === 'completed';
  let append = pause();
  vi.mocked(appendChatEvent).mockImplementation(async event => {
    history.push(event);
    if (completed(event)) await append.hold();
  });
  vi.mocked(readChatTranscript).mockImplementation(async () => [...history]);
  const off = [
    runtime.onEvent(event => { if (completed(event)) local.push(event); }),
    onChatEvent(event => { if (completed(event)) fallback(); }, origin => {
      if (!origin.isRuntime(runtime) || origin.agentId !== options.agentId
        || origin.sessionId !== runtime.getSessionId() || origin.generation !== runtime.getRuntimeGeneration()) return;
      origins.push(origin);
      return event => { if (completed(event)) published.push(event); };
    }),
  ];
  try {
    await runtime.start();
    await query.opened;
    expect(observations.slice(0, 4)).toEqual(['probe', 'probe', 'open', 'matched']);
    expect(query.plan.ownsOutput()).toBe(true);
    const intended = Object.freeze({ filter: Object.freeze({
      labels: Object.freeze(['red', 'green', 'blue', 'yellow']), archived: false, limit: 2,
    }) });
    const schema = z.strictObject(query.schema as Record<string, z.ZodType>);
    const args = schema.parse(intended);
    expect(args).toStrictEqual(intended);
    expect(schema.safeParse({ filter: { ...intended.filter, extra: 1 } }).success).toBe(false);
    const changed = { filter: { ...intended.filter, limit: 1 } };
    expect(await query.invoke(1, query.session, args, changed)).toBe(false);
    expect(await query.invoke(2, query.session, { filter: { ...intended.filter, archived: 'false' } })).toBe(false);
    expect(await query.invoke(3, query.session, { filter: { ...intended.filter, extra: 1 } })).toBe(false);
    expect(service.toolPosts).toBe(0);
    expect(reads).toEqual([]);

    expect(await query.invoke(4, query.session, intended, args)).toBe(true);
    expect(reads).toEqual(['sign', 'handoff', 'handoff']);
    expect(service.toolPosts).toBe(2);
    expect(service.effects).toEqual([a.target.agentRef]);
    expect(service.received).toStrictEqual([{
      jsonrpc: '2.0', id: expect.any(String), method: 'tools/call', params: { name: 'lookup', arguments: intended },
    }]);
    const content = [{ type: 'text', text: 'Found blue' }, { type: 'text', text: 'Found red' }];
    expect(query.results.at(-1)).toStrictEqual({ isError: false, content });
    await append.entered;
    expect(query.published.at(-1)).toStrictEqual({
      type: 'user', session_id: query.session, parent_tool_use_id: null, message: { role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tool-4', content }] },
    });
    expect(history).toContainEqual(expect.objectContaining({ type: 'tool_call', data: expect.objectContaining({
      toolName: 'mcp__example__lookup', toolCallId: 'tool-4', rawInput: {},
    }) }));
    const result = history.filter(completed);
    expect(result).toHaveLength(1);
    const [update] = result;
    expect(update.type === 'tool_call_update' && update.data.content)
      .toStrictEqual([{ type: 'text', text: 'Found blue\nFound red' }]);
    expect(result[0]).toMatchObject({
      agentId: options.agentId, sessionId: runtime.getSessionId(), type: 'tool_call_update',
      data: { toolCallId: 'tool-4', status: 'completed' },
    });
    expect(published).toEqual([]);
    const listenLate = (event: ChatEvent) => { if (completed(event)) late.push(event); };
    off.push(onChatEvent(listenLate, () => listenLate));
    append.resume();
    expect((await runtime.readTranscript()).events.filter(completed)).toEqual(result);
    expect(published).toEqual(result);
    expect(local).toEqual(result);
    expect(late).toEqual([]);

    append = pause();
    origins.length = 0;
    expect(await query.invoke(5, query.session, changed)).toBe(true);
    await append.entered;
    expect(history.filter(completed).at(-1)).toMatchObject({
      data: { toolCallId: 'tool-5', content: [{ type: 'text', text: 'Found blue' }] },
    });
    expect(origins.length).toBeGreaterThan(0);
    expect(origins.every(origin => !origin.stale())).toBe(true);
    query.withdraw();
    expect(query.plan.ownsOutput()).toBe(false);
    expect(origins.every(origin => origin.stale())).toBe(true);
    append.resume();
    // The append was already handed off. Neither live path can publish it now.
    expect((await runtime.readTranscript()).events.filter(completed)).toHaveLength(2);
    expect(published).toEqual(result);
    expect(local).toEqual(result);
    expect(late).toEqual([]);
    expect(fallback).not.toHaveBeenCalled();
  } finally {
    append.resume();
    off.forEach(remove => remove());
    await runtime.stop();
    shutdown();
  }
});
