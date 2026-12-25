import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteCreateRequest } from '../../shared/group-project-network';
import { GROUP_CREATE_REQUEST_MISSING_MESSAGE } from '../../shared/group-project-types';
import type { SettingsCommitPrecondition } from './settings-store';
import { groupProjectRemoteCreate as service } from './group-project-remote-create';

const fx = vi.hoisted(() => ({
  files: new Map<string, string>(), replace: vi.fn(),
  host: {
    create: vi.fn(), list: vi.fn(), get: vi.fn(), isReplica: vi.fn(), selfMachine: vi.fn(),
    scopeOptions: vi.fn(), syncFrom: vi.fn(), flushRegistry: vi.fn(),
  },
  authorize: vi.fn(), record: vi.fn(), consume: vi.fn(), listen: vi.fn(), peek: vi.fn(),
  copies: vi.fn(), projects: vi.fn(), afterCreate: vi.fn(),
}));
vi.mock('./group-project-host', () => ({ groupProjectHost: fx.host }));
vi.mock('./group-project-linked-agents', () => ({ linkedProjectCopies: fx.copies }));
vi.mock('./project-store', () => ({ list: fx.projects }));
vi.mock('./remote-grant-approval', () => ({ authorizeRemoteGrant: fx.authorize }));
vi.mock('./grant-requests', () => ({
  callKey: () => 'key', onGrantRequestsChanged: fx.listen, recordGrantRequest: fx.record,
  consumeCallApprovalScope: fx.consume, peekGrantRequest: fx.peek,
}));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./group-project-paths', () => ({ networkCreateAnswersPath: () => 'answers', networkCreateRequestsPath: () => 'requests' }));
// Keep the real in-memory lists and JSON encoding across simulated restarts.
vi.mock('fs/promises', () => ({
  mkdir: vi.fn(),
  readFile: async (path: string) => {
    if (!fx.files.has(path)) throw Object.assign(new Error(), { code: 'ENOENT' });
    return fx.files.get(path);
  },
}));
vi.mock('./settings-store', () => ({ replaceFile: fx.replace }));

const self = Array(16).fill('aa').join(':');
const peer = Array(16).fill('bb').join(':');
const other = Array(16).fill('cc').join(':');
const link = {
  connected: vi.fn(), isMember: vi.fn(), members: vi.fn(), machineName: vi.fn(),
  post: vi.fn(), agreedCreate: vi.fn(),
};
const { host } = fx;
const deps = { approvalPlace: () => null, afterCreate: fx.afterCreate };
const person = { kind: 'person' } as const;
const agent = { kind: 'agent', address: `bot@${peer}` } as const;
const options = { scope: { level: 'app', reach: 'network' } } as const;
const request = (overrides: Partial<RemoteCreateRequest> = {}): RemoteCreateRequest => ({
  v: 1, requestId: 'rc_one', author: person, name: 'Launch', scope: { level: 'app' },
  membership: { autoJoin: true, includeLinkedComputers: true, excluded: ['bot'] }, ...overrides,
});
const now = Date.parse('2026-05-01T00:00:00Z');
const restart = () => {
  service._resetForTesting();
  service.setLink(link);
  service.setHostDeps(deps);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  fx.replace.mockImplementation(async (path: string, body: string, _mode: unknown, guard?: SettingsCommitPrecondition) => {
    await guard?.prepare();
    guard?.check();
    fx.files.set(path, body);
    guard?.atomicCommitted?.(body);
  });
  host.selfMachine.mockReturnValue(self);
  host.scopeOptions.mockReturnValue({ network: { available: true } });
  host.list.mockResolvedValue([]);
  host.create.mockResolvedValue({ id: 'gp_one' });
  host.get.mockResolvedValue({ id: 'gp_one' });
  host.syncFrom.mockResolvedValue(undefined);
  fx.afterCreate.mockResolvedValue(undefined);
  fx.listen.mockReturnValue(vi.fn());
  fx.projects.mockResolvedValue([{ id: 'local' }, { id: 'second' }]);
  fx.copies.mockReturnValue([{ machine: self, projectId: 'local' }]);
  link.connected.mockReturnValue(true);
  link.isMember.mockReturnValue(true);
  link.members.mockReturnValue([self, peer]);
  link.machineName.mockReturnValue('Desk');
  restart();
});
afterEach(() => {
  service._resetForTesting();
  fx.files.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('creating on the host', () => {
  it('serializes duplicate person requests and starts an app group empty just once', async () => {
    const made = { v: 1, requestId: 'rc_one', status: 'created', groupProjectId: 'gp_one' };
    expect(await Promise.all([service.receive(peer.toUpperCase(), request()), service.receive(peer, request())])).toEqual([made, made]);
    expect(host.create).toHaveBeenCalledExactlyOnceWith('Launch', {
      ...options, membership: { autoJoin: false, includeLinkedComputers: false, excluded: [] },
    }, { metadata: { remoteCreate: { machine: peer, requestId: 'rc_one', hash: expect.stringMatching(/^[a-f0-9]{64}$/) } } });
    expect(fx.afterCreate).toHaveBeenCalledExactlyOnceWith({ id: 'gp_one' });
    expect(fx.record).not.toHaveBeenCalled();
    expect(fx.authorize).not.toHaveBeenCalled();
    expect(await service.receive(peer, request({ name: 'Another' }))).toMatchObject({ status: 'refused' });
    restart();
    expect(await service.receive(peer, request())).toEqual(made);
    expect(host.create).toHaveBeenCalledTimes(1);
    expect(fx.afterCreate).toHaveBeenCalledTimes(1);
  });

  it('checks an agent against this host’s app admin grant and preserves the denial', async () => {
    fx.authorize.mockResolvedValue({ status: 'refused', reason: 'no grant' });
    const answer = await service.receive(peer, request({ author: agent }));
    expect(answer).toMatchObject({ status: 'refused', reason: 'no grant' });
    expect(fx.authorize).toHaveBeenCalledWith(expect.objectContaining({
      machine: peer, callerAddress: agent.address, action: 'group_project.admin', target: { kind: 'app' },
    }));
    expect(await service.receive(peer, request({ author: agent }))).toEqual(answer);
    expect(fx.authorize).toHaveBeenCalledTimes(1);
    expect(host.create).not.toHaveBeenCalled();
  });
});

describe('asking another computer', () => {
  it('saves before dispatch and retries the exact original after a lost response', async () => {
    link.post.mockRejectedValueOnce(new Error('lost'));
    const answer = await service.createOn(peer.toUpperCase(), ' Launch ', options, undefined, person);
    expect(answer).toMatchObject({ host: peer, status: 'unreachable', maybeCreated: true });
    expect(fx.replace).toHaveBeenCalledBefore(link.post);
    const body = link.post.mock.calls[0][2];
    expect(body).toMatchObject({ requestId: answer.requestId, name: 'Launch', author: person });
    restart();
    link.post.mockResolvedValue({ status: 200, body: { v: 1, requestId: answer.requestId, status: 'created', groupProjectId: 'gp_one' } });
    expect(await service.createOn(peer, 'Changed', undefined, answer.requestId, person)).toMatchObject({
      status: 'created', project: { id: 'gp_one' },
    });
    expect(link.post.mock.calls[1]).toEqual(link.post.mock.calls[0]);
    expect(host.syncFrom).toHaveBeenCalledExactlyOnceWith(peer);
    expect(JSON.parse(fx.files.get('requests')!).items).toEqual([expect.objectContaining({ request: body, final: 'created' })]);
  });
});

describe('host admission and recovery', () => {
  it.each([
    ['identity', () => host.selfMachine.mockReturnValue(null)],
    ['network', () => host.scopeOptions.mockReturnValue({ network: { available: false } })],
    ['pairing', () => link.isMember.mockReturnValue(false)],
  ] as const)('refuses without %s even for a person', async (_name, revoke) => {
    revoke();
    expect(await service.receive(peer, request())).toMatchObject({ status: 'refused' });
    expect(host.create).not.toHaveBeenCalled();
  });

  it('requires exactly one registered local link and resolves exclusions relative to the sender', async () => {
    const scope = { level: 'project', projectId: 'there' } as const;
    const local = { machine: self, projectId: 'local' };
    const second = { machine: self, projectId: 'second' };
    fx.copies.mockReturnValueOnce([local, second]).mockReturnValueOnce([]).mockReturnValue([
      local, local, { machine: other, projectId: 'second' }, { machine: self, projectId: 'gone' },
    ]);
    for (const requestId of ['ambiguous', 'missing']) {
      expect(await service.receive(peer, request({ scope, requestId }))).toMatchObject({ status: 'refused' });
    }
    const membership = { autoJoin: false, includeLinkedComputers: true, excluded: [' z ', `z@${peer.toUpperCase()}`, `a@${self}`] };
    expect(await service.receive(peer, request({ scope, membership }))).toMatchObject({ status: 'created' });
    expect(fx.copies).toHaveBeenCalledWith(peer, 'there');
    expect(host.create).toHaveBeenCalledExactlyOnceWith('Launch', {
      scope: { level: 'project', projectId: 'local', reach: 'network' },
      membership: { ...membership, excluded: ['a', `z@${peer}`] },
    }, expect.anything());
  });

  it('counts new ids per sender only while ready and admits again exactly ten minutes later', async () => {
    const ask = (n: number, from = peer) => service.receive(from, request({ requestId: `rc_${n}` }));
    service.setHostDeps(null);
    expect(await ask(1)).toMatchObject({ status: 'busy' });
    service.setHostDeps(deps);
    for (const n of [1, 1, 2, 3, 4, 5]) expect(await ask(n)).toMatchObject({ status: 'created' });
    expect(await ask(6, peer.toUpperCase())).toMatchObject({ status: 'busy' });
    expect(await ask(1, other)).toMatchObject({ status: 'created' });
    vi.setSystemTime(now + 600_000);
    expect(await ask(6)).toMatchObject({ status: 'created' });
    expect(host.create).toHaveBeenCalledTimes(7);
  });

  it('rejects a malformed author, scope, name or oversized exclusion list before any host work', () => {
    for (const input of [
      { author: { kind: 'person', address: agent.address } }, { scope: { level: 'project', projectId: '../bad' } },
      { name: '   ' }, { name: 'x'.repeat(101) }, { membership: { ...request().membership, excluded: Array(501).fill('a') } },
    ]) expect(() => service.receive(peer, { ...request(), ...input })).toThrow(/create request/);
    expect(host.list).not.toHaveBeenCalled();
  });

  it('persists an actual create failure so the same request never runs again', async () => {
    host.create.mockRejectedValueOnce(new Error('invalid name'));
    const failed = await service.receive(peer, request());
    expect(failed).toMatchObject({ status: 'refused', reason: expect.stringContaining('invalid name') });
    restart();
    expect(await service.receive(peer, request())).toEqual(failed);
    expect(host.create).toHaveBeenCalledTimes(1);
    expect(fx.afterCreate).not.toHaveBeenCalled();
  });

  it('keeps pending reviews while pruning expired and excess final answers', async () => {
    const at = new Date(now).toISOString();
    const final = (requestId: string) => ({
      requestId, machine: peer, hash: 'old', at, answer: { v: 1, requestId, status: 'declined', reason: 'no' },
    });
    const pending = {
      ...final('pending'), at: new Date(now - 8 * 86_400_000).toISOString(), grantRequestId: 'review',
      answer: { v: 1, requestId: 'pending', status: 'waiting', expiresAt: new Date(now + 60_000).toISOString() },
    };
    fx.peek.mockReturnValue({ requestId: 'review' });
    fx.files.set('answers', JSON.stringify({ version: 1, items: [
      pending, ...Array.from({ length: 499 }, (_, i) => final(String(i))),
      { ...final('expired'), at: new Date(now - 7 * 86_400_000).toISOString() },
    ] }));
    await service.receive(peer, request());
    const { items } = JSON.parse(fx.files.get('answers')!);
    expect(items).toHaveLength(500);
    expect(items[0]).toEqual(pending);
    expect(items[1]).toEqual(final('1'));
    expect(items.at(-2)).toEqual(final('498'));
    expect(items.at(-1).answer.status).toBe('created');
  });

  it.each(['setup', 'registry', 'answer'])('recovers only the exact non-replica mark after losing %s', async failure => {
    host.create.mockImplementation(async (_name, _options, { metadata: { remoteCreate } }) => {
      const marked = (id: string, changes = {}) => ({ id, metadata: { remoteCreate: { ...remoteCreate, ...changes } } });
      host.list.mockResolvedValue([
        marked('sender', { machine: other }), marked('id', { requestId: 'different' }), marked('payload', { hash: 'other' }),
        marked('replica'), marked('gp_one'),
      ]);
      if (failure === 'setup') throw new Error('setup failed after registration');
      return marked('gp_one');
    });
    host.isReplica.mockImplementation(project => project.id === 'replica');
    if (failure === 'registry') host.flushRegistry.mockRejectedValueOnce(new Error('sync failed'));
    if (failure === 'answer') fx.replace.mockRejectedValueOnce(new Error('disk full'));
    const first = service.receive(peer, request());
    if (failure === 'answer') await expect(first).rejects.toThrow('disk full');
    else expect(await first).toMatchObject({ status: 'busy', maybeCreated: true });
    expect(fx.afterCreate).not.toHaveBeenCalled();
    expect(fx.files.has('answers')).toBe(false);
    restart();
    expect(await service.receive(peer, request())).toMatchObject({ status: 'created', groupProjectId: 'gp_one' });
    expect(host.create).toHaveBeenCalledTimes(1);
    expect(fx.afterCreate).toHaveBeenCalledTimes(1);
  });

  it('retries a failed lookup across restart but settles a failed membership hook just once', async () => {
    host.get.mockRejectedValueOnce(new Error('unreadable'));
    const answer = await service.receive(peer, request());
    expect(answer.status).toBe('created');
    expect(host.get).toHaveBeenCalledExactlyOnceWith('gp_one');
    expect(fx.afterCreate).not.toHaveBeenCalled();
    restart();
    fx.afterCreate.mockRejectedValueOnce(new Error('membership offline'));
    // The pending-start scan shares the sender queue with the retry that loaded the file.
    expect(await service.receive(peer, request())).toEqual(answer);
    expect(await service.receive(peer, request())).toEqual(answer);
    expect(fx.afterCreate).toHaveBeenCalledTimes(1);
    expect(host.create).toHaveBeenCalledTimes(1);
  });
});

describe('one-use host approvals', () => {
  const expiresAt = new Date(now + 60_000).toISOString();
  const legacy = request({ author: undefined, scope: { level: 'project', projectId: 'there' } });
  const pending = { status: 'needs_approval', requestId: 'review', expiresAt };
  beforeEach(() => {
    fx.record.mockReturnValue({ ok: true, request: pending });
    fx.authorize.mockResolvedValueOnce(pending);
  });

  async function close(input: RemoteCreateRequest, reason = 'answered', allowed = true) {
    const listener = fx.listen.mock.calls.at(-1)[0];
    listener({ kind: 'closed', requestIds: ['review'], reason, allowed });
    // Let closed() enqueue its work before reading the answer through the same sender queue.
    await Promise.resolve();
    return service.receive(peer, input);
  }

  it.each([
    ['answered', false, 'declined'], ['expired', false, 'expired'], ['withdrawn', false, 'expired'],
  ] as const)('settles a legacy %s without creating', async (reason, allowed, status) => {
    expect(await service.receive(peer, legacy)).toMatchObject({ status: 'waiting', expiresAt });
    expect(await close(legacy, reason, allowed)).toMatchObject({ status });
    expect(fx.consume).not.toHaveBeenCalled();
    expect(host.create).not.toHaveBeenCalled();
  });

  it.each(['wrong context', 'relinked', 'unpaired', 'current'])('rechecks legacy consent and host scope when %s', async state => {
    expect(await service.receive(peer, legacy)).toMatchObject({ status: 'waiting' });
    const [key, details, , scope] = fx.record.mock.calls[0];
    expect(details.remoteCreateReview).toMatchObject({ machine: peer, name: 'Launch', excluded: [`bot@${peer}`] });
    fx.consume.mockReturnValue({ scope: { context: state === 'wrong context' ? 'different' : scope.context } });
    if (state === 'relinked') fx.copies.mockReturnValue([{ machine: self, projectId: 'second' }]);
    if (state === 'unpaired') link.isMember.mockReturnValue(false);
    const answer = await close(legacy);
    expect(fx.consume).toHaveBeenCalledExactlyOnceWith(key);
    expect(answer.status).toBe(state === 'current' ? 'created' : 'refused');
    expect(host.create).toHaveBeenCalledTimes(state === 'current' ? 1 : 0);
    expect(await close(legacy)).toEqual(answer);
    expect(fx.consume).toHaveBeenCalledTimes(1);
  });

  it('leaves a full review queue retryable and expires a lost review after restart', async () => {
    fx.record.mockReturnValueOnce({ ok: false });
    expect(await service.receive(peer, legacy)).toMatchObject({ status: 'busy' });
    expect(await service.receive(peer, legacy)).toMatchObject({ status: 'waiting' });
    restart();
    expect(await service.receive(peer, legacy)).toMatchObject({ status: 'expired' });
    expect(host.create).not.toHaveBeenCalled();
  });

  it('ignores unrelated answers and refuses a legacy Allow with no remaining approval', async () => {
    const waiting = await service.receive(peer, legacy);
    fx.listen.mock.calls.at(-1)[0]({ kind: 'closed', requestIds: ['other'], reason: 'answered', allowed: true });
    expect(await service.receive(peer, legacy)).toEqual(waiting);
    expect(fx.consume).not.toHaveBeenCalled();
    fx.consume.mockReturnValue(null);
    expect(await close(legacy)).toMatchObject({ status: 'refused', reason: expect.stringContaining('approval') });
    expect(host.create).not.toHaveBeenCalled();
  });

  it.each(['allow', 'refused', 'needs_approval'])('requires a current grant after agent review (%s)', async status => {
    const input = request({ author: agent });
    expect(await service.receive(peer, input)).toMatchObject({ status: 'waiting', expiresAt });
    expect(host.create).not.toHaveBeenCalled();
    fx.authorize.mockResolvedValue({ status, reason: 'denied' });
    expect((await close(input)).status).toBe(status === 'allow' ? 'created' : 'refused');
    expect(fx.authorize).toHaveBeenLastCalledWith(expect.objectContaining({ requestId: 'review', callerAddress: agent.address }));
    expect(fx.consume).not.toHaveBeenCalled();
    expect(host.create).toHaveBeenCalledTimes(status === 'allow' ? 1 : 0);
    link.isMember.mockReturnValue(false);
    expect(() => fx.authorize.mock.calls[1][0].assertAuthorized()).toThrow(/network member/);
  });
});

describe('capabilities and dispatch', () => {
  const remoteState = async () => (await service.listHosts())[1].state;
  const supported = { status: 200, body: { v: 1, remoteCreate: 1 } };

  it('uses negotiated support only for the live connection and invalidates cached HTTP answers', async () => {
    expect(service.capabilities()).toEqual({ v: 1, remoteCreate: 1, memberTools: 2, defaultTools: 1 });
    link.members.mockReturnValue([self.toUpperCase(), peer.toUpperCase()]);
    link.agreedCreate.mockReturnValueOnce(true);
    expect(await remoteState()).toBe('online');
    expect(link.post).not.toHaveBeenCalled();
    link.post.mockResolvedValueOnce({ status: 404 }).mockResolvedValueOnce(supported)
      .mockResolvedValueOnce({ status: 200, body: { v: 1, remoteCreate: 0 } }).mockResolvedValue(supported);
    expect(await remoteState()).toBe('needs_update');
    vi.setSystemTime(now + 59_999);
    expect(await remoteState()).toBe('needs_update');
    vi.setSystemTime(now + 60_000);
    expect(await remoteState()).toBe('online');
    service.forgetHostSupport(peer.toUpperCase());
    expect(await remoteState()).toBe('needs_update');
    service.setLink({ ...link });
    expect(await remoteState()).toBe('online');
    expect(link.post).toHaveBeenCalledTimes(4);
  });

  it('does not probe offline hosts or cache transient failures', async () => {
    link.connected.mockReturnValueOnce(false);
    link.post.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ status: 503 }).mockResolvedValue(supported);
    expect(await remoteState()).toBe('offline');
    expect(await remoteState()).toBe('unavailable');
    expect(await remoteState()).toBe('unavailable');
    expect(await remoteState()).toBe('online');
    host.scopeOptions.mockReturnValue({ network: { available: false } });
    expect(await service.listHosts()).toEqual([{ machine: null, name: 'This computer', state: 'online' }]);
  });

  it('requires network scope, identity and a durable request before dispatch', async () => {
    await expect(service.createOn(peer, 'X', { scope: { level: 'app', reach: 'local' } })).rejects.toMatchObject({ code: 'invalid_scope' });
    host.selfMachine.mockReturnValueOnce(null);
    await expect(service.createOn(peer, 'X', options)).rejects.toMatchObject({ code: 'network_unavailable' });
    await expect(service.createOn(peer, ' ', options)).rejects.toThrow(/name/);
    expect(fx.replace).not.toHaveBeenCalled();
    fx.replace.mockRejectedValueOnce(new Error('disk full'));
    await expect(service.createOn(peer, 'X', options)).rejects.toThrow('disk full');
    expect(link.post).not.toHaveBeenCalled();
  });

  it('qualifies bare exclusions on the asking computer and accepts the exact wire limits', async () => {
    const excluded = [`guest@${peer.toUpperCase()}`, ...Array.from({ length: 499 }, (_, i) => `a${i}`)];
    link.post.mockResolvedValue({ status: 404 });
    await service.createOn(peer, 'x'.repeat(100), {
      scope: { level: 'project', projectId: 'local', reach: 'network' },
      membership: { autoJoin: false, includeLinkedComputers: true, excluded },
    });
    expect(link.post.mock.calls[0][2]).toMatchObject({
      scope: { level: 'project', projectId: 'local' },
      membership: { autoJoin: false, includeLinkedComputers: true, excluded: [`guest@${peer}`, ...excluded.slice(1).map(a => `${a}@${self}`)] },
    });
  });

  it.each(['atomic check', 'dispatch'])('honors revocation at the %s boundary', async stage => {
    let retired = false;
    const guard = {
      assertAuthorized: () => { if (retired) throw new Error('retired'); },
      onCommitted: vi.fn(() => { retired = true; }),
    };
    if (stage === 'atomic check') {
      fx.replace.mockImplementationOnce(async (_file, _body, _mode, precondition: SettingsCommitPrecondition) => {
        await precondition.prepare();
        retired = true;
        precondition.check();
        precondition.atomicCommitted?.(_body);
      });
    }
    await expect(service.createOn(peer, 'X', options, undefined, person, guard)).rejects.toThrow('retired');
    expect(guard.onCommitted).toHaveBeenCalledTimes(stage === 'dispatch' ? 1 : 0);
    expect(link.post).not.toHaveBeenCalled();
  });

  it('binds retries to the original host and author and prunes at seven days on save', async () => {
    link.connected.mockReturnValue(false);
    const first = await service.createOn(peer, 'X', options, undefined, agent);
    expect(first.status).toBe('unreachable');
    const retry = (machine = peer, author: RemoteCreateRequest['author'] = agent) =>
      service.createOn(machine, '', undefined, first.requestId, author);
    await expect(retry(other)).rejects.toThrow(GROUP_CREATE_REQUEST_MISSING_MESSAGE);
    await expect(retry(peer, person)).rejects.toThrow(GROUP_CREATE_REQUEST_MISSING_MESSAGE);
    vi.setSystemTime(now + 7 * 86_400_000);
    await service.createOn(peer, 'Next', options);
    await expect(retry()).rejects.toThrow(GROUP_CREATE_REQUEST_MISSING_MESSAGE);
    expect(link.post).not.toHaveBeenCalled();
  });

  it('distinguishes an unsent request from a retry that cannot be checked after unpairing', async () => {
    link.isMember.mockReturnValue(false);
    const first = await service.createOn(peer, 'X', options);
    expect(first.status).toBe('refused');
    expect(first).not.toHaveProperty('maybeCreated');
    expect(await service.createOn(peer, '', undefined, first.requestId)).toMatchObject({ status: 'refused', maybeCreated: true });
    expect(link.post).not.toHaveBeenCalled();
  });

  it.each([
    [404, 'unsupported', false], [500, 'unreachable', true], [200, 'unreachable', true],
  ] as const)('handles HTTP %i without accepting a different request’s answer', async (status, expected, uncertain) => {
    link.post.mockResolvedValue({ status, body: { v: 1, requestId: 'other', status: 'created', groupProjectId: 'gp_other' } });
    const outcome = await service.createOn(peer, 'X', options);
    expect(outcome.status).toBe(expected);
    expect('maybeCreated' in outcome).toBe(uncertain);
    expect(host.syncFrom).not.toHaveBeenCalled();
  });

  it.each(['waiting', 'busy', 'possibly created', 'declined', 'refused', 'expired'])('preserves %s and records only final replies', async scenario => {
    const status = scenario === 'possibly created' ? 'busy' : scenario;
    link.post.mockImplementation(async (_machine, _path, { requestId }) => ({
      status: 200, body: { v: 1, requestId, status, expiresAt: new Date(now).toISOString(), reason: 'host reason', maybeCreated: scenario !== 'busy' },
    }));
    const outcome = await service.createOn(peer, 'X', options);
    expect(outcome.status).toBe(status);
    if (status === 'waiting') expect(outcome).toHaveProperty('expiresAt', new Date(now).toISOString());
    else expect(outcome).toHaveProperty('reason', 'host reason');
    expect('maybeCreated' in outcome).toBe(scenario === 'possibly created');
    expect(JSON.parse(fx.files.get('requests')!).items[0].final).toBe(['busy', 'waiting'].includes(status) ? undefined : status);
    expect(host.syncFrom).not.toHaveBeenCalled();
  });

  it('returns the host’s success even if final bookkeeping, sync and local lookup fail', async () => {
    link.post.mockImplementation(async (_machine, _path, { requestId }) => {
      fx.replace.mockRejectedValueOnce(new Error('disk full'));
      return { status: 200, body: { v: 1, requestId, status: 'created', groupProjectId: 'gp_one' } };
    });
    host.syncFrom.mockRejectedValueOnce(new Error('offline'));
    host.get.mockRejectedValueOnce(new Error('missing'));
    expect(await service.createOn(peer, 'X', options)).toMatchObject({ status: 'created', groupProjectId: 'gp_one', project: null });
  });
});
