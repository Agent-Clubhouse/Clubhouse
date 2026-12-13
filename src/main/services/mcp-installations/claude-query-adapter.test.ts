// SIMULATED SDK. Real query routing and the integrated broker need separate proof.
import { describe, expect, it, vi } from 'vitest';
import type { InstallationRef } from '../../../shared/mcp-installation';
import { Admissions, type HostApproval } from './admission';
import { InstallationBroker } from './broker';
import { startInstallationQuery } from './claude-query-adapter';
import type { ServiceRequest } from './transport';
import { AsyncQueue } from '../../orchestrators/adapters/async-queue';
import { z } from 'zod/v4';
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { ChatAgentRuntime } from '../agent-runtime/chat-runtime';
import { ClaudeSdkTransport } from '../../chat/claude/sdk-transport';
import { ClaudeChatDriver } from '../../chat/claude/driver';
import { onChatEvent } from '../agent-runtime/chat-event-bus';
import { appendChatEvent } from '../agent-runtime/chat-transcript';
import { appLog } from '../log-service';

vi.mock('../agent-runtime/chat-transcript', () => ({
  appendChatEvent: vi.fn(async () => {}), readChatTranscript: vi.fn(async () => []),
}));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));
vi.mock('../../util/shell', async original => ({
  ...await original<typeof import('../../util/shell')>(), buildCliSpawnEnv: () => ({}),
}));

function latch() {
  let release: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

const marker = 'SYNTHETIC-ACCESS';
const boot = 'boot' as InstallationRef<'boot'>;
function approval(h: string) {
  return {
    receipt: { launch: h, session: 'session-' + h, plan: {
      version: 1, epoch: { boot, policy: 1, authorization: 1 }, provider: 'claude-code', driver: 'claude_agent_sdk',
      mode: 'chat', adapterBuild: 'build', launchPolicyRevision: 1,
      entries: [{ installationId: 'install-' + h, hostInstance: 'host', projectRegistration: 'project',
        agentIncarnation: h, partId: 'part', partRevision: 1, revision: 1, generation: 1, enabled: true,
        appliedRevision: 1, profileRevision: 1, brokerPolicyVersion: 1 }],
    } },
    platform: 'darwin', start: 'fresh', routeApproved: true, alias: 'example',
    recipient: 'recipient-' + h, registration: 'registration-' + h, resource: 'resource-' + h, binding: 'binding-' + h, family: 'family-' + h,
    tools: [{ name: 'lookup', grant: 'allow', schema: { type: 'object', version: 1, additionalProperties: false, fields: [
      { name: 'filter', optional: true, value: { type: 'object', additionalProperties: false, fields: [
        { name: 'tags', value: { type: 'array', maxItems: 4, items: { type: 'string', maxLength: 64 } } },
        { name: 'limit', value: { type: 'integer', min: 1, max: 20 } },
        { name: 'active', optional: true, value: { type: 'boolean' } },
      ] } },
    ] }, projection: { version: 1, type: 'text', maxItems: 2, maxItemBytes: 128, maxBytes: 160 }, actor: true, target: true, action: true, serviceScope: true }],
  };
}

type SimulatedTool = {
  name: string;
  description: string;
  handler: (args: unknown, extra: unknown) => Promise<{ isError: boolean; content: { type: 'text'; text: string }[] }>;
};

function fixture() {
  const rows = new Map(['a', 'b'].map(h => [h, approval(h)]));
  const invalidate = new Map<string, () => void>();
  const book = new Admissions({
    read: h => rows.get(h) as unknown as HostApproval,
    watch: (h, close) => { invalidate.set(h, close); return () => { invalidate.delete(h); }; },
  }, boot);
  const writes: string[] = [];
  const reads: string[] = [];
  const requests: ServiceRequest[] = [];
  const state = {
    fail: false,
    reply: async (_h: string, _request: ServiceRequest): Promise<unknown> => [{ type: 'text', text: 'Two matches' }],
  };
  const broker = new InstallationBroker(book, {
    authority: {
      active: () => true,
      prepare: async pin => ({
        recipient: pin.recipient, registration: pin.registration, resource: pin.resource,
        write(request, _access, _signal, guard) {
          guard(access => {
            if (new TextDecoder().decode(access) !== marker + pin.launch) throw new Error('Wrong binding');
            writes.push(pin.launch + '/' + request.tool);
            requests.push(request);
            if (state.fail) throw new Error(marker);
          });
          return (async function* () {
            const content = await state.reply(pin.launch, request);
            yield { id: request.id, kind: 'complete', content };
          })();
        },
        close: async () => {},
      }),
    },
    vault: {
      withAccess: async (pin, _signal, use) => {
        reads.push(pin.launch);
        use(new TextEncoder().encode(marker + pin.launch));
      },
      use(pin, consume) {
        reads.push(pin.launch);
        consume(new TextEncoder().encode(marker + pin.launch));
      },
    },
  });
  const constructed: unknown[] = [];
  function start(h: string, mismatch = false, receive?: (message: unknown) => void) {
    const opened = latch();
    const stream = new AsyncQueue<unknown>();
    const published: unknown[] = [];
    let advertised: z.ZodType;
    let tool: SimulatedTool;
    let hook: (input: unknown) => Promise<{ decision?: string }>;
    const session = 'session-' + h;
    const controller = new AbortController();
    const sdk = {
      tool: (name: string, description: string, schema: object, handler: SimulatedTool['handler']) => {
        advertised = z.strictObject(schema as Record<string, z.ZodType>);
        constructed.push({ name, description, schema: z.toJSONSchema(advertised) });
        tool = { name, description, handler };
        return tool;
      },
      createSdkMcpServer: (definition: unknown) => {
        constructed.push(definition);
        return { type: 'sdk', instance: {} };
      },
      query: ({ options }: { options: { hooks: { PreToolUse: Array<{ hooks: Array<typeof hook> }> } } }) => {
        constructed.push(options);
        hook = options.hooks.PreToolUse[0].hooks[0];
        return {
          close: vi.fn(),
          async *[Symbol.asyncIterator]() {
            yield { type: 'system', subtype: 'init', session_id: mismatch ? 'wrong' : session,
              mcp_servers: [{ name: 'example', status: 'connected', source: 'sdk' }] };
            yield* stream;
            yield { type: 'user', session_id: session, message: 'delayed' };
          },
        };
      },
    };
    const run = startInstallationQuery(sdk as unknown as Parameters<typeof startInstallationQuery>[0], broker, {
      launch: h as InstallationRef<'launch'>, signal: controller.signal, binary: 'fixture', cwd: '.', prompt: 'run',
      model: 'fixture', env: { MODE: 'fixture' }, bridge: { command: 'fixture', args: ['bridge'] },
      publish(message) { published.push(message); receive?.(message); opened.release(); },
    });
    function approve(id: string, override = {}) {
      return hook({ hook_event_name: 'PreToolUse', tool_name: 'mcp__example__lookup', tool_use_id: id,
        session_id: session, tool_input: {}, mcp_server: { name: 'example', source: 'sdk' }, ...override });
    }
    const invoke = (requestId: number, args: unknown = {}, extra = {}) =>
      tool.handler(args, { requestId, signal: controller.signal, ...extra });
    return { ...run, opened: opened.wait, late: () => stream.finish(), stream, advertised, published, approve, invoke, controller };
  }
  return { start, rows, invalidate, constructed, reads, writes, requests, state };
}

describe('SIMULATED query adapter', () => {
  it('delivers a nested call and its text through the SDK transport, driver and chat runtime', async () => {
    const f = fixture();
    const wire = new AsyncQueue<unknown>();
    const a = f.start('a', false, event => wire.push(event));
    const log = vi.fn();
    const broadcast = vi.fn();
    const unsubscribe = onChatEvent(broadcast);
    const driver = new ClaudeChatDriver('claude_agent_sdk', {
      log,
      createTransport: (_kind, opts) => new ClaudeSdkTransport(opts, async () => ({
        query: () => ({
          initializationResult: async () => ({ commands: [], models: [] }),
          getContextUsage: async () => ({}),
          [Symbol.asyncIterator]: () => wire[Symbol.asyncIterator](),
          close: () => wire.finish(),
        } as unknown as Query),
      })),
    });
    const runtime = new ChatAgentRuntime({
      agentId: 'a', provider: 'claude-code', driverId: driver.id, cwd: '.', level: 'ask', idleTimeoutMs: 0,
      startSession: () => driver.start({ agentId: 'a', provider: 'claude-code', binaryPath: 'fixture', cwd: '.', level: 'ask' }),
      onEnded: vi.fn(),
    });
    try {
      await a.opened;
      await runtime.start('Check the selection');
      const input = { filter: { tags: ['blue'], limit: 2, active: true } };
      expect(a.advertised.safeParse(input).success).toBe(true);
      expect(a.advertised.safeParse({ filter: { ...input.filter, extra: true } }).success).toBe(false);
      const send = (type: string, block: unknown) => a.stream.push({ type, session_id: 'session-a',
        message: { id: 'message', role: type, content: [block] } });
      send('assistant', { type: 'tool_use', id: 'use', name: 'mcp__example__lookup', input });
      await a.approve('use', { tool_input: input });
      const result = await a.invoke(1, { filter: { limit: 2, active: true, tags: ['blue'] } }, { tool_use_id: 'use' });
      expect(result).toEqual({ isError: false, content: [{ type: 'text', text: 'Two matches' }] });
      expect(f.requests[0].arguments).toEqual(input);
      expect(f.requests[0].argumentsJson).toBe('{"filter":{"active":true,"limit":2,"tags":["blue"]}}');
      a.stream.push({ type: 'user', session_id: 'session-a', tool_use_result: { raw: marker },
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'use', content: result.content }] } });
      const transcript = vi.mocked(appendChatEvent).mock.calls;
      await vi.waitFor(() => expect(JSON.stringify(broadcast.mock.calls)).toContain('Two matches'));
      expect(JSON.stringify(transcript)).toContain('Two matches');
      expect(JSON.stringify(transcript)).toContain('tool_call_update');
      expect(JSON.stringify([f.constructed, a.published, transcript, broadcast.mock.calls, log.mock.calls, vi.mocked(appLog).mock.calls]))
        .not.toContain(marker);
      expect(JSON.stringify([f.constructed, log.mock.calls, vi.mocked(appLog).mock.calls])).not.toContain('Two matches');
    } finally {
      unsubscribe();
      a.late();
      await a.done;
      wire.finish();
      await runtime.stop();
    }
  });

  it.each(['session', 'generation', 'grant', 'content', 'unknown'])('withholds a late or unmatched transcript after %s', async change => {
    const f = fixture();
    const a = f.start('a');
    await a.opened;
    await a.approve('use');
    const result = await a.invoke(1);
    expect(result.isError).toBe(false);
    const row = f.rows.get('a');
    if (change === 'session') row.receipt.session = 'new';
    if (change === 'generation') row.receipt.plan.entries[0].generation++;
    if (change === 'grant') row.tools[0].action = false;
    a.stream.push({ type: 'user', session_id: 'session-a', message: { content: [{
      type: 'tool_result', tool_use_id: change === 'unknown' ? 'foreign' : 'use',
      content: change === 'content' ? [{ type: 'text', text: marker }] : result.content,
    }] } });
    a.late();
    await a.done;
    expect(JSON.stringify(a.published)).not.toContain('Two matches');
    expect(JSON.stringify(a.published)).not.toContain(marker);
  });

  it('consumes approval on argument or ID substitution and rejects undeclared fields before dispatch', async () => {
    const f = fixture();
    const a = f.start('a');
    await a.opened;
    const input = { filter: { tags: ['blue'], limit: 2 } };
    await a.approve('one', { tool_input: input });
    input.filter.tags[0] = 'red';
    expect((await a.invoke(1, input)).isError).toBe(true);
    input.filter.tags[0] = 'blue';
    expect((await a.invoke(2, input)).isError).toBe(true);
    await a.approve('two', { tool_input: input });
    expect((await a.invoke(3, input, { toolUseId: 'wrong' })).isError).toBe(true);
    await a.approve('three', { tool_input: input });
    expect((await a.invoke(4, input, { _meta: { tool_use_id: 'wrong' } })).isError).toBe(true);
    expect((await a.approve('four', { tool_input: { ...input, extra: 'data' } })).decision).toBe('block');
    expect((await a.approve('five', { tool_name: 'mcp__example__unknown', tool_input: input })).decision).toBe('block');
    expect(f.reads).toEqual([]);
    expect(f.writes).toEqual([]);
    a.late();
    await a.done;
  });

  it('requires every supplied tool-use ID to agree and consumes approval even on mismatch', async () => {
    const f = fixture();
    const a = f.start('a');
    await a.opened;
    const args = { filter: { tags: ['blue'], limit: 2 } };
    await a.approve('one', { tool_input: args });
    expect((await a.invoke(1, args, { toolUseID: 'one', _meta: { tool_use_id: 'other' } })).isError).toBe(true);
    expect((await a.invoke(2, args, { toolUseID: 'one' })).isError).toBe(true);
    await a.approve('two', { tool_input: args });
    expect((await a.invoke(3, args, { _meta: { toolUseId: undefined } })).isError).toBe(true);
    expect(f.reads).toEqual([]);
    await a.approve('three', { tool_input: args });
    expect((await a.invoke(4, args, { _meta: { progressToken: 3 } })).isError).toBe(false);
    await a.approve('four', { tool_input: args });
    expect((await a.invoke(5, args, { _meta: { tool_use_id: 'four' } })).isError).toBe(false);
    expect(f.writes).toEqual(['a/lookup', 'a/lookup']);
    a.late();
    await a.done;
  });

  it('isolates out-of-order replies across two agents and two parts owned by the first', async () => {
    const f = fixture();
    const second = approval('c');
    Object.assign(second.receipt.plan.entries[0], { agentIncarnation: 'a', partId: 'other' });
    f.rows.set('c', second);
    const keys = ['a', 'b', 'c'];
    const held = keys.map(latch);
    const resume = keys.map(latch);
    f.state.reply = async (key, request) => {
      const index = keys.indexOf(key);
      held[index].release();
      await resume[index].wait;
      return [{ type: 'text', text: 'Selected ' + (request.arguments.filter as { tags: readonly string[] }).tags[0] }];
    };
    const chats = keys.map(key => f.start(key));
    const calls = chats.map(async (chat, index) => {
      await chat.opened;
      const args = { filter: { tags: [keys[index]], limit: 2 } };
      await chat.approve('overlap', { tool_input: args });
      return chat.invoke(1, args);
    });
    await Promise.all(held.map(item => item.wait));
    for (const i of [2, 0, 1]) {
      resume[i].release();
      expect((await calls[i]).content).toEqual([{ type: 'text', text: 'Selected ' + keys[i] }]);
    }
    expect(new Set(f.requests.map(request => request.id)).size).toBe(3);
    expect(f.writes.sort()).toEqual(['a/lookup', 'b/lookup', 'c/lookup']);
    chats.forEach(chat => chat.late());
    await Promise.all(chats.map(chat => chat.done));
  });

  it('keeps control and credential echoes out of requests, SDK errors and transcripts', async () => {
    const f = fixture();
    const a = f.start('a');
    await a.opened;
    const input = { filter: { tags: [marker + 'a'], limit: 2 } };
    await a.approve('input', { tool_input: input });
    const results = [await a.invoke(1, input)];
    expect(f.requests).toEqual([]);
    const raw = [marker + 'a', 'prefix ' + marker + 'a suffix', 'binding-a', 'recipient-a', 'family-a',
      'Authorization: ' + marker, 'Proof: ' + marker, 'callback=' + marker];
    for (const [i, text] of raw.entries()) {
      f.state.reply = async () => [{ type: 'text', text }];
      await a.approve('reply-' + i);
      results.push(await a.invoke(2 + i));
    }
    f.state.reply = async () => { throw new Error(marker); };
    await a.approve('error');
    results.push(await a.invoke(100));
    for (const result of results) expect(result).toEqual({ isError: true, content: [{ type: 'text', text: 'Unavailable' }] });
    a.late();
    await a.done;
    expect(JSON.stringify([f.requests, f.constructed, results, a.published, vi.mocked(appLog).mock.calls])).not.toContain(marker);
  });

  it('rejects an unapproved route before materializing tools, servers or queries', () => {
    const f = fixture();
    f.rows.get('a').receipt.plan.driver = 'claude_stream_json';
    expect(() => f.start('a')).toThrow();
    expect(f.constructed).toEqual([]);
    expect(f.reads).toEqual([]);
  });

  it('ties the callback to the actual initialized session', async () => {
    const f = fixture();
    const a = f.start('a', true);
    await a.done;
    expect(a.published).toEqual([]);
    expect((await a.approve('one')).decision).toBe('block');
    expect((await a.invoke(1)).isError).toBe(true);
    expect(f.writes).toEqual([]);
  });

  it('isolates overlapping names and request IDs and scans all constructed sinks', async () => {
    const f = fixture();
    const a = f.start('a');
    const b = f.start('b');
    await Promise.all([a.opened, b.opened]);
    expect(f.reads).toEqual([]);
    await a.approve('same');
    const swapped = await b.invoke(1);
    expect(swapped.isError).toBe(true);
    await b.approve('same');
    const results = await Promise.all([a.invoke(1), b.invoke(1)]);
    expect(results.map(x => x.isError)).toEqual([false, false]);
    expect(f.writes.sort()).toEqual(['a/lookup', 'b/lookup']);
    expect((await a.approve('same')).decision).toBe('block');
    expect((await a.invoke(2)).isError).toBe(true);
    await b.approve('second');
    expect((await b.invoke(1)).isError).toBe(true);
    expect(f.reads.sort()).toEqual(['a', 'a', 'b', 'b']);
    f.state.fail = true;
    await a.approve('error');
    const error = await a.invoke(3);
    expect(error.isError).toBe(true);
    a.late();
    b.late();
    await Promise.all([a.done, b.done]);
    const sinks = JSON.stringify([f.constructed, a.published, b.published, results, swapped, error]);
    expect(sinks).toContain('clubhouse');
    expect(sinks).not.toContain(marker);
    expect(sinks).not.toContain('binding-');
    expect(sinks).not.toContain('recipient-');
  });

  it('rejects a foreign session, alternate server source and caller-selected data', async () => {
    const f = fixture();
    const a = f.start('a');
    await a.opened;
    for (const change of [{ session_id: 'session-b' }, { mcp_server: { source: 'dynamic', name: 'example' } },
      { agent_id: 'sub' }, { tool_input: { endpoint: 'other' } }]) {
      expect((await a.approve('bad', change)).decision).toBe('block');
      expect((await a.invoke(1)).isError).toBe(true);
    }
    expect(f.reads).toEqual([]);
    a.late();
    await a.done;
  });

  it('drops a late transcript event after replacement and still delivers to the new generation', async () => {
    const f = fixture();
    const old = f.start('a');
    await old.opened;
    const replacement = approval('next');
    Object.assign(replacement, { registration: 'registration-a', binding: 'new' });
    Object.assign(replacement.receipt.plan.entries[0], { installationId: 'install-a', generation: 2 });
    f.invalidate.get('a')();
    f.rows.set('next', replacement);
    const fresh = f.start('next');
    await fresh.opened;
    old.late();
    fresh.late();
    await Promise.all([old.done, fresh.done]);
    expect(old.published).toHaveLength(1);
    expect(fresh.published).toHaveLength(2);
    expect(JSON.stringify(fresh.published)).not.toContain('session-a');
  });
});
