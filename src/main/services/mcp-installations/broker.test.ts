import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InstallationRef } from '../../../shared/mcp-installation';
import { Admissions, type HostApproval } from './admission';
import { InstallationBroker, type ToolInvocation } from './broker';
import type { Guard, PreparedCall } from './transport';

function latch() {
  let release: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function fixture(hold = '') {
  const held = latch();
  const resume = latch();
  const cleaned = latch();
  const checkpoint = async (stage: string) => {
    if (stage === hold) {
      held.release();
      await resume.wait;
    }
  };
  const entry = {
    installationId: 'install', hostInstance: 'host', projectRegistration: 'project', agentIncarnation: 'owner',
    partId: 'part', partRevision: 1, revision: 1, generation: 1, enabled: true, appliedRevision: 1,
    profileRevision: 1, brokerPolicyVersion: 1,
  };
  const boot = 'boot' as InstallationRef<'boot'>;
  const launch = 'launch' as InstallationRef<'launch'>;
  const epoch = { boot, policy: 1, authorization: 1 };
  const tool = { name: 'lookup', grant: 'allow', schema: 'empty', actor: true, target: true, action: true, serviceScope: true };
  const policy = {
    receipt: { launch, session: 'session', plan: {
      version: 1, epoch, provider: 'claude-code', driver: 'claude_agent_sdk',
      mode: 'chat', adapterBuild: 'build', launchPolicyRevision: 1, entries: [entry],
    } },
    platform: 'darwin', start: 'fresh', routeApproved: true, alias: 'example',
    recipient: 'recipient', registration: 'registration', resource: 'resource', binding: 'binding', tools: [tool],
  };
  let retire: () => void;
  const race = { retireOnRead: false };
  const book = new Admissions({
    read: () => {
      if (race.retireOnRead) retire();
      return policy as unknown as HostApproval;
    },
    watch: (_, close) => { retire = close; return () => {}; },
  }, boot);
  const abort = new AbortController();
  const peer = {};
  const channel = book.reserve(launch, abort.signal);
  channel.bind(peer, 'session');
  const caller = new AbortController();
  const writes: string[] = [];
  const publications: string[] = [];
  const state = { live: true, beforeSend: () => {}, resumed: false, streamResumed: false, connections: 0, chunks: 0,
    handoff: undefined as Guard | undefined };
  const broker = new InstallationBroker(book, {
    authority: {
      active: () => state.live,
      prepare: async pin => {
        state.connections++;
        await checkpoint('prepare');
        const call: PreparedCall = {
          recipient: pin.recipient, registration: pin.registration, resource: pin.resource,
          write(request, _bytes, _signal, guard) {
            state.handoff = guard;
            guard(() => writes.push(request.tool));
            return (async function* () {
              state.chunks++;
              yield { id: request.id, kind: 'progress' };
              await checkpoint('stream');
              state.streamResumed = true;
              yield { id: request.id, kind: 'complete' };
              state.chunks++;
            })();
          },
          async close() {
            await checkpoint('publication');
            cleaned.release();
          },
        };
        return call;
      },
    },
    vault: {
      use(_pin, use) { use(new Uint8Array([7])); },
      async withAccess(_pin, _signal, use) {
        await checkpoint('access');
        state.resumed = true;
        state.beforeSend();
        use(new Uint8Array([7]));
      },
    },
  });
  const call = (changes: Partial<ToolInvocation> = {}) => broker.call(channel, {
    peer, session: 'session', requestId: 1, tool: 'lookup', args: {}, signal: caller.signal, ...changes,
  }, () => { publications.push('delivered'); });
  return { call, abort, caller, held: held.wait, resume: resume.release, cleaned: cleaned.wait, state, writes,
    publications, book, channel, retire: () => retire(), policy, entry, tool, epoch, broker, race, peer };
}

afterEach(() => { vi.useRealTimers(); });

describe('broker effect fences', () => {
  it('keeps transcripts available during identity refresh while enforcing ownership and lease', async () => {
    const f = fixture();
    const publish = vi.fn();
    f.state.live = false;
    const transcript = () => f.broker.deliver(f.channel, f.peer, 'session', null, publish);
    transcript();
    expect(() => f.broker.deliver(f.channel, {}, 'session', null, publish)).toThrow();
    expect(() => f.broker.deliver(f.channel, f.peer, 'session', 'lookup', publish)).toThrow();
    expect(await f.call()).toBe(false);
    expect(f.writes).toEqual([]);
    f.retire();
    expect(transcript).toThrow();
    expect(publish).toHaveBeenCalledOnce();
    f.book.shutdown();
  });

  it.each(['retirement', 'generation', 'identity'])('blocks a delayed handoff after %s', async reason => {
    const f = fixture('stream');
    const result = f.call();
    await f.held;
    const guard = f.state.handoff;
    expect(guard).toBeTypeOf('function');
    if (reason === 'retirement') f.retire();
    else if (reason === 'generation') f.entry.generation++;
    else f.state.live = false;
    expect(() => guard(() => f.writes.push('late'))).toThrow();
    f.resume();
    await result;
    await f.cleaned;
    expect(f.writes).toEqual(['lookup']);
    expect(f.publications).toEqual([]);
    f.book.shutdown();
  });

  it('accepts one authorized request, without reusing a live connection or replaying an ID', async () => {
    const f = fixture('access');
    const first = f.call();
    await f.held;
    expect(await f.call({ requestId: 2 })).toBe(false);
    expect(f.state.connections).toBe(1);
    f.resume();
    expect(await first).toBe(true);
    expect(await f.call()).toBe(false);
    expect(f.writes).toEqual(['lookup']);
    expect(f.publications).toEqual(['delivered']);
    f.book.shutdown();
  });

  it('rejects wrong peers, sessions, unreviewed tools, routing inputs and copied handles before setup', async () => {
    const f = fixture();
    for (const bad of [{ peer: {} }, { session: 'wrong' }, { tool: 'other' }, { args: { recipient: 'other' } },
      { args: [] }, { requestId: null }]) expect(await f.call(bad)).toBe(false);
    expect(await f.broker.call({ ...f.channel }, {
      peer: f.peer, session: 'session', tool: 'lookup', args: {}, signal: f.caller.signal, requestId: 2,
    }, vi.fn())).toBe(false);
    expect(f.state.connections).toBe(0);
    expect(f.writes).toEqual([]);
    f.book.shutdown();
  });

  it.each(['abort', 'retire', 'grant', 'generation', 'revision', 'policy', 'epoch', 'recipient', 'shutdown',
    'identity', 'cancel', 'timeout'])('resumes after %s without handing off a write', async reason => {
    if (reason === 'timeout') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = fixture('access');
    const pending = f.call();
    await f.held;
    switch (reason) {
      case 'abort': f.abort.abort(); break;
      case 'cancel': f.caller.abort(); break;
      case 'retire': f.retire(); break;
      case 'shutdown': f.book.shutdown(); break;
      case 'grant': f.tool.actor = false; break;
      case 'generation': f.entry.generation++; break;
      case 'revision': f.entry.revision++; break;
      case 'policy': f.entry.brokerPolicyVersion++; break;
      case 'epoch': f.epoch.authorization++; break;
      case 'recipient': f.policy.recipient = 'other'; break;
      case 'identity': f.state.live = false; break;
      case 'timeout': vi.advanceTimersByTime(30_000); break;
    }
    if (['shutdown', 'timeout', 'retire', 'abort', 'cancel'].includes(reason)) {
      await f.cleaned;
      expect(await pending).toBe(false);
    }
    f.resume();
    await pending;
    await f.cleaned;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(f.state.resumed).toBe(true);
    expect(f.writes).toEqual([]);
    expect(f.publications).toEqual([]);
    f.book.shutdown();
  });

  it('checks again inside the vault callback before the synchronous handoff', async () => {
    const f = fixture();
    f.state.beforeSend = () => { f.epoch.policy++; };
    await f.call();
    expect(f.writes).toEqual([]);
    expect(f.publications).toEqual([]);
    f.book.shutdown();
  });

  it('keeps a replacement out of the transport until the old call releases it', async () => {
    const f = fixture('publication');
    const old = f.call();
    await f.held;
    f.retire();
    expect(await old).toBe(false);
    f.entry.generation++;
    f.policy.receipt.launch = 'next' as InstallationRef<'launch'>;
    f.policy.receipt.session = 'next-session';
    const signal = new AbortController().signal;
    const next = f.broker.reserve(f.policy.receipt.launch, signal);
    const peer = {};
    next.bind(peer, 'next-session');
    const dispatch = (requestId: number) => f.broker.call(next, {
      peer, session: 'next-session', requestId, tool: 'lookup', args: {}, signal,
    }, () => { f.publications.push('next'); });
    expect(await dispatch(1)).toBe(false);
    expect(f.state.connections).toBe(1);
    f.resume();
    await f.cleaned;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(f.publications).toEqual([]);
    expect(await dispatch(2)).toBe(true);
    expect(f.publications).toEqual(['next']);
    expect(f.writes).toEqual(['lookup', 'lookup']);
    f.book.shutdown();
  });

  it('honors reentrant retirement during the last policy read even if that read returns the old grant', async () => {
    const f = fixture();
    f.state.beforeSend = () => { f.race.retireOnRead = true; };
    await f.call();
    await f.cleaned;
    expect(f.writes).toEqual([]);
    expect(f.publications).toEqual([]);
  });

  it.each(['prepare', 'stream', 'publication'])('retires during %s and suppresses later output', async stage => {
    const f = fixture(stage);
    const pending = f.call();
    await f.held;
    f.retire();
    expect(await pending).toBe(false);
    f.resume();
    await f.cleaned;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(f.writes).toEqual(stage === 'prepare' ? [] : ['lookup']);
    expect(f.publications).toEqual([]);
    if (stage === 'stream') {
      expect(f.state.streamResumed).toBe(true);
      expect(f.state.chunks).toBe(1);
    }
  });

  it('rejects a generation swap after the final frame even without a cancellation event', async () => {
    const f = fixture('publication');
    const pending = f.call();
    await f.held;
    f.entry.generation++;
    f.resume();
    await pending;
    expect(f.writes).toEqual(['lookup']);
    expect(f.publications).toEqual([]);
    f.book.shutdown();
  });
});
