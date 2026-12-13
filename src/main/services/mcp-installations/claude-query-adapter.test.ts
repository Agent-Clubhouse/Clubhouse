// SIMULATED SDK. Real query routing and the integrated broker need separate proof.
import { describe, expect, it, vi } from 'vitest';
import type { InstallationRef } from '../../../shared/mcp-installation';
import { Admissions, type HostApproval } from './admission';
import { InstallationBroker } from './broker';
import { startInstallationQuery } from './claude-query-adapter';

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
    recipient: 'recipient-' + h, registration: 'registration-' + h, resource: 'resource-' + h, binding: 'binding-' + h,
    tools: [{ name: 'lookup', grant: 'allow', schema: 'empty', actor: true, target: true, action: true, serviceScope: true }],
  };
}

type SimulatedTool = {
  name: string;
  description: string;
  handler: (args: unknown, extra: unknown) => Promise<{ isError: boolean }>;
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
  const state = { fail: false };
  const broker = new InstallationBroker(book, {
    authority: {
      active: () => true,
      prepare: async pin => ({
        recipient: pin.recipient, registration: pin.registration, resource: pin.resource,
        write(request, _access, _signal, guard) {
          guard(access => {
            if (new TextDecoder().decode(access) !== marker + pin.launch) throw new Error('Wrong binding');
            writes.push(pin.launch + '/' + request.tool);
            if (state.fail) throw new Error(marker);
          });
          return (async function* () { yield { id: request.id, kind: 'complete' }; })();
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
  function start(h: string, mismatch = false) {
    const opened = latch();
    const late = latch();
    const published: unknown[] = [];
    let tool: SimulatedTool;
    let hook: (input: unknown) => Promise<{ decision?: string }>;
    const session = 'session-' + h;
    const controller = new AbortController();
    const sdk = {
      tool: (name: string, description: string, schema: object, handler: SimulatedTool['handler']) => {
        constructed.push({ name, description, schema });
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
            await late.wait;
            yield { type: 'user', session_id: session, message: 'delayed' };
          },
        };
      },
    };
    const run = startInstallationQuery(sdk as unknown as Parameters<typeof startInstallationQuery>[0], broker, {
      launch: h as InstallationRef<'launch'>, signal: controller.signal, binary: 'fixture', cwd: '.', prompt: 'run',
      model: 'fixture', env: { MODE: 'fixture' }, bridge: { command: 'fixture', args: ['bridge'] },
      publish(message) { published.push(message); opened.release(); },
    });
    function approve(id: string, override = {}) {
      return hook({ hook_event_name: 'PreToolUse', tool_name: 'mcp__example__lookup', tool_use_id: id,
        session_id: session, tool_input: {}, mcp_server: { name: 'example', source: 'sdk' }, ...override });
    }
    const invoke = (requestId: number) => tool.handler({}, { requestId, signal: controller.signal });
    return { ...run, opened: opened.wait, late: late.release, published, approve, invoke, controller };
  }
  return { start, rows, invalidate, constructed, reads, writes, state };
}

describe('SIMULATED query adapter', () => {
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
