import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MembershipPatch, QueuedWrite, WriteAuthor, WriteOp } from '../../shared/group-project-network';
import type { GroupProject, GroupProjectMembership } from '../../shared/group-project-types';
import { memberAddress } from '../../shared/group-project-members';
import { beforeGroupWriteEffect, currentGroupWriteScope, type GroupWriteScope } from './group-project-write-authority';
import type { WriteReceipt } from './group-project-write-receipts';
import { GroupProjectHostError } from './group-project-host-error';
import { RemoteGroupWrites, type RemoteWriteCheck } from './group-project-remote-writes';
import { mergedDefaults } from './group-project-write-rules';

const fx = vi.hoisted(() => ({
  registry: { get: vi.fn(), getSync: vi.fn(), flush: vi.fn() }, boardFlush: vi.fn(),
  bindings: { getAllBindings: vi.fn(), setDisabledTools: vi.fn() },
  grants: vi.fn(), revision: vi.fn(), pairingCurrent: vi.fn(), active: vi.fn(), linked: vi.fn(),
  read: vi.fn(), save: vi.fn(),
}));
vi.mock('./group-project-registry', () => ({ groupProjectRegistry: fx.registry }));
vi.mock('./group-project-bulletin', () => ({
  getBulletinBoard: () => ({ flush: fx.boardFlush }), normalizeChannelName: (s: string) => s.trim().toLowerCase(),
}));
vi.mock('./group-project-linked-agents', () => ({ linkedAgents: fx.linked }));
vi.mock('./group-project-bindings', () => ({ groupMemberActive: fx.active }));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: fx.bindings }));
vi.mock('./clubhouse-mcp/grant-check', () => ({ callerGrants: fx.grants }));
vi.mock('./agent-grants-store', () => ({ getAgentGrantRevision: fx.revision }));
vi.mock('./pairing-bindings', () => ({ capturePairing: () => fx.pairingCurrent }));
vi.mock('./group-project-paths', () => ({ networkAppliedPath: () => 'receipts' }));
vi.mock('./group-project-json-file', async original => ({
  ...await original<typeof import('./group-project-json-file')>(), readJsonFile: fx.read, writeJsonFile: fx.save,
}));
vi.mock('./settings-store', () => ({ replaceFile: vi.fn() }));

const self = Array(16).fill('aa').join(':');
const peer = Array(16).fill('bb').join(':');
const address = `bot@${peer}`;
const id = 'gp_work';
const now = Date.parse('2026-05-01T00:00:00Z');
const at = (delta = 0) => new Date(now + delta).toISOString();
const agent = { label: 'Bot', agentId: 'bot' };
const person = { label: 'user' };
const system = { label: 'system' };
const post = { op: 'post', sender: 'Bot', topic: 'work', body: 'hello', urgent: true } as const;
const write = (key = 'w1', op: WriteOp = post, author: WriteAuthor = agent): QueuedWrite =>
  ({ id: key, groupProjectId: id, queuedAt: at(), author, write: op });
const member = { address, kind: 'durable', addedAt: at() } as const;
const patch = (changes: Partial<MembershipPatch>): WriteOp => ({
  op: 'membership', patch: { addExplicit: [], removeExplicit: [], addExcluded: [], removeExcluded: [], set: {}, ...changes },
});
const authority = { key: 'pair', assertRequest: vi.fn(), assertOperation: vi.fn() };
const link = { isMember: vi.fn(), machineName: () => 'Desk' };
const host = {
  selfMachine: () => self, isReplica: vi.fn(), resolveMembers: vi.fn(), getMembership: vi.fn(),
  memberAddress: (_gp: GroupProject, bot: string, machine: string) => memberAddress(bot, machine, self),
  addressOf: (_gp: GroupProject, bot: string) => bot, isNetworkMember: link.isMember,
  post: vi.fn(), update: vi.fn(), updateMembership: vi.fn(), ensureInbox: vi.fn(), ensureChannels: vi.fn(),
  deleteTopic: vi.fn(), deleteMessage: vi.fn(), setTopicProtected: vi.fn(),
};
const inner = {
  run: <T>(_id: string, work: () => Promise<T>) => work(), requireProject: vi.fn(),
  seqOf: vi.fn(), loadTombstones: vi.fn(), hostMachineOf: () => self, link: vi.fn(), gate: vi.fn(), writeGeneration: vi.fn(),
};
let gp: GroupProject;
let membership: GroupProjectMembership;
let service: RemoteGroupWrites;
const send = (item = write(), auth = authority) => service.apply(peer, { v: 1, writes: [item] }, auth);
const legacy = (...writes: QueuedWrite[]) => service.apply(peer, { v: 1, writes });
const receipts = (): WriteReceipt[] => fx.save.mock.calls.map(([, file]) => file.items.at(-1));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  gp = { id, name: 'Work', instructions: '', description: '', metadata: {}, createdAt: at(), scope: { level: 'app', reach: 'network' } };
  membership = { version: 1, autoJoin: false, explicit: [member], excluded: [] };
  fx.registry.get.mockResolvedValue(gp);
  fx.registry.getSync.mockReturnValue(gp);
  fx.bindings.getAllBindings.mockReturnValue([]);
  fx.active.mockReturnValue(true);
  fx.grants.mockReturnValue({ post: 'allow' });
  fx.revision.mockReturnValue('r1');
  fx.pairingCurrent.mockReturnValue(true);
  fx.read.mockResolvedValue({ items: [], watermarks: {} });
  fx.save.mockImplementation(async (_path, _file, { precondition }) => {
    await precondition?.prepare();
    precondition?.check();
  });
  link.isMember.mockReturnValue(true);
  inner.link.mockReturnValue(link);
  inner.writeGeneration.mockReturnValue(1);
  inner.loadTombstones.mockResolvedValue([]);
  inner.requireProject.mockResolvedValue(gp);
  inner.seqOf.mockResolvedValue(8);
  host.resolveMembers.mockResolvedValue([]);
  host.getMembership.mockImplementation(async () => membership);
  host.updateMembership.mockImplementation(async (_id, edit) => {
    membership = await edit(structuredClone(membership));
    return { membership };
  });
  host.post.mockResolvedValue('message');
  service = new RemoteGroupWrites(host as unknown as ConstructorParameters<typeof RemoteGroupWrites>[0], inner);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('remote writes', () => {
  it('serializes concurrent duplicates, claiming before a post and settling after both flushes', async () => {
    const [a, b] = await Promise.all([send(), send()]);
    expect(a).toEqual({ v: 1, results: [{ id: 'w1', status: 'applied', seq: 8, result: 'message' }] });
    expect(b).toEqual(a);
    expect(host.post).toHaveBeenCalledExactlyOnceWith(id, 'Bot', 'work', 'hello', {
      messageId: expect.stringMatching(/^msg_/), remoteOrigin: true, urgent: true, author: { ...agent, agentId: address },
    });
    expect(receipts().map(r => r.provenance?.phase)).toEqual(['claimed', 'settled']);
    expect(fx.save).toHaveBeenCalledBefore(host.post);
    expect(host.post).toHaveBeenCalledBefore(fx.registry.flush);
    expect(fx.boardFlush.mock.invocationCallOrder[0]).toBeLessThan(fx.save.mock.invocationCallOrder[1]);
  });

  it('refuses a disabled tool before consulting a grant gate', async () => {
    const gate = vi.fn();
    inner.gate.mockReturnValue(gate);
    membership.disabledTools = { [address]: ['post_bulletin'] };
    expect((await send()).results[0]).toMatchObject({ status: 'refused', reason: expect.stringContaining('post_bulletin') });
    expect(gate).not.toHaveBeenCalled();
    expect(host.post).not.toHaveBeenCalled();
  });

  it('keeps a remote person from changing automatic membership', async () => {
    const item = write('policy', patch({ set: { autoJoin: true } }), person);
    expect((await legacy(item)).results[0]).toMatchObject({ status: 'refused', reason: expect.stringContaining('automatic') });
    expect(host.updateMembership).not.toHaveBeenCalled();
  });
});

describe('admission and replay', () => {
  it('refuses a self-loop batch before resolving any agent or writing receipts', async () => {
    const writes = [write(), write('w2', post, person)];
    const response = await service.apply(self.toUpperCase(), { v: 1, writes }, authority);
    expect(response.results).toMatchObject([{ id: 'w1', status: 'refused' }, { id: 'w2', status: 'refused' }]);
    expect(fx.grants).not.toHaveBeenCalled();
    expect(fx.save).not.toHaveBeenCalled();
    expect(host.post).not.toHaveBeenCalled();
  });

  it('snapshots the admitted body before queuing it', async () => {
    const item = write();
    const result = send(item);
    item.write = { op: 'deleteTopic', topic: 'work' };
    expect((await result).results[0].status).toBe('applied');
    expect(host.post).toHaveBeenCalledTimes(1);
    expect(host.deleteTopic).not.toHaveBeenCalled();
  });

  it.each([
    ['link', () => inner.link.mockReturnValue({ ...link })],
    ['generation', () => inner.writeGeneration.mockReturnValue(2)],
    ['policy', () => fx.grants.mockReturnValue({ post: 'deny' })],
    ['revision', () => fx.revision.mockReturnValue('r2')],
  ] as const)('retires a queued write when its %s changes before execution', async (_name, retire) => {
    const pending = send();
    retire();
    await expect(pending).rejects.toThrow('group_write_authority_retired');
    expect(fx.save).not.toHaveBeenCalled();
    expect(host.post).not.toHaveBeenCalled();
  });

  it.each(['pairing', 'network membership'])('fences the durable claim against lost %s', async lost => {
    fx.save.mockImplementationOnce(async (_path, _file, { precondition }) => {
      await precondition.prepare();
      if (lost === 'pairing') fx.pairingCurrent.mockReturnValue(false);
      else link.isMember.mockReturnValue(false);
      precondition.check();
    });
    await expect(send()).rejects.toThrow(/authority was retired/);
    expect(host.post).not.toHaveBeenCalled();
    fx.pairingCurrent.mockReturnValue(true);
    link.isMember.mockReturnValue(true);
    expect((await send()).results[0].status).toBe('applied');
  });

  it.each(['authority', 'payload', 'policy', 'revision', 'rejoined', 'excluded', 'missing'])('does not reuse an answer after %s changes', async change => {
    expect((await send()).results[0].status).toBe('applied');
    const item = write();
    const retry = { ...authority };
    if (change === 'authority') retry.key = 'another pairing';
    if (change === 'payload') item.write = { ...post, body: 'replacement' };
    if (change === 'policy') fx.grants.mockReturnValue({ post: 'deny' });
    if (change === 'revision') fx.revision.mockReturnValue('r2');
    if (change === 'rejoined') membership.explicit = [{ ...member, addedAt: at(1) }];
    if (change === 'excluded') membership.excluded = [{ address, excludedAt: at() }];
    if (change === 'missing') membership.explicit = [];
    const attempt = send(item, retry);
    if (change === 'rejoined') await expect(attempt).rejects.toThrow(/membership changed/);
    else await expect(attempt).rejects.toMatchObject({ code: 'outcome_unknown' });
    expect(host.post).toHaveBeenCalledTimes(1);
    expect(fx.save).toHaveBeenCalledTimes(2);
  });

  it('refuses a prepared target that becomes a replica during review', async () => {
    inner.gate.mockReturnValue(({ assertAuthorized }: RemoteWriteCheck) => {
      host.isReplica.mockReturnValue(true);
      assertAuthorized();
    });
    expect((await send()).results[0]).toMatchObject({ status: 'refused', reason: expect.stringContaining('no longer available') });
    expect(host.post).not.toHaveBeenCalled();
  });

  it('rechecks the bound writer after a membership change during review', async () => {
    inner.gate.mockReturnValue(({ assertAuthorized }: RemoteWriteCheck) => {
      currentGroupWriteScope(id).membershipChanged({ ...membership, explicit: [] });
      assertAuthorized();
    });
    expect((await send()).results[0]).toMatchObject({ status: 'refused', reason: expect.stringContaining('authority was retired') });
    expect(host.post).not.toHaveBeenCalled();
  });

  it('limits cleanup to a verified departure within the active operation', async () => {
    let scope: GroupWriteScope;
    const left = { ...membership, explicit: [] };
    host.updateMembership.mockImplementationOnce(async (_id, edit) => {
      const saved = await edit(membership);
      scope = currentGroupWriteScope(id);
      scope.membershipChanged(saved);
      scope.confirmDepartures([address], saved);
      return { membership: saved };
    });
    const operation = write('leave', patch({ removeExplicit: [address] }));
    inner.gate.mockReturnValue(() => undefined);
    const errors: string[] = [];
    inner.seqOf.mockImplementationOnce(async () => {
      // The host can still revoke roles for this departure but cannot admit another writer effect.
      const check = (action: () => void) => {
        try { action(); } catch (error) { errors.push((error as Error).message); }
      };
      scope.departureCheck(address);
      check(() => scope.departureCheck('someone-else'));
      check(() => scope.confirmDepartures([address], membership));
      scope.membershipChanged(membership);
      check(() => scope.departureCheck(address));
      scope.membershipChanged(left);
      check(() => scope.check());
      return 9;
    });
    expect((await send(operation)).results[0]).toMatchObject({ status: 'applied', seq: 9 });
    expect(errors).toEqual([
      expect.stringContaining('verified departure'), expect.stringContaining('saved departure'),
      expect.stringContaining('verified departure'), expect.stringContaining('writer left'),
    ]);
    expect(() => scope.departureCheck(address)).toThrow(/verified departure/);
  });

  it('admits the exact future skew, refuses a new future id and treats a known one as uncertain on rollback', async () => {
    const item = { ...write(), queuedAt: at(30_000) };
    expect((await send(item)).results[0].status).toBe('applied');
    vi.setSystemTime(now - 1);
    expect((await send({ ...item, id: 'new' })).results[0]).toMatchObject({ status: 'refused', reason: expect.stringContaining('ahead') });
    await expect(send(item)).rejects.toMatchObject({ code: 'outcome_unknown' });
    expect(host.post).toHaveBeenCalledTimes(1);
  });

  it.each([at(-7 * 86_400_000), 'invalid'])('never resubmits an expired or invalid timestamp %s', async queuedAt => {
    await expect(send({ ...write(), queuedAt })).rejects.toMatchObject({ code: 'outcome_unknown' });
    expect(fx.save).not.toHaveBeenCalled();
    expect(host.post).not.toHaveBeenCalled();
  });

  it('respects the sender watermark for absent receipts even across clock rollback', async () => {
    fx.read.mockResolvedValue({ items: [], watermarks: { [peer]: now } });
    await expect(legacy(write())).rejects.toMatchObject({ code: 'outcome_unknown' });
    await expect(send()).rejects.toMatchObject({ code: 'outcome_unknown' });
    vi.setSystemTime(now - 30_001);
    await expect(send()).rejects.toMatchObject({ code: 'outcome_unknown' });
    expect(host.post).not.toHaveBeenCalled();
  });

  it('returns a capacity refusal before any effect and permits a later claim', async () => {
    fx.save.mockRejectedValueOnce(new GroupProjectHostError('queue_full', 'all receipts pending'));
    expect((await send()).results).toEqual([{ id: 'w1', status: 'refused', reason: 'all receipts pending' }]);
    expect(host.post).not.toHaveBeenCalled();
    expect((await send()).results[0].status).toBe('applied');
  });

  it('cannot reuse a legacy receipt as evidence of the current pairing', async () => {
    expect((await legacy(write())).results[0].status).toBe('applied');
    await expect(send()).rejects.toMatchObject({ code: 'outcome_unknown' });
    expect(host.post).toHaveBeenCalledTimes(1);
  });

  it.each(['registry', 'board', 'native', 'settlement'])('never repeats effects after losing %s durability', async failure => {
    const error = new Error('disk full');
    if (failure === 'registry') fx.registry.flush.mockRejectedValueOnce(error);
    if (failure === 'board') fx.boardFlush.mockRejectedValueOnce(error);
    if (failure === 'native') host.post.mockImplementationOnce(async () => {
      beforeGroupWriteEffect(id, 'board');
      throw error;
    });
    if (failure === 'settlement') fx.save.mockResolvedValueOnce(undefined).mockRejectedValueOnce(error);
    if (failure === 'settlement') await expect(send()).rejects.toThrow('disk full');
    else {
      await expect(send()).rejects.toMatchObject({ code: 'outcome_unknown' });
      expect(receipts().at(-1).provenance.phase).toBe('uncertain');
    }
    await expect(send()).rejects.toMatchObject({ code: 'outcome_unknown' });
    await expect(legacy(write())).rejects.toMatchObject({ code: 'outcome_unknown' });
    expect(host.post).toHaveBeenCalledTimes(1);
  });

  it('leaves an unfenced post retryable with the same message id after flush failure', async () => {
    fx.boardFlush.mockRejectedValueOnce(new Error('sync'));
    await expect(legacy(write())).rejects.toThrow('sync');
    expect(fx.save).not.toHaveBeenCalled();
    const answer = await legacy(write());
    expect(answer.results[0].status).toBe('applied');
    expect(await legacy(write())).toEqual(answer);
    expect(host.post).toHaveBeenCalledTimes(2);
    expect(host.post.mock.calls[1][4].messageId).toBe(host.post.mock.calls[0][4].messageId);
  });
});

describe('batch ordering and writer identity', () => {
  it.each([true, false])('blocks only the pending author’s lane and resumes the original review (fenced=%s)', async fenced => {
    const pending = { status: 'needs_approval', requestId: 'grant', expiresAt: at(10_000) };
    const gate = vi.fn().mockResolvedValueOnce(pending).mockResolvedValueOnce(undefined);
    inner.gate.mockReturnValue(gate);
    const first = write();
    const next = write('w2');
    const batch = (writes: QueuedWrite[]) => service.apply(peer.toUpperCase(), { v: 1, writes }, fenced ? authority : undefined);
    inner.seqOf.mockResolvedValueOnce(11).mockResolvedValueOnce(12).mockResolvedValueOnce(13);
    expect((await batch([first, next, write('person', post, person)])).results).toEqual([
      { id: 'w1', ...pending }, { id: 'person', status: 'applied', seq: 11, result: 'message' },
    ]);
    expect((await batch([first, next])).results).toMatchObject([
      { id: 'w1', status: 'applied', seq: 12 }, { id: 'w2', status: 'applied', seq: 13 },
    ]);
    expect(gate.mock.calls[1][0]).toMatchObject({
      approvalRequestId: 'grant', address, isMember: true, action: 'group_project.post', machine: peer,
    });
    expect(gate.mock.calls[2][0].approvalRequestId).toBeUndefined();
    expect(host.post).toHaveBeenCalledTimes(3);
  });

  it.each(['deleted', 'missing', 'replica', 'local'])('rejects a %s target before grant review', async state => {
    if (state === 'deleted') inner.loadTombstones.mockResolvedValue([{ groupProjectId: id }]);
    if (state === 'missing') fx.registry.get.mockResolvedValue(null);
    if (state === 'replica') host.isReplica.mockReturnValue(true);
    if (state === 'local') gp.scope.reach = 'local';
    expect((await legacy(write())).results[0].status).toBe('refused');
    expect(inner.gate).not.toHaveBeenCalled();
    expect(host.post).not.toHaveBeenCalled();
  });

  it.each(['bad id', `bot@${self}`])('does not let %s claim the sending machine’s identity', async agentId => {
    const item = write('forged', post, { agentId, label: 'user' });
    expect((await legacy(item)).results[0].status).toBe('refused');
    expect(host.resolveMembers).not.toHaveBeenCalled();
    expect(host.post).not.toHaveBeenCalled();
  });

  it.each(['excluded', 'inactive', 'absent'])('requires an active member without a gate (%s)', async state => {
    if (state === 'excluded') membership.excluded = [{ address, excludedAt: at() }];
    if (state === 'inactive') fx.active.mockReturnValue(false);
    if (state === 'absent') membership.explicit = [];
    expect((await legacy(write())).results[0]).toMatchObject({ status: 'refused', reason: expect.stringContaining('member') });
    expect(host.post).not.toHaveBeenCalled();
  });

  it('propagates host and gate refusals without blocking later writes from the same author', async () => {
    const update = { op: 'update', fields: { name: 'new' } } as const;
    const gate = vi.fn().mockRejectedValueOnce(new Error('retired')).mockResolvedValueOnce('no admin');
    inner.gate.mockReturnValueOnce(null).mockReturnValue(gate);
    host.update.mockRejectedValueOnce(new Error('conflict'));
    const { results } = await legacy(...['a', 'b', 'c', 'd'].map(key => write(key, update)));
    expect(results).toEqual([
      { id: 'a', status: 'refused', reason: expect.stringContaining('admin grant') },
      { id: 'b', status: 'refused', reason: 'Not allowed: retired' },
      { id: 'c', status: 'refused', reason: 'no admin' },
      { id: 'd', status: 'refused', reason: 'conflict' },
    ]);
    expect(host.update).toHaveBeenCalledExactlyOnceWith(id, update.fields);
    expect(inner.seqOf).not.toHaveBeenCalled();
  });

  it('reserves system posts, protects the channel and confines housekeeping to the sender', async () => {
    const notice = { ...post, sender: 'system', topic: ' System ' };
    const inbox = { op: 'ensureInbox', agentName: 'Bot', address } as const;
    const result = await legacy(
      write('ordinary', { ...notice, topic: 'work' }, system), write('spoof', notice, person),
      write('delete', { op: 'deleteTopic', topic: notice.topic }, person), write('notice', notice, system),
      write('foreign', { ...inbox, address: 'bot' }, system), write('own', inbox, system),
    );
    expect(result.results.map(r => r.status)).toEqual(['refused', 'refused', 'refused', 'applied', 'refused', 'applied']);
    expect(host.deleteTopic).not.toHaveBeenCalled();
    expect(host.post).toHaveBeenCalledTimes(1);
    expect(host.ensureInbox).toHaveBeenCalledExactlyOnceWith(id, 'Bot', address);
  });
});

describe('membership and switches', () => {
  const change = (changes: Partial<MembershipPatch>, author = person) => legacy(write('edit', patch(changes), author));
  const held = { off: [], held: ['read_topic'], on: [] };

  it('acknowledges a merged defaults delta and propagates a stale whole-list refusal', async () => {
    gp.metadata = { defaultDisabledTools: ['wake_agent', 'read_topic'], defaultDisabledToolsVersion: 2 };
    host.update.mockImplementation(async (_id, update) => {
      const saved = mergedDefaults(gp.metadata, update);
      if (saved.metadata) gp.metadata = saved.metadata;
    });
    const fields = { defaultTools: { on: ['wake_agent'], off: ['post_bulletin'] } };
    const result = await legacy(
      write('defaults', { op: 'update', fields }, person),
      write('stale', { op: 'update', fields: { metadata: { defaultDisabledTools: [] } } }, person),
      write('name', { op: 'update', fields: { name: 'X' } }, person),
    );
    expect(host.update).toHaveBeenCalledWith(id, fields);
    expect(gp.metadata.defaultDisabledTools).toEqual(['read_topic', 'post_bulletin']);
    expect(result.results).toEqual([
      { id: 'defaults', status: 'applied', seq: 8, result: { defaultTools: 1 } },
      { id: 'stale', status: 'refused', reason: expect.stringContaining('default tools back on') },
      { id: 'name', status: 'applied', seq: 8 },
    ]);
  });

  it('merges held and per-member switches against host defaults or the existing list, only tightening live bindings', async () => {
    gp.metadata.defaultDisabledTools = ['wake_agent', 'read_topic'];
    membership.disabledTools = { local: ['read_message'] };
    const binding = { agentId: 'local', targetKind: 'group-project', targetId: id, disabledTools: ['read_topic'] };
    fx.bindings.getAllBindings.mockReturnValue([binding, { ...binding, targetId: 'other' }, { ...binding, targetKind: 'agent' }]);
    const result = await change({ memberTools: {
      [address]: { held: ['clear_topic'], off: ['read_message'], on: ['read_topic'] },
      local: { off: ['list_members', 'obsolete'], on: ['read_message'] },
    } });
    expect(result.results[0]).toMatchObject({ status: 'applied', result: { memberTools: 1, heldTools: 1 } });
    expect(membership.disabledTools).toEqual({
      [address]: ['wake_agent', 'clear_topic', 'read_message'], local: ['list_members', 'obsolete'],
    });
    expect(fx.bindings.setDisabledTools).toHaveBeenCalledExactlyOnceWith('local', id, ['read_topic', 'list_members']);
  });

  it.each(['foreign', 'absent', 'excluded'])('rejects held tools for a %s member without partial changes', async state => {
    const target = state === 'foreign' ? 'local' : address;
    if (state === 'foreign') membership.explicit = [{ ...member, address: target }];
    if (state === 'absent') membership.explicit = [];
    if (state === 'excluded') membership.excluded = [{ address, excludedAt: at() }];
    const original = structuredClone(membership);
    const result = await change({ memberTools: { [target]: held }, set: { subscriptions: { [address]: { add: ['x'] } } } });
    expect(result.results[0]).toMatchObject({ status: 'refused', reason: expect.stringContaining('own computer') });
    expect(membership).toEqual(original);
    expect(fx.bindings.getAllBindings).not.toHaveBeenCalled();
  });

  it('limits system patches to the sending computer even when they include local changes', async () => {
    membership.explicit = [{ ...member, address: 'local' }];
    membership.subscriptions = { local: { add: ['kept'] } };
    const result = await change({
      removeExplicit: ['local'], addExplicit: [member], memberTools: { [address]: held, local: held },
      set: { autoJoin: true, subscriptions: { [address]: { add: ['work'] }, local: { add: ['forged'] } } },
    }, system);
    expect(result.results[0].status).toBe('applied');
    expect(membership).toMatchObject({
      explicit: [{ address: 'local' }, member], autoJoin: false, subscriptions: { local: { add: ['kept'] }, [address]: { add: ['work'] } },
    });
    expect(membership.disabledTools).toEqual({ [address]: ['read_topic'] });
  });

  it.each(['map', 'subscription'])('leaves the full draft unchanged when a stale %s tries to bypass disabled tools', async kind => {
    membership.disabledTools = { [address]: ['subscribe_topic'] };
    membership.subscriptions = { [address]: { add: ['work'] } };
    const original = structuredClone(membership);
    const set = kind === 'map' ? { disabledTools: {} } : { subscriptions: {} };
    const result = await change({ set, removeExplicit: [address] });
    expect(result.results[0]).toMatchObject({ status: 'refused', reason: expect.stringContaining(kind === 'map' ? 'back on' : 'subscribe_topic') });
    expect(membership).toEqual(original);
    expect(inner.seqOf).not.toHaveBeenCalled();
  });

  it('refuses sender-assigned automatic provenance even for housekeeping', async () => {
    const result = await change({ addExplicit: [{ ...member, autoProject: { machine: peer, projectId: 'there' } }] }, system);
    expect(result.results[0].status).toBe('refused');
    expect(host.updateMembership).not.toHaveBeenCalled();
  });

  it.each(['durable', 'helper', 'mismatch'] as const)('uses the verified linked inventory for an explicit addition (%s)', async kind => {
    gp.scope = { level: 'project', projectId: 'local', reach: 'network' };
    membership = { ...membership, autoJoin: true, includeLinkedComputers: true, membershipPolicy: 'project-3546', explicit: [] };
    fx.linked.mockResolvedValue({ available: [{
      agentId: address, machine: peer, projectId: 'there', projectName: 'Remote', name: 'Actual', kind: kind === 'mismatch' ? 'helper' : kind,
    }] });
    const entry = { ...member, kind: kind === 'helper' ? kind : member.kind, name: 'Forged', projectId: 'wrong' };
    const result = await change({ addExplicit: [entry] });
    if (kind === 'mismatch') {
      expect(result.results[0].status).toBe('refused');
      expect(membership.explicit).toEqual([]);
    } else {
      expect(result.results[0].status).toBe('applied');
      expect(membership.explicit).toEqual([{
        ...entry, name: 'Actual', projectId: 'there', projectName: 'Remote',
        ...(kind === 'durable' && { autoProject: { machine: peer, projectId: 'there' } }),
      }]);
      expect(entry.name).toBe('Forged');
    }
  });
});
