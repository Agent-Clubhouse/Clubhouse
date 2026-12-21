/**
 * The periodic pass of network group projects (#4435): the backstop for a
 * waiting write or a change that no connect or notice would bring, over the
 * shared two-desktop fixture. B holds the copy and runs the network service.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import { A, B, as, registerNetworkSimHooks, sharedProject, wire } from './__tests__/group-project-network-sim';
import {
  GROUP_PROJECT_CHANGED_PATH, GROUP_PROJECT_SYNC_PATH, GROUP_PROJECT_WRITE_PATH, readSyncRequest, readWriteRequest,
} from '../../shared/group-project-network';

registerNetworkSimHooks();

const MINUTE = 60_000;
let stop: (() => void) | null = null;

afterEach(() => {
  stop?.(); stop = null;
  vi.useRealTimers();
});

type Answer = { status: number; body: unknown };

/** B's network service, its requests answered by A. `link.connected` starts false, so startup does nothing. */
async function startOnB(members: string[] = [A.fp]) {
  const link = { connected: false };
  let onReachable: ((machine: string) => void) | undefined;
  const post = vi.fn(async (_machine: string, path: string, body: Record<string, unknown>): Promise<Answer> => {
    if (path === GROUP_PROJECT_SYNC_PATH) {
      return { status: 200, body: wire(await as(A, (h) => h.groupProjectHost.networkSnapshot(readSyncRequest(wire(body))))) };
    }
    if (path === GROUP_PROJECT_WRITE_PATH) {
      return { status: 200, body: wire(await as(A, (h) => h.groupProjectHost.applyRemoteWrites(B.fp, readWriteRequest(wire(body))))) };
    }
    return { status: 200, body: {} };
  });
  const answer = post.getMockImplementation()!;
  const { startGroupProjectNetwork } = await import('./group-project-network');
  await as(B, async () => {
    stop = startGroupProjectNetwork({
      transport: {
        connected: () => link.connected, machineName: () => 'Desk', post,
        onConnected: (listener) => {
          onReachable = listener;
          return () => { onReachable = undefined; };
        },
      },
      isMember: () => true,
      members: () => members,
      onMembershipChanged: () => () => {},
    });
  });
  const sent = (path: string) => post.mock.calls.filter((call) => call[1] === path);
  const catchUps = vi.spyOn(B.host!.groupProjectHost, 'flushOutbox');
  const expiries = vi.spyOn(B.host!.groupProjectHost, 'expireOutbox');
  /** Everything the passes so far started has finished, and the service has noted it. */
  const settled = async () => {
    await Promise.allSettled([...catchUps.mock.results, ...expiries.mock.results].map((result) => result.value));
    await new Promise((resolve) => setImmediate(resolve));
  };
  /** A pass skips a computer still being caught up, so the next one must not be run before this one has finished. */
  const finishedPass = async () => { await pass(); await settled(); };
  return { link, post, answer, sent, settled, finishedPass, reconnect: () => onReachable?.(A.fp) };
}

/** One periodic pass, run as B. */
const pass = () => as(B, async () => { await vi.advanceTimersByTimeAsync(MINUTE); });
const hostBodies = async (id: string) => (await as(A, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body);
const copy = async (id: string) => (await as(B, (h) => h.groupProjectHost.get(id)))!;
const post = (id: string, body: string) => as(B, (h) => h.groupProjectHost.post(id, 'user', 'work', body));

describe('network group projects: the periodic pass (#4435)', () => {
  it('delivers a queued write on reconnect before the periodic pass runs', async () => {
    const id = await sharedProject();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const b = await startOnB();
    expect((await post(id, 'queued offline')).pending).toBeDefined();
    expect(b.post).not.toHaveBeenCalled();

    b.link.connected = true;
    await as(B, async () => {
      b.reconnect();
      // Start the chained catch-up before collecting its outbox promise.
      await Promise.resolve();
      await b.settled();
    });

    expect(b.sent(GROUP_PROJECT_WRITE_PATH)).toHaveLength(1);
    expect(await hostBodies(id)).toEqual(['queued offline']);
    expect((await copy(id)).network).toMatchObject({ waitingWrites: 0 });
  });

  it('delivers a write that was never dispatched, with the link still up and no notice', async () => {
    const id = await sharedProject();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const b = await startOnB();
    b.link.connected = true;
    const { ControlRequestError } = await import('./annex-control');
    b.post.mockImplementationOnce(async () => { throw new ControlRequestError('timeout' as never, false, 'req'); });
    expect((await post(id, 'queued')).pending).toBeDefined();
    expect(await hostBodies(id)).toEqual([]);

    await b.finishedPass();

    expect(await hostBodies(id)).toEqual(['queued']);
    expect((await copy(id)).network).toMatchObject({ waitingWrites: 0 });
  });

  it('catches up on a change whose notice never arrived, announcing nothing when there is none', async () => {
    const id = await sharedProject();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const b = await startOnB();
    b.link.connected = true;
    const changed = vi.fn();
    B.registry!.groupProjectRegistry.onChange(changed);

    await b.finishedPass();
    expect(b.sent(GROUP_PROJECT_SYNC_PATH)).toHaveLength(1);
    expect(changed).not.toHaveBeenCalled();

    await as(A, (h) => h.groupProjectHost.post(id, 'lead', 'work', 'done, over to you'));
    await b.finishedPass();
    expect((await as(B, (h) => h.groupProjectHost.readTopic(id, 'work'))).map((m) => m.body)).toEqual(['done, over to you']);
  });

  it('refuses a write that has waited more than a day while its host is still away', async () => {
    const id = await sharedProject();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const b = await startOnB();
    expect((await post(id, 'old')).pending).toBeDefined();
    await b.finishedPass();
    expect((await copy(id)).network).toMatchObject({ waitingWrites: 1, refusals: [] });

    vi.setSystemTime(Date.now() + 25 * 60 * MINUTE);
    await b.finishedPass();

    expect((await copy(id)).network).toMatchObject({
      waitingWrites: 0, refusals: [{ op: 'post', reason: 'It waited more than a day for Desk.' }],
    });
    expect(b.post).not.toHaveBeenCalled();
  });

  it('never sends again a write whose outcome is unknown', async () => {
    const id = await sharedProject();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const b = await startOnB();
    b.link.connected = true;
    b.post.mockImplementationOnce(async () => { throw new Error('reply lost'); });
    await expect(post(id, 'unknown')).rejects.toMatchObject({ code: 'outcome_unknown' });

    await b.finishedPass();
    await b.finishedPass();

    expect(b.sent(GROUP_PROJECT_SYNC_PATH)).toHaveLength(2);
    expect(b.sent(GROUP_PROJECT_WRITE_PATH)).toHaveLength(1);
  });

  it('does not stack passes behind a slow one, logs a lasting failure once, and stops its timer', async () => {
    await sharedProject();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const b = await startOnB();
    b.link.connected = true;
    const { appLog } = await import('./log-service');
    vi.mocked(appLog).mockClear();
    const failures = () => vi.mocked(appLog).mock.calls.filter((call) => call[2] === 'Network group projects: catching up failed');
    let fail!: () => void;
    const asked = new Promise<void>((asking) => {
      b.post.mockImplementationOnce(() => new Promise<Answer>((_resolve, reject) => { fail = () => reject(new Error('timed out')); asking(); }));
    });

    await pass();
    await asked;
    await pass();
    await pass();
    expect(b.post).toHaveBeenCalledTimes(1);

    b.post.mockImplementation(async () => ({ status: 404, body: {} }));
    fail();
    await b.settled();
    expect(failures()).toHaveLength(1);
    await b.finishedPass();
    expect(b.post).toHaveBeenCalledTimes(2);
    expect(failures()).toHaveLength(1);

    expect(vi.getTimerCount()).toBe(1);
    stop?.(); stop = null;
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('network group projects: change notices (#4435)', () => {
  const MEMBERS = ['slow', 'flaky', 'fine'];

  /** Something a notice goes out for: a group project approval closing. */
  async function change() {
    await as(B, async () => {
      const { recordGrantRequest, takeGrantRequest } = await import('./grant-requests');
      const result = recordGrantRequest('group_project.update', { kind: 'call', agentId: 'caller', agentName: 'Caller', projectPath: '__app__', actions: ['group_project.admin'], where: 'app', toolName: 'group_project.update' });
      if (!result.ok) throw new Error('not recorded');
      takeGrantRequest(result.request.requestId, false);
    });
  }

  async function start() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const b = await startOnB(MEMBERS);
    b.link.connected = true;
    let failed = false;
    b.post.mockImplementation(async (machine, path, body) => {
      if (path !== GROUP_PROJECT_CHANGED_PATH) return b.answer(machine, path, body);
      if (machine === 'slow') return new Promise<Answer>(() => {});
      if (machine === 'flaky' && !failed) { failed = true; throw new Error('link between states'); }
      return { status: 200, body: {} };
    });
    const told = () => b.sent(GROUP_PROJECT_CHANGED_PATH).map((call) => call[0]);
    const advance = (ms: number) => as(B, async () => { await vi.advanceTimersByTimeAsync(ms); });
    return { told, advance };
  }

  it('tells every computer at once and tries a failed one again', async () => {
    const { told, advance } = await start();
    await change();
    await advance(300);
    expect(told()).toEqual(MEMBERS);

    await advance(2_000);
    expect(told()).toEqual([...MEMBERS, 'flaky']);
    await advance(10_000);
    expect(told()).toEqual([...MEMBERS, 'flaky']);
  });

  it('drops a waiting retry when the service stops', async () => {
    const { told, advance } = await start();
    await change();
    await advance(300);
    stop?.(); stop = null;
    await advance(10_000);
    expect(told()).toEqual(MEMBERS);
  });
});
